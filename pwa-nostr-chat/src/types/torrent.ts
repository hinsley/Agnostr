import type { Event as NostrEvent } from 'nostr-tools'

export type TorrentShareScope = 'dm' | 'server' | 'channel' | 'amail' | 'link'

export type TorrentShareStatus = 'active' | 'closed'

export type TorrentTransport = 'webrtc' | 'ble-mesh' | 'personal-cloud'

export interface TorrentMeshBridge {
  isMeshAvailable: () => boolean
  isOfflineMeshOnly: () => boolean
  sendEvent: (event: NostrEvent) => Promise<boolean>
  subscribe: (listener: (event: NostrEvent) => void) => () => void
}

export type TorrentTransferPhase =
  | 'idle'
  | 'checking'
  | 'waiting'
  | 'connecting'
  | 'downloading'
  | 'verifying'
  | 'completed'
  | 'seeding'
  | 'closed'
  | 'error'

export interface TorrentEncryption {
  alg: 'aes-gcm-256'
  /** 32-byte base64url AES-256-GCM key */
  keyB64: string
  /** 8-byte base64url deterministic per-file nonce prefix (combined with 4-byte big-endian pieceIndex) */
  noncePrefixB64: string
}

export type TorrentInput = File | {
  name: string
  type: string
  size: number
  open: () => AsyncIterable<Uint8Array>
}

export interface TorrentFileEntry {
  fileName: string
  mime: string
  size: number
}

export interface TorrentAttachment {
  /** Agmail recipients never seek or seed files with other recipients. */
  mailOnly?: boolean
  linkOnly?: boolean
  pickupHost?: string
  v: 1 | 2
  /** Ordered files in v2; their sizes define contiguous offsets in the piece stream. */
  files?: TorrentFileEntry[]
  /** 64-hex canonical infoHash binding file metadata + piece Merkle root + plaintext hash */
  infoHash: string
  /** 32-hex blinded swarm routing identifier derived from infoHash + fileKey */
  swarmId: string
  fileName: string
  mime: string
  size: number
  pieceLength: number
  pieceCount: number
  /** 64-hex SHA-256 of the entire decrypted file */
  plaintextSha256: string
  /** 64-hex binary Merkle root over plaintext piece SHA-256 digests */
  piecesRoot: string
  encryption: TorrentEncryption
  relays?: string[]
  senderPubkey?: string
  createdAt?: number
}

export interface TorrentShareRecord {
  pickupHost?: string
  pickupRemovalPending?: boolean
  files?: TorrentFileEntry[]
  infoHash: string
  swarmId: string
  fileName: string
  mime: string
  size: number
  pieceLength: number
  pieceCount: number
  plaintextSha256: string
  piecesRoot: string
  encryption: TorrentEncryption
  relays: string[]
  senderPubkey: string
  scope: TorrentShareScope
  targetLabel: string
  targetPeerPubkey?: string
  isEncryptedGroup?: boolean
  status: TorrentShareStatus
  hasLocalData: boolean
  createdAt: number
  closedAt?: number
  activePeerCount: number
  completedDownloads: number
  bytesUploaded: number
  isReSeed?: boolean
}

export interface TorrentTransferState {
  /** Unique 32-hex per-share swarm identifier (primary key for transfers, storage, and revocations) */
  swarmId: string
  /** 64-hex deterministic plaintext content infoHash */
  infoHash: string
  phase: TorrentTransferPhase
  transport?: TorrentTransport
  piecesCompleted: number
  pieceCount: number
  bytesTransferred: number
  totalBytes: number
  speedBytesPerSec: number
  connectedPeers: number
  completedAvailable: boolean
  isReSeeding: boolean
  error?: string
  updatedAt: number
}

export interface PendingTorrentDownloadRequest {
  torrent: TorrentAttachment
  senderPubkey: string
  senderNickname: string
  senderDisplayHandle: string
  senderNpub: string
}

export interface TorrentCreateScopeContext {
  signal?: AbortSignal
  pickupHost?: string
  progress?: (done: number, total: number) => void
  scope: TorrentShareScope
  targetLabel: string
  targetPeerPubkey?: string
  isEncryptedGroup?: boolean
  extraRelays?: string[]
}

export interface TorrentEngine {
  shares: TorrentShareRecord[]
  activeShareCount: number
  /** Active/completed transfer states keyed strictly by unique 32-hex `swarmId` */
  transfers: Record<string, TorrentTransferState>
  /** Authoritative sender-closed revocation timestamps keyed strictly by unique 32-hex `swarmId` */
  closedBySender: Record<string, number>
  pendingDownloadRequest: PendingTorrentDownloadRequest | null
  sharesModalOpen: boolean
  setSharesModalOpen: (open: boolean) => void
  createAndSeedFile: (
    files: readonly TorrentInput[],
    ctx: TorrentCreateScopeContext
  ) => Promise<TorrentAttachment | null>
  discardMailDraftShare: (swarmId: string) => Promise<void>
  startMailShares: (
    swarmIds: string[],
    recipientPubkeys: string[],
    pickupHost?: string,
    progress?: (bytes: number, total: number) => void,
  ) => Promise<void>
  requestDownload: (
    torrent: TorrentAttachment,
    senderPubkey: string,
    senderNickname: string,
    senderDisplayHandle: string
  ) => void
  confirmPendingDownload: () => Promise<void>
  cancelPendingDownload: () => void
  cancelDownload: (swarmId: string) => void
  saveLocalFile: (swarmId: string) => Promise<boolean>
  pendingSaveShareId: string | null
  closePendingSave: () => void
  prepareLocalFile: (swarmId: string, fileIndex: number, signal?: AbortSignal, progress?: (bytes: number) => void) => Promise<Blob | 'saved' | null>
  closeShareDownloads: (swarmId: string) => Promise<void>
  reopenShareDownloads: (swarmId: string) => Promise<void>
  deleteShareLocalData: (swarmId: string) => Promise<void>
  stopReSeeding: (swarmId: string) => void
  resumeReSeeding: (swarmId: string) => Promise<boolean>
  removeDownloadedSeed: (swarmId: string) => Promise<boolean>
  checkRemoteStatus: (
    torrent: TorrentAttachment,
    senderPubkey: string
  ) => Promise<TorrentShareStatus>
  getShare: (swarmId: string) => TorrentShareRecord | undefined
}
