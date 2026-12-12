import type {
  DeliveryFailureInfo,
  ImageAttachment,
  MessageDeliveryStatus,
  PreparedImage,
  ReactionSummary,
  RecordedVoiceMemo,
  ReplyReference,
  VoiceMemoAttachment,
} from './protocol.ts'
import type { TorrentAttachment } from './torrent.ts'

export type ServerKind = 'virtual' | 'nip29'

export type ServerRole = 'founder' | 'admin' | 'mod' | 'member'

export type GroupPermissionKey =
  | 'sendMessages'
  | 'react'
  | 'invite'
  | 'deleteMessages'
  | 'muteMembers'
  | 'kickBan'
  | 'manageChannels'
  | 'manageMetadata'
  | 'manageRoles'
  | 'rotateKeys'

export type GroupPermissionSet = Record<GroupPermissionKey, boolean>

export interface GroupRoleDefinition {
  id: string
  name: string
  color: string
  rank: number
  isSystem?: boolean
  permissions: GroupPermissionSet
}

export interface GroupMemberRecord {
  pubkey: string
  roleId: string
  joinedAt: number // unix seconds
  joinedEpoch: number
  addedBy?: string
  mutedUntil?: number | null // unix seconds
  nicknameHint?: string
}

export interface GroupInviteRecord {
  id: string
  label?: string
  roleId: string
  createdBy: string
  createdAt: number // unix seconds
  expiresAt?: number | null // unix seconds
  maxUses?: number | null
  usedBy: string[]
  revokedAt?: number | null // unix seconds
  /** Stored inside E2EE state so authorized roles can copy/re-share active links; wiped on revocation */
  secretB64?: string
}

export type GroupAuditAction =
  | 'create'
  | 'rotate_key'
  | 'upgrade_v2'
  | 'update_meta'
  | 'add_channel'
  | 'remove_channel'
  | 'create_role'
  | 'update_role'
  | 'delete_role'
  | 'assign_role'
  | 'add_member'
  | 'join_invite'
  | 'leave'
  | 'kick'
  | 'ban'
  | 'unban'
  | 'mute'
  | 'unmute'
  | 'edit_message'
  | 'delete_message'
  | 'create_invite'
  | 'revoke_invite'
  | 'update_policy'

export interface GroupAuditEntry {
  id: string
  at: number // unix seconds
  actorPubkey: string
  action: GroupAuditAction
  targetPubkey?: string
  detail?: string
}

export interface GroupRotationPolicy {
  maxAgeDays: number
  maxMessages: number
  autoRotateOnKick: boolean
  autoRotateOnInviteRevoke: boolean
  autoRotateOnRoleDowngrade: boolean
}

export interface GroupEpochSecretEntry {
  epoch: number
  secretB64: string
  startedAt: number // unix seconds
}

export interface GroupMessageEditRecord {
  text: string
  editedAt: number // unix seconds
  editedBy: string
}

export interface SecureGroupStateV2 {
  v: 2
  id: string
  founderPubkey: string
  epoch: number
  rev: number
  prevEventId?: string
  epochStartedAt: number // unix seconds
  epochMessageCountHint?: number
  name: string
  description: string
  icon: string
  picture?: string
  accentColor: string
  channels: ServerChannel[]
  relays: string[]
  roles: GroupRoleDefinition[]
  members: GroupMemberRecord[]
  bannedPubkeys: string[]
  banReasons?: Record<string, string>
  invites: GroupInviteRecord[]
  deletedMessageIds: string[]
  messageEdits?: Record<string, GroupMessageEditRecord>
  auditLog: GroupAuditEntry[]
  rotationPolicy: GroupRotationPolicy
  epochHistory: GroupEpochSecretEntry[]
  createdAt: number // unix seconds
  updatedAt: number // unix seconds
  updatedBy: string
}

export interface ServerChannel {
  id: string
  name: string
  topic?: string
  unreadCount?: number
  mentionCount?: number
}

export interface VirtualServerManifest {
  v: 1
  id: string
  name: string
  description: string
  icon: string
  picture?: string
  accentColor: string
  founderPubkey: string
  encrypted: boolean
  channels: ServerChannel[]
  moderators: string[]
  bannedPubkeys: string[]
  relays: string[]
  rev: number
  createdAt: number // unix seconds
  updatedAt: number // unix seconds
}

export interface Nip29RelayPreset {
  url: string
  name: string
  description: string
  supportsCreate: boolean
  requiresAuth?: boolean
}

export interface Nip29GroupMeta {
  relayUrl: string
  groupId: string
  name: string
  about: string
  picture?: string
  banner?: string
  isPrivate: boolean
  isClosed: boolean
  isRestricted: boolean
  isHidden: boolean
  supportedKinds?: number[]
  updatedAt: number // unix seconds
}

export interface Nip29Member {
  pubkey: string
  npub: string
  nickname: string
  displayHandle: string
  roles: string[]
  isAdmin: boolean
  isFounder: boolean
  isBanned?: boolean
  isSelf: boolean
  isTrusted: boolean
  roleId?: string
  roleName?: string
  roleColor?: string
  roleRank?: number
  isMuted?: boolean
  mutedUntil?: number | null
  joinedAt?: number
}

export interface ServerSummary {
  id: string
  kind: ServerKind
  name: string
  description: string
  icon: string
  picture?: string
  accentColor: string
  encrypted: boolean
  /** Local-only 32-byte AES-256-GCM key (base64url) for E2EE private virtual servers */
  encryptionKeyB64?: string
  founderPubkey: string
  /** For NIP-29 servers */
  relayUrl?: string
  groupId?: string
  isPrivate?: boolean
  isClosed?: boolean
  isRestricted?: boolean
  relays: string[]
  channels: ServerChannel[]
  moderators: string[]
  bannedPubkeys: string[]
  admins?: Array<{ pubkey: string; roles: string[] }>
  members?: string[]
  isJoinedMember?: boolean
  rev: number
  joinedAt: number // unix ms
  lastActiveChannelId: string
  unreadCount: number
  mentionCount: number
  /** E2EE Group Protocol v2 (`ag2`) fields */
  protocolVersion?: 1 | 2
  v2Epoch?: number
  v2EpochStartedAt?: number
  v2EpochSecretB64?: string
  v2State?: SecureGroupStateV2
  v2ActiveEpochEventId?: string
  v2PendingInviteSecret?: { inviteId: string; secretB64: string }
}

export interface ServerMessage {
  id: string
  serverId: string
  channelId: string
  pubkey: string
  nickname: string
  displayHandle: string
  content: string
  createdAt: number // unix seconds
  tags: string[][]
  isOwn: boolean
  isSystem?: boolean
  isEmote?: boolean
  /** In-memory-only zero-storage placeholder for a message from a blocked sender */
  isBlockedPlaceholder?: boolean
  encrypted: boolean
  decryptFailed?: boolean
  fromHistory?: boolean
  powBits: number
  replyTo?: ReplyReference
  reactions: ReactionSummary[]
  mentions: string[]
  voiceMemo?: VoiceMemoAttachment
  imageAttachment?: ImageAttachment
  torrentAttachment?: TorrentAttachment
  deliveryStatus?: MessageDeliveryStatus
  relayCount?: number
  deliveryFailure?: DeliveryFailureInfo
  epoch?: number
  roleBadge?: { id: string; name: string; color: string }
  editedAt?: number
  editedBy?: string
  editedByModerator?: boolean
}

export interface ServerInvite {
  v: 1 | 2
  kind: ServerKind
  /** Virtual serverId or NIP-29 groupId */
  id: string
  name: string
  description?: string
  icon?: string
  picture?: string
  accentColor?: string
  founderPubkey?: string
  encrypted?: boolean
  /** Base64url 32-byte AES-256-GCM key for v1 private virtual servers */
  key?: string
  relayUrl?: string
  relays?: string[]
  channels?: Array<{ id: string; name: string }>
  inviteCode?: string
  inviterPubkey?: string
  /** V2 (`ag2.`) revocable invite credentials (never carries epochSecret) */
  inviteId?: string
  inviteSecret?: string
  v2Relays?: string[]
  rawCode: string
}

export interface CreateVirtualServerInput {
  name: string
  description?: string
  icon?: string
  accentColor?: string
  encrypted: boolean
  channels?: string[]
}

export interface CreateNip29GroupInput {
  relayUrl: string
  name: string
  about?: string
  icon?: string
  accentColor?: string
  isPrivate?: boolean
  isClosed?: boolean
}

export type GroupHistoryStatus = 'available' | 'loading' | 'exhausted' | 'retry' | 'limit'

export interface ServersEngine {
  // Joined & active server state
  joinedServers: ServerSummary[]
  activeServer: ServerSummary | null
  activeChannel: ServerChannel | null
  messages: ServerMessage[]
  retrieval: 'loading' | 'ready' | 'waiting' | 'keys'
  retryRetrieval: () => void
  repairHistory: () => void
  historyStatus: GroupHistoryStatus
  loadOlderMessages: (beforeInsert: (count: number) => void) => Promise<void>
  hiddenByTrustCount: number
  members: Nip29Member[]
  myRole: ServerRole
  myPermissions: GroupPermissionSet
  myRoleRank: number
  isMutedInActiveServer: boolean
  canModerate: boolean
  /** True when active group supports moderator/member message deletion (NIP-29 mod/admin or v2 E2EE group) */
  canDeleteMessages: boolean
  canEditMessage: (message: ServerMessage) => boolean
  canDeleteMessage: (message: ServerMessage) => boolean
  sending: boolean
  creating: boolean
  replyingTo: ServerMessage | null
  setReplyingTo: (msg: ServerMessage | null) => void
  totalServerUnread: number
  totalServerMentions: number
  getServerUnreadCount: (serverId: string) => number
  getServerMentionCount: (serverId: string) => number

  // Invite URL detection (#invite=...)
  pendingInvite: ServerInvite | null
  clearPendingInvite: () => void

  // NIP-29 discovery explorer
  nip29Presets: Nip29RelayPreset[]
  exploredRelayUrl: string
  exploredGroups: Nip29GroupMeta[]
  exploringRelay: boolean
  exploreError: string | null
  exploreNip29Relay: (relayUrl: string) => Promise<void>

  // Navigation
  selectServer: (serverId: string, channelId?: string) => void
  selectChannel: (serverId: string, channelId: string) => void

  // Creation, invites & membership
  createVirtualServer: (input: CreateVirtualServerInput) => Promise<ServerSummary | null>
  createNip29Group: (input: CreateNip29GroupInput) => Promise<ServerSummary | null>
  parseInviteInput: (raw: string) => ServerInvite | null
  buildInviteLink: (serverId: string) => { code: string; url: string } | null
  joinFromInvite: (invite: ServerInvite) => Promise<ServerSummary | null>
  joinNip29Group: (
    relayUrl: string,
    groupId: string,
    metaHint?: Nip29GroupMeta,
    inviteCode?: string
  ) => Promise<ServerSummary | null>
  sendInviteViaDm: (serverId: string, recipientPubkey: string) => Promise<boolean>
  leaveServer: (serverId: string) => Promise<void>
  reorderJoinedServers: (fromIndex: number, toIndex: number) => void

  // Messaging, voice, images & reactions (all media strictly honors Trusted Peers gate)
  sendMessage: (
    rawText: string,
    options?: { onPublishedId?: (id: string) => void; scheduledAt?: number }
  ) => Promise<boolean>
  sendVoiceMemo: (recorded: RecordedVoiceMemo, caption?: string) => Promise<boolean>
  sendImageAttachment: (image: PreparedImage, caption?: string) => Promise<boolean>
  publishTorrentAttachment: (torrent: TorrentAttachment, caption?: string) => Promise<boolean>
  sendReaction: (message: ServerMessage, emoji: string) => Promise<void>
  editMessage: (message: ServerMessage, newContent: string) => Promise<boolean>
  deleteMessage: (message: ServerMessage) => Promise<boolean>
  discardFailedServerMessage: (messageId: string) => void
  clearChannelCache: () => void

  // Administration, roles, invites, key rotation & moderation
  updateServerMetadata: (
    serverId: string,
    patch: {
      name?: string
      description?: string
      icon?: string
      picture?: string | null
      accentColor?: string
    }
  ) => Promise<boolean>
  uploadServerIcon: (
    serverId: string,
    blob: Blob
  ) => Promise<{ ok: boolean; pictureUrl?: string; error?: string }>
  addChannel: (serverId: string, name: string, topic?: string) => Promise<boolean>
  removeChannel: (serverId: string, channelId: string) => Promise<boolean>
  addModerator: (serverId: string, pubkeyOrNpub: string) => Promise<boolean>
  removeModerator: (serverId: string, pubkey: string) => Promise<boolean>
  banMember: (serverId: string, pubkeyOrNpub: string, reason?: string) => Promise<boolean>
  unbanMember: (serverId: string, pubkey: string) => Promise<boolean>
  createRole: (
    serverId: string,
    input: {
      name: string
      color: string
      rank: number
      permissions: Partial<GroupPermissionSet>
    }
  ) => Promise<GroupRoleDefinition | null>
  updateRole: (
    serverId: string,
    roleId: string,
    patch: {
      name?: string
      color?: string
      rank?: number
      permissions?: Partial<GroupPermissionSet>
    }
  ) => Promise<boolean>
  deleteRole: (serverId: string, roleId: string, fallbackRoleId?: string) => Promise<boolean>
  assignMemberRole: (serverId: string, pubkey: string, roleId: string) => Promise<boolean>
  addMemberDirect: (serverId: string, pubkeyOrNpub: string, roleId?: string) => Promise<boolean>
  kickMember: (serverId: string, pubkey: string, reason?: string) => Promise<boolean>
  muteMember: (serverId: string, pubkey: string, durationSec?: number | null) => Promise<boolean>
  unmuteMember: (serverId: string, pubkey: string) => Promise<boolean>
  createGroupInvite: (
    serverId: string,
    opts?: {
      label?: string
      roleId?: string
      expiresInSec?: number | null
      maxUses?: number | null
    }
  ) => Promise<{ record: GroupInviteRecord; code: string; url: string } | null>
  revokeGroupInvite: (serverId: string, inviteId: string) => Promise<boolean>
  rotateGroupKey: (serverId: string, reason?: string) => Promise<boolean>
  updateRotationPolicy: (
    serverId: string,
    patch: Partial<GroupRotationPolicy>
  ) => Promise<boolean>
  upgradeVirtualServerToV2: (serverId: string) => Promise<boolean>
}
