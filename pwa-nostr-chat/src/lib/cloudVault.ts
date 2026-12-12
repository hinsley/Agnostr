import { mediaChunkSize as CHUNK } from './mediaRange.ts'
import type { SigningKeyMaterial } from './identity.ts'
import type { CloudHostClient } from '../types/aggregate.ts'

export interface UploadJournal {
  stage(session: string, sequence: number, sealed: Uint8Array): Promise<void>
  finish(session: string): Promise<void>
  abandon(session: string): Promise<void>
  pending(): Promise<string[]>
  claim(session: string): Promise<Uint8Array[]>
  forget(session: string): Promise<void>
}

export interface CloudStore {
  journal?: UploadJournal
  available?(): Promise<number | undefined>
  get(id: string): Promise<Uint8Array>
  put(id: string, bytes: Uint8Array, expectedSha256?: string | null): Promise<void>
  remove(id: string): Promise<void>
}

export function hostStore(client: CloudHostClient, host: string): CloudStore {
  return {
    available: async () => (await client.stat(host)).availableBytes,
    get: id => client.get(host, id),
    put: (id, bytes, expected) => client.put(host, id, bytes, expected),
    remove: id => client.remove(host, id),
  }
}

const enc = new TextEncoder()
const dec = new TextDecoder('utf-8', { fatal: true })
const hex = (bytes: Uint8Array) => Array.from(bytes, b => b.toString(16).padStart(2, '0')).join('')
const random = (length: number) => crypto.getRandomValues(new Uint8Array(length))
export async function cloudDigest(bytes: Uint8Array): Promise<string> {
  return hex(new Uint8Array(await crypto.subtle.digest('SHA-256', bytes.slice())))
}

const profileContext = 'agnostr/cloud/profile/1'

export async function deriveProfileCloudKey(owner: string, material: SigningKeyMaterial): Promise<CryptoKey> {
  if (!/^[a-f0-9]{64}$/.test(owner) || material.pubkey !== owner) {
    throw new Error('The active Agnostr profile changed. Reopen Personal Cloud.')
  }
  if (material.mode === 'extension' || material.secretKey?.length !== 32) {
    throw new Error('Personal Cloud needs this profile’s private key on the device. Extension signers cannot unlock it.')
  }
  const bytes = new Uint8Array(material.secretKey)
  try {
    const seed = await crypto.subtle.importKey('raw', bytes, 'HKDF', false, ['deriveKey'])
    return crypto.subtle.deriveKey({
      name: 'HKDF', hash: 'SHA-256', salt: enc.encode(owner), info: enc.encode(profileContext),
    }, seed, { name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt'])
  } finally {
    bytes.fill(0)
  }
}

export interface CloudEntry {
  id: string
  name: string
  kind: 'file' | 'history' | 'folder'
  parent?: string
  originalName?: string
  mime?: string
  size: number
  createdAt: number
  manifest: string
  fingerprint: string
}
type Ref = { id: string; first: string; last: string; count: number; bytes: number }
type Node = { items: CloudEntry[] } | { children: Ref[] }
type Head = { v: 1; revision: number; tree: Ref | null; relocated?: Ref | null }
export type CloudOrder = 'name' | 'reverse' | 'newest' | 'largest'
type BrowseOptions = {
  folder?: CloudEntry
  order?: CloudOrder
  accept?: (entry: CloudEntry) => boolean
  signal?: AbortSignal
}
type Progress = (bytes: number, total: number) => void
type Changes = { added: string[]; obsolete: string[] }
const normalize = (name: string) => name.normalize('NFKC').toLowerCase()
const directory = (id?: string) => id ? '\0' + id + '\0' : ''
const sortKey = (entry: CloudEntry) => directory(entry.parent) + normalize(entry.name) + '\0' + entry.id
const byId = (entry: CloudEntry) => entry.id
const relocated = (entry: CloudEntry) => !!(entry.parent || entry.originalName) && entry.kind !== 'folder'
const compare = (a: string, b: string) => a < b ? -1 : a > b ? 1 : 0
// Only the encrypted index contains the hash of the ordered plaintext chunk digests.
const fingerprint = (digests: string[]) => cloudDigest(enc.encode(digests.join('')))
const PAGE = 96
const PARTS = 256
const invalid = () => new Error('Cloud data failed verification. Check the private key and storage device.')
const missing = (err: unknown) => /not found/i.test(String(err))
const checkAbort = (signal?: AbortSignal) => signal?.throwIfAborted()

export class PersonalVault {
  private store: CloudStore
  private key: CryptoKey
  private root: Promise<string>
  private pages = new Map<string, Node>()

  constructor(store: CloudStore, owner: string, key: CryptoKey) {
    this.store = store
    this.key = key
    this.root = cloudDigest(enc.encode(`${profileContext}/root/${owner}`))
  }

  private async seal(type: string, bytes: Uint8Array) {
    const iv = random(12)
    const cipher = await crypto.subtle.encrypt({ name: 'AES-GCM', iv, additionalData: enc.encode(type) }, this.key, bytes.slice())
    const out = new Uint8Array(12 + cipher.byteLength)
    out.set(iv)
    out.set(new Uint8Array(cipher), 12)
    return out
  }

  private async open(type: string, bytes: Uint8Array) {
    try {
      return new Uint8Array(await crypto.subtle.decrypt({
        name: 'AES-GCM', iv: bytes.slice(0, 12), additionalData: enc.encode(type),
      }, this.key, bytes.slice(12)))
    } catch { throw invalid() }
  }

  private async head(): Promise<{ hash: string | null; data: Head }> {
    let bytes
    try { bytes = await this.store.get(await this.root) }
    catch (err) {
      if (missing(err)) return { hash: null, data: { v: 1, revision: 0, tree: null } }
      throw err
    }
    const data: Head = JSON.parse(dec.decode(await this.open('index', bytes)))
    if (data.v !== 1 || !Number.isSafeInteger(data.revision)) throw invalid()
    return { hash: await cloudDigest(bytes), data }
  }

  private async write(type: string, bytes: Uint8Array, added: string[], session?: string) {
    const cipher = await this.seal(type, bytes)
    const id = await cloudDigest(cipher)
    if (session && this.store.journal) {
      const sealed = await this.seal(`pending/${session}/${added.length}`, enc.encode(id))
      await this.store.journal.stage(session, added.length, sealed)
    }
    added.push(id)
    await this.store.put(id, cipher, null)
    return id
  }

  private async read(type: string, id: string) {
    const cipher = await this.store.get(id)
    if (await cloudDigest(cipher) !== id) throw invalid()
    return this.open(type, cipher)
  }

  private async readNode(ref: Ref): Promise<Node> {
    const cached = this.pages.get(ref.id)
    if (cached) return cached
    const node: Node = JSON.parse(dec.decode(await this.read('page', ref.id)))
    if (this.pages.size >= 16) this.pages.delete(this.pages.keys().next().value!)
    this.pages.set(ref.id, node)
    return node
  }

  private async save(node: Node, changes: Changes, keyOf = sortKey): Promise<Ref[]> {
    const list = 'items' in node ? node.items : node.children
    if (!list.length) return []
    if (list.length > PAGE) {
      const mid = Math.floor(list.length / 2)
      const left = 'items' in node ? { items: node.items.slice(0, mid) } : { children: node.children.slice(0, mid) }
      const right = 'items' in node ? { items: node.items.slice(mid) } : { children: node.children.slice(mid) }
      return [...await this.save(left, changes, keyOf), ...await this.save(right, changes, keyOf)]
    }
    const id = await this.write('page', enc.encode(JSON.stringify(node)), changes.added)
    if ('items' in node) return [{
      id, first: keyOf(node.items[0]), last: keyOf(node.items.at(-1)!),
      count: node.items.length, bytes: node.items.reduce((n, e) => n + e.size, 0),
    }]
    return [{
      id, first: node.children[0].first, last: node.children.at(-1)!.last,
      count: node.children.reduce((n, e) => n + e.count, 0), bytes: node.children.reduce((n, e) => n + e.bytes, 0),
    }]
  }

  // Rewrite only the leaf and ancestors affected by this change.
  private async change(ref: Ref | null, entry: CloudEntry, remove: boolean, changes: Changes, keyOf = sortKey): Promise<Ref[]> {
    const node = ref ? await this.readNode(ref) : { items: [] }
    if (ref) changes.obsolete.push(ref.id)
    const key = keyOf(entry)
    if ('items' in node) {
      const index = node.items.findIndex(item => keyOf(item) === key)
      if (remove) {
        if (index === -1 || node.items[index].manifest !== entry.manifest || node.items[index].name !== entry.name) throw new Error('This file has changed. Refresh the list.')
        return this.save({ items: node.items.filter((_, i) => i !== index) }, changes, keyOf)
      }
      if (index !== -1) throw new Error('This file already exists.')
      return this.save({ items: [...node.items, entry].sort((a, b) => compare(keyOf(a), keyOf(b))) }, changes, keyOf)
    }
    const children = node.children.slice()
    let i = children.findIndex(child => child.last >= key)
    if (i < 0) i = children.length - 1
    children.splice(i, 1, ...await this.change(children[i], entry, remove, changes, keyOf))
    return this.save({ children }, changes, keyOf)
  }

  private async updateTree(tree: Ref | null, entry: CloudEntry, remove: boolean, changes: Changes, keyOf = sortKey) {
    const roots = await this.change(tree, entry, remove, changes, keyOf)
    return roots.length > 1 ? (await this.save({ children: roots }, changes, keyOf))[0] : roots[0] ?? null
  }

  private async lookup(ref: Ref | null, key: string, keyOf = sortKey): Promise<CloudEntry | undefined> {
    while (ref && ref.first <= key && ref.last >= key) {
      const node = await this.readNode(ref)
      if ('items' in node) return node.items.find(e => keyOf(e) === key)
      ref = node.children.find(child => child.first <= key && child.last >= key) ?? null
    }
  }

  private async hasPrefix(ref: Ref | null, prefix: string, except?: string): Promise<boolean> {
    if (!ref || ref.last < prefix || ref.first.slice(0, prefix.length) > prefix) return false
    const node = await this.readNode(ref)
    if ('items' in node) return node.items.some(e => e.id !== except && sortKey(e).startsWith(prefix))
    for (const child of node.children) if (await this.hasPrefix(child, prefix, except)) return true
    return false
  }

  async pendingCleanup() {
    return (await this.store.journal?.pending())?.length ?? 0
  }

  async reclaimInterrupted(signal?: AbortSignal) {
    const journal = this.store.journal
    if (!journal) return
    for (const session of await journal.pending()) {
      const rows = await journal.claim(session)
      if (!rows.length) continue
      for (const [i, bytes] of rows.entries()) {
        checkAbort(signal)
        const id = dec.decode(await this.open(`pending/${session}/${i}`, bytes))
        if (!/^[a-f0-9]{64}$/.test(id)) throw invalid()
        await this.store.remove(id)
      }
      await journal.forget(session)
    }
  }

  private async discard(ids: string[]) {
    let failed = 0
    for (const id of ids) {
      try { await this.store.remove(id) } catch {
        if (++failed >= 2) break
      }
    }
    return failed
  }

  private async commit(entry: CloudEntry, remove: boolean, staged: string[], signal?: AbortSignal,
    previous?: CloudEntry, folder?: CloudEntry) {
    let uncertain = false
    try {
      for (let attempt = 0; attempt < 6; attempt++) {
        checkAbort(signal)
        const { data, hash } = await this.head()
        const changes: Changes = { added: [], obsolete: [] }
        try {
          if (entry.kind === 'folder') {
            if (remove && await this.hasPrefix(data.tree, directory(entry.id))) throw new Error('Empty the folder before deleting it.')
            if (!remove && await this.hasPrefix(data.tree, directory(entry.parent) + normalize(entry.name) + '\0', entry.id)) {
              throw new Error('That name is already in use.')
            }
          }
          if (entry.parent && !remove && entry.parent !== previous?.parent) await this.checkFolder(data.tree, folder, entry.parent)
          // Both lookups change under the same conditional root write. File contents stay in place.
          const old = remove ? entry : previous
          if (old) {
            data.tree = await this.updateTree(data.tree, old, true, changes)
            if (relocated(old)) data.relocated = await this.updateTree(data.relocated ?? null, old, true, changes, byId)
          }
          if (!remove) {
            data.tree = await this.updateTree(data.tree, entry, false, changes)
            if (relocated(entry)) data.relocated = await this.updateTree(data.relocated ?? null, entry, false, changes, byId)
          }
          data.revision++
          const next = await this.seal('index', enc.encode(JSON.stringify(data)))
          checkAbort(signal)
          const root = await this.root
          try { await this.store.put(root, next, hash) }
          catch (err) {
            if (/conflict/i.test(String(err))) {
              await this.discard(changes.added)
              continue
            }
            // A lost reply can follow a successful commit. Preserve every object the index may reference.
            uncertain = true
            const current = await this.head().catch(() => null)
            if (current?.hash !== await cloudDigest(next)) {
              throw new Error(`Could not confirm the update. Refresh before retrying. ${String(err)}`)
            }
          }
          return await this.discard(changes.obsolete)
        } catch (err) {
          if (!uncertain) await this.discard(changes.added)
          if (missing(err) && (await this.head()).hash !== hash) continue
          throw err
        }
      }
      throw new Error('Another device is updating this library. Please retry.')
    } catch (err) {
      if (!uncertain) await this.discard(staged)
      throw err
    }
  }

  private async checkFolder(tree: Ref | null, folder: CloudEntry | undefined, id: string) {
    if (!folder || folder.id !== id || (await this.lookup(tree, sortKey(folder)))?.kind !== 'folder') {
      throw new Error('This folder changed. Return to All files and reopen it.')
    }
  }

  async browse(query = '', offset = 0, limit = 32, options: BrowseOptions = {}) {
    const { folder, order, accept, signal } = options
    const prefix = directory(folder?.id) + normalize(query)
    const reverse = order === 'reverse'
    const ranked = order === 'newest' || order === 'largest'
    const rank = (a: CloudEntry, b: CloudEntry) =>
      (order === 'newest' ? b.createdAt - a.createdAt : b.size - a.size) || compare(sortKey(a), sortKey(b))
    const keep = limit + 1 + (ranked ? offset : 0)
    for (let attempt = 0; ; attempt++) {
      checkAbort(signal)
      const { data, hash } = await this.head()
      const entries: CloudEntry[] = []
      let skip = ranked ? 0 : Math.max(0, offset)
      const visit = async (ref: Ref): Promise<void> => {
        checkAbort(signal)
        if (!ranked && entries.length > limit) return
        if (ref.last < prefix || ref.first.slice(0, prefix.length) > prefix || (!folder && ref.last.startsWith('\0'))) return
        if (!accept && skip >= ref.count && (folder || !ref.first.startsWith('\0')) && ref.first.startsWith(prefix) && ref.last.startsWith(prefix)) {
          skip -= ref.count
          return
        }
        const node = await this.readNode(ref)
        if ('children' in node) {
          for (const child of reverse ? node.children.slice().reverse() : node.children) await visit(child)
        } else {
          for (const item of reverse ? node.items.slice().reverse() : node.items) {
            if (item.parent !== folder?.id || !sortKey(item).startsWith(prefix) || (accept && !accept(item))) continue
            if (skip > 0) skip--
            else entries.push({ ...item })
            if (!ranked && entries.length > limit) break
          }
          if (ranked && entries.length > 2 * keep) entries.sort(rank).splice(keep)
        }
      }
      try {
        if (folder) await this.checkFolder(data.tree, folder, folder.id)
        if (data.tree) await visit(data.tree)
        if (ranked) entries.sort(rank).splice(0, offset)
        return { entries: entries.slice(0, limit), more: entries.length > limit, count: data.tree?.count ?? 0, bytes: data.tree?.bytes ?? 0 }
      } catch (err) {
        if (attempt >= 2 || !missing(err) || (await this.head()).hash === hash) throw err
      }
    }
  }

  private cleanName(raw: string) {
    const name = raw.trim()
    if (!name || name === '.' || name === '..' || /[/\\]/.test(name) || name.includes('\0') || name.length > 255) {
      throw new Error('Choose a name of up to 255 characters without slashes.')
    }
    return name
  }

  async createFolder(name: string, parent?: CloudEntry) {
    const entry: CloudEntry = { kind: 'folder', name: this.cleanName(name), id: hex(random(16)),
      parent: parent?.id, createdAt: Date.now(), size: 0, manifest: '', fingerprint: '' }
    await this.commit(entry, false, [], undefined, undefined, parent)
    return entry
  }

  async rename(entry: CloudEntry, name: string) {
    const next = { ...entry, name: this.cleanName(name), originalName: entry.originalName ?? entry.name }
    await this.commit(next, false, [], undefined, entry)
    return next
  }

  async moveToFolder(entry: CloudEntry, folder?: CloudEntry) {
    if (entry.kind === 'folder') throw new Error('Only files can move between folders.')
    const next = { ...entry, parent: folder?.id }
    await this.commit(next, false, [], undefined, entry, folder)
    return next
  }

  async upload(name: string, file: Blob, kind: 'file' | 'history' = 'file', progress?: Progress, signal?: AbortSignal, folder?: CloudEntry) {
    async function* chunks() {
      for (let i = 0; i < file.size; i += CHUNK) yield new Uint8Array(await file.slice(i, i + CHUNK).arrayBuffer())
    }
    return this.ingest(name, file.size, kind, chunks(), progress, signal, undefined, folder, file.type)
  }

  private async ingest(name: string, size: number, kind: CloudEntry['kind'], chunks: AsyncIterable<Uint8Array>, progress?: Progress, signal?: AbortSignal, source?: CloudEntry, folder?: CloudEntry, mime?: string) {
    if (!name || name.includes('\0') || name.length > 1024) throw new Error('Invalid filename.')
    await this.head()
    const available = await this.store.available?.()
    // Allow for authentication tags, manifests and replacement index pages.
    if (available !== undefined && available < size + Math.ceil(size / CHUNK) * 100 + 128 * 1024) {
      throw new Error('Insufficient space for this file and its encrypted index. Choose another device.')
    }
    const id = source?.id ?? hex(random(16))
    const digests: string[] = []
    const staged: string[] = []
    const session = hex(random(16))
    const journal = this.store.journal
    const writeJson = (label: string, data: string[]) => this.write(label, enc.encode(JSON.stringify(data)), staged, session)
    const pages: string[] = []
    let parts: string[] = []
    let n = 0
    let written = 0
    let entry: CloudEntry
    try {
      for await (const bytes of chunks) {
        checkAbort(signal)
        digests.push(await cloudDigest(bytes))
        parts.push(await this.write(`chunk/${id}/${n++}`, bytes, staged, session))
        if (parts.length === PARTS) {
          pages.push(await writeJson(`parts/${id}/${pages.length}`, parts))
          parts = []
        }
        written += bytes.length
        progress?.(written, source ? size * 2 : size)
      }
      if (written !== size) throw invalid()
      if (parts.length) pages.push(await writeJson(`parts/${id}/${pages.length}`, parts))
      const manifest = await writeJson(`file/${id}`, pages)
      entry = { id, name, kind, size,
        ...(folder ? { parent: folder.id } : {}),
        ...(source?.mime || mime ? { mime: source?.mime || mime?.slice(0, 128) } : {}),
        ...(source?.originalName ? { originalName: source.originalName } : {}),
        createdAt: source?.createdAt ?? Date.now(), manifest, fingerprint: await fingerprint(digests) }
      if (source) {
        if (source.fingerprint !== entry.fingerprint) throw invalid()
        await this.verify(entry, n => progress?.(size + n, size * 2), signal)
      }
      checkAbort(signal)
      // Remove the cleanup record before the index can point at these objects.
      // If another tab claimed an abandoned upload, this must stop the commit.
      await journal?.finish(session)
    } catch (err) {
      if (await this.discard(staged)) await journal?.abandon(session).catch(() => {})
      else await journal?.forget(session).catch(() => {})
      throw err
    }
    await this.commit(entry, false, staged, signal, undefined, folder)
    return entry
  }

  // A seek reads one authenticated manifest page and only the selected chunk.
  chunkReader(entry: CloudEntry) {
    let pages: Promise<string[]> | undefined
    let current: { page: number; ids: Promise<string[]> } | undefined
    const load = async (type: string, id: string): Promise<string[]> => JSON.parse(dec.decode(await this.read(type, id)))
    return async (index: number, signal?: AbortSignal) => {
      checkAbort(signal)
      if (!Number.isSafeInteger(index) || index < 0 || index * CHUNK >= entry.size) throw invalid()
      pages ??= load(`file/${entry.id}`, entry.manifest)
      const page = Math.floor(index / PARTS)
      const id = (await pages)[page]
      checkAbort(signal)
      if (current?.page !== page) current = { page, ids: load(`parts/${entry.id}/${page}`, id) }
      const part = (await current.ids)[index % PARTS]
      checkAbort(signal)
      const bytes = await this.read(`chunk/${entry.id}/${index}`, part)
      if (bytes.length !== Math.min(CHUNK, entry.size - index * CHUNK)) throw invalid()
      return bytes
    }
  }

  private async *parts(entry: CloudEntry, ids?: string[]) {
    const pages: string[] = JSON.parse(dec.decode(await this.read(`file/${entry.id}`, entry.manifest)))
    ids?.push(...pages, entry.manifest)
    for (const [i, page] of pages.entries()) {
      const parts: string[] = JSON.parse(dec.decode(await this.read(`parts/${entry.id}/${i}`, page)))
      yield* parts
    }
  }

  async *download(entry: CloudEntry, progress?: Progress, signal?: AbortSignal) {
    let n = 0
    let read = 0
    const digests: string[] = []
    for await (const part of this.parts(entry)) {
      checkAbort(signal)
      const bytes = await this.read(`chunk/${entry.id}/${n++}`, part)
      if (bytes.length !== Math.min(CHUNK, entry.size - read)) throw invalid()
      digests.push(await cloudDigest(bytes))
      read += bytes.length
      progress?.(read, entry.size)
      yield bytes
    }
    if (read !== entry.size || await fingerprint(digests) !== entry.fingerprint) throw invalid()
  }

  async remove(entry: CloudEntry) {
    if (entry.kind === 'folder') {
      await this.commit(entry, true, [])
      return
    }
    const ids: string[] = []
    for await (const part of this.parts(entry, ids)) ids.push(part)
    const failed = await this.commit(entry, true, [])
    if ((await this.discard(ids)) + failed) throw new Error('Removed from the index, but some encrypted data could not be reclaimed.')
  }

  async findCopy(entry: CloudEntry) {
    const { data } = await this.head()
    const item = await this.lookup(data.relocated ?? null, entry.id, byId) ??
      await this.lookup(data.tree, sortKey({ ...entry, name: entry.originalName ?? entry.name, parent: undefined }))
    if (!item) return undefined
    if (item.fingerprint !== entry.fingerprint || item.size !== entry.size || item.kind !== entry.kind) throw invalid()
    return { ...item }
  }

  async verify(entry: CloudEntry, progress?: Progress, signal?: AbortSignal) {
    for await (const chunk of this.download(entry, progress, signal)) {
      if (!chunk.length) throw invalid()
      checkAbort(signal)
    }
  }

  async transfer(entry: CloudEntry, destination: PersonalVault, move: boolean, progress?: Progress, signal?: AbortSignal) {
    if (entry.kind === 'folder') throw new Error('Choose a file to copy.')
    if (this === destination) throw new Error('Choose another device.')
    const existing = await destination.findCopy(entry)
    if (existing?.manifest === entry.manifest) throw new Error('Choose another device.')
    if (existing) await destination.verify(existing, progress, signal)
    const copy = existing ?? await destination.ingest(entry.name, entry.size, entry.kind,
      this.download(entry, undefined, signal), progress, signal, entry)
    // Confirm the verified copy is still reachable through the destination index.
    if ((await destination.findCopy(entry))?.manifest !== copy.manifest) throw invalid()
    if (move) {
      checkAbort(signal)
      await this.remove(entry)
    }
    return copy
  }
}
