import { finalizeEvent, generateSecretKey, getPublicKey, type Event as NostrEvent } from 'nostr-tools'
import { AGGREGATE_DEFAULT_RELAYS, AGGREGATE_SIGNAL_TAG, buildAggregateSignalTemplate, KIND_AGGREGATE_SIGNAL, parseAggregateSignalEvent } from './aggregateProtocol.ts'
import { fetchMailPickup } from './amailPickup.ts'
import { CloudHostTransport } from './cloudHostTransport.ts'
import { RelayPool } from './relayPool.ts'
import { readVerifiedTorrentFile, SMALL_TORRENT_BYTES, verifiedTorrentChunks } from './torrentFile.ts'
import { TorrentVaultStore } from './torrentStore.ts'
import { downloadWorker, saveStream } from './streamSave.ts'
import { streamMedia } from './streamCloudMedia.ts'
import type { GuestTorrent } from './torrentLink.ts'
import {
  base64UrlDecode, decryptTorrentPiece, buildTorrentDirectSignalTemplate, getTorrentStatusDTag, KIND_TORRENT_SIGNAL, KIND_TORRENT_STATUS,
  parseTorrentDirectSignalEvent, parseTorrentStatusEvent, TORRENT_DIRECT_SIGNAL_TAG, TORRENT_SIGNALING_RELAYS,
} from './torrentProtocol.ts'
import { TorrentSwarmManager } from './torrentSwarm.ts'
import { buildIceServers } from './webrtcMesh.ts'

export type GuestProgress = (stage: string, bytes: number) => void

export type GuestDownload = {
  blob?: Blob
  save: (signal: AbortSignal, progress: (bytes: number) => void) => Promise<void>
  preview: (mime: string, signal: AbortSignal) => Promise<Blob | string>
  dispose: () => void
}

export async function receiveTorrent(file: GuestTorrent, signal: AbortSignal, progress: GuestProgress) {
  signal.throwIfAborted()
  if (typeof RTCPeerConnection === 'undefined') throw new Error('Open the link in a browser with WebRTC support.')
  const pieces = await TorrentVaultStore.createTemporary()
  if (signal.aborted) {
    await pieces.discardTemporary()
    signal.throwIfAborted()
  }
  const secretKey = generateSecretKey()
  const pubkey = getPublicKey(secretKey)
  const material = { mode: 'local' as const, secretKey, pubkey }
  const { senderPubkey, swarmId, pickupHost } = file
  const relays = [...TORRENT_SIGNALING_RELAYS]
  const pool = new RelayPool()
  const dispose = () => { void pieces.discardTemporary() }
  let keepPieces = false
  const controller = new AbortController()
  const abort = (error: unknown) => controller.abort(error)
  const cancel = () => abort(signal.reason)
  const check = () => controller.signal.throwIfAborted()
  const closed = () => abort(new Error('The sender closed this link. Ask them to reopen it or send a new link.'))
  const host = new CloudHostTransport({
    authorize: () => false,
    activate: () => {},
    iceServers: () => buildIceServers(),
    signal: async (targetPubkey, payload) => {
      if (targetPubkey !== pickupHost || payload.type !== 'pickup-offer') return false
      const template = await buildAggregateSignalTemplate({ targetPubkey, payload, senderMaterial: material })
      check()
      return (await pool.publish(AGGREGATE_DEFAULT_RELAYS, finalizeEvent(template, secretKey))).sentCount > 0
    },
  })
  const empty = new Set<string>()
  const permitted = new Set([senderPubkey])
  let finish!: (hashes: string[]) => void
  const done = new Promise<string[]>(resolve => { finish = resolve })
  const swarm = new TorrentSwarmManager(pieces, {
    getSelfPubkey: () => pubkey,
    getOwnPubkeys: () => empty,
    getBlockedSet: () => empty,
    getTrustedSet: () => permitted,
    getActiveSeedShare: () => undefined,
    getTurnConfig: () => null,
    sendDirectSignal: async (recipientPubkey, payload) => {
      if (recipientPubkey !== senderPubkey || payload.swarmId !== swarmId || payload.action.startsWith('mesh-')) return
      const template = await buildTorrentDirectSignalTemplate({ recipientPubkey, material, payload })
      check()
      await pool.publish(relays, finalizeEvent(template, secretKey))
    },
    publishSwarmBroadcast: async () => {},
    onShareStatsUpdate: () => {},
    onRemoteClosedBySender: closed,
    onDownloadCompleted: async (_, hashes) => finish(hashes),
    onTransferUpdate: state => {
      if (controller.signal.aborted) return
      if (state.phase === 'closed') return closed()
      if (state.phase === 'error') return abort(new Error(state.error || 'The transfer failed.'))
      const label = state.phase === 'waiting' ? 'Waiting for the sender to come online'
        : state.phase === 'connecting' ? 'Connecting to sender'
        : state.phase === 'downloading' ? 'Receiving encrypted pieces' : 'Checking file integrity'
      progress(label, state.bytesTransferred)
    },
  })
  let lastStatus = 0
  let closeTimer: ReturnType<typeof setTimeout> | undefined
  const seen = new Set<string>()
  const incoming = async (event: NostrEvent) => {
    if (controller.signal.aborted || seen.has(event.id)) return
    if (seen.size >= 512) seen.clear()
    seen.add(event.id)
    if (event.kind === KIND_TORRENT_STATUS) {
      const state = parseTorrentStatusEvent(event, swarmId, senderPubkey)
      if (!state || state.updatedAt <= lastStatus) return
      lastStatus = state.updatedAt
      clearTimeout(closeTimer)
      // A slower relay can still have a newer signed reopening.
      if (state.status === 'closed') closeTimer = setTimeout(closed, 1200)
    } else if (event.pubkey === pickupHost && event.kind === KIND_AGGREGATE_SIGNAL) {
      const parsed = await parseAggregateSignalEvent(event, material)
      if (parsed?.payload.type === 'cloud-answer') host.acceptAnswer(event.pubkey, parsed.payload.sessionId, parsed.payload.sdp)
    } else if (event.pubkey === senderPubkey && event.kind === KIND_TORRENT_SIGNAL) {
      const parsed = await parseTorrentDirectSignalEvent(event, material)
      if (parsed?.payload.swarmId === swarmId && parsed.payload.infoHash === file.infoHash &&
          ['offer', 'ice'].includes(parsed.payload.action)) {
        await swarm.handleDirectSignal(senderPubkey, parsed.payload)
      }
    }
  }
  const handlers = { onEvent: (event: NostrEvent) => { void incoming(event).catch(() => {}) } }
  const receive = async () => {
    pool.subscribe('file', relays, [
      { kinds: [KIND_TORRENT_SIGNAL], authors: [senderPubkey], '#p': [pubkey], '#t': [TORRENT_DIRECT_SIGNAL_TAG] },
      { kinds: [KIND_TORRENT_STATUS], authors: [senderPubkey], '#d': [getTorrentStatusDTag(swarmId)], limit: 1 },
    ], handlers)
    if (pickupHost) {
      pool.subscribe('pickup', AGGREGATE_DEFAULT_RELAYS, [
        { kinds: [KIND_AGGREGATE_SIGNAL], authors: [pickupHost], '#p': [pubkey], '#t': [AGGREGATE_SIGNAL_TAG] },
      ], handlers)
      progress('Connecting to Aggregate Host', 0)
      try {
        await fetchMailPickup(host, pickupHost, file, pieces, {
          check, progress: n => progress('Receiving from Aggregate Host', n),
        })
      } catch {
        check()
        progress('Host unavailable. Trying the sender', 0)
      } finally {
        host.closeAll()
      }
    }
    check()
    await swarm.startDownload(file, senderPubkey, relays)
    const pieceHashes = await done
    check()
    const share = { ...file, pieceHashes }
    const get = (i: number) => pieces.getPiece(swarmId, i)
    const blob = file.size <= SMALL_TORRENT_BYTES
      ? await readVerifiedTorrentFile(share, 0, get, controller.signal) : undefined
    check()
    const download: GuestDownload = {
      blob, dispose,
      save: (signal, onProgress) => saveStream(file.fileName, file.size,
        verifiedTorrentChunks(share, 0, get, signal), signal, onProgress),
      preview: async (mime, signal) => {
        if (blob) return blob.slice(0, blob.size, mime)
        if (/^(video|audio)\//.test(mime)) {
          await downloadWorker()
          signal.throwIfAborted()
          const keyBytes = base64UrlDecode(file.encryption.keyB64)!
          const noncePrefixBytes = base64UrlDecode(file.encryption.noncePrefixB64)!
          return streamMedia(file.size, mime, signal, file.pieceLength, async pieceIndex => {
            const ciphertext = await get(pieceIndex)
            if (!ciphertext) throw new Error('Missing file piece.')
            const bytes = await decryptTorrentPiece({ keyBytes, noncePrefixBytes, infoHash: file.infoHash, pieceIndex, ciphertext })
            if (!bytes) throw new Error('Invalid file piece.')
            return bytes
          })
        }
        if (file.size > 48 * 1024 ** 2) throw new Error('Save the file to open it.')
        const parts: BlobPart[] = []
        for await (const chunk of verifiedTorrentChunks(share, 0, get, signal)) parts.push(chunk.slice())
        return new Blob(parts, { type: mime })
      },
    }
    return download
  }
  signal.addEventListener('abort', cancel, { once: true })
  try {
    const stopped = new Promise<never>((_, reject) => {
      controller.signal.addEventListener('abort', () => reject(controller.signal.reason), { once: true })
    })
    const download = await Promise.race([stopped, receive()])
    check()
    keepPieces = !download.blob
    return download
  } finally {
    signal.removeEventListener('abort', cancel)
    clearTimeout(closeTimer)
    controller.abort()
    swarm.destroy()
    host.closeAll()
    pool.dispose()
    secretKey.fill(0)
    if (!keepPieces) dispose()
  }
}
