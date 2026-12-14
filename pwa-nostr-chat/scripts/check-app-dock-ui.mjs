// Verify the fixed dock against a local preview on a 320px phone and desktop.
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { finalizeEvent, generateSecretKey, getPublicKey } from 'nostr-tools'
import { buildAggregateSignalTemplate, parseAggregateSignalEvent, LATEST_AGGREGATE_HOST_VERSION } from '../src/lib/aggregateProtocol.ts'

const base = new URL(process.argv[2] || 'http://127.0.0.1:4175/')
assert.equal(base.hostname, '127.0.0.1')
const mobile = process.argv.includes('--mobile')
const dir = mkdtempSync(join(tmpdir(), 'agnostr-app-dock-'))
const port = Number(process.env.CDP_PORT || (mobile ? 9513 : 9512))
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
  const ownerKey = generateSecretKey()
  const secretKey = generateSecretKey()
  const host = { mode: 'local', pubkey: getPublicKey(secretKey), secretKey }
  const setup = ({ secret, hostPubkey, globalNotes }) => {
    window.hostSubscriptions = new Map()
    window.hostEvents = new Map()
    window.capturedSubFilters = []
    window.pendingSearches = new Set()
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
        // Keep search requests open until the client cancels them.
        if (type === 'REQ' && filters.some(f => f.search || f['#t']?.includes('moon'))) {
          window.pendingSearches.add(id)
          return
        }
        if (type === 'CLOSE') window.pendingSearches.delete(id)
        if (type === 'REQ' && filters.some(f => f.kinds?.includes(25058))) window.hostSubscriptions.set(id, this)
        if (type === 'CLOSE') window.hostSubscriptions.delete(id)
        if (type === 'EVENT' && id.kind === 25058) {
          window.hostEvents.set(id.id, id)
          queueMicrotask(() => this.dispatchEvent(new MessageEvent('message', { data: JSON.stringify(['OK', id.id, true, 'accepted']) })))
        }
        if (type === 'REQ') queueMicrotask(() => this.dispatchEvent(new MessageEvent('message', { data: JSON.stringify(['EOSE', id]) })))
      }
      close() { this.readyState = 3 }
    }
    if (sessionStorage.getItem('dock-fixture')) return
    sessionStorage.setItem('dock-fixture', '1')
    const os = navigator.platform.startsWith('Win') ? 'windows' : navigator.platform.startsWith('Linux') ? 'linux' : 'macos'
    localStorage.setItem('agnostr:v1:aggregate_hosts', JSON.stringify([{
      hostPubkey, os, name: 'Saved workstation', version: '0.2.9',
      addedAt: Date.now(), capabilities: ['remote-update'],
    }, {
      hostPubkey: 'b'.repeat(64), os: 'android', name: 'Phone', version: '0.2.9',
      addedAt: Date.now(), capabilities: ['video'],
    }]))
    localStorage.setItem('agnostr:v2:device_seed', secret)
    localStorage.setItem('agnostr:v1:agora_feed_cache', JSON.stringify({ global: globalNotes }))
    localStorage.setItem('agnostr:v2:settings', JSON.stringify({ bitchatEnabled: false }))
    localStorage.setItem('agnostr:v2:navigation_tray', JSON.stringify({width: 320, compact: true}))
    localStorage.setItem('agnostr:v2:conversation_tray', JSON.stringify({width: 480, compact: false}))
    localStorage.setItem('agnostr:v2:active_geohash', 'u4pr')
    localStorage.setItem('agnostr_bitchat_radar_mode', 'list')
  }
  const globalNotes = Array.from({ length: 42 }, (_, i) => ({
    rawEvent: finalizeEvent({
      kind: 1, created_at: Math.floor(Date.now() / 1000) - i,
      content: i < 2 ? `Night photo ${i} #moon` : `Day photo ${i}`,
      tags: i < 2 ? [['t', 'moon']] : [],
    }, secretKey),
  }))
  const fixture = { secret: Buffer.from(ownerKey).toString('hex'), hostPubkey: host.pubkey, globalNotes }
  await cdp('Page.addScriptToEvaluateOnNewDocument', { source: `(${setup})(${JSON.stringify(fixture)})` })
  if (mobile) {
    await cdp('Emulation.setDeviceMetricsOverride', { width: 320, height: 650, deviceScaleFactor: 1, mobile: true })
    await cdp('Emulation.setTouchEmulationEnabled', { enabled: true, maxTouchPoints: 1 })
  }
  base.hash = 'globe/9q'
  await cdp('Page.navigate', { url: base.href })
  const inspect = mobile => {
    const selector = mobile ? '[data-mtab-id]' : '[data-rail-nav]'
    return Array.from(document.querySelectorAll(selector), button => {
      const rect = button.getBoundingClientRect()
      return { label: button.textContent.trim().replace(/\d+\+?$/, ''), x: rect.x, y: rect.y,
        width: rect.width, height: rect.height, end: rect.right }
    })
  }
  const trigger = mobile ? '[data-mtab-id="apps"]' : '[data-rail-nav="aggregate"]'
  const labels = phone => phone
    ? ['Globe', 'People', 'Groups', 'Apps']
    : ['Globe', 'People', 'Agmail', 'Agwallet', 'Agora', 'Aggregate']
  await wait(selector => !!document.querySelector(selector), trigger)
  await wait(() => document.querySelector('[data-selected-geohash]')?.dataset.selectedGeohash === '9q')
  const before = await run(inspect, mobile)
  assert.deepEqual(before.map(b => b.label), labels(mobile))
  if (!mobile) assert.ok(await run(() => !!document.querySelector('[aria-label="Joined groups"] .ag-rail-add')))
  assert.ok(before.every(b => b.width >= 44 && b.height >= 43 && b.x >= 0 && b.end <= (mobile ? 320 : 1280)), JSON.stringify(before))
  const opener = () => run(() => document.querySelector('[data-mtab-id="apps"]').click())
  const selectApp = async (id, name) => {
    if (mobile) {
      await opener()
      await run(name => Array.from(document.querySelectorAll('.ag-launcher-sheet[open] .ag-launcher-option'))
        .find(el => el.querySelector('strong')?.textContent === name).click(), name)
    } else {
      await run(id => document.querySelector(`[data-rail-nav="${id}"]`).click(), id)
    }
  }
  const alerts = selector => ({
    dot: !!document.querySelector(selector + ' .ag-launcher-dot'),
    counts: Array.from(document.querySelectorAll('.ag-launcher-sheet[open] .ag-launcher-badge'), badge =>
      [badge.closest('button').querySelector('strong').textContent, badge.textContent]),
    label: document.querySelector(selector).getAttribute('aria-label'),
  })
  if (mobile) {
    await run(() => {
      window.dockTestMap = document.querySelector('[data-selected-geohash]')
      window.dockTestHash = location.hash
      window.dockTestHistory = history.length
    })
    await opener()
    await wait(() => Boolean(document.querySelector('.ag-launcher-sheet[open]')))
    const opened = await run(() => ({
      unchanged: window.dockTestHash === location.hash && window.dockTestHistory === history.length &&
        window.dockTestMap === document.querySelector('[data-selected-geohash]'),
      names: Array.from(document.querySelectorAll('.ag-launcher-sheet[open] .ag-launcher-option strong'), e => e.textContent),
      focused: document.activeElement.getAttribute('aria-label'),
      utility: Array.from(document.querySelectorAll('.ag-launcher-sheet[open] .ag-launcher-utilities button'), e => e.textContent.trim()),
    }))
    assert.equal(opened.unchanged, true)
    assert.deepEqual(opened.names, ['Agmail', 'Agwallet', 'Agora', 'Aggregate'])
    assert.equal(opened.focused, 'Close Apps')
    assert.deepEqual(await run(alerts, trigger), {
      dot: true, counts: [['Aggregate', '1']], label: 'Apps, Aggregate 1 host update ready',
    })
    assert.deepEqual(opened.utility.slice(0, 2), ['Search', 'Settings'])
    assert.deepEqual(await run(inspect, mobile), before)
    const key = { key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 }
    await cdp('Input.dispatchKeyEvent', { type: 'rawKeyDown', ...key })
    await cdp('Input.dispatchKeyEvent', { type: 'keyUp', ...key })
    await wait(() => !document.querySelector('.ag-launcher-sheet[open]'))
    await wait(selector => document.activeElement === document.querySelector(selector), trigger)
    assert.equal(await run(() => window.dockTestHash === location.hash && window.dockTestMap === document.querySelector('[data-selected-geohash]')), true)
  } else {
    assert.equal(await run(() => document.querySelector('.ag-launcher-sheet') === null), true)
    assert.deepEqual(await run(selector => {
      const button = document.querySelector(selector)
      return [button.getAttribute('aria-label'), button.querySelector('.ag-rail-badge').innerText]
    }, trigger), ['Aggregate, 1 host update ready', '1'])
  }
  await selectApp('mail', 'Agmail')
  await wait(() => location.hash === '#mail' && !document.querySelector('.ag-launcher-sheet[open]'))
  assert.deepEqual(await run(inspect, mobile), before)
  if (mobile) {
    await opener()
    assert.equal(await run(() => document.querySelector('.ag-launcher-sheet[open] [aria-current="page"] strong')?.textContent), 'Agmail')
    await run(() => document.querySelector('.ag-launcher-sheet[open] button[aria-label="Close Apps"]').click())
  } else {
    assert.ok(await run(() => !!document.querySelector('[data-rail-nav="mail"][aria-current="page"]')))
  }
  await run(selector => document.querySelector(selector).click(), mobile ? '[data-mtab-id="dms"]' : '[data-rail-nav="people"]')
  await wait(() => location.hash === '#people')
  assert.deepEqual(await run(inspect, mobile), before)
  if (!mobile) {
    const checkWidths = async rail => {
      await wait(() => document.querySelector('.ag-conv-pane')?.offsetWidth === 240)
      assert.deepEqual(await run(() => ({
        rail: document.querySelector('.ag-app-rail').offsetWidth,
        label: !!document.querySelector('[data-rail-nav="people"] .ag-rail-app-label').offsetWidth,
        handles: document.querySelectorAll('.ag-tray-divider, [role="separator"][aria-orientation="vertical"]').length,
      })), { rail, label: rail === 192, handles: 0 })
    }
    await checkWidths(192)
    for (const width of [1600, 1141, 1140, 867, 868]) {
      await cdp('Emulation.setDeviceMetricsOverride', { width, height: 850, deviceScaleFactor: 1, mobile: false })
      await wait(phone => Boolean(document.querySelector(phone ? '[data-mtab-id="apps"]' : '.ag-rail-add')), width === 867)
      assert.deepEqual((await run(inspect, width === 867)).map(b => b.label), labels(width === 867))
      if (width !== 867) await checkWidths(width > 1140 ? 192 : 64)
    }
    assert.equal(await run(selector => document.querySelector(selector + ' .ag-rail-badge').innerText, trigger), '1')
  }
  await selectApp('agora', 'Agora')
  await wait(() => location.hash === '#agora' && !!document.querySelector('.ag-agora-shell'))
  assert.ok(await run(selector => document.querySelector(selector).getAttribute('aria-current') === 'page', mobile ? trigger : '[data-rail-nav="agora"]'))
  assert.ok(await run(() => {
    const tabs = document.querySelector('.ag-agora-tabs')
    return tabs.clientWidth >= tabs.scrollWidth && !!tabs.querySelector('[aria-current="page"]')
  }))
  await run(() => Array.from(document.querySelectorAll('.ag-agora-tabs button'))
    .find(button => button.textContent === 'Global').click())
  await wait(() => document.querySelector('.ag-agora-tabs [aria-current="page"]')?.textContent === 'Global')
  const openSearch = async () => {
    if (mobile) {
      await run(() => document.querySelector('.ag-agora-mobile-discover-btn').click())
      await wait(() => document.querySelector('.ag-agora-right.open')?.getBoundingClientRect().right <= innerWidth + 1)
    }
    await run(() => document.querySelector('.ag-agora-search-input').focus())
  }
  const press = async (key, code) => {
    for (const type of ['rawKeyDown', 'keyUp']) {
      await cdp('Input.dispatchKeyEvent', { type, key, code: key, windowsVirtualKeyCode: code })
    }
  }
  const submitSearch = async text => {
    await openSearch()
    await cdp('Input.insertText', { text })
    await run(() => document.querySelector('.ag-agora-search-form').requestSubmit())
    await wait(() => window.pendingSearches.size > 0 &&
      document.querySelectorAll('.ag-agora-stream .ag-agora-card').length === 2 &&
      document.querySelector('.ag-agora-right').getBoundingClientRect().left >= (innerWidth <= 867 ? innerWidth - 1 : 0))
  }
  const assertCleared = async () => {
    await wait(() => document.querySelector('.ag-agora-tabs [aria-current="page"]')?.textContent === 'Global' &&
      document.querySelector('.ag-agora-search-input').value === '')
    assert.equal(await run(() => window.pendingSearches.size), 0)
    assert.equal(await run(() => document.querySelectorAll('.ag-agora-shell [aria-label="Clear search"]').length), 0)
  }
  const countCards = () => document.querySelectorAll('.ag-agora-stream .ag-agora-card').length
  const initialCount = await run(countCards)
  assert.ok(initialCount > 2 && initialCount < globalNotes.length)
  await submitSearch('moon')
  const clear = await run(() => {
    const buttons = document.querySelectorAll('.ag-agora-shell [aria-label="Clear search"]')
    const rect = buttons[0].getBoundingClientRect()
    return { x: rect.left + rect.width / 2, y: rect.top + rect.height / 2, count: buttons.length,
      native: document.querySelector('.ag-agora-search-input').type === 'search' }
  })
  assert.equal(clear.native, false)
  assert.equal(clear.count, 1)
  const { x, y } = clear
  if (mobile) {
    await cdp('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x, y }] })
    await cdp('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] })
  } else {
    for (const type of ['mousePressed', 'mouseReleased']) {
      await cdp('Input.dispatchMouseEvent', { type, x, y, button: 'left', clickCount: 1 })
    }
  }
  await assertCleared()
  assert.equal(await run(countCards), initialCount)
  const scrollTop = await run(() => {
    const stream = document.querySelector('.ag-agora-stream')
    stream.scrollTop = stream.scrollHeight
    return stream.scrollTop
  })
  await wait(count => document.querySelectorAll('.ag-agora-stream .ag-agora-card').length > count, initialCount)
  await submitSearch('#moon')
  await openSearch()
  await press('Escape', 27)
  await assertCleared()
  await wait(y => Math.abs(document.querySelector('.ag-agora-stream').scrollTop - y) < 2, scrollTop)
  await cdp('Input.insertText', { text: 'moon' })
  await run(() => document.querySelector('.ag-agora-search-form').requestSubmit())
  await wait(() => window.pendingSearches.size > 0 && !document.querySelector('.ag-agora-tabs'))
  await openSearch()
  await run(() => document.querySelector('.ag-agora-search-input').select())
  await press('Backspace', 8)
  await assertCleared()
  if (mobile) await run(() => document.querySelector('.ag-agora-right .ag-agora-drawer-close').click())
  console.log('PASS Agora search, one clear control, cancellation, keyboard clearing, feed batches and scroll restoration')
  await run(() => document.querySelector('.ag-agora-filter-toggle').click())
  await wait(() => !!document.querySelector('.ag-agora-feed-filters'))
  await selectApp('aggregate', 'Aggregate')
  await wait(() => !!document.querySelector('.ag-agg-device-card.is-offline'))
  const setupCount = () => document.querySelectorAll('.ag-agg-setup-btn').length
  assert.equal(await run(setupCount), 1)
  const aggregateNav = () => Array.from(document.querySelectorAll('.ag-agg-sections button'), button => {
    const rect = button.getBoundingClientRect()
    return { label: button.textContent, x: rect.x, y: rect.y, width: rect.width, height: rect.height }
  })
  const computersNav = await run(aggregateNav)
  assert.deepEqual(computersNav.map(button => button.label), ['Computers', 'Personal Cloud'])
  assert.ok(computersNav[1].width >= computersNav[0].width - 1 && computersNav[1].height >= 44)
  assert.ok(await run(() => Array.from(document.querySelectorAll('.ag-agg-sections button'))
    .every(button => button.clientWidth >= button.scrollWidth && button.getBoundingClientRect().right <= innerWidth)))
  for (const selector of ['.ag-agg-pair-btn', '[aria-label="Join with link"]']) {
    await run(selector => document.querySelector(selector).click(), selector)
    await wait(() => document.activeElement === document.querySelector('.ag-agg-dialog[open] input'))
    assert.ok(await run(() => document.querySelector('.ag-agg-dialog button[type=submit]').disabled))
    await press('Escape', 27)
    await wait(() => !document.querySelector('.ag-agg-dialog'))
  }
  await run(() => document.querySelector('.ag-agg-updates').click())
  await wait(() => document.querySelector('#ag-agg-updates')?.innerText.includes('Saved workstation'))
  await run(() => document.querySelector('.ag-agg-updates').click())
  assert.ok(await run(() => Array.from(document.querySelectorAll('.ag-agg-device-details')).every(el => el.hidden)))
  await run(() => document.querySelector('.ag-agg-device-card:has(.ag-agg-update-mark) .ag-agg-device-toggle').click())
  await wait(() => document.querySelector('.ag-agg-device-details:not([hidden]) .ag-agg-update-btn')?.disabled)
  await run(() => document.querySelector('[aria-label="Rename Saved workstation"]').click())
  await wait(() => document.querySelector('.ag-agg-rename-form input')?.value === 'Saved workstation')
  await run(() => document.querySelector('[aria-label="Cancel rename"]').click())
  await run(() => document.querySelector('[aria-label="Revoke Saved workstation"]').click())
  await wait(() => !!document.querySelector('.ag-agg-remove-confirm'))
  await run(() => document.querySelector('.ag-agg-remove-confirm button').click())
  await run(() => document.querySelector('.ag-agg-device-toggle[aria-expanded=true]').click())
  assert.equal(await run(() => document.querySelectorAll('.ag-agg-device-card').length), 2)
  assert.equal(await run(() => document.querySelectorAll('.ag-agg-device-card .ag-agg-update-btn').length), 1)
  assert.equal(await run(() => /Mark as this computer|Not this computer/.test(document.body.innerText)), false)
  const selectSection = name => run(label => Array.from(document.querySelectorAll('.ag-agg-sections button'))
    .find(button => button.textContent === label).click(), name)
  const inspectCloud = async () => {
    await selectSection('Personal Cloud')
    await wait(() => !!document.querySelector('.ag-cloud input[type=file]'))
    assert.deepEqual(await run(aggregateNav), computersNav)
    assert.equal(await run(() => document.querySelector('.ag-agg-sections [aria-pressed=true]').textContent), 'Personal Cloud')
    assert.ok(await run(() => document.querySelector('.ag-agg-header-actions').innerText.includes('File shares')))
    assert.equal(await run(() => location.hash), '#aggregate')
    assert.equal(await run(() => !!document.querySelector('.ag-agg-device-card')), false)
    assert.equal(await run(() => document.querySelector('.ag-cloud').scrollWidth > document.querySelector('.ag-cloud').clientWidth + 1), false)
    return run(() => Array.from(document.querySelectorAll('.ac-device strong'), el => el.textContent))
  }
  assert.deepEqual(await inspectCloud(), ['This device', 'Phone', 'Saved workstation'])
  await selectSection('Computers')
  await wait(() => !!document.querySelector('.ag-agg-device-card'))
  const setLocalRecord = keys => {
    const key = 'agnostr:v1:aggregate_local_hosts'
    const newValue = JSON.stringify(keys)
    localStorage.setItem(key, newValue)
    window.dispatchEvent(new StorageEvent('storage', { key, newValue }))
  }
  if (!mobile) {
    await run(setLocalRecord, [host.pubkey])
    await wait(() => !!document.querySelector('.ag-agg-device-card.is-local'))
    assert.equal(await run(setupCount), 0)
    assert.ok(await run(() => !!document.querySelector('.ag-agg-device-card .ag-agg-update-btn')))
    assert.deepEqual(await inspectCloud(), ['Saved workstation', 'Phone'])
    assert.equal(await run(() => document.querySelectorAll('.ac-libraries button').length), 2)
    assert.equal(await run(() => document.querySelector('.ac-libraries button[aria-pressed=true]').textContent), 'This browser')
    assert.match(await run(() => document.querySelector('.ac-libraries button:disabled').textContent), /Offline/)
    await run(() => window.dispatchEvent(new Event('agnostr:back', { cancelable: true })))
    await wait(() => !!document.querySelector('.ag-agg-device-card.is-local'))
    await run(setLocalRecord, [])
    await wait(() => !document.querySelector('.ag-agg-device-card.is-local'))
    assert.equal(await run(setupCount), 1)

    // Simulate a host coming online after a fresh browser has synced the owner's computer list.
    const sendHostEvent = async payload => {
      const template = await buildAggregateSignalTemplate({
        senderMaterial: host, targetPubkey: getPublicKey(ownerKey), payload: { ...payload, v: 1, ts: Date.now() },
      })
      await run(event => {
        for (const [id, socket] of window.hostSubscriptions) {
          socket.dispatchEvent(new MessageEvent('message', { data: JSON.stringify(['EVENT', id, event]) }))
        }
      }, finalizeEvent(template, secretKey))
    }
    const sdp = 'v=0\r\na=fingerprint:sha-256 ' + Array(32).fill('ab').join(':') + '\r\n'
    const os = await run(sdp => {
      window.hostEvents.clear()
      window.hostOps = []
      window.RTCPeerConnection = class {
        iceGatheringState = 'complete'
        createDataChannel() {
          const channel = {
            readyState: 'open',
            close() {},
            send(raw) {
              const { op } = JSON.parse(raw)
              window.hostOps.push(op)
              const bytes = new TextEncoder().encode(JSON.stringify({ sameMachine: true }))
              channel.onmessage({ data: JSON.stringify({ ok: true, size: bytes.length }) })
              channel.onmessage({ data: bytes.buffer })
            },
          }
          return this.channel = channel
        }
        async createOffer() { return { sdp, type: 'offer' } }
        async setLocalDescription(desc) { this.localDescription = desc }
        async setRemoteDescription() { this.channel.onopen() }
        close() {}
      }
      return navigator.platform.startsWith('Win') ? 'windows' : navigator.platform.startsWith('Linux') ? 'linux' : 'macos'
    }, sdp)
    await sendHostEvent({ type: 'presence', deviceId: '123456789abcdef0', name: 'Saved workstation',
      os, version: LATEST_AGGREGATE_HOST_VERSION, capabilities: ['locality-v1', 'cloud-disabled'], displays: [], busy: false })
    await wait(() => window.hostEvents.size > 0)
    const outgoing = await run(() => Array.from(window.hostEvents.values()))
    const signals = await Promise.all(outgoing.map(event => parseAggregateSignalEvent(event, host)))
    const offer = signals.find(event => event?.payload.type === 'cloud-offer')
    assert.equal(offer?.senderPubkey, getPublicKey(ownerKey))
    await sendHostEvent({ type: 'cloud-answer', sessionId: offer.payload.sessionId, sdp })
    await wait(() => !!document.querySelector('.ag-agg-device-card.is-local'))
    assert.equal(await run(setupCount), 0)
    assert.deepEqual(await inspectCloud(), ['Saved workstation', 'Phone'])
    assert.deepEqual(await run(() => window.hostOps), ['locality'])
    assert.deepEqual(await run(() => JSON.parse(localStorage.getItem('agnostr:v1:aggregate_local_hosts'))), [host.pubkey])
  }
  const openAppearance = async () => {
    if (mobile) {
      await opener()
      await run(() => Array.from(document.querySelectorAll('.ag-launcher-sheet[open] .ag-launcher-utilities button'))
        .find(button => button.textContent.trim() === 'Settings').click())
    } else {
      await run(() => document.querySelector('.ag-rail-util[aria-label="Settings"]').click())
    }
    await wait(() => !!document.querySelector('.ag-set-nav-label'))
    await run(() => Array.from(document.querySelectorAll('.ag-set-nav-label'))
      .find(label => label.textContent === 'Appearance').closest('button').click())
    await wait(() => !!document.querySelector('.ag-accent-options'))
  }
  const fill = () => document.documentElement.style.getPropertyValue('--accent-fill')
  assert.equal(await run(fill), '#64A5FF')
  await openAppearance()
  await run(() => document.querySelector('.ag-accent-options [aria-label="Lime"]').click())
  await wait(() => document.querySelector('.ag-accent-custom input').value === '#d0fa68')
  assert.equal(await run(fill), '#D0FA68')
  await run(() => {
    const input = document.querySelector('.ag-accent-custom input')
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(input, '#126abc')
    input.dispatchEvent(new Event('input', { bubbles: true }))
  })
  await wait(() => JSON.parse(localStorage.getItem('agnostr:v2:settings')).accentColor === '#126ABC')
  // Reload without outdated hosts to check that the Alerts shortcut alone never creates a dot.
  await run(() => localStorage.setItem('agnostr:v1:aggregate_hosts', '[]'))
  await cdp('Page.reload')
  await wait(selector => !!document.querySelector(selector) && !document.querySelector('.ag-accent-options'), trigger)
  assert.equal(await run(fill), '#126ABC')
  if (mobile) {
    await opener()
    assert.deepEqual(await run(alerts, trigger), { dot: false, counts: [], label: 'Apps' })
    await run(() => document.querySelector('.ag-launcher-sheet[open] .ag-launcher-close').click())
  } else {
    assert.equal(await run(selector => !!document.querySelector(selector + ' .ag-rail-badge'), trigger), false)
  }
  await openAppearance()
  await run(() => document.querySelector('.ag-accent-custom button').click())
  await wait(() => document.documentElement.style.getPropertyValue('--accent-fill') === '#64A5FF')
  assert.equal(await run(() => JSON.parse(localStorage.getItem('agnostr:v2:settings')).accentColor), undefined)
  console.log(`PASS ${mobile ? '320px phone' : 'desktop'}: dock layout, app alerts, workspace navigation, accent persistence and reset`)
} finally {
  ws?.close()
  if (chrome.exitCode === null) {
    const closed = new Promise(resolve => chrome.once('exit', resolve))
    chrome.kill()
    await closed
  }
  rmSync(dir, { recursive: true, force: true, maxRetries: 2 })
}
