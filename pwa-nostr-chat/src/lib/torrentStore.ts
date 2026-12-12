import { openLinkSeed, sealLinkSeed, type SealedLink } from './linkSeed.ts'
import type { TorrentShareRecord } from '../types/torrent.ts'

/** Profile-scoped localStorage revocation cache keyed strictly by unique 32-hex swarmId (cleared on panic wipe) */
export const TORRENT_REVOCATIONS_STORAGE_KEY = 'agnostr:v3:torrent_revocations'

const LEGACY_REVOCATIONS_STORAGE_KEY = 'agnostr:v2:torrent_revocations'
const TORRENT_DB_PREFIX = 'agnostr-torrent-vault-'
const GUEST_PREFIX = TORRENT_DB_PREFIX + 'guest-locked-'
const TORRENT_DB_REGISTRY_KEY = 'agnostr:v2:torrent_db_registry'
const TORRENT_DB_VERSION = 2
const STORE_SHARES = 'shares_v2'
const STORE_PIECES = 'pieces_v2'
const LEGACY_STORE_SHARES = 'shares'
const LEGACY_STORE_PIECES = 'pieces'
const INDEX_PIECES_BY_SWARM = 'by_swarmId'
const MAX_CACHED_REVOCATIONS = 1000
const HEX_64_RE = /^[0-9a-f]{64}$/i
const HEX_32_RE = /^[0-9a-f]{32}$/i

export interface StoredTorrentShare extends TorrentShareRecord {
  /** Kept in the sender's local vault. Omitted until the draft is sent. */
  mailRecipients?: string[]
  /** Small shares retain the piece digests for older peers. Large shares retain only the root. */
  pieceHashes: string[]
  fileHashes?: string[]
}

interface StoredPieceEntry {
  key: string
  swarmId: string
  pieceIndex: number
  data: ArrayBuffer
}

function safeStorageGet(key: string): string | null {
  try {
    if (typeof localStorage === 'undefined') return null
    return localStorage.getItem(key)
  } catch {
    return null
  }
}

function safeStorageSet(key: string, value: string): void {
  try {
    if (typeof localStorage === 'undefined') return
    localStorage.setItem(key, value)
  } catch {
    // Ignore storage quota or restricted context errors
  }
}

function safeStorageRemove(key: string): void {
  try {
    if (typeof localStorage === 'undefined') return
    localStorage.removeItem(key)
  } catch {
    // Ignore storage context errors
  }
}

function registerTorrentDbName(dbName: string): void {
  if (!dbName.startsWith(TORRENT_DB_PREFIX)) return
  try {
    const raw = safeStorageGet(TORRENT_DB_REGISTRY_KEY)
    const list = raw ? (JSON.parse(raw) as unknown) : []
    const set = new Set<string>(
      Array.isArray(list) ? list.filter((x): x is string => typeof x === 'string') : []
    )
    if (!set.has(dbName)) {
      set.add(dbName)
      safeStorageSet(TORRENT_DB_REGISTRY_KEY, JSON.stringify(Array.from(set).slice(-32)))
    }
  } catch {
    // Ignore
  }
}

function unregisterTorrentDbName(dbName: string): void {
  try {
    const raw = safeStorageGet(TORRENT_DB_REGISTRY_KEY)
    if (!raw) return
    const list = JSON.parse(raw) as unknown
    if (!Array.isArray(list)) return
    const next = list.filter((x): x is string => typeof x === 'string' && x !== dbName)
    safeStorageSet(TORRENT_DB_REGISTRY_KEY, JSON.stringify(next))
  } catch {
    // Ignore
  }
}

export function getProfileTorrentDbName(masterPubkey: string): string {
  const pk = (masterPubkey ?? '').trim().toLowerCase()
  const prefix = HEX_64_RE.test(pk) ? pk.slice(0, 16) : 'default'
  return `${TORRENT_DB_PREFIX}${prefix}`
}

function deleteIndexedDbByName(dbName: string, temporary = false): Promise<void> {
  return new Promise<void>((resolve) => {
    if (typeof indexedDB === 'undefined' || !dbName) {
      resolve()
      return
    }
    let settled = false
    const finish = () => {
      if (settled) return
      settled = true
      if (!temporary) unregisterTorrentDbName(dbName)
      resolve()
    }
    const fallbackTimer = globalThis.setTimeout(finish, 2500)
    try {
      const req = indexedDB.deleteDatabase(dbName)
      req.onsuccess = () => {
        globalThis.clearTimeout(fallbackTimer)
        finish()
      }
      req.onerror = () => {
        globalThis.clearTimeout(fallbackTimer)
        finish()
      }
      req.onblocked = () => {
        globalThis.clearTimeout(fallbackTimer)
        finish()
      }
    } catch {
      globalThis.clearTimeout(fallbackTimer)
      finish()
    }
  })
}

export async function deleteProfileTorrentDb(masterPubkey: string): Promise<void> {
  const dbName = getProfileTorrentDbName(masterPubkey)
  await deleteIndexedDbByName(dbName)
}

export async function deleteAllTorrentDbs(): Promise<void> {
  const names = new Set<string>([`${TORRENT_DB_PREFIX}default`])
  try {
    const raw = safeStorageGet(TORRENT_DB_REGISTRY_KEY)
    if (raw) {
      const parsed = JSON.parse(raw) as unknown
      if (Array.isArray(parsed)) {
        for (const item of parsed) {
          if (typeof item === 'string' && item.startsWith(TORRENT_DB_PREFIX)) {
            names.add(item)
          }
        }
      }
    }
  } catch {
    // Ignore
  }
  try {
    if (typeof indexedDB !== 'undefined' && typeof indexedDB.databases === 'function') {
      const dbs = await indexedDB.databases()
      for (const db of dbs) {
        if (db?.name && db.name.startsWith(TORRENT_DB_PREFIX)) {
          names.add(db.name)
        }
      }
    }
  } catch {
    // Ignore browsers without indexedDB.databases()
  }
  await Promise.all(Array.from(names).map((n) => deleteIndexedDbByName(n)))
  safeStorageRemove(LEGACY_REVOCATIONS_STORAGE_KEY)
  safeStorageRemove(TORRENT_REVOCATIONS_STORAGE_KEY)
}

export function loadCachedRevocations(): Record<string, number> {
  // Always discard legacy infoHash-keyed v2 revocations so old collisions never mis-mark distinct swarms
  safeStorageRemove(LEGACY_REVOCATIONS_STORAGE_KEY)
  const raw = safeStorageGet(TORRENT_REVOCATIONS_STORAGE_KEY)
  if (!raw) return {}
  try {
    const parsed = JSON.parse(raw) as unknown
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {}
    const out: Record<string, number> = {}
    for (const [k, v] of Object.entries(parsed as Record<string, unknown>)) {
      const swarmId = k.trim().toLowerCase()
      if (!HEX_32_RE.test(swarmId)) continue
      if (typeof v === 'number' && Number.isFinite(v) && v > 0) {
        out[swarmId] = Math.floor(v)
      }
    }
    return out
  } catch {
    return {}
  }
}

function persistRevocations(map: Record<string, number>): void {
  const entries = Object.entries(map)
    .filter(([k, v]) => HEX_32_RE.test(k) && typeof v === 'number' && Number.isFinite(v) && v > 0)
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .slice(0, MAX_CACHED_REVOCATIONS)
  safeStorageSet(TORRENT_REVOCATIONS_STORAGE_KEY, JSON.stringify(Object.fromEntries(entries)))
}

export function saveCachedRevocation(swarmId: string, closedAt: number): void {
  const cleanSwarm = swarmId.trim().toLowerCase()
  if (!HEX_32_RE.test(cleanSwarm)) return
  const ts = Number.isFinite(closedAt) && closedAt > 0 ? Math.floor(closedAt) : Date.now()
  const current = loadCachedRevocations()
  if ((current[cleanSwarm] ?? 0) >= ts) return
  current[cleanSwarm] = ts
  persistRevocations(current)
}

export function clearCachedRevocation(swarmId: string): void {
  safeStorageRemove(LEGACY_REVOCATIONS_STORAGE_KEY)
  const cleanSwarm = swarmId.trim().toLowerCase()
  if (!HEX_32_RE.test(cleanSwarm)) return
  const current = loadCachedRevocations()
  if (!(cleanSwarm in current)) return
  delete current[cleanSwarm]
  persistRevocations(current)
}

function makePieceKey(swarmId: string, pieceIndex: number): string {
  return `${swarmId.toLowerCase()}:${pieceIndex}`
}

// Keep a small fallback for restricted environments. A failed disk write never switches an active vault to RAM.
const MEMORY_PIECE_LIMIT = 16 * 1024 * 1024

export class TorrentVaultStore {
  private readonly dbName: string
  private readonly temporary?: { name: string; release?: () => void }
  private disposed = false
  private dbPromise: Promise<IDBDatabase | null> | null = null
  private dbInstance: IDBDatabase | null = null
  private useMemoryFallback = false
  private readonly memShares = new Map<string, StoredTorrentShare>()
  private memoryBytes = 0
  private readonly memPieces = new Map<string, Uint8Array>()

  private readonly getCloudKey?: () => Promise<CryptoKey>
  private readonly writing = new Map<string, Promise<boolean>>()

  constructor(masterPubkey: string, getCloudKey?: () => Promise<CryptoKey>, temporary?: { name: string; release?: () => void }) {
    this.getCloudKey = getCloudKey
    this.temporary = temporary
    this.dbName = temporary?.name ?? getProfileTorrentDbName(masterPubkey)
  }

  static async createTemporary() {
    const id = crypto.randomUUID()
    if (typeof navigator !== 'undefined' && navigator.locks && typeof indexedDB !== 'undefined' && indexedDB.databases) {
      const name = GUEST_PREFIX + id
      // Hold the lock before opening the database. A crashed tab releases its lock automatically.
      const release = await new Promise<(() => void) | null>(resolve => {
        void navigator.locks.request(name, () => new Promise<void>(unlock => resolve(unlock))).catch(() => resolve(null))
      })
      if (release) {
        try {
          for (const db of await indexedDB.databases()) {
            const other = db.name
            if (!other?.startsWith(GUEST_PREFIX) || other === name) continue
            await navigator.locks.request(other, { ifAvailable: true }, async lock => {
              if (lock) await deleteIndexedDbByName(other, true)
            })
          }
        } catch {
          // A browser can allow transfers while denying database enumeration.
        }
        return new TorrentVaultStore('', undefined, { name, release })
      }
    }
    return new TorrentVaultStore('', undefined, { name: TORRENT_DB_PREFIX + 'guest-' + id })
  }

  async discardTemporary() {
    if (!this.temporary || this.disposed) return
    this.disposed = true
    this.close()
    this.memPieces.clear()
    this.memoryBytes = 0
    await deleteIndexedDbByName(this.dbName, true)
    this.temporary.release?.()
  }

  getDbName(): string {
    return this.dbName
  }

  private open(): Promise<IDBDatabase | null> {
    if (this.disposed) return Promise.resolve(null)
    if (this.useMemoryFallback || typeof indexedDB === 'undefined') {
      this.useMemoryFallback = true
      return Promise.resolve(null)
    }
    if (this.dbInstance) return Promise.resolve(this.dbInstance)
    if (this.dbPromise) return this.dbPromise

    if (!this.temporary) registerTorrentDbName(this.dbName)
    this.dbPromise = new Promise<IDBDatabase | null>((resolve) => {
      try {
        const req = indexedDB.open(this.dbName, TORRENT_DB_VERSION)
        req.onupgradeneeded = () => {
          const db = req.result
          const upgradeTx = req.transaction
          if (!db.objectStoreNames.contains(STORE_SHARES)) {
            db.createObjectStore(STORE_SHARES, { keyPath: 'swarmId' })
          }
          if (!db.objectStoreNames.contains(STORE_PIECES)) {
            const store = db.createObjectStore(STORE_PIECES, { keyPath: 'key' })
            store.createIndex(INDEX_PIECES_BY_SWARM, 'swarmId', { unique: false })
          }

          // Cleanly migrate legacy v1 stores (keyed by infoHash) -> v2 stores (keyed by unique swarmId)
          const hasLegacyShares = db.objectStoreNames.contains(LEGACY_STORE_SHARES)
          const hasLegacyPieces = db.objectStoreNames.contains(LEGACY_STORE_PIECES)
          if (upgradeTx && hasLegacyShares) {
            const oldSharesStore = upgradeTx.objectStore(LEGACY_STORE_SHARES)
            const newSharesStore = upgradeTx.objectStore(STORE_SHARES)
            const sharesReq = oldSharesStore.getAll()
            sharesReq.onsuccess = () => {
              const oldShares = Array.isArray(sharesReq.result)
                ? (sharesReq.result as StoredTorrentShare[])
                : []
              const infoHashToSwarmId = new Map<string, string>()
              for (const row of oldShares) {
                if (!row || typeof row.swarmId !== 'string') continue
                const cleanSwarm = row.swarmId.trim().toLowerCase()
                if (!HEX_32_RE.test(cleanSwarm)) continue
                const cleanHash =
                  typeof row.infoHash === 'string' ? row.infoHash.trim().toLowerCase() : ''
                const migrated: StoredTorrentShare = {
                  ...row,
                  infoHash: cleanHash,
                  swarmId: cleanSwarm,
                  senderPubkey:
                    typeof row.senderPubkey === 'string'
                      ? row.senderPubkey.trim().toLowerCase()
                      : '',
                }
                newSharesStore.put(migrated)
                if (cleanHash) infoHashToSwarmId.set(cleanHash, cleanSwarm)
              }

              if (hasLegacyPieces) {
                const oldPiecesStore = upgradeTx.objectStore(LEGACY_STORE_PIECES)
                const newPiecesStore = upgradeTx.objectStore(STORE_PIECES)
                const piecesReq = oldPiecesStore.openCursor()
                piecesReq.onsuccess = () => {
                  const cursor = piecesReq.result
                  if (cursor) {
                    const piece = cursor.value
                    const id = typeof piece?.infoHash === 'string'
                      ? infoHashToSwarmId.get(piece.infoHash.trim().toLowerCase()) : undefined
                    if (id && Number.isInteger(piece.pieceIndex) && piece.pieceIndex >= 0 && piece.data instanceof ArrayBuffer) {
                      newPiecesStore.put({
                        key: makePieceKey(id, piece.pieceIndex),
                        swarmId: id,
                        pieceIndex: piece.pieceIndex,
                        data: piece.data,
                      } satisfies StoredPieceEntry)
                    }
                    cursor.continue()
                    return
                  }
                  if (db.objectStoreNames.contains(LEGACY_STORE_PIECES)) {
                    db.deleteObjectStore(LEGACY_STORE_PIECES)
                  }
                  if (db.objectStoreNames.contains(LEGACY_STORE_SHARES)) {
                    db.deleteObjectStore(LEGACY_STORE_SHARES)
                  }
                }
              } else if (db.objectStoreNames.contains(LEGACY_STORE_SHARES)) {
                db.deleteObjectStore(LEGACY_STORE_SHARES)
              }
            }
          } else if (hasLegacyPieces) {
            db.deleteObjectStore(LEGACY_STORE_PIECES)
          }
        }
        req.onsuccess = () => {
          const db = req.result
          if (this.disposed) { db.close(); resolve(null); return }
          this.dbInstance = db
          db.onversionchange = () => {
            db.close()
            this.dbInstance = null
            this.dbPromise = null
          }
          resolve(db)
        }
        req.onerror = () => {
          this.useMemoryFallback = true
          this.dbPromise = null
          resolve(null)
        }
        req.onblocked = () => {
          this.useMemoryFallback = true
          this.dbPromise = null
          resolve(null)
        }
      } catch {
        this.useMemoryFallback = true
        this.dbPromise = null
        resolve(null)
      }
    })
    return this.dbPromise
  }

  private async decodeShare(row: StoredTorrentShare | SealedLink | undefined): Promise<StoredTorrentShare | null> {
    if (!row) return null
    if (!('sealedLink' in row)) return row.scope === 'link' ? null : row
    if (!this.getCloudKey) return null
    try { return await openLinkSeed(row, await this.getCloudKey()) }
    catch { return null }
  }

  async putShare(share: StoredTorrentShare): Promise<boolean> {
    if (share.scope !== 'link') return this.writeShare(share)
    // Serialize encryption and writes so an older stats update cannot reopen a closed link.
    const pending = (this.writing.get(share.swarmId) ?? Promise.resolve(true))
      .then(() => this.writeShare(share)).catch(() => false)
    this.writing.set(share.swarmId, pending)
    const saved = await pending
    if (this.writing.get(share.swarmId) === pending) this.writing.delete(share.swarmId)
    return saved
  }

  private async writeShare(share: StoredTorrentShare): Promise<boolean> {
    const normalized: StoredTorrentShare = {
      ...share,
      infoHash: share.infoHash.toLowerCase(),
      swarmId: share.swarmId.toLowerCase(),
      senderPubkey: share.senderPubkey.toLowerCase(),
      activePeerCount: Math.max(0, share.activePeerCount || 0),
    }
    const sealed = normalized.scope === 'link' && this.getCloudKey
      ? await sealLinkSeed(normalized, await this.getCloudKey()) : undefined
    this.memShares.set(normalized.swarmId, normalized)
    const db = await this.open()
    if (!db) return normalized.scope !== 'link'
    if (normalized.scope === 'link' && !sealed) return false
    return await new Promise<boolean>((resolve) => {
      try {
        const tx = db.transaction(STORE_SHARES, 'readwrite')
        tx.objectStore(STORE_SHARES).put(sealed ?? normalized)
        tx.oncomplete = () => resolve(true)
        tx.onerror = tx.onabort = () => resolve(false)
      } catch {
        resolve(false)
      }
    })
  }

  async getShare(swarmId: string): Promise<StoredTorrentShare | null> {
    const key = swarmId.trim().toLowerCase()
    if (!key) return null
    const db = await this.open()
    if (!db) return this.memShares.get(key) ?? null
    return await new Promise<StoredTorrentShare | null>((resolve) => {
      try {
        const tx = db.transaction(STORE_SHARES, 'readonly')
        const req = tx.objectStore(STORE_SHARES).get(key)
        req.onsuccess = async () => {
          const found = await this.decodeShare(req.result)
          if (found) this.memShares.set(key, found)
          resolve(found ?? (this.memShares.get(key)?.scope === 'link' ? null : this.memShares.get(key) ?? null))
        }
        req.onerror = () => resolve(this.memShares.get(key) ?? null)
      } catch {
        resolve(this.memShares.get(key) ?? null)
      }
    })
  }

  async listShares(): Promise<StoredTorrentShare[]> {
    const db = await this.open()
    if (!db) {
      return Array.from(this.memShares.values()).sort((a, b) => b.createdAt - a.createdAt)
    }
    return await new Promise<StoredTorrentShare[]>((resolve) => {
      try {
        const tx = db.transaction(STORE_SHARES, 'readonly')
        const req = tx.objectStore(STORE_SHARES).getAll()
        req.onsuccess = async () => {
          const rows = await Promise.all((req.result as (StoredTorrentShare | SealedLink)[]).map(row => this.decodeShare(row)))
          const bySwarm = new Map<string, StoredTorrentShare>()
          for (const mem of this.memShares.values()) {
            bySwarm.set(mem.swarmId.toLowerCase(), mem)
          }
          for (const row of rows) {
            if (row && typeof row.swarmId === 'string') {
              const cleanSwarm = row.swarmId.toLowerCase()
              bySwarm.set(cleanSwarm, row)
              this.memShares.set(cleanSwarm, row)
            }
          }
          const out = Array.from(bySwarm.values()).sort((a, b) => b.createdAt - a.createdAt)
          resolve(out)
        }
        req.onerror = () =>
          resolve(Array.from(this.memShares.values()).sort((a, b) => b.createdAt - a.createdAt))
      } catch {
        resolve(Array.from(this.memShares.values()).sort((a, b) => b.createdAt - a.createdAt))
      }
    })
  }

  async updateShare(
    swarmId: string,
    patch: Partial<StoredTorrentShare>
  ): Promise<StoredTorrentShare | null> {
    const existing = await this.getShare(swarmId)
    if (!existing) return null
    const updated: StoredTorrentShare = {
      ...existing,
      ...patch,
      swarmId: existing.swarmId.toLowerCase(),
      infoHash: existing.infoHash.toLowerCase(),
    }
    await this.putShare(updated)
    return updated
  }

  async putPiece(swarmId: string, pieceIndex: number, data: Uint8Array): Promise<boolean> {
    const cleanSwarm = swarmId.trim().toLowerCase()
    const key = makePieceKey(cleanSwarm, pieceIndex)
    const db = await this.open()
    if (!db) {
      if (this.disposed) return false
      const next = this.memoryBytes + data.length - (this.memPieces.get(key)?.length ?? 0)
      if (next > MEMORY_PIECE_LIMIT) return false
      this.memPieces.set(key, new Uint8Array(data))
      this.memoryBytes = next
      return true
    }
    const entry: StoredPieceEntry = {
      key,
      swarmId: cleanSwarm,
      pieceIndex,
      data: data.buffer instanceof ArrayBuffer && data.byteLength === data.buffer.byteLength ? data.buffer : data.slice().buffer,
    }
    return await new Promise<boolean>((resolve) => {
      try {
        const tx = db.transaction(STORE_PIECES, 'readwrite')
        tx.objectStore(STORE_PIECES).put(entry)
        tx.oncomplete = () => resolve(true)
        tx.onerror = tx.onabort = () => resolve(false)
      } catch {
        resolve(false)
      }
    })
  }

  async getPiece(swarmId: string, pieceIndex: number): Promise<Uint8Array | null> {
    const cleanSwarm = swarmId.trim().toLowerCase()
    const key = makePieceKey(cleanSwarm, pieceIndex)
    const memHit = this.memPieces.get(key)
    if (memHit) return memHit
    const db = await this.open()
    if (!db) return null
    return await new Promise<Uint8Array | null>((resolve) => {
      try {
        const tx = db.transaction(STORE_PIECES, 'readonly')
        const req = tx.objectStore(STORE_PIECES).get(key)
        req.onsuccess = () => {
          const entry = req.result as StoredPieceEntry | undefined
          if (!entry || !(entry.data instanceof ArrayBuffer)) {
            resolve(null)
            return
          }
          resolve(new Uint8Array(entry.data))
        }
        req.onerror = () => resolve(null)
      } catch {
        resolve(null)
      }
    })
  }

  async listPieceIndices(swarmId: string): Promise<number[]> {
    const cleanSwarm = swarmId.trim().toLowerCase()
    const indices = new Set<number>()
    const prefix = `${cleanSwarm}:`
    for (const k of this.memPieces.keys()) {
      if (k.startsWith(prefix)) {
        const idx = Number.parseInt(k.slice(prefix.length), 10)
        if (Number.isInteger(idx) && idx >= 0) indices.add(idx)
      }
    }
    const db = await this.open()
    if (!db) {
      return Array.from(indices).sort((a, b) => a - b)
    }
    return await new Promise<number[]>((resolve) => {
      try {
        const tx = db.transaction(STORE_PIECES, 'readonly')
        const idx = tx.objectStore(STORE_PIECES).index(INDEX_PIECES_BY_SWARM)
        const req = idx.openKeyCursor(IDBKeyRange.only(cleanSwarm))
        req.onsuccess = () => {
          const cursor = req.result
          if (!cursor) {
            resolve(Array.from(indices).sort((a, b) => a - b))
            return
          }
          const primaryKey = String(cursor.primaryKey)
          if (primaryKey.startsWith(prefix)) {
            const pieceIndex = Number.parseInt(primaryKey.slice(prefix.length), 10)
            if (Number.isInteger(pieceIndex) && pieceIndex >= 0) {
              indices.add(pieceIndex)
            }
          }
          cursor.continue()
        }
        req.onerror = () => resolve(Array.from(indices).sort((a, b) => a - b))
      } catch {
        resolve(Array.from(indices).sort((a, b) => a - b))
      }
    })
  }

  // The existing string keys sort lexicographically. Check numeric batches without reading ciphertext.
  async contiguousPieces(swarmId: string, pieceCount: number, check?: () => void): Promise<number> {
    const db = await this.open()
    let first = 0
    if (!db) {
      while (first < pieceCount && this.memPieces.has(makePieceKey(swarmId, first))) first++
      return first
    }
    while (first < pieceCount) {
      check?.()
      const end = Math.min(pieceCount, first + 128)
      const missing = await new Promise<number>((resolve, reject) => {
        const tx = db.transaction(STORE_PIECES, 'readonly')
        const store = tx.objectStore(STORE_PIECES)
        let gap = end
        for (let i = first; i < end; i++) {
          const request = store.getKey(makePieceKey(swarmId, i))
          request.onsuccess = () => { if (request.result === undefined && i < gap) gap = i }
        }
        tx.oncomplete = () => resolve(gap)
        tx.onabort = () => reject(tx.error)
      })
      if (missing < end) return missing
      first = end
    }
    return first
  }

  async hasAllPieces(swarmId: string, pieceCount: number): Promise<boolean> {
    return Number.isInteger(pieceCount) && pieceCount > 0 && await this.contiguousPieces(swarmId, pieceCount) === pieceCount
  }

  async deletePiecesForSwarm(swarmId: string): Promise<void> {
    const cleanSwarm = swarmId.trim().toLowerCase()
    const prefix = `${cleanSwarm}:`
    for (const [k, bytes] of this.memPieces) {
      if (!k.startsWith(prefix)) continue
      this.memoryBytes -= bytes.length
      this.memPieces.delete(k)
    }
    const db = await this.open()
    if (!db) return
    await new Promise<void>((resolve) => {
      try {
        const tx = db.transaction(STORE_PIECES, 'readwrite')
        const store = tx.objectStore(STORE_PIECES)
        const idx = store.index(INDEX_PIECES_BY_SWARM)
        const req = idx.openKeyCursor(IDBKeyRange.only(cleanSwarm))
        req.onsuccess = () => {
          const cursor = req.result
          if (!cursor) return
          store.delete(cursor.primaryKey)
          cursor.continue()
        }
        tx.oncomplete = () => resolve()
        tx.onerror = () => resolve()
        tx.onabort = () => resolve()
      } catch {
        resolve()
      }
    })
  }

  async deleteShare(swarmId: string): Promise<void> {
    const cleanSwarm = swarmId.trim().toLowerCase()
    await this.writing.get(cleanSwarm)
    this.memShares.delete(cleanSwarm)
    await this.deletePiecesForSwarm(cleanSwarm)
    const db = await this.open()
    if (!db) return
    await new Promise<void>((resolve) => {
      try {
        const tx = db.transaction(STORE_SHARES, 'readwrite')
        tx.objectStore(STORE_SHARES).delete(cleanSwarm)
        tx.oncomplete = () => resolve()
        tx.onerror = () => resolve()
        tx.onabort = () => resolve()
      } catch {
        resolve()
      }
    })
  }

  close(): void {
    if (this.dbInstance) {
      try {
        this.dbInstance.close()
      } catch {
        // Ignore
      }
      this.dbInstance = null
      this.dbPromise = null
    }
  }
}
