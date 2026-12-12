import { test } from 'node:test'
import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { generateSecretKey, getPublicKey } from 'nostr-tools'
import { IdentityManager } from '../src/lib/identity.ts'
import { cloudDevices, deviceCapacity } from '../src/lib/cloudDevices.ts'
import { PersonalVault, cloudDigest, deriveProfileCloudKey } from '../src/lib/cloudVault.ts'
import { sanitizeDeviceStorage } from '../src/lib/deviceStorage.ts'
import { mergeCrdtStates, createEmptyCrdtState, computeCrdtStateHash } from '../src/lib/deviceSync.ts'

const secretKey = generateSecretKey()
const secret = Buffer.from(secretKey).toString('hex')
const owner = getPublicKey(secretKey)
const material = { mode: 'auto', pubkey: owner, secretKey }
const key = await deriveProfileCloudKey(owner, material)
const wrongKeyForOwner = () => deriveProfileCloudKey(owner, { ...material, secretKey: generateSecretKey() })

class Store {
  data = new Map()
  reads = 0
  writes = 0
  conflicts = 0
  async get(id) {
    this.reads++
    const bytes = this.data.get(id)
    if (!bytes) throw new Error('object not found')
    return bytes.slice()
  }
  async put(id, bytes, expected) {
    this.writes++
    const hash = await cloudDigest(bytes)
    const prev = this.data.get(id)
    if (expected !== undefined && (prev ? this.hashes.get(id) : null) !== expected) {
      this.conflicts++
      throw new Error('write conflict')
    }
    this.data.set(id, bytes.slice())
    this.hashes.set(id, hash)
  }
  hashes = new Map()
  async remove(id) { this.data.delete(id); this.hashes.delete(id) }
  vault() { return new PersonalVault(this, owner, key) }
}
async function receive(vault, entry) {
  const bytes = []
  for await (const part of vault.download(entry)) bytes.push(Buffer.from(part))
  return Buffer.concat(bytes)
}

test('only opaque encrypted objects reach storage, even for identical plaintext', async () => {
  const store = new Store()
  assert.equal(key.extractable, false)
  assert.equal(key.algorithm.name, 'AES-GCM')
  assert.equal(key.algorithm.length, 256)
  const name = 'private_Ålice_2026'
  const plain = 'raw secret content'
  for (let i = 0; i < 2; i++) await store.vault().upload(name, new Blob([plain]))
  for (const [id, bytes] of store.data) {
    assert.match(id, /^[a-f0-9]{64}$/)
    for (const text of [name, name.toLowerCase(), plain, secret, 'manifest']) assert.ok(!Buffer.from(bytes).includes(text))
  }
  const list = await store.vault().browse('PRIVATE_A\u030a')
  assert.equal(list.count, 2)
  assert.equal(list.entries.length, 2)
  assert.notEqual(list.entries[0].manifest, list.entries[1].manifest)
  assert.equal((await receive(store.vault(), list.entries[0])).toString(), plain)
  const wrong = new PersonalVault(store, owner, await wrongKeyForOwner())
  await assert.rejects(wrong.upload(name, new Blob([plain])), /verification/)
  const other = new PersonalVault(store, owner, await deriveProfileCloudKey('b'.repeat(64), { ...material, pubkey: 'b'.repeat(64) }))
  await assert.rejects(other.browse(), /verification/)
  assert.equal((await store.vault().browse()).count, 2)
})

test('a restored Agnostr private key opens files and backups across devices without storing a cloud key', async () => {
  const store = new Store()
  const auto = new IdentityManager({ signMode: 'auto', deviceSeedHex: secret, localSecretRaw: '', nickname: 'First' })
  const imported = new IdentityManager({ signMode: 'local', deviceSeedHex: null, localSecretRaw: auto.getState().exportableNsec, nickname: 'Second' })
  const original = new PersonalVault(store, owner, await deriveProfileCloudKey(owner, auto.getMasterKeyMaterial()))
  const restored = new PersonalVault(store, owner, await deriveProfileCloudKey(owner, imported.getMasterKeyMaterial()))
  for (const kind of ['history', 'file']) {
    const entry = await original.upload(kind, new Blob([kind]), kind)
    assert.equal((await receive(restored, entry)).toString(), kind)
  }
  assert.equal((await restored.browse()).count, 2)
  assert.equal(auto.getDeviceSeedHex(), secret)
  assert.equal(imported.getMasterKeyMaterial().pubkey, owner)
  await assert.rejects(deriveProfileCloudKey(owner, { mode: 'extension', pubkey: owner, secretKey: null }), /Extension/)
  await assert.rejects(deriveProfileCloudKey(owner, { ...material, secretKey: null }), /private key/)
  await assert.rejects(deriveProfileCloudKey('a'.repeat(64), material), /profile changed/)
  await assert.rejects(crypto.subtle.exportKey('raw', key))
  const another = generateSecretKey()
  const pk = getPublicKey(another)
  const separate = new PersonalVault(store, pk, await deriveProfileCloudKey(pk, { mode: 'local', pubkey: pk, secretKey: another }))
  assert.equal((await separate.browse()).count, 0)
  await assert.rejects(separate.verify((await restored.browse()).entries[0]), /verification/)
})

test('local libraries share one device card and capacity, even with a matching remote name', () => {
  const host = { hostPubkey: 'h', name: 'MacBook', authorized: true, online: true, capabilities: ['cloud-v1'], isLocalMachine: true }
  const remote = { ...host, hostPubkey: 'r', isLocalMachine: false }
  const grouped = cloudDevices([host, remote, { ...remote, hostPubkey: 'guest', authorized: false }])
  assert.deepEqual(grouped.map(d => d.name), ['MacBook', 'MacBook'])
  assert.deepEqual(grouped.map(d => d.locations.map(l => l.id)), [['local', 'h'], ['r']])
  const stats = { local: { availableBytes: 10 }, h: { availableBytes: 10 }, r: { availableBytes: 5 } }
  const total = devices => devices.reduce((sum, d) => sum + (deviceCapacity(d, stats)?.availableBytes ?? 0), 0)
  assert.equal(total(grouped), 15)
  stats.h.availableBytes = 14
  assert.equal(total(grouped), 19)
  for (const state of [{ online: false }, { capabilities: ['cloud-disabled'] }, { capabilities: [] }]) {
    const offline = cloudDevices([{ ...host, ...state }])
    assert.equal(offline.length, 1)
    assert.ok(offline[0].locations[1].problem)
    assert.equal(total(offline), 10)
  }
  assert.equal(cloudDevices([remote]).length, 2)
  assert.equal(cloudDevices([])[0].name, 'This device')
  assert.equal(total(cloudDevices([host, { ...host, hostPubkey: 'r' }])), 14)
})

test('cold prefix and deep pages skip unrelated branches and manifests, even after splits and deletes', async () => {
  const store = new Store()
  const vault = store.vault()
  const count = 1200
  for (let i = 0; i < count; i++) {
    const name = String((i * 731) % count).padStart(5, '0')
    await vault.upload(name, new Blob(['x']))
  }
  store.reads = 0
  const cold = store.vault()
  const page = await cold.browse('011', 65, 15)
  assert.equal(page.count, count)
  assert.equal(page.bytes, count)
  assert.equal(page.entries[0].name, '01165')
  assert.ok(page.more)
  assert.ok(store.reads <= 5, `${store.reads} reads`)
  store.reads = 0
  assert.equal((await cold.browse('011', 65, 15)).entries.length, 15)
  assert.equal(store.reads, 1)
  store.reads = 0
  const end = await store.vault().browse('', 1190, 15)
  assert.equal(end.entries.length, 10)
  assert.equal(end.more, false)
  assert.ok(store.reads <= 4)
  for (const e of end.entries) await vault.remove(e)
  assert.equal((await store.vault().browse('0119')).entries.length, 0)
  assert.equal((await store.vault().browse()).count, 1190)
})

test('concurrent profile writers compare revisions, including on an empty host', async () => {
  const store = new Store()
  const put = store.put.bind(store)
  const root = await cloudDigest(new TextEncoder().encode('agnostr/cloud/profile/1/root/' + owner))
  let release
  const simultaneous = new Promise(resolve => { release = resolve })
  let arrived = 0
  store.put = async (id, bytes, expected) => {
    if (id === root && ++arrived <= 2) {
      if (arrived === 2) release()
      await simultaneous
    }
    return put(id, bytes, expected)
  }
  const entries = await Promise.all(['a', 'b'].map(name => store.vault().upload(name, new Blob([name]))))
  assert.ok(store.conflicts)
  assert.deepEqual((await store.vault().browse()).entries.map(e => e.name), ['a', 'b'])
  for (const entry of entries) assert.equal((await receive(store.vault(), entry)).toString(), entry.name)
  await store.vault().remove(entries[0])
  await assert.rejects(store.vault().remove(entries[0]))
  assert.equal((await store.vault().browse()).count, 1)
})

test('interruption preserves the previous tree, lost commit acknowledgment is reconciled', async () => {
  const store = new Store()
  const original = await store.vault().upload('keep', new Blob(['keep']))
  const before = store.data.size
  const put = store.put.bind(store)
  const failure = store.writes + 2
  store.put = async (...args) => {
    await put(...args)
    if (store.writes === failure) throw new Error('offline')
  }
  await assert.rejects(store.vault().upload('drop', new Blob([randomBytes(5 * 1024 * 1024)])), /offline/)
  assert.equal(store.data.size, before)
  assert.equal((await receive(store.vault(), original)).toString(), 'keep')
  store.put = async (...args) => {
    await put(...args)
    if (typeof args[2] === 'string') throw new Error('timeout')
  }
  await store.vault().upload('second', new Blob([]))
  assert.equal((await store.vault().browse()).count, 2)
})

test('copy verifies all chunks before deletion and rejects tampering', async () => {
  const src = new Store(), dest = new Store(), broken = new Store()
  const bytes = randomBytes(5 * 1024 * 1024)
  const first = await src.vault().upload('binary', new Blob([bytes]))
  const get = broken.get.bind(broken)
  broken.get = async id => {
    const data = await get(id)
    if (data.length > 1024) data[0] ^= 1
    return data
  }
  await assert.rejects(src.vault().transfer(first, broken.vault(), true), /verification/)
  assert.equal((await src.vault().browse()).count, 1)
  const copy = await src.vault().transfer(first, dest.vault(), true)
  assert.deepEqual(await receive(dest.vault(), copy), bytes)
  assert.equal((await src.vault().browse()).count, 0)
  assert.equal(src.data.size, 1)
  dest.data.get(copy.manifest)[10] ^= 1
  await assert.rejects(receive(dest.vault(), copy), /verification/)
})

test('capacity reports validate and survive older inventory records', () => {
  const storage = { capacityBytes: 111, availableBytes: 22, measuredAt: 20 }
  assert.equal(sanitizeDeviceStorage({ ...storage, availableBytes: 112 }), undefined)
  const old = createEmptyCrdtState(), current = createEmptyCrdtState()
  const record = { deviceId: 'mobile', label: 'Mobile', updatedAt: 110, lastSyncedAt: 110 }
  old.devices = { mobile: record }
  current.devices = { mobile: { ...record, storage } }
  assert.notEqual(computeCrdtStateHash(old), computeCrdtStateHash(current))
  for (const [a, b] of [[old, current], [current, old]]) {
    const result = mergeCrdtStates(a, b)
    assert.deepEqual(result.merged.devices.mobile.storage, storage)
  }
})

test('a manually chosen independent copy survives an outage and retries use no extra storage', async () => {
  const source = new Store(), second = new Store(), third = new Store()
  const src = source.vault()
  const file = await src.upload('report', new Blob(['independent']))
  assert.equal(second.data.size, 0)
  assert.equal(third.data.size, 0)
  assert.equal(await second.vault().findCopy(file), undefined)
  const copy = await src.transfer(file, second.vault(), false)
  const writes = second.writes
  assert.notEqual(copy.manifest, file.manifest)
  assert.deepEqual(await second.vault().findCopy(file), copy)
  assert.deepEqual(await src.transfer(file, second.vault(), false), copy)
  assert.equal(second.writes, writes)
  assert.equal((await second.vault().browse()).count, 1)
  const unrelated = await second.vault().upload(file.name, new Blob(['independent']))
  assert.notEqual(copy.id, unrelated.id)
  source.get = () => { throw new Error('source offline') }
  const recovery = second.vault()
  assert.equal((await receive(recovery, await recovery.findCopy(file))).toString(), 'independent')
  const restored = await recovery.transfer(copy, third.vault(), false)
  await recovery.remove(copy)
  assert.equal((await third.vault().findCopy(file)).manifest, restored.manifest)
  assert.equal((await recovery.browse()).count, 1)
  assert.equal((await receive(third.vault(), restored)).toString(), 'independent')
})

test('a failed capacity check leaves both the original copy and the destination untouched', async () => {
  const src = new Store(), dest = new Store()
  const entry = await src.vault().upload('saved', new Blob(['abc']))
  dest.available = async () => 3
  await assert.rejects(src.vault().transfer(entry, dest.vault(), true), /Insufficient space/)
  assert.equal(dest.writes, 0)
  assert.equal((await src.vault().browse()).count, 1)
})

test('encrypted cleanup records reclaim a failed upload after reconnect without touching committed files', async () => {
  const store = new Store()
  const rows = new Map()
  const pending = new Set()
  store.journal = {
    async stage(session, i, bytes) {
      const list = rows.get(session) ?? []
      assert.equal(i, list.length)
      list.push(bytes)
      rows.set(session, list)
    },
    async finish(session) { rows.delete(session) },
    async abandon(session) { pending.add(session) },
    async pending() { return Array.from(pending) },
    async claim(session) { return rows.get(session) },
    async forget(session) { pending.delete(session); rows.delete(session) },
  }
  const entry = await store.vault().upload('keep', new Blob(['never reclaim']))
  const before = store.data.size
  assert.equal(rows.size, 0)
  const put = store.put.bind(store), remove = store.remove.bind(store)
  store.put = async (...args) => { await put(...args); throw new Error('offline') }
  store.remove = async () => { throw new Error('offline') }
  await assert.rejects(store.vault().upload('partial', new Blob(['interrupt'])), /offline/)
  assert.equal(await store.vault().pendingCleanup(), 1)
  assert.equal(store.data.size, before + 1)
  store.put = put
  store.remove = remove
  const wrongKey = new PersonalVault(store, owner, await wrongKeyForOwner())
  await assert.rejects(wrongKey.reclaimInterrupted(), /verification/)
  assert.equal(store.data.size, before + 1)
  await store.vault().reclaimInterrupted()
  assert.equal(await store.vault().pendingCleanup(), 0)
  assert.equal(store.data.size, before)
  assert.equal((await receive(store.vault(), entry)).toString(), 'never reclaim')
})

test('encrypted nested folders survive renames and reject stale or nonempty deletes', async () => {
  const store = new Store()
  const vault = store.vault()
  const top = await vault.createFolder('Hidden library')
  await assert.rejects(vault.createFolder('HIDDEN LIBRARY'), /already/)
  const sub = await vault.createFolder('Subfolder', top)
  const file = await vault.upload('My secret.txt', new Blob(['private'], { type: 'text/plain' }), 'file', undefined, undefined, sub)
  assert.deepEqual((await vault.browse()).entries.map(e => e.id), [top.id])
  assert.deepEqual((await vault.browse('', 0, 10, { folder: top })).entries.map(e => e.id), [sub.id])
  assert.equal((await vault.browse('', 0, 10, { folder: sub })).entries[0].mime, 'text/plain')
  await assert.rejects(vault.remove(top), /Empty the folder/)
  await assert.rejects(vault.remove(sub), /Empty the folder/)
  const renamed = await vault.rename(top, 'Personal')
  await assert.rejects(vault.createFolder('New', top), /folder changed/)
  assert.equal((await store.vault().browse('', 0, 10, { folder: renamed })).entries[0].id, sub.id)
  const moved = await vault.moveToFolder(file)
  assert.equal(moved.manifest, file.manifest)
  await assert.rejects(vault.remove(file))
  await vault.remove(sub)
  await assert.rejects(vault.moveToFolder(moved, sub), /folder changed/)
  await vault.remove(renamed)
  assert.equal((await receive(store.vault(), moved)).toString(), 'private')
  for (const bytes of store.data.values()) {
    for (const word of ['Personal', 'Subfolder', 'My secret', 'private', 'text/plain']) assert(!Buffer.from(bytes).includes(word))
  }
  await vault.remove(moved)
  assert.equal(store.data.size, 1)
})

test('copy lookup follows independent folder moves and renames without decrypting file contents', async () => {
  const src = new Store().vault(), dest = new Store().vault()
  const file = await src.upload('One', new Blob(['independent']))
  const folder = await dest.createFolder('Folder')
  const copy = await src.transfer(file, dest, false)
  const moved = await dest.moveToFolder(await dest.rename(copy, 'Local'), folder)
  const renamed = await src.rename(file, 'Remote')
  assert.equal((await dest.findCopy(renamed)).name, 'Local')
  assert.equal((await src.findCopy(moved)).name, 'Remote')
  assert.equal((await src.transfer(renamed, dest, false)).manifest, moved.manifest)
  assert.equal((await dest.browse()).count, 2)
  await dest.remove(moved)
  assert.equal(await dest.findCopy(renamed), undefined)
  const again = await src.transfer(renamed, dest, false)
  assert.equal((await dest.findCopy(file)).manifest, again.manifest)
})

test('filtering and sorting apply across encrypted pages inside the selected folder', async () => {
  const store = new Store(), vault = store.vault()
  const folder = await vault.createFolder('many')
  for (let i = 0; i < 220; i++) {
    await vault.upload('img' + String(i).padStart(3, '0'), new Blob([new Uint8Array(i)]), 'file', undefined, undefined, folder)
  }
  const outside = await vault.upload('img999', new Blob([new Uint8Array(5000)]))
  const sorted = await vault.browse('img', 7, 11, { folder, order: 'largest', accept: item => item.size % 2 === 0 })
  assert.equal(sorted.entries[0].size, 204)
  assert.equal(sorted.entries.at(-1).size, 184)
  assert(sorted.more)
  const reverse = await vault.browse('img0', 95, 12, { folder, order: 'reverse' })
  assert.equal(reverse.entries.length, 5)
  assert.equal(reverse.entries[0].name, 'img004')
  assert.equal(reverse.more, false)
  assert.equal((await vault.browse('img')).entries[0].id, outside.id)
  assert.equal((await vault.browse('', 1, 5)).entries[0].id, folder.id)
  assert.equal((await vault.browse('', 0, 1, { folder, order: 'newest' })).entries[0].size >= 210, true)
  const controller = new AbortController()
  controller.abort()
  await assert.rejects(vault.browse('', 0, 5, { signal: controller.signal }), { name: 'AbortError' })
})

test('media reads authenticate only the requested chunks and stop on damage or cancellation', async () => {
  const store = new Store()
  const data = randomBytes(9 * 1024 * 1024)
  const file = await store.vault().upload('Video.mp4', new Blob([data]))
  store.reads = 0
  const read = store.vault().chunkReader(file)
  assert.deepEqual(Buffer.from(await read(2)), data.subarray(8 * 1024 * 1024))
  assert.equal(store.reads, 3)
  assert.deepEqual(Buffer.from(await read(0)), data.subarray(0, 4 * 1024 * 1024))
  assert.equal(store.reads, 4)
  await assert.rejects(read(-1))
  await assert.rejects(read(3))
  await assert.rejects(read(1, AbortSignal.abort()), { name: 'AbortError' })
  for (const bytes of store.data.values()) if (bytes.length > 1024 * 1024) bytes[12] ^= 1
  await assert.rejects(read(1), /verification/)
})
