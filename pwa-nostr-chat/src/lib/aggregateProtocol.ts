import { parseSshAccess, type ManageRequest } from './aggregateSsh.ts'
import type { SshAccess } from '../types/aggregate.ts'
import { sha256 } from '@noble/hashes/sha256'
import { nip44, verifyEvent, type Event as NostrEvent, type EventTemplate } from 'nostr-tools'
import type {
  AggregateComboName,
  AggregateDisplayInfo,
  AggregateHostUpdatePhase,
  AggregateIncomingGuestInvite,
  AggregateInstallCommands,
  AggregateOs,
  AggregateQualityPreset,
  AggregateScaleMode,
  AggregateSyncedSettings,
  AggregateTouchMode,
  AggregateVirtualDisplaySpec,
} from '../types/aggregate.ts'
import { bytesToHex, encodeNpubSafe, type SigningKeyMaterial } from './identity.ts'

/** Latest aggregate-host daemon version bundled with this client */
export const LATEST_AGGREGATE_HOST_VERSION = '0.3.4'

/** Capability advertised by aggregate-host v0.2.0+ when encrypted remote self-update is supported */
export const AGGREGATE_REMOTE_UPDATE_CAPABILITY = 'remote-update'

/** Capability advertised by hosts that support single-use E2EE guest invite links */
export const AGGREGATE_GUEST_INVITE_CAPABILITY = 'guest-invite'

/** Capability advertised by hosts whose OS supports creating extended virtual displays */
export const AGGREGATE_VIRTUAL_DISPLAY_CAPABILITY = 'virtual-display'

/** Capability flag advertised by macOS hosts when Screen Recording TCC permission is missing */
export const AGGREGATE_SCREEN_RECORDING_MISSING_CAPABILITY = 'screen-recording-missing'

/** Capability flag advertised by macOS hosts when Accessibility TCC permission is missing */
export const AGGREGATE_ACCESSIBILITY_MISSING_CAPABILITY = 'accessibility-missing'

/** Ephemeral Nostr event kind for Aggregate remote-desktop signaling */
export const KIND_AGGREGATE_SIGNAL = 25058

/** NIP-78 application-specific data kind for encrypted authorized-host fleet sync */
export const KIND_AGGREGATE_HOST_LIST = 30078

/** Shared `#t` tag for Aggregate NIP-44 signaling events */
export const AGGREGATE_SIGNAL_TAG = 'agnostr-aggregate-v1'

/** NIP-78 `d` tag for self-encrypted Aggregate authorized host list */
export const AGGREGATE_HOSTS_D_TAG = 'agnostr:aggregate:hosts:v1'

/** LocalStorage key storing per-owner Aggregate authorized host lists (legacy compatible) */
export const AGGREGATE_HOSTS_STORAGE_KEY = 'agnostr:v1:aggregate_hosts'

/** LocalStorage key storing full per-owner Aggregate synced state (hosts + tombstones + settings) */
export const AGGREGATE_SYNC_STATE_STORAGE_KEY = 'agnostr:v1:aggregate_sync_state'

const MAX_AGGREGATE_REMOVED_TOMBSTONES = 128

/** Default Nostr relays shared byte-for-byte with the native aggregate-host daemon */
export const AGGREGATE_DEFAULT_RELAYS: readonly string[] = [
  'wss://offchain.pub',
  'wss://nos.lol',
  'wss://nostr.mom',
  'wss://relay.damus.io',
  'wss://relay.fundstr.me',
]

/** WebRTC DataChannel labels (ordered control + unordered low-latency pointer) */
export const AGGREGATE_DC_CONTROL = 'aggregate-control'
export const AGGREGATE_DC_POINTER = 'aggregate-pointer'

/** Application-layer AES-256-GCM packet direction bytes */
export const AGGREGATE_DIR_OWNER_TO_HOST = 0x01
export const AGGREGATE_DIR_HOST_TO_OWNER = 0x02

/** Presence TTL (host heartbeats every 25s -> 75s offline grace) */
export const AGGREGATE_PRESENCE_TTL_MS = 75_000

/** Pairing session validity window (15 minutes) */
export const AGGREGATE_PAIRING_TTL_MS = 15 * 60 * 1000

/** Max acceptable clock skew / age on ephemeral kind:25058 signaling events */
export const AGGREGATE_SIGNAL_MAX_AGE_SEC = 120

/** Max length for a single mobile/IME text input packet */
export const AGGREGATE_MAX_TEXT_INPUT_LEN = 512

/** Max length for clipboard sync text */
export const AGGREGATE_MAX_CLIPBOARD_LEN = 32_768

const HEX64_REGEX = /^[0-9a-f]{64}$/i
const PAIR_TOKEN_REGEX = /^[0-9a-f]{32}$/i
const NPUB_REGEX = /^npub1[0-9a-z]{20,120}$/i
const RELAY_URL_REGEX = /^wss:\/\/[a-z0-9._:/-]+$/i
const SDP_SHA256_FINGERPRINT_REGEX =
  /^a=fingerprint:sha-256\s+((?:[0-9a-f]{2}:){31}[0-9a-f]{2})$/gim

const textEncoder = new TextEncoder()
const textDecoder = new TextDecoder()

export interface AggregateIceCandidatePayload {
  candidate: string
  sdpMid?: string
  sdpMLineIndex?: number
}

export interface AggregatePresencePayload {
  v: 1
  type: 'presence'
  deviceId: string
  name: string
  os: 'macos' | 'linux' | 'windows' | 'android'
  arch: string
  version: string
  displays: AggregateDisplayInfo[]
  capabilities: string[]
  busy: boolean
  pairProof?: string
  ts: number
}

export interface AggregatePingHostsPayload {
  v: 1
  type: 'ping-hosts'
  ts: number
}

export interface AggregateConnectOfferPayload {
  v: 1
  type: 'connect-offer'
  sessionId: string
  sdp: string
  clientNonce: string
  displayIndex: number
  maxFps: number
  maxBitrateKbps: number
  inviteId?: string
  inviteSecret?: string
  createVirtualDisplay?: AggregateVirtualDisplaySpec
  ts: number
}

export interface AggregateConnectAnswerPayload {
  v: 1
  type: 'connect-answer'
  sessionId: string
  sdp: string
  hostNonce: string
  activeDisplay: AggregateDisplayInfo
  displays?: AggregateDisplayInfo[]
  codec: 'h264' | 'vp8' | 'jpeg-dc'
  ts: number
}

export interface AggregateIcePayload {
  v: 1
  type: 'ice'
  sessionId: string
  candidates: AggregateIceCandidatePayload[]
  ts: number
}

export interface AggregateDisconnectPayload {
  v: 1
  type: 'disconnect'
  sessionId: string
  reason?: string
  ts: number
}

export interface AggregateUpdateHostSignal {
  v: 1
  type: 'update-host'
  requestId: string
  targetVersion: string
  ts: number
}

export type AggregateWireUpdatePhase = Exclude<AggregateHostUpdatePhase, 'idle' | 'requested'>

export interface AggregateUpdateStatusSignal {
  v: 1
  type: 'update-status'
  requestId: string
  phase: AggregateWireUpdatePhase
  currentVersion: string
  targetVersion?: string
  message?: string
  ts: number
}

export interface AggregateCreateGuestInviteSignal {
  v: 1
  type: 'create-guest-invite'
  inviteId: string
  secretHash: string
  expiresAt: number
  viewOnly?: boolean
  label?: string
  ts: number
}

export interface AggregateGuestInviteAckSignal {
  v: 1
  type: 'guest-invite-ack'
  inviteId: string
  ok: boolean
  expiresAt: number
  error?: string
  ts: number
}

export interface AggregateRevokeGuestInviteSignal {
  v: 1
  type: 'revoke-guest-invite'
  inviteId: string
  ts: number
}

export interface AggregateGuestInviteStatusSignal {
  v: 1
  type: 'guest-invite-status'
  inviteId: string
  status: 'claimed' | 'ended' | 'revoked'
  sessionId?: string
  guestPubkey?: string
  ts: number
}

export type AggregateSignalPayload =
  | ManageRequest
  | SshAccess
  | { v: 1; type: 'cloud-offer' | 'cloud-answer'; sessionId: string; sdp: string; ts: number }
  | { v: 1; type: 'pickup-offer'; sessionId: string; sdp: string; token: string; ts: number }
  | AggregatePresencePayload
  | AggregatePingHostsPayload
  | AggregateConnectOfferPayload
  | AggregateConnectAnswerPayload
  | AggregateIcePayload
  | AggregateDisconnectPayload
  | AggregateUpdateHostSignal
  | AggregateUpdateStatusSignal
  | AggregateCreateGuestInviteSignal
  | AggregateGuestInviteAckSignal
  | AggregateRevokeGuestInviteSignal
  | AggregateGuestInviteStatusSignal

export type AggregateControlMessage =
  | { t: 'mm'; x: number; y: number }
  | { t: 'md' | 'mu'; b: 0 | 1 | 2; x: number; y: number }
  | { t: 'mw'; dx: number; dy: number }
  | {
      t: 'kd' | 'ku'
      code: string
      key: string
      shift?: boolean
      ctrl?: boolean
      alt?: boolean
      meta?: boolean
    }
  | { t: 'txt'; text: string }
  | { t: 'combo'; name: AggregateComboName }
  | { t: 'cb'; text: string }
  | { t: 'ds'; index: number }
  | { t: 'displays'; displays: AggregateDisplayInfo[]; activeIndex: number }
  | { t: 'vdisp-create'; width: number; height: number; name?: string; hiDpi?: boolean }
  | { t: 'vdisp-remove'; index?: number }
  | { t: 'vdisp-error'; message: string }
  | { t: 'cursor'; x: number; y: number; visible: boolean }
  | { t: 'q'; fps: number; bitrateKbps: number }
  | { t: 'ping' | 'pong'; ts: number }
  | { t: 'frame'; w: number; h: number; mime: 'image/jpeg'; b64: string; ts: number }

export interface StoredAggregateHostRecord {
  hostPubkey: string
  deviceId: string
  name: string
  customLabel?: string
  labelUpdatedAt?: number
  os: AggregateOs
  arch: string
  version: string
  displays: AggregateDisplayInfo[]
  capabilities: string[]
  addedAt: number
  lastSeenAt: number
  updatedAt?: number
}

export interface AggregateSyncedHostListPayload {
  v: 1
  updatedAt: number
  hosts: StoredAggregateHostRecord[]
  removedHosts?: Record<string, number>
  settings?: AggregateSyncedSettings
}

export interface CachedAggregateSyncState {
  hosts: StoredAggregateHostRecord[]
  removedHosts: Record<string, number>
  settings: AggregateSyncedSettings
  updatedAt: number
}

export interface AggregateSyncMergeResult {
  state: CachedAggregateSyncState
  changed: boolean
  needsRepublish: boolean
  addedHostPubkeys: string[]
}

export interface ParsedAggregateSignal {
  senderPubkey: string
  payload: AggregateSignalPayload
  createdAt: number
}

export function isHex64(value: string): boolean {
  return HEX64_REGEX.test(value.trim())
}

export function generateRandomHex(byteLength: number): string {
  const bytes = new Uint8Array(byteLength)
  crypto.getRandomValues(bytes)
  return bytesToHex(bytes)
}

export function generatePairToken(): string {
  return generateRandomHex(16)
}

export function generateSessionId(): string {
  return generateRandomHex(16)
}

export function generateSessionNonce(): string {
  return generateRandomHex(16)
}

/**
 * Exact SHA-256 pairing proof shared with the Rust daemon:
 * `hex(SHA256("agnostr-aggregate-pair-v1:" + pairToken + ":" + hostPubkeyHex.toLowerCase()))`
 */
export function computePairingProof(pairToken: string, hostPubkeyHex: string): string {
  const input = `agnostr-aggregate-pair-v1:${pairToken.trim().toLowerCase()}:${hostPubkeyHex.trim().toLowerCase()}`
  return bytesToHex(sha256(textEncoder.encode(input)))
}

export function verifyPairingProof(
  pairToken: string,
  hostPubkeyHex: string,
  proofHex: string
): boolean {
  const expected = computePairingProof(pairToken, hostPubkeyHex)
  const actual = proofHex.trim().toLowerCase()
  if (expected.length !== actual.length) return false
  let diff = 0
  for (let i = 0; i < expected.length; i += 1) {
    diff |= expected.charCodeAt(i) ^ actual.charCodeAt(i)
  }
  return diff === 0
}

/**
 * Computes SHA-256 hex digest of a 64-hex guest invite secret (UTF-8 lowercase hex string),
 * matching the native aggregate-host daemon and Android host runtime byte-for-byte.
 */
export function computeGuestInviteSecretHash(inviteSecret: string): string {
  return bytesToHex(sha256(textEncoder.encode(inviteSecret.trim().toLowerCase())))
}

/** Constant-time verification of a 64-hex guest invite secret against its 64-hex SHA-256 hash. */
export function verifyGuestInviteSecret(inviteSecret: string, expectedSecretHash: string): boolean {
  if (!isHex64(inviteSecret) || !isHex64(expectedSecretHash)) return false
  const actual = computeGuestInviteSecretHash(inviteSecret)
  const expected = expectedSecretHash.trim().toLowerCase()
  if (actual.length !== expected.length) return false
  let diff = 0
  for (let i = 0; i < expected.length; i += 1) {
    diff |= expected.charCodeAt(i) ^ actual.charCodeAt(i)
  }
  return diff === 0
}

/**
 * Generates a fresh 256-bit single-use guest invite secret, its SHA-256 secretHash,
 * and its 16-hex inviteId (`secretHash.slice(0, 16)`).
 */
export function generateGuestInviteSecret(): {
  inviteId: string
  inviteSecret: string
  secretHash: string
} {
  const inviteSecret = generateRandomHex(32)
  const secretHash = computeGuestInviteSecretHash(inviteSecret)
  const inviteId = secretHash.slice(0, 16)
  return { inviteId, inviteSecret, secretHash }
}

function base64UrlEncodeUtf8(input: string): string {
  const bytes = textEncoder.encode(input)
  let binary = ''
  for (let i = 0; i < bytes.length; i += 1) {
    binary += String.fromCharCode(bytes[i])
  }
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '')
}

function base64UrlDecodeUtf8(token: string): string | null {
  try {
    const clean = token.trim().replace(/-/g, '+').replace(/_/g, '/')
    if (!clean || clean.length > 8192 || !/^[A-Za-z0-9+/=]+$/.test(clean)) return null
    const padLen = (4 - (clean.length % 4)) % 4
    const padded = clean + '='.repeat(padLen)
    const binary = atob(padded)
    const bytes = new Uint8Array(binary.length)
    for (let i = 0; i < binary.length; i += 1) {
      bytes[i] = binary.charCodeAt(i)
    }
    return textDecoder.decode(bytes)
  } catch {
    return null
  }
}

function sanitizeRelayList(rawRelays: readonly unknown[]): string[] {
  const out: string[] = []
  const seen = new Set<string>()
  for (const item of rawRelays) {
    if (typeof item !== 'string') continue
    const clean = item.trim().replace(/\/+$/, '')
    if (!RELAY_URL_REGEX.test(clean) || seen.has(clean)) continue
    seen.add(clean)
    out.push(clean)
    if (out.length >= 8) break
  }
  return out
}

export function buildGuestInviteUrl(params: {
  origin?: string
  hostPubkey: string
  inviteId: string
  inviteSecret: string
  hostName: string
  expiresAt: number
  viewOnly: boolean
  relays: readonly string[]
}): string {
  const fallbackOrigin =
    typeof window !== 'undefined' &&
    window.location?.origin &&
    /^https?:\/\//i.test(window.location.origin)
      ? window.location.origin
      : 'https://agnostr.com'
  const baseOrigin = (params.origin?.trim() || fallbackOrigin).replace(/\/+$/, '')
  const cleanRelays = sanitizeRelayList(params.relays)
  const payload: {
    v: 1
    h: string
    i: string
    s: string
    n: string
    e: number
    vo?: 1
    r: string[]
  } = {
    v: 1,
    h: params.hostPubkey.trim().toLowerCase(),
    i: params.inviteId.trim().slice(0, 64),
    s: params.inviteSecret.trim().toLowerCase(),
    n: (params.hostName.trim() || 'Remote Device').slice(0, 64),
    e: Math.trunc(params.expiresAt),
    ...(params.viewOnly ? { vo: 1 as const } : {}),
    r: cleanRelays.length > 0 ? cleanRelays : [...AGGREGATE_DEFAULT_RELAYS],
  }
  const encoded = base64UrlEncodeUtf8(JSON.stringify(payload))
  return `${baseOrigin}/#aggregate?invite=${encoded}`
}

export function parseGuestInviteFromUrlOrHash(raw: string): AggregateIncomingGuestInvite | null {
  if (typeof raw !== 'string') return null
  const trimmed = raw.trim()
  if (!trimmed || trimmed.length > 8192) return null

  let token = ''
  // Extract `invite=` parameter from hash fragment, query string, or full URL
  const inviteParamMatch = trimmed.match(/(?:[?#&]|^)invite=([A-Za-z0-9_-]+)/)
  if (inviteParamMatch?.[1]) {
    token = inviteParamMatch[1]
  } else if (/^[A-Za-z0-9_-]{24,}$/.test(trimmed)) {
    token = trimmed
  } else {
    return null
  }

  const decodedJson = base64UrlDecodeUtf8(token)
  if (!decodedJson) return null

  try {
    const parsed = JSON.parse(decodedJson) as unknown
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null
    const r = parsed as Record<string, unknown>
    if (r.v !== 1) return null
    if (typeof r.h !== 'string' || !isHex64(r.h)) return null
    if (typeof r.s !== 'string' || !isHex64(r.s)) return null
    if (typeof r.i !== 'string' || !r.i.trim() || r.i.trim().length > 64) return null
    if (typeof r.e !== 'number' || !Number.isFinite(r.e) || r.e <= 0) return null

    const hostPubkey = r.h.trim().toLowerCase()
    const inviteSecret = r.s.trim().toLowerCase()
    const inviteId = r.i.trim().slice(0, 64)
    const hostName =
      typeof r.n === 'string' && r.n.trim() ? r.n.trim().slice(0, 64) : 'Remote Device'
    const expiresAt = Math.trunc(r.e)
    const viewOnly = r.vo === 1 || r.vo === true
    const cleanRelays = Array.isArray(r.r) ? sanitizeRelayList(r.r) : []

    return {
      v: 1,
      hostPubkey,
      inviteId,
      inviteSecret,
      hostName,
      expiresAt,
      viewOnly,
      relays: cleanRelays.length > 0 ? cleanRelays : [...AGGREGATE_DEFAULT_RELAYS],
    }
  } catch {
    return null
  }
}

export function getQualityParams(preset: AggregateQualityPreset): {
  maxFps: number
  maxBitrateKbps: number
} {
  switch (preset) {
    case 'crisp':
      return { maxFps: 30, maxBitrateKbps: 6000 }
    case 'balanced':
      return { maxFps: 30, maxBitrateKbps: 2800 }
    case 'low':
      return { maxFps: 15, maxBitrateKbps: 900 }
    case 'auto':
    default:
      return { maxFps: 30, maxBitrateKbps: 3500 }
  }
}

export function extractSdpDtlsFingerprints(sdp: string): string[] {
  const out: string[] = []
  if (typeof sdp !== 'string' || !sdp) return out
  SDP_SHA256_FINGERPRINT_REGEX.lastIndex = 0
  let match: RegExpExecArray | null
  while ((match = SDP_SHA256_FINGERPRINT_REGEX.exec(sdp)) !== null) {
    if (match[1]) out.push(match[1].toUpperCase())
  }
  return Array.from(new Set(out))
}

function toArrayBuffer(bytes: Uint8Array): ArrayBuffer {
  const copy = new Uint8Array(bytes.byteLength)
  copy.set(bytes)
  return copy.buffer
}

/**
 * Computes the exact 32-byte NIP-44 v2 conversation key:
 * `HKDF-Extract(salt="nip44-v2", ikm=secp256k1_ecdh_x(sk, pk))`
 */
export function computeNip44ConversationKey(
  secretKey: Uint8Array,
  peerPubkeyHex: string
): Uint8Array {
  return nip44.v2.utils.getConversationKey(secretKey, peerPubkeyHex.trim().toLowerCase())
}

/**
 * Derives the per-session AES-256-GCM DataChannel CryptoKey matching Rust byte-for-byte:
 * `HKDF-SHA256(ikm = conversation_key, salt = UTF8("agnostr-aggregate-e2ee-v1:" + sessionId), info = UTF8(clientNonce + ":" + hostNonce), len = 32)`
 */
export async function deriveAggregateSessionKey(params: {
  conversationKey: Uint8Array
  sessionId: string
  clientNonce: string
  hostNonce: string
}): Promise<CryptoKey> {
  if (params.conversationKey.byteLength !== 32) {
    throw new Error('Invalid NIP-44 conversation key length')
  }
  const ikmKey = await crypto.subtle.importKey(
    'raw',
    toArrayBuffer(params.conversationKey),
    'HKDF',
    false,
    ['deriveKey']
  )
  const salt = textEncoder.encode(`agnostr-aggregate-e2ee-v1:${params.sessionId}`)
  const info = textEncoder.encode(`${params.clientNonce}:${params.hostNonce}`)
  return await crypto.subtle.deriveKey(
    {
      name: 'HKDF',
      hash: 'SHA-256',
      salt: toArrayBuffer(salt),
      info: toArrayBuffer(info),
    },
    ikmKey,
    { name: 'AES-GCM', length: 256 },
    false,
    ['encrypt', 'decrypt']
  )
}

/**
 * Encrypts a DataChannel control/pointer JSON message into the exact binary packet format:
 * - Byte `0`: direction (`0x01` Owner->Host, `0x02` Host->Owner)
 * - Bytes `1..9`: 64-bit big-endian monotonic `seq`
 * - Bytes `9..12`: `0x00, 0x00, 0x00` (12-byte GCM IV = bytes `0..12`)
 * - Bytes `12..`: `AES-256-GCM(aesKey, iv, UTF8(json), aad = UTF8(sessionId))`
 */
export async function encryptAggregatePacket(params: {
  aesKey: CryptoKey
  sessionId: string
  direction: typeof AGGREGATE_DIR_OWNER_TO_HOST | typeof AGGREGATE_DIR_HOST_TO_OWNER
  seq: bigint
  message: AggregateControlMessage
}): Promise<Uint8Array> {
  if (params.seq <= 0n) {
    throw new Error('Packet sequence number must be positive')
  }
  const iv = new Uint8Array(12)
  const view = new DataView(iv.buffer)
  iv[0] = params.direction
  view.setBigUint64(1, params.seq, false)
  iv[9] = 0
  iv[10] = 0
  iv[11] = 0

  const plaintext = textEncoder.encode(JSON.stringify(params.message))
  const aad = textEncoder.encode(params.sessionId)

  const ciphertextBuf = await crypto.subtle.encrypt(
    {
      name: 'AES-GCM',
      iv: toArrayBuffer(iv),
      additionalData: toArrayBuffer(aad),
      tagLength: 128,
    },
    params.aesKey,
    toArrayBuffer(plaintext)
  )

  const ciphertext = new Uint8Array(ciphertextBuf)
  const packet = new Uint8Array(12 + ciphertext.byteLength)
  packet.set(iv, 0)
  packet.set(ciphertext, 12)
  return packet
}

export interface DecryptedAggregatePacket {
  direction: number
  seq: bigint
  message: AggregateControlMessage
}

/**
 * Decrypts and validates a binary DataChannel packet from the remote peer.
 */
export async function decryptAggregatePacket(params: {
  aesKey: CryptoKey
  sessionId: string
  expectedDirection: typeof AGGREGATE_DIR_OWNER_TO_HOST | typeof AGGREGATE_DIR_HOST_TO_OWNER
  packet: Uint8Array
}): Promise<DecryptedAggregatePacket> {
  const { packet } = params
  if (packet.byteLength < 28) {
    throw new Error('Encrypted packet too short')
  }
  const direction = packet[0]
  if (direction !== params.expectedDirection) {
    throw new Error('Unexpected packet direction')
  }
  if (packet[9] !== 0 || packet[10] !== 0 || packet[11] !== 0) {
    throw new Error('Invalid packet IV trailer')
  }

  const iv = packet.subarray(0, 12)
  const seq = new DataView(packet.buffer, packet.byteOffset, 12).getBigUint64(1, false)
  if (seq <= 0n) {
    throw new Error('Invalid packet sequence number')
  }
  const ciphertext = packet.subarray(12)
  const aad = textEncoder.encode(params.sessionId)

  const plaintextBuf = await crypto.subtle.decrypt(
    {
      name: 'AES-GCM',
      iv: toArrayBuffer(iv),
      additionalData: toArrayBuffer(aad),
      tagLength: 128,
    },
    params.aesKey,
    toArrayBuffer(ciphertext)
  )

  const rawJson = textDecoder.decode(plaintextBuf)
  const parsed = JSON.parse(rawJson) as unknown
  const validated = parseControlMessage(parsed)
  if (!validated) {
    throw new Error('Malformed decrypted control message')
  }
  return { direction, seq, message: validated }
}

/**
 * Sliding 64-packet replay window tracker for incoming E2EE DataChannel packets.
 * In strict ordered mode (`ordered = true`), enforces strictly increasing `seq > highestSeq`.
 */
export class PacketReplayGuard {
  private highestSeq = 0n
  private windowMask = 0n
  private readonly ordered: boolean

  constructor(ordered: boolean) {
    this.ordered = ordered
  }

  accept(seq: bigint): boolean {
    if (seq <= 0n) return false
    if (this.ordered) {
      if (seq <= this.highestSeq) return false
      this.highestSeq = seq
      return true
    }
    if (seq > this.highestSeq) {
      const shift = seq - this.highestSeq
      if (shift >= 64n) {
        this.windowMask = 1n
      } else {
        this.windowMask = ((this.windowMask << shift) | 1n) & ((1n << 64n) - 1n)
      }
      this.highestSeq = seq
      return true
    }
    const delta = this.highestSeq - seq
    if (delta >= 64n) return false
    const bit = 1n << delta
    if ((this.windowMask & bit) !== 0n) return false
    this.windowMask |= bit
    return true
  }
}

async function encryptNip44WithMaterial(
  material: SigningKeyMaterial,
  peerPubkeyHex: string,
  plaintext: string
): Promise<string> {
  const peerPk = peerPubkeyHex.trim().toLowerCase()
  if (material.mode === 'extension') {
    if (!window.nostr?.nip44?.encrypt) {
      throw new Error('NIP-07 extension does not support NIP-44 encryption')
    }
    return await window.nostr.nip44.encrypt(peerPk, plaintext)
  }
  if (!material.secretKey) {
    throw new Error('Local master key is required for NIP-44 encryption')
  }
  const convKey = nip44.v2.utils.getConversationKey(material.secretKey, peerPk)
  return nip44.v2.encrypt(plaintext, convKey)
}

async function decryptNip44WithMaterial(
  material: SigningKeyMaterial,
  peerPubkeyHex: string,
  ciphertext: string
): Promise<string | null> {
  const peerPk = peerPubkeyHex.trim().toLowerCase()
  try {
    if (material.mode === 'extension') {
      if (!window.nostr?.nip44?.decrypt) return null
      return await window.nostr.nip44.decrypt(peerPk, ciphertext)
    }
    if (!material.secretKey) return null
    const convKey = nip44.v2.utils.getConversationKey(material.secretKey, peerPk)
    return nip44.v2.decrypt(ciphertext, convKey)
  } catch {
    return null
  }
}

function clampEvenDimension(value: number, min: number, max: number): number {
  const clamped = Math.max(min, Math.min(max, Math.trunc(value)))
  return clamped % 2 === 0 ? clamped : clamped - 1
}

export function sanitizeVirtualDisplaySpec(raw: unknown): AggregateVirtualDisplaySpec | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
  const r = raw as Record<string, unknown>
  if (
    typeof r.width !== 'number' ||
    !Number.isFinite(r.width) ||
    typeof r.height !== 'number' ||
    !Number.isFinite(r.height)
  ) {
    return null
  }
  const width = clampEvenDimension(r.width, 640, 3840)
  const height = clampEvenDimension(r.height, 480, 2160)
  const name =
    typeof r.name === 'string' && r.name.trim() ? r.name.trim().slice(0, 40) : undefined
  const hiDpi = typeof r.hiDpi === 'boolean' ? r.hiDpi : undefined
  return {
    width,
    height,
    ...(name ? { name } : {}),
    ...(hiDpi !== undefined ? { hiDpi } : {}),
  }
}

function sanitizeDisplayInfo(raw: unknown, fallbackIndex: number): AggregateDisplayInfo | null {
  if (!raw || typeof raw !== 'object') return null
  const r = raw as Record<string, unknown>
  const id = typeof r.id === 'number' && Number.isFinite(r.id) ? Math.trunc(r.id) : fallbackIndex
  const width =
    typeof r.width === 'number' && Number.isFinite(r.width) && r.width > 0
      ? Math.min(16384, Math.trunc(r.width))
      : 1920
  const height =
    typeof r.height === 'number' && Number.isFinite(r.height) && r.height > 0
      ? Math.min(16384, Math.trunc(r.height))
      : 1080
  const name =
    typeof r.name === 'string' && r.name.trim()
      ? r.name.trim().slice(0, 64)
      : `Display ${fallbackIndex + 1}`
  const isPrimary = Boolean(r.isPrimary)
  const isVirtual = r.isVirtual === true
  return {
    id,
    name,
    width,
    height,
    isPrimary,
    ...(isVirtual ? { isVirtual: true } : {}),
  }
}

function sanitizeDisplays(raw: unknown): AggregateDisplayInfo[] {
  if (!Array.isArray(raw)) return []
  const out: AggregateDisplayInfo[] = []
  for (let i = 0; i < raw.length && out.length < 16; i += 1) {
    const item = sanitizeDisplayInfo(raw[i], i)
    if (item) out.push(item)
  }
  return out
}

function sanitizeOs(raw: unknown): AggregateOs {
  if (raw === 'macos' || raw === 'linux' || raw === 'windows' || raw === 'android') return raw
  return 'unknown'
}

function parseControlMessage(raw: unknown): AggregateControlMessage | null {
  if (!raw || typeof raw !== 'object') return null
  const r = raw as Record<string, unknown>
  const t = r.t
  if (typeof t !== 'string') return null

  switch (t) {
    case 'mm':
      if (typeof r.x !== 'number' || typeof r.y !== 'number') return null
      return { t: 'mm', x: clamp01(r.x), y: clamp01(r.y) }
    case 'md':
    case 'mu':
      if (
        (r.b !== 0 && r.b !== 1 && r.b !== 2) ||
        typeof r.x !== 'number' ||
        typeof r.y !== 'number'
      ) {
        return null
      }
      return { t, b: r.b, x: clamp01(r.x), y: clamp01(r.y) }
    case 'mw':
      if (typeof r.dx !== 'number' || typeof r.dy !== 'number') return null
      return {
        t: 'mw',
        dx: clampNumber(r.dx, -2000, 2000),
        dy: clampNumber(r.dy, -2000, 2000),
      }
    case 'kd':
    case 'ku':
      if (typeof r.code !== 'string' || typeof r.key !== 'string') return null
      return {
        t,
        code: r.code.slice(0, 48),
        key: r.key.slice(0, 48),
        ...(r.shift ? { shift: true } : {}),
        ...(r.ctrl ? { ctrl: true } : {}),
        ...(r.alt ? { alt: true } : {}),
        ...(r.meta ? { meta: true } : {}),
      }
    case 'txt':
      if (typeof r.text !== 'string') return null
      return { t: 'txt', text: r.text.slice(0, AGGREGATE_MAX_TEXT_INPUT_LEN) }
    case 'combo':
      if (
        r.name !== 'ctrl-alt-del' &&
        r.name !== 'cmd-space' &&
        r.name !== 'alt-tab' &&
        r.name !== 'ctrl-c' &&
        r.name !== 'ctrl-v' &&
        r.name !== 'esc' &&
        r.name !== 'android-back' &&
        r.name !== 'android-home' &&
        r.name !== 'android-recents'
      ) {
        return null
      }
      return { t: 'combo', name: r.name }
    case 'cb':
      if (typeof r.text !== 'string') return null
      return { t: 'cb', text: r.text.slice(0, AGGREGATE_MAX_CLIPBOARD_LEN) }
    case 'ds':
      if (typeof r.index !== 'number' || !Number.isFinite(r.index)) return null
      return { t: 'ds', index: Math.max(0, Math.min(15, Math.trunc(r.index))) }
    case 'displays': {
      if (!Array.isArray(r.displays)) return null
      const displays = sanitizeDisplays(r.displays)
      const activeIndex =
        typeof r.activeIndex === 'number' && Number.isFinite(r.activeIndex)
          ? Math.max(0, Math.min(15, Math.trunc(r.activeIndex)))
          : 0
      return { t: 'displays', displays, activeIndex }
    }
    case 'vdisp-create': {
      const spec = sanitizeVirtualDisplaySpec(r)
      if (!spec) return null
      return { t: 'vdisp-create', ...spec }
    }
    case 'vdisp-remove': {
      const index =
        typeof r.index === 'number' && Number.isFinite(r.index)
          ? Math.max(0, Math.min(15, Math.trunc(r.index)))
          : undefined
      return { t: 'vdisp-remove', ...(index !== undefined ? { index } : {}) }
    }
    case 'vdisp-error': {
      if (typeof r.message !== 'string' || !r.message.trim()) return null
      return { t: 'vdisp-error', message: r.message.trim().slice(0, 240) }
    }
    case 'cursor': {
      if (typeof r.x !== 'number' || typeof r.y !== 'number') return null
      return {
        t: 'cursor',
        x: clamp01(r.x),
        y: clamp01(r.y),
        visible: Boolean(r.visible),
      }
    }
    case 'q':
      if (typeof r.fps !== 'number' || typeof r.bitrateKbps !== 'number') return null
      return {
        t: 'q',
        fps: Math.max(5, Math.min(60, Math.trunc(r.fps))),
        bitrateKbps: Math.max(250, Math.min(20_000, Math.trunc(r.bitrateKbps))),
      }
    case 'ping':
    case 'pong':
      if (typeof r.ts !== 'number' || !Number.isFinite(r.ts)) return null
      return { t, ts: r.ts }
    case 'frame':
      if (
        typeof r.w !== 'number' ||
        typeof r.h !== 'number' ||
        r.mime !== 'image/jpeg' ||
        typeof r.b64 !== 'string' ||
        typeof r.ts !== 'number'
      ) {
        return null
      }
      if (r.b64.length === 0 || r.b64.length > 4_000_000) return null
      return {
        t: 'frame',
        w: Math.max(1, Math.min(16384, Math.trunc(r.w))),
        h: Math.max(1, Math.min(16384, Math.trunc(r.h))),
        mime: 'image/jpeg',
        b64: r.b64,
        ts: r.ts,
      }
    default:
      return null
  }
}

export function clamp01(value: number): number {
  if (!Number.isFinite(value)) return 0
  if (value < 0) return 0
  if (value > 1) return 1
  return Math.round(value * 10000) / 10000
}

function clampNumber(value: number, min: number, max: number): number {
  if (!Number.isFinite(value)) return 0
  return Math.max(min, Math.min(max, value))
}

function parseSignalPayload(raw: unknown): AggregateSignalPayload | null {
  if (!raw || typeof raw !== 'object') return null
  const r = raw as Record<string, unknown>
  if (r.v !== 1 || typeof r.type !== 'string') return null
  const ts = typeof r.ts === 'number' && Number.isFinite(r.ts) ? r.ts : Date.now()

  switch (r.type) {
    case 'presence': {
      const os =
        r.os === 'macos' || r.os === 'linux' || r.os === 'windows' || r.os === 'android'
          ? r.os
          : null
      if (!os) return null
      const deviceId =
        typeof r.deviceId === 'string' && r.deviceId.trim()
          ? r.deviceId.trim().slice(0, 96)
          : ''
      if (!deviceId) return null
      const name =
        typeof r.name === 'string' && r.name.trim() ? r.name.trim().slice(0, 64) : 'Computer'
      const arch = typeof r.arch === 'string' ? r.arch.trim().slice(0, 32) : 'unknown'
      const version = typeof r.version === 'string' ? r.version.trim().slice(0, 32) : '0.1.0'
      const displays = sanitizeDisplays(r.displays)
      const capabilities = Array.isArray(r.capabilities)
        ? r.capabilities
            .filter((c): c is string => typeof c === 'string' && c.trim().length > 0)
            .map((c) => c.trim().slice(0, 32))
            .slice(0, 16)
        : ['video', 'input']
      const pairProof =
        typeof r.pairProof === 'string' && isHex64(r.pairProof)
          ? r.pairProof.trim().toLowerCase()
          : undefined
      return {
        v: 1,
        type: 'presence',
        deviceId,
        name,
        os,
        arch,
        version,
        displays,
        capabilities,
        busy: Boolean(r.busy),
        ...(pairProof ? { pairProof } : {}),
        ts,
      }
    }
    case 'ssh-access':
      return parseSshAccess(r)
    case 'ping-hosts':
      return { v: 1, type: 'ping-hosts', ts }
    case 'cloud-offer':
    case 'cloud-answer':
    case 'pickup-offer': {
      const { sessionId, sdp, token } = r
      if (
        typeof sessionId !== 'string' || !/^[a-f0-9]{32}$/.test(sessionId) ||
        typeof sdp !== 'string' || !sdp || sdp.length > 32768 ||
        extractSdpDtlsFingerprints(sdp).length === 0
      ) return null
      if (r.type === 'pickup-offer') {
        if (typeof token !== 'string' || !/^[a-f0-9]{64}$/.test(token)) return null
        return { v: 1, type: r.type, sessionId, sdp, token, ts }
      }
      return { v: 1, type: r.type, sessionId, sdp, ts }
    }
    case 'connect-offer': {
      if (
        typeof r.sessionId !== 'string' ||
        typeof r.sdp !== 'string' ||
        typeof r.clientNonce !== 'string'
      ) {
        return null
      }
      const inviteId =
        typeof r.inviteId === 'string' && r.inviteId.trim()
          ? r.inviteId.trim().slice(0, 64)
          : undefined
      const inviteSecret =
        typeof r.inviteSecret === 'string' && isHex64(r.inviteSecret)
          ? r.inviteSecret.trim().toLowerCase()
          : undefined
      const createVirtualDisplay = r.createVirtualDisplay
        ? sanitizeVirtualDisplaySpec(r.createVirtualDisplay) ?? undefined
        : undefined
      return {
        v: 1,
        type: 'connect-offer',
        sessionId: r.sessionId.trim().slice(0, 96),
        sdp: r.sdp,
        clientNonce: r.clientNonce.trim().slice(0, 128),
        displayIndex:
          typeof r.displayIndex === 'number' && Number.isFinite(r.displayIndex)
            ? Math.max(0, Math.trunc(r.displayIndex))
            : 0,
        maxFps:
          typeof r.maxFps === 'number' && Number.isFinite(r.maxFps)
            ? Math.max(5, Math.min(60, Math.trunc(r.maxFps)))
            : 30,
        maxBitrateKbps:
          typeof r.maxBitrateKbps === 'number' && Number.isFinite(r.maxBitrateKbps)
            ? Math.max(250, Math.min(20_000, Math.trunc(r.maxBitrateKbps)))
            : 3500,
        ...(inviteId ? { inviteId } : {}),
        ...(inviteSecret ? { inviteSecret } : {}),
        ...(createVirtualDisplay ? { createVirtualDisplay } : {}),
        ts,
      }
    }
    case 'connect-answer': {
      if (
        typeof r.sessionId !== 'string' ||
        typeof r.sdp !== 'string' ||
        typeof r.hostNonce !== 'string'
      ) {
        return null
      }
      const activeDisplay =
        sanitizeDisplayInfo(r.activeDisplay, 0) ?? {
          id: 0,
          name: 'Primary Display',
          width: 1920,
          height: 1080,
          isPrimary: true,
        }
      const displays = Array.isArray(r.displays) ? sanitizeDisplays(r.displays) : undefined
      const codec =
        r.codec === 'h264' || r.codec === 'vp8' || r.codec === 'jpeg-dc' ? r.codec : 'h264'
      return {
        v: 1,
        type: 'connect-answer',
        sessionId: r.sessionId.trim().slice(0, 96),
        sdp: r.sdp,
        hostNonce: r.hostNonce.trim().slice(0, 128),
        activeDisplay,
        ...(displays && displays.length > 0 ? { displays } : {}),
        codec,
        ts,
      }
    }
    case 'ice': {
      if (typeof r.sessionId !== 'string' || !Array.isArray(r.candidates)) return null
      const candidates: AggregateIceCandidatePayload[] = []
      for (const item of r.candidates.slice(0, 64)) {
        if (!item || typeof item !== 'object') continue
        const c = item as Record<string, unknown>
        if (typeof c.candidate !== 'string') continue
        candidates.push({
          candidate: c.candidate,
          ...(typeof c.sdpMid === 'string' ? { sdpMid: c.sdpMid } : {}),
          ...(typeof c.sdpMLineIndex === 'number' && Number.isFinite(c.sdpMLineIndex)
            ? { sdpMLineIndex: Math.trunc(c.sdpMLineIndex) }
            : {}),
        })
      }
      return {
        v: 1,
        type: 'ice',
        sessionId: r.sessionId.trim().slice(0, 96),
        candidates,
        ts,
      }
    }
    case 'disconnect': {
      if (typeof r.sessionId !== 'string') return null
      return {
        v: 1,
        type: 'disconnect',
        sessionId: r.sessionId.trim().slice(0, 96),
        ...(typeof r.reason === 'string' ? { reason: r.reason.trim().slice(0, 160) } : {}),
        ts,
      }
    }
    case 'update-host': {
      if (typeof r.requestId !== 'string' || typeof r.targetVersion !== 'string') return null
      const requestId = r.requestId.trim().slice(0, 96)
      const targetVersion = r.targetVersion.trim().slice(0, 32)
      if (!requestId || !targetVersion) return null
      return {
        v: 1,
        type: 'update-host',
        requestId,
        targetVersion,
        ts,
      }
    }
    case 'update-status': {
      if (
        typeof r.requestId !== 'string' ||
        typeof r.phase !== 'string' ||
        typeof r.currentVersion !== 'string'
      ) {
        return null
      }
      const requestId = r.requestId.trim().slice(0, 96)
      const currentVersion = r.currentVersion.trim().slice(0, 32)
      if (!requestId || !currentVersion) return null
      const phase = parseWireUpdatePhase(r.phase)
      if (!phase) return null
      const targetVersion =
        typeof r.targetVersion === 'string' && r.targetVersion.trim()
          ? r.targetVersion.trim().slice(0, 32)
          : undefined
      const message =
        typeof r.message === 'string' && r.message.trim()
          ? r.message.trim().slice(0, 240)
          : undefined
      return {
        v: 1,
        type: 'update-status',
        requestId,
        phase,
        currentVersion,
        ...(targetVersion ? { targetVersion } : {}),
        ...(message ? { message } : {}),
        ts,
      }
    }
    case 'create-guest-invite': {
      if (
        typeof r.inviteId !== 'string' ||
        typeof r.secretHash !== 'string' ||
        typeof r.expiresAt !== 'number' ||
        !Number.isFinite(r.expiresAt)
      ) {
        return null
      }
      const inviteId = r.inviteId.trim().slice(0, 64)
      if (!inviteId || !isHex64(r.secretHash)) return null
      const secretHash = r.secretHash.trim().toLowerCase()
      const label =
        typeof r.label === 'string' && r.label.trim() ? r.label.trim().slice(0, 64) : undefined
      return {
        v: 1,
        type: 'create-guest-invite',
        inviteId,
        secretHash,
        expiresAt: Math.trunc(r.expiresAt),
        ...(typeof r.viewOnly === 'boolean' ? { viewOnly: r.viewOnly } : {}),
        ...(label ? { label } : {}),
        ts,
      }
    }
    case 'guest-invite-ack': {
      if (
        typeof r.inviteId !== 'string' ||
        typeof r.ok !== 'boolean' ||
        typeof r.expiresAt !== 'number' ||
        !Number.isFinite(r.expiresAt)
      ) {
        return null
      }
      const inviteId = r.inviteId.trim().slice(0, 64)
      if (!inviteId) return null
      const error =
        typeof r.error === 'string' && r.error.trim() ? r.error.trim().slice(0, 240) : undefined
      return {
        v: 1,
        type: 'guest-invite-ack',
        inviteId,
        ok: r.ok,
        expiresAt: Math.trunc(r.expiresAt),
        ...(error ? { error } : {}),
        ts,
      }
    }
    case 'revoke-guest-invite': {
      if (typeof r.inviteId !== 'string') return null
      const inviteId = r.inviteId.trim().slice(0, 64)
      if (!inviteId) return null
      return {
        v: 1,
        type: 'revoke-guest-invite',
        inviteId,
        ts,
      }
    }
    case 'guest-invite-status': {
      if (typeof r.inviteId !== 'string' || typeof r.status !== 'string') return null
      const inviteId = r.inviteId.trim().slice(0, 64)
      if (!inviteId) return null
      if (r.status !== 'claimed' && r.status !== 'ended' && r.status !== 'revoked') return null
      const sessionId =
        typeof r.sessionId === 'string' && r.sessionId.trim()
          ? r.sessionId.trim().slice(0, 96)
          : undefined
      const guestPubkey =
        typeof r.guestPubkey === 'string' && isHex64(r.guestPubkey)
          ? r.guestPubkey.trim().toLowerCase()
          : undefined
      return {
        v: 1,
        type: 'guest-invite-status',
        inviteId,
        status: r.status,
        ...(sessionId ? { sessionId } : {}),
        ...(guestPubkey ? { guestPubkey } : {}),
        ts,
      }
    }
    default:
      return null
  }
}

function parseWireUpdatePhase(raw: string): AggregateWireUpdatePhase | null {
  switch (raw) {
    case 'checking':
    case 'downloading':
    case 'building':
    case 'installing':
    case 'restarting':
    case 'up-to-date':
    case 'error':
      return raw
    default:
      return null
  }
}

interface ParsedSemver {
  major: number
  minor: number
  patch: number
  prerelease: string
}

function parseSemver(raw: string | undefined | null): ParsedSemver | null {
  if (typeof raw !== 'string') return null
  const clean = raw.trim().replace(/^v/i, '').split('+')[0] ?? ''
  if (!clean) return null
  const dashIdx = clean.indexOf('-')
  const core = dashIdx >= 0 ? clean.slice(0, dashIdx) : clean
  const prerelease = dashIdx >= 0 ? clean.slice(dashIdx + 1) : ''
  const parts = core.split('.')
  if (parts.length < 2 || parts.length > 3) return null
  const major = Number.parseInt(parts[0] ?? '', 10)
  const minor = Number.parseInt(parts[1] ?? '', 10)
  const patch = parts.length === 3 ? Number.parseInt(parts[2] ?? '', 10) : 0
  if (
    !/^\d+$/.test(parts[0] ?? '') ||
    !/^\d+$/.test(parts[1] ?? '') ||
    (parts.length === 3 && !/^\d+$/.test(parts[2] ?? '')) ||
    !Number.isFinite(major) ||
    !Number.isFinite(minor) ||
    !Number.isFinite(patch)
  ) {
    return null
  }
  return { major, minor, patch, prerelease }
}

/**
 * Compares two semver strings (`a` vs `b`). Returns `< 0` if `a < b`, `0` if equal, `> 0` if `a > b`.
 */
export function compareSemver(a: string, b: string): number {
  const pa = parseSemver(a)
  const pb = parseSemver(b)
  if (!pa && !pb) return 0
  if (!pa) return -1
  if (!pb) return 1
  if (pa.major !== pb.major) return pa.major - pb.major
  if (pa.minor !== pb.minor) return pa.minor - pb.minor
  if (pa.patch !== pb.patch) return pa.patch - pb.patch
  if (pa.prerelease === pb.prerelease) return 0
  if (!pa.prerelease) return 1
  if (!pb.prerelease) return -1
  return pa.prerelease.localeCompare(pb.prerelease)
}

/**
 * Returns `true` when `latest` is a strictly newer valid semver than `current`.
 */
export function isNewerHostVersion(current: string | undefined, latest: string): boolean {
  if (!parseSemver(current) || !parseSemver(latest)) return false
  return compareSemver(current as string, latest) < 0
}

export async function buildAggregateSignalTemplate(params: {
  targetPubkey: string
  payload: AggregateSignalPayload
  senderMaterial: SigningKeyMaterial
  deviceId?: string
}): Promise<EventTemplate> {
  const targetPk = params.targetPubkey.trim().toLowerCase()
  if (!isHex64(targetPk)) {
    throw new Error('Invalid target pubkey for Aggregate signal')
  }
  const encrypted = await encryptNip44WithMaterial(
    params.senderMaterial,
    targetPk,
    JSON.stringify(params.payload)
  )
  const tags: string[][] = [
    ['p', targetPk],
    ['t', AGGREGATE_SIGNAL_TAG],
  ]
  if (params.deviceId?.trim()) {
    tags.push(['d', params.deviceId.trim().slice(0, 96)])
  }
  return {
    kind: KIND_AGGREGATE_SIGNAL,
    created_at: Math.floor(Date.now() / 1000),
    tags,
    content: encrypted,
  }
}

export async function parseAggregateSignalEvent(
  event: NostrEvent,
  recipientMaterial: SigningKeyMaterial,
  opts?: { maxAgeSec?: number }
): Promise<ParsedAggregateSignal | null> {
  if (!event || event.kind !== KIND_AGGREGATE_SIGNAL || !isHex64(event.pubkey)) {
    return null
  }
  if (
    !verifyEvent({
      id: event.id,
      pubkey: event.pubkey,
      created_at: event.created_at,
      kind: event.kind,
      tags: event.tags,
      content: event.content,
      sig: event.sig,
    })
  ) {
    return null
  }

  const recipientPk = recipientMaterial.pubkey.trim().toLowerCase()
  const hasTag = event.tags.some((t) => t[0] === 't' && t[1] === AGGREGATE_SIGNAL_TAG)
  const addressedToMe = event.tags.some(
    (t) => t[0] === 'p' && typeof t[1] === 'string' && t[1].toLowerCase() === recipientPk
  )
  if (!hasTag || !addressedToMe) {
    return null
  }

  const maxAgeSec = opts?.maxAgeSec ?? AGGREGATE_SIGNAL_MAX_AGE_SEC
  const nowSec = Math.floor(Date.now() / 1000)
  if (Math.abs(nowSec - event.created_at) > maxAgeSec) {
    return null
  }

  const senderPk = event.pubkey.toLowerCase()
  const decrypted = await decryptNip44WithMaterial(recipientMaterial, senderPk, event.content)
  if (!decrypted) return null

  try {
    const parsedJson = JSON.parse(decrypted) as unknown
    const payload = parseSignalPayload(parsedJson)
    if (!payload) return null
    return {
      senderPubkey: senderPk,
      payload,
      createdAt: event.created_at,
    }
  } catch {
    return null
  }
}

/* --------------------------------------------------------------------------
   NIP-78 (kind: 30078) Encrypted Authorized Host Fleet & Settings CRDT Sync
   -------------------------------------------------------------------------- */

function isValidQualityPreset(raw: unknown): raw is AggregateQualityPreset {
  return raw === 'auto' || raw === 'crisp' || raw === 'balanced' || raw === 'low'
}

function isValidScaleMode(raw: unknown): raw is AggregateScaleMode {
  return raw === 'fit' || raw === 'actual'
}

function isValidTouchMode(raw: unknown): raw is AggregateTouchMode {
  return raw === 'trackpad' || raw === 'direct'
}

function sanitizeTimestamp(raw: unknown): number {
  return typeof raw === 'number' && Number.isFinite(raw) && raw > 0 ? Math.trunc(raw) : 0
}

export function createDefaultAggregateSettings(): AggregateSyncedSettings {
  return {
    defaultQuality: 'auto',
    scaleMode: 'fit',
    mobileTouchMode: 'trackpad',
    desktopTouchMode: 'direct',
    touchBarCollapsed: false,
    preferredDisplayByHost: {},
    preferredQualityByHost: {},
    fieldUpdatedAt: {
      defaultQuality: 0,
      scaleMode: 0,
      mobileTouchMode: 0,
      desktopTouchMode: 0,
      touchBarCollapsed: 0,
    },
    preferredDisplayUpdatedAt: {},
    preferredQualityUpdatedAt: {},
    updatedAt: 0,
  }
}

export function sanitizeRemovedHosts(raw: unknown): Record<string, number> {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {}
  const entries: Array<[string, number]> = []
  for (const [key, val] of Object.entries(raw as Record<string, unknown>)) {
    if (!isHex64(key)) continue
    const ts = sanitizeTimestamp(val)
    if (ts <= 0) continue
    entries.push([key.trim().toLowerCase(), ts])
  }
  entries.sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
  const out: Record<string, number> = {}
  for (const [pk, ts] of entries.slice(0, MAX_AGGREGATE_REMOVED_TOMBSTONES)) {
    out[pk] = ts
  }
  return out
}

export function sanitizeAggregateSettings(
  raw: unknown,
  fallbackUpdatedAt = 0
): AggregateSyncedSettings {
  const defaults = createDefaultAggregateSettings()
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return defaults
  }
  const r = raw as Record<string, unknown>
  const fb = sanitizeTimestamp(fallbackUpdatedAt)
  const rawFieldTs =
    r.fieldUpdatedAt && typeof r.fieldUpdatedAt === 'object' && !Array.isArray(r.fieldUpdatedAt)
      ? (r.fieldUpdatedAt as Record<string, unknown>)
      : {}

  const defaultQuality: AggregateQualityPreset = isValidQualityPreset(r.defaultQuality)
    ? r.defaultQuality
    : defaults.defaultQuality
  const scaleMode: AggregateScaleMode = isValidScaleMode(r.scaleMode)
    ? r.scaleMode
    : defaults.scaleMode
  const mobileTouchMode: AggregateTouchMode = isValidTouchMode(r.mobileTouchMode)
    ? r.mobileTouchMode
    : defaults.mobileTouchMode
  const desktopTouchMode: AggregateTouchMode = isValidTouchMode(r.desktopTouchMode)
    ? r.desktopTouchMode
    : defaults.desktopTouchMode
  const touchBarCollapsed: boolean =
    typeof r.touchBarCollapsed === 'boolean' ? r.touchBarCollapsed : defaults.touchBarCollapsed

  const fieldUpdatedAt = {
    defaultQuality:
      sanitizeTimestamp(rawFieldTs.defaultQuality) ||
      (defaultQuality !== defaults.defaultQuality ? fb : 0),
    scaleMode:
      sanitizeTimestamp(rawFieldTs.scaleMode) || (scaleMode !== defaults.scaleMode ? fb : 0),
    mobileTouchMode:
      sanitizeTimestamp(rawFieldTs.mobileTouchMode) ||
      (mobileTouchMode !== defaults.mobileTouchMode ? fb : 0),
    desktopTouchMode:
      sanitizeTimestamp(rawFieldTs.desktopTouchMode) ||
      (desktopTouchMode !== defaults.desktopTouchMode ? fb : 0),
    touchBarCollapsed:
      sanitizeTimestamp(rawFieldTs.touchBarCollapsed) ||
      (touchBarCollapsed !== defaults.touchBarCollapsed ? fb : 0),
  }

  const preferredDisplayByHost: Record<string, number> = {}
  const preferredDisplayUpdatedAt: Record<string, number> = {}
  const rawDispTs =
    r.preferredDisplayUpdatedAt &&
    typeof r.preferredDisplayUpdatedAt === 'object' &&
    !Array.isArray(r.preferredDisplayUpdatedAt)
      ? (r.preferredDisplayUpdatedAt as Record<string, unknown>)
      : {}
  if (
    r.preferredDisplayByHost &&
    typeof r.preferredDisplayByHost === 'object' &&
    !Array.isArray(r.preferredDisplayByHost)
  ) {
    let count = 0
    for (const [key, val] of Object.entries(r.preferredDisplayByHost as Record<string, unknown>)) {
      if (count >= 64 || !isHex64(key)) continue
      if (typeof val !== 'number' || !Number.isFinite(val)) continue
      const pk = key.trim().toLowerCase()
      preferredDisplayByHost[pk] = Math.max(0, Math.min(15, Math.trunc(val)))
      const ts = sanitizeTimestamp(rawDispTs[key] ?? rawDispTs[pk]) || fb
      if (ts > 0) preferredDisplayUpdatedAt[pk] = ts
      count += 1
    }
  }

  const preferredQualityByHost: Record<string, AggregateQualityPreset> = {}
  const preferredQualityUpdatedAt: Record<string, number> = {}
  const rawQualTs =
    r.preferredQualityUpdatedAt &&
    typeof r.preferredQualityUpdatedAt === 'object' &&
    !Array.isArray(r.preferredQualityUpdatedAt)
      ? (r.preferredQualityUpdatedAt as Record<string, unknown>)
      : {}
  if (
    r.preferredQualityByHost &&
    typeof r.preferredQualityByHost === 'object' &&
    !Array.isArray(r.preferredQualityByHost)
  ) {
    let count = 0
    for (const [key, val] of Object.entries(r.preferredQualityByHost as Record<string, unknown>)) {
      if (count >= 64 || !isHex64(key) || !isValidQualityPreset(val)) continue
      const pk = key.trim().toLowerCase()
      preferredQualityByHost[pk] = val
      const ts = sanitizeTimestamp(rawQualTs[key] ?? rawQualTs[pk]) || fb
      if (ts > 0) preferredQualityUpdatedAt[pk] = ts
      count += 1
    }
  }

  const maxTs = Math.max(
    sanitizeTimestamp(r.updatedAt),
    fieldUpdatedAt.defaultQuality,
    fieldUpdatedAt.scaleMode,
    fieldUpdatedAt.mobileTouchMode,
    fieldUpdatedAt.desktopTouchMode,
    fieldUpdatedAt.touchBarCollapsed,
    ...Object.values(preferredDisplayUpdatedAt),
    ...Object.values(preferredQualityUpdatedAt)
  )

  return {
    defaultQuality,
    scaleMode,
    mobileTouchMode,
    desktopTouchMode,
    touchBarCollapsed,
    preferredDisplayByHost,
    preferredQualityByHost,
    fieldUpdatedAt,
    preferredDisplayUpdatedAt,
    preferredQualityUpdatedAt,
    updatedAt: maxTs,
  }
}

function sanitizeStoredHostRecord(raw: unknown): StoredAggregateHostRecord | null {
  if (!raw || typeof raw !== 'object') return null
  const r = raw as Record<string, unknown>
  if (typeof r.hostPubkey !== 'string' || !isHex64(r.hostPubkey)) return null
  const hostPubkey = r.hostPubkey.trim().toLowerCase()
  const deviceId =
    typeof r.deviceId === 'string' && r.deviceId.trim()
      ? r.deviceId.trim().slice(0, 96)
      : hostPubkey.slice(0, 16)
  const name =
    typeof r.name === 'string' && r.name.trim()
      ? r.name.trim().slice(0, 64)
      : `Host ${encodeNpubSafe(hostPubkey).slice(0, 12)}`
  const customLabel =
    typeof r.customLabel === 'string' && r.customLabel.trim()
      ? r.customLabel.trim().slice(0, 64)
      : undefined
  const labelUpdatedAt = sanitizeTimestamp(r.labelUpdatedAt)
  const os = sanitizeOs(r.os)
  const arch = typeof r.arch === 'string' ? r.arch.trim().slice(0, 32) : 'unknown'
  const version = typeof r.version === 'string' ? r.version.trim().slice(0, 32) : '0.1.0'
  const displays = sanitizeDisplays(r.displays)
  const capabilities = Array.isArray(r.capabilities)
    ? r.capabilities
        .filter((c): c is string => typeof c === 'string' && c.trim().length > 0)
        .map((c) => c.trim().slice(0, 32))
        .slice(0, 16)
    : ['video', 'input']
  const addedAt =
    typeof r.addedAt === 'number' && Number.isFinite(r.addedAt) && r.addedAt > 0
      ? r.addedAt
      : Date.now()
  const lastSeenAt =
    typeof r.lastSeenAt === 'number' && Number.isFinite(r.lastSeenAt) && r.lastSeenAt >= 0
      ? r.lastSeenAt
      : 0
  const updatedAt = sanitizeTimestamp(r.updatedAt)

  return {
    hostPubkey,
    deviceId,
    name,
    ...(customLabel ? { customLabel } : {}),
    ...(labelUpdatedAt > 0 ? { labelUpdatedAt } : {}),
    os,
    arch,
    version,
    displays,
    capabilities,
    addedAt,
    lastSeenAt,
    ...(updatedAt > 0 ? { updatedAt } : {}),
  }
}

export function loadCachedAuthorizedHosts(ownerPubkey: string): StoredAggregateHostRecord[] {
  if (!isHex64(ownerPubkey)) return []
  const ownerPk = ownerPubkey.trim().toLowerCase()
  try {
    const raw = localStorage.getItem(AGGREGATE_HOSTS_STORAGE_KEY)
    if (!raw) return []
    const parsed = JSON.parse(raw) as unknown
    let listRaw: unknown = null
    if (Array.isArray(parsed)) {
      listRaw = parsed
    } else if (parsed && typeof parsed === 'object') {
      const rec = parsed as Record<string, unknown>
      listRaw = rec[ownerPk]
    }
    if (!Array.isArray(listRaw)) return []
    const byPk = new Map<string, StoredAggregateHostRecord>()
    for (const item of listRaw) {
      const clean = sanitizeStoredHostRecord(item)
      if (clean) byPk.set(clean.hostPubkey, clean)
    }
    return Array.from(byPk.values()).sort(
      (a, b) => a.addedAt - b.addedAt || a.hostPubkey.localeCompare(b.hostPubkey)
    )
  } catch {
    return []
  }
}

export function saveCachedAuthorizedHosts(
  ownerPubkey: string,
  hosts: readonly StoredAggregateHostRecord[]
): void {
  if (!isHex64(ownerPubkey)) return
  const ownerPk = ownerPubkey.trim().toLowerCase()
  try {
    let map: Record<string, StoredAggregateHostRecord[]> = {}
    const existingRaw = localStorage.getItem(AGGREGATE_HOSTS_STORAGE_KEY)
    if (existingRaw) {
      const parsed = JSON.parse(existingRaw) as unknown
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        map = { ...(parsed as Record<string, StoredAggregateHostRecord[]>) }
      }
    }
    map[ownerPk] = hosts.slice(0, 64)
    localStorage.setItem(AGGREGATE_HOSTS_STORAGE_KEY, JSON.stringify(map))
  } catch {
    // Ignore storage quota errors
  }
}

export function clearCachedAuthorizedHosts(): void {
  try {
    localStorage.removeItem(AGGREGATE_HOSTS_STORAGE_KEY)
  } catch {
    // Ignore storage errors
  }
}

export function loadCachedAggregateSyncState(ownerPubkey: string): CachedAggregateSyncState {
  const emptyState: CachedAggregateSyncState = {
    hosts: [],
    removedHosts: {},
    settings: createDefaultAggregateSettings(),
    updatedAt: 0,
  }
  if (!isHex64(ownerPubkey)) return emptyState
  const ownerPk = ownerPubkey.trim().toLowerCase()
  try {
    const raw = localStorage.getItem(AGGREGATE_SYNC_STATE_STORAGE_KEY)
    if (raw) {
      const parsed = JSON.parse(raw) as unknown
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        const entry = (parsed as Record<string, unknown>)[ownerPk]
        if (entry && typeof entry === 'object' && !Array.isArray(entry)) {
          const rec = entry as Record<string, unknown>
          const hosts: StoredAggregateHostRecord[] = []
          const seen = new Set<string>()
          if (Array.isArray(rec.hosts)) {
            for (const item of rec.hosts) {
              const clean = sanitizeStoredHostRecord(item)
              if (!clean || seen.has(clean.hostPubkey)) continue
              seen.add(clean.hostPubkey)
              hosts.push(clean)
            }
          }
          hosts.sort((a, b) => a.addedAt - b.addedAt || a.hostPubkey.localeCompare(b.hostPubkey))
          const updatedAt = sanitizeTimestamp(rec.updatedAt)
          return {
            hosts: hosts.slice(0, 64),
            removedHosts: sanitizeRemovedHosts(rec.removedHosts),
            settings: sanitizeAggregateSettings(rec.settings, updatedAt),
            updatedAt,
          }
        }
      }
    }
  } catch {
    // Fall through to legacy migration
  }

  // Migrate smoothly from legacy host-only cache if new sync-state key is absent
  const legacyHosts = loadCachedAuthorizedHosts(ownerPk)
  const latestHostTs = legacyHosts.reduce(
    (max, h) => Math.max(max, h.updatedAt ?? h.addedAt),
    0
  )
  return {
    hosts: legacyHosts,
    removedHosts: {},
    settings: createDefaultAggregateSettings(),
    updatedAt: latestHostTs,
  }
}

export function saveCachedAggregateSyncState(
  ownerPubkey: string,
  state: CachedAggregateSyncState
): void {
  if (!isHex64(ownerPubkey)) return
  const ownerPk = ownerPubkey.trim().toLowerCase()
  const cleanHosts = state.hosts.slice(0, 64)
  try {
    let map: Record<string, CachedAggregateSyncState> = {}
    const existingRaw = localStorage.getItem(AGGREGATE_SYNC_STATE_STORAGE_KEY)
    if (existingRaw) {
      const parsed = JSON.parse(existingRaw) as unknown
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        map = { ...(parsed as Record<string, CachedAggregateSyncState>) }
      }
    }
    map[ownerPk] = {
      hosts: cleanHosts,
      removedHosts: sanitizeRemovedHosts(state.removedHosts),
      settings: sanitizeAggregateSettings(state.settings, state.updatedAt),
      updatedAt: sanitizeTimestamp(state.updatedAt),
    }
    localStorage.setItem(AGGREGATE_SYNC_STATE_STORAGE_KEY, JSON.stringify(map))
  } catch {
    // Ignore storage quota errors
  }
  // Keep legacy host list storage in sync for backward compatibility
  saveCachedAuthorizedHosts(ownerPk, cleanHosts)
}

export function clearCachedAggregateSyncState(): void {
  try {
    localStorage.removeItem(AGGREGATE_SYNC_STATE_STORAGE_KEY)
  } catch {
    // Ignore storage errors
  }
  clearCachedAuthorizedHosts()
}

function sameDisplays(
  a: readonly AggregateDisplayInfo[],
  b: readonly AggregateDisplayInfo[]
): boolean {
  if (a.length !== b.length) return false
  for (let i = 0; i < a.length; i += 1) {
    if (
      a[i].id !== b[i].id ||
      a[i].name !== b[i].name ||
      a[i].width !== b[i].width ||
      a[i].height !== b[i].height ||
      a[i].isPrimary !== b[i].isPrimary ||
      Boolean(a[i].isVirtual) !== Boolean(b[i].isVirtual)
    ) {
      return false
    }
  }
  return true
}

function sameStringList(a: readonly string[], b: readonly string[]): boolean {
  if (a.length !== b.length) return false
  for (let i = 0; i < a.length; i += 1) {
    if (a[i] !== b[i]) return false
  }
  return true
}

function sameNumberRecord(
  a: Readonly<Record<string, number>>,
  b: Readonly<Record<string, number>>
): boolean {
  const keysA = Object.keys(a)
  const keysB = Object.keys(b)
  if (keysA.length !== keysB.length) return false
  for (const k of keysA) {
    if (a[k] !== b[k]) return false
  }
  return true
}

function sameStringRecord(
  a: Readonly<Record<string, string>>,
  b: Readonly<Record<string, string>>
): boolean {
  const keysA = Object.keys(a)
  const keysB = Object.keys(b)
  if (keysA.length !== keysB.length) return false
  for (const k of keysA) {
    if (a[k] !== b[k]) return false
  }
  return true
}

function sameHostRecord(
  a: StoredAggregateHostRecord,
  b: StoredAggregateHostRecord,
  includeLastSeen: boolean
): boolean {
  const labelTsA = a.labelUpdatedAt ?? (a.customLabel ? (a.updatedAt ?? a.addedAt) : 0)
  const labelTsB = b.labelUpdatedAt ?? (b.customLabel ? (b.updatedAt ?? b.addedAt) : 0)
  const updatedTsA = a.updatedAt ?? a.addedAt
  const updatedTsB = b.updatedAt ?? b.addedAt
  return (
    a.hostPubkey === b.hostPubkey &&
    a.deviceId === b.deviceId &&
    a.name === b.name &&
    (a.customLabel ?? '') === (b.customLabel ?? '') &&
    labelTsA === labelTsB &&
    a.os === b.os &&
    a.arch === b.arch &&
    a.version === b.version &&
    a.addedAt === b.addedAt &&
    updatedTsA === updatedTsB &&
    (!includeLastSeen || a.lastSeenAt === b.lastSeenAt) &&
    sameDisplays(a.displays, b.displays) &&
    sameStringList(a.capabilities, b.capabilities)
  )
}

function sameSyncedSettings(a: AggregateSyncedSettings, b: AggregateSyncedSettings): boolean {
  return (
    a.defaultQuality === b.defaultQuality &&
    a.scaleMode === b.scaleMode &&
    a.mobileTouchMode === b.mobileTouchMode &&
    a.desktopTouchMode === b.desktopTouchMode &&
    a.touchBarCollapsed === b.touchBarCollapsed &&
    a.fieldUpdatedAt.defaultQuality === b.fieldUpdatedAt.defaultQuality &&
    a.fieldUpdatedAt.scaleMode === b.fieldUpdatedAt.scaleMode &&
    a.fieldUpdatedAt.mobileTouchMode === b.fieldUpdatedAt.mobileTouchMode &&
    a.fieldUpdatedAt.desktopTouchMode === b.fieldUpdatedAt.desktopTouchMode &&
    a.fieldUpdatedAt.touchBarCollapsed === b.fieldUpdatedAt.touchBarCollapsed &&
    sameNumberRecord(a.preferredDisplayByHost, b.preferredDisplayByHost) &&
    sameNumberRecord(a.preferredDisplayUpdatedAt, b.preferredDisplayUpdatedAt) &&
    sameStringRecord(a.preferredQualityByHost, b.preferredQualityByHost) &&
    sameNumberRecord(a.preferredQualityUpdatedAt, b.preferredQualityUpdatedAt)
  )
}

function sameSyncStates(
  a: CachedAggregateSyncState,
  b: CachedAggregateSyncState,
  includeLastSeen: boolean
): boolean {
  if (a.hosts.length !== b.hosts.length) return false
  for (let i = 0; i < a.hosts.length; i += 1) {
    if (!sameHostRecord(a.hosts[i], b.hosts[i], includeLastSeen)) return false
  }
  if (!sameNumberRecord(a.removedHosts, b.removedHosts)) return false
  if (!sameSyncedSettings(a.settings, b.settings)) return false
  return true
}

function mergeLwwScalar<T extends string | boolean>(
  localVal: T,
  localTs: number,
  remoteVal: T,
  remoteTs: number
): { value: T; ts: number } {
  if (remoteTs > localTs) return { value: remoteVal, ts: remoteTs }
  if (localTs > remoteTs) return { value: localVal, ts: localTs }
  if (localVal === remoteVal) return { value: localVal, ts: localTs }
  // Deterministic commutative tie-break when two devices mutate the same field in the exact same ms
  return String(localVal) <= String(remoteVal)
    ? { value: localVal, ts: localTs }
    : { value: remoteVal, ts: remoteTs }
}

/**
 * Pure deterministic CRDT / LWW merge between local cached sync state and an incoming
 * NIP-78 (`kind: 30078`) remote payload. Commutative, idempotent, and echo-loop-free.
 */
export function mergeAggregateSyncState(
  local: CachedAggregateSyncState,
  remote: AggregateSyncedHostListPayload
): AggregateSyncMergeResult {
  const localRemoved = sanitizeRemovedHosts(local.removedHosts)
  const remoteRemoved = sanitizeRemovedHosts(remote.removedHosts)

  // 1. Tombstone union (max timestamp per host)
  const combinedRemoved: Record<string, number> = { ...localRemoved }
  for (const [pk, rTs] of Object.entries(remoteRemoved)) {
    combinedRemoved[pk] = Math.max(combinedRemoved[pk] ?? 0, rTs)
  }

  // 2. Host union + tombstone dominance + per-host customLabel/metadata LWW
  const localByPk = new Map<string, StoredAggregateHostRecord>()
  for (const h of local.hosts) localByPk.set(h.hostPubkey, h)

  const remoteByPk = new Map<string, StoredAggregateHostRecord>()
  for (const h of remote.hosts) remoteByPk.set(h.hostPubkey, h)

  const allHostPks = new Set<string>([...localByPk.keys(), ...remoteByPk.keys()])
  const mergedHosts: StoredAggregateHostRecord[] = []
  const addedHostPubkeys: string[] = []

  for (const pk of allHostPks) {
    const lh = localByPk.get(pk)
    const rh = remoteByPk.get(pk)
    const effectiveAddedAt = Math.max(lh?.addedAt ?? 0, rh?.addedAt ?? 0)
    const removedAt = combinedRemoved[pk] ?? 0

    if (removedAt > 0 && removedAt >= effectiveAddedAt) {
      // Tombstone wins: host remains deleted
      continue
    }
    if (removedAt > 0 && effectiveAddedAt > removedAt) {
      // Re-added after removal: clear stale tombstone
      delete combinedRemoved[pk]
    }

    if (lh && !rh) {
      mergedHosts.push(lh)
      continue
    }
    if (!lh && rh) {
      mergedHosts.push(rh)
      addedHostPubkeys.push(pk)
      continue
    }
    if (!lh || !rh) continue

    // Both sides have this host: merge customLabel with explicit LWW (preserving clears!)
    const localLabelTs =
      lh.labelUpdatedAt ?? (lh.customLabel ? (lh.updatedAt ?? lh.addedAt) : 0)
    const remoteLabelTs =
      rh.labelUpdatedAt ?? (rh.customLabel ? (rh.updatedAt ?? rh.addedAt) : 0)

    let mergedLabel: string | undefined
    let mergedLabelTs = 0
    if (remoteLabelTs > localLabelTs) {
      mergedLabel = rh.customLabel
      mergedLabelTs = remoteLabelTs
    } else if (localLabelTs > remoteLabelTs) {
      mergedLabel = lh.customLabel
      mergedLabelTs = localLabelTs
    } else {
      mergedLabelTs = localLabelTs
      if (lh.customLabel && rh.customLabel) {
        mergedLabel = lh.customLabel <= rh.customLabel ? lh.customLabel : rh.customLabel
      } else {
        // Legacy backward-compat when timestamps tie (e.g. both 0): keep non-empty label
        mergedLabel = lh.customLabel || rh.customLabel
      }
    }

    const localMetaScore = Math.max(lh.lastSeenAt, lh.updatedAt ?? lh.addedAt)
    const remoteMetaScore = Math.max(rh.lastSeenAt, rh.updatedAt ?? rh.addedAt)
    let pickRemote = remoteMetaScore > localMetaScore
    if (remoteMetaScore === localMetaScore) {
      if (isNewerHostVersion(lh.version, rh.version)) {
        pickRemote = true
      } else if (isNewerHostVersion(rh.version, lh.version)) {
        pickRemote = false
      } else if (rh.displays.length !== lh.displays.length) {
        pickRemote = rh.displays.length > lh.displays.length
      } else {
        pickRemote = rh.name < lh.name
      }
    }
    const primary = pickRemote ? rh : lh
    const secondary = primary === rh ? lh : rh

    const mergedUpdatedAt = Math.max(
      lh.updatedAt ?? lh.addedAt,
      rh.updatedAt ?? rh.addedAt,
      mergedLabelTs
    )

    mergedHosts.push({
      hostPubkey: pk,
      deviceId: primary.deviceId || secondary.deviceId,
      name: primary.name || secondary.name,
      ...(mergedLabel ? { customLabel: mergedLabel } : {}),
      ...(mergedLabelTs > 0 ? { labelUpdatedAt: mergedLabelTs } : {}),
      os: primary.os !== 'unknown' ? primary.os : secondary.os,
      arch: primary.arch !== 'unknown' ? primary.arch : secondary.arch,
      version: primary.version || secondary.version,
      displays: primary.displays.length > 0 ? primary.displays : secondary.displays,
      capabilities:
        primary.capabilities.length > 0 ? primary.capabilities : secondary.capabilities,
      addedAt: effectiveAddedAt,
      lastSeenAt: Math.max(lh.lastSeenAt, rh.lastSeenAt),
      ...(mergedUpdatedAt > 0 ? { updatedAt: mergedUpdatedAt } : {}),
    })
  }

  mergedHosts.sort((a, b) => a.addedAt - b.addedAt || a.hostPubkey.localeCompare(b.hostPubkey))
  const finalHosts = mergedHosts.slice(0, 64)
  const finalRemoved = sanitizeRemovedHosts(combinedRemoved)
  const activeHostSet = new Set(finalHosts.map((h) => h.hostPubkey))

  // 3. Settings per-field & per-host LWW merge
  const ls = sanitizeAggregateSettings(local.settings, local.updatedAt)
  const rs = remote.settings
    ? sanitizeAggregateSettings(remote.settings, remote.updatedAt)
    : createDefaultAggregateSettings()

  const mDefaultQuality = mergeLwwScalar(
    ls.defaultQuality,
    ls.fieldUpdatedAt.defaultQuality,
    rs.defaultQuality,
    rs.fieldUpdatedAt.defaultQuality
  )
  const mScaleMode = mergeLwwScalar(
    ls.scaleMode,
    ls.fieldUpdatedAt.scaleMode,
    rs.scaleMode,
    rs.fieldUpdatedAt.scaleMode
  )
  const mMobileTouch = mergeLwwScalar(
    ls.mobileTouchMode,
    ls.fieldUpdatedAt.mobileTouchMode,
    rs.mobileTouchMode,
    rs.fieldUpdatedAt.mobileTouchMode
  )
  const mDesktopTouch = mergeLwwScalar(
    ls.desktopTouchMode,
    ls.fieldUpdatedAt.desktopTouchMode,
    rs.desktopTouchMode,
    rs.fieldUpdatedAt.desktopTouchMode
  )
  const mTouchBarCollapsed = mergeLwwScalar(
    ls.touchBarCollapsed,
    ls.fieldUpdatedAt.touchBarCollapsed,
    rs.touchBarCollapsed,
    rs.fieldUpdatedAt.touchBarCollapsed
  )

  const preferredDisplayByHost: Record<string, number> = {}
  const preferredDisplayUpdatedAt: Record<string, number> = {}
  const dispKeys = new Set([
    ...Object.keys(ls.preferredDisplayByHost),
    ...Object.keys(rs.preferredDisplayByHost),
  ])
  for (const pk of dispKeys) {
    if (finalRemoved[pk] || !activeHostSet.has(pk)) continue
    const hasL = pk in ls.preferredDisplayByHost
    const hasR = pk in rs.preferredDisplayByHost
    const lt = ls.preferredDisplayUpdatedAt[pk] ?? 0
    const rt = rs.preferredDisplayUpdatedAt[pk] ?? 0
    if (hasR && (!hasL || rt > lt || (rt === lt && rs.preferredDisplayByHost[pk] < ls.preferredDisplayByHost[pk]))) {
      preferredDisplayByHost[pk] = rs.preferredDisplayByHost[pk]
      if (rt > 0) preferredDisplayUpdatedAt[pk] = rt
    } else if (hasL) {
      preferredDisplayByHost[pk] = ls.preferredDisplayByHost[pk]
      if (lt > 0) preferredDisplayUpdatedAt[pk] = lt
    }
  }

  const preferredQualityByHost: Record<string, AggregateQualityPreset> = {}
  const preferredQualityUpdatedAt: Record<string, number> = {}
  const qualKeys = new Set([
    ...Object.keys(ls.preferredQualityByHost),
    ...Object.keys(rs.preferredQualityByHost),
  ])
  for (const pk of qualKeys) {
    if (finalRemoved[pk] || !activeHostSet.has(pk)) continue
    const hasL = pk in ls.preferredQualityByHost
    const hasR = pk in rs.preferredQualityByHost
    const lt = ls.preferredQualityUpdatedAt[pk] ?? 0
    const rt = rs.preferredQualityUpdatedAt[pk] ?? 0
    if (
      hasR &&
      (!hasL ||
        rt > lt ||
        (rt === lt && rs.preferredQualityByHost[pk] < ls.preferredQualityByHost[pk]))
    ) {
      preferredQualityByHost[pk] = rs.preferredQualityByHost[pk]
      if (rt > 0) preferredQualityUpdatedAt[pk] = rt
    } else if (hasL) {
      preferredQualityByHost[pk] = ls.preferredQualityByHost[pk]
      if (lt > 0) preferredQualityUpdatedAt[pk] = lt
    }
  }

  const mergedSettingsUpdatedAt = Math.max(
    ls.updatedAt,
    rs.updatedAt,
    mDefaultQuality.ts,
    mScaleMode.ts,
    mMobileTouch.ts,
    mDesktopTouch.ts,
    mTouchBarCollapsed.ts,
    ...Object.values(preferredDisplayUpdatedAt),
    ...Object.values(preferredQualityUpdatedAt)
  )

  const mergedSettings: AggregateSyncedSettings = {
    defaultQuality: mDefaultQuality.value,
    scaleMode: mScaleMode.value,
    mobileTouchMode: mMobileTouch.value,
    desktopTouchMode: mDesktopTouch.value,
    touchBarCollapsed: mTouchBarCollapsed.value,
    preferredDisplayByHost,
    preferredQualityByHost,
    fieldUpdatedAt: {
      defaultQuality: mDefaultQuality.ts,
      scaleMode: mScaleMode.ts,
      mobileTouchMode: mMobileTouch.ts,
      desktopTouchMode: mDesktopTouch.ts,
      touchBarCollapsed: mTouchBarCollapsed.ts,
    },
    preferredDisplayUpdatedAt,
    preferredQualityUpdatedAt,
    updatedAt: mergedSettingsUpdatedAt,
  }

  const mergedUpdatedAt = Math.max(
    sanitizeTimestamp(local.updatedAt),
    sanitizeTimestamp(remote.updatedAt),
    mergedSettingsUpdatedAt,
    ...finalHosts.map((h) => Math.max(h.updatedAt ?? h.addedAt, h.labelUpdatedAt ?? 0)),
    ...Object.values(finalRemoved)
  )

  const mergedState: CachedAggregateSyncState = {
    hosts: finalHosts,
    removedHosts: finalRemoved,
    settings: mergedSettings,
    updatedAt: mergedUpdatedAt,
  }

  const normalizedLocal: CachedAggregateSyncState = {
    hosts: [...local.hosts]
      .sort((a, b) => a.addedAt - b.addedAt || a.hostPubkey.localeCompare(b.hostPubkey))
      .slice(0, 64),
    removedHosts: localRemoved,
    settings: ls,
    updatedAt: sanitizeTimestamp(local.updatedAt),
  }

  const normalizedRemote: CachedAggregateSyncState = {
    hosts: [...remote.hosts]
      .sort((a, b) => a.addedAt - b.addedAt || a.hostPubkey.localeCompare(b.hostPubkey))
      .slice(0, 64),
    removedHosts: remoteRemoved,
    settings: rs,
    updatedAt: sanitizeTimestamp(remote.updatedAt),
  }

  const changed = !sameSyncStates(normalizedLocal, mergedState, true)
  const needsRepublish = !sameSyncStates(normalizedRemote, mergedState, false)

  return {
    state: mergedState,
    changed,
    needsRepublish,
    addedHostPubkeys,
  }
}

export async function buildAuthorizedHostsSyncTemplate(params: {
  material: SigningKeyMaterial
  hosts: readonly StoredAggregateHostRecord[]
  removedHosts?: Readonly<Record<string, number>>
  settings?: AggregateSyncedSettings
  updatedAt?: number
  createdAtSec?: number
}): Promise<EventTemplate> {
  const ownerPk = params.material.pubkey.trim().toLowerCase()
  const updatedAt = sanitizeTimestamp(params.updatedAt) || Date.now()
  const cleanRemoved = params.removedHosts ? sanitizeRemovedHosts(params.removedHosts) : {}
  const payload: AggregateSyncedHostListPayload = {
    v: 1,
    updatedAt,
    hosts: params.hosts.slice(0, 64),
    ...(Object.keys(cleanRemoved).length > 0 ? { removedHosts: cleanRemoved } : {}),
    ...(params.settings
      ? { settings: sanitizeAggregateSettings(params.settings, updatedAt) }
      : {}),
  }
  const encrypted = await encryptNip44WithMaterial(
    params.material,
    ownerPk,
    JSON.stringify(payload)
  )
  const createdAt =
    typeof params.createdAtSec === 'number' && Number.isFinite(params.createdAtSec) && params.createdAtSec > 0
      ? Math.trunc(params.createdAtSec)
      : Math.floor(Date.now() / 1000)
  return {
    kind: KIND_AGGREGATE_HOST_LIST,
    created_at: createdAt,
    tags: [['d', AGGREGATE_HOSTS_D_TAG]],
    content: encrypted,
  }
}

export async function parseAuthorizedHostsSyncEvent(
  event: NostrEvent,
  material: SigningKeyMaterial
): Promise<AggregateSyncedHostListPayload | null> {
  const ownerPk = material.pubkey.trim().toLowerCase()
  if (
    !event ||
    event.kind !== KIND_AGGREGATE_HOST_LIST ||
    event.pubkey.toLowerCase() !== ownerPk
  ) {
    return null
  }
  const hasDTag = event.tags.some((t) => t[0] === 'd' && t[1] === AGGREGATE_HOSTS_D_TAG)
  if (!hasDTag) return null
  if (
    !verifyEvent({
      id: event.id,
      pubkey: event.pubkey,
      created_at: event.created_at,
      kind: event.kind,
      tags: event.tags,
      content: event.content,
      sig: event.sig,
    })
  ) {
    return null
  }

  const decrypted = await decryptNip44WithMaterial(material, ownerPk, event.content)
  if (!decrypted) return null

  try {
    const parsed = JSON.parse(decrypted) as unknown
    if (!parsed || typeof parsed !== 'object') return null
    const r = parsed as Record<string, unknown>
    if (r.v !== 1 || !Array.isArray(r.hosts)) return null
    const hosts: StoredAggregateHostRecord[] = []
    const seen = new Set<string>()
    for (const item of r.hosts) {
      const clean = sanitizeStoredHostRecord(item)
      if (!clean || seen.has(clean.hostPubkey)) continue
      seen.add(clean.hostPubkey)
      hosts.push(clean)
    }
    const updatedAt =
      typeof r.updatedAt === 'number' && Number.isFinite(r.updatedAt) && r.updatedAt > 0
        ? r.updatedAt
        : event.created_at * 1000
    const removedHosts = r.removedHosts ? sanitizeRemovedHosts(r.removedHosts) : undefined
    const settings = r.settings ? sanitizeAggregateSettings(r.settings, updatedAt) : undefined
    return {
      v: 1,
      updatedAt,
      hosts,
      ...(removedHosts && Object.keys(removedHosts).length > 0 ? { removedHosts } : {}),
      ...(settings ? { settings } : {}),
    }
  } catch {
    return null
  }
}

/* --------------------------------------------------------------------------
   Safe Cross-Platform Installer Command & Downloadable Script Generators
   -------------------------------------------------------------------------- */

function sanitizeDeviceLabelForShell(raw: string, os: 'macos' | 'linux' | 'windows'): string {
  const cleaned = raw
    .replace(/[`$"'\\;\r\n|&<>()]/g, '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 48)
  if (cleaned) return cleaned
  if (os === 'macos') return 'My Mac'
  if (os === 'windows') return 'My Windows PC'
  return 'My Linux PC'
}

function escapePosixSingleQuoted(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`
}

function escapePowerShellSingleQuoted(value: string): string {
  return `'${value.replace(/'/g, "''")}'`
}

function escapeCmdSetValue(value: string): string {
  let out = ''
  for (let i = 0; i < value.length; i += 1) {
    const ch = value[i]
    const code = value.charCodeAt(i)
    if (code < 0x20 || code === 0x7f || ch === '"') continue
    out += ch === '%' ? '%%' : ch
  }
  return out
}

export function buildInstallCommands(params: {
  os: 'macos' | 'linux' | 'windows'
  myNpub: string
  pairToken: string
  suggestedName: string
  relays: readonly string[]
}): AggregateInstallCommands {
  const safeNpub = NPUB_REGEX.test(params.myNpub.trim()) ? params.myNpub.trim() : ''
  const safeToken = PAIR_TOKEN_REGEX.test(params.pairToken.trim())
    ? params.pairToken.trim().toLowerCase()
    : ''
  const safeName = sanitizeDeviceLabelForShell(params.suggestedName, params.os)

  const defaultSet = new Set(AGGREGATE_DEFAULT_RELAYS)
  const cleanRelays = Array.from(
    new Set(
      params.relays
        .map((r) => r.trim())
        .filter((r) => RELAY_URL_REGEX.test(r))
    )
  ).slice(0, 8)
  const extraRelays = cleanRelays.filter((r) => !defaultSet.has(r))

  if (params.os === 'windows') {
    const qOwner = escapePowerShellSingleQuoted(safeNpub)
    const qToken = escapePowerShellSingleQuoted(safeToken)
    const qName = escapePowerShellSingleQuoted(safeName)
    const extraRelayEnv =
      extraRelays.length > 0
        ? `$env:AGGREGATE_RELAYS=${escapePowerShellSingleQuoted(cleanRelays.join(','))}; `
        : ''
    const relayFlags = extraRelays
      .map((r) => ` --relay ${escapePowerShellSingleQuoted(r)}`)
      .join('')

    const oneLiner = `[Net.ServicePointManager]::SecurityProtocol='Tls12'; $env:AGGREGATE_OWNER=${qOwner}; $env:AGGREGATE_PAIR_TOKEN=${qToken}; $env:AGGREGATE_NAME=${qName}; ${extraRelayEnv}irm https://agnostr.com/aggregate/install.ps1 | iex`

    const cmdOwner = escapeCmdSetValue(safeNpub)
    const cmdToken = escapeCmdSetValue(safeToken)
    const cmdName = escapeCmdSetValue(safeName)
    const cmdRelays = escapeCmdSetValue(cleanRelays.join(','))

    const scriptContent = [
      '@echo off',
      'setlocal',
      'chcp 65001 >nul 2>&1',
      'title Agnostr Aggregate Host Installer',
      `set "AGGREGATE_OWNER=${cmdOwner}"`,
      `set "AGGREGATE_PAIR_TOKEN=${cmdToken}"`,
      `set "AGGREGATE_NAME=${cmdName}"`,
      ...(extraRelays.length > 0 ? [`set "AGGREGATE_RELAYS=${cmdRelays}"`] : []),
      'powershell.exe -NoProfile -ExecutionPolicy Bypass -Command "[Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12; irm https://agnostr.com/aggregate/install.ps1 | iex"',
      'echo.',
      'pause',
      '',
    ].join('\r\n')

    const sourceBuildCmd = `cargo install --git https://github.com/hinsley/Agnostr aggregate-host; aggregate-host setup --owner ${qOwner} --pair-token ${qToken} --name ${qName}${relayFlags}; aggregate-host install-service`

    return {
      oneLiner,
      scriptFilename: 'install-agnostr-aggregate.cmd',
      scriptContent,
      sourceBuildCmd,
    }
  }

  const qOwner = escapePosixSingleQuoted(safeNpub)
  const qToken = escapePosixSingleQuoted(safeToken)
  const qName = escapePosixSingleQuoted(safeName)
  const relayFlags = extraRelays.map((r) => ` --relay ${escapePosixSingleQuoted(r)}`).join('')

  const oneLiner = `curl -fsSL https://agnostr.com/aggregate/install.sh | bash -s -- --owner ${qOwner} --pair-token ${qToken} --name ${qName}${relayFlags}`

  const scriptFilename =
    params.os === 'macos'
      ? 'install-agnostr-aggregate.command'
      : 'install-agnostr-aggregate.sh'

  const scriptContent = [
    '#!/usr/bin/env bash',
    'set -euo pipefail',
    '# Agnostr Aggregate Host Installer',
    `export AGGREGATE_OWNER=${qOwner}`,
    `export AGGREGATE_PAIR_TOKEN=${qToken}`,
    `export AGGREGATE_NAME=${qName}`,
    ...(extraRelays.length > 0
      ? [`export AGGREGATE_RELAYS=${escapePosixSingleQuoted(cleanRelays.join(','))}`]
      : []),
    `curl -fsSL https://agnostr.com/aggregate/install.sh | bash -s -- --owner ${qOwner} --pair-token ${qToken} --name ${qName}${relayFlags}`,
    ...(params.os === 'macos'
      ? ['echo ""', 'read -n 1 -s -r -p "Press any key to close..."', 'echo ""']
      : []),
    '',
  ].join('\n')

  const sourceBuildCmd = `cargo install --git https://github.com/hinsley/Agnostr aggregate-host && aggregate-host setup --owner ${qOwner} --pair-token ${qToken} --name ${qName}${relayFlags} && aggregate-host install-service`

  return {
    oneLiner,
    scriptFilename,
    scriptContent,
    sourceBuildCmd,
  }
}

/**
 * Generates a safe one-line upgrade command for legacy v0.1.0 hosts (or manual recovery)
 * that preserves existing config.toml and host keys while upgrading and restarting the service.
 */
export function buildManualUpdateCommand(os: AggregateOs): string {
  if (os === 'windows') {
    return "[Net.ServicePointManager]::SecurityProtocol='Tls12'; irm https://agnostr.com/aggregate/install.ps1 | iex"
  }
  return 'cargo install --git https://github.com/hinsley/Agnostr --locked --force aggregate-host && aggregate-host install-service && aggregate-host restart-service'
}
