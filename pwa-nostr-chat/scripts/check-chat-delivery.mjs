import assert from 'node:assert/strict'
import { test } from 'node:test'
import { acceptChatEcho, chatRetries, publishChatWire } from '../src/lib/chatDelivery.ts'
import { KeyedFifoQueue, sortChannelMessagesWithPending, swapPendingWithSigned } from '../src/lib/sendQueue.ts'
import { generateSecretKey, getPublicKey } from 'nostr-tools'
import { createEncryptedDmEvent, decryptGiftWrapEvent } from '../src/lib/dmCrypto.ts'

import { ChatOutbox, OutboxPaused } from '../src/lib/chatOutbox.ts'
import { makeOutboxKey, openJob, sealJob } from '../src/lib/chatOutboxStorage.ts'

const fixture = (id, createdAt, deliveryStatus) => ({ id, createdAt, deliveryStatus })
test('pending and failed rows stay out of chronological wire order until confirmed', () => {
  const p = fixture('pending-bitchat-one', 900, 'sending')
  const q = fixture('pending-bitchat-two', 4, 'sending')
  const A = fixture('a', 15)
  const B = fixture('b', 15)
  const C = fixture('c', 16, 'sending')
  const swapped = swapPendingWithSigned([B, A, p, q], p.id, C, 'pending-bitchat-')
  assert.deepEqual(swapped.map(m => m.id), ['a', 'b', 'c', q.id])
  assert.equal(swapped[2].createdAt, 16, 'local optimistic timestamp must never overwrite the wire timestamp')
  const confirmed = acceptChatEcho(swapped, { ...C, deliveryStatus: undefined })
  assert.deepEqual(sortChannelMessagesWithPending(confirmed, 'pending-bitchat-').map(m => m.id), ['a', 'b', 'c', q.id])
  assert.equal(confirmed[2].deliveryStatus, 'sent')
  assert.deepEqual(sortChannelMessagesWithPending([fixture('d', 30, 'failed'), B, A], 'pending-bitchat-').map(m => m.id), ['a', 'b', 'd'])
})

test('retry reuses the original event, ignores double taps, and clears on acceptance', async () => {
  const queue = new KeyedFifoQueue()
  const updates = [], wire = { id: 'signed-original' }, payloads = []
  let success = 0
  const publish = () => {
    payloads.push(wire)
    return Promise.resolve(payloads.length === 1
      ? { acceptedRelays: [], rejectedRelays: [{ reason: 'timeout' }] }
      : { acceptedRelays: [], rejectedRelays: [{ reason: 'duplicate: already have this event' }] })
  }
  assert.equal(await publishChatWire({
    rowId: wire.id, publish, isCurrent: () => true, update: status => updates.push(status),
    queueRetry: retry => queue.enqueue('room', retry), onFailure: () => {}, onSuccess: () => ++success,
  }), false)
  assert.equal(chatRetries.has(wire.id), true)
  const firstTap = chatRetries.retry(wire.id)
  assert.equal(await chatRetries.retry(wire.id), false)
  assert.equal(await firstTap, true)
  assert.deepEqual(payloads, [wire, wire])
  assert.deepEqual(updates, ['sending', 'failed', 'sending', 'sent'])
  assert.equal(chatRetries.has(wire.id), false)
  assert.equal(success, 1)
})

test('a relay echo wins over a missing OK acknowledgment', async () => {
  let resolve
  const updates = []
  const id = 'late-echo'
  const run = publishChatWire({
    rowId: id, publish: () => new Promise(r => { resolve = r }), isCurrent: () => true,
    update: s => updates.push(s), queueRetry: retry => retry(), onFailure: () => assert.fail('false failure'),
  })
  assert.equal(acceptChatEcho([fixture(id, 16, 'sending')], fixture(id, 16))[0].deliveryStatus,'sent')
  resolve({ acceptedRelays: [], rejectedRelays: [{ reason: 'timeout' }] })
  assert.equal(await run, true)
  assert.deepEqual(updates, ['sending', 'sent'])
  assert.equal(chatRetries.has(id), false)
})

test('the first accepting relay confirms without waiting for slow relays', async () => {
  let finish
  const updates = []
  const id = 'first-ack'
  const run = publishChatWire({
    rowId: id, publish: (ack) => { ack(1); return new Promise(r => { finish = r }) },
    isCurrent: () => true, update: (status, count) => updates.push([status,count]),
    queueRetry: attempt => attempt(), onFailure: () => assert.fail('false failure'),
  })
  assert.equal(chatRetries.has(id),false)
  assert.deepEqual(updates,[['sending',0],['sent',1]])
  finish({ acceptedRelays: ['relay-one'], rejectedRelays: [{ reason: 'timeout' }] })
  assert.equal(await run,true)
})

test('DM sender and recipient share the same encrypted timestamp and message ID', async () => {
  const identity = () => {
    const secretKey = generateSecretKey()
    return { secretKey, pubkey: getPublicKey(secretKey), mode: 'local' }
  }
  const sender = identity(), recipient = identity()
  for (const protocol of ['nip17', 'bitchat']) {
    for (const content of ['short message', 'long message '.repeat(30)]) {
      const sent = await createEncryptedDmEvent({ content, recipientPubkey: recipient.pubkey,
        signer: sender, protocol, messageId: '0123456789abcdef' })
      const received = await decryptGiftWrapEvent(sent.event, recipient)
      assert.equal(received.content, content)
      assert.equal(received.timestampMs, sent.orderMs)
      assert.equal(received.id, sent.wireId)
      assert.ok(!sent.event.tags.some(tag => tag[0]==='agnostr-ms'), 'do not expose the private timestamp on the outer wrap')
    }
  }
})

function testStore() {
  const rows = new Map()
  return {
    rows,
    async load(owner) {
      return [...rows.values()].filter(row => row.owner === owner).map(row => structuredClone(row))
    },
    async write(row) {
      if ((rows.get(row.id)?.revision ?? 0) !== row.revision - 1) return false
      rows.set(row.id, structuredClone(row))
      return true
    },
    async remove(owner, id) {
      if (rows.get(id)?.owner === owner) rows.delete(id)
    },
    async clear(owner) {
      for (const row of rows.values()) if (!owner || row.owner === owner) rows.delete(row.id)
    },
  }
}
function draft(id, peer = 'peer') {
  return {
    owner: 'alice', id, destination: { kind: 'dm', peer, signer: 'alice', protocol: 'nip17', geohash: '9q' },
    label: 'Secret recipient', body: 'Secret text ' + id,
  }
}
async function until(predicate) {
  for (let i = 0; i < 150; i++) {
    if (predicate()) return
    await new Promise(resolve => setTimeout(resolve, 10))
  }
  assert.fail('Timed out waiting for outbox')
}

test('encrypted outbox authenticates account, ID, revision and ciphertext, using a fresh nonce on each save', async () => {
  const key = await makeOutboxKey()
  assert.equal(key.extractable, false)
  const job = { ...draft('one'), revision: 1, attempts: 0, createdAt: Date.now() }
  const encrypted = await sealJob(job, key)
  assert.notDeepEqual(encrypted.iv, (await sealJob(job, key)).iv)
  assert.deepEqual(Object.keys(encrypted).sort(), ['ciphertext', 'id', 'iv', 'owner', 'revision'])
  assert.ok(!Buffer.from(encrypted.ciphertext).includes(job.body))
  assert.deepEqual(await openJob(encrypted, key), job)
  for (const change of [{ owner: 'bob' }, { id: 'two' }, { revision: 2 }, { ciphertext: new ArrayBuffer(16) }]) {
    await assert.rejects(openJob({ ...encrypted, ...change }, key))
  }
  await assert.rejects(openJob(encrypted, await makeOutboxKey()))
})

test('reload after a lost ACK reuses the signed event and DM metadata without signing again', async t => {
  const store = testStore()
  const queue = new ChatOutbox(store)
  const wire = { event: { id: 'signed', content: 'ciphertext' }, dm: { wireId: 'rumor', orderMs: 42, protocol: 'nip17' } }
  let release
  const pending = new Promise(resolve => { release = resolve })
  queue.register('dm', async ticket => {
    await ticket.saveWire(wire)
    return pending
  })
  const stop = queue.connect('alice', () => true, assert.fail)
  t.after(stop)
  assert.equal(await queue.add(draft('lost')), true)
  await until(() => store.rows.get('lost')?.wire)
  stop()
  release(false)
  const restored = new ChatOutbox(store)
  const published = []
  restored.register('dm', async ticket => {
    published.push(ticket.job.wire)
    return true
  })
  t.after(restored.connect('alice', () => true, assert.fail))
  await until(() => store.rows.size === 0)
  assert.deepEqual(published, [wire])
})

test('same-chat sends remain ordered across retry, other peers can send, and reconnect resumes immediately', async t => {
  const store = testStore()
  const queue = new ChatOutbox(store)
  const attempts = []
  queue.register('dm', async ({ job }) => {
    attempts.push(job.id)
    return job.id !== 'first' || job.attempts > 1
  })
  t.after(queue.connect('alice', () => true, assert.fail))
  await Promise.all([queue.add(draft('first')), queue.add(draft('second')), queue.add(draft('other', 'jules'))])
  await until(() => queue.find('first')?.retryAt && attempts.includes('other'))
  assert.deepEqual(attempts, ['first', 'other'])
  queue.reconnected()
  await until(() => store.rows.size === 0)
  assert.deepEqual(attempts, ['first', 'other', 'first', 'second'])
})

test('scheduled jobs wait until due, can send early or cancel, and a paused send needs explicit retry', async t => {
  const store = testStore()
  const queue = new ChatOutbox(store)
  const sent = []
  queue.register('dm', async ({ job }) => {
    if (job.id === 'paused' && job.attempts === 1) throw new OutboxPaused('Permission required')
    sent.push(job.id)
    return true
  })
  t.after(queue.connect('alice', () => true, assert.fail))
  const scheduledAt = Date.now() + 60_000
  await queue.add({ ...draft('later'), scheduledAt })
  await queue.add({ ...draft('cancel'), scheduledAt })
  await queue.add(draft('paused'))
  await queue.add(draft('now'))
  await until(() => sent.length === 1)
  queue.reconnected()
  assert.equal(queue.find('paused').paused, true)
  assert.deepEqual(sent, ['now'])
  assert.equal(queue.cancel('cancel'), true)
  assert.equal(await queue.retry('later'), true)
  await until(() => sent.length === 2)
  assert.equal(await queue.retry('paused'), true)
  await until(() => store.rows.size === 0)
  assert.deepEqual(sent, ['now', 'later', 'paused'])
  await queue.add({ ...draft('clock'), scheduledAt: Date.now() + 40 })
  await until(() => sent.includes('clock'))
})

test('account changes, deletion and cancellation cannot revive a pending send', async t => {
  const store = testStore()
  const queue = new ChatOutbox(store)
  let inFlight
  let release
  const wait = new Promise(resolve => { release = resolve })
  queue.register('dm', async ticket => {
    inFlight = ticket
    await wait
    if (ticket.current()) await ticket.saveWire({ event: { id: 'late' } })
    return false
  })
  const stop = queue.connect('alice', () => true, assert.fail)
  assert.equal(await queue.add({ ...draft('wrong'), owner: 'bob' }), false)
  await queue.add(draft('cancel'))
  await until(() => inFlight)
  assert.equal(queue.cancel('cancel'), true)
  assert.equal(inFlight.current(), false)
  release()
  await queue.add({ ...draft('saved'), scheduledAt: Date.now() + 60_000 })
  stop()
  t.after(queue.connect('bob', () => true, assert.fail))
  await queue.add({ ...draft('private'), owner: 'bob', scheduledAt: Date.now() + 60_000 })
  assert.deepEqual(queue.getSnapshot().map(j => j.id), ['private'])
  await queue.clear('alice')
  assert.deepEqual([...store.rows.keys()], ['private'])
  await queue.clear()
  assert.equal(store.rows.size, 0)
})

test('storage failure leaves submission unaccepted and sends nothing', async t => {
  const store = testStore()
  store.write = async () => { throw new Error('QuotaExceededError') }
  const queue = new ChatOutbox(store)
  const errors = []
  t.after(queue.connect('alice', () => true, error => errors.push(error)))
  queue.register('dm', assert.fail)
  assert.equal(await queue.add(draft('full')), false)
  assert.equal(queue.getSnapshot().length, 0)
  assert.equal(errors.length, 1)
})

test('a retry tap while failure details are saving is honored once', async t => {
  const store = testStore()
  const queue = new ChatOutbox(store)
  const attempts = []
  const taps = []
  queue.getFailure = () => ({ stage: 'network', summary: 'Timeout', rejectedRelays: [] })
  queue.register('dm', async ({ job }) => {
    attempts.push(job.attempts)
    if (job.attempts > 1) return true
    taps.push(await queue.retry(job.id), await queue.retry(job.id))
    return false
  })
  t.after(queue.connect('alice', () => true, assert.fail))
  await queue.add(draft('early'))
  await until(() => store.rows.size === 0)
  assert.deepEqual(taps, [true, false])
  assert.deepEqual(attempts, [1, 2])
})
