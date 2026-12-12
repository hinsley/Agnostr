import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createHash } from 'node:crypto'
import { resolveEpochBundlePayload } from '../src/lib/secureGroupV2.ts'
import {
  earlierGroupFilters, groupChatFilters, groupHistoryCursor,
} from '../src/lib/groupRetrieval.ts'
import { watchRelayRead } from '../src/lib/relayRead.ts'
import { loadServerChannelMessages, saveServerChannelMessages } from '../src/lib/storage.ts'

test('quiet groups and every known key get message history independently of reactions', () => {
  const tags = Array.from({ length: 75 }, (_, i) => String(i))
  const filters = groupChatFilters(tags, 9, 20007)
  assert.deepEqual(filters.filter(f => f.kinds.includes(9)).flatMap(f => f['#t']), tags)
  assert.equal(filters.length, 6)
  assert.ok(filters.every(f => f['#t'].length <= 32 && f.kinds.length === 1))
  assert.ok(filters.every(f => f.kinds.includes(9) ? f.since === undefined : f.since > 0))
  const older = earlierGroupFilters(filters, 9, 4444)
  assert.deepEqual(older.flatMap(f => f['#t']), tags)
  assert.ok(older.every(f => f.until === 4444 && f.kinds[0] === 9 && !f.since))
})

test('an old cache and a sparse relay do not move paging past an offline gap', () => {
  const cursor = groupHistoryCursor()
  for (let i = 249; i >= 0; i--) cursor.observe('a', { created_at: 500 + i, id: String(i) }, false)
  cursor.observe('b', { created_at: 1, id: 'cached' }, true)
  cursor.finish('a')
  cursor.finish('b')
  assert.equal(cursor.until(1), 500)
  cursor.advance(500, 420)
  cursor.observe('a', { created_at: 900, id: 'live' }, false)
  cursor.finish('a')
  assert.equal(cursor.until(1), 420)
  cursor.advance(420, 420)
  assert.equal(cursor.until(1), 419)
  cursor.reset('a')
  cursor.observe('a', { created_at: 830, id: 'after reconnect' }, false)
  cursor.finish('a')
  assert.equal(cursor.until(1), 830)
})

function fixture(t) {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 10000 })
  globalThis.document = Object.assign(new EventTarget(), { hidden: false })
  globalThis.window = new EventTarget()
  let listeners
  const statuses = []
  const events = []
  const retries = []
  let unsubscribed = 0
  const read = watchRelayRead({
    subscribe(id, relays, filters, handlers) {
      listeners = handlers
      return () => unsubscribed++
    },
    retrySubscription(id, relays) {
      assert.equal(id, 'read')
      retries.push([...relays].sort())
    },
  }, 'read', ['a', 'b', 'c'], [], { onEvent: e => events.push(e) }, status => statuses.push(status))
  t.after(() => {
    read.stop()
    delete globalThis.window
    delete globalThis.document
  })
  return { read, listeners, statuses, events, retries, stopped: () => unsubscribed }
}

test('only missing or closed subscriptions retry, with bounded attempts and late recovery', t => {
  const { listeners, statuses, retries, events, read } = fixture(t)
  listeners.onEose('a')
  listeners.onEose('a')
  t.mock.timers.tick(6000)
  assert.deepEqual(statuses, ['waiting'])
  assert.deepEqual(retries, [['b', 'c']])
  listeners.onEose('b')
  listeners.onClosed('a')
  t.mock.timers.tick(15000)
  assert.deepEqual(retries.at(-1), ['a', 'c'])
  listeners.onEose('a')
  for (let i = 0; i < 8; i++) t.mock.timers.tick(40000)
  assert.ok(retries.length <= 4)
  assert.deepEqual(retries.at(-1), ['c'])
  listeners.onEvent('late', 'c')
  read.received()
  listeners.onEose('c')
  assert.deepEqual(events, ['late'])
  assert.equal(statuses.at(-1), 'ready')
  for (const relay of ['a', 'b', 'c']) listeners.onClosed(relay)
  assert.equal(statuses.at(-1), 'waiting')
  t.mock.timers.tick(6000)
  assert.deepEqual(retries.at(-1), ['a', 'b', 'c'])
})

test('suspending a phone pauses retries, reconnects refresh, and a stopped view stays stopped', t => {
  const { read, listeners, retries, statuses, stopped, events } = fixture(t)
  document.hidden = true
  document.dispatchEvent(new Event('visibilitychange'))
  t.mock.timers.tick(60000)
  assert.equal(retries.length, 0)
  document.hidden = false
  document.dispatchEvent(new Event('visibilitychange'))
  assert.equal(retries.length, 1)
  window.dispatchEvent(Object.assign(new Event('pageshow'), { persisted: true }))
  assert.equal(retries.length, 1)
  window.dispatchEvent(new Event('offline'))
  assert.equal(statuses.at(-1), 'waiting')
  window.dispatchEvent(new Event('online'))
  assert.equal(retries.length, 2)
  assert.equal(statuses.at(-1), 'loading')
  read.stop()
  read.refresh()
  listeners.onEvent('stale', 'c')
  window.dispatchEvent(new Event('online'))
  t.mock.timers.tick(60000)
  assert.deepEqual(events, [])
  assert.equal(stopped(), 1)
  assert.equal(retries.length, 2)
})

test('storage isolates channels, drops malformed rows, merges edits and retains recent rows under quota pressure', t => {
  let stored = ''
  let maxRows = Infinity
  const original = Object.getOwnPropertyDescriptor(globalThis, 'localStorage')
  Object.defineProperty(globalThis, 'localStorage', {
    configurable: true,
    value: {
      getItem: () => stored,
      setItem(key, value) {
        if (JSON.parse(value).length > maxRows) throw new Error('quota')
        stored = value
      },
    },
  })
  t.after(() => {
    if (original) Object.defineProperty(globalThis, 'localStorage', original)
    else delete globalThis.localStorage
  })
  const row = { id: 'a', pubkey: 'a'.repeat(64), serverId: 'id', channelId: 'one', createdAt: 1, content: 'original' }
  stored = JSON.stringify([
    row, null, { id: 'malformed', content: 'bad' }, { ...row, id: 'wrong', channelId: 'two' },
    { ...row, id: 'bad-key', pubkey: {} }, { ...row, content: 'corrected', editedAt: 2 },
  ])
  const rows = loadServerChannelMessages('id', 'one')
  assert.deepEqual(rows.map(r => r.content), ['corrected'])
  assert.deepEqual(rows[0].reactions, [])
  maxRows = 2
  saveServerChannelMessages('id', 'one', Array.from({ length: 8 }, (_, i) => ({ ...row, id: String(i), createdAt: i + 1 })))
  assert.deepEqual(loadServerChannelMessages('id', 'one').map(r => r.id), ['6', '7'])
  maxRows = 0
  saveServerChannelMessages('id', 'one', [row])
  assert.deepEqual(loadServerChannelMessages('id', 'one').map(r => r.id), ['6', '7'])
})

test('a relay that closes every completed request cannot keep a retry loop running', t => {
  const { listeners, retries } = fixture(t)
  for (const relay of ['a', 'b', 'c']) listeners.onEose(relay)
  for (let i = 0; i < 10; i++) {
    listeners.onClosed('a')
    t.mock.timers.tick(35000)
    listeners.onEose('a')
  }
  assert.deepEqual(retries, [['a'], ['a'], ['a']])
})

test('encrypted group state falls back to a verified mirror and honors cancellation', async () => {
  const bytes = new TextEncoder().encode(JSON.stringify({
    v: 2, epoch: 4, rev: 12, stateCiphertext: 'ciphertext', slots: { key: 'encrypted' },
  }))
  const parsedBundle = { envelope: {
    epoch: 4, rev: 12, blobSha256: createHash('sha256').update(bytes).digest('hex'),
    blobUrls: ['https://one.invalid/state', 'https://two.invalid/state'],
  } }
  const requests = []
  const fetchBytes = async url => {
    requests.push(url)
    return requests.length === 1 ? bytes.slice(1) : bytes
  }
  const result = await resolveEpochBundlePayload({ parsedBundle, fetchBytes })
  assert.deepEqual(requests, parsedBundle.envelope.blobUrls)
  assert.deepEqual(result, { stateCiphertext: 'ciphertext', slots: { key: 'encrypted' } })
  const cancelled = await resolveEpochBundlePayload({ parsedBundle, fetchBytes, signal: AbortSignal.abort() })
  assert.equal(cancelled, null)
  assert.equal(requests.length, 2)
})
