import assert from 'node:assert/strict'
import { access, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { join, resolve, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = fileURLToPath(new URL('..', import.meta.url))
const args = process.argv.slice(2)
const dist = args.includes('--dist')
const record = args.find(arg => arg.startsWith('--evidence='))?.slice(11)
const capturedImage = args.find(arg => arg.startsWith('--image='))?.slice(8)
const sleep = duration => new Promise(resolve => setTimeout(resolve, duration))
const { createDeskServer } = await import(dist ? '../dist/delivery/server.js' : '../delivery/server.js')

async function executable() {
  const paths = [
    process.env.CHROMIUM_PATH,
    'C:/Program Files/Google/Chrome/Application/chrome.exe',
    'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
  ].filter(Boolean)
  for (const path of paths) {
    try {
      await access(path)
      return path
    } catch {}
  }
  throw new Error('Set CHROMIUM_PATH to a local Chromium executable')
}

async function debuggerEndpoint(child, profile) {
  const { readFile } = await import('node:fs/promises')
  for (let attempt = 0; attempt < 120; attempt++) {
    if (child.exitCode !== null) throw new Error('Chromium exited: ' + child.exitCode)
    try {
      const raw = await readFile(join(profile, 'DevToolsActivePort'), 'utf8')
      const port = Number(raw.split(/\r?\n/)[0])
      if (port) return 'http://127.0.0.1:' + port
    } catch {}
    await sleep(100)
  }
  throw new Error('Chromium did not open its local devtools port')
}

class DevTools {
  constructor(socket) {
    this.socket = socket
    this.calls = new Map()
    this.id = 0
    this.errors = []
    this.network = []
    socket.addEventListener('message', event => {
      const item = JSON.parse(event.data)
      const task = this.calls.get(item.id)
      if (task) {
        this.calls.delete(item.id)
        if (item.error) task.reject(new Error(item.error.message))
        else task.resolve(item.result)
      }
      if (item.method === 'Runtime.exceptionThrown') {
        this.errors.push(item.params.exceptionDetails.exception?.description ?? item.params.exceptionDetails.text)
      }
      if (item.method === 'Network.responseReceived' && item.params.type === 'Font') {
        const { response } = item.params
        this.network.push({
          url: response.url,
          status: response.status,
          mime: response.mimeType,
          timing: response.timing,
          cache: response.fromDiskCache,
        })
      }
    })
  }

  execute(method, params = {}) {
    const id = ++this.id
    return new Promise((resolve, reject) => {
      const timeout = setTimeout(() => {
        this.calls.delete(id)
        reject(new Error('CDP timed out: ' + method))
      }, 20000)
      this.calls.set(id, {
        resolve: result => { clearTimeout(timeout); resolve(result) },
        reject: error => { clearTimeout(timeout); reject(error) },
      })
      this.socket.send(JSON.stringify({ id, method, params }))
    })
  }

  async evaluate(expression) {
    const result = await this.execute('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true })
    if (result.exceptionDetails) throw new Error(result.exceptionDetails.exception?.description ?? result.exceptionDetails.text)
    return result.result.value
  }
}

const chrome = await executable()
const profile = await mkdtemp(join(root, '.browser-profile-'))
const server = await createDeskServer(dist ? join(root, 'dist') : root)
server.listen(0, '127.0.0.1')
await once(server, 'listening')
const url = 'http://127.0.0.1:' + server.address().port
const browser = spawn(chrome, [
  '--headless=new', '--disable-gpu', '--no-first-run', '--disable-background-networking',
  '--disable-component-update', '--remote-debugging-address=127.0.0.1', '--remote-debugging-port=0',
  '--user-data-dir=' + profile, 'about:blank',
], { windowsHide: true, stdio: 'ignore' })
let session
try {
  const endpoint = await debuggerEndpoint(browser, profile)
  const version = await (await fetch(endpoint + '/json/version')).json()
  const tabs = await (await fetch(endpoint + '/json/list')).json()
  const target = tabs.find(tab => tab.type === 'page')
  assert.ok(target)
  const socket = new WebSocket(target.webSocketDebuggerUrl)
  await once(socket, 'open')
  session = new DevTools(socket)
  await session.execute('Runtime.enable')
  await session.execute('Page.enable')
  await session.execute('Network.enable')
  await session.execute('Emulation.setDeviceMetricsOverride', { width: 1280, height: 900, deviceScaleFactor: 1, mobile: false })
  await session.execute('Page.navigate', { url })
  let ready = false
  for (let attempt = 0; attempt < 60; attempt++) {
    ready = await session.evaluate("Boolean(document.querySelector('#editor select'))")
    if (ready) break
    await sleep(100)
  }
  assert.ok(ready, 'The actual workbench opened')
  await session.evaluate("void (globalThis.fw = import('/desk/app.js').then(module => module.workbench))")
  const en = await session.evaluate(`(async () => {
    const w = await fw;
    const proof = await w.takeReading();
    const verdict = w.verdict();
    const record = verdict.allowed ? await w.publish() : null;
    document.querySelector('[data-open="rack"]').click();
    if (record) await w.shelf.open(record.run);
    const mounted = document.querySelector('#shelf .paper')?.querySelectorAll('[data-block]').length ?? 0;
    const current = w.rack.current()?.run ?? null;
    const lineStatus = document.querySelector('#shelf .display-mount')?.previousElementSibling?.textContent;
    return { proof, verdict, record, mounted, current, lineStatus };
  })()`)
  assert.ok(en.verdict.allowed, JSON.stringify(en.verdict))
  assert.ok(en.mounted > 0)
  assert.equal(en.current, en.proof.run)
  assert.match(en.lineStatus, /match the signed/)
  assert.deepEqual(en.proof.samples.map(row => row.volume).sort(), ['figures', 'latin'])

  const el = await session.evaluate(`(async () => {
    const w = await fw;
    w.desk.configure({language:'el'});
    const proof = await w.takeReading();
    return { proof, verdict: w.verdict() };
  })()`)
  assert.ok(el.verdict.allowed, JSON.stringify(el.verdict))
  assert.deepEqual(el.proof.samples.map(row => row.volume).sort(), ['figures', 'greek'])
  for (const reading of [en, el]) {
    assert.ok(reading.proof.setEvents.some(event => event.type === 'loadingdone'))
    assert.ok(reading.proof.tickets.every(ticket => ticket.status === 'loaded' && ticket.member && ticket.checked))
    assert.ok(reading.proof.ink.length > 10)
    assert.ok(reading.proof.ink.every(row => row.available && row.match && row.inkPixels > 0))
    assert.ok(reading.proof.samples.every(row => row.decoded > 0 && row.transfer > 0 && row.hold === 90))
  }

  const moving = await session.evaluate(`(async () => {
    const w = await fw;
    const draft = w.desk.current;
    draft.language = 'en';
    draft.delay = 40;
    draft.budget = 0;
    draft.blocks = [
      {id:'long',role:'mast',copy:{en:'III III III III III III',el:''}},
      {id:'body',role:'body',copy:{en:'The next accession label follows the title and shares its narrow column.',el:''}},
      {id:'foot',role:'footer',copy:{en:'Curatorial office',el:''}},
    ];
    w.desk.replace(draft);
    const proof = await w.takeReading();
    let printError;
    try { await w.publish() } catch (error) { printError = error.message }
    return { proof, verdict: w.verdict(), printError, current: w.rack.current().run };
  })()`)
  assert.ok(moving.proof.movement.records.some(row => row.owned && row.value > 0))
  assert.ok(moving.proof.delta.some(row => row.linesAfter !== row.linesBefore))
  assert.ok(moving.verdict.reasons.some(reason => reason.code === 'shift-budget'))
  assert.match(moving.printError, /^Print held/)
  assert.equal(moving.current, en.proof.run)

  const mixed = await session.evaluate(`(async () => {
    const w = await fw;
    const editions = await (await fetch('/api/editions')).json();
    w.desk.replace(editions[0]);
    w.desk.configure({language:'el'});
    const editor = document.querySelector('#editor');
    const blockSelect = [...editor.querySelectorAll('.copy-controls .field')]
      .find(item => item.textContent.startsWith('Text block'))?.querySelector('select');
    blockSelect.value = 'museum';
    blockSelect.dispatchEvent(new Event('change', {bubbles:true}));
    const language = [...editor.querySelectorAll('.copy-controls .field')]
      .find(item => item.textContent.startsWith('Block language'))?.querySelector('select');
    language.value = 'en';
    language.dispatchEvent(new Event('change', {bubbles:true}));
    const preview = ['museum','object'].map(id => {
      const node = document.querySelector('#paper [data-block="' + id + '"]');
      return { id, text: node.textContent, lang: node.lang };
    });
    const proof = await w.takeReading();
    const verdict = w.verdict();
    const record = verdict.allowed ? await w.publish() : null;
    document.querySelector('[data-open="rack"]').click();
    let mounted = null;
    if (record) {
      await w.shelf.open(record.run);
      const paper = document.querySelector('#shelf .paper');
      mounted = [...paper.querySelectorAll('[data-block]')].map(node => ({
        id: node.dataset.block, text: node.textContent, lang: node.lang,
      }));
    }
    return { proof, verdict, record, mounted, preview, blockLanguage: w.desk.current.blocks[0].language };
  })()`)
  assert.ok(mixed.verdict.allowed, JSON.stringify(mixed.verdict))
  assert.equal(mixed.blockLanguage, 'en')
  assert.deepEqual(mixed.preview, [
    { id: 'museum', text: 'NIGHT ARCHIVE', lang: 'en' },
    { id: 'object', text: 'ΜΕΛΕΤΕΣ', lang: 'el' },
  ])
  assert.deepEqual(mixed.proof.samples.map(row => row.volume).sort(), ['figures', 'greek', 'latin'])
  assert.ok(mixed.proof.ink.every(row => row.available && row.match))
  assert.equal(new Set(mixed.proof.ink.filter(row => row.block === 'museum').map(row => row.volume)).size, 1)
  assert.equal(mixed.proof.ink.find(row => row.block === 'museum').volume, 'latin')
  assert.equal(new Set(mixed.proof.ink.filter(row => row.block === 'object').map(row => row.volume)).size, 1)
  assert.equal(mixed.proof.ink.find(row => row.block === 'object').volume, 'greek')
  assert.deepEqual(mixed.mounted, [
    { id: 'museum', text: 'NIGHT ARCHIVE', lang: 'en' },
    { id: 'object', text: 'ΜΕΛΕΤΕΣ', lang: 'el' },
    { id: 'number', text: 'ΑΙΘΟΥΣΑ 204', lang: 'el' },
    { id: 'label', text: 'Σχέδια εργασίας και σημειώσεις από τη βόρεια αίθουσα.', lang: 'el' },
    { id: 'credit', text: 'Εκδόσεις / Συλλογή 04', lang: 'el' },
    { id: 'afterword', text: 'ΕΥΡΕΤΗΡΙΟ', lang: 'el' },
  ])

  const missing = await session.evaluate(`(async () => {
    const w = await fw;
    w.desk.editBlock('museum','en','NIGHT Ж','mast');
    const proof = await w.takeReading();
    const verdict = w.verdict();
    let printError;
    try { await w.publish() } catch (error) { printError = error.message }
    document.querySelector('[data-open="atlas"]').click();
    return { proof, verdict, printError, current: w.rack.current()?.run };
  })()`)
  assert.ok(missing.verdict.reasons.some(reason => reason.code === 'unmapped' && reason.target.includes('Ж')))
  assert.ok(missing.proof.ink.some(row => row.character === 'Ж' && !row.available))
  assert.match(missing.printError, /^Print held/)
  assert.equal(missing.current, mixed.record.run)
  assert.ok(missing.proof.ink.filter(row => row.character !== 'Ж').every(row => row.available))
  await sleep(150)
  assert.equal(await session.evaluate("document.querySelector('#atlas canvas').getAttribute('aria-label')"), 'Outline for U+0041')
  assert.equal(session.errors.length, 0, session.errors.join('\n'))

  if (capturedImage) {
    await session.evaluate("document.querySelector('[data-open=compose]').click(); window.scrollTo(0, 0)")
    const screenshot = await session.execute('Page.captureScreenshot', { format: 'png' })
    await writeFile(resolve(capturedImage), Buffer.from(screenshot.data, 'base64'))
  }
  if (record) await writeFile(resolve(record), JSON.stringify({
    browser: version.Browser,
    version,
    origin: url,
    built: dist,
    observedHTTP: session.network,
    cases: { english_print: en, greek_switch: el, shift_hold: moving, mixed_language: mixed, missing_hold: missing },
  }, null, 2))
  console.log(version.Browser + ' · 5 measured cases')
  for (const [label, reading] of Object.entries({ english: en, greek: el, movement: moving, mixed, missing })) {
    const proof = reading.proof
    console.log(label, 'volumes=' + proof.samples.map(item => item.volume).join(','),
      'glyphs=' + proof.ink.filter(row => row.available).length + '/' + proof.ink.length,
      'transfer=' + proof.network.transferred, 'shift=' + proof.movement.value.toFixed(6),
      'decision=' + (reading.verdict.allowed ? 'print' : 'hold'))
  }
} finally {
  session?.socket.close()
  const exited = once(browser, 'exit').catch(() => {})
  if (browser.exitCode === null && browser.signalCode === null) {
    browser.kill()
    await Promise.race([exited, sleep(2000)])
  }
  await new Promise(resolve => server.close(resolve))
  const directory = resolve(profile)
  assert.equal(dirname(directory), resolve(root))
  assert.match(directory.slice(dirname(directory).length + 1), /^\.browser-profile-[\w-]+$/)
  await rm(directory, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 })
}
