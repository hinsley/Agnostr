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
  derivePieceIv,
  inlineTorrentHashes,
  torrentDigests,
  torrentMetadata,
  TorrentMerkleTree,
  MAX_TORRENT_FILES,
  normalizeTorrentAttachment,
  parseTorrentFromTags,
  selectTorrentPieceLength,
  validateTorrentSelection,
} from '../src/lib/torrentProtocol.ts'
import { encodeDmTorrentPayload, decodeDmTorrentPayload } from '../src/lib/dmCrypto.ts'
import { saveStream } from '../src/lib/streamSave.ts'
import { prepareTorrentSeed } from '../src/lib/torrentSeed.ts'
import { TorrentVaultStore } from '../src/lib/torrentStore.ts'
import { readVerifiedTorrentFile, verifiedTorrentChunks } from '../src/lib/torrentFile.ts'

const hex = (bytes) => Buffer.from(bytes).toString('hex')
const hash = (bytes) => hex(sha256(bytes))
const sender = 'a'.repeat(64)

async function fixture(files) {
  const metadata = torrentMetadata(files)
  const data = new Blob(files)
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

test('accepts large shares and rejects empty, unsafe or over-count selections', () => {
  const file = new File(['x'], 'x.txt')
  assert.equal(validateTorrentSelection([file, file]), undefined)
  assert.ok(validateTorrentSelection([file, new File([], 'empty')]))
  assert.ok(validateTorrentSelection(Array(MAX_TORRENT_FILES + 1).fill(file)))
  assert.equal(validateTorrentSelection([{ size: 400 * 1024 ** 2 }, { size: 113 * 1024 ** 2 }]), undefined)
  assert.equal(validateTorrentSelection([{ size: Number.MAX_SAFE_INTEGER }]), undefined)
  assert.ok(validateTorrentSelection([{ size: Number.MAX_SAFE_INTEGER }, file]))
  for (const size of [0, -1, 0.5, NaN, Infinity, 2 ** 53]) assert.ok(validateTorrentSelection([{ size }]))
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

test('large DMs and guest links stay compact up to the last unique piece nonce', async () => {
  const { buildTorrentLink, parseTorrentLink } = await import('../src/lib/torrentLink.ts')
  const { attachment } = await fixture([new File(['x'], 'large.bin')])
  const declare = (size, pieceLength = selectTorrentPieceLength(size)) => {
    const fields = { ...attachment, size, pieceLength, pieceCount: Math.ceil(size / pieceLength) }
    const infoHash = computeTorrentInfoHash(fields)
    const swarmId = computeTorrentSwarmId(infoHash, base64UrlDecode(fields.encryption.keyB64))
    return { ...fields, infoHash, swarmId }
  }
  for (const size of [512 * 1024 ** 2 + 1, 9 * 1024 ** 3, 50 * 1024 ** 4, Number.MAX_SAFE_INTEGER]) {
    const torrent = declare(size)
    assert.equal(inlineTorrentHashes(torrent), false)
    assert.equal(decodeDmTorrentPayload(encodeDmTorrentPayload(torrent)).torrentAttachment.size, size)
    const link = buildTorrentLink({ ...torrent, scope: 'link', senderPubkey: sender, status: 'active', hasLocalData: true })
    assert.equal(parseTorrentLink(new URL(link).hash).size, size)
    assert(link.length < 1200)
    await assert.rejects(readVerifiedTorrentFile(torrent, 0, assert.fail), /streaming/)
  }
  const max = declare(Number.MAX_SAFE_INTEGER)
  assert.equal(max.pieceCount, 2 ** 32)
  assert.equal(hex(derivePieceIv(new Uint8Array(8), max.pieceCount - 1)), '0000000000000000ffffffff')
  assert.throws(() => derivePieceIv(new Uint8Array(8), max.pieceCount))
  assert.equal(normalizeTorrentAttachment(declare(2 ** 32 * 16384 + 1, 16384)), null)

  const { TorrentSwarmManager } = await import('../src/lib/torrentSwarm.ts')
  const states = []
  const delayed = Promise.withResolvers()
  let resume = delayed.promise
  const manager = new TorrentSwarmManager({
    contiguousPieces: async () => resume, getShare: async () => null, listPieceIndices: assert.fail,
  }, {
    getSelfPubkey: () => 'b'.repeat(64), getOwnPubkeys: () => new Set(),
    getTrustedSet: () => new Set([sender]), getBlockedSet: () => new Set(),
    onTransferUpdate: state => states.push(state), sendDirectSignal: async () => {},
    publishSwarmBroadcast: async () => {},
  })
  try {
    const pending = manager.startDownload(max, sender, [])
    manager.cancelDownload(max.swarmId)
    delayed.resolve(0)
    await pending
    assert.deepEqual(states, [])
    resume = Promise.resolve(0)
    await manager.startDownload(max, sender, [])
    assert.equal(states.at(-1).phase, 'connecting')
    assert.equal(states.at(-1).pieceCount, 2 ** 32)
  } finally {
    manager.destroy()
  }
})

test('incremental Merkle roots match the original duplicate-last tree across uneven levels', () => {
  const tree = new TorrentMerkleTree()
  const leaves = []
  for (let i = 1; i <= 2049; i++) {
    const digest = sha256(String(i))
    tree.add(digest)
    leaves.push(sha256(Buffer.concat([Buffer.from([0]), digest])))
    if (i > 17 && ![63, 64, 65, 999, 1024, 1025, 2049].includes(i)) continue
    let row = leaves
    while (row.length > 1) {
      const next = []
      for (let j = 0; j < row.length; j += 2) {
        next.push(sha256(Buffer.concat([Buffer.from([1]), row[j], row[j + 1] ?? row[j]])))
      }
      row = next
    }
    assert.equal(tree.root(), hex(row[0]))
  }
})

test('seed creation reads uneven sources incrementally and authenticates the entire share before finishing extraction', async () => {
  let passes = 0
  const file = {
    name: 'first.txt', type: 'text/plain', size: 3,
    async *open() { passes++; yield Uint8Array.of(1); yield Uint8Array.of(2, 3) },
  }
  const second = new File([new Uint8Array(200000).fill(42)], 'second.bin')
  const data = []
  const progress = []
  const record = await prepareTorrentSeed([file, second], async (_, i, bytes) => {
    assert.equal(passes, 2)
    assert.equal(i, data.length)
    data.push(bytes)
    return true
  }, () => {}, n => progress.push(n))
  assert.equal(progress.at(-1), 2 * record.size)
  assert.equal(data.length, 4)
  const legacy = await fixture([new File([Uint8Array.of(1, 2, 3)], file.name, { type: file.type }), second])
  assert.equal(record.infoHash, legacy.attachment.infoHash)
  const share = { ...record, pieceHashes: [] }
  const read = async i => data[i]
  assert.deepEqual(new Uint8Array(await (await readVerifiedTorrentFile(share, 0, read)).arrayBuffer()), Uint8Array.of(1, 2, 3))
  const extracted = await Array.fromAsync(verifiedTorrentChunks(share, 1, read))
  assert.equal(hash(Buffer.concat(extracted)), hash(new Uint8Array(await second.arrayBuffer())))
  for (const key of ['plaintextSha256', 'piecesRoot']) {
    const altered = { ...share, [key]: '0'.repeat(64) }
    await assert.rejects(verifiedTorrentChunks(altered, 0, read).next(), /checksum/)
  }
  const local = torrentDigests({ ...share, pieceCount: 1025 })
  local.add(Uint8Array.of(1, 2))
  local.add(Uint8Array.of(3, 42, 42))
  local.add(new Uint8Array(199998).fill(42))
  const { fileHashes, pieceHashes } = local.finish()
  assert.deepEqual(fileHashes, [hash(Uint8Array.of(1, 2, 3)), hash(new Uint8Array(200000).fill(42))])
  assert.deepEqual(pieceHashes, [])
  const requested = []
  const indexed = { ...share, fileHashes }
  const first = await readVerifiedTorrentFile(indexed, 0, async i => { requested.push(i); return read(i) })
  assert.deepEqual(requested, [0])
  assert.equal(first.size, 3)
  fileHashes[0] = '0'.repeat(64)
  await assert.rejects(verifiedTorrentChunks(indexed, 0, read).next(), /checksum/)
  data.at(-1)[0] ^= 1
  await assert.rejects(verifiedTorrentChunks(share, 0, read).next(), /integrity/)
})

test('a changed source, cancellation or full store stops torrent preparation', async () => {
  let pass = 0
  const input = { name: 'input', type: '', size: 1, async *open() { yield Uint8Array.of(++pass) } }
  const check = () => {}
  await assert.rejects(prepareTorrentSeed([input], async () => true, check), /changed/)
  await assert.rejects(prepareTorrentSeed([{ ...input, size: 2 }], assert.fail, check), /changed/)
  await assert.rejects(prepareTorrentSeed([input], async () => false, check), /storage/)
  const controller = new AbortController()
  await assert.rejects(prepareTorrentSeed([input], assert.fail, () => controller.signal.throwIfAborted(),
    () => controller.abort()), { name: 'AbortError' })
  const store = await TorrentVaultStore.createTemporary()
  const block = new Uint8Array(2 * 1024 ** 2)
  for (let i = 0; i < 8; i++) assert(await store.putPiece('test', i, block))
  assert.equal(await store.putPiece('other', 0, block), false)
  assert.equal(await store.contiguousPieces('test', 100), 8)
  await store.deletePiecesForSwarm('test')
  assert(await store.putPiece('other', 0, block))
  await store.discardTemporary()
  assert.equal(await store.putPiece('test', 0, block), false)
})

test('file saves wait for each write and abort incomplete or corrupt output', async t => {
  const events = []
  const before = globalThis.window
  t.after(() => { if (before) globalThis.window = before; else delete globalThis.window })
  globalThis.window = { showSaveFilePicker: async () => ({
    createWritable: async () => new WritableStream({
      async write(chunk) { await Promise.resolve(); events.push(chunk[0]) },
      close() { events.push('closed') }, abort() { events.push('aborted') },
    }),
  }) }
  async function* parts(corrupt = false) {
    yield Uint8Array.of(7)
    assert.equal(events.at(-1), 7)
    if (corrupt) throw new Error('corrupt data')
    yield Uint8Array.of(8)
  }
  await saveStream('test.bin', 2, parts())
  assert.deepEqual(events, [7, 8, 'closed'])
  await assert.rejects(saveStream('test.bin', 3, parts()), /Incomplete/)
  await assert.rejects(saveStream('test.bin', 2, parts(true)), /corrupt/)
  assert.deepEqual(events.slice(3), [7, 8, 'aborted', 7, 'aborted'])
})

test('the streamed download URL works once, requests bytes on demand and withholds a failed final block', async t => {
  const { acceptSave, savePath, saveResponse } = await import('../src/lib/streamSaveWorker.ts')
  const original = Object.getOwnPropertyDescriptor(navigator, 'serviceWorker')
  t.after(() => {
    if (original) Object.defineProperty(navigator, 'serviceWorker', original)
    else delete navigator.serviceWorker
    delete globalThis.window
    delete globalThis.document
  })
  const controller = {
    postMessage(data, ports) {
      acceptSave({ data, ports, source: {}, waitUntil() {} })
    },
  }
  Object.defineProperty(navigator, 'serviceWorker', { value: { controller }, configurable: true })
  let ready = Promise.withResolvers()
  globalThis.window = {}
  globalThis.document = { createElement: () => ({
    click() {
      assert.equal(this.download, undefined)
      assert(this.href.startsWith(savePath))
      assert(!this.href.includes('private'))
      ready.resolve(saveResponse(this.href))
      assert.equal(saveResponse(this.href).status, 410)
    },
  }) }
  let reads = 0
  async function* source(fail) {
    reads++
    yield Uint8Array.of(1)
    reads++
    yield Uint8Array.of(2)
    if (fail) throw new Error('final checksum failed')
  }
  const completed = saveStream('private file.bin', 2, source(false))
  const response = await ready.promise
  assert.equal(response.headers.get('Cache-Control'), 'no-store')
  assert.match(response.headers.get('Content-Disposition'), /private%20file.bin/)
  const reader = response.body.getReader()
  const first = await reader.read()
  assert.equal(first.value[0], 1)
  assert.equal(reads, 1)
  assert.equal((await reader.read()).value[0], 2)
  assert((await reader.read()).done)
  await completed

  ready = Promise.withResolvers()
  const failed = assert.rejects(saveStream('private.bin', 2, source(true)), /final checksum/)
  const damaged = (await ready.promise).body.getReader()
  assert.equal((await damaged.read()).value[0], 1)
  await assert.rejects(damaged.read(), /Incomplete/)
  await failed
})

test('a resumed large bundle verifies 1,025 pieces without fetching or retaining a list of hashes', async () => {
  const { TorrentSwarmManager } = await import('../src/lib/torrentSwarm.ts')
  const pieceLength = 16 * 1024
  const pieceCount = 1025
  const part = new Uint8Array(pieceLength).fill(63)
  const tail = Uint8Array.of(1, 2, 3)
  const size = (pieceCount - 1) * pieceLength + tail.length
  const full = sha256.create()
  const tree = new TorrentMerkleTree()
  const digest = sha256(part)
  for (let i = 0; i < pieceCount - 1; i++) { full.update(part); tree.add(digest) }
  const expected = hex(full.clone().digest())
  full.update(tail)
  tree.add(sha256(tail))
  const fields = {
    ...torrentMetadata([{ name: 'first', size: size - tail.length, type: '' }, { name: 'tail', size: tail.length, type: '' }]),
    size, pieceLength, pieceCount, plaintextSha256: hex(full.digest()), piecesRoot: tree.root(),
  }
  const encryption = generateTorrentEncryption()
  const keyBytes = base64UrlDecode(encryption.keyB64)
  const noncePrefixBytes = base64UrlDecode(encryption.noncePrefixB64)
  const infoHash = computeTorrentInfoHash(fields)
  const swarmId = computeTorrentSwarmId(infoHash, keyBytes)
  const torrent = normalizeTorrentAttachment({ ...fields, v: 2, infoHash, swarmId, encryption })
  const getPiece = (_, pieceIndex) => encryptTorrentPiece({
    keyBytes, noncePrefixBytes, infoHash, pieceIndex, plaintext: pieceIndex === pieceCount - 1 ? tail : part,
  })
  let completed
  const manager = new TorrentSwarmManager({
    contiguousPieces: async () => pieceCount, getShare: async () => null, getPiece, listPieceIndices: assert.fail,
  }, {
    getSelfPubkey: () => 'b'.repeat(64), getOwnPubkeys: () => new Set(),
    getTrustedSet: () => new Set([sender]), getBlockedSet: () => new Set(),
    onTransferUpdate: state => assert.notEqual(state.phase, 'error'), sendDirectSignal: assert.fail,
    publishSwarmBroadcast: assert.fail,
    onDownloadCompleted: async (_, pieceHashes, fileHashes) => { completed = { pieceHashes, fileHashes } },
  })
  try {
    await manager.startDownload(torrent, sender, [])
    assert.deepEqual(completed, { pieceHashes: [], fileHashes: [expected, hash(tail)] })
    const result = await readVerifiedTorrentFile({ ...torrent, ...completed }, 1, i => {
      assert.equal(i, pieceCount - 1)
      return getPiece(swarmId, i)
    })
    assert.deepEqual(new Uint8Array(await result.arrayBuffer()), tail)
  } finally {
    manager.destroy()
  }
})
