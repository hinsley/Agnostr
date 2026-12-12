import type { Event as NostrEvent } from 'nostr-tools'
import { isWithinTagLimits } from './bitchatProtocol.ts'
import { E2EE_V2_MSG_PREFIX, KIND_GROUP_V2_CHAT } from './secureGroupV2.ts'

const databaseName = 'agnostr-group-repair-v1'
const storeName = 'events'
const capacities = { message: 512, mutation: 256 }
const maxEventBytes = 8192
const encoder = new TextEncoder()

export interface GroupWire {
  profile: string
  server: string
  channel: string
  type: keyof typeof capacities
  at: number
  id: string
  event: NostrEvent
}

export function chatWire(event: NostrEvent): NostrEvent | null {
  if (!event || event.kind !== KIND_GROUP_V2_CHAT || typeof event.content !== 'string' ||
      !event.content.startsWith(E2EE_V2_MSG_PREFIX) || event.content.length > maxEventBytes ||
      !Number.isSafeInteger(event.created_at) || !isWithinTagLimits(event.tags) ||
      !/^[a-f0-9]{64}$/.test(event.id) || !/^[a-f0-9]{64}$/.test(event.pubkey) ||
      !/^[a-f0-9]{128}$/.test(event.sig)) return null
  const { id, pubkey, sig, created_at, tags, content, kind } = event
  const wire = { id, pubkey, sig, created_at, tags, content, kind }
  return encoder.encode(JSON.stringify(wire)).length <= maxEventBytes ? wire : null
}

let database: Promise<IDBDatabase | null> | undefined
function openStore() {
  if (typeof indexedDB === 'undefined') return Promise.resolve(null)
  return database ??= new Promise<IDBDatabase | null>(resolve => {
    const request = indexedDB.open(databaseName, 1)
    request.onupgradeneeded = () => {
      const store = request.result.createObjectStore(storeName, { keyPath: ['profile', 'type', 'at', 'id'] })
      store.createIndex('channel', ['profile', 'server', 'channel', 'type', 'at', 'id'])
    }
    request.onerror = () => resolve(null)
    request.onsuccess = () => {
      const db = request.result
      db.onversionchange = () => { db.close(); database = undefined }
      resolve(db)
    }
  }).catch(() => null)
}

// Keep recent events available while writes are pending or browser storage is unavailable.
const recent = new Map<string, GroupWire>()
const pending = new Map<string, GroupWire>()
let timer: ReturnType<typeof setTimeout> | undefined

function prefixRange(prefix: IDBValidKey[]) {
  return IDBKeyRange.bound(prefix, [...prefix, []])
}

async function flush() {
  timer = undefined
  const db = await openStore()
  const batch = [...pending.values()]
  pending.clear()
  if (!db || !batch.length) return
  const tx = db.transaction(storeName, 'readwrite')
  const store = tx.objectStore(storeName)
  for (const row of batch) store.put(row)
  for (const profile of new Set(batch.map(row => row.profile))) {
    for (const type of ['message', 'mutation'] as const) {
      const range = prefixRange([profile, type])
      const count = store.count(range)
      count.onsuccess = () => {
        let excess = count.result - capacities[type]
        if (excess <= 0) return
        const oldest = store.openKeyCursor(range)
        oldest.onsuccess = () => {
          const cursor = oldest.result
          if (!cursor) return
          store.delete(cursor.primaryKey)
          if (--excess > 0) cursor.continue()
        }
      }
    }
  }
}

function writePending() {
  clearTimeout(timer)
  void flush().catch(() => undefined)
}

if (typeof window !== 'undefined') window.addEventListener('pagehide', writePending)

export function rememberGroupWire(profile: string, server: string, channel: string, event: NostrEvent,
  type: GroupWire['type'] = 'message') {
  const key = `${profile}:${event.id}`
  if (recent.has(key)) return
  const wire = chatWire(event)
  if (!wire) return
  const row = { profile, server, channel, type, at: wire.created_at, id: wire.id, event: wire }
  recent.set(key, row)
  if (recent.size > 160) recent.delete(recent.keys().next().value!)
  pending.set(key, row)
  if (pending.size > 512) pending.delete(pending.keys().next().value!)
  if (timer === undefined) timer = setTimeout(writePending, 180)
}

export async function loadGroupWires(profile: string, server: string, channel: string, type: GroupWire['type']) {
  const limit = type === 'message' ? 80 : 64
  const rows = new Map<string, GroupWire>()
  const db = await openStore()
  if (db) {
    await new Promise<void>(resolve => {
      const tx = db.transaction(storeName)
      const range = prefixRange([profile, server, channel, type])
      const req = tx.objectStore(storeName).index('channel').openCursor(range, 'prev')
      req.onsuccess = () => {
        if (!req.result) return
        const row = req.result.value as GroupWire
        rows.set(row.id, row)
        if (rows.size < limit) req.result.continue()
      }
      tx.oncomplete = tx.onabort = () => resolve()
    }).catch(() => undefined)
  }
  for (const row of recent.values()) {
    if (profile === row.profile && server === row.server && channel === row.channel && type === row.type) rows.set(row.id, row)
  }
  return [...rows.values()].sort((a, b) => b.at - a.at || b.id.localeCompare(a.id)).slice(0, limit).map(row => row.event)
}

export async function clearGroupRepairProfile(profile: string, server?: string, channel?: string) {
  const matches = (row: GroupWire) => row.profile === profile &&
    (!server || server === row.server) && (!channel || channel === row.channel)
  for (const cache of [recent, pending]) {
    for (const [key, row] of cache) if (matches(row)) cache.delete(key)
  }
  try {
    const db = await openStore()
    if (!db) return
    await new Promise<void>(resolve => {
      const tx = db.transaction(storeName, 'readwrite')
      const store = tx.objectStore(storeName)
      if (!server) store.delete(prefixRange([profile]))
      else {
        const prefix = channel ? [profile, server, channel] : [profile, server]
        const req = store.index('channel').openKeyCursor(prefixRange(prefix))
        req.onsuccess = () => {
          if (!req.result) return
          store.delete(req.result.primaryKey)
          req.result.continue()
        }
      }
      tx.oncomplete = tx.onabort = () => resolve()
    })
  } catch { /* Storage is optional. */ }
}
