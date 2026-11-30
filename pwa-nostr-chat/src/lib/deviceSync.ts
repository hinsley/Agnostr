import { mergeSyncedPins, reconcileSyncedPins, sanitizeSyncedPinnedState } from './syncedPins.ts'
import { sha256 } from '@noble/hashes/sha256'
import {
  finalizeEvent,
  nip44,
  type Event as NostrEvent,
  type EventTemplate,
  type Filter,
  type VerifiedEvent,
} from 'nostr-tools'
import type {
  DeviceSyncAmailChunkPacket,
  DeviceSyncCallTranscriptChunkPacket,
  DeviceSyncCrdtState,
  DeviceSyncHelloPacket,
  DeviceSyncMergeDiff,
  DeviceSyncMessageScopeKind,
  DeviceSyncMsgChunkPacket,
  DeviceSyncMsgDigests,
  DeviceSyncMsgReqPacket,
  DeviceSyncScopeDigest,
  DeviceSyncScopeRequest,
  DeviceSyncStatePacket,
  DeviceSyncWirePacket,
  SyncedBlockedRecord,
  SyncedCallTranscriptsState,
  SyncedDeviceRecord,
  SyncedDmPeerNameRecord,
  SyncedPeerNoteRecord,
  SyncedRecentMessagesTail,
  SyncedServerOrderState,
  SyncedServerRecord,
  SyncedTrustedRecord,
} from '../types/deviceSync.ts'
import type {
  DmMessage,
  DmProtocol,
  GeoMessage,
  PinnedChannel,
  TrustedPeerEntry,
} from '../types/protocol.ts'
import type {
  GroupEpochSecretEntry,
  SecureGroupStateV2,
  ServerMessage,
  ServerSummary,
} from '../types/servers.ts'
import type { CallTranscriptSyncPayload } from '../types/transcription.ts'
import { verifyEventCached } from './bitchatProtocol.ts'
import { computeCallTranscriptCollectionHash } from './callTranscriptStore.ts'
import { bytesToHex, encodeNpubSafe, type SigningKeyMaterial } from './identity.ts'
import { base64UrlDecodeV2, sanitizeSecureGroupStateV2 } from './secureGroupV2.ts'

/** Ephemeral Nostr kind for live silent sibling-device sync */
export const KIND_DEVICE_SYNC_EPHEMERAL = 25055

/** Replaceable Nostr kind (NIP-78 application-specific data) for offline catch-up checkpoints */
export const KIND_DEVICE_SYNC_CHECKPOINT = 30078

/** Shared tag for filtering device-sync events */
export const DEVICE_SYNC_TAG = 'agnostr-device-sync'

/** Replaceable `d` tag for the encrypted multi-device catch-up checkpoint */
export const DEVICE_SYNC_CHECKPOINT_D_TAG = 'agnostr-device-sync-v1'
const DEVICE_CHECKPOINT_TOPIC = 'agnostr-device-checkpoint-v2'
const DEVICE_CHECKPOINT_PREFIX = 'agnostr-device-sync-v2:'

/** Distinct, pseudonymous addresses prevent relays from replacing one browser's
 * offline edit with another browser's independent checkpoint. */
export function deviceCheckpointAddress(pubkey: string, deviceId: string): string {
  const digest = bytesToHex(sha256(new TextEncoder().encode(JSON.stringify([pubkey.toLowerCase(), deviceId]))))
  return DEVICE_CHECKPOINT_PREFIX + digest.slice(0, 32)
}

export function deviceCheckpointAddressOf(event: Pick<NostrEvent, 'kind' | 'tags'>): string | undefined {
  if (event.kind !== KIND_DEVICE_SYNC_CHECKPOINT) return undefined
  const d = event.tags.find(tag => tag[0] === 'd')?.[1]
  if (d === DEVICE_SYNC_CHECKPOINT_D_TAG) return d
  if (d?.startsWith(DEVICE_CHECKPOINT_PREFIX) &&
      /^[0-9a-f]{32}$/.test(d.slice(DEVICE_CHECKPOINT_PREFIX.length)) &&
      event.tags.some(tag => tag[0] === 't' && tag[1] === DEVICE_CHECKPOINT_TOPIC)) return d
}

export function deviceCheckpointFilters(pubkey: string): Filter[] {
  const fields = { kinds: [KIND_DEVICE_SYNC_CHECKPOINT], authors: [pubkey.toLowerCase()] }
  return [
    { ...fields, '#d': [DEVICE_SYNC_CHECKPOINT_D_TAG], limit: 3 },
    { ...fields, '#t': [DEVICE_CHECKPOINT_TOPIC], limit: MAX_SYNCED_DEVICES * 2 },
  ]
}

/** Buffer one normal record + one divergent relay copy per address, bounded
 * in total. Always retain the migration source even when multiple relays disagree. */
export function collectDeviceCheckpoint(
  candidates: Map<string, NostrEvent[]>,
  event: NostrEvent
): void {
  const address = deviceCheckpointAddressOf(event)
  if (!address || candidates.get(address)?.some(candidate => candidate.id === event.id)) return
  const compare = (a: NostrEvent, b: NostrEvent) => b.created_at - a.created_at || a.id.localeCompare(b.id)
  const copies = [...(candidates.get(address) ?? []), event].sort(compare).slice(0, 2)
  candidates.set(address, copies)
  if (candidates.size > MAX_SYNCED_DEVICES * 2 + 1) {
    const oldest = [...candidates.entries()].filter(([d]) => d !== DEVICE_SYNC_CHECKPOINT_D_TAG)
      .sort((a,b) => compare(b[1][0], a[1][0]))[0]
    if (oldest) candidates.delete(oldest[0])
  }
}

/** Heartbeat cadence & online threshold */
export const DEVICE_SYNC_HELLO_INTERVAL_MS = 45_000
export const DEVICE_SYNC_ONLINE_TTL_MS = 120_000
export const DEVICE_SYNC_CHECKPOINT_DEBOUNCE_MS = 2_500

/** Strict upper bound per NIP-44 plaintext payload (< 48 KB, safely below NIP-44's 65,535-byte hard limit) */
export const MAX_NIP44_CHUNK_BYTES = 45_000

/** Max age for ephemeral kind:25055 packets (allows clock skew while preventing stale replays) */
export const MAX_EPHEMERAL_SYNC_AGE_SEC = 180

/** Strict cap for synced active DM peer names (keeps checkpoint footprint ~2–5 KB max) */
export const MAX_SYNCED_DM_PEER_NAMES = 60

/** Strict cap for synced devices tracked per master keypair */
export const MAX_SYNCED_DEVICES = 16

// Locally advertised maxima: 30 DMs, 30 server channels, 16 BitChat channels.
// New requests stay in 32-scope groups so older responders can handle them.
const MAX_REQUEST_PACKET_SCOPES = 32
const MAX_ADVERTISED_SYNC_SCOPES = 30 + 30 + 16

const utf8Encoder = new TextEncoder()

export function utf8ByteLength(str: string): number {
  return utf8Encoder.encode(str).length
}

export function isAutoAnonNickname(nick: string | null | undefined): boolean {
  const clean = (nick ?? '').trim()
  return !clean || /^a(?:gn|n)on(?:[0-9a-f]{4})?$/i.test(clean)
}

/** Concise human-friendly device label (e.g. "Chrome · macOS", "PWA · iPhone") */
export function detectDeviceLabel(): string {
  if (typeof navigator === 'undefined') return 'Agnostr Device'
  const ua = navigator.userAgent || ''
  const isStandalone =
    typeof window !== 'undefined' &&
    (window.matchMedia?.('(display-mode: standalone)').matches ||
      Boolean((navigator as Navigator & { standalone?: boolean }).standalone))

  let os = 'Desktop'
  if (/iPhone/i.test(ua)) os = 'iPhone'
  else if (/iPad/i.test(ua) || (/Macintosh/i.test(ua) && navigator.maxTouchPoints > 1)) os = 'iPad'
  else if (/Android/i.test(ua)) os = 'Android'
  else if (/Mac OS X|Macintosh/i.test(ua)) os = 'macOS'
  else if (/Windows/i.test(ua)) os = 'Windows'
  else if (/CrOS/i.test(ua)) os = 'ChromeOS'
  else if (/Linux/i.test(ua)) os = 'Linux'

  let app = 'Browser'
  if (isStandalone) app = 'PWA'
  else if (/Edg\//i.test(ua)) app = 'Edge'
  else if (/Firefox\//i.test(ua) || /FxiOS/i.test(ua)) app = 'Firefox'
  else if (/OPR\/|Opera/i.test(ua)) app = 'Opera'
  else if (/Chrome\/|CriOS/i.test(ua)) app = 'Chrome'
  else if (/Safari\//i.test(ua)) app = 'Safari'

  return `${app} · ${os}`
}

export function createEmptyCrdtState(): DeviceSyncCrdtState {
  return {
    v: 1,
    servers: {},
    serverOrder: { updatedAt: 0, ids: [] },
    trusted: {},
    blocked: {},
    pinned: { updatedAt: 0, items: [] },
    dmClearedAt: {},
    dmReadAt: {},
    lud16: { value: null, updatedAt: 0 },
    nickname: { value: '', updatedAt: 0 },
    peerNotes: {},
    dmPeerNames: {},
    devices: {},
  }
}

function sha256ShortHex(input: string): string {
  return bytesToHex(sha256(utf8Encoder.encode(input))).slice(0, 16)
}

function isValidB64Key32(raw: unknown): raw is string {
  if (typeof raw !== 'string') return false
  const decoded = base64UrlDecodeV2(raw)
  return Boolean(decoded && decoded.length === 32)
}

function isSupportedEncryptedGroupSummary(s: ServerSummary | undefined): s is ServerSummary {
  return Boolean(
    s &&
      s.kind === 'virtual' &&
      (s.encrypted === true ||
        s.protocolVersion === 2 ||
        Boolean(s.v2State) ||
        isValidB64Key32(s.v2EpochSecretB64))
  )
}

function stripServerRuntimeCounts(server: ServerSummary): ServerSummary {
  const {
    protocolVersion: rawProtocolVersion,
    v2Epoch: rawV2Epoch,
    v2EpochStartedAt: rawV2EpochStartedAt,
    v2EpochSecretB64: rawV2EpochSecretB64,
    v2State: rawV2State,
    v2ActiveEpochEventId: rawV2ActiveEpochEventId,
    v2PendingInviteSecret: rawV2PendingInviteSecret,
    ...base
  } = server

  const cleanV2State = rawV2State !== undefined ? sanitizeSecureGroupStateV2(rawV2State) : null
  const hasValidTopLevelV2Secret = isValidB64Key32(rawV2EpochSecretB64)
  const protocolVersion: 1 | 2 | undefined =
    cleanV2State !== null || rawProtocolVersion === 2 || hasValidTopLevelV2Secret
      ? 2
      : rawProtocolVersion === 1
        ? 1
        : undefined

  let v2Fields: Partial<ServerSummary> = {}
  if (protocolVersion === 2) {
    const v2Epoch = cleanV2State
      ? cleanV2State.epoch
      : typeof rawV2Epoch === 'number' && Number.isInteger(rawV2Epoch) && rawV2Epoch >= 1
        ? rawV2Epoch
        : undefined
    const v2EpochStartedAt = cleanV2State
      ? cleanV2State.epochStartedAt
      : typeof rawV2EpochStartedAt === 'number' &&
          Number.isFinite(rawV2EpochStartedAt) &&
          rawV2EpochStartedAt >= 0
        ? Math.trunc(rawV2EpochStartedAt)
        : undefined
    const stateEpochSecret = cleanV2State?.epochHistory.find(
      (entry) => entry.epoch === cleanV2State.epoch
    )?.secretB64
    const v2EpochSecretB64 =
      stateEpochSecret ?? (isValidB64Key32(rawV2EpochSecretB64) ? rawV2EpochSecretB64 : undefined)
    const v2ActiveEpochEventId =
      typeof rawV2ActiveEpochEventId === 'string' && rawV2ActiveEpochEventId.trim().length > 0
        ? rawV2ActiveEpochEventId.trim().slice(0, 128)
        : undefined
    const v2PendingInviteSecret =
      rawV2PendingInviteSecret &&
      typeof rawV2PendingInviteSecret === 'object' &&
      typeof rawV2PendingInviteSecret.inviteId === 'string' &&
      rawV2PendingInviteSecret.inviteId.trim().length > 0 &&
      isValidB64Key32(rawV2PendingInviteSecret.secretB64)
        ? {
            inviteId: rawV2PendingInviteSecret.inviteId.trim().slice(0, 32),
            secretB64: rawV2PendingInviteSecret.secretB64,
          }
        : undefined

    v2Fields = {
      encrypted: true,
      protocolVersion: 2,
      ...(v2Epoch !== undefined ? { v2Epoch } : {}),
      ...(v2EpochStartedAt !== undefined ? { v2EpochStartedAt } : {}),
      ...(v2EpochSecretB64 !== undefined ? { v2EpochSecretB64 } : {}),
      ...(cleanV2State ? { v2State: cleanV2State } : {}),
      ...(v2ActiveEpochEventId !== undefined ? { v2ActiveEpochEventId } : {}),
      ...(v2PendingInviteSecret ? { v2PendingInviteSecret } : {}),
    }
  } else if (protocolVersion === 1) {
    v2Fields = { protocolVersion: 1 }
  }

  return {
    ...base,
    channels: (Array.isArray(base.channels) ? base.channels : []).map((c) => ({
      id: c.id,
      name: c.name,
      ...(c.topic !== undefined ? { topic: c.topic } : {}),
    })),
    moderators: Array.isArray(base.moderators) ? base.moderators : [],
    bannedPubkeys: Array.isArray(base.bannedPubkeys) ? base.bannedPubkeys : [],
    relays: Array.isArray(base.relays) ? base.relays : [],
    unreadCount: 0,
    mentionCount: 0,
    ...v2Fields,
  }
}

function mergeEpochHistoryUnion(
  winner: ServerSummary,
  fallback: ServerSummary
): GroupEpochSecretEntry[] {
  const byEpoch = new Map<number, GroupEpochSecretEntry>()

  const insertEntry = (entry: GroupEpochSecretEntry, preferNew: boolean) => {
    if (!Number.isInteger(entry.epoch) || entry.epoch < 1 || !isValidB64Key32(entry.secretB64)) {
      return
    }
    const cleanStartedAt =
      typeof entry.startedAt === 'number' && Number.isFinite(entry.startedAt) && entry.startedAt >= 0
        ? Math.trunc(entry.startedAt)
        : 0
    const existing = byEpoch.get(entry.epoch)
    if (!existing) {
      byEpoch.set(entry.epoch, {
        epoch: entry.epoch,
        secretB64: entry.secretB64,
        startedAt: cleanStartedAt,
      })
      return
    }
    if (preferNew) {
      byEpoch.set(entry.epoch, {
        epoch: entry.epoch,
        secretB64: entry.secretB64,
        startedAt:
          cleanStartedAt > 0
            ? cleanStartedAt
            : existing.secretB64 === entry.secretB64
              ? existing.startedAt
              : 0,
      })
    } else if (existing.startedAt === 0 && cleanStartedAt > 0 && existing.secretB64 === entry.secretB64) {
      byEpoch.set(entry.epoch, { ...existing, startedAt: cleanStartedAt })
    }
  }

  for (const entry of fallback.v2State?.epochHistory ?? []) {
    insertEntry(entry, false)
  }
  if (
    typeof fallback.v2Epoch === 'number' &&
    Number.isInteger(fallback.v2Epoch) &&
    fallback.v2Epoch >= 1 &&
    isValidB64Key32(fallback.v2EpochSecretB64)
  ) {
    insertEntry(
      {
        epoch: fallback.v2Epoch,
        secretB64: fallback.v2EpochSecretB64,
        startedAt: fallback.v2EpochStartedAt ?? 0,
      },
      false
    )
  }

  for (const entry of winner.v2State?.epochHistory ?? []) {
    insertEntry(entry, true)
  }
  if (
    typeof winner.v2Epoch === 'number' &&
    Number.isInteger(winner.v2Epoch) &&
    winner.v2Epoch >= 1 &&
    isValidB64Key32(winner.v2EpochSecretB64)
  ) {
    insertEntry(
      {
        epoch: winner.v2Epoch,
        secretB64: winner.v2EpochSecretB64,
        startedAt: winner.v2EpochStartedAt ?? 0,
      },
      !byEpoch.has(winner.v2Epoch)
    )
  }

  return Array.from(byEpoch.values()).sort((x, y) => x.epoch - y.epoch)
}

function compareSyncedV2ServerSummaries(
  a: ServerSummary,
  aRecUpdatedAt: number,
  b: ServerSummary,
  bRecUpdatedAt: number
): number {
  const epochA = a.v2State?.epoch ?? a.v2Epoch ?? 0
  const epochB = b.v2State?.epoch ?? b.v2Epoch ?? 0
  if (epochB !== epochA) return epochB - epochA

  // At the same epoch, a full `v2State` always supersedes a compacted summary without `v2State`.
  const hasStateA = a.v2State ? 1 : 0
  const hasStateB = b.v2State ? 1 : 0
  if (hasStateB !== hasStateA) return hasStateB - hasStateA

  const revA = a.v2State?.rev ?? a.rev ?? 0
  const revB = b.v2State?.rev ?? b.rev ?? 0
  if (revB !== revA) return revB - revA

  const stateUpdA = a.v2State?.updatedAt ?? a.v2EpochStartedAt ?? 0
  const stateUpdB = b.v2State?.updatedAt ?? b.v2EpochStartedAt ?? 0
  if (stateUpdB !== stateUpdA) return stateUpdB - stateUpdA

  if (bRecUpdatedAt !== aRecUpdatedAt) return bRecUpdatedAt - aRecUpdatedAt

  const evCmp = (b.v2ActiveEpochEventId ?? '').localeCompare(a.v2ActiveEpochEventId ?? '')
  if (evCmp !== 0) return evCmp

  const secCmp = (b.v2EpochSecretB64 ?? '').localeCompare(a.v2EpochSecretB64 ?? '')
  if (secCmp !== 0) return secCmp

  return b.name.localeCompare(a.name)
}

/**
 * Commutatively merges two synced `ServerSummary` copies for the same server ID:
 * - v2 (`protocolVersion === 2`) always supersedes legacy v1 for the same `server.id`.
 * - Between two v2 records, higher `(v2Epoch, v2State.rev, v2State.updatedAt)` wins canonically,
 *   while a compacted summary without `v2State` at the same or older epoch never overwrites a
 *   full `v2State`, `v2EpochSecretB64` is always preserved, and `epochHistory` is merged as a union.
 */
export function mergeSyncedServerSummaries(
  aRaw: ServerSummary,
  bRaw: ServerSummary,
  aRecUpdatedAt = 0,
  bRecUpdatedAt = 0
): ServerSummary {
  const a = stripServerRuntimeCounts(aRaw)
  const b = stripServerRuntimeCounts(bRaw)
  const aIsV2 = a.protocolVersion === 2
  const bIsV2 = b.protocolVersion === 2

  if (aIsV2 && !bIsV2) {
    return stripServerRuntimeCounts({
      ...a,
      encryptionKeyB64: a.encryptionKeyB64 ?? b.encryptionKeyB64,
    })
  }
  if (!aIsV2 && bIsV2) {
    return stripServerRuntimeCounts({
      ...b,
      encryptionKeyB64: b.encryptionKeyB64 ?? a.encryptionKeyB64,
    })
  }

  if (aIsV2 && bIsV2) {
    const cmp = compareSyncedV2ServerSummaries(a, aRecUpdatedAt, b, bRecUpdatedAt)
    const winner = cmp > 0 ? b : a
    const fallback = cmp > 0 ? a : b
    const mergedEpochHistory = mergeEpochHistoryUnion(winner, fallback)

    const winnerEpoch = winner.v2State?.epoch ?? winner.v2Epoch ?? 0
    const fallbackEpoch = fallback.v2State?.epoch ?? fallback.v2Epoch ?? 0

    let mergedV2State: SecureGroupStateV2 | undefined
    if (winner.v2State) {
      mergedV2State = {
        ...winner.v2State,
        epochHistory: mergedEpochHistory,
      }
    } else if (fallback.v2State && fallback.v2State.epoch >= winnerEpoch) {
      // Never overwrite a full `v2State` with `undefined` from a compacted summary at the same or older epoch.
      mergedV2State = {
        ...fallback.v2State,
        epochHistory: mergedEpochHistory,
      }
    }

    const v2Epoch = mergedV2State?.epoch ?? winner.v2Epoch ?? fallback.v2Epoch
    const v2EpochStartedAt =
      mergedV2State?.epochStartedAt ?? winner.v2EpochStartedAt ?? fallback.v2EpochStartedAt
    const v2EpochSecretB64 =
      mergedEpochHistory.find((entry) => entry.epoch === v2Epoch)?.secretB64 ??
      winner.v2EpochSecretB64 ??
      fallback.v2EpochSecretB64
    const v2ActiveEpochEventId =
      winner.v2ActiveEpochEventId ??
      (winnerEpoch === fallbackEpoch ? fallback.v2ActiveEpochEventId : undefined)
    const v2PendingInviteSecret =
      winner.v2PendingInviteSecret ??
      (!winner.v2State && winnerEpoch === fallbackEpoch
        ? fallback.v2PendingInviteSecret
        : undefined)

    const founderPubkey =
      winner.founderPubkey || mergedV2State?.founderPubkey || fallback.founderPubkey
    const relays =
      winner.relays.length > 0
        ? winner.relays
        : mergedV2State && mergedV2State.relays.length > 0
          ? mergedV2State.relays
          : fallback.relays
    const channels =
      winner.channels.length > 0
        ? winner.channels
        : mergedV2State && mergedV2State.channels.length > 0
          ? mergedV2State.channels
          : fallback.channels

    return stripServerRuntimeCounts({
      ...winner,
      founderPubkey,
      relays,
      channels,
      encrypted: true,
      encryptionKeyB64: winner.encryptionKeyB64 ?? fallback.encryptionKeyB64,
      protocolVersion: 2,
      ...(v2Epoch !== undefined ? { v2Epoch } : {}),
      ...(v2EpochStartedAt !== undefined ? { v2EpochStartedAt } : {}),
      ...(v2EpochSecretB64 !== undefined ? { v2EpochSecretB64 } : {}),
      ...(mergedV2State ? { v2State: mergedV2State } : {}),
      ...(v2ActiveEpochEventId !== undefined ? { v2ActiveEpochEventId } : {}),
      ...(v2PendingInviteSecret ? { v2PendingInviteSecret } : {}),
    })
  }

  const bWins =
    b.rev > a.rev ||
    (b.rev === a.rev &&
      (bRecUpdatedAt > aRecUpdatedAt ||
        (bRecUpdatedAt === aRecUpdatedAt && b.name.localeCompare(a.name) > 0)))
  const winner = bWins ? b : a
  const fallback = bWins ? a : b
  return stripServerRuntimeCounts({
    ...winner,
    encryptionKeyB64: winner.encryptionKeyB64 ?? fallback.encryptionKeyB64,
  })
}

function areServersEqual(a: ServerSummary | undefined, b: ServerSummary | undefined): boolean {
  if (!a && !b) return true
  if (!a || !b) return false
  return JSON.stringify(stripServerRuntimeCounts(a)) === JSON.stringify(stripServerRuntimeCounts(b))
}

function areStringListsEqual(a: readonly string[], b: readonly string[]): boolean {
  if (a.length !== b.length) return false
  for (let i = 0; i < a.length; i += 1) {
    if (a[i] !== b[i]) return false
  }
  return true
}

function sanitizeServerOrder(raw: unknown): SyncedServerOrderState {
  if (!isRecord(raw)) return { updatedAt: 0, ids: [] }
  const updatedAt =
    typeof raw.updatedAt === 'number' && Number.isFinite(raw.updatedAt) && raw.updatedAt > 0
      ? Math.floor(raw.updatedAt)
      : 0
  const ids: string[] = []
  if (Array.isArray(raw.ids)) {
    const seen = new Set<string>()
    for (const item of raw.ids) {
      if (typeof item !== 'string') continue
      const clean = item.trim().slice(0, 160)
      if (!clean || seen.has(clean)) continue
      seen.add(clean)
      ids.push(clean)
      if (ids.length >= 128) break
    }
  }
  return { updatedAt, ids }
}

export function sanitizeSyncedDevicesMap(raw: unknown): Record<string, SyncedDeviceRecord> {
  if (!isRecord(raw)) return {}
  const entries: SyncedDeviceRecord[] = []
  const seen = new Set<string>()

  for (const [rawKey, val] of Object.entries(raw)) {
    if (!isRecord(val)) continue
    const keyId = rawKey.trim()
    const fieldId = typeof val.deviceId === 'string' ? val.deviceId.trim() : ''
    const deviceId = keyId || fieldId
    if (!deviceId || deviceId.length > 64 || seen.has(deviceId)) continue
    seen.add(deviceId)

    const rawLabel = typeof val.label === 'string' ? val.label.trim().slice(0, 48) : ''
    const label = rawLabel || 'Agnostr Device'
    const lastSyncedAt =
      typeof val.lastSyncedAt === 'number' && Number.isFinite(val.lastSyncedAt) && val.lastSyncedAt > 0
        ? Math.floor(val.lastSyncedAt)
        : 0
    const updatedAt =
      typeof val.updatedAt === 'number' && Number.isFinite(val.updatedAt) && val.updatedAt > 0
        ? Math.floor(val.updatedAt)
        : 0
    const removedAt =
      typeof val.removedAt === 'number' && Number.isFinite(val.removedAt) && val.removedAt > 0
        ? Math.floor(val.removedAt)
        : undefined

    entries.push({
      deviceId,
      label,
      lastSyncedAt,
      updatedAt,
      ...(removedAt !== undefined ? { removedAt } : {}),
    })
  }

  entries.sort((a, b) => {
    const recencyA = Math.max(a.updatedAt, a.lastSyncedAt, a.removedAt ?? 0)
    const recencyB = Math.max(b.updatedAt, b.lastSyncedAt, b.removedAt ?? 0)
    return recencyB - recencyA || a.deviceId.localeCompare(b.deviceId)
  })

  const out: Record<string, SyncedDeviceRecord> = {}
  for (const rec of entries.slice(0, MAX_SYNCED_DEVICES)) {
    out[rec.deviceId] = rec
  }
  return out
}

function arePinnedListsEqual(a: readonly PinnedChannel[], b: readonly PinnedChannel[]): boolean {
  if (a.length !== b.length) return false
  for (let i = 0; i < a.length; i += 1) {
    if (a[i].geohash !== b[i].geohash || (a[i].label ?? '') !== (b[i].label ?? '')) {
      return false
    }
  }
  return true
}

export interface LocalSyncSnapshot {
  joinedServers: ServerSummary[]
  trustedPubkeys: TrustedPeerEntry[]
  blockedPubkeys: string[]
  blockedPeerNames?: Record<string, string>
  pinnedChannels: PinnedChannel[]
  dmClearedAt: Record<string, number>
  dmReadAt?: Record<string, number>
  lightningAddress: string | null
  nickname: string
  peerNotes: Record<string, string>
  dmPeerNames: Record<string, SyncedDmPeerNameRecord>
}

const MAX_SYNCED_DM_READ_AT = 500

function capPeerTimestampMap(
  map: Record<string, number>,
  maxEntries = MAX_SYNCED_DM_READ_AT
): { capped: Record<string, number>; trimmed: boolean } {
  const normalized = new Map<string, number>()
  for (const [rawPk, rawTs] of Object.entries(map)) {
    const pk = rawPk.trim().toLowerCase()
    if (!/^[0-9a-f]{64}$/.test(pk) || typeof rawTs !== 'number' || !Number.isFinite(rawTs) || rawTs <= 0) {
      continue
    }
    const ts = Math.floor(rawTs)
    if ((normalized.get(pk) ?? 0) < ts) {
      normalized.set(pk, ts)
    }
  }
  const entries = Array.from(normalized.entries())
  if (entries.length <= maxEntries) {
    return { capped: Object.fromEntries(entries), trimmed: false }
  }
  entries.sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
  return {
    capped: Object.fromEntries(entries.slice(0, maxEntries)),
    trimmed: true,
  }
}

function capSyncedDmPeerNames(
  map: Record<string, SyncedDmPeerNameRecord>
): { capped: Record<string, SyncedDmPeerNameRecord>; trimmed: boolean } {
  const entries = Object.entries(map)
  if (entries.length <= MAX_SYNCED_DM_PEER_NAMES) {
    return { capped: map, trimmed: false }
  }
  entries.sort((a, b) => b[1].updatedAt - a[1].updatedAt || a[0].localeCompare(b[0]))
  const capped: Record<string, SyncedDmPeerNameRecord> = {}
  for (const [pk, rec] of entries.slice(0, MAX_SYNCED_DM_PEER_NAMES)) {
    capped[pk] = rec
  }
  return { capped, trimmed: true }
}

/**
 * Reconciles current local app state into our timestamped CRDT journal.
 * When `isInitialSeed` is true (first time populating CRDT for this key), empty collections stay at
 * `updatedAt = 0` so a brand-new sibling device adopts existing remote state instead of overwriting it.
 */
export function reconcileLocalSnapshotIntoCrdt(
  prev: DeviceSyncCrdtState,
  snapshot: LocalSyncSnapshot,
  nowMs: number,
  isInitialSeed: boolean
): { crdt: DeviceSyncCrdtState; changed: boolean } {
  let changed = false

  // 1. Servers (LWW-Element-Set with leftAt tombstones; E2EE virtual groups only)
  const nextServers: Record<string, SyncedServerRecord> = {}
  for (const [id, rec] of Object.entries(prev.servers)) {
    if (rec.joinedAt > rec.leftAt && rec.summary && !isSupportedEncryptedGroupSummary(rec.summary)) {
      changed = true
      continue
    }
    nextServers[id] = rec
  }
  const currentServerMap = new Map<string, ServerSummary>()
  for (const s of snapshot.joinedServers) {
    if (!isSupportedEncryptedGroupSummary(s)) continue
    currentServerMap.set(s.id, stripServerRuntimeCounts(s))
  }

  for (const [id, cleanSummary] of currentServerMap.entries()) {
    const existing = nextServers[id]
    if (!existing || existing.leftAt >= existing.joinedAt) {
      const joinedAt = existing
        ? Math.max(nowMs, existing.leftAt + 1, cleanSummary.joinedAt || 0)
        : Math.max(cleanSummary.joinedAt || nowMs, 1)
      nextServers[id] = {
        id,
        joinedAt,
        leftAt: existing?.leftAt ?? 0,
        updatedAt: nowMs,
        summary: cleanSummary,
      }
      changed = true
    } else if (!areServersEqual(existing.summary, cleanSummary)) {
      let nextSummary = cleanSummary
      if (existing.summary?.protocolVersion === 2 && cleanSummary.protocolVersion === 2) {
        const mergedHistory = mergeEpochHistoryUnion(cleanSummary, existing.summary)
        const incomingEpoch = cleanSummary.v2State?.epoch ?? cleanSummary.v2Epoch ?? 0
        const existingEpoch = existing.summary.v2State?.epoch ?? existing.summary.v2Epoch ?? 0
        if (cleanSummary.v2State) {
          nextSummary = stripServerRuntimeCounts({
            ...cleanSummary,
            v2State: {
              ...cleanSummary.v2State,
              epochHistory: mergedHistory,
            },
          })
        } else if (existing.summary.v2State && existing.summary.v2State.epoch >= incomingEpoch) {
          nextSummary = stripServerRuntimeCounts({
            ...cleanSummary,
            v2State: {
              ...existing.summary.v2State,
              epochHistory: mergedHistory,
            },
            v2EpochSecretB64:
              cleanSummary.v2EpochSecretB64 ?? existing.summary.v2EpochSecretB64,
          })
        } else if (!cleanSummary.v2EpochSecretB64 && existing.summary.v2EpochSecretB64 && incomingEpoch <= existingEpoch) {
          nextSummary = stripServerRuntimeCounts({
            ...cleanSummary,
            v2EpochSecretB64: existing.summary.v2EpochSecretB64,
          })
        }
      }
      if (!areServersEqual(existing.summary, nextSummary)) {
        nextServers[id] = {
          ...existing,
          updatedAt: Math.max(nowMs, existing.updatedAt + 1),
          summary: nextSummary,
        }
        changed = true
      }
    }
  }

  if (!isInitialSeed) {
    for (const [id, rec] of Object.entries(nextServers)) {
      if (rec.joinedAt > rec.leftAt && !currentServerMap.has(id)) {
        nextServers[id] = {
          id,
          joinedAt: rec.joinedAt,
          leftAt: Math.max(nowMs, rec.joinedAt + 1),
          updatedAt: nowMs,
          summary: undefined,
        }
        changed = true
      }
    }
  }

  // 1b. Joined Servers custom order (LWW register)
  const prevOrder = prev.serverOrder ?? { updatedAt: 0, ids: [] }
  const nextOrderIds: string[] = []
  const seenOrderIds = new Set<string>()
  for (const s of snapshot.joinedServers) {
    const id = typeof s.id === 'string' ? s.id.trim().slice(0, 160) : ''
    if (!id || seenOrderIds.has(id)) continue
    seenOrderIds.add(id)
    nextOrderIds.push(id)
    if (nextOrderIds.length >= 128) break
  }
  let nextServerOrder: SyncedServerOrderState = prevOrder
  if (!areStringListsEqual(prevOrder.ids, nextOrderIds)) {
    const updatedAt = isInitialSeed
      ? nextOrderIds.length > 0
        ? 1
        : 0
      : Math.max(nowMs, prevOrder.updatedAt + 1)
    nextServerOrder = {
      updatedAt,
      ids: nextOrderIds,
    }
    changed = true
  }

  // 2. Trusted Peers (LWW-Element-Set)
  const nextTrusted: Record<string, SyncedTrustedRecord> = { ...prev.trusted }
  const currentTrustedMap = new Map<string, TrustedPeerEntry>()
  for (const entry of snapshot.trustedPubkeys) {
    const pk = entry.pubkey.toLowerCase()
    if (/^[0-9a-f]{64}$/.test(pk)) {
      currentTrustedMap.set(pk, entry)
    }
  }

  for (const [pk, entry] of currentTrustedMap.entries()) {
    const existing = nextTrusted[pk]
    if (!existing || existing.removedAt >= existing.addedAt) {
      const addedAt = existing
        ? Math.max(nowMs, existing.removedAt + 1, entry.addedAt || 0)
        : Math.max(entry.addedAt || nowMs, 1)
      nextTrusted[pk] = {
        pubkey: pk,
        npub: entry.npub || encodeNpubSafe(pk),
        label: entry.label,
        addedAt,
        removedAt: existing?.removedAt ?? 0,
        updatedAt: nowMs,
      }
      changed = true
    } else if ((existing.label ?? '') !== (entry.label ?? '')) {
      nextTrusted[pk] = {
        ...existing,
        label: entry.label,
        updatedAt: Math.max(nowMs, existing.updatedAt + 1),
      }
      changed = true
    }
  }

  if (!isInitialSeed) {
    for (const [pk, rec] of Object.entries(nextTrusted)) {
      if (rec.addedAt > rec.removedAt && !currentTrustedMap.has(pk)) {
        nextTrusted[pk] = {
          ...rec,
          removedAt: Math.max(nowMs, rec.addedAt + 1),
          updatedAt: nowMs,
        }
        changed = true
      }
    }
  }

  // 3. Blocked Peers (LWW-Element-Set with optional preserved label)
  const cleanBlockedLabel = (raw: unknown): string | undefined => {
    if (typeof raw !== 'string') return undefined
    const trimmed = raw.trim().slice(0, 64)
    return trimmed || undefined
  }
  const nextBlocked: Record<string, SyncedBlockedRecord> = { ...prev.blocked }
  const currentBlockedSet = new Set<string>()
  for (const raw of snapshot.blockedPubkeys) {
    const pk = raw.toLowerCase()
    if (/^[0-9a-f]{64}$/.test(pk)) currentBlockedSet.add(pk)
  }

  for (const pk of currentBlockedSet) {
    const existing = nextBlocked[pk]
    const incomingLabel = cleanBlockedLabel(snapshot.blockedPeerNames?.[pk])
    const existingLabel = cleanBlockedLabel(existing?.label)
    if (!existing || existing.removedAt >= existing.addedAt) {
      const resolvedLabel = incomingLabel ?? existingLabel
      nextBlocked[pk] = {
        pubkey: pk,
        ...(resolvedLabel ? { label: resolvedLabel } : {}),
        addedAt: existing ? Math.max(nowMs, existing.removedAt + 1) : nowMs,
        removedAt: existing?.removedAt ?? 0,
      }
      changed = true
    } else if (incomingLabel && incomingLabel !== existingLabel) {
      nextBlocked[pk] = {
        ...existing,
        label: incomingLabel,
      }
      changed = true
    }
  }

  if (!isInitialSeed) {
    for (const [pk, rec] of Object.entries(nextBlocked)) {
      if (rec.addedAt > rec.removedAt && !currentBlockedSet.has(pk)) {
        nextBlocked[pk] = {
          pubkey: pk,
          addedAt: rec.addedAt,
          removedAt: Math.max(nowMs, rec.addedAt + 1),
        }
        changed = true
      }
    }
  }

  // 4. Pin membership merges per channel; order remains a last-writer register.
  const nextPinned = reconcileSyncedPins(prev.pinned, snapshot.pinnedChannels, nowMs, isInitialSeed)
  if (nextPinned !== prev.pinned) changed = true

  // 5. DM Cleared-At tombstones (per-peer max timestamp)
  const nextDmCleared: Record<string, number> = { ...prev.dmClearedAt }
  for (const [rawPk, ts] of Object.entries(snapshot.dmClearedAt)) {
    const pk = rawPk.toLowerCase()
    if (!/^[0-9a-f]{64}$/.test(pk) || typeof ts !== 'number' || !Number.isFinite(ts) || ts <= 0) {
      continue
    }
    const cleanTs = Math.floor(ts)
    if ((nextDmCleared[pk] ?? 0) < cleanTs) {
      nextDmCleared[pk] = cleanTs
      changed = true
    }
  }

  // 5b. DM Read-At watermarks (per-peer monotonic max timestamp, capped at 500 entries)
  const rawNextDmReadAt: Record<string, number> = { ...(prev.dmReadAt ?? {}) }
  for (const [rawPk, ts] of Object.entries(snapshot.dmReadAt ?? {})) {
    const pk = rawPk.toLowerCase()
    if (!/^[0-9a-f]{64}$/.test(pk) || typeof ts !== 'number' || !Number.isFinite(ts) || ts <= 0) {
      continue
    }
    const cleanTs = Math.floor(ts)
    if ((rawNextDmReadAt[pk] ?? 0) < cleanTs) {
      rawNextDmReadAt[pk] = cleanTs
      changed = true
    }
  }
  const { capped: nextDmReadAt, trimmed: dmReadAtTrimmed } = capPeerTimestampMap(rawNextDmReadAt)
  if (dmReadAtTrimmed) {
    changed = true
  }

  // 6. Lightning Address (`lud16`) LWW scalar
  let nextLud16 = prev.lud16
  const normalizedLud16 = snapshot.lightningAddress?.trim() || null
  if (normalizedLud16 !== prev.lud16.value) {
    const updatedAt =
      isInitialSeed && normalizedLud16 === null
        ? 0
        : Math.max(nowMs, prev.lud16.updatedAt + 1)
    nextLud16 = {
      value: normalizedLud16,
      updatedAt,
    }
    changed = true
  }

  // 7. Display Nickname LWW scalar
  // On initial seed, stamp auto-anon as 0 and any pre-existing local name as 1 (NOT nowMs)
  // so a stale pre-import local name beats an empty/auto-anon remote (0) while yielding to
  // any real explicitly saved synced nickname checkpoint (updatedAt > 1).
  let nextNickname = prev.nickname
  const cleanNick = snapshot.nickname.trim().slice(0, 32)
  if (cleanNick !== prev.nickname.value) {
    const updatedAt = isInitialSeed
      ? isAutoAnonNickname(cleanNick)
        ? 0
        : 1
      : Math.max(nowMs, prev.nickname.updatedAt + 1)
    nextNickname = {
      value: cleanNick,
      updatedAt,
    }
    changed = true
  }

  // 8. Private Peer Notes (LWW-Map with `text: ''` deletion tombstones)
  const nextPeerNotes: Record<string, SyncedPeerNoteRecord> = { ...(prev.peerNotes ?? {}) }
  const currentPeerNotesMap = new Map<string, string>()
  for (const [rawPk, rawText] of Object.entries(snapshot.peerNotes)) {
    const pk = rawPk.trim().toLowerCase()
    if (!/^[0-9a-f]{64}$/.test(pk) || typeof rawText !== 'string') continue
    const clean = rawText.trim().slice(0, 400)
    if (clean) {
      currentPeerNotesMap.set(pk, clean)
    }
  }

  for (const [pk, cleanText] of currentPeerNotesMap.entries()) {
    const existing = nextPeerNotes[pk]
    if (!existing || existing.text !== cleanText) {
      nextPeerNotes[pk] = {
        text: cleanText,
        updatedAt: Math.max(nowMs, (existing?.updatedAt ?? 0) + 1),
      }
      changed = true
    }
  }

  if (!isInitialSeed) {
    for (const [pk, rec] of Object.entries(nextPeerNotes)) {
      if (rec.text.length > 0 && !currentPeerNotesMap.has(pk)) {
        nextPeerNotes[pk] = {
          text: '',
          updatedAt: Math.max(nowMs, rec.updatedAt + 1),
        }
        changed = true
      }
    }
  }

  // 9. Active DM Peer Names (compact LWW-Map for real non-generic names, pruned on block/close)
  const nextDmPeerNames: Record<string, SyncedDmPeerNameRecord> = { ...(prev.dmPeerNames ?? {}) }
  const activeSnapshotDmNamePks = new Set<string>()
  for (const [rawPk, rec] of Object.entries(snapshot.dmPeerNames ?? {})) {
    const pk = rawPk.trim().toLowerCase()
    if (!/^[0-9a-f]{64}$/.test(pk) || currentBlockedSet.has(pk) || !rec) continue
    const cleanName = typeof rec.name === 'string' ? rec.name.trim().slice(0, 32) : ''
    if (isAutoAnonNickname(cleanName)) continue
    const recUpdatedAt =
      typeof rec.updatedAt === 'number' && Number.isFinite(rec.updatedAt) && rec.updatedAt > 0
        ? Math.floor(rec.updatedAt)
        : Math.max(nowMs, 1)
    const clearedMs = (nextDmCleared[pk] ?? 0) * 1000
    if (clearedMs > 0 && clearedMs >= recUpdatedAt) continue

    activeSnapshotDmNamePks.add(pk)
    const existing = nextDmPeerNames[pk]
    if (!existing) {
      nextDmPeerNames[pk] = {
        name: cleanName,
        updatedAt: Math.max(recUpdatedAt, 1),
      }
      changed = true
    } else if (existing.name !== cleanName) {
      nextDmPeerNames[pk] = {
        name: cleanName,
        updatedAt: Math.max(nowMs, recUpdatedAt, existing.updatedAt + 1),
      }
      changed = true
    }
  }

  for (const [pk, rec] of Object.entries(nextDmPeerNames)) {
    const clearedSec = nextDmCleared[pk] ?? 0
    const clearedMs = clearedSec * 1000
    const isStaleAfterClear = clearedMs > 0 && clearedMs >= rec.updatedAt
    const isClosedThread = !isInitialSeed && !activeSnapshotDmNamePks.has(pk) && clearedSec > 0
    if (
      currentBlockedSet.has(pk) ||
      isAutoAnonNickname(rec.name) ||
      isStaleAfterClear ||
      isClosedThread
    ) {
      delete nextDmPeerNames[pk]
      changed = true
    }
  }

  const { capped: cappedDmPeerNames, trimmed: dmNamesTrimmed } =
    capSyncedDmPeerNames(nextDmPeerNames)
  if (dmNamesTrimmed) {
    changed = true
  }

  if (!changed) {
    return { crdt: prev, changed: false }
  }

  return {
    crdt: {
      v: 1,
      servers: nextServers,
      serverOrder: nextServerOrder,
      trusted: nextTrusted,
      blocked: nextBlocked,
      pinned: nextPinned,
      dmClearedAt: nextDmCleared,
      dmReadAt: nextDmReadAt,
      lud16: nextLud16,
      nickname: nextNickname,
      peerNotes: nextPeerNotes,
      dmPeerNames: cappedDmPeerNames,
      devices: sanitizeSyncedDevicesMap(prev.devices),
    },
    changed: true,
  }
}

export type CrdtMergeDiff = DeviceSyncMergeDiff

/**
 * Commutative, idempotent, conflict-free CRDT merge between two same-key devices.
 * Guarantees tombstones (`leftAt`, `removedAt`, `dmClearedAt`, empty peer note) win cleanly without resurrection.
 */
export function mergeCrdtStates(
  local: DeviceSyncCrdtState,
  remote: DeviceSyncCrdtState
): { merged: DeviceSyncCrdtState; changed: boolean; diff: CrdtMergeDiff } {
  const diff: CrdtMergeDiff = {
    serversChanged: false,
    serverOrderChanged: false,
    trustedChanged: false,
    blockedChanged: false,
    pinnedChanged: false,
    dmClearedChanged: false,
    dmReadAtChanged: false,
    lud16Changed: false,
    nicknameChanged: false,
    peerNotesChanged: false,
    dmPeerNamesChanged: false,
    devicesChanged: false,
    itemsUpdated: 0,
  }

  // 1. Merge Servers (E2EE virtual groups only; drop legacy public or NIP-29 records)
  const mergedServers: Record<string, SyncedServerRecord> = {}
  const serverIds = new Set([...Object.keys(local.servers), ...Object.keys(remote.servers)])
  for (const id of serverIds) {
    const rawA = local.servers[id]
    const rawB = remote.servers[id]
    const a =
      rawA && !(rawA.joinedAt > rawA.leftAt && rawA.summary && !isSupportedEncryptedGroupSummary(rawA.summary))
        ? rawA
        : undefined
    const b =
      rawB && !(rawB.joinedAt > rawB.leftAt && rawB.summary && !isSupportedEncryptedGroupSummary(rawB.summary))
        ? rawB
        : undefined
    if (!a && !b) {
      if (rawA) diff.serversChanged = true
      continue
    }
    if (a && !b) {
      mergedServers[id] = a
      continue
    }
    if (!a && b) {
      mergedServers[id] = b
      diff.serversChanged = true
      diff.itemsUpdated += 1
      continue
    }
    if (!a || !b) continue

    const joinedAt = Math.max(a.joinedAt, b.joinedAt)
    const leftAt = Math.max(a.leftAt, b.leftAt)
    const updatedAt = Math.max(a.updatedAt, b.updatedAt)

    let summary: ServerSummary | undefined
    if (joinedAt > leftAt) {
      if (a.summary && !b.summary) {
        summary = stripServerRuntimeCounts(a.summary)
      } else if (!a.summary && b.summary) {
        summary = stripServerRuntimeCounts(b.summary)
      } else if (a.summary && b.summary) {
        summary = mergeSyncedServerSummaries(a.summary, b.summary, a.updatedAt, b.updatedAt)
      }
    }

    const nextRec: SyncedServerRecord = {
      id,
      joinedAt,
      leftAt,
      updatedAt,
      summary,
    }
    mergedServers[id] = nextRec

    const wasActive = a.joinedAt > a.leftAt && Boolean(a.summary)
    const nowActive = joinedAt > leftAt && Boolean(summary)
    if (
      wasActive !== nowActive ||
      joinedAt !== a.joinedAt ||
      leftAt !== a.leftAt ||
      !areServersEqual(a.summary, summary)
    ) {
      diff.serversChanged = true
      diff.itemsUpdated += 1
    }
  }

  // 1b. Merge Joined Servers Custom Order (LWW register)
  const localServerOrder = local.serverOrder ?? { updatedAt: 0, ids: [] }
  const remoteServerOrder = remote.serverOrder ?? { updatedAt: 0, ids: [] }
  const mergedServerOrder: SyncedServerOrderState =
    (remoteServerOrder.updatedAt > localServerOrder.updatedAt ||
      (remoteServerOrder.updatedAt > 0 && remoteServerOrder.updatedAt === localServerOrder.updatedAt &&
        JSON.stringify(remoteServerOrder.ids) > JSON.stringify(localServerOrder.ids)))
      ? {
          updatedAt: remoteServerOrder.updatedAt,
          ids: [...remoteServerOrder.ids],
        }
      : {
          updatedAt: localServerOrder.updatedAt,
          ids: [...localServerOrder.ids],
        }
  const localActiveServerIds = extractActiveServers(local).map((s) => s.id)
  const mergedActiveServerIds = extractActiveServers({
    ...local,
    servers: mergedServers,
    serverOrder: mergedServerOrder,
  }).map((s) => s.id)
  if (!areStringListsEqual(localActiveServerIds, mergedActiveServerIds)) {
    diff.serversChanged = true
    diff.serverOrderChanged = true
    diff.itemsUpdated += 1
  } else if (
    mergedServerOrder.updatedAt !== localServerOrder.updatedAt ||
    !areStringListsEqual(localServerOrder.ids, mergedServerOrder.ids)
  ) {
    diff.serverOrderChanged = true
  }

  // 2. Merge Blocked Peers (preserving non-empty saved label; never letting empty label overwrite)
  const pickBlockedLabel = (raw: unknown): string | undefined => {
    if (typeof raw !== 'string') return undefined
    const clean = raw.trim().slice(0, 64)
    return clean || undefined
  }
  const mergedBlocked: Record<string, SyncedBlockedRecord> = {}
  const blockedKeys = new Set([...Object.keys(local.blocked), ...Object.keys(remote.blocked)])
  for (const pk of blockedKeys) {
    const a = local.blocked[pk]
    const b = remote.blocked[pk]
    if (a && !b) {
      mergedBlocked[pk] = a
      continue
    }
    if (!a && b) {
      const bLabel = b.addedAt > b.removedAt ? pickBlockedLabel(b.label) : undefined
      mergedBlocked[pk] = {
        pubkey: pk,
        ...(bLabel ? { label: bLabel } : {}),
        addedAt: b.addedAt,
        removedAt: b.removedAt,
      }
      diff.blockedChanged = true
      diff.itemsUpdated += 1
      continue
    }
    if (!a || !b) continue

    const addedAt = Math.max(a.addedAt, b.addedAt)
    const removedAt = Math.max(a.removedAt, b.removedAt)
    const aLabel = pickBlockedLabel(a.label)
    const bLabel = pickBlockedLabel(b.label)
    const mergedLabel =
      addedAt > removedAt
        ? b.addedAt > a.addedAt
          ? (bLabel ?? aLabel)
          : (aLabel ?? bLabel)
        : undefined
    mergedBlocked[pk] = {
      pubkey: pk,
      ...(mergedLabel ? { label: mergedLabel } : {}),
      addedAt,
      removedAt,
    }
    if (addedAt !== a.addedAt || removedAt !== a.removedAt || mergedLabel !== aLabel) {
      diff.blockedChanged = true
      diff.itemsUpdated += 1
    }
  }

  // 3. Merge Trusted Peers (respecting newer block events)
  const mergedTrusted: Record<string, SyncedTrustedRecord> = {}
  const trustedKeys = new Set([...Object.keys(local.trusted), ...Object.keys(remote.trusted)])
  for (const pk of trustedKeys) {
    const a = local.trusted[pk]
    const b = remote.trusted[pk]
    if (a && !b) {
      mergedTrusted[pk] = a
      continue
    }
    if (!a && b) {
      mergedTrusted[pk] = b
      diff.trustedChanged = true
      diff.itemsUpdated += 1
      continue
    }
    if (!a || !b) continue

    const addedAt = Math.max(a.addedAt, b.addedAt)
    const removedAt = Math.max(a.removedAt, b.removedAt)
    const updatedAt = Math.max(a.updatedAt, b.updatedAt)
    const label =
      b.updatedAt > a.updatedAt ? (b.label ?? a.label) : (a.label ?? b.label)
    const npub = a.npub || b.npub || encodeNpubSafe(pk)

    mergedTrusted[pk] = { pubkey: pk, npub, label, addedAt, removedAt, updatedAt }
    if (
      addedAt !== a.addedAt ||
      removedAt !== a.removedAt ||
      (label ?? '') !== (a.label ?? '')
    ) {
      diff.trustedChanged = true
      diff.itemsUpdated += 1
    }
  }

  // If a peer is actively blocked at a timestamp >= their trust timestamp, ensure untrusted locally
  for (const [pk, bRec] of Object.entries(mergedBlocked)) {
    if (bRec.addedAt > bRec.removedAt) {
      const tRec = mergedTrusted[pk]
      if (tRec && tRec.addedAt > tRec.removedAt && bRec.addedAt >= tRec.addedAt) {
        mergedTrusted[pk] = {
          ...tRec,
          removedAt: Math.max(tRec.removedAt, bRec.addedAt),
        }
        diff.trustedChanged = true
      }
    }
  }

  // 4. Merge per-channel pin adds/removals, with an independent layout order.
  const mergedPinned = mergeSyncedPins(local.pinned, remote.pinned)
  if (!arePinnedListsEqual(local.pinned.items, mergedPinned.items)) {
    diff.pinnedChanged = true
    diff.itemsUpdated += 1
  }

  // 5. Merge DM Cleared-At Tombstones (per-peer max)
  const mergedDmCleared: Record<string, number> = { ...local.dmClearedAt }
  for (const [rawPk, ts] of Object.entries(remote.dmClearedAt)) {
    const pk = rawPk.toLowerCase()
    if (!/^[0-9a-f]{64}$/.test(pk) || typeof ts !== 'number' || !Number.isFinite(ts) || ts <= 0) {
      continue
    }
    const cleanTs = Math.floor(ts)
    if ((mergedDmCleared[pk] ?? 0) < cleanTs) {
      mergedDmCleared[pk] = cleanTs
      diff.dmClearedChanged = true
      diff.itemsUpdated += 1
    }
  }

  // 5b. Merge DM Read-At Watermarks (per-peer monotonic max, capped at 500 newest-first)
  const localDmReadAt = capPeerTimestampMap(local.dmReadAt ?? {}).capped
  const rawMergedDmReadAt: Record<string, number> = { ...localDmReadAt }
  for (const [rawPk, ts] of Object.entries(remote.dmReadAt ?? {})) {
    const pk = rawPk.toLowerCase()
    if (!/^[0-9a-f]{64}$/.test(pk) || typeof ts !== 'number' || !Number.isFinite(ts) || ts <= 0) {
      continue
    }
    const cleanTs = Math.floor(ts)
    if ((rawMergedDmReadAt[pk] ?? 0) < cleanTs) {
      rawMergedDmReadAt[pk] = cleanTs
    }
  }
  const { capped: mergedDmReadAt } = capPeerTimestampMap(rawMergedDmReadAt)
  for (const [pk, ts] of Object.entries(mergedDmReadAt)) {
    if ((localDmReadAt[pk] ?? 0) < ts) {
      diff.dmReadAtChanged = true
      diff.itemsUpdated += 1
    }
  }

  // 6. Merge Lightning Address (`lud16`) LWW scalar
  let mergedLud16 = local.lud16
  if (
    remote.lud16.updatedAt > local.lud16.updatedAt ||
    (remote.lud16.updatedAt > 0 && remote.lud16.updatedAt === local.lud16.updatedAt &&
      remote.lud16.value !== local.lud16.value &&
      (remote.lud16.value === null || (local.lud16.value !== null && remote.lud16.value > local.lud16.value)))
  ) {
    mergedLud16 = { ...remote.lud16 }
    if (mergedLud16.value !== local.lud16.value) {
      diff.lud16Changed = true
      diff.itemsUpdated += 1
    }
  }

  // 7. Merge Display Nickname LWW scalar
  let mergedNickname = local.nickname
  if (
    remote.nickname.value.trim().length > 0 &&
    (remote.nickname.updatedAt > local.nickname.updatedAt ||
      (remote.nickname.updatedAt > 0 && remote.nickname.updatedAt === local.nickname.updatedAt &&
        remote.nickname.value > local.nickname.value))
  ) {
    mergedNickname = {
      value: remote.nickname.value.trim().slice(0, 32),
      updatedAt: remote.nickname.updatedAt,
    }
    if (mergedNickname.value !== local.nickname.value) {
      diff.nicknameChanged = true
      diff.itemsUpdated += 1
    }
  }

  // 8. Merge Private Peer Notes (LWW per pubkey with deterministic tie-break)
  const localNotes = local.peerNotes ?? {}
  const remoteNotes = remote.peerNotes ?? {}
  const mergedPeerNotes: Record<string, SyncedPeerNoteRecord> = {}
  const noteKeys = new Set([...Object.keys(localNotes), ...Object.keys(remoteNotes)])
  for (const rawPk of noteKeys) {
    const pk = rawPk.toLowerCase()
    if (!/^[0-9a-f]{64}$/.test(pk)) continue
    const a = localNotes[rawPk]
    const b = remoteNotes[rawPk]
    if (a && !b) {
      mergedPeerNotes[pk] = a
      continue
    }
    if (!a && b) {
      mergedPeerNotes[pk] = b
      diff.peerNotesChanged = true
      diff.itemsUpdated += 1
      continue
    }
    if (!a || !b) continue

    const bWins =
      b.updatedAt > a.updatedAt ||
      (b.updatedAt === a.updatedAt && b.text > a.text)
    const winner = bWins ? b : a
    mergedPeerNotes[pk] = winner
    if (winner.text !== a.text || winner.updatedAt !== a.updatedAt) {
      diff.peerNotesChanged = true
      diff.itemsUpdated += 1
    }
  }

  // 9. Merge Active DM Peer Names (LWW real non-generic names, pruned by active blocks & dmClearedAt)
  const localDmNames = local.dmPeerNames ?? {}
  const remoteDmNames = remote.dmPeerNames ?? {}
  const rawMergedDmNames: Record<string, SyncedDmPeerNameRecord> = {}
  const dmNameKeys = new Set([
    ...Object.keys(localDmNames).map((k) => k.toLowerCase()),
    ...Object.keys(remoteDmNames).map((k) => k.toLowerCase()),
  ])

  for (const pk of dmNameKeys) {
    if (!/^[0-9a-f]{64}$/.test(pk)) continue
    const rawA = localDmNames[pk]
    const rawB = remoteDmNames[pk]
    const bRec = mergedBlocked[pk]
    const isBlocked = Boolean(bRec && bRec.addedAt > bRec.removedAt)
    const clearedMs = (mergedDmCleared[pk] ?? 0) * 1000

    const validA =
      !isBlocked &&
      rawA &&
      !isAutoAnonNickname(rawA.name) &&
      !(clearedMs > 0 && clearedMs >= rawA.updatedAt)
        ? { name: rawA.name.trim().slice(0, 32), updatedAt: Math.floor(rawA.updatedAt) }
        : null
    const validB =
      !isBlocked &&
      rawB &&
      !isAutoAnonNickname(rawB.name) &&
      !(clearedMs > 0 && clearedMs >= rawB.updatedAt)
        ? { name: rawB.name.trim().slice(0, 32), updatedAt: Math.floor(rawB.updatedAt) }
        : null

    if (!validA && !validB) {
      if (rawA) {
        diff.dmPeerNamesChanged = true
      }
      continue
    }
    if (validA && !validB) {
      rawMergedDmNames[pk] = validA
      continue
    }
    if (!validA && validB) {
      rawMergedDmNames[pk] = validB
      diff.dmPeerNamesChanged = true
      diff.itemsUpdated += 1
      continue
    }
    if (!validA || !validB) continue

    const bWins =
      validB.updatedAt > validA.updatedAt ||
      (validB.updatedAt === validA.updatedAt && validB.name > validA.name)
    const winner = bWins ? validB : validA
    rawMergedDmNames[pk] = winner
    if (winner.name !== validA.name || winner.updatedAt !== validA.updatedAt) {
      diff.dmPeerNamesChanged = true
      diff.itemsUpdated += 1
    }
  }

  const { capped: mergedDmPeerNames } = capSyncedDmPeerNames(rawMergedDmNames)
  for (const pk of Object.keys(localDmNames)) {
    if (!mergedDmPeerNames[pk.toLowerCase()]) {
      diff.dmPeerNamesChanged = true
      break
    }
  }

  // 10. Merge Synced Devices Registry (LWW by updatedAt, max lastSyncedAt, sticky removedAt tombstones)
  const localDevices = sanitizeSyncedDevicesMap(local.devices)
  const remoteDevices = sanitizeSyncedDevicesMap(remote.devices)
  const rawMergedDevices: Record<string, SyncedDeviceRecord> = {}
  const deviceIds = new Set([...Object.keys(localDevices), ...Object.keys(remoteDevices)])
  for (const id of deviceIds) {
    const a = localDevices[id]
    const b = remoteDevices[id]
    if (a && !b) {
      rawMergedDevices[id] = a
      continue
    }
    if (!a && b) {
      rawMergedDevices[id] = b
      diff.devicesChanged = true
      if ((b.removedAt ?? 0) < b.updatedAt) {
        diff.itemsUpdated += 1
      }
      continue
    }
    if (!a || !b) continue

    const lastSyncedAt = Math.max(a.lastSyncedAt, b.lastSyncedAt)
    const updatedAt = Math.max(a.updatedAt, b.updatedAt)
    const maxRemovedAt = Math.max(a.removedAt ?? 0, b.removedAt ?? 0)
    const bWinsLabel =
      b.updatedAt > a.updatedAt || (b.updatedAt === a.updatedAt && b.label > a.label)
    const label = (bWinsLabel ? b.label : a.label) || a.label || b.label || 'Agnostr Device'

    const nextRec: SyncedDeviceRecord = {
      deviceId: id,
      label,
      lastSyncedAt,
      updatedAt,
      ...(maxRemovedAt > 0 ? { removedAt: maxRemovedAt } : {}),
    }
    rawMergedDevices[id] = nextRec

    const wasActive = (a.removedAt ?? 0) < a.updatedAt
    const nowActive = (nextRec.removedAt ?? 0) < nextRec.updatedAt
    if (
      nextRec.label !== a.label ||
      nextRec.lastSyncedAt !== a.lastSyncedAt ||
      nextRec.updatedAt !== a.updatedAt ||
      (nextRec.removedAt ?? 0) !== (a.removedAt ?? 0)
    ) {
      diff.devicesChanged = true
      if (wasActive !== nowActive || nextRec.label !== a.label) {
        diff.itemsUpdated += 1
      }
    }
  }
  const mergedDevices = sanitizeSyncedDevicesMap(rawMergedDevices)
  for (const id of Object.keys(localDevices)) {
    if (!mergedDevices[id]) {
      diff.devicesChanged = true
      break
    }
  }

  const changed =
    diff.serversChanged ||
    Boolean(diff.serverOrderChanged) ||
    diff.trustedChanged ||
    diff.blockedChanged ||
    mergedPinned !== local.pinned ||
    diff.dmClearedChanged ||
    Boolean(diff.dmReadAtChanged) ||
    mergedLud16 !== local.lud16 ||
    mergedNickname !== local.nickname ||
    diff.peerNotesChanged ||
    diff.dmPeerNamesChanged ||
    Boolean(diff.devicesChanged)

  return {
    merged: {
      v: 1,
      servers: mergedServers,
      serverOrder: mergedServerOrder,
      trusted: mergedTrusted,
      blocked: mergedBlocked,
      pinned: mergedPinned,
      dmClearedAt: mergedDmCleared,
      dmReadAt: mergedDmReadAt,
      lud16: mergedLud16,
      nickname: mergedNickname,
      peerNotes: mergedPeerNotes,
      dmPeerNames: mergedDmPeerNames,
      devices: mergedDevices,
    },
    changed,
    diff,
  }
}

export function extractActiveServers(crdt: DeviceSyncCrdtState): ServerSummary[] {
  const orderIds = crdt.serverOrder?.ids ?? []
  const orderIndex = new Map<string, number>()
  for (let i = 0; i < orderIds.length; i += 1) {
    if (!orderIndex.has(orderIds[i])) {
      orderIndex.set(orderIds[i], i)
    }
  }
  return Object.values(crdt.servers)
    .filter(
      (r): r is SyncedServerRecord & { summary: ServerSummary } =>
        r.joinedAt > r.leftAt && isSupportedEncryptedGroupSummary(r.summary)
    )
    .sort((a, b) => {
      const idxA = orderIndex.get(a.id)
      const idxB = orderIndex.get(b.id)
      if (idxA !== undefined && idxB !== undefined) return idxA - idxB
      if (idxA !== undefined) return -1
      if (idxB !== undefined) return 1
      return b.joinedAt - a.joinedAt
    })
    .map((r) => r.summary)
}

export function extractActiveTrusted(crdt: DeviceSyncCrdtState): TrustedPeerEntry[] {
  return Object.values(crdt.trusted)
    .filter((r) => r.addedAt > r.removedAt)
    .sort((a, b) => b.addedAt - a.addedAt)
    .map((r) => ({
      pubkey: r.pubkey,
      npub: r.npub || encodeNpubSafe(r.pubkey),
      label: r.label,
      addedAt: r.addedAt,
    }))
}

export function extractActiveBlocked(crdt: DeviceSyncCrdtState): string[] {
  return Object.values(crdt.blocked)
    .filter((r) => r.addedAt > r.removedAt)
    .sort((a, b) => a.pubkey.localeCompare(b.pubkey))
    .map((r) => r.pubkey)
}

export function extractActiveBlockedPeerNames(crdt: DeviceSyncCrdtState): Record<string, string> {
  const out: Record<string, string> = {}
  for (const r of Object.values(crdt.blocked)) {
    if (r.addedAt <= r.removedAt) continue
    const clean = typeof r.label === 'string' ? r.label.trim().slice(0, 64) : ''
    if (clean) {
      out[r.pubkey.toLowerCase()] = clean
    }
  }
  return out
}

export function extractActivePeerNotes(crdt: DeviceSyncCrdtState): Record<string, string> {
  const out: Record<string, string> = {}
  const entries = Object.entries(crdt.peerNotes ?? {})
  entries.sort((a, b) => b[1].updatedAt - a[1].updatedAt)
  let count = 0
  for (const [rawPk, rec] of entries) {
    if (count >= 500) break
    const pk = rawPk.trim().toLowerCase()
    if (!/^[0-9a-f]{64}$/.test(pk) || typeof rec?.text !== 'string') continue
    const clean = rec.text.trim().slice(0, 400)
    if (!clean) continue
    out[pk] = clean
    count += 1
  }
  return out
}

export function extractActiveDmPeerNames(crdt: DeviceSyncCrdtState): Record<string, string> {
  const out: Record<string, string> = {}
  const entries = Object.entries(crdt.dmPeerNames ?? {})
  entries.sort((a, b) => b[1].updatedAt - a[1].updatedAt || a[0].localeCompare(b[0]))
  let count = 0
  for (const [rawPk, rec] of entries) {
    if (count >= MAX_SYNCED_DM_PEER_NAMES) break
    const pk = rawPk.trim().toLowerCase()
    if (!/^[0-9a-f]{64}$/.test(pk) || !rec || typeof rec.name !== 'string') continue
    const bRec = crdt.blocked[pk]
    if (bRec && bRec.addedAt > bRec.removedAt) continue
    const clearedMs = (crdt.dmClearedAt[pk] ?? 0) * 1000
    if (clearedMs > 0 && clearedMs >= rec.updatedAt) continue
    const clean = rec.name.trim().slice(0, 32)
    if (isAutoAnonNickname(clean)) continue
    out[pk] = clean
    count += 1
  }
  return out
}

export function extractActiveSyncedDevices(
  crdt: DeviceSyncCrdtState,
  selfDeviceId?: string
): SyncedDeviceRecord[] {
  const selfId = selfDeviceId?.trim() ?? ''
  return Object.values(sanitizeSyncedDevicesMap(crdt.devices))
    .filter((rec) => {
      if (selfId && rec.deviceId === selfId) return false
      return (rec.removedAt ?? 0) < rec.updatedAt
    })
    .sort(
      (a, b) =>
        b.lastSyncedAt - a.lastSyncedAt ||
        b.updatedAt - a.updatedAt ||
        a.deviceId.localeCompare(b.deviceId)
    )
    .slice(0, MAX_SYNCED_DEVICES)
}

export function computeCrdtStateHash(crdt: DeviceSyncCrdtState): string {
  const notes = crdt.peerNotes ?? {}
  const dmNames = crdt.dmPeerNames ?? {}
  const devices = sanitizeSyncedDevicesMap(crdt.devices)
  const canonical = {
    servers: Object.keys(crdt.servers)
      .sort()
      .map((k) => {
        const s = crdt.servers[k]
        const sum = s.summary
        return [
          k,
          s.joinedAt,
          s.leftAt,
          sum?.rev ?? 0,
          sum?.name ?? '',
          sum?.channels.map((c) => c.id).join(',') ?? '',
          sum?.moderators.join(',') ?? '',
          sum?.bannedPubkeys.join(',') ?? '',
          ...(sum?.protocolVersion === 2
            ? [
                2,
                sum.v2State ? 1 : 0,
                sum.v2State?.epoch ?? sum.v2Epoch ?? 0,
                sum.v2State?.rev ?? 0,
                sum.v2State?.updatedAt ?? sum.v2EpochStartedAt ?? 0,
                sum.v2ActiveEpochEventId ?? '',
                (sum.v2State?.epochHistory ?? []).map((e) => e.epoch).join(','),
                sum.v2PendingInviteSecret?.inviteId ?? '',
              ]
            : []),
        ]
      }),
    serverOrder: [crdt.serverOrder?.updatedAt ?? 0, crdt.serverOrder?.ids ?? []],
    trusted: Object.keys(crdt.trusted)
      .sort()
      .map((k) => {
        const t = crdt.trusted[k]
        return [k, t.addedAt, t.removedAt, t.label ?? '']
      }),
    blocked: Object.keys(crdt.blocked)
      .sort()
      .map((k) => {
        const b = crdt.blocked[k]
        return [k, b.addedAt, b.removedAt, b.label ?? '']
      }),
    pinned: [crdt.pinned.updatedAt, crdt.pinned.items.map((p) => `${p.geohash}:${p.label ?? ''}`),
      crdt.pinned.order, Object.entries(crdt.pinned.records ?? {}).sort(([a],[b]) => a.localeCompare(b))
        .map(([k,r]) => [k,r.addedAt,r.removedAt,r.pinnedAt,r.label])],
    dmClearedAt: Object.keys(crdt.dmClearedAt)
      .sort()
      .map((k) => [k, crdt.dmClearedAt[k]]),
    dmReadAt: Object.keys(crdt.dmReadAt ?? {})
      .sort()
      .map((k) => [k, (crdt.dmReadAt ?? {})[k]]),
    lud16: [crdt.lud16.updatedAt, crdt.lud16.value ?? ''],
    nickname: [crdt.nickname.updatedAt, crdt.nickname.value],
    peerNotes: Object.keys(notes)
      .sort()
      .map((k) => [k, notes[k].updatedAt, notes[k].text]),
    dmPeerNames: Object.keys(dmNames)
      .sort()
      .map((k) => [k, dmNames[k].updatedAt, dmNames[k].name]),
    devices: Object.keys(devices)
      .sort()
      .map((k) => {
        const d = devices[k]
        return [k, d.label, d.lastSyncedAt, d.updatedAt, d.removedAt ?? 0]
      }),
  }
  return sha256ShortHex(JSON.stringify(canonical))
}

export function computeScopeDigest(
  messages: ReadonlyArray<{ id: string; createdAt: number }>
): DeviceSyncScopeDigest {
  let latestTs = 0
  const ids: string[] = []
  for (const m of messages) {
    if (!m.id) continue
    ids.push(m.id)
    if (m.createdAt > latestTs) latestTs = m.createdAt
  }
  ids.sort()
  return {
    count: ids.length,
    latestTs,
    hash: ids.length === 0 ? 'empty' : sha256ShortHex(ids.join('|')),
  }
}

/** ID digest remains compatible with older clients; the second digest tracks
 * precisely the monotonic metadata that current clients can merge. */
const dmVersionCache = new WeakMap<DmMessage, string>()
export function computeDmMessageVersion(m: DmMessage): string {
  const cached = dmVersionCache.get(m)
  if (cached !== undefined) return cached
  const reactions = (m.reactions ?? []).map(r => [r.emoji, [...r.pubkeys].sort(), r.reactedByMe])
  reactions.sort((a, b) => String(a[0]).localeCompare(String(b[0])))
  const hash = sha256ShortHex(JSON.stringify([m.id, m.wireId, m.replyToId, m.deliveryStatus, reactions]))
  dmVersionCache.set(m, hash)
  return hash
}

export function computeDmScopeDigest(messages: readonly DmMessage[]): DeviceSyncScopeDigest {
  return { ...computeScopeDigest(messages),
    versionsHash: sha256ShortHex(messages.map(computeDmMessageVersion).sort().join('|')) }
}

/** Sanitizes v2 metadata fields (`epoch`, `roleBadge`, `editedAt`, `editedBy`, `editedByModerator`) on a synced ServerMessage. */
export function sanitizeSyncedServerMessage(m: ServerMessage): ServerMessage {
  const {
    epoch: rawEpoch,
    roleBadge: rawRoleBadge,
    editedAt: rawEditedAt,
    editedBy: rawEditedBy,
    editedByModerator: rawEditedByModerator,
    ...rest
  } = m

  const epoch =
    typeof rawEpoch === 'number' && Number.isInteger(rawEpoch) && rawEpoch >= 1
      ? rawEpoch
      : undefined
  const roleBadge =
    rawRoleBadge &&
    typeof rawRoleBadge === 'object' &&
    typeof rawRoleBadge.id === 'string' &&
    rawRoleBadge.id.trim().length > 0 &&
    typeof rawRoleBadge.name === 'string' &&
    rawRoleBadge.name.trim().length > 0 &&
    typeof rawRoleBadge.color === 'string' &&
    rawRoleBadge.color.trim().length > 0
      ? {
          id: rawRoleBadge.id.trim().slice(0, 32),
          name: rawRoleBadge.name.trim().slice(0, 32),
          color: rawRoleBadge.color.trim().slice(0, 24),
        }
      : undefined
  const editedAt =
    typeof rawEditedAt === 'number' && Number.isFinite(rawEditedAt) && rawEditedAt > 0
      ? Math.trunc(rawEditedAt)
      : undefined
  const editedBy =
    typeof rawEditedBy === 'string' && /^[0-9a-f]{64}$/i.test(rawEditedBy.trim())
      ? rawEditedBy.trim().toLowerCase()
      : undefined
  const editedByModerator =
    typeof rawEditedByModerator === 'boolean' ? rawEditedByModerator : undefined

  return {
    ...rest,
    ...(epoch !== undefined ? { epoch } : {}),
    ...(roleBadge ? { roleBadge } : {}),
    ...(editedAt !== undefined ? { editedAt } : {}),
    ...(editedBy !== undefined ? { editedBy } : {}),
    ...(editedByModerator !== undefined ? { editedByModerator } : {}),
  }
}

function mergeServerMessageReactions(
  existing: ServerMessage['reactions'],
  incoming: ServerMessage['reactions']
): { reactions: ServerMessage['reactions']; changed: boolean } {
  if (!Array.isArray(incoming) || incoming.length === 0) {
    return { reactions: Array.isArray(existing) ? existing : [], changed: false }
  }
  const map = new Map<string, { emoji: string; pubkeys: Set<string>; reactedByMe: boolean }>()
  for (const r of Array.isArray(existing) ? existing : []) {
    if (!r || typeof r.emoji !== 'string' || !r.emoji) continue
    map.set(r.emoji, {
      emoji: r.emoji,
      pubkeys: new Set(Array.isArray(r.pubkeys) ? r.pubkeys.map((p) => p.toLowerCase()) : []),
      reactedByMe: Boolean(r.reactedByMe),
    })
  }
  let changed = false
  for (const r of incoming) {
    if (!r || typeof r.emoji !== 'string' || !r.emoji) continue
    const cur = map.get(r.emoji)
    const incomingPks = Array.isArray(r.pubkeys) ? r.pubkeys.map((p) => p.toLowerCase()) : []
    if (!cur) {
      map.set(r.emoji, {
        emoji: r.emoji,
        pubkeys: new Set(incomingPks),
        reactedByMe: Boolean(r.reactedByMe),
      })
      changed = true
    } else {
      for (const pk of incomingPks) {
        if (!cur.pubkeys.has(pk)) {
          cur.pubkeys.add(pk)
          changed = true
        }
      }
      if (r.reactedByMe && !cur.reactedByMe) {
        cur.reactedByMe = true
        changed = true
      }
    }
  }
  if (!changed) return { reactions: Array.isArray(existing) ? existing : [], changed: false }
  const merged = Array.from(map.values()).map((entry) => ({
    emoji: entry.emoji,
    count: entry.pubkeys.size,
    pubkeys: Array.from(entry.pubkeys),
    reactedByMe: entry.reactedByMe,
  }))
  return { reactions: merged, changed: true }
}

/**
 * Commutatively merges two copies of the same `ServerMessage` (matching `id`).
 * Higher `editedAt` always wins for `content`, `editedAt`, `editedBy`, and `editedByModerator`,
 * while preserving `epoch`, `roleBadge`, and reaction sets. Returns `null` when unchanged.
 */
export function mergeSyncedServerMessageRecord(
  existingRaw: ServerMessage,
  incomingRaw: ServerMessage
): ServerMessage | null {
  const existing = sanitizeSyncedServerMessage(existingRaw)
  const incoming = sanitizeSyncedServerMessage(incomingRaw)

  let changed = false
  let content = existing.content
  let editedAt = existing.editedAt
  let editedBy = existing.editedBy
  let editedByModerator = existing.editedByModerator

  const localEditedAt = existing.editedAt ?? 0
  const remoteEditedAt = incoming.editedAt ?? 0
  const incomingEditWins =
    remoteEditedAt > localEditedAt ||
    (remoteEditedAt > 0 &&
      remoteEditedAt === localEditedAt &&
      (Boolean(incoming.editedByModerator) !== Boolean(existing.editedByModerator)
        ? Boolean(incoming.editedByModerator)
        : (incoming.editedBy ?? '') !== (existing.editedBy ?? '')
          ? (incoming.editedBy ?? '') > (existing.editedBy ?? '')
          : incoming.content > existing.content))

  if (incomingEditWins) {
    if (
      content !== incoming.content ||
      editedAt !== incoming.editedAt ||
      editedBy !== incoming.editedBy ||
      editedByModerator !== incoming.editedByModerator
    ) {
      content = incoming.content
      editedAt = incoming.editedAt
      editedBy = incoming.editedBy
      editedByModerator = incoming.editedByModerator
      changed = true
    }
  }

  let epoch = existing.epoch
  if (epoch === undefined && incoming.epoch !== undefined) {
    epoch = incoming.epoch
    changed = true
  }

  let roleBadge = existing.roleBadge
  if (
    incoming.roleBadge &&
    (!existing.roleBadge ||
      (incomingEditWins &&
        (existing.roleBadge.id !== incoming.roleBadge.id ||
          existing.roleBadge.name !== incoming.roleBadge.name ||
          existing.roleBadge.color !== incoming.roleBadge.color)))
  ) {
    roleBadge = incoming.roleBadge
    changed = true
  }

  const { reactions, changed: reactionsChanged } = mergeServerMessageReactions(
    existing.reactions,
    incoming.reactions
  )
  if (reactionsChanged) {
    changed = true
  }

  if (!changed) return null

  return sanitizeSyncedServerMessage({
    ...existing,
    content,
    reactions,
    ...(epoch !== undefined ? { epoch } : {}),
    ...(roleBadge ? { roleBadge } : {}),
    ...(editedAt !== undefined ? { editedAt } : {}),
    ...(editedBy !== undefined ? { editedBy } : {}),
    ...(editedByModerator !== undefined ? { editedByModerator } : {}),
  })
}

/**
 * Merges incoming synced `ServerMessage` items into an existing channel message list,
 * adding missing IDs and applying higher-`editedAt` updates + v2 metadata preservation.
 */
export function mergeSyncedServerMessages(
  existing: readonly ServerMessage[],
  incoming: readonly ServerMessage[]
): { merged: ServerMessage[]; changedCount: number } {
  const byId = new Map<string, ServerMessage>()
  for (const m of existing) {
    if (!m || typeof m.id !== 'string' || !m.id) continue
    byId.set(m.id, sanitizeSyncedServerMessage(m))
  }

  let changedCount = 0
  for (const raw of incoming) {
    if (!raw || typeof raw.id !== 'string' || !raw.id) continue
    const clean = sanitizeSyncedServerMessage(raw)
    const cur = byId.get(clean.id)
    if (!cur) {
      byId.set(clean.id, clean)
      changedCount += 1
    } else {
      const updated = mergeSyncedServerMessageRecord(cur, clean)
      if (updated) {
        byId.set(clean.id, updated)
        changedCount += 1
      }
    }
  }

  if (changedCount === 0) {
    return { merged: [...existing], changedCount: 0 }
  }

  const merged = Array.from(byId.values()).sort(
    (a, b) => a.createdAt - b.createdAt || a.id.localeCompare(b.id)
  )
  return { merged, changedCount }
}

const serverVersionCache = new WeakMap<ServerMessage, string>()
export function computeServerMessageVersion(m: ServerMessage): string {
  const cached = serverVersionCache.get(m)
  if (cached !== undefined) return cached
  const reactions = (m.reactions ?? []).map((r) => [r.emoji, [...r.pubkeys].sort(), r.reactedByMe])
  reactions.sort((a, b) => String(a[0]).localeCompare(String(b[0])))
  const hash = sha256ShortHex(
    JSON.stringify([
      m.id,
      m.epoch ?? 0,
      m.roleBadge?.id ?? '',
      m.roleBadge?.name ?? '',
      m.roleBadge?.color ?? '',
      m.editedAt ?? 0,
      m.editedBy ?? '',
      Boolean(m.editedByModerator),
      m.editedAt ? m.content : '',
      reactions,
    ])
  )
  serverVersionCache.set(m, hash)
  return hash
}

export function computeServerScopeDigest(messages: readonly ServerMessage[]): DeviceSyncScopeDigest {
  return {
    ...computeScopeDigest(messages),
    versionsHash: sha256ShortHex(messages.map(computeServerMessageVersion).sort().join('|')),
  }
}

const SERVER_EDIT_TOKEN_SEP = '@e:'

export function encodeServerKnownToken(m: Pick<ServerMessage, 'id' | 'editedAt'>): string {
  const editedAt =
    typeof m.editedAt === 'number' && Number.isFinite(m.editedAt) && m.editedAt > 0
      ? Math.trunc(m.editedAt)
      : 0
  return editedAt > 0 ? `${m.id}${SERVER_EDIT_TOKEN_SEP}${editedAt}` : m.id
}

export function parseServerKnownTokens(tokens: readonly string[]): Map<string, number> {
  const map = new Map<string, number>()
  for (const raw of tokens) {
    if (typeof raw !== 'string' || !raw) continue
    const sepIdx = raw.lastIndexOf(SERVER_EDIT_TOKEN_SEP)
    if (sepIdx > 0) {
      const id = raw.slice(0, sepIdx)
      const parsedTs = Number.parseInt(raw.slice(sepIdx + SERVER_EDIT_TOKEN_SEP.length), 10)
      const ts = Number.isFinite(parsedTs) && parsedTs > 0 ? parsedTs : 0
      if ((map.get(id) ?? -1) < ts) {
        map.set(id, ts)
      }
    } else if (!map.has(raw)) {
      map.set(raw, 0)
    }
  }
  return map
}

/** Request groups fit on the wire even when dozens of threads have full histories. */
export function buildMessageRequestPackets(packet: DeviceSyncMsgReqPacket): DeviceSyncMsgReqPacket[] {
  const result: DeviceSyncMsgReqPacket[] = []
  let safeWantCallTranscripts = packet.wantCallTranscripts
  if (safeWantCallTranscripts) {
    const solo: DeviceSyncMsgReqPacket = {
      ...packet,
      scopes: [],
      wantAmail: undefined,
      wantCallTranscripts: safeWantCallTranscripts,
    }
    if (utf8ByteLength(JSON.stringify(solo)) > MAX_NIP44_CHUNK_BYTES) {
      const withoutDeleted = { knownHashes: safeWantCallTranscripts.knownHashes }
      if (
        utf8ByteLength(JSON.stringify({ ...solo, wantCallTranscripts: withoutDeleted })) <=
        MAX_NIP44_CHUNK_BYTES
      ) {
        safeWantCallTranscripts = withoutDeleted
      } else {
        safeWantCallTranscripts = { knownHashes: {} }
      }
    }
  }

  let next: DeviceSyncMsgReqPacket = {
    ...packet,
    scopes: [] as DeviceSyncScopeRequest[],
    ...(safeWantCallTranscripts ? { wantCallTranscripts: safeWantCallTranscripts } : {}),
  }
  for (const scope of packet.scopes) {
    const candidate = { ...next, scopes: [...next.scopes, scope] }
    if (
      next.scopes.length >= MAX_REQUEST_PACKET_SCOPES ||
      utf8ByteLength(JSON.stringify(candidate)) > MAX_NIP44_CHUNK_BYTES
    ) {
      if (next.scopes.length || next.wantAmail || next.wantCallTranscripts) result.push(next)
      next = {
        ...packet,
        scopes: [],
        wantAmail: undefined,
        wantCallTranscripts: undefined,
      }
    }
    const fallback = { ...scope, knownIds: [] }
    if (utf8ByteLength(JSON.stringify({ ...next, scopes: [...next.scopes, scope] })) <= MAX_NIP44_CHUNK_BYTES) {
      next.scopes.push(scope)
    } else if (utf8ByteLength(JSON.stringify({ ...next, scopes: [fallback] })) <= MAX_NIP44_CHUNK_BYTES) {
      next.scopes.push(fallback)
    }
  }
  if (next.scopes.length || next.wantAmail || next.wantCallTranscripts) result.push(next)
  return result
}

export function computeJsonDigest(value: unknown): string {
  try {
    return sha256ShortHex(JSON.stringify(value) ?? '')
  } catch {
    return 'err'
  }
}

function attachCallTranscriptsWithinBudget(
  target: DeviceSyncCrdtState,
  callTranscriptsInfo: SyncedCallTranscriptsState | null | undefined,
  maxBytes: number
): DeviceSyncCrdtState {
  if (!callTranscriptsInfo || !callTranscriptsInfo.payload) return target
  const { transcripts, deleted, updatedAt } = callTranscriptsInfo.payload
  const deletedCount = Object.keys(deleted).length
  if (transcripts.length === 0 && deletedCount === 0) return target

  // 1. Try full finalized call transcripts bundle first
  const fullCandidate: DeviceSyncCrdtState = {
    ...target,
    callTranscripts: callTranscriptsInfo,
  }
  if (utf8ByteLength(JSON.stringify(fullCandidate)) <= maxBytes) {
    return fullCandidate
  }

  // 2. Binary-search largest newest-first transcript prefix (+ active tombstones) that fits
  const buildTrimmedState = (keepCount: number): DeviceSyncCrdtState => {
    const kept = transcripts.slice(0, keepCount)
    const nextHash = computeCallTranscriptCollectionHash(kept, deleted)
    const trimmedPayload: CallTranscriptSyncPayload = {
      v: 1,
      updatedAt,
      collectionHash: nextHash,
      transcripts: kept,
      deleted,
    }
    return {
      ...target,
      callTranscripts: {
        updatedAt: callTranscriptsInfo.updatedAt,
        hash: nextHash,
        payload: trimmedPayload,
      },
    }
  }

  let lo = 0
  let hi = transcripts.length - 1
  let best: DeviceSyncCrdtState | null = null
  while (lo <= hi) {
    const mid = Math.floor((lo + hi) / 2)
    if (mid === 0 && deletedCount === 0) {
      lo = 1
      continue
    }
    const candidate = buildTrimmedState(mid)
    if (utf8ByteLength(JSON.stringify(candidate)) <= maxBytes) {
      best = candidate
      lo = mid + 1
    } else {
      hi = mid - 1
    }
  }

  // Never exceed maxBytes: omit callTranscripts if even the minimal bundle doesn't fit
  return best ?? target
}

/**
 * Fits a CRDT checkpoint (plus optional Amail snapshot,
 * bounded recent messages tail, and finalized 30-day call transcripts) within the budget
 * if possible. Core CRDT, Amail, and recentMessages remain protected; call transcripts
 * progressively trim oldest items or are omitted before ever causing a budget overflow.
 * An oversized core is returned unmodified so callers can surface an error instead of
 * silently discarding tombstones or other required profile state.
 */
export function fitCheckpointStateWithinBudget(
  crdt: DeviceSyncCrdtState,
  amailSnapshot: { updatedAt: number; hash: string; payload: unknown } | null,
  recentMessages?: SyncedRecentMessagesTail,
  maxBytes = MAX_NIP44_CHUNK_BYTES,
  callTranscriptsInfo?: SyncedCallTranscriptsState | null
): DeviceSyncCrdtState {
  const base: DeviceSyncCrdtState = {
    v: 1,
    servers: crdt.servers,
    serverOrder: crdt.serverOrder ?? { updatedAt: 0, ids: [] },
    trusted: crdt.trusted,
    blocked: crdt.blocked,
    pinned: crdt.pinned,
    dmClearedAt: crdt.dmClearedAt,
    ...(crdt.dmReadAt && Object.keys(crdt.dmReadAt).length > 0 ? { dmReadAt: crdt.dmReadAt } : {}),
    lud16: crdt.lud16,
    nickname: crdt.nickname,
    peerNotes: crdt.peerNotes ?? {},
    dmPeerNames: crdt.dmPeerNames ?? {},
    devices: sanitizeSyncedDevicesMap(crdt.devices),
  }

  const fitCore = (): DeviceSyncCrdtState => {
    // 1. Full (`base + amail + recentMessages`)
    let candidate: DeviceSyncCrdtState = {
      ...base,
      ...(amailSnapshot ? { amail: amailSnapshot } : {}),
      ...(recentMessages ? { recentMessages } : {}),
    }
    if (utf8ByteLength(JSON.stringify(candidate)) <= maxBytes) {
      return candidate
    }

    // 2. `base + amail + trimmedTail`
    if (recentMessages) {
      const trimmedTail: SyncedRecentMessagesTail = {}
      if (recentMessages.dm) {
        trimmedTail.dm = {}
        for (const [pk, entry] of Object.entries(recentMessages.dm).slice(0, 8)) {
          trimmedTail.dm[pk] = {
            peerNickname: entry.peerNickname,
            protocol: entry.protocol,
            messages: entry.messages.slice(-8),
          }
        }
      }
      if (recentMessages.server) {
        trimmedTail.server = {}
        for (const [k, msgs] of Object.entries(recentMessages.server).slice(0, 8)) {
          trimmedTail.server[k] = msgs.slice(-8)
        }
      }
      if (recentMessages.bitchat) {
        trimmedTail.bitchat = {}
        for (const [k, msgs] of Object.entries(recentMessages.bitchat).slice(0, 6)) {
          trimmedTail.bitchat[k] = msgs.slice(-8)
        }
      }
      candidate = {
        ...base,
        ...(amailSnapshot ? { amail: amailSnapshot } : {}),
        recentMessages: trimmedTail,
      }
      if (utf8ByteLength(JSON.stringify(candidate)) <= maxBytes) {
        return candidate
      }
    }

    // Drop the recent tail before dropping the Amail snapshot.
    if (amailSnapshot) {
      candidate = { ...base, amail: amailSnapshot }
      if (utf8ByteLength(JSON.stringify(candidate)) <= maxBytes) {
        return candidate
      }
    }

    if (recentMessages) {
      const tinyTail: SyncedRecentMessagesTail = {}
      if (recentMessages.dm) {
        tinyTail.dm = {}
        for (const [pk, entry] of Object.entries(recentMessages.dm).slice(0, 5)) {
          tinyTail.dm[pk] = {
            peerNickname: entry.peerNickname,
            protocol: entry.protocol,
            messages: entry.messages.slice(-5),
          }
        }
      }
      candidate = { ...base, recentMessages: tinyTail }
      if (utf8ByteLength(JSON.stringify(candidate)) <= maxBytes) {
        return candidate
      }
    }

    // Pure core CRDT state
    if (utf8ByteLength(JSON.stringify(base)) <= maxBytes) {
      return base
    }

    // Progressive 3-stage compaction for oversized v2 group caches so full `v2State` is
    // preserved whenever possible and encryption keys/epochs are never lost on mobile PWAs.
    const trimEpochHistoryForBudget = (
      epochHistory: readonly GroupEpochSecretEntry[],
      currentEpoch: number,
      maxEntries: number
    ): GroupEpochSecretEntry[] => {
      const sorted = [...epochHistory].sort((x, y) => x.epoch - y.epoch)
      const currentEntry = sorted.find((entry) => entry.epoch === currentEpoch)
      if (maxEntries <= 1) {
        return currentEntry ? [currentEntry] : sorted.slice(-1)
      }
      const tail = sorted.slice(-maxEntries)
      if (currentEntry && !tail.some((entry) => entry.epoch === currentEpoch)) {
        const replaced = [...tail.slice(1), currentEntry].sort((x, y) => x.epoch - y.epoch)
        return replaced
      }
      return tail
    }

    const resolveV2EpochSecret = (summary: ServerSummary): string | undefined => {
      const state = summary.v2State
      const targetEpoch = state?.epoch ?? summary.v2Epoch
      const fromHistory =
        targetEpoch !== undefined
          ? state?.epochHistory.find((entry) => entry.epoch === targetEpoch)?.secretB64
          : undefined
      if (isValidB64Key32(fromHistory)) return fromHistory
      if (isValidB64Key32(summary.v2EpochSecretB64)) return summary.v2EpochSecretB64
      return undefined
    }

    const compactV2Servers = (
      stage: 'stageA' | 'stageB' | 'stageC'
    ): Record<string, SyncedServerRecord> => {
      const out: Record<string, SyncedServerRecord> = {}
      for (const [id, rec] of Object.entries(base.servers)) {
        if (rec.summary?.protocolVersion === 2 && rec.summary.v2State) {
          const state = rec.summary.v2State
          const resolvedSecret = resolveV2EpochSecret(rec.summary)
          const guaranteedEpoch = state.epoch ?? rec.summary.v2Epoch
          const guaranteedStartedAt = state.epochStartedAt ?? rec.summary.v2EpochStartedAt

          if (stage === 'stageA') {
            out[id] = {
              ...rec,
              summary: {
                ...rec.summary,
                encrypted: true,
                protocolVersion: 2,
                ...(guaranteedEpoch !== undefined ? { v2Epoch: guaranteedEpoch } : {}),
                ...(guaranteedStartedAt !== undefined ? { v2EpochStartedAt: guaranteedStartedAt } : {}),
                ...(resolvedSecret !== undefined ? { v2EpochSecretB64: resolvedSecret } : {}),
                v2State: {
                  ...state,
                  auditLog: state.auditLog.slice(-15),
                  deletedMessageIds: state.deletedMessageIds.slice(-60),
                  messageEdits: {},
                  epochHistory: trimEpochHistoryForBudget(state.epochHistory, state.epoch, 8),
                },
              },
            }
          } else if (stage === 'stageB') {
            out[id] = {
              ...rec,
              summary: {
                ...rec.summary,
                encrypted: true,
                protocolVersion: 2,
                ...(guaranteedEpoch !== undefined ? { v2Epoch: guaranteedEpoch } : {}),
                ...(guaranteedStartedAt !== undefined ? { v2EpochStartedAt: guaranteedStartedAt } : {}),
                ...(resolvedSecret !== undefined ? { v2EpochSecretB64: resolvedSecret } : {}),
                v2State: {
                  ...state,
                  auditLog: [],
                  deletedMessageIds: [],
                  messageEdits: {},
                  invites: state.invites.filter((inv) => !inv.revokedAt),
                  epochHistory: trimEpochHistoryForBudget(state.epochHistory, state.epoch, 1),
                },
              },
            }
          } else {
            // Stage C (true emergency overflow only): strip `v2State` while guaranteeing all
            // credentials & routing fields remain intact so synced devices can send immediately
            // and re-hydrate full `v2State` from relays.
            const { v2State: _dropped, ...rest } = rec.summary
            void _dropped
            const guaranteedChannels =
              rest.channels.length > 0
                ? rest.channels
                : state.channels.map((c) => ({
                    id: c.id,
                    name: c.name,
                    ...(c.topic !== undefined ? { topic: c.topic } : {}),
                  }))
            out[id] = {
              ...rec,
              summary: {
                ...rest,
                encrypted: true,
                protocolVersion: 2,
                founderPubkey: rest.founderPubkey || state.founderPubkey,
                relays: rest.relays.length > 0 ? rest.relays : state.relays,
                channels: guaranteedChannels,
                ...(guaranteedEpoch !== undefined ? { v2Epoch: guaranteedEpoch } : {}),
                ...(guaranteedStartedAt !== undefined ? { v2EpochStartedAt: guaranteedStartedAt } : {}),
                ...(resolvedSecret !== undefined ? { v2EpochSecretB64: resolvedSecret } : {}),
              },
            }
          }
        } else {
          out[id] = rec
        }
      }
      return out
    }

    for (const stage of ['stageA', 'stageB', 'stageC'] as const) {
      const compactedBase: DeviceSyncCrdtState = {
        ...base,
        servers: compactV2Servers(stage),
      }
      if (utf8ByteLength(JSON.stringify(compactedBase)) <= maxBytes) {
        return compactedBase
      }
    }

    return base
  }

  const fittedCore = fitCore()
  if (utf8ByteLength(JSON.stringify(fittedCore)) > maxBytes) {
    return fittedCore
  }
  return attachCallTranscriptsWithinBudget(fittedCore, callTranscriptsInfo, maxBytes)
}

/**
 * Packs missing messages into strictly `< 48 KB` NIP-44-safe `sync-msg-chunk` packets.
 */
export function buildMessageChunkPackets(params: {
  deviceId: string
  targetDeviceId: string
  scopeKind: DeviceSyncMessageScopeKind
  scopeKey: string
  peerMeta?: { peerNickname?: string; protocol?: DmProtocol }
  messages: Array<DmMessage | ServerMessage | GeoMessage>
  maxBytes?: number
}): DeviceSyncMsgChunkPacket[] {
  const maxBytes = params.maxBytes ?? MAX_NIP44_CHUNK_BYTES
  if (params.messages.length === 0) return []

  const groups: Array<Array<DmMessage | ServerMessage | GeoMessage>> = []
  let current: Array<DmMessage | ServerMessage | GeoMessage> = []

  const ts = Date.now()
  const makeDraft = (
    slice: Array<DmMessage | ServerMessage | GeoMessage>,
    chunkIndex: number,
    totalChunks: number
  ): DeviceSyncMsgChunkPacket => ({
    v: 1,
    type: 'sync-msg-chunk',
    deviceId: params.deviceId,
    targetDeviceId: params.targetDeviceId,
    ts,
    chunkIndex,
    totalChunks,
    scopeKind: params.scopeKind,
    scopeKey: params.scopeKey,
    ...(params.peerMeta ? { peerMeta: params.peerMeta } : {}),
    messages: slice,
  })

  for (const msg of params.messages) {
    const candidate = [...current, msg]
    const draft = makeDraft(candidate, params.messages.length - 1, params.messages.length)
    if (utf8ByteLength(JSON.stringify(draft)) <= maxBytes) {
      current = candidate
      continue
    }
    if (current.length > 0) {
      groups.push(current)
      current = []
    }
    const singleDraft = makeDraft([msg], params.messages.length - 1, params.messages.length)
    if (utf8ByteLength(JSON.stringify(singleDraft)) <= maxBytes) {
      current = [msg]
    }
    // Single message exceeding 45 KB is skipped safely to avoid NIP-44 overflow
  }
  if (current.length > 0) {
    groups.push(current)
  }

  const totalChunks = groups.length
  return groups.map((slice, idx) => makeDraft(slice, idx, totalChunks))
}

/**
 * Splits a serialized Amail sync snapshot JSON string into `< 48 KB` NIP-44-safe chunk packets.
 */
export function buildAmailChunkPackets(params: {
  deviceId: string
  targetDeviceId: string
  transferId: string
  updatedAt: number
  hash: string
  payload: unknown
  maxChunkChars?: number
}): DeviceSyncAmailChunkPacket[] {
  const maxChunkChars = params.maxChunkChars ?? 28_000
  let serialized: string
  try {
    serialized = JSON.stringify(params.payload)
  } catch {
    return []
  }
  if (!serialized) return []

  const ts = Date.now()
  const packet = (data: string, chunkIndex: number, totalChunks: number): DeviceSyncAmailChunkPacket => ({
    v: 1, type: 'sync-amail-chunk', deviceId: params.deviceId, targetDeviceId: params.targetDeviceId,
    ts, transferId: params.transferId, updatedAt: params.updatedAt, hash: params.hash, chunkIndex, totalChunks, data,
  })
  const slices: string[] = []
  for (let offset = 0; offset < serialized.length;) {
    if (slices.length >= 64) return []
    let len = Math.max(1, Math.min(maxChunkChars, serialized.length - offset))
    while (utf8ByteLength(JSON.stringify(packet(serialized.slice(offset, offset + len), 63, 64))) > MAX_NIP44_CHUNK_BYTES) {
      if (len === 1) return []
      len = Math.floor(len / 2)
    }
    slices.push(serialized.slice(offset, offset + len))
    offset += len
  }
  return slices.map((data, idx) => packet(data, idx, slices.length))
}

/**
 * Splits a serialized delta call transcripts sync payload into `< 48 KB` NIP-44-safe chunk packets.
 */
export function buildCallTranscriptChunkPackets(params: {
  deviceId: string
  targetDeviceId: string
  transferId: string
  updatedAt: number
  hash: string
  payload: CallTranscriptSyncPayload
  maxChunkChars?: number
}): DeviceSyncCallTranscriptChunkPacket[] {
  const maxChunkChars = params.maxChunkChars ?? 28_000
  let serialized: string
  try {
    serialized = JSON.stringify(params.payload)
  } catch {
    return []
  }
  if (!serialized) return []

  const ts = Date.now()
  const packet = (
    data: string,
    chunkIndex: number,
    totalChunks: number
  ): DeviceSyncCallTranscriptChunkPacket => ({
    v: 1,
    type: 'sync-transcript-chunk',
    deviceId: params.deviceId,
    targetDeviceId: params.targetDeviceId,
    ts,
    transferId: params.transferId,
    updatedAt: params.updatedAt,
    hash: params.hash,
    chunkIndex,
    totalChunks,
    data,
  })
  const slices: string[] = []
  for (let offset = 0; offset < serialized.length; ) {
    if (slices.length >= 64) return []
    let len = Math.max(1, Math.min(maxChunkChars, serialized.length - offset))
    while (
      utf8ByteLength(JSON.stringify(packet(serialized.slice(offset, offset + len), 63, 64))) >
      MAX_NIP44_CHUNK_BYTES
    ) {
      if (len === 1) return []
      len = Math.floor(len / 2)
    }
    slices.push(serialized.slice(offset, offset + len))
    offset += len
  }
  return slices.map((data, idx) => packet(data, idx, slices.length))
}

/** Strictly NIP-44 v2 encrypt plaintext to our own master pubkey */
export async function encryptSelfPayload(
  plaintext: string,
  material: SigningKeyMaterial,
  allowExtensionPrompt = false
): Promise<string | null> {
  if (!material.pubkey || utf8ByteLength(plaintext) > 65_000) return null
  if (material.secretKey) {
    try {
      const convKey = nip44.v2.utils.getConversationKey(material.secretKey, material.pubkey)
      return nip44.v2.encrypt(plaintext, convKey)
    } catch {
      return null
    }
  }
  if (allowExtensionPrompt && material.mode === 'extension' && window.nostr?.nip44?.encrypt) {
    try {
      return await window.nostr.nip44.encrypt(material.pubkey, plaintext)
    } catch {
      return null
    }
  }
  return null
}

/** Strictly NIP-44 v2 decrypt self-encrypted ciphertext */
export async function decryptSelfPayload(
  ciphertext: string,
  material: SigningKeyMaterial,
  allowExtensionPrompt = false
): Promise<string | null> {
  if (!material.pubkey || !ciphertext) return null
  if (material.secretKey) {
    try {
      const convKey = nip44.v2.utils.getConversationKey(material.secretKey, material.pubkey)
      return nip44.v2.decrypt(ciphertext, convKey)
    } catch {
      return null
    }
  }
  if (allowExtensionPrompt && material.mode === 'extension' && window.nostr?.nip44?.decrypt) {
    try {
      return await window.nostr.nip44.decrypt(material.pubkey, ciphertext)
    } catch {
      return null
    }
  }
  return null
}

export async function buildSignedDeviceSyncEphemeralEvent(
  packet: DeviceSyncWirePacket,
  material: SigningKeyMaterial,
  allowExtensionPrompt = false
): Promise<VerifiedEvent | null> {
  // Older callers and cached packets must not put custody material back on the wire.
  if ((packet as { type: string }).type === 'sync-wallet-chunk') return null
  let safePacket: DeviceSyncWirePacket = packet
  if (packet.type === 'sync-state') {
    safePacket = { ...packet, state: projectWireState(packet.state) }
  } else if (packet.type === 'sync-hello') {
    const msgDigests = { ...packet.msgDigests } as typeof packet.msgDigests & { wallet?: unknown }
    delete msgDigests.wallet
    safePacket = { ...packet, msgDigests }
  } else if (packet.type === 'sync-msg-req') {
    const safeReq = { ...packet } as typeof packet & { wantWallet?: unknown }
    delete safeReq.wantWallet
    safePacket = safeReq
  }
  const plaintext = JSON.stringify(safePacket)
  if (utf8ByteLength(plaintext) > MAX_NIP44_CHUNK_BYTES) return null
  const ciphertext = await encryptSelfPayload(plaintext, material, allowExtensionPrompt)
  if (!ciphertext) return null

  const template: EventTemplate = {
    kind: KIND_DEVICE_SYNC_EPHEMERAL,
    created_at: Math.floor(Date.now() / 1000),
    tags: [
      ['p', material.pubkey.toLowerCase()],
      ['t', DEVICE_SYNC_TAG],
    ],
    content: ciphertext,
  }

  if (material.secretKey) {
    return finalizeEvent(template, material.secretKey)
  }
  if (allowExtensionPrompt && material.mode === 'extension' && window.nostr?.signEvent) {
    try {
      return await window.nostr.signEvent(template)
    } catch {
      return null
    }
  }
  return null
}

function projectWireState(state: DeviceSyncCrdtState): DeviceSyncCrdtState {
  return {
    v: 1, servers: state.servers, serverOrder: state.serverOrder, trusted: state.trusted,
    blocked: state.blocked, pinned: state.pinned, dmClearedAt: state.dmClearedAt,
    ...(state.dmReadAt && Object.keys(state.dmReadAt).length > 0 ? { dmReadAt: state.dmReadAt } : {}),
    lud16: state.lud16,
    nickname: state.nickname, peerNotes: state.peerNotes, dmPeerNames: state.dmPeerNames,
    devices: state.devices, amail: state.amail,
    ...(state.callTranscripts ? { callTranscripts: state.callTranscripts } : {}),
    recentMessages: state.recentMessages,
  }
}

export async function buildSignedDeviceSyncCheckpointEvent(
  state: DeviceSyncCrdtState,
  material: SigningKeyMaterial,
  allowExtensionPrompt = false,
  deviceId?: string
): Promise<VerifiedEvent | null> {
  const plaintext = JSON.stringify(projectWireState(state))
  if (utf8ByteLength(plaintext) > MAX_NIP44_CHUNK_BYTES) return null
  const ciphertext = await encryptSelfPayload(plaintext, material, allowExtensionPrompt)
  if (!ciphertext) return null

  const template: EventTemplate = {
    kind: KIND_DEVICE_SYNC_CHECKPOINT,
    created_at: Math.floor(Date.now() / 1000),
    tags: [
      ['d', deviceId ? deviceCheckpointAddress(material.pubkey, deviceId) : DEVICE_SYNC_CHECKPOINT_D_TAG],
      ['t', deviceId ? DEVICE_CHECKPOINT_TOPIC : DEVICE_SYNC_TAG],
    ],
    content: ciphertext,
  }

  if (material.secretKey) {
    return finalizeEvent(template, material.secretKey)
  }
  if (allowExtensionPrompt && material.mode === 'extension' && window.nostr?.signEvent) {
    try {
      return await window.nostr.signEvent(template)
    } catch {
      return null
    }
  }
  return null
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return Boolean(v) && typeof v === 'object' && !Array.isArray(v)
}

export function sanitizeRemoteCrdtState(raw: unknown): DeviceSyncCrdtState | null {
  if (!isRecord(raw) || raw.v !== 1) return null

  const servers: Record<string, SyncedServerRecord> = {}
  if (isRecord(raw.servers)) {
    for (const [id, val] of Object.entries(raw.servers)) {
      if (!id || !isRecord(val)) continue
      const joinedAt = typeof val.joinedAt === 'number' && Number.isFinite(val.joinedAt) ? val.joinedAt : 0
      const leftAt = typeof val.leftAt === 'number' && Number.isFinite(val.leftAt) ? val.leftAt : 0
      const updatedAt = typeof val.updatedAt === 'number' && Number.isFinite(val.updatedAt) ? val.updatedAt : 0
      let summary: ServerSummary | undefined
      if (joinedAt > leftAt) {
        if (!isRecord(val.summary)) continue
        const s = val.summary as unknown as ServerSummary
        if (
          typeof s.id === 'string' &&
          s.id === id &&
          s.kind === 'virtual' &&
          (s.encrypted === true ||
            s.protocolVersion === 2 ||
            Boolean(s.v2State) ||
            isValidB64Key32(s.v2EpochSecretB64)) &&
          typeof s.name === 'string' &&
          Array.isArray(s.channels)
        ) {
          summary = stripServerRuntimeCounts(s)
        } else {
          // Drop unsupported legacy NIP-29 or plaintext public groups
          continue
        }
      }
      servers[id] = { id, joinedAt, leftAt, updatedAt, summary }
    }
  }

  const trusted: Record<string, SyncedTrustedRecord> = {}
  if (isRecord(raw.trusted)) {
    for (const [rawPk, val] of Object.entries(raw.trusted)) {
      const pk = rawPk.toLowerCase()
      if (!/^[0-9a-f]{64}$/.test(pk) || !isRecord(val)) continue
      const addedAt = typeof val.addedAt === 'number' && Number.isFinite(val.addedAt) ? val.addedAt : 0
      const removedAt = typeof val.removedAt === 'number' && Number.isFinite(val.removedAt) ? val.removedAt : 0
      const updatedAt = typeof val.updatedAt === 'number' && Number.isFinite(val.updatedAt) ? val.updatedAt : 0
      trusted[pk] = {
        pubkey: pk,
        npub: typeof val.npub === 'string' && val.npub.startsWith('npub1') ? val.npub : encodeNpubSafe(pk),
        label: typeof val.label === 'string' && val.label.trim() ? val.label.trim().slice(0, 48) : undefined,
        addedAt,
        removedAt,
        updatedAt,
      }
    }
  }

  const blocked: Record<string, SyncedBlockedRecord> = {}
  if (isRecord(raw.blocked)) {
    for (const [rawPk, val] of Object.entries(raw.blocked)) {
      const pk = rawPk.toLowerCase()
      if (!/^[0-9a-f]{64}$/.test(pk) || !isRecord(val)) continue
      const addedAt = typeof val.addedAt === 'number' && Number.isFinite(val.addedAt) ? val.addedAt : 0
      const removedAt = typeof val.removedAt === 'number' && Number.isFinite(val.removedAt) ? val.removedAt : 0
      const label =
        typeof val.label === 'string' && val.label.trim() ? val.label.trim().slice(0, 64) : undefined
      blocked[pk] = { pubkey: pk, ...(label ? { label } : {}), addedAt, removedAt }
    }
  }

  const pinned = sanitizeSyncedPinnedState(raw.pinned)

  const dmClearedAt: Record<string, number> = {}
  if (isRecord(raw.dmClearedAt)) {
    for (const [rawPk, val] of Object.entries(raw.dmClearedAt)) {
      const pk = rawPk.toLowerCase()
      if (/^[0-9a-f]{64}$/.test(pk) && typeof val === 'number' && Number.isFinite(val) && val > 0) {
        dmClearedAt[pk] = Math.floor(val)
      }
    }
  }

  const dmReadAt = isRecord(raw.dmReadAt)
    ? capPeerTimestampMap(raw.dmReadAt as Record<string, number>).capped
    : {}

  const lud16 = isRecord(raw.lud16)
    ? {
        value: typeof raw.lud16.value === 'string' && raw.lud16.value.trim() ? raw.lud16.value.trim() : null,
        updatedAt:
          typeof raw.lud16.updatedAt === 'number' && Number.isFinite(raw.lud16.updatedAt)
            ? raw.lud16.updatedAt
            : 0,
      }
    : { value: null, updatedAt: 0 }

  const nickname = isRecord(raw.nickname)
    ? {
        value: typeof raw.nickname.value === 'string' ? raw.nickname.value.trim().slice(0, 32) : '',
        updatedAt:
          typeof raw.nickname.updatedAt === 'number' && Number.isFinite(raw.nickname.updatedAt)
            ? raw.nickname.updatedAt
            : 0,
      }
    : { value: '', updatedAt: 0 }

  const peerNotes: Record<string, SyncedPeerNoteRecord> = {}
  if (isRecord(raw.peerNotes)) {
    let count = 0
    for (const [rawPk, val] of Object.entries(raw.peerNotes)) {
      if (count >= 500) break
      const pk = rawPk.trim().toLowerCase()
      if (!/^[0-9a-f]{64}$/.test(pk) || !isRecord(val)) continue
      const text = typeof val.text === 'string' ? val.text.trim().slice(0, 400) : ''
      const updatedAt =
        typeof val.updatedAt === 'number' && Number.isFinite(val.updatedAt) ? val.updatedAt : 0
      peerNotes[pk] = { text, updatedAt }
      count += 1
    }
  }

  const rawDmPeerNames: Record<string, SyncedDmPeerNameRecord> = {}
  if (isRecord(raw.dmPeerNames)) {
    for (const [rawPk, val] of Object.entries(raw.dmPeerNames)) {
      const pk = rawPk.trim().toLowerCase()
      if (!/^[0-9a-f]{64}$/.test(pk) || !isRecord(val)) continue
      const name = typeof val.name === 'string' ? val.name.trim().slice(0, 32) : ''
      if (isAutoAnonNickname(name)) continue
      const updatedAt =
        typeof val.updatedAt === 'number' && Number.isFinite(val.updatedAt) && val.updatedAt > 0
          ? Math.floor(val.updatedAt)
          : 1
      rawDmPeerNames[pk] = { name, updatedAt }
    }
  }
  const { capped: dmPeerNames } = capSyncedDmPeerNames(rawDmPeerNames)

  // Explicitly ignore the legacy wallet snapshot. Older events may still exist on relays.
  let amail: DeviceSyncCrdtState['amail'] = undefined
  if (isRecord(raw.amail) && typeof raw.amail.hash === 'string') {
    amail = {
      updatedAt:
        typeof raw.amail.updatedAt === 'number' && Number.isFinite(raw.amail.updatedAt)
          ? raw.amail.updatedAt
          : 0,
      hash: raw.amail.hash,
      payload: raw.amail.payload,
    }
  }

  let callTranscripts: DeviceSyncCrdtState['callTranscripts'] = undefined
  if (
    isRecord(raw.callTranscripts) &&
    typeof raw.callTranscripts.hash === 'string' &&
    isRecord(raw.callTranscripts.payload) &&
    raw.callTranscripts.payload.v === 1
  ) {
    callTranscripts = {
      updatedAt:
        typeof raw.callTranscripts.updatedAt === 'number' &&
        Number.isFinite(raw.callTranscripts.updatedAt)
          ? raw.callTranscripts.updatedAt
          : 0,
      hash: raw.callTranscripts.hash.slice(0, 64),
      payload: raw.callTranscripts.payload as unknown as CallTranscriptSyncPayload,
    }
  }

  let recentMessages: SyncedRecentMessagesTail | undefined
  if (isRecord(raw.recentMessages)) {
    recentMessages = raw.recentMessages as SyncedRecentMessagesTail
  }

  const serverOrder = sanitizeServerOrder(raw.serverOrder)
  const devices = sanitizeSyncedDevicesMap(raw.devices)

  return {
    v: 1,
    servers,
    serverOrder,
    trusted,
    blocked,
    pinned,
    dmClearedAt,
    dmReadAt,
    lud16,
    nickname,
    peerNotes,
    dmPeerNames,
    devices,
    ...(amail ? { amail } : {}),
    ...(callTranscripts ? { callTranscripts } : {}),
    ...(recentMessages ? { recentMessages } : {}),
  }
}

export async function parseDeviceSyncEphemeralEvent(
  ev: NostrEvent,
  material: SigningKeyMaterial,
  allowExtensionPrompt = false
): Promise<DeviceSyncWirePacket | null> {
  if (ev.kind !== KIND_DEVICE_SYNC_EPHEMERAL) return null
  if (ev.pubkey.toLowerCase() !== material.pubkey.toLowerCase()) return null
  const nowSec = Math.floor(Date.now() / 1000)
  if (Math.abs(nowSec - ev.created_at) > MAX_EPHEMERAL_SYNC_AGE_SEC) return null
  if (!verifyEventCached(ev)) return null

  const plaintext = await decryptSelfPayload(ev.content, material, allowExtensionPrompt)
  if (!plaintext) return null

  let parsed: unknown
  try {
    parsed = JSON.parse(plaintext)
  } catch {
    return null
  }
  if (!isRecord(parsed) || parsed.v !== 1 || typeof parsed.deviceId !== 'string' || !parsed.deviceId) {
    return null
  }

  switch (parsed.type) {
    case 'sync-hello': {
      if (
        typeof parsed.deviceLabel !== 'string' ||
        typeof parsed.stateHash !== 'string' ||
        !isRecord(parsed.msgDigests)
      ) {
        return null
      }
      const digests = parsed.msgDigests as unknown as DeviceSyncMsgDigests
      return {
        v: 1,
        type: 'sync-hello',
        deviceId: parsed.deviceId,
        deviceLabel: parsed.deviceLabel.slice(0, 48),
        nickname: typeof parsed.nickname === 'string' ? parsed.nickname.slice(0, 32) : '',
        ts: typeof parsed.ts === 'number' ? parsed.ts : Date.now(),
        stateRevision: typeof parsed.stateRevision === 'number' ? parsed.stateRevision : 0,
        stateHash: parsed.stateHash,
        msgDigests: {
          dm: isRecord(digests.dm) ? digests.dm : {},
          server: isRecord(digests.server) ? digests.server : {},
          bitchat: isRecord(digests.bitchat) ? digests.bitchat : {},
          amail:
            isRecord(digests.amail) && typeof digests.amail.hash === 'string'
              ? {
                  updatedAt: typeof digests.amail.updatedAt === 'number' ? digests.amail.updatedAt : 0,
                  hash: digests.amail.hash,
                }
              : null,
          callTranscripts:
            isRecord(digests.callTranscripts) && typeof digests.callTranscripts.hash === 'string'
              ? {
                  count:
                    typeof digests.callTranscripts.count === 'number' &&
                    Number.isFinite(digests.callTranscripts.count)
                      ? Math.max(0, Math.floor(digests.callTranscripts.count))
                      : 0,
                  updatedAt:
                    typeof digests.callTranscripts.updatedAt === 'number' &&
                    Number.isFinite(digests.callTranscripts.updatedAt)
                      ? Math.max(0, Math.floor(digests.callTranscripts.updatedAt))
                      : 0,
                  hash: digests.callTranscripts.hash.slice(0, 64),
                }
              : null,
        },
      } satisfies DeviceSyncHelloPacket
    }

    case 'sync-state': {
      const state = sanitizeRemoteCrdtState(parsed.state)
      if (!state) return null
      return {
        v: 1,
        type: 'sync-state',
        deviceId: parsed.deviceId,
        deviceLabel: typeof parsed.deviceLabel === 'string' ? parsed.deviceLabel.slice(0, 48) : 'Sibling Device',
        nickname: typeof parsed.nickname === 'string' ? parsed.nickname.slice(0, 32) : '',
        targetDeviceId: typeof parsed.targetDeviceId === 'string' ? parsed.targetDeviceId : undefined,
        ts: typeof parsed.ts === 'number' ? parsed.ts : Date.now(),
        state,
      } satisfies DeviceSyncStatePacket
    }

    case 'sync-msg-req': {
      if (typeof parsed.targetDeviceId !== 'string' || !Array.isArray(parsed.scopes)) return null
      const scopes: DeviceSyncScopeRequest[] = []
      const seenScopes = new Set<string>()
      for (const s of parsed.scopes) {
        if (scopes.length >= MAX_ADVERTISED_SYNC_SCOPES) break
        if (!isRecord(s) || typeof s.key !== 'string' || !Array.isArray(s.knownIds)) continue
        if (s.kind !== 'dm' && s.kind !== 'server' && s.kind !== 'bitchat') continue
        const scopeId = JSON.stringify([s.kind, s.key])
        if (seenScopes.has(scopeId)) continue
        seenScopes.add(scopeId)
        scopes.push({
          kind: s.kind,
          key: s.key,
          knownIds: s.knownIds.filter((id): id is string => typeof id === 'string').slice(0, 250),
          dmVersions: s.kind === 'dm' && s.dmVersions === true,
          sinceSec: typeof s.sinceSec === 'number' ? s.sinceSec : undefined,
        })
      }
      let wantCallTranscripts: DeviceSyncMsgReqPacket['wantCallTranscripts'] = undefined
      if (isRecord(parsed.wantCallTranscripts) && isRecord(parsed.wantCallTranscripts.knownHashes)) {
        const knownHashes: Record<string, string> = {}
        let kCount = 0
        for (const [k, v] of Object.entries(parsed.wantCallTranscripts.knownHashes)) {
          if (kCount >= 120) break
          const cleanId = k.trim()
          if (!cleanId || cleanId.length > 128 || typeof v !== 'string') continue
          const cleanHash = v.trim().toLowerCase()
          if (/^[0-9a-f]{64}$/.test(cleanHash)) {
            knownHashes[cleanId] = cleanHash
            kCount += 1
          }
        }
        let deleted: Record<string, number> | undefined
        if (isRecord(parsed.wantCallTranscripts.deleted)) {
          const cleanDel: Record<string, number> = {}
          let dCount = 0
          for (const [k, v] of Object.entries(parsed.wantCallTranscripts.deleted)) {
            if (dCount >= 300) break
            const cleanId = k.trim()
            if (!cleanId || cleanId.length > 128) continue
            if (typeof v === 'number' && Number.isFinite(v) && v > 0) {
              cleanDel[cleanId] = Math.floor(v)
              dCount += 1
            }
          }
          if (Object.keys(cleanDel).length > 0) {
            deleted = cleanDel
          }
        }
        wantCallTranscripts = {
          knownHashes,
          ...(deleted ? { deleted } : {}),
        }
      }
      return {
        v: 1,
        type: 'sync-msg-req',
        deviceId: parsed.deviceId,
        targetDeviceId: parsed.targetDeviceId,
        ts: typeof parsed.ts === 'number' ? parsed.ts : Date.now(),
        scopes,
        wantAmail: Boolean(parsed.wantAmail),
        ...(wantCallTranscripts ? { wantCallTranscripts } : {}),
      } satisfies DeviceSyncMsgReqPacket
    }

    case 'sync-msg-chunk': {
      if (
        typeof parsed.targetDeviceId !== 'string' ||
        typeof parsed.scopeKey !== 'string' ||
        (parsed.scopeKind !== 'dm' && parsed.scopeKind !== 'server' && parsed.scopeKind !== 'bitchat') ||
        !Array.isArray(parsed.messages)
      ) {
        return null
      }
      return {
        v: 1,
        type: 'sync-msg-chunk',
        deviceId: parsed.deviceId,
        targetDeviceId: parsed.targetDeviceId,
        ts: typeof parsed.ts === 'number' ? parsed.ts : Date.now(),
        chunkIndex: typeof parsed.chunkIndex === 'number' ? parsed.chunkIndex : 0,
        totalChunks: typeof parsed.totalChunks === 'number' ? parsed.totalChunks : 1,
        scopeKind: parsed.scopeKind,
        scopeKey: parsed.scopeKey,
        peerMeta: isRecord(parsed.peerMeta)
          ? {
              peerNickname:
                typeof parsed.peerMeta.peerNickname === 'string'
                  ? parsed.peerMeta.peerNickname.slice(0, 32)
                  : undefined,
              protocol:
                parsed.peerMeta.protocol === 'bitchat' || parsed.peerMeta.protocol === 'nip17'
                  ? parsed.peerMeta.protocol
                  : undefined,
            }
          : undefined,
        messages: parsed.messages as Array<DmMessage | ServerMessage | GeoMessage>,
      } satisfies DeviceSyncMsgChunkPacket
    }

    case 'sync-amail-chunk': {
      if (
        typeof parsed.targetDeviceId !== 'string' ||
        typeof parsed.transferId !== 'string' ||
        typeof parsed.hash !== 'string' ||
        typeof parsed.data !== 'string' ||
        typeof parsed.chunkIndex !== 'number' ||
        !Number.isInteger(parsed.totalChunks) || !Number.isInteger(parsed.chunkIndex) ||
        Number(parsed.totalChunks) < 1 || Number(parsed.totalChunks) > 64 ||
        Number(parsed.chunkIndex) < 0 || Number(parsed.chunkIndex) >= Number(parsed.totalChunks)
      ) {
        return null
      }
      return {
        v: 1,
        type: 'sync-amail-chunk',
        deviceId: parsed.deviceId,
        targetDeviceId: parsed.targetDeviceId,
        ts: typeof parsed.ts === 'number' ? parsed.ts : Date.now(),
        transferId: parsed.transferId,
        updatedAt: typeof parsed.updatedAt === 'number' ? parsed.updatedAt : 0,
        hash: parsed.hash,
        chunkIndex: Number(parsed.chunkIndex),
        totalChunks: Number(parsed.totalChunks),
        data: parsed.data,
      } satisfies DeviceSyncAmailChunkPacket
    }

    case 'sync-transcript-chunk': {
      if (
        typeof parsed.targetDeviceId !== 'string' ||
        typeof parsed.transferId !== 'string' ||
        typeof parsed.hash !== 'string' ||
        typeof parsed.data !== 'string' ||
        typeof parsed.chunkIndex !== 'number' ||
        !Number.isInteger(parsed.totalChunks) || !Number.isInteger(parsed.chunkIndex) ||
        Number(parsed.totalChunks) < 1 || Number(parsed.totalChunks) > 64 ||
        Number(parsed.chunkIndex) < 0 || Number(parsed.chunkIndex) >= Number(parsed.totalChunks)
      ) {
        return null
      }
      return {
        v: 1,
        type: 'sync-transcript-chunk',
        deviceId: parsed.deviceId,
        targetDeviceId: parsed.targetDeviceId,
        ts: typeof parsed.ts === 'number' ? parsed.ts : Date.now(),
        transferId: parsed.transferId,
        updatedAt: typeof parsed.updatedAt === 'number' ? parsed.updatedAt : 0,
        hash: parsed.hash,
        chunkIndex: Number(parsed.chunkIndex),
        totalChunks: Number(parsed.totalChunks),
        data: parsed.data,
      } satisfies DeviceSyncCallTranscriptChunkPacket
    }

    default:
      return null
  }
}

export async function parseDeviceSyncCheckpointEvent(
  ev: NostrEvent,
  material: SigningKeyMaterial,
  allowExtensionPrompt = false
): Promise<DeviceSyncCrdtState | null> {
  if (ev.kind !== KIND_DEVICE_SYNC_CHECKPOINT) return null
  if (ev.pubkey.toLowerCase() !== material.pubkey.toLowerCase()) return null
  if (!deviceCheckpointAddressOf(ev)) return null
  if (!verifyEventCached(ev)) return null

  const plaintext = await decryptSelfPayload(ev.content, material, allowExtensionPrompt)
  if (!plaintext) return null

  try {
    const parsed: unknown = JSON.parse(plaintext)
    return sanitizeRemoteCrdtState(parsed)
  } catch {
    return null
  }
}
