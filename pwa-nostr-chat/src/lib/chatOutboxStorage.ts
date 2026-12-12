import type { OutboxJob } from './chatOutbox.ts'

export interface OutboxStore {
  load(owner: string, onCorrupt?: () => void): Promise<OutboxJob[]>
  write(job: OutboxJob): Promise<boolean>
  remove(owner: string, id: string): Promise<void>
  clear(owner?: string): Promise<void>
}

interface SealedJob {
  owner: string
  id: string
  revision: number
  iv: Uint8Array<ArrayBuffer>
  ciphertext: ArrayBuffer
}

const encoder = new TextEncoder()
const aad = ({ owner, id, revision }: Pick<SealedJob, 'owner' | 'id' | 'revision'>) =>
  encoder.encode(JSON.stringify(['chat-outbox-v1', owner, id, revision]))

export function makeOutboxKey() {
  return crypto.subtle.generateKey({ name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt'])
}

export async function sealJob(job: OutboxJob, key: CryptoKey): Promise<SealedJob> {
  const { owner, id, revision } = job
  const iv = crypto.getRandomValues(new Uint8Array(12))
  const ciphertext = await crypto.subtle.encrypt(
    { name: 'AES-GCM', iv, additionalData: aad(job) }, key, encoder.encode(JSON.stringify(job))
  )
  return { owner, id, revision, iv, ciphertext }
}

export async function openJob(row: SealedJob, key: CryptoKey): Promise<OutboxJob> {
  const bytes = await crypto.subtle.decrypt(
    { name: 'AES-GCM', iv: row.iv, additionalData: aad(row) }, key, row.ciphertext
  )
  return JSON.parse(new TextDecoder().decode(bytes)) as OutboxJob
}

let opening: Promise<IDBDatabase> | undefined
function database(): Promise<IDBDatabase> {
  if (opening) return opening
  opening = new Promise<IDBDatabase>((resolve, reject) => {
    const req = indexedDB.open('agnostr-chat-outbox', 1)
    req.onupgradeneeded = () => {
      const db = req.result
      db.createObjectStore('keys')
      db.createObjectStore('jobs', { keyPath: ['owner', 'id'] }).createIndex('owner', 'owner')
    }
    req.onsuccess = () => {
      const db = req.result
      db.onversionchange = db.onclose = () => {
        db.close()
        opening = undefined
      }
      resolve(db)
    }
    req.onerror = () => reject(req.error)
  }).catch((error) => {
    opening = undefined
    throw error
  })
  return opening
}

function committed(tx: IDBTransaction) {
  return new Promise<void>((resolve, reject) => {
    tx.oncomplete = () => resolve()
    tx.onabort = () => reject(tx.error ?? new Error('Outbox transaction interrupted.'))
  })
}

// A read-write transaction makes tabs creating the first key for this account use the same key.
async function loadKey(db: IDBDatabase, owner: string, create: boolean) {
  const candidate = create ? await makeOutboxKey() : undefined
  const tx = db.transaction('keys', create ? 'readwrite' : 'readonly', { durability: 'strict' })
  const store = tx.objectStore('keys')
  const req = store.get(owner)
  req.onsuccess = () => {
    if (!req.result && candidate) store.add(candidate, owner)
  }
  await committed(tx)
  const key: CryptoKey | undefined = req.result ?? candidate
  if (!key) throw new Error('The encryption key for your outbox is unavailable.')
  return key
}

export const outboxStorage: OutboxStore = {
  async load(owner, onCorrupt) {
    const db = await database()
    const tx = db.transaction('jobs')
    const req = tx.objectStore('jobs').index('owner').getAll(owner)
    await committed(tx)
    if (!req.result.length) return []
    const key = await loadKey(db, owner, false)
    const results = await Promise.allSettled(req.result.map(row => openJob(row, key)))
    if (results.some(r => r.status === 'rejected')) onCorrupt?.()
    return results.flatMap(r => r.status === 'fulfilled' ? [r.value] : [])
  },
  async write(job) {
    const db = await database()
    const row = await sealJob(job, await loadKey(db, job.owner, job.revision === 1))
    const tx = db.transaction(['jobs', 'keys'], 'readwrite', { durability: 'strict' })
    const store = tx.objectStore('jobs')
    const key = tx.objectStore('keys').getKey(job.owner)
    const req = store.get([job.owner, job.id])
    let written = false
    req.onsuccess = () => {
      // A cancelled or superseded send cannot recreate its row or replace another tab's signed event.
      if (key.result && (req.result?.revision ?? 0) === job.revision - 1) {
        store.put(row)
        written = true
      }
    }
    await committed(tx)
    return written
  },
  async remove(owner, id) {
    const db = await database()
    const tx = db.transaction('jobs', 'readwrite', { durability: 'strict' })
    tx.objectStore('jobs').delete([owner, id])
    await committed(tx)
  },
  async clear(owner) {
    const db = await database()
    const tx = db.transaction(['jobs', 'keys'], 'readwrite', { durability: 'strict' })
    const jobs = tx.objectStore('jobs')
    const keys = tx.objectStore('keys')
    if (owner) {
      keys.delete(owner)
      const req = jobs.index('owner').openKeyCursor(owner)
      req.onsuccess = () => {
        const cursor = req.result
        if (!cursor) return
        jobs.delete(cursor.primaryKey)
        cursor.continue()
      }
    } else {
      jobs.clear()
      keys.clear()
    }
    await committed(tx)
  },
}
