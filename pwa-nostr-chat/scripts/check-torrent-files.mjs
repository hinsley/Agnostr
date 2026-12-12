import assert from 'node:assert/strict'
import test from 'node:test'
import { sha256 } from '@noble/hashes/sha256'
import {
  base64UrlDecode,
  buildTorrentTag,
  computeTorrentInfoHash,
  computeTorrentMerkleRoot,
  computeTorrentSwarmId,
  encryptTorrentPiece,
  generateTorrentEncryption,
  makeTorrentPayload,
  MAX_TORRENT_FILES,
  normalizeTorrentAttachment,
  parseTorrentFromTags,
  selectTorrentPieceLength,
  validateTorrentSelection,
} from '../src/lib/torrentProtocol.ts'
import { encodeDmTorrentPayload, decodeDmTorrentPayload } from '../src/lib/dmCrypto.ts'
import { readVerifiedTorrentFile } from '../src/lib/torrentFile.ts'

const hex = (bytes) => Buffer.from(bytes).toString('hex')
const hash = (bytes) => hex(sha256(bytes))
const sender = 'a'.repeat(64)

async function fixture(files) {
  const { data, ...metadata } = makeTorrentPayload(files)
  const bytes = new Uint8Array(await data.arrayBuffer())
  const size = data.size
  const pieceLength = selectTorrentPieceLength(size)
  const plaintext = Array.from({ length: Math.ceil(size / pieceLength) }, (_, index) =>
    bytes.subarray(index * pieceLength, (index + 1) * pieceLength),
  )
  const pieceHashes = plaintext.map(hash)
  const authFields = {
    ...metadata,
    size,
    pieceLength,
    pieceCount: plaintext.length,
    plaintextSha256: hash(bytes),
    piecesRoot: computeTorrentMerkleRoot(pieceHashes),
  }
  const encryption = generateTorrentEncryption()
  const keyBytes = base64UrlDecode(encryption.keyB64)
  const noncePrefixBytes = base64UrlDecode(encryption.noncePrefixB64)
  const infoHash = computeTorrentInfoHash(authFields)
  const swarmId = computeTorrentSwarmId(infoHash, keyBytes)
  const attachment = { ...authFields, v: metadata.files ? 2 : 1, infoHash, swarmId, encryption }
  const encrypted = await Promise.all(plaintext.map((piece, pieceIndex) =>
    encryptTorrentPiece({ keyBytes, noncePrefixBytes, infoHash, pieceIndex, plaintext: piece }),
  ))
  return { attachment, encrypted, share: { ...attachment, pieceHashes } }
}

test('single-file wire hash and DM encoding retain legacy compatibility', async () => {
  const file = new File(['one'], 'one.txt', { type: 'text/plain' })
  const { attachment: a, encrypted, share } = await fixture([file])
  const legacy = hash(new TextEncoder().encode(JSON.stringify([
    'agnostr-torrent-info-v1', a.fileName, a.mime, a.size, a.pieceLength,
    a.pieceCount, a.plaintextSha256, a.piecesRoot,
  ])))
  assert.equal(a.v, 1)
  assert.equal(a.infoHash, legacy)
  assert.equal(decodeDmTorrentPayload(encodeDmTorrentPayload(a)).torrentAttachment.v, 1)
  assert.equal(await (await readVerifiedTorrentFile(share, 0, async (i) => encrypted[i])).text(), 'one')
})

test('multi-file shares bind ordered filenames, MIME, and lengths, including in DMs', async () => {
  const { attachment: a } = await fixture([
    new File(['one'], 'one.txt', { type: 'text/plain' }),
    new File(['two!'], 'two.txt', { type: 'text/plain' }),
  ])
  assert.equal(a.v, 2)
  assert.equal(a.size, 7)
  assert.deepEqual(parseTorrentFromTags([buildTorrentTag(a)], sender), { ...a, senderPubkey: sender })
  assert.deepEqual(decodeDmTorrentPayload(encodeDmTorrentPayload(a, 'hi'), sender), {
    torrentAttachment: { ...a, senderPubkey: sender },
    caption: 'hi',
  })
  assert.equal(normalizeTorrentAttachment({ ...a, v: 1 }), null)
  assert.notEqual(computeTorrentInfoHash({ ...a, files: undefined }), a.infoHash)
  assert.equal(normalizeTorrentAttachment({ ...a, files: [...a.files].reverse() }), null)
  assert.equal(normalizeTorrentAttachment({ ...a, files: [{ ...a.files[0], size: 2 }, a.files[1]] }), null)
  assert.equal(normalizeTorrentAttachment({ ...a, files: [{ ...a.files[0], mime: 'image/png' }, a.files[1]] }), null)
})

test('overlapping pieces yield separate byte-identical files without archives', async () => {
  const files = [
    new File([new Uint8Array(65_535).fill(9)], 'same.bin'),
    new File([new Uint8Array(20).fill(8)], 'same.bin'),
    new File(['last'], 'last.txt', { type: 'text/plain' }),
  ]
  const { encrypted, share } = await fixture(files)
  for (const [i, file] of files.entries()) {
    const actual = await readVerifiedTorrentFile(share, i, async (n) => encrypted[n])
    assert.deepEqual(new Uint8Array(await actual.arrayBuffer()), new Uint8Array(await file.arrayBuffer()))
  }
  const requested = []
  const last = await readVerifiedTorrentFile(share, 2, async (n) => { requested.push(n); return encrypted[n] })
  assert.equal(last.type, 'text/plain')
  assert.deepEqual(requested, [1])
  await assert.rejects(readVerifiedTorrentFile(share, -1, async () => null), /not part/)
  await assert.rejects(readVerifiedTorrentFile(share, 1, async () => null), /Missing piece/)
  const damaged = Uint8Array.from(encrypted[1])
  damaged[0] ^= 1
  await assert.rejects(readVerifiedTorrentFile(share, 2, async () => damaged), /integrity/)
})

test('rejects empty, oversized and over-count selections before allocating data', () => {
  const file = new File(['x'], 'x.txt')
  assert.equal(validateTorrentSelection([file, file]), undefined)
  assert.ok(validateTorrentSelection([file, new File([], 'empty')]))
  assert.ok(validateTorrentSelection(Array(MAX_TORRENT_FILES + 1).fill(file)))
  assert.ok(validateTorrentSelection([{ size: 400 * 1024 ** 2 }, { size: 113 * 1024 ** 2 }]))
})

test('guest links carry only a dedicated torrent in the URL fragment', async () => {
  const { buildTorrentLink, parseTorrentLink } = await import('../src/lib/torrentLink.ts')
  const { share } = await fixture([new File(['private'], 'Zoë 🌙.txt', { type: 'text/plain' })])
  const record = {
    ...share, scope: 'link', senderPubkey: sender, status: 'active', hasLocalData: true,
    targetLabel: 'Private label', relays: ['wss://relay.invalid'], pickupHost: 'b'.repeat(64),
  }
  for (const scope of ['amail', 'dm', 'server', 'channel']) {
    assert.throws(() => buildTorrentLink({ ...record, scope }))
  }
  assert.throws(() => buildTorrentLink({ ...record, isReSeed: true }))
  assert.throws(() => buildTorrentLink({ ...record, status: 'closed' }))
  const link = new URL(buildTorrentLink(record))
  assert.equal(link.pathname, '/receive.html')
  assert.equal(link.search, '')
  const result = parseTorrentLink(link.hash)
  assert.equal(result.fileName, record.fileName)
  assert.equal(result.infoHash, share.infoHash)
  assert.equal(result.linkOnly, true)
  assert.equal(result.pickupHost, record.pickupHost)
  assert.deepEqual(result.encryption, record.encryption)
  assert.equal(result.senderPubkey, sender)
  assert.equal(result.relays, undefined)
  assert.equal(result.targetLabel, undefined)
  for (const malformed of ['', '?file=x', '#file=' + 'x'.repeat(2401), link.hash + 'extra', link.hash.slice(0, -2)]) {
    assert.equal(parseTorrentLink(malformed), null)
  }
  for (const field of [{ fileName: 'other.txt' }, { infoHash: '0'.repeat(64) }, { size: 1 }, { pickupHost: 'wss://test.invalid' }]) {
    assert.equal(parseTorrentLink(new URL(buildTorrentLink({ ...record, ...field })).hash), null)
  }
})

test('encrypted seed metadata cannot be moved between swarms or profiles', async () => {
  const { sealLinkSeed, openLinkSeed } = await import('../src/lib/linkSeed.ts')
  const generate = () => crypto.subtle.generateKey({ name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt'])
  const key = await generate()
  const { share } = await fixture([new File(['private'], 'confidential.txt')])
  const record = { ...share, scope: 'link' }
  const sealed = await sealLinkSeed(record, key)
  assert(!Buffer.from(sealed.sealedLink).includes(record.fileName))
  assert(!Buffer.from(sealed.sealedLink).includes(record.encryption.keyB64))
  assert.deepEqual(await openLinkSeed(sealed, key), record)
  await assert.rejects(openLinkSeed({ ...sealed, swarmId: '0'.repeat(32) }, key))
  await assert.rejects(openLinkSeed(sealed, await generate()))
  sealed.sealedLink[22] ^= 1
  await assert.rejects(openLinkSeed(sealed, key))
})

test('guest proof applies only to active link seeds and never to other sharing modes', async () => {
  const { TorrentSwarmManager } = await import('../src/lib/torrentSwarm.ts')
  const { computeTorrentAuthProof } = await import('../src/lib/torrentProtocol.ts')
  const { share } = await fixture([new File(['secret'], 'test.txt')])
  const blocked = new Set()
  const peer = 'b'.repeat(64)
  const manager = new TorrentSwarmManager({}, {
    getSelfPubkey: () => sender, getOwnPubkeys: () => new Set([sender]),
    getTrustedSet: () => new Set(), getBlockedSet: () => blocked,
  })
  const nonce = '1234567890abcdef'
  const proof = computeTorrentAuthProof({ ...share, peerPubkey: peer, keyBytes: base64UrlDecode(share.encryption.keyB64), nonce })
  const permit = (opts, auth = proof) => manager.canAcceptPeerForSeed({
    ...share, status: 'active', hasLocalData: true, scope: 'link', ...opts,
  }, peer, nonce, auth)
  assert(permit({}))
  assert(!permit({}, 'a'.repeat(64)))
  for (const opts of [{ scope: 'dm' }, { scope: 'amail' }, { scope: 'server' }, { status: 'closed' }, { isReSeed: true }]) {
    assert(!permit(opts))
  }
  blocked.add(peer)
  assert(!permit({}))
  manager.destroy()
})

test('range checks and preview allowlist exclude active content', async () => {
  const { mediaRange } = await import('../src/lib/mediaRange.ts')
  const { fileFormat } = await import('../src/lib/previewFormat.ts')
  assert.deepEqual(mediaRange(null, 50), { start: 0, end: 50 })
  assert.deepEqual(mediaRange('bytes=0-1', 50), { start: 0, end: 2 })
  assert.deepEqual(mediaRange('bytes=-13', 50), { start: 37, end: 50 })
  assert.deepEqual(mediaRange('bytes=10-', 50), { start: 10, end: 50 })
  for (const value of ['bytes=1-0', 'bytes=-', 'bytes=50-60', 'bytes=0-1,5-7']) assert.equal(mediaRange(value, 50), null)
  assert.equal(fileFormat({ name: 'SCRIPT.HTML', mime: 'image/png' }).type, 'text')
  assert.equal(fileFormat({ name: 'file.svg' }).type, 'text')
  assert.equal(fileFormat({ name: 'report.docm', mime: 'text/html' }).type, 'other')
  assert.equal(fileFormat({ name: 'trailer.MP4' }).mime, 'video/mp4')
  assert.equal(fileFormat({ name: 'audio', mime: 'audio/mpeg' }).type, 'audio')
})
