import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { test } from 'node:test'
import { readFileSync } from 'node:fs'
import { finalizeEvent, generateSecretKey, getPublicKey } from 'nostr-tools'
import { CloudHostTransport } from '../src/lib/cloudHostTransport.ts'
import { buildAggregateSignalTemplate, parseAggregateSignalEvent, LATEST_AGGREGATE_HOST_VERSION } from '../src/lib/aggregateProtocol.ts'

test('bundled update target agrees with the public host manifest and release tag', () => {
  const manifest = JSON.parse(readFileSync(new URL('../public/aggregate/version.json', import.meta.url), 'utf8'))
  assert.equal(manifest.version, LATEST_AGGREGATE_HOST_VERSION)
  assert.equal(manifest.releaseTag, `aggregate-host-v${manifest.version}`)
})

function key() {
  const secretKey = generateSecretKey()
  return { mode: 'local', secretKey, pubkey: getPublicKey(secretKey) }
}

test('signaling authenticates the peer, session and data channel fingerprint', async () => {
  const sender = key()
  const receiver = key()
  for (const type of ['cloud-offer', 'pickup-offer', 'cloud-answer']) {
    const payload = {
      type, v: 1, ts: Date.now(), sessionId: 'a'.repeat(32),
      sdp: 'v=0\r\na=fingerprint:sha-256 ' + Array(32).fill('aa').join(':') + '\r\n',
      ...(type === 'pickup-offer' ? { token: 'b'.repeat(64) } : {}),
    }
    const sign = async (payload) => finalizeEvent(await buildAggregateSignalTemplate({
      targetPubkey: receiver.pubkey, senderMaterial: sender, payload,
    }), sender.secretKey)
    const event = await sign(payload)
    assert.deepEqual((await parseAggregateSignalEvent(event, receiver))?.payload, payload)
    assert.equal(await parseAggregateSignalEvent(event, key()), null)
    assert.equal(await parseAggregateSignalEvent({ ...event, sig: '0'.repeat(128) }, receiver), null)
    assert.equal(await parseAggregateSignalEvent(await sign({ ...payload, sdp: 'v=0' }), receiver), null)
    assert.equal(await parseAggregateSignalEvent(await sign({ ...payload, sessionId: '' }), receiver), null)
  }
})

const host = 'c'.repeat(64)
const blank = new Uint8Array()
const frameSize = 16 * 1024
const hash = bytes => createHash('sha256').update(bytes).digest('hex')
const sharedId = token => hash(Buffer.from(token, 'hex'))

function mockHost(t, sameMachine = true) {
  const objects = new Map()
  const offers = []
  const requests = []
  let authorized = true
  class Peer {
    iceGatheringState = 'complete'
    channel = {
      close: () => {},
      readyState: 'open',
      bufferedAmount: 0,
      send: message => this.message(message),
    }
    createDataChannel(label) {
      assert.equal(label, 'agnostr-cloud-v1')
      return this.channel
    }
    async createOffer() { return { type: 'offer', sdp: 'offer' } }
    async setLocalDescription(offer) { this.localDescription = offer }
    async setRemoteDescription(answer) {
      assert.equal(answer.sdp, 'answer')
      this.channel.onopen()
    }
    close() { this.closed = true }
    receive(data) { queueMicrotask(() => this.channel.onmessage?.({ data })) }
    reply(data) {
      const bytes = data instanceof Uint8Array ? data : new TextEncoder().encode(JSON.stringify(data))
      this.receive(JSON.stringify({ ok: true, size: bytes.length }))
      for (let i = 0; i < bytes.length; i += frameSize) {
        this.receive(bytes.slice(i, i + frameSize).buffer)
      }
    }
    message(message) {
      assert.ok(!this.closed)
      if (typeof message !== 'string') {
        assert.ok(message.length <= frameSize)
        const { req, bytes } = this.writing
        bytes.set(message, this.writing.offset)
        this.writing.offset += message.length
        if (this.writing.offset < req.size) return
        this.writing = null
        const prev = objects.get(req.id)
        if (req.expected !== undefined && req.expected !== (prev ? hash(prev.bytes) : '')) {
          return this.receive('{"error":"write conflict"}')
        }
        objects.set(req.id, { bytes, shared: req.shared })
        return this.reply(blank)
      }
      const req = JSON.parse(message)
      assert.ok(!this.writing)
      requests.push(req.op)
      switch (req.op) {
        case 'locality': return this.reply({ sameMachine })
        case 'stat': {
          const usedBytes = [...objects.values()].reduce((sum, { bytes }) => sum + bytes.length, 0)
          return this.reply({ usedBytes, availableBytes: 500000 - usedBytes, capacityBytes: 500000 })
        }
        case 'list': return this.reply([...objects.keys()].sort().filter(id => id > req.after)
          .slice(0, 512).map(id => ({ id, updatedAt: 42, size: objects.get(id).bytes.length })))
        case 'put':
          this.writing = { req, bytes: new Uint8Array(req.size), offset: 0 }
          return this.receive('{"ready":true}')
        case 'remove':
          objects.delete(req.id)
          return this.reply(blank)
        case 'get':
        case 'pickup': {
          const item = objects.get(req.token ? sharedId(req.token) : req.id)
          if (!item || (req.token && !item.shared)) return this.receive('{"error":"object not found"}')
          return this.reply(item.bytes)
        }
        default: assert.fail(req.op)
      }
    }
  }

  const old = globalThis.RTCPeerConnection
  globalThis.RTCPeerConnection = Peer
  const client = new CloudHostTransport({
    authorize: pk => authorized && pk === host,
    activate() {},
    iceServers: () => [],
    signal: async (pk, payload) => {
      offers.push(payload)
      client.acceptAnswer('d'.repeat(64), payload.sessionId, 'spoofed')
      client.acceptAnswer(pk, 'stale', 'spoofed')
      client.acceptAnswer(pk, payload.sessionId, 'answer')
      return true
    },
  })
  t.after(() => {
    client.closeAll()
    globalThis.RTCPeerConnection = old
  })
  return { client, offers, objects, requests, revoke() { authorized = false; client.closeUnauthorized() } }
}

test('local computer detection uses the owner channel, coalesces requests and stops on revocation', async t => {
  const { client, offers, requests, revoke } = mockHost(t)
  const [a, b, stats] = await Promise.all([client.checkLocality(host), client.checkLocality(host), client.stat(host)])
  assert.equal(a, true)
  assert.equal(b, true)
  assert.equal(stats.usedBytes, 0)
  assert.equal(await client.checkLocality(host), true)
  assert.deepEqual(requests, ['locality', 'stat'])
  assert.deepEqual(offers.map(o => o.type), ['cloud-offer'])
  revoke()
  assert.equal(await client.checkLocality(host), null)
  assert.equal(offers.length, 1)
})

for (const answer of [false, null, 'true', 1]) {
  test(`locality response ${JSON.stringify(answer)} cannot mark a remote computer as local`, async t => {
    const { client } = mockHost(t, answer)
    assert.equal(await client.checkLocality(host), answer === false ? false : null)
  })
}

test('serialized framed requests reuse an authenticated connection and preserve CAS errors', async (t) => {
  const { client, offers, objects } = mockHost(t)
  const bytes = new Uint8Array(3 * frameSize + 47).fill(255)
  const id = hash(bytes)
  await Promise.all([client.put(host, id, bytes, null), client.stat(host)])
  assert.deepEqual(await client.get(host, id), bytes)
  await assert.rejects(client.put(host, id, bytes, null), /conflict/)
  await assert.rejects(client.put(host, id, bytes, host), /conflict/)
  await client.put(host, id, bytes, hash(bytes))
  assert.equal((await client.stat(host)).usedBytes, bytes.length)
  for (let i = 0; i < 512; i++) {
    objects.set(i.toString(16).padStart(64, '0'), { bytes: Uint8Array.of(i) })
  }
  const inventory = await client.list(host)
  assert.equal(inventory.objects.length, 513)
  assert.equal(inventory.usedBytes, bytes.length + 512)
  await client.remove(host, id)
  await assert.rejects(client.get(host, id), /not found/)
  assert.deepEqual(offers.map(o => o.type), ['cloud-offer'])
})

test('pickup checks each token using a connection separate from owner operations', async (t) => {
  const { client, offers, revoke } = mockHost(t)
  const keys = ['1'.repeat(64), '2'.repeat(64)]
  for (const [i, token] of keys.entries()) {
    assert.equal(await client.putShared(host, token, Uint8Array.of(i)), sharedId(token))
  }
  for (const [i, token] of keys.entries()) {
    assert.deepEqual(await client.pickup(host, token), Uint8Array.of(i))
  }
  await client.remove(host, sharedId(keys[0]))
  revoke()
  await assert.rejects(client.get(host, sharedId(keys[1])), /not authorized/)
  await assert.rejects(client.stat(host), /not authorized/)
  await assert.rejects(client.pickup(host, keys[0]), /not found/)
  assert.deepEqual(await client.pickup(host, keys[1]), Uint8Array.of(1))
  assert.deepEqual(offers.map(o => o.type), ['cloud-offer', 'pickup-offer'])
  assert.equal(offers[1].token, keys[0])
})

test('malformed inputs and reset cancel work before signaling', async (t) => {
  const { client, offers } = mockHost(t)
  await assert.rejects(client.put(host, host, blank), /size/)
  await assert.rejects(client.put(host, host, Uint8Array.of(1), ''), /key/)
  await assert.rejects(client.pickup(host, ''), /key/)
  await assert.rejects(client.remove(host, '../'), /key/)
  const work = client.stat(host)
  client.closeAll()
  await assert.rejects(work, /not authorized/)
  assert.equal(offers.length, 0)
})
