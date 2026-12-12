import { sha256 } from '@noble/hashes/sha256'
import { bytesToHex } from './identity.ts'
import { base64UrlDecode, decryptTorrentPiece, getTorrentFileRange } from './torrentProtocol.ts'
import type { TorrentAttachment } from '../types/torrent.ts'

export async function readVerifiedTorrentFile(
  share: Omit<TorrentAttachment, 'v'> & { pieceHashes: string[] },
  index: number,
  getPiece: (index: number) => Promise<Uint8Array | null>,
): Promise<Blob> {
  const range = getTorrentFileRange(share, index)
  if (!range) throw new Error('File is not part of this share.')
  const keyBytes = base64UrlDecode(share.encryption.keyB64)
  const noncePrefixBytes = base64UrlDecode(share.encryption.noncePrefixB64)
  if (!keyBytes || !noncePrefixBytes) throw new Error('Invalid encryption metadata.')

  const { file, start, end } = range
  const first = Math.floor(start / share.pieceLength)
  const last = Math.ceil(end / share.pieceLength)
  const chunks: BlobPart[] = []
  const fullHasher = !share.files ? sha256.create() : undefined
  for (let i = first; i < last; i += 1) {
    const ciphertext = await getPiece(i)
    if (!ciphertext) throw new Error(`Missing piece ${i + 1}/${share.pieceCount}.`)
    const plain = await decryptTorrentPiece({
      keyBytes,
      noncePrefixBytes,
      infoHash: share.infoHash,
      pieceIndex: i,
      ciphertext,
    })
    const offset = i * share.pieceLength
    if (!plain || plain.byteLength !== Math.min(share.pieceLength, share.size - offset) ||
        (share.files && bytesToHex(sha256(plain)) !== share.pieceHashes[i])) {
      throw new Error('File integrity verification failed.')
    }
    fullHasher?.update(plain)
    const selected = plain.subarray(Math.max(0, start - offset), Math.min(plain.byteLength, end - offset))
    chunks.push(new Blob([new Uint8Array(selected)]))
  }
  if (fullHasher && bytesToHex(fullHasher.digest()) !== share.plaintextSha256.toLowerCase()) {
    throw new Error('SHA-256 checksum mismatch.')
  }
  return new Blob(chunks, { type: file.mime })
}
