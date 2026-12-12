import assert from 'node:assert/strict'
import test from 'node:test'
import { sha256 } from '@noble/hashes/sha256'
import { finalizeEvent, generateSecretKey, getPublicKey, nip44 } from 'nostr-tools'
import {
  mailTorrentAttachment, outgoingAmailAttachments, sanitizeAmailAttachments,
  sealAmailCapsule, unsealAmailCapsule, verifySealedCapsule,
} from '../src/lib/amailCrypto.ts'
import {
  base64UrlDecode, buildTorrentDirectSignalTemplate, computeTorrentAuthProof, computeTorrentInfoHash,
  computeTorrentMerkleRoot, computeTorrentSwarmId, encryptTorrentPiece, generateTorrentEncryption,
  torrentMetadata, parseTorrentDirectSignalEvent, selectTorrentPieceLength,
} from '../src/lib/torrentProtocol.ts'
import { fetchMailPickup, mailPickupSize, removeMailPickup, uploadMailPickup } from '../src/lib/amailPickup.ts'
import { readVerifiedTorrentFile } from '../src/lib/torrentFile.ts'
import { TorrentSwarmManager } from '../src/lib/torrentSwarm.ts'
import { TorrentVaultStore } from '../src/lib/torrentStore.ts'

function identity() {
  const secretKey = generateSecretKey()
  const pubkey = getPublicKey(secretKey)
  return {
    pubkey,
    getMasterKeyMaterial: () => ({ pubkey, secretKey, mode: 'auto' }),
    signEventWithMaterial: template => finalizeEvent(template, secretKey),
  }
}

const sender = identity()
const receiver = identity()
const outsider = identity()
const digest = bytes => Buffer.from(sha256(bytes)).toString('hex')
const blob = {
  kind: 'file', id: 'old', name: 'old.pdf', mime: 'application/pdf', size: 4096,
  sha256: 'a'.repeat(64), url: 'https://example.invalid/old',
  encryption: { alg: 'aes-gcm-256', keyB64: 'a'.repeat(43), ivB64: 'z'.repeat(16) },
}
const seal = attachments => sealAmailCapsule({
  payload: {
    v: 1, type: 'mail', id: 'mail', threadId: 'thread', subject: '', body: '',
    fromName: 'Sender', to: [], bcc: [outsider.pubkey], sentAt: Math.floor(Date.now() / 1000),
    requestReadReceipt: false, ttlSec: 3600, attachments,
  },
  recipientPubkey: receiver.pubkey, identityManager: sender, ttlSec: 3600, maxHops: 3,
})

async function fixture(repeats = 180) {
  const files = [
    new File(['Private data '.repeat(repeats)], 'one.txt', { type: 'text/plain' }),
    new File(['Second file'], 'two.bin'),
  ]
  const meta = torrentMetadata(files)
  const data = new Blob(files)
  const plaintext = new Uint8Array(await data.arrayBuffer())
  const hash = digest(plaintext)
  const pieceLength = selectTorrentPieceLength(data.size)
  const pieces = []
  for (let offset = 0; offset < data.size; offset += pieceLength) {
    pieces.push(plaintext.subarray(offset, offset + pieceLength))
  }
  const pieceHashes = pieces.map(digest)
  const metadata = {
    ...meta, size: data.size, pieceCount: pieces.length, pieceLength,
    plaintextSha256: hash, piecesRoot: computeTorrentMerkleRoot(pieceHashes),
  }
  const encryption = generateTorrentEncryption()
  const keyBytes = base64UrlDecode(encryption.keyB64)
  const infoHash = computeTorrentInfoHash(metadata)
  const swarmId = computeTorrentSwarmId(infoHash, keyBytes)
  const encrypted = await Promise.all(pieces.map((plaintext, pieceIndex) => encryptTorrentPiece({
    keyBytes, noncePrefixBytes: base64UrlDecode(encryption.noncePrefixB64),
    infoHash, pieceIndex, plaintext,
  })))
  const torrent = { v: 2, ...metadata, senderPubkey: sender.pubkey, infoHash, swarmId, encryption }
  return { torrent, piece: encrypted[0], encrypted, pieceHashes }
}

test('Agmail accepts inline media and reads old files without sending them again', async () => {
  assert.equal(sanitizeAmailAttachments([blob])[0].kind, 'file')
  for (const attachment of [blob, { ...blob, kind: 'image' }, { ...blob, kind: 'voice' },
    { ...blob, kind: 'image', mime: 'image/svg+xml' }, { kind: 'torrent', torrent: {} }]) {
    await assert.rejects(seal([attachment]), /inline|Invalid/)
  }
  const media = [
    { ...blob, kind: 'image', id: 'image', mime: 'image/png' },
    { ...blob, kind: 'voice', id: 'voice', mime: 'audio/webm' },
  ]
  const decoded = await unsealAmailCapsule(await seal(media), receiver)
  assert.deepEqual(decoded.attachments.map(a => a.kind), ['image', 'voice'])
})

test('sealed mail contains bounded torrent metadata, never file bytes or private recipients', async () => {
  const { torrent } = await fixture()
  const att = mailTorrentAttachment({ ...torrent, inline: 'Private data '.repeat(100000), mailRecipients: [outsider.pubkey] })
  const capsule = await seal([{ ...att, fileBytes: 'Private data' }])
  assert.ok(verifySealedCapsule(capsule))
  assert.ok(capsule.sizeBytes < 3000)
  assert.ok(!JSON.stringify(capsule).includes(torrent.encryption.keyB64))
  const conversation = nip44.v2.utils.getConversationKey(receiver.getMasterKeyMaterial().secretKey, sender.pubkey)
  const wire = nip44.v2.decrypt(capsule.sealedPayload, conversation)
  assert.doesNotMatch(wire, /Private data/)
  JSON.parse(wire, (key, value) => {
    assert.ok(!['mailRecipients', 'fileBytes', 'bcc'].includes(key), `Unexpected mail field ${key}`)
    return value
  })
  assert.ok(!wire.includes(outsider.pubkey))
  assert.equal(await unsealAmailCapsule(capsule, outsider), null)
  const parsed = await unsealAmailCapsule(capsule, receiver)
  assert.equal(parsed.attachments[0].torrent.senderPubkey, sender.pubkey)
  assert.equal(parsed.attachments[0].torrent.mailOnly, true)
  assert.deepEqual(parsed.attachments[0].torrent.files, torrent.files)
  const spoofed = mailTorrentAttachment({ ...torrent, senderPubkey: outsider.pubkey })
  assert.equal(sanitizeAmailAttachments([spoofed], sender.pubkey)[0].torrent.senderPubkey, sender.pubkey)
  await assert.rejects(seal([spoofed]), /local copy/)
  await assert.rejects(seal([att, att]), /duplicate/)
  await assert.rejects(seal([mailTorrentAttachment({ ...torrent, size: 10 })]), /Invalid/)
  const oversized = Array.from({ length: 10 }, () => {
    const encryption = generateTorrentEncryption()
    const swarmId = computeTorrentSwarmId(torrent.infoHash, base64UrlDecode(encryption.keyB64))
    return mailTorrentAttachment({
      ...torrent, encryption, swarmId, relays: Array.from({ length: 6 }, (_, i) => 'wss://' + i + '.example.invalid/' + 'a'.repeat(95)),
    })
  })
  assert.throws(() => outgoingAmailAttachments(oversized, sender.pubkey), /file details/)
})

test('only addressed peers can fetch a mail torrent and downloads do not broadcast or reseed', { timeout: 7000 }, async () => {
  const { torrent, piece, pieceHashes } = await fixture()
  const mail = await unsealAmailCapsule(await seal([mailTorrentAttachment(torrent)]), receiver)
  const received = mail.attachments[0].torrent
  const share = {
    ...torrent, pieceHashes, status: 'active', hasLocalData: true, scope: 'amail',
    mailRecipients: [receiver.pubkey], relays: [],
  }
  const source = new TorrentVaultStore(sender.pubkey)
  const destination = new TorrentVaultStore(receiver.pubkey)
  await source.putPiece(torrent.swarmId, 0, piece)
  const events = []
  const broadcasts = []
  const peers = new Map()
  const failures = []
  const completed = Promise.withResolvers()
  let hashes
  const createPeer = (me, store, trusted, seed) => {
    const manager = new TorrentSwarmManager(store, {
      getSelfPubkey: () => me.pubkey,
      getOwnPubkeys: () => new Set([me.pubkey]),
      getTrustedSet: () => trusted, getBlockedSet: () => new Set(), getTurnConfig: () => null,
      getActiveSeedShare: id => id === seed?.swarmId ? seed : undefined,
      isOfflineMeshOnly: () => true,
      publishSwarmBroadcast: async payload => { broadcasts.push(payload) },
      sendDirectSignal: async (target, payload) => {
        try {
          const peer = peers.get(target)
          assert.ok(peer)
          const template = await buildTorrentDirectSignalTemplate({
            material: me.getMasterKeyMaterial(), recipientPubkey: target, payload,
          })
          const event = me.signEventWithMaterial(template)
          events.push([me.pubkey, target, payload.action])
          const decoded = await parseTorrentDirectSignalEvent(event, peer.me.getMasterKeyMaterial())
          assert.ok(decoded)
          await peer.manager.handleDirectSignal(decoded.senderPubkey, decoded.payload)
        } catch (err) {
          failures.push(err)
          completed.reject(err)
        }
      },
      onTransferUpdate: state => {
        if (state.phase === 'completed') completed.resolve(state)
        if (state.phase === 'error') completed.reject(new Error(state.error))
      },
      onShareStatsUpdate: () => {}, onRemoteClosedBySender: () => {},
      onDownloadCompleted: async (_, list) => { hashes = list },
    })
    peers.set(me.pubkey, { manager, me })
    return manager
  }
  const trusted = new Set()
  const senderManager = createPeer(sender, source, new Set([outsider.pubkey]), share)
  const receiverManager = createPeer(receiver, destination, trusted)
  try {
    const nonce = '9'.repeat(20)
    const { infoHash, swarmId } = received
    await senderManager.handleDirectSignal(outsider.pubkey, {
      action: 'mesh-meta-req', infoHash, swarmId, offset: 0, nonce,
      authProof: computeTorrentAuthProof({
        infoHash, swarmId, nonce, keyBytes: base64UrlDecode(torrent.encryption.keyB64), peerPubkey: outsider.pubkey,
      }),
    })
    await receiverManager.startDownload(received, sender.pubkey, [])
    assert.deepEqual(events, [])
    assert.deepEqual(failures, [])
    trusted.add(sender.pubkey)
    await receiverManager.startDownload(received, sender.pubkey, [])
    const result = await completed.promise
    assert.equal(result.isReSeeding, false)
    assert.equal(result.completedAvailable, true)
    assert.deepEqual(broadcasts, [])
    assert.deepEqual(hashes, pieceHashes)
    assert.ok(events.some(event => event[2] === 'mesh-chunk-res'))
    const file = await readVerifiedTorrentFile({ ...received, pieceHashes: hashes }, 1, i => destination.getPiece(swarmId, i))
    assert.equal(await file.text(), 'Second file')
  } finally {
    senderManager.destroy()
    receiverManager.destroy()
    source.close()
    destination.close()
  }
})

function pickupHost(host) {
  const objects = new Map()
  const tokens = []
  const id = token => digest(Buffer.from(token, 'hex'))
  return {
    objects, tokens,
    stat: async pk => {
      assert.equal(pk, host)
      return { availableBytes: 1 << 28 }
    },
    async putShared(pk, token, bytes) {
      assert.equal(pk, host)
      assert.match(token, /^[a-f0-9]{64}$/)
      tokens.push(token)
      objects.set(id(token), bytes)
      return id(token)
    },
    async pickup(pk, token) {
      assert.equal(pk, host)
      const bytes = objects.get(id(token))
      if (!bytes) throw new Error('Missing pickup')
      return bytes
    },
    async remove(pk, key) {
      assert.equal(pk, host)
      objects.delete(key)
    },
  }
}

test('encrypted cloud batches deliver a signed mail torrent with the sender offline', async () => {
  const host = identity().pubkey
  const cloud = pickupHost(host)
  const { torrent, encrypted, pieceHashes } = await fixture(655360)
  const source = { getPiece: async (swarmId, i) => {
    assert.equal(swarmId, torrent.swarmId)
    return encrypted[i]
  } }
  const att = mailTorrentAttachment({ ...torrent, pickupHost: host.toUpperCase() })
  const capsule = await seal([att])
  assert.ok(!JSON.stringify(capsule).includes(host))
  const received = (await unsealAmailCapsule(capsule, receiver)).attachments[0].torrent
  assert.equal(received.pickupHost, host)
  assert.equal(received.mailOnly, true)
  assert.equal(JSON.stringify(received).includes(outsider.pubkey), false)

  const reports = []
  await uploadMailPickup(cloud, host, [torrent], source, { progress: (n, total) => reports.push([n, total]) })
  assert.equal(cloud.objects.size, 2)
  assert.ok(cloud.tokens.every(token => !JSON.stringify(received).includes(token)))
  assert.ok([...cloud.objects.values()].every(bytes => bytes.length <= 8 * 1024 * 1024))
  assert.deepEqual(Buffer.concat([...cloud.objects.values()]), Buffer.concat(encrypted))
  const size = mailPickupSize([received])
  assert.equal(size, torrent.size + 16 * torrent.pieceCount)
  assert.deepEqual(reports.at(-1), [size, size])
  const destination = new TorrentVaultStore(receiver.pubkey)
  const requests = []
  const interrupted = { pickup: async (pk, token) => {
    requests.push(token)
    if (requests.length === 2) throw new Error('Connection lost')
    return cloud.pickup(pk, token)
  } }
  await assert.rejects(fetchMailPickup(interrupted, host, received, destination), /Connection lost/)
  await fetchMailPickup(interrupted, host, received, destination)
  assert.deepEqual(requests, [cloud.tokens[0], cloud.tokens[1], cloud.tokens[1]])
  const signals = []
  let hashes
  const manager = new TorrentSwarmManager(destination, {
    getSelfPubkey: () => receiver.pubkey,
    getOwnPubkeys: () => new Set([receiver.pubkey]),
    getTrustedSet: () => new Set([sender.pubkey]),
    getBlockedSet: () => new Set(),
    getActiveSeedShare: () => undefined,
    getTurnConfig: () => null,
    isOfflineMeshOnly: () => false,
    publishSwarmBroadcast: async payload => { signals.push(payload) },
    sendDirectSignal: async target => { signals.push(target) },
    onDownloadCompleted: async (_, list) => { hashes = list },
    onTransferUpdate: state => assert.equal(state.isReSeeding, false),
    onShareStatsUpdate: () => {}, onRemoteClosedBySender: () => {},
  })
  try {
    await manager.startDownload(received, sender.pubkey, [])
    assert.deepEqual(signals, [])
    assert.deepEqual(hashes, pieceHashes)
    const file = await readVerifiedTorrentFile({ ...received, pieceHashes: hashes }, 1, i => destination.getPiece(received.swarmId, i))
    assert.equal(await file.text(), 'Second file')
    await removeMailPickup(cloud, host, torrent)
    await removeMailPickup(cloud, host, torrent)
    assert.equal(cloud.objects.size, 0)
    await destination.deletePiecesForSwarm(received.swarmId)
    await assert.rejects(fetchMailPickup(cloud, host, received, destination), /Missing pickup/)
  } finally {
    manager.destroy()
    destination.close()
  }
})

test('pickup rejects modified ciphertext, malformed hosts, mixed destinations and cancelled writes', async () => {
  const host = identity().pubkey
  const cloud = pickupHost(host)
  const { torrent, piece } = await fixture()
  const other = (await fixture()).torrent
  const hosted = mailTorrentAttachment({ ...torrent, pickupHost: host })
  const malformed = mailTorrentAttachment({ ...torrent, pickupHost: 'https://example.invalid' })
  assert.equal(sanitizeAmailAttachments([malformed])[0].torrent.pickupHost, undefined)
  await assert.rejects(seal([hosted, mailTorrentAttachment(other)]), /one Personal Cloud host/)
  const source = { getPiece: async () => piece }
  await uploadMailPickup(cloud, host, [torrent], source)
  const secondHost = identity().pubkey
  const secondCloud = pickupHost(secondHost)
  await uploadMailPickup(secondCloud, secondHost, [torrent], source)
  assert.notEqual(cloud.tokens[0], secondCloud.tokens[0])
  const destination = new TorrentVaultStore(receiver.pubkey)
  const bytes = [...cloud.objects.values()][0]
  bytes[0] ^= 1
  await assert.rejects(fetchMailPickup(cloud, host, torrent, destination), /Invalid encrypted/)
  bytes[0] ^= 1
  await assert.rejects(fetchMailPickup({ pickup: async () => bytes.subarray(1) }, host, torrent, destination), /batch size/)
  let cancelled = false
  await assert.rejects(fetchMailPickup({
    pickup: async () => { cancelled = true; return bytes },
  }, host, torrent, destination, { check: () => { if (cancelled) throw new Error('Cancelled') } }), /Cancelled/)
  assert.deepEqual(await destination.listPieceIndices(torrent.swarmId), [])
  destination.close()
})

test('out-of-space preflight and interrupted staging leave no shared objects', async () => {
  const host = identity().pubkey
  const cloud = pickupHost(host)
  const { torrent, piece } = await fixture()
  const other = await fixture()
  const source = { getPiece: async id => id === torrent.swarmId ? piece : other.piece }
  await assert.rejects(uploadMailPickup({ ...cloud, stat: async () => ({ availableBytes: torrent.size }) },
    host, [torrent], source), /Insufficient/)
  assert.equal(cloud.tokens.length, 0)
  await assert.rejects(uploadMailPickup({
    ...cloud,
    async putShared(...args) {
      const id = await cloud.putShared(...args)
      if (cloud.tokens.length === 2) throw new Error('Connection lost')
      return id
    },
  }, host, [torrent, other.torrent], source), /Connection lost/)
  assert.equal(cloud.objects.size, 0)
})

test('shared batches roll back if local activation fails and allow retry if immediate cleanup fails', async () => {
  const host = identity().pubkey
  const cloud = pickupHost(host)
  const { torrent, piece } = await fixture()
  const source = { getPiece: async () => piece }
  const commit = async () => {
    assert.equal(cloud.objects.size, 1)
    throw new Error('Storage failed')
  }
  await assert.rejects(uploadMailPickup(cloud, host, [torrent], source, { commit }), /Storage failed/)
  assert.equal(cloud.objects.size, 0)
  await assert.rejects(uploadMailPickup({
    ...cloud, remove: async () => { throw new Error('Host offline') },
  }, host, [torrent], source, { commit }), /Retry Personal Cloud removal/)
  assert.equal(cloud.objects.size, 1)
  await removeMailPickup(cloud, host, torrent)
  assert.equal(cloud.objects.size, 0)
})
