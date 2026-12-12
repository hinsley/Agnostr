import { useEffect, useMemo, useState, type MouseEvent as ReactMouseEvent } from 'react'
import {
  AtSign,
  Ban,
  Mail,
  MessageCircle,
  RefreshCw,
  Search,
  Shield,
  ShieldCheck,
  ShieldOff,
  StickyNote,
  User,
  UserMinus,
  Users,
  VolumeX,
  X,
  Zap,
} from 'lucide-react'
import type { AgnostrEngine, PeerInfo } from '../types/protocol.ts'
import { compareRoomRosterPosition, type RoomRoster } from '../lib/roomRoster.ts'
import type { ZapTarget } from '../types/wallet.ts'
import type { SoundCue } from '../utils/sound.ts'
import { clientAvatarRingClass } from '../lib/bitchatProtocol.ts'
import { isAutoAnonNickname } from '../lib/deviceSync.ts'
import { useContextMenu, type ContextMenuItem } from './ContextMenu.tsx'
import { AvatarImg } from './AvatarImg.tsx'
import { formatHandle, pubkeyToColor } from '../utils/identicon.ts'
import { getPeerLastActivity } from '../lib/peerActivity.ts'
import { PeerPresence } from './PeerPresence.tsx'
import { PrivatePeerNote } from './PrivatePeerNote.tsx'

export interface UserListPaneProps {
  engine: AgnostrEngine
  roomRoster: RoomRoster | null
  collapsed: boolean
  onCloseMobile: () => void
  onInspectPeer: (peer: PeerInfo) => void
  onStartDm: (pubkey: string, nickname?: string) => void
  onMentionPeer: (handle: string) => void
  onEditPeerNote: (peer: { pubkey: string; nickname: string; displayHandle: string }) => void
  onOpenZap?: (target: ZapTarget) => void
  onOpenAmailCompose?: (target: { pubkey: string; nickname?: string }) => void
  onPlaySound?: (cue: SoundCue) => void
}

interface NormalizedUserItem {
  pubkey: string
  npub: string
  nickname: string
  displayHandle: string
  lastSeenAt: number
  isSelf: boolean
  isOnline: boolean
  isAgnostrClient: boolean
  clientName?: string
  isBlocked: boolean
  isTrusted: boolean
  isFounder?: boolean
  roleId?: string
  roleBadge?: string
  roleRank?: number
  isMuted?: boolean
  mutedUntil?: number | null
  peerInfo: PeerInfo
}

interface UserListGroup {
  id: string
  label: string
  items: NormalizedUserItem[]
}

function pickBestNickname(...candidates: Array<string | null | undefined>): string {
  let fallback = ''
  for (const raw of candidates) {
    const clean = raw?.trim() ?? ''
    if (!clean) continue
    if (!fallback) fallback = clean
    if (!isAutoAnonNickname(clean)) return clean
  }
  return fallback
}

function comparePeerPriority(
  a: Pick<NormalizedUserItem, 'isSelf' | 'isBlocked' | 'isTrusted' | 'isAgnostrClient' | 'nickname'>,
  b: Pick<NormalizedUserItem, 'isSelf' | 'isBlocked' | 'isTrusted' | 'isAgnostrClient' | 'nickname'>,
): number {
  if (a.isSelf !== b.isSelf) return a.isSelf ? -1 : 1
  if (a.isBlocked !== b.isBlocked) return a.isBlocked ? 1 : -1
  if (a.isTrusted !== b.isTrusted) return a.isTrusted ? -1 : 1
  if (a.isAgnostrClient !== b.isAgnostrClient) return a.isAgnostrClient ? -1 : 1
  const aHasCustomName = !isAutoAnonNickname(a.nickname)
  const bHasCustomName = !isAutoAnonNickname(b.nickname)
  if (aHasCustomName !== bHasCustomName) return aHasCustomName ? -1 : 1
  return 0
}

export function UserListPane({
  engine,
  roomRoster,
  collapsed,
  onCloseMobile,
  onInspectPeer,
  onStartDm,
  onMentionPeer,
  onEditPeerNote,
  onOpenZap,
  onOpenAmailCompose,
  onPlaySound,
}: UserListPaneProps) {
  const { openContextMenu } = useContextMenu()
  const [filterQuery, setFilterQuery] = useState('')

  const {
    activeView,
    activeGeohash,
    identity,
    peers,
    servers,
    peerNotes,
    getProfileName,
    ensureProfilePictures,
  } = engine
  const activeServer = servers.activeServer

  // Reset filter query cleanly whenever the active view / channel changes
  const viewKey =
    activeView.type === 'channel'
      ? `ch:${activeGeohash}`
      : activeView.type === 'dm'
        ? `dm:${activeView.peerPubkey}`
        : `srv:${activeView.serverId}:${activeView.channelId}`

  useEffect(() => {
    setFilterQuery('')
  }, [viewKey])

  const headerTitle = activeView.type === 'server' ? 'Members' : 'People'
  const dmEngine = activeView.type === 'dm' ? engine : null

  const rawGroups = useMemo<UserListGroup[]>(() => {
    if (roomRoster?.type === 'server') {
      const staff: NormalizedUserItem[] = []
      const regulars: NormalizedUserItem[] = []
      const liveMembersByPk = new Map(
        servers.members.map((member) => [member.pubkey.toLowerCase(), member]),
      )

      for (const entry of roomRoster.members) {
        const { member: sampledMember, known, isOnline, isBlocked, isTrusted, clientName } = entry
        const pk = sampledMember.pubkey.toLowerCase()
        const liveMember = liveMembersByPk.get(pk)
        const bestNick = sampledMember.isSelf
          ? pickBestNickname(
              identity.nickname,
              liveMember?.nickname,
              getProfileName(pk),
              sampledMember.nickname,
            )
          : pickBestNickname(
              liveMember?.nickname,
              getProfileName(pk),
              sampledMember.nickname,
              known?.nickname,
            )
        const resolvedNick = bestNick || sampledMember.nickname
        const resolvedHandle =
          resolvedNick !== sampledMember.nickname || !sampledMember.displayHandle
            ? formatHandle(resolvedNick, pk).full
            : sampledMember.displayHandle
        const m = liveMember
          ? {
              ...sampledMember,
              nickname: resolvedNick,
              displayHandle: resolvedHandle,
              roleId: liveMember.roleId,
              roleName: liveMember.roleName,
              roleColor: liveMember.roleColor,
              roleRank: liveMember.roleRank,
              roles: liveMember.roles,
              isAdmin: liveMember.isAdmin,
              isMuted: liveMember.isMuted,
              mutedUntil: liveMember.mutedUntil,
              isBanned: liveMember.isBanned,
            }
          : {
              ...sampledMember,
              nickname: resolvedNick,
              displayHandle: resolvedHandle,
            }
        if (m.isBanned) continue
        const isAgnostr = entry.isAgnostrClient
        const memberLastSeenAt = entry.lastSeenAt
        const primaryRole = m.roles[0]?.trim() || ''
        const hasV2Role = Boolean(m.roleName)
        const isStaff = hasV2Role
          ? m.isFounder || m.isAdmin || (m.roleRank ?? 0) >= 500
          : m.isFounder ||
            m.isAdmin ||
            (Boolean(primaryRole) && primaryRole.toLowerCase() !== 'member')

        const peerInfo: PeerInfo = known
          ? {
              ...known,
              nickname: resolvedNick || known.nickname,
              displayHandle: resolvedHandle || known.displayHandle,
              lastSeenAt: memberLastSeenAt,
              isSelf: m.isSelf,
              isBlocked,
              isTrusted,
              isAgnostrClient: isAgnostr,
              clientName,
            }
          : {
              pubkey: pk,
              npub: m.npub,
              nickname: resolvedNick,
              displayHandle: resolvedHandle,
              lastSeenAt: memberLastSeenAt,
              isOnline,
              isSelf: m.isSelf,
              isTeleported: false,
              isMeshBridge: false,
              clientName,
              isAgnostrClient: isAgnostr,
              isBlocked,
              isTrusted,
              messageCount: 0,
              channels: [],
            }

        const item: NormalizedUserItem = {
          pubkey: pk,
          npub: m.npub,
          nickname: resolvedNick,
          displayHandle: resolvedHandle,
          lastSeenAt: memberLastSeenAt,
          isSelf: m.isSelf,
          isOnline,
          isAgnostrClient: isAgnostr,
          clientName,
          isBlocked,
          isTrusted,
          isFounder: m.isFounder,
          roleId: m.roleId,
          roleRank: m.roleRank,
          isMuted: m.isMuted,
          mutedUntil: m.mutedUntil,
          peerInfo,
        }

        if (isStaff) staff.push(item)
        else regulars.push(item)
      }

      const sortMembers = (a: NormalizedUserItem, b: NormalizedUserItem) => {
        if (Boolean(a.isFounder) !== Boolean(b.isFounder)) return a.isFounder ? -1 : 1
        if ((a.roleRank ?? 0) !== (b.roleRank ?? 0)) return (b.roleRank ?? 0) - (a.roleRank ?? 0)
        if (a.isSelf !== b.isSelf) return a.isSelf ? -1 : 1
        if (a.isOnline !== b.isOnline) return a.isOnline ? -1 : 1
        const prio = comparePeerPriority(a, b)
        if (prio !== 0) return prio
        if (b.lastSeenAt !== a.lastSeenAt) return b.lastSeenAt - a.lastSeenAt
        return a.nickname.localeCompare(b.nickname, undefined, { sensitivity: 'base' })
      }

      const sortMemberPositions = (a: NormalizedUserItem, b: NormalizedUserItem) =>
        compareRoomRosterPosition(roomRoster, a.pubkey, b.pubkey, () => sortMembers(a, b))
      staff.sort(sortMemberPositions)
      regulars.sort(sortMemberPositions)

      const out: UserListGroup[] = []
      if (staff.length > 0) out.push({ id: 'staff', label: 'Staff', items: staff })
      if (regulars.length > 0) out.push({ id: 'members', label: 'Members', items: regulars })
      return out
    }

    if (dmEngine) {
      const { activeDmThread, identity: dmIdentity } = dmEngine
      const nowSec = Math.floor(Date.now() / 1000)
      const items: NormalizedUserItem[] = []
      if (activeDmThread) {
        const peerPk = activeDmThread.peerPubkey.toLowerCase()
        const knownPeer = dmEngine.getPeerByPubkey(peerPk)
        const isAgnostr = Boolean(knownPeer?.isAgnostrClient)
        const clientName = knownPeer?.clientName ?? (isAgnostr ? 'agnostr' : undefined)
        const isBlocked = dmEngine.isPeerBlocked(peerPk)
        const isTrusted = dmEngine.isExplicitlyTrusted(peerPk)
        const isOnline = Boolean(knownPeer?.isOnline)
        const peerLastSeenAt = getPeerLastActivity(peerPk, knownPeer, activeDmThread.messages)
        const resolvedPeerNick =
          pickBestNickname(
            activeDmThread.peerNickname,
            getProfileName(peerPk),
            knownPeer?.nickname,
          ) || activeDmThread.peerNickname
        const resolvedPeerHandle =
          resolvedPeerNick !== activeDmThread.peerNickname || !activeDmThread.peerDisplayHandle
            ? formatHandle(resolvedPeerNick, peerPk).full
            : activeDmThread.peerDisplayHandle

        const peerInfo: PeerInfo = knownPeer
          ? {
              ...knownPeer,
              nickname: resolvedPeerNick || knownPeer.nickname,
              displayHandle: resolvedPeerHandle || knownPeer.displayHandle,
              lastSeenAt: peerLastSeenAt,
              isBlocked,
              isTrusted,
              isAgnostrClient: isAgnostr,
              clientName,
            }
          : {
              pubkey: peerPk,
              npub: activeDmThread.peerNpub,
              nickname: resolvedPeerNick,
              displayHandle: resolvedPeerHandle,
              lastSeenAt: peerLastSeenAt,
              isOnline,
              isSelf: false,
              isTeleported: false,
              isMeshBridge: false,
              clientName,
              isAgnostrClient: isAgnostr,
              isBlocked,
              isTrusted,
              messageCount: activeDmThread.messages.length,
              channels: [],
            }

        items.push({
          pubkey: peerPk,
          npub: activeDmThread.peerNpub,
          nickname: resolvedPeerNick,
          displayHandle: resolvedPeerHandle,
          lastSeenAt: peerLastSeenAt,
          isSelf: false,
          isOnline,
          isAgnostrClient: isAgnostr,
          clientName,
          isBlocked,
          isTrusted,
          peerInfo,
        })
      }

      const selfPk = dmIdentity.masterPubkey.toLowerCase()
      const knownSelf = dmEngine.getPeerByPubkey(selfPk) ?? dmEngine.getPeerByPubkey(dmIdentity.activePubkey)
      const selfIsAgnostr = Boolean(knownSelf?.isAgnostrClient ?? dmEngine.broadcastClientTag)
      const selfClientName = knownSelf?.clientName ?? (selfIsAgnostr ? 'agnostr' : undefined)
      const selfHandle = formatHandle(dmIdentity.nickname, selfPk)
      const selfPeerInfo: PeerInfo = knownSelf
        ? {
            ...knownSelf,
            isSelf: true,
            isOnline: true,
            isAgnostrClient: selfIsAgnostr,
            clientName: selfClientName,
          }
        : {
            pubkey: selfPk,
            npub: dmIdentity.masterNpub,
            nickname: dmIdentity.nickname,
            displayHandle: selfHandle.full,
            lastSeenAt: nowSec,
            isOnline: true,
            isSelf: true,
            isTeleported: false,
            isMeshBridge: false,
            clientName: selfClientName,
            isAgnostrClient: selfIsAgnostr,
            isBlocked: false,
            isTrusted: true,
            messageCount: 0,
            channels: [],
          }

      items.push({
        pubkey: selfPk,
        npub: dmIdentity.masterNpub,
        nickname: dmIdentity.nickname,
        displayHandle: selfHandle.full,
        lastSeenAt: nowSec,
        isSelf: true,
        isOnline: true,
        isAgnostrClient: selfIsAgnostr,
        clientName: selfClientName,
        isBlocked: false,
        isTrusted: false,
        roleBadge: 'You',
        peerInfo: selfPeerInfo,
      })

      return [{ id: 'in-chat', label: 'In This Chat', items }]
    }

    // Bitchat channel (`activeView.type === 'channel'`)
    const online: NormalizedUserItem[] = []
    const offline: NormalizedUserItem[] = []
    const livePeersByPk = new Map(peers.map((peer) => [peer.pubkey.toLowerCase(), peer]))

    for (const p of roomRoster?.type === 'channel' ? roomRoster.peers : []) {
      const pk = p.pubkey.toLowerCase()
      const livePeer = livePeersByPk.get(pk)
      const resolvedNick =
        (p.isSelf
          ? pickBestNickname(identity.nickname, livePeer?.nickname, getProfileName(pk), p.nickname)
          : pickBestNickname(livePeer?.nickname, getProfileName(pk), p.nickname)) || p.nickname
      const resolvedHandle =
        resolvedNick !== p.nickname || !p.displayHandle
          ? formatHandle(resolvedNick, pk).full
          : p.displayHandle
      const resolvedPeerInfo: PeerInfo =
        resolvedNick !== p.nickname || resolvedHandle !== p.displayHandle
          ? { ...p, nickname: resolvedNick, displayHandle: resolvedHandle }
          : p

      const item: NormalizedUserItem = {
        pubkey: pk,
        npub: p.npub,
        nickname: resolvedNick,
        displayHandle: resolvedHandle,
        lastSeenAt: p.lastSeenAt,
        isSelf: p.isSelf,
        isOnline: p.isOnline,
        isAgnostrClient: Boolean(p.isAgnostrClient),
        clientName: p.clientName,
        isBlocked: p.isBlocked,
        isTrusted: Boolean(p.isTrusted),
        roleBadge: p.isSelf ? 'You' : undefined,
        peerInfo: resolvedPeerInfo,
      }

      if (p.isOnline) online.push(item)
      else offline.push(item)
    }

    const sortBitchatPeers = (a: NormalizedUserItem, b: NormalizedUserItem) => {
      const prio = comparePeerPriority(a, b)
      if (prio !== 0) return prio
      if (b.peerInfo.lastSeenAt !== a.peerInfo.lastSeenAt) {
        return b.peerInfo.lastSeenAt - a.peerInfo.lastSeenAt
      }
      return a.nickname.localeCompare(b.nickname, undefined, { sensitivity: 'base' })
    }

    const sortPeerPositions = (a: NormalizedUserItem, b: NormalizedUserItem) =>
      compareRoomRosterPosition(roomRoster, a.pubkey, b.pubkey, () => sortBitchatPeers(a, b))
    online.sort(sortPeerPositions)
    offline.sort(sortPeerPositions)

    const out: UserListGroup[] = []
    if (online.length > 0) out.push({ id: 'online', label: 'Online', items: online })
    if (offline.length > 0) out.push({ id: 'offline', label: 'Offline', items: offline })
    return out
  }, [dmEngine, getProfileName, identity.nickname, peers, roomRoster, servers.members])

  const visiblePubkeys = useMemo(() => {
    const pks: string[] = []
    for (const group of rawGroups) {
      for (const item of group.items) {
        pks.push(item.pubkey)
      }
    }
    return pks
  }, [rawGroups])

  useEffect(() => {
    if (collapsed || visiblePubkeys.length === 0) return
    ensureProfilePictures(visiblePubkeys)
  }, [collapsed, visiblePubkeys, ensureProfilePictures])

  const totalCount = useMemo(
    () => rawGroups.reduce((sum, g) => sum + g.items.length, 0),
    [rawGroups],
  )

  const filteredGroups = useMemo<UserListGroup[]>(() => {
    const q = totalCount >= 6 ? filterQuery.trim().toLowerCase() : ''
    if (!q) return rawGroups
    const out: UserListGroup[] = []
    for (const group of rawGroups) {
      const matched = group.items.filter((item) => {
        const note = peerNotes[item.pubkey] ?? ''
        return (
          item.nickname.toLowerCase().includes(q) ||
          item.displayHandle.toLowerCase().includes(q) ||
          item.npub.toLowerCase().includes(q) ||
          note.toLowerCase().includes(q)
        )
      })
      if (matched.length > 0) {
        out.push({ ...group, items: matched })
      }
    }
    return out
  }, [rawGroups, filterQuery, peerNotes, totalCount])

  const handleRowContextMenu = (e: ReactMouseEvent, item: NormalizedUserItem) => {
    const savedNote = peerNotes[item.pubkey] ?? ''
    const isTrusted = !item.isSelf && engine.isExplicitlyTrusted(item.pubkey)
    const isBlocked = !item.isSelf && engine.isPeerBlocked(item.pubkey)
    const peerLud16 = !item.isSelf ? engine.zaps.getPeerLightningAddress(item.pubkey) : null
    const peerCanZap = !item.isSelf && engine.zaps.canZapPeer(item.pubkey)
    const items: ContextMenuItem[] = [
      {
        id: 'profile',
        label: 'View Profile',
        icon: <User size={14} />,
        onSelect: () => {
          onPlaySound?.('click')
          onInspectPeer(item.peerInfo)
          onCloseMobile()
        },
      },
    ]

    if (!item.isSelf) {
      items.push({
        id: 'dm',
        label: 'Direct Message',
        icon: <MessageCircle size={14} />,
        onSelect: () => {
          onPlaySound?.('click')
          onStartDm(item.pubkey, item.nickname)
          onCloseMobile()
        },
      })
    }

    items.push({
      id: 'mention',
      label: 'Mention',
      icon: <AtSign size={14} />,
      onSelect: () => {
        onPlaySound?.('click')
        onMentionPeer(item.displayHandle)
        onCloseMobile()
      },
    })

    if (!item.isSelf) {
      items.push({
        id: 'note',
        label: savedNote ? 'Edit Private Note' : 'Add Private Note',
        icon: <StickyNote size={14} />,
        onSelect: () => {
          onPlaySound?.('click')
          onEditPeerNote({
            pubkey: item.pubkey,
            nickname: item.nickname,
            displayHandle: item.displayHandle,
          })
          onCloseMobile()
        },
      })

      items.push({
        id: 'trust',
        label: isTrusted ? 'Remove Trust' : 'Trust',
        icon: isTrusted ? <ShieldOff size={14} /> : <ShieldCheck size={14} />,
        dividerBefore: true,
        onSelect: () => {
          onPlaySound?.('click')
          if (isTrusted) {
            engine.untrustPubkey(item.pubkey)
          } else {
            engine.trustPubkey(item.pubkey, item.nickname)
          }
        },
      })

      if (peerCanZap && onOpenZap) {
        items.push({
          id: 'zap',
          label: 'Zap',
          icon: <Zap size={14} />,
          onSelect: () => {
            onPlaySound?.('click')
            onOpenZap({
              pubkey: item.pubkey,
              nickname: item.nickname,
              lud16: peerLud16,
              channelLabel: item.displayHandle,
            })
            onCloseMobile()
          },
        })
      }

      if (onOpenAmailCompose) {
        items.push({
          id: 'agmail',
          label: 'Send Agmail',
          icon: <Mail size={14} />,
          onSelect: () => {
            onPlaySound?.('click')
            onOpenAmailCompose({ pubkey: item.pubkey, nickname: item.nickname })
            onCloseMobile()
          },
        })
      }

      items.push({
        id: 'block',
        label: isBlocked ? 'Unblock' : 'Mute / Block',
        icon: <Ban size={14} />,
        danger: !isBlocked,
        dividerBefore: true,
        onSelect: () => {
          onPlaySound?.('click')
          engine.toggleBlockPeer(item.pubkey, item.displayHandle)
        },
      })

      if (
        activeView.type === 'server' &&
        activeServer &&
        !item.isFounder &&
        !servers.members.some((member) => member.pubkey.toLowerCase() === item.pubkey && member.isFounder)
      ) {
        const isV2 = activeServer.protocolVersion === 2
        const targetRank = item.roleRank ?? 100
        const outranks = !isV2 || servers.myRoleRank > targetRank
        let addedModDivider = false
        const markModDivider = () => {
          if (addedModDivider) return false
          addedModDivider = true
          return items.length > 0
        }

        if (isV2 && activeServer.v2State && outranks && servers.myPermissions.manageRoles) {
          const assignableRoles = activeServer.v2State.roles
            .filter((role) => role.rank < servers.myRoleRank && role.id !== 'founder')
            .slice()
            .sort((a, b) => b.rank - a.rank)
          if (assignableRoles.length > 0) {
            const currentRoleId = item.roleId ?? 'member'
            items.push({
              id: 'set-role',
              label: 'Set Role',
              icon: <Shield size={14} />,
              dividerBefore: markModDivider(),
              children: assignableRoles.map((role) => ({
                id: `set-role-${role.id}`,
                label: role.name,
                colorDot: role.color,
                checked: currentRoleId === role.id,
                onSelect: () => {
                  onPlaySound?.('click')
                  void servers.assignMemberRole(activeServer.id, item.pubkey, role.id)
                },
              })),
            })
          }
        }

        if (isV2 && outranks && servers.myPermissions.muteMembers) {
          items.push({
            id: item.isMuted ? 'unmute-member' : 'mute-member',
            label: item.isMuted ? 'Unmute in Group' : 'Mute in Group (24h)',
            icon: <VolumeX size={14} />,
            dividerBefore: markModDivider(),
            onSelect: () => {
              onPlaySound?.('click')
              if (item.isMuted) {
                void servers.unmuteMember(activeServer.id, item.pubkey)
              } else {
                void servers.muteMember(activeServer.id, item.pubkey, 86400)
              }
            },
          })
        }

        if ((isV2 ? servers.myPermissions.kickBan && outranks : servers.canModerate)) {
          items.push(
            {
              id: 'kick',
              label: 'Kick',
              icon: <UserMinus size={14} />,
              danger: true,
              dividerBefore: markModDivider(),
              onSelect: () => {
                onPlaySound?.('click')
                void servers.kickMember(activeServer.id, item.pubkey)
              },
            },
            {
              id: 'ban',
              label: 'Ban',
              icon: <Ban size={14} />,
              danger: true,
              onSelect: () => {
                onPlaySound?.('click')
                void servers.banMember(activeServer.id, item.pubkey)
              },
            }
          )
        }
      }
    }

    openContextMenu(e, {
      header: item.displayHandle,
      items,
    })
  }

  return (
    <aside className={`ag-users-pane ${collapsed ? 'collapsed' : ''}`} aria-label="User list">
      <header className="ag-users-header">
        <div className="ag-users-header-left">
          <Users size={15} className="ag-users-header-icon" aria-hidden="true" />
          <span className="ag-users-title">{headerTitle}</span>
          <span className="ag-users-count tabular">{totalCount}</span>
          {activeServer && (
            <button
              type="button"
              className="ag-circle-btn"
              aria-label="Refresh group"
              title="Refresh group"
              onClick={servers.retryRetrieval}
            >
              <RefreshCw size={15} />
            </button>
          )}
        </div>

        <button
          type="button"
          className="ag-circle-btn ag-mobile-only"
          onClick={() => {
            onPlaySound?.('click')
            onCloseMobile()
          }}
          aria-label="Close user list"
        >
          <X size={17} />
        </button>
      </header>

      {totalCount >= 6 && (
        <div className="ag-users-search-wrap">
          <Search size={13} className="ag-users-search-icon" aria-hidden="true" />
          <input
            type="text"
            className="ag-users-search"
            value={filterQuery}
            onChange={(e) => setFilterQuery(e.target.value)}
            placeholder={`Filter ${headerTitle.toLowerCase()}…`}
            aria-label={`Filter ${headerTitle.toLowerCase()}`}
          />
          {filterQuery && (
            <button
              type="button"
              className="ag-users-search-clear"
              onClick={() => setFilterQuery('')}
              aria-label="Clear filter"
            >
              <X size={12} />
            </button>
          )}
        </div>
      )}

      <div className="ag-users-scroll">
        {filteredGroups.length === 0 ? (
          <p className="ag-users-empty">
            {totalCount >= 6 && filterQuery.trim() ? 'No matching people'
              : activeServer && servers.retrieval !== 'ready' ? 'Waiting for group members…' : 'No one here yet'}
          </p>
        ) : (
          filteredGroups.map((group) => (
            <section key={group.id} className="ag-users-group" aria-label={group.label}>
              <div className="ag-users-group-head">
                <span className="ag-users-group-label">{group.label}</span>
                <span className="ag-users-group-count tabular">{group.items.length}</span>
              </div>

              <div className="ag-users-list" role="list">
                {group.items.map((item) => {
                  const savedNote = !item.isSelf ? (peerNotes[item.pubkey] ?? '') : ''
                  return (
                    <div
                      key={item.pubkey}
                      role="listitem"
                      tabIndex={0}
                      className={`ag-users-row ${item.isBlocked ? 'blocked' : ''}`}
                      onClick={() => {
                        onPlaySound?.('click')
                        onInspectPeer(item.peerInfo)
                        onCloseMobile()
                      }}
                      onKeyDown={(e) => {
                        if (e.key === 'Enter' || e.key === ' ') {
                          e.preventDefault()
                          onPlaySound?.('click')
                          onInspectPeer(item.peerInfo)
                          onCloseMobile()
                        }
                      }}
                      onContextMenu={(e) => handleRowContextMenu(e, item)}
                    >
                      <div className="ag-users-avatar-wrap">
                        <AvatarImg
                          pubkey={item.pubkey}
                          pictureUrl={engine.getProfilePicture(item.pubkey)}
                          alt=""
                          width={32}
                          height={32}
                          className={`ag-users-avatar ${clientAvatarRingClass(item.clientName, item.isAgnostrClient)}`}
                        />
                        {item.isOnline && (
                          <span className="ag-users-online-dot" aria-hidden="true" />
                        )}
                      </div>

                      <div className="ag-users-copy">
                        <div className="ag-users-name-row">
                          <span
                            className="ag-users-name truncate"
                            style={{ color: pubkeyToColor(item.pubkey) }}
                          >
                            {item.displayHandle}
                          </span>
                          {!item.isSelf && item.isTrusted && (
                            <span
                              className="ag-users-trust-icon"
                              aria-label="Trusted peer"
                            >
                              <ShieldCheck size={12} />
                            </span>
                          )}
                          {activeView.type !== 'server' && item.roleBadge && (
                            <span className="ag-users-role">{item.roleBadge}</span>
                          )}
                          {item.isMuted && (
                            <span
                              className="ag-member-muted-pill"
                              title={
                                item.mutedUntil
                                  ? `Muted until ${new Date(item.mutedUntil * 1000).toLocaleString()}`
                                  : 'Muted in this group'
                              }
                            >
                              <VolumeX size={10} aria-hidden="true" />
                              <span>Muted</span>
                            </span>
                          )}
                        </div>
                        <PeerPresence
                          isOnline={item.isOnline}
                          isMuted={item.isBlocked}
                          lastSeenAt={item.lastSeenAt}
                          sampledAt={roomRoster?.sampledAt}
                          compact
                        />
                        <PrivatePeerNote note={savedNote} />
                      </div>

                      {!item.isSelf && (
                        <button
                          type="button"
                          className="ag-users-dm-btn"
                          onClick={(e) => {
                            e.stopPropagation()
                            onPlaySound?.('click')
                            onStartDm(item.pubkey, item.nickname)
                            onCloseMobile()
                          }}
                          aria-label={`Message ${item.displayHandle}`}
                        >
                          <MessageCircle size={14} />
                        </button>
                      )}
                    </div>
                  )
                })}
              </div>
            </section>
          ))
        )}
      </div>
    </aside>
  )
}

export default UserListPane
