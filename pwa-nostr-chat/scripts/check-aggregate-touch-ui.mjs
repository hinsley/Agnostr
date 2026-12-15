// Exercise the remote viewer with simulated touch input and an in-memory host.
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { build } from 'esbuild'

const bundle = await build({
  bundle: true,
  external: ['./PersonalCloud.tsx'],
  format: 'iife',
  jsx: 'automatic',
  write: false,
  outdir: 'out',
  define: { 'import.meta.env': '{}', 'process.env.NODE_ENV': '"production"' },
  stdin: {
    resolveDir: process.cwd(),
    loader: 'jsx',
    contents: `
      import { createRoot } from 'react-dom/client'
      import './src/styles/tokens.css'
      import './src/styles/base.css'
      import './src/styles/layout.css'
      import AggregateView from './src/components/AggregateView.tsx'
      const root = createRoot(document.querySelector('#root'))
      const log = window.input = []
      const aggregate = {
        activeSession: {
          hostName: 'Test Mac', hostOs: 'macos', phase: 'connected', quality: 'balanced',
          displays: [{width: 1200, height: 800}], activeDisplayIndex: 0,
          stats: { rttMs: null, transport: 'direct' },
          fallbackFrameDataUrl: 'data:image/svg+xml,<svg xmlns="http://www.w3.org/2000/svg" width="1200" height="800"><rect width="100%" height="100%" fill="steelblue"/></svg>'
        },
        settings: { mobileTouchMode: 'trackpad', scaleMode: 'fit' },
        hosts: [], pendingHosts: [], guestInvitesByHost: {}, androidHost: {},
        activate() {},
        sendPointerMove(...args) { log.push(['move', ...args]) },
        sendPointerButton(...args) { log.push(['button', ...args]) },
        sendWheel(...args) { log.push(['wheel', ...args]) },
        updateSettings(patch) { Object.assign(aggregate.settings, patch); render() },
      }
      function render() {
        root.render(<div className="ag-shell-body" style={{height: "100dvh"}}><div className="ag-workspace-stage">
          <AggregateView engine={{aggregate}} isMobileViewport />
        </div></div>)
      }
      window.setSession = patch => { Object.assign(aggregate.activeSession, patch); render() }
      render()
    `,
  },
})
const port = Number(process.env.CDP_PORT || 9672)
const dir = mkdtempSync(join(tmpdir(), 'agnostr-touch-'))
const chrome = spawn(process.env.CHROME || '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome', [
  '--headless',
  '--no-first-run', '--no-default-browser-check', '--disable-background-networking',
  '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1', '--no-proxy-server',
  '--window-size=1280,960', `--remote-debugging-port=${port}`, `--user-data-dir=${dir}`, 'about:blank',
], { stdio: 'ignore' })
const sleep = ms => new Promise(r => setTimeout(r, ms))
let ws
try {
  let target
  for (let i = 0; i < 100 && !target; i++) {
    try { target = (await (await fetch(`http://127.0.0.1:${port}/json/list`)).json()).find(x => x.type === 'page') } catch {}
    if (!target) await sleep(80)
  }
  assert.ok(target, 'Chrome did not start')
  ws = new WebSocket(target.webSocketDebuggerUrl)
  await new Promise((resolve, reject) => { ws.onopen = resolve; ws.onerror = reject })
  let id = 0
  const requests = new Map()
  ws.onmessage = ({ data }) => {
    const reply = JSON.parse(data)
    requests.get(reply.id)?.(reply)
    requests.delete(reply.id)
  }
  const cdp = (method, params = {}) => new Promise((resolve, reject) => {
    requests.set(++id, reply => reply.error ? reject(Error(reply.error.message)) : resolve(reply.result))
    ws.send(JSON.stringify({ id, method, params }))
  })
  const run = async (fn, input) => {
    const r = await cdp('Runtime.evaluate', { expression: `(${fn})(${JSON.stringify(input)})`, awaitPromise: true, returnByValue: true })
    if (r.exceptionDetails) throw Error(r.exceptionDetails.exception?.description ?? r.exceptionDetails.text)
    return r.result.value
  }
  const wait = async fn => {
    for (let i = 0; i < 125; i++) {
      if (await run(fn)) return
      await sleep(100)
    }
    throw Error('Timed out: ' + fn + '\n' + await run(() => document.body.innerText.slice(-2000)))
  }
  const paint = () => run(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))))
  await cdp('Page.enable')
  await cdp('Emulation.setDeviceMetricsOverride', { width: 320, height: 640, deviceScaleFactor: 1, mobile: true })
  await cdp('Emulation.setTouchEmulationEnabled', { enabled: true, maxTouchPoints: 5 })
  await run(css => {
    document.head.innerHTML = '<meta name="viewport" content="width=device-width,initial-scale=1">'
    const style = document.createElement('style')
    style.textContent = css
    document.head.appendChild(style)
    document.body.innerHTML = '<div id="root"></div>'
  }, bundle.outputFiles.find(f => f.path.endsWith('.css')).text)
  const startup = await cdp('Runtime.evaluate', { expression: bundle.outputFiles.find(f => f.path.endsWith('.js')).text })
  if (startup.exceptionDetails) throw Error(startup.exceptionDetails.exception.description)
  await wait(() => document.querySelector('.ag-agg-stage')?.clientHeight > 200)
  assert.ok(await run(() => {
    const scroll = document.querySelector('.ag-agg-scroll-btn').getBoundingClientRect()
    const strip = document.querySelector('.ag-agg-touch-strip').getBoundingClientRect()
    const enter = document.querySelector('[aria-label=Enter]').getBoundingClientRect()
    return scroll.left >= 0 && scroll.width > 0 && scroll.right <= strip.left && enter.right <= strip.right
  }))
  const touch = (type, points = []) => cdp('Input.dispatchTouchEvent', {
    type, touchPoints: points.map(([x, y], id) => ({ x, y, id })),
  })
  const swipe = async (points, dx, dy, steps = 12) => {
    await touch('touchStart', points)
    for (let i = 1; i <= steps; i++) {
      await touch('touchMove', points.map(([x, y]) => [x + dx * i / steps, y + dy * i / steps]))
    }
    await touch('touchEnd')
  }
  const read = () => run(() => window.input.splice(0))
  const assertScroll = (events, dx, dy) => {
    assert.ok(events.length && events.every(([kind, x, y]) => kind === 'wheel' && (x || y) && x % 40 === 0 && y % 40 === 0), JSON.stringify(events))
    assert.deepEqual(events.reduce(([x, y], [, a, b]) => [x + a, y + b], [0, 0]), [dx, dy])
    assert.ok(events[0][3] && events.slice(1).every(row => !row[3]))
  }
  const tap = async selector => {
    const point = await run(selector => {
      const rect = document.querySelector(selector).getBoundingClientRect()
      return [rect.left + rect.width / 2, rect.top + rect.height / 2]
    }, selector)
    await touch('touchStart', [point])
    await touch('touchEnd')
    await paint()
  }

  const zoom = () => run(() => document.querySelector('.ag-agg-viewport-inner').style.transform)
  const normal = await zoom()
  const one = [[80, 340]]
  const two = [[110, 340], [210, 340]]
  const scroll = '.ag-agg-scroll-btn'
  await swipe(two, 0, -60, 30)
  assertScroll(await read(), 0, 120)
  await swipe(two, 0, 60, 5)
  assertScroll(await read(), 0, -120)
  await swipe(two, -60, 0, 3)
  assertScroll(await read(), 120, 0)
  assert.equal(await zoom(), normal)
  console.log('PASS slow, fast, reverse and horizontal two-finger scrolling')

  await swipe(one, 0, -30)
  await paint()
  const moves = await read()
  assert.ok(moves.length && moves.every(([t]) => t === 'move'))
  await tap(scroll)
  await wait(() => document.querySelector('.ag-agg-scroll-btn')?.ariaPressed === 'true')
  await swipe(one, 0, -60, 24)
  const events = await read()
  assertScroll(events, 0, 120)
  assert.ok(events[0][3].y < 0.5)
  await touch('touchStart', one)
  await touch('touchCancel')
  assert.deepEqual(await read(), [])
  await tap(scroll)
  await touch('touchStart', one)
  await touch('touchCancel')
  assert.deepEqual(await read(), [])
  await touch('touchStart', two)
  await touch('touchEnd')
  assert.deepEqual((await read()).map(evt => evt.slice(0, 3)), [['button', 'down', 2], ['button', 'up', 2]])
  await tap(scroll)
  await tap('.ag-agg-touch-collapse-btn')
  await wait(() => !document.querySelector('.ag-agg-scroll-btn'))
  await tap('.ag-agg-touch-collapse-btn')
  await wait(() => document.querySelector('.ag-agg-scroll-btn')?.ariaPressed === 'false')
  const dragLock = () => run(() => Array.from(document.querySelectorAll('.ag-agg-touch-btn'))
    .find(el => el.textContent === 'Drag Lock').click())
  await dragLock()
  await wait(() => document.querySelector('.ag-agg-scroll-btn').disabled)
  await swipe(one, 0, 60)
  await dragLock()
  const drag = await read()
  assert.deepEqual(drag.filter(([t]) => t === 'button').map(evt => evt.slice(1, 3)), [['down', 0], ['up', 0]])
  assert.ok(drag.some(([t]) => t === 'move') && !drag.some(([t]) => t === 'wheel'))
  console.log('PASS trackpad movement, scroll toggle, cursor targeting, cancellation, right-click and drag lock')

  await tap('[aria-label^="Switch pointer mode"]')
  await wait(() => !document.querySelector('.ag-agg-scroll-btn'))
  await swipe(one, 0, 60)
  const direct = await read()
  assertScroll(direct, 0, -120)
  assert.equal(direct[0][3].x, 0.25)
  await touch('touchStart', one)
  await touch('touchEnd')
  assert.deepEqual((await read()).filter(([t]) => t === 'button').map(evt => evt.slice(1, 3)), [['down', 0], ['up', 0]])
  await touch('touchStart', two)
  await touch('touchMove', [[40, 340], [280, 340]])
  await touch('touchEnd')
  await paint()
  assert.notEqual(await zoom(), normal)
  assert.deepEqual(await read(), [])
  const beforePan = await zoom()
  await swipe(one, 40, 0)
  await paint()
  assert.notEqual(await zoom(), beforePan)
  assert.deepEqual(await read(), [])
  await swipe(two, 0, -60)
  assertScroll(await read(), 0, 120)
  console.log('PASS direct swipe, tap, pinch, zoomed pan and zoomed scroll')

  await run(() => window.setSession({ hostOs: 'android' }))
  await paint()
  await swipe(two, 0, -60)
  const android = await read()
  assert.equal(android.length, 1)
  assertScroll(android, 0, 120)
  for (const localViewOnly of [false, true]) {
    await run(local => window.setSession({ localViewOnly: local, viewOnly: !local, hostOs: 'macos' }), localViewOnly)
    await wait(() => !document.querySelector('.ag-agg-touch-bar'))
    await swipe(one, 0, -60)
    await swipe(two, 0, -60)
    assert.deepEqual(await read(), [])
  }
  console.log('PASS Android host, guest view-only and local view-only')
} finally {
  ws?.close()
  if (chrome.exitCode === null) {
    const closed = new Promise(resolve => chrome.once('exit', resolve))
    chrome.kill()
    await closed
  }
  rmSync(dir, { recursive: true, force: true, maxRetries: 2 })
}
