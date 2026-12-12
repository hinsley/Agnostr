import { sha256 } from '@noble/hashes/sha256'
import type { TorrentInput } from '../types/torrent.ts'
import { bytesToHex } from './identity.ts'
import {
  base64UrlDecode, computeTorrentInfoHash, computeTorrentSwarmId, encryptTorrentPiece, generateTorrentEncryption,
  selectTorrentPieceLength, torrentDigests, torrentMetadata,
} from './torrentProtocol.ts'

async function* readInput(file: TorrentInput, length: number) {
  if ('open' in file) {
    yield* file.open()
    return
  }
  for (let start = 0; start < file.size; start += length) {
    yield new Uint8Array(await file.slice(start, start + length).arrayBuffer())
  }
}

// A piece can straddle file boundaries, or a cloud chunk can contain several pieces.
async function* pieces(selection: readonly TorrentInput[], length: number, check: () => void) {
  let pending: Uint8Array | undefined
  let filled = 0
  for (const file of selection) {
    check()
    let read = 0
    for await (const chunk of readInput(file, length)) {
      read += chunk.byteLength
      if (read > file.size) throw new Error('The source file changed during sharing.')
      for (let offset = 0; offset < chunk.byteLength;) {
        check()
        if (!filled && chunk.byteLength - offset >= length) {
          yield chunk.subarray(offset, offset + length)
          offset += length
        } else {
          pending ??= new Uint8Array(length)
          const n = Math.min(length - filled, chunk.byteLength - offset)
          pending.set(chunk.subarray(offset, offset + n), filled)
          filled += n
          offset += n
          if (filled === length) {
            yield pending
            pending = undefined
            filled = 0
          }
        }
      }
    }
    if (read !== file.size) throw new Error('The source file changed during sharing.')
  }
  if (pending && filled) yield pending.subarray(0, filled)
}

export async function prepareTorrentSeed(
  selection: readonly TorrentInput[],
  write: (id: string, index: number, data: Uint8Array) => Promise<boolean>,
  check: () => void,
  progress?: (done: number) => void,
) {
  const metadata = torrentMetadata(selection)
  const size = selection.reduce((total, file) => total + file.size, 0)
  const pieceLength = selectTorrentPieceLength(size)
  const pieceCount = Math.ceil(size / pieceLength)
  const digests = torrentDigests({ ...metadata, size, pieceCount })
  let done = 0
  // The info hash authenticates the file and its Merkle root, so it must be known before encryption.
  for await (const plaintext of pieces(selection, pieceLength, check)) {
    digests.add(plaintext)
    done += plaintext.byteLength
    progress?.(done)
  }
  check()
  const { plaintextSha256, piecesRoot, ...localHashes } = digests.finish()
  const fields = { ...metadata, size, pieceLength, pieceCount, plaintextSha256, piecesRoot }
  const infoHash = computeTorrentInfoHash(fields)
  const encryption = generateTorrentEncryption()
  const keyBytes = base64UrlDecode(encryption.keyB64)!
  const noncePrefixBytes = base64UrlDecode(encryption.noncePrefixB64)!
  const swarmId = computeTorrentSwarmId(infoHash, keyBytes)
  const second = sha256.create()
  let pieceIndex = 0
  for await (const plaintext of pieces(selection, pieceLength, check)) {
    second.update(plaintext)
    const ciphertext = await encryptTorrentPiece({ keyBytes, noncePrefixBytes, infoHash, pieceIndex, plaintext })
    check()
    if (!await write(swarmId, pieceIndex++, ciphertext)) {
      throw new Error('Unable to store the encrypted file. Check available device storage.')
    }
    done += plaintext.byteLength
    progress?.(done)
  }
  check()
  if (pieceIndex !== pieceCount || bytesToHex(second.digest()) !== fields.plaintextSha256) {
    throw new Error('The source file changed during sharing.')
  }
  return { ...fields, infoHash, encryption, swarmId, ...localHashes }
}
