import { secp256k1 } from '@noble/curves/secp256k1'
import { hkdf } from '@noble/hashes/hkdf'
import { sha256 } from '@noble/hashes/sha256'
import {
  getPublicKey,
  verifyEvent,
  type Event as NostrEvent,
  type EventTemplate,
} from 'nostr-tools'
import type { ImageAttachment, ReplyReference, VoiceMemoAttachment } from '../types/protocol.ts'
import type {
  GroupAuditAction,
  GroupAuditEntry,
  GroupEpochSecretEntry,
  GroupInviteRecord,
  GroupMemberRecord,
  GroupMessageEditRecord,
  GroupPermissionKey,
  GroupPermissionSet,
  GroupRoleDefinition,
  GroupRotationPolicy,
  SecureGroupStateV2,
  ServerChannel,
  ServerInvite,
  ServerMessage,
  ServerSummary,
} from '../types/servers.ts'
import type { TorrentAttachment } from '../types/torrent.ts'
import { getGroupSpecifier, hasUploadedGroupPicture } from '../utils/groupIcon.ts'
import { getShareBaseHref } from './appPlatform.ts'
import {
  clampTimestamp,
  extractMentions,
  getTagValue,
  getValidatedPowBits,
  isEmoteContent,
  KIND_EPHEMERAL_REACTION,
} from './bitchatProtocol.ts'
import { computeSha256Hex, normalizeBlossomServerUrl, uploadBlobToBlossom } from './blossom.ts'
import { CORE_DM_RELAYS, normalizeRelayUrl } from './geoRelays.ts'
import { bytesToHex, formatDisplayHandle } from './identity.ts'
import { normalizeTorrentAttachment } from './torrentProtocol.ts'

export const KIND_GROUP_V2_EPOCH = 30078
export const KIND_GROUP_V2_SHARD = 30078
export const KIND_GROUP_V2_JOIN = 30078
export const KIND_GROUP_V2_CHAT = 9
export const KIND_GROUP_V2_REACTION = KIND_EPHEMERAL_REACTION

export const E2EE_V2_MSG_PREFIX = 'agnostr-e2ee-v2:'
export const INVITE_V2_CODE_PREFIX = 'ag2.'

/** Embed lockboxes inline up to 180 slots; above this, offload to Blossom or chunked shards. */
export const INLINE_LOCKBOX_THRESHOLD = 180
export const SHARD_SLOT_BATCH_SIZE = 160
export const MAX_V2_LOCKBOX_BLOB_BYTES = 10 * 1024 * 1024 // 10 MiB safety cap
export const MAX_V2_DELETED_IDS = 500
export const MAX_V2_MESSAGE_EDITS = 500
export const MAX_V2_AUDIT_LOG = 250

export const ALL_GROUP_PERMISSION_KEYS: readonly GroupPermissionKey[] = [
  'sendMessages',
  'react',
  'invite',
  'deleteMessages',
  'muteMembers',
  'kickBan',
  'manageChannels',
  'manageMetadata',
  'manageRoles',
  'rotateKeys',
]

export const EMPTY_GROUP_PERMISSIONS: Readonly<GroupPermissionSet> = {
  sendMessages: false,
  react: false,
  invite: false,
  deleteMessages: false,
  muteMembers: false,
  kickBan: false,
  manageChannels: false,
  manageMetadata: false,
  manageRoles: false,
  rotateKeys: false,
}

export const ALL_GROUP_PERMISSIONS: Readonly<GroupPermissionSet> = {
  sendMessages: true,
  react: true,
  invite: true,
  deleteMessages: true,
  muteMembers: true,
  kickBan: true,
  manageChannels: true,
  manageMetadata: true,
  manageRoles: true,
  rotateKeys: true,
}

export const DEFAULT_ROTATION_POLICY_V2: Readonly<GroupRotationPolicy> = {
  maxAgeDays: 7,
  maxMessages: 500,
  autoRotateOnKick: true,
  autoRotateOnInviteRevoke: true,
  autoRotateOnRoleDowngrade: true,
}

const DEFAULT_ACCENT_COLOR = '#22E584'
const HEX64_RE = /^[0-9a-f]{64}$/i
const HEX_COLOR_RE = /^#[0-9a-f]{6}$/i

const utf8Encoder = new TextEncoder()
const utf8Decoder = new TextDecoder('utf-8', { fatal: true })

/* --------------------------------------------------------------------------
   Base64url, Randomness, and Local Helpers
   -------------------------------------------------------------------------- */

export function base64UrlEncodeV2(bytes: Uint8Array): string {
  let binary = ''
  const chunkSize = 0x8000
  for (let i = 0; i < bytes.length; i += chunkSize) {
    const sub = bytes.subarray(i, Math.min(i + chunkSize, bytes.length))
    for (let j = 0; j < sub.length; j += 1) {
      binary += String.fromCharCode(sub[j])
    }
  }
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
}

export function base64UrlDecodeV2(str: string): Uint8Array | null {
  try {
    const clean = str.trim()
    if (!clean) return null
    const pad = clean.length % 4 === 0 ? '' : '='.repeat(4 - (clean.length % 4))
    const b64 = clean.replace(/-/g, '+').replace(/_/g, '/') + pad
    const binary = atob(b64)
    const out = new Uint8Array(binary.length)
    for (let i = 0; i < binary.length; i += 1) {
      out[i] = binary.charCodeAt(i)
    }
    return out
  } catch {
    return null
  }
}

function toArrayBuffer(bytes: Uint8Array): ArrayBuffer {
  const copy = new Uint8Array(bytes.byteLength)
  copy.set(bytes)
  return copy.buffer
}

function slugifyChannelIdV2(raw: string): string {
  const cleaned = raw
    .trim()
    .toLowerCase()
    .replace(/^#+/, '')
    .replace(/[^a-z0-9_-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 28)
  return cleaned || 'general'
}

function normalizePubkey(raw: string | undefined | null): string | null {
  if (typeof raw !== 'string') return null
  const clean = raw.trim().toLowerCase()
  return HEX64_RE.test(clean) ? clean : null
}

function verifyCleanNostrEvent(event: NostrEvent): boolean {
  try {
    return verifyEvent({
      id: event.id,
      pubkey: event.pubkey,
      created_at: event.created_at,
      kind: event.kind,
      tags: event.tags,
      content: event.content,
      sig: event.sig,
    })
  } catch {
    return false
  }
}

export function generateEpochSecretV2(): { secretBytes: Uint8Array; secretB64: string } {
  const secretBytes = new Uint8Array(32)
  crypto.getRandomValues(secretBytes)
  return { secretBytes, secretB64: base64UrlEncodeV2(secretBytes) }
}

export function generateInviteSecretV2(): { secretBytes: Uint8Array; secretB64: string } {
  const secretBytes = new Uint8Array(32)
  crypto.getRandomValues(secretBytes)
  return { secretBytes, secretB64: base64UrlEncodeV2(secretBytes) }
}

export function generateShortIdV2(byteLen = 8): string {
  const bytes = new Uint8Array(byteLen)
  crypto.getRandomValues(bytes)
  return bytesToHex(bytes)
}

/* --------------------------------------------------------------------------
   Blinded Tags
   -------------------------------------------------------------------------- */

export function getV2StateTag(groupId: string, founderPubkey: string): string {
  const digest = sha256(
    utf8Encoder.encode(`ag2:state:${groupId.trim()}:${founderPubkey.trim().toLowerCase()}`)
  )
  return `agnostr-g2:${bytesToHex(digest).slice(0, 24)}`
}

export function getV2ChannelTag(epochSecretB64: string, channelId: string): string {
  const secretBytes = base64UrlDecodeV2(epochSecretB64)
  if (!secretBytes || secretBytes.length !== 32) {
    throw new Error('Invalid 32-byte v2 epoch secret for channel tag derivation.')
  }
  const epochSecretHex = bytesToHex(secretBytes)
  const slug = slugifyChannelIdV2(channelId)
  const digest = sha256(utf8Encoder.encode(`ag2:chan-tag:${epochSecretHex}:${slug}`))
  return `agnostr-e2:${bytesToHex(digest).slice(0, 24)}`
}

export function getV2JoinTag(groupId: string, founderPubkey: string): string {
  const digest = sha256(
    utf8Encoder.encode(`ag2:join:${groupId.trim()}:${founderPubkey.trim().toLowerCase()}`)
  )
  return `agnostr-j2:${bytesToHex(digest).slice(0, 24)}`
}

export function getV2ShardTag(groupId: string, founderPubkey: string, epoch: number): string {
  const digest = sha256(
    utf8Encoder.encode(
      `ag2:shard:${groupId.trim()}:${founderPubkey.trim().toLowerCase()}:${Math.trunc(epoch)}`
    )
  )
  return `agnostr-s2:${bytesToHex(digest).slice(0, 24)}`
}

export function getV2EpochDTag(groupId: string, epoch: number, authorPubkey: string): string {
  return `ag2:ep:${groupId.trim()}:${Math.trunc(epoch)}:${authorPubkey.trim().toLowerCase().slice(0, 12)}`
}

export function getV2ShardDTag(
  groupId: string,
  epoch: number,
  authorPubkey: string,
  shardIndex: number
): string {
  return `ag2:sh:${groupId.trim()}:${Math.trunc(epoch)}:${authorPubkey.trim().toLowerCase().slice(0, 12)}:${Math.trunc(shardIndex)}`
}

export function getV2JoinDTag(groupId: string, epoch: number): string {
  return `ag2:join:${groupId.trim()}:${Math.trunc(epoch)}`
}

/* --------------------------------------------------------------------------
   HKDF-SHA256 Key Derivation & BIP-340 x-only ECDH
   -------------------------------------------------------------------------- */

export function deriveStateKey(
  epochSecretBytes: Uint8Array,
  groupId: string,
  epoch: number
): Uint8Array {
  if (epochSecretBytes.length !== 32) {
    throw new Error('deriveStateKey expects a 32-byte epoch secret.')
  }
  return hkdf(
    sha256,
    epochSecretBytes,
    utf8Encoder.encode('ag2:state-key:v1'),
    utf8Encoder.encode(`${groupId.trim()}:${Math.trunc(epoch)}`),
    32
  )
}

export function deriveChannelKey(
  epochSecretBytes: Uint8Array,
  groupId: string,
  epoch: number,
  channelId: string
): Uint8Array {
  if (epochSecretBytes.length !== 32) {
    throw new Error('deriveChannelKey expects a 32-byte epoch secret.')
  }
  return hkdf(
    sha256,
    epochSecretBytes,
    utf8Encoder.encode('ag2:chan-key:v1'),
    utf8Encoder.encode(
      `${groupId.trim()}:${Math.trunc(epoch)}:${slugifyChannelIdV2(channelId)}`
    ),
    32
  )
}

export function deriveMemberWrapKey(
  sharedSecret32: Uint8Array,
  ephPubHex: string,
  groupId: string,
  epoch: number
): { wrapKey: Uint8Array; slotTag: string } {
  if (sharedSecret32.length !== 32) {
    throw new Error('deriveMemberWrapKey expects a 32-byte ECDH shared secret.')
  }
  const okm = hkdf(
    sha256,
    sharedSecret32,
    utf8Encoder.encode('ag2:member-wrap:v1'),
    utf8Encoder.encode(`${ephPubHex.trim().toLowerCase()}:${groupId.trim()}:${Math.trunc(epoch)}`),
    40
  )
  return {
    wrapKey: okm.slice(0, 32),
    slotTag: bytesToHex(okm.slice(32, 40)),
  }
}

export function deriveInviteWrapKey(
  inviteSecretBytes: Uint8Array,
  groupId: string,
  epoch: number,
  inviteId: string
): { wrapKey: Uint8Array; slotTag: string } {
  if (inviteSecretBytes.length !== 32) {
    throw new Error('deriveInviteWrapKey expects a 32-byte invite secret.')
  }
  const okm = hkdf(
    sha256,
    inviteSecretBytes,
    utf8Encoder.encode('ag2:invite-wrap:v1'),
    utf8Encoder.encode(`${groupId.trim()}:${Math.trunc(epoch)}:${inviteId.trim()}`),
    40
  )
  return {
    wrapKey: okm.slice(0, 32),
    slotTag: bytesToHex(okm.slice(32, 40)),
  }
}

/**
 * BIP-340 x-only ECDH shared X-coordinate.
 * Prefixing `'02'` to any 32-byte x-only Nostr pubkey and taking the shared point's
 * 32-byte X-coordinate guarantees exact symmetry for all 4 even/odd Y-parity combinations
 * because `(-P).x === P.x` on secp256k1.
 */
export function computeXOnlyEcdhSharedSecret(
  privKeyBytes: Uint8Array,
  otherXOnlyPubHex: string
): Uint8Array {
  if (privKeyBytes.length !== 32) {
    throw new Error('ECDH requires a 32-byte secp256k1 private key.')
  }
  const pub = normalizePubkey(otherXOnlyPubHex)
  if (!pub) {
    throw new Error('ECDH requires a valid 64-char hex x-only secp256k1 public key.')
  }
  const sharedCompressed = secp256k1.getSharedSecret(privKeyBytes, `02${pub}`)
  return new Uint8Array(sharedCompressed.subarray(1, 33))
}

async function aesGcmEncryptRaw(
  key32: Uint8Array,
  plaintext: Uint8Array,
  aad?: Uint8Array
): Promise<Uint8Array> {
  if (typeof crypto === 'undefined' || !crypto.subtle) {
    throw new Error('Web Crypto API unavailable for AES-256-GCM encryption.')
  }
  const iv = new Uint8Array(12)
  crypto.getRandomValues(iv)
  const cryptoKey = await crypto.subtle.importKey(
    'raw',
    toArrayBuffer(key32),
    { name: 'AES-GCM' },
    false,
    ['encrypt']
  )
  const algo: AesGcmParams = aad
    ? { name: 'AES-GCM', iv: toArrayBuffer(iv), additionalData: toArrayBuffer(aad) }
    : { name: 'AES-GCM', iv: toArrayBuffer(iv) }
  const cipherBuf = await crypto.subtle.encrypt(algo, cryptoKey, toArrayBuffer(plaintext))
  const cipherBytes = new Uint8Array(cipherBuf)
  const combined = new Uint8Array(12 + cipherBytes.length)
  combined.set(iv, 0)
  combined.set(cipherBytes, 12)
  return combined
}

async function aesGcmDecryptRaw(
  key32: Uint8Array,
  combined: Uint8Array,
  aad?: Uint8Array
): Promise<Uint8Array | null> {
  if (typeof crypto === 'undefined' || !crypto.subtle) return null
  if (combined.length < 12 + 16) return null
  const iv = combined.subarray(0, 12)
  const ciphertext = combined.subarray(12)
  try {
    const cryptoKey = await crypto.subtle.importKey(
      'raw',
      toArrayBuffer(key32),
      { name: 'AES-GCM' },
      false,
      ['decrypt']
    )
    const algo: AesGcmParams = aad
      ? { name: 'AES-GCM', iv: toArrayBuffer(iv), additionalData: toArrayBuffer(aad) }
      : { name: 'AES-GCM', iv: toArrayBuffer(iv) }
    const plainBuf = await crypto.subtle.decrypt(algo, cryptoKey, toArrayBuffer(ciphertext))
    return new Uint8Array(plainBuf)
  } catch {
    return null
  }
}

/* --------------------------------------------------------------------------
   Ephemeral secp256k1 ECDH Lockbox Table
   -------------------------------------------------------------------------- */

export interface EpochLockboxBuildResult {
  ephPk: string
  slots: Record<string, string>
  slotCount: number
}

export async function buildEpochLockboxes(opts: {
  groupId: string
  epoch: number
  epochSecretBytes: Uint8Array
  memberPubkeys: readonly string[]
  activeInvites?: readonly Pick<GroupInviteRecord, 'id' | 'secretB64' | 'revokedAt'>[]
}): Promise<EpochLockboxBuildResult> {
  const { groupId, epoch, epochSecretBytes } = opts
  if (epochSecretBytes.length !== 32) {
    throw new Error('buildEpochLockboxes requires a 32-byte epoch secret.')
  }
  const cleanGroupId = groupId.trim()
  const cleanEpoch = Math.trunc(epoch)

  const ephSk = secp256k1.utils.randomPrivateKey()
  const ephPk = getPublicKey(ephSk).toLowerCase()

  const uniqueMembers: string[] = []
  const seenMembers = new Set<string>()
  for (const rawPk of opts.memberPubkeys) {
    const pk = normalizePubkey(rawPk)
    if (pk && !seenMembers.has(pk)) {
      seenMembers.add(pk)
      uniqueMembers.push(pk)
    }
  }

  const slotJobs: Array<{ slotTag: string; wrapKey: Uint8Array }> = []
  for (const memberPk of uniqueMembers) {
    const shared = computeXOnlyEcdhSharedSecret(ephSk, memberPk)
    slotJobs.push(deriveMemberWrapKey(shared, ephPk, cleanGroupId, cleanEpoch))
  }

  for (const inv of opts.activeInvites ?? []) {
    if (inv.revokedAt || !inv.secretB64) continue
    const invBytes = base64UrlDecodeV2(inv.secretB64)
    if (!invBytes || invBytes.length !== 32) continue
    slotJobs.push(deriveInviteWrapKey(invBytes, cleanGroupId, cleanEpoch, inv.id))
  }

  const slots: Record<string, string> = {}
  const BATCH = 64
  for (let i = 0; i < slotJobs.length; i += BATCH) {
    const slice = slotJobs.slice(i, i + BATCH)
    const encryptedBatch = await Promise.all(
      slice.map(async ({ slotTag, wrapKey }) => {
        const aad = utf8Encoder.encode(`ag2:slot:${cleanGroupId}:${cleanEpoch}:${slotTag}`)
        const wrapped = await aesGcmEncryptRaw(wrapKey, epochSecretBytes, aad)
        return [slotTag, base64UrlEncodeV2(wrapped)] as const
      })
    )
    for (const [tag, ct] of encryptedBatch) {
      slots[tag] = ct
    }
  }

  return {
    ephPk,
    slots,
    slotCount: Object.keys(slots).length,
  }
}

export async function unlockEpochForMember(opts: {
  groupId: string
  epoch: number
  ephPk: string
  slots: Readonly<Record<string, string>>
  memberSecretKey: Uint8Array
}): Promise<Uint8Array | null> {
  const cleanGroupId = opts.groupId.trim()
  const cleanEpoch = Math.trunc(opts.epoch)
  const cleanEphPk = normalizePubkey(opts.ephPk)
  if (!cleanEphPk || opts.memberSecretKey.length !== 32) return null

  let shared: Uint8Array
  try {
    shared = computeXOnlyEcdhSharedSecret(opts.memberSecretKey, cleanEphPk)
  } catch {
    return null
  }
  const { wrapKey, slotTag } = deriveMemberWrapKey(shared, cleanEphPk, cleanGroupId, cleanEpoch)
  const rawCt = opts.slots[slotTag]
  if (typeof rawCt !== 'string' || !rawCt) return null
  const combined = base64UrlDecodeV2(rawCt)
  if (!combined) return null
  const aad = utf8Encoder.encode(`ag2:slot:${cleanGroupId}:${cleanEpoch}:${slotTag}`)
  const plain = await aesGcmDecryptRaw(wrapKey, combined, aad)
  if (!plain || plain.length !== 32) return null
  return plain
}

export async function unlockEpochForInvite(opts: {
  groupId: string
  epoch: number
  slots: Readonly<Record<string, string>>
  inviteId: string
  inviteSecretB64: string
}): Promise<Uint8Array | null> {
  const cleanGroupId = opts.groupId.trim()
  const cleanEpoch = Math.trunc(opts.epoch)
  const inviteSecretBytes = base64UrlDecodeV2(opts.inviteSecretB64)
  if (!inviteSecretBytes || inviteSecretBytes.length !== 32) return null

  const { wrapKey, slotTag } = deriveInviteWrapKey(
    inviteSecretBytes,
    cleanGroupId,
    cleanEpoch,
    opts.inviteId
  )
  const rawCt = opts.slots[slotTag]
  if (typeof rawCt !== 'string' || !rawCt) return null
  const combined = base64UrlDecodeV2(rawCt)
  if (!combined) return null
  const aad = utf8Encoder.encode(`ag2:slot:${cleanGroupId}:${cleanEpoch}:${slotTag}`)
  const plain = await aesGcmDecryptRaw(wrapKey, combined, aad)
  if (!plain || plain.length !== 32) return null
  return plain
}

/* --------------------------------------------------------------------------
   Roles, Permissions, Mutes & Authorization
   -------------------------------------------------------------------------- */

export function normalizePermissionSetV2(
  raw?: Partial<Record<GroupPermissionKey, unknown>>
): GroupPermissionSet {
  return {
    sendMessages: Boolean(raw?.sendMessages),
    react: Boolean(raw?.react),
    invite: Boolean(raw?.invite),
    deleteMessages: Boolean(raw?.deleteMessages),
    muteMembers: Boolean(raw?.muteMembers),
    kickBan: Boolean(raw?.kickBan),
    manageChannels: Boolean(raw?.manageChannels),
    manageMetadata: Boolean(raw?.manageMetadata),
    manageRoles: Boolean(raw?.manageRoles),
    rotateKeys: Boolean(raw?.rotateKeys),
  }
}

export function createDefaultRolesV2(): GroupRoleDefinition[] {
  return [
    {
      id: 'founder',
      name: 'Founder',
      color: '#F5A623',
      rank: 1000,
      isSystem: true,
      permissions: { ...ALL_GROUP_PERMISSIONS },
    },
    {
      id: 'admin',
      name: 'Admin',
      color: '#38BDF8',
      rank: 800,
      isSystem: true,
      permissions: { ...ALL_GROUP_PERMISSIONS },
    },
    {
      id: 'moderator',
      name: 'Moderator',
      color: '#A78BFA',
      rank: 500,
      isSystem: true,
      permissions: {
        sendMessages: true,
        react: true,
        invite: true,
        deleteMessages: true,
        muteMembers: true,
        kickBan: true,
        manageChannels: false,
        manageMetadata: false,
        manageRoles: false,
        rotateKeys: true,
      },
    },
    {
      id: 'member',
      name: 'Member',
      color: '#22E584',
      rank: 100,
      isSystem: true,
      permissions: {
        ...EMPTY_GROUP_PERMISSIONS,
        sendMessages: true,
        react: true,
      },
    },
    {
      id: 'muted',
      name: 'Muted',
      color: '#94A3B8',
      rank: 10,
      isSystem: true,
      permissions: { ...EMPTY_GROUP_PERMISSIONS },
    },
  ]
}

export function createDefaultRotationPolicyV2(): GroupRotationPolicy {
  return { ...DEFAULT_ROTATION_POLICY_V2 }
}

export function getMemberRecord(
  state: SecureGroupStateV2,
  pubkey: string
): GroupMemberRecord | null {
  const pk = normalizePubkey(pubkey)
  if (!pk) return null
  return state.members.find((m) => m.pubkey.toLowerCase() === pk) ?? null
}

export function getRoleById(
  state: SecureGroupStateV2,
  roleId: string
): GroupRoleDefinition | null {
  return state.roles.find((r) => r.id === roleId) ?? null
}

export function getMemberEffectiveRole(
  state: SecureGroupStateV2,
  pubkey: string
): GroupRoleDefinition | null {
  const pk = normalizePubkey(pubkey)
  if (!pk) return null
  if (pk === state.founderPubkey.toLowerCase()) {
    return (
      state.roles.find((r) => r.id === 'founder') ??
      createDefaultRolesV2()[0]
    )
  }
  if (state.bannedPubkeys.some((b) => b.toLowerCase() === pk)) {
    return null
  }
  const member = getMemberRecord(state, pk)
  if (!member) return null
  return (
    getRoleById(state, member.roleId) ??
    getRoleById(state, 'member') ??
    createDefaultRolesV2()[3]
  )
}

export function isMemberMuted(
  state: SecureGroupStateV2,
  pubkey: string,
  nowSec = Math.floor(Date.now() / 1000)
): boolean {
  const pk = normalizePubkey(pubkey)
  if (!pk) return true
  if (pk === state.founderPubkey.toLowerCase()) return false
  if (state.bannedPubkeys.some((b) => b.toLowerCase() === pk)) return true
  const member = getMemberRecord(state, pk)
  if (!member) return true
  if (member.roleId === 'muted') return true
  if (typeof member.mutedUntil === 'number' && Number.isFinite(member.mutedUntil) && member.mutedUntil > nowSec) {
    return true
  }
  const role = getMemberEffectiveRole(state, pk)
  return !role || !role.permissions.sendMessages
}

export function getMemberPermissions(
  state: SecureGroupStateV2,
  pubkey: string,
  nowSec = Math.floor(Date.now() / 1000)
): GroupPermissionSet {
  const pk = normalizePubkey(pubkey)
  if (!pk) return { ...EMPTY_GROUP_PERMISSIONS }
  if (pk === state.founderPubkey.toLowerCase()) {
    return { ...ALL_GROUP_PERMISSIONS }
  }
  const role = getMemberEffectiveRole(state, pk)
  if (!role) return { ...EMPTY_GROUP_PERMISSIONS }
  const perms: GroupPermissionSet = { ...role.permissions }
  const member = getMemberRecord(state, pk)
  const timedMuted =
    member !== null &&
    typeof member.mutedUntil === 'number' &&
    Number.isFinite(member.mutedUntil) &&
    member.mutedUntil > nowSec
  if (member?.roleId === 'muted' || timedMuted) {
    perms.sendMessages = false
    perms.react = false
  }
  return perms
}

export function canActorManageTarget(
  state: SecureGroupStateV2,
  actorPubkey: string,
  targetPubkey: string
): boolean {
  const actor = normalizePubkey(actorPubkey)
  const target = normalizePubkey(targetPubkey)
  if (!actor || !target) return false
  const founder = state.founderPubkey.toLowerCase()
  if (target === founder) return false
  if (actor === founder) return true
  const actorRole = getMemberEffectiveRole(state, actor)
  if (!actorRole) return false
  const targetRole = getMemberEffectiveRole(state, target)
  const targetRank = targetRole ? targetRole.rank : 0
  return actorRole.rank > targetRank
}

export function canActorManageRole(
  state: SecureGroupStateV2,
  actorPubkey: string,
  roleRank: number
): boolean {
  const actor = normalizePubkey(actorPubkey)
  if (!actor || !Number.isFinite(roleRank) || roleRank >= 1000 || roleRank < 0) return false
  const founder = state.founderPubkey.toLowerCase()
  if (actor === founder) return true
  const perms = getMemberPermissions(state, actor)
  if (!perms.manageRoles) return false
  const actorRole = getMemberEffectiveRole(state, actor)
  return Boolean(actorRole && actorRole.rank > roleRank)
}

export function canActorMutateMessage(
  state: SecureGroupStateV2,
  actorPubkey: string,
  targetAuthorPubkey: string,
  op: 'edit' | 'delete',
  nowSec = Math.floor(Date.now() / 1000)
): boolean {
  const actor = normalizePubkey(actorPubkey)
  const author = normalizePubkey(targetAuthorPubkey)
  if (!actor || !author) return false
  if (state.bannedPubkeys.some((b) => b.toLowerCase() === actor)) return false

  const founder = state.founderPubkey.toLowerCase()

  // Message editing is strictly author-only — never allow editing someone else's message,
  // even for founder, admins, or moderators.
  if (op === 'edit') {
    if (actor !== author) return false
    if (actor === founder) return true
    const actorRole = getMemberEffectiveRole(state, actor)
    if (!actorRole) return false
    return !isMemberMuted(state, actor, nowSec)
  }

  if (actor === founder) return true

  const actorRole = getMemberEffectiveRole(state, actor)
  if (!actorRole) return false

  if (actor === author) {
    return !isMemberMuted(state, actor, nowSec)
  }

  const perms = getMemberPermissions(state, actor, nowSec)
  if (!perms.deleteMessages) return false
  return canActorManageTarget(state, actor, author)
}

/* --------------------------------------------------------------------------
   Canonical State Normalization, Transition Validation & Fork Resolution
   -------------------------------------------------------------------------- */

function canonicalizeRoleForCompare(r: GroupRoleDefinition): string {
  return JSON.stringify({
    id: r.id,
    name: r.name,
    color: r.color.toLowerCase(),
    rank: r.rank,
    isSystem: Boolean(r.isSystem),
    permissions: normalizePermissionSetV2(r.permissions),
  })
}

function canonicalizeChannelsForCompare(ch: readonly ServerChannel[]): string {
  return JSON.stringify(ch.map((c) => ({ id: c.id, name: c.name, topic: c.topic ?? '' })))
}

function isValidEpochSecretB64(raw: unknown): raw is string {
  if (typeof raw !== 'string') return false
  const bytes = base64UrlDecodeV2(raw)
  return Boolean(bytes && bytes.length === 32)
}

export function sanitizeSecureGroupStateV2(raw: unknown): SecureGroupStateV2 | null {
  if (!raw || typeof raw !== 'object') return null
  const r = raw as Partial<SecureGroupStateV2>
  if (r.v !== 2) return null
  const id = typeof r.id === 'string' ? r.id.trim() : ''
  const founderPubkey = normalizePubkey(r.founderPubkey)
  const updatedBy = normalizePubkey(r.updatedBy) ?? founderPubkey
  if (!id || !founderPubkey || !updatedBy) return null

  const epoch = typeof r.epoch === 'number' && Number.isInteger(r.epoch) && r.epoch >= 1 ? r.epoch : 0
  const rev = typeof r.rev === 'number' && Number.isInteger(r.rev) && r.rev >= 1 ? r.rev : 0
  if (epoch < 1 || rev < 1) return null

  const name = typeof r.name === 'string' ? r.name.trim().slice(0, 48) : ''
  if (!name) return null

  const defaultRoles = createDefaultRolesV2()
  const roleList: GroupRoleDefinition[] = []
  const seenRoleIds = new Set<string>()
  if (Array.isArray(r.roles)) {
    for (const role of r.roles) {
      if (!role || typeof role !== 'object') continue
      const roleId = typeof role.id === 'string' ? role.id.trim().slice(0, 32) : ''
      const roleName = typeof role.name === 'string' ? role.name.trim().slice(0, 32) : ''
      if (!roleId || !roleName || seenRoleIds.has(roleId)) continue
      seenRoleIds.add(roleId)
      const rank =
        roleId === 'founder'
          ? 1000
          : typeof role.rank === 'number' && Number.isFinite(role.rank)
            ? Math.max(0, Math.min(999, Math.trunc(role.rank)))
            : 100
      roleList.push({
        id: roleId,
        name: roleName,
        color:
          typeof role.color === 'string' && HEX_COLOR_RE.test(role.color.trim())
            ? role.color.trim()
            : DEFAULT_ACCENT_COLOR,
        rank,
        isSystem: Boolean(role.isSystem) || roleId === 'founder' || roleId === 'member' || roleId === 'muted',
        permissions:
          roleId === 'founder'
            ? { ...ALL_GROUP_PERMISSIONS }
            : normalizePermissionSetV2(role.permissions),
      })
    }
  }
  for (const sysRole of defaultRoles) {
    if (!seenRoleIds.has(sysRole.id)) {
      roleList.push(sysRole)
      seenRoleIds.add(sysRole.id)
    }
  }

  const bannedSet = new Set<string>()
  if (Array.isArray(r.bannedPubkeys)) {
    for (const rawPk of r.bannedPubkeys) {
      const pk = normalizePubkey(rawPk)
      if (pk && pk !== founderPubkey) bannedSet.add(pk)
    }
  }

  const members: GroupMemberRecord[] = []
  const seenMembers = new Set<string>()
  if (Array.isArray(r.members)) {
    for (const m of r.members) {
      if (!m || typeof m !== 'object') continue
      const pk = normalizePubkey(m.pubkey)
      if (!pk || seenMembers.has(pk) || bannedSet.has(pk)) continue
      seenMembers.add(pk)
      const roleId =
        pk === founderPubkey
          ? 'founder'
          : typeof m.roleId === 'string' && seenRoleIds.has(m.roleId) && m.roleId !== 'founder'
            ? m.roleId
            : 'member'
      members.push({
        pubkey: pk,
        roleId,
        joinedAt: typeof m.joinedAt === 'number' && Number.isFinite(m.joinedAt) ? Math.trunc(m.joinedAt) : 0,
        joinedEpoch:
          typeof m.joinedEpoch === 'number' && Number.isInteger(m.joinedEpoch) && m.joinedEpoch >= 1
            ? m.joinedEpoch
            : 1,
        addedBy: normalizePubkey(m.addedBy) ?? undefined,
        mutedUntil:
          pk === founderPubkey
            ? null
            : typeof m.mutedUntil === 'number' && Number.isFinite(m.mutedUntil)
              ? Math.trunc(m.mutedUntil)
              : null,
        nicknameHint: typeof m.nicknameHint === 'string' ? m.nicknameHint.trim().slice(0, 32) : undefined,
      })
    }
  }
  if (!seenMembers.has(founderPubkey)) {
    members.unshift({
      pubkey: founderPubkey,
      roleId: 'founder',
      joinedAt: typeof r.createdAt === 'number' ? Math.trunc(r.createdAt) : 0,
      joinedEpoch: 1,
    })
  }

  const channels: ServerChannel[] = []
  const seenChans = new Set<string>()
  if (Array.isArray(r.channels)) {
    for (const ch of r.channels) {
      if (!ch || typeof ch !== 'object' || typeof ch.name !== 'string') continue
      const slug = slugifyChannelIdV2(ch.id || ch.name)
      if (seenChans.has(slug)) continue
      seenChans.add(slug)
      channels.push({
        id: slug,
        name: slugifyChannelIdV2(ch.name),
        topic: typeof ch.topic === 'string' ? ch.topic.trim().slice(0, 140) : undefined,
      })
      if (channels.length >= 32) break
    }
  }
  if (channels.length === 0) {
    channels.push({ id: 'general', name: 'general' })
  }

  const relays = Array.isArray(r.relays)
    ? Array.from(
        new Set(
          r.relays
            .filter((u): u is string => typeof u === 'string')
            .map((u) => normalizeRelayUrl(u))
            .filter((u): u is string => u !== null)
        )
      )
    : []

  const invites: GroupInviteRecord[] = []
  const seenInvIds = new Set<string>()
  if (Array.isArray(r.invites)) {
    for (const inv of r.invites) {
      if (!inv || typeof inv !== 'object') continue
      const invId = typeof inv.id === 'string' ? inv.id.trim().slice(0, 32) : ''
      const createdBy = normalizePubkey(inv.createdBy)
      if (!invId || !createdBy || seenInvIds.has(invId)) continue
      seenInvIds.add(invId)
      const revokedAt =
        typeof inv.revokedAt === 'number' && Number.isFinite(inv.revokedAt)
          ? Math.trunc(inv.revokedAt)
          : null
      const usedBy = Array.isArray(inv.usedBy)
        ? Array.from(
            new Set(
              inv.usedBy
                .map((p) => normalizePubkey(p))
                .filter((p): p is string => p !== null)
            )
          )
        : []
      invites.push({
        id: invId,
        label: typeof inv.label === 'string' ? inv.label.trim().slice(0, 48) : undefined,
        roleId:
          typeof inv.roleId === 'string' && seenRoleIds.has(inv.roleId) && inv.roleId !== 'founder'
            ? inv.roleId
            : 'member',
        createdBy,
        createdAt:
          typeof inv.createdAt === 'number' && Number.isFinite(inv.createdAt)
            ? Math.trunc(inv.createdAt)
            : 0,
        expiresAt:
          typeof inv.expiresAt === 'number' && Number.isFinite(inv.expiresAt)
            ? Math.trunc(inv.expiresAt)
            : null,
        maxUses:
          typeof inv.maxUses === 'number' && Number.isInteger(inv.maxUses) && inv.maxUses > 0
            ? inv.maxUses
            : null,
        usedBy,
        revokedAt,
        secretB64: !revokedAt && isValidEpochSecretB64(inv.secretB64) ? inv.secretB64 : undefined,
      })
    }
  }

  const epochHistoryMap = new Map<number, GroupEpochSecretEntry>()
  if (Array.isArray(r.epochHistory)) {
    for (const entry of r.epochHistory) {
      if (
        !entry ||
        typeof entry !== 'object' ||
        typeof entry.epoch !== 'number' ||
        !Number.isInteger(entry.epoch) ||
        entry.epoch < 1 ||
        !isValidEpochSecretB64(entry.secretB64)
      ) {
        continue
      }
      epochHistoryMap.set(entry.epoch, {
        epoch: entry.epoch,
        secretB64: entry.secretB64,
        startedAt:
          typeof entry.startedAt === 'number' && Number.isFinite(entry.startedAt)
            ? Math.trunc(entry.startedAt)
            : 0,
      })
    }
  }
  const epochHistory = Array.from(epochHistoryMap.values()).sort((a, b) => a.epoch - b.epoch)
  if (!epochHistoryMap.has(epoch)) return null

  const deletedMessageIds = Array.isArray(r.deletedMessageIds)
    ? Array.from(
        new Set(
          r.deletedMessageIds
            .filter((x): x is string => typeof x === 'string' && x.trim().length > 0)
            .map((x) => x.trim())
        )
      ).slice(-MAX_V2_DELETED_IDS)
    : []

  const messageEdits: Record<string, GroupMessageEditRecord> = {}
  if (r.messageEdits && typeof r.messageEdits === 'object') {
    const entries = Object.entries(r.messageEdits).slice(-MAX_V2_MESSAGE_EDITS)
    for (const [msgId, rec] of entries) {
      const cleanMsgId = msgId.trim()
      if (!cleanMsgId || !rec || typeof rec !== 'object') continue
      const editedBy = normalizePubkey(rec.editedBy)
      if (!editedBy || typeof rec.text !== 'string') continue
      messageEdits[cleanMsgId] = {
        text: rec.text.slice(0, 8000),
        editedAt:
          typeof rec.editedAt === 'number' && Number.isFinite(rec.editedAt)
            ? Math.trunc(rec.editedAt)
            : 0,
        editedBy,
      }
    }
  }

  const banReasons: Record<string, string> = {}
  if (r.banReasons && typeof r.banReasons === 'object') {
    for (const [rawPk, reason] of Object.entries(r.banReasons)) {
      const pk = normalizePubkey(rawPk)
      if (pk && bannedSet.has(pk) && typeof reason === 'string' && reason.trim()) {
        banReasons[pk] = reason.trim().slice(0, 160)
      }
    }
  }

  const VALID_AUDIT_ACTIONS = new Set<GroupAuditAction>([
    'create',
    'rotate_key',
    'upgrade_v2',
    'update_meta',
    'add_channel',
    'remove_channel',
    'create_role',
    'update_role',
    'delete_role',
    'assign_role',
    'add_member',
    'join_invite',
    'leave',
    'kick',
    'ban',
    'unban',
    'mute',
    'unmute',
    'edit_message',
    'delete_message',
    'create_invite',
    'revoke_invite',
    'update_policy',
  ])

  const auditLog: GroupAuditEntry[] = Array.isArray(r.auditLog)
    ? r.auditLog
        .filter(
          (a): a is GroupAuditEntry =>
            Boolean(
              a &&
                typeof a === 'object' &&
                typeof a.id === 'string' &&
                typeof a.action === 'string' &&
                VALID_AUDIT_ACTIONS.has(a.action as GroupAuditAction) &&
                normalizePubkey(a.actorPubkey)
            )
        )
        .map((a) => ({
          id: a.id.trim().slice(0, 32),
          at: typeof a.at === 'number' && Number.isFinite(a.at) ? Math.trunc(a.at) : 0,
          actorPubkey: normalizePubkey(a.actorPubkey)!,
          action: a.action,
          targetPubkey: normalizePubkey(a.targetPubkey) ?? undefined,
          detail: typeof a.detail === 'string' ? a.detail.trim().slice(0, 160) : undefined,
        }))
        .slice(-MAX_V2_AUDIT_LOG)
    : []

  const rawPolicy = r.rotationPolicy
  const rotationPolicy: GroupRotationPolicy = {
    maxAgeDays:
      rawPolicy && typeof rawPolicy.maxAgeDays === 'number' && Number.isFinite(rawPolicy.maxAgeDays)
        ? Math.max(0, Math.min(365, Math.trunc(rawPolicy.maxAgeDays)))
        : DEFAULT_ROTATION_POLICY_V2.maxAgeDays,
    maxMessages:
      rawPolicy && typeof rawPolicy.maxMessages === 'number' && Number.isFinite(rawPolicy.maxMessages)
        ? Math.max(0, Math.min(100_000, Math.trunc(rawPolicy.maxMessages)))
        : DEFAULT_ROTATION_POLICY_V2.maxMessages,
    autoRotateOnKick:
      rawPolicy && typeof rawPolicy.autoRotateOnKick === 'boolean'
        ? rawPolicy.autoRotateOnKick
        : DEFAULT_ROTATION_POLICY_V2.autoRotateOnKick,
    autoRotateOnInviteRevoke:
      rawPolicy && typeof rawPolicy.autoRotateOnInviteRevoke === 'boolean'
        ? rawPolicy.autoRotateOnInviteRevoke
        : DEFAULT_ROTATION_POLICY_V2.autoRotateOnInviteRevoke,
    autoRotateOnRoleDowngrade:
      rawPolicy && typeof rawPolicy.autoRotateOnRoleDowngrade === 'boolean'
        ? rawPolicy.autoRotateOnRoleDowngrade
        : DEFAULT_ROTATION_POLICY_V2.autoRotateOnRoleDowngrade,
  }

  const rawPicture = typeof r.picture === 'string' ? r.picture.trim() : ''
  const picture = hasUploadedGroupPicture(rawPicture) ? rawPicture : undefined

  const createdAt =
    typeof r.createdAt === 'number' && Number.isFinite(r.createdAt) ? Math.trunc(r.createdAt) : 0
  const updatedAt =
    typeof r.updatedAt === 'number' && Number.isFinite(r.updatedAt)
      ? Math.trunc(r.updatedAt)
      : createdAt
  const epochStartedAt =
    typeof r.epochStartedAt === 'number' && Number.isFinite(r.epochStartedAt)
      ? Math.trunc(r.epochStartedAt)
      : updatedAt

  return {
    v: 2,
    id,
    founderPubkey,
    epoch,
    rev,
    prevEventId: typeof r.prevEventId === 'string' && r.prevEventId.trim() ? r.prevEventId.trim() : undefined,
    epochStartedAt,
    epochMessageCountHint:
      typeof r.epochMessageCountHint === 'number' && Number.isFinite(r.epochMessageCountHint)
        ? Math.max(0, Math.trunc(r.epochMessageCountHint))
        : undefined,
    name,
    description: typeof r.description === 'string' ? r.description.trim().slice(0, 200) : '',
    icon: getGroupSpecifier(name, typeof r.icon === 'string' ? r.icon : undefined),
    ...(picture ? { picture } : {}),
    accentColor:
      typeof r.accentColor === 'string' && HEX_COLOR_RE.test(r.accentColor.trim())
        ? r.accentColor.trim()
        : DEFAULT_ACCENT_COLOR,
    channels,
    relays: relays.length > 0 ? relays : [...CORE_DM_RELAYS],
    roles: roleList,
    members,
    bannedPubkeys: Array.from(bannedSet),
    ...(Object.keys(banReasons).length > 0 ? { banReasons } : {}),
    invites,
    deletedMessageIds,
    ...(Object.keys(messageEdits).length > 0 ? { messageEdits } : {}),
    auditLog,
    rotationPolicy,
    epochHistory,
    createdAt,
    updatedAt,
    updatedBy,
  }
}

export interface StateTransitionValidationResult {
  ok: boolean
  reason?: string
}

export function validateStateTransition(
  prevState: SecureGroupStateV2 | null,
  nextState: SecureGroupStateV2,
  actorPubkey: string,
  nowSec = Math.floor(Date.now() / 1000)
): StateTransitionValidationResult {
  const actor = normalizePubkey(actorPubkey)
  if (!actor) return { ok: false, reason: 'Invalid actor pubkey.' }

  const founder = nextState.founderPubkey.toLowerCase()
  const founderMember = getMemberRecord(nextState, founder)
  if (!founderMember || founderMember.roleId !== 'founder') {
    return { ok: false, reason: 'Founder must remain in the group with the founder role.' }
  }
  if (nextState.bannedPubkeys.some((p) => p.toLowerCase() === founder)) {
    return { ok: false, reason: 'Founder cannot be banned.' }
  }
  if (founderMember.mutedUntil && founderMember.mutedUntil > 0) {
    return { ok: false, reason: 'Founder cannot be muted.' }
  }
  const founderRoleNext = getRoleById(nextState, 'founder')
  if (!founderRoleNext || founderRoleNext.rank !== 1000) {
    return { ok: false, reason: 'Founder system role is immutable.' }
  }

  const nextEpochEntry = nextState.epochHistory.find((e) => e.epoch === nextState.epoch)
  if (!nextEpochEntry || !isValidEpochSecretB64(nextEpochEntry.secretB64)) {
    return { ok: false, reason: 'Missing valid current epoch secret in epochHistory.' }
  }

  if (!prevState) {
    if (actor !== founder) {
      return { ok: false, reason: 'Only the group founder can sign the genesis epoch.' }
    }
    if (nextState.epoch < 1 || nextState.rev < 1) {
      return { ok: false, reason: 'Genesis epoch and revision must be >= 1.' }
    }
    return { ok: true }
  }

  if (nextState.id !== prevState.id || founder !== prevState.founderPubkey.toLowerCase()) {
    return { ok: false, reason: 'Group ID and founder pubkey are immutable.' }
  }
  if (nextState.epoch < prevState.epoch) {
    return { ok: false, reason: 'Epoch cannot decrease.' }
  }
  if (nextState.epoch === prevState.epoch && nextState.rev <= prevState.rev) {
    return { ok: false, reason: 'Revision must increase within the same epoch.' }
  }

  // Verify monotonic epochHistory preserving every prior epoch secret verbatim
  const nextHistoryMap = new Map(nextState.epochHistory.map((e) => [e.epoch, e.secretB64]))
  for (const prevEntry of prevState.epochHistory) {
    if (prevEntry.epoch <= prevState.epoch) {
      if (nextHistoryMap.get(prevEntry.epoch) !== prevEntry.secretB64) {
        return { ok: false, reason: `Epoch ${prevEntry.epoch} secret cannot be modified or dropped.` }
      }
    }
  }
  if (nextState.epoch > prevState.epoch) {
    const prevSecret = prevState.epochHistory.find((e) => e.epoch === prevState.epoch)?.secretB64
    if (prevSecret && nextEpochEntry.secretB64 === prevSecret) {
      return { ok: false, reason: 'Rotated epoch must use a fresh epoch secret.' }
    }
  }

  const isFounder = actor === founder
  const actorRole = getMemberEffectiveRole(prevState, actor)
  if (!isFounder && !actorRole) {
    return { ok: false, reason: 'Actor is not an active member in the previous canonical state.' }
  }
  const actorRank = isFounder ? 1000 : actorRole!.rank
  const actorPerms = getMemberPermissions(prevState, actor, nowSec)
  const rotated = nextState.epoch > prevState.epoch

  // 1. Metadata diff
  const metaChanged =
    prevState.name !== nextState.name ||
    prevState.description !== nextState.description ||
    prevState.icon !== nextState.icon ||
    (prevState.picture ?? '') !== (nextState.picture ?? '') ||
    prevState.accentColor.toLowerCase() !== nextState.accentColor.toLowerCase() ||
    JSON.stringify(prevState.relays) !== JSON.stringify(nextState.relays)
  if (metaChanged && !actorPerms.manageMetadata) {
    return { ok: false, reason: 'Actor lacks manageMetadata permission.' }
  }

  // 2. Channels diff
  if (canonicalizeChannelsForCompare(prevState.channels) !== canonicalizeChannelsForCompare(nextState.channels)) {
    if (!actorPerms.manageChannels) {
      return { ok: false, reason: 'Actor lacks manageChannels permission.' }
    }
  }

  // 3. Roles diff
  const prevRoleMap = new Map(prevState.roles.map((r) => [r.id, r]))
  const nextRoleMap = new Map(nextState.roles.map((r) => [r.id, r]))
  for (const [roleId, prevRole] of prevRoleMap) {
    const nextRole = nextRoleMap.get(roleId)
    if (!nextRole) {
      if (roleId === 'founder' || prevRole.isSystem) {
        return { ok: false, reason: `System role "${roleId}" cannot be deleted.` }
      }
      if (!canActorManageRole(prevState, actor, prevRole.rank)) {
        return { ok: false, reason: `Actor cannot delete role "${roleId}".` }
      }
    } else if (canonicalizeRoleForCompare(prevRole) !== canonicalizeRoleForCompare(nextRole)) {
      if (roleId === 'founder') {
        return { ok: false, reason: 'Founder role cannot be modified.' }
      }
      if (
        !canActorManageRole(prevState, actor, prevRole.rank) ||
        !canActorManageRole(prevState, actor, nextRole.rank)
      ) {
        return { ok: false, reason: `Actor cannot edit role "${roleId}" at or above own rank.` }
      }
    }
  }
  for (const [roleId, nextRole] of nextRoleMap) {
    if (!prevRoleMap.has(roleId)) {
      if (!canActorManageRole(prevState, actor, nextRole.rank)) {
        return { ok: false, reason: `Actor cannot create role "${roleId}" at or above own rank.` }
      }
    }
  }

  // 4. Members & Bans diff
  const prevMemberMap = new Map(prevState.members.map((m) => [m.pubkey.toLowerCase(), m]))
  const nextMemberMap = new Map(nextState.members.map((m) => [m.pubkey.toLowerCase(), m]))
  const prevBanSet = new Set(prevState.bannedPubkeys.map((p) => p.toLowerCase()))
  const nextBanSet = new Set(nextState.bannedPubkeys.map((p) => p.toLowerCase()))

  const prevAuditIds = new Set(prevState.auditLog.map((a) => a.id))
  const newLeaveTargetPks = new Set(
    nextState.auditLog
      .filter((a) => !prevAuditIds.has(a.id) && a.action === 'leave' && a.targetPubkey)
      .map((a) => a.targetPubkey!.toLowerCase())
  )

  let mandatoryRotationTriggered = false
  let leaveRotationAllowed = false
  let roleDowngraded = false

  for (const [pk, prevMember] of prevMemberMap) {
    const nextMember = nextMemberMap.get(pk)
    if (!nextMember) {
      if (pk === founder) return { ok: false, reason: 'Founder cannot be removed.' }
      const isVoluntaryLeaveRemoval = newLeaveTargetPks.has(pk) && !nextBanSet.has(pk)
      if (isVoluntaryLeaveRemoval) {
        if (
          (!actorPerms.kickBan && !actorPerms.manageRoles && !actorPerms.invite) ||
          !canActorManageTarget(prevState, actor, pk)
        ) {
          return { ok: false, reason: `Actor lacks permission to process leave for ${pk.slice(0, 8)}.` }
        }
        leaveRotationAllowed = true
        if (prevState.rotationPolicy.autoRotateOnKick) {
          mandatoryRotationTriggered = true
        }
        continue
      }
      if (!actorPerms.kickBan || !canActorManageTarget(prevState, actor, pk)) {
        return { ok: false, reason: `Actor lacks permission to remove member ${pk.slice(0, 8)}.` }
      }
      mandatoryRotationTriggered = true
      continue
    }

    if (prevMember.roleId !== nextMember.roleId) {
      if (pk === founder) return { ok: false, reason: 'Founder role cannot be reassigned.' }
      if (!canActorManageTarget(prevState, actor, pk)) {
        return { ok: false, reason: `Actor cannot reassign role for ${pk.slice(0, 8)}.` }
      }
      const nextAssignedRole = getRoleById(nextState, nextMember.roleId)
      if (!nextAssignedRole || nextAssignedRole.rank >= actorRank || nextMember.roleId === 'founder') {
        return { ok: false, reason: 'Cannot assign a role at or above actor rank.' }
      }
      const prevAssignedRole = getRoleById(prevState, prevMember.roleId)
      const isPureMuteToggle =
        nextMember.roleId === 'muted' ||
        (prevMember.roleId === 'muted' && nextMember.roleId === 'member')
      if (isPureMuteToggle) {
        if (!actorPerms.muteMembers && !actorPerms.manageRoles) {
          return { ok: false, reason: 'Actor lacks muteMembers or manageRoles permission.' }
        }
      } else if (!actorPerms.manageRoles) {
        return { ok: false, reason: 'Actor lacks manageRoles permission to change member roles.' }
      }
      if (prevAssignedRole && nextAssignedRole.rank < prevAssignedRole.rank) {
        roleDowngraded = true
      }
    }

    const prevMute = prevMember.mutedUntil ?? null
    const nextMute = nextMember.mutedUntil ?? null
    if (prevMute !== nextMute) {
      if (pk === founder) return { ok: false, reason: 'Founder cannot be muted.' }
      if (!actorPerms.muteMembers || !canActorManageTarget(prevState, actor, pk)) {
        return { ok: false, reason: 'Actor lacks muteMembers permission for this target.' }
      }
    }
  }

  for (const [pk, nextMember] of nextMemberMap) {
    if (!prevMemberMap.has(pk)) {
      if (nextBanSet.has(pk)) {
        return { ok: false, reason: 'Banned member cannot simultaneously be in active roster.' }
      }
      if (!actorPerms.invite && !actorPerms.manageRoles) {
        return { ok: false, reason: 'Actor lacks invite permission to add members.' }
      }
      const assignedRole = getRoleById(nextState, nextMember.roleId)
      if (!assignedRole || assignedRole.rank >= actorRank || nextMember.roleId === 'founder') {
        return { ok: false, reason: 'Cannot add a member with a role at or above actor rank.' }
      }
    }
  }

  for (const pk of nextBanSet) {
    if (!prevBanSet.has(pk)) {
      if (pk === founder) return { ok: false, reason: 'Founder cannot be banned.' }
      if (!actorPerms.kickBan || !canActorManageTarget(prevState, actor, pk)) {
        return { ok: false, reason: `Actor lacks permission to ban ${pk.slice(0, 8)}.` }
      }
      mandatoryRotationTriggered = true
    }
  }

  for (const pk of prevBanSet) {
    if (!nextBanSet.has(pk)) {
      if (!actorPerms.kickBan) {
        return { ok: false, reason: 'Actor lacks kickBan permission to unban members.' }
      }
    }
  }

  // 5. Invites diff
  const prevInvMap = new Map(prevState.invites.map((i) => [i.id, i]))
  const nextInvMap = new Map(nextState.invites.map((i) => [i.id, i]))
  for (const [invId, prevInv] of prevInvMap) {
    const nextInv = nextInvMap.get(invId)
    if (!nextInv) {
      if (!prevInv.revokedAt) {
        if (!actorPerms.invite && !actorPerms.kickBan) {
          return { ok: false, reason: 'Actor lacks permission to remove an active invite.' }
        }
        mandatoryRotationTriggered = true
      }
      continue
    }
    const newlyRevoked = !prevInv.revokedAt && Boolean(nextInv.revokedAt)
    if (newlyRevoked) {
      if (!actorPerms.invite && !actorPerms.kickBan) {
        return { ok: false, reason: 'Actor lacks permission to revoke invites.' }
      }
      if (nextInv.secretB64) {
        return { ok: false, reason: 'Revoked invite must wipe secretB64.' }
      }
      mandatoryRotationTriggered = true
    } else if (prevInv.revokedAt && !nextInv.revokedAt) {
      return { ok: false, reason: 'Revoked invites cannot be un-revoked.' }
    } else if (JSON.stringify(prevInv.usedBy) !== JSON.stringify(nextInv.usedBy)) {
      if (!actorPerms.invite && !actorPerms.manageRoles) {
        return { ok: false, reason: 'Actor lacks invite permission to enroll invitees.' }
      }
    }
  }
  for (const [invId, nextInv] of nextInvMap) {
    if (!prevInvMap.has(invId)) {
      if (!actorPerms.invite) {
        return { ok: false, reason: 'Actor lacks invite permission to create invites.' }
      }
      const invRole = getRoleById(nextState, nextInv.roleId)
      if (!invRole || invRole.rank >= actorRank || nextInv.roleId === 'founder') {
        return { ok: false, reason: 'Invite role rank must be strictly below actor rank.' }
      }
    }
  }

  // 6. Message deletion tombstones & edits
  const prevDelSet = new Set(prevState.deletedMessageIds)
  for (const id of nextState.deletedMessageIds) {
    if (!prevDelSet.has(id) && !actorPerms.deleteMessages) {
      return { ok: false, reason: 'Actor lacks deleteMessages permission for state tombstones.' }
    }
  }
  const prevEdits = prevState.messageEdits ?? {}
  const nextEdits = nextState.messageEdits ?? {}
  for (const [msgId, editRec] of Object.entries(nextEdits)) {
    const prevRec = prevEdits[msgId]
    if (
      !prevRec ||
      prevRec.text !== editRec.text ||
      prevRec.editedAt !== editRec.editedAt ||
      prevRec.editedBy !== editRec.editedBy
    ) {
      if (editRec.editedBy.toLowerCase() !== actor) {
        return { ok: false, reason: 'Only the original author can edit their own messages.' }
      }
    }
  }

  // 7. Rotation policy diff
  if (JSON.stringify(prevState.rotationPolicy) !== JSON.stringify(nextState.rotationPolicy)) {
    if (!actorPerms.rotateKeys && !actorPerms.manageMetadata) {
      return { ok: false, reason: 'Actor lacks permission to update key rotation policy.' }
    }
  }

  // 8. Mandatory epoch rotation enforcement on member removal/ban or invite revocation
  if (mandatoryRotationTriggered && !rotated) {
    return {
      ok: false,
      reason: 'Epoch must advance (key rotation required) when removing/banning members or revoking invites.',
    }
  }
  if (
    rotated &&
    !mandatoryRotationTriggered &&
    !roleDowngraded &&
    !leaveRotationAllowed &&
    !actorPerms.rotateKeys
  ) {
    return { ok: false, reason: 'Actor lacks rotateKeys permission.' }
  }

  return { ok: true }
}

export interface EpochCandidateMeta {
  eventId: string
  createdAt: number
  authorPubkey: string
  epoch: number
  rev: number
}

/**
 * Deterministic total order for concurrent multi-admin Epoch Bundle events.
 * Returns `< 0` when `a` wins over `b` (so `.sort((a, b) => compareEpochCandidates(a, b, base))[0]`
 * is always the unique canonical winner across all relays and clients).
 * Order: epoch DESC -> rev DESC -> actor rank DESC -> created_at ASC -> event.id ASC.
 */
export function compareEpochCandidates(
  a: EpochCandidateMeta,
  b: EpochCandidateMeta,
  baseState: SecureGroupStateV2 | null
): number {
  if (a.epoch !== b.epoch) return b.epoch - a.epoch
  if (a.rev !== b.rev) return b.rev - a.rev
  const rankA = baseState ? (getMemberEffectiveRole(baseState, a.authorPubkey)?.rank ?? 0) : 0
  const rankB = baseState ? (getMemberEffectiveRole(baseState, b.authorPubkey)?.rank ?? 0) : 0
  if (rankA !== rankB) return rankB - rankA
  if (a.createdAt !== b.createdAt) return a.createdAt - b.createdAt
  return a.eventId < b.eventId ? -1 : a.eventId > b.eventId ? 1 : 0
}

/* --------------------------------------------------------------------------
   State Encryption, Epoch Bundle Event, Blossom Offload & Keybox Shards
   -------------------------------------------------------------------------- */

export async function encryptStateV2(
  epochSecretBytes: Uint8Array,
  state: SecureGroupStateV2
): Promise<string> {
  const stateKey = deriveStateKey(epochSecretBytes, state.id, state.epoch)
  const aad = utf8Encoder.encode(`ag2:state:${state.id}:${state.epoch}:${state.rev}`)
  const plainBytes = utf8Encoder.encode(JSON.stringify(state))
  const combined = await aesGcmEncryptRaw(stateKey, plainBytes, aad)
  return base64UrlEncodeV2(combined)
}

export async function decryptStateV2(
  epochSecretBytes: Uint8Array,
  groupId: string,
  epoch: number,
  rev: number,
  stateCiphertext: string
): Promise<SecureGroupStateV2 | null> {
  const combined = base64UrlDecodeV2(stateCiphertext)
  if (!combined) return null
  const stateKey = deriveStateKey(epochSecretBytes, groupId, epoch)
  const aad = utf8Encoder.encode(`ag2:state:${groupId.trim()}:${Math.trunc(epoch)}:${Math.trunc(rev)}`)
  const plainBytes = await aesGcmDecryptRaw(stateKey, combined, aad)
  if (!plainBytes) return null
  try {
    const parsed = JSON.parse(utf8Decoder.decode(plainBytes)) as unknown
    const clean = sanitizeSecureGroupStateV2(parsed)
    if (!clean || clean.id !== groupId.trim() || clean.epoch !== epoch || clean.rev !== rev) {
      return null
    }
    return clean
  } catch {
    return null
  }
}

export interface EpochBundleEnvelopeV2 {
  v: 2
  epoch: number
  rev: number
  prevEventId?: string
  ephPk: string
  issuedAt: number
  slots?: Record<string, string>
  blobUrls?: string[]
  blobSha256?: string
  shardCount?: number
  stateCiphertext?: string
}

export interface EpochKeyboxShardEnvelopeV2 {
  v: 2
  epoch: number
  rev: number
  shardIndex: number
  shardCount: number
  slots: Record<string, string>
}

export interface V2EpochBundlePackage {
  epochTemplate: EventTemplate
  shardTemplates: EventTemplate[]
  envelope: EpochBundleEnvelopeV2
  offloadedToBlossom: boolean
  slotCount: number
}

export async function buildV2EpochBundlePackage(opts: {
  state: SecureGroupStateV2
  epochSecretBytes: Uint8Array
  authorPubkey: string
  blossomServers?: readonly string[]
  signBlossomAuth?: (template: EventTemplate) => Promise<NostrEvent>
  uploadBlob?: typeof uploadBlobToBlossom
  nowSec?: number
}): Promise<V2EpochBundlePackage> {
  const { state, epochSecretBytes } = opts
  const authorPk = normalizePubkey(opts.authorPubkey)
  if (!authorPk) throw new Error('Valid 64-char hex authorPubkey is required for Epoch Bundle.')
  const nowSec = Math.trunc(opts.nowSec ?? Math.floor(Date.now() / 1000))

  const bannedSet = new Set(state.bannedPubkeys.map((p) => p.toLowerCase()))
  const activeMemberPubkeys = state.members
    .map((m) => m.pubkey.toLowerCase())
    .filter((pk) => !bannedSet.has(pk))

  const activeInvites = state.invites.filter((inv) => {
    if (inv.revokedAt || !inv.secretB64) return false
    if (inv.expiresAt && inv.expiresAt <= nowSec) return false
    if (inv.maxUses && inv.usedBy.length >= inv.maxUses) return false
    return true
  })

  const { ephPk, slots, slotCount } = await buildEpochLockboxes({
    groupId: state.id,
    epoch: state.epoch,
    epochSecretBytes,
    memberPubkeys: activeMemberPubkeys,
    activeInvites,
  })

  const stateCiphertext = await encryptStateV2(epochSecretBytes, state)
  const stateTag = getV2StateTag(state.id, state.founderPubkey)
  const epochDTag = getV2EpochDTag(state.id, state.epoch, authorPk)

  let offloadedToBlossom = false
  const shardTemplates: EventTemplate[] = []
  let envelope: EpochBundleEnvelopeV2

  if (slotCount <= INLINE_LOCKBOX_THRESHOLD) {
    envelope = {
      v: 2,
      epoch: state.epoch,
      rev: state.rev,
      ...(state.prevEventId ? { prevEventId: state.prevEventId } : {}),
      ephPk,
      issuedAt: nowSec,
      slots,
      stateCiphertext,
    }
  } else {
    const blobBytes = utf8Encoder.encode(
      JSON.stringify({
        v: 2,
        epoch: state.epoch,
        rev: state.rev,
        slots,
        stateCiphertext,
      })
    )
    const blobSha256 = computeSha256Hex(blobBytes)
    const blobUrls: string[] = []
    const uploader = opts.uploadBlob ?? uploadBlobToBlossom

    if (opts.blossomServers && opts.blossomServers.length > 0 && opts.signBlossomAuth) {
      const cleanServers = Array.from(
        new Set(
          opts.blossomServers
            .map((s) => normalizeBlossomServerUrl(s))
            .filter((s): s is string => s !== null)
        )
      )
      if (cleanServers.length > 0) {
        try {
          const primary = await uploader({
            bytes: blobBytes,
            mime: 'application/octet-stream',
            servers: cleanServers,
            signAuthEvent: opts.signBlossomAuth,
            precomputedSha256: blobSha256,
          })
          if (primary.url) blobUrls.push(primary.url)
          // Best-effort secondary mirror for redundancy
          const remaining = cleanServers.filter((s) => s !== primary.server)
          if (remaining.length > 0) {
            try {
              const mirror = await uploader({
                bytes: blobBytes,
                mime: 'application/octet-stream',
                servers: remaining,
                signAuthEvent: opts.signBlossomAuth,
                precomputedSha256: blobSha256,
              })
              if (mirror.url && !blobUrls.includes(mirror.url)) {
                blobUrls.push(mirror.url)
              }
            } catch {
              // Primary mirror already succeeded
            }
          }
        } catch {
          // Fall through cleanly to automatic Nostr keybox shard fallback
        }
      }
    }

    if (blobUrls.length > 0) {
      offloadedToBlossom = true
      envelope = {
        v: 2,
        epoch: state.epoch,
        rev: state.rev,
        ...(state.prevEventId ? { prevEventId: state.prevEventId } : {}),
        ephPk,
        issuedAt: nowSec,
        blobUrls,
        blobSha256,
      }
    } else {
      // Automatic chunked Nostr kind:30078 keybox shard fallback
      const entries = Object.entries(slots)
      const shardCount = Math.max(1, Math.ceil(entries.length / SHARD_SLOT_BATCH_SIZE))
      const shardTag = getV2ShardTag(state.id, state.founderPubkey, state.epoch)
      for (let idx = 0; idx < shardCount; idx += 1) {
        const chunk: Record<string, string> = {}
        for (const [k, v] of entries.slice(
          idx * SHARD_SLOT_BATCH_SIZE,
          (idx + 1) * SHARD_SLOT_BATCH_SIZE
        )) {
          chunk[k] = v
        }
        const shardPayload: EpochKeyboxShardEnvelopeV2 = {
          v: 2,
          epoch: state.epoch,
          rev: state.rev,
          shardIndex: idx,
          shardCount,
          slots: chunk,
        }
        shardTemplates.push({
          kind: KIND_GROUP_V2_SHARD,
          created_at: nowSec,
          tags: [
            ['d', getV2ShardDTag(state.id, state.epoch, authorPk, idx)],
            ['t', shardTag],
          ],
          content: JSON.stringify(shardPayload),
        })
      }
      envelope = {
        v: 2,
        epoch: state.epoch,
        rev: state.rev,
        ...(state.prevEventId ? { prevEventId: state.prevEventId } : {}),
        ephPk,
        issuedAt: nowSec,
        shardCount,
        stateCiphertext,
      }
    }
  }

  const epochTemplate: EventTemplate = {
    kind: KIND_GROUP_V2_EPOCH,
    created_at: nowSec,
    tags: [
      ['d', epochDTag],
      ['t', stateTag],
    ],
    content: JSON.stringify(envelope),
  }

  return {
    epochTemplate,
    shardTemplates,
    envelope,
    offloadedToBlossom,
    slotCount,
  }
}

export interface ParsedEpochBundleEvent {
  event: NostrEvent
  groupId: string
  authorPubkey: string
  envelope: EpochBundleEnvelopeV2
}

export function parseV2EpochBundleEvent(
  event: NostrEvent,
  expectedGroupId?: string,
  opts?: { skipVerify?: boolean }
): ParsedEpochBundleEvent | null {
  if (!event || event.kind !== KIND_GROUP_V2_EPOCH) return null
  const d = getTagValue(event.tags, 'd')
  if (!d || !d.startsWith('ag2:ep:')) return null
  const parts = d.split(':')
  // Format: ag2:ep:<groupId>:<epoch>:<authorPrefix>
  if (parts.length !== 5) return null
  const groupId = parts[2].trim()
  const epochFromTag = Number.parseInt(parts[3], 10)
  const authorPrefix = parts[4].trim().toLowerCase()
  const authorPubkey = normalizePubkey(event.pubkey)
  if (!groupId || !authorPubkey || !Number.isInteger(epochFromTag) || epochFromTag < 1) return null
  if (!authorPubkey.startsWith(authorPrefix)) return null
  if (expectedGroupId && groupId !== expectedGroupId.trim()) return null
  if (!opts?.skipVerify && !verifyCleanNostrEvent(event)) return null

  let parsed: Partial<EpochBundleEnvelopeV2>
  try {
    parsed = JSON.parse(event.content) as Partial<EpochBundleEnvelopeV2>
  } catch {
    return null
  }
  if (!parsed || parsed.v !== 2) return null
  const ephPk = normalizePubkey(parsed.ephPk)
  if (
    !ephPk ||
    typeof parsed.epoch !== 'number' ||
    parsed.epoch !== epochFromTag ||
    typeof parsed.rev !== 'number' ||
    !Number.isInteger(parsed.rev) ||
    parsed.rev < 1
  ) {
    return null
  }

  const slots =
    parsed.slots && typeof parsed.slots === 'object' && !Array.isArray(parsed.slots)
      ? (parsed.slots as Record<string, string>)
      : undefined
  const blobUrls = Array.isArray(parsed.blobUrls)
    ? parsed.blobUrls
        .filter((u): u is string => typeof u === 'string')
        .map((u) => normalizeBlossomServerUrl(u))
        .filter((u): u is string => u !== null)
    : undefined
  const blobSha256 =
    typeof parsed.blobSha256 === 'string' && HEX64_RE.test(parsed.blobSha256.trim())
      ? parsed.blobSha256.trim().toLowerCase()
      : undefined
  const shardCount =
    typeof parsed.shardCount === 'number' && Number.isInteger(parsed.shardCount) && parsed.shardCount >= 1
      ? parsed.shardCount
      : undefined
  const stateCiphertext =
    typeof parsed.stateCiphertext === 'string' && parsed.stateCiphertext.trim().length > 0
      ? parsed.stateCiphertext.trim()
      : undefined

  return {
    event,
    groupId,
    authorPubkey,
    envelope: {
      v: 2,
      epoch: parsed.epoch,
      rev: parsed.rev,
      prevEventId:
        typeof parsed.prevEventId === 'string' && parsed.prevEventId.trim()
          ? parsed.prevEventId.trim()
          : undefined,
      ephPk,
      issuedAt:
        typeof parsed.issuedAt === 'number' && Number.isFinite(parsed.issuedAt)
          ? Math.trunc(parsed.issuedAt)
          : event.created_at,
      ...(slots ? { slots } : {}),
      ...(blobUrls && blobUrls.length > 0 ? { blobUrls } : {}),
      ...(blobSha256 ? { blobSha256 } : {}),
      ...(shardCount ? { shardCount } : {}),
      ...(stateCiphertext ? { stateCiphertext } : {}),
    },
  }
}

export interface ParsedKeyboxShardEvent {
  event: NostrEvent
  groupId: string
  authorPubkey: string
  shard: EpochKeyboxShardEnvelopeV2
}

export function parseV2KeyboxShardEvent(
  event: NostrEvent,
  expectedGroupId?: string,
  expectedEpoch?: number,
  opts?: { skipVerify?: boolean }
): ParsedKeyboxShardEvent | null {
  if (!event || event.kind !== KIND_GROUP_V2_SHARD) return null
  const d = getTagValue(event.tags, 'd')
  if (!d || !d.startsWith('ag2:sh:')) return null
  const parts = d.split(':')
  // Format: ag2:sh:<groupId>:<epoch>:<authorPrefix>:<shardIndex>
  if (parts.length !== 6) return null
  const groupId = parts[2].trim()
  const epochFromTag = Number.parseInt(parts[3], 10)
  const authorPrefix = parts[4].trim().toLowerCase()
  const idxFromTag = Number.parseInt(parts[5], 10)
  const authorPubkey = normalizePubkey(event.pubkey)
  if (
    !groupId ||
    !authorPubkey ||
    !authorPubkey.startsWith(authorPrefix) ||
    !Number.isInteger(epochFromTag) ||
    epochFromTag < 1 ||
    !Number.isInteger(idxFromTag) ||
    idxFromTag < 0
  ) {
    return null
  }
  if (expectedGroupId && groupId !== expectedGroupId.trim()) return null
  if (expectedEpoch !== undefined && epochFromTag !== expectedEpoch) return null
  if (!opts?.skipVerify && !verifyCleanNostrEvent(event)) return null

  let parsed: Partial<EpochKeyboxShardEnvelopeV2>
  try {
    parsed = JSON.parse(event.content) as Partial<EpochKeyboxShardEnvelopeV2>
  } catch {
    return null
  }
  if (
    !parsed ||
    parsed.v !== 2 ||
    parsed.epoch !== epochFromTag ||
    parsed.shardIndex !== idxFromTag ||
    typeof parsed.rev !== 'number' ||
    !Number.isInteger(parsed.rev) ||
    parsed.rev < 1 ||
    typeof parsed.shardCount !== 'number' ||
    !Number.isInteger(parsed.shardCount) ||
    parsed.shardCount < 1 ||
    !parsed.slots ||
    typeof parsed.slots !== 'object' ||
    Array.isArray(parsed.slots)
  ) {
    return null
  }

  return {
    event,
    groupId,
    authorPubkey,
    shard: {
      v: 2,
      epoch: parsed.epoch,
      rev: parsed.rev,
      shardIndex: parsed.shardIndex,
      shardCount: parsed.shardCount,
      slots: parsed.slots as Record<string, string>,
    },
  }
}

async function fetchEpochBlob(url: string, signal?: AbortSignal): Promise<Uint8Array> {
  const controller = new AbortController()
  const abort = () => controller.abort()
  const timer = setTimeout(abort, 7000)
  signal?.addEventListener('abort', abort, { once: true })
  try {
    const res = await fetch(url, { signal: controller.signal, credentials: 'omit', referrerPolicy: 'no-referrer' })
    if (!res.ok || !res.body) throw new Error('Group data unavailable')
    const reader = res.body.getReader()
    const chunks: Uint8Array[] = []
    let size = 0
    while (true) {
      const { done, value } = await reader.read()
      if (done) break
      size += value.byteLength
      if (size > MAX_V2_LOCKBOX_BLOB_BYTES) throw new Error('Group data exceeds the size limit')
      chunks.push(value)
    }
    const bytes = new Uint8Array(size)
    let offset = 0
    for (const chunk of chunks) {
      bytes.set(chunk, offset)
      offset += chunk.length
    }
    return bytes
  } finally {
    abort()
    clearTimeout(timer)
    signal?.removeEventListener('abort', abort)
  }
}

export async function resolveEpochBundlePayload(opts: {
  signal?: AbortSignal
  parsedBundle: ParsedEpochBundleEvent
  shardEvents?: readonly NostrEvent[]
  fetchBytes?: (url: string) => Promise<Uint8Array>
}): Promise<{ slots: Record<string, string>; stateCiphertext: string; incomplete?: boolean } | null> {
  const { parsedBundle } = opts
  const { envelope, groupId, authorPubkey } = parsedBundle

  // 1. Inline payload
  if (envelope.slots && envelope.stateCiphertext) {
    return { slots: envelope.slots, stateCiphertext: envelope.stateCiphertext }
  }

  // 2. Blossom offloaded payload (strictly SHA-256 verified)
  if (envelope.blobUrls && envelope.blobUrls.length > 0 && envelope.blobSha256) {
    const fetcher = opts.fetchBytes ?? ((url: string) => fetchEpochBlob(url, opts.signal))
    for (const rawUrl of new Set(envelope.blobUrls.slice(0, 4))) {
      if (opts.signal?.aborted) return null
      const safeUrl = normalizeBlossomServerUrl(rawUrl)
      if (!safeUrl) continue
      try {
        const bytes = await fetcher(safeUrl)
        if (bytes.byteLength === 0 || bytes.byteLength > MAX_V2_LOCKBOX_BLOB_BYTES) continue
        if (computeSha256Hex(bytes) !== envelope.blobSha256) continue
        const obj = JSON.parse(utf8Decoder.decode(bytes)) as {
          v?: number
          epoch?: number
          rev?: number
          slots?: Record<string, string>
          stateCiphertext?: string
        }
        if (
          obj.v === 2 &&
          obj.epoch === envelope.epoch &&
          obj.rev === envelope.rev &&
          obj.slots &&
          typeof obj.slots === 'object' &&
          typeof obj.stateCiphertext === 'string' &&
          obj.stateCiphertext.length > 0
        ) {
          return { slots: obj.slots, stateCiphertext: obj.stateCiphertext }
        }
      } catch {
        // Try next Blossom mirror
      }
    }
  }

  // 3. Chunked Nostr kind:30078 keybox shard fallback
  if (envelope.shardCount && envelope.stateCiphertext && opts.shardEvents?.length) {
    const mergedSlots: Record<string, string> = {}
    const matchedShards = new Set<number>()
    for (const ev of opts.shardEvents) {
      // Reissued bundles use different encryption keys even when the revision is unchanged.
      if (ev.created_at !== parsedBundle.event.created_at) continue
      const parsedShard = parseV2KeyboxShardEvent(ev, groupId, envelope.epoch)
      if (!parsedShard) continue
      if (parsedShard.authorPubkey !== authorPubkey) continue
      if (parsedShard.shard.rev !== envelope.rev) continue
      if (parsedShard.shard.shardCount !== envelope.shardCount || parsedShard.shard.shardIndex >= envelope.shardCount) continue
      matchedShards.add(parsedShard.shard.shardIndex)
      Object.assign(mergedSlots, parsedShard.shard.slots)
    }
    if (matchedShards.size > 0) {
      return { slots: mergedSlots, stateCiphertext: envelope.stateCiphertext, incomplete: matchedShards.size < envelope.shardCount }
    }
  }

  return null
}

/* --------------------------------------------------------------------------
   Offline-Capable Instant-Join Invite Links (`ag2.`) & Join Enrollments
   -------------------------------------------------------------------------- */

interface CompactV2InvitePayload {
  v: 2
  id: string
  f: string
  iid: string
  is: string
  rs: string[]
  n?: string
}

export function encodeV2InviteLink(
  groupId: string,
  founderPubkey: string,
  relays: readonly string[],
  inviteRecord: Pick<GroupInviteRecord, 'id' | 'secretB64'>,
  hintName?: string
): { code: string; url: string } {
  const cleanFounder = normalizePubkey(founderPubkey)
  if (!cleanFounder) throw new Error('Invalid founder pubkey for v2 invite link.')
  if (!inviteRecord.secretB64 || !isValidEpochSecretB64(inviteRecord.secretB64)) {
    throw new Error('Invite record does not contain a valid active secret.')
  }
  const cleanRelays = Array.from(
    new Set(
      relays
        .map((r) => normalizeRelayUrl(r))
        .filter((r): r is string => r !== null)
    )
  ).slice(0, 5)

  const payload: CompactV2InvitePayload = {
    v: 2,
    id: groupId.trim(),
    f: cleanFounder,
    iid: inviteRecord.id.trim(),
    is: inviteRecord.secretB64,
    rs: cleanRelays.length > 0 ? cleanRelays : [...CORE_DM_RELAYS],
    ...(hintName && hintName.trim() ? { n: hintName.trim().slice(0, 48) } : {}),
  }

  const code = `${INVITE_V2_CODE_PREFIX}${base64UrlEncodeV2(utf8Encoder.encode(JSON.stringify(payload)))}`
  return {
    code,
    url: `${getShareBaseHref()}#invite=${code}`,
  }
}

export function parseV2InviteCode(rawInput: string): ServerInvite | null {
  const trimmed = rawInput.trim()
  if (!trimmed) return null
  const match = trimmed.match(/ag2\.[A-Za-z0-9_-]+/)
  if (!match) return null
  const code = match[0]
  const bytes = base64UrlDecodeV2(code.slice(INVITE_V2_CODE_PREFIX.length))
  if (!bytes) return null
  try {
    const p = JSON.parse(utf8Decoder.decode(bytes)) as Partial<CompactV2InvitePayload>
    if (p.v !== 2 || typeof p.id !== 'string' || !p.id.trim()) return null
    const founderPubkey = normalizePubkey(p.f)
    if (!founderPubkey) return null
    if (typeof p.iid !== 'string' || !p.iid.trim()) return null
    if (!isValidEpochSecretB64(p.is)) return null
    const relays = Array.isArray(p.rs)
      ? Array.from(
          new Set(
            p.rs
              .filter((r): r is string => typeof r === 'string')
              .map((r) => normalizeRelayUrl(r))
              .filter((r): r is string => r !== null)
          )
        )
      : [...CORE_DM_RELAYS]
    const safeRelays = relays.length > 0 ? relays : [...CORE_DM_RELAYS]
    return {
      v: 2,
      kind: 'virtual',
      id: p.id.trim(),
      name: typeof p.n === 'string' && p.n.trim() ? p.n.trim().slice(0, 48) : 'Encrypted Group',
      founderPubkey,
      encrypted: true,
      relays: safeRelays,
      v2Relays: safeRelays,
      inviteId: p.iid.trim(),
      inviteSecret: p.is,
      rawCode: code,
    }
  } catch {
    return null
  }
}

export interface V2JoinEnrollmentPayload {
  v: 2
  groupId: string
  inviteId: string
  joinedEpoch: number
  nicknameHint?: string
  at: number
}

export interface ParsedV2JoinEnrollment {
  eventId: string
  joinerPubkey: string
  groupId: string
  inviteId: string
  joinedEpoch: number
  nicknameHint?: string
  at: number
}

export async function buildV2JoinEnrollmentTemplate(opts: {
  groupId: string
  founderPubkey: string
  epoch: number
  epochSecretBytes: Uint8Array
  inviteId: string
  nicknameHint?: string
  nowSec?: number
}): Promise<EventTemplate> {
  const nowSec = Math.trunc(opts.nowSec ?? Math.floor(Date.now() / 1000))
  const cleanGroupId = opts.groupId.trim()
  const cleanEpoch = Math.trunc(opts.epoch)
  const payload: V2JoinEnrollmentPayload = {
    v: 2,
    groupId: cleanGroupId,
    inviteId: opts.inviteId.trim(),
    joinedEpoch: cleanEpoch,
    ...(opts.nicknameHint?.trim() ? { nicknameHint: opts.nicknameHint.trim().slice(0, 32) } : {}),
    at: nowSec,
  }
  const stateKey = deriveStateKey(opts.epochSecretBytes, cleanGroupId, cleanEpoch)
  const aad = utf8Encoder.encode(`ag2:join:${cleanGroupId}:${cleanEpoch}`)
  const combined = await aesGcmEncryptRaw(stateKey, utf8Encoder.encode(JSON.stringify(payload)), aad)
  return {
    kind: KIND_GROUP_V2_JOIN,
    created_at: nowSec,
    tags: [
      ['d', getV2JoinDTag(cleanGroupId, cleanEpoch)],
      ['t', getV2JoinTag(cleanGroupId, opts.founderPubkey)],
    ],
    content: `${E2EE_V2_MSG_PREFIX}${base64UrlEncodeV2(combined)}`,
  }
}

export async function parseV2JoinEnrollmentEvent(
  event: NostrEvent,
  opts: {
    groupId: string
    epochHistory: readonly GroupEpochSecretEntry[]
    skipVerify?: boolean
  }
): Promise<ParsedV2JoinEnrollment | null> {
  if (!event || event.kind !== KIND_GROUP_V2_JOIN) return null
  if (!event.content.startsWith(E2EE_V2_MSG_PREFIX)) return null
  const d = getTagValue(event.tags, 'd')
  if (!d || !d.startsWith('ag2:join:')) return null
  const parts = d.split(':')
  if (parts.length !== 4) return null
  const groupId = parts[2].trim()
  const epoch = Number.parseInt(parts[3], 10)
  if (!groupId || groupId !== opts.groupId.trim() || !Number.isInteger(epoch) || epoch < 1) {
    return null
  }
  const joinerPubkey = normalizePubkey(event.pubkey)
  if (!joinerPubkey) return null
  if (!opts.skipVerify && !verifyCleanNostrEvent(event)) return null

  const entry = opts.epochHistory.find((e) => e.epoch === epoch)
  if (!entry) return null
  const secretBytes = base64UrlDecodeV2(entry.secretB64)
  if (!secretBytes || secretBytes.length !== 32) return null

  const combined = base64UrlDecodeV2(event.content.slice(E2EE_V2_MSG_PREFIX.length))
  if (!combined) return null
  const stateKey = deriveStateKey(secretBytes, groupId, epoch)
  const aad = utf8Encoder.encode(`ag2:join:${groupId}:${epoch}`)
  const plainBytes = await aesGcmDecryptRaw(stateKey, combined, aad)
  if (!plainBytes) return null

  try {
    const p = JSON.parse(utf8Decoder.decode(plainBytes)) as Partial<V2JoinEnrollmentPayload> & {
      type?: unknown
    }
    if (
      p.v !== 2 ||
      p.type === 'leave' ||
      p.groupId !== groupId ||
      p.joinedEpoch !== epoch ||
      typeof p.inviteId !== 'string' ||
      !p.inviteId.trim()
    ) {
      return null
    }
    return {
      eventId: event.id,
      joinerPubkey,
      groupId,
      inviteId: p.inviteId.trim(),
      joinedEpoch: epoch,
      nicknameHint: typeof p.nicknameHint === 'string' ? p.nicknameHint.trim().slice(0, 32) : undefined,
      at: typeof p.at === 'number' && Number.isFinite(p.at) ? Math.trunc(p.at) : event.created_at,
    }
  } catch {
    return null
  }
}

export interface V2LeaveNoticePayload {
  v: 2
  type: 'leave'
  groupId: string
  epoch: number
  nicknameHint?: string
  leftAt: number
}

export interface ParsedV2LeaveNotice {
  event: NostrEvent
  groupId: string
  memberPubkey: string
  epoch: number
  nicknameHint?: string
  leftAt: number
}

export async function buildV2LeaveNoticeTemplate(opts: {
  groupId: string
  founderPubkey: string
  epoch: number
  epochSecretBytes: Uint8Array
  memberPubkey: string
  nicknameHint?: string
  nowSec?: number
}): Promise<EventTemplate> {
  const nowSec = Math.trunc(opts.nowSec ?? Math.floor(Date.now() / 1000))
  const cleanGroupId = opts.groupId.trim()
  const cleanEpoch = Math.trunc(opts.epoch)
  const cleanMemberPk = normalizePubkey(opts.memberPubkey)
  if (!cleanGroupId || !cleanMemberPk || !Number.isInteger(cleanEpoch) || cleanEpoch < 1) {
    throw new Error('Invalid parameters for v2 leave notice.')
  }
  const payload: V2LeaveNoticePayload = {
    v: 2,
    type: 'leave',
    groupId: cleanGroupId,
    epoch: cleanEpoch,
    ...(opts.nicknameHint?.trim() ? { nicknameHint: opts.nicknameHint.trim().slice(0, 32) } : {}),
    leftAt: nowSec,
  }
  const stateKey = deriveStateKey(opts.epochSecretBytes, cleanGroupId, cleanEpoch)
  const aad = utf8Encoder.encode(`ag2:leave:${cleanGroupId}:${cleanMemberPk}:${cleanEpoch}`)
  const combined = await aesGcmEncryptRaw(stateKey, utf8Encoder.encode(JSON.stringify(payload)), aad)
  return {
    kind: KIND_GROUP_V2_JOIN,
    created_at: nowSec,
    tags: [
      ['d', `ag2:leave:${cleanGroupId}:${cleanMemberPk}`],
      ['t', getV2JoinTag(cleanGroupId, opts.founderPubkey)],
    ],
    content: `${E2EE_V2_MSG_PREFIX}${base64UrlEncodeV2(combined)}`,
  }
}

export async function parseV2LeaveNoticeEvent(opts: {
  event: NostrEvent
  groupId: string
  epochSecretsByEpoch:
    | ReadonlyMap<number, Uint8Array>
    | Readonly<Record<number, Uint8Array | string>>
    | readonly GroupEpochSecretEntry[]
  skipVerify?: boolean
}): Promise<ParsedV2LeaveNotice | null> {
  const { event } = opts
  if (!event || event.kind !== KIND_GROUP_V2_JOIN) return null
  if (!event.content.startsWith(E2EE_V2_MSG_PREFIX)) return null
  const d = getTagValue(event.tags, 'd')
  if (!d || !d.startsWith('ag2:leave:')) return null
  const parts = d.split(':')
  if (parts.length !== 4) return null
  const groupId = parts[2].trim()
  const dMemberPk = normalizePubkey(parts[3])
  const memberPubkey = normalizePubkey(event.pubkey)
  if (!groupId || groupId !== opts.groupId.trim() || !dMemberPk || !memberPubkey || memberPubkey !== dMemberPk) {
    return null
  }
  if (!opts.skipVerify && !verifyCleanNostrEvent(event)) return null

  const combined = base64UrlDecodeV2(event.content.slice(E2EE_V2_MSG_PREFIX.length))
  if (!combined) return null

  const candidates: Array<{ epoch: number; secretBytes: Uint8Array }> = []
  if (opts.epochSecretsByEpoch instanceof Map) {
    for (const [ep, bytes] of opts.epochSecretsByEpoch.entries()) {
      if (Number.isInteger(ep) && ep >= 1 && bytes instanceof Uint8Array && bytes.length === 32) {
        candidates.push({ epoch: ep, secretBytes: bytes })
      }
    }
  } else if (Array.isArray(opts.epochSecretsByEpoch)) {
    for (const entry of opts.epochSecretsByEpoch) {
      if (!entry || !Number.isInteger(entry.epoch) || entry.epoch < 1) continue
      const decoded = base64UrlDecodeV2(entry.secretB64)
      if (decoded && decoded.length === 32) {
        candidates.push({ epoch: entry.epoch, secretBytes: decoded })
      }
    }
  } else if (opts.epochSecretsByEpoch && typeof opts.epochSecretsByEpoch === 'object') {
    for (const [rawEp, val] of Object.entries(opts.epochSecretsByEpoch)) {
      const ep = Number.parseInt(rawEp, 10)
      if (!Number.isInteger(ep) || ep < 1) continue
      const bytes = val instanceof Uint8Array ? val : typeof val === 'string' ? base64UrlDecodeV2(val) : null
      if (bytes && bytes.length === 32) {
        candidates.push({ epoch: ep, secretBytes: bytes })
      }
    }
  }
  candidates.sort((a, b) => b.epoch - a.epoch)

  for (const { epoch, secretBytes } of candidates) {
    const stateKey = deriveStateKey(secretBytes, groupId, epoch)
    const aad = utf8Encoder.encode(`ag2:leave:${groupId}:${memberPubkey}:${epoch}`)
    const plainBytes = await aesGcmDecryptRaw(stateKey, combined, aad)
    if (!plainBytes) continue
    try {
      const p = JSON.parse(utf8Decoder.decode(plainBytes)) as Partial<V2LeaveNoticePayload>
      if (p.v !== 2 || p.type !== 'leave' || p.groupId !== groupId || p.epoch !== epoch) {
        continue
      }
      const leftAt =
        typeof p.leftAt === 'number' && Number.isFinite(p.leftAt)
          ? Math.trunc(p.leftAt)
          : event.created_at
      return {
        event,
        groupId,
        memberPubkey,
        epoch,
        nicknameHint:
          typeof p.nicknameHint === 'string' && p.nicknameHint.trim()
            ? p.nicknameHint.trim().slice(0, 32)
            : undefined,
        leftAt,
      }
    } catch {
      continue
    }
  }
  return null
}

/* --------------------------------------------------------------------------
   Encrypted v2 Chat, Reactions & Permissioned Edit/Delete Mutations
   -------------------------------------------------------------------------- */

export interface V2EncryptedChatPayload {
  v: 2
  op?: 'msg'
  epoch: number
  text: string
  nickname: string
  replyToId?: string
  replyToPubkey?: string
  voiceMemo?: VoiceMemoAttachment
  imageAttachment?: ImageAttachment
  torrentAttachment?: TorrentAttachment
}

export interface V2EncryptedReactionPayload {
  v: 2
  op: 'react'
  epoch: number
  targetId: string
  emoji: string
  at: number
}

export interface V2MessageMutationPayload {
  v: 2
  op: 'edit' | 'delete'
  epoch: number
  targetId: string
  text?: string
  at: number
}

export interface ParsedV2Reaction {
  eventId: string
  actorPubkey: string
  targetId: string
  emoji: string
  epoch: number
  at: number
}

export interface ParsedV2MessageMutation {
  eventId: string
  actorPubkey: string
  op: 'edit' | 'delete'
  targetId: string
  text?: string
  epoch: number
  at: number
}

async function encryptChannelPayloadV2(
  epochSecretB64: string,
  groupId: string,
  epoch: number,
  channelId: string,
  payload: object
): Promise<string> {
  const secretBytes = base64UrlDecodeV2(epochSecretB64)
  if (!secretBytes || secretBytes.length !== 32) {
    throw new Error('Invalid 32-byte v2 epoch secret.')
  }
  const slug = slugifyChannelIdV2(channelId)
  const chanKey = deriveChannelKey(secretBytes, groupId, epoch, slug)
  const aad = utf8Encoder.encode(`ag2:chat:${groupId.trim()}:${Math.trunc(epoch)}:${slug}`)
  const combined = await aesGcmEncryptRaw(chanKey, utf8Encoder.encode(JSON.stringify(payload)), aad)
  return `${E2EE_V2_MSG_PREFIX}${base64UrlEncodeV2(combined)}`
}

async function decryptChannelPayloadV2(
  epochSecretB64: string,
  groupId: string,
  epoch: number,
  channelId: string,
  rawContent: string
): Promise<unknown | null> {
  if (!rawContent.startsWith(E2EE_V2_MSG_PREFIX)) return null
  const secretBytes = base64UrlDecodeV2(epochSecretB64)
  if (!secretBytes || secretBytes.length !== 32) return null
  const combined = base64UrlDecodeV2(rawContent.slice(E2EE_V2_MSG_PREFIX.length))
  if (!combined) return null
  const slug = slugifyChannelIdV2(channelId)
  const chanKey = deriveChannelKey(secretBytes, groupId, epoch, slug)
  const aad = utf8Encoder.encode(`ag2:chat:${groupId.trim()}:${Math.trunc(epoch)}:${slug}`)
  const plainBytes = await aesGcmDecryptRaw(chanKey, combined, aad)
  if (!plainBytes) return null
  try {
    return JSON.parse(utf8Decoder.decode(plainBytes)) as unknown
  } catch {
    return null
  }
}

function findMatchingEpochForChannelEvent(
  event: NostrEvent,
  epochHistory: readonly GroupEpochSecretEntry[],
  channelId: string
): GroupEpochSecretEntry | null {
  const tags = event.tags.filter((t) => t[0] === 't' && typeof t[1] === 'string').map((t) => t[1])
  if (tags.length === 0) return null
  // Search newest epochs first (common hot path)
  for (let i = epochHistory.length - 1; i >= 0; i -= 1) {
    const entry = epochHistory[i]
    try {
      const expected = getV2ChannelTag(entry.secretB64, channelId)
      if (tags.includes(expected)) return entry
    } catch {
      continue
    }
  }
  return null
}

export async function buildV2ChatTemplate(opts: {
  groupId: string
  epoch: number
  epochSecretB64: string
  channelId: string
  content: string
  nickname: string
  replyTo?: ServerMessage | null
  voiceMemo?: VoiceMemoAttachment
  imageAttachment?: ImageAttachment
  torrentAttachment?: TorrentAttachment
  nowSec?: number
}): Promise<EventTemplate> {
  const chanTag = getV2ChannelTag(opts.epochSecretB64, opts.channelId)
  const payload: V2EncryptedChatPayload = {
    v: 2,
    op: 'msg',
    epoch: Math.trunc(opts.epoch),
    text: opts.content,
    nickname: opts.nickname.trim(),
    replyToId: opts.replyTo && !opts.replyTo.isSystem ? opts.replyTo.id : undefined,
    replyToPubkey: opts.replyTo && !opts.replyTo.isSystem ? opts.replyTo.pubkey : undefined,
    voiceMemo: opts.voiceMemo,
    imageAttachment: opts.imageAttachment,
    torrentAttachment: opts.torrentAttachment,
  }
  const ciphertext = await encryptChannelPayloadV2(
    opts.epochSecretB64,
    opts.groupId,
    opts.epoch,
    opts.channelId,
    payload
  )
  return {
    kind: KIND_GROUP_V2_CHAT,
    created_at: Math.trunc(opts.nowSec ?? Math.floor(Date.now() / 1000)),
    tags: [['t', chanTag]],
    content: ciphertext,
  }
}

export async function parseV2ChannelEvent(
  event: NostrEvent,
  opts: {
    state: SecureGroupStateV2
    channelId: string
    ownPubkeys: Set<string>
    findMessageById?: (id: string) => ServerMessage | undefined
  }
): Promise<ServerMessage | ParsedV2MessageMutation | null> {
  if (!event || event.kind !== KIND_GROUP_V2_CHAT) return null
  if (!event.content.startsWith(E2EE_V2_MSG_PREFIX)) return null
  const { state, channelId } = opts
  if (state.deletedMessageIds.includes(event.id)) return null

  const pubkey = normalizePubkey(event.pubkey)
  if (!pubkey) return null
  if (state.bannedPubkeys.some((b) => b.toLowerCase() === pubkey)) return null

  const matchedEpoch = findMatchingEpochForChannelEvent(event, state.epochHistory, channelId)
  if (!matchedEpoch) return null

  const decoded = await decryptChannelPayloadV2(
    matchedEpoch.secretB64,
    state.id,
    matchedEpoch.epoch,
    channelId,
    event.content
  )
  if (!decoded || typeof decoded !== 'object') return null
  const mutation = parseDecodedMutation(decoded, event, pubkey, matchedEpoch)
  if (mutation) return mutation
  const p = decoded as Partial<V2EncryptedChatPayload> & { op?: string }
  if (p.v !== 2 || (p.op !== undefined && p.op !== 'msg')) return null
  if (p.epoch !== matchedEpoch.epoch || typeof p.text !== 'string') return null

  const rawCanonicalEdit = state.messageEdits?.[event.id]
  const canonicalEdit =
    rawCanonicalEdit && rawCanonicalEdit.editedBy.toLowerCase() === pubkey
      ? rawCanonicalEdit
      : undefined
  const text = canonicalEdit ? canonicalEdit.text : p.text
  const editedBy = canonicalEdit?.editedBy
  const editedAt = canonicalEdit?.editedAt
  const editedByModerator = false

  const nickname = typeof p.nickname === 'string' && p.nickname.trim() ? p.nickname.trim() : `anon${pubkey.slice(-4)}`
  const role = getMemberEffectiveRole(state, pubkey)
  const roleBadge = role ? { id: role.id, name: role.name, color: role.color } : undefined

  let replyTo: ReplyReference | undefined
  if (typeof p.replyToId === 'string' && p.replyToId) {
    const parent = opts.findMessageById?.(p.replyToId)
    replyTo = {
      id: p.replyToId,
      pubkey: parent?.pubkey ?? (typeof p.replyToPubkey === 'string' ? p.replyToPubkey : undefined),
      nickname: parent?.nickname,
      preview: parent ? parent.content.slice(0, 120) : undefined,
    }
  }

  return {
    id: event.id,
    serverId: state.id,
    channelId: slugifyChannelIdV2(channelId),
    pubkey,
    nickname,
    displayHandle: formatDisplayHandle(nickname, pubkey),
    content: text,
    createdAt: clampTimestamp(event.created_at),
    tags: event.tags,
    isOwn: opts.ownPubkeys.has(pubkey),
    isEmote: isEmoteContent(text),
    encrypted: true,
    powBits: getValidatedPowBits(event.id, event.tags),
    replyTo,
    reactions: [],
    mentions: extractMentions(text),
    voiceMemo: p.voiceMemo,
    imageAttachment: p.imageAttachment,
    torrentAttachment: p.torrentAttachment
      ? (normalizeTorrentAttachment(p.torrentAttachment, pubkey) ?? undefined)
      : undefined,
    deliveryStatus: 'sent',
    epoch: matchedEpoch.epoch,
    roleBadge,
    ...(editedAt ? { editedAt, editedBy, editedByModerator } : {}),
  }
}

export async function parseV2ChatEvent(
  event: NostrEvent,
  opts: Parameters<typeof parseV2ChannelEvent>[1]
): Promise<ServerMessage | null> {
  const parsed = await parseV2ChannelEvent(event, opts)
  return parsed && 'id' in parsed ? parsed : null
}

export async function buildV2ReactionTemplate(opts: {
  groupId: string
  epoch: number
  epochSecretB64: string
  channelId: string
  targetId: string
  emoji: string
  nowSec?: number
}): Promise<EventTemplate> {
  const nowSec = Math.trunc(opts.nowSec ?? Math.floor(Date.now() / 1000))
  const chanTag = getV2ChannelTag(opts.epochSecretB64, opts.channelId)
  const payload: V2EncryptedReactionPayload = {
    v: 2,
    op: 'react',
    epoch: Math.trunc(opts.epoch),
    targetId: opts.targetId.trim(),
    emoji: opts.emoji.trim().slice(0, 32),
    at: nowSec,
  }
  const ciphertext = await encryptChannelPayloadV2(
    opts.epochSecretB64,
    opts.groupId,
    opts.epoch,
    opts.channelId,
    payload
  )
  return {
    kind: KIND_GROUP_V2_REACTION,
    created_at: nowSec,
    tags: [['t', chanTag]],
    content: ciphertext,
  }
}

export async function parseV2ReactionEvent(
  event: NostrEvent,
  opts: {
    state: SecureGroupStateV2
    channelId: string
  }
): Promise<ParsedV2Reaction | null> {
  if (!event || event.kind !== KIND_GROUP_V2_REACTION) return null
  if (!event.content.startsWith(E2EE_V2_MSG_PREFIX)) return null
  const actorPubkey = normalizePubkey(event.pubkey)
  if (!actorPubkey) return null
  if (opts.state.bannedPubkeys.some((b) => b.toLowerCase() === actorPubkey)) return null

  const matchedEpoch = findMatchingEpochForChannelEvent(event, opts.state.epochHistory, opts.channelId)
  if (!matchedEpoch) return null

  const decoded = await decryptChannelPayloadV2(
    matchedEpoch.secretB64,
    opts.state.id,
    matchedEpoch.epoch,
    opts.channelId,
    event.content
  )
  if (!decoded || typeof decoded !== 'object') return null
  const p = decoded as Partial<V2EncryptedReactionPayload>
  if (
    p.v !== 2 ||
    p.op !== 'react' ||
    p.epoch !== matchedEpoch.epoch ||
    typeof p.targetId !== 'string' ||
    !p.targetId.trim() ||
    typeof p.emoji !== 'string' ||
    !p.emoji.trim()
  ) {
    return null
  }
  return {
    eventId: event.id,
    actorPubkey,
    targetId: p.targetId.trim(),
    emoji: p.emoji.trim().slice(0, 32),
    epoch: matchedEpoch.epoch,
    at: typeof p.at === 'number' && Number.isFinite(p.at) ? Math.trunc(p.at) : event.created_at,
  }
}

export async function buildV2EditMessageTemplate(opts: {
  groupId: string
  epoch: number
  epochSecretB64: string
  channelId: string
  targetId: string
  text: string
  nowSec?: number
}): Promise<EventTemplate> {
  const nowSec = Math.trunc(opts.nowSec ?? Math.floor(Date.now() / 1000))
  const chanTag = getV2ChannelTag(opts.epochSecretB64, opts.channelId)
  const payload: V2MessageMutationPayload = {
    v: 2,
    op: 'edit',
    epoch: Math.trunc(opts.epoch),
    targetId: opts.targetId.trim(),
    text: opts.text.slice(0, 8000),
    at: nowSec,
  }
  const ciphertext = await encryptChannelPayloadV2(
    opts.epochSecretB64,
    opts.groupId,
    opts.epoch,
    opts.channelId,
    payload
  )
  return {
    kind: KIND_GROUP_V2_CHAT,
    created_at: nowSec,
    tags: [['t', chanTag]],
    content: ciphertext,
  }
}

export async function buildV2DeleteMessageTemplate(opts: {
  groupId: string
  epoch: number
  epochSecretB64: string
  channelId: string
  targetId: string
  nowSec?: number
}): Promise<EventTemplate> {
  const nowSec = Math.trunc(opts.nowSec ?? Math.floor(Date.now() / 1000))
  const chanTag = getV2ChannelTag(opts.epochSecretB64, opts.channelId)
  const payload: V2MessageMutationPayload = {
    v: 2,
    op: 'delete',
    epoch: Math.trunc(opts.epoch),
    targetId: opts.targetId.trim(),
    at: nowSec,
  }
  const ciphertext = await encryptChannelPayloadV2(
    opts.epochSecretB64,
    opts.groupId,
    opts.epoch,
    opts.channelId,
    payload
  )
  return {
    kind: KIND_GROUP_V2_CHAT,
    created_at: nowSec,
    tags: [['t', chanTag]],
    content: ciphertext,
  }
}

export async function parseV2MessageMutationEvent(
  event: NostrEvent,
  opts: {
    state: SecureGroupStateV2
    channelId: string
    skipVerify?: boolean
  }
): Promise<ParsedV2MessageMutation | null> {
  if (!event || event.kind !== KIND_GROUP_V2_CHAT) return null
  if (!event.content.startsWith(E2EE_V2_MSG_PREFIX)) return null
  const actorPubkey = normalizePubkey(event.pubkey)
  if (!actorPubkey) return null
  if (opts.state.bannedPubkeys.some((b) => b.toLowerCase() === actorPubkey)) return null
  if (!opts.skipVerify && !verifyCleanNostrEvent(event)) return null

  const matchedEpoch = findMatchingEpochForChannelEvent(event, opts.state.epochHistory, opts.channelId)
  if (!matchedEpoch) return null

  const decoded = await decryptChannelPayloadV2(
    matchedEpoch.secretB64,
    opts.state.id,
    matchedEpoch.epoch,
    opts.channelId,
    event.content
  )
  if (!decoded || typeof decoded !== 'object') return null
  return parseDecodedMutation(decoded, event, actorPubkey, matchedEpoch)
}

function parseDecodedMutation(
  decoded: object, event: NostrEvent, actorPubkey: string, matchedEpoch: GroupEpochSecretEntry
): ParsedV2MessageMutation | null {
  const p = decoded as Partial<V2MessageMutationPayload>
  if (
    p.v !== 2 ||
    (p.op !== 'edit' && p.op !== 'delete') ||
    p.epoch !== matchedEpoch.epoch ||
    typeof p.targetId !== 'string' ||
    !p.targetId.trim()
  ) {
    return null
  }
  if (p.op === 'edit' && typeof p.text !== 'string') return null

  return {
    eventId: event.id,
    actorPubkey,
    op: p.op,
    targetId: p.targetId.trim(),
    ...(p.op === 'edit' ? { text: p.text!.slice(0, 8000) } : {}),
    epoch: matchedEpoch.epoch,
    at: typeof p.at === 'number' && Number.isFinite(p.at) ? Math.trunc(p.at) : event.created_at,
  }
}

/* --------------------------------------------------------------------------
   Proactive Key Rotation Policy & Genesis / Legacy v1 -> v2 Migration
   -------------------------------------------------------------------------- */

export function shouldAutoRotateEpoch(
  state: SecureGroupStateV2,
  nowSec = Math.floor(Date.now() / 1000),
  recentEpochMsgCount = 0
): { shouldRotate: boolean; reason?: 'age' | 'messages' } {
  const { maxAgeDays, maxMessages } = state.rotationPolicy
  if (maxAgeDays > 0 && state.epochStartedAt > 0 && nowSec - state.epochStartedAt >= maxAgeDays * 86_400) {
    return { shouldRotate: true, reason: 'age' }
  }
  const effectiveMsgs = Math.max(recentEpochMsgCount, state.epochMessageCountHint ?? 0)
  if (maxMessages > 0 && effectiveMsgs >= maxMessages) {
    return { shouldRotate: true, reason: 'messages' }
  }
  return { shouldRotate: false }
}

export function createGenesisGroupStateV2(opts: {
  id: string
  name: string
  description?: string
  icon?: string
  picture?: string
  accentColor?: string
  founderPubkey: string
  channels?: readonly ServerChannel[]
  relays?: readonly string[]
  founderNicknameHint?: string
  nowSec?: number
}): { state: SecureGroupStateV2; epochSecretB64: string; epochSecretBytes: Uint8Array } {
  const founderPk = normalizePubkey(opts.founderPubkey)
  if (!founderPk) throw new Error('Valid 64-char hex founderPubkey required to create v2 group.')
  const nowSec = Math.trunc(opts.nowSec ?? Math.floor(Date.now() / 1000))
  const { secretBytes, secretB64 } = generateEpochSecretV2()

  const cleanName = opts.name.trim().slice(0, 48) || 'Encrypted Group'
  const cleanChannels: ServerChannel[] =
    opts.channels && opts.channels.length > 0
      ? opts.channels.map((c) => ({
          id: slugifyChannelIdV2(c.id || c.name),
          name: slugifyChannelIdV2(c.name),
          topic: c.topic?.trim().slice(0, 140),
        }))
      : [{ id: 'general', name: 'general' }]

  const cleanRelays = opts.relays
    ? Array.from(
        new Set(
          opts.relays
            .map((r) => normalizeRelayUrl(r))
            .filter((r): r is string => r !== null)
        )
      )
    : []

  const rawPicture = opts.picture?.trim() ?? ''
  const picture = hasUploadedGroupPicture(rawPicture) ? rawPicture : undefined

  const state: SecureGroupStateV2 = {
    v: 2,
    id: opts.id.trim(),
    founderPubkey: founderPk,
    epoch: 1,
    rev: 1,
    epochStartedAt: nowSec,
    epochMessageCountHint: 0,
    name: cleanName,
    description: opts.description?.trim().slice(0, 200) ?? '',
    icon: getGroupSpecifier(cleanName, opts.icon),
    ...(picture ? { picture } : {}),
    accentColor:
      opts.accentColor && HEX_COLOR_RE.test(opts.accentColor.trim())
        ? opts.accentColor.trim()
        : DEFAULT_ACCENT_COLOR,
    channels: cleanChannels,
    relays: cleanRelays.length > 0 ? cleanRelays : [...CORE_DM_RELAYS],
    roles: createDefaultRolesV2(),
    members: [
      {
        pubkey: founderPk,
        roleId: 'founder',
        joinedAt: nowSec,
        joinedEpoch: 1,
        ...(opts.founderNicknameHint?.trim()
          ? { nicknameHint: opts.founderNicknameHint.trim().slice(0, 32) }
          : {}),
      },
    ],
    bannedPubkeys: [],
    invites: [],
    deletedMessageIds: [],
    auditLog: [
      {
        id: generateShortIdV2(8),
        at: nowSec,
        actorPubkey: founderPk,
        action: 'create',
        detail: `Created E2EE group "${cleanName}" (Epoch 1)`,
      },
    ],
    rotationPolicy: createDefaultRotationPolicyV2(),
    epochHistory: [{ epoch: 1, secretB64, startedAt: nowSec }],
    createdAt: nowSec,
    updatedAt: nowSec,
    updatedBy: founderPk,
  }

  return { state, epochSecretB64: secretB64, epochSecretBytes: secretBytes }
}

export function buildUpgradedV2StateFromLegacy(
  server: ServerSummary,
  knownMemberPubkeys: readonly string[],
  nowSec = Math.floor(Date.now() / 1000)
): { state: SecureGroupStateV2; epochSecretB64: string; epochSecretBytes: Uint8Array } {
  const founderPk = normalizePubkey(server.founderPubkey)
  if (!founderPk) {
    throw new Error('Cannot upgrade legacy group without a valid founderPubkey.')
  }
  const cleanNow = Math.trunc(nowSec)
  const { state, epochSecretB64, epochSecretBytes } = createGenesisGroupStateV2({
    id: server.id,
    name: server.name,
    description: server.description,
    icon: server.icon,
    picture: server.picture,
    accentColor: server.accentColor,
    founderPubkey: founderPk,
    channels: server.channels,
    relays: server.relays,
    nowSec: cleanNow,
  })

  const bannedSet = new Set<string>()
  for (const rawBan of server.bannedPubkeys) {
    const pk = normalizePubkey(rawBan)
    if (pk && pk !== founderPk) bannedSet.add(pk)
  }

  const members: GroupMemberRecord[] = [
    {
      pubkey: founderPk,
      roleId: 'founder',
      joinedAt: cleanNow,
      joinedEpoch: 1,
    },
  ]
  const seen = new Set<string>([founderPk])

  for (const rawMod of server.moderators) {
    const pk = normalizePubkey(rawMod)
    if (!pk || seen.has(pk) || bannedSet.has(pk)) continue
    seen.add(pk)
    members.push({
      pubkey: pk,
      roleId: 'moderator',
      joinedAt: cleanNow,
      joinedEpoch: 1,
      addedBy: founderPk,
    })
  }

  const candidateMembers = [...(server.members ?? []), ...knownMemberPubkeys]
  for (const rawMember of candidateMembers) {
    const pk = normalizePubkey(rawMember)
    if (!pk || seen.has(pk) || bannedSet.has(pk)) continue
    seen.add(pk)
    members.push({
      pubkey: pk,
      roleId: 'member',
      joinedAt: cleanNow,
      joinedEpoch: 1,
      addedBy: founderPk,
    })
  }

  const upgraded: SecureGroupStateV2 = {
    ...state,
    members,
    bannedPubkeys: Array.from(bannedSet),
    auditLog: [
      {
        id: generateShortIdV2(8),
        at: cleanNow,
        actorPubkey: founderPk,
        action: 'upgrade_v2',
        detail: `Upgraded group to E2EE Protocol v2 (Epoch 1, ${members.length} members)`,
      },
    ],
  }

  return { state: upgraded, epochSecretB64, epochSecretBytes }
}
