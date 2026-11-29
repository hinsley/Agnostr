import { useEffect, useMemo, useRef, useState } from 'react'
import type { ChangeEvent, CSSProperties, FormEvent } from 'react'
import {
  AlertTriangle,
  Ban,
  Camera,
  Check,
  Copy,
  Hash,
  KeyRound,
  Link2,
  Loader2,
  Lock,
  LogOut,
  Pencil,
  Plus,
  QrCode,
  RefreshCw,
  ScrollText,
  Search,
  Send,
  Server,
  Shield,
  ShieldCheck,
  ShieldOff,
  Sparkles,
  Trash2,
  Upload,
  UserCheck,
  UserMinus,
  UserPlus,
  Users,
  Volume2,
  VolumeX,
  X,
} from 'lucide-react'
import type { AgnostrEngine } from '../types/protocol.ts'
import type {
  GroupAuditAction,
  GroupInviteRecord,
  GroupPermissionKey,
  GroupPermissionSet,
  GroupRoleDefinition,
  GroupRotationPolicy,
  ServersEngine,
  ServerSummary,
} from '../types/servers.ts'
import type { SoundCue } from '../utils/sound.ts'
import { formatHandle, pubkeyToColor, shortPubkey } from '../utils/identicon.ts'
import {
  getGroupSpecifier,
  hasUploadedGroupPicture,
  sanitizeGroupSpecifier,
} from '../utils/groupIcon.ts'
import {
  ALL_GROUP_PERMISSION_KEYS,
  canActorManageRole,
  canActorManageTarget,
  encodeV2InviteLink,
  getMemberEffectiveRole,
  getMemberPermissions,
  INLINE_LOCKBOX_THRESHOLD,
  isMemberMuted,
} from '../lib/secureGroupV2.ts'
import { AvatarImg } from './AvatarImg.tsx'
import { IconCropModal } from './IconCropModal.tsx'
import type { QrShareTarget } from './QrShareModal.tsx'

export type ServerSettingsTab =
  | 'overview'
  | 'channels'
  | 'roles'
  | 'members'
  | 'invites'
  | 'moderation'
  | 'bans'

export interface ServerSettingsModalProps {
  server: ServerSummary | null
  initialTab?: ServerSettingsTab
  engine: AgnostrEngine
  servers: ServersEngine
  onClose: () => void
  onLeftServer?: () => void
  onPlaySound?: (cue: SoundCue) => void
  onShowQr?: (target: QrShareTarget) => void
  onOpenScanner?: () => void
}

const ACCENT_CHOICES = [
  '#22E584',
  '#38BDF8',
  '#A78BFA',
  '#F5A623',
  '#FB7185',
  '#2DD4BF',
] as const

const ROLE_COLOR_CHOICES = [
  '#38BDF8',
  '#A78BFA',
  '#22E584',
  '#F59E0B',
  '#FB7185',
  '#2DD4BF',
  '#F97316',
  '#94A3B8',
] as const

const PERMISSION_LABELS: Record<GroupPermissionKey, { label: string; short: string }> = {
  sendMessages: { label: 'Send Messages', short: 'Send' },
  react: { label: 'React to Messages', short: 'React' },
  invite: { label: 'Invites & Add Members', short: 'Invite' },
  editMessages: { label: 'Edit Messages', short: 'Edit Msgs' },
  deleteMessages: { label: 'Delete Messages', short: 'Delete Msgs' },
  muteMembers: { label: 'Mute Members', short: 'Mute' },
  kickBan: { label: 'Kick & Ban Members', short: 'Kick/Ban' },
  manageChannels: { label: 'Manage Channels', short: 'Channels' },
  manageMetadata: { label: 'Manage Group Profile', short: 'Profile' },
  manageRoles: { label: 'Manage Roles', short: 'Roles' },
  rotateKeys: { label: 'Rotate Keys & Policy', short: 'Rotate Keys' },
}

const AUDIT_ACTION_LABELS: Record<GroupAuditAction, string> = {
  create: 'Created Group',
  rotate_key: 'Rotated Key',
  upgrade_v2: 'Upgraded to v2',
  update_meta: 'Updated Profile',
  add_channel: 'Added Channel',
  remove_channel: 'Removed Channel',
  create_role: 'Created Role',
  update_role: 'Updated Role',
  delete_role: 'Deleted Role',
  assign_role: 'Assigned Role',
  add_member: 'Added Member',
  join_invite: 'Joined via Invite',
  kick: 'Kicked Member',
  ban: 'Banned Member',
  unban: 'Unbanned Member',
  mute: 'Muted Member',
  unmute: 'Unmuted Member',
  edit_message: 'Edited Message',
  delete_message: 'Deleted Message',
  create_invite: 'Created Invite',
  revoke_invite: 'Revoked Invite',
  update_policy: 'Updated Policy',
}

const INVITE_EXPIRY_OPTIONS: ReadonlyArray<{ value: string; label: string; sec: number | null }> = [
  { value: 'never', label: 'Never', sec: null },
  { value: '1h', label: '1 hour', sec: 3600 },
  { value: '24h', label: '24 hours', sec: 86400 },
  { value: '7d', label: '7 days', sec: 7 * 86400 },
  { value: '30d', label: '30 days', sec: 30 * 86400 },
]

const INVITE_MAX_USES_OPTIONS: ReadonlyArray<{
  value: string
  label: string
  maxUses: number | null
}> = [
  { value: 'unlimited', label: 'Unlimited', maxUses: null },
  { value: '1', label: '1 use', maxUses: 1 },
  { value: '5', label: '5 uses', maxUses: 5 },
  { value: '10', label: '10 uses', maxUses: 10 },
  { value: '25', label: '25 uses', maxUses: 25 },
]

const MUTE_DURATION_OPTIONS: ReadonlyArray<{ label: string; sec: number | null }> = [
  { label: '1h', sec: 3600 },
  { label: '24h', sec: 86400 },
  { label: '7d', sec: 7 * 86400 },
  { label: 'Indefinite', sec: null },
]

function makeDefaultNewRolePerms(): GroupPermissionSet {
  return {
    sendMessages: true,
    react: true,
    invite: false,
    editMessages: false,
    deleteMessages: false,
    muteMembers: false,
    kickBan: false,
    manageChannels: false,
    manageMetadata: false,
    manageRoles: false,
    rotateKeys: false,
  }
}

function formatUnixDateTime(unixSec: number): string {
  try {
    return new Date(unixSec * 1000).toLocaleString([], {
      month: 'short',
      day: 'numeric',
      hour: 'numeric',
      minute: '2-digit',
    })
  } catch {
    return ''
  }
}

function formatExpirySummary(expiresAt: number | null | undefined, nowSec: number): string {
  if (!expiresAt) return 'No expiry'
  const diff = expiresAt - nowSec
  if (diff <= 0) return 'Expired'
  if (diff < 3600) return `Expires in ${Math.max(1, Math.ceil(diff / 60))}m`
  if (diff < 86400) return `Expires in ${Math.ceil(diff / 3600)}h`
  return `Expires in ${Math.ceil(diff / 86400)}d`
}

interface ContactOption {
  pubkey: string
  label: string
  sub: string
}

export function ServerSettingsModal({
  server,
  initialTab = 'overview',
  engine,
  servers,
  onClose,
  onLeftServer,
  onPlaySound,
  onShowQr,
}: ServerSettingsModalProps) {
  const [tab, setTab] = useState<ServerSettingsTab>(initialTab)
  const [copiedMode, setCopiedMode] = useState<'url' | 'code' | null>(null)
  const [copiedInviteId, setCopiedInviteId] = useState<string | null>(null)
  const [dmSearch, setDmSearch] = useState('')
  const [sentDmPubkeys, setSentDmPubkeys] = useState<Record<string, boolean>>({})
  const [sendingDmPubkey, setSendingDmPubkey] = useState<string | null>(null)

  // Metadata & icon edit drafts
  const [nameDraft, setNameDraft] = useState('')
  const [descDraft, setDescDraft] = useState('')
  const [specifierDraft, setSpecifierDraft] = useState('')
  const [accentDraft, setAccentDraft] = useState('#22E584')
  const [savingMeta, setSavingMeta] = useState(false)
  const [iconCropFile, setIconCropFile] = useState<File | null>(null)
  const [iconUploading, setIconUploading] = useState(false)
  const [iconError, setIconError] = useState<string | null>(null)
  const [failedPictureUrl, setFailedPictureUrl] = useState<string | null>(null)
  const iconFileInputRef = useRef<HTMLInputElement | null>(null)

  // Channels edit drafts
  const [newChanName, setNewChanName] = useState('')
  const [newChanTopic, setNewChanTopic] = useState('')
  const [addingChan, setAddingChan] = useState(false)

  // Legacy Mod / Ban drafts
  const [modKeyDraft, setModKeyDraft] = useState('')
  const [banKeyDraft, setBanKeyDraft] = useState('')
  const [banReasonDraft, setBanReasonDraft] = useState('')
  const [confirmLeave, setConfirmLeave] = useState(false)

  // v2 Security, Rotation Policy & Upgrade drafts
  const [rotatingKey, setRotatingKey] = useState(false)
  const [upgradingV2, setUpgradingV2] = useState(false)
  const [confirmUpgradeV2, setConfirmUpgradeV2] = useState(false)
  const [savingPolicy, setSavingPolicy] = useState(false)
  const [policyDraft, setPolicyDraft] = useState<GroupRotationPolicy>({
    maxAgeDays: 7,
    maxMessages: 500,
    autoRotateOnKick: true,
    autoRotateOnInviteRevoke: true,
    autoRotateOnRoleDowngrade: true,
  })

  // v2 Roles create & inline edit drafts
  const [newRoleName, setNewRoleName] = useState('')
  const [newRoleColor, setNewRoleColor] = useState<string>(ROLE_COLOR_CHOICES[0])
  const [newRoleRank, setNewRoleRank] = useState<number>(200)
  const [newRolePerms, setNewRolePerms] = useState<GroupPermissionSet>(() =>
    makeDefaultNewRolePerms(),
  )
  const [creatingRole, setCreatingRole] = useState(false)
  const [editingRoleId, setEditingRoleId] = useState<string | null>(null)
  const [editRoleName, setEditRoleName] = useState('')
  const [editRoleColor, setEditRoleColor] = useState<string>(ROLE_COLOR_CHOICES[0])
  const [editRoleRank, setEditRoleRank] = useState<number>(200)
  const [editRolePerms, setEditRolePerms] = useState<GroupPermissionSet>(() =>
    makeDefaultNewRolePerms(),
  )
  const [savingRoleEdit, setSavingRoleEdit] = useState(false)

  // v2 Members add & mute chooser drafts
  const [addMemberKeyDraft, setAddMemberKeyDraft] = useState('')
  const [addMemberRoleId, setAddMemberRoleId] = useState('member')
  const [addingMember, setAddingMember] = useState(false)
  const [memberContactSearch, setMemberContactSearch] = useState('')
  const [mutePickerPk, setMutePickerPk] = useState<string | null>(null)
  const [busyMemberPk, setBusyMemberPk] = useState<string | null>(null)

  // v2 Invites create drafts
  const [inviteLabelDraft, setInviteLabelDraft] = useState('')
  const [inviteRoleId, setInviteRoleId] = useState('member')
  const [inviteExpiryKey, setInviteExpiryKey] = useState('7d')
  const [inviteMaxUsesKey, setInviteMaxUsesKey] = useState('unlimited')
  const [creatingInvite, setCreatingInvite] = useState(false)
  const [revokingInviteId, setRevokingInviteId] = useState<string | null>(null)

  const liveServer = useMemo(() => {
    if (!server) return null
    return servers.joinedServers.find((s) => s.id === server.id) ?? server
  }, [server, servers.joinedServers])

  const isV2 = Boolean(liveServer?.protocolVersion === 2 && liveServer?.v2State)
  const v2State = isV2 && liveServer?.v2State ? liveServer.v2State : null

  useEffect(() => {
    if (!liveServer) return
    const nextTab: ServerSettingsTab =
      liveServer.protocolVersion === 2 && initialTab === 'bans' ? 'moderation' : initialTab
    setTab(nextTab)
    setNameDraft(liveServer.name)
    setDescDraft(liveServer.description)
    setSpecifierDraft(sanitizeGroupSpecifier(liveServer.icon))
    setAccentDraft(liveServer.accentColor || '#22E584')
    setIconCropFile(null)
    setIconError(null)
    setFailedPictureUrl(null)
    setConfirmLeave(false)
    setConfirmUpgradeV2(false)
    setSentDmPubkeys({})
    setEditingRoleId(null)
    setMutePickerPk(null)
  }, [liveServer?.id, liveServer?.protocolVersion, initialTab]) // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => {
    if (!v2State) return
    setPolicyDraft({ ...v2State.rotationPolicy })
  }, [v2State?.rotationPolicy, v2State?.rev]) // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => {
    if (!liveServer) return
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        if (iconCropFile || document.querySelector('[data-icon-crop-modal="true"]')) {
          return
        }
        e.preventDefault()
        onClose()
      }
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [liveServer, iconCropFile, onClose])

  // Known peers/contacts for "Send Invite via Encrypted DM" & "Add Member"
  const allContacts = useMemo<ContactOption[]>(() => {
    const map = new Map<string, ContactOption>()
    const selfKeys = new Set([
      engine.identity.masterPubkey.toLowerCase(),
      engine.identity.activePubkey.toLowerCase(),
    ])

    for (const thread of engine.dmThreads) {
      const pk = thread.peerPubkey.toLowerCase()
      if (selfKeys.has(pk)) continue
      map.set(pk, {
        pubkey: pk,
        label: thread.peerDisplayHandle,
        sub: 'Encrypted DM thread',
      })
    }
    for (const trusted of engine.trustedPubkeys) {
      const pk = trusted.pubkey.toLowerCase()
      if (selfKeys.has(pk) || map.has(pk)) continue
      map.set(pk, {
        pubkey: pk,
        label: trusted.label ? `@${trusted.label}` : shortPubkey(pk, 8, 6),
        sub: 'Trusted peer',
      })
    }
    for (const peer of engine.peers) {
      const pk = peer.pubkey.toLowerCase()
      if (peer.isSelf || selfKeys.has(pk) || map.has(pk)) continue
      map.set(pk, {
        pubkey: pk,
        label: peer.displayHandle,
        sub: 'Active peer',
      })
    }
    return Array.from(map.values())
  }, [engine.dmThreads, engine.trustedPubkeys, engine.peers, engine.identity])

  const dmContacts = useMemo<ContactOption[]>(() => {
    const q = dmSearch.trim().toLowerCase()
    if (!q) return allContacts
    return allContacts.filter(
      (c) => c.label.toLowerCase().includes(q) || c.pubkey.toLowerCase().includes(q),
    )
  }, [allContacts, dmSearch])

  const v2AddableContacts = useMemo<ContactOption[]>(() => {
    if (!v2State) return []
    const existing = new Set(v2State.members.map((m) => m.pubkey.toLowerCase()))
    const banned = new Set(v2State.bannedPubkeys.map((pk) => pk.toLowerCase()))
    const q = memberContactSearch.trim().toLowerCase()
    return allContacts.filter((c) => {
      if (existing.has(c.pubkey) || banned.has(c.pubkey)) return false
      if (!q) return true
      return c.label.toLowerCase().includes(q) || c.pubkey.toLowerCase().includes(q)
    })
  }, [allContacts, memberContactSearch, v2State])

  // Prefetch verified kind: 0 profile pictures for visible contacts, moderators, members, bans & audit log
  const visibleAvatarPubkeysKey = useMemo(() => {
    if (!liveServer) return ''
    const set = new Set<string>()
    const addPk = (raw?: string | null) => {
      if (!raw) return
      const pk = raw.trim().toLowerCase()
      if (/^[0-9a-f]{64}$/.test(pk)) set.add(pk)
    }
    for (const c of allContacts) addPk(c.pubkey)
    for (const pk of liveServer.moderators) addPk(pk)
    for (const m of servers.members) addPk(m.pubkey)
    for (const pk of liveServer.bannedPubkeys) addPk(pk)
    if (v2State) {
      for (const m of v2State.members) addPk(m.pubkey)
      for (const pk of v2State.bannedPubkeys) addPk(pk)
      for (const entry of v2State.auditLog.slice(-30)) {
        addPk(entry.actorPubkey)
        addPk(entry.targetPubkey)
      }
    }
    return Array.from(set).sort().join(',')
  }, [liveServer, allContacts, servers.members, v2State])

  const ensureProfilePictures = engine.ensureProfilePictures
  useEffect(() => {
    if (!visibleAvatarPubkeysKey) return
    ensureProfilePictures(visibleAvatarPubkeysKey.split(','))
  }, [visibleAvatarPubkeysKey, ensureProfilePictures])

  if (!liveServer) return null

  const nowSec = Math.floor(Date.now() / 1000)
  const myMasterPk = engine.identity.masterPubkey.toLowerCase()
  const myKeys = new Set([myMasterPk, engine.identity.activePubkey.toLowerCase()])
  const rawFounderPk = (liveServer.founderPubkey || '').trim().toLowerCase()
  const isFounder =
    (!rawFounderPk && liveServer.kind === 'virtual') ||
    myKeys.has(rawFounderPk) ||
    (servers.activeServer?.id === liveServer.id && servers.myRole === 'founder')

  const myEffectiveRole = v2State ? getMemberEffectiveRole(v2State, myMasterPk) : null
  const myRoleRank = v2State ? (myEffectiveRole?.rank ?? 0) : isFounder ? 1000 : 100
  const myPerms: GroupPermissionSet = v2State
    ? getMemberPermissions(v2State, myMasterPk)
    : servers.myPermissions

  const isModOrAdmin = isV2
    ? isFounder ||
      myPerms.manageMetadata ||
      myPerms.manageChannels ||
      myPerms.manageRoles ||
      myPerms.kickBan ||
      myPerms.muteMembers ||
      myPerms.invite ||
      myPerms.rotateKeys
    : isFounder ||
      liveServer.moderators.some((pk) => myKeys.has(pk.toLowerCase())) ||
      Boolean(liveServer.admins?.some((a) => myKeys.has(a.pubkey.toLowerCase()))) ||
      (servers.activeServer?.id === liveServer.id && servers.canModerate)

  const canEditMetadata = isV2 ? myPerms.manageMetadata : isModOrAdmin
  const canEditIcon = isV2
    ? myPerms.manageMetadata
    : liveServer.kind === 'virtual'
      ? isFounder
      : isModOrAdmin
  const canManageChannels = isV2 ? myPerms.manageChannels : isModOrAdmin

  const showLegacyV1Upgrade =
    liveServer.kind === 'virtual' &&
    liveServer.encrypted &&
    liveServer.protocolVersion !== 2 &&
    isFounder

  const hasCustomPicture = hasUploadedGroupPicture(liveServer.picture)
  const showCustomPicture = hasCustomPicture && failedPictureUrl !== liveServer.picture
  const liveSpecifier = getGroupSpecifier(liveServer.name, liveServer.icon)
  const draftSpecifier = getGroupSpecifier(nameDraft || liveServer.name, specifierDraft)
  const autoSpecifierPlaceholder = getGroupSpecifier(nameDraft || liveServer.name)

  const inviteData = !isV2 ? servers.buildInviteLink(liveServer.id) : null

  const sortedV2Roles: GroupRoleDefinition[] = v2State
    ? [...v2State.roles].sort((a, b) => b.rank - a.rank || a.name.localeCompare(b.name))
    : []

  const assignableRoles: GroupRoleDefinition[] = sortedV2Roles.filter(
    (r) => r.rank < myRoleRank && r.id !== 'founder',
  )

  const sortedV2Members = v2State
    ? [...v2State.members].sort((a, b) => {
        const ra = getMemberEffectiveRole(v2State, a.pubkey)?.rank ?? 0
        const rb = getMemberEffectiveRole(v2State, b.pubkey)?.rank ?? 0
        if (rb !== ra) return rb - ra
        return a.joinedAt - b.joinedAt
      })
    : []

  const mutedV2Members = v2State
    ? sortedV2Members.filter((m) => isMemberMuted(v2State, m.pubkey, nowSec))
    : []

  const sortedV2Invites: GroupInviteRecord[] = v2State
    ? [...v2State.invites].sort((a, b) => {
        const aRevoked = Boolean(a.revokedAt)
        const bRevoked = Boolean(b.revokedAt)
        if (aRevoked !== bRevoked) return aRevoked ? 1 : -1
        return b.createdAt - a.createdAt
      })
    : []

  const activeV2InvitesCount = sortedV2Invites.filter(
    (inv) => !inv.revokedAt && (!inv.expiresAt || inv.expiresAt > nowSec),
  ).length

  const totalLockboxSlots = v2State ? v2State.members.length + activeV2InvitesCount : 0
  const usesBlossomLockbox = totalLockboxSlots > INLINE_LOCKBOX_THRESHOLD

  const resolveDisplayForPubkey = (pubkey: string, hint?: string): { base: string; suffix: string } => {
    const pk = pubkey.toLowerCase()
    const rosterMatch = servers.members.find((m) => m.pubkey.toLowerCase() === pk)
    if (rosterMatch?.nickname) {
      return formatHandle(rosterMatch.nickname, pk)
    }
    const peer = engine.getPeerByPubkey(pk)
    if (peer?.nickname) {
      return formatHandle(peer.nickname, pk)
    }
    const dmMatch = engine.dmThreads.find((t) => t.peerPubkey.toLowerCase() === pk)
    if (dmMatch?.peerNickname) {
      return formatHandle(dmMatch.peerNickname, pk)
    }
    if (myKeys.has(pk)) {
      return formatHandle(engine.identity.nickname, pk)
    }
    return formatHandle(hint || '', pk)
  }

  const handleCopyInvite = async (mode: 'url' | 'code') => {
    if (!inviteData) return
    const text = mode === 'url' ? inviteData.url : inviteData.code
    try {
      await navigator.clipboard.writeText(text)
      setCopiedMode(mode)
      onPlaySound?.('click')
      engine.pushToast('success', mode === 'url' ? 'Copied invite link' : 'Copied invite code')
      window.setTimeout(() => setCopiedMode((prev) => (prev === mode ? null : prev)), 1800)
    } catch {
      engine.pushToast('error', 'Clipboard copy failed')
    }
  }

  const handleCopyV2InviteUrl = async (inviteId: string, url: string) => {
    try {
      await navigator.clipboard.writeText(url)
      setCopiedInviteId(inviteId)
      onPlaySound?.('click')
      engine.pushToast('success', 'Copied revocable v2 invite link')
      window.setTimeout(
        () => setCopiedInviteId((prev) => (prev === inviteId ? null : prev)),
        2000,
      )
    } catch {
      engine.pushToast('error', 'Clipboard copy failed')
    }
  }

  const handleSendDmInvite = async (pubkey: string) => {
    setSendingDmPubkey(pubkey)
    try {
      const ok = await servers.sendInviteViaDm(liveServer.id, pubkey)
      if (ok) {
        setSentDmPubkeys((prev) => ({ ...prev, [pubkey]: true }))
        onPlaySound?.('dm')
      }
    } finally {
      setSendingDmPubkey(null)
    }
  }

  const handleSaveMetadata = async (e: FormEvent) => {
    e.preventDefault()
    if (!canEditMetadata || savingMeta || !nameDraft.trim()) return
    setSavingMeta(true)
    try {
      const ok = await servers.updateServerMetadata(liveServer.id, {
        name: nameDraft.trim(),
        description: descDraft.trim(),
        ...(canEditIcon ? { icon: sanitizeGroupSpecifier(specifierDraft) } : {}),
        accentColor: accentDraft,
      })
      if (ok) onPlaySound?.('click')
    } finally {
      setSavingMeta(false)
    }
  }

  const handleIconFileSelect = (e: ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0]
    e.target.value = ''
    if (!file || !canEditIcon || iconUploading) return
    if (!file.type.startsWith('image/')) {
      setIconError('Choose an image file (PNG, JPG, GIF, or WebP).')
      return
    }
    setIconError(null)
    setIconCropFile(file)
  }

  const handleIconCropConfirm = async (croppedBlob: Blob) => {
    if (!canEditIcon || iconUploading) return
    setIconUploading(true)
    setIconError(null)
    try {
      const res = await servers.uploadServerIcon(liveServer.id, croppedBlob)
      if (res.ok) {
        setFailedPictureUrl(null)
        setIconCropFile(null)
        onPlaySound?.('send')
      } else {
        setIconError(res.error || 'Could not upload group icon.')
        setIconCropFile(null)
      }
    } catch (err) {
      setIconError(err instanceof Error ? err.message : 'Could not upload group icon.')
      setIconCropFile(null)
    } finally {
      setIconUploading(false)
    }
  }

  const handleRemoveIcon = async () => {
    if (!canEditIcon || iconUploading || !hasCustomPicture) return
    setIconUploading(true)
    setIconError(null)
    try {
      const ok = await servers.updateServerMetadata(liveServer.id, { picture: null })
      if (ok) {
        setFailedPictureUrl(null)
        onPlaySound?.('click')
      } else {
        setIconError('Could not remove group icon.')
      }
    } finally {
      setIconUploading(false)
    }
  }

  const handleAddChannel = async (e: FormEvent) => {
    e.preventDefault()
    const clean = newChanName.trim().replace(/^#+/, '')
    if (!clean || addingChan) return
    setAddingChan(true)
    try {
      const ok = await servers.addChannel(
        liveServer.id,
        clean,
        newChanTopic.trim() || undefined,
      )
      if (ok) {
        setNewChanName('')
        setNewChanTopic('')
        onPlaySound?.('tune')
      }
    } finally {
      setAddingChan(false)
    }
  }

  const handleAddModerator = async (e: FormEvent) => {
    e.preventDefault()
    const clean = modKeyDraft.trim()
    if (!clean) return
    const ok = await servers.addModerator(liveServer.id, clean)
    if (ok) {
      setModKeyDraft('')
      onPlaySound?.('click')
    }
  }

  const handleBanSubmit = async (e: FormEvent) => {
    e.preventDefault()
    const clean = banKeyDraft.trim()
    if (!clean) return
    const ok = await servers.banMember(liveServer.id, clean, banReasonDraft.trim() || undefined)
    if (ok) {
      setBanKeyDraft('')
      setBanReasonDraft('')
      onPlaySound?.('click')
    }
  }

  const handleRotateKeyNow = async () => {
    if (!isV2 || !myPerms.rotateKeys || rotatingKey) return
    setRotatingKey(true)
    try {
      const ok = await servers.rotateGroupKey(liveServer.id, 'manual-rotation')
      if (ok) onPlaySound?.('tune')
    } finally {
      setRotatingKey(false)
    }
  }

  const handleSaveRotationPolicy = async (e: FormEvent) => {
    e.preventDefault()
    if (!isV2 || !myPerms.rotateKeys || savingPolicy) return
    setSavingPolicy(true)
    try {
      const ok = await servers.updateRotationPolicy(liveServer.id, {
        maxAgeDays: Math.max(1, Math.min(365, Math.round(policyDraft.maxAgeDays || 7))),
        maxMessages: Math.max(50, Math.min(50000, Math.round(policyDraft.maxMessages || 500))),
        autoRotateOnKick: policyDraft.autoRotateOnKick,
        autoRotateOnInviteRevoke: policyDraft.autoRotateOnInviteRevoke,
        autoRotateOnRoleDowngrade: policyDraft.autoRotateOnRoleDowngrade,
      })
      if (ok) onPlaySound?.('click')
    } finally {
      setSavingPolicy(false)
    }
  }

  const handleUpgradeToV2 = async () => {
    if (!showLegacyV1Upgrade || upgradingV2) return
    if (!confirmUpgradeV2) {
      setConfirmUpgradeV2(true)
      window.setTimeout(() => setConfirmUpgradeV2(false), 5000)
      return
    }
    setUpgradingV2(true)
    try {
      const ok = await servers.upgradeVirtualServerToV2(liveServer.id)
      if (ok) {
        setConfirmUpgradeV2(false)
        onPlaySound?.('tune')
      }
    } finally {
      setUpgradingV2(false)
    }
  }

  const handleCreateRole = async (e: FormEvent) => {
    e.preventDefault()
    if (!isV2 || !myPerms.manageRoles || creatingRole) return
    const cleanName = newRoleName.trim()
    if (!cleanName) return
    const maxAllowedRank = Math.max(1, myRoleRank - 1)
    const boundedRank = Math.max(1, Math.min(maxAllowedRank, Math.round(newRoleRank || 100)))
    setCreatingRole(true)
    try {
      const created = await servers.createRole(liveServer.id, {
        name: cleanName,
        color: newRoleColor,
        rank: boundedRank,
        permissions: newRolePerms,
      })
      if (created) {
        setNewRoleName('')
        setNewRoleRank(Math.min(200, maxAllowedRank))
        setNewRolePerms(makeDefaultNewRolePerms())
        onPlaySound?.('tune')
      }
    } finally {
      setCreatingRole(false)
    }
  }

  const handleStartEditRole = (role: GroupRoleDefinition) => {
    setEditingRoleId(role.id)
    setEditRoleName(role.name)
    setEditRoleColor(role.color)
    setEditRoleRank(role.rank)
    setEditRolePerms({ ...role.permissions })
  }

  const handleSaveRoleEdit = async (e: FormEvent, roleId: string) => {
    e.preventDefault()
    if (!isV2 || !myPerms.manageRoles || savingRoleEdit) return
    const cleanName = editRoleName.trim()
    if (!cleanName) return
    const maxAllowedRank = Math.max(1, myRoleRank - 1)
    const boundedRank = Math.max(1, Math.min(maxAllowedRank, Math.round(editRoleRank || 100)))
    setSavingRoleEdit(true)
    try {
      const ok = await servers.updateRole(liveServer.id, roleId, {
        name: cleanName,
        color: editRoleColor,
        rank: boundedRank,
        permissions: editRolePerms,
      })
      if (ok) {
        setEditingRoleId(null)
        onPlaySound?.('click')
      }
    } finally {
      setSavingRoleEdit(false)
    }
  }

  const handleAddMemberDirect = async (e: FormEvent) => {
    e.preventDefault()
    const cleanKey = addMemberKeyDraft.trim()
    if (!isV2 || !myPerms.invite || !cleanKey || addingMember) return
    setAddingMember(true)
    try {
      const ok = await servers.addMemberDirect(
        liveServer.id,
        cleanKey,
        assignableRoles.some((r) => r.id === addMemberRoleId) ? addMemberRoleId : 'member',
      )
      if (ok) {
        setAddMemberKeyDraft('')
        onPlaySound?.('tune')
      }
    } finally {
      setAddingMember(false)
    }
  }

  const handleAddMemberContact = async (pubkey: string) => {
    if (!isV2 || !myPerms.invite || busyMemberPk) return
    setBusyMemberPk(pubkey)
    try {
      const ok = await servers.addMemberDirect(
        liveServer.id,
        pubkey,
        assignableRoles.some((r) => r.id === addMemberRoleId) ? addMemberRoleId : 'member',
      )
      if (ok) onPlaySound?.('tune')
    } finally {
      setBusyMemberPk(null)
    }
  }

  const handleCreateV2Invite = async (e: FormEvent) => {
    e.preventDefault()
    if (!isV2 || !myPerms.invite || creatingInvite) return
    const expOpt =
      INVITE_EXPIRY_OPTIONS.find((o) => o.value === inviteExpiryKey) ?? INVITE_EXPIRY_OPTIONS[3]
    const usesOpt =
      INVITE_MAX_USES_OPTIONS.find((o) => o.value === inviteMaxUsesKey) ??
      INVITE_MAX_USES_OPTIONS[0]
    const safeRoleId = assignableRoles.some((r) => r.id === inviteRoleId)
      ? inviteRoleId
      : (assignableRoles.find((r) => r.id === 'member')?.id ?? assignableRoles[0]?.id ?? 'member')

    setCreatingInvite(true)
    try {
      const res = await servers.createGroupInvite(liveServer.id, {
        label: inviteLabelDraft.trim() || undefined,
        roleId: safeRoleId,
        expiresInSec: expOpt.sec,
        maxUses: usesOpt.maxUses,
      })
      if (res) {
        setInviteLabelDraft('')
        onPlaySound?.('tune')
        try {
          await navigator.clipboard.writeText(res.url)
          setCopiedInviteId(res.record.id)
          engine.pushToast('success', 'Invite link created & copied')
          window.setTimeout(
            () => setCopiedInviteId((prev) => (prev === res.record.id ? null : prev)),
            2200,
          )
        } catch {
          engine.pushToast('success', 'Revocable invite link created')
        }
      }
    } finally {
      setCreatingInvite(false)
    }
  }

  const handleRevokeV2Invite = async (inviteId: string) => {
    if (!isV2 || revokingInviteId) return
    setRevokingInviteId(inviteId)
    try {
      const ok = await servers.revokeGroupInvite(liveServer.id, inviteId)
      if (ok) onPlaySound?.('click')
    } finally {
      setRevokingInviteId(null)
    }
  }

  const handleLeave = async () => {
    if (!confirmLeave) {
      setConfirmLeave(true)
      window.setTimeout(() => setConfirmLeave(false), 3500)
      return
    }
    onPlaySound?.('click')
    await servers.leaveServer(liveServer.id)
    onLeftServer?.()
    onClose()
  }

  return (
    <div className="ag-modal-backdrop" onClick={onClose} role="presentation">
      <div
        className="ag-srv-modal"
        role="dialog"
        aria-modal="true"
        aria-labelledby="ag-srv-settings-title"
        onClick={(e) => e.stopPropagation()}
      >
        {/* Header */}
        <div className="ag-srv-modal-head">
          <div className="ag-srv-head-identity">
            <div
              className="ag-srv-head-emblem"
              style={
                {
                  '--srv-accent': liveServer.accentColor || 'var(--accent)',
                } as CSSProperties
              }
              aria-hidden="true"
            >
              {showCustomPicture ? (
                <img
                  src={liveServer.picture}
                  alt=""
                  loading="lazy"
                  referrerPolicy="no-referrer"
                  onError={() => setFailedPictureUrl(liveServer.picture ?? null)}
                />
              ) : (
                <span className="mono">{liveSpecifier}</span>
              )}
            </div>
            <div className="ag-srv-modal-title-group">
              <h2 id="ag-srv-settings-title" className="ag-srv-modal-title truncate">
                {liveServer.name}
              </h2>
              <div className="ag-srv-info-badges">
                {liveServer.kind === 'nip29' ? (
                  <span className="ag-badge ag-badge-mesh">
                    <Server size={9} />
                    <span>HOSTED</span>
                  </span>
                ) : isV2 && v2State ? (
                  <>
                    <span className="ag-badge ag-badge-dm">
                      <Lock size={9} />
                      <span>v2 E2EE</span>
                    </span>
                    <span className="ag-badge ag-badge-muted mono">Epoch #{v2State.epoch}</span>
                  </>
                ) : liveServer.encrypted ? (
                  <span className="ag-badge ag-badge-dm">
                    <Lock size={9} />
                    <span>ENCRYPTED</span>
                  </span>
                ) : (
                  <span className="ag-badge ag-badge-accent">PUBLIC</span>
                )}
                {isV2 && myEffectiveRole ? (
                  <span
                    className="ag-member-role-pill"
                    style={{ '--role-color': myEffectiveRole.color } as CSSProperties}
                  >
                    {myEffectiveRole.name}
                  </span>
                ) : (
                  isModOrAdmin && (
                    <span className="ag-badge ag-badge-ok">
                      {isFounder ? 'FOUNDER' : 'MODERATOR'}
                    </span>
                  )
                )}
              </div>
            </div>
          </div>

          <button
            type="button"
            className="ag-icon-btn-sm"
            onClick={onClose}
            aria-label="Close group settings"
          >
            <X size={15} />
          </button>
        </div>

        {/* Settings Tabs */}
        <div
          className={`ag-segmented ag-srv-settings-tabs${isV2 ? ' is-v2' : ''}`}
          role="tablist"
          aria-label="Group settings tabs"
        >
          {isV2 && v2State ? (
            <>
              <button
                type="button"
                role="tab"
                aria-selected={tab === 'overview'}
                className={tab === 'overview' ? 'active' : ''}
                onClick={() => setTab('overview')}
              >
                Overview
              </button>
              <button
                type="button"
                role="tab"
                aria-selected={tab === 'channels'}
                className={tab === 'channels' ? 'active' : ''}
                onClick={() => setTab('channels')}
              >
                Channels ({liveServer.channels.length})
              </button>
              <button
                type="button"
                role="tab"
                aria-selected={tab === 'roles'}
                className={tab === 'roles' ? 'active' : ''}
                onClick={() => setTab('roles')}
              >
                Roles ({v2State.roles.length})
              </button>
              <button
                type="button"
                role="tab"
                aria-selected={tab === 'members'}
                className={tab === 'members' ? 'active' : ''}
                onClick={() => setTab('members')}
              >
                Members ({v2State.members.length})
              </button>
              <button
                type="button"
                role="tab"
                aria-selected={tab === 'invites'}
                className={tab === 'invites' ? 'active' : ''}
                onClick={() => setTab('invites')}
              >
                Invites ({activeV2InvitesCount})
              </button>
              <button
                type="button"
                role="tab"
                aria-selected={tab === 'moderation'}
                className={tab === 'moderation' ? 'active' : ''}
                onClick={() => setTab('moderation')}
              >
                Moderation
              </button>
            </>
          ) : (
            <>
              <button
                type="button"
                role="tab"
                aria-selected={tab === 'overview'}
                className={tab === 'overview' ? 'active' : ''}
                onClick={() => setTab('overview')}
              >
                Overview &amp; Invite
              </button>
              {liveServer.kind === 'virtual' && (
                <button
                  type="button"
                  role="tab"
                  aria-selected={tab === 'channels'}
                  className={tab === 'channels' ? 'active' : ''}
                  onClick={() => setTab('channels')}
                >
                  Channels ({liveServer.channels.length})
                </button>
              )}
              <button
                type="button"
                role="tab"
                aria-selected={tab === 'members'}
                className={tab === 'members' ? 'active' : ''}
                onClick={() => setTab('members')}
              >
                Mods &amp; Roster
              </button>
              <button
                type="button"
                role="tab"
                aria-selected={tab === 'bans'}
                className={tab === 'bans' ? 'active' : ''}
                onClick={() => setTab('bans')}
              >
                Bans ({liveServer.bannedPubkeys.length})
              </button>
            </>
          )}
        </div>

        {/* Body */}
        <div className="ag-srv-modal-body">
          {/* TAB: OVERVIEW */}
          {tab === 'overview' && (
            <div className="ag-srv-settings-stack">
              {/* Legacy v1 -> v2 Secure Group Upgrade Banner (Founders Only) */}
              {showLegacyV1Upgrade && (
                <section className="ag-panel-card ag-srv-v2-upgrade-card">
                  <div className="ag-panel-card-head">
                    <div className="ag-panel-card-title">
                      <Sparkles size={13} />
                      <span>UPGRADE TO v2 SECURE GROUP</span>
                    </div>
                  </div>
                  <p className="ag-field-hint">
                    Upgrade this legacy encrypted group to <strong>v2 E2EE</strong> for rotating
                    per-member epoch keys, encrypted group metadata, custom roles, message
                    edit/delete moderation, and revocable invite links. Existing channels,
                    moderators, and members are preserved.
                  </p>
                  <div className="ag-srv-v2-upgrade-actions">
                    <button
                      type="button"
                      className="ag-btn ag-btn-primary ag-btn-sm"
                      disabled={upgradingV2}
                      onClick={() => void handleUpgradeToV2()}
                    >
                      {upgradingV2 ? (
                        <>
                          <Loader2 size={13} className="ag-spin" />
                          <span>Upgrading…</span>
                        </>
                      ) : confirmUpgradeV2 ? (
                        <>
                          <Check size={13} />
                          <span>Confirm Upgrade to v2</span>
                        </>
                      ) : (
                        <>
                          <Sparkles size={13} />
                          <span>Upgrade to v2 Secure Group</span>
                        </>
                      )}
                    </button>
                    {confirmUpgradeV2 && !upgradingV2 && (
                      <button
                        type="button"
                        className="ag-btn ag-btn-ghost ag-btn-xs"
                        onClick={() => setConfirmUpgradeV2(false)}
                      >
                        Cancel
                      </button>
                    )}
                  </div>
                </section>
              )}

              {/* v2 Security & Autorotation Card */}
              {isV2 && v2State && (
                <section className="ag-panel-card">
                  <div className="ag-panel-card-head">
                    <div className="ag-panel-card-title">
                      <KeyRound size={13} />
                      <span>SECURITY &amp; KEY AUTOROTATION</span>
                    </div>
                    {myPerms.rotateKeys && (
                      <button
                        type="button"
                        className="ag-btn ag-btn-primary ag-btn-xs"
                        disabled={rotatingKey}
                        onClick={() => void handleRotateKeyNow()}
                      >
                        {rotatingKey ? (
                          <Loader2 size={11} className="ag-spin" />
                        ) : (
                          <RefreshCw size={11} />
                        )}
                        <span>{rotatingKey ? 'Rotating…' : 'Rotate Key Now'}</span>
                      </button>
                    )}
                  </div>

                  <div className="ag-srv-v2-stats-grid">
                    <div className="ag-srv-v2-stat">
                      <span className="ag-srv-v2-stat-label">Current Epoch</span>
                      <strong className="mono tabular">Epoch #{v2State.epoch}</strong>
                    </div>
                    <div className="ag-srv-v2-stat">
                      <span className="ag-srv-v2-stat-label">Last Rotated</span>
                      <strong className="tabular">
                        {formatUnixDateTime(v2State.epochStartedAt)}
                      </strong>
                    </div>
                    <div className="ag-srv-v2-stat">
                      <span className="ag-srv-v2-stat-label">Verified Members</span>
                      <strong className="tabular">{v2State.members.length}</strong>
                    </div>
                    <div className="ag-srv-v2-stat">
                      <span className="ag-srv-v2-stat-label">Key Storage</span>
                      <strong>
                        {usesBlossomLockbox
                          ? 'Blossom-Backed'
                          : `Inline (≤${INLINE_LOCKBOX_THRESHOLD})`}
                      </strong>
                    </div>
                  </div>

                  <form
                    className="ag-srv-form"
                    onSubmit={(e) => void handleSaveRotationPolicy(e)}
                  >
                    <div className="ag-srv-v2-policy-grid">
                      <label className="ag-srv-v2-field">
                        <span className="ag-field-label">Max Key Age (days)</span>
                        <input
                          type="number"
                          min={1}
                          max={365}
                          className="ag-input mono"
                          disabled={!myPerms.rotateKeys}
                          value={policyDraft.maxAgeDays}
                          onChange={(e) =>
                            setPolicyDraft((prev) => ({
                              ...prev,
                              maxAgeDays: Number(e.target.value) || 1,
                            }))
                          }
                        />
                      </label>
                      <label className="ag-srv-v2-field">
                        <span className="ag-field-label">Max Messages / Epoch</span>
                        <input
                          type="number"
                          min={50}
                          max={50000}
                          step={50}
                          className="ag-input mono"
                          disabled={!myPerms.rotateKeys}
                          value={policyDraft.maxMessages}
                          onChange={(e) =>
                            setPolicyDraft((prev) => ({
                              ...prev,
                              maxMessages: Number(e.target.value) || 50,
                            }))
                          }
                        />
                      </label>
                    </div>

                    <div className="ag-srv-inline-toggles">
                      <label className="ag-srv-check-pill">
                        <input
                          type="checkbox"
                          disabled={!myPerms.rotateKeys}
                          checked={policyDraft.autoRotateOnKick}
                          onChange={(e) =>
                            setPolicyDraft((prev) => ({
                              ...prev,
                              autoRotateOnKick: e.target.checked,
                            }))
                          }
                        />
                        <span>Rotate on kick / ban</span>
                      </label>
                      <label className="ag-srv-check-pill">
                        <input
                          type="checkbox"
                          disabled={!myPerms.rotateKeys}
                          checked={policyDraft.autoRotateOnInviteRevoke}
                          onChange={(e) =>
                            setPolicyDraft((prev) => ({
                              ...prev,
                              autoRotateOnInviteRevoke: e.target.checked,
                            }))
                          }
                        />
                        <span>Rotate on invite revoke</span>
                      </label>
                      <label className="ag-srv-check-pill">
                        <input
                          type="checkbox"
                          disabled={!myPerms.rotateKeys}
                          checked={policyDraft.autoRotateOnRoleDowngrade}
                          onChange={(e) =>
                            setPolicyDraft((prev) => ({
                              ...prev,
                              autoRotateOnRoleDowngrade: e.target.checked,
                            }))
                          }
                        />
                        <span>Rotate on role downgrade</span>
                      </label>
                    </div>

                    {myPerms.rotateKeys && (
                      <div className="ag-srv-v2-policy-footer">
                        <button
                          type="submit"
                          className="ag-btn ag-btn-secondary ag-btn-xs"
                          disabled={savingPolicy}
                        >
                          {savingPolicy ? (
                            <Loader2 size={11} className="ag-spin" />
                          ) : (
                            'Save Rotation Policy'
                          )}
                        </button>
                      </div>
                    )}
                  </form>
                </section>
              )}

              {/* Legacy Shareable Invite Box (v1 & NIP-29) */}
              {inviteData && (
                <section className="ag-panel-card">
                  <div className="ag-panel-card-head">
                    <div className="ag-panel-card-title">
                      <Send size={13} />
                      <span>SHAREABLE INVITE</span>
                    </div>
                  </div>

                  {liveServer.encrypted && (
                    <div className="ag-privacy-callout">
                      <AlertTriangle size={13} />
                      <span>
                        This invite includes the <strong>group decryption key</strong>. Share only
                        with invited people.
                      </span>
                    </div>
                  )}

                  <div className="ag-key-row">
                    <div className="ag-key-meta">
                      <span className="ag-key-label">INVITE LINK</span>
                      <span className="ag-key-value mono truncate" title={inviteData.url}>
                        {inviteData.url}
                      </span>
                    </div>
                    <div className="ag-key-actions">
                      <button
                        type="button"
                        className="ag-btn ag-btn-primary ag-btn-xs"
                        onClick={() => void handleCopyInvite('url')}
                      >
                        {copiedMode === 'url' ? <Check size={12} /> : <Copy size={12} />}
                        <span>{copiedMode === 'url' ? 'Copied' : 'Copy Link'}</span>
                      </button>
                      {onShowQr && (
                        <button
                          type="button"
                          className="ag-btn ag-btn-secondary ag-btn-xs"
                          onClick={() => {
                            onPlaySound?.('click')
                            onShowQr({
                              kind: 'server',
                              title: liveServer.name,
                              subtitle: liveServer.encrypted
                                ? 'Encrypted group invite'
                                : 'Group invite link',
                              url: inviteData.url,
                              codeLabel: 'Invite code',
                              codeValue: inviteData.code,
                            })
                          }}
                          title="Show invite QR code"
                        >
                          <QrCode size={12} />
                          <span>Show QR</span>
                        </button>
                      )}
                      <button
                        type="button"
                        className="ag-btn ag-btn-secondary ag-btn-xs"
                        onClick={() => void handleCopyInvite('code')}
                        title="Copy compact invite code"
                      >
                        {copiedMode === 'code' ? <Check size={12} /> : <span>Code</span>}
                      </button>
                    </div>
                  </div>
                </section>
              )}

              {/* Send Invite via Encrypted DM (Legacy or v2 with invite permission) */}
              {(!isV2 || myPerms.invite) && (
                <section className="ag-panel-card">
                  <div className="ag-panel-card-head">
                    <div className="ag-panel-card-title">
                      <Lock size={13} />
                      <span>SEND INVITE VIA ENCRYPTED DM</span>
                    </div>
                    {isV2 && (
                      <button
                        type="button"
                        className="ag-btn ag-btn-ghost ag-btn-xs"
                        onClick={() => setTab('invites')}
                      >
                        <Link2 size={11} />
                        <span>Manage Invites</span>
                      </button>
                    )}
                  </div>

                  {dmContacts.length === 0 && !dmSearch ? (
                    <p className="ag-field-hint">
                      No recent peers or DM contacts yet. Copy an invite link or message a peer
                      first.
                    </p>
                  ) : (
                    <>
                      <div className="ag-search-field">
                        <Search size={13} className="ag-search-icon" />
                        <input
                          type="text"
                          className="ag-input ag-search-input"
                          placeholder="Search known peers or trusted contacts…"
                          value={dmSearch}
                          onChange={(e) => setDmSearch(e.target.value)}
                        />
                      </div>
                      <div className="ag-whitelist-list">
                        {dmContacts.slice(0, 12).map((contact) => {
                          const sent = Boolean(sentDmPubkeys[contact.pubkey])
                          const busy = sendingDmPubkey === contact.pubkey
                          return (
                            <div key={contact.pubkey} className="ag-whitelist-row">
                              <AvatarImg
                                pubkey={contact.pubkey}
                                pictureUrl={engine.getProfilePicture(contact.pubkey)}
                                className="ag-whitelist-avatar"
                                width={26}
                                height={26}
                              />
                              <div className="ag-whitelist-meta">
                                <span
                                  className="ag-whitelist-name truncate"
                                  style={{ color: pubkeyToColor(contact.pubkey) }}
                                >
                                  {contact.label}
                                </span>
                                <span className="ag-whitelist-npub">{contact.sub}</span>
                              </div>
                              <button
                                type="button"
                                className={`ag-btn ag-btn-xs ${sent ? 'ag-btn-ok-outline' : 'ag-btn-dm'}`}
                                onClick={() => void handleSendDmInvite(contact.pubkey)}
                                disabled={busy || sent}
                              >
                                {busy ? (
                                  <Loader2 size={11} className="ag-spin" />
                                ) : sent ? (
                                  <>
                                    <Check size={11} />
                                    <span>Sent</span>
                                  </>
                                ) : (
                                  <>
                                    <Send size={11} />
                                    <span>Send DM</span>
                                  </>
                                )}
                              </button>
                            </div>
                          )
                        })}
                      </div>
                    </>
                  )}
                </section>
              )}

              {/* Group Profile (Metadata & Icon) */}
              <section className="ag-panel-card">
                <div className="ag-panel-card-head">
                  <div className="ag-panel-card-title">
                    <Server size={13} />
                    <span>GROUP PROFILE</span>
                  </div>
                </div>

                <div className="ag-srv-emblem-row">
                  {canEditIcon && (
                    <input
                      ref={iconFileInputRef}
                      type="file"
                      accept="image/*"
                      style={{ display: 'none' }}
                      onChange={handleIconFileSelect}
                    />
                  )}

                  {canEditIcon ? (
                    <button
                      type="button"
                      className="ag-srv-emblem-preview ag-srv-emblem-btn"
                      style={
                        {
                          '--srv-accent': accentDraft || liveServer.accentColor || 'var(--accent)',
                        } as CSSProperties
                      }
                      disabled={iconUploading}
                      onClick={() => iconFileInputRef.current?.click()}
                      aria-label={hasCustomPicture ? 'Change group icon' : 'Upload group icon'}
                      title={hasCustomPicture ? 'Change group icon' : 'Upload group icon'}
                    >
                      {showCustomPicture ? (
                        <img
                          src={liveServer.picture}
                          alt=""
                          loading="lazy"
                          referrerPolicy="no-referrer"
                          onError={() => setFailedPictureUrl(liveServer.picture ?? null)}
                        />
                      ) : (
                        <span className="mono">{draftSpecifier}</span>
                      )}
                      <span
                        className={`ag-srv-emblem-overlay${iconUploading ? ' is-busy' : ''}`}
                        aria-hidden="true"
                      >
                        {iconUploading ? (
                          <Loader2 size={16} className="ag-spin" />
                        ) : (
                          <Camera size={16} />
                        )}
                      </span>
                    </button>
                  ) : (
                    <div
                      className="ag-srv-emblem-preview"
                      style={
                        {
                          '--srv-accent': liveServer.accentColor || 'var(--accent)',
                        } as CSSProperties
                      }
                      aria-label={`Group emblem ${liveSpecifier}`}
                    >
                      {showCustomPicture ? (
                        <img
                          src={liveServer.picture}
                          alt=""
                          loading="lazy"
                          referrerPolicy="no-referrer"
                          onError={() => setFailedPictureUrl(liveServer.picture ?? null)}
                        />
                      ) : (
                        <span className="mono">{liveSpecifier}</span>
                      )}
                    </div>
                  )}

                  <div className="ag-srv-emblem-copy">
                    {canEditIcon ? (
                      <>
                        <div className="ag-srv-emblem-actions">
                          <button
                            type="button"
                            className="ag-btn ag-btn-secondary ag-btn-xs"
                            disabled={iconUploading}
                            onClick={() => iconFileInputRef.current?.click()}
                          >
                            {iconUploading ? (
                              <Loader2 size={12} className="ag-spin" />
                            ) : (
                              <Upload size={12} />
                            )}
                            <span>{hasCustomPicture ? 'Change Icon' : 'Upload Icon'}</span>
                          </button>
                          {hasCustomPicture && (
                            <button
                              type="button"
                              className="ag-btn ag-btn-ghost ag-btn-xs"
                              disabled={iconUploading}
                              onClick={() => void handleRemoveIcon()}
                            >
                              <Trash2 size={12} />
                              <span>Remove Icon</span>
                            </button>
                          )}
                        </div>
                        <p className="ag-field-hint">
                          {hasCustomPicture
                            ? 'Custom square icon uploaded. Remove to revert to the 2-letter specifier.'
                            : 'Defaults to a 2-letter specifier. Upload an image to crop a custom icon.'}
                        </p>
                      </>
                    ) : (
                      <>
                        <span className="ag-srv-readonly-name truncate">{liveServer.name}</span>
                        <p className="ag-field-hint">
                          {liveServer.description ||
                            'You do not have permission to edit group metadata.'}
                        </p>
                      </>
                    )}
                  </div>
                </div>

                {iconError && (
                  <p className="ag-field-hint ag-field-hint-danger" role="alert">
                    {iconError}
                  </p>
                )}

                {canEditMetadata && (
                  <form className="ag-srv-form" onSubmit={(e) => void handleSaveMetadata(e)}>
                    <div className="ag-srv-meta-fields">
                      {canEditIcon && (
                        <div className="ag-srv-meta-specifier-col">
                          <label className="ag-field-label" htmlFor="ag-srv-settings-specifier">
                            2-Letter Specifier
                          </label>
                          <input
                            id="ag-srv-settings-specifier"
                            type="text"
                            maxLength={2}
                            className="ag-input mono ag-srv-specifier-input"
                            value={specifierDraft}
                            onChange={(e) =>
                              setSpecifierDraft(sanitizeGroupSpecifier(e.target.value))
                            }
                            placeholder={autoSpecifierPlaceholder}
                            aria-label="2-letter group specifier"
                            title="2-letter group specifier (optional)"
                          />
                        </div>
                      )}
                      <div className="ag-srv-meta-name-col">
                        <label className="ag-field-label" htmlFor="ag-srv-settings-name">
                          Group Name
                        </label>
                        <input
                          id="ag-srv-settings-name"
                          type="text"
                          maxLength={48}
                          className="ag-input"
                          value={nameDraft}
                          onChange={(e) => setNameDraft(e.target.value)}
                          placeholder="Group name"
                          aria-label="Group name"
                        />
                      </div>
                    </div>
                    <input
                      type="text"
                      maxLength={140}
                      className="ag-input"
                      value={descDraft}
                      onChange={(e) => setDescDraft(e.target.value)}
                      placeholder="Group description"
                      aria-label="Group description"
                    />
                    <div className="ag-srv-meta-save-row">
                      <div className="ag-color-swatches">
                        {ACCENT_CHOICES.map((hex) => (
                          <button
                            key={hex}
                            type="button"
                            className={`ag-color-swatch ${accentDraft === hex ? 'active' : ''}`}
                            style={{ backgroundColor: hex }}
                            onClick={() => setAccentDraft(hex)}
                            aria-label={`Select accent color ${hex}`}
                          >
                            {accentDraft === hex && <Check size={11} />}
                          </button>
                        ))}
                      </div>
                      <button
                        type="submit"
                        className="ag-btn ag-btn-primary ag-btn-sm"
                        disabled={savingMeta || !nameDraft.trim()}
                      >
                        {savingMeta ? <Loader2 size={12} className="ag-spin" /> : 'Save Changes'}
                      </button>
                    </div>
                  </form>
                )}
              </section>

              {/* Leave Server */}
              <section className="ag-panel-card ag-danger-card">
                <div className="ag-panel-card-head">
                  <div className="ag-panel-card-title ag-tone-danger">
                    <LogOut size={13} />
                    <span>LEAVE GROUP</span>
                  </div>
                  <button
                    type="button"
                    className="ag-btn ag-btn-danger-outline ag-btn-sm"
                    onClick={() => void handleLeave()}
                  >
                    <LogOut size={13} />
                    <span>{confirmLeave ? 'Click Again to Leave' : 'Leave Group'}</span>
                  </button>
                </div>
                <p className="ag-field-hint">
                  Removes this group{liveServer.encrypted ? ' and its local E2EE keys' : ''} from
                  your sidebar.
                </p>
              </section>
            </div>
          )}

          {/* TAB: CHANNELS (Virtual Servers & v2 Groups) */}
          {tab === 'channels' && liveServer.kind === 'virtual' && (
            <div className="ag-srv-settings-stack">
              {canManageChannels && (
                <section className="ag-panel-card">
                  <div className="ag-panel-card-head">
                    <div className="ag-panel-card-title">
                      <Plus size={13} />
                      <span>CREATE CHANNEL</span>
                    </div>
                  </div>
                  <form className="ag-srv-form" onSubmit={(e) => void handleAddChannel(e)}>
                    <div className="ag-jump-form">
                      <input
                        type="text"
                        maxLength={28}
                        className="ag-input mono"
                        placeholder="channel-name"
                        value={newChanName}
                        onChange={(e) => setNewChanName(e.target.value)}
                      />
                      <button
                        type="submit"
                        className="ag-btn ag-btn-primary"
                        disabled={!newChanName.trim() || addingChan}
                      >
                        {addingChan ? <Loader2 size={13} className="ag-spin" /> : 'Add'}
                      </button>
                    </div>
                    <input
                      type="text"
                      maxLength={100}
                      className="ag-input"
                      placeholder="Optional channel topic…"
                      value={newChanTopic}
                      onChange={(e) => setNewChanTopic(e.target.value)}
                    />
                  </form>
                </section>
              )}

              <div className="ag-blossom-list">
                {liveServer.channels.map((ch) => (
                  <div key={ch.id} className="ag-blossom-row">
                    <div className="ag-blossom-host-wrap">
                      <Hash size={13} className="ag-tone-muted" />
                      <div className="ag-whitelist-meta">
                        <span className="ag-blossom-host mono">{ch.name}</span>
                        {ch.topic && <span className="ag-whitelist-npub">{ch.topic}</span>}
                      </div>
                    </div>
                    {canManageChannels && ch.id !== 'general' && (
                      <button
                        type="button"
                        className="ag-icon-btn-xs ag-icon-btn-danger"
                        onClick={() => {
                          void servers.removeChannel(liveServer.id, ch.id)
                          onPlaySound?.('click')
                        }}
                        title={`Delete #${ch.name}`}
                        aria-label={`Delete #${ch.name}`}
                      >
                        <Trash2 size={12} />
                      </button>
                    )}
                  </div>
                ))}
              </div>
            </div>
          )}

          {/* TAB: ROLES (v2 Only) */}
          {tab === 'roles' && isV2 && v2State && (
            <div className="ag-srv-settings-stack">
              {myPerms.manageRoles && myRoleRank > 1 && (
                <section className="ag-panel-card">
                  <div className="ag-panel-card-head">
                    <div className="ag-panel-card-title">
                      <Plus size={13} />
                      <span>CREATE CUSTOM ROLE</span>
                    </div>
                  </div>
                  <form className="ag-srv-form" onSubmit={(e) => void handleCreateRole(e)}>
                    <div className="ag-srv-v2-inline-grid">
                      <label className="ag-srv-v2-field">
                        <span className="ag-field-label">Role Name</span>
                        <input
                          type="text"
                          maxLength={32}
                          className="ag-input"
                          placeholder="e.g. Core Contributor"
                          value={newRoleName}
                          onChange={(e) => setNewRoleName(e.target.value)}
                        />
                      </label>
                      <label className="ag-srv-v2-field ag-srv-v2-rank-field">
                        <span className="ag-field-label">Rank (&lt; {myRoleRank})</span>
                        <input
                          type="number"
                          min={1}
                          max={Math.max(1, myRoleRank - 1)}
                          className="ag-input mono"
                          value={newRoleRank}
                          onChange={(e) => setNewRoleRank(Number(e.target.value) || 1)}
                        />
                      </label>
                    </div>

                    <div>
                      <span className="ag-field-label">Role Color</span>
                      <div className="ag-color-swatches">
                        {ROLE_COLOR_CHOICES.map((hex) => (
                          <button
                            key={hex}
                            type="button"
                            className={`ag-color-swatch ${newRoleColor === hex ? 'active' : ''}`}
                            style={{ backgroundColor: hex }}
                            onClick={() => setNewRoleColor(hex)}
                            aria-label={`Select role color ${hex}`}
                          >
                            {newRoleColor === hex && <Check size={11} />}
                          </button>
                        ))}
                      </div>
                    </div>

                    <div>
                      <span className="ag-field-label">Permissions</span>
                      <div className="ag-srv-v2-perm-grid">
                        {ALL_GROUP_PERMISSION_KEYS.map((key) => (
                          <label key={key} className="ag-srv-v2-perm-check">
                            <input
                              type="checkbox"
                              checked={Boolean(newRolePerms[key])}
                              onChange={(e) =>
                                setNewRolePerms((prev) => ({
                                  ...prev,
                                  [key]: e.target.checked,
                                }))
                              }
                            />
                            <span>{PERMISSION_LABELS[key].label}</span>
                          </label>
                        ))}
                      </div>
                    </div>

                    <div className="ag-srv-v2-policy-footer">
                      <button
                        type="submit"
                        className="ag-btn ag-btn-primary ag-btn-sm"
                        disabled={creatingRole || !newRoleName.trim()}
                      >
                        {creatingRole ? (
                          <Loader2 size={12} className="ag-spin" />
                        ) : (
                          <>
                            <Plus size={12} />
                            <span>Create Role</span>
                          </>
                        )}
                      </button>
                    </div>
                  </form>
                </section>
              )}

              <section className="ag-panel-card">
                <div className="ag-panel-card-head">
                  <div className="ag-panel-card-title">
                    <Shield size={13} />
                    <span>GROUP ROLES</span>
                  </div>
                  <span className="ag-chip ag-chip-mono">{sortedV2Roles.length}</span>
                </div>

                <div className="ag-srv-v2-role-list">
                  {sortedV2Roles.map((role) => {
                    const memberCount = v2State.members.filter((m) => m.roleId === role.id).length
                    const canEditThisRole =
                      myPerms.manageRoles &&
                      role.id !== 'founder' &&
                      canActorManageRole(v2State, myMasterPk, role.rank)
                    const canDeleteThisRole = canEditThisRole && !role.isSystem
                    const enabledPerms = ALL_GROUP_PERMISSION_KEYS.filter(
                      (k) => role.permissions[k],
                    )
                    const isEditing = editingRoleId === role.id

                    return (
                      <div key={role.id} className="ag-srv-v2-role-card">
                        <div className="ag-srv-v2-role-head">
                          <div className="ag-srv-v2-role-title">
                            <span
                              className="ag-srv-v2-role-dot"
                              style={{ backgroundColor: role.color }}
                              aria-hidden="true"
                            />
                            <strong>{role.name}</strong>
                            <span className="ag-badge ag-badge-muted mono">Rank {role.rank}</span>
                            {role.isSystem && (
                              <span className="ag-badge ag-badge-muted">System</span>
                            )}
                            <span className="ag-srv-v2-role-count tabular">
                              {memberCount} {memberCount === 1 ? 'member' : 'members'}
                            </span>
                          </div>
                          {canEditThisRole && !isEditing && (
                            <div className="ag-key-actions">
                              <button
                                type="button"
                                className="ag-icon-btn-xs"
                                onClick={() => handleStartEditRole(role)}
                                title={`Edit ${role.name}`}
                                aria-label={`Edit role ${role.name}`}
                              >
                                <Pencil size={12} />
                              </button>
                              {canDeleteThisRole && (
                                <button
                                  type="button"
                                  className="ag-icon-btn-xs ag-icon-btn-danger"
                                  onClick={() => {
                                    void servers.deleteRole(liveServer.id, role.id)
                                    onPlaySound?.('click')
                                  }}
                                  title={`Delete ${role.name}`}
                                  aria-label={`Delete role ${role.name}`}
                                >
                                  <Trash2 size={12} />
                                </button>
                              )}
                            </div>
                          )}
                        </div>

                        {isEditing ? (
                          <form
                            className="ag-srv-form"
                            onSubmit={(e) => void handleSaveRoleEdit(e, role.id)}
                          >
                            <div className="ag-srv-v2-inline-grid">
                              <label className="ag-srv-v2-field">
                                <span className="ag-field-label">Role Name</span>
                                <input
                                  type="text"
                                  maxLength={32}
                                  className="ag-input"
                                  value={editRoleName}
                                  onChange={(e) => setEditRoleName(e.target.value)}
                                />
                              </label>
                              <label className="ag-srv-v2-field ag-srv-v2-rank-field">
                                <span className="ag-field-label">Rank (&lt; {myRoleRank})</span>
                                <input
                                  type="number"
                                  min={1}
                                  max={Math.max(1, myRoleRank - 1)}
                                  className="ag-input mono"
                                  value={editRoleRank}
                                  onChange={(e) => setEditRoleRank(Number(e.target.value) || 1)}
                                />
                              </label>
                            </div>
                            <div className="ag-color-swatches">
                              {ROLE_COLOR_CHOICES.map((hex) => (
                                <button
                                  key={hex}
                                  type="button"
                                  className={`ag-color-swatch ${editRoleColor === hex ? 'active' : ''}`}
                                  style={{ backgroundColor: hex }}
                                  onClick={() => setEditRoleColor(hex)}
                                  aria-label={`Select color ${hex}`}
                                >
                                  {editRoleColor === hex && <Check size={11} />}
                                </button>
                              ))}
                            </div>
                            <div className="ag-srv-v2-perm-grid">
                              {ALL_GROUP_PERMISSION_KEYS.map((key) => (
                                <label key={key} className="ag-srv-v2-perm-check">
                                  <input
                                    type="checkbox"
                                    checked={Boolean(editRolePerms[key])}
                                    onChange={(e) =>
                                      setEditRolePerms((prev) => ({
                                        ...prev,
                                        [key]: e.target.checked,
                                      }))
                                    }
                                  />
                                  <span>{PERMISSION_LABELS[key].label}</span>
                                </label>
                              ))}
                            </div>
                            <div className="ag-srv-v2-policy-footer">
                              <button
                                type="button"
                                className="ag-btn ag-btn-ghost ag-btn-xs"
                                onClick={() => setEditingRoleId(null)}
                              >
                                Cancel
                              </button>
                              <button
                                type="submit"
                                className="ag-btn ag-btn-primary ag-btn-xs"
                                disabled={savingRoleEdit || !editRoleName.trim()}
                              >
                                {savingRoleEdit ? (
                                  <Loader2 size={11} className="ag-spin" />
                                ) : (
                                  'Save Role'
                                )}
                              </button>
                            </div>
                          </form>
                        ) : (
                          <div className="ag-srv-v2-perm-pills">
                            {enabledPerms.length === 0 ? (
                              <span className="ag-srv-v2-perm-pill is-none">Read only</span>
                            ) : (
                              enabledPerms.map((key) => (
                                <span key={key} className="ag-srv-v2-perm-pill">
                                  {PERMISSION_LABELS[key].short}
                                </span>
                              ))
                            )}
                          </div>
                        )}
                      </div>
                    )
                  })}
                </div>
              </section>
            </div>
          )}

          {/* TAB: MEMBERS (v2 Verified Roster vs Legacy Mods & Roster) */}
          {tab === 'members' && isV2 && v2State && (
            <div className="ag-srv-settings-stack">
              {myPerms.invite && (
                <section className="ag-panel-card">
                  <div className="ag-panel-card-head">
                    <div className="ag-panel-card-title">
                      <UserPlus size={13} />
                      <span>ADD MEMBER BY NPUB OR CONTACT</span>
                    </div>
                  </div>
                  <form className="ag-srv-form" onSubmit={(e) => void handleAddMemberDirect(e)}>
                    <div className="ag-srv-v2-inline-grid">
                      <input
                        type="text"
                        className="ag-input mono"
                        placeholder="npub1… or 64-char hex pubkey"
                        value={addMemberKeyDraft}
                        onChange={(e) => setAddMemberKeyDraft(e.target.value)}
                      />
                      {assignableRoles.length > 0 && (
                        <select
                          className="ag-input ag-srv-v2-role-select"
                          aria-label="Role for added member"
                          value={addMemberRoleId}
                          onChange={(e) => setAddMemberRoleId(e.target.value)}
                        >
                          {assignableRoles.map((r) => (
                            <option key={r.id} value={r.id}>
                              {r.name}
                            </option>
                          ))}
                        </select>
                      )}
                      <button
                        type="submit"
                        className="ag-btn ag-btn-primary ag-btn-sm"
                        disabled={addingMember || !addMemberKeyDraft.trim()}
                      >
                        {addingMember ? (
                          <Loader2 size={12} className="ag-spin" />
                        ) : (
                          'Add Member'
                        )}
                      </button>
                    </div>
                  </form>

                  {allContacts.length > 0 && (
                    <>
                      <div className="ag-search-field">
                        <Search size={13} className="ag-search-icon" />
                        <input
                          type="text"
                          className="ag-input ag-search-input"
                          placeholder="Quick-add from known contacts…"
                          value={memberContactSearch}
                          onChange={(e) => setMemberContactSearch(e.target.value)}
                        />
                      </div>
                      {v2AddableContacts.length > 0 ? (
                        <div className="ag-whitelist-list">
                          {v2AddableContacts.slice(0, 6).map((c) => (
                            <div key={c.pubkey} className="ag-whitelist-row">
                              <AvatarImg
                                pubkey={c.pubkey}
                                pictureUrl={engine.getProfilePicture(c.pubkey)}
                                className="ag-whitelist-avatar"
                                width={24}
                                height={24}
                              />
                              <div className="ag-whitelist-meta">
                                <span
                                  className="ag-whitelist-name truncate"
                                  style={{ color: pubkeyToColor(c.pubkey) }}
                                >
                                  {c.label}
                                </span>
                                <span className="ag-whitelist-npub">{c.sub}</span>
                              </div>
                              <button
                                type="button"
                                className="ag-btn ag-btn-secondary ag-btn-xs"
                                disabled={busyMemberPk === c.pubkey}
                                onClick={() => void handleAddMemberContact(c.pubkey)}
                              >
                                {busyMemberPk === c.pubkey ? (
                                  <Loader2 size={11} className="ag-spin" />
                                ) : (
                                  <>
                                    <UserPlus size={11} />
                                    <span>Add</span>
                                  </>
                                )}
                              </button>
                            </div>
                          ))}
                        </div>
                      ) : memberContactSearch.trim() ? (
                        <p className="ag-field-hint">No matching contacts outside this group.</p>
                      ) : null}
                    </>
                  )}
                </section>
              )}

              <section className="ag-panel-card">
                <div className="ag-panel-card-head">
                  <div className="ag-panel-card-title">
                    <Users size={13} />
                    <span>VERIFIED MEMBERS</span>
                  </div>
                  <span className="ag-chip ag-chip-mono">{sortedV2Members.length}</span>
                </div>

                <div className="ag-whitelist-list">
                  {sortedV2Members.map((m) => {
                    const pk = m.pubkey.toLowerCase()
                    const isSelf = myKeys.has(pk)
                    const isTrusted = !isSelf && engine.isExplicitlyTrusted(pk)
                    const role = getMemberEffectiveRole(v2State, pk)
                    const muted = isMemberMuted(v2State, pk, nowSec)
                    const canManage = !isSelf && canActorManageTarget(v2State, myMasterPk, pk)
                    const handle = resolveDisplayForPubkey(pk, m.nicknameHint)
                    const showSuffix =
                      Boolean(handle.suffix) &&
                      !handle.base.toLowerCase().endsWith(`#${handle.suffix}`)

                    return (
                      <div key={pk} className="ag-srv-v2-member-row">
                        <div className="ag-srv-v2-member-main">
                          <AvatarImg
                            pubkey={pk}
                            pictureUrl={engine.getProfilePicture(pk)}
                            className="ag-whitelist-avatar"
                            width={28}
                            height={28}
                          />
                          <div className="ag-whitelist-meta">
                            <div className="ag-srv-v2-member-name-row">
                              <span
                                className="ag-whitelist-name truncate"
                                style={{ color: pubkeyToColor(pk) }}
                              >
                                {handle.base}
                                {showSuffix && (
                                  <span className="ag-msg-author-suffix mono">
                                    #{handle.suffix}
                                  </span>
                                )}
                              </span>
                              {role && (
                                <span
                                  className="ag-member-role-pill"
                                  style={{ '--role-color': role.color } as CSSProperties}
                                >
                                  {role.name}
                                </span>
                              )}
                              {muted && (
                                <span className="ag-member-muted-pill">
                                  <VolumeX size={10} aria-hidden="true" />
                                  <span>Muted</span>
                                </span>
                              )}
                            </div>
                            <span className="ag-whitelist-npub mono truncate">
                              {isSelf ? 'You · ' : ''}
                              {shortPubkey(pk, 10, 6)} · Epoch #{m.joinedEpoch}
                            </span>
                          </div>

                          <div className="ag-srv-v2-member-actions">
                            {!isSelf && (
                              <button
                                type="button"
                                className={`ag-icon-btn-xs ag-icon-btn-trust ${isTrusted ? 'trusted' : ''}`}
                                onClick={() =>
                                  isTrusted
                                    ? engine.untrustPubkey(pk)
                                    : engine.trustPubkey(pk, handle.base)
                                }
                                title={isTrusted ? 'Untrust peer' : 'Trust peer'}
                                aria-label={
                                  isTrusted ? `Untrust ${handle.base}` : `Trust ${handle.base}`
                                }
                              >
                                {isTrusted ? <ShieldCheck size={12} /> : <Shield size={12} />}
                              </button>
                            )}

                            {canManage && myPerms.manageRoles && assignableRoles.length > 0 && (
                              <select
                                className="ag-input ag-srv-v2-role-select sm"
                                aria-label={`Role for ${handle.base}`}
                                value={m.roleId}
                                disabled={busyMemberPk === pk}
                                onChange={(e) => {
                                  const nextRoleId = e.target.value
                                  setBusyMemberPk(pk)
                                  void servers
                                    .assignMemberRole(liveServer.id, pk, nextRoleId)
                                    .finally(() => setBusyMemberPk(null))
                                }}
                              >
                                {assignableRoles.map((r) => (
                                  <option key={r.id} value={r.id}>
                                    {r.name}
                                  </option>
                                ))}
                              </select>
                            )}

                            {canManage && myPerms.muteMembers && (
                              <button
                                type="button"
                                className="ag-btn ag-btn-ghost ag-btn-xs"
                                disabled={busyMemberPk === pk}
                                onClick={() => {
                                  if (muted) {
                                    setBusyMemberPk(pk)
                                    void servers
                                      .unmuteMember(liveServer.id, pk)
                                      .finally(() => setBusyMemberPk(null))
                                  } else {
                                    setMutePickerPk((cur) => (cur === pk ? null : pk))
                                  }
                                }}
                                title={muted ? `Unmute ${handle.base}` : `Mute ${handle.base}`}
                              >
                                {muted ? <Volume2 size={11} /> : <VolumeX size={11} />}
                                <span>{muted ? 'Unmute' : 'Mute'}</span>
                              </button>
                            )}

                            {canManage && myPerms.kickBan && (
                              <>
                                <button
                                  type="button"
                                  className="ag-btn ag-btn-ghost ag-btn-xs"
                                  disabled={busyMemberPk === pk}
                                  onClick={() => {
                                    setBusyMemberPk(pk)
                                    void servers
                                      .kickMember(liveServer.id, pk)
                                      .finally(() => setBusyMemberPk(null))
                                  }}
                                  title={`Kick ${handle.base} & rotate key`}
                                >
                                  <UserMinus size={11} />
                                  <span>Kick</span>
                                </button>
                                <button
                                  type="button"
                                  className="ag-btn ag-btn-danger-outline ag-btn-xs"
                                  disabled={busyMemberPk === pk}
                                  onClick={() => {
                                    setBusyMemberPk(pk)
                                    void servers
                                      .banMember(liveServer.id, pk)
                                      .finally(() => setBusyMemberPk(null))
                                  }}
                                  title={`Ban ${handle.base} & rotate key`}
                                >
                                  <Ban size={11} />
                                  <span>Ban</span>
                                </button>
                              </>
                            )}
                          </div>
                        </div>

                        {mutePickerPk === pk && canManage && myPerms.muteMembers && !muted && (
                          <div className="ag-srv-v2-mute-bar">
                            <span className="ag-srv-v2-mute-label">Mute duration:</span>
                            {MUTE_DURATION_OPTIONS.map((opt) => (
                              <button
                                key={opt.label}
                                type="button"
                                className="ag-btn ag-btn-secondary ag-btn-xs"
                                disabled={busyMemberPk === pk}
                                onClick={() => {
                                  setMutePickerPk(null)
                                  setBusyMemberPk(pk)
                                  void servers
                                    .muteMember(liveServer.id, pk, opt.sec)
                                    .finally(() => setBusyMemberPk(null))
                                }}
                              >
                                {opt.label}
                              </button>
                            ))}
                            <button
                              type="button"
                              className="ag-btn ag-btn-ghost ag-btn-xs"
                              onClick={() => setMutePickerPk(null)}
                            >
                              Cancel
                            </button>
                          </div>
                        )}
                      </div>
                    )
                  })}
                </div>
              </section>
            </div>
          )}

          {/* TAB: MEMBERS & MODS (Legacy v1 & NIP-29) */}
          {tab === 'members' && !isV2 && (
            <div className="ag-srv-settings-stack">
              {isModOrAdmin && (
                <section className="ag-panel-card">
                  <div className="ag-panel-card-head">
                    <div className="ag-panel-card-title">
                      <UserCheck size={13} />
                      <span>ADD MODERATOR / ADMIN</span>
                    </div>
                  </div>
                  <form className="ag-jump-form" onSubmit={(e) => void handleAddModerator(e)}>
                    <input
                      type="text"
                      className="ag-input mono"
                      placeholder="npub1… or 64-char hex pubkey"
                      value={modKeyDraft}
                      onChange={(e) => setModKeyDraft(e.target.value)}
                    />
                    <button
                      type="submit"
                      className="ag-btn ag-btn-primary"
                      disabled={!modKeyDraft.trim()}
                    >
                      Promote
                    </button>
                  </form>
                </section>
              )}

              {liveServer.moderators.length > 0 && (
                <section className="ag-panel-card">
                  <div className="ag-panel-card-head">
                    <div className="ag-panel-card-title">
                      <ShieldCheck size={13} />
                      <span>MODERATORS</span>
                    </div>
                    <span className="ag-chip ag-chip-mono">{liveServer.moderators.length}</span>
                  </div>
                  <div className="ag-whitelist-list">
                    {liveServer.moderators.map((pk) => (
                      <div key={pk} className="ag-whitelist-row">
                        <AvatarImg
                          pubkey={pk}
                          pictureUrl={engine.getProfilePicture(pk)}
                          className="ag-whitelist-avatar"
                          width={26}
                          height={26}
                        />
                        <div className="ag-whitelist-meta">
                          <span className="ag-whitelist-npub mono truncate">
                            {shortPubkey(pk, 12, 8)}
                          </span>
                        </div>
                        {isFounder && pk !== liveServer.founderPubkey && (
                          <button
                            type="button"
                            className="ag-btn ag-btn-ghost ag-btn-xs"
                            onClick={() => void servers.removeModerator(liveServer.id, pk)}
                          >
                            Demote
                          </button>
                        )}
                      </div>
                    ))}
                  </div>
                </section>
              )}

              <section className="ag-panel-card">
                <div className="ag-panel-card-head">
                  <div className="ag-panel-card-title">
                    <Users size={13} />
                    <span>MEMBERS</span>
                  </div>
                  <span className="ag-chip ag-chip-mono">{servers.members.length}</span>
                </div>

                {servers.members.length === 0 ? (
                  <p className="ag-field-hint">No active members recorded yet.</p>
                ) : (
                  <div className="ag-whitelist-list">
                    {servers.members.map((m) => {
                      const isTrusted = !m.isSelf && engine.isExplicitlyTrusted(m.pubkey)
                      const isMod = m.isAdmin || m.roles.includes('mod')
                      return (
                        <div key={m.pubkey} className="ag-whitelist-row">
                          <AvatarImg
                            pubkey={m.pubkey}
                            pictureUrl={engine.getProfilePicture(m.pubkey)}
                            className="ag-whitelist-avatar"
                            width={26}
                            height={26}
                          />
                          <div className="ag-whitelist-meta">
                            <span
                              className="ag-whitelist-name truncate"
                              style={{ color: pubkeyToColor(m.pubkey) }}
                            >
                              {m.displayHandle}
                            </span>
                            <span className="ag-whitelist-npub mono">
                              {m.isFounder ? 'FOUNDER' : isMod ? 'MOD' : 'MEMBER'}
                            </span>
                          </div>
                          {!m.isSelf && (
                            <div className="ag-key-actions">
                              <button
                                type="button"
                                className={`ag-icon-btn-xs ag-icon-btn-trust ${isTrusted ? 'trusted' : ''}`}
                                onClick={() =>
                                  isTrusted
                                    ? engine.untrustPubkey(m.pubkey)
                                    : engine.trustPubkey(m.pubkey, m.nickname)
                                }
                                title={isTrusted ? 'Untrust peer' : 'Trust peer'}
                                aria-label={
                                  isTrusted
                                    ? `Untrust ${m.displayHandle}`
                                    : `Trust ${m.displayHandle}`
                                }
                              >
                                {isTrusted ? <ShieldCheck size={12} /> : <Shield size={12} />}
                              </button>
                              {isModOrAdmin && !m.isFounder && !isMod && (
                                <button
                                  type="button"
                                  className="ag-icon-btn-xs"
                                  onClick={() => void servers.addModerator(liveServer.id, m.pubkey)}
                                  title="Promote to Moderator"
                                  aria-label={`Promote ${m.displayHandle}`}
                                >
                                  <UserCheck size={12} />
                                </button>
                              )}
                              {isModOrAdmin && !m.isFounder && (
                                <button
                                  type="button"
                                  className="ag-icon-btn-xs ag-icon-btn-danger"
                                  onClick={() => void servers.banMember(liveServer.id, m.pubkey)}
                                  title={`Ban ${m.displayHandle}`}
                                  aria-label={`Ban ${m.displayHandle}`}
                                >
                                  <Ban size={12} />
                                </button>
                              )}
                            </div>
                          )}
                        </div>
                      )
                    })}
                  </div>
                )}
              </section>
            </div>
          )}

          {/* TAB: INVITES (v2 Only) */}
          {tab === 'invites' && isV2 && v2State && (
            <div className="ag-srv-settings-stack">
              {myPerms.invite && (
                <section className="ag-panel-card">
                  <div className="ag-panel-card-head">
                    <div className="ag-panel-card-title">
                      <Link2 size={13} />
                      <span>CREATE REVOCABLE INVITE LINK</span>
                    </div>
                  </div>
                  <p className="ag-field-hint">
                    v2 invite links never contain the group master key — you can revoke any link
                    anytime and automatically rotate the group key.
                  </p>
                  <form className="ag-srv-form" onSubmit={(e) => void handleCreateV2Invite(e)}>
                    <div className="ag-srv-v2-inline-grid">
                      <label className="ag-srv-v2-field">
                        <span className="ag-field-label">Label (optional)</span>
                        <input
                          type="text"
                          maxLength={40}
                          className="ag-input"
                          placeholder="e.g. Ops Team Invite"
                          value={inviteLabelDraft}
                          onChange={(e) => setInviteLabelDraft(e.target.value)}
                        />
                      </label>
                      <label className="ag-srv-v2-field">
                        <span className="ag-field-label">Assigned Role</span>
                        <select
                          className="ag-input"
                          value={inviteRoleId}
                          onChange={(e) => setInviteRoleId(e.target.value)}
                        >
                          {assignableRoles.map((r) => (
                            <option key={r.id} value={r.id}>
                              {r.name}
                            </option>
                          ))}
                        </select>
                      </label>
                    </div>

                    <div className="ag-srv-v2-inline-grid">
                      <label className="ag-srv-v2-field">
                        <span className="ag-field-label">Expires</span>
                        <select
                          className="ag-input"
                          value={inviteExpiryKey}
                          onChange={(e) => setInviteExpiryKey(e.target.value)}
                        >
                          {INVITE_EXPIRY_OPTIONS.map((opt) => (
                            <option key={opt.value} value={opt.value}>
                              {opt.label}
                            </option>
                          ))}
                        </select>
                      </label>
                      <label className="ag-srv-v2-field">
                        <span className="ag-field-label">Max Uses</span>
                        <select
                          className="ag-input"
                          value={inviteMaxUsesKey}
                          onChange={(e) => setInviteMaxUsesKey(e.target.value)}
                        >
                          {INVITE_MAX_USES_OPTIONS.map((opt) => (
                            <option key={opt.value} value={opt.value}>
                              {opt.label}
                            </option>
                          ))}
                        </select>
                      </label>
                    </div>

                    <div className="ag-srv-v2-policy-footer">
                      <button
                        type="submit"
                        className="ag-btn ag-btn-primary ag-btn-sm"
                        disabled={creatingInvite}
                      >
                        {creatingInvite ? (
                          <Loader2 size={12} className="ag-spin" />
                        ) : (
                          <>
                            <Link2 size={12} />
                            <span>Create Invite Link</span>
                          </>
                        )}
                      </button>
                    </div>
                  </form>
                </section>
              )}

              <section className="ag-panel-card">
                <div className="ag-panel-card-head">
                  <div className="ag-panel-card-title">
                    <Link2 size={13} />
                    <span>INVITE LINKS</span>
                  </div>
                  <span className="ag-chip ag-chip-mono">{sortedV2Invites.length}</span>
                </div>

                {sortedV2Invites.length === 0 ? (
                  <p className="ag-field-hint">
                    No invite links created yet. Create a revocable link above to invite members.
                  </p>
                ) : (
                  <div className="ag-srv-v2-role-list">
                    {sortedV2Invites.map((inv) => {
                      const isRevoked = Boolean(inv.revokedAt)
                      const isExpired = Boolean(!isRevoked && inv.expiresAt && inv.expiresAt <= nowSec)
                      const isExhausted = Boolean(
                        !isRevoked && inv.maxUses && inv.usedBy.length >= inv.maxUses,
                      )
                      const isActive = !isRevoked && !isExpired && !isExhausted
                      const assignedRole = v2State.roles.find((r) => r.id === inv.roleId)

                      let encodedLink: { code: string; url: string } | null = null
                      if (isActive && inv.secretB64) {
                        try {
                          encodedLink = encodeV2InviteLink(
                            liveServer.id,
                            liveServer.founderPubkey,
                            v2State.relays,
                            inv,
                            liveServer.name,
                          )
                        } catch {
                          encodedLink = null
                        }
                      }

                      return (
                        <div
                          key={inv.id}
                          className={`ag-srv-v2-invite-card${!isActive ? ' is-inactive' : ''}`}
                        >
                          <div className="ag-srv-v2-invite-head">
                            <div className="ag-srv-v2-role-title">
                              <strong>{inv.label || `Invite ${inv.id.slice(0, 8)}`}</strong>
                              {assignedRole && (
                                <span
                                  className="ag-member-role-pill"
                                  style={{ '--role-color': assignedRole.color } as CSSProperties}
                                >
                                  {assignedRole.name}
                                </span>
                              )}
                              {isRevoked ? (
                                <span className="ag-badge ag-badge-danger">Revoked</span>
                              ) : isExpired ? (
                                <span className="ag-badge ag-badge-muted">Expired</span>
                              ) : isExhausted ? (
                                <span className="ag-badge ag-badge-muted">Max uses</span>
                              ) : (
                                <span className="ag-badge ag-badge-ok">Active</span>
                              )}
                            </div>

                            <div className="ag-key-actions">
                              {encodedLink && (
                                <>
                                  <button
                                    type="button"
                                    className="ag-btn ag-btn-primary ag-btn-xs"
                                    onClick={() =>
                                      void handleCopyV2InviteUrl(inv.id, encodedLink.url)
                                    }
                                  >
                                    {copiedInviteId === inv.id ? (
                                      <Check size={11} />
                                    ) : (
                                      <Copy size={11} />
                                    )}
                                    <span>{copiedInviteId === inv.id ? 'Copied' : 'Copy Link'}</span>
                                  </button>
                                  {onShowQr && (
                                    <button
                                      type="button"
                                      className="ag-btn ag-btn-secondary ag-btn-xs"
                                      onClick={() => {
                                        onPlaySound?.('click')
                                        onShowQr({
                                          kind: 'server',
                                          title: liveServer.name,
                                          subtitle: inv.label
                                            ? `v2 E2EE Invite · ${inv.label}`
                                            : 'v2 E2EE Secure Group Invite',
                                          url: encodedLink.url,
                                          codeLabel: 'v2 Invite Code',
                                          codeValue: encodedLink.code,
                                        })
                                      }}
                                      title="Show invite QR code"
                                      aria-label="Show invite QR code"
                                    >
                                      <QrCode size={11} />
                                    </button>
                                  )}
                                </>
                              )}

                              {!isRevoked && (myPerms.invite || myPerms.rotateKeys) && (
                                <button
                                  type="button"
                                  className="ag-btn ag-btn-danger-outline ag-btn-xs"
                                  disabled={revokingInviteId === inv.id}
                                  onClick={() => void handleRevokeV2Invite(inv.id)}
                                >
                                  {revokingInviteId === inv.id ? (
                                    <Loader2 size={11} className="ag-spin" />
                                  ) : (
                                    <span>Revoke &amp; Rotate Key</span>
                                  )}
                                </button>
                              )}
                            </div>
                          </div>

                          <div className="ag-srv-v2-invite-meta mono tabular">
                            <span>
                              Uses: {inv.usedBy.length}/{inv.maxUses ?? '∞'}
                            </span>
                            <span>·</span>
                            <span>{formatExpirySummary(inv.expiresAt, nowSec)}</span>
                            <span>·</span>
                            <span>Created {formatUnixDateTime(inv.createdAt)}</span>
                          </div>
                        </div>
                      )
                    })}
                  </div>
                )}
              </section>
            </div>
          )}

          {/* TAB: MODERATION (v2 Only) */}
          {tab === 'moderation' && isV2 && v2State && (
            <div className="ag-srv-settings-stack">
              {/* Muted Members */}
              <section className="ag-panel-card">
                <div className="ag-panel-card-head">
                  <div className="ag-panel-card-title">
                    <VolumeX size={13} />
                    <span>MUTED MEMBERS</span>
                  </div>
                  <span className="ag-chip ag-chip-mono">{mutedV2Members.length}</span>
                </div>

                {mutedV2Members.length === 0 ? (
                  <p className="ag-field-hint">No muted members in this group.</p>
                ) : (
                  <div className="ag-whitelist-list">
                    {mutedV2Members.map((m) => {
                      const pk = m.pubkey.toLowerCase()
                      const handle = resolveDisplayForPubkey(pk, m.nicknameHint)
                      const canUnmute =
                        myPerms.muteMembers && canActorManageTarget(v2State, myMasterPk, pk)
                      return (
                        <div key={pk} className="ag-whitelist-row">
                          <AvatarImg
                            pubkey={pk}
                            pictureUrl={engine.getProfilePicture(pk)}
                            className="ag-whitelist-avatar"
                            width={26}
                            height={26}
                          />
                          <div className="ag-whitelist-meta">
                            <span
                              className="ag-whitelist-name truncate"
                              style={{ color: pubkeyToColor(pk) }}
                            >
                              {handle.base}
                              <span className="ag-msg-author-suffix mono">#{handle.suffix}</span>
                            </span>
                            <span className="ag-whitelist-npub">
                              {m.mutedUntil
                                ? `Until ${formatUnixDateTime(m.mutedUntil)}`
                                : 'Muted indefinitely'}
                            </span>
                          </div>
                          {canUnmute && (
                            <button
                              type="button"
                              className="ag-btn ag-btn-ok-outline ag-btn-xs"
                              onClick={() => {
                                void servers.unmuteMember(liveServer.id, pk)
                                onPlaySound?.('click')
                              }}
                            >
                              Unmute
                            </button>
                          )}
                        </div>
                      )
                    })}
                  </div>
                )}
              </section>

              {/* Banned Members + Ban by npub */}
              <section className="ag-panel-card">
                <div className="ag-panel-card-head">
                  <div className="ag-panel-card-title ag-tone-danger">
                    <Ban size={13} />
                    <span>BANNED MEMBERS</span>
                  </div>
                  <span className="ag-chip ag-chip-mono">{v2State.bannedPubkeys.length}</span>
                </div>

                {myPerms.kickBan && (
                  <form className="ag-srv-form" onSubmit={(e) => void handleBanSubmit(e)}>
                    <input
                      type="text"
                      className="ag-input mono"
                      placeholder="npub1… or 64-char hex pubkey"
                      value={banKeyDraft}
                      onChange={(e) => setBanKeyDraft(e.target.value)}
                    />
                    <div className="ag-jump-form">
                      <input
                        type="text"
                        className="ag-input"
                        placeholder="Reason (optional)"
                        value={banReasonDraft}
                        onChange={(e) => setBanReasonDraft(e.target.value)}
                      />
                      <button
                        type="submit"
                        className="ag-btn ag-btn-danger-outline"
                        disabled={!banKeyDraft.trim()}
                      >
                        Ban &amp; Rotate Key
                      </button>
                    </div>
                  </form>
                )}

                {v2State.bannedPubkeys.length === 0 ? (
                  <p className="ag-field-hint">No banned pubkeys.</p>
                ) : (
                  <div className="ag-whitelist-list">
                    {v2State.bannedPubkeys.map((pk) => {
                      const reason = v2State.banReasons?.[pk] ?? v2State.banReasons?.[pk.toLowerCase()]
                      return (
                        <div key={pk} className="ag-whitelist-row">
                          <AvatarImg
                            pubkey={pk}
                            pictureUrl={engine.getProfilePicture(pk)}
                            className="ag-whitelist-avatar"
                            width={26}
                            height={26}
                          />
                          <div className="ag-whitelist-meta">
                            <span className="ag-whitelist-npub mono truncate" title={pk}>
                              {shortPubkey(pk, 12, 8)}
                            </span>
                            {reason && <span className="ag-whitelist-npub">Reason: {reason}</span>}
                          </div>
                          {myPerms.kickBan && (
                            <button
                              type="button"
                              className="ag-btn ag-btn-ok-outline ag-btn-xs"
                              onClick={() => {
                                void servers.unbanMember(liveServer.id, pk)
                                onPlaySound?.('click')
                              }}
                            >
                              Unban
                            </button>
                          )}
                        </div>
                      )
                    })}
                  </div>
                )}
              </section>

              {/* Signed Audit Log */}
              <section className="ag-panel-card">
                <div className="ag-panel-card-head">
                  <div className="ag-panel-card-title">
                    <ScrollText size={13} />
                    <span>SIGNED AUDIT LOG</span>
                  </div>
                  <span className="ag-chip ag-chip-mono">{v2State.auditLog.length}</span>
                </div>

                {v2State.auditLog.length === 0 ? (
                  <p className="ag-field-hint">No audit entries recorded yet.</p>
                ) : (
                  <div className="ag-srv-v2-audit-list">
                    {[...v2State.auditLog]
                      .reverse()
                      .slice(0, 60)
                      .map((entry) => {
                        const actorHandle = resolveDisplayForPubkey(entry.actorPubkey)
                        const targetHandle = entry.targetPubkey
                          ? resolveDisplayForPubkey(entry.targetPubkey)
                          : null
                        return (
                          <div key={entry.id} className="ag-srv-v2-audit-row">
                            <div className="ag-srv-v2-audit-head">
                              <span className="ag-srv-v2-audit-badge">
                                {AUDIT_ACTION_LABELS[entry.action] ?? entry.action}
                              </span>
                              <span
                                className="ag-srv-v2-audit-actor truncate"
                                style={{ color: pubkeyToColor(entry.actorPubkey) }}
                              >
                                {actorHandle.base}
                                <span className="ag-msg-author-suffix mono">
                                  #{actorHandle.suffix}
                                </span>
                              </span>
                              <span className="ag-srv-v2-audit-time tabular">
                                {formatUnixDateTime(entry.at)}
                              </span>
                            </div>
                            {(targetHandle || entry.detail) && (
                              <div className="ag-srv-v2-audit-detail">
                                {targetHandle && (
                                  <span className="mono">
                                    Target: {targetHandle.base}#{targetHandle.suffix}
                                  </span>
                                )}
                                {targetHandle && entry.detail ? <span> · </span> : null}
                                {entry.detail && <span>{entry.detail}</span>}
                              </div>
                            )}
                          </div>
                        )
                      })}
                  </div>
                )}
              </section>
            </div>
          )}

          {/* TAB: BANS (Legacy v1 & NIP-29) */}
          {tab === 'bans' && !isV2 && (
            <div className="ag-srv-settings-stack">
              {isModOrAdmin && (
                <section className="ag-panel-card">
                  <div className="ag-panel-card-head">
                    <div className="ag-panel-card-title ag-tone-danger">
                      <Ban size={13} />
                      <span>BAN PUBKEY</span>
                    </div>
                  </div>
                  <form className="ag-srv-form" onSubmit={(e) => void handleBanSubmit(e)}>
                    <input
                      type="text"
                      className="ag-input mono"
                      placeholder="npub1… or 64-char hex pubkey"
                      value={banKeyDraft}
                      onChange={(e) => setBanKeyDraft(e.target.value)}
                    />
                    <div className="ag-jump-form">
                      <input
                        type="text"
                        className="ag-input"
                        placeholder="Reason (optional)"
                        value={banReasonDraft}
                        onChange={(e) => setBanReasonDraft(e.target.value)}
                      />
                      <button
                        type="submit"
                        className="ag-btn ag-btn-danger-outline"
                        disabled={!banKeyDraft.trim()}
                      >
                        Ban
                      </button>
                    </div>
                  </form>
                </section>
              )}

              {liveServer.bannedPubkeys.length === 0 ? (
                <div className="ag-empty-panel">
                  <ShieldOff size={20} className="ag-empty-icon" />
                  <p className="ag-empty-title">No banned pubkeys</p>
                  <p className="ag-empty-sub">Banned people are hidden from this group.</p>
                </div>
              ) : (
                <div className="ag-whitelist-list">
                  {liveServer.bannedPubkeys.map((pk) => (
                    <div key={pk} className="ag-whitelist-row">
                      <AvatarImg
                        pubkey={pk}
                        pictureUrl={engine.getProfilePicture(pk)}
                        className="ag-whitelist-avatar"
                        width={26}
                        height={26}
                      />
                      <div className="ag-whitelist-meta">
                        <span className="ag-whitelist-npub mono truncate" title={pk}>
                          {shortPubkey(pk, 12, 8)}
                        </span>
                      </div>
                      {isModOrAdmin && (
                        <button
                          type="button"
                          className="ag-btn ag-btn-ok-outline ag-btn-xs"
                          onClick={() => {
                            void servers.unbanMember(liveServer.id, pk)
                            onPlaySound?.('click')
                          }}
                        >
                          Unban
                        </button>
                      )}
                    </div>
                  ))}
                </div>
              )}
            </div>
          )}
        </div>
      </div>

      <IconCropModal
        file={iconCropFile}
        label={liveServer.name}
        busy={iconUploading}
        onCancel={() => {
          if (!iconUploading) setIconCropFile(null)
        }}
        onConfirm={handleIconCropConfirm}
      />
    </div>
  )
}

export default ServerSettingsModal
