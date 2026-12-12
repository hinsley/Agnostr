import type { StoredTorrentShare } from './torrentStore.ts'

export type SealedLink = { swarmId: string; sealedLink: Uint8Array<ArrayBuffer> }
const encode = new TextEncoder()
const context = (id: string) => encode.encode('agnostr/cloud/link-seed/1/' + id)

export async function sealLinkSeed(record: StoredTorrentShare, key: CryptoKey): Promise<SealedLink> {
  const iv = crypto.getRandomValues(new Uint8Array(12))
  const bytes = await crypto.subtle.encrypt({ name: 'AES-GCM', iv, additionalData: context(record.swarmId) },
    key, encode.encode(JSON.stringify(record)))
  const sealedLink = new Uint8Array(12 + bytes.byteLength)
  sealedLink.set(iv)
  sealedLink.set(new Uint8Array(bytes), 12)
  return { swarmId: record.swarmId, sealedLink }
}

export async function openLinkSeed(row: SealedLink, key: CryptoKey): Promise<StoredTorrentShare> {
  const bytes = await crypto.subtle.decrypt({
    name: 'AES-GCM', iv: row.sealedLink.slice(0, 12), additionalData: context(row.swarmId),
  }, key, row.sealedLink.slice(12))
  const record = JSON.parse(new TextDecoder().decode(bytes))
  if (record.scope !== 'link' || record.swarmId !== row.swarmId) throw new Error('Invalid link share.')
  return record
}
