import { hmac } from '@noble/hashes/hmac'
import { sha256 } from '@noble/hashes/sha256'
import type { CloudHostClient } from '../types/aggregate.ts'
import type { TorrentAttachment } from '../types/torrent.ts'
import { bytesToHex } from './identity.ts'
import { base64UrlDecode, decryptTorrentPiece } from './torrentProtocol.ts'
import type { TorrentVaultStore } from './torrentStore.ts'

type Share = Pick<TorrentAttachment, 'encryption' | 'swarmId' | 'infoHash' | 'pieceCount' | 'pieceLength' | 'size'>
type Progress = (bytes: number, total: number) => void
type Options = { check?: () => void; progress?: Progress }

export class MailPickupCleanupError extends Error {}

const TAG_BYTES = 16
const BATCH_LIMIT = 8 * 1024 * 1024
const encoder = new TextEncoder()

export function mailPickupSize(shares: Share[]): number {
  return shares.reduce((sum, share) => sum + share.size + TAG_BYTES * share.pieceCount, 0)
}

function pieceSize(share: Share, i: number): number {
  return Math.min(share.pieceLength, share.size - i * share.pieceLength) + TAG_BYTES
}

// Both endpoints derive the same token from the file key. The host receives no file metadata or key.
function* batches(host: string, share: Share) {
  const key = base64UrlDecode(share.encryption.keyB64)
  if (!key || key.length !== 32 || !/^[0-9a-f]{64}$/.test(host)) throw new Error('Invalid Agmail pickup details.')
  const count = Math.max(1, Math.floor(BATCH_LIMIT / (share.pieceLength + TAG_BYTES)))
  for (let start = 0; start < share.pieceCount; start += count) {
    const end = Math.min(start + count, share.pieceCount)
    const size = (end - start - 1) * (share.pieceLength + TAG_BYTES) + pieceSize(share, end - 1)
    const context = 'agnostr:agmail-pickup:v1:' + host + ':' + share.swarmId + ':' + start
    const token = hmac(sha256, key, encoder.encode(context))
    yield { start, end, size, token: bytesToHex(token), id: bytesToHex(sha256(token)) }
  }
}

export async function removeMailPickup(cloud: Pick<CloudHostClient, 'remove'>, host: string, share: Share) {
  for (const { id } of batches(host, share)) await cloud.remove(host, id)
}

export async function uploadMailPickup(
  cloud: Pick<CloudHostClient, 'putShared' | 'stat' | 'remove'>,
  host: string,
  shares: Share[],
  store: Pick<TorrentVaultStore, 'getPiece'>,
  { check, progress, commit }: Options & { commit?: () => Promise<void> } = {},
) {
  const total = mailPickupSize(shares)
  let attempted = 0
  let bytes = 0
  check?.()
  const { availableBytes } = await cloud.stat(host)
  if (availableBytes < total) throw new Error('Insufficient Personal Cloud storage. Choose another host or send directly.')
  progress?.(0, total)
  try {
    for (const share of shares) {
      for (const { start, end, size, token, id } of batches(host, share)) {
        const batch = new Uint8Array(size)
        let offset = 0
        for (let i = start; i < end; i++) {
          check?.()
          const piece = await store.getPiece(share.swarmId, i)
          if (piece?.length !== pieceSize(share, i)) throw new Error('Local encrypted file is incomplete.')
          batch.set(piece, offset)
          offset += piece.length
        }
        check?.()
        attempted++
        if (await cloud.putShared(host, token, batch) !== id) throw new Error('Unexpected Personal Cloud object ID.')
        check?.()
        bytes += size
        progress?.(bytes, total)
      }
    }
    await commit?.()
  } catch (error) {
    // Include the last request in case the host stored the batch before the connection failed.
    for (const share of shares) {
      for (const { id } of batches(host, share)) {
        if (!attempted) break
        attempted--
        try {
          await cloud.remove(host, id)
        } catch {
          throw new MailPickupCleanupError('Upload failed. Retry Personal Cloud removal in File Shares when the host is online.')
        }
      }
    }
    throw error
  }
}

export async function fetchMailPickup(
  cloud: Pick<CloudHostClient, 'pickup'>,
  host: string,
  share: Share,
  store: Pick<TorrentVaultStore, 'putPiece' | 'contiguousPieces'>,
  { check, progress }: Options = {},
) {
  const keyBytes = base64UrlDecode(share.encryption.keyB64)
  const noncePrefixBytes = base64UrlDecode(share.encryption.noncePrefixB64)
  if (!keyBytes || !noncePrefixBytes) throw new Error('Missing file key.')
  const saved = await store.contiguousPieces(share.swarmId, share.pieceCount, check)
  for (const { start, end, size, token } of batches(host, share)) {
    check?.()
    if (end <= saved) {
      progress?.(Math.min(end * share.pieceLength, share.size), share.size)
      continue
    }
    const batch = await cloud.pickup(host, token)
    if (batch.length !== size) throw new Error('Incorrect encrypted batch size.')
    let offset = 0
    for (let i = start; i < end; i++) {
      check?.()
      const ciphertext = batch.subarray(offset, offset + pieceSize(share, i))
      const verified = await decryptTorrentPiece({
        keyBytes, noncePrefixBytes, infoHash: share.infoHash, pieceIndex: i, ciphertext,
      })
      if (!verified) throw new Error('Invalid encrypted file piece.')
      check?.()
      if (!await store.putPiece(share.swarmId, i, ciphertext)) throw new Error('Could not save this encrypted file.')
      offset += ciphertext.length
    }
    check?.()
    progress?.(Math.min(end * share.pieceLength, share.size), share.size)
  }
}
