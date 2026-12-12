import { sampleDeviceStorage } from './deviceStorage.ts'
import { cloudDigest, type CloudStore, type UploadJournal } from './cloudVault.ts'

const database = (owner: string) => 'agnostr-cloud-v1-' + owner
type Row = { bytes: Uint8Array; hash: string }
const connections = new Map<string, Promise<IDBDatabase>>()

function connect(owner: string): Promise<IDBDatabase> {
  const cached = connections.get(owner)
  if (cached) return cached
  const opening = new Promise<IDBDatabase>((resolve, reject) => {
    const req = indexedDB.open(database(owner), 1)
    req.onupgradeneeded = () => req.result.createObjectStore('vault')
    req.onsuccess = () => {
      const db = req.result
      db.onversionchange = () => {
        db.close()
        connections.delete(owner)
      }
      db.onclose = () => connections.delete(owner)
      resolve(db)
    }
    req.onerror = () => reject(req.error)
  })
  connections.set(owner, opening)
  void opening.catch(() => connections.delete(owner))
  return opening
}

async function transact<T>(owner: string, id: IDBValidKey, mode: IDBTransactionMode, callback: (value: unknown, store: IDBObjectStore) => T): Promise<T> {
  const db = await connect(owner)
  return new Promise((resolve, reject) => {
    const tx = db.transaction('vault', mode, { durability: mode === 'readwrite' ? 'strict' : 'default' })
    const store = tx.objectStore('vault')
    let value: T
    const req = store.get(id)
    req.onsuccess = () => {
      try { value = callback(req.result, store) }
      catch (error) { reject(error); tx.abort() }
    }
    tx.oncomplete = () => resolve(value)
    tx.onabort = () => reject(tx.error ?? new Error('Storage operation was interrupted.'))
  })
}

export function localCloudStore(owner: string): CloudStore {
  return {
    available: async () => (await sampleDeviceStorage(true))?.availableBytes,
    get(id) {
      return transact(owner, id, 'readonly', value => {
        if (value === undefined) throw new Error('Object not found.')
        return (value as Row).bytes
      })
    },
    async put(id, bytes, expected) {
      const hash = await cloudDigest(bytes)
      return transact(owner, id, 'readwrite', (prev, store) => {
        if (expected !== undefined && ((prev as Row | undefined)?.hash ?? null) !== expected) {
          throw new Error('Write conflict.')
        }
        store.put({ bytes, hash }, id)
      })
    },
    remove(id) {
      return transact(owner, id, 'readwrite', (_, store) => { store.delete(id) })
    },
  }
}

export const rememberedCloudKey = (owner: string) =>
  transact(owner, 'key', 'readonly', value => value as CryptoKey | undefined)

export const rememberCloudKey = (owner: string, key?: CryptoKey) =>
  transact(owner, 'key', 'readwrite', (_, store) => {
    if (key) store.put(key, 'key')
    else store.delete('key')
  })

export async function deleteCloudStorage(owner: string) {
  if (typeof indexedDB === 'undefined') return
  const db = await connections.get(owner)?.catch(() => null)
  db?.close()
  connections.delete(owner)
  await new Promise<void>((resolve, reject) => {
    const req = indexedDB.deleteDatabase(database(owner))
    req.onsuccess = () => resolve()
    req.onerror = () => reject(req.error)
  })
}

type UploadStatus = { session: string; updated: number; count: number; abandoned?: boolean }
const stale = (value: UploadStatus) => value.abandoned || Date.now() - value.updated > 30 * 60_000

export function uploadJournal(owner: string, location: string): UploadJournal {
  const marker = (session: string) => ['pending', location, session]
  const rows = (session: string) => IDBKeyRange.bound(['row', location, session], ['row', location, session, []])
  const drop = (store: IDBObjectStore, session: string) => {
    store.delete(marker(session))
    store.delete(rows(session))
  }
  return {
    stage(session, sequence, sealed) {
      return transact(owner, marker(session), 'readwrite', (value, store) => {
        const status = value as UploadStatus | undefined
        if (status?.abandoned || (status?.count ?? 0) !== sequence) throw new Error('Upload was discarded.')
        store.put(sealed, ['row', location, session, sequence])
        store.put({ session, updated: Date.now(), count: sequence + 1 }, marker(session))
      })
    },
    finish(session) {
      return transact(owner, marker(session), 'readwrite', (value, store) => {
        if (!value || (value as UploadStatus).abandoned) throw new Error('Upload was discarded.')
        drop(store, session)
      })
    },
    abandon(session) {
      return transact(owner, marker(session), 'readwrite', (value, store) => {
        if (value) store.put({ ...value, abandoned: true }, marker(session))
      })
    },
    async pending() {
      const db = await connect(owner)
      return new Promise<string[]>((resolve, reject) => {
        const range = IDBKeyRange.bound(['pending', location], ['pending', location, []])
        const request = db.transaction('vault').objectStore('vault').getAll(range)
        request.onsuccess = () => resolve((request.result as UploadStatus[]).filter(stale).map(row => row.session))
        request.onerror = () => reject(request.error)
      })
    },
    async claim(session) {
      // Check the timestamp and prevent the uploader from committing in the same transaction.
      const result = await transact(owner, marker(session), 'readwrite', (value, store) => {
        const status = value as UploadStatus | undefined
        if (!status || !stale(status)) return
        store.put({ ...status, abandoned: true }, marker(session))
        return store.getAll(rows(session))
      })
      return result?.result ?? []
    },
    forget(session) {
      return transact(owner, marker(session), 'readwrite', (_, store) => drop(store, session))
    },
  }
}
