import assert from 'node:assert/strict'
import { fileURLToPath } from 'node:url'
import { setImmediate } from 'node:timers/promises'
import test from 'node:test'
import { runInNewContext } from 'node:vm'
import { build } from 'esbuild'

const bundle = await build({
  entryPoints: [fileURLToPath(new URL('../src/sw.ts', import.meta.url))],
  bundle: true,
  format: 'iife',
  write: false,
  plugins: [{
    name: 'workbox-route-stub',
    setup(builder) {
      builder.onResolve({ filter: /^workbox-/ }, ({ path }) => ({ path, namespace: 'test-workbox' }))
      builder.onLoad({ filter: /.*/, namespace: 'test-workbox' }, () => ({
        contents: `
          export class CacheableResponsePlugin {}
          export class ExpirationPlugin {}
          export class NavigationRoute {}
          export class CacheFirst {}
          export function cleanupOutdatedCaches() {}
          export function createHandlerBoundToURL() {}
          export function precacheAndRoute() {}
          export function registerRoute() {}
        `,
      }))
    },
  }],
})

const scope = 'https://app.test/agnostr/'
const recipientPubkey = 'a'.repeat(64)
const deliveryEventId = 'b'.repeat(64)
const testId = 'cd'.repeat(16)
const dm = {
  title: 'New DM',
  body: 'encrypted preview',
  tag: 'test-room-tag',
  data: { category: 'dm', recipientPubkey, deliveryEventId },
}
const testPush = {
  title: 'Agnostr Test Push',
  body: 'test',
  forceShow: true,
  data: { category: 'test', recipientPubkey, testId },
}

function worker({ hasWindow = true, existing = [], show, findWindows, findNotifications, prefs } = {}) {
  const listeners = new Map()
  const notifications = []
  const opened = []
  const messages = []
  const outsideMessages = []
  const warnings = []
  const inScope = {
    url: scope,
    visibilityState: 'visible',
    focused: true,
    async focus() { return this },
    postMessage: (msg, ports) => {
      messages.push({ ...msg })
      ports?.[0]?.postMessage('received')
    },
  }
  const sibling = {
    ...inScope,
    url: 'https://app.test/other-page/',
    postMessage: (msg) => outsideMessages.push({ ...msg }),
  }
  const self = {
    __WB_MANIFEST: [],
    addEventListener: (kind, onEvent) => listeners.set(kind, onEvent),
    navigator: {},
    clients: {
      openWindow: async url => { opened.push(url) },
      matchAll: findWindows ?? (async () => hasWindow ? [inScope, sibling] : []),
    },
    registration: {
      scope,
      getNotifications: findNotifications ?? (async () => existing),
      showNotification: async (title, options) => {
        notifications.push({ title, options })
        await show?.(title, options)
      },
    },
  }
  runInNewContext(bundle.outputFiles[0].text, {
    self, URL, setTimeout, clearTimeout, Error, MessageChannel, TextEncoder, btoa,
    indexedDB: prefs && {
      open: () => {
        const request = {}
        const tx = {
          objectStore: () => ({
            get: key => {
              const read = { result: key === recipientPubkey ? prefs : undefined }
              queueMicrotask(() => { read.onsuccess(); tx.oncomplete() })
              return read
            },
          }),
        }
        request.result = { transaction: () => tx, close() {} }
        queueMicrotask(() => request.onsuccess())
        return request
      },
    },
    console: { warn: (...args) => warnings.push(args) },
  })
  function emit(type, data) {
    let pending
    listeners.get(type)({ data, waitUntil: (promise) => { pending = promise } })
    assert.ok(pending, `the ${type} handler must keep itself alive`)
    return pending
  }
  return {
    push: (payload) => emit('push', { json: () => payload }),
    malformed: () => emit('push', { json: () => { throw Error('unreadable') } }),
    rotate: () => emit('pushsubscriptionchange'),
    click(data, action = '') {
      let pending
      listeners.get('notificationclick')({
        action, notification: { data, close() {} }, waitUntil: promise => { pending = promise },
      })
      return pending
    },
    opened,
    notifications, messages, outsideMessages, warnings,
  }
}

test('focused window is not proof of notification display', async () => {
  const sw = worker()
  await sw.push(dm)
  assert.equal(sw.notifications.length, 1)
  assert.equal(sw.notifications[0].options.renotify, true)
  assert.equal(sw.notifications[0].title, 'New Encrypted DM')
  assert.equal(sw.notifications[0].options.body, 'Open Agnostr to read your private message.')
  assert.equal(sw.messages.length, 1)
  assert.equal(sw.messages[0].type, 'agnostr-profile-push')
  assert.equal('body' in sw.messages[0], false)
  assert.equal(sw.outsideMessages.length, 0)
})

test('an exact displayed event can be replaced without a second alert', async () => {
  const sw = worker({ existing: [{
    title: 'Already displayed',
    body: 'existing body',
    tag: 'local-event-tag',
    data: { ...dm.data, peerPubkey: 'f'.repeat(64) },
  }] })
  await sw.push(dm)
  const [{ title, options }] = sw.notifications
  assert.equal(title, 'New Encrypted DM')
  assert.equal(options.tag, 'local-event-tag')
  assert.equal(options.body, 'Open Agnostr to read your private message.')
  assert.equal(options.renotify, false)
  assert.equal(options.silent, true)
  assert.equal(options.vibrate, undefined)
  assert.equal(options.data.tag, options.tag)
  assert.equal(options.data.peerPubkey, 'f'.repeat(64))
})

test('neither a room tag nor another profile proves an exact match', async () => {
  for (const data of [
    { ...dm.data, deliveryEventId: 'd'.repeat(64) },
    { ...dm.data, recipientPubkey: 'e'.repeat(64) },
    { ...dm.data, deliveryEventId: undefined },
    { ...dm.data, category: 'agmail' },
  ]) {
    const sw = worker({ existing: [{ title: 'Previous', tag: dm.tag, data }] })
    await sw.push(dm)
    assert.equal(sw.notifications[0].title, 'New Encrypted DM')
    assert.equal(sw.notifications[0].options.renotify, true)
  }
})

test('closed app and unavailable app-window discovery still show native notifications', async () => {
  for (const setup of [
    { hasWindow: false },
    { findWindows: async () => { throw Error('unavailable') } },
    { findWindows: () => new Promise(() => {}) },
  ]) {
    const sw = worker(setup)
    await sw.push(dm)
    assert.equal(sw.notifications.length, 1)
    assert.equal(sw.messages.length, 0)
  }
})

test('notification lookup failure or timeout never suppresses native display', async () => {
  for (const findNotifications of [
    async () => { throw Error('unavailable') },
    () => new Promise(() => {}),
  ]) {
    const sw = worker({ findNotifications })
    await sw.push(dm)
    assert.equal(sw.notifications.length, 1)
    assert.equal(sw.notifications[0].options.renotify, true)
  }
})

test('native API rejecting optional presentation hints falls back without losing routing', async () => {
  const sw = worker({ show: (_title, options) => {
    if (options.actions || options.icon) throw Error('unsupported options')
  } })
  await sw.push({
    title: 'Incoming call',
    data: { category: 'dm-call', recipientPubkey, callId: 'call-id' },
  })
  assert.equal(sw.notifications.length, 2)
  assert.equal(sw.notifications[1].options.data.callId, 'call-id')
  assert.equal(sw.notifications[1].options.tag, 'agnostr-call-call-id')
  assert.ok(sw.messages.some((msg) => msg.type === 'agnostr-incoming-call-ring'))
})

test('forced test receipt arrives only after display, not for other pages in the origin', async () => {
  let allowDisplay
  const nativeDisplay = new Promise((resolve) => { allowDisplay = resolve })
  const sw = worker({ show: () => nativeDisplay })
  const pending = sw.push(testPush)
  await setImmediate()
  assert.equal(sw.notifications.length, 1)
  assert.equal(sw.notifications[0].options.tag, `agnostr-test-${testId}`)
  assert.equal(sw.messages.length, 0)
  allowDisplay()
  await pending
  assert.deepEqual(sw.messages, [{ type: 'agnostr:push-test-receipt', testId, displayed: true }])
  assert.equal(sw.outsideMessages.length, 0)
})

test('a failed native test and retry yield a negative receipt without content', async () => {
  const sw = worker({ show: () => {
    const err = new Error('private provider response not for telemetry')
    err.name = 'NotAllowedError'
    throw err
  } })
  await sw.push(testPush)
  assert.equal(sw.notifications.length, 2)
  assert.deepEqual(sw.messages, [{
    type: 'agnostr:push-test-receipt', testId, displayed: false,
    error: 'notification-permission-denied',
  }])
  assert.equal(sw.warnings.length, 1)
  assert.doesNotMatch(JSON.stringify(sw.warnings), /private|encrypted|endpoint/)
})

test('untrusted or malformed test correlation IDs never yield receipts', async () => {
  const sw = worker()
  await sw.push({ ...testPush, data: { ...testPush.data, testId: 'short' } })
  await sw.push({ ...testPush, data: { ...dm.data, testId } })
  assert.equal(sw.notifications.length, 2)
  assert.ok(sw.messages.every((msg) => msg.type !== 'agnostr:push-test-receipt'))
})

test('subscription rotation emits only reconciliation signal to app windows', async () => {
  const sw = worker()
  await sw.rotate()
  assert.deepEqual(sw.messages, [{ type: 'agnostr:push-subscription-changed' }])
  assert.equal(sw.outsideMessages.length, 0)
  assert.equal(sw.notifications.length, 0)
})

test('unreadable payloads and optional non-string fields get safe fallback display', async () => {
  const sw = worker()
  await sw.push(null)
  await sw.malformed()
  await sw.push({ data: { category: {}, peerPubkey: 42, serverId: { id: 'ignored' } } })
  assert.equal(sw.notifications.length, 3)
  assert.ok(sw.notifications.every(({ title, options }) => title === 'Agnostr' && options.data.category === 'activity'))
})

test('the foreground notification path does not re-alert after an exact push was displayed', async () => {
  const result = await build({
    entryPoints: [fileURLToPath(new URL('../src/lib/notifications.ts', import.meta.url))],
    bundle: true,
    format: 'cjs',
    write: false,
    plugins: [{
      name: 'foreground-browser-stubs',
      setup(builder) {
        builder.onResolve({ filter: /^\.\.\/hooks\/usePwa\.ts$/ }, ({ path }) => ({
          path,
          namespace: 'window-stubs',
        }))
        builder.onLoad({ filter: /.*/, namespace: 'window-stubs' }, () => ({
          contents: `
            export function getPwaSwRegistration() { return Promise.resolve(globalThis.appRegistration) }
          `,
        }))
      },
    }],
  })
  const module = { exports: {} }
  const appRegistration = {
    getNotifications: async () => [{ title: 'Previously displayed', tag: 'old-room-tag', data: dm.data }],
    notifications: [],
    async showNotification(title, options) { this.notifications.push({ title, options }) },
  }
  const localStorage = new Map()
  runInNewContext(result.outputFiles[0].text, {
    module,
    exports: module.exports,
    window: {},
    localStorage: { getItem: (key) => localStorage.get(key) ?? null },
    Notification: { permission: 'granted' },
    TextEncoder,
    TextDecoder,
    URL,
    setTimeout,
    clearTimeout,
    appRegistration,
  })
  const { showOsNotification } = module.exports
  assert.equal(await showOsNotification(dm), true)
  assert.equal(appRegistration.notifications.length, 0)
  assert.equal(await showOsNotification({
    ...dm,
    data: { ...dm.data, recipientPubkey: '2'.repeat(64) },
  }), true)
  assert.equal(appRegistration.notifications.length, 1)

  const privateText = { title: 'Private sender', body: 'Only on this device' }
  const input = { ...dm, dmPreview: privateText }
  const storageKey = 'agnostr:v2:notifications'
  const optIn = { enabled: true, dms: true, showPreviews: true, showDmPreviews: true }
  for (const prefs of [{ enabled: true, dms: true, showPreviews: true }, { ...optIn, showDmPreviews: 'true' }, { ...optIn, showPreviews: false }]) {
    localStorage.set(storageKey, JSON.stringify(prefs))
    assert.equal(await showOsNotification(input), true)
    assert.equal(appRegistration.notifications.length, 1)
  }
  localStorage.set(storageKey, JSON.stringify(optIn))
  assert.equal(await showOsNotification(input), true)
  const latest = appRegistration.notifications.at(-1)
  assert.equal(latest.title, privateText.title)
  assert.equal(latest.options.body, privateText.body)
  assert.equal(latest.options.silent, true)
  assert.equal(latest.options.renotify, false)
  assert.equal(latest.options.tag, 'old-room-tag')
  assert.equal(latest.options.data.localDmPreview, true)
  assert.equal(latest.options.data.body, undefined)

  let closed = 0
  appRegistration.getNotifications = async () => [
    { data: latest.options.data, close: () => { closed++ } },
    { data: dm.data, close: () => assert.fail('Generic DM notification must stay available') },
  ]
  localStorage.set(storageKey, JSON.stringify({ ...optIn, showDmPreviews: false }))
  await module.exports.closeDmPreviews()
  assert.equal(closed, 1)

  appRegistration.getNotifications = async () => [{ tag: 'anonymous', data: dm.data }]
  await showOsNotification({ ...dm, data: { ...dm.data, peerPubkey: '7'.repeat(64) } })
  const enriched = appRegistration.notifications.at(-1)
  assert.equal(enriched.options.silent, true)
  assert.equal(enriched.options.data.peerPubkey, '7'.repeat(64))
  assert.equal(enriched.options.data.localDmPreview, undefined)

  appRegistration.getNotifications = async () => []
  appRegistration.showNotification = async (title, options) => {
    if (options.icon) throw Error('unsupported presentation option')
    appRegistration.notifications.push({ title, options })
  }
  const group = { category: 'server-message', serverId: 'g', channelId: 'c', recipientPubkey }
  assert.equal(await showOsNotification({ ...dm, data: group }), true)
  assert.equal(appRegistration.notifications.at(-1).options.data.channelId, 'c')
})

test('call cancellation replaces the ring without leaving a silent-only push', async () => {
  const sw = worker()
  await sw.push({
    action: 'call-cancel',
    callId: 'test-call',
    data: { category: 'dm-call', recipientPubkey },
  })
  assert.deepEqual(sw.messages.map((message) => message.type), ['agnostr-incoming-call-cancel'])
  assert.equal(sw.outsideMessages.length, 0)
  assert.equal(sw.notifications.length, 1)
  const [{ title, options }] = sw.notifications
  assert.equal(title, 'Call ended')
  assert.equal(options.tag, 'agnostr-call-test-call')
  assert.equal(options.silent, true)
  assert.equal(options.renotify, false)
  assert.equal(options.data.category, 'dm')
  assert.equal(options.data.callId, undefined)
})

const peerPubkey = 'c'.repeat(64)
const group = {
  title: 'Alice', body: 'Meet at noon', tag: 'same-group',
  data: { category: 'server-message', serverId: 'g1', channelId: 'one', recipientPubkey, deliveryEventId },
}
const prefs = {
  showPreviews: true, dmPreviews: true, sound: true, vibration: false,
  groups: [{ id: 'g1', name: 'Cycling', channels: [{ id: 'one', name: 'rides' }] }],
}

test('a cold worker resolves group labels and keeps channels and profiles separate', async () => {
  const sw = worker({ prefs, hasWindow: false })
  await sw.push(group)
  await sw.push({ ...group, data: { ...group.data, channelId: 'two' } })
  await sw.push({ ...group, data: { ...group.data, recipientPubkey: peerPubkey } })
  assert.equal(new Set(sw.notifications.map(n => n.options.tag)).size, 3)
  const first = sw.notifications[0]
  assert.equal(first.title, 'Cycling · #rides')
  assert.equal(first.options.body, 'Alice · Meet at noon')
  assert.equal(first.options.vibrate, undefined)
  assert.doesNotMatch(JSON.stringify(sw.notifications[2]), /Cycling|Meet at noon|Alice/)
})

test('disabled previews and sound override delayed push content and prior displays', async () => {
  const sw = worker({
    prefs: { ...prefs, showPreviews: false, sound: false },
    existing: [{ ...group, tag: 'old' }],
  })
  await sw.push({ ...group, data: { ...group.data, isMention: true, callerNickname: 'Alice' } })
  await sw.push({ ...group, data: { category: 'agmail', recipientPubkey } })
  assert.equal(sw.notifications[0].title, 'New Direct Ping')
  assert.doesNotMatch(JSON.stringify(sw.notifications), /Cycling|Meet at noon|Alice/)
  assert.ok(sw.notifications.every(n => n.options.silent && !n.options.vibrate))
})

test('the worker preserves an exact locally decrypted preview only with current consent', async () => {
  const pokeId = '1234567890abcdef'
  const existing = [{
    title: 'Private sender', body: 'Decrypted text', tag: 'dm-local',
    data: { ...dm.data, peerPubkey, pokeId, localDmPreview: true },
  }]
  for (const dmPreviews of [true, false]) {
    const sw = worker({ existing, prefs: { ...prefs, dmPreviews } })
    await sw.push({ ...dm, data: { category: 'dm', peerPubkey, recipientPubkey, pokeId } })
    assert.equal(sw.notifications[0].options.silent, true)
    assert.equal(sw.notifications[0].title, dmPreviews ? 'Private sender' : 'New Encrypted DM')
    assert.equal(sw.notifications[0].options.data.deliveryEventId, deliveryEventId)
    assert.equal(Boolean(sw.notifications[0].options.data.localDmPreview), dmPreviews)
    await sw.push({ ...dm, data: { category: 'dm', peerPubkey: 'd'.repeat(64), recipientPubkey, pokeId } })
    assert.equal(sw.notifications[1].options.renotify, true)
    assert.doesNotMatch(JSON.stringify(sw.notifications[1]), /Decrypted|Private sender/)
  }
})

test('room calls open rooms and old call invites cannot wake or answer', async () => {
  const sw = worker()
  await sw.push({ data: { category: 'server-call', serverId: 'g1', recipientPubkey } })
  assert.deepEqual(Array.from(sw.notifications[0].options.actions, a => a.title), ['Open'])
  const expired = { category: 'dm-call', peerPubkey, recipientPubkey, callId: 'stale', expiresAt: Date.now() - 5 }
  await sw.push({ data: expired })
  assert.equal(sw.notifications[1].title, 'Missed call')
  assert.equal(sw.notifications[1].options.actions, undefined)
  assert.ok(sw.messages.every(m => m.type !== 'agnostr-incoming-call-ring'))
  await sw.click(expired, 'answer')
  assert.equal(sw.messages.at(-1).action, 'open')
})

test('an acknowledged in-scope window receives just the route and needs no second window', async () => {
  const sw = worker()
  await sw.click({ ...group.data, callerNickname: 'hidden', body: 'sensitive' })
  assert.equal(sw.messages[0].payload.channelId, 'one')
  assert.equal(sw.messages[0].payload.deliveryEventId, deliveryEventId)
  assert.doesNotMatch(JSON.stringify(sw.messages), /hidden|sensitive/)
  assert.equal(sw.opened.length, 0)
  assert.equal(sw.outsideMessages.length, 0)
})

test('out-of-scope, detached and unresponsive windows fall back to a scoped cold start', async () => {
  const outside = { url: 'https://app.test/unrelated/', async focus() { assert.fail() }, postMessage() { assert.fail() } }
  const detached = { url: scope, async focus() { return this }, postMessage() { throw Error('closed') } }
  for (const windows of [[], [outside], [outside, detached], [{ ...detached, postMessage() {} }]]) {
    const sw = worker({ findWindows: async () => windows })
    await sw.click({ ...group.data, callerNickname: 'hidden', body: 'sensitive' })
    assert.equal(sw.opened.length, 1)
    const url = new URL(sw.opened[0])
    assert.equal(url.origin + url.pathname, scope)
    const parsed = JSON.parse(Buffer.from(url.hash.slice('#notify='.length), 'base64url'))
    assert.deepEqual(parsed.payload, group.data)
  }
  const sw = worker({ hasWindow: false })
  await sw.click({ category: 'dm-call', callId: 'call', recipientPubkey, peerPubkey }, 'decline')
  assert.deepEqual(sw.opened, [])
})

test('blocked senders and untrusted callers cannot wake a phone or claim a new DM', async () => {
  for (const settings of [
    { ...prefs, blocked: [peerPubkey] },
    { ...prefs, calls: false },
    { ...prefs, trusted: [] },
    { ...prefs, enabled: false },
  ]) {
    const sw = worker({ prefs: settings })
    await sw.push({ title: 'Private caller', data: { category: 'dm-call', callId: 'a', peerPubkey, recipientPubkey } })
    const [{ title, options }] = sw.notifications
    assert.equal(title, 'Agnostr')
    assert.equal(options.silent, true)
    assert.equal(options.actions, undefined)
    assert.equal(options.data.peerPubkey, undefined)
    assert.equal(sw.messages.length, 0)
  }
})

test('a trusted caller can be answered from the matching, unexpired notification', async () => {
  const sw = worker({ prefs: { ...prefs, trusted: [peerPubkey] } })
  await sw.push({ data: { category: 'dm-call', peerPubkey, recipientPubkey, callId: 'ring' } })
  const [{ options }] = sw.notifications
  assert.deepEqual(Array.from(options.actions, a => a.action), ['answer', 'decline'])
  await sw.click(options.data, 'answer')
  assert.equal(sw.messages.at(-1).action, 'answer')
  assert.equal(sw.messages.at(-1).payload.callId, 'ring')
  assert.equal(sw.opened.length, 0)
})
