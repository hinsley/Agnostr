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
  makeTorrentPayload, parseTorrentDirectSignalEvent, selectTorrentPieceLength,
} from '../src/lib/torrentProtocol.ts'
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

async function fixture() {
  const { data, ...meta } = makeTorrentPayload([
    new File(['Private data '.repeat(180)], 'one.txt', { type: 'text/plain' }),
    new File(['Second file'], 'two.bin'),
  ])
  const plaintext = new Uint8Array(await data.arrayBuffer())
  const hash = digest(plaintext)
  const pieceLength = selectTorrentPieceLength(data.size)
  assert.ok(data.size < pieceLength)
  const metadata = {
    ...meta, size: data.size, pieceCount: 1, pieceLength,
    plaintextSha256: hash, piecesRoot: computeTorrentMerkleRoot([hash]),
  }
  const encryption = generateTorrentEncryption()
  const keyBytes = base64UrlDecode(encryption.keyB64)
  const infoHash = computeTorrentInfoHash(metadata)
  const swarmId = computeTorrentSwarmId(infoHash, keyBytes)
  const piece = await encryptTorrentPiece({
    keyBytes, noncePrefixBytes: base64UrlDecode(encryption.noncePrefixB64),
    infoHash, pieceIndex: 0, plaintext,
  })
  const torrent = { v: 2, ...metadata, senderPubkey: sender.pubkey, infoHash, swarmId, encryption }
  return { torrent, piece, pieceHashes: [hash] }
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
