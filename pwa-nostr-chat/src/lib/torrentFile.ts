import { sha256 } from '@noble/hashes/sha256'
import { bytesToHex } from './identity.ts'
import { base64UrlDecode, decryptTorrentPiece, getTorrentFileRange, TorrentMerkleTree } from './torrentProtocol.ts'
import type { TorrentAttachment } from '../types/torrent.ts'

type Share = Omit<TorrentAttachment, 'v'> & { pieceHashes: string[]; fileHashes?: string[] }
type Reader = (index: number) => Promise<Uint8Array | null>
export const SMALL_TORRENT_BYTES = 16 * 1024 ** 2

export async function* verifiedTorrentChunks(share: Share, index: number, getPiece: Reader, signal?: AbortSignal) {
  const range = getTorrentFileRange(share, index)
  if (!range) throw new Error('File is not part of this share.')
  const keyBytes = base64UrlDecode(share.encryption.keyB64)
  const noncePrefixBytes = base64UrlDecode(share.encryption.noncePrefixB64)
  if (!keyBytes || !noncePrefixBytes) throw new Error('Invalid encryption metadata.')

  const { start, end } = range
  const fileHash = share.files && share.fileHashes?.[index]
  const indexed = Boolean(fileHash || (share.files && share.pieceHashes.length === share.pieceCount))
  const first = indexed ? Math.floor(start / share.pieceLength) : 0
  const last = indexed ? Math.ceil(end / share.pieceLength) : share.pieceCount
  const full = sha256.create()
  const tree = new TorrentMerkleTree()
  let finalChunk: Uint8Array | undefined
  for (let i = first; i < last; i++) {
    signal?.throwIfAborted()
    const ciphertext = await getPiece(i)
    if (!ciphertext) throw new Error(`Missing piece ${i + 1}/${share.pieceCount}.`)
    const plain = await decryptTorrentPiece({ keyBytes, noncePrefixBytes, infoHash: share.infoHash, pieceIndex: i, ciphertext })
    signal?.throwIfAborted()
    const offset = i * share.pieceLength
    if (!plain || plain.byteLength !== Math.min(share.pieceLength, share.size - offset)) {
      throw new Error('File integrity verification failed.')
    }
    if (!indexed) {
      full.update(plain)
      tree.add(sha256(plain))
    } else if (!fileHash && bytesToHex(sha256(plain)) !== share.pieceHashes[i]) {
      throw new Error('File integrity verification failed.')
    }
    if (offset >= end || offset + plain.length <= start) continue
    const selected = plain.subarray(Math.max(0, start - offset), Math.min(plain.byteLength, end - offset))
    if (fileHash) full.update(selected)
    // Do not complete a length-delimited download before verifying the entire share.
    if (offset + plain.length >= end) finalChunk = selected
    else yield selected
  }
  const verified = fileHash
    ? bytesToHex(full.digest()) === fileHash
    : indexed || (bytesToHex(full.digest()) === share.plaintextSha256.toLowerCase() &&
      tree.root() === share.piecesRoot.toLowerCase())
  if (!finalChunk || !verified) throw new Error('File checksum mismatch.')
  yield finalChunk
}

export async function readVerifiedTorrentFile(share: Share, index: number, getPiece: Reader, signal?: AbortSignal): Promise<Blob> {
  const file = getTorrentFileRange(share, index)?.file
  if (!file) throw new Error('File is not part of this share.')
  if (file.size > SMALL_TORRENT_BYTES) throw new Error('Use a streaming download for this file.')
  const chunks: BlobPart[] = []
  for await (const bytes of verifiedTorrentChunks(share, index, getPiece, signal)) chunks.push(bytes.slice())
  return new Blob(chunks, { type: file.mime })
}
