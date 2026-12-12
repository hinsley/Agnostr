// Run against a local production preview. Uses a disposable browser and mock relay.
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { generateSecretKey } from 'nostr-tools'

const base = new URL(process.argv[2] || 'http://127.0.0.1:4175/')
assert.equal(base.hostname, '127.0.0.1')
const mobile = process.argv.includes('--mobile')
const dir = mkdtempSync(join(tmpdir(), 'agnostr-globe-offline-'))
const port = Number(process.env.CDP_PORT || (mobile ? 9503 : 9502))
const chrome = spawn(process.env.CHROME || '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome', [
  '--headless', '--use-gl=angle', '--use-angle=swiftshader', '--enable-unsafe-swiftshader',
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
  const wait = async (fn, input) => {
    for (let i = 0; i < 125; i++) {
      try { const result = await run(fn, input); if (result) return result } catch {}
      await sleep(100)
    }
    throw Error('Timed out: ' + input + '\n' + await run(() => document.body.innerText.slice(-2000)))
  }
  await cdp('Page.enable')
  const setup = secret => {
    window.draws = 0
    const clear = WebGL2RenderingContext.prototype.clear
    WebGL2RenderingContext.prototype.clear = function (...args) {
      if (this.canvas.closest('.ag-globe-canvas-wrap')) {
        window.draws++
        window.lastDraw = performance.now()
      }
      return clear.apply(this, args)
    }
    window.capturedSubFilters = []
    window.WebSocket = class extends EventTarget {
      static CONNECTING = 0
      static OPEN = 1
      static CLOSED = 3
      readyState = 0
      constructor() {
        super()
        queueMicrotask(() => { this.readyState = 1; this.dispatchEvent(new Event('open')) })
      }
      send(raw) {
        const [type, id, ...filters] = JSON.parse(raw)
        if (type === 'REQ') window.capturedSubFilters.push(...filters)
        if (type === 'REQ') queueMicrotask(() => this.dispatchEvent(new MessageEvent('message', { data: JSON.stringify(['EOSE', id]) })))
      }
      close() { this.readyState = 3 }
    }
    localStorage.setItem('agnostr:v2:device_seed', secret)
    localStorage.setItem('agnostr:v2:settings', JSON.stringify({ bitchatEnabled: false }))
    localStorage.setItem('agnostr:v2:active_geohash', 'u4pr')
    localStorage.setItem('agnostr_bitchat_radar_mode', 'list')
  }
  await cdp('Page.addScriptToEvaluateOnNewDocument', { source: `(${setup})(${JSON.stringify(Buffer.from(generateSecretKey()).toString('hex'))})` })
  if (mobile) {
    await cdp('Emulation.setDeviceMetricsOverride', { width: 390, height: 844, deviceScaleFactor: 3, mobile: true })
    await cdp('Emulation.setTouchEmulationEnabled', { enabled: true, maxTouchPoints: 1 })
  }
  const navigated = async (key, body) => {
    const state = await wait(({ key, body }) => {
      const map = document.querySelector('[data-selected-geohash]')
      if (map?.dataset.selectedGeohash !== key || map?.dataset.focusedBody !== body ||
          !map.querySelector('canvas') || !document.querySelector('.ag-radar-inspect-hash')?.textContent.includes('#' + key)) return false
      return {
        hash: location.hash,
        hasJoin: !!document.querySelector('.ag-radar-tune-cta'),
        activeGeohash: localStorage.getItem('agnostr:v2:active_geohash'),
        enabled: JSON.parse(localStorage.getItem('agnostr:v2:settings')).bitchatEnabled,
        subscribed: window.capturedSubFilters.some(f => ['#g', '#d'].some(tag => f[tag]?.includes(key))),
      }
    }, { key, body })
    assert.equal(state.hash, '#globe/' + key)
    assert.equal(state.hasJoin, false)
    assert.equal(state.enabled, false)
    assert.equal(state.subscribed, false)
    assert.equal(state.activeGeohash, 'u4pr')
  }
  base.hash = '9q'
  await cdp('Page.navigate', { url: base.href })
  await navigated('9q', 'earth')
  const waitForRest = () => wait(() => window.draws > 0 && performance.now() - window.lastDraw > 500)
  await waitForRest()
  const draws = await run(() => {
    const canvas = document.querySelector('.ag-globe-canvas-wrap canvas')
    const rect = canvas.getBoundingClientRect()
    canvas.dispatchEvent(new WheelEvent('wheel', {
      bubbles: true, cancelable: true, clientX: rect.left + rect.width/2, clientY: rect.top + rect.height/2, deltaY: -100,
    }))
    return { count: window.draws, width: canvas.width, cssWidth: rect.width }
  })
  if (mobile) assert.ok(draws.width <= Math.ceil(draws.cssWidth * 1.5))
  await wait(before => window.draws > before, draws.count)
  await waitForRest()
  await run(() => { location.hash = '#Mars%3As000' })
  await navigated('mars:s000', 'mars')
  await run(() => { location.hash = '#9q' })
  await navigated('9q', 'earth')
  await cdp('Page.reload', { ignoreCache: true })
  await navigated('9q', 'earth')
  console.log(`PASS ${mobile ? 'mobile' : 'desktop'}: cold, hash changes, reload, no room join or geo subscription`)
} finally {
  ws?.close()
  if (chrome.exitCode === null) {
    const closed = new Promise(resolve => chrome.once('exit', resolve))
    chrome.kill()
    await closed
  }
  rmSync(dir, { recursive: true, force: true, maxRetries: 2 })
}
