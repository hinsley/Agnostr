import { sha256 } from '@noble/hashes/sha256'
import { getShareBaseHref } from './appPlatform.ts'
import { base64UrlDecode, base64UrlEncode, normalizeTorrentAttachment } from './torrentProtocol.ts'
import type { TorrentAttachment, TorrentShareRecord } from '../types/torrent.ts'

const encoder = new TextEncoder()
const keyPattern = /^[0-9a-f]{64}$/
export type GuestTorrent = TorrentAttachment & { senderPubkey: string; linkOnly: true }

// Only explicitly created link shares can be exported. Omit relay settings and local file identifiers.
export function buildTorrentLink(share: TorrentShareRecord): string {
  if (share.scope !== 'link' || share.isReSeed || share.status !== 'active' || !share.hasLocalData || share.files) {
    throw new Error('This share does not have an active download link.')
  }
  const payload = encoder.encode(JSON.stringify([
    1, share.senderPubkey, share.fileName, share.mime, share.size, share.pieceLength,
    share.plaintextSha256, share.piecesRoot, share.encryption.keyB64, share.encryption.noncePrefixB64,
    share.infoHash, share.swarmId, share.pickupHost ?? '',
  ]))
  const checksum = base64UrlEncode(sha256(payload).subarray(0, 12))
  return new URL('receive.html#file=' + base64UrlEncode(payload) + '.' + checksum, getShareBaseHref()).href
}

export function parseTorrentLink(hash: string): GuestTorrent | null {
  if (hash.length > 2400) return null
  const match = /^#file=([A-Za-z0-9_-]+)\.([A-Za-z0-9_-]{16})$/.exec(hash)
  if (!match) return null
  try {
    const bytes = base64UrlDecode(match[1])
    if (!bytes || base64UrlEncode(bytes) !== match[1] || base64UrlEncode(sha256(bytes).subarray(0, 12)) !== match[2]) return null
    const fields = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes))
    if (!Array.isArray(fields) || fields.length !== 13) return null
    const [v, senderPubkey, fileName, mime, size, pieceLength, plaintextSha256, piecesRoot,
      keyB64, noncePrefixB64, infoHash, swarmId, pickupHost] = fields
    if (v !== 1 || typeof senderPubkey !== 'string' || !keyPattern.test(senderPubkey) ||
        typeof pickupHost !== 'string' || (pickupHost && !keyPattern.test(pickupHost)) ||
        !Number.isSafeInteger(size) || !Number.isSafeInteger(pieceLength)) return null
    const torrent = normalizeTorrentAttachment({
      v, senderPubkey, fileName, mime, size, pieceLength, pieceCount: Math.ceil(size / pieceLength),
      plaintextSha256, piecesRoot, encryption: { alg: 'aes-gcm-256', keyB64, noncePrefixB64 }, infoHash, swarmId,
    })
    if (!torrent || torrent.fileName !== fileName || torrent.mime !== mime) return null
    return { ...torrent, senderPubkey, linkOnly: true, ...(pickupHost ? { pickupHost } : {}) }
  } catch {
    return null
  }
}
