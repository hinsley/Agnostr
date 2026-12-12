import { chatOutbox, OutboxPaused, type OutboxTicket } from '../lib/chatOutbox.ts'
import {
  acceptChatEcho,
  buildDeliveryFailureInfo,
  chatRetries,
  isUnconfirmed,
  publishChatWire,
} from '../lib/chatDelivery.ts'
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import type { Event as NostrEvent, Filter } from 'nostr-tools'
import type {
  ActiveView,
  AppSettings,
  DeliveryFailureInfo,
  ImageAttachment,
  PreparedImage,
  RecordedVoiceMemo,
  RelayRejectionDetail,
  ToastLevel,
  VoiceMemoAttachment,
  VoiceSendPhase,
} from '../types/protocol.ts'
import type { PushPokePayload } from '../types/notifications.ts'
import type {
  CreateNip29GroupInput,
  CreateVirtualServerInput,
  GroupAuditEntry,
  GroupEpochSecretEntry,
  GroupInviteRecord,
  GroupHistoryStatus,
  GroupMemberRecord,
  GroupPermissionSet,
  GroupRoleDefinition,
  GroupRotationPolicy,
  Nip29GroupMeta,
  Nip29Member,
  SecureGroupStateV2,
  ServerChannel,
  ServerInvite,
  ServerMessage,
  ServerRole,
  ServerSummary,
  ServersEngine,
  VirtualServerManifest,
} from '../types/servers.ts'
import type { TorrentAttachment } from '../types/torrent.ts'
import { formatTorrentFallbackText } from '../lib/torrentProtocol.ts'
import {
  cleanMimeType,
  DEFAULT_BLOSSOM_SERVERS,
  encryptMediaBytesAesGcm,
  encryptVoiceBytesAesGcm,
  uploadBlobToBlossom,
} from '../lib/blossom.ts'
import { getGroupSpecifier, hasUploadedGroupPicture } from '../utils/groupIcon.ts'
import { revokeImagePreviewUrl } from '../lib/imageProcessor.ts'
import {
  clampTimestamp,
  doesContentMentionUser,
  extractMentions,
  getTagValue,
  isEmoteContent,
  KIND_EPHEMERAL_REACTION,
  mineNip13NonceTag,
  verifyEventCached,
} from '../lib/bitchatProtocol.ts'
import { CORE_DM_RELAYS, isBlockedRelayUrl, normalizeRelayUrl } from '../lib/geoRelays.ts'
import { isAutoAnonNickname, mergeSyncedServerMessageRecord, mergeSyncedServerSummaries } from '../lib/deviceSync.ts'
import {
  decodePubkeyInput,
  encodeNpubSafe,
  formatDisplayHandle,
  type IdentityManager,
} from '../lib/identity.ts'
import type { PresenceTracker } from '../lib/presenceService.ts'
import type { RelayPool } from '../lib/relayPool.ts'
import { earlierGroupFilters, groupChatFilters, groupHistoryCursor, groupPageLimit } from '../lib/groupRetrieval.ts'
import { watchRelayRead, type RelayReadStatus } from '../lib/relayRead.ts'
import { clearGroupRepairProfile, loadGroupWires, rememberGroupWire } from '../lib/groupRepairStore.ts'
import { applyGroupChanges, isRepairMember, verifyRepairOriginal } from '../lib/groupRepair.ts'
import { startGroupRepair, type RepairChannel } from '../lib/groupRepairSession.ts'
import {
  KeyedFifoQueue,
  sortChannelMessagesWithPending,
  swapPendingWithSigned,
} from '../lib/sendQueue.ts'
import {
  clearServerChannelMessagesStorage,
  isEphemeralPendingMessage,
  isStuckMediaPlaceholder,
  loadJoinedServers,
  loadServerChannelMessages,
  saveJoinedServers,
  saveServerChannelMessages,
  scrubBlockedPubkeyFromServerStorage,
} from '../lib/storage.ts'
import {
  buildVirtualChatTemplate,
  buildVirtualManifestTemplate,
  buildVirtualReactionTemplate,
  encodeServerInvite,
  extractInviteFromHash,
  generateServerId,
  getVirtualChannelTag,
  KIND_VIRTUAL_CHAT,
  KIND_VIRTUAL_MANIFEST,
  manifestDTag,
  parseServerInvite,
  parseVirtualChatEvent,
  parseVirtualManifestEvent,
  SERVER_ACCENT_SWATCHES,
  slugifyChannelName,
} from '../lib/virtualServers.ts'
import {
  ALL_GROUP_PERMISSIONS,
  base64UrlDecodeV2,
  base64UrlEncodeV2,
  buildUpgradedV2StateFromLegacy,
  buildV2ChatTemplate,
  buildV2DeleteMessageTemplate,
  buildV2EditMessageTemplate,
  buildV2EpochBundlePackage,
  buildV2JoinEnrollmentTemplate,
  buildV2LeaveNoticeTemplate,
  buildV2ReactionTemplate,
  canActorManageRole,
  canActorManageTarget,
  canActorMutateMessage,
  compareEpochCandidates,
  createGenesisGroupStateV2,
  decryptStateV2,
  EMPTY_GROUP_PERMISSIONS,
  encodeV2InviteLink,
  generateEpochSecretV2,
  generateInviteSecretV2,
  generateShortIdV2,
  getMemberEffectiveRole,
  getMemberPermissions,
  getRoleById,
  getV2ChannelTag,
  getV2JoinTag,
  getV2ShardTag,
  getV2StateTag,
  isMemberMuted,
  KIND_GROUP_V2_EPOCH,
  KIND_GROUP_V2_JOIN,
  KIND_GROUP_V2_SHARD,
  MAX_V2_AUDIT_LOG,
  MAX_V2_DELETED_IDS,
  MAX_V2_MESSAGE_EDITS,
  normalizePermissionSetV2,
  parseV2EpochBundleEvent,
  parseV2JoinEnrollmentEvent,
  parseV2LeaveNoticeEvent,
  parseV2ChannelEvent,
  parseV2ReactionEvent,
  resolveEpochBundlePayload,
  shouldAutoRotateEpoch,
  unlockEpochForInvite,
  unlockEpochForMember,
  validateStateTransition,
  type EpochCandidateMeta,
  type ParsedV2MessageMutation,
} from '../lib/secureGroupV2.ts'
import { revokeVoicePreviewUrl } from '../lib/voiceRecorder.ts'

interface PendingServerReaction {
  id: string
  targetEventId: string
  pubkey: string
  emoji: string
}

interface ServerUnreadItem {
  id: string
  pubkey: string
  isDirectPing: boolean
}

type V2ServerSummary = ServerSummary & {
  protocolVersion: 2
  v2State: SecureGroupStateV2
}

const EMPTY_NIP29_GROUPS: Nip29GroupMeta[] = []
const EMPTY_NIP29_PRESETS: ServersEngine['nip29Presets'] = []

function resolveGroupRelays(relays?: readonly string[]): string[] {
  const out: string[] = []
  const seen = new Set<string>()
  const pushValid = (raw: string) => {
    const normalized = normalizeRelayUrl(raw)
    if (!normalized || seen.has(normalized) || isBlockedRelayUrl(normalized)) return
    seen.add(normalized)
    out.push(normalized)
  }
  if (relays) {
    for (const r of relays) {
      if (typeof r === 'string') pushValid(r)
    }
  }
  for (const r of CORE_DM_RELAYS) {
    pushValid(r)
  }
  return out
}

async function collectFromRelays(
  pool: RelayPool,
  subId: string,
  relays: readonly string[],
  filters: Filter[],
  opts: {
    maxWaitMs: number
    graceAfterEventMs?: number
    resetGraceOnEvent?: boolean
    signal?: AbortSignal
    onComplete?: (responded: number) => void
    acceptEvent?: (ev: NostrEvent) => boolean
  }
): Promise<NostrEvent[]> {
  const uniqueRelays = Array.from(
    new Set(relays.map((r) => normalizeRelayUrl(r)).filter((r): r is string => Boolean(r)))
  )
  if (uniqueRelays.length === 0) return []
  if (opts.signal?.aborted) return []
  pool.ensureRelaysAlive(uniqueRelays, { staleMs: 30_000 })
  return await new Promise<NostrEvent[]>((resolve) => {
    const collected = new Map<string, NostrEvent>()
    const eoseRelays = new Set<string>()
    let done = false
    let graceTimer: number | null = null
    let unsubFn: (() => void) | null = null
    const graceMs = opts.graceAfterEventMs ?? 650

    const finish = () => {
      if (done) return
      done = true
      window.clearTimeout(maxTimer)
      if (graceTimer !== null) window.clearTimeout(graceTimer)
      opts.signal?.removeEventListener('abort', finish)
      unsubFn?.()
      opts.onComplete?.(eoseRelays.size)
      resolve(Array.from(collected.values()))
    }

    const scheduleGrace = () => {
      if (done) return
      if (graceTimer !== null) {
        if (!opts.resetGraceOnEvent) return
        window.clearTimeout(graceTimer)
      }
      graceTimer = window.setTimeout(finish, graceMs)
    }

    const maxTimer = window.setTimeout(finish, opts.maxWaitMs)
    opts.signal?.addEventListener('abort', finish, { once: true })
    unsubFn = pool.subscribe(subId, uniqueRelays, filters, {
      onRelayReset: relay => eoseRelays.delete(relay),
      onEvent: (ev) => {
        if (done) return
        if (!verifyEventCached(ev)) return
        if (collected.has(ev.id) || (opts.acceptEvent && !opts.acceptEvent(ev))) return
        collected.set(ev.id, ev)
        scheduleGrace()
      },
      onEose: (relayUrl) => {
        if (done) return
        const norm = normalizeRelayUrl(relayUrl) || relayUrl
        eoseRelays.add(norm)
        if (eoseRelays.size >= uniqueRelays.length) {
          finish()
        }
      },
    })
    if (done) unsubFn()
  })
}

type GroupMembershipNoticeKind = 'join' | 'leave' | 'kick' | 'ban'

const MAX_MEMBERSHIP_NOTICE_KEYS = 2000
const MAX_EMITTED_AUDIT_IDS = 4000
const MEMBERSHIP_NOTICE_DEDUPE_WINDOW_SEC = 10 * 60

function extractCustomModerationReason(detail?: string): string | undefined {
  const raw = (detail ?? '').trim()
  if (!raw) return undefined
  const parenMatch = /^(?:Kicked|Banned)\s*\((.+)\)\s*(?:&\s*rotated epoch key)?\.?$/i.exec(raw)
  if (parenMatch) {
    const inner = parenMatch[1].trim()
    return inner ? inner.slice(0, 140) : undefined
  }
  if (/^(?:Kicked(?:\s+member)?|Banned(?:\s+member)?)\s*(?:&\s*rotated epoch key)?\.?$/i.test(raw)) {
    return undefined
  }
  const stripped = raw.replace(/\s*&\s*rotated epoch key\.?$/i, '').trim()
  return stripped ? stripped.slice(0, 140) : undefined
}

function hasExistingPersistedMembershipNotice(
  messages: readonly ServerMessage[],
  kind: GroupMembershipNoticeKind,
  targetPk: string,
  atSec: number,
  auditId?: string
): boolean {
  const targetLower = targetPk.toLowerCase()
  for (const m of messages) {
    if (!m.isSystem || !Array.isArray(m.tags)) continue
    const sysKind = m.tags.find((t) => t[0] === 'agnostr-sys')?.[1]
    if (sysKind !== kind) continue
    if (auditId) {
      const existingAudit = m.tags.find((t) => t[0] === 'agnostr-sys-audit')?.[1]
      if (existingAudit === auditId) return true
    }
    const existingTarget = m.tags.find((t) => t[0] === 'agnostr-sys-target')?.[1]?.toLowerCase()
    const msgTarget = existingTarget || (m.pubkey || '').toLowerCase()
    if (msgTarget === targetLower && Math.abs(m.createdAt - atSec) <= MEMBERSHIP_NOTICE_DEDUPE_WINDOW_SEC) {
      return true
    }
  }
  return false
}

const MAX_SEEN_V2_JOIN_EVENT_IDS = 4000

function getMemberAuditTimestamps(
  state: SecureGroupStateV2,
  targetPk: string
): { lastDepartureAt: number; lastJoinAt: number } {
  const targetLower = targetPk.toLowerCase()
  let lastDepartureAt = 0
  let lastJoinAt = 0
  for (const entry of state.auditLog) {
    if (!entry.targetPubkey || entry.targetPubkey.toLowerCase() !== targetLower) continue
    if (entry.action === 'leave' || entry.action === 'kick' || entry.action === 'ban') {
      if (entry.at > lastDepartureAt) lastDepartureAt = entry.at
    } else if (entry.action === 'join_invite' || entry.action === 'add_member') {
      if (entry.at > lastJoinAt) lastJoinAt = entry.at
    }
  }
  return { lastDepartureAt, lastJoinAt }
}

function isStaleV2JoinEnrollment(
  state: SecureGroupStateV2,
  parsedJoin: { joinerPubkey: string; joinedEpoch: number; at: number },
  inv?: GroupInviteRecord
): boolean {
  const joinerPk = parsedJoin.joinerPubkey.toLowerCase()
  const { lastDepartureAt, lastJoinAt } = getMemberAuditTimestamps(state, joinerPk)
  if (
    lastDepartureAt > 0 &&
    (parsedJoin.at <= lastDepartureAt || parsedJoin.joinedEpoch < state.epoch)
  ) {
    return true
  }
  if (lastJoinAt > 0 && parsedJoin.at <= lastJoinAt) {
    return true
  }
  if (
    parsedJoin.joinedEpoch < state.epoch &&
    inv &&
    inv.usedBy.some((pk) => pk.toLowerCase() === joinerPk)
  ) {
    return true
  }
  return false
}

function isStaleV2LeaveNotice(
  state: SecureGroupStateV2,
  parsedLeave: { memberPubkey: string; epoch: number; leftAt: number }
): boolean {
  const leaverPk = parsedLeave.memberPubkey.toLowerCase()
  const { lastDepartureAt } = getMemberAuditTimestamps(state, leaverPk)
  if (lastDepartureAt > 0 && lastDepartureAt >= parsedLeave.leftAt) {
    return true
  }
  const member = state.members.find((m) => m.pubkey.toLowerCase() === leaverPk)
  if (!member && (parsedLeave.epoch < state.epoch || lastDepartureAt > 0)) {
    return true
  }
  if (member && (member.joinedEpoch > parsedLeave.epoch || member.joinedAt > parsedLeave.leftAt + 5)) {
    return true
  }
  return false
}

export function isSupportedEncryptedGroup(s: ServerSummary | null | undefined): s is ServerSummary {
  return Boolean(
    s &&
      s.kind === 'virtual' &&
      (s.encrypted === true || s.protocolVersion === 2 || Boolean(s.v2State))
  )
}

function isV2GroupSummary(s: ServerSummary | null | undefined): boolean {
  return Boolean(
    s && s.kind === 'virtual' && (s.protocolVersion === 2 || Boolean(s.v2State))
  )
}

function isV2Server(s: ServerSummary | null | undefined): s is V2ServerSummary {
  return Boolean(s && s.kind === 'virtual' && s.protocolVersion === 2 && s.v2State)
}

function isLegacyV1EncryptedServer(s: ServerSummary | null | undefined): s is ServerSummary {
  return Boolean(
    s &&
      s.kind === 'virtual' &&
      s.encrypted &&
      s.protocolVersion !== 2 &&
      typeof s.founderPubkey === 'string' &&
      /^[0-9a-f]{64}$/i.test(s.founderPubkey.trim())
  )
}

function mergeEpochHistories(
  primary: readonly GroupEpochSecretEntry[],
  secondary: readonly GroupEpochSecretEntry[]
): GroupEpochSecretEntry[] {
  const byEpoch = new Map<number, GroupEpochSecretEntry>()
  for (const e of secondary) byEpoch.set(e.epoch, e)
  for (const e of primary) byEpoch.set(e.epoch, e)
  return Array.from(byEpoch.values()).sort((a, b) => a.epoch - b.epoch)
}

function getV2RoleBadge(
  state: SecureGroupStateV2,
  pubkey: string
): { id: string; name: string; color: string } | undefined {
  const role = getMemberEffectiveRole(state, pubkey)
  if (!role || role.id === 'member') return undefined
  return { id: role.id, name: role.name, color: role.color }
}

function getSelfEffectiveV2Auth(
  server: V2ServerSummary,
  myPk: string,
  nowSec = Math.floor(Date.now() / 1000)
): {
  roleDef: GroupRoleDefinition | null
  permissions: GroupPermissionSet
  rank: number
  isMuted: boolean
} {
  const state = server.v2State
  const pk = myPk.toLowerCase()
  const memberRole = getMemberEffectiveRole(state, pk)
  if (memberRole) {
    return {
      roleDef: memberRole,
      permissions: getMemberPermissions(state, pk, nowSec),
      rank: memberRole.rank,
      isMuted: isMemberMuted(state, pk, nowSec),
    }
  }
  if (
    server.v2PendingInviteSecret &&
    !state.bannedPubkeys.some((b) => b.toLowerCase() === pk)
  ) {
    const inv = state.invites.find(
      (i) =>
        i.id === server.v2PendingInviteSecret!.inviteId &&
        !i.revokedAt &&
        (!i.expiresAt || i.expiresAt > nowSec)
    )
    if (inv) {
      const pendingRole = getRoleById(state, inv.roleId) ?? getRoleById(state, 'member')
      if (pendingRole) {
        return {
          roleDef: pendingRole,
          permissions: { ...pendingRole.permissions },
          rank: pendingRole.rank,
          isMuted: !pendingRole.permissions.sendMessages,
        }
      }
    }
  }
  return {
    roleDef: null,
    permissions: { ...EMPTY_GROUP_PERMISSIONS },
    rank: 0,
    isMuted: true,
  }
}

function isIncomingV2SenderMuted(
  state: SecureGroupStateV2,
  senderPk: string,
  atSec: number
): boolean {
  const pk = senderPk.toLowerCase()
  if (pk === state.founderPubkey.toLowerCase()) return false
  if (state.bannedPubkeys.some((b) => b.toLowerCase() === pk)) return true
  const inRoster = state.members.some((m) => m.pubkey.toLowerCase() === pk)
  if (inRoster) return isMemberMuted(state, pk, atSec)
  // Unenrolled sender who successfully encrypted with current epoch key:
  // permit only if an active non-revoked invite exists (instant offline-admin join)
  return !state.invites.some((i) => !i.revokedAt && (!i.expiresAt || i.expiresAt > atSec))
}

function summaryFromV2State(
  base: ServerSummary,
  state: SecureGroupStateV2,
  activeEpochEventId?: string,
  selfPubkey?: string
): V2ServerSummary {
  const existingById = new Map(base.channels.map((c) => [c.id, c]))
  const mergedChannels = state.channels.map((c) => {
    const prevChan = existingById.get(c.id)
    return {
      ...c,
      unreadCount: prevChan?.unreadCount ?? 0,
      mentionCount: prevChan?.mentionCount ?? 0,
    }
  })
  const epochEntry = state.epochHistory.find((e) => e.epoch === state.epoch)
  const founderPk = state.founderPubkey.toLowerCase()
  const modPubkeys = state.members
    .filter((m) => {
      const pk = m.pubkey.toLowerCase()
      if (pk === founderPk) return false
      const role = getRoleById(state, m.roleId)
      return Boolean(role && role.rank >= 500)
    })
    .map((m) => m.pubkey.toLowerCase())

  const selfInRoster = Boolean(
    selfPubkey &&
      state.members.some((m) => m.pubkey.toLowerCase() === selfPubkey.toLowerCase())
  )
  const lastActive = mergedChannels.some((c) => c.id === base.lastActiveChannelId)
    ? base.lastActiveChannelId
    : (mergedChannels[0]?.id ?? 'general')

  return {
    ...base,
    kind: 'virtual',
    encrypted: true,
    protocolVersion: 2,
    name: state.name,
    description: state.description,
    icon: getGroupSpecifier(state.name, state.icon),
    picture: state.picture,
    accentColor: state.accentColor,
    founderPubkey: founderPk,
    relays: resolveGroupRelays(state.relays),
    channels: mergedChannels,
    moderators: modPubkeys,
    bannedPubkeys: [...state.bannedPubkeys],
    members: state.members.map((m) => m.pubkey.toLowerCase()),
    rev: state.rev,
    lastActiveChannelId: lastActive,
    unreadCount: mergedChannels.reduce((acc, c) => acc + (c.unreadCount ?? 0), 0),
    mentionCount: mergedChannels.reduce((acc, c) => acc + (c.mentionCount ?? 0), 0),
    v2Epoch: state.epoch,
    v2EpochStartedAt: state.epochStartedAt,
    v2EpochSecretB64: epochEntry?.secretB64 ?? base.v2EpochSecretB64,
    v2State: state,
    v2ActiveEpochEventId: activeEpochEventId ?? base.v2ActiveEpochEventId,
    v2PendingInviteSecret: selfInRoster ? undefined : base.v2PendingInviteSecret,
  }
}

function buildLegacyPermissions(role: ServerRole, kind: 'virtual' | 'nip29'): GroupPermissionSet {
  if (role === 'founder') {
    return {
      ...ALL_GROUP_PERMISSIONS,
      deleteMessages: kind === 'nip29',
      manageRoles: false,
      rotateKeys: false,
    }
  }
  if (role === 'admin' || role === 'mod') {
    return {
      ...EMPTY_GROUP_PERMISSIONS,
      sendMessages: true,
      react: true,
      invite: true,
      deleteMessages: kind === 'nip29',
      kickBan: true,
      manageMetadata: kind === 'nip29',
    }
  }
  return {
    ...EMPTY_GROUP_PERMISSIONS,
    sendMessages: true,
    react: true,
    invite: kind === 'virtual',
  }
}

function capMessageEdits(
  edits?: SecureGroupStateV2['messageEdits']
): SecureGroupStateV2['messageEdits'] {
  if (!edits) return undefined
  const entries = Object.entries(edits)
  if (entries.length === 0) return undefined
  if (entries.length <= MAX_V2_MESSAGE_EDITS) return edits
  const trimmed = entries
    .sort((a, b) => a[1].editedAt - b[1].editedAt)
    .slice(-MAX_V2_MESSAGE_EDITS)
  return Object.fromEntries(trimmed)
}

function makeServerChanKey(serverId: string, channelId: string): string {
  return `${serverId}:${channelId}`
}

function applyReaction(
  msg: ServerMessage,
  reaction: PendingServerReaction,
  ownPubkeys: Set<string>
): ServerMessage {
  const idx = msg.reactions.findIndex((r) => r.emoji === reaction.emoji)
  if (idx !== -1) {
    const rec = msg.reactions[idx]
    if (rec.pubkeys.includes(reaction.pubkey)) return msg
    const pubkeys = [...rec.pubkeys, reaction.pubkey]
    const copy = [...msg.reactions]
    copy[idx] = {
      emoji: reaction.emoji,
      count: pubkeys.length,
      pubkeys,
      reactedByMe: rec.reactedByMe || ownPubkeys.has(reaction.pubkey),
    }
    return { ...msg, reactions: copy }
  }
  return {
    ...msg,
    reactions: [
      ...msg.reactions,
      {
        emoji: reaction.emoji,
        count: 1,
        pubkeys: [reaction.pubkey],
        reactedByMe: ownPubkeys.has(reaction.pubkey),
      },
    ],
  }
}

function backfillServerReplies(list: ServerMessage[]): ServerMessage[] {
  const byId = new Map<string, ServerMessage>()
  for (const m of list) byId.set(m.id, m)
  let changed = false
  const next = list.map((m) => {
    if (!m.replyTo || (m.replyTo.preview && m.replyTo.nickname)) return m
    const parent = byId.get(m.replyTo.id)
    if (!parent) return m
    changed = true
    return {
      ...m,
      replyTo: {
        ...m.replyTo,
        pubkey: parent.pubkey,
        nickname: parent.nickname,
        preview: parent.content.slice(0, 120),
      },
    }
  })
  return changed ? next : list
}

export interface UseServersOptions {
  pool: RelayPool | null
  identityManager: IdentityManager
  presenceTracker: PresenceTracker
  activeView: ActiveView
  setActiveView: (view: ActiveView) => void
  activeGeohash: string
  ownPubkeys: Set<string>
  blockedSet: Set<string>
  trustedSet: Set<string>
  settings: AppSettings
  blossomServers: string[]
  setVoiceSendPhase: (phase: VoiceSendPhase) => void
  onSeedMemoTranscript?: (memoKey: string, text: string, modelLabel?: string) => void
  onSeedVoiceBlob?: (
    attachment: VoiceMemoAttachment,
    blob: Blob,
    senderPubkey: string,
    adoptObjectUrl?: string
  ) => string | void
  lightningAddress?: string | null
  onIngestEventTags?: (pubkey: string, tags: string[][]) => void
  onBackgroundMessage?: (message: ServerMessage, mentionedMe: boolean, repliedToMe: boolean) => void
  onNotifyPushPoke?: (payload: PushPokePayload) => void
  getProfileName?: (pubkey: string) => string | undefined
  ensureProfilePictures?: (pubkeys: readonly string[], force?: boolean) => void
  sendDirectMessage: (peerPubkey: string, content: string) => Promise<boolean>
  pushToast: (level: ToastLevel, title: string, detail?: string, retryMessageId?: string) => void
}

function pickNonAnonName(...candidates: Array<string | null | undefined>): string | undefined {
  for (const raw of candidates) {
    if (typeof raw !== 'string') continue
    const clean = raw.trim().slice(0, 32)
    if (clean && !isAutoAnonNickname(clean)) return clean
  }
  return undefined
}

export interface UseServersResult {
  engine: ServersEngine
  activeServerRelays: string[]
  applySyncedJoinedServers: (incomingServers: ServerSummary[]) => void
  mergeSyncedServerMessages: (serverId: string, channelId: string, incoming: ServerMessage[]) => number
  resetAllServers: () => void
}

export function useServers(opts: UseServersOptions): UseServersResult {
  const {
    pool,
    identityManager,
    presenceTracker,
    activeView,
    setActiveView,
    activeGeohash,
    ownPubkeys,
    blockedSet,
    trustedSet,
    settings,
    blossomServers,
    setVoiceSendPhase,
    onSeedMemoTranscript,
    onSeedVoiceBlob,
    lightningAddress,
    onIngestEventTags,
    onNotifyPushPoke,
    onBackgroundMessage,
    getProfileName,
    ensureProfilePictures,
    sendDirectMessage,
    pushToast,
  } = opts

  const [joinedServers, setJoinedServers] = useState<ServerSummary[]>(() =>
    loadJoinedServers().filter(isSupportedEncryptedGroup)
  )
  const [serverMessagesState, setServerMessagesState] = useState<{
    key: string
    items: ServerMessage[]
  }>({ key: '', items: [] })
  const repairSession = useRef<ReturnType<typeof startGroupRepair>>(null)
  const repairChannel = useRef<RepairChannel | null>(null)
  const groupChatRef = useRef<ReturnType<typeof watchRelayRead> | null>(null)
  const groupStateRef = useRef<ReturnType<typeof watchRelayRead> | null>(null)
  const joinReadRef = useRef<ReturnType<typeof watchRelayRead> | null>(null)
  const retryMembersRef = useRef<(() => void) | null>(null)
  const epochHandlerRef = useRef<((ev: NostrEvent) => void) | null>(null)
  const [chatRead, setChatRead] = useState<{ key: string; status: RelayReadStatus } | null>(null)
  const [stateRead, setStateRead] = useState<{ key: string; status: RelayReadStatus } | null>(null)
  const earlierRequestRef = useRef<ServersEngine['loadOlderMessages'] | null>(null)
  const [historyStatus, setHistoryStatus] = useState<GroupHistoryStatus>('available')
  const loadOlderMessages = useCallback<ServersEngine['loadOlderMessages']>(async beforeInsert => {
    await earlierRequestRef.current?.(beforeInsert)
  }, [])
  const [, setHistoryVersion] = useState(0)
  const [sending, setSending] = useState(false)
  const [creating, setCreating] = useState(false)
  const [replyingTo, setReplyingTo] = useState<ServerMessage | null>(null)
  const [pendingInvite, setPendingInvite] = useState<ServerInvite | null>(() => {
    if (typeof window === 'undefined') return null
    return extractInviteFromHash(window.location.hash || '')
  })
  const [serverNickCacheVersion, setServerNickCacheVersion] = useState(0)
  // Per-server cross-channel nickname cache (seeded from cached channel history + live messages)
  const serverNickCacheRef = useRef<
    Map<string, Map<string, { nickname: string; at: number }>>
  >(new Map())
  const seededServerNickSigRef = useRef<Map<string, string>>(new Map())

  const activeServer = useMemo(() => {
    if (activeView.type !== 'server') return null
    return joinedServers.find((s) => s.id === activeView.serverId) ?? null
  }, [activeView, joinedServers])

  const activeChannel = useMemo<ServerChannel | null>(() => {
    if (!activeServer || activeView.type !== 'server') return null
    return (
      activeServer.channels.find((c) => c.id === activeView.channelId) ??
      activeServer.channels[0] ??
      null
    )
  }, [activeServer, activeView])

  const activeServerChanKey =
    activeServer && activeChannel ? makeServerChanKey(activeServer.id, activeChannel.id) : ''

  // Synchronously derive current server channel slice on render frame 0 (zero 1-frame stale bleed)
  const rawMessages = useMemo(() => {
    if (!activeServer || !activeChannel || !activeServerChanKey) return []
    if (serverMessagesState.key === activeServerChanKey) {
      return serverMessagesState.items
    }
    const bannedSet = new Set(activeServer.bannedPubkeys.map((p) => p.toLowerCase()))
    return backfillServerReplies(
      loadServerChannelMessages(activeServer.id, activeChannel.id).filter(
        (m) =>
          m.isSystem ||
          (!blockedSet.has(m.pubkey.toLowerCase()) && !bannedSet.has(m.pubkey.toLowerCase()))
      )
    )
  }, [activeServer, activeChannel, activeServerChanKey, serverMessagesState, blockedSet])

  const activeServerChanKeyRef = useRef<string>(activeServerChanKey)
  const rawMessagesRef = useRef<ServerMessage[]>(rawMessages)
  const rawMessagesKeyRef = useRef<string>(activeServerChanKey)
  const serverSubGenRef = useRef<number>(0)
  const serverSubSeqRef = useRef<number>(0)
  const joinedServersRef = useRef<ServerSummary[]>(joinedServers)
  const ownPubkeysRef = useRef<Set<string>>(ownPubkeys)
  const blockedSetRef = useRef<Set<string>>(blockedSet)
  const trustedSetRef = useRef<Set<string>>(trustedSet)
  const strictWhitelistRef = useRef<boolean>(settings.strictWhitelistMode)
  const activeViewRef = useRef<ActiveView>(activeView)
  const lightningAddressRef = useRef<string | null>(lightningAddress ?? null)
  const onIngestEventTagsRef = useRef(onIngestEventTags)
  const onBackgroundMessageRef = useRef(onBackgroundMessage)
  const onNotifyPushPokeRef = useRef(onNotifyPushPoke)
  const onSeedVoiceBlobRef = useRef(onSeedVoiceBlob)
  const membersRef = useRef<{ serverId: string; members: Nip29Member[] }>({
    serverId: '',
    members: [],
  })
  const bgSeenIdsRef = useRef<Set<string>>(new Set())
  const serverUnreadItemsRef = useRef<Map<string, ServerUnreadItem[]>>(new Map())
  const serverSendQueueRef = useRef<KeyedFifoQueue>(new KeyedFifoQueue())
  const inFlightSendCountRef = useRef<number>(0)
  const optimisticSeqRef = useRef<number>(0)
  const optimisticVoiceUrlsRef = useRef<Set<string>>(new Set())
  const optimisticVoiceTimersRef = useRef<Set<ReturnType<typeof setTimeout>>>(new Set())
  const replyingToRef = useRef<ServerMessage | null>(replyingTo)
  // V2 E2EE Group runtime caches & locks
  const extraEpochSecretsRef = useRef<Map<string, GroupEpochSecretEntry[]>>(new Map())
  const v2RevokedAlertedRef = useRef<Set<string>>(new Set())
  const v2EpochMsgCountRef = useRef<Map<string, number>>(new Map())
  const v2AutoRotateInFlightRef = useRef<Set<string>>(new Set())
  const v2CanonicalMetaRef = useRef<Map<string, EpochCandidateMeta>>(new Map())
  const v2LastIssuedSecRef = useRef<Map<string, number>>(new Map())
  const v2ReseededRef = useRef<Set<string>>(new Set())
  const emittedMembershipNoticeRef = useRef<Map<string, number>>(new Map())
  const emittedAuditIdsRef = useRef<Set<string>>(new Set())
  const seenV2JoinEventIdsRef = useRef<Set<string>>(new Set())
  const emitAuditMembershipNoticesRef = useRef<
    | ((
        server: ServerSummary,
        prevState: SecureGroupStateV2 | null,
        nextState: SecureGroupStateV2,
        allowToast: boolean
      ) => void)
    | null
  >(null)
  const v2JoinEnrollQueueRef = useRef<KeyedFifoQueue>(new KeyedFifoQueue())

  const recordExtraEpochSecret = useCallback((serverId: string, entry: GroupEpochSecretEntry) => {
    const existing = extraEpochSecretsRef.current.get(serverId) ?? []
    if (existing.some((e) => e.secretB64 === entry.secretB64 && e.epoch === entry.epoch)) return
    extraEpochSecretsRef.current.set(serverId, [...existing, entry].slice(-64))
    if (activeViewRef.current.type === 'server' && activeViewRef.current.serverId === serverId) {
      setHistoryVersion(v => v + 1)
    }
  }, [])

  const syncActiveChannelMessagesWithV2State = useCallback(
    (serverId: string, state: SecureGroupStateV2) => {
      const delSet = new Set(state.deletedMessageIds)
      const banSet = new Set(state.bannedPubkeys.map((p) => p.toLowerCase()))
      const edits = state.messageEdits ?? {}
      setServerMessagesState((curr) => {
        if (!curr.key.startsWith(`${serverId}:`)) return curr
        let changed = false
        const updatedItems: ServerMessage[] = []
        for (const m of curr.items) {
          if (m.isSystem) {
            updatedItems.push(m)
            continue
          }
          if (delSet.has(m.id) || banSet.has(m.pubkey.toLowerCase())) {
            changed = true
            continue
          }
          const freshBadge = getV2RoleBadge(state, m.pubkey)
          const badgeChanged =
            freshBadge?.id !== m.roleBadge?.id ||
            freshBadge?.name !== m.roleBadge?.name ||
            freshBadge?.color !== m.roleBadge?.color
          const canonicalEdit = edits[m.id]
          if (
            canonicalEdit &&
            canonicalEdit.editedBy.toLowerCase() === m.pubkey.toLowerCase() &&
            canonicalEdit.editedAt > (m.editedAt ?? 0)
          ) {
            changed = true
            updatedItems.push({
              ...m,
              content: canonicalEdit.text,
              isEmote: isEmoteContent(canonicalEdit.text),
              mentions: extractMentions(canonicalEdit.text),
              editedAt: canonicalEdit.editedAt,
              editedBy: canonicalEdit.editedBy,
              editedByModerator: false,
              roleBadge: freshBadge,
            })
            continue
          }
          if (badgeChanged) {
            changed = true
            updatedItems.push({ ...m, roleBadge: freshBadge })
            continue
          }
          updatedItems.push(m)
        }
        if (!changed) return curr
        const chanId = curr.key.slice(serverId.length + 1)
        if (chanId) saveServerChannelMessages(serverId, chanId, updatedItems)
        return { key: curr.key, items: updatedItems }
      })
    },
    []
  )

  const hydrateV2ServerFromRelays = useCallback(
    async (
      target: ServerSummary,
      relays: readonly string[],
      timeoutMs = 6000
    ): Promise<V2ServerSummary | null> => {
      if (!pool || target.kind !== 'virtual') return null
      const founderPk = (target.founderPubkey ?? '').trim().toLowerCase()
      if (!/^[0-9a-f]{64}$/.test(founderPk)) return null

      const master = identityManager.getMasterKeyMaterial()
      const masterPk = master.pubkey.toLowerCase()
      const wipeGen = identityManager.getWipeGeneration()
      const stateTag = getV2StateTag(target.id, founderPk)
      const targetRelays = resolveGroupRelays(relays)

      const fetchedEvents = await collectFromRelays(
        pool,
        `agnostr-v2-heal-${++serverSubSeqRef.current}`,
        targetRelays,
        [
          { kinds: [KIND_GROUP_V2_EPOCH], '#t': [stateTag], limit: 25 },
          { kinds: [KIND_GROUP_V2_EPOCH], authors: [founderPk], limit: 20 },
        ],
        {
          maxWaitMs: timeoutMs,
          graceAfterEventMs: 1500,
          acceptEvent: (ev) =>
            ev.kind === KIND_GROUP_V2_EPOCH &&
            parseV2EpochBundleEvent(ev, target.id, { skipVerify: true }) !== null,
        }
      )

      if (identityManager.getWipeGeneration() !== wipeGen || fetchedEvents.length === 0) {
        return null
      }

      const parsedBundles = fetchedEvents
        .map((ev) => parseV2EpochBundleEvent(ev, target.id, { skipVerify: true }))
        .filter((b): b is NonNullable<typeof b> => b !== null)
        .sort(
          (a, b) =>
            b.envelope.epoch - a.envelope.epoch ||
            b.envelope.rev - a.envelope.rev ||
            b.event.created_at - a.event.created_at
        )

      if (parsedBundles.length === 0) return null

      let shardEvents: NostrEvent[] = []
      const shardEpochs = Array.from(
        new Set(
          parsedBundles
            .filter((b) => (b.envelope.shardCount ?? 0) > 0)
            .map((b) => b.envelope.epoch)
        )
      )
      if (shardEpochs.length > 0) {
        const shardTags = shardEpochs.map((ep) => getV2ShardTag(target.id, founderPk, ep))
        shardEvents = await collectFromRelays(
          pool,
          `agnostr-v2-heal-sh-${++serverSubSeqRef.current}`,
          targetRelays,
          [{ kinds: [KIND_GROUP_V2_SHARD], '#t': shardTags, limit: 80 }],
          {
            maxWaitMs: 4500,
            graceAfterEventMs: 1500,
            resetGraceOnEvent: true,
            acceptEvent: (ev) => ev.kind === KIND_GROUP_V2_SHARD,
          }
        )
      }

      for (const parsed of parsedBundles) {
        const resolved = await resolveEpochBundlePayload({
          parsedBundle: parsed,
          shardEvents: shardEvents.length > 0 ? shardEvents : undefined,
        })
        if (!resolved) continue
        let epochSecretBytes: Uint8Array | null = null
        if (master.secretKey) {
          epochSecretBytes = await unlockEpochForMember({
            groupId: target.id,
            epoch: parsed.envelope.epoch,
            ephPk: parsed.envelope.ephPk,
            slots: resolved.slots,
            memberSecretKey: master.secretKey,
          })
        }
        if (!epochSecretBytes && target.v2PendingInviteSecret) {
          epochSecretBytes = await unlockEpochForInvite({
            groupId: target.id,
            epoch: parsed.envelope.epoch,
            slots: resolved.slots,
            inviteId: target.v2PendingInviteSecret.inviteId,
            inviteSecretB64: target.v2PendingInviteSecret.secretB64,
          })
        }
        if (!epochSecretBytes) continue

        const nextState = await decryptStateV2(
          epochSecretBytes,
          target.id,
          parsed.envelope.epoch,
          parsed.envelope.rev,
          resolved.stateCiphertext
        )
        if (!nextState) continue
        if (nextState.id !== target.id || nextState.founderPubkey.toLowerCase() !== founderPk) {
          continue
        }
        if (identityManager.getWipeGeneration() !== wipeGen) return null

        const latestLive = joinedServersRef.current.find(s => s.id === target.id)
        if (!latestLive || latestLive.founderPubkey.toLowerCase() !== founderPk) return null
        if (isV2Server(latestLive)) return latestLive
        if (nextState.epoch < (latestLive.v2Epoch ?? 1) ||
            (nextState.epoch === latestLive.v2Epoch && nextState.rev < latestLive.rev)) continue
        const secretB64 = base64UrlEncodeV2(epochSecretBytes)
        recordExtraEpochSecret(target.id, {
          epoch: nextState.epoch,
          secretB64,
          startedAt: nextState.epochStartedAt,
        })
        for (const ep of nextState.epochHistory) {
          recordExtraEpochSecret(target.id, ep)
        }

        const mergedState = nextState
        const healedSummary = summaryFromV2State(latestLive, mergedState, parsed.event.id, masterPk)
        v2CanonicalMetaRef.current.set(target.id, {
          eventId: parsed.event.id,
          createdAt: parsed.event.created_at,
          authorPubkey: parsed.authorPubkey,
          epoch: mergedState.epoch,
          rev: mergedState.rev,
        })
        v2LastIssuedSecRef.current.set(
          target.id,
          Math.max(v2LastIssuedSecRef.current.get(target.id) ?? 0, parsed.event.created_at)
        )
        const nextListImmediate = joinedServersRef.current.map((s) =>
          s.id === target.id ? healedSummary : s
        )
        joinedServersRef.current = nextListImmediate
        saveJoinedServers(nextListImmediate)
        setJoinedServers((prev) => {
          const nextList = prev.map((s) => (s.id === target.id ? healedSummary : s))
          joinedServersRef.current = nextList
          saveJoinedServers(nextList)
          return nextList
        })
        syncActiveChannelMessagesWithV2State(target.id, mergedState)
        return healedSummary
      }
      return null
    },
    [pool, identityManager, recordExtraEpochSecret, syncActiveChannelMessagesWithV2State]
  )

  const getEffectiveEpochHistory = useCallback((server: V2ServerSummary): GroupEpochSecretEntry[] => {
    const base = server.v2State.epochHistory
    const extras = extraEpochSecretsRef.current.get(server.id) ?? []
    if (extras.length === 0) return base
    const out: GroupEpochSecretEntry[] = [...base]
    const seen = new Set(base.map((e) => `${e.epoch}:${e.secretB64}`))
    for (const ex of extras) {
      const k = `${ex.epoch}:${ex.secretB64}`
      if (!seen.has(k)) {
        seen.add(k)
        out.push(ex)
      }
    }
    return out.sort((a, b) => a.epoch - b.epoch)
  }, [])

  const publishV2StateUpdate = useCallback(
    async (
      serverId: string,
      buildNext: (
        prev: SecureGroupStateV2,
        actorPk: string,
        nowSec: number
      ) => { nextState: SecureGroupStateV2; rotate?: boolean } | null,
      opts?: { successToast?: string; silent?: boolean }
    ): Promise<{ ok: boolean; publishedToRelay?: boolean; state?: SecureGroupStateV2; eventId?: string }> => {
      if (!pool) return { ok: false }
      const target = joinedServersRef.current.find((s) => s.id === serverId)
      if (!isV2Server(target)) return { ok: false }

      const master = identityManager.getMasterKeyMaterial()
      const actorPk = master.pubkey.toLowerCase()
      const wipeGen = identityManager.getWipeGeneration()
      const currentBase = () => {
        const live = joinedServersRef.current.find(s => s.id === serverId)
        return identityManager.getWipeGeneration() === wipeGen && isV2Server(live) &&
          live.founderPubkey === target.founderPubkey && live.v2ActiveEpochEventId === target.v2ActiveEpochEventId &&
          live.v2State.epoch === target.v2State.epoch && live.v2State.rev === target.v2State.rev ? live : null
      }
      const prevCreatedAt = Math.max(
        v2LastIssuedSecRef.current.get(serverId) ?? 0,
        v2CanonicalMetaRef.current.get(serverId)?.createdAt ?? 0,
        target.v2State.updatedAt ?? 0
      )
      const nowSec = Math.max(Math.floor(Date.now() / 1000), prevCreatedAt + 1)
      v2LastIssuedSecRef.current.set(serverId, nowSec)

      const built = buildNext(target.v2State, actorPk, nowSec)
      if (!built) return { ok: false }

      let nextState: SecureGroupStateV2 = {
        ...built.nextState,
        rev: target.v2State.rev + 1,
        prevEventId: target.v2ActiveEpochEventId ?? built.nextState.prevEventId,
        updatedAt: nowSec,
        updatedBy: actorPk,
        deletedMessageIds: Array.from(new Set(built.nextState.deletedMessageIds)).slice(
          -MAX_V2_DELETED_IDS
        ),
        messageEdits: capMessageEdits(built.nextState.messageEdits),
        auditLog: built.nextState.auditLog.slice(-MAX_V2_AUDIT_LOG),
      }

      let epochSecretBytes: Uint8Array
      const wantsRotate = Boolean(built.rotate) || nextState.epoch > target.v2State.epoch
      if (wantsRotate) {
        const nextEpoch = Math.max(target.v2State.epoch + 1, nextState.epoch)
        const existingNew = nextState.epochHistory.find((e) => e.epoch === nextEpoch)
        const prevSecret = target.v2State.epochHistory.find(
          (e) => e.epoch === target.v2State.epoch
        )?.secretB64
        if (existingNew && existingNew.secretB64 !== prevSecret) {
          const decoded = base64UrlDecodeV2(existingNew.secretB64)
          if (decoded && decoded.length === 32) {
            epochSecretBytes = decoded
          } else {
            const fresh = generateEpochSecretV2()
            epochSecretBytes = fresh.secretBytes
            nextState = {
              ...nextState,
              epoch: nextEpoch,
              epochStartedAt: nowSec,
              epochMessageCountHint: 0,
              epochHistory: mergeEpochHistories(
                [{ epoch: nextEpoch, secretB64: fresh.secretB64, startedAt: nowSec }],
                target.v2State.epochHistory
              ),
            }
          }
        } else {
          const fresh = generateEpochSecretV2()
          epochSecretBytes = fresh.secretBytes
          nextState = {
            ...nextState,
            epoch: nextEpoch,
            epochStartedAt: nowSec,
            epochMessageCountHint: 0,
            epochHistory: mergeEpochHistories(
              [{ epoch: nextEpoch, secretB64: fresh.secretB64, startedAt: nowSec }],
              target.v2State.epochHistory
            ),
          }
        }
      } else {
        const curEntry = nextState.epochHistory.find((e) => e.epoch === nextState.epoch)
        const decoded = curEntry ? base64UrlDecodeV2(curEntry.secretB64) : null
        if (!decoded || decoded.length !== 32) {
          if (!opts?.silent) pushToast('error', 'Missing group epoch key')
          return { ok: false }
        }
        epochSecretBytes = decoded
      }

      const check = validateStateTransition(target.v2State, nextState, actorPk, nowSec)
      if (!check.ok) {
        if (!opts?.silent) {
          pushToast('warning', 'Permission or transition rejected', check.reason)
        }
        return { ok: false }
      }

      try {
        const uploadServers = blossomServers.length > 0 ? blossomServers : [...DEFAULT_BLOSSOM_SERVERS]
        const pkg = await buildV2EpochBundlePackage({
          state: nextState,
          epochSecretBytes,
          authorPubkey: actorPk,
          blossomServers: uploadServers,
          signBlossomAuth: (tmpl) => identityManager.signEventWithMaterial(tmpl, master),
          nowSec,
        })
        const targetRelays = resolveGroupRelays(nextState.relays)
        const signedShards: NostrEvent[] = []
        for (const shardTmpl of pkg.shardTemplates) {
          signedShards.push(await identityManager.signEventWithMaterial(shardTmpl, master))
        }
        const signedEpoch = await identityManager.signEventWithMaterial(pkg.epochTemplate, master)

        let publishedToRelay = false
        try {
          await pool.waitForChatRelay(targetRelays, { forceWake: true, timeoutMs: 4500 })
          for (const signedShard of signedShards) {
            if (!currentBase()) break
            await pool.publish(targetRelays, signedShard, 6500)
          }
          if (!currentBase()) throw new Error('Group changed while signing')
          const pubRes = await pool.publish(targetRelays, signedEpoch, 6500)
          publishedToRelay = pubRes.acceptedRelays.length > 0
        } catch {
          publishedToRelay = false
        }
        if (publishedToRelay) {
          v2ReseededRef.current.add(`${serverId}:${nextState.epoch}:${nextState.rev}`)
        }

        // A relay echo or another admin's update can arrive while the publish is pending.
        const live = currentBase()
        if (!live) {
          if (identityManager.getWipeGeneration() !== wipeGen) return { ok: false }
          const latest = joinedServersRef.current.find(s => s.id === serverId)
          if (latest?.v2ActiveEpochEventId === signedEpoch.id) {
            return { ok: true, publishedToRelay: true, state: nextState, eventId: signedEpoch.id }
          }
          if (!opts?.silent) pushToast('warning', 'Group changed. Please retry your update.')
          return { ok: false }
        }
        const updatedSummary = summaryFromV2State(live, nextState, signedEpoch.id, actorPk)
        v2CanonicalMetaRef.current.set(serverId, {
          eventId: signedEpoch.id,
          createdAt: signedEpoch.created_at,
          authorPubkey: actorPk,
          epoch: nextState.epoch,
          rev: nextState.rev,
        })
        const newEntry = nextState.epochHistory.find((e) => e.epoch === nextState.epoch)
        if (newEntry) recordExtraEpochSecret(serverId, newEntry)

        const nextListImmediate = joinedServersRef.current.map((s) =>
          s.id === serverId ? updatedSummary : s
        )
        joinedServersRef.current = nextListImmediate
        saveJoinedServers(nextListImmediate)
        setJoinedServers((prev) => {
          const nextList = prev.map((s) => (s.id === serverId ? updatedSummary : s))
          joinedServersRef.current = nextList
          saveJoinedServers(nextList)
          return nextList
        })
        syncActiveChannelMessagesWithV2State(serverId, nextState)
        emitAuditMembershipNoticesRef.current?.(updatedSummary, target.v2State, nextState, false)

        if (opts?.successToast && !opts.silent) {
          pushToast(
            publishedToRelay ? 'success' : 'warning',
            opts.successToast,
            publishedToRelay
              ? undefined
              : 'Saved locally; will sync when relays reconnect.'
          )
        }
        return { ok: true, publishedToRelay, state: nextState, eventId: signedEpoch.id }
      } catch (err) {
        if (!opts?.silent) {
          pushToast(
            'error',
            'Failed to publish group update',
            err instanceof Error ? err.message : 'Encryption or relay error'
          )
        }
        return { ok: false }
      }
    },
    [
      pool,
      identityManager,
      blossomServers,
      recordExtraEpochSecret,
      syncActiveChannelMessagesWithV2State,
      pushToast,
    ]
  )

  const reseedV2GroupOnRelays = useCallback(
    async (
      serverId: string,
      opts?: { force?: boolean; allowInteractiveSign?: boolean }
    ): Promise<boolean> => {
      if (!pool) return false
      const srv = joinedServersRef.current.find((s) => s.id === serverId)
      if (!isV2Server(srv)) return false

      const master = identityManager.getMasterKeyMaterial()
      if (!opts?.allowInteractiveSign && !master.secretKey) return false
      const actorPk = master.pubkey.toLowerCase()
      const founderPk = (srv.founderPubkey ?? '').trim().toLowerCase()
      const perms = getMemberPermissions(srv.v2State, actorPk)
      const canReseed =
        actorPk === founderPk ||
        perms.rotateKeys ||
        perms.invite ||
        perms.manageMetadata
      if (!canReseed) return false

      const reseedKey = `${srv.id}:${srv.v2State.epoch}:${srv.v2State.rev}`
      if (!opts?.force && v2ReseededRef.current.has(reseedKey)) return true

      const curSecretB64 =
        srv.v2State.epochHistory.find((e) => e.epoch === srv.v2State.epoch)?.secretB64 ??
        srv.v2EpochSecretB64
      const epochSecretBytes = curSecretB64 ? base64UrlDecodeV2(curSecretB64) : null
      if (!epochSecretBytes || epochSecretBytes.length !== 32) return false

      v2ReseededRef.current.add(reseedKey)
      const wipeGen = identityManager.getWipeGeneration()
      try {
        // A reissued bundle has new lockboxes. Prefer the original event and its matching shards on relays that still have them.
        const nowSec = Math.max(1, srv.v2State.updatedAt - 1)
        const uploadServers =
          blossomServers.length > 0 ? blossomServers : [...DEFAULT_BLOSSOM_SERVERS]
        const pkg = await buildV2EpochBundlePackage({
          state: srv.v2State,
          epochSecretBytes,
          authorPubkey: actorPk,
          blossomServers: uploadServers,
          signBlossomAuth: (tmpl) => identityManager.signEventWithMaterial(tmpl, master),
          nowSec,
        })
        if (identityManager.getWipeGeneration() !== wipeGen) {
          v2ReseededRef.current.delete(reseedKey)
          return false
        }
        const targetRelays = resolveGroupRelays(
          srv.v2State.relays.length > 0 ? srv.v2State.relays : srv.relays
        )
        const signedShards: NostrEvent[] = []
        for (const shardTmpl of pkg.shardTemplates) {
          signedShards.push(await identityManager.signEventWithMaterial(shardTmpl, master))
        }
        const signedEpoch = await identityManager.signEventWithMaterial(pkg.epochTemplate, master)
        if (identityManager.getWipeGeneration() !== wipeGen) {
          v2ReseededRef.current.delete(reseedKey)
          return false
        }
        await pool.waitForChatRelay(targetRelays, {
          forceWake: Boolean(opts?.force),
          timeoutMs: 4500,
        })
        const stillCurrent = () => {
          const live = joinedServersRef.current.find(s => s.id === serverId)
          return identityManager.getWipeGeneration() === wipeGen && live?.v2State === srv.v2State
        }
        for (const signedShard of signedShards) {
          if (!stillCurrent()) return false
          await pool.publish(targetRelays, signedShard, 6500)
        }
        if (!stillCurrent()) return false
        const pubRes = await pool.publish(targetRelays, signedEpoch, 6500)
        if (!stillCurrent() || pubRes.acceptedRelays.length === 0) {
          v2ReseededRef.current.delete(reseedKey)
          return false
        }
        v2LastIssuedSecRef.current.set(
          serverId,
          Math.max(v2LastIssuedSecRef.current.get(serverId) ?? 0, signedEpoch.created_at)
        )
        if (!v2CanonicalMetaRef.current.has(serverId)) {
          v2CanonicalMetaRef.current.set(serverId, {
            eventId: signedEpoch.id,
            createdAt: signedEpoch.created_at,
            authorPubkey: actorPk,
            epoch: srv.v2State.epoch,
            rev: srv.v2State.rev,
          })
        }
        return true
      } catch {
        v2ReseededRef.current.delete(reseedKey)
        return false
      }
    },
    [pool, identityManager, blossomServers]
  )

  const maybeAutoRotateV2 = useCallback(
    (serverId: string) => {
      const target = joinedServersRef.current.find((s) => s.id === serverId)
      if (!isV2Server(target) || !pool) return
      const myPk = identityManager.getMasterKeyMaterial().pubkey.toLowerCase()
      const perms = getMemberPermissions(target.v2State, myPk)
      if (!perms.rotateKeys) return
      const nowSec = Math.floor(Date.now() / 1000)
      const countKey = `${serverId}:${target.v2State.epoch}`
      const recentCount = v2EpochMsgCountRef.current.get(countKey) ?? 0
      const check = shouldAutoRotateEpoch(target.v2State, nowSec, recentCount)
      if (!check.shouldRotate) return
      if (v2AutoRotateInFlightRef.current.has(serverId)) return
      v2AutoRotateInFlightRef.current.add(serverId)
      void publishV2StateUpdate(
        serverId,
        (prev, actorPk, ts) => ({
          rotate: true,
          nextState: {
            ...prev,
            auditLog: [
              ...prev.auditLog,
              {
                id: generateShortIdV2(8),
                at: ts,
                actorPubkey: actorPk,
                action: 'rotate_key',
                detail:
                  check.reason === 'age'
                    ? `Auto-rotated group key (max age ${prev.rotationPolicy.maxAgeDays}d reached)`
                    : `Auto-rotated group key (${prev.rotationPolicy.maxMessages} messages threshold reached)`,
              },
            ],
          },
        }),
        { silent: true }
      ).finally(() => {
        v2AutoRotateInFlightRef.current.delete(serverId)
      })
    },
    [pool, identityManager, publishV2StateUpdate]
  )

  const trackOptimisticVoiceUrl = useCallback((url: string): string => {
    optimisticVoiceUrlsRef.current.add(url)
    return url
  }, [])

  const releaseOptimisticVoiceUrl = useCallback((url: string, immediate = false) => {
    if (!optimisticVoiceUrlsRef.current.has(url)) return
    const revokeNow = () => {
      if (!optimisticVoiceUrlsRef.current.delete(url)) return
      try {
        URL.revokeObjectURL(url)
      } catch {
        // Ignore
      }
    }
    if (immediate) {
      revokeNow()
      return
    }
    const timer = globalThis.setTimeout(() => {
      optimisticVoiceTimersRef.current.delete(timer)
      revokeNow()
    }, 1500)
    optimisticVoiceTimersRef.current.add(timer)
  }, [])

  const revokeAllOptimisticVoiceUrls = useCallback(() => {
    for (const timer of optimisticVoiceTimersRef.current) {
      globalThis.clearTimeout(timer)
    }
    optimisticVoiceTimersRef.current.clear()
    for (const url of optimisticVoiceUrlsRef.current) {
      try {
        URL.revokeObjectURL(url)
      } catch {
        // Ignore
      }
    }
    optimisticVoiceUrlsRef.current.clear()
  }, [])

  useEffect(() => {
    return () => {
      revokeAllOptimisticVoiceUrls()
    }
  }, [revokeAllOptimisticVoiceUrls])

  const adjustInFlightSend = useCallback((delta: number) => {
    inFlightSendCountRef.current = Math.max(0, inFlightSendCountRef.current + delta)
    setSending(inFlightSendCountRef.current > 0)
  }, [])

  useLayoutEffect(() => {
    replyingToRef.current = replyingTo
  }, [replyingTo])

  useLayoutEffect(() => {
    onBackgroundMessageRef.current = onBackgroundMessage
    onNotifyPushPokeRef.current = onNotifyPushPoke
  }, [onBackgroundMessage, onNotifyPushPoke])

  useLayoutEffect(() => {
    onSeedVoiceBlobRef.current = onSeedVoiceBlob
  }, [onSeedVoiceBlob])

  useLayoutEffect(() => {
    activeServerChanKeyRef.current = activeServerChanKey
    rawMessagesRef.current = rawMessages
    rawMessagesKeyRef.current = activeServerChanKey
  }, [activeServerChanKey, rawMessages])

  useEffect(() => {
    joinedServersRef.current = joinedServers
    saveJoinedServers(joinedServers)
  }, [joinedServers])

  useLayoutEffect(() => {
    ownPubkeysRef.current = ownPubkeys
  }, [ownPubkeys])

  const prevBlockedSetRef = useRef<Set<string>>(blockedSet)
  useLayoutEffect(() => {
    blockedSetRef.current = blockedSet
  }, [blockedSet])

  useEffect(() => {
    const prev = prevBlockedSetRef.current
    prevBlockedSetRef.current = blockedSet

    // Scrub newly-blocked pubkeys out of all persisted server buckets immediately
    for (const pk of blockedSet) {
      if (!prev.has(pk)) {
        scrubBlockedPubkeyFromServerStorage(pk)
      }
    }

    // In-memory active server channel: strip newly-blocked messages into zero-content placeholders,
    // and remove placeholders for unblocked pubkeys.
    setServerMessagesState((state) => {
      let changed = false
      const nextItems: ServerMessage[] = []
      for (const m of state.items) {
        if (m.isSystem) {
          nextItems.push(m)
          continue
        }
        const pk = m.pubkey.toLowerCase()
        if (m.isBlockedPlaceholder) {
          if (blockedSet.has(pk)) {
            nextItems.push(m)
          } else {
            changed = true
          }
          continue
        }
        if (blockedSet.has(pk)) {
          changed = true
          nextItems.push({
            id: m.id,
            serverId: m.serverId,
            channelId: m.channelId,
            pubkey: pk,
            nickname: m.nickname,
            displayHandle: m.displayHandle,
            content: '',
            createdAt: m.createdAt,
            tags: [],
            isOwn: false,
            isBlockedPlaceholder: true,
            encrypted: m.encrypted,
            powBits: 0,
            reactions: [],
            mentions: [],
          })
          continue
        }
        nextItems.push(m)
      }
      return changed ? { ...state, items: nextItems } : state
    })
  }, [blockedSet])

  useLayoutEffect(() => {
    trustedSetRef.current = trustedSet
  }, [trustedSet])

  useLayoutEffect(() => {
    strictWhitelistRef.current = settings.strictWhitelistMode
  }, [settings.strictWhitelistMode])

  useLayoutEffect(() => {
    activeViewRef.current = activeView
  }, [activeView])

  useLayoutEffect(() => {
    lightningAddressRef.current = lightningAddress ?? null
  }, [lightningAddress])

  useLayoutEffect(() => {
    onIngestEventTagsRef.current = onIngestEventTags
  }, [onIngestEventTags])

  /**
   * Channel-safe state + storage mutator for servers:
   * - Never mixes messages from another server/channel into live state or localStorage.
   * - If the user switched away while an async send/upload/reaction/delete was in flight
   *   and `allowBackgroundPersist` is true, updates ONLY the origin channel's storage bucket.
   */
  const updateServerChannelMessages = useCallback(
    (
      serverId: string,
      chanId: string,
      updater: (prevItems: ServerMessage[]) => ServerMessage[] | null,
      opts?: { persist?: boolean; allowBackgroundPersist?: boolean }
    ) => {
      const targetKey = makeServerChanKey(serverId, chanId)
      const shouldPersist = opts?.persist !== false
      const allowBg = opts?.allowBackgroundPersist === true
      const keepForTarget = (list: ServerMessage[]): ServerMessage[] =>
        list.filter((m) => m.isSystem || (m.serverId === serverId && m.channelId === chanId))

      if (activeServerChanKeyRef.current !== targetKey) {
        if (allowBg && shouldPersist) {
          const cached = loadServerChannelMessages(serverId, chanId)
          const updated = updater(cached)
          if (updated && updated !== cached) {
            saveServerChannelMessages(serverId, chanId, keepForTarget(updated))
          }
        }
        return
      }

      setServerMessagesState((prev) => {
        if (activeServerChanKeyRef.current !== targetKey) {
          if (allowBg && shouldPersist) {
            const cached = loadServerChannelMessages(serverId, chanId)
            const updated = updater(cached)
            if (updated && updated !== cached) {
              saveServerChannelMessages(serverId, chanId, keepForTarget(updated))
            }
          }
          return prev
        }

        const baseItems =
          prev.key === targetKey
            ? prev.items
            : backfillServerReplies(
                loadServerChannelMessages(serverId, chanId).filter(
                  (m) => m.isSystem || !blockedSetRef.current.has(m.pubkey.toLowerCase())
                )
              )
        const updated = updater(baseItems)
        if (!updated || updated === baseItems) {
          return prev.key === targetKey ? prev : { key: targetKey, items: baseItems }
        }
        const safeItems = keepForTarget(updated)
        if (shouldPersist) {
          saveServerChannelMessages(serverId, chanId, safeItems)
        }
        return { key: targetKey, items: safeItems }
      })
    },
    []
  )

  const recordServerNickname = useCallback(
    (
      serverId: string,
      pubkey: string,
      nickname: string | null | undefined,
      atSec = 0
    ) => {
      if (!serverId) return
      const pk = pubkey.trim().toLowerCase()
      if (!/^[0-9a-f]{64}$/.test(pk)) return
      const clean = pickNonAnonName(nickname)
      if (!clean) return

      let srvMap = serverNickCacheRef.current.get(serverId)
      if (!srvMap) {
        srvMap = new Map()
        serverNickCacheRef.current.set(serverId, srvMap)
      }
      const prev = srvMap.get(pk)
      if (prev && atSec > 0 && prev.at > atSec) return
      const nextAt = Math.max(atSec, prev?.at ?? 0)
      if (prev && prev.nickname === clean) {
        if (nextAt > prev.at) srvMap.set(pk, { nickname: clean, at: nextAt })
        return
      }
      srvMap.set(pk, { nickname: clean, at: nextAt })
      const view = activeViewRef.current
      if (view.type === 'server' && view.serverId === serverId) {
        setServerNickCacheVersion((v) => v + 1)
      }
    },
    []
  )

  const ensureServerNickCacheSeeded = useCallback((server: ServerSummary) => {
    const chanSig = server.channels
      .map((c) => c.id)
      .sort()
      .join(',')
    if (seededServerNickSigRef.current.get(server.id) === chanSig) return
    seededServerNickSigRef.current.set(server.id, chanSig)

    let srvMap = serverNickCacheRef.current.get(server.id)
    if (!srvMap) {
      srvMap = new Map()
      serverNickCacheRef.current.set(server.id, srvMap)
    }
    const bannedSet = new Set(server.bannedPubkeys.map((p) => p.toLowerCase()))
    for (const ch of server.channels) {
      const cached = loadServerChannelMessages(server.id, ch.id)
      for (const m of cached) {
        if (m.isSystem || m.isBlockedPlaceholder) continue
        const pk = m.pubkey.toLowerCase()
        if (!/^[0-9a-f]{64}$/.test(pk)) continue
        if (blockedSetRef.current.has(pk) || bannedSet.has(pk)) continue
        const clean = pickNonAnonName(m.nickname)
        if (!clean) continue
        const prev = srvMap.get(pk)
        if (!prev || m.createdAt >= prev.at) {
          srvMap.set(pk, { nickname: clean, at: m.createdAt })
        }
      }
    }
  }, [])

  const profileNameRef = useRef(getProfileName)
  useLayoutEffect(() => { profileNameRef.current = getProfileName }, [getProfileName])
  const resolveGroupMemberHandle = useCallback(
    (pk: string, v2State?: SecureGroupStateV2 | null, nicknameHint?: string): string => {
      const cleanPk = pk.trim().toLowerCase()
      const myPk = identityManager.getMasterKeyMaterial().pubkey.toLowerCase()
      const stateNick = v2State?.members
        .find((m) => m.pubkey.toLowerCase() === cleanPk)
        ?.nicknameHint?.trim()
      const crossChanNick = v2State
        ? serverNickCacheRef.current.get(v2State.id)?.get(cleanPk)?.nickname
        : undefined
      const nick =
        pickNonAnonName(
          cleanPk === myPk ? identityManager.getNickname() : undefined,
          nicknameHint,
          presenceTracker.getNickname(cleanPk),
          crossChanNick,
          profileNameRef.current?.(cleanPk),
          stateNick
        ) ?? ''
      return formatDisplayHandle(nick, cleanPk)
    },
    [identityManager, presenceTracker]
  )

  const emitGroupMembershipNotice = useCallback(
    (opts: {
      server: ServerSummary
      kind: GroupMembershipNoticeKind
      targetPubkey: string
      actorPubkey?: string
      action?: 'join_invite' | 'add_member' | 'leave' | 'kick' | 'ban'
      reason?: string
      nicknameHint?: string
      actorNicknameHint?: string
      v2StateOverride?: SecureGroupStateV2 | null
      atSec?: number
      auditId?: string
      allowToast?: boolean
    }): boolean => {
      const targetPk = opts.targetPubkey.trim().toLowerCase()
      if (!/^[0-9a-f]{64}$/.test(targetPk)) return false
      const actorPk = opts.actorPubkey?.trim().toLowerCase()
      const defaultChannel = opts.server.channels[0]
      if (!defaultChannel) return false

      const atSec =
        typeof opts.atSec === 'number' && Number.isFinite(opts.atSec) && opts.atSec > 0
          ? Math.trunc(opts.atSec)
          : Math.floor(Date.now() / 1000)

      const joinedSec = opts.server.joinedAt > 0 ? Math.floor(opts.server.joinedAt / 1000) : 0
      if (joinedSec > 0 && atSec < joinedSec - 10) {
        return false
      }

      if (opts.auditId && emittedAuditIdsRef.current.has(opts.auditId)) {
        return false
      }

      const noticeKey = `${opts.server.id}:${opts.kind}:${targetPk}`
      const prevEmittedAt = emittedMembershipNoticeRef.current.get(noticeKey)
      if (
        prevEmittedAt !== undefined &&
        Math.abs(atSec - prevEmittedAt) <= MEMBERSHIP_NOTICE_DEDUPE_WINDOW_SEC
      ) {
        if (opts.auditId) {
          emittedAuditIdsRef.current.add(opts.auditId)
        }
        return false
      }

      const recordDedup = () => {
        const map = emittedMembershipNoticeRef.current
        if (map.has(noticeKey)) {
          map.delete(noticeKey)
        } else if (map.size >= MAX_MEMBERSHIP_NOTICE_KEYS) {
          const oldest = map.keys().next().value
          if (oldest !== undefined) map.delete(oldest)
        }
        map.set(noticeKey, atSec)
        if (opts.auditId) {
          const set = emittedAuditIdsRef.current
          if (set.size >= MAX_EMITTED_AUDIT_IDS) {
            const oldest = set.values().next().value
            if (oldest !== undefined) set.delete(oldest)
          }
          set.add(opts.auditId)
        }
      }

      const persistedMsgs = loadServerChannelMessages(opts.server.id, defaultChannel.id)
      if (
        hasExistingPersistedMembershipNotice(
          persistedMsgs,
          opts.kind,
          targetPk,
          atSec,
          opts.auditId
        )
      ) {
        recordDedup()
        return false
      }

      const state = opts.v2StateOverride ?? (isV2Server(opts.server) ? opts.server.v2State : null)
      const targetHandle = resolveGroupMemberHandle(targetPk, state, opts.nicknameHint)
      const actorHandle =
        actorPk && /^[0-9a-f]{64}$/.test(actorPk)
          ? resolveGroupMemberHandle(actorPk, state, opts.actorNicknameHint)
          : ''
      const customReason = extractCustomModerationReason(opts.reason)

      let noticeText = ''
      if (opts.kind === 'join') {
        noticeText =
          opts.action === 'add_member' && actorHandle
            ? `${targetHandle} was added to the group by ${actorHandle}`
            : `${targetHandle} joined the group`
      } else if (opts.kind === 'leave') {
        noticeText = `${targetHandle} left the group`
      } else if (opts.kind === 'kick') {
        const base = actorHandle
          ? `${targetHandle} was kicked by ${actorHandle}`
          : `${targetHandle} was kicked from the group`
        noticeText = customReason ? `${base} — ${customReason}` : base
      } else {
        const base = actorHandle
          ? `${targetHandle} was banned by ${actorHandle}`
          : `${targetHandle} was banned from the group`
        noticeText = customReason ? `${base} — ${customReason}` : base
      }

      const sysTags: string[][] = [
        ['agnostr-sys', opts.kind],
        ['agnostr-sys-target', targetPk],
        ...(opts.auditId ? [['agnostr-sys-audit', opts.auditId]] : []),
      ]
      const sysMsg: ServerMessage = {
        id: opts.auditId
          ? `sys-mem-${opts.kind}-${opts.auditId}`
          : `sys-mem-${opts.kind}-${targetPk.slice(0, 12)}-${atSec}`,
        serverId: opts.server.id,
        channelId: defaultChannel.id,
        pubkey: targetPk,
        nickname: 'System',
        displayHandle: 'System',
        content: noticeText,
        createdAt: atSec,
        tags: sysTags,
        isOwn: false,
        isSystem: true,
        encrypted: Boolean(opts.server.encrypted),
        powBits: 0,
        reactions: [],
        mentions: [],
      }

      recordDedup()
      updateServerChannelMessages(
        opts.server.id,
        defaultChannel.id,
        (prev) => {
          if (
            prev.some((m) => m.id === sysMsg.id) ||
            hasExistingPersistedMembershipNotice(prev, opts.kind, targetPk, atSec, opts.auditId)
          ) {
            return null
          }
          return sortChannelMessagesWithPending([...prev, sysMsg], 'pending-srv-').slice(-Math.max(350, prev.length))
        },
        { allowBackgroundPersist: true }
      )

      const myPk = identityManager.getMasterKeyMaterial().pubkey.toLowerCase()
      const isViewingDefaultChannel =
        activeViewRef.current.type === 'server' &&
        activeViewRef.current.serverId === opts.server.id &&
        activeViewRef.current.channelId === defaultChannel.id
      if (
        opts.allowToast !== false &&
        targetPk !== myPk &&
        actorPk !== myPk &&
        !isViewingDefaultChannel
      ) {
        pushToast(
          opts.kind === 'ban' || opts.kind === 'kick' ? 'warning' : 'info',
          opts.server.name,
          noticeText
        )
      }
      return true
    },
    [identityManager, pushToast, resolveGroupMemberHandle, updateServerChannelMessages]
  )

  const emitAuditMembershipNotices = useCallback(
    (
      server: ServerSummary,
      prevState: SecureGroupStateV2 | null,
      nextState: SecureGroupStateV2,
      allowToast: boolean
    ) => {
      const prevAuditIds = new Set((prevState?.auditLog ?? []).map((a) => a.id))
      for (const entry of nextState.auditLog) {
        if (!entry || prevAuditIds.has(entry.id) || !entry.targetPubkey) continue
        if (entry.action === 'join_invite' || entry.action === 'add_member') {
          emitGroupMembershipNotice({
            server,
            kind: 'join',
            action: entry.action,
            targetPubkey: entry.targetPubkey,
            actorPubkey: entry.actorPubkey,
            v2StateOverride: nextState,
            atSec: entry.at,
            auditId: entry.id,
            allowToast,
          })
        } else if (entry.action === 'leave') {
          emitGroupMembershipNotice({
            server,
            kind: 'leave',
            action: 'leave',
            targetPubkey: entry.targetPubkey,
            actorPubkey: entry.actorPubkey,
            v2StateOverride: prevState ?? nextState,
            atSec: entry.at,
            auditId: entry.id,
            allowToast,
          })
        } else if (entry.action === 'kick') {
          emitGroupMembershipNotice({
            server,
            kind: 'kick',
            action: 'kick',
            targetPubkey: entry.targetPubkey,
            actorPubkey: entry.actorPubkey,
            reason: entry.detail,
            v2StateOverride: prevState ?? nextState,
            atSec: entry.at,
            auditId: entry.id,
            allowToast,
          })
        } else if (entry.action === 'ban') {
          emitGroupMembershipNotice({
            server,
            kind: 'ban',
            action: 'ban',
            targetPubkey: entry.targetPubkey,
            actorPubkey: entry.actorPubkey,
            reason: nextState.banReasons?.[entry.targetPubkey.toLowerCase()] ?? entry.detail,
            v2StateOverride: prevState ?? nextState,
            atSec: entry.at,
            auditId: entry.id,
            allowToast,
          })
        }
      }
    },
    [emitGroupMembershipNotice]
  )

  useLayoutEffect(() => {
    emitAuditMembershipNoticesRef.current = emitAuditMembershipNotices
  }, [emitAuditMembershipNotices])

  const removeUnconfirmedServerMessage = useCallback(
    (serverId: string, chanId: string, messageId: string) => {
      const cleanId = messageId.trim()
      if (!serverId || !chanId || !cleanId) return
      updateServerChannelMessages(
        serverId,
        chanId,
        (prev) => {
          const target = prev.find((m) => m.id === cleanId)
          if (!target || !target.isOwn || !isUnconfirmed(target)) return null
          return prev.filter((m) => m.id !== cleanId)
        },
        { allowBackgroundPersist: true }
      )
    },
    [updateServerChannelMessages]
  )

  const discardFailedServerMessage = useCallback(
    (messageId: string) => {
      const cleanId = messageId.trim()
      if (!cleanId) return
      chatRetries.discard(cleanId)
      const view = activeViewRef.current
      if (view.type === 'server') {
        const srv = joinedServersRef.current.find((s) => s.id === view.serverId)
        const chan =
          srv?.channels.find((c) => c.id === view.channelId) ?? srv?.channels[0] ?? null
        if (srv && chan) {
          removeUnconfirmedServerMessage(srv.id, chan.id, cleanId)
          return
        }
      }
      const currentKey = activeServerChanKeyRef.current
      if (currentKey) {
        for (const srv of joinedServersRef.current) {
          for (const chan of srv.channels) {
            if (makeServerChanKey(srv.id, chan.id) === currentKey) {
              removeUnconfirmedServerMessage(srv.id, chan.id, cleanId)
              return
            }
          }
        }
      }
    },
    [removeUnconfirmedServerMessage]
  )

  const recomputeServerUnreads = useCallback(() => {
    const blocked = blockedSetRef.current
    const trusted = trustedSetRef.current
    const own = ownPubkeysRef.current
    const strict = strictWhitelistRef.current

    // Scrub permanently blocked senders from unread ledger
    for (const [key, items] of Array.from(serverUnreadItemsRef.current.entries())) {
      const unblocked = items.filter((item) => !blocked.has(item.pubkey))
      if (unblocked.length === 0) {
        serverUnreadItemsRef.current.delete(key)
      } else if (unblocked.length !== items.length) {
        serverUnreadItemsRef.current.set(key, unblocked)
      }
    }

    setJoinedServers((prev) => {
      let anyChanged = false
      const next = prev.map((s) => {
        const banned = new Set(s.bannedPubkeys.map((p) => p.toLowerCase()))
        let serverChanged = false
        const nextChannels = s.channels.map((c) => {
          const key = makeServerChanKey(s.id, c.id)
          const rawItems = serverUnreadItemsRef.current.get(key)
          let unread = 0
          let mentions = 0
          if (rawItems && rawItems.length > 0) {
            const cleaned = rawItems.filter((item) => !banned.has(item.pubkey))
            if (cleaned.length !== rawItems.length) {
              if (cleaned.length === 0) serverUnreadItemsRef.current.delete(key)
              else serverUnreadItemsRef.current.set(key, cleaned)
            }
            for (const item of cleaned) {
              if (blocked.has(item.pubkey)) continue
              if (strict && !own.has(item.pubkey) && !trusted.has(item.pubkey)) continue
              unread += 1
              if (item.isDirectPing) mentions += 1
            }
          }
          if ((c.unreadCount ?? 0) === unread && (c.mentionCount ?? 0) === mentions) {
            return c
          }
          serverChanged = true
          return { ...c, unreadCount: unread, mentionCount: mentions }
        })

        const totalUnread = nextChannels.reduce((acc, c) => acc + (c.unreadCount ?? 0), 0)
        const totalMentions = nextChannels.reduce((acc, c) => acc + (c.mentionCount ?? 0), 0)
        if (!serverChanged && s.unreadCount === totalUnread && s.mentionCount === totalMentions) {
          return s
        }
        anyChanged = true
        return {
          ...s,
          channels: nextChannels,
          unreadCount: totalUnread,
          mentionCount: totalMentions,
        }
      })
      return anyChanged ? next : prev
    })
  }, [])

  const incrementServerChannelUnread = useCallback(
    (
      serverId: string,
      channelId: string,
      isDirectPing: boolean,
      meta?: { id: string; pubkey: string }
    ) => {
      const pk = meta?.pubkey.toLowerCase() ?? ''
      if (pk) {
        if (blockedSetRef.current.has(pk) || ownPubkeysRef.current.has(pk)) return
        if (strictWhitelistRef.current && !trustedSetRef.current.has(pk)) return
        const srv = joinedServersRef.current.find((s) => s.id === serverId)
        if (srv?.bannedPubkeys.some((b) => b.toLowerCase() === pk)) return
      }

      const key = makeServerChanKey(serverId, channelId)
      const itemId = meta?.id ?? `srv-unread-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`
      const list = serverUnreadItemsRef.current.get(key) ?? []
      if (list.some((item) => item.id === itemId)) return
      list.push({ id: itemId, pubkey: pk, isDirectPing })
      if (list.length > 400) {
        list.splice(0, list.length - 400)
      }
      serverUnreadItemsRef.current.set(key, list)
      recomputeServerUnreads()
    },
    [recomputeServerUnreads]
  )

  const clearServerChannelUnread = useCallback(
    (serverId: string, channelId: string) => {
      serverUnreadItemsRef.current.delete(makeServerChanKey(serverId, channelId))
      recomputeServerUnreads()
    },
    [recomputeServerUnreads]
  )

  // Immediately recompute server & channel unread/mention counts when mute/block or whitelist changes
  useEffect(() => {
    recomputeServerUnreads()
  }, [blockedSet, trustedSet, ownPubkeys, settings.strictWhitelistMode, recomputeServerUnreads])

  // Watch window.location.hash for `#invite=...` deep links (never silently auto-join!)
  useEffect(() => {
    const onHash = () => {
      const invite = extractInviteFromHash(window.location.hash || '')
      if (invite) setPendingInvite(invite)
    }
    window.addEventListener('hashchange', onHash)
    return () => window.removeEventListener('hashchange', onHash)
  }, [])

  const clearPendingInvite = useCallback(() => {
    setPendingInvite(null)
    try {
      if ((window.location.hash || '').toLowerCase().startsWith('#invite=')) {
        window.history.replaceState(
          window.history.state,
          '',
          `${window.location.pathname}${window.location.search}`
        )
      }
    } catch {
      // Ignore
    }
  }, [])

  const activeServerRelays = useMemo(() => {
    const set = new Set<string>()
    if (activeServer && activeServer.kind === 'virtual') {
      for (const u of resolveGroupRelays(activeServer.relays)) set.add(u)
    }
    for (const s of joinedServers) {
      if (s.kind !== 'virtual') continue
      for (const u of resolveGroupRelays(s.relays)) set.add(u)
    }
    return Array.from(set).slice(0, 14)
  }, [activeServer, joinedServers])

  // Live metadata sync for legacy v1 virtual groups (kind 30078)
  const activeServerKey = activeServer
    ? `${activeServer.id}|${activeServer.kind}|${activeServer.protocolVersion ?? 1}|${activeServer.founderPubkey}`
    : ''

  useEffect(() => {
    if (!pool || !activeServer) return
    let cancelled = false

    if (activeServer.kind === 'virtual' && activeServer.protocolVersion !== 2) {
      const targetRelays = resolveGroupRelays(activeServer.relays)
      const filter = activeServer.founderPubkey
        ? { kinds: [KIND_VIRTUAL_MANIFEST], authors: [activeServer.founderPubkey], '#d': [manifestDTag(activeServer.id)], limit: 5 }
        : { kinds: [KIND_VIRTUAL_MANIFEST], '#d': [manifestDTag(activeServer.id)], limit: 5 }

      const unsub = pool.subscribe(
        `agnostr-srv-meta-${++serverSubSeqRef.current}`,
        targetRelays,
        [filter],
        {
          onEvent: (ev) => {
            if (cancelled) return
            if (!verifyEventCached(ev)) return
            if (cancelled) return
            const manifest = parseVirtualManifestEvent(
              ev,
              activeServer.id,
              activeServer.founderPubkey || undefined
            )
            if (!manifest) return

            const prevSrv = joinedServersRef.current.find((s) => s.id === activeServer.id)
            if (prevSrv && prevSrv.protocolVersion !== 2 && manifest.rev > prevSrv.rev) {
              const prevBanSet = new Set(prevSrv.bannedPubkeys.map((p) => p.toLowerCase()))
              for (const rawBan of manifest.bannedPubkeys) {
                const banPk = rawBan.toLowerCase()
                if (!prevBanSet.has(banPk)) {
                  emitGroupMembershipNotice({
                    server: prevSrv,
                    kind: 'ban',
                    action: 'ban',
                    targetPubkey: banPk,
                    actorPubkey: ev.pubkey.toLowerCase(),
                    atSec: manifest.updatedAt,
                    allowToast: true,
                  })
                }
              }
            }

            setJoinedServers((prev) =>
              prev.map((s) => {
                if (s.id !== activeServer.id) return s
                if (s.protocolVersion === 2) return s
                if (manifest.rev < s.rev) return s
                const existingById = new Map(s.channels.map((c) => [c.id, c]))
                const mergedChannels = manifest.channels.map((c) => {
                  const prevChan = existingById.get(c.id)
                  return {
                    ...c,
                    unreadCount: prevChan?.unreadCount ?? 0,
                    mentionCount: prevChan?.mentionCount ?? 0,
                  }
                })
                return {
                  ...s,
                  name: manifest.name,
                  description: manifest.description,
                  icon: getGroupSpecifier(manifest.name, manifest.icon),
                  picture: manifest.picture,
                  accentColor: manifest.accentColor,
                  founderPubkey: manifest.founderPubkey,
                  channels: mergedChannels,
                  moderators: manifest.moderators,
                  bannedPubkeys: manifest.bannedPubkeys,
                  relays: manifest.relays,
                  rev: manifest.rev,
                  unreadCount: mergedChannels.reduce((acc, c) => acc + (c.unreadCount ?? 0), 0),
                  mentionCount: mergedChannels.reduce((acc, c) => acc + (c.mentionCount ?? 0), 0),
                }
              })
            )
          },
        }
      )
      return () => {
        cancelled = true
        unsub()
      }
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [pool, activeServerKey])

  // Global E2EE Group Protocol v2 (`ag2`) Epoch Bundle sync, compacted v2 self-healing,
  // legacy v1 -> v2 auto-upgrade watch, and background Join Enrollment listener
  const v2WatchKey = useMemo(
    () =>
      joinedServers
        .filter((s) => isV2GroupSummary(s) || isLegacyV1EncryptedServer(s))
        .map((s) =>
          isV2GroupSummary(s)
            ? `v2:${s.id}:${s.founderPubkey.trim().toLowerCase()}:${s.v2Epoch ?? s.v2State?.epoch ?? 1}:${s.v2State ? 'full' : 'partial'}:${s.relays.join(',')}`
            : `v1:${s.id}:${s.founderPubkey.trim().toLowerCase()}:${s.relays.join(',')}`
        )
        .sort()
        .join('|'),
    [joinedServers]
  )

  // Silently reseed existing v2 groups onto the current healthy relay set once per session
  // (skipped in NIP-07 extension mode to avoid unsolicited signing prompts on startup)
  useEffect(() => {
    if (!pool || !v2WatchKey) return
    const v2Servers = joinedServersRef.current.filter((s) => isV2Server(s))
    if (v2Servers.length === 0) return
    let cancelled = false
    const run = async () => {
      for (const srv of v2Servers) {
        if (cancelled) return
        await reseedV2GroupOnRelays(srv.id)
      }
    }
    void run()
    return () => {
      cancelled = true
    }
  }, [pool, v2WatchKey, reseedV2GroupOnRelays])

  useEffect(() => {
    if (!pool || !v2WatchKey) return
    const v2Servers = joinedServersRef.current.filter((s) => isV2GroupSummary(s))
    const legacyV1EncryptedServers = joinedServersRef.current.filter((s) =>
      isLegacyV1EncryptedServer(s)
    )
    if (v2Servers.length === 0 && legacyV1EncryptedServers.length === 0) return

    let cancelled = false
    const wipeGen = identityManager.getWipeGeneration()
    const unsubs: Array<() => void> = []

    const stateTagToServerId = new Map<string, string>()
    const joinTagToServerId = new Map<string, string>()
    const relaySet = new Set<string>()
    const stateTags: string[] = []
    const joinTags: string[] = []
    const shardTags: string[] = []

    for (const srv of v2Servers) {
      const founderPk = (srv.founderPubkey ?? '').trim().toLowerCase()
      if (!/^[0-9a-f]{64}$/.test(founderPk)) continue
      for (const r of resolveGroupRelays(srv.relays)) relaySet.add(r)
      const sTag = getV2StateTag(srv.id, founderPk)
      stateTagToServerId.set(sTag, srv.id)
      stateTags.push(sTag)
      const curEp = srv.v2Epoch ?? srv.v2State?.epoch ?? 1
      shardTags.push(getV2ShardTag(srv.id, founderPk, curEp))
      shardTags.push(getV2ShardTag(srv.id, founderPk, curEp + 1))

      if (isV2Server(srv)) {
        const jTag = getV2JoinTag(srv.id, founderPk)
        joinTagToServerId.set(jTag, srv.id)
        joinTags.push(jTag)
      }
    }

    for (const srv of legacyV1EncryptedServers) {
      for (const r of resolveGroupRelays(srv.relays)) relaySet.add(r)
      const founderPk = srv.founderPubkey.trim().toLowerCase()
      const sTag = getV2StateTag(srv.id, founderPk)
      stateTagToServerId.set(sTag, srv.id)
      stateTags.push(sTag)
      shardTags.push(getV2ShardTag(srv.id, founderPk, 1))
      shardTags.push(getV2ShardTag(srv.id, founderPk, 2))
    }

    const relays = Array.from(relaySet).slice(0, 12)
    if (relays.length === 0 || stateTags.length === 0) return

    const blobReads = new AbortController()
    const shardsByGroup = new Map<string, NostrEvent[]>()
    const shardRequests = new Map<string, () => void>()
    const requestShards = (server: ServerSummary, epoch: number) => {
      const tag = getV2ShardTag(server.id, server.founderPubkey, epoch)
      if (shardRequests.has(tag) || shardRequests.size >= 8) return
      // A device returning after several rotations needs shards beyond the next epoch.
      const sub = watchRelayRead(pool, `agnostr-v2-shards-${++serverSubSeqRef.current}`,
        resolveGroupRelays(server.relays), [{ kinds: [KIND_GROUP_V2_SHARD], '#t': [tag], limit: 200 }],
        { onEvent: ev => { if (getTagValue(ev.tags, 'd')?.startsWith('ag2:sh:')) onEpochEvent(ev) } })
      const timer = window.setTimeout(() => {
        sub.stop()
        shardRequests.delete(tag)
      }, 30000)
      shardRequests.set(tag, () => { window.clearTimeout(timer); sub.stop() })
    }
    const pendingShardBundles = new Map<string, NonNullable<ReturnType<typeof parseV2EpochBundleEvent>>[]>()
    const seenEpochEventIds = new Set<string>()

    const processParsedBundle = async (
      parsed: NonNullable<ReturnType<typeof parseV2EpochBundleEvent>>
    ) => {
      if (cancelled || identityManager.getWipeGeneration() !== wipeGen) return
      const liveSrv = joinedServersRef.current.find((s) => s.id === parsed.groupId)
      if (!liveSrv) return
      const existingV2Srv: V2ServerSummary | null = isV2Server(liveSrv) ? liveSrv : null
      const isPartialV2 = !existingV2Srv && isV2GroupSummary(liveSrv)
      const isLegacyV1 = !existingV2Srv && !isPartialV2 && isLegacyV1EncryptedServer(liveSrv)
      if (!existingV2Srv && !isPartialV2 && !isLegacyV1) return

      // For legacy v1 encrypted servers, only trust Epoch bundles signed by the recorded founder
      if (isLegacyV1) {
        const expectedFounder = liveSrv.founderPubkey.trim().toLowerCase()
        if (parsed.authorPubkey.toLowerCase() !== expectedFounder) return
      }

      if (parsed.envelope.shardCount) {
        const list = pendingShardBundles.get(parsed.groupId) ?? []
        if (!list.some(b => b.event.id === parsed.event.id)) {
          pendingShardBundles.set(parsed.groupId, [...list.slice(-10), parsed])
        }
      }
      const resolved = await resolveEpochBundlePayload({
        signal: blobReads.signal,
        parsedBundle: parsed,
        shardEvents: shardsByGroup.get(parsed.groupId),
      })
      if (cancelled || identityManager.getWipeGeneration() !== wipeGen) return
      if (!resolved) {
        if (parsed.envelope.shardCount) requestShards(liveSrv, parsed.envelope.epoch)
        seenEpochEventIds.delete(parsed.event.id)
        return
      }

      const master = identityManager.getMasterKeyMaterial()
      const masterPk = master.pubkey.toLowerCase()
      let epochSecretBytes: Uint8Array | null = null
      if (master.secretKey) {
        epochSecretBytes = await unlockEpochForMember({
          groupId: liveSrv.id,
          epoch: parsed.envelope.epoch,
          ephPk: parsed.envelope.ephPk,
          slots: resolved.slots,
          memberSecretKey: master.secretKey,
        })
      }
      if (!epochSecretBytes && (existingV2Srv || isPartialV2) && liveSrv.v2PendingInviteSecret) {
        epochSecretBytes = await unlockEpochForInvite({
          groupId: liveSrv.id,
          epoch: parsed.envelope.epoch,
          slots: resolved.slots,
          inviteId: liveSrv.v2PendingInviteSecret.inviteId,
          inviteSecretB64: liveSrv.v2PendingInviteSecret.secretB64,
        })
      }

      if (cancelled || identityManager.getWipeGeneration() !== wipeGen) return

      if (!epochSecretBytes && resolved.incomplete) {
        requestShards(liveSrv, parsed.envelope.epoch)
        seenEpochEventIds.delete(parsed.event.id)
        return
      }
      if (parsed.envelope.shardCount) {
        const list = pendingShardBundles.get(parsed.groupId) ?? []
        pendingShardBundles.set(parsed.groupId, list.filter(b => b.event.id !== parsed.event.id))
      }
      if (!epochSecretBytes) {
        if (!existingV2Srv) {
          seenEpochEventIds.delete(parsed.event.id)
          return
        }
        // Only warn if a strictly newer epoch was signed by the founder or a known authorized actor
        const curEpoch = existingV2Srv.v2Epoch ?? existingV2Srv.v2State.epoch
        if (parsed.envelope.epoch > curEpoch) {
          const authorIsKnown =
            parsed.authorPubkey === existingV2Srv.founderPubkey.toLowerCase() ||
            Boolean(getMemberEffectiveRole(existingV2Srv.v2State, parsed.authorPubkey))
          const alertKey = `${existingV2Srv.id}:${parsed.envelope.epoch}`
          if (authorIsKnown && !v2RevokedAlertedRef.current.has(alertKey)) {
            v2RevokedAlertedRef.current.add(alertKey)
            pushToast(
              'warning',
              `You no longer have access to newer messages in "${existingV2Srv.name}"`,
              'Your cached local history remains readable.'
            )
          }
        }
        return
      }

      const nextState = await decryptStateV2(
        epochSecretBytes,
        liveSrv.id,
        parsed.envelope.epoch,
        parsed.envelope.rev,
        resolved.stateCiphertext
      )
      if (!nextState || cancelled || identityManager.getWipeGeneration() !== wipeGen) return

      // Re-fetch latest live state before validation & merge
      const latestSrv = joinedServersRef.current.find((s) => s.id === parsed.groupId)
      if (!latestSrv || nextState.founderPubkey !== latestSrv.founderPubkey.toLowerCase()) return
      if (isV2Server(latestSrv) && nextState.epoch <= latestSrv.v2State.epoch &&
          (parsed.authorPubkey === latestSrv.founderPubkey || getMemberEffectiveRole(latestSrv.v2State, parsed.authorPubkey))) {
        recordExtraEpochSecret(latestSrv.id, {
          epoch: nextState.epoch, secretB64: base64UrlEncodeV2(epochSecretBytes), startedAt: nextState.epochStartedAt,
        })
      }

      // Self-heal a synced/compacted v2 group that temporarily lacked full v2State
      if (!isV2Server(latestSrv) && isV2GroupSummary(latestSrv)) {
        const expectedFounder = (latestSrv.founderPubkey ?? '').trim().toLowerCase()
        const minEpoch = latestSrv.v2Epoch ?? 1
        if (
          nextState.id !== latestSrv.id ||
          (expectedFounder && nextState.founderPubkey.toLowerCase() !== expectedFounder) ||
          nextState.epoch < minEpoch ||
          (nextState.epoch === latestSrv.v2Epoch && nextState.rev < latestSrv.rev)
        ) {
          return
        }
        for (const ep of nextState.epochHistory) {
          recordExtraEpochSecret(latestSrv.id, ep)
        }
        const incomingMeta: EpochCandidateMeta = {
          eventId: parsed.event.id,
          createdAt: parsed.event.created_at,
          authorPubkey: parsed.authorPubkey,
          epoch: nextState.epoch,
          rev: nextState.rev,
        }
        v2CanonicalMetaRef.current.set(latestSrv.id, incomingMeta)
        v2LastIssuedSecRef.current.set(
          latestSrv.id,
          Math.max(v2LastIssuedSecRef.current.get(latestSrv.id) ?? 0, parsed.event.created_at)
        )
        const healedSummary = summaryFromV2State(latestSrv, nextState, parsed.event.id, masterPk)
        const nextListImmediate = joinedServersRef.current.map((s) =>
          s.id === latestSrv.id && !isV2Server(s) ? healedSummary : s
        )
        joinedServersRef.current = nextListImmediate
        saveJoinedServers(nextListImmediate)
        setJoinedServers((prev) => {
          const nextList = prev.map((s) =>
            s.id === latestSrv.id && !isV2Server(s) ? healedSummary : s
          )
          joinedServersRef.current = nextList
          saveJoinedServers(nextList)
          return nextList
        })
        syncActiveChannelMessagesWithV2State(latestSrv.id, nextState)
        return
      }

      // Auto-promote legacy v1 encrypted virtual server when founder publishes a valid v2 Epoch 1+ bundle
      if (!isV2Server(latestSrv)) {
        if (!isLegacyV1EncryptedServer(latestSrv)) return
        const expectedFounder = latestSrv.founderPubkey.trim().toLowerCase()
        if (
          parsed.authorPubkey.toLowerCase() !== expectedFounder ||
          nextState.id !== latestSrv.id ||
          nextState.founderPubkey.toLowerCase() !== expectedFounder ||
          nextState.epoch < 1
        ) {
          return
        }
        for (const ep of nextState.epochHistory) {
          recordExtraEpochSecret(latestSrv.id, ep)
        }
        const incomingMeta: EpochCandidateMeta = {
          eventId: parsed.event.id,
          createdAt: parsed.event.created_at,
          authorPubkey: parsed.authorPubkey,
          epoch: nextState.epoch,
          rev: nextState.rev,
        }
        v2CanonicalMetaRef.current.set(latestSrv.id, incomingMeta)
        v2LastIssuedSecRef.current.set(
          latestSrv.id,
          Math.max(v2LastIssuedSecRef.current.get(latestSrv.id) ?? 0, parsed.event.created_at)
        )
        const promotedSummary = summaryFromV2State(latestSrv, nextState, parsed.event.id, masterPk)
        const nextListImmediate = joinedServersRef.current.map((s) =>
          s.id === latestSrv.id && s.protocolVersion !== 2 ? promotedSummary : s
        )
        joinedServersRef.current = nextListImmediate
        saveJoinedServers(nextListImmediate)
        setJoinedServers((prev) => {
          const nextList = prev.map((s) =>
            s.id === latestSrv.id && s.protocolVersion !== 2 ? promotedSummary : s
          )
          joinedServersRef.current = nextList
          saveJoinedServers(nextList)
          return nextList
        })
        syncActiveChannelMessagesWithV2State(latestSrv.id, nextState)
        pushToast(
          'info',
          `"${nextState.name}" upgraded to E2EE v2`,
          `Epoch #${nextState.epoch} keys synced automatically.`
        )
        return
      }
      const prevState = latestSrv.v2State

      if (nextState.id !== prevState.id || nextState.founderPubkey !== prevState.founderPubkey) {
        return
      }

      let transitionOk = false
      if (nextState.epoch < prevState.epoch) {
        return
      } else if (nextState.epoch === prevState.epoch && nextState.rev === prevState.rev) {
        // Concurrent fork at identical (epoch, rev): resolve deterministically via compareEpochCandidates
        transitionOk =
          parsed.authorPubkey === prevState.founderPubkey.toLowerCase() ||
          Boolean(getMemberEffectiveRole(prevState, parsed.authorPubkey))
      } else if (nextState.epoch <= prevState.epoch + 1) {
        transitionOk = validateStateTransition(prevState, nextState, parsed.authorPubkey).ok
      } else {
        // Long-offline multi-epoch jump (intermediate epochs pruned on relays):
        // verify founder-anchored epochHistory continuity & authorized signer
        const nextHistoryMap = new Map(nextState.epochHistory.map((e) => [e.epoch, e.secretB64]))
        const historyContinuous = prevState.epochHistory.every(
          (e) => e.epoch > prevState.epoch || nextHistoryMap.get(e.epoch) === e.secretB64
        )
        const founderIntact =
          nextState.members.some(
            (m) => m.pubkey.toLowerCase() === prevState.founderPubkey.toLowerCase() && m.roleId === 'founder'
          ) && !nextState.bannedPubkeys.includes(prevState.founderPubkey.toLowerCase())
        const authorPermitted =
          parsed.authorPubkey === prevState.founderPubkey.toLowerCase() ||
          Boolean(getMemberEffectiveRole(prevState, parsed.authorPubkey)) ||
          Boolean(getMemberEffectiveRole(nextState, parsed.authorPubkey))
        transitionOk = historyContinuous && founderIntact && authorPermitted
      }

      if (!transitionOk) return

      const incomingMeta: EpochCandidateMeta = {
        eventId: parsed.event.id,
        createdAt: parsed.event.created_at,
        authorPubkey: parsed.authorPubkey,
        epoch: nextState.epoch,
        rev: nextState.rev,
      }
      const currentMeta: EpochCandidateMeta = v2CanonicalMetaRef.current.get(latestSrv.id) ?? {
        eventId: latestSrv.v2ActiveEpochEventId ?? '',
        createdAt: prevState.updatedAt,
        authorPubkey: prevState.updatedBy,
        epoch: prevState.epoch,
        rev: prevState.rev,
      }
      if (
        currentMeta.eventId === incomingMeta.eventId ||
        compareEpochCandidates(incomingMeta, currentMeta, prevState) >= 0
      ) {
        return
      }

      const mergedState: SecureGroupStateV2 = {
        ...nextState,
        epochHistory: mergeEpochHistories(nextState.epochHistory, prevState.epochHistory),
      }
      v2CanonicalMetaRef.current.set(latestSrv.id, incomingMeta)
      v2LastIssuedSecRef.current.set(
        latestSrv.id,
        Math.max(v2LastIssuedSecRef.current.get(latestSrv.id) ?? 0, parsed.event.created_at)
      )
      const nextSummary = summaryFromV2State(latestSrv, mergedState, parsed.event.id, masterPk)

      const nextListImmediate = joinedServersRef.current.map((s) =>
        s.id === latestSrv.id ? nextSummary : s
      )
      joinedServersRef.current = nextListImmediate
      saveJoinedServers(nextListImmediate)
      setJoinedServers((prev) => {
        const nextList = prev.map((s) => (s.id === latestSrv.id ? nextSummary : s))
        joinedServersRef.current = nextList
        saveJoinedServers(nextList)
        return nextList
      })

      // Apply newly tombstoned deletions, bans, canonical mod edits, and live role badges
      syncActiveChannelMessagesWithV2State(latestSrv.id, mergedState)
      emitAuditMembershipNotices(nextSummary, prevState, mergedState, true)
    }

    const processingBundles = new Set<string>()
    const newShards = new Set<string>()
    const processBundle = async (bundle: NonNullable<ReturnType<typeof parseV2EpochBundleEvent>>) => {
      const id = bundle.event.id
      if (processingBundles.has(id)) {
        newShards.add(id)
        return
      }
      processingBundles.add(id)
      try {
        do {
          newShards.delete(id)
          await processParsedBundle(bundle)
        } while (!cancelled && newShards.has(id) &&
          pendingShardBundles.get(bundle.groupId)?.some(b => b.event.id === id))
      } catch {
        seenEpochEventIds.delete(id)
      } finally {
        processingBundles.delete(id)
        newShards.delete(id)
      }
    }

    const epochFilters: Filter[] = [
      { kinds: [KIND_GROUP_V2_EPOCH], '#t': Array.from(new Set(stateTags)), limit: 80 },
    ]
    if (shardTags.length > 0) {
      epochFilters.push({
        kinds: [KIND_GROUP_V2_SHARD],
        '#t': Array.from(new Set(shardTags)).slice(0, 64),
        limit: 120,
      })
    }

    const onEpochEvent = (ev: NostrEvent) => {
      if (cancelled || ev.kind !== KIND_GROUP_V2_EPOCH) return
      if (!verifyEventCached(ev)) return
      const dTag = getTagValue(ev.tags, 'd') ?? ''
      if (dTag.startsWith('ag2:sh:')) {
        const parts = dTag.split(':')
        const gid = parts[2]
        if (!gid || !joinedServersRef.current.some(s => s.id === gid)) return
        const existing = shardsByGroup.get(gid) ?? []
        if (existing.some((e) => e.id === ev.id)) return
        shardsByGroup.set(gid, [...existing.slice(-200), ev])
        const queued = pendingShardBundles.get(gid)
        if (queued && queued.length > 0) {
          for (const b of queued) {
            if (b.authorPubkey === ev.pubkey && b.event.created_at === ev.created_at) void processBundle(b)
          }
        }
        return
      }
      if (!dTag.startsWith('ag2:ep:')) return
      if (seenEpochEventIds.has(ev.id)) return
      if (seenEpochEventIds.size >= 2048) seenEpochEventIds.delete(seenEpochEventIds.values().next().value!)
      seenEpochEventIds.add(ev.id)
      const matchedTag = ev.tags.find((t) => t[0] === 't' && stateTagToServerId.has(t[1]))?.[1]
      const expectedGid = matchedTag ? stateTagToServerId.get(matchedTag) : undefined
      if (!expectedGid) return
      const parsed = parseV2EpochBundleEvent(ev, expectedGid, { skipVerify: true })
      if (!parsed) return
      void processBundle(parsed)
    }
    epochHandlerRef.current = onEpochEvent
    const epochRead = watchRelayRead(pool,
      `agnostr-v2-epoch-${++serverSubSeqRef.current}`, relays, epochFilters, { onEvent: onEpochEvent }
    )
    unsubs.push(epochRead.stop)

    if (joinTags.length > 0) {
      const processing = new Set<string>()
      const remember = (id: string) => {
        if (seenV2JoinEventIdsRef.current.size >= MAX_SEEN_V2_JOIN_EVENT_IDS) {
          const oldest = seenV2JoinEventIdsRef.current.values().next().value
          if (oldest !== undefined) seenV2JoinEventIdsRef.current.delete(oldest)
        }
        seenV2JoinEventIdsRef.current.add(id)
      }
      const joins = watchRelayRead(pool,
        `agnostr-v2-join-${++serverSubSeqRef.current}`,
        relays,
        [{ kinds: [KIND_GROUP_V2_JOIN], '#t': joinTags, limit: 60 }],
        {
          onEvent: (ev) => {
            if (cancelled || ev.kind !== KIND_GROUP_V2_JOIN) return
            if (!verifyEventCached(ev)) return
            const matchedTag = ev.tags.find((t) => t[0] === 't' && joinTagToServerId.has(t[1]))?.[1]
            const targetServerId = matchedTag ? joinTagToServerId.get(matchedTag) : undefined
            if (!targetServerId) return
            if (processing.has(ev.id) || seenV2JoinEventIdsRef.current.has(ev.id)) return
            processing.add(ev.id)
            const dTag = getTagValue(ev.tags, 'd') ?? ''

            void v2JoinEnrollQueueRef.current.enqueue(
              `v2-enroll:${targetServerId}`,
              async () => {
                if (cancelled || identityManager.getWipeGeneration() !== wipeGen) return
                const liveSrv = joinedServersRef.current.find((s) => s.id === targetServerId)
                if (!isV2Server(liveSrv)) return
                const nowSec = Math.floor(Date.now() / 1000)
                const myNowPk = identityManager.getMasterKeyMaterial().pubkey.toLowerCase()

                if (dTag.startsWith('ag2:leave:')) {
                  const parsedLeave = await parseV2LeaveNoticeEvent({
                    event: ev,
                    groupId: liveSrv.id,
                    epochSecretsByEpoch: getEffectiveEpochHistory(liveSrv),
                    skipVerify: true,
                  })
                  if (!parsedLeave || cancelled || identityManager.getWipeGeneration() !== wipeGen) return
                  const leaverPk = parsedLeave.memberPubkey.toLowerCase()
                  if (leaverPk === myNowPk) return
                  const state = liveSrv.v2State
                  if (isStaleV2LeaveNotice(state, parsedLeave)) return
                  emitGroupMembershipNotice({
                    server: liveSrv,
                    kind: 'leave',
                    action: 'leave',
                    targetPubkey: leaverPk,
                    nicknameHint: parsedLeave.nicknameHint,
                    v2StateOverride: state,
                    atSec: parsedLeave.leftAt,
                    allowToast: true,
                  })
                  if (leaverPk === state.founderPubkey.toLowerCase()) return
                  if (!state.members.some((m) => m.pubkey.toLowerCase() === leaverPk)) return
                  const myPerms = getMemberPermissions(state, myNowPk, nowSec)
                  if (
                    (!myPerms.kickBan && !myPerms.manageRoles && !myPerms.invite) ||
                    !canActorManageTarget(state, myNowPk, leaverPk)
                  ) {
                    return
                  }
                  const result = await publishV2StateUpdate(
                    liveSrv.id,
                    (prev, actorPk, ts) => {
                      if (leaverPk === prev.founderPubkey.toLowerCase()) return null
                      if (!prev.members.some((m) => m.pubkey.toLowerCase() === leaverPk)) return null
                      if (isStaleV2LeaveNotice(prev, parsedLeave)) return null
                      const auditEntry: GroupAuditEntry = {
                        id: generateShortIdV2(8),
                        at: ts,
                        actorPubkey: actorPk,
                        action: 'leave',
                        targetPubkey: leaverPk,
                        detail: prev.rotationPolicy.autoRotateOnKick
                          ? 'Left the group & rotated epoch key'
                          : 'Left the group',
                      }
                      return {
                        rotate: prev.rotationPolicy.autoRotateOnKick,
                        nextState: {
                          ...prev,
                          members: prev.members.filter((m) => m.pubkey.toLowerCase() !== leaverPk),
                          auditLog: [...prev.auditLog, auditEntry],
                        },
                      }
                    },
                    { silent: true }
                  )
                  if (result.ok) remember(ev.id)
                  return
                }

                const parsedJoin = await parseV2JoinEnrollmentEvent(ev, {
                  groupId: liveSrv.id,
                  epochHistory: getEffectiveEpochHistory(liveSrv),
                  skipVerify: true,
                })
                if (!parsedJoin || cancelled || identityManager.getWipeGeneration() !== wipeGen) return
                const state = liveSrv.v2State
                const joinerPk = parsedJoin.joinerPubkey.toLowerCase()
                if (state.bannedPubkeys.some((b) => b.toLowerCase() === joinerPk)) return
                const inv = state.invites.find((i) => i.id === parsedJoin.inviteId)
                if (!inv || inv.revokedAt || isStaleV2JoinEnrollment(state, parsedJoin, inv)) return
                if (state.members.some(m => m.pubkey.toLowerCase() === joinerPk)) {
                  remember(ev.id)
                  return
                }
                if (inv.expiresAt && inv.expiresAt <= nowSec) return
                if (inv.maxUses && inv.usedBy.length >= inv.maxUses) return

                emitGroupMembershipNotice({
                  server: liveSrv,
                  kind: 'join',
                  action: 'join_invite',
                  targetPubkey: joinerPk,
                  nicknameHint: parsedJoin.nicknameHint,
                  v2StateOverride: state,
                  atSec: parsedJoin.at,
                  allowToast: true,
                })

                const myPerms = getMemberPermissions(state, myNowPk, nowSec)
                if (!myPerms.invite && !myPerms.manageRoles) return
                const myRank = getMemberEffectiveRole(state, myNowPk)?.rank ?? 0
                const invRole = getRoleById(state, inv.roleId)
                if (!invRole || invRole.rank >= myRank) return

                const result = await publishV2StateUpdate(
                  liveSrv.id,
                  (prev, actorPk, ts) => {
                    if (prev.bannedPubkeys.some((b) => b.toLowerCase() === joinerPk)) return null
                    if (prev.members.some((m) => m.pubkey.toLowerCase() === joinerPk)) return null
                    const curInv = prev.invites.find((i) => i.id === parsedJoin.inviteId)
                    if (!curInv || curInv.revokedAt) return null
                    if (curInv.expiresAt && curInv.expiresAt <= ts) return null
                    if (curInv.maxUses && curInv.usedBy.length >= curInv.maxUses) return null
                    if (isStaleV2JoinEnrollment(prev, parsedJoin, curInv)) return null

                    const nextUsedBy = Array.from(new Set([...curInv.usedBy, joinerPk]))
                    const exhausted = Boolean(curInv.maxUses && nextUsedBy.length >= curInv.maxUses)
                    const nextInvites: GroupInviteRecord[] = prev.invites.map((i) =>
                      i.id !== curInv.id
                        ? i
                        : {
                            ...i,
                            usedBy: nextUsedBy,
                            ...(exhausted ? { revokedAt: ts, secretB64: undefined } : {}),
                          }
                    )
                    const newMember: GroupMemberRecord = {
                      pubkey: joinerPk,
                      roleId: curInv.roleId,
                      joinedAt: ts,
                      joinedEpoch: prev.epoch,
                      addedBy: curInv.createdBy,
                      ...(parsedJoin.nicknameHint ? { nicknameHint: parsedJoin.nicknameHint } : {}),
                    }
                    const auditEntry: GroupAuditEntry = {
                      id: generateShortIdV2(8),
                      at: ts,
                      actorPubkey: actorPk,
                      action: 'join_invite',
                      targetPubkey: joinerPk,
                      detail: curInv.label
                        ? `Enrolled via invite "${curInv.label}"${exhausted ? ' (invite maxed out, rotated key)' : ''}`
                        : `Enrolled via invite ${curInv.id}${exhausted ? ' (invite maxed out, rotated key)' : ''}`,
                    }
                    return {
                      rotate: exhausted,
                      nextState: {
                        ...prev,
                        members: [...prev.members, newMember],
                        invites: nextInvites,
                        auditLog: [...prev.auditLog, auditEntry],
                      },
                    }
                  },
                  { silent: true }
                )
                if (result.ok) remember(ev.id)
              },
              () => undefined
            ).catch(() => undefined).finally(() => processing.delete(ev.id))
          },
        }
      )
      joinReadRef.current = joins
      unsubs.push(joins.stop)
    }

    return () => {
      cancelled = true
      blobReads.abort()
      epochHandlerRef.current = null
      joinReadRef.current = null
      for (const stop of shardRequests.values()) stop()
      for (const u of unsubs) u()
    }
  }, [
    pool,
    v2WatchKey,
    identityManager,
    recordExtraEpochSecret,
    syncActiveChannelMessagesWithV2State,
    emitGroupMembershipNotice,
    emitAuditMembershipNotices,
    getEffectiveEpochHistory,
    publishV2StateUpdate,
    pushToast,
  ])

  const activeRelaysKey = activeServer?.relays.join(',') ?? ''
  const activeStateKey = activeServer && isV2GroupSummary(activeServer)
    ? getV2StateTag(activeServer.id, activeServer.founderPubkey) : ''
  const needsGroupState = !!activeStateKey && !isV2Server(activeServer)
  useEffect(() => {
    if (!pool || !activeStateKey) return
    const relays = resolveGroupRelays(activeRelaysKey.split(','))
    const update = (status: RelayReadStatus) => setStateRead({ key: activeStateKey, status })
    update('loading')
    // Give the open group its own result limit even when other groups are much busier.
    const watch = watchRelayRead(pool, `agnostr-v2-current-${++serverSubSeqRef.current}`, relays,
      [{ kinds: [KIND_GROUP_V2_EPOCH], '#t': [activeStateKey], limit: 32 }],
      { onEvent: ev => epochHandlerRef.current?.(ev) }, update)
    groupStateRef.current = watch
    return () => {
      groupStateRef.current = null
      watch.stop()
    }
  }, [pool, activeStateKey, activeRelaysKey])

  // A synced group can arrive before any relay has received the encrypted state.
  useEffect(() => {
    if (!needsGroupState || !pool) return
    const timers = [4000, 15000, 45000].map(delay => window.setTimeout(() => {
      if (!document.hidden && navigator.onLine !== false) groupStateRef.current?.refresh()
    }, delay))
    return () => timers.forEach(timer => window.clearTimeout(timer))
  }, [pool, needsGroupState, activeStateKey])

  // Proactive auto-rotation check when focusing an E2EE v2 group
  const activeV2Id = isV2Server(activeServer) ? activeServer.id : ''
  const activeV2EpochNum = isV2Server(activeServer) ? activeServer.v2State.epoch : 0
  useEffect(() => {
    if (!activeV2Id || stateRead?.key !== activeStateKey || stateRead.status !== 'ready') return
    const timer = window.setTimeout(() => maybeAutoRotateV2(activeV2Id), 2000)
    return () => window.clearTimeout(timer)
  }, [activeV2Id, activeV2EpochNum, activeStateKey, stateRead, maybeAutoRotateV2])

  // Live channel messages & reactions subscription for active server + channel
  const activeChannelId = activeChannel?.id ?? ''
  const activeEncKey = activeServer?.encryptionKeyB64 ?? ''
  const activeBlockedKey = [...blockedSet].sort().join(',')
  const activeBannedKey = (activeServer?.bannedPubkeys ?? []).join(',')
  const activeV2HistoryKey = isV2Server(activeServer)
    ? getEffectiveEpochHistory(activeServer).map(e => `${e.epoch}:${e.secretB64}`).join(',')
    : activeServer && isV2GroupSummary(activeServer)
      ? `partial:${activeServer.v2Epoch ?? 0}:${activeServer.v2EpochSecretB64 ? '1' : '0'}`
      : ''

  useEffect(() => { setReplyingTo(null) }, [activeServerChanKey])

  useEffect(() => {
    let cancelled = false
    const myGen = ++serverSubGenRef.current

    if (!activeServer || !activeChannelId) {
      setServerMessagesState({ key: '', items: [] })
      return
    }

    const serverSnapshot = activeServer
    const chanId = activeChannelId
    const targetKey = makeServerChanKey(serverSnapshot.id, chanId)
    const bannedSet = new Set(serverSnapshot.bannedPubkeys.map((p) => p.toLowerCase()))

    const cached = backfillServerReplies(
      loadServerChannelMessages(serverSnapshot.id, chanId).filter(
        (m) =>
          m.isSystem ||
          (!blockedSetRef.current.has(m.pubkey.toLowerCase()) &&
            !bannedSet.has(m.pubkey.toLowerCase()))
      )
    )
    setServerMessagesState((prev) => {
      if (prev.key === targetKey && prev.items.length > 0) {
        const filtered = prev.items.filter((m) => {
          if (m.isSystem) return true
          const pk = m.pubkey.toLowerCase()
          if (bannedSet.has(pk)) return false
          if (m.isBlockedPlaceholder) return blockedSetRef.current.has(pk)
          return !blockedSetRef.current.has(pk)
        })
        return filtered.length === prev.items.length ? prev : { key: targetKey, items: filtered }
      }
      return { key: targetKey, items: cached }
    })

    setHistoryStatus('available')
    if (!pool) return
    const updateStatus = (status: RelayReadStatus) => setChatRead({ key: targetKey, status })
    updateStatus('loading')

    const profile = identityManager.getMasterKeyMaterial().pubkey
    const local = rawMessagesKeyRef.current === targetKey ? rawMessagesRef.current : cached
    const cachedIds = new Set(local.filter(m => !m.decryptFailed && !m.isBlockedPlaceholder && !isUnconfirmed(m)).map(m => m.id))
    const seenIds = new Set(cachedIds)
    const cursor = groupHistoryCursor()
    const pendingReactions = new Map<string, PendingServerReaction[]>()
    const pendingMutations = new Map<string, ParsedV2MessageMutation[]>()

    const isVirtual = serverSnapshot.kind === 'virtual'
    if (!isVirtual) return
    const isV2 = isV2Server(serverSnapshot)
    if (!isV2 && isV2GroupSummary(serverSnapshot)) {
      // Wait for global v2 epoch subscription to self-heal full v2State instead of subscribing to bogus v1 tags
      return
    }
    const v2ChanTags: string[] = []
    if (isV2) {
      const history = getEffectiveEpochHistory(serverSnapshot)
      const tagSetLocal = new Set<string>()
      for (const ep of history) {
        try {
          tagSetLocal.add(getV2ChannelTag(ep.secretB64, chanId))
        } catch {
          // Ignore malformed epoch secret
        }
      }
      v2ChanTags.push(...Array.from(tagSetLocal))
    }
    const v2ChanTagSet = new Set(v2ChanTags)
    const chanTag = !isV2 ? getVirtualChannelTag(serverSnapshot, chanId) : ''
    const targetRelays = resolveGroupRelays(serverSnapshot.relays)

    if (!targetRelays.length || (isV2 && !v2ChanTags.length)) {
      updateStatus('waiting')
      return
    }

    const filters = groupChatFilters(isV2 ? v2ChanTags : [chanTag], KIND_VIRTUAL_CHAT, KIND_EPHEMERAL_REACTION)
    const wipeGen = identityManager.getWipeGeneration()
    const subId = `agnostr-srv-chat-${++serverSubSeqRef.current}`
    const controller = new AbortController()
    const isStale = () =>
      cancelled || identityManager.getWipeGeneration() !== wipeGen ||
      serverSubGenRef.current !== myGen ||
      activeServerChanKeyRef.current !== targetKey

    const matchesChannelTag = (tags: string[][]): boolean =>
      isV2
        ? tags.some((t) => t[0] === 't' && v2ChanTagSet.has(t[1]))
        : tags.some((t) => t[0] === 't' && t[1] === chanTag)

    const getLiveV2State = (): SecureGroupStateV2 | null => {
      const live = joinedServersRef.current.find((s) => s.id === serverSnapshot.id)
      if (isV2Server(live)) {
        return {
          ...live.v2State,
          epochHistory: getEffectiveEpochHistory(live),
        }
      }
      return null
    }

    let historyLimit = local.length
    const pendingRows = new Map<string, ServerMessage>()
    const touched = new Set<string>()
    let flushTimer: number | undefined

    const flush = () => {
      window.clearTimeout(flushTimer)
      flushTimer = undefined
      if (!touched.size || isStale()) return
      const changedIds = [...touched]
      touched.clear()
      const incoming = [...pendingRows.values()]
      pendingRows.clear()
      const live = getLiveV2State()
      if (isV2 && !live) return
      const actions = changedIds.map(id => ({
        id, edits: pendingMutations.get(id) ?? [], reactions: pendingReactions.get(id) ?? [],
      }))
      const limit = Math.min(1000, Math.max(350, historyLimit))

      // Apply a burst of relay events in one state change and one storage write.
      updateServerChannelMessages(serverSnapshot.id, chanId, prev => {
        if (isStale()) return null
        const byId = new Map(prev.map(m => [m.id, m]))
        let changed = false
        for (const row of incoming) {
          if (blockedSetRef.current.has(row.pubkey) !== !!row.isBlockedPlaceholder ||
              live?.deletedMessageIds.includes(row.id) || live?.bannedPubkeys.includes(row.pubkey)) continue
          const existing = byId.get(row.id)
          if (!existing || existing.decryptFailed || !!existing.isBlockedPlaceholder !== !!row.isBlockedPlaceholder) {
            byId.set(row.id, row)
            changed = true
          } else if (isUnconfirmed(existing)) {
            const echoed = acceptChatEcho([existing], row)
            if (echoed) {
              byId.set(row.id, echoed[0])
              changed = true
            }
          }
        }
        for (const { id, edits, reactions } of actions) {
          const target = byId.get(id)
          if (!target || target.isSystem || target.isBlockedPlaceholder) continue
          let next = live ? applyGroupChanges(live, target, edits, blockedSetRef.current) : target
          if (!next) {
            byId.delete(id)
            changed = true
            continue
          }
          for (const reaction of reactions) {
            if (!blockedSetRef.current.has(reaction.pubkey)) next = applyReaction(next, reaction, ownPubkeysRef.current)
          }
          if (next !== target) {
            byId.set(id, next)
            changed = true
          }
        }
        if (!changed) return null
        return backfillServerReplies(sortChannelMessagesWithPending([...byId.values()], 'pending-srv-').slice(-limit))
      })
    }
    let collectingPage = false
    const schedule = (id: string) => {
      touched.add(id)
      if (!collectingPage && flushTimer === undefined) flushTimer = window.setTimeout(flush, 16)
    }

    const inFlight = new Set<string>()
    const awaitingMembership = new Map<string, NostrEvent>()
    const receive = async (ev: NostrEvent, relay?: string, repaired = false) => {
      const older = relay === undefined
      if (isStale() || (ev.kind !== KIND_VIRTUAL_CHAT && ev.kind !== KIND_EPHEMERAL_REACTION) ||
          (!repaired && !verifyEventCached(ev)) || !matchesChannelTag(ev.tags)) return
      if (relay && ev.kind === KIND_VIRTUAL_CHAT) {
        cursor.observe(relay, ev, cachedIds.has(ev.id))
        if (isV2 && cachedIds.has(ev.id) && !blockedSetRef.current.has(ev.pubkey)) {
          rememberGroupWire(profile, serverSnapshot.id, chanId, ev)
        }
      }
      if (repaired && (seenIds.has(ev.id) || blockedSetRef.current.has(ev.pubkey) ||
          rawMessagesRef.current.some(m => m.id === ev.id && !m.decryptFailed))) return
      if (inFlight.has(ev.id) || (!older && seenIds.has(ev.id))) return
      const pk = ev.pubkey.toLowerCase()
      if (bannedSet.has(pk)) return
      inFlight.add(ev.id)
      try {
        const state = getLiveV2State()
        if (isV2 && !state) return
        if (blockedSetRef.current.has(pk)) {
          if (ev.kind !== KIND_VIRTUAL_CHAT || ownPubkeysRef.current.has(pk)) return
          const nick = (getTagValue(ev.tags, 'n') || presenceTracker.getNickname(pk) || '').trim().slice(0, 32) || `anon${pk.slice(-4)}`
          pendingRows.set(ev.id, {
            id: ev.id, serverId: serverSnapshot.id, channelId: chanId, pubkey: pk, nickname: nick,
            displayHandle: formatDisplayHandle(nick, pk), content: '', createdAt: ev.created_at, tags: [],
            isOwn: false, isBlockedPlaceholder: true, encrypted: serverSnapshot.encrypted, powBits: 0, reactions: [], mentions: [],
          })
          schedule(ev.id)
          return
        }

        if (ev.kind === KIND_EPHEMERAL_REACTION) {
          const reaction = state
            ? await parseV2ReactionEvent(ev, { state, channelId: chanId })
            : { targetId: getTagValue(ev.tags, 'e'), emoji: (ev.content ?? '').trim(), at: ev.created_at }
          if (!reaction?.targetId || !reaction.emoji || reaction.emoji.length > (state ? 32 : 16) || isStale()) return
          if (state && !getMemberPermissions(state, pk, reaction.at).react) return
          const id = reaction.targetId
          const list = pendingReactions.get(id) ?? []
          if (list.some(r => r.pubkey === pk && r.emoji === reaction.emoji)) return
          list.push({ id: ev.id, targetEventId: id, pubkey: pk, emoji: reaction.emoji })
          pendingReactions.set(id, list)
          schedule(id)
        } else {
          const parsed = state
            ? await parseV2ChannelEvent(ev, { state, channelId: chanId, ownPubkeys: ownPubkeysRef.current })
            : await parseVirtualChatEvent(ev, serverSnapshot, chanId, ownPubkeysRef.current)
          if (!parsed || isStale() || blockedSetRef.current.has(pk)) return
          if (repaired) {
            const latest = getLiveV2State()
            if (!latest || !state || latest.rev !== state.rev || latest.epoch !== state.epoch ||
                !isRepairMember(latest, profile, ev.created_at, parsed.epoch) ||
                !isRepairMember(latest, pk, ev.created_at, parsed.epoch)) return
          }
          if ('op' in parsed) {
            const list = pendingMutations.get(parsed.targetId) ?? []
            if (list.some(edit => edit.eventId === parsed.eventId)) return
            if (state && isRepairMember(state, pk, ev.created_at, parsed.epoch)) {
              rememberGroupWire(profile, serverSnapshot.id, chanId, ev, 'mutation')
            }
            list.push(parsed)
            list.sort((a, b) => a.at - b.at || a.eventId.localeCompare(b.eventId))
            pendingMutations.set(parsed.targetId, list)
            schedule(parsed.targetId)
          } else {
            if (parsed.serverId !== serverSnapshot.id || parsed.channelId !== chanId) return
            const latest = getLiveV2State()
            if (latest?.deletedMessageIds.includes(parsed.id)) return
            if (latest && isIncomingV2SenderMuted(latest, pk, ev.created_at)) {
              // A new member's message can arrive before the revision that enrolls them.
              if (!latest.members.some(m => m.pubkey === pk)) {
                if (awaitingMembership.size >= 100) awaitingMembership.delete(awaitingMembership.keys().next().value!)
                awaitingMembership.set(ev.id, ev)
              }
              return
            }
            if (latest) rememberGroupWire(profile, serverSnapshot.id, chanId, ev)
            if (older) parsed.fromHistory = true
            if (!repaired) onIngestEventTagsRef.current?.(pk, ev.tags)
            recordServerNickname(serverSnapshot.id, pk, parsed.nickname, parsed.createdAt)
            if (!older && latest && parsed.epoch === latest.epoch) {
              const countKey = `${serverSnapshot.id}:${latest.epoch}`
              v2EpochMsgCountRef.current.set(countKey, (v2EpochMsgCountRef.current.get(countKey) ?? 0) + 1)
            }
            pendingRows.set(ev.id, parsed)
            schedule(ev.id)
            if (!older) groupChatRef.current?.received()
          }
        }
        if (seenIds.size >= 3000) seenIds.delete(seenIds.values().next().value!)
        seenIds.add(ev.id)
        if (pendingReactions.size > 1000) pendingReactions.delete(pendingReactions.keys().next().value!)
        if (pendingMutations.size > 1000) pendingMutations.delete(pendingMutations.keys().next().value!)
        return true
      } finally {
        inFlight.delete(ev.id)
      }
    }

    const watch = watchRelayRead(pool, subId, targetRelays, filters, {
      onEvent: (ev, relay) => { void receive(ev, relay).catch(() => undefined) },
      onEose: cursor.finish,
      onRelayReset: cursor.reset,
    }, updateStatus)
    groupChatRef.current = watch
    if (isV2) {
      // Restore signed changes before accepting peer history, including deletes whose original is missing.
      const restore = loadGroupWires(profile, serverSnapshot.id, chanId, 'mutation').then(async events => {
        for (const event of events) {
          if (isStale()) return
          const state = joinedServersRef.current.find(s => s.id === serverSnapshot.id)?.v2State
          if (!state || seenIds.has(event.id) || blockedSetRef.current.has(event.pubkey)) continue
          const original = await verifyRepairOriginal(event, state, chanId, [profile], Math.floor(Date.now() / 1000))
          if (original && 'op' in original.parsed) await receive(original.wire, undefined, true)
        }
      }).catch(() => undefined)
      repairChannel.current = {
        server: serverSnapshot.id,
        channel: chanId,
        receive: async event => {
          await restore
          return !!await receive(event, undefined, true)
        },
      }
      repairSession.current?.schedule()
    }
    retryMembersRef.current = () => {
      if (!awaitingMembership.size) return
      const state = getLiveV2State()
      if (!state) return
      for (const [id, ev] of awaitingMembership) {
        if (isIncomingV2SenderMuted(state, ev.pubkey, ev.created_at)) continue
        awaitingMembership.delete(id)
        void receive(ev).catch(() => undefined)
      }
    }
    let paging = false
    earlierRequestRef.current = async beforeInsert => {
      if (paging || isStale()) return
      const rows = rawMessagesRef.current
      const first = rows.find(m => !m.isSystem && !m.isBlockedPlaceholder && !isUnconfirmed(m))
      if (!first) return
      paging = true
      setHistoryStatus('loading')
      try {
        const until = cursor.until(first.createdAt)
        const loaded = new Set(rows.filter(m => !m.decryptFailed).map(m => m.id))
        let responded = 0
        const events = await collectFromRelays(pool, `agnostr-srv-older-${++serverSubSeqRef.current}`,
          targetRelays, earlierGroupFilters(filters, KIND_VIRTUAL_CHAT, until), {
            maxWaitMs: 5000, graceAfterEventMs: 1300, resetGraceOnEvent: true, signal: controller.signal,
            onComplete: count => { responded = count },
            acceptEvent: ev => ev.kind === KIND_VIRTUAL_CHAT && ev.created_at <= until && matchesChannelTag(ev.tags),
          })
        if (isStale()) return
        const sorted = events.sort((a, b) => b.created_at - a.created_at || b.id.localeCompare(a.id))
        const unseen = sorted.filter(ev => !loaded.has(ev.id)).slice(0, groupPageLimit)
        if (!unseen.length) {
          if (responded < Math.min(2, targetRelays.length)) {
            setHistoryStatus('retry')
          } else if (sorted.length >= groupPageLimit) {
            cursor.advance(until, sorted[sorted.length - 1].created_at)
            setHistoryStatus('available')
          } else setHistoryStatus('exhausted')
          return
        }
        flush()
        collectingPage = true
        for (let i = 0; i < unseen.length; i += 16) {
          if (isStale()) return
          await Promise.allSettled(unseen.slice(i, i + 16).map(ev => receive(ev)))
        }
        if (isStale()) return
        const count = pendingRows.size
        if (count) {
          historyLimit = Math.max(historyLimit, rows.length) + count
          beforeInsert(count)
        }
        flush()
        cursor.advance(until, unseen[unseen.length - 1].created_at)
        setHistoryStatus(historyLimit >= 1000 ? 'limit' : 'available')
      } catch {
        if (!isStale()) setHistoryStatus('retry')
      } finally {
        collectingPage = false
        paging = false
      }
    }

    return () => {
      cancelled = true
      controller.abort()
      window.clearTimeout(flushTimer)
      earlierRequestRef.current = null
      groupChatRef.current = null
      repairChannel.current = null
      retryMembersRef.current = null
      watch.stop()
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [pool, activeServerKey, activeChannelId, activeEncKey, activeBannedKey, activeBlockedKey, activeV2HistoryKey, activeRelaysKey,
    identityManager, ownPubkeys, presenceTracker, updateServerChannelMessages, getEffectiveEpochHistory, recordServerNickname])

  useEffect(() => {
    retryMembersRef.current?.()
    repairSession.current?.schedule()
  }, [activeServer?.v2State])

  // Clear active server channel unread & mention badges whenever user focuses that channel
  useEffect(() => {
    if (activeView.type !== 'server') return
    clearServerChannelUnread(activeView.serverId, activeView.channelId)
  }, [activeView, clearServerChannelUnread])

  // Save messages for inactive channels before counting them as unread.
  const bgWatchKey = useMemo(
    () =>
      joinedServers
        .map((s) => {
          const chans = s.channels.map((c) => c.id).sort().join(',')
          return `${s.id}:${s.kind}:${s.protocolVersion ?? 1}:${s.v2Epoch ?? 0}:${s.encrypted ? '1' : '0'}:${s.relays.join(',')}:${s.v2State ? 'full' : 'partial'}:${s.v2EpochSecretB64 ?? s.encryptionKeyB64 ?? ''}:${s.groupId ?? ''}:${s.relayUrl ?? ''}:${chans}`
        })
        .sort()
        .join('|'),
    [joinedServers]
  )

  useEffect(() => {
    if (!pool || !bgWatchKey) return
    const master = identityManager.getMasterKeyMaterial()
    if (!master.secretKey || !ownPubkeys.has(master.pubkey)) return
    const wipeGen = identityManager.getWipeGeneration()
    const session = startGroupRepair({
      pool, me: master.pubkey, key: master.secretKey, subId: `agnostr-repair-${++serverSubSeqRef.current}`,
      groups: joinedServersRef.current.filter(isV2Server).map(s => ({
        state: s.v2State, relays: resolveGroupRelays(s.relays),
      })),
      state: server => {
        if (identityManager.getWipeGeneration() !== wipeGen || !ownPubkeysRef.current.has(master.pubkey)) return
        return joinedServersRef.current.find(s => s.id === server)?.v2State
      },
      active: () => repairChannel.current,
      blocked: pk => blockedSetRef.current.has(pk),
      rows: (server, channel) => rawMessagesKeyRef.current === makeServerChanKey(server, channel)
        ? rawMessagesRef.current : loadServerChannelMessages(server, channel),
      report: text => pushToast('info', 'Group history', text),
    })
    repairSession.current = session
    return () => {
      session?.stop()
      repairSession.current = null
    }
  }, [pool, bgWatchKey, identityManager, ownPubkeys, pushToast])

  useEffect(() => {
    if (!pool || !bgWatchKey) return
    const currentServers = joinedServersRef.current
    if (currentServers.length === 0) return

    let cancelled = false
    const wipeGen = identityManager.getWipeGeneration()
    const since = Math.floor(Date.now() / 1000) - 30
    const profile = identityManager.getMasterKeyMaterial().pubkey
    if (!ownPubkeys.has(profile)) return
    const inFlight = new Set<string>()
    const pending = new Map<string, Map<string, ServerMessage>>()
    const changes = new Map<string, ParsedV2MessageMutation[]>()
    let timer: number | undefined

    const markUnread = (parsed: ServerMessage, cached: ServerMessage[]) => {
      const pk = parsed.pubkey
      if (parsed.isOwn || ownPubkeysRef.current.has(pk)) return
      if (strictWhitelistRef.current && !trustedSetRef.current.has(pk)) return
      const masterPk = identityManager.getMasterKeyMaterial().pubkey.toLowerCase()
      const mentionedMe = doesContentMentionUser(
        parsed.content,
        parsed.mentions,
        identityManager.getNickname(),
        masterPk
      )
      let repliedToMe = Boolean(
        parsed.replyTo?.pubkey &&
          ownPubkeysRef.current.has(parsed.replyTo.pubkey.toLowerCase())
      )
      if (!repliedToMe && parsed.replyTo?.id) {
        repliedToMe = cached.some(
          (m) =>
            m.id === parsed.replyTo?.id &&
            (m.isOwn || ownPubkeysRef.current.has(m.pubkey.toLowerCase()))
        )
      }

      onBackgroundMessageRef.current?.(parsed, mentionedMe, repliedToMe)
      incrementServerChannelUnread(parsed.serverId, parsed.channelId, mentionedMe || repliedToMe, {
        id: parsed.id,
        pubkey: pk,
      })
    }

    const flush = () => {
      timer = undefined
      if (cancelled || identityManager.getWipeGeneration() !== wipeGen) return
      for (const [key, batch] of pending) {
        const first = batch.values().next().value
        if (!first) continue
        const { serverId, channelId } = first
        const srv = joinedServersRef.current.find(s => s.id === serverId)
        if (!srv?.channels.some(c => c.id === channelId)) continue
        const rows = [...batch.values()].flatMap(m => {
          if (blockedSetRef.current.has(m.pubkey) || srv.bannedPubkeys.includes(m.pubkey) ||
              srv.v2State?.deletedMessageIds.includes(m.id) ||
              (srv.v2State && isIncomingV2SenderMuted(srv.v2State, m.pubkey, m.createdAt))) return []
          const edits = changes.get(m.id)
          const next = srv.v2State && edits ? applyGroupChanges(srv.v2State, m, edits, blockedSetRef.current) : m
          return next ? [next] : []
        })
        if (!rows.length) continue
        const merge = (prev: ServerMessage[]) => {
          const ids = new Set(prev.map(m => m.id))
          const fresh = rows.filter(m => !ids.has(m.id))
          if (!fresh.length) return null
          return backfillServerReplies(sortChannelMessagesWithPending([...prev, ...fresh], 'pending-srv-').slice(-Math.max(350, prev.length)))
        }
        if (activeServerChanKeyRef.current === key) {
          updateServerChannelMessages(serverId, channelId, merge)
          continue
        }
        const cached = loadServerChannelMessages(serverId, channelId)
        const updated = merge(cached)
        if (!updated) continue
        saveServerChannelMessages(serverId, channelId, updated)
        const ids = new Set(cached.map(m => m.id))
        for (const row of rows) {
          if (ids.has(row.id)) continue
          recordServerNickname(serverId, row.pubkey, row.nickname, row.createdAt)
          markUnread(row, updated)
        }
      }
      pending.clear()
    }

    const enqueue = (parsed: ServerMessage | null) => {
      if (cancelled || !parsed || parsed.isSystem || parsed.decryptFailed ||
          identityManager.getWipeGeneration() !== wipeGen) return
      const key = makeServerChanKey(parsed.serverId, parsed.channelId)
      const rows = pending.get(key) ?? new Map<string, ServerMessage>()
      rows.set(parsed.id, parsed)
      pending.set(key, rows)
      bgSeenIdsRef.current.add(parsed.id)
      if (bgSeenIdsRef.current.size > 1200) bgSeenIdsRef.current.delete(bgSeenIdsRef.current.values().next().value!)
      if (timer === undefined) timer = window.setTimeout(flush, 50)
    }

    const tagToTarget = new Map<string, { server: ServerSummary; channelId: string }>()
    const virtualTags: string[] = []
    const virtualRelaySet = new Set<string>()
    for (const srv of currentServers) {
      if (srv.kind !== 'virtual' || (isV2GroupSummary(srv) && !isV2Server(srv))) continue
      const srvRelays = resolveGroupRelays(srv.relays)
      for (const r of srvRelays) virtualRelaySet.add(r)
      for (const ch of srv.channels) {
        if (isV2GroupSummary(srv)) {
          const epSecret = srv.v2EpochSecretB64
          if (!epSecret) continue
          try {
            const tag = getV2ChannelTag(epSecret, ch.id)
            tagToTarget.set(tag, { server: srv, channelId: ch.id })
            virtualTags.push(tag)
          } catch {
            // Skip invalid secret
          }
        } else {
          const tag = getVirtualChannelTag(srv, ch.id)
          tagToTarget.set(tag, { server: srv, channelId: ch.id })
          virtualTags.push(tag)
        }
      }
    }

    if (!virtualTags.length || !virtualRelaySet.size) return
    const watch = watchRelayRead(pool,
      `agnostr-srv-bg-v-${++serverSubSeqRef.current}`,
      Array.from(virtualRelaySet).slice(0, 12),
      [{ kinds: [KIND_VIRTUAL_CHAT], '#t': virtualTags, since, limit: 250 }],
      {
        onEvent: ev => {
          if (cancelled || ev.kind !== KIND_VIRTUAL_CHAT || ev.created_at < since ||
              bgSeenIdsRef.current.has(ev.id) || inFlight.has(ev.id)) return
          if (!verifyEventCached(ev)) return
          const pk = ev.pubkey.toLowerCase()
          if (blockedSetRef.current.has(pk)) return
          const targetTag = ev.tags.find(t => t[0] === 't' && tagToTarget.has(t[1]))
          const matched = targetTag && tagToTarget.get(targetTag[1])
          if (!matched) return
          const { server, channelId } = matched
          if (activeServerChanKeyRef.current === makeServerChanKey(server.id, channelId)) return
          const latest = joinedServersRef.current.find(s => s.id === server.id)
          if (!latest || latest.bannedPubkeys.includes(pk)) return
          inFlight.add(ev.id)
          const result = isV2Server(latest)
            ? parseV2ChannelEvent(ev, {
                state: { ...latest.v2State, epochHistory: getEffectiveEpochHistory(latest) },
                channelId, ownPubkeys: ownPubkeysRef.current,
              })
            : parseVirtualChatEvent(ev, latest, channelId, ownPubkeysRef.current)
          void result.then(parsed => {
            if (cancelled || !parsed || identityManager.getWipeGeneration() !== wipeGen) return
            if ('op' in parsed) {
              const live = joinedServersRef.current.find(s => s.id === server.id)?.v2State
              if (!live || blockedSetRef.current.has(pk) || !isRepairMember(live, pk, ev.created_at, parsed.epoch)) return
              rememberGroupWire(profile, server.id, channelId, ev, 'mutation')
              const edits = [...(changes.get(parsed.targetId) ?? []), parsed].slice(-32)
              changes.set(parsed.targetId, edits)
              if (changes.size > 512) changes.delete(changes.keys().next().value!)
              bgSeenIdsRef.current.add(ev.id)
              if (bgSeenIdsRef.current.size > 1200) bgSeenIdsRef.current.delete(bgSeenIdsRef.current.values().next().value!)
              updateServerChannelMessages(server.id, channelId, prev => {
                const target = prev.find(m => m.id === parsed.targetId)
                if (!target) return null
                const next = applyGroupChanges(live, target, edits, blockedSetRef.current)
                if (next === target) return null
                return next ? prev.map(m => m === target ? next : m) : prev.filter(m => m !== target)
              }, { allowBackgroundPersist: true })
              return
            }
            if (isV2Server(latest) && !isIncomingV2SenderMuted(latest.v2State, pk, ev.created_at)) {
              rememberGroupWire(profile, server.id, channelId, ev)
            }
            enqueue(parsed)
          }).catch(() => undefined).finally(() => inFlight.delete(ev.id))
        },
      }
    )
    return () => {
      window.clearTimeout(timer)
      flush()
      cancelled = true
      watch.stop()
    }
  }, [pool, bgWatchKey, identityManager, ownPubkeys, incrementServerChannelUnread, getEffectiveEpochHistory, recordServerNickname, updateServerChannelMessages])

  // Apply ban list + tombstones + blocked list + Trusted Peers Only mode + live v2 role badges
  const { visibleMessages, hiddenByTrustCount } = useMemo(() => {
    const bannedSet = new Set((activeServer?.bannedPubkeys ?? []).map((p) => p.toLowerCase()))
    const v2State = isV2Server(activeServer) ? activeServer.v2State : null
    const deletedSet = new Set(v2State ? v2State.deletedMessageIds : [])
    const clean = rawMessages
      .filter((m) => {
        if (m.isSystem) return true
        if (deletedSet.has(m.id)) return false
        const pk = m.pubkey.toLowerCase()
        if (bannedSet.has(pk)) return false
        if (m.isBlockedPlaceholder) return blockedSet.has(pk)
        return !blockedSet.has(pk)
      })
      .map((m) => {
        if (!v2State || m.isSystem || m.isBlockedPlaceholder) return m
        const edit = v2State.messageEdits?.[m.id]
        if (edit && edit.editedBy === m.pubkey && edit.editedAt > (m.editedAt ?? 0)) {
          m = { ...m, content: edit.text, editedAt: edit.editedAt, editedBy: edit.editedBy,
            mentions: extractMentions(edit.text), isEmote: isEmoteContent(edit.text) }
        }
        const freshBadge = getV2RoleBadge(v2State, m.pubkey)
        if (
          freshBadge?.id === m.roleBadge?.id &&
          freshBadge?.name === m.roleBadge?.name &&
          freshBadge?.color === m.roleBadge?.color
        ) {
          return m
        }
        return { ...m, roleBadge: freshBadge }
      })
    if (!settings.strictWhitelistMode) {
      return { visibleMessages: clean, hiddenByTrustCount: 0 }
    }
    let hidden = 0
    const filtered = clean.filter((m) => {
      if (m.isSystem || m.isBlockedPlaceholder || m.isOwn) return true
      const pk = m.pubkey.toLowerCase()
      if (ownPubkeys.has(pk) || trustedSet.has(pk)) return true
      hidden += 1
      return false
    })
    return {
      visibleMessages: filtered,
      hiddenByTrustCount: hidden,
    }
  }, [rawMessages, activeServer, blockedSet, settings.strictWhitelistMode, ownPubkeys, trustedSet])

  // Role, permissions & member roster computation
  const { myRole, myPermissions, myRoleRank, isMutedInActiveServer, canModerate, members } = useMemo(() => {
    if (!activeServer) {
      return {
        myRole: 'member' as ServerRole,
        myPermissions: { ...EMPTY_GROUP_PERMISSIONS },
        myRoleRank: 0,
        isMutedInActiveServer: false,
        canModerate: false,
        members: [] as Nip29Member[],
      }
    }
    const myPk = identityManager.getMasterKeyMaterial().pubkey.toLowerCase()
    const nowSec = Math.floor(Date.now() / 1000)

    if (isV2Server(activeServer)) {
      const state = activeServer.v2State
      const selfAuth = getSelfEffectiveV2Auth(activeServer, myPk, nowSec)
      const myPerms = selfAuth.permissions
      const myRank = selfAuth.rank
      const mutedSelf = selfAuth.isMuted
      const legacyRole: ServerRole =
        myPk === state.founderPubkey.toLowerCase()
          ? 'founder'
          : myRank >= 800
            ? 'admin'
            : myRank >= 500 || myPerms.kickBan || myPerms.deleteMessages || myPerms.muteMembers
              ? 'mod'
              : 'member'
      const modPower =
        legacyRole !== 'member' ||
        myPerms.manageMetadata ||
        myPerms.manageChannels ||
        myPerms.manageRoles ||
        myPerms.invite ||
        myPerms.rotateKeys

      void serverNickCacheVersion
      ensureServerNickCacheSeeded(activeServer)
      const crossChanMap = serverNickCacheRef.current.get(activeServer.id)

      const msgNickByPk = new Map<string, string>()
      for (const m of rawMessages) {
        if (!m.isSystem && !m.isBlockedPlaceholder) {
          const clean = pickNonAnonName(m.nickname)
          if (clean) {
            msgNickByPk.set(m.pubkey.toLowerCase(), clean)
          }
        }
      }

      const roster: Nip29Member[] = []
      const banned = new Set(state.bannedPubkeys.map(pk => pk.toLowerCase()))
      const seenPks = new Set<string>()
      for (const rec of state.members) {
        const pk = rec.pubkey.toLowerCase()
        if (seenPks.has(pk) || banned.has(pk)) continue
        seenPks.add(pk)
        const roleDef = getMemberEffectiveRole(state, pk)
        const roleRank = roleDef?.rank ?? 0
        const memberMuted = isMemberMuted(state, pk, nowSec)
        const nick =
          pickNonAnonName(
            ownPubkeys.has(pk) ? identityManager.getNickname() : undefined,
            presenceTracker.getNickname(pk),
            msgNickByPk.get(pk),
            crossChanMap?.get(pk)?.nickname,
            getProfileName?.(pk),
            rec.nicknameHint
          ) ?? `anon${pk.slice(-4)}`
        roster.push({
          pubkey: pk,
          npub: encodeNpubSafe(pk),
          nickname: nick,
          displayHandle: formatDisplayHandle(nick, pk),
          roles: roleDef ? [roleDef.id] : ['member'],
          isAdmin: roleRank >= 500,
          isFounder: pk === state.founderPubkey.toLowerCase(),
          isBanned: false,
          isSelf: ownPubkeys.has(pk),
          isTrusted: ownPubkeys.has(pk) || trustedSet.has(pk),
          roleId: roleDef?.id ?? rec.roleId,
          roleName: roleDef?.name ?? 'Member',
          roleColor: roleDef?.color ?? '#22E584',
          roleRank,
          isMuted: memberMuted,
          mutedUntil: rec.mutedUntil ?? null,
          joinedAt: rec.joinedAt,
        })
      }

      for (const rawBan of state.bannedPubkeys) {
        const pk = rawBan.toLowerCase()
        if (seenPks.has(pk)) continue
        seenPks.add(pk)
        const nick =
          pickNonAnonName(
            presenceTracker.getNickname(pk),
            msgNickByPk.get(pk),
            crossChanMap?.get(pk)?.nickname,
            getProfileName?.(pk)
          ) ?? `anon${pk.slice(-4)}`
        roster.push({
          pubkey: pk,
          npub: encodeNpubSafe(pk),
          nickname: nick,
          displayHandle: formatDisplayHandle(nick, pk),
          roles: [],
          isAdmin: false,
          isFounder: false,
          isBanned: true,
          isSelf: ownPubkeys.has(pk),
          isTrusted: ownPubkeys.has(pk) || trustedSet.has(pk),
          roleRank: -1,
        })
      }

      roster.sort((a, b) => {
        if (Boolean(a.isBanned) !== Boolean(b.isBanned)) return a.isBanned ? 1 : -1
        const ra = a.roleRank ?? 0
        const rb = b.roleRank ?? 0
        if (ra !== rb) return rb - ra
        if (a.isSelf !== b.isSelf) return a.isSelf ? -1 : 1
        return a.nickname.localeCompare(b.nickname)
      })

      return {
        myRole: legacyRole,
        myPermissions: myPerms,
        myRoleRank: myRank,
        isMutedInActiveServer: mutedSelf,
        canModerate: modPower,
        members: roster,
      }
    }

    void serverNickCacheVersion
    ensureServerNickCacheSeeded(activeServer)
    const crossChanMap = serverNickCacheRef.current.get(activeServer.id)

    const legacyMsgNickByPk = new Map<string, string>()
    for (const m of rawMessages) {
      if (!m.isSystem && !m.isBlockedPlaceholder) {
        const clean = pickNonAnonName(m.nickname)
        if (clean) {
          legacyMsgNickByPk.set(m.pubkey.toLowerCase(), clean)
        }
      }
    }

    const rawFounderPk = (activeServer.founderPubkey ?? '').trim().toLowerCase()
    const isFounder =
      (!rawFounderPk && activeServer.kind === 'virtual') ||
      rawFounderPk === myPk ||
      ownPubkeys.has(rawFounderPk) ||
      ownPubkeysRef.current.has(rawFounderPk)
    const isAdmin = Boolean(
      activeServer.admins?.some((a) => {
        const pk = a.pubkey.toLowerCase()
        return pk === myPk || ownPubkeys.has(pk)
      })
    )
    const isMod = activeServer.moderators.some((m) => {
      const pk = m.toLowerCase()
      return pk === myPk || ownPubkeys.has(pk)
    })

    const role: ServerRole = isFounder ? 'founder' : isAdmin ? 'admin' : isMod ? 'mod' : 'member'
    const modPower = isFounder || isAdmin || isMod
    const legacyPerms = buildLegacyPermissions(role, activeServer.kind)
    const legacyRank = isFounder ? 1000 : isAdmin ? 800 : isMod ? 500 : 100

    const memberMap = new Map<string, Nip29Member>()
    const upsert = (pkRaw: string, patch?: Partial<Nip29Member>) => {
      const pk = pkRaw.toLowerCase()
      if (!/^[0-9a-f]{64}$/.test(pk)) return
      const existing = memberMap.get(pk)
      const knownNick =
        pickNonAnonName(
          ownPubkeys.has(pk) ? identityManager.getNickname() : undefined,
          patch?.nickname,
          existing?.nickname,
          presenceTracker.getNickname(pk),
          legacyMsgNickByPk.get(pk),
          crossChanMap?.get(pk)?.nickname,
          getProfileName?.(pk)
        ) ?? `anon${pk.slice(-4)}`
      const roles = Array.from(new Set([...(existing?.roles ?? []), ...(patch?.roles ?? [])]))
      memberMap.set(pk, {
        pubkey: pk,
        npub: encodeNpubSafe(pk),
        nickname: knownNick,
        displayHandle: formatDisplayHandle(knownNick, pk),
        roles,
        isAdmin: Boolean(existing?.isAdmin || patch?.isAdmin),
        isFounder: Boolean(existing?.isFounder || patch?.isFounder),
        isBanned: Boolean(existing?.isBanned || patch?.isBanned),
        isSelf: ownPubkeys.has(pk),
        isTrusted: ownPubkeys.has(pk) || trustedSet.has(pk),
      })
    }

    if (activeServer.founderPubkey) {
      upsert(activeServer.founderPubkey, { roles: ['founder'], isFounder: true, isAdmin: true })
    }
    for (const modPk of activeServer.moderators) {
      upsert(modPk, { roles: ['mod'], isAdmin: true })
    }
    for (const admin of activeServer.admins ?? []) {
      upsert(admin.pubkey, { roles: admin.roles, isAdmin: true })
    }
    for (const mPk of activeServer.members ?? []) {
      upsert(mPk, { roles: ['member'] })
    }
    for (const m of rawMessages) {
      if (!m.isSystem && !m.isBlockedPlaceholder) {
        upsert(m.pubkey, { nickname: m.nickname, roles: ['member'] })
      }
    }
    for (const bannedPk of activeServer.bannedPubkeys) {
      upsert(bannedPk, { isBanned: true })
    }
    // Always include self in roster
    upsert(myPk, { nickname: identityManager.getNickname(), roles: [role] })

    const list = Array.from(memberMap.values()).sort((a, b) => {
      if (a.isBanned !== b.isBanned) return a.isBanned ? 1 : -1
      if (a.isFounder !== b.isFounder) return a.isFounder ? -1 : 1
      if (a.isAdmin !== b.isAdmin) return a.isAdmin ? -1 : 1
      if (a.isSelf !== b.isSelf) return a.isSelf ? -1 : 1
      return a.nickname.localeCompare(b.nickname)
    })

    return {
      myRole: role,
      myPermissions: legacyPerms,
      myRoleRank: legacyRank,
      isMutedInActiveServer: false,
      canModerate: modPower,
      members: list,
    }
  }, [
    activeServer,
    rawMessages,
    ownPubkeys,
    trustedSet,
    identityManager,
    presenceTracker,
    getProfileName,
    serverNickCacheVersion,
    ensureServerNickCacheSeeded,
  ])

  const activeServerMemberPkSig = useMemo(
    () =>
      activeServer
        ? members
            .map((m) => m.pubkey)
            .sort()
            .join('|')
        : '',
    [activeServer, members]
  )

  const refreshMemberProfiles = useCallback(() => {
    const missing = activeServerMemberPkSig.split('|').filter(pk => pk && !profileNameRef.current?.(pk))
    if (missing.length) ensureProfilePictures?.(missing, true)
  }, [activeServerMemberPkSig, ensureProfilePictures])

  useEffect(() => {
    if (!activeServer?.id || !activeServerMemberPkSig || !ensureProfilePictures) return
    ensureProfilePictures(activeServerMemberPkSig.split('|').filter(Boolean))
    window.addEventListener('online', refreshMemberProfiles)
    return () => window.removeEventListener('online', refreshMemberProfiles)
  }, [activeServer?.id, activeServerMemberPkSig, ensureProfilePictures, refreshMemberProfiles])

  useLayoutEffect(() => {
    membersRef.current = {
      serverId: activeServer?.id ?? '',
      members,
    }
  }, [activeServer?.id, members])

  // Navigation
  const selectServer = useCallback(
    (serverId: string, channelId?: string) => {
      const target = joinedServersRef.current.find((s) => s.id === serverId)
      if (!target) return

      let nextChan: string
      if (channelId && target.channels.some((c) => c.id === channelId)) {
        nextChan = channelId
      } else if (
        target.lastActiveChannelId &&
        target.channels.some((c) => c.id === target.lastActiveChannelId)
      ) {
        nextChan = target.lastActiveChannelId
      } else if (target.channels.length > 0) {
        // Pick the channel with the highest unread count or latest message activity
        let bestChannelId = target.channels[0].id
        let bestUnread = -1
        let bestMentions = -1
        let bestLatestTs = -1
        for (const ch of target.channels) {
          const unread = ch.unreadCount ?? 0
          const mentions = ch.mentionCount ?? 0
          const msgs = loadServerChannelMessages(serverId, ch.id)
          const latestTs = msgs.length > 0 ? (msgs[msgs.length - 1]?.createdAt ?? 0) : 0
          const isBetter =
            unread > bestUnread ||
            (unread === bestUnread && mentions > bestMentions) ||
            (unread === bestUnread && mentions === bestMentions && latestTs > bestLatestTs)
          if (isBetter) {
            bestChannelId = ch.id
            bestUnread = unread
            bestMentions = mentions
            bestLatestTs = latestTs
          }
        }
        nextChan = bestChannelId
      } else {
        nextChan = target.groupId || 'general'
      }

      activeServerChanKeyRef.current = makeServerChanKey(serverId, nextChan)
      serverUnreadItemsRef.current.delete(makeServerChanKey(serverId, nextChan))

      setJoinedServers((prev) => {
        let shouldPersist = false
        const next = prev.map((s) => {
          if (s.id !== serverId) return s
          if (s.lastActiveChannelId !== nextChan) {
            shouldPersist = true
          }
          const nextChannels = s.channels.map((c) =>
            c.id === nextChan ? { ...c, unreadCount: 0, mentionCount: 0 } : c
          )
          return {
            ...s,
            lastActiveChannelId: nextChan,
            channels: nextChannels,
            unreadCount: nextChannels.reduce((acc, c) => acc + (c.unreadCount ?? 0), 0),
            mentionCount: nextChannels.reduce((acc, c) => acc + (c.mentionCount ?? 0), 0),
          }
        })
        if (shouldPersist) {
          joinedServersRef.current = next
          saveJoinedServers(next)
        }
        return next
      })
      setActiveView({ type: 'server', serverId, channelId: nextChan })
    },
    [setActiveView]
  )

  const selectChannel = useCallback(
    (serverId: string, channelId: string) => {
      selectServer(serverId, channelId)
    },
    [selectServer]
  )

  // Legacy no-op retained for ServersEngine compatibility (NIP-29 groups removed)
  const exploreNip29Relay = useCallback(async (_rawRelayUrl: string): Promise<void> => {
    void _rawRelayUrl
  }, [])

  // Helper to publish updated Virtual Server manifest
  const publishVirtualManifest = useCallback(
    async (server: ServerSummary): Promise<boolean> => {
      if (!pool || server.kind !== 'virtual') return false
      const nowSec = Math.floor(Date.now() / 1000)
      const manifest: VirtualServerManifest = {
        v: 1,
        id: server.id,
        name: server.name,
        description: server.description,
        icon: getGroupSpecifier(server.name, server.icon),
        ...(hasUploadedGroupPicture(server.picture) ? { picture: server.picture!.trim() } : {}),
        accentColor: server.accentColor,
        founderPubkey: server.founderPubkey,
        encrypted: server.encrypted,
        channels: server.channels.map((c) => ({ id: c.id, name: c.name, topic: c.topic })),
        moderators: server.moderators,
        bannedPubkeys: server.bannedPubkeys,
        relays: resolveGroupRelays(server.relays),
        rev: server.rev,
        createdAt: Math.floor(server.joinedAt / 1000),
        updatedAt: nowSec,
      }
      const tmpl = buildVirtualManifestTemplate(manifest)
      const signed = await identityManager.signEvent(tmpl)
      const res = await pool.publish(manifest.relays, signed)
      return res.acceptedRelays.length > 0
    },
    [pool, identityManager]
  )

  // Create Agnostr Group (always E2EE Protocol v2)
  const createVirtualServer = useCallback(
    async (input: CreateVirtualServerInput): Promise<ServerSummary | null> => {
      const name = input.name.trim().slice(0, 48)
      if (!name || !pool) {
        pushToast('warning', 'Group name required', 'Enter a name for your new group.')
        return null
      }

      setCreating(true)
      try {
        const master = identityManager.getMasterKeyMaterial()
        const masterPk = master.pubkey.toLowerCase()
        const serverId = generateServerId()
        const rawChannels = (input.channels && input.channels.length > 0 ? input.channels : ['general', 'random'])
          .map((c) => slugifyChannelName(c))
          .filter(Boolean)
        const uniqueSlugs = Array.from(new Set(rawChannels.length > 0 ? rawChannels : ['general']))
        const channels: ServerChannel[] = uniqueSlugs.map((slug) => ({ id: slug, name: slug }))

        const nowSec = Math.floor(Date.now() / 1000)
        const { state: baseGenesis, epochSecretB64, epochSecretBytes } = createGenesisGroupStateV2({
          id: serverId,
          name,
          description: input.description?.trim().slice(0, 200) ?? '',
          icon: input.icon,
          accentColor: input.accentColor || SERVER_ACCENT_SWATCHES[0],
          founderPubkey: masterPk,
          channels,
          relays: [...CORE_DM_RELAYS],
          founderNicknameHint: identityManager.getNickname(),
          nowSec,
        })

        // Create 1 default active revocable invite at Genesis Epoch 1 so synchronous
        // `buildInviteLink(serverId)` works immediately and can be revoked/rotated anytime.
        const defaultInvite: GroupInviteRecord = {
          id: generateShortIdV2(8),
          label: 'Default invite',
          roleId: 'member',
          createdBy: masterPk,
          createdAt: nowSec,
          expiresAt: null,
          maxUses: null,
          usedBy: [],
          revokedAt: null,
          secretB64: generateInviteSecretV2().secretB64,
        }
        const genesisState: SecureGroupStateV2 = {
          ...baseGenesis,
          invites: [defaultInvite],
        }

        const uploadServers = blossomServers.length > 0 ? blossomServers : [...DEFAULT_BLOSSOM_SERVERS]
        const pkg = await buildV2EpochBundlePackage({
          state: genesisState,
          epochSecretBytes,
          authorPubkey: masterPk,
          blossomServers: uploadServers,
          signBlossomAuth: (tmpl) => identityManager.signEventWithMaterial(tmpl, master),
          nowSec,
        })
        const targetRelays = resolveGroupRelays(genesisState.relays)
        const signedShards: NostrEvent[] = []
        for (const shardTmpl of pkg.shardTemplates) {
          signedShards.push(await identityManager.signEventWithMaterial(shardTmpl, master))
        }
        const signedEpoch = await identityManager.signEventWithMaterial(pkg.epochTemplate, master)
        let ok = false
        try {
          await pool.waitForChatRelay(targetRelays, { forceWake: true, timeoutMs: 4500 })
          for (const signedShard of signedShards) {
            await pool.publish(targetRelays, signedShard, 6500)
          }
          const pubRes = await pool.publish(targetRelays, signedEpoch, 6500)
          ok = pubRes.acceptedRelays.length > 0
        } catch {
          ok = false
        }
        if (ok) {
          v2ReseededRef.current.add(`${serverId}:1:${genesisState.rev}`)
        }

        const server: ServerSummary = {
          id: serverId,
          kind: 'virtual',
          protocolVersion: 2,
          name: genesisState.name,
          description: genesisState.description,
          icon: genesisState.icon,
          accentColor: genesisState.accentColor,
          encrypted: true,
          founderPubkey: masterPk,
          relays: targetRelays,
          channels,
          moderators: [],
          bannedPubkeys: [],
          members: [masterPk],
          rev: genesisState.rev,
          joinedAt: Date.now(),
          lastActiveChannelId: channels[0].id,
          unreadCount: 0,
          mentionCount: 0,
          v2Epoch: 1,
          v2EpochStartedAt: nowSec,
          v2EpochSecretB64: epochSecretB64,
          v2State: genesisState,
          v2ActiveEpochEventId: signedEpoch.id,
        }

        v2CanonicalMetaRef.current.set(server.id, {
          eventId: signedEpoch.id,
          createdAt: signedEpoch.created_at,
          authorPubkey: masterPk,
          epoch: 1,
          rev: 1,
        })
        v2LastIssuedSecRef.current.set(server.id, signedEpoch.created_at)
        recordExtraEpochSecret(server.id, {
          epoch: 1,
          secretB64: epochSecretB64,
          startedAt: nowSec,
        })

        const nextListImmediate = [
          server,
          ...joinedServersRef.current.filter((s) => s.id !== server.id),
        ]
        joinedServersRef.current = nextListImmediate
        saveJoinedServers(nextListImmediate)
        setJoinedServers((prev) => {
          const nextList = [server, ...prev.filter((s) => s.id !== server.id)]
          joinedServersRef.current = nextList
          saveJoinedServers(nextList)
          return nextList
        })
        setActiveView({ type: 'server', serverId: server.id, channelId: channels[0].id })

        pushToast(
          ok ? 'success' : 'warning',
          `Group "${server.name}" created`,
          ok
            ? 'Share an invite link to add members.'
            : 'Saved locally; will sync when relays reconnect.'
        )
        return server
      } catch (err) {
        pushToast('error', 'Failed to create group', err instanceof Error ? err.message : 'Signing error')
        return null
      } finally {
        setCreating(false)
      }
    },
    [pool, identityManager, blossomServers, recordExtraEpochSecret, setActiveView, pushToast]
  )

  // Legacy no-ops retained for ServersEngine compatibility (NIP-29 groups removed)
  const createNip29Group = useCallback(
    async (_input: CreateNip29GroupInput): Promise<ServerSummary | null> => {
      void _input
      return null
    },
    []
  )

  const joinNip29Group = useCallback(
    async (
      _rawRelayUrl: string,
      _groupId: string,
      _metaHint?: Nip29GroupMeta,
      _inviteCode?: string
    ): Promise<ServerSummary | null> => {
      void _rawRelayUrl
      void _groupId
      void _metaHint
      void _inviteCode
      return null
    },
    []
  )

  const parseInviteInput = useCallback((raw: string) => parseServerInvite(raw), [])

  const buildInviteLink = useCallback((serverId: string) => {
    const server = joinedServersRef.current.find((s) => s.id === serverId)
    if (!server) return null
    if (isV2Server(server)) {
      const nowSec = Math.floor(Date.now() / 1000)
      const activeInvites = server.v2State.invites.filter(
        (inv) =>
          !inv.revokedAt &&
          Boolean(inv.secretB64) &&
          (!inv.expiresAt || inv.expiresAt > nowSec) &&
          (!inv.maxUses || inv.usedBy.length < inv.maxUses)
      )
      const latest = activeInvites[activeInvites.length - 1]
      if (!latest) return null
      void reseedV2GroupOnRelays(serverId)
      try {
        return encodeV2InviteLink(
          server.id,
          server.founderPubkey,
          resolveGroupRelays(server.relays),
          latest,
          server.name
        )
      } catch {
        return null
      }
    }
    const myPk = identityManager.getMasterKeyMaterial().pubkey
    return encodeServerInvite(server, myPk)
  }, [identityManager, reseedV2GroupOnRelays])

  const joinFromInvite = useCallback(
    async (invite: ServerInvite): Promise<ServerSummary | null> => {
      if (invite.v === 2) {
        if (!pool) {
          pushToast('warning', 'Relay pool unavailable', 'Wait for relay connection and try again.')
          return null
        }
        const founderPk = invite.founderPubkey?.trim().toLowerCase() ?? ''
        if (!founderPk || !invite.inviteId || !invite.inviteSecret) {
          pushToast('warning', 'Invalid v2 group invite', 'This invite link is incomplete or corrupted.')
          return null
        }

        const inviteGeneration = identityManager.getWipeGeneration()
        const relays = resolveGroupRelays(invite.v2Relays ?? invite.relays).slice(0, 10)
        const stateTag = getV2StateTag(invite.id, founderPk)

        const fetchedEvents = await collectFromRelays(
          pool,
          `agnostr-v2-joinfetch-${++serverSubSeqRef.current}`,
          relays,
          [
            { kinds: [KIND_GROUP_V2_EPOCH], '#t': [stateTag], limit: 30 },
            { kinds: [KIND_GROUP_V2_EPOCH], authors: [founderPk], limit: 20 },
          ],
          {
            maxWaitMs: 6000,
            graceAfterEventMs: 1500,
            acceptEvent: (ev) =>
              ev.kind === KIND_GROUP_V2_EPOCH &&
              parseV2EpochBundleEvent(ev, invite.id, { skipVerify: true }) !== null,
          }
        )

        if (identityManager.getWipeGeneration() !== inviteGeneration) return null
        const parsedBundles = fetchedEvents
          .map((ev) => parseV2EpochBundleEvent(ev, invite.id, { skipVerify: true }))
          .filter((b): b is NonNullable<typeof b> => b !== null)

        if (parsedBundles.length === 0) {
          pushToast(
            'error',
            'Could not find group on relays',
            'No encrypted epoch bundle was returned for this invite yet. Check your relay connection.'
          )
          return null
        }

        // If any candidate bundle uses Nostr keybox shards, fetch shards for those epochs
        const shardEpochs = Array.from(
          new Set(
            parsedBundles
              .filter((b) => b.envelope.shardCount && b.envelope.shardCount > 0)
              .map((b) => b.envelope.epoch)
          )
        )
        let shardEvents: NostrEvent[] = []
        if (shardEpochs.length > 0) {
          const sTags = shardEpochs.map((ep) => getV2ShardTag(invite.id, founderPk, ep))
          shardEvents = await collectFromRelays(
            pool,
            `agnostr-v2-shardfetch-${++serverSubSeqRef.current}`,
            relays,
            [{ kinds: [KIND_GROUP_V2_SHARD], '#t': sTags, limit: 120 }],
            {
              maxWaitMs: 4500,
              graceAfterEventMs: 1500,
              resetGraceOnEvent: true,
              acceptEvent: (ev) => ev.kind === KIND_GROUP_V2_SHARD,
            }
          )
        }

        const master = identityManager.getMasterKeyMaterial()
        const masterPk = master.pubkey.toLowerCase()

        const unlockedCandidates: Array<{
          meta: EpochCandidateMeta
          state: SecureGroupStateV2
          epochSecretBytes: Uint8Array
          epochSecretB64: string
        }> = []

        let incomplete = false
        for (const bundle of parsedBundles) {
          const payload = await resolveEpochBundlePayload({
            parsedBundle: bundle,
            shardEvents,
          })
          if (!payload || payload.incomplete) incomplete = true
          if (!payload) continue

          let secretBytes: Uint8Array | null = null
          if (master.secretKey) {
            secretBytes = await unlockEpochForMember({
              groupId: invite.id,
              epoch: bundle.envelope.epoch,
              ephPk: bundle.envelope.ephPk,
              slots: payload.slots,
              memberSecretKey: master.secretKey,
            })
          }
          if (!secretBytes) {
            secretBytes = await unlockEpochForInvite({
              groupId: invite.id,
              epoch: bundle.envelope.epoch,
              slots: payload.slots,
              inviteId: invite.inviteId,
              inviteSecretB64: invite.inviteSecret,
            })
          }
          if (!secretBytes) continue

          const decState = await decryptStateV2(
            secretBytes,
            invite.id,
            bundle.envelope.epoch,
            bundle.envelope.rev,
            payload.stateCiphertext
          )
          if (!decState || decState.founderPubkey.toLowerCase() !== founderPk) continue

          unlockedCandidates.push({
            meta: {
              eventId: bundle.event.id,
              createdAt: bundle.event.created_at,
              authorPubkey: bundle.authorPubkey,
              epoch: decState.epoch,
              rev: decState.rev,
            },
            state: decState,
            epochSecretBytes: secretBytes,
            epochSecretB64: base64UrlEncodeV2(secretBytes),
          })
        }

        if (identityManager.getWipeGeneration() !== inviteGeneration) return null
        if (unlockedCandidates.length === 0) {
          if (incomplete) {
            pushToast('warning', 'Group data is incomplete', 'Try the invite again when more relays are reachable.')
            return null
          }
          pushToast(
            'error',
            'Invite link expired or revoked',
            'This invite could not unlock the latest group epoch key.'
          )
          return null
        }

        unlockedCandidates.sort((a, b) => compareEpochCandidates(a.meta, b.meta, a.state))
        const winner = unlockedCandidates[0]
        const state = winner.state

        if (state.bannedPubkeys.some((p) => p.toLowerCase() === masterPk)) {
          pushToast('error', 'Access denied', 'Your key is banned from this group.')
          return null
        }

        const alreadyMember = state.members.some((m) => m.pubkey.toLowerCase() === masterPk)
        const nowSec = Math.floor(Date.now() / 1000)
        if (!alreadyMember) {
          const invRec = state.invites.find((i) => i.id === invite.inviteId)
          if (
            !invRec ||
            invRec.revokedAt ||
            (invRec.expiresAt && invRec.expiresAt <= nowSec) ||
            (invRec.maxUses && invRec.usedBy.length >= invRec.maxUses)
          ) {
            pushToast(
              'error',
              'Invite link is no longer active',
              'Ask a group admin for a fresh invite link.'
            )
            return null
          }
        }

        const existing = joinedServersRef.current.find((s) => s.id === state.id)
        if (isV2Server(existing) && existing.founderPubkey === founderPk &&
            (existing.v2State.epoch > state.epoch ||
             (existing.v2State.epoch === state.epoch && existing.v2State.rev > state.rev))) {
          setActiveView({ type: 'server', serverId: existing.id, channelId: existing.lastActiveChannelId })
          clearPendingInvite()
          return existing
        }
        const baseSummary: ServerSummary = existing ?? {
          id: state.id,
          kind: 'virtual',
          protocolVersion: 2,
          name: state.name,
          description: state.description,
          icon: state.icon,
          picture: state.picture,
          accentColor: state.accentColor,
          encrypted: true,
          founderPubkey: founderPk,
          relays: resolveGroupRelays(state.relays.length > 0 ? state.relays : relays),
          channels: state.channels,
          moderators: [],
          bannedPubkeys: state.bannedPubkeys,
          rev: state.rev,
          joinedAt: Date.now(),
          lastActiveChannelId: state.channels[0]?.id ?? 'general',
          unreadCount: 0,
          mentionCount: 0,
        }

        const server: V2ServerSummary = {
          ...summaryFromV2State(baseSummary, state, winner.meta.eventId, masterPk),
          v2PendingInviteSecret: alreadyMember
            ? undefined
            : { inviteId: invite.inviteId, secretB64: invite.inviteSecret },
        }

        v2CanonicalMetaRef.current.set(server.id, winner.meta)
        for (const cand of unlockedCandidates) {
          recordExtraEpochSecret(server.id, {
            epoch: cand.state.epoch,
            secretB64: cand.epochSecretB64,
            startedAt: cand.state.epochStartedAt,
          })
        }

        const nextListImmediate = [
          server,
          ...joinedServersRef.current.filter((s) => s.id !== server.id),
        ]
        joinedServersRef.current = nextListImmediate
        saveJoinedServers(nextListImmediate)
        setJoinedServers((prev) => {
          const nextList = [server, ...prev.filter((s) => s.id !== server.id)]
          joinedServersRef.current = nextList
          saveJoinedServers(nextList)
          return nextList
        })
        setActiveView({ type: 'server', serverId: server.id, channelId: server.lastActiveChannelId })
        clearPendingInvite()

        // Publish encrypted signed Join Enrollment so any online/returning admin enrolls our pubkey into the member lockbox
        if (!alreadyMember) {
          try {
            const joinNowSec = Math.max(nowSec, (state.updatedAt ?? 0) + 1)
            const joinTmpl = await buildV2JoinEnrollmentTemplate({
              groupId: state.id,
              founderPubkey: founderPk,
              epoch: state.epoch,
              epochSecretBytes: winner.epochSecretBytes,
              inviteId: invite.inviteId,
              nicknameHint: identityManager.getNickname(),
              nowSec: joinNowSec,
            })
            const signedJoin = await identityManager.signEventWithMaterial(joinTmpl, master)
            const joinRelays = resolveGroupRelays(server.relays)
            await pool.waitForChatRelay(joinRelays, { timeoutMs: 3000 })
            await pool.publish(joinRelays, signedJoin, 6500)
          } catch {
            // Joiner still has instant full read/write access via invite lockbox until retry
          }
        }

        pushToast(
          'success',
          `Joined group "${server.name}"`,
          `Unlocked Epoch #${state.epoch} (${state.members.length} members).`
        )
        return server
      }

      if (invite.kind !== 'virtual' || !invite.encrypted) {
        pushToast('warning', 'Unsupported invite', 'Only Agnostr group invites are supported.')
        clearPendingInvite()
        return null
      }

      // Legacy v1 encrypted group join
      if (!invite.key) {
        pushToast('warning', 'Missing group key', 'This group invite is missing its encryption key.')
        return null
      }

      const existing = joinedServersRef.current.find((s) => s.id === invite.id)
      const channels: ServerChannel[] =
        invite.channels && invite.channels.length > 0
          ? invite.channels.map((c) => ({ id: slugifyChannelName(c.id || c.name), name: slugifyChannelName(c.name) }))
          : [{ id: 'general', name: 'general' }]

      const invitePicture = hasUploadedGroupPicture(invite.picture) ? invite.picture!.trim() : undefined
      const server: ServerSummary = existing
        ? {
            ...existing,
            ...(invitePicture && !existing.picture ? { picture: invitePicture } : {}),
            encryptionKeyB64: invite.key ?? existing.encryptionKeyB64,
            relays: invite.relays && invite.relays.length > 0 ? invite.relays : existing.relays,
          }
        : {
            id: invite.id,
            kind: 'virtual',
            name: invite.name,
            description: invite.description ?? '',
            icon: getGroupSpecifier(invite.name, invite.icon),
            ...(invitePicture ? { picture: invitePicture } : {}),
            accentColor: invite.accentColor || SERVER_ACCENT_SWATCHES[0],
            encrypted: true,
            encryptionKeyB64: invite.key,
            founderPubkey: invite.founderPubkey ?? '',
            relays: invite.relays && invite.relays.length > 0 ? invite.relays : [...CORE_DM_RELAYS],
            channels,
            moderators: [],
            bannedPubkeys: [],
            rev: 0,
            joinedAt: Date.now(),
            lastActiveChannelId: channels[0].id,
            unreadCount: 0,
            mentionCount: 0,
          }

      const nextListImmediate = [
        server,
        ...joinedServersRef.current.filter((s) => s.id !== server.id),
      ]
      joinedServersRef.current = nextListImmediate
      saveJoinedServers(nextListImmediate)
      setJoinedServers((prev) => {
        const nextList = [server, ...prev.filter((s) => s.id !== server.id)]
        joinedServersRef.current = nextList
        saveJoinedServers(nextList)
        return nextList
      })
      setActiveView({ type: 'server', serverId: server.id, channelId: server.lastActiveChannelId })
      clearPendingInvite()
      pushToast(
        'success',
        `Joined group "${server.name}"`,
        'Group key imported locally.'
      )
      return server
    },
    [pool, identityManager, recordExtraEpochSecret, setActiveView, clearPendingInvite, pushToast]
  )

  const sendInviteViaDm = useCallback(
    async (serverId: string, recipientPubkey: string): Promise<boolean> => {
      const server = joinedServersRef.current.find((s) => s.id === serverId)
      const link = buildInviteLink(serverId)
      if (!server || !link) return false
      if (isV2Server(server)) {
        void reseedV2GroupOnRelays(serverId)
      }
      const msg = `You're invited to join group "${server.name}" on Agnostr:\n${link.url}`
      const ok = await sendDirectMessage(recipientPubkey, msg)
      if (ok) {
        pushToast('success', 'Invite sent via Encrypted DM', `Delivered invite for "${server.name}".`)
      }
      return ok
    },
    [buildInviteLink, reseedV2GroupOnRelays, sendDirectMessage, pushToast]
  )

  const leaveServer = useCallback(
    async (serverId: string): Promise<void> => {
      const target = joinedServersRef.current.find((s) => s.id === serverId)
      if (!target) return

      // Best-effort encrypted voluntary leave notice for v2 groups (short timeout so offline leave never hangs)
      if (pool && isV2GroupSummary(target)) {
        try {
          const founderPk = (target.founderPubkey ?? '').trim().toLowerCase()
          const epoch = target.v2State?.epoch ?? target.v2Epoch ?? 1
          const secretB64 =
            target.v2State?.epochHistory.find((e) => e.epoch === epoch)?.secretB64 ??
            target.v2EpochSecretB64
          const epochSecretBytes = secretB64 ? base64UrlDecodeV2(secretB64) : null
          if (epochSecretBytes && epochSecretBytes.length === 32 && /^[0-9a-f]{64}$/.test(founderPk)) {
            const master = identityManager.getMasterKeyMaterial()
            const myPkLower = master.pubkey.toLowerCase()
            const myMemberJoinedAt =
              target.v2State?.members.find((m) => m.pubkey.toLowerCase() === myPkLower)?.joinedAt ?? 0
            const leaveNowSec = Math.max(
              Math.floor(Date.now() / 1000),
              myMemberJoinedAt,
              target.v2State?.updatedAt ?? 0
            )
            const leaveTmpl = await buildV2LeaveNoticeTemplate({
              groupId: target.id,
              founderPubkey: founderPk,
              epoch,
              epochSecretBytes,
              memberPubkey: master.pubkey,
              nicknameHint: identityManager.getNickname(),
              nowSec: leaveNowSec,
            })
            const signedLeave = await identityManager.signEventWithMaterial(leaveTmpl, master)
            const leaveRelays = resolveGroupRelays(
              target.v2State?.relays && target.v2State.relays.length > 0
                ? target.v2State.relays
                : target.relays
            )
            await Promise.race([
              pool.publish(leaveRelays, signedLeave, 2500),
              new Promise<void>((resolve) => {
                window.setTimeout(resolve, 2500)
              }),
            ])
          }
        } catch {
          // Best-effort: always allow local leave even if offline or signing fails
        }
      }

      void clearGroupRepairProfile(identityManager.getMasterKeyMaterial().pubkey, target.id)
      for (const ch of target.channels) {
        clearServerChannelMessagesStorage(target.id, ch.id)
        serverUnreadItemsRef.current.delete(makeServerChanKey(target.id, ch.id))
      }

      setJoinedServers((prev) => prev.filter((s) => s.id !== serverId))
      if (activeView.type === 'server' && activeView.serverId === serverId) {
        setActiveView({ type: 'dm', peerPubkey: '' })
      }
      pushToast('info', `Left "${target.name}"`, 'Removed from your groups rail.')
    },
    [pool, identityManager, activeView, setActiveView, pushToast]
  )

  // Messaging (text + voice + image + reactions + delete)
  // Internal non-enqueuing publish step executed strictly inside `serverSendQueueRef`
  const publishServerMessageDirect = useCallback(
    async (params: {
      server: ServerSummary
      channel: ServerChannel
      tempId?: string
      body: string
      replyTarget: ServerMessage | null
      voiceAttachment?: VoiceMemoAttachment
      imageAttachment?: ImageAttachment
      torrentAttachment?: TorrentAttachment
      wipeGen: number
      nick: string
      masterPk: string
      powEnabled: boolean
      powTargetBits: number
      lightningAddr: string | null
      ticket?: OutboxTicket
    }): Promise<boolean> => {
      const {
        server,
        channel,
        tempId,
        body,
        replyTarget,
        voiceAttachment,
        imageAttachment,
        torrentAttachment,
        wipeGen,
        nick,
        masterPk,
        powEnabled,
        powTargetBits,
        lightningAddr,
      } = params
      if (!pool) return false
      if (identityManager.getWipeGeneration() !== wipeGen) return false

      const chanId = channel.id
      const { ticket } = params
      if (!ticket) {
        const id = tempId ?? `pending-srv-${crypto.randomUUID()}`
        const accepted = await chatOutbox.add({
          owner: masterPk, id, body, voiceAttachment, imageAttachment, torrentAttachment,
          destination: { kind: 'group', serverId: server.id, channelId: chanId, encrypted: server.encrypted, reply: replyTarget },
          label: `${server.name} · #${channel.name}`,
        })
        if (!accepted) throw new Error('Could not save attachment to the outbox.')
        chatRetries.hold(id, () => chatOutbox.retry(id), undefined, () => removeUnconfirmedServerMessage(server.id, chanId, id))
        return true
      }
      const attemptNum = ticket.job.attempts
      const canSend = (current?: ServerSummary) => {
        if (!current || current.encrypted !== server.encrypted || current.bannedPubkeys.includes(masterPk) ||
            !current.channels.some(c => c.id === chanId)) return false
        if (!isV2Server(current)) return true
        const auth = getSelfEffectiveV2Auth(current, masterPk)
        return !auth.isMuted && auth.permissions.sendMessages
      }
      let liveServer = joinedServersRef.current.find((s) => s.id === server.id)
      if (!liveServer || !canSend(liveServer)) throw new OutboxPaused('You can no longer send to this group channel.')
      if (liveServer.kind !== 'virtual') return false
      let targetRelays = resolveGroupRelays(liveServer.relays)
      if (targetRelays.length === 0) return false

      const queueRetry = async (attempt: () => Promise<boolean>) => {
        adjustInFlightSend(1)
        try {
          return await serverSendQueueRef.current.enqueue(`srv:${server.id}:${chanId}`, attempt, () => false)
        } finally {
          adjustInFlightSend(-1)
        }
      }
      let discarded = false
      let activeMsgId: string | null = tempId ?? null
      const isCancelled = () =>
        !ticket.current() || discarded ||
        (tempId ? chatRetries.isDiscarded(tempId) : false) ||
        (activeMsgId ? chatRetries.isDiscarded(activeMsgId) : false)
      const onDiscardTemp = tempId
        ? () => {
            discarded = true
            removeUnconfirmedServerMessage(server.id, chanId, tempId)
          }
        : undefined
      if (isCancelled()) return false
      let failureStage: DeliveryFailureInfo['stage'] = 'network'
      let prePublishRejected: RelayRejectionDetail[] = []
      let protocolLabel = isV2GroupSummary(liveServer)
        ? `E2EE Group v2 (epoch ${liveServer.v2Epoch ?? liveServer.v2State?.epoch ?? '?'})`
        : liveServer.encrypted
          ? 'E2EE Group'
          : 'Group'
      try {
        if (tempId) {
          updateServerChannelMessages(server.id, chanId, (prev) => prev.map((m) =>
            m.id === tempId ? { ...m, deliveryStatus: 'sending', deliveryFailure: undefined } : m
          ), { allowBackgroundPersist: true })
        }
        failureStage = 'network'
        const relayReady = await pool.waitForChatRelay(targetRelays, {
          forceWake: attemptNum > 1,
          timeoutMs: 4500,
        })
        if (!relayReady && tempId) {
          prePublishRejected = pool.getRelayDiagnosticReasons(targetRelays)
          throw new Error('No connected group relay accepted the message.')
        }
        if (isCancelled() || identityManager.getWipeGeneration() !== wipeGen) return false

        const refreshed = joinedServersRef.current.find((s) => s.id === server.id)
        if (!refreshed || !canSend(refreshed)) throw new OutboxPaused('You can no longer send to this group channel.')
        liveServer = refreshed
        targetRelays = resolveGroupRelays(liveServer.relays)
        const isV2Group = isV2GroupSummary(liveServer)
        failureStage = isV2Group || liveServer.encrypted ? 'encrypt' : 'sign'
        let v2EpochUsed = isV2Group ? (liveServer.v2Epoch ?? liveServer.v2State?.epoch) : undefined
        let v2SecretUsed = isV2Group
          ? (liveServer.v2EpochSecretB64 ??
              liveServer.v2State?.epochHistory.find((e) => e.epoch === v2EpochUsed)?.secretB64 ??
              extraEpochSecretsRef.current.get(liveServer.id)?.find((e) => e.epoch === v2EpochUsed)?.secretB64)
          : undefined

        // If a synced/compacted v2 group lacks its epoch secret or epoch metadata, attempt a quick
        // on-demand KIND_GROUP_V2_EPOCH fetch to unlock & hydrate v2State before failing.
        if (isV2Group && (!v2EpochUsed || !v2SecretUsed)) {
          const healed = await hydrateV2ServerFromRelays(liveServer, targetRelays, 3500)
          if (isCancelled() || identityManager.getWipeGeneration() !== wipeGen) return false
          if (healed) {
            liveServer = healed
            targetRelays = resolveGroupRelays(healed.relays)
            v2EpochUsed = healed.v2Epoch ?? healed.v2State.epoch
            v2SecretUsed =
              healed.v2EpochSecretB64 ??
              healed.v2State.epochHistory.find((e) => e.epoch === v2EpochUsed)?.secretB64 ??
              extraEpochSecretsRef.current.get(healed.id)?.find((e) => e.epoch === v2EpochUsed)?.secretB64
          }
        }

        protocolLabel = isV2Group
          ? `E2EE Group v2 (epoch ${v2EpochUsed ?? '?'})`
          : liveServer.encrypted
            ? 'E2EE Group'
            : 'Group'

        if (isV2Group && (!v2EpochUsed || !v2SecretUsed)) {
          throw new Error('Missing group encryption key — sync from your other device or re-join via invite.')
        }
        if (!isV2Group && liveServer.encrypted && !liveServer.encryptionKeyB64) {
          throw new Error('Missing group encryption key — sync from your other device or re-join via invite.')
        }

        let signed = ticket.job.wire?.event
        if (signed && ticket.job.wire?.epoch !== v2EpochUsed) {
          throw new OutboxPaused('Group keys changed after signing. Check the chat before sending again.')
        }
        if (!signed) {
          const tmpl = isV2Group
            ? await buildV2ChatTemplate({
                groupId: liveServer.id,
                epoch: v2EpochUsed!,
                epochSecretB64: v2SecretUsed!,
                channelId: chanId,
                content: body,
                nickname: nick,
                replyTo: replyTarget,
                voiceMemo: voiceAttachment,
                imageAttachment,
                torrentAttachment,
              })
            : await buildVirtualChatTemplate({
                server: liveServer,
                channelId: chanId,
                content: body,
                nickname: nick,
                replyTo: replyTarget,
                voiceMemo: voiceAttachment,
                imageAttachment,
                torrentAttachment,
                lightningAddress: lightningAddr,
              })

          failureStage = 'sign'
          if (powEnabled && powTargetBits > 0 && masterPk) {
            const nonceTag = await mineNip13NonceTag(tmpl, masterPk, powTargetBits, 450)
            if (nonceTag) tmpl.tags = [...tmpl.tags, nonceTag]
          }

          if (isCancelled() || identityManager.getWipeGeneration() !== wipeGen) return false
          signed = await identityManager.signEvent(tmpl)
          if (isCancelled() || identityManager.getWipeGeneration() !== wipeGen) return false

          if (signed.pubkey.toLowerCase() !== masterPk) throw new OutboxPaused('The signing account changed.')
          await ticket.saveWire({ event: signed, epoch: v2EpochUsed })
          if (isCancelled()) return false
        }
        const current = joinedServersRef.current.find(s => s.id === server.id)
        if (!canSend(current) || (isV2Group && (current?.v2Epoch ?? current?.v2State?.epoch) !== v2EpochUsed)) {
          throw new OutboxPaused('Group membership or keys changed. Check the chat before sending again.')
        }

        activeMsgId = signed.id
        if (tempId) chatRetries.confirm(tempId)

        // Atomically promote tempId -> signed.id into confirmed messages BEFORE publishing,
        // keeping any remaining queued pending-srv-* placeholders pinned at the tail.
        const signedPk = signed.pubkey.toLowerCase()
        const signedCreatedAt = clampTimestamp(signed.created_at)
        const signedMsg: ServerMessage = {
          id: signed.id,
          serverId: server.id,
          channelId: chanId,
          pubkey: signedPk,
          nickname: nick,
          displayHandle: formatDisplayHandle(nick, signedPk),
          content: body,
          createdAt: signedCreatedAt,
          tags: signed.tags,
          isOwn: true,
          isEmote: isEmoteContent(body),
          encrypted: true,
          powBits: 0,
          replyTo:
            replyTarget && !replyTarget.isSystem
              ? {
                  id: replyTarget.id,
                  pubkey: replyTarget.pubkey,
                  nickname: replyTarget.nickname,
                  preview: replyTarget.content.slice(0, 120),
                }
              : undefined,
          reactions: [],
          mentions: extractMentions(body),
          voiceMemo: voiceAttachment,
          imageAttachment,
          torrentAttachment: torrentAttachment
            ? {
                ...torrentAttachment,
                senderPubkey: torrentAttachment.senderPubkey ?? signedPk,
              }
            : undefined,
          deliveryStatus: 'sending',
          ...(isV2Group
            ? {
                epoch: v2EpochUsed,
                roleBadge: isV2Server(liveServer)
                  ? getV2RoleBadge(liveServer.v2State, signedPk)
                  : undefined,
              }
            : {}),
        }
        updateServerChannelMessages(
          server.id,
          chanId,
          (prev) => {
            if (tempId) {
              return swapPendingWithSigned(prev, tempId, signedMsg, 'pending-srv-')
            }
            if (prev.some((m) => m.id === signedMsg.id)) return null
            return sortChannelMessagesWithPending(
              [...prev, signedMsg],
              'pending-srv-'
            ).slice(-Math.max(350, prev.length))
          },
          { allowBackgroundPersist: true }
        )

        const onDiscardSigned = () => {
          discarded = true
          removeUnconfirmedServerMessage(server.id, chanId, signed.id)
        }
        let wireAttempt = 0
        const signedEventBytes = JSON.stringify(signed).length
        return await publishChatWire({
          rowId: signed.id,
          publish: async (ack) => {
            wireAttempt += 1
            const latest = joinedServersRef.current.find((s) => s.id === server.id) ?? server
            const freshRelays = resolveGroupRelays(latest.relays)
            if (wireAttempt > 1) {
              pool.ensureRelaysAlive(freshRelays, { staleMs: 5_000 })
              await pool.waitForChatRelay(freshRelays, { forceWake: true, timeoutMs: 4500 })
            }
            return await pool.publish(freshRelays, signed, 6500, ack)
          },
          meta: () => ({
            eventKind: signed.kind,
            eventCreatedAt: signed.created_at,
            eventBytes: signedEventBytes,
            protocol: protocolLabel,
          }),
          isCurrent: () => !isCancelled() && identityManager.getWipeGeneration() === wipeGen,
          queueRetry,
          update: (deliveryStatus, relayCount, failure) => updateServerChannelMessages(
            server.id,
            chanId,
            (prev) => sortChannelMessagesWithPending(prev.map((m) =>
              m.id !== signed.id || (m.deliveryStatus === 'sent' && deliveryStatus !== 'sent')
                    ? m
                    : {
                        ...m,
                        deliveryStatus,
                        relayCount: Math.max(m.relayCount ?? 0, relayCount),
                        deliveryFailure: deliveryStatus === 'failed' ? failure : undefined,
                      }
            ), 'pending-srv-'),
            { allowBackgroundPersist: true }
          ),
          onFailure: (reason) => attemptNum === 1 && pushToast('error', 'Message failed to send', reason, signed.id),
          onDiscard: onDiscardSigned,
          onSuccess: () => {
          if (isV2Group) rememberGroupWire(masterPk, server.id, chanId, signed)
          const pingPokeSet = new Set<string>()
          const broadcastPokeSet = new Set<string>()
          const excluded = new Set([...server.bannedPubkeys, ...blockedSetRef.current])
          const isValidRecipient = (raw?: string | null): string | null => {
            if (!raw) return null
            const pk = raw.trim().toLowerCase()
            if (!/^[0-9a-f]{64}$/.test(pk)) return null
            if (pk === masterPk || ownPubkeysRef.current.has(pk) || excluded.has(pk)) return null
            return pk
          }

          // 1. Replied-to author pubkey (ping / mention)
          if (replyTarget && !replyTarget.isSystem) {
            const rpk = isValidRecipient(replyTarget.pubkey)
            if (rpk) pingPokeSet.add(rpk)
          }

          // 2. Mentioned group members resolved from roster (ping / mention)
          const roster =
            membersRef.current.serverId === server.id ? membersRef.current.members : []
          const contentMentions = extractMentions(body)
          if (contentMentions.length > 0) {
            for (const member of roster) {
              if (member.isSelf || member.isBanned) continue
              const mpk = isValidRecipient(member.pubkey)
              if (!mpk) continue
              if (doesContentMentionUser(body, contentMentions, member.nickname, mpk)) {
                pingPokeSet.add(mpk)
              }
            }
          }

          // Send ordinary notifications separately so the bridge can apply mention filters.
          const addBroadcastMember = (raw?: string | null) => {
            const pk = isValidRecipient(raw)
            if (!pk || pingPokeSet.has(pk) || broadcastPokeSet.has(pk)) return
            broadcastPokeSet.add(pk)
          }
          for (const member of roster) {
            if (member.isSelf || member.isBanned) continue
            addBroadcastMember(member.pubkey)
          }
          addBroadcastMember(server.founderPubkey)
          for (const modPk of server.moderators) addBroadcastMember(modPk)
          for (const admin of server.admins ?? []) addBroadcastMember(admin.pubkey)
          for (const mPk of server.members ?? []) addBroadcastMember(mPk)

          if (pingPokeSet.size > 0 || broadcastPokeSet.size > 0) {
            let cleanPreview: string | undefined
            if (!server.encrypted) {
              let stripped = body.trim()
              if (voiceAttachment?.url) {
                stripped = stripped.split(voiceAttachment.url).join('').trim()
              }
              if (imageAttachment?.url) {
                stripped = stripped.split(imageAttachment.url).join('').trim()
              }
              if (stripped) {
                cleanPreview = stripped.slice(0, 110)
              } else if (voiceAttachment) {
                cleanPreview = 'Voice memo'
              } else if (imageAttachment) {
                cleanPreview = 'Photo'
              } else if (torrentAttachment) {
                cleanPreview = formatTorrentFallbackText(torrentAttachment).slice(0, 110)
              }
            }
            if (pingPokeSet.size > 0) {
              onNotifyPushPokeRef.current?.({
                recipientPubkeys: Array.from(pingPokeSet),
                category: 'server-message',
                isMention: true,
                eventId: signed.id,
                serverId: server.id,
                channelId: chanId,
                senderName: nick,
                preview: cleanPreview,
              })
            }
            if (broadcastPokeSet.size > 0) {
              onNotifyPushPokeRef.current?.({
                recipientPubkeys: Array.from(broadcastPokeSet),
                category: 'server-message',
                isMention: false,
                eventId: signed.id,
                serverId: server.id,
                channelId: chanId,
                senderName: nick,
                preview: cleanPreview,
              })
            }
          }
          if (isV2Group && v2EpochUsed !== undefined) {
            const countKey = `${server.id}:${v2EpochUsed}`
            v2EpochMsgCountRef.current.set(
              countKey,
              (v2EpochMsgCountRef.current.get(countKey) ?? 0) + 1
            )
            maybeAutoRotateV2(server.id)
          }
          },
        })
      } catch (err) {
        if (err instanceof OutboxPaused) throw err
        if (!isCancelled() && identityManager.getWipeGeneration() === wipeGen) {
          const failure = buildDeliveryFailureInfo({
            stage: failureStage,
            error: err,
            attemptCount: attemptNum,
            rejectedRelays: prePublishRejected,
            meta: { protocol: protocolLabel },
          })
          const failedRowId = activeMsgId ?? tempId ?? undefined
          if (tempId && activeMsgId === tempId) {
            chatRetries.hold(
              tempId,
              () => chatOutbox.retry(tempId),
              undefined,
              onDiscardTemp
            )
          }
          if (failedRowId) {
            chatRetries.setFailure(failedRowId, failure)
          }
          if (activeMsgId || tempId) {
            updateServerChannelMessages(
              server.id,
              chanId,
              (prev) => {
                let changed = false
                const next = prev.map((m) => {
                  if (
                    m.deliveryStatus !== 'sent' && ((activeMsgId && m.id === activeMsgId) ||
                    (tempId && m.id === tempId))
                  ) {
                    changed = true
                    return {
                      ...m,
                      deliveryStatus: 'failed' as ServerMessage['deliveryStatus'],
                      deliveryFailure: failure,
                    }
                  }
                  return m
                })
                return changed ? next : null
              },
              { allowBackgroundPersist: true }
            )
          }
          if (attemptNum === 1) pushToast(
            'error',
            'Failed to send message',
            failure.summary,
            failedRowId
          )
        }
        return false
      }
    },
    [
      pool,
      identityManager,
      hydrateV2ServerFromRelays,
      updateServerChannelMessages,
      removeUnconfirmedServerMessage,
      adjustInFlightSend,
      maybeAutoRotateV2,
      pushToast,
    ]
  )

  const sendMessage = useCallback(
    async (
      rawText: string,
      options?: { onPublishedId?: (id: string) => void; scheduledAt?: number }
    ): Promise<boolean> => {
      const text = rawText.trim()
      const server = activeServer
      const channel = activeChannel
      if (!server || !channel || !pool || !text) return false

      const masterPk = identityManager.getMasterKeyMaterial().pubkey.toLowerCase()
      if (isV2Server(server)) {
        const auth = getSelfEffectiveV2Auth(server, masterPk)
        if (auth.isMuted || !auth.permissions.sendMessages) {
          pushToast(
            'warning',
            auth.isMuted ? 'You are muted in this group' : 'Permission required',
            auth.isMuted
              ? 'You cannot send messages while muted.'
              : 'Your role does not have permission to send messages here.'
          )
          return false
        }
      }

      const chanId = channel.id
      const targetKey = makeServerChanKey(server.id, chanId)
      if (server.kind !== 'virtual') return false
      const targetRelays = resolveGroupRelays(server.relays)
      if (targetRelays.length === 0) return false

      const replyTarget = replyingToRef.current
      replyingToRef.current = null
      if (activeServerChanKeyRef.current === targetKey) {
        setReplyingTo(null)
      }

      const nick = identityManager.getNickname()
      const tempId = `pending-srv-${crypto.randomUUID()}`
      const nowSec = clampTimestamp(Math.floor(Date.now() / 1000))
      const optimistic: ServerMessage = {
        id: tempId,
        serverId: server.id,
        channelId: chanId,
        pubkey: masterPk,
        nickname: nick,
        displayHandle: formatDisplayHandle(nick, masterPk),
        content: text,
        createdAt: nowSec,
        tags: [],
        isOwn: true,
        isEmote: isEmoteContent(text),
        encrypted: server.encrypted,
        powBits: 0,
        replyTo:
          replyTarget && !replyTarget.isSystem
            ? {
                id: replyTarget.id,
                pubkey: replyTarget.pubkey,
                nickname: replyTarget.nickname,
                preview: replyTarget.content.slice(0, 120),
              }
            : undefined,
        reactions: [],
        mentions: extractMentions(text),
        deliveryStatus: 'sending',
      }

      const accepted = await chatOutbox.add({
        owner: masterPk, id: tempId, body: text, scheduledAt: options?.scheduledAt,
        destination: { kind: 'group', serverId: server.id, channelId: chanId, encrypted: server.encrypted, reply: replyTarget },
        label: `${server.name} · #${channel.name}`,
      }, options?.onPublishedId)
      if (!accepted || options?.scheduledAt || !chatOutbox.find(tempId)) return accepted
      chatRetries.hold(tempId, () => chatOutbox.retry(tempId), undefined, () => removeUnconfirmedServerMessage(server.id, chanId, tempId))
      updateServerChannelMessages(
        server.id,
        chanId,
        (prev) => {
          const lastSec = prev.length > 0 ? prev[prev.length - 1].createdAt : 0
          const placed: ServerMessage = {
            ...optimistic,
            createdAt: Math.max(nowSec, lastSec),
          }
          return [...prev, placed]
        },
        { allowBackgroundPersist: true }
      )

      return true
    },
    [activeServer, activeChannel, pool, identityManager, updateServerChannelMessages, removeUnconfirmedServerMessage, pushToast]
  )

  useEffect(() => {
    if (!pool) return
    return chatOutbox.register('group', async ticket => {
      const { destination, body, id, owner, voiceAttachment, imageAttachment, torrentAttachment } = ticket.job
      if (destination.kind !== 'group') return false
      const server = joinedServersRef.current.find(s => s.id === destination.serverId)
      const channel = server?.channels.find(c => c.id === destination.channelId)
      if (!server || !channel || server.encrypted !== destination.encrypted) {
        throw new OutboxPaused('Group channel unavailable or encryption changed.')
      }
      adjustInFlightSend(1)
      try {
        return await serverSendQueueRef.current.enqueue(
          `srv:${server.id}:${channel.id}`,
          () => publishServerMessageDirect({
            server, channel, tempId: id, body, replyTarget: destination.reply, ticket,
            voiceAttachment, imageAttachment, torrentAttachment,
            wipeGen: identityManager.getWipeGeneration(),
            nick: identityManager.getNickname(),
            masterPk: owner,
            powEnabled: settings.powEnabled,
            powTargetBits: settings.powTargetBits,
            lightningAddr: lightningAddressRef.current,
          }),
          () => false
        )
      } finally {
        adjustInFlightSend(-1)
      }
    })
  }, [pool, adjustInFlightSend, publishServerMessageDirect, identityManager, settings.powEnabled, settings.powTargetBits])

  const sendVoiceMemo = useCallback(
    async (recorded: RecordedVoiceMemo, caption?: string): Promise<boolean> => {
      if (!activeServer || !activeChannel || !pool || recorded.size <= 0) {
        revokeVoicePreviewUrl(recorded)
        return false
      }

      const server = activeServer
      const channel = activeChannel
      const masterPk = identityManager.getMasterKeyMaterial().pubkey.toLowerCase()
      if (isV2Server(server)) {
        const auth = getSelfEffectiveV2Auth(server, masterPk)
        if (auth.isMuted || !auth.permissions.sendMessages) {
          revokeVoicePreviewUrl(recorded)
          pushToast(
            'warning',
            auth.isMuted ? 'You are muted in this group' : 'Permission required',
            auth.isMuted
              ? 'You cannot send voice memos while muted.'
              : 'Your role does not have permission to send messages here.'
          )
          return false
        }
      }
      const chanId = channel.id
      const targetRelays = server.kind === 'virtual' ? resolveGroupRelays(server.relays) : []
      if (targetRelays.length === 0) {
        revokeVoicePreviewUrl(recorded)
        return false
      }

      const targetKey = makeServerChanKey(server.id, chanId)
      const replyTarget = replyingToRef.current
      replyingToRef.current = null
      if (activeServerChanKeyRef.current === targetKey) {
        setReplyingTo(null)
      }

      const cleanMime = cleanMimeType(recorded.mime)
      const cleanCaption = caption?.trim() ?? ''
      const nick = identityManager.getNickname()
      const wipeGen = identityManager.getWipeGeneration()
      const powEnabled = settings.powEnabled
      const powTargetBits = settings.powTargetBits
      const lightningAddr = lightningAddressRef.current
      const uploadServers = [...blossomServers]

      // Create a dedicated local object URL for the optimistic row so revoking the
      // recorder's preview URL never breaks optimistic playback or retries.
      const tempId = `pending-srv-${Date.now()}-${++optimisticSeqRef.current}`
      const nowSec = clampTimestamp(Math.floor(Date.now() / 1000))
      const optimisticUrl = trackOptimisticVoiceUrl(URL.createObjectURL(recorded.blob))
      revokeVoicePreviewUrl(recorded)

      const optimisticAttachment: VoiceMemoAttachment = {
        url: optimisticUrl,
        mime: cleanMime,
        size: recorded.size,
        durationSec: recorded.durationSec,
        waveform: recorded.waveform,
        sha256: '',
      }

      if (recorded.previewTranscript?.trim()) {
        onSeedMemoTranscript?.(
          optimisticUrl,
          recorded.previewTranscript,
          recorded.previewTranscriptModel
        )
      }

      const optimistic: ServerMessage = {
        id: tempId,
        serverId: server.id,
        channelId: chanId,
        pubkey: masterPk,
        nickname: nick,
        displayHandle: formatDisplayHandle(nick, masterPk),
        content: cleanCaption,
        createdAt: nowSec,
        tags: [],
        isOwn: true,
        encrypted: server.encrypted,
        powBits: 0,
        replyTo:
          replyTarget && !replyTarget.isSystem
            ? {
                id: replyTarget.id,
                pubkey: replyTarget.pubkey,
                nickname: replyTarget.nickname,
                preview: replyTarget.content.slice(0, 120),
              }
            : undefined,
        reactions: [],
        mentions: extractMentions(cleanCaption),
        voiceMemo: optimisticAttachment,
        deliveryStatus: 'sending',
      }

      // Immediately insert optimistic voice memo at 0ms BEFORE async encryption/Blossom upload
      updateServerChannelMessages(
        server.id,
        chanId,
        (prev) => {
          const lastSec = prev.length > 0 ? prev[prev.length - 1].createdAt : 0
          return [...prev, { ...optimistic, createdAt: Math.max(nowSec, lastSec) }]
        },
        { allowBackgroundPersist: true }
      )

      let uploadedAttachment: VoiceMemoAttachment | null = null

      const queueAttempt = async (fn: () => Promise<boolean>) => {
        adjustInFlightSend(1)
        try {
          return await serverSendQueueRef.current.enqueue(`srv:${server.id}:${chanId}`, fn, () => {
            if (identityManager.getWipeGeneration() !== wipeGen) {
              releaseOptimisticVoiceUrl(optimisticUrl, true)
            }
            return false
          })
        } finally {
          adjustInFlightSend(-1)
        }
      }

      let discarded = false
      const isCancelled = () => discarded || chatRetries.isDiscarded(tempId)
      const onDiscardTemp = () => {
        discarded = true
        releaseOptimisticVoiceUrl(optimisticUrl, true)
        removeUnconfirmedServerMessage(server.id, chanId, tempId)
      }

      let voiceAttemptNum = 0
      const attempt = async (): Promise<boolean> => {
        voiceAttemptNum += 1
        if (isCancelled() || identityManager.getWipeGeneration() !== wipeGen) {
          releaseOptimisticVoiceUrl(optimisticUrl, true)
          return false
        }
        let failureStage: DeliveryFailureInfo['stage'] = 'upload'
        try {
          updateServerChannelMessages(
            server.id,
            chanId,
            (prev) =>
              prev.map((m) =>
                m.id === tempId && m.deliveryStatus !== 'sent'
                  ? { ...m, deliveryStatus: 'sending', deliveryFailure: undefined }
                  : m
              ),
            { allowBackgroundPersist: true }
          )

          if (!uploadedAttachment) {
            const rawBytes = new Uint8Array(await recorded.blob.arrayBuffer())
            let attachment: VoiceMemoAttachment

            if (server.kind === 'virtual' && server.encrypted) {
              failureStage = 'encrypt'
              setVoiceSendPhase('encrypting')
              const { ciphertext, ciphertextSha256, encryption } =
                await encryptVoiceBytesAesGcm(rawBytes)
              if (isCancelled() || identityManager.getWipeGeneration() !== wipeGen) {
                releaseOptimisticVoiceUrl(optimisticUrl, true)
                return false
              }
              failureStage = 'upload'
              setVoiceSendPhase('uploading')
              const upload = await uploadBlobToBlossom({
                bytes: ciphertext,
                mime: 'application/octet-stream',
                servers: uploadServers,
                precomputedSha256: ciphertextSha256,
                signAuthEvent: (tmpl) => identityManager.signEvent(tmpl),
              })
              attachment = {
                url: upload.url,
                mime: cleanMime,
                size: recorded.size,
                durationSec: recorded.durationSec,
                waveform: recorded.waveform,
                sha256: upload.sha256,
                encryption,
                server: upload.server,
              }
            } else {
              failureStage = 'upload'
              setVoiceSendPhase('uploading')
              const upload = await uploadBlobToBlossom({
                bytes: rawBytes,
                mime: cleanMime,
                servers: uploadServers,
                signAuthEvent: (tmpl) => identityManager.signEvent(tmpl),
              })
              attachment = {
                url: upload.url,
                mime: cleanMime,
                size: upload.size,
                durationSec: recorded.durationSec,
                waveform: recorded.waveform,
                sha256: upload.sha256,
                server: upload.server,
              }
            }

            if (isCancelled() || identityManager.getWipeGeneration() !== wipeGen) {
              releaseOptimisticVoiceUrl(optimisticUrl, true)
              return false
            }

            // Seed cache immediately (adopting optimisticUrl so active playback continues uninterrupted)
            const seededUrl = onSeedVoiceBlobRef.current?.(
              attachment,
              recorded.blob,
              masterPk,
              optimisticUrl
            )
            if (seededUrl === optimisticUrl) {
              optimisticVoiceUrlsRef.current.delete(optimisticUrl)
            }

            if (attachment.sha256 && recorded.previewTranscript?.trim()) {
              onSeedMemoTranscript?.(
                attachment.sha256,
                recorded.previewTranscript,
                recorded.previewTranscriptModel
              )
            }

            uploadedAttachment = attachment
            updateServerChannelMessages(
              server.id,
              chanId,
              (prev) =>
                prev.map((m) => (m.id === tempId ? { ...m, voiceMemo: attachment } : m)),
              { allowBackgroundPersist: true }
            )
            if (seededUrl !== optimisticUrl) {
              releaseOptimisticVoiceUrl(optimisticUrl)
            }
          }

          const attachment = uploadedAttachment
          setVoiceSendPhase('publishing')
          const body = server.encrypted
            ? cleanCaption
            : cleanCaption
              ? `${cleanCaption}\n${attachment.url}`
              : attachment.url

          return await publishServerMessageDirect({
            server,
            channel,
            tempId,
            body,
            replyTarget,
            voiceAttachment: attachment,
            wipeGen,
            nick,
            masterPk,
            powEnabled,
            powTargetBits,
            lightningAddr,
          })
        } catch (err) {
          if (!isCancelled() && identityManager.getWipeGeneration() === wipeGen) {
            const protocolLabel = isV2GroupSummary(server)
              ? `E2EE Group v2 (epoch ${server.v2Epoch ?? server.v2State?.epoch ?? '?'})`
              : server.encrypted
                ? 'E2EE Group'
                : 'Group'
            const failure = buildDeliveryFailureInfo({
              stage: failureStage,
              error: err,
              attemptCount: voiceAttemptNum,
              meta: { protocol: protocolLabel },
            })
            chatRetries.hold(tempId, () => queueAttempt(attempt), undefined, onDiscardTemp)
            chatRetries.setFailure(tempId, failure)
            updateServerChannelMessages(
              server.id,
              chanId,
              (prev) => {
                let changed = false
                const next = prev.map((m) => {
                  if (m.id !== tempId || m.deliveryStatus === 'sent') return m
                  changed = true
                  return {
                    ...m,
                    deliveryStatus: 'failed' as ServerMessage['deliveryStatus'],
                    deliveryFailure: failure,
                  }
                })
                return changed ? next : null
              },
              { allowBackgroundPersist: true }
            )
            pushToast(
              'error',
              'Group voice memo failed',
              failure.summary,
              tempId
            )
          } else {
            releaseOptimisticVoiceUrl(optimisticUrl, true)
          }
          return false
        } finally {
          setVoiceSendPhase('idle')
        }
      }

      return await queueAttempt(attempt)
    },
    [
      activeServer,
      activeChannel,
      pool,
      blossomServers,
      identityManager,
      settings.powEnabled,
      settings.powTargetBits,
      setVoiceSendPhase,
      onSeedMemoTranscript,
      updateServerChannelMessages,
      removeUnconfirmedServerMessage,
      trackOptimisticVoiceUrl,
      releaseOptimisticVoiceUrl,
      adjustInFlightSend,
      publishServerMessageDirect,
      pushToast,
    ]
  )

  const sendImageAttachment = useCallback(
    async (image: PreparedImage, caption?: string): Promise<boolean> => {
      if (!activeServer || !activeChannel || !pool) return false
      if (image.size <= 0) return false

      const server = activeServer
      const channel = activeChannel
      const masterPk = identityManager.getMasterKeyMaterial().pubkey.toLowerCase()
      if (isV2Server(server)) {
        const auth = getSelfEffectiveV2Auth(server, masterPk)
        if (auth.isMuted || !auth.permissions.sendMessages) {
          revokeImagePreviewUrl(image)
          pushToast(
            'warning',
            auth.isMuted ? 'You are muted in this group' : 'Permission required',
            auth.isMuted
              ? 'You cannot send images while muted.'
              : 'Your role does not have permission to send messages here.'
          )
          return false
        }
      }
      const chanId = channel.id
      const targetKey = makeServerChanKey(server.id, chanId)
      const replyTarget = replyingToRef.current
      replyingToRef.current = null
      if (activeServerChanKeyRef.current === targetKey) {
        setReplyingTo(null)
      }

      const cleanMime = cleanMimeType(image.mime, 'image/webp')
      const cleanCaption = caption?.trim() ?? ''
      const nick = identityManager.getNickname()
      const wipeGen = identityManager.getWipeGeneration()
      const powEnabled = settings.powEnabled
      const powTargetBits = settings.powTargetBits
      const lightningAddr = lightningAddressRef.current
      const uploadServers = [...blossomServers]

      adjustInFlightSend(1)
      try {
        return await serverSendQueueRef.current.enqueue(
          `srv:${server.id}:${chanId}`,
          async () => {
            if (identityManager.getWipeGeneration() !== wipeGen) {
              revokeImagePreviewUrl(image)
              return false
            }
            try {
              const rawBytes = new Uint8Array(await image.blob.arrayBuffer())
              let attachment: ImageAttachment

              if (server.kind === 'virtual' && server.encrypted) {
                setVoiceSendPhase('encrypting')
                const { ciphertext, encryption } = await encryptMediaBytesAesGcm(rawBytes)
                setVoiceSendPhase('uploading')
                const upload = await uploadBlobToBlossom({
                  bytes: ciphertext,
                  mime: 'application/octet-stream',
                  servers: uploadServers,
                  signAuthEvent: (tmpl) => identityManager.signEvent(tmpl),
                })
                attachment = {
                  url: upload.url,
                  mime: cleanMime,
                  sha256: upload.sha256,
                  size: image.size,
                  width: image.width,
                  height: image.height,
                  alt: image.fileName,
                  encryption,
                  server: upload.server,
                }
              } else {
                setVoiceSendPhase('uploading')
                const upload = await uploadBlobToBlossom({
                  bytes: rawBytes,
                  mime: cleanMime,
                  servers: uploadServers,
                  signAuthEvent: (tmpl) => identityManager.signEvent(tmpl),
                })
                attachment = {
                  url: upload.url,
                  mime: cleanMime,
                  sha256: upload.sha256,
                  size: upload.size,
                  width: image.width,
                  height: image.height,
                  alt: image.fileName,
                  server: upload.server,
                }
              }

              setVoiceSendPhase('publishing')
              const body = server.encrypted
                ? cleanCaption
                : cleanCaption
                  ? `${cleanCaption}\n${attachment.url}`
                  : attachment.url

              return await publishServerMessageDirect({
                server,
                channel,
                body,
                replyTarget,
                imageAttachment: attachment,
                wipeGen,
                nick,
                masterPk,
                powEnabled,
                powTargetBits,
                lightningAddr,
              })
            } catch (err) {
              if (identityManager.getWipeGeneration() === wipeGen) {
                pushToast(
                  'error',
                  'Group image upload failed',
                  err instanceof Error ? err.message : 'Upload error'
                )
              }
              return false
            } finally {
              revokeImagePreviewUrl(image)
              setVoiceSendPhase('idle')
            }
          },
          () => {
            revokeImagePreviewUrl(image)
            return false
          }
        )
      } finally {
        adjustInFlightSend(-1)
      }
    },
    [
      activeServer,
      activeChannel,
      pool,
      blossomServers,
      identityManager,
      settings.powEnabled,
      settings.powTargetBits,
      setVoiceSendPhase,
      adjustInFlightSend,
      publishServerMessageDirect,
      pushToast,
    ]
  )

  const publishTorrentAttachment = useCallback(
    async (torrent: TorrentAttachment, caption?: string): Promise<boolean> => {
      if (!activeServer || !activeChannel || !pool) return false

      const server = activeServer
      const channel = activeChannel
      const masterPk = identityManager.getMasterKeyMaterial().pubkey.toLowerCase()
      if (isV2Server(server)) {
        const auth = getSelfEffectiveV2Auth(server, masterPk)
        if (auth.isMuted || !auth.permissions.sendMessages) {
          pushToast(
            'warning',
            auth.isMuted ? 'You are muted in this group' : 'Permission required',
            auth.isMuted
              ? 'You cannot share files while muted.'
              : 'Your role does not have permission to send messages here.'
          )
          return false
        }
      }
      const chanId = channel.id
      const targetKey = makeServerChanKey(server.id, chanId)
      const replyTarget = replyingToRef.current
      replyingToRef.current = null
      if (activeServerChanKeyRef.current === targetKey) {
        setReplyingTo(null)
      }

      const cleanCaption = caption?.trim() ?? ''
      const nick = identityManager.getNickname()
      const wipeGen = identityManager.getWipeGeneration()
      const powEnabled = settings.powEnabled
      const powTargetBits = settings.powTargetBits
      const lightningAddr = lightningAddressRef.current

      const body = server.encrypted
        ? cleanCaption
        : cleanCaption
          ? `${cleanCaption}\n${formatTorrentFallbackText(torrent)}`
          : formatTorrentFallbackText(torrent)

      adjustInFlightSend(1)
      try {
        return await serverSendQueueRef.current.enqueue(
          `srv:${server.id}:${chanId}`,
          async () => {
            if (identityManager.getWipeGeneration() !== wipeGen) return false
            try {
              return await publishServerMessageDirect({
                server,
                channel,
                body,
                replyTarget,
                torrentAttachment: torrent,
                wipeGen,
                nick,
                masterPk,
                powEnabled,
                powTargetBits,
                lightningAddr,
              })
            } catch (err) {
              if (identityManager.getWipeGeneration() === wipeGen) {
                pushToast(
                  'error',
                  'Group file share failed',
                  err instanceof Error ? err.message : 'Unable to publish file share'
                )
              }
              return false
            }
          },
          () => false
        )
      } finally {
        adjustInFlightSend(-1)
      }
    },
    [
      activeServer,
      activeChannel,
      pool,
      identityManager,
      settings.powEnabled,
      settings.powTargetBits,
      adjustInFlightSend,
      publishServerMessageDirect,
      pushToast,
    ]
  )

  const sendReaction = useCallback(
    async (message: ServerMessage, emoji: string): Promise<void> => {
      if (!pool || message.isSystem) return
      const cleanEmoji = emoji.trim()
      if (!cleanEmoji) return

      const server =
        joinedServersRef.current.find((s) => s.id === message.serverId) ?? activeServer
      const chanId = message.channelId || activeChannel?.id
      if (!server || !chanId) return

      const isVirtual = server.kind === 'virtual'
      const targetRelays = isVirtual ? resolveGroupRelays(server.relays) : []
      if (targetRelays.length === 0) return

      let tmpl
      if (isV2Server(server)) {
        const myPk = identityManager.getMasterKeyMaterial().pubkey.toLowerCase()
        const auth = getSelfEffectiveV2Auth(server, myPk)
        if (auth.isMuted || !auth.permissions.react) {
          pushToast('warning', 'Cannot react', 'Your role cannot add reactions in this group.')
          return
        }
        const targetEpoch = message.epoch ?? server.v2Epoch ?? server.v2State.epoch
        const epEntry = getEffectiveEpochHistory(server).find((e) => e.epoch === targetEpoch)
        const epSecret = epEntry?.secretB64 ?? server.v2EpochSecretB64
        if (!epSecret) return
        tmpl = await buildV2ReactionTemplate({
          groupId: server.id,
          epoch: epEntry?.epoch ?? targetEpoch,
          epochSecretB64: epSecret,
          channelId: chanId,
          targetId: message.id,
          emoji: cleanEmoji,
        })
      } else {
        if (!isVirtual) return
        tmpl = buildVirtualReactionTemplate({
          server,
          channelId: chanId,
          targetEventId: message.id,
          targetPubkey: message.pubkey,
          emoji: cleanEmoji,
        })
      }

      try {
        const signed = await identityManager.signEvent(tmpl)
        const myPk = signed.pubkey.toLowerCase()
        updateServerChannelMessages(
          server.id,
          chanId,
          (prev) => {
            let changed = false
            const next = prev.map((m) => {
              if (m.id !== message.id) return m
              const updated = applyReaction(
                m,
                { id: signed.id, targetEventId: message.id, pubkey: myPk, emoji: cleanEmoji },
                ownPubkeysRef.current
              )
              if (updated !== m) changed = true
              return updated
            })
            return changed ? next : null
          },
          { allowBackgroundPersist: true }
        )
        await pool.publish(targetRelays, signed, 3500)
      } catch (err) {
        pushToast('error', 'Reaction failed', err instanceof Error ? err.message : 'Unable to react')
      }
    },
    [activeServer, activeChannel, pool, identityManager, getEffectiveEpochHistory, updateServerChannelMessages, pushToast]
  )

  const canDeleteMessages = Boolean(
    activeServer && isV2Server(activeServer) && myPermissions.deleteMessages
  )

  const canEditMessage = useCallback(
    (message: ServerMessage): boolean => {
      if (!message || message.isSystem || message.isBlockedPlaceholder || isUnconfirmed(message)) {
        return false
      }
      if (!message.serverId) return false
      const server = joinedServersRef.current.find((s) => s.id === message.serverId)
      if (!server) return false
      if (activeServer && server.id !== activeServer.id) return false
      if (server.kind === 'virtual' && server.protocolVersion !== 2) return false
      if (!isV2Server(server)) return false
      const myPk = identityManager.getMasterKeyMaterial().pubkey.toLowerCase()
      const selfAuth = getSelfEffectiveV2Auth(server, myPk)
      const msgPk = message.pubkey.toLowerCase()
      if (msgPk !== myPk && !ownPubkeys.has(msgPk) && !ownPubkeysRef.current.has(msgPk)) {
        return false
      }
      return !selfAuth.isMuted
    },
    [activeServer, identityManager, ownPubkeys]
  )

  const canDeleteMessage = useCallback(
    (message: ServerMessage): boolean => {
      if (!message || message.isSystem || message.isBlockedPlaceholder || isUnconfirmed(message)) {
        return false
      }
      if (!message.serverId) return false
      const server = joinedServersRef.current.find((s) => s.id === message.serverId)
      if (!server) return false
      if (activeServer && server.id !== activeServer.id) return false
      if (server.kind === 'virtual' && server.protocolVersion !== 2) return false
      if (!isV2Server(server)) return false
      const myPk = identityManager.getMasterKeyMaterial().pubkey.toLowerCase()
      const selfAuth = getSelfEffectiveV2Auth(server, myPk)
      const msgPk = message.pubkey.toLowerCase()
      if (msgPk === myPk || ownPubkeys.has(msgPk) || ownPubkeysRef.current.has(msgPk)) {
        return !selfAuth.isMuted
      }
      return canActorMutateMessage(server.v2State, myPk, message.pubkey, 'delete')
    },
    [activeServer, identityManager, ownPubkeys]
  )

  const editMessage = useCallback(
    async (message: ServerMessage, newContent: string): Promise<boolean> => {
      if (!pool) return false
      const trimmed = newContent.trim().slice(0, 8000)
      if (!trimmed) return false
      const server = joinedServersRef.current.find((s) => s.id === message.serverId)
      const chanId = message.channelId || activeChannel?.id
      if (!isV2Server(server) || !chanId) return false
      const myPk = identityManager.getMasterKeyMaterial().pubkey.toLowerCase()
      const msgPk = message.pubkey.toLowerCase()
      const isOwnAuthor =
        msgPk === myPk || ownPubkeys.has(msgPk) || ownPubkeysRef.current.has(msgPk)
      if (!isOwnAuthor || !canEditMessage(message)) {
        pushToast('warning', 'Cannot edit message', 'You can only edit your own messages.')
        return false
      }

      const nowSec = Math.floor(Date.now() / 1000)
      const targetEpoch = message.epoch ?? server.v2Epoch ?? server.v2State.epoch
      const epEntry = getEffectiveEpochHistory(server).find((e) => e.epoch === targetEpoch)
      const epSecret = epEntry?.secretB64 ?? server.v2EpochSecretB64
      if (!epSecret) return false

      try {
        const tmpl = await buildV2EditMessageTemplate({
          groupId: server.id,
          epoch: epEntry?.epoch ?? targetEpoch,
          epochSecretB64: epSecret,
          channelId: chanId,
          targetId: message.id,
          text: trimmed,
          nowSec,
        })
        const signed = await identityManager.signEvent(tmpl)
        const targetRelays = resolveGroupRelays(server.relays)
        await pool.publish(targetRelays, signed, 6500)
        rememberGroupWire(myPk, server.id, chanId, signed, 'mutation')

        updateServerChannelMessages(
          server.id,
          chanId,
          (prev) => {
            let changed = false
            const next = prev.map((m) => {
              if (m.id !== message.id) return m
              changed = true
              return {
                ...m,
                content: trimmed,
                isEmote: isEmoteContent(trimmed),
                mentions: extractMentions(trimmed),
                editedAt: nowSec,
                editedBy: myPk,
                editedByModerator: false,
              }
            })
            return changed ? next : null
          },
          { allowBackgroundPersist: true }
        )

        return true
      } catch (err) {
        pushToast('error', 'Failed to edit message', err instanceof Error ? err.message : 'Encryption error')
        return false
      }
    },
    [
      activeChannel,
      pool,
      canEditMessage,
      identityManager,
      ownPubkeys,
      getEffectiveEpochHistory,
      updateServerChannelMessages,
      pushToast,
    ]
  )

  const deleteMessage = useCallback(
    async (message: ServerMessage): Promise<boolean> => {
      if (!pool) return false
      const server = joinedServersRef.current.find((s) => s.id === message.serverId)
      const chanId = message.channelId || activeChannel?.id
      if (!server || !chanId) return false

      if (isV2Server(server)) {
        if (!canDeleteMessage(message)) {
          pushToast('warning', 'Cannot delete message', 'You do not have permission to delete this message.')
          return false
        }
        const myPk = identityManager.getMasterKeyMaterial().pubkey.toLowerCase()
        const nowSec = Math.floor(Date.now() / 1000)
        const targetEpoch = message.epoch ?? server.v2Epoch ?? server.v2State.epoch
        const epEntry = getEffectiveEpochHistory(server).find((e) => e.epoch === targetEpoch)
        const epSecret = epEntry?.secretB64 ?? server.v2EpochSecretB64
        if (!epSecret) return false

        try {
          const tmpl = await buildV2DeleteMessageTemplate({
            groupId: server.id,
            epoch: epEntry?.epoch ?? targetEpoch,
            epochSecretB64: epSecret,
            channelId: chanId,
            targetId: message.id,
            nowSec,
          })
          const signed = await identityManager.signEvent(tmpl)
          const targetRelays = resolveGroupRelays(server.relays)
          await pool.publish(targetRelays, signed, 6500)
          rememberGroupWire(myPk, server.id, chanId, signed, 'mutation')

          updateServerChannelMessages(
            server.id,
            chanId,
            (prev) => {
              const next = prev.filter((m) => m.id !== message.id)
              return next.length === prev.length ? null : next
            },
            { allowBackgroundPersist: true }
          )

          if (getMemberPermissions(server.v2State, myPk, nowSec).deleteMessages) {
            const msgPk = message.pubkey.toLowerCase()
            const isModDel = msgPk !== myPk && !ownPubkeysRef.current.has(msgPk)
            await publishV2StateUpdate(
              server.id,
              (prev, actorPk, ts) => ({
                nextState: {
                  ...prev,
                  deletedMessageIds: Array.from(new Set([...prev.deletedMessageIds, message.id])).slice(
                    -MAX_V2_DELETED_IDS
                  ),
                  auditLog: [
                    ...prev.auditLog,
                    {
                      id: generateShortIdV2(8),
                      at: ts,
                      actorPubkey: actorPk,
                      action: 'delete_message',
                      targetPubkey: isModDel ? message.pubkey.toLowerCase() : undefined,
                      detail: `Deleted message in #${chanId}`,
                    },
                  ],
                },
              }),
              { silent: true }
            )
          }
          return true
        } catch (err) {
          pushToast('error', 'Failed to delete message', err instanceof Error ? err.message : 'Encryption error')
          return false
        }
      }

      return false
    },
    [
      activeChannel,
      pool,
      canDeleteMessage,
      identityManager,
      getEffectiveEpochHistory,
      updateServerChannelMessages,
      publishV2StateUpdate,
      pushToast,
    ]
  )

  const clearChannelCache = useCallback(() => {
    if (!activeServer || !activeChannel) return
    const key = makeServerChanKey(activeServer.id, activeChannel.id)
    setServerMessagesState({ key, items: [] })
    clearServerChannelMessagesStorage(activeServer.id, activeChannel.id)
    void clearGroupRepairProfile(identityManager.getMasterKeyMaterial().pubkey, activeServer.id, activeChannel.id)
  }, [activeServer, activeChannel, identityManager])

  // Moderation & admin actions
  const mutateVirtualServer = useCallback(
    async (
      serverId: string,
      updater: (s: ServerSummary) => ServerSummary,
      successMsg: string
    ): Promise<boolean> => {
      const target = joinedServersRef.current.find((s) => s.id === serverId)
      if (!target || target.kind !== 'virtual') return false
      const updated = updater({ ...target, rev: target.rev + 1 })
      setJoinedServers((prev) => prev.map((s) => (s.id === serverId ? updated : s)))
      try {
        const ok = await publishVirtualManifest(updated)
        if (ok) pushToast('success', successMsg)
        return ok
      } catch (err) {
        pushToast('error', 'Failed to update group manifest', err instanceof Error ? err.message : 'Signing error')
        return false
      }
    },
    [publishVirtualManifest, pushToast]
  )

  const updateServerMetadata = useCallback(
    async (
      serverId: string,
      patch: {
        name?: string
        description?: string
        icon?: string
        picture?: string | null
        accentColor?: string
      }
    ): Promise<boolean> => {
      const target = joinedServersRef.current.find((s) => s.id === serverId)
      if (!target) return false

      const nextName = patch.name?.trim().slice(0, 48) || target.name
      const nextIcon =
        patch.icon !== undefined
          ? getGroupSpecifier(nextName, patch.icon)
          : getGroupSpecifier(nextName, target.icon)
      let nextPicture = target.picture
      if (patch.picture !== undefined) {
        if (patch.picture === null || patch.picture.trim() === '') {
          nextPicture = undefined
        } else if (hasUploadedGroupPicture(patch.picture)) {
          nextPicture = patch.picture.trim()
        } else {
          return false
        }
      }

      if (isV2Server(target)) {
        const masterPk = identityManager.getMasterKeyMaterial().pubkey.toLowerCase()
        if (!getMemberPermissions(target.v2State, masterPk).manageMetadata) {
          pushToast('warning', 'Permission required', 'Your role cannot edit group metadata.')
          return false
        }
        const res = await publishV2StateUpdate(
          serverId,
          (prev, actorPk, ts) => ({
            nextState: {
              ...prev,
              name: nextName,
              description:
                patch.description !== undefined
                  ? patch.description.trim().slice(0, 200)
                  : prev.description,
              icon: nextIcon,
              picture: nextPicture,
              accentColor: patch.accentColor || prev.accentColor,
              auditLog: [
                ...prev.auditLog,
                {
                  id: generateShortIdV2(8),
                  at: ts,
                  actorPubkey: actorPk,
                  action: 'update_meta',
                  detail: `Updated group details ("${nextName}")`,
                },
              ],
            },
          }),
          { successToast: 'Group details updated' }
        )
        return res.ok
      }

      if (target.kind === 'virtual') {
        const masterPk = identityManager.getMasterKeyMaterial().pubkey.toLowerCase()
        if (target.founderPubkey && target.founderPubkey.toLowerCase() !== masterPk) {
          pushToast('warning', 'Founder permission required', 'Only the group founder can update group metadata.')
          return false
        }
        return await mutateVirtualServer(
          serverId,
          (s) => ({
            ...s,
            name: nextName,
            description:
              patch.description !== undefined ? patch.description.trim().slice(0, 200) : s.description,
            icon: nextIcon,
            picture: nextPicture,
            accentColor: patch.accentColor || s.accentColor,
          }),
          'Group details updated'
        )
      }

      return false
    },
    [mutateVirtualServer, publishV2StateUpdate, identityManager, pushToast]
  )

  const uploadServerIcon = useCallback(
    async (
      serverId: string,
      blob: Blob
    ): Promise<{ ok: boolean; pictureUrl?: string; error?: string }> => {
      const target = joinedServersRef.current.find((s) => s.id === serverId)
      if (!target) {
        return { ok: false, error: 'Group not found.' }
      }

      const master = identityManager.getMasterKeyMaterial()
      const masterPk = master.pubkey.toLowerCase()
      if (isV2Server(target)) {
        if (!getMemberPermissions(target.v2State, masterPk).manageMetadata) {
          const error = 'Your role does not have permission to change the group icon.'
          pushToast('warning', 'Permission denied', error)
          return { ok: false, error }
        }
      } else if (target.kind === 'virtual') {
        if (!target.founderPubkey || target.founderPubkey.toLowerCase() !== masterPk) {
          const error = 'Only the group founder can change the group icon.'
          pushToast('warning', 'Permission denied', error)
          return { ok: false, error }
        }
      } else {
        const isAllowed =
          target.founderPubkey.toLowerCase() === masterPk ||
          target.moderators.some((m) => m.toLowerCase() === masterPk) ||
          Boolean(target.admins?.some((a) => a.pubkey.toLowerCase() === masterPk))
        if (!isAllowed) {
          const error = 'Only group admins or moderators can change the group icon.'
          pushToast('warning', 'Permission denied', error)
          return { ok: false, error }
        }
      }

      if (!blob || blob.size <= 0) {
        return { ok: false, error: 'Selected icon image is empty.' }
      }
      if (blob.size > 5 * 1024 * 1024) {
        return { ok: false, error: 'Group icon must be under 5 MiB.' }
      }

      try {
        const bytes = new Uint8Array(await blob.arrayBuffer())
        const mime = cleanMimeType(blob.type || 'image/webp')
        const servers = blossomServers.length > 0 ? blossomServers : [...DEFAULT_BLOSSOM_SERVERS]
        const uploaded = await uploadBlobToBlossom({
          bytes,
          mime: mime.startsWith('image/') ? mime : 'image/webp',
          servers,
          signAuthEvent: (tmpl) => identityManager.signEventWithMaterial(tmpl, master),
        })
        if (!hasUploadedGroupPicture(uploaded.url)) {
          return { ok: false, error: 'Blossom server returned an invalid icon URL.' }
        }
        const ok = await updateServerMetadata(serverId, { picture: uploaded.url })
        if (!ok) {
          return { ok: false, error: 'Uploaded icon but failed to update group metadata.' }
        }
        return { ok: true, pictureUrl: uploaded.url }
      } catch (err) {
        const error = err instanceof Error ? err.message : 'Failed to upload group icon.'
        pushToast('error', 'Group icon upload failed', error)
        return { ok: false, error }
      }
    },
    [blossomServers, identityManager, pushToast, updateServerMetadata]
  )

  const addChannel = useCallback(
    async (serverId: string, name: string, topic?: string): Promise<boolean> => {
      const slug = slugifyChannelName(name)
      const target = joinedServersRef.current.find((s) => s.id === serverId)
      if (!target || target.kind !== 'virtual') return false
      if (target.channels.some((c) => c.id === slug)) {
        pushToast('warning', `#${slug} already exists`)
        return false
      }
      if (isV2Server(target)) {
        const res = await publishV2StateUpdate(
          serverId,
          (prev, actorPk, ts) => ({
            nextState: {
              ...prev,
              channels: [
                ...prev.channels,
                { id: slug, name: slug, topic: topic?.trim().slice(0, 140) || undefined },
              ],
              auditLog: [
                ...prev.auditLog,
                {
                  id: generateShortIdV2(8),
                  at: ts,
                  actorPubkey: actorPk,
                  action: 'add_channel',
                  detail: `Created #${slug}`,
                },
              ],
            },
          }),
          { successToast: `Channel #${slug} created` }
        )
        return res.ok
      }
      return await mutateVirtualServer(
        serverId,
        (s) => ({
          ...s,
          channels: [...s.channels, { id: slug, name: slug, topic: topic?.trim() || undefined }],
        }),
        `Channel #${slug} created`
      )
    },
    [mutateVirtualServer, publishV2StateUpdate, pushToast]
  )

  const removeChannel = useCallback(
    async (serverId: string, channelId: string): Promise<boolean> => {
      const target = joinedServersRef.current.find((s) => s.id === serverId)
      if (!target || target.kind !== 'virtual') return false
      if (target.channels.length <= 1) {
        pushToast('warning', 'Cannot delete last channel', 'A group must keep at least one channel.')
        return false
      }
      const nextChannels = target.channels.filter((c) => c.id !== channelId)
      if (isV2Server(target)) {
        const res = await publishV2StateUpdate(
          serverId,
          (prev, actorPk, ts) => ({
            nextState: {
              ...prev,
              channels: prev.channels.filter((c) => c.id !== channelId),
              auditLog: [
                ...prev.auditLog,
                {
                  id: generateShortIdV2(8),
                  at: ts,
                  actorPubkey: actorPk,
                  action: 'remove_channel',
                  detail: `Removed #${channelId}`,
                },
              ],
            },
          }),
          { successToast: `Channel #${channelId} deleted` }
        )
        if (res.ok) {
          void clearGroupRepairProfile(identityManager.getMasterKeyMaterial().pubkey, serverId, channelId)
          clearServerChannelMessagesStorage(serverId, channelId)
          serverUnreadItemsRef.current.delete(makeServerChanKey(serverId, channelId))
          if (
            activeView.type === 'server' &&
            activeView.serverId === serverId &&
            activeView.channelId === channelId
          ) {
            setActiveView({ type: 'server', serverId, channelId: nextChannels[0].id })
          }
        }
        return res.ok
      }
      clearServerChannelMessagesStorage(serverId, channelId)
      serverUnreadItemsRef.current.delete(makeServerChanKey(serverId, channelId))
      if (activeView.type === 'server' && activeView.serverId === serverId && activeView.channelId === channelId) {
        setActiveView({ type: 'server', serverId, channelId: nextChannels[0].id })
      }
      return await mutateVirtualServer(
        serverId,
        (s) => ({
          ...s,
          channels: nextChannels,
          lastActiveChannelId: s.lastActiveChannelId === channelId ? nextChannels[0].id : s.lastActiveChannelId,
        }),
        `Channel #${channelId} deleted`
      )
    },
    [mutateVirtualServer, publishV2StateUpdate, activeView, setActiveView, pushToast, identityManager]
  )

  const createRole = useCallback(
    async (
      serverId: string,
      input: {
        name: string
        color: string
        rank: number
        permissions: Partial<GroupPermissionSet>
      }
    ): Promise<GroupRoleDefinition | null> => {
      const target = joinedServersRef.current.find((s) => s.id === serverId)
      if (!isV2Server(target)) return null
      const cleanName = input.name.trim().slice(0, 32)
      if (!cleanName) {
        pushToast('warning', 'Role name required')
        return null
      }
      const cleanRank = Math.max(1, Math.min(999, Math.trunc(input.rank)))
      const masterPk = identityManager.getMasterKeyMaterial().pubkey.toLowerCase()
      if (!canActorManageRole(target.v2State, masterPk, cleanRank)) {
        pushToast('warning', 'Rank too high', 'You can only create roles ranked strictly below your own.')
        return null
      }
      const newRole: GroupRoleDefinition = {
        id: `role-${generateShortIdV2(4)}`,
        name: cleanName,
        color: /^#[0-9a-f]{6}$/i.test(input.color.trim()) ? input.color.trim() : SERVER_ACCENT_SWATCHES[0],
        rank: cleanRank,
        isSystem: false,
        permissions: normalizePermissionSetV2(input.permissions),
      }
      const res = await publishV2StateUpdate(
        serverId,
        (prev, actorPk, ts) => ({
          nextState: {
            ...prev,
            roles: [...prev.roles, newRole],
            auditLog: [
              ...prev.auditLog,
              {
                id: generateShortIdV2(8),
                at: ts,
                actorPubkey: actorPk,
                action: 'create_role',
                detail: `Created role "${newRole.name}" (rank ${newRole.rank})`,
              },
            ],
          },
        }),
        { successToast: `Created role "${newRole.name}"` }
      )
      return res.ok ? newRole : null
    },
    [identityManager, publishV2StateUpdate, pushToast]
  )

  const updateRole = useCallback(
    async (
      serverId: string,
      roleId: string,
      patch: {
        name?: string
        color?: string
        rank?: number
        permissions?: Partial<GroupPermissionSet>
      }
    ): Promise<boolean> => {
      const target = joinedServersRef.current.find((s) => s.id === serverId)
      if (!isV2Server(target)) return false
      if (roleId === 'founder') {
        pushToast('warning', 'Founder role is immutable')
        return false
      }
      const existing = getRoleById(target.v2State, roleId)
      if (!existing) return false
      const nextRank =
        patch.rank !== undefined ? Math.max(0, Math.min(999, Math.trunc(patch.rank))) : existing.rank
      const masterPk = identityManager.getMasterKeyMaterial().pubkey.toLowerCase()
      if (
        !canActorManageRole(target.v2State, masterPk, existing.rank) ||
        !canActorManageRole(target.v2State, masterPk, nextRank)
      ) {
        pushToast('warning', 'Permission denied', 'Role rank must stay strictly below your own.')
        return false
      }
      const nextRole: GroupRoleDefinition = {
        ...existing,
        name: patch.name !== undefined ? patch.name.trim().slice(0, 32) || existing.name : existing.name,
        color:
          patch.color !== undefined && /^#[0-9a-f]{6}$/i.test(patch.color.trim())
            ? patch.color.trim()
            : existing.color,
        rank: nextRank,
        permissions:
          patch.permissions !== undefined
            ? normalizePermissionSetV2({ ...existing.permissions, ...patch.permissions })
            : existing.permissions,
      }
      const res = await publishV2StateUpdate(
        serverId,
        (prev, actorPk, ts) => ({
          nextState: {
            ...prev,
            roles: prev.roles.map((r) => (r.id === roleId ? nextRole : r)),
            auditLog: [
              ...prev.auditLog,
              {
                id: generateShortIdV2(8),
                at: ts,
                actorPubkey: actorPk,
                action: 'update_role',
                detail: `Updated role "${nextRole.name}" (rank ${nextRole.rank})`,
              },
            ],
          },
        }),
        { successToast: `Updated role "${nextRole.name}"` }
      )
      return res.ok
    },
    [identityManager, publishV2StateUpdate, pushToast]
  )

  const deleteRole = useCallback(
    async (serverId: string, roleId: string, fallbackRoleId = 'member'): Promise<boolean> => {
      const target = joinedServersRef.current.find((s) => s.id === serverId)
      if (!isV2Server(target)) return false
      const existing = getRoleById(target.v2State, roleId)
      if (!existing || existing.isSystem || roleId === 'founder') {
        pushToast('warning', 'Built-in roles cannot be deleted')
        return false
      }
      const fallback = getRoleById(target.v2State, fallbackRoleId)?.id ?? 'member'
      const res = await publishV2StateUpdate(
        serverId,
        (prev, actorPk, ts) => ({
          nextState: {
            ...prev,
            roles: prev.roles.filter((r) => r.id !== roleId),
            members: prev.members.map((m) => (m.roleId === roleId ? { ...m, roleId: fallback } : m)),
            invites: prev.invites.map((i) => (i.roleId === roleId ? { ...i, roleId: fallback } : i)),
            auditLog: [
              ...prev.auditLog,
              {
                id: generateShortIdV2(8),
                at: ts,
                actorPubkey: actorPk,
                action: 'delete_role',
                detail: `Deleted role "${existing.name}"`,
              },
            ],
          },
        }),
        { successToast: `Deleted role "${existing.name}"` }
      )
      return res.ok
    },
    [publishV2StateUpdate, pushToast]
  )

  const assignMemberRole = useCallback(
    async (serverId: string, pubkey: string, roleId: string): Promise<boolean> => {
      const target = joinedServersRef.current.find((s) => s.id === serverId)
      if (!isV2Server(target)) return false
      const pk = pubkey.trim().toLowerCase()
      const member = target.v2State.members.find((m) => m.pubkey.toLowerCase() === pk)
      const nextRole = getRoleById(target.v2State, roleId)
      if (!member || !nextRole) return false
      const prevRole = getRoleById(target.v2State, member.roleId)
      const isDowngrade = Boolean(prevRole && nextRole.rank < prevRole.rank)
      const shouldRotate = isDowngrade && target.v2State.rotationPolicy.autoRotateOnRoleDowngrade
      const res = await publishV2StateUpdate(
        serverId,
        (prev, actorPk, ts) => ({
          rotate: shouldRotate,
          nextState: {
            ...prev,
            members: prev.members.map((m) =>
              m.pubkey.toLowerCase() === pk ? { ...m, roleId: nextRole.id } : m
            ),
            auditLog: [
              ...prev.auditLog,
              {
                id: generateShortIdV2(8),
                at: ts,
                actorPubkey: actorPk,
                action: 'assign_role',
                targetPubkey: pk,
                detail: `Assigned role "${nextRole.name}"${shouldRotate ? ' (rotated epoch key)' : ''}`,
              },
            ],
          },
        }),
        { successToast: `Assigned "${nextRole.name}" role` }
      )
      return res.ok
    },
    [publishV2StateUpdate]
  )

  const addMemberDirect = useCallback(
    async (serverId: string, pubkeyOrNpub: string, roleId = 'member'): Promise<boolean> => {
      const pk = decodePubkeyInput(pubkeyOrNpub)
      if (!pk) {
        pushToast('warning', 'Invalid pubkey', 'Expected npub1… or 64-character hex pubkey.')
        return false
      }
      const target = joinedServersRef.current.find((s) => s.id === serverId)
      if (!isV2Server(target)) return false
      if (target.v2State.bannedPubkeys.some((b) => b.toLowerCase() === pk)) {
        pushToast('warning', 'Member is banned', 'Unban this pubkey first before adding them.')
        return false
      }
      if (target.v2State.members.some((m) => m.pubkey.toLowerCase() === pk)) {
        pushToast('info', 'Already a member')
        return true
      }
      const assignedRole = getRoleById(target.v2State, roleId) ?? getRoleById(target.v2State, 'member')
      if (!assignedRole) return false
      const nickHint = presenceTracker.getNickname(pk) || undefined
      const res = await publishV2StateUpdate(
        serverId,
        (prev, actorPk, ts) => ({
          nextState: {
            ...prev,
            members: [
              ...prev.members,
              {
                pubkey: pk,
                roleId: assignedRole.id,
                joinedAt: ts,
                joinedEpoch: prev.epoch,
                addedBy: actorPk,
                ...(nickHint ? { nicknameHint: nickHint } : {}),
              },
            ],
            auditLog: [
              ...prev.auditLog,
              {
                id: generateShortIdV2(8),
                at: ts,
                actorPubkey: actorPk,
                action: 'add_member',
                targetPubkey: pk,
                detail: `Added member as "${assignedRole.name}"`,
              },
            ],
          },
        }),
        { successToast: `Added #${pk.slice(-4)} to group` }
      )
      return res.ok
    },
    [presenceTracker, publishV2StateUpdate, pushToast]
  )

  const kickMember = useCallback(
    async (serverId: string, pubkey: string, reason = ''): Promise<boolean> => {
      const pk = decodePubkeyInput(pubkey) ?? pubkey.trim().toLowerCase()
      if (!pk) return false
      const target = joinedServersRef.current.find((s) => s.id === serverId)
      if (!target) return false

      if (isV2Server(target)) {
        const myPk = identityManager.getMasterKeyMaterial().pubkey.toLowerCase()
        if (!canActorManageTarget(target.v2State, myPk, pk)) {
          pushToast('warning', 'Permission denied', 'You can only kick members ranked strictly below you.')
          return false
        }
        const res = await publishV2StateUpdate(
          serverId,
          (prev, actorPk, ts) => ({
            rotate: true,
            nextState: {
              ...prev,
              members: prev.members.filter((m) => m.pubkey.toLowerCase() !== pk),
              auditLog: [
                ...prev.auditLog,
                {
                  id: generateShortIdV2(8),
                  at: ts,
                  actorPubkey: actorPk,
                  action: 'kick',
                  targetPubkey: pk,
                  detail: reason.trim()
                    ? `Kicked (${reason.trim().slice(0, 100)}) & rotated epoch key`
                    : 'Kicked member & rotated epoch key',
                },
              ],
            },
          }),
          { successToast: `Kicked #${pk.slice(-4)} and rotated group key` }
        )
        return res.ok
      }

      if (target.kind === 'virtual' && target.protocolVersion !== 2) {
        const myPk = identityManager.getMasterKeyMaterial().pubkey.toLowerCase()
        const activePk = identityManager.getKeyMaterialForGeohash(activeGeohash).pubkey.toLowerCase()
        const rawFounderPk = (target.founderPubkey ?? '').trim().toLowerCase()
        const isFounder =
          !rawFounderPk ||
          rawFounderPk === myPk ||
          rawFounderPk === activePk ||
          ownPubkeys.has(rawFounderPk) ||
          ownPubkeysRef.current.has(rawFounderPk)
        if (!isFounder) {
          pushToast('warning', 'Permission denied', 'Only the group founder can kick members in legacy groups.')
          return false
        }
        if (pk === myPk || pk === rawFounderPk || ownPubkeys.has(pk) || ownPubkeysRef.current.has(pk)) {
          pushToast('warning', 'Cannot kick founder', 'You cannot kick yourself from the group.')
          return false
        }
        const updated: ServerSummary = {
          ...target,
          rev: target.rev + 1,
          moderators: target.moderators.filter((m) => m.toLowerCase() !== pk),
          ...(target.members
            ? { members: target.members.filter((m) => m.toLowerCase() !== pk) }
            : {}),
        }
        const nextListImmediate = joinedServersRef.current.map((s) =>
          s.id === serverId ? updated : s
        )
        joinedServersRef.current = nextListImmediate
        saveJoinedServers(nextListImmediate)
        setJoinedServers((prev) => {
          const nextList = prev.map((s) => (s.id === serverId ? updated : s))
          joinedServersRef.current = nextList
          saveJoinedServers(nextList)
          return nextList
        })
        try {
          const ok = await publishVirtualManifest(updated)
          emitGroupMembershipNotice({
            server: updated,
            kind: 'kick',
            action: 'kick',
            targetPubkey: pk,
            actorPubkey: myPk,
            reason,
            allowToast: false,
          })
          if (ok) {
            pushToast('success', `Kicked #${pk.slice(-4)}`)
          } else {
            pushToast(
              'warning',
              `Kicked #${pk.slice(-4)}`,
              'Saved locally; manifest will sync when relays reconnect.'
            )
          }
          return true
        } catch (err) {
          pushToast(
            'error',
            'Failed to update group manifest',
            err instanceof Error ? err.message : 'Signing error'
          )
          return false
        }
      }

      return false
    },
    [
      identityManager,
      activeGeohash,
      ownPubkeys,
      publishV2StateUpdate,
      publishVirtualManifest,
      emitGroupMembershipNotice,
      pushToast,
    ]
  )

  const muteMember = useCallback(
    async (serverId: string, pubkey: string, durationSec?: number | null): Promise<boolean> => {
      const pk = pubkey.trim().toLowerCase()
      const target = joinedServersRef.current.find((s) => s.id === serverId)
      if (!isV2Server(target)) return false
      const myPk = identityManager.getMasterKeyMaterial().pubkey.toLowerCase()
      if (!canActorManageTarget(target.v2State, myPk, pk)) {
        pushToast('warning', 'Permission denied', 'You can only mute members ranked strictly below you.')
        return false
      }
      const hasDuration = typeof durationSec === 'number' && Number.isFinite(durationSec) && durationSec > 0
      const res = await publishV2StateUpdate(
        serverId,
        (prev, actorPk, ts) => ({
          nextState: {
            ...prev,
            members: prev.members.map((m) => {
              if (m.pubkey.toLowerCase() !== pk) return m
              return hasDuration
                ? { ...m, mutedUntil: ts + Math.trunc(durationSec) }
                : { ...m, roleId: 'muted', mutedUntil: null }
            }),
            auditLog: [
              ...prev.auditLog,
              {
                id: generateShortIdV2(8),
                at: ts,
                actorPubkey: actorPk,
                action: 'mute',
                targetPubkey: pk,
                detail: hasDuration
                  ? `Muted for ${Math.max(1, Math.round(durationSec / 60))}m`
                  : 'Muted indefinitely',
              },
            ],
          },
        }),
        { successToast: `Muted #${pk.slice(-4)}` }
      )
      return res.ok
    },
    [identityManager, publishV2StateUpdate, pushToast]
  )

  const unmuteMember = useCallback(
    async (serverId: string, pubkey: string): Promise<boolean> => {
      const pk = pubkey.trim().toLowerCase()
      const target = joinedServersRef.current.find((s) => s.id === serverId)
      if (!isV2Server(target)) return false
      const res = await publishV2StateUpdate(
        serverId,
        (prev, actorPk, ts) => ({
          nextState: {
            ...prev,
            members: prev.members.map((m) => {
              if (m.pubkey.toLowerCase() !== pk) return m
              return {
                ...m,
                roleId: m.roleId === 'muted' ? 'member' : m.roleId,
                mutedUntil: null,
              }
            }),
            auditLog: [
              ...prev.auditLog,
              {
                id: generateShortIdV2(8),
                at: ts,
                actorPubkey: actorPk,
                action: 'unmute',
                targetPubkey: pk,
                detail: 'Unmuted member',
              },
            ],
          },
        }),
        { successToast: `Unmuted #${pk.slice(-4)}` }
      )
      return res.ok
    },
    [publishV2StateUpdate]
  )

  const createGroupInvite = useCallback(
    async (
      serverId: string,
      opts?: {
        label?: string
        roleId?: string
        expiresInSec?: number | null
        maxUses?: number | null
      }
    ): Promise<{ record: GroupInviteRecord; code: string; url: string } | null> => {
      const target = joinedServersRef.current.find((s) => s.id === serverId)
      if (!isV2Server(target)) return null
      const masterPk = identityManager.getMasterKeyMaterial().pubkey.toLowerCase()
      const nowSec = Math.floor(Date.now() / 1000)
      const roleId = opts?.roleId && getRoleById(target.v2State, opts.roleId) ? opts.roleId : 'member'
      const record: GroupInviteRecord = {
        id: generateShortIdV2(8),
        label: opts?.label?.trim().slice(0, 48) || undefined,
        roleId,
        createdBy: masterPk,
        createdAt: nowSec,
        expiresAt:
          typeof opts?.expiresInSec === 'number' && opts.expiresInSec > 0
            ? nowSec + Math.trunc(opts.expiresInSec)
            : null,
        maxUses:
          typeof opts?.maxUses === 'number' && Number.isInteger(opts.maxUses) && opts.maxUses > 0
            ? opts.maxUses
            : null,
        usedBy: [],
        revokedAt: null,
        secretB64: generateInviteSecretV2().secretB64,
      }
      const res = await publishV2StateUpdate(
        serverId,
        (prev, actorPk, ts) => ({
          nextState: {
            ...prev,
            invites: [...prev.invites, record],
            auditLog: [
              ...prev.auditLog,
              {
                id: generateShortIdV2(8),
                at: ts,
                actorPubkey: actorPk,
                action: 'create_invite',
                detail: record.label ? `Created invite "${record.label}"` : `Created invite ${record.id}`,
              },
            ],
          },
        }),
        { silent: true }
      )
      if (!res.ok) return null
      if (res.publishedToRelay && res.state) {
        v2ReseededRef.current.add(`${target.id}:${res.state.epoch}:${res.state.rev}`)
      } else if (!res.publishedToRelay) {
        pushToast(
          'warning',
          'Invite saved locally',
          'No connected relay accepted the update yet; invite links may not work until relays reconnect.'
        )
      }
      const link = encodeV2InviteLink(
        target.id,
        target.founderPubkey,
        resolveGroupRelays(target.relays),
        record,
        target.name
      )
      return { record, ...link }
    },
    [identityManager, publishV2StateUpdate, pushToast]
  )

  const revokeGroupInvite = useCallback(
    async (serverId: string, inviteId: string): Promise<boolean> => {
      const target = joinedServersRef.current.find((s) => s.id === serverId)
      if (!isV2Server(target)) return false
      const inv = target.v2State.invites.find((i) => i.id === inviteId)
      if (!inv || inv.revokedAt) return false
      const res = await publishV2StateUpdate(
        serverId,
        (prev, actorPk, ts) => ({
          rotate: true,
          nextState: {
            ...prev,
            invites: prev.invites.map((i) =>
              i.id === inviteId ? { ...i, revokedAt: ts, secretB64: undefined } : i
            ),
            auditLog: [
              ...prev.auditLog,
              {
                id: generateShortIdV2(8),
                at: ts,
                actorPubkey: actorPk,
                action: 'revoke_invite',
                detail: inv.label
                  ? `Revoked invite "${inv.label}" & rotated epoch key`
                  : `Revoked invite ${inviteId} & rotated epoch key`,
              },
            ],
          },
        }),
        { successToast: 'Invite revoked & group key rotated' }
      )
      return res.ok
    },
    [publishV2StateUpdate]
  )

  const rotateGroupKey = useCallback(
    async (serverId: string, reason?: string): Promise<boolean> => {
      const target = joinedServersRef.current.find((s) => s.id === serverId)
      if (!isV2Server(target)) return false
      const res = await publishV2StateUpdate(
        serverId,
        (prev, actorPk, ts) => ({
          rotate: true,
          nextState: {
            ...prev,
            auditLog: [
              ...prev.auditLog,
              {
                id: generateShortIdV2(8),
                at: ts,
                actorPubkey: actorPk,
                action: 'rotate_key',
                detail: reason?.trim().slice(0, 120) || `Rotated group key to Epoch #${prev.epoch + 1}`,
              },
            ],
          },
        }),
        { successToast: `Rotated group key to Epoch #${target.v2State.epoch + 1}` }
      )
      return res.ok
    },
    [publishV2StateUpdate]
  )

  const updateRotationPolicy = useCallback(
    async (serverId: string, patch: Partial<GroupRotationPolicy>): Promise<boolean> => {
      const target = joinedServersRef.current.find((s) => s.id === serverId)
      if (!isV2Server(target)) return false
      const res = await publishV2StateUpdate(
        serverId,
        (prev, actorPk, ts) => {
          const nextPolicy: GroupRotationPolicy = {
            maxAgeDays:
              patch.maxAgeDays !== undefined && Number.isFinite(patch.maxAgeDays)
                ? Math.max(0, Math.min(365, Math.trunc(patch.maxAgeDays)))
                : prev.rotationPolicy.maxAgeDays,
            maxMessages:
              patch.maxMessages !== undefined && Number.isFinite(patch.maxMessages)
                ? Math.max(0, Math.min(100_000, Math.trunc(patch.maxMessages)))
                : prev.rotationPolicy.maxMessages,
            autoRotateOnKick:
              patch.autoRotateOnKick !== undefined
                ? Boolean(patch.autoRotateOnKick)
                : prev.rotationPolicy.autoRotateOnKick,
            autoRotateOnInviteRevoke:
              patch.autoRotateOnInviteRevoke !== undefined
                ? Boolean(patch.autoRotateOnInviteRevoke)
                : prev.rotationPolicy.autoRotateOnInviteRevoke,
            autoRotateOnRoleDowngrade:
              patch.autoRotateOnRoleDowngrade !== undefined
                ? Boolean(patch.autoRotateOnRoleDowngrade)
                : prev.rotationPolicy.autoRotateOnRoleDowngrade,
          }
          return {
            nextState: {
              ...prev,
              rotationPolicy: nextPolicy,
              auditLog: [
                ...prev.auditLog,
                {
                  id: generateShortIdV2(8),
                  at: ts,
                  actorPubkey: actorPk,
                  action: 'update_policy',
                  detail: `Updated rotation policy (${nextPolicy.maxAgeDays}d / ${nextPolicy.maxMessages} msgs)`,
                },
              ],
            },
          }
        },
        { successToast: 'Key rotation policy updated' }
      )
      return res.ok
    },
    [publishV2StateUpdate]
  )

  const upgradeVirtualServerToV2 = useCallback(
    async (serverId: string): Promise<boolean> => {
      if (!pool) return false
      const target = joinedServersRef.current.find((s) => s.id === serverId)
      if (!target || target.kind !== 'virtual' || target.protocolVersion === 2) return false
      const master = identityManager.getMasterKeyMaterial()
      const masterPk = master.pubkey.toLowerCase()
      const activePk = identityManager.getKeyMaterialForGeohash(activeGeohash).pubkey.toLowerCase()
      const rawFounderPk = (target.founderPubkey ?? '').trim().toLowerCase()
      const isFounder =
        !rawFounderPk ||
        rawFounderPk === masterPk ||
        rawFounderPk === activePk ||
        ownPubkeys.has(rawFounderPk) ||
        ownPubkeysRef.current.has(rawFounderPk)
      if (!isFounder) {
        pushToast('warning', 'Founder required', 'Only the group founder can upgrade to E2EE Protocol v2.')
        return false
      }

      const knownPubkeys = new Set<string>([...(target.members ?? []), ...target.moderators])
      if (membersRef.current.serverId === target.id) {
        for (const m of membersRef.current.members) {
          if (!m.isBanned) knownPubkeys.add(m.pubkey.toLowerCase())
        }
      }
      for (const ch of target.channels) {
        for (const msg of loadServerChannelMessages(target.id, ch.id)) {
          if (!msg.isSystem && !msg.isBlockedPlaceholder) {
            knownPubkeys.add(msg.pubkey.toLowerCase())
          }
        }
      }
      // Avoid duplicating founder under a retired own key after canonicalizing founderPubkey to masterPk
      for (const pk of Array.from(knownPubkeys)) {
        const lower = pk.toLowerCase()
        if (lower !== masterPk && (ownPubkeys.has(lower) || ownPubkeysRef.current.has(lower))) {
          knownPubkeys.delete(pk)
        }
      }

      try {
        const nowSec = Math.floor(Date.now() / 1000)
        const canonicalTarget: ServerSummary = {
          ...target,
          founderPubkey: masterPk,
        }
        const { state: baseUpgraded, epochSecretB64, epochSecretBytes } = buildUpgradedV2StateFromLegacy(
          canonicalTarget,
          Array.from(knownPubkeys),
          nowSec
        )
        const defaultInvite: GroupInviteRecord = {
          id: generateShortIdV2(8),
          label: 'Default invite',
          roleId: 'member',
          createdBy: masterPk,
          createdAt: nowSec,
          expiresAt: null,
          maxUses: null,
          usedBy: [],
          revokedAt: null,
          secretB64: generateInviteSecretV2().secretB64,
        }
        const upgradedState: SecureGroupStateV2 = {
          ...baseUpgraded,
          invites: [defaultInvite],
        }

        const uploadServers = blossomServers.length > 0 ? blossomServers : [...DEFAULT_BLOSSOM_SERVERS]
        const pkg = await buildV2EpochBundlePackage({
          state: upgradedState,
          epochSecretBytes,
          authorPubkey: masterPk,
          blossomServers: uploadServers,
          signBlossomAuth: (tmpl) => identityManager.signEventWithMaterial(tmpl, master),
          nowSec,
        })
        const targetRelays = resolveGroupRelays(upgradedState.relays)
        const signedShards: NostrEvent[] = []
        for (const shardTmpl of pkg.shardTemplates) {
          signedShards.push(await identityManager.signEventWithMaterial(shardTmpl, master))
        }
        const signedEpoch = await identityManager.signEventWithMaterial(pkg.epochTemplate, master)

        let publishedToRelay = false
        try {
          await pool.waitForChatRelay(targetRelays, { forceWake: true, timeoutMs: 4500 })
          for (const signedShard of signedShards) {
            await pool.publish(targetRelays, signedShard, 6500)
          }
          const pubRes = await pool.publish(targetRelays, signedEpoch, 6500)
          publishedToRelay = pubRes.acceptedRelays.length > 0
        } catch {
          publishedToRelay = false
        }
        if (publishedToRelay) {
          v2ReseededRef.current.add(`${target.id}:1:${upgradedState.rev}`)
        }

        const upgradedSummary = summaryFromV2State(canonicalTarget, upgradedState, signedEpoch.id, masterPk)
        v2CanonicalMetaRef.current.set(target.id, {
          eventId: signedEpoch.id,
          createdAt: signedEpoch.created_at,
          authorPubkey: masterPk,
          epoch: 1,
          rev: upgradedState.rev,
        })
        v2LastIssuedSecRef.current.set(target.id, signedEpoch.created_at)
        recordExtraEpochSecret(target.id, {
          epoch: 1,
          secretB64: epochSecretB64,
          startedAt: nowSec,
        })

        const nextListImmediate = joinedServersRef.current.map((s) =>
          s.id === target.id ? upgradedSummary : s
        )
        joinedServersRef.current = nextListImmediate
        saveJoinedServers(nextListImmediate)
        setJoinedServers((prev) => {
          const nextList = prev.map((s) => (s.id === target.id ? upgradedSummary : s))
          joinedServersRef.current = nextList
          saveJoinedServers(nextList)
          return nextList
        })
        syncActiveChannelMessagesWithV2State(target.id, upgradedState)
        if (publishedToRelay) {
          pushToast(
            'success',
            `Upgraded "${target.name}" to E2EE v2`,
            `Epoch #1 active with ${upgradedState.members.length} enrolled members. Share a fresh ag2 invite link for new members.`
          )
        } else {
          pushToast(
            'warning',
            `Upgraded "${target.name}" to E2EE v2`,
            'Upgraded locally; Epoch #1 will sync when relays reconnect'
          )
        }
        return true
      } catch (err) {
        pushToast('error', 'Upgrade to v2 failed', err instanceof Error ? err.message : 'Encryption error')
        return false
      }
    },
    [
      pool,
      identityManager,
      activeGeohash,
      ownPubkeys,
      blossomServers,
      recordExtraEpochSecret,
      syncActiveChannelMessagesWithV2State,
      pushToast,
    ]
  )

  const addModerator = useCallback(
    async (serverId: string, pubkeyOrNpub: string): Promise<boolean> => {
      const pk = decodePubkeyInput(pubkeyOrNpub)
      if (!pk) {
        pushToast('warning', 'Invalid pubkey', 'Expected npub1… or 64-character hex pubkey.')
        return false
      }
      const target = joinedServersRef.current.find((s) => s.id === serverId)
      if (!target) return false

      if (isV2Server(target)) {
        const isAlreadyMember = target.v2State.members.some((m) => m.pubkey.toLowerCase() === pk)
        return isAlreadyMember
          ? await assignMemberRole(serverId, pk, 'moderator')
          : await addMemberDirect(serverId, pk, 'moderator')
      }

      if (target.kind === 'virtual') {
        return await mutateVirtualServer(
          serverId,
          (s) => ({
            ...s,
            moderators: Array.from(new Set([...s.moderators, pk])),
          }),
          `Added moderator #${pk.slice(-6)}`
        )
      }

      return false
    },
    [mutateVirtualServer, assignMemberRole, addMemberDirect, pushToast]
  )

  const removeModerator = useCallback(
    async (serverId: string, pubkey: string): Promise<boolean> => {
      const pk = pubkey.toLowerCase()
      const target = joinedServersRef.current.find((s) => s.id === serverId)
      if (!target) return false

      if (isV2Server(target)) {
        return await assignMemberRole(serverId, pk, 'member')
      }

      if (target.kind === 'virtual') {
        return await mutateVirtualServer(
          serverId,
          (s) => ({
            ...s,
            moderators: s.moderators.filter((m) => m !== pk),
          }),
          `Removed moderator #${pk.slice(-6)}`
        )
      }

      return false
    },
    [mutateVirtualServer, assignMemberRole]
  )

  const banMember = useCallback(
    async (serverId: string, pubkeyOrNpub: string, reason = ''): Promise<boolean> => {
      const pk = decodePubkeyInput(pubkeyOrNpub)
      if (!pk) {
        pushToast('warning', 'Invalid pubkey', 'Expected npub1… or 64-character hex pubkey.')
        return false
      }
      const target = joinedServersRef.current.find((s) => s.id === serverId)
      if (!target) return false

      if (isV2Server(target)) {
        const res = await publishV2StateUpdate(
          serverId,
          (prev, actorPk, ts) => {
            const cleanReason = reason.trim().slice(0, 160)
            const nextReasons = { ...(prev.banReasons ?? {}) }
            if (cleanReason) nextReasons[pk] = cleanReason
            return {
              rotate: true,
              nextState: {
                ...prev,
                members: prev.members.filter((m) => m.pubkey.toLowerCase() !== pk),
                bannedPubkeys: Array.from(new Set([...prev.bannedPubkeys, pk])),
                banReasons: Object.keys(nextReasons).length > 0 ? nextReasons : undefined,
                auditLog: [
                  ...prev.auditLog,
                  {
                    id: generateShortIdV2(8),
                    at: ts,
                    actorPubkey: actorPk,
                    action: 'ban',
                    targetPubkey: pk,
                    detail: cleanReason
                      ? `Banned (${cleanReason}) & rotated epoch key`
                      : 'Banned & rotated epoch key',
                  },
                ],
              },
            }
          },
          { successToast: `Banned #${pk.slice(-4)} and rotated group key` }
        )
        if (res.ok) {
          setServerMessagesState((curr) => {
            if (!curr.key.startsWith(`${serverId}:`)) return curr
            const filtered = curr.items.filter((m) => m.isSystem || m.pubkey.toLowerCase() !== pk)
            if (filtered.length === curr.items.length) return curr
            const chanId = curr.key.slice(serverId.length + 1)
            if (chanId) saveServerChannelMessages(serverId, chanId, filtered)
            return { key: curr.key, items: filtered }
          })
          recomputeServerUnreads()
        }
        return res.ok
      }

      if (target.kind === 'virtual') {
        setServerMessagesState((curr) => {
          if (!curr.key.startsWith(`${serverId}:`)) return curr
          const filtered = curr.items.filter((m) => m.isSystem || m.pubkey.toLowerCase() !== pk)
          if (filtered.length === curr.items.length) return curr
          const chanId = curr.key.slice(serverId.length + 1)
          if (chanId) saveServerChannelMessages(serverId, chanId, filtered)
          return { key: curr.key, items: filtered }
        })
        const ok = await mutateVirtualServer(
          serverId,
          (s) => ({
            ...s,
            moderators: s.moderators.filter((m) => m !== pk),
            bannedPubkeys: Array.from(new Set([...s.bannedPubkeys, pk])),
          }),
          `Banned #${pk.slice(-6)} from group`
        )
        if (ok) {
          emitGroupMembershipNotice({
            server: target,
            kind: 'ban',
            action: 'ban',
            targetPubkey: pk,
            actorPubkey: identityManager.getMasterKeyMaterial().pubkey.toLowerCase(),
            reason,
            allowToast: false,
          })
        }
        recomputeServerUnreads()
        return ok
      }

      return false
    },
    [
      identityManager,
      mutateVirtualServer,
      publishV2StateUpdate,
      emitGroupMembershipNotice,
      recomputeServerUnreads,
      pushToast,
    ]
  )

  const unbanMember = useCallback(
    async (serverId: string, pubkey: string): Promise<boolean> => {
      const pk = pubkey.toLowerCase()
      const target = joinedServersRef.current.find((s) => s.id === serverId)
      if (!target) return false

      if (isV2Server(target)) {
        const res = await publishV2StateUpdate(
          serverId,
          (prev, actorPk, ts) => {
            const nextReasons = { ...(prev.banReasons ?? {}) }
            delete nextReasons[pk]
            return {
              nextState: {
                ...prev,
                bannedPubkeys: prev.bannedPubkeys.filter((b) => b.toLowerCase() !== pk),
                banReasons: Object.keys(nextReasons).length > 0 ? nextReasons : undefined,
                auditLog: [
                  ...prev.auditLog,
                  {
                    id: generateShortIdV2(8),
                    at: ts,
                    actorPubkey: actorPk,
                    action: 'unban',
                    targetPubkey: pk,
                    detail: 'Unbanned pubkey',
                  },
                ],
              },
            }
          },
          { successToast: `Unbanned #${pk.slice(-4)}` }
        )
        return res.ok
      }

      if (target.kind === 'virtual') {
        return await mutateVirtualServer(
          serverId,
          (s) => ({
            ...s,
            bannedPubkeys: s.bannedPubkeys.filter((b) => b !== pk),
          }),
          `Unbanned #${pk.slice(-6)}`
        )
      }

      return false
    },
    [mutateVirtualServer, publishV2StateUpdate]
  )

  const reorderJoinedServers = useCallback((fromIndex: number, toIndex: number) => {
    setJoinedServers((prev) => {
      if (
        !Number.isInteger(fromIndex) ||
        !Number.isInteger(toIndex) ||
        fromIndex < 0 ||
        toIndex < 0 ||
        fromIndex >= prev.length ||
        toIndex >= prev.length ||
        fromIndex === toIndex
      ) {
        return prev
      }
      const next = [...prev]
      const [moved] = next.splice(fromIndex, 1)
      next.splice(toIndex, 0, moved)
      joinedServersRef.current = next
      saveJoinedServers(next)
      return next
    })
  }, [])

  const applySyncedJoinedServers = useCallback(
    (incomingServers: ServerSummary[]) => {
      const supportedIncoming = incomingServers.filter(isSupportedEncryptedGroup)
      const prevMap = new Map<string, ServerSummary>()
      for (const s of joinedServersRef.current) {
        if (isSupportedEncryptedGroup(s)) {
          prevMap.set(s.id, s)
        }
      }
      const nextIds = new Set(supportedIncoming.map((s) => s.id))

      // Clean up cached messages & unread items for servers left on another device
      for (const prevServer of joinedServersRef.current) {
        if (!nextIds.has(prevServer.id)) {
          void clearGroupRepairProfile(identityManager.getMasterKeyMaterial().pubkey, prevServer.id)
          for (const ch of prevServer.channels) {
            clearServerChannelMessagesStorage(prevServer.id, ch.id)
            serverUnreadItemsRef.current.delete(makeServerChanKey(prevServer.id, ch.id))
          }
        }
      }

      const merged = supportedIncoming.map((incoming) => {
        const existing = prevMap.get(incoming.id)
        if (!existing) {
          return {
            ...incoming,
            unreadCount: 0,
            mentionCount: 0,
          }
        }
        const resolved = mergeSyncedServerSummaries(existing, incoming, 0, 1)
        const existingChanMap = new Map(existing.channels.map((c) => [c.id, c]))
        const channels = resolved.channels.map((ch) => {
          const prevCh = existingChanMap.get(ch.id)
          return {
            ...ch,
            unreadCount: prevCh?.unreadCount ?? 0,
            mentionCount: prevCh?.mentionCount ?? 0,
          }
        })
        const lastActive = channels.some((c) => c.id === existing.lastActiveChannelId)
          ? existing.lastActiveChannelId
          : channels[0]?.id ?? resolved.lastActiveChannelId
        return {
          ...resolved,
          channels,
          lastActiveChannelId: lastActive,
          unreadCount: existing.unreadCount,
          mentionCount: existing.mentionCount,
        }
      })

      for (const srv of merged) {
        if (isV2Server(srv)) {
          for (const ep of srv.v2State.epochHistory) {
            recordExtraEpochSecret(srv.id, ep)
          }
          const prevMeta = v2CanonicalMetaRef.current.get(srv.id)
          const syncedMeta: EpochCandidateMeta = {
            eventId: srv.v2ActiveEpochEventId ?? '',
            createdAt: srv.v2State.updatedAt,
            authorPubkey: srv.v2State.updatedBy,
            epoch: srv.v2State.epoch,
            rev: srv.v2State.rev,
          }
          if (!prevMeta || compareEpochCandidates(syncedMeta, prevMeta, srv.v2State) < 0) {
            v2CanonicalMetaRef.current.set(srv.id, syncedMeta)
          }
          const prevIssued = v2LastIssuedSecRef.current.get(srv.id) ?? 0
          if (srv.v2State.updatedAt > prevIssued) {
            v2LastIssuedSecRef.current.set(srv.id, srv.v2State.updatedAt)
          }
          syncActiveChannelMessagesWithV2State(srv.id, srv.v2State)
        }
      }

      joinedServersRef.current = merged
      setJoinedServers(merged)
      saveJoinedServers(merged)

      if (
        activeViewRef.current.type === 'server' &&
        !nextIds.has(activeViewRef.current.serverId)
      ) {
        setActiveView({ type: 'dm', peerPubkey: '' })
      }
    },
    [setActiveView, identityManager, recordExtraEpochSecret, syncActiveChannelMessagesWithV2State]
  )

  const mergeSyncedServerMessages = useCallback(
    (serverId: string, channelId: string, incoming: ServerMessage[]): number => {
      if (!serverId || !channelId || incoming.length === 0) return 0
      const targetServer = joinedServersRef.current.find((s) => s.id === serverId)
      if (!targetServer?.channels.some(c => c.id === channelId)) return 0
      const bannedSet = new Set(targetServer.bannedPubkeys.map((p) => p.toLowerCase()))

      const validIncoming: ServerMessage[] = []
      for (const raw of incoming) {
        if (
          !raw ||
          raw.isSystem || raw.isBlockedPlaceholder || raw.decryptFailed ||
          typeof raw.id !== 'string' ||
          !raw.id ||
          raw.serverId !== serverId ||
          raw.channelId !== channelId ||
          typeof raw.pubkey !== 'string' || typeof raw.content !== 'string' ||
          targetServer.v2State?.deletedMessageIds.includes(raw.id) ||
          !Number.isSafeInteger(raw.createdAt)
        ) {
          continue
        }
        if (isStuckMediaPlaceholder(raw) || isEphemeralPendingMessage(raw)) continue
        const pk = raw.pubkey.toLowerCase()
        if (!/^[0-9a-f]{64}$/.test(pk) || blockedSetRef.current.has(pk) || bannedSet.has(pk)) continue
        if (raw.editedBy && (typeof raw.editedBy !== 'string' || raw.editedBy.toLowerCase() !== pk)) continue
        const nickname = typeof raw.nickname === 'string' ? raw.nickname : ''
        recordServerNickname(serverId, pk, nickname, raw.createdAt)
        const reactions = (Array.isArray(raw.reactions) ? raw.reactions : []).flatMap(r => {
          if (!r || typeof r.emoji !== 'string' || !Array.isArray(r.pubkeys)) return []
          const pubkeys = [...new Set(r.pubkeys.filter(k => typeof k === 'string' && /^[a-f0-9]{64}$/i.test(k))
            .map(k => k.toLowerCase()).filter(k => !blockedSetRef.current.has(k) && !bannedSet.has(k)))]
          return pubkeys.length ? [{ ...r, pubkeys, count: pubkeys.length, reactedByMe: pubkeys.some(k => ownPubkeysRef.current.has(k)) }] : []
        })
        validIncoming.push({
          ...raw, nickname, pubkey: pk, reactions, editedByModerator: false,
          isOwn: ownPubkeysRef.current.has(pk),
          mentions: extractMentions(raw.content),
          tags: Array.isArray(raw.tags) ? raw.tags.filter(Array.isArray) : [],
        })
      }
      if (validIncoming.length === 0) return 0

      let addedCount = 0
      updateServerChannelMessages(
        serverId,
        channelId,
        (prev) => {
          const prevById = new Map(prev.map((m) => [m.id, m]))
          const changed = new Set<string>()
          for (const inc of validIncoming) {
            const existing = prevById.get(inc.id)
            if (!existing) {
              changed.add(inc.id)
              prevById.set(inc.id, inc)
            } else if (inc.pubkey === existing.pubkey.toLowerCase() && !existing.isSystem) {
              const merged = mergeSyncedServerMessageRecord(existing, inc)
              if (!merged) continue
              changed.add(inc.id)
              prevById.set(inc.id, {
                ...merged,
                isEmote: isEmoteContent(merged.content),
                mentions: extractMentions(merged.content),
              })
            }
          }
          if (changed.size === 0) return null
          addedCount = changed.size
          return backfillServerReplies(
            sortChannelMessagesWithPending([...prevById.values()], 'pending-srv-').slice(-1000)
          )
        },
        { persist: true, allowBackgroundPersist: true }
      )
      return addedCount
    },
    [recordServerNickname, updateServerChannelMessages]
  )

  const resetAllServers = useCallback(() => {
    repairSession.current?.stop()
    repairSession.current = null
    void clearGroupRepairProfile(identityManager.getMasterKeyMaterial().pubkey)
    serverSendQueueRef.current.clearAll()
    v2JoinEnrollQueueRef.current.clearAll()
    extraEpochSecretsRef.current.clear()
    v2RevokedAlertedRef.current.clear()
    v2EpochMsgCountRef.current.clear()
    v2AutoRotateInFlightRef.current.clear()
    v2CanonicalMetaRef.current.clear()
    v2LastIssuedSecRef.current.clear()
    v2ReseededRef.current.clear()
    emittedMembershipNoticeRef.current.clear()
    emittedAuditIdsRef.current.clear()
    seenV2JoinEventIdsRef.current.clear()
    serverNickCacheRef.current.clear()
    seededServerNickSigRef.current.clear()
    setServerNickCacheVersion(0)
    revokeAllOptimisticVoiceUrls()
    inFlightSendCountRef.current = 0
    setSending(false)
    replyingToRef.current = null
    bgSeenIdsRef.current.clear()
    serverUnreadItemsRef.current.clear()
    serverSubGenRef.current += 1
    activeServerChanKeyRef.current = ''
    setJoinedServers([])
    setServerMessagesState({ key: '', items: [] })
    setReplyingTo(null)
    setPendingInvite(null)
  }, [identityManager, revokeAllOptimisticVoiceUrls])

  const totalServerUnread = useMemo(
    () => joinedServers.reduce((sum, s) => sum + s.unreadCount, 0),
    [joinedServers]
  )

  const totalServerMentions = useMemo(
    () => joinedServers.reduce((sum, s) => sum + s.mentionCount, 0),
    [joinedServers]
  )

  const getServerUnreadCount = useCallback(
    (serverId: string): number =>
      joinedServers.find((s) => s.id === serverId)?.unreadCount ?? 0,
    [joinedServers]
  )

  const getServerMentionCount = useCallback(
    (serverId: string): number =>
      joinedServers.find((s) => s.id === serverId)?.mentionCount ?? 0,
    [joinedServers]
  )

  const retrieval: ServersEngine['retrieval'] = !pool
    ? 'waiting'
    : needsGroupState
      ? stateRead?.key === activeStateKey && stateRead.status !== 'loading' ? 'keys' : 'loading'
      : activeStateKey && stateRead?.key === activeStateKey && stateRead.status === 'waiting'
        ? 'waiting'
        : chatRead?.key === activeServerChanKey ? chatRead.status : 'loading'

  const retryRetrieval = useCallback(() => {
    if (!activeServer) return
    pool?.ensureRelaysAlive(resolveGroupRelays(activeServer.relays), { staleMs: 10000 })
    groupStateRef.current?.refresh()
    groupChatRef.current?.refresh()
    joinReadRef.current?.refresh()
    repairSession.current?.check(true)
    setHistoryStatus(status => status === 'retry' || status === 'exhausted' ? 'available' : status)
    refreshMemberProfiles()
  }, [activeServer, pool, refreshMemberProfiles])

  const repairHistory = useCallback(() => {
    if (!repairSession.current) pushToast('info', 'Group history', 'Peer recovery requires a connected local identity.')
    else repairSession.current.check(true)
  }, [pushToast])

  const engine: ServersEngine = useMemo(
    () => ({
      joinedServers,
      activeServer,
      activeChannel,
      messages: visibleMessages,
      retrieval,
      retryRetrieval,
      repairHistory,
      historyStatus,
      loadOlderMessages,
      hiddenByTrustCount,
      members,
      myRole,
      myPermissions,
      myRoleRank,
      isMutedInActiveServer,
      canModerate,
      canDeleteMessages,
      canEditMessage,
      canDeleteMessage,
      sending,
      creating,
      replyingTo,
      setReplyingTo,
      totalServerUnread,
      totalServerMentions,
      getServerUnreadCount,
      getServerMentionCount,
      pendingInvite,
      clearPendingInvite,
      nip29Presets: EMPTY_NIP29_PRESETS,
      exploredRelayUrl: '',
      exploredGroups: EMPTY_NIP29_GROUPS,
      exploringRelay: false,
      exploreError: null,
      exploreNip29Relay,
      selectServer,
      selectChannel,
      createVirtualServer,
      createNip29Group,
      parseInviteInput,
      buildInviteLink,
      joinFromInvite,
      joinNip29Group,
      sendInviteViaDm,
      leaveServer,
      reorderJoinedServers,
      sendMessage,
      sendVoiceMemo,
      sendImageAttachment,
      publishTorrentAttachment,
      sendReaction,
      editMessage,
      deleteMessage,
      discardFailedServerMessage,
      clearChannelCache,
      updateServerMetadata,
      uploadServerIcon,
      addChannel,
      removeChannel,
      addModerator,
      removeModerator,
      banMember,
      unbanMember,
      createRole,
      updateRole,
      deleteRole,
      assignMemberRole,
      addMemberDirect,
      kickMember,
      muteMember,
      unmuteMember,
      createGroupInvite,
      revokeGroupInvite,
      rotateGroupKey,
      updateRotationPolicy,
      upgradeVirtualServerToV2,
    }),
    [
      joinedServers,
      activeServer,
      activeChannel,
      visibleMessages,
      retrieval,
      retryRetrieval,
      repairHistory,
      historyStatus,
      loadOlderMessages,
      hiddenByTrustCount,
      members,
      myRole,
      myPermissions,
      myRoleRank,
      isMutedInActiveServer,
      canModerate,
      canDeleteMessages,
      canEditMessage,
      canDeleteMessage,
      sending,
      creating,
      replyingTo,
      totalServerUnread,
      totalServerMentions,
      getServerUnreadCount,
      getServerMentionCount,
      pendingInvite,
      clearPendingInvite,
      exploreNip29Relay,
      selectServer,
      selectChannel,
      createVirtualServer,
      createNip29Group,
      parseInviteInput,
      buildInviteLink,
      joinFromInvite,
      joinNip29Group,
      sendInviteViaDm,
      leaveServer,
      reorderJoinedServers,
      sendMessage,
      sendVoiceMemo,
      sendImageAttachment,
      publishTorrentAttachment,
      sendReaction,
      editMessage,
      deleteMessage,
      discardFailedServerMessage,
      clearChannelCache,
      updateServerMetadata,
      uploadServerIcon,
      addChannel,
      removeChannel,
      addModerator,
      removeModerator,
      banMember,
      unbanMember,
      createRole,
      updateRole,
      deleteRole,
      assignMemberRole,
      addMemberDirect,
      kickMember,
      muteMember,
      unmuteMember,
      createGroupInvite,
      revokeGroupInvite,
      rotateGroupKey,
      updateRotationPolicy,
      upgradeVirtualServerToV2,
    ]
  )

  return {
    engine,
    activeServerRelays,
    applySyncedJoinedServers,
    mergeSyncedServerMessages,
    resetAllServers,
  }
}
