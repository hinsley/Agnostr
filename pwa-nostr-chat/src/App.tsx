import { isNativeAndroidBuild, isNativeAppBuild, isNativeMacBuild } from './lib/appPlatform'
import {
  Suspense,
  lazy,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from 'react'
import { createPortal } from 'react-dom'
import {
  Eye,
  Gamepad2,
  Loader2,
  Lock,
  MessageCircle,
  Paintbrush,
  Phone,
  Plus,
  QrCode,
  RefreshCw,
  Search,
  ShieldAlert,
  ShieldCheck,
  Spade,
  Trash2,
  Users,
  Video,
  WifiOff,
  X,
} from 'lucide-react'
import { ActivityStages } from './components/ActivityStages'
import { useAgnostrEngine } from './hooks/useAgnostrEngine'
import {
  isBackNavSyntheticPop,
  useBackHandler,
  useBackNavigation,
} from './hooks/useBackNavigation'
import { useMobileSwipeDrawers } from './hooks/useMobileSwipeDrawers'
import { useMobileViewport } from './hooks/useMobileViewport'
import { usePwa } from './hooks/usePwa'
import { useRoomRoster } from './hooks/useRoomRoster'
import { doesContentMentionUser } from './lib/bitchatProtocol'
import { isUnconfirmed } from './lib/chatDelivery'
import { isStuckMediaPlaceholder } from './lib/storage'
import { getLiveDmPush } from './lib/pushDisplay'
import { formatBitchatChannelLabel, normalizeBitchatChannelKey, parseQuickTuneInput } from './lib/bitchatChannel'
import {
  formatAppRouteHash,
  isTransientDeepLinkHash,
  parseAppRouteHash,
  type ParsedAppRoute,
} from './lib/appRoutes'
import {
  clearLocationAgoraHash,
  clearLocationDmHash,
  extractPendingAgoraFromLocation,
  extractPendingDmFromLocation,
  parseAgoraShareUrl,
  parseShareTarget,
  type ParsedAgoraNoteShareTarget,
  type ParsedAgoraProfileShareTarget,
  type ParsedShareTarget,
} from './lib/shareLinks'
import { accentPalette } from './lib/appearance'
import type { GeoMessage, PeerInfo, ThemeId } from './types/protocol'
import {
  makeGameScopeKey,
  type ActiveGameSession,
  type ChessSetupOptions,
  type GameScope,
  type GoSetupOptions,
  type MafiaSetupOptions,
  type PokerSetupOptions,
  type QuickdrawSetupOptions,
} from './types/games'
import type { ServerMessage, ServerSummary } from './types/servers'
import type { WalletInitialIntent, ZapTarget } from './types/wallet'
import { bitchatAudio, type SoundCue } from './utils/sound'
import { shortPubkey } from './utils/identicon'
import AppRail, { type ActiveWorkspace } from './components/AppRail'
import { AvatarImg } from './components/AvatarImg'
import {
  registerInternalAgoraLinkHandler,
  UntrustedLinkModal,
} from './components/UntrustedLinkModal'
import ConversationList, { type ListTab } from './components/ConversationList'
import BitchatChannelDrawer from './components/BitchatChannelDrawer'
import UserListPane from './components/UserListPane'
import MobileTabBar from './components/MobileTabBar'
import { shouldOfferNotificationOptions } from './lib/notificationShortcut'
import ChannelHeader from './components/ChannelHeader'
import SearchBar from './components/SearchBar'
import MessageStream from './components/MessageStream'
import Composer from './components/Composer'
import ToastStack from './components/ToastStack'
import IncomingCallBanner from './components/IncomingCallBanner'
import TrustConfirmModal from './components/TrustConfirmModal'
import TorrentDownloadModal from './components/TorrentDownloadModal'
import TorrentSaveFilesModal from './components/TorrentSaveFilesModal'
import TorrentSharesModal from './components/TorrentSharesModal'
import { ContextMenuProvider } from './components/ContextMenu'
import { ContentFilterProvider } from './components/ContentFilterContext'
import { EmojiAutocompleteOverlay } from './components/EmojiAutocompleteOverlay'
import type { SettingsTab } from './components/SettingsModal'
import type { ServerHubTab } from './components/ServerHubModal'
import type { ServerSettingsTab } from './components/ServerSettingsModal'
import type { LightboxImagePayload } from './components/ImageLightboxModal'
import type { QrShareTarget } from './components/QrShareModal'
import type { AmailComposeTarget, AmailInitialSection } from './components/AmailView'

// Aggressive React.lazy code-splitting: secondary workspaces & modals load on demand only
const AgoraView = lazy(() => import('./components/AgoraView'))
const AmailView = lazy(() => import('./components/AmailView'))
const WalletModal = lazy(() => import('./components/WalletModal'))
const AggregateView = lazy(() => import('./components/AggregateView'))
const SettingsModal = lazy(() => import('./components/SettingsModal'))
const MeshRoom = lazy(() => import('./components/MeshRoom'))
const ExpandedRadarModal = lazy(() => import('./components/ExpandedRadarModal'))
const GameSetupModal = lazy(() =>
  import('./components/games/GameSetupModal').then((m) => ({
    default: m.GameSetupModal,
  }))
)
const RoomInfoSheet = lazy(() => import('./components/RoomInfoSheet'))
const ServerHubModal = lazy(() => import('./components/ServerHubModal'))
const ServerSettingsModal = lazy(() => import('./components/ServerSettingsModal'))
const CommandPalette = lazy(() => import('./components/CommandPalette'))
const PeerInspectorModal = lazy(() => import('./components/PeerInspectorModal'))
const QrShareModal = lazy(() => import('./components/QrShareModal'))
const QrScannerModal = lazy(() => import('./components/QrScannerModal'))
const ZapModal = lazy(() => import('./components/ZapModal'))
const PwaInstallModal = lazy(() => import('./components/PwaInstallModal'))
const ImageLightboxModal = lazy(() => import('./components/ImageLightboxModal'))

const THEME_META_COLORS: Record<ThemeId, string> = {
  phosphor: '#0B0C0F',
  indigo: '#090A10',
  amber: '#100F0E',
  daylight: '#FFFFFF',
}

const ZERO_ARG_COMMANDS = new Set([
  '/who',
  '/w',
  '/help',
  '/clear',
  '/notes',
  '/burn',
  '/whitelist',
  '/trusted',
  '/strict',
])

interface PwaLaunchParams {
  readonly targetURL?: string
}

interface PwaLaunchQueue {
  setConsumer: (consumer: (launchParams: PwaLaunchParams) => void) => void
}

const LAST_DM_PEER_STORAGE_PREFIX = 'agnostr_last_dm_peer_'

function readLastDmPeer(masterPubkey: string): string | null {
  if (typeof window === 'undefined' || !masterPubkey) return null
  try {
    const val = window.localStorage.getItem(
      `${LAST_DM_PEER_STORAGE_PREFIX}${masterPubkey.toLowerCase()}`
    )
    const cleaned = val?.trim().toLowerCase()
    return cleaned || null
  } catch {
    return null
  }
}

function writeLastDmPeer(masterPubkey: string, peerPubkey: string | null): void {
  if (typeof window === 'undefined' || !masterPubkey) return
  const key = `${LAST_DM_PEER_STORAGE_PREFIX}${masterPubkey.toLowerCase()}`
  try {
    if (peerPubkey && peerPubkey.trim()) {
      window.localStorage.setItem(key, peerPubkey.trim().toLowerCase())
    } else {
      window.localStorage.removeItem(key)
    }
  } catch {
    // ignore storage quota / private-mode errors
  }
}

function replaceLocationHashPreservingState(nextHash: string): void {
  if (typeof window === 'undefined') return
  try {
    const nextUrl = `${window.location.pathname}${window.location.search}${nextHash}`
    window.history.replaceState(window.history.state, '', nextUrl)
  } catch {
    // Ignore History API restrictions in sandboxed webviews
  }
}

export function App() {
  useMobileViewport()
  const [initialPendingAgora, setInitialPendingAgora] = useState<
    ParsedAgoraNoteShareTarget | ParsedAgoraProfileShareTarget | null
  >(() => extractPendingAgoraFromLocation())
  const engine = useAgnostrEngine()
  const bitchatEnabled = engine.bitchatEnabled

  // Capture initial URL route once on mount for zero-flash frame-0 state initialization
  const [initialBootRoute] = useState<{
    route: ParsedAppRoute | null
    matchedServer: ServerSummary | null
    validDmPeer: string | null
  }>(() => {
    const route =
      typeof window !== 'undefined' ? parseAppRouteHash(window.location.hash, bitchatEnabled) : null
    const matchedServer =
      route?.kind === 'group'
        ? (engine.servers.joinedServers.find((s) => s.id === route.serverId) ?? null)
        : null
    const masterPk = engine.identity.masterPubkey.toLowerCase()
    const activePk = engine.identity.activePubkey.toLowerCase()
    const validDmPeer =
      route?.kind === 'dm' &&
      route.peerPubkey !== masterPk &&
      route.peerPubkey !== activePk
        ? route.peerPubkey
        : null
    return { route, matchedServer, validDmPeer }
  })
  const {
    route: initialRoute,
    matchedServer: initialMatchedServer,
    validDmPeer: initialValidDmPeer,
  } = initialBootRoute
  const [bootHydratingDm, setBootHydratingDm] = useState<boolean>(() =>
    Boolean(initialValidDmPeer && !engine.activeDmThread)
  )

  const [workspace, setWorkspace] = useState<ActiveWorkspace>(() => {
    if (initialRoute?.kind === 'agora' || Boolean(initialPendingAgora)) return 'agora'
    if (initialRoute?.kind === 'mail') return 'mail'
    if (initialRoute?.kind === 'wallet') return 'wallet'
    if (initialRoute?.kind === 'aggregate') return 'aggregate'
    return 'chat'
  })
  const [listTab, setListTab] = useState<ListTab>(() => {
    if (Boolean(initialMatchedServer) || initialRoute?.kind === 'groups') return 'servers'
    if (
      initialRoute?.kind === 'globe' ||
      initialRoute?.kind === 'mesh' ||
      (bitchatEnabled && initialRoute?.kind === 'bitchat')
    ) {
      return 'bitchat'
    }
    return 'dms'
  })
  const [bitchatView, setBitchatView] = useState<'globe' | 'room' | 'mesh'>(() => {
    if (bitchatEnabled && initialRoute?.kind === 'bitchat') return 'room'
    if (bitchatEnabled && isNativeAppBuild && initialRoute?.kind === 'mesh') return 'mesh'
    return 'globe'
  })
  // Globe focus is navigation only; it must never tune the messaging engine.
  const [globeFocusKey, setGlobeFocusKey] = useState<string | undefined>(() =>
    initialRoute?.kind === 'globe' ? initialRoute.geoKey : undefined,
  )
  const isBitchatWorkspace = workspace === 'chat' && listTab === 'bitchat'
  const isBitchatGlobe = isBitchatWorkspace && (!bitchatEnabled || bitchatView === 'globe')
  const isBitchatRoom = bitchatEnabled && isBitchatWorkspace && bitchatView === 'room'
  const isBitchatMesh =
    bitchatEnabled && isNativeAppBuild && isBitchatWorkspace && bitchatView === 'mesh'

  // Live ON -> OFF teardown: exit any open Bitchat room/mesh back to read-only Globe
  useEffect(() => {
    if (!bitchatEnabled && bitchatView !== 'globe') {
      setBitchatView('globe')
    }
  }, [bitchatEnabled, bitchatView])

  // One-shot mount hydration for brand-new 0-message DM routes and direct `#agora` cold loads
  const bootHydratedRef = useRef(false)
  useEffect(() => {
    if (bootHydratedRef.current) return
    bootHydratedRef.current = true
    if (initialValidDmPeer && !engine.activeDmThread) {
      engine.openDmThread(initialValidDmPeer)
    }
    if (bootHydratingDm) {
      setBootHydratingDm(false)
    }
    if (initialRoute?.kind === 'agora' && !initialPendingAgora) {
      engine.agora.activate()
    }
  }, [bootHydratingDm, engine, initialPendingAgora, initialRoute, initialValidDmPeer])

  const [initialDmPeer] = useState(() => readLastDmPeer(engine.identity.masterPubkey))
  const lastDmPeerPubkeyRef = useRef(initialDmPeer)
  const lastBitchatChannelRef = useRef<string>(engine.activeGeohash)
  const [agoraInitialCompose, setAgoraInitialCompose] = useState(false)
  const [selectedServerId, setSelectedServerId] = useState<string | null>(
    () =>
      initialMatchedServer?.id ??
      engine.servers.activeServer?.id ??
      engine.servers.joinedServers[0]?.id ??
      null
  )
  const [mobileScreen, setMobileScreen] = useState<'list' | 'chat'>(() =>
    typeof window !== 'undefined' &&
    window.innerWidth <= 867 &&
    (initialRoute?.kind === 'people' || initialRoute?.kind === 'groups' ||
      (!initialRoute && !engine.activeDmThread))
      ? 'list'
      : 'chat'
  )
  const [isMobileViewport, setIsMobileViewport] = useState<boolean>(() =>
    typeof window !== 'undefined' ? window.innerWidth <= 867 : false
  )
  const [sidebarCollapsed, setSidebarCollapsed] = useState(false)
  const [roomListCollapsed, setRoomListCollapsed] = useState(false)
  const [dmListCollapsed, setDmListCollapsed] = useState(true)
  const [mobileUserListOpen, setMobileUserListOpen] = useState(false)
  const [roomInfoOpen, setRoomInfoOpen] = useState(false)
  const roomRoster = useRoomRoster(engine, roomInfoOpen || (workspace === 'chat' && !isBitchatGlobe))

  // Keep selectedServerId synced with active server & joined servers list
  const activeServerId = engine.servers.activeServer?.id ?? null
  const firstJoinedServerId = engine.servers.joinedServers[0]?.id ?? null
  const joinedServerIdsKey = engine.servers.joinedServers.map((s) => s.id).join(',')

  useEffect(() => {
    if (activeServerId) {
      setSelectedServerId(activeServerId)
    }
  }, [activeServerId])

  useEffect(() => {
    const validIds = new Set(joinedServerIdsKey ? joinedServerIdsKey.split(',') : [])
    setSelectedServerId((prev) => {
      if (prev && validIds.has(prev)) return prev
      return activeServerId ?? firstJoinedServerId ?? null
    })
  }, [joinedServerIdsKey, activeServerId, firstJoinedServerId])

  useEffect(() => {
    if (typeof window === 'undefined' || !window.matchMedia) return
    const mql = window.matchMedia('(max-width: 867px)')
    const sync = () => setIsMobileViewport(mql.matches)
    sync()
    mql.addEventListener('change', sync)
    return () => mql.removeEventListener('change', sync)
  }, [])
  const [settingsState, setSettingsState] = useState<{ open: boolean; tab?: SettingsTab; notificationsOnly?: boolean }>({
    open: false,
    tab: undefined,
  })
  const [cmdkOpen, setCmdkOpen] = useState(false)
  const [searchOpen, setSearchOpen] = useState(false)
  const [searchQuery, setSearchQuery] = useState('')
  const [searchMatchIdx, setSearchMatchIdx] = useState(0)
  const [inspectedPeer, setInspectedPeer] = useState<PeerInfo | null>(null)
  const [radarExpanded, setRadarExpanded] = useState(false)
  const [installModalOpen, setInstallModalOpen] = useState(false)
  const [callExpanded, setCallExpanded] = useState(false)
  const [callDockSlotEl, setCallDockSlotEl] = useState<HTMLDivElement | null>(null)
  const [gameChatDock, setGameChatDock] = useState<HTMLDivElement | null>(null)
  const [gameSetupOpen, setGameSetupOpen] = useState(false)
  const [lightboxImage, setLightboxImage] = useState<LightboxImagePayload | null>(null)
  const [qrShareTarget, setQrShareTarget] = useState<QrShareTarget | null>(null)
  const [qrScannerOpen, setQrScannerOpen] = useState(false)
  const [walletIntent, setWalletIntent] = useState<WalletInitialIntent | undefined>(undefined)
  const [zapTarget, setZapTarget] = useState<ZapTarget | null>(null)
  const [amailState, setAmailState] = useState<{
    section: AmailInitialSection
    composeTo: AmailComposeTarget | null
    notification?: { id: string; sender: string; receivedAt: number }
  }>({ section: 'inbox', composeTo: null })
  const [pendingDeleteDm, setPendingDeleteDm] = useState<{
    pubkey: string
    displayName: string
    isTrusted: boolean
  } | null>(null)
  const [noteEditorPeer, setNoteEditorPeer] = useState<{
    pubkey: string
    nickname: string
    displayHandle: string
  } | null>(null)
  const [noteDraft, setNoteDraft] = useState('')
  const noteTextareaRef = useRef<HTMLTextAreaElement | null>(null)
  const deleteDmCancelBtnRef = useRef<HTMLButtonElement | null>(null)
  const [serverHubState, setServerHubState] = useState<{ open: boolean; tab: ServerHubTab }>({
    open: false,
    tab: 'create',
  })
  const [serverSettingsState, setServerSettingsState] = useState<{
    serverId: string | null
    tab: ServerSettingsTab
  }>({
    serverId: null,
    tab: 'overview',
  })
  const [externalDraftToken, setExternalDraftToken] = useState<{ id: number; text: string } | null>(
    null
  )
  const [editTarget, setEditTarget] = useState<{ scopeKey: string; messageId: string } | null>(null)
  const [composerFocusToken, setComposerFocusToken] = useState(0)
  const [panicFlash, setPanicFlash] = useState(false)

  const cfStatus = engine.contentFilter.modelStatus
  const cfProgress = engine.contentFilter.downloadProgress
  const cfRuntime = engine.contentFilter.runtimeDevice
  const cfEnabled = engine.contentFilter.settings.enabled
  const [cfPopupDismissed, setCfPopupDismissed] = useState(false)
  const [cfReadyVisible, setCfReadyVisible] = useState(false)
  const cfSawPendingRef = useRef(cfStatus !== 'ready')
  const cfPrevStatusRef = useRef(cfStatus)

  useEffect(() => {
    const prev = cfPrevStatusRef.current
    cfPrevStatusRef.current = cfStatus

    if (cfStatus === 'downloading') {
      cfSawPendingRef.current = true
      if (prev !== 'downloading') {
        setCfPopupDismissed(false)
      }
      setCfReadyVisible(false)
      return
    }

    if (cfStatus === 'ready') {
      if (cfSawPendingRef.current && prev !== 'ready' && cfEnabled) {
        cfSawPendingRef.current = false
        setCfReadyVisible(true)
        const timer = window.setTimeout(() => {
          setCfReadyVisible(false)
        }, 2600)
        return () => window.clearTimeout(timer)
      }
      if (!cfEnabled) {
        setCfReadyVisible(false)
      }
      return
    }

    if (cfStatus === 'error') {
      cfSawPendingRef.current = true
      if (prev !== 'error') {
        setCfPopupDismissed(false)
      }
      setCfReadyVisible(false)
      return
    }

    // 'idle'
    cfSawPendingRef.current = true
    setCfPopupDismissed(false)
    setCfReadyVisible(false)
  }, [cfStatus, cfEnabled])

  const cfPopupState: 'loading' | 'ready' | 'error' | null = cfPopupDismissed
    ? null
    : cfStatus === 'downloading'
      ? 'loading'
      : cfStatus === 'ready' && cfReadyVisible && cfEnabled
        ? 'ready'
        : cfStatus === 'error' && cfEnabled
          ? 'error'
          : null

  const cfPct = Math.max(0, Math.min(100, Math.round(cfProgress)))
  const cfRuntimeLabel =
    cfRuntime === 'webgpu' ? 'WebGPU' : cfRuntime === 'wasm' ? 'WASM' : null

  const isDm = engine.activeView.type === 'dm' && engine.activeDmThread !== null
  const isServer =
    engine.activeView.type === 'server' &&
    engine.servers.activeServer !== null &&
    engine.servers.activeChannel !== null
  const isGroupsEmptyStage =
    !bitchatEnabled && workspace === 'chat' && listTab === 'servers' && !isServer
  const isPeopleEmptyStage =
    (workspace === 'chat' && listTab === 'dms' && !isDm) ||
    (!bitchatEnabled &&
      workspace === 'chat' &&
      !isBitchatGlobe &&
      !isDm &&
      !isServer &&
      !isGroupsEmptyStage)
  const isEmptyChatStage = isPeopleEmptyStage || isGroupsEmptyStage

  // Keep per-profile last DM peer and last Bitchat channel synced with activeView
  useEffect(() => {
    if (engine.activeView.type === 'dm' && engine.activeView.peerPubkey) {
      const pk = engine.activeView.peerPubkey.trim().toLowerCase()
      if (pk) {
        lastDmPeerPubkeyRef.current = pk
        writeLastDmPeer(engine.identity.masterPubkey, pk)
      }
    } else if (engine.activeView.type === 'channel' && engine.activeView.geohash) {
      lastBitchatChannelRef.current = engine.activeView.geohash
    }
  }, [engine.activeView, engine.identity.masterPubkey])
  const activeServer = engine.servers.activeServer
  const activeChannel = engine.servers.activeChannel
  const isServerE2ee = Boolean(isServer && activeServer?.encrypted)

  // Total unread count across DMs, Servers, Bitchat rooms, Agmail, and Agora for PWA App Badge
  const geoNotifMode = engine.notifications.settings.geoMessages
  const totalUnreadBadge = useMemo(() => {
    const bitchatBadgeCount = !bitchatEnabled
      ? 0
      : geoNotifMode === 'all'
        ? engine.totalGeoUnread
        : geoNotifMode === 'mentions'
          ? engine.totalGeoMentions
          : 0
    return (
      engine.totalDmUnread +
      engine.servers.totalServerUnread +
      bitchatBadgeCount +
      engine.amail.unreadInboxCount +
      engine.profiles.otherProfilesUnreadCount +
      engine.agora.unreadNotificationCount
    )
  }, [
    bitchatEnabled,
    geoNotifMode,
    engine.totalDmUnread,
    engine.servers.totalServerUnread,
    engine.totalGeoUnread,
    engine.totalGeoMentions,
    engine.amail.unreadInboxCount,
    engine.profiles.otherProfilesUnreadCount,
    engine.agora.unreadNotificationCount,
  ])

  const pwa = usePwa(totalUnreadBadge)

  const activeCall = engine.calls.activeCall
  const currentGameScope: GameScope = isDm ? 'dm' : isServer ? 'server' : 'geo'
  const currentGameTargetId =
    isDm && engine.activeDmThread
      ? engine.activeDmThread.peerPubkey
      : isServer && activeServer
        ? activeServer.id
        : bitchatEnabled
          ? engine.activeGeohash
          : ''
  const currentGameTargetLabel =
    isDm && engine.activeDmThread
      ? engine.activeDmThread.peerDisplayHandle ||
        engine.activeDmThread.peerNickname ||
        shortPubkey(engine.activeDmThread.peerPubkey)
      : isServer && activeServer
        ? activeServer.name
        : bitchatEnabled
          ? formatBitchatChannelLabel(engine.activeGeohash)
          : ''
  const currentGameScopeKey = currentGameTargetId
    ? makeGameScopeKey(currentGameScope, currentGameTargetId)
    : ''
  const activeGameInCurrentScope = currentGameScopeKey
    ? (engine.games.activeGamesByScope[currentGameScopeKey] ?? null)
    : null
  const hasActiveGameInCurrentScope = Boolean(
    activeGameInCurrentScope && activeGameInCurrentScope.status !== 'finished'
  )
  const incomingGameInviteHere = currentGameScopeKey
    ? (engine.games.incomingInvites.find((inv) => inv.scopeKey === currentGameScopeKey) ?? null)
    : null
  const liveRoomGameHere =
    currentGameScope !== 'dm' && currentGameScopeKey
      ? (engine.games.roomGames[currentGameScopeKey] ?? null)
      : null
  const showLiveRoomGameBanner = Boolean(
    liveRoomGameHere && !hasActiveGameInCurrentScope
  )
  const hasAnyActiveGame = Object.keys(engine.games.activeGamesByScope).length > 0
  const isDmGameStageOpen = Boolean(
    activeCall?.mode === 'dm' &&
      engine.games.focusedScopeKey &&
      engine.games.activeGamesByScope[engine.games.focusedScopeKey]
  )

  const inChatRoomMain =
    workspace === 'chat' &&
    !isBitchatGlobe &&
    !isEmptyChatStage &&
    !(isMobileViewport && mobileScreen === 'list')
  const viewingActiveCallContext = Boolean(
    activeCall &&
      inChatRoomMain &&
      ((activeCall.mode === 'dm' &&
        engine.activeView.type === 'dm' &&
        engine.activeView.peerPubkey.toLowerCase() ===
          (activeCall.peerPubkey ?? '').toLowerCase()) ||
        (activeCall.mode === 'server' &&
          engine.activeView.type === 'server' &&
          engine.activeView.serverId === activeCall.serverId) ||
        (activeCall.mode === 'geo' &&
          engine.activeView.type === 'channel' &&
          (activeCall.geohash ?? '').toLowerCase() === engine.activeGeohash.toLowerCase()))
  )
  const callCompactFloating = Boolean(
    activeCall &&
      !callExpanded &&
      (!viewingActiveCallContext || !inChatRoomMain || isDmGameStageOpen)
  )
  const callFloatingContext: 'globe' | 'chat' | 'workspace' = isDmGameStageOpen
    ? 'workspace'
    : isBitchatGlobe
      ? 'globe'
      : workspace === 'chat'
        ? 'chat'
        : 'workspace'

  const activeGeoKey = engine.activeGeohash.toLowerCase()
  const inActiveGeoCallHere = Boolean(
    !isDm &&
      !isServer &&
      activeCall?.mode === 'geo' &&
      (activeCall.geohash ?? '').toLowerCase() === activeGeoKey
  )
  const activeGeoCallPresence = useMemo(
    () => (!isDm && !isServer ? engine.calls.getGeoCallPresence(activeGeoKey) : []),
    [isDm, isServer, engine.calls, activeGeoKey]
  )
  const activeGeoCallCount = activeGeoCallPresence.length
  const showGeoCallJoinBanner =
    bitchatEnabled && !isDm && !isServer && !inActiveGeoCallHere && activeGeoCallCount > 0
  const isActiveGeoCallFull = activeGeoCallCount >= engine.calls.maxParticipants

  // Auto-close game setup modal whenever user switches workspace, globe view, or active channel/DM/group
  useEffect(() => {
    setGameSetupOpen(false)
  }, [workspace, currentGameScopeKey, isBitchatGlobe])

  const handleOpenGameLauncher = useCallback(() => {
    if (!currentGameScopeKey || !currentGameTargetId) return
    bitchatAudio.play('click')
    const existing = engine.games.activeGamesByScope[currentGameScopeKey]
    if (existing && existing.status !== 'finished') {
      engine.games.setFocusedScopeKey(currentGameScopeKey)
      engine.games.setMinimized(false)
      return
    }
    if (currentGameScope !== 'dm') {
      const liveGame = engine.games.roomGames[currentGameScopeKey]
      if (liveGame) {
        if (liveGame.kind === 'poker') {
          void engine.games.watchPokerTable(
            currentGameScope,
            currentGameTargetId,
            liveGame.tableId
          )
        } else if (liveGame.kind === 'mafia') {
          void engine.games.watchMafiaGame(
            currentGameScope,
            currentGameTargetId,
            liveGame.gameId
          )
        } else {
          void engine.games.watchQuickdrawGame(
            currentGameScope,
            currentGameTargetId,
            liveGame.gameId
          )
        }
        return
      }
    }
    setGameSetupOpen(true)
  }, [currentGameScope, currentGameScopeKey, currentGameTargetId, engine.games])

  const handleStartChessFromModal = useCallback(
    (opts: ChessSetupOptions) => {
      if (currentGameScope !== 'dm' || !currentGameTargetId) return
      bitchatAudio.play('click')
      setGameSetupOpen(false)
      void engine.games.startChessGame(currentGameTargetId, currentGameTargetLabel, opts)
    },
    [currentGameScope, currentGameTargetId, currentGameTargetLabel, engine.games]
  )

  const handleStartGoFromModal = useCallback(
    (opts: GoSetupOptions) => {
      if (currentGameScope !== 'dm' || !currentGameTargetId) return
      bitchatAudio.play('click')
      setGameSetupOpen(false)
      void engine.games.startGoGame(currentGameTargetId, currentGameTargetLabel, opts)
    },
    [currentGameScope, currentGameTargetId, currentGameTargetLabel, engine.games]
  )

  const handleStartPokerFromModal = useCallback(
    (opts: PokerSetupOptions) => {
      if (currentGameScope === 'dm' || !currentGameTargetId) return
      bitchatAudio.play('click')
      setGameSetupOpen(false)
      void engine.games.createPokerTable(currentGameScope, currentGameTargetId, opts)
    },
    [currentGameScope, currentGameTargetId, engine.games]
  )

  const handleStartMafiaFromModal = useCallback(
    (opts: MafiaSetupOptions) => {
      if (currentGameScope === 'dm' || !currentGameTargetId) return
      bitchatAudio.play('click')
      setGameSetupOpen(false)
      void engine.games.createMafiaGame(currentGameScope, currentGameTargetId, opts)
    },
    [currentGameScope, currentGameTargetId, engine.games]
  )

  const handleStartQuickdrawFromModal = useCallback(
    (opts: QuickdrawSetupOptions) => {
      if (currentGameScope === 'dm' || !currentGameTargetId) return
      bitchatAudio.play('click')
      setGameSetupOpen(false)
      void engine.games.createQuickdrawGame(currentGameScope, currentGameTargetId, opts)
    },
    [currentGameScope, currentGameTargetId, engine.games]
  )

  const handleResumeExistingGame = useCallback(() => {
    if (!currentGameScopeKey) return
    bitchatAudio.play('click')
    setGameSetupOpen(false)
    engine.games.setFocusedScopeKey(currentGameScopeKey)
    engine.games.setMinimized(false)
  }, [currentGameScopeKey, engine.games])

  const handleReturnToActiveCall = useCallback(() => {
    if (!activeCall) return
    setWorkspace('chat')
    setAmailState({ section: 'inbox', composeTo: null })
    setWalletIntent(undefined)
    setRadarExpanded(false)
    setSettingsState((prev) => (prev.open ? { ...prev, open: false } : prev))
    setMobileUserListOpen(false)
    setRoomInfoOpen(false)
    if (bitchatEnabled && activeCall.mode === 'geo' && activeCall.geohash) {
      engine.tuneBitchatChannel(activeCall.geohash)
      setListTab('bitchat')
      setBitchatView('room')
      setMobileScreen('chat')
    } else if (activeCall.mode === 'server' && activeCall.serverId) {
      engine.servers.selectServer(activeCall.serverId)
      setSelectedServerId(activeCall.serverId)
      setListTab('servers')
      setMobileScreen('chat')
    } else if (activeCall.mode === 'dm' && activeCall.peerPubkey) {
      engine.openDmThread(activeCall.peerPubkey)
      setListTab('dms')
      setMobileScreen('chat')
    }
  }, [activeCall, bitchatEnabled, engine])

  // Handle Service Worker notification clicks & cold-launch `#notify=...` deep links
  const pendingNotifAction = engine.notifications.pendingAction
  const incomingCall = engine.calls.incomingCall
  const navigatedNotifTsRef = useRef<number>(0)
  useEffect(() => {
    if (!pendingNotifAction) return
    const { action, payload, receivedAt } = pendingNotifAction

    const target = payload.recipientPubkey
    if (target && target !== engine.profiles.activeProfileId.toLowerCase()) {
      engine.notifications.consumePendingAction()
      if (action === 'decline' || navigatedNotifTsRef.current === receivedAt) return
      navigatedNotifTsRef.current = receivedAt
      if (!engine.profiles.profiles.some(p => p.id.toLowerCase() === target)) {
        engine.pushToast('info', 'This notification belongs to a profile no longer on this device.')
        return
      }
      // Switching profiles reloads this tab before it can navigate to the conversation.
      void engine.profiles.switchProfile(target, pendingNotifAction)
      return
    }

    if (action !== 'decline' && navigatedNotifTsRef.current !== receivedAt) {
      navigatedNotifTsRef.current = receivedAt
      setSettingsState({ open: false })
      setServerSettingsState({ serverId: null, tab: 'overview' })
      setSearchOpen(false)
      setSearchQuery('')
      setInstallModalOpen(false)
      setLightboxImage(null)
      setInspectedPeer(null)
      setQrShareTarget(null)
      setQrScannerOpen(false)
      setZapTarget(null)
      setWalletIntent(undefined)
      setMobileUserListOpen(false)
      setRoomInfoOpen(false)
      setCmdkOpen(false)
      setRadarExpanded(false)

      if (payload.category === 'agmail') {
        setWorkspace('mail')
        setAmailState({
          section: 'inbox', composeTo: null,
          notification: payload.pokeId && payload.peerPubkey
            ? { id: payload.pokeId, sender: payload.peerPubkey, receivedAt } : undefined,
        })
      } else if (payload.category.startsWith('agora-')) {
        setWorkspace('agora')
        setAmailState({ section: 'inbox', composeTo: null })
        engine.agora.activate()
        if (payload.noteId) {
          engine.agora.closeProfile()
          void engine.agora.openThreadById(payload.noteId)
        } else if (payload.peerPubkey) {
          engine.agora.closeThread()
          engine.agora.openProfile(payload.peerPubkey)
        }
      } else {
        setWorkspace('chat')
        setAmailState({ section: 'inbox', composeTo: null })

        if (payload.category === 'dm' || payload.category === 'dm-call') {
          const peer = payload.peerPubkey || (payload.deliveryEventId && engine.dmThreads.find(thread =>
            thread.messages.some(m => getLiveDmPush(m)?.deliveryEventId === payload.deliveryEventId)
          )?.peerPubkey)
          setListTab('dms')
          if (peer) {
            engine.openDmThread(peer)
            setMobileScreen('chat')
          } else {
            setSidebarCollapsed(false)
            setMobileScreen('list')
          }
        } else if (payload.category === 'server-message' || payload.category === 'server-call') {
          const matches = engine.servers.joinedServers.filter(s =>
            s.id === payload.serverId || (s.groupId && s.groupId === payload.serverId))
          const server = matches.length === 1 ? matches[0] : undefined
          setListTab('servers')
          if (server && (!payload.channelId || server.channels.some(c => c.id === payload.channelId))) {
            if (payload.channelId) engine.servers.selectChannel(server.id, payload.channelId)
            else engine.servers.selectServer(server.id)
            setSelectedServerId(server.id)
            setMobileScreen('chat')
          } else {
            setSidebarCollapsed(false)
            setMobileScreen('list')
            engine.pushToast('info', 'This group or channel is unavailable.')
          }
        } else if (payload.category === 'geo-message' || payload.category === 'location-note' || payload.category === 'geo-call') {
          const channel = normalizeBitchatChannelKey(payload.geohash)
          if (bitchatEnabled && channel) {
            engine.tuneBitchatChannel(channel)
            setListTab('bitchat')
            setBitchatView('room')
            setMobileScreen('chat')
          } else {
            engine.pushToast('info', 'This Bitchat channel is unavailable.')
          }
        } else if (payload.category === 'test') {
          setSettingsState({ open: true, tab: 'notifications' })
        }
      }
    }

    const remainingMs = 18_000 - (Date.now() - receivedAt)
    if (action === 'open' || payload.category !== 'dm-call' || !payload.callId ||
        !payload.peerPubkey || !target || remainingMs <= 0) {
      engine.notifications.consumePendingAction()
      return
    }

    const callMatches = incomingCall && incomingCall.callId === payload.callId &&
      incomingCall.callerPubkey.toLowerCase() === payload.peerPubkey
    if (callMatches && incomingCall) {
      if (action === 'decline') {
        bitchatAudio.play('call-leave')
        engine.calls.declineIncomingCall()
      } else if (action === 'answer-audio') {
        void engine.calls.acceptIncomingCall('audio')
      } else if (action === 'answer') {
        void engine.calls.acceptIncomingCall(payload.mediaType === 'audio' ? 'audio' : incomingCall.mediaType)
      }
      engine.notifications.consumePendingAction()
      return
    }

    const expiryTimer = window.setTimeout(() => {
      engine.notifications.consumePendingAction()
    }, remainingMs)
    return () => window.clearTimeout(expiryTimer)
  }, [pendingNotifAction, incomingCall, bitchatEnabled, engine])

  // Play crisp join/leave cues when active call starts or ends
  const activeCallId = activeCall?.callId ?? null
  const prevActiveCallIdRef = useRef<string | null>(activeCallId)
  useEffect(() => {
    const prev = prevActiveCallIdRef.current
    prevActiveCallIdRef.current = activeCallId
    if (!prev && activeCallId) {
      bitchatAudio.play('call-join')
    } else if (prev && !activeCallId) {
      bitchatAudio.play('call-leave')
      setCallExpanded(false)
    }
  }, [activeCallId])

  // Play subtle rec-start / rec-stop cues when any participant starts or stops recording
  const recordingCount = activeCall
    ? activeCall.participants.filter((p) => p.isRecording).length
    : 0
  const prevRecRef = useRef<{ callId: string | null; count: number }>({
    callId: activeCallId,
    count: recordingCount,
  })
  useEffect(() => {
    const prev = prevRecRef.current
    prevRecRef.current = { callId: activeCallId, count: recordingCount }
    if (!activeCallId || prev.callId !== activeCallId) return
    if (recordingCount > prev.count) {
      bitchatAudio.play('rec-start')
    } else if (recordingCount < prev.count) {
      bitchatAudio.play('rec-stop')
    }
  }, [activeCallId, recordingCount])

  const settingsServer: ServerSummary | null = useMemo(() => {
    if (!serverSettingsState.serverId) return null
    return engine.servers.joinedServers.find((s) => s.id === serverSettingsState.serverId) ?? null
  }, [serverSettingsState.serverId, engine.servers.joinedServers])

  // Auto-open ServerHubModal on Join tab when `#invite=...` is detected in URL hash
  const pendingInviteCode = engine.servers.pendingInvite?.rawCode ?? null
  useEffect(() => {
    if (pendingInviteCode) {
      setServerHubState({ open: true, tab: 'join' })
    }
  }, [pendingInviteCode])

  // Declarative canonical URL hash for the currently visible screen
  const canonicalRouteHash = useMemo(() => {
    if (workspace === 'agora') return formatAppRouteHash({ kind: 'agora' })
    if (workspace === 'mail') return formatAppRouteHash({ kind: 'mail' })
    if (workspace === 'wallet') return formatAppRouteHash({ kind: 'wallet' })
    if (workspace === 'aggregate') return formatAppRouteHash({ kind: 'aggregate' })

    if (isBitchatWorkspace) {
      if (isBitchatMesh) return formatAppRouteHash({ kind: 'mesh' })
      if (isBitchatRoom) {
        return formatAppRouteHash({ kind: 'bitchat', channelKey: engine.activeGeohash })
      }
      return formatAppRouteHash({ kind: 'globe', geoKey: globeFocusKey })
    }

    if (isMobileViewport && mobileScreen === 'list') {
      return formatAppRouteHash({ kind: listTab === 'servers' ? 'groups' : 'people' })
    }

    if (listTab === 'servers') {
      if (isServer && activeServer && activeChannel) {
        return formatAppRouteHash({
          kind: 'group',
          serverId: activeServer.id,
          channelId: activeChannel.id,
        })
      }
      return formatAppRouteHash({ kind: 'groups' })
    }

    if (isDm && engine.activeDmThread) {
      return formatAppRouteHash({ kind: 'dm', peerPubkey: engine.activeDmThread.peerPubkey })
    }
    return formatAppRouteHash({ kind: 'people' })
  }, [
    workspace,
    isBitchatWorkspace,
    isBitchatMesh,
    isBitchatRoom,
    globeFocusKey,
    engine.activeGeohash,
    isMobileViewport,
    mobileScreen,
    listTab,
    isServer,
    activeServer,
    activeChannel,
    isDm,
    engine.activeDmThread,
  ])

  const currentRouteHashRef = useRef<string>(canonicalRouteHash)
  useEffect(() => {
    currentRouteHashRef.current = canonicalRouteHash
    if (typeof window === 'undefined' || bootHydratingDm || initialPendingAgora) return
    if (isTransientDeepLinkHash(window.location.hash)) {
      void pendingInviteCode
      void pendingNotifAction
      return
    }
    if (window.location.hash !== canonicalRouteHash) {
      replaceLocationHashPreservingState(canonicalRouteHash)
    }
  }, [
    canonicalRouteHash,
    bootHydratingDm,
    pendingInviteCode,
    initialPendingAgora,
    pendingNotifAction,
  ])

  const { theme, accentColor } = engine.settings
  useLayoutEffect(() => {
    const root = document.documentElement
    const { fill, foreground, accent } = accentPalette(theme, accentColor)
    root.dataset.theme = theme
    root.style.setProperty('--accent', accent)
    root.style.setProperty('--accent-fill', fill)
    root.style.setProperty('--on-accent-fill', foreground)
    document.querySelector('meta[name="theme-color"]')?.setAttribute('content', THEME_META_COLORS[theme])
    document.querySelector('meta[name="color-scheme"]')?.setAttribute('content', theme === 'daylight' ? 'light' : 'dark')
  }, [theme, accentColor])

  // Sync audio synthesizer enabled state
  useEffect(() => {
    bitchatAudio.setEnabled(engine.settings.soundEnabled)
  }, [engine.settings.soundEnabled])

  // Sync dynamic document title with active workspace, channel, DM, or Server channel
  useEffect(() => {
    const totalUnread = engine.totalDmUnread + engine.servers.totalServerUnread
    const unreadPrefix = totalUnread > 0 ? `(${totalUnread}) ` : ''
    if (workspace === 'agora') {
      const agoraPrefix =
        engine.agora.unreadNotificationCount > 0
          ? `(${engine.agora.unreadNotificationCount}) `
          : unreadPrefix
      document.title = `${agoraPrefix}Agora — Agnostr`
    } else if (workspace === 'mail') {
      const mailPrefix = engine.amail.unreadInboxCount > 0 ? `(${engine.amail.unreadInboxCount}) ` : unreadPrefix
      document.title = `${mailPrefix}Agmail · Agnostr`
    } else if (workspace === 'wallet') {
      document.title = `${unreadPrefix}Agwallet · Agnostr`
    } else if (workspace === 'aggregate') {
      const activeHost = engine.aggregate.activeSession?.hostName
      document.title = activeHost
        ? `${unreadPrefix}${activeHost} · Aggregate · Agnostr`
        : `${unreadPrefix}Aggregate · Agnostr`
    } else if (isBitchatGlobe) {
      document.title = `${unreadPrefix}Globe · Agnostr`
    } else if (engine.activeView.type === 'dm' && engine.activeDmThread) {
      document.title = `${unreadPrefix}${engine.activeDmThread.peerDisplayHandle} · Agnostr`
    } else if (
      engine.activeView.type === 'server' &&
      engine.servers.activeServer &&
      engine.servers.activeChannel
    ) {
      document.title = `${unreadPrefix}#${engine.servers.activeChannel.name} · ${engine.servers.activeServer.name} · Agnostr`
    } else if (bitchatEnabled) {
      document.title = `${unreadPrefix}${formatBitchatChannelLabel(engine.activeGeohash)} · Agnostr`
    } else {
      document.title = `${unreadPrefix}Agnostr`
    }
  }, [
    workspace,
    isBitchatGlobe,
    bitchatEnabled,
    engine.agora.unreadNotificationCount,
    engine.amail.unreadInboxCount,
    engine.aggregate.activeSession?.hostName,
    engine.activeView,
    engine.activeGeohash,
    engine.activeDmThread,
    engine.servers.activeServer,
    engine.servers.activeChannel,
    engine.totalDmUnread,
    engine.servers.totalServerUnread,
  ])

  // Subtle audio cue when fresh live geohash messages arrive while actively viewing that Bitchat room
  const lastMsgIdRef = useRef<string | null>(null)
  const lastChannelRef = useRef<string>(engine.activeGeohash)
  useEffect(() => {
    const list = engine.messages
    if (lastChannelRef.current !== engine.activeGeohash) {
      lastChannelRef.current = engine.activeGeohash
      lastMsgIdRef.current = list.length ? list[list.length - 1].id : null
      return
    }
    if (!list.length) return
    const newest = list[list.length - 1]
    if (newest.id === lastMsgIdRef.current) return
    lastMsgIdRef.current = newest.id

    const isViewingBitchatRoom =
      bitchatEnabled &&
      workspace === 'chat' &&
      !isBitchatGlobe &&
      engine.activeView.type === 'channel' &&
      engine.activeView.geohash === engine.activeGeohash
    if (!isViewingBitchatRoom) return

    const geoMode = engine.notifications.settings.geoMessages
    if (geoMode === 'off') return

    const nowSec = Math.floor(Date.now() / 1000)
    if (!newest.isOwn && !newest.isSystem && nowSec - newest.createdAt <= 30) {
      const mentionsUs = doesContentMentionUser(
        newest.content,
        newest.mentions,
        engine.identity.nickname,
        engine.identity.activePubkey
      )
      const myActivePk = engine.identity.activePubkey.trim().toLowerCase()
      const myMasterPk = engine.identity.masterPubkey.trim().toLowerCase()
      let repliedToMe = false
      if (newest.replyTo) {
        const replyId = newest.replyTo.id?.trim()
        const parent = replyId ? list.find((m) => m.id === replyId) : undefined
        if (parent) {
          const parentPk = parent.pubkey.trim().toLowerCase()
          repliedToMe = Boolean(
            parent.isOwn ||
              (myActivePk && parentPk === myActivePk) ||
              (myMasterPk && parentPk === myMasterPk)
          )
        } else if (newest.replyTo.pubkey) {
          const replyPk = newest.replyTo.pubkey.trim().toLowerCase()
          repliedToMe = Boolean(
            (myActivePk && replyPk === myActivePk) ||
              (myMasterPk && replyPk === myMasterPk)
          )
        }
      }
      const isDirectPing = mentionsUs || repliedToMe
      if (geoMode === 'all' || (geoMode === 'mentions' && isDirectPing)) {
        bitchatAudio.play(isDirectPing ? 'mention' : 'receive')
      }
    }
  }, [
    bitchatEnabled,
    workspace,
    isBitchatGlobe,
    engine.activeView,
    engine.messages,
    engine.activeGeohash,
    engine.identity.nickname,
    engine.identity.activePubkey,
    engine.identity.masterPubkey,
    engine.notifications.settings.geoMessages,
  ])

  // Subtle audio cue when fresh live Server messages arrive
  const activeServerStreamKey =
    isServer && activeServer && activeChannel ? `${activeServer.id}:${activeChannel.id}` : ''
  const lastSrvMsgIdRef = useRef<string | null>(null)
  const lastSrvKeyRef = useRef<string>(activeServerStreamKey)
  useEffect(() => {
    const list = engine.servers.messages
    if (lastSrvKeyRef.current !== activeServerStreamKey) {
      lastSrvKeyRef.current = activeServerStreamKey
      lastSrvMsgIdRef.current = list.length ? list[list.length - 1].id : null
      return
    }
    if (!activeServerStreamKey || !list.length) return
    const newest = list[list.length - 1]
    if (newest.id === lastSrvMsgIdRef.current) return
    lastSrvMsgIdRef.current = newest.id

    const nowSec = Math.floor(Date.now() / 1000)
    if (!newest.isOwn && !newest.isSystem && nowSec - newest.createdAt <= 30) {
      const mentionsUs = doesContentMentionUser(
        newest.content,
        newest.mentions,
        engine.identity.nickname,
        engine.identity.masterPubkey
      )
      bitchatAudio.play(mentionsUs ? 'mention' : 'receive')
    }
  }, [
    engine.servers.messages,
    activeServerStreamKey,
    engine.identity.nickname,
    engine.identity.masterPubkey,
  ])

  // Audio cue on incoming unread DM
  const prevDmUnreadRef = useRef(engine.totalDmUnread)
  useEffect(() => {
    if (engine.totalDmUnread > prevDmUnreadRef.current) {
      bitchatAudio.play('dm')
    }
    prevDmUnreadRef.current = engine.totalDmUnread
  }, [engine.totalDmUnread])

  // Detect identity panic wipe / profile switch (masterPubkey changes) for subtle flash & modal teardown
  const prevMasterPkRef = useRef(engine.identity.masterPubkey)
  useEffect(() => {
    if (
      prevMasterPkRef.current &&
      engine.identity.masterPubkey &&
      prevMasterPkRef.current !== engine.identity.masterPubkey
    ) {
      lastDmPeerPubkeyRef.current = readLastDmPeer(engine.identity.masterPubkey)
      lastBitchatChannelRef.current = ''
      setWorkspace('chat')
      setListTab('dms')
      setBitchatView('globe')
      setAgoraInitialCompose(false)
      setSelectedServerId(null)
      setServerSettingsState({ serverId: null, tab: 'overview' })
      setSettingsState({ open: false, tab: undefined })
      setMobileUserListOpen(false)
      setRoomInfoOpen(false)
      setRadarExpanded(false)
      setInstallModalOpen(false)
      setCallExpanded(false)
      setGameSetupOpen(false)
      setLightboxImage(null)
      setQrShareTarget(null)
      setQrScannerOpen(false)
      setWalletIntent(undefined)
      setZapTarget(null)
      setAmailState({ section: 'inbox', composeTo: null })
      setPendingDeleteDm(null)
      setNoteEditorPeer(null)
      setPanicFlash(true)
      const t = window.setTimeout(() => setPanicFlash(false), 700)
      prevMasterPkRef.current = engine.identity.masterPubkey
      return () => window.clearTimeout(t)
    }
    prevMasterPkRef.current = engine.identity.masterPubkey
  }, [engine.identity.masterPubkey])

  // Compute in-stream search matches across Geohash, DM, and Server streams
  const searchMatchIds = useMemo(() => {
    const q = searchQuery.trim().toLowerCase()
    if (!q) return []
    if (engine.activeView.type === 'dm' && engine.activeDmThread) {
      return engine.activeDmThread.messages
        .filter(
          (m) =>
            m.content.toLowerCase().includes(q) ||
            Boolean(m.torrentAttachment?.fileName.toLowerCase().includes(q) ||
              m.torrentAttachment?.files?.some((file) => file.fileName.toLowerCase().includes(q)))
        )
        .map((m) => m.id)
    }
    if (engine.activeView.type === 'server') {
      return engine.servers.messages
        .filter(
          (m) =>
            m.content.toLowerCase().includes(q) ||
            m.nickname.toLowerCase().includes(q) ||
            m.displayHandle.toLowerCase().includes(q) ||
            Boolean(m.torrentAttachment?.fileName.toLowerCase().includes(q) ||
              m.torrentAttachment?.files?.some((file) => file.fileName.toLowerCase().includes(q)))
        )
        .map((m) => m.id)
    }
    return engine.messages
      .filter(
        (m) =>
          m.content.toLowerCase().includes(q) ||
          m.nickname.toLowerCase().includes(q) ||
          m.displayHandle.toLowerCase().includes(q) ||
          Boolean(m.torrentAttachment?.fileName.toLowerCase().includes(q) ||
              m.torrentAttachment?.files?.some((file) => file.fileName.toLowerCase().includes(q)))
      )
      .map((m) => m.id)
  }, [searchQuery, engine.activeView, engine.activeDmThread, engine.servers.messages, engine.messages])

  useEffect(() => {
    setSearchMatchIdx(searchMatchIds.length > 0 ? searchMatchIds.length - 1 : 0)
  }, [
    searchQuery,
    engine.activeGeohash,
    engine.activeView.type,
    activeServerStreamKey,
    searchMatchIds.length,
  ])

  const activeSearchMessageId =
    searchOpen && searchMatchIds.length > 0
      ? searchMatchIds[Math.min(searchMatchIdx, searchMatchIds.length - 1)]
      : null

  const activeEditScopeKey =
    workspace !== 'chat'
      ? `ws:${workspace}`
      : isBitchatGlobe || isBitchatMesh || isEmptyChatStage
        ? `stage:${listTab}:${bitchatView}`
        : engine.activeView.type === 'server'
          ? `srv:${engine.activeView.serverId}:${engine.activeView.channelId}`
          : engine.activeView.type === 'dm'
            ? `dm:${engine.activeView.peerPubkey}`
            : `ch:${engine.activeGeohash}`

  useEffect(() => {
    setEditTarget(null)
  }, [activeEditScopeKey])

  const editableMessageIds = useMemo(() => {
    if (
      workspace !== 'chat' ||
      !isServer ||
      !activeServer ||
      !activeChannel ||
      activeServer.protocolVersion !== 2 ||
      !activeServer.v2State
    ) {
      return [] as string[]
    }
    const ids: string[] = []
    for (const sm of engine.servers.messages) {
      if (isStuckMediaPlaceholder(sm)) continue
      if (sm.serverId !== activeServer.id || sm.channelId !== activeChannel.id) continue
      if (sm.isSystem || sm.isBlockedPlaceholder || isUnconfirmed(sm)) continue
      if (!engine.servers.canEditMessage(sm)) continue
      ids.push(sm.id)
    }
    return ids
  }, [workspace, isServer, activeServer, activeChannel, engine.servers])

  const editingMessageId =
    editTarget &&
    editTarget.scopeKey === activeEditScopeKey &&
    editableMessageIds.includes(editTarget.messageId)
      ? editTarget.messageId
      : null

  const handleSetEditingMessageId = useCallback(
    (messageId: string | null) => {
      if (!messageId) {
        setEditTarget(null)
        return
      }
      setEditTarget({ scopeKey: activeEditScopeKey, messageId })
    },
    [activeEditScopeKey]
  )

  const handleFinishEdit = useCallback(() => {
    setEditTarget(null)
    setComposerFocusToken((t) => t + 1)
  }, [])

  const handleStepEditMessage = useCallback(
    (currentMessageId: string, direction: 'prev' | 'next') => {
      if (editableMessageIds.length === 0) {
        setEditTarget(null)
        setComposerFocusToken((t) => t + 1)
        return
      }
      const idx = editableMessageIds.indexOf(currentMessageId)
      if (idx === -1) {
        if (direction === 'prev') {
          const latestId = editableMessageIds[editableMessageIds.length - 1]
          setEditTarget({ scopeKey: activeEditScopeKey, messageId: latestId })
        } else {
          setEditTarget(null)
          setComposerFocusToken((t) => t + 1)
        }
        return
      }
      if (direction === 'prev') {
        if (idx > 0) {
          setEditTarget({ scopeKey: activeEditScopeKey, messageId: editableMessageIds[idx - 1] })
        }
        return
      }
      if (idx < editableMessageIds.length - 1) {
        setEditTarget({ scopeKey: activeEditScopeKey, messageId: editableMessageIds[idx + 1] })
      } else {
        setEditTarget(null)
        setComposerFocusToken((t) => t + 1)
      }
    },
    [activeEditScopeKey, editableMessageIds]
  )

  const handleEditPreviousFromComposer = useCallback(() => {
    if (editingMessageId) {
      handleStepEditMessage(editingMessageId, 'prev')
      return
    }
    if (editableMessageIds.length === 0) return
    const latestId = editableMessageIds[editableMessageIds.length - 1]
    setEditTarget({ scopeKey: activeEditScopeKey, messageId: latestId })
  }, [activeEditScopeKey, editableMessageIds, editingMessageId, handleStepEditMessage])

  const closeServerHub = useCallback(() => {
    setServerHubState((prev) => ({ ...prev, open: false }))
    if (engine.servers.pendingInvite) {
      engine.servers.clearPendingInvite()
    }
  }, [engine.servers])

  const aggregateRemoteKeyboardActive =
    workspace === 'aggregate' &&
    engine.aggregate.activeSession?.phase === 'connected' &&
    !engine.aggregate.activeSession.viewOnly

  // Global keyboard shortcuts
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (aggregateRemoteKeyboardActive) return
      const mod = e.metaKey || e.ctrlKey
      if (mod && e.key.toLowerCase() === 'k') {
        e.preventDefault()
        setCmdkOpen((v) => !v)
        return
      }
      if (mod && e.key.toLowerCase() === 'f') {
        e.preventDefault()
        setSearchOpen((v) => !v)
        return
      }
      if (mod && e.key.toLowerCase() === 'b') {
        if (isBitchatWorkspace) return
        e.preventDefault()
        setSidebarCollapsed((v) => !v)
        return
      }
      if (mod && e.key.toLowerCase() === 'i') {
        e.preventDefault()
        setRoomInfoOpen((v) => {
          if (!v) {
            setMobileUserListOpen(false)
            setMobileScreen('chat')
          }
          return !v
        })
        return
      }
      if (mod && e.key === ',') {
        e.preventDefault()
        setRadarExpanded(false)
        setSettingsState((prev) => ({ open: !prev.open, tab: undefined }))
        return
      }
      if (e.key === 'Escape') {
        if (engine.pendingTrustRequest) {
          e.stopImmediatePropagation()
          engine.cancelPendingTrust()
        } else if (pendingDeleteDm) {
          e.stopImmediatePropagation()
          setPendingDeleteDm(null)
        } else if (noteEditorPeer) {
          e.stopImmediatePropagation()
          setNoteEditorPeer(null)
        } else if (qrScannerOpen) {
          e.stopImmediatePropagation()
          setQrScannerOpen(false)
        } else if (zapTarget) {
          e.stopImmediatePropagation()
          setZapTarget(null)
        } else if (qrShareTarget) {
          e.stopImmediatePropagation()
          setQrShareTarget(null)
        } else if (cmdkOpen) {
          e.stopImmediatePropagation()
          setCmdkOpen(false)
        } else if (lightboxImage) {
          e.stopImmediatePropagation()
          setLightboxImage(null)
        } else if (settingsState.open) {
          setSettingsState((prev) => ({ ...prev, open: false }))
        } else if (serverSettingsState.serverId) {
          setServerSettingsState({ serverId: null, tab: 'overview' })
        } else if (serverHubState.open) {
          closeServerHub()
        } else if (radarExpanded) {
          setRadarExpanded(false)
        } else if (installModalOpen) {
          setInstallModalOpen(false)
        } else if (callExpanded) {
          setCallExpanded(false)
        } else if (gameSetupOpen) {
          setGameSetupOpen(false)
        } else if (inspectedPeer) {
          setInspectedPeer(null)
        } else if (mobileUserListOpen) {
          setMobileUserListOpen(false)
        } else if (roomInfoOpen) {
          setRoomInfoOpen(false)
        } else if (searchOpen) {
          setSearchOpen(false)
          setSearchQuery('')
        } else if (editingMessageId) {
          handleFinishEdit()
        }
      }
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [
    aggregateRemoteKeyboardActive,
    engine,
    isBitchatWorkspace,
    pendingDeleteDm,
    noteEditorPeer,
    qrScannerOpen,
    zapTarget,
    qrShareTarget,
    cmdkOpen,
    lightboxImage,
    settingsState.open,
    serverSettingsState.serverId,
    serverHubState.open,
    closeServerHub,
    radarExpanded,
    installModalOpen,
    callExpanded,
    gameSetupOpen,
    inspectedPeer,
    mobileUserListOpen,
    roomInfoOpen,
    searchOpen,
    editingMessageId,
    handleFinishEdit,
  ])

  const playSound = useCallback((cue: SoundCue) => {
    bitchatAudio.play(cue)
  }, [])

  const closeAgora = useCallback(() => {
    setAgoraInitialCompose(false)
    setWorkspace('chat')
  }, [])

  const closeAmail = useCallback(() => {
    setAmailState({ section: 'inbox', composeTo: null })
    setWorkspace('chat')
  }, [])

  const closeWallet = useCallback(() => {
    setWalletIntent(undefined)
    setWorkspace('chat')
  }, [])

  const closeAggregate = useCallback(() => {
    setWorkspace('chat')
  }, [])

  const handleOpenCommandPalette = useCallback(() => {
    setCmdkOpen(true)
  }, [])

  const handleSelectAgora = useCallback((opts?: { compose?: boolean }) => {
    setRadarExpanded(false)
    setSettingsState((prev) => (prev.open ? { ...prev, open: false } : prev))
    setMobileUserListOpen(false)
    setRoomInfoOpen(false)
    setZapTarget(null)
    setInspectedPeer(null)
    setWalletIntent(undefined)
    setAmailState({ section: 'inbox', composeTo: null })
    setWorkspace('agora')
    if (opts?.compose) {
      setAgoraInitialCompose(true)
    }
  }, [])

  const handleBackToBitchatGlobe = useCallback(() => {
    setBitchatView('globe')
    setMobileScreen('chat')
    setMobileUserListOpen(false)
    setRoomInfoOpen(false)
    setSearchOpen(false)
    setSearchQuery('')
    bitchatAudio.play('click')
  }, [])

  const handleOpenMesh = useCallback(() => {
    if (!bitchatEnabled) return
    setBitchatView('mesh')
    setMobileScreen('chat')
    setRadarExpanded(false)
    setMobileUserListOpen(false)
    setRoomInfoOpen(false)
    setSearchOpen(false)
    setSearchQuery('')
  }, [bitchatEnabled])

  const handleSelectBitchat = useCallback(() => {
    const isAlreadyInBitchatTab =
      workspace === 'chat' && listTab === 'bitchat' && !settingsState.open
    setRadarExpanded(false)
    setSettingsState((prev) => (prev.open ? { ...prev, open: false } : prev))
    setMobileUserListOpen(false)
    setRoomInfoOpen(false)
    setSearchOpen(false)
    setSearchQuery('')
    setZapTarget(null)
    setInspectedPeer(null)
    setWalletIntent(undefined)
    setAmailState({ section: 'inbox', composeTo: null })
    setWorkspace('chat')
    setListTab('bitchat')
    setMobileScreen('chat')

    if (!bitchatEnabled) {
      setBitchatView('globe')
      return
    }

    if (isAlreadyInBitchatTab) {
      if (bitchatView !== 'globe') {
        setBitchatView('globe')
      }
      return
    }

    // Returning to Globe tab preserves an active Bitchat room if the user already tuned into one;
    // otherwise lands directly on the interactive 3D Globe.
    if (bitchatView === 'room') {
      const targetChannel = lastBitchatChannelRef.current || engine.activeGeohash
      if (
        engine.activeView.type !== 'channel' ||
        engine.activeView.geohash.toLowerCase() !== targetChannel.toLowerCase()
      ) {
        engine.tuneBitchatChannel(targetChannel)
      }
    }
  }, [bitchatEnabled, workspace, listTab, settingsState.open, bitchatView, engine])

  const handleSelectPeople = useCallback(() => {
    setRadarExpanded(false)
    setSettingsState((prev) => (prev.open ? { ...prev, open: false } : prev))
    setMobileUserListOpen(false)
    setRoomInfoOpen(false)
    setSearchOpen(false)
    setSearchQuery('')
    setZapTarget(null)
    setInspectedPeer(null)
    setWalletIntent(undefined)
    setAmailState({ section: 'inbox', composeTo: null })
    setWorkspace('chat')
    setListTab('dms')
    setSidebarCollapsed(false)

    const threads = engine.dmThreads
    const currentDmPk =
      engine.activeView.type === 'dm' ? engine.activeView.peerPubkey.toLowerCase() : null
    let target = currentDmPk
      ? threads.find((t) => t.peerPubkey.toLowerCase() === currentDmPk)
      : undefined
    if (!target && lastDmPeerPubkeyRef.current) {
      const lastPk = lastDmPeerPubkeyRef.current.toLowerCase()
      target = threads.find((t) => t.peerPubkey.toLowerCase() === lastPk)
    }
    if (!target && threads.length > 0) {
      target = threads.reduce((best, cur) =>
        (cur.lastMessageAt ?? 0) > (best.lastMessageAt ?? 0) ? cur : best
      )
    }

    if (target) {
      const targetPk = target.peerPubkey.toLowerCase()
      lastDmPeerPubkeyRef.current = targetPk
      writeLastDmPeer(engine.identity.masterPubkey, targetPk)
      if (
        engine.activeView.type !== 'dm' ||
        engine.activeView.peerPubkey.toLowerCase() !== targetPk ||
        target.unreadCount > 0
      ) {
        engine.openDmThread(target.peerPubkey, target.peerNickname)
      }
      setMobileScreen('chat')
    } else if (isMobileViewport) {
      setMobileScreen('list')
    }
  }, [engine, isMobileViewport])

  const handleSelectGroups = useCallback(() => {
    setRadarExpanded(false)
    setSettingsState((prev) => (prev.open ? { ...prev, open: false } : prev))
    setMobileUserListOpen(false)
    setRoomInfoOpen(false)
    setZapTarget(null)
    setInspectedPeer(null)
    setWalletIntent(undefined)
    setAmailState({ section: 'inbox', composeTo: null })
    setWorkspace('chat')
    setListTab('servers')
    setSidebarCollapsed(false)
    const joined = engine.servers.joinedServers
    if (joined.length > 0) {
      const preferredId =
        (selectedServerId && joined.some((s) => s.id === selectedServerId)
          ? selectedServerId
          : null) ??
        engine.servers.activeServer?.id ??
        joined[0]?.id ??
        null
      if (preferredId) {
        setSelectedServerId(preferredId)
        if (engine.activeView.type !== 'server' || engine.activeView.serverId !== preferredId) {
          engine.servers.selectServer(preferredId)
        }
      }
    }
    if (isMobileViewport) {
      setMobileScreen('list')
    }
  }, [engine.servers, engine.activeView, selectedServerId, isMobileViewport])

  const handleSelectWorkspace = useCallback((next: ActiveWorkspace) => {
    setRadarExpanded(false)
    setSettingsState((prev) => (prev.open ? { ...prev, open: false } : prev))
    setMobileUserListOpen(false)
    setRoomInfoOpen(false)
    setZapTarget(null)
    setInspectedPeer(null)
    if (next === 'agora') {
      setWalletIntent(undefined)
      setAmailState({ section: 'inbox', composeTo: null })
    } else if (next === 'mail') {
      setWalletIntent(undefined)
      setAmailState((prev) => ({ section: prev.section || 'inbox', composeTo: null }))
    } else if (next === 'wallet') {
      setWalletIntent(undefined)
    } else if (next === 'aggregate') {
      setWalletIntent(undefined)
      setAmailState({ section: 'inbox', composeTo: null })
    }
    setWorkspace(next)
  }, [])

  const handleSelectChatTab = useCallback(
    (tab: ListTab) => {
      if (tab === 'bitchat') {
        handleSelectBitchat()
        return
      }
      if (tab === 'dms') {
        handleSelectPeople()
        return
      }
      if (tab === 'servers') {
        handleSelectGroups()
        return
      }
      setRadarExpanded(false)
      setSettingsState((prev) => (prev.open ? { ...prev, open: false } : prev))
      setMobileUserListOpen(false)
      setRoomInfoOpen(false)
      setZapTarget(null)
      setInspectedPeer(null)
      setWorkspace('chat')
      setListTab(tab)
      setSidebarCollapsed(false)
    },
    [handleSelectBitchat, handleSelectPeople, handleSelectGroups]
  )

  const handleSelectServer = useCallback(
    (serverId: string) => {
      engine.servers.selectServer(serverId)
      bitchatAudio.play('tune')
      setRadarExpanded(false)
      setSettingsState((prev) => (prev.open ? { ...prev, open: false } : prev))
      setMobileUserListOpen(false)
      setRoomInfoOpen(false)
      setZapTarget(null)
      setInspectedPeer(null)
      setAmailState({ section: 'inbox', composeTo: null })
      setWalletIntent(undefined)
      setSelectedServerId(serverId)
      setListTab('servers')
      setWorkspace('chat')
      setSidebarCollapsed(false)
      setMobileScreen('chat')
    },
    [engine.servers]
  )

  const handleOpenAmail = useCallback((section: AmailInitialSection = 'inbox') => {
    setRadarExpanded(false)
    setSettingsState((prev) => (prev.open ? { ...prev, open: false } : prev))
    setMobileUserListOpen(false)
    setRoomInfoOpen(false)
    setWalletIntent(undefined)
    setZapTarget(null)
    setInspectedPeer(null)
    setAmailState({ section, composeTo: null })
    setWorkspace('mail')
  }, [])

  const handleOpenAmailCompose = useCallback((pubkey: string, nickname?: string) => {
    setRadarExpanded(false)
    setSettingsState((prev) => (prev.open ? { ...prev, open: false } : prev))
    setMobileUserListOpen(false)
    setRoomInfoOpen(false)
    setWalletIntent(undefined)
    setZapTarget(null)
    setInspectedPeer(null)
    setAmailState({ section: 'compose', composeTo: { pubkey, nickname } })
    setWorkspace('mail')
  }, [])

  const handleOpenSettings = useCallback((tab?: SettingsTab) => {
    setRadarExpanded(false)
    setMobileUserListOpen(false)
    setRoomInfoOpen(false)
    setSettingsState({ open: true, tab })
  }, [])

  const handleOpenNotificationOptions = useCallback(() => {
    setRadarExpanded(false)
    setMobileUserListOpen(false)
    setRoomInfoOpen(false)
    setSettingsState({ open: true, tab: 'notifications', notificationsOnly: true })
  }, [])
  const offerNotificationOptions = shouldOfferNotificationOptions(engine.notifications)

  const handleOpenRoomInfo = useCallback(() => {
    setMobileUserListOpen(false)
    setMobileScreen('chat')
    setRoomInfoOpen(true)
  }, [])

  const userListCollapsed = isDm ? dmListCollapsed : roomListCollapsed
  const handleToggleUserList = useCallback(() => {
    bitchatAudio.play('click')
    if (isMobileViewport) {
      setMobileUserListOpen((open) => {
        if (!open) {
          setMobileScreen('chat')
          setRoomInfoOpen(false)
        }
        return !open
      })
    } else {
      const toggle = isDm ? setDmListCollapsed : setRoomListCollapsed
      toggle((v) => !v)
    }
  }, [isMobileViewport, isDm])

  const handleLeftDrawerOpenChange = useCallback((open: boolean) => {
    if (open) {
      setMobileUserListOpen(false)
      setRoomInfoOpen(false)
      setMobileScreen('list')
    } else {
      setMobileScreen('chat')
    }
  }, [])

  const handleRightDrawerOpenChange = useCallback((open: boolean) => {
    if (open) {
      setMobileScreen('chat')
      setRoomInfoOpen(false)
      setMobileUserListOpen(true)
    } else {
      setMobileUserListOpen(false)
    }
  }, [])

  const swipeDisabled =
    !isMobileViewport ||
    workspace !== 'chat' ||
    Boolean(engine.pendingTrustRequest) ||
    Boolean(pendingDeleteDm) ||
    Boolean(noteEditorPeer) ||
    Boolean(zapTarget) ||
    settingsState.open ||
    radarExpanded ||
    serverHubState.open ||
    Boolean(serverSettingsState.serverId) ||
    Boolean(inspectedPeer) ||
    Boolean(lightboxImage) ||
    Boolean(qrShareTarget) ||
    qrScannerOpen ||
    cmdkOpen ||
    installModalOpen ||
    Boolean(engine.calls.incomingCall) ||
    Boolean(activeCall && callExpanded)

  const {
    bindRef: shellBodyRef,
    isSwipingLeft,
    isSwipingRight,
  } = useMobileSwipeDrawers({
    leftOpen: !isBitchatGlobe && mobileScreen === 'list',
    rightOpen: !isEmptyChatStage && mobileUserListOpen,
    disabled: swipeDisabled || roomInfoOpen || isBitchatGlobe,
    leftDisabled: isBitchatGlobe,
    onLeftOpenChange: handleLeftDrawerOpenChange,
    onRightOpenChange: handleRightDrawerOpenChange,
  })

  const handleMobileBack = useCallback(() => {
    if (isBitchatWorkspace) {
      handleBackToBitchatGlobe()
      return
    }
    if (engine.activeView.type === 'dm') setListTab('dms')
    else if (engine.activeView.type === 'server') setListTab('servers')
    else setListTab(bitchatEnabled ? 'bitchat' : 'dms')
    setMobileUserListOpen(false)
    setRoomInfoOpen(false)
    setMobileScreen('list')
  }, [bitchatEnabled, engine.activeView.type, handleBackToBitchatGlobe, isBitchatWorkspace])

  const handleMobileSelectTab = useCallback(
    (tab: ListTab) => {
      bitchatAudio.play('click')
      if (tab === 'bitchat') {
        handleSelectBitchat()
        return
      }
      if (tab === 'dms') {
        if (workspace === 'chat' && listTab === 'dms' && !settingsState.open) {
          // Reselecting People reveals the contact list without reopening the current DM.
          handleLeftDrawerOpenChange(true)
          return
        }
        handleSelectPeople()
        return
      }
      setWorkspace('chat')
      setAmailState({ section: 'inbox', composeTo: null })
      setWalletIntent(undefined)
      setRadarExpanded(false)
      setSettingsState((prev) => (prev.open ? { ...prev, open: false } : prev))
      setMobileUserListOpen(false)
      setRoomInfoOpen(false)
      setListTab(tab)
      setMobileScreen('list')
    },
    [handleLeftDrawerOpenChange, handleSelectBitchat, handleSelectPeople, listTab, settingsState.open, workspace]
  )

  const { pushToast } = engine

  const handleBackNavigation = useCallback((): boolean => {
    if (engine.pendingTrustRequest) {
      engine.cancelPendingTrust()
      return true
    }
    if (pendingDeleteDm) {
      setPendingDeleteDm(null)
      return true
    }
    if (noteEditorPeer) {
      setNoteEditorPeer(null)
      return true
    }
    if (qrScannerOpen) {
      setQrScannerOpen(false)
      return true
    }
    if (zapTarget) {
      setZapTarget(null)
      return true
    }
    if (qrShareTarget) {
      setQrShareTarget(null)
      return true
    }
    if (lightboxImage) {
      setLightboxImage(null)
      return true
    }
    if (cmdkOpen) {
      setCmdkOpen(false)
      return true
    }
    if (inspectedPeer) {
      setInspectedPeer(null)
      return true
    }
    if (serverSettingsState.serverId) {
      setServerSettingsState({ serverId: null, tab: 'overview' })
      return true
    }
    if (serverHubState.open) {
      closeServerHub()
      return true
    }
    if (gameSetupOpen) {
      setGameSetupOpen(false)
      return true
    }
    if (installModalOpen) {
      setInstallModalOpen(false)
      return true
    }
    if (radarExpanded) {
      setRadarExpanded(false)
      return true
    }
    if (settingsState.open) {
      setSettingsState((prev) => ({ ...prev, open: false }))
      return true
    }
    if (workspace === 'agora') {
      closeAgora()
      return true
    }
    if (workspace === 'wallet') {
      closeWallet()
      return true
    }
    if (workspace === 'mail') {
      closeAmail()
      return true
    }
    if (workspace === 'aggregate') {
      closeAggregate()
      return true
    }
    if (activeCall && callExpanded) {
      setCallExpanded(false)
      return true
    }
    if (mobileUserListOpen) {
      setMobileUserListOpen(false)
      return true
    }
    if (roomInfoOpen) {
      setRoomInfoOpen(false)
      return true
    }
    if (searchOpen) {
      setSearchOpen(false)
      setSearchQuery('')
      return true
    }
    if ((isBitchatRoom || isBitchatMesh) && isMobileViewport && mobileScreen === 'list') {
      setMobileScreen('chat')
      return true
    }
    if (isBitchatRoom || isBitchatMesh) {
      handleBackToBitchatGlobe()
      return true
    }
    if (isMobileViewport && mobileScreen === 'chat' && !isBitchatWorkspace) {
      handleMobileBack()
      return true
    }
    return false
  }, [
    engine,
    isBitchatWorkspace,
    isBitchatRoom,
    isBitchatMesh,
    handleBackToBitchatGlobe,
    pendingDeleteDm,
    noteEditorPeer,
    qrScannerOpen,
    zapTarget,
    qrShareTarget,
    lightboxImage,
    cmdkOpen,
    inspectedPeer,
    serverSettingsState.serverId,
    serverHubState.open,
    closeServerHub,
    gameSetupOpen,
    installModalOpen,
    radarExpanded,
    settingsState.open,
    workspace,
    closeAgora,
    closeWallet,
    closeAmail,
    closeAggregate,
    activeCall,
    callExpanded,
    mobileUserListOpen,
    roomInfoOpen,
    searchOpen,
    isMobileViewport,
    mobileScreen,
    handleMobileBack,
  ])

  const handleBackExitHint = useCallback(() => {
    pushToast('info', 'Press back again to exit')
  }, [pushToast])

  const { rearmGuard } = useBackNavigation({
    onBack: handleBackNavigation,
    onExitHint: handleBackExitHint,
  })

  useBackHandler(Boolean(pendingDeleteDm), () => setPendingDeleteDm(null))
  useBackHandler(Boolean(noteEditorPeer), () => setNoteEditorPeer(null))

  useEffect(() => {
    if (!noteEditorPeer) return
    engine.ensureProfilePictures([noteEditorPeer.pubkey])
    const raf = window.requestAnimationFrame(() => {
      const el = noteTextareaRef.current
      if (el) {
        el.focus()
        const end = el.value.length
        el.setSelectionRange(end, end)
      }
    })
    return () => window.cancelAnimationFrame(raf)
  }, [noteEditorPeer, engine])

  useEffect(() => {
    const pks: string[] = []
    if (engine.calls.incomingCall?.callerPubkey) {
      pks.push(engine.calls.incomingCall.callerPubkey)
    }
    if (engine.pendingTrustRequest?.pubkey) {
      pks.push(engine.pendingTrustRequest.pubkey)
    }
    if (pks.length > 0) {
      engine.ensureProfilePictures(pks)
    }
  }, [engine.calls.incomingCall?.callerPubkey, engine.pendingTrustRequest?.pubkey, engine])

  useEffect(() => {
    if (!pendingDeleteDm) return
    const raf = window.requestAnimationFrame(() => {
      deleteDmCancelBtnRef.current?.focus()
    })
    return () => window.cancelAnimationFrame(raf)
  }, [pendingDeleteDm])

  const hasActiveBackTarget =
    Boolean(engine.pendingTrustRequest) ||
    Boolean(pendingDeleteDm) ||
    Boolean(noteEditorPeer) ||
    qrScannerOpen ||
    Boolean(zapTarget) ||
    workspace !== 'chat' ||
    Boolean(qrShareTarget) ||
    Boolean(lightboxImage) ||
    cmdkOpen ||
    Boolean(inspectedPeer) ||
    Boolean(serverSettingsState.serverId) ||
    serverHubState.open ||
    gameSetupOpen ||
    installModalOpen ||
    radarExpanded ||
    settingsState.open ||
    Boolean(activeCall && callExpanded) ||
    mobileUserListOpen ||
    roomInfoOpen ||
    searchOpen ||
    ((isBitchatRoom || isBitchatMesh) && isMobileViewport && mobileScreen === 'list') ||
    (isBitchatWorkspace ? bitchatView !== 'globe' : isMobileViewport && mobileScreen === 'chat')

  useEffect(() => {
    if (hasActiveBackTarget) {
      rearmGuard()
    }
  }, [hasActiveBackTarget, rearmGuard])

  const mobileNavActiveTab: ListTab = isBitchatWorkspace
    ? 'bitchat'
    : workspace === 'chat' && listTab === 'dms'
      ? 'dms'
      : mobileScreen === 'chat'
        ? isDm
          ? 'dms'
          : isServer
            ? 'servers'
            : bitchatEnabled
              ? 'bitchat'
              : listTab
        : listTab

  const handleTuneChannel = useCallback(
    (channelInput: string): boolean => {
      if (!bitchatEnabled) return false
      const resolved = parseQuickTuneInput(channelInput, 'geo')
      const targetKey = resolved?.key ?? channelInput
      const ok = engine.tuneBitchatChannel(targetKey)
      if (ok) {
        setGlobeFocusKey(undefined)
        lastBitchatChannelRef.current = targetKey
        bitchatAudio.play('tune')
        setWorkspace('chat')
        setAmailState({ section: 'inbox', composeTo: null })
        setWalletIntent(undefined)
        setListTab('bitchat')
        setBitchatView('room')
        setMobileScreen('chat')
        setMobileUserListOpen(false)
        setRoomInfoOpen(false)
        setRadarExpanded(false)
      }
      return ok
    },
    [bitchatEnabled, engine]
  )

  const handleSelectServerChannel = useCallback(
    (serverId: string, channelId: string) => {
      engine.servers.selectChannel(serverId, channelId)
      bitchatAudio.play('tune')
      setWorkspace('chat')
      setSelectedServerId(serverId)
      setAmailState({ section: 'inbox', composeTo: null })
      setWalletIntent(undefined)
      setListTab('servers')
      setMobileScreen('chat')
      setMobileUserListOpen(false)
      setRoomInfoOpen(false)
    },
    [engine.servers]
  )

  const handleOpenServerHub = useCallback((initialTab: ServerHubTab = 'create') => {
    setServerHubState({ open: true, tab: initialTab })
  }, [])

  const handleOpenServerSettings = useCallback(
    (serverId: string, initialTab: ServerSettingsTab = 'overview') => {
      setServerSettingsState({ serverId, tab: initialTab })
      setMobileUserListOpen(false)
      setRoomInfoOpen(false)
    },
    []
  )

  const handleJoinedServer = useCallback(
    (server: ServerSummary) => {
      engine.servers.selectServer(server.id)
      closeServerHub()
      setWorkspace('chat')
      setSelectedServerId(server.id)
      setListTab('servers')
      setMobileScreen('chat')
    },
    [engine.servers, closeServerHub]
  )

  const handleOpenScanner = useCallback(() => {
    setQrScannerOpen(true)
  }, [])

  const handleOpenWallet = useCallback((intent?: WalletInitialIntent) => {
    setZapTarget(null)
    setInspectedPeer(null)
    setAmailState({ section: 'inbox', composeTo: null })
    setRadarExpanded(false)
    setSettingsState((prev) => (prev.open ? { ...prev, open: false } : prev))
    setMobileUserListOpen(false)
    setRoomInfoOpen(false)
    setWalletIntent(intent)
    setWorkspace('wallet')
  }, [])

  const handleOpenAggregate = useCallback(() => {
    setZapTarget(null)
    setInspectedPeer(null)
    setAmailState({ section: 'inbox', composeTo: null })
    setWalletIntent(undefined)
    setRadarExpanded(false)
    setSettingsState((prev) => (prev.open ? { ...prev, open: false } : prev))
    setMobileUserListOpen(false)
    setRoomInfoOpen(false)
    setWorkspace('aggregate')
  }, [])

  // Global Agnostr Suite keyboard shortcuts (Alt+1..Alt+7 when not typing in an input)
  useEffect(() => {
    const onSuiteShortcut = (e: KeyboardEvent) => {
      if (aggregateRemoteKeyboardActive) return
      if (!e.altKey || e.metaKey || e.ctrlKey || e.shiftKey) return
      const target = e.target as HTMLElement | null
      if (
        target &&
        (target.tagName === 'INPUT' ||
          target.tagName === 'TEXTAREA' ||
          target.tagName === 'SELECT' ||
          target.isContentEditable)
      ) {
        return
      }
      const digit = e.code.startsWith('Digit') ? e.code.slice(5) : e.key
      if (digit === '1') {
        e.preventDefault()
        bitchatAudio.play('click')
        handleSelectAgora()
      } else if (digit === '2') {
        e.preventDefault()
        bitchatAudio.play('click')
        handleSelectBitchat()
      } else if (digit === '3') {
        e.preventDefault()
        bitchatAudio.play('click')
        handleSelectPeople()
      } else if (digit === '4') {
        e.preventDefault()
        bitchatAudio.play('click')
        handleSelectGroups()
      } else if (digit === '5') {
        e.preventDefault()
        bitchatAudio.play('click')
        handleOpenAmail('inbox')
      } else if (digit === '6') {
        e.preventDefault()
        bitchatAudio.play('click')
        handleOpenWallet({ tab: 'overview' })
      } else if (digit === '7') {
        e.preventDefault()
        bitchatAudio.play('click')
        handleOpenAggregate()
      }
    }
    window.addEventListener('keydown', onSuiteShortcut)
    return () => window.removeEventListener('keydown', onSuiteShortcut)
  }, [
    aggregateRemoteKeyboardActive,
    handleSelectAgora,
    handleSelectBitchat,
    handleSelectPeople,
    handleSelectGroups,
    handleOpenAmail,
    handleOpenWallet,
    handleOpenAggregate,
  ])

  const handleOpenZap = useCallback((target: ZapTarget) => {
    setZapTarget(target)
  }, [])

  const handleClaimCashuToken = useCallback(
    (token: string) => {
      handleOpenWallet({ tab: 'receive', receiveMode: 'cashu', payload: token })
    },
    [handleOpenWallet]
  )

  const activeChatLabel = useMemo(() => {
    if (isDm && engine.activeDmThread) {
      return engine.activeDmThread.peerDisplayHandle
    }
    if (isServer && activeServer && activeChannel) {
      return `${activeServer.name} · #${activeChannel.name}`
    }
    return bitchatEnabled ? formatBitchatChannelLabel(engine.activeGeohash) : ''
  }, [bitchatEnabled, isDm, engine.activeDmThread, isServer, activeServer, activeChannel, engine.activeGeohash])

  const handleSendCashuToChat = useCallback(
    async (token: string, amountSats: number, memo?: string): Promise<boolean> => {
      const cleanToken = token.trim()
      if (!cleanToken) return false
      const body = memo?.trim()
        ? `⚡ ${amountSats.toLocaleString()} sats — ${memo.trim()}\n${cleanToken}`
        : cleanToken
      let ok = false
      if (isServer && activeServer && activeChannel) {
        ok = await engine.servers.sendMessage(body)
      } else if (isDm && engine.activeDmThread) {
        ok = await engine.sendDirectMessage(
          engine.activeDmThread.peerPubkey,
          body,
          engine.activeDmThread.protocol
        )
      } else if (bitchatEnabled) {
        ok = await engine.sendInput(body)
      }
      if (ok) {
        bitchatAudio.play(isDm || isServerE2ee ? 'dm' : 'send')
        setWalletIntent(undefined)
        setWorkspace('chat')
        setMobileScreen('chat')
      }
      return ok
    },
    [bitchatEnabled, isServer, activeServer, activeChannel, isDm, isServerE2ee, engine]
  )

  const openAgoraShareTarget = useCallback(
    (target: ParsedAgoraNoteShareTarget | ParsedAgoraProfileShareTarget) => {
      handleSelectAgora()
      setCmdkOpen(false)
      setQrScannerOpen(false)
      setQrShareTarget(null)
      setLightboxImage(null)
      engine.agora.activate()
      if (target.kind === 'agora-note') {
        engine.agora.closeProfile()
        void engine.agora.openThreadById(target.noteId, target.relays)
      } else {
        engine.agora.closeThread()
        engine.agora.openProfile(target.pubkey)
      }
      bitchatAudio.play('tune')
    },
    [engine.agora, handleSelectAgora]
  )

  // Register internal Agora link handler so trusted clicks & approved UntrustedLinkModal links
  // open directly inside the installed PWA instead of spawning an external browser tab.
  useEffect(() => {
    registerInternalAgoraLinkHandler(openAgoraShareTarget)
    return () => {
      registerInternalAgoraLinkHandler(null)
    }
  }, [openAgoraShareTarget])

  const handleResolvedShareTarget = useCallback(
    (target: ParsedShareTarget) => {
      setQrScannerOpen(false)
      if (target.kind === 'agora-note' || target.kind === 'agora-profile') {
        openAgoraShareTarget(target)
        return
      }
      if (target.kind === 'cashu') {
        handleOpenWallet({
          tab: 'receive',
          receiveMode: 'cashu',
          payload: target.token,
        })
        return
      }
      if (target.kind === 'lightning') {
        handleOpenWallet({
          tab: 'send',
          sendMode: 'lightning',
          payload: target.payload,
        })
        return
      }
      if (target.kind === 'dm') {
        const myMaster = engine.identity.masterPubkey.toLowerCase()
        const myActive = engine.identity.activePubkey.toLowerCase()
        if (
          target.pubkey.toLowerCase() === myMaster ||
          target.pubkey.toLowerCase() === myActive
        ) {
          engine.pushToast(
            'info',
            "That's your own DM link!",
            'Share this link or QR code with someone else to start an encrypted DM.'
          )
          return
        }
        if (workspace === 'mail') {
          void engine.amail.addContact(target.pubkey, target.nickname)
          setAmailState({
            section: 'compose',
            composeTo: { pubkey: target.pubkey, nickname: target.nickname },
          })
          bitchatAudio.play('tune')
          engine.pushToast(
            'success',
            `Ready to Agmail ${target.nickname || `${target.npub.slice(0, 12)}…`}`
          )
          return
        }
        setWorkspace('chat')
        setAmailState({ section: 'inbox', composeTo: null })
        setWalletIntent(undefined)
        setZapTarget(null)
        setRadarExpanded(false)
        setSettingsState((prev) => (prev.open ? { ...prev, open: false } : prev))
        setMobileUserListOpen(false)
        setRoomInfoOpen(false)
        setInspectedPeer(null)
        const targetPk = target.pubkey.trim().toLowerCase()
        if (targetPk) {
          lastDmPeerPubkeyRef.current = targetPk
          writeLastDmPeer(engine.identity.masterPubkey, targetPk)
        }
        engine.openDmThread(target.pubkey, target.nickname)
        bitchatAudio.play('tune')
        setListTab('dms')
        setMobileScreen('chat')
        engine.pushToast(
          'success',
          `Opened DM with ${target.nickname || `${target.npub.slice(0, 12)}…`}`
        )
        return
      }

      const parsed = engine.servers.parseInviteInput(target.inviteCode)
      if (!parsed) {
        engine.pushToast(
          'warning',
          'Invalid community invite',
          'Could not decode that community invite link or QR code.'
        )
        return
      }
      setWorkspace('chat')
      setAmailState({ section: 'inbox', composeTo: null })
      setWalletIntent(undefined)
      setZapTarget(null)
      setRadarExpanded(false)
      setSettingsState((prev) => (prev.open ? { ...prev, open: false } : prev))
      setMobileUserListOpen(false)
      setRoomInfoOpen(false)
      void engine.servers.joinFromInvite(parsed).then((joined) => {
        if (joined) {
          bitchatAudio.play('tune')
          handleJoinedServer(joined)
        }
      })
    },
    [workspace, engine, handleJoinedServer, handleOpenWallet, openAgoraShareTarget]
  )

  // Consume cold-launch `#agora=...` / `?agora=...` / `#post=...` deep links captured on mount
  useEffect(() => {
    if (!initialPendingAgora) return
    const target = initialPendingAgora
    setInitialPendingAgora(null)
    clearLocationAgoraHash()
    openAgoraShareTarget(target)
  }, [initialPendingAgora, openAgoraShareTarget])

  // Listen on hashchange for `#agora=...` / `#post=...` deep links
  useEffect(() => {
    const consumeLocationAgora = () => {
      const pending = extractPendingAgoraFromLocation()
      if (!pending) return
      clearLocationAgoraHash()
      openAgoraShareTarget(pending)
    }
    window.addEventListener('hashchange', consumeLocationAgora)
    return () => window.removeEventListener('hashchange', consumeLocationAgora)
  }, [openAgoraShareTarget])

  // Handle OS link launches inside installed PWAs via Web App Launch Handler API
  useEffect(() => {
    if (typeof window === 'undefined') return
    const launchQueue = (window as Window & { launchQueue?: PwaLaunchQueue }).launchQueue
    if (!launchQueue || typeof launchQueue.setConsumer !== 'function') return
    launchQueue.setConsumer((launchParams) => {
      const targetUrl = launchParams?.targetURL
      if (!targetUrl) return
      const url = new URL(targetUrl, window.location.href)
      if (url.origin === window.location.origin && url.pathname === '/receive.html' && url.hash.startsWith('#file=')) {
        window.location.assign(url.href)
        return
      }
      if (url.origin === window.location.origin && /^#notify=/i.test(url.hash)) {
        window.dispatchEvent(new CustomEvent('agnostr-notification-launch', { detail: url.hash }))
        return
      }
      const agoraTarget = parseAgoraShareUrl(targetUrl)
      if (agoraTarget) {
        clearLocationAgoraHash()
        openAgoraShareTarget(agoraTarget)
        return
      }
      const shareTarget = parseShareTarget(targetUrl)
      if (shareTarget) {
        handleResolvedShareTarget(shareTarget)
      }
    })
  }, [openAgoraShareTarget, handleResolvedShareTarget])

  // Listen on mount + hashchange for `#dm=npub1...(&name=...)` deep links
  useEffect(() => {
    const consumeLocationDm = () => {
      const pending = extractPendingDmFromLocation()
      if (!pending) return
      clearLocationDmHash()
      handleResolvedShareTarget({
        kind: 'dm',
        pubkey: pending.pubkey,
        npub: pending.npub,
        nickname: pending.nickname,
      })
      if (!window.location.hash && currentRouteHashRef.current) {
        replaceLocationHashPreservingState(currentRouteHashRef.current)
      }
    }
    consumeLocationDm()
    window.addEventListener('hashchange', consumeLocationDm)
    return () => window.removeEventListener('hashchange', consumeLocationDm)
  }, [handleResolvedShareTarget])

  const handleLeftServer = useCallback(() => {
    setServerSettingsState({ serverId: null, tab: 'overview' })
    setMobileUserListOpen(false)
    setRoomInfoOpen(false)
    setWorkspace('chat')
    if (bitchatEnabled) {
      engine.tuneBitchatChannel(engine.activeGeohash)
      setListTab('bitchat')
      setBitchatView('globe')
      setMobileScreen('chat')
    } else {
      setListTab('dms')
      setMobileScreen(isMobileViewport ? 'list' : 'chat')
    }
  }, [bitchatEnabled, engine, isMobileViewport])

  const handleOpenDm = useCallback(
    (pubkey: string, nickname?: string) => {
      const pk = pubkey.trim().toLowerCase()
      if (pk) {
        lastDmPeerPubkeyRef.current = pk
        writeLastDmPeer(engine.identity.masterPubkey, pk)
      }
      engine.openDmThread(pubkey, nickname)
      bitchatAudio.play('click')
      setWorkspace('chat')
      setAmailState({ section: 'inbox', composeTo: null })
      setWalletIntent(undefined)
      setInspectedPeer(null)
      setMobileUserListOpen(false)
      setRoomInfoOpen(false)
      setListTab('dms')
      setMobileScreen('chat')
    },
    [engine]
  )

  // Unified URL hash route listener (deep links, manual URL edits & Back-nav guard restoration)
  useEffect(() => {
    const onAppRouteHashChange = () => {
      if (isBackNavSyntheticPop()) {
        if (window.location.hash !== currentRouteHashRef.current) {
          replaceLocationHashPreservingState(currentRouteHashRef.current)
        }
        return
      }

      if (isTransientDeepLinkHash(window.location.hash)) {
        return
      }

      const route = parseAppRouteHash(window.location.hash, bitchatEnabled)
      if (!route) {
        replaceLocationHashPreservingState(currentRouteHashRef.current)
        return
      }

      const formattedRoute = formatAppRouteHash(route)
      if (
        (route.kind !== 'group' || Boolean(route.channelId)) &&
        formattedRoute === currentRouteHashRef.current
      ) {
        if (window.location.hash !== formattedRoute) {
          replaceLocationHashPreservingState(formattedRoute)
        }
        return
      }

      switch (route.kind) {
        case 'agora':
          handleSelectAgora()
          engine.agora.activate()
          return
        case 'mail':
          handleOpenAmail('inbox')
          return
        case 'wallet':
          handleOpenWallet({ tab: 'overview' })
          return
        case 'aggregate':
          handleOpenAggregate()
          return
        case 'globe':
          setGlobeFocusKey(route.geoKey)
          setRadarExpanded(false)
          setSettingsState((prev) => (prev.open ? { ...prev, open: false } : prev))
          setMobileUserListOpen(false)
          setRoomInfoOpen(false)
          setSearchOpen(false)
          setSearchQuery('')
          setZapTarget(null)
          setInspectedPeer(null)
          setWalletIntent(undefined)
          setAmailState({ section: 'inbox', composeTo: null })
          setWorkspace('chat')
          setListTab('bitchat')
          setBitchatView('globe')
          setMobileScreen('chat')
          return
        case 'mesh': {
          setGlobeFocusKey(undefined)
          const canOpenMesh = bitchatEnabled && isNativeAppBuild
          setRadarExpanded(false)
          setSettingsState((prev) => (prev.open ? { ...prev, open: false } : prev))
          setMobileUserListOpen(false)
          setRoomInfoOpen(false)
          setSearchOpen(false)
          setSearchQuery('')
          setZapTarget(null)
          setInspectedPeer(null)
          setWalletIntent(undefined)
          setAmailState({ section: 'inbox', composeTo: null })
          setWorkspace('chat')
          setListTab('bitchat')
          setBitchatView(canOpenMesh ? 'mesh' : 'globe')
          setMobileScreen('chat')
          if (!canOpenMesh) {
            replaceLocationHashPreservingState(formatAppRouteHash({ kind: 'globe' }))
          }
          return
        }
        case 'bitchat': {
          if (!bitchatEnabled) {
            replaceLocationHashPreservingState(currentRouteHashRef.current)
            return
          }
          setSettingsState((prev) => (prev.open ? { ...prev, open: false } : prev))
          const tuned = handleTuneChannel(route.channelKey)
          if (!tuned) {
            replaceLocationHashPreservingState(currentRouteHashRef.current)
          }
          return
        }
        case 'people': {
          if (isMobileViewport) {
            setRadarExpanded(false)
            setSettingsState((prev) => (prev.open ? { ...prev, open: false } : prev))
            setMobileUserListOpen(false)
            setRoomInfoOpen(false)
            setSearchOpen(false)
            setSearchQuery('')
            setZapTarget(null)
            setInspectedPeer(null)
            setWalletIntent(undefined)
            setAmailState({ section: 'inbox', composeTo: null })
            setWorkspace('chat')
            setListTab('dms')
            setMobileScreen('list')
            return
          }
          handleSelectPeople()
          if (workspace === 'chat' && listTab === 'dms' && isDm && engine.activeDmThread) {
            replaceLocationHashPreservingState(currentRouteHashRef.current)
          }
          return
        }
        case 'groups': {
          if (isMobileViewport) {
            setRadarExpanded(false)
            setSettingsState((prev) => (prev.open ? { ...prev, open: false } : prev))
            setMobileUserListOpen(false)
            setRoomInfoOpen(false)
            setZapTarget(null)
            setInspectedPeer(null)
            setWalletIntent(undefined)
            setAmailState({ section: 'inbox', composeTo: null })
            setWorkspace('chat')
            setListTab('servers')
            setMobileScreen('list')
            return
          }
          handleSelectGroups()
          if (workspace === 'chat' && listTab === 'servers' && isServer && activeServer && activeChannel) {
            replaceLocationHashPreservingState(currentRouteHashRef.current)
          }
          return
        }
        case 'dm': {
          const myMaster = engine.identity.masterPubkey.toLowerCase()
          const myActive = engine.identity.activePubkey.toLowerCase()
          if (route.peerPubkey === myMaster || route.peerPubkey === myActive) {
            replaceLocationHashPreservingState(currentRouteHashRef.current)
            return
          }
          setRadarExpanded(false)
          setSettingsState((prev) => (prev.open ? { ...prev, open: false } : prev))
          handleOpenDm(route.peerPubkey)
          return
        }
        case 'group': {
          const srv = engine.servers.joinedServers.find((s) => s.id === route.serverId)
          if (srv) {
            const chanId =
              route.channelId && srv.channels.some((c) => c.id === route.channelId)
                ? route.channelId
                : (srv.channels[0]?.id ?? 'general')
            const resolvedHash = formatAppRouteHash({
              kind: 'group',
              serverId: srv.id,
              channelId: chanId,
            })
            if (resolvedHash === currentRouteHashRef.current) {
              if (window.location.hash !== resolvedHash) {
                replaceLocationHashPreservingState(resolvedHash)
              }
              return
            }
            setRadarExpanded(false)
            setSettingsState((prev) => (prev.open ? { ...prev, open: false } : prev))
            handleSelectServerChannel(srv.id, chanId)
            return
          }
          if (engine.servers.joinedServers.length > 0) {
            handleSelectGroups()
            if (
              workspace === 'chat' &&
              listTab === 'servers' &&
              ((isMobileViewport && mobileScreen === 'list') ||
                (isServer && activeServer && activeChannel))
            ) {
              replaceLocationHashPreservingState(currentRouteHashRef.current)
            }
          } else {
            handleSelectPeople()
            if (workspace === 'chat' && listTab === 'dms') {
              replaceLocationHashPreservingState(currentRouteHashRef.current)
            }
          }
        }
      }
    }
    window.addEventListener('hashchange', onAppRouteHashChange)
    return () => window.removeEventListener('hashchange', onAppRouteHashChange)
  }, [
    bitchatEnabled,
    engine,
    workspace,
    listTab,
    isMobileViewport,
    mobileScreen,
    isDm,
    isServer,
    activeServer,
    activeChannel,
    handleSelectAgora,
    handleOpenAmail,
    handleOpenWallet,
    handleOpenAggregate,
    handleTuneChannel,
    handleSelectPeople,
    handleSelectGroups,
    handleOpenDm,
    handleSelectServerChannel,
  ])

  const handleOpenGameChat = useCallback((session: ActiveGameSession) => {
    if (session.scope === 'geo') handleTuneChannel(session.targetId)
    else if (session.scope === 'server') handleSelectServer(session.targetId)
    else if (session.kind === 'chess' || session.kind === 'go') {
      handleOpenDm(session.opponentPubkey, session.opponentDisplayName)
    }
  }, [handleOpenDm, handleSelectServer, handleTuneChannel])

  const handleCloseDmThread = useCallback(
    (pubkey: string) => {
      const targetPk = pubkey.toLowerCase()
      const thread = engine.dmThreads.find((t) => t.peerPubkey.toLowerCase() === targetPk)
      const livePeer = engine.getPeerByPubkey(pubkey)
      const trustedEntry = engine.trustedPubkeys.find((t) => t.pubkey.toLowerCase() === targetPk)
      const displayName =
        thread?.peerDisplayHandle ||
        livePeer?.displayHandle ||
        trustedEntry?.label?.trim() ||
        shortPubkey(pubkey, 8, 6)
      setPendingDeleteDm({
        pubkey,
        displayName,
        isTrusted: engine.isExplicitlyTrusted(pubkey),
      })
    },
    [engine]
  )

  const handleConfirmDeleteDm = useCallback(() => {
    if (!pendingDeleteDm) return
    const { pubkey } = pendingDeleteDm
    const targetPk = pubkey.toLowerCase()
    const wasActiveDm =
      engine.activeView.type === 'dm' &&
      engine.activeView.peerPubkey.toLowerCase() === targetPk
    const remaining = engine.dmThreads.filter(
      (t) => t.peerPubkey.toLowerCase() !== targetPk
    )
    setPendingDeleteDm(null)
    bitchatAudio.play('click')
    if (lastDmPeerPubkeyRef.current?.toLowerCase() === targetPk) {
      lastDmPeerPubkeyRef.current = null
      writeLastDmPeer(engine.identity.masterPubkey, null)
    }
    engine.closeDmThread(pubkey)
    if (wasActiveDm) {
      setMobileUserListOpen(false)
      setRoomInfoOpen(false)
      if (listTab === 'dms') {
        if (remaining.length > 0) {
          const nextThread = remaining.reduce((best, cur) =>
            (cur.lastMessageAt ?? 0) > (best.lastMessageAt ?? 0) ? cur : best
          )
          const nextPk = nextThread.peerPubkey.toLowerCase()
          lastDmPeerPubkeyRef.current = nextPk
          writeLastDmPeer(engine.identity.masterPubkey, nextPk)
          if (isMobileViewport) {
            setListTab('dms')
            setMobileScreen('list')
          } else {
            engine.openDmThread(nextThread.peerPubkey, nextThread.peerNickname)
          }
        } else {
          setListTab('dms')
          if (isMobileViewport) {
            setMobileScreen('list')
          }
        }
      } else if (isMobileViewport) {
        setListTab('dms')
        setMobileScreen('list')
      }
    }
  }, [pendingDeleteDm, engine, isMobileViewport, listTab])

  const handleOpenPeerNote = useCallback(
    (peer: { pubkey: string; nickname: string; displayHandle: string }) => {
      setNoteDraft(engine.peerNotes[peer.pubkey.toLowerCase()] ?? '')
      setNoteEditorPeer(peer)
    },
    [engine.peerNotes]
  )

  const handleSavePeerNote = useCallback(() => {
    if (!noteEditorPeer) return
    engine.setPeerNote(noteEditorPeer.pubkey, noteDraft)
    bitchatAudio.play('click')
    setNoteEditorPeer(null)
  }, [noteEditorPeer, noteDraft, engine])

  const handleClearPeerNote = useCallback(() => {
    if (!noteEditorPeer) return
    engine.setPeerNote(noteEditorPeer.pubkey, '')
    setNoteDraft('')
    bitchatAudio.play('click')
    setNoteEditorPeer(null)
  }, [noteEditorPeer, engine])

  const handleMentionPeer = useCallback((handle: string) => {
    const clean = handle.startsWith('@') ? handle : `@${handle}`
    setExternalDraftToken({ id: Date.now(), text: `${clean} ` })
    setInspectedPeer(null)
    setMobileUserListOpen(false)
    setRoomInfoOpen(false)
    setMobileScreen('chat')
  }, [])

  const handleClickInlineMention = useCallback(
    (mention: string) => {
      const raw = mention.trim().replace(/^@+/, '').trim()
      if (!raw) return
      const lower = raw.toLowerCase()
      const suffixMatch = /^(.*)#([0-9a-f]{4})$/i.exec(raw)
      const targetName = (suffixMatch ? suffixMatch[1] : raw).trim().toLowerCase()
      const targetSuffix = suffixMatch ? suffixMatch[2].toLowerCase() : null

      const findBestMatch = <T extends { displayHandle: string; nickname: string; pubkey: string }>(
        list: readonly T[]
      ): T | undefined => {
        return (
          list.find((item) => item.displayHandle.toLowerCase() === `@${lower}`) ??
          (targetSuffix
            ? list.find(
                (item) =>
                  item.nickname.toLowerCase() === targetName &&
                  item.pubkey.toLowerCase().endsWith(targetSuffix)
              ) ?? list.find((item) => item.pubkey.toLowerCase().endsWith(targetSuffix))
            : undefined) ??
          list.find((item) => item.nickname.toLowerCase() === targetName)
        )
      }

      const matched = findBestMatch(engine.peers)
      if (matched) {
        setInspectedPeer(matched)
        return
      }
      const matchedMember = findBestMatch(engine.servers.members)
      if (matchedMember) {
        setInspectedPeer({
          pubkey: matchedMember.pubkey,
          npub: matchedMember.npub,
          nickname: matchedMember.nickname,
          displayHandle: matchedMember.displayHandle,
          lastSeenAt: Math.floor(Date.now() / 1000),
          isOnline: true,
          isSelf: matchedMember.isSelf,
          isTeleported: false,
          isMeshBridge: false,
          isBlocked: engine.isPeerBlocked(matchedMember.pubkey),
          isTrusted: engine.isTrusted(matchedMember.pubkey),
          messageCount: 1,
          channels: activeChannel ? [activeChannel.name] : [],
        })
        return
      }
      const recentAuthor = isServer
        ? findBestMatch(engine.servers.messages)
        : findBestMatch(engine.messages)
      if (recentAuthor) {
        setInspectedPeer({
          pubkey: recentAuthor.pubkey,
          npub: recentAuthor.pubkey,
          nickname: recentAuthor.nickname,
          displayHandle: recentAuthor.displayHandle,
          lastSeenAt: recentAuthor.createdAt,
          isOnline: false,
          isSelf:
            recentAuthor.pubkey === engine.identity.activePubkey ||
            recentAuthor.pubkey === engine.identity.masterPubkey,
          isTeleported: false,
          isMeshBridge: false,
          isBlocked: engine.isPeerBlocked(recentAuthor.pubkey),
          isTrusted: engine.isTrusted(recentAuthor.pubkey),
          messageCount: 1,
          channels: isServer && activeChannel ? [activeChannel.name] : [engine.activeGeohash],
        })
        return
      }
      handleMentionPeer(raw)
    },
    [engine, isServer, activeChannel, handleMentionPeer]
  )

  const handleExpandRadar = useCallback(() => {
    setRadarExpanded(false)
    setSettingsState((prev) => (prev.open ? { ...prev, open: false } : prev))
    setMobileUserListOpen(false)
    setRoomInfoOpen(false)
    setSearchOpen(false)
    setSearchQuery('')
    setZapTarget(null)
    setInspectedPeer(null)
    setWalletIntent(undefined)
    setAmailState({ section: 'inbox', composeTo: null })
    setWorkspace('chat')
    setListTab('bitchat')
    setBitchatView('globe')
    setMobileScreen('chat')
    bitchatAudio.play('click')
  }, [])

  const handleOpenInstall = useCallback(() => {
    bitchatAudio.play('click')
    if (pwa.canPromptInstall) {
      void pwa.promptInstall().then((outcome) => {
        if (outcome === 'accepted') {
          bitchatAudio.play('tune')
          pushToast('success', 'Agnostr installed', 'Launch anytime from your home screen or dock.')
        } else if (outcome === 'unavailable') {
          setInstallModalOpen(true)
        }
      })
      return
    }
    setInstallModalOpen(true)
  }, [pwa, pushToast])

  const handleToggleSound = useCallback(() => {
    const next = !engine.settings.soundEnabled
    engine.updateSettings({ soundEnabled: next })
    bitchatAudio.setEnabled(next)
    if (next) {
      bitchatAudio.play('tune', true)
    }
  }, [engine])

  const handleLocateMe = useCallback(async () => {
    const found = await engine.locateMe()
    if (found) {
      bitchatAudio.play('tune')
      setWorkspace('chat')
      setListTab('bitchat')
      setBitchatView(bitchatEnabled ? 'room' : 'globe')
      setMobileScreen('chat')
    }
  }, [bitchatEnabled, engine])

  const handleReply = useCallback(
    (msg: GeoMessage) => {
      engine.setReplyingTo(msg)
      setExternalDraftToken((prev) => ({ id: (prev?.id ?? 0) + 1, text: '' }))
    },
    [engine]
  )

  const handleReact = useCallback(
    (msg: GeoMessage, emoji: string) => {
      bitchatAudio.play('click')
      void engine.sendReaction(msg, emoji)
    },
    [engine]
  )

  const handleReplyServer = useCallback(
    (msg: ServerMessage) => {
      engine.servers.setReplyingTo(msg)
      setExternalDraftToken((prev) => ({ id: (prev?.id ?? 0) + 1, text: '' }))
    },
    [engine.servers]
  )

  const handleReactServer = useCallback(
    (msg: ServerMessage, emoji: string) => {
      bitchatAudio.play('click')
      void engine.servers.sendReaction(msg, emoji)
    },
    [engine.servers]
  )

  const handleRunCommand = useCallback(
    (cmdLine: string) => {
      const normalized = cmdLine.trim().toLowerCase()
      setMobileScreen('chat')
      if (ZERO_ARG_COMMANDS.has(normalized)) {
        void engine.sendInput(cmdLine)
        return
      }
      setExternalDraftToken({ id: Date.now(), text: `${cmdLine.trim()} ` })
    },
    [engine]
  )

  const handleExport = useCallback(
    (format: 'md' | 'json') => {
      const engineFmt: 'markdown' | 'json' = format === 'json' ? 'json' : 'markdown'
      let file: { filename: string; content: string; mimeType: string }
      if (isServer && activeServer && activeChannel) {
        const slug = `${activeServer.name}-${activeChannel.name}`
          .toLowerCase()
          .replace(/[^a-z0-9-]+/g, '-')
          .replace(/^-+|-+$/g, '')
        const stamp = new Date().toISOString().slice(0, 10)
        if (format === 'json') {
          file = {
            filename: `agnostr-group-${slug}-${stamp}.json`,
            mimeType: 'application/json;charset=utf-8',
            content: JSON.stringify(
              {
                server: {
                  id: activeServer.id,
                  kind: activeServer.kind,
                  name: activeServer.name,
                  encrypted: activeServer.encrypted,
                },
                channel: activeChannel,
                exportedAt: new Date().toISOString(),
                messages: engine.servers.messages,
              },
              null,
              2
            ),
          }
        } else {
          const lines = [
            `# ${activeServer.name} — #${activeChannel.name}`,
            `Exported ${new Date().toISOString()} (Group)`,
            '',
            ...engine.servers.messages.map((m) => {
              const ts = new Date(m.createdAt * 1000).toISOString()
              const voice = m.voiceMemo ? ` [Voice memo: ${m.voiceMemo.url}]` : ''
              const img = m.imageAttachment ? ` [Image: ${m.imageAttachment.url}]` : ''
              return `- **${m.displayHandle}** (${ts}): ${m.content}${voice}${img}`
            }),
          ]
          file = {
            filename: `agnostr-group-${slug}-${stamp}.md`,
            mimeType: 'text/markdown;charset=utf-8',
            content: lines.join('\n'),
          }
        }
      } else {
        file = engine.exportTranscript(engineFmt)
      }

      try {
        const blob = new Blob([file.content], { type: file.mimeType })
        const url = URL.createObjectURL(blob)
        const a = document.createElement('a')
        a.href = url
        a.download = file.filename
        document.body.appendChild(a)
        a.click()
        document.body.removeChild(a)
        URL.revokeObjectURL(url)
        engine.pushToast('success', `Exported ${file.filename}`)
      } catch {
        engine.pushToast('error', 'Failed to export chat')
      }
    },
    [engine, isServer, activeServer, activeChannel]
  )

  const engineZaps = engine.zaps
  const engineWallet = engine.wallet
  const engineAgora = engine.agora
  const zapTargetEventId = zapTarget?.eventId
  const zapModalZaps = useMemo(
    () => ({
      ...engineZaps,
      sendNutzap: async (params: Parameters<typeof engineZaps.sendNutzap>[0]) => {
        const res = await engineZaps.sendNutzap(params)
        if (params.target.eventId) {
          engineAgora.recordOptimisticZap(params.target.eventId, res.amountSats)
        }
        return res
      },
    }),
    [engineZaps, engineAgora]
  )

  const zapModalWallet = useMemo(
    () => ({
      ...engineWallet,
      payBolt11Invoice: async (
        invoice: string,
        opts?: Parameters<typeof engineWallet.payBolt11Invoice>[1]
      ) => {
        const res = await engineWallet.payBolt11Invoice(invoice, opts)
        if (res.paid && opts?.txType === 'zap_out' && zapTargetEventId) {
          engineAgora.recordOptimisticZap(zapTargetEventId, res.amountSats)
        }
        return res
      },
    }),
    [engineWallet, engineAgora, zapTargetEventId]
  )

  const workspaceLoadingFallback = (
    <div className="ag-workspace-stage ag-workspace-loading" role="status" aria-live="polite">
      <Loader2 size={20} className="ag-spin" aria-hidden="true" />
    </div>
  )

  const bitchatChannelDrawer = bitchatEnabled && isMobileViewport && (
    <>
      {/* Mobile Bitchat channel switcher and dismiss scrim. */}
      <div
        className={`ag-drawer-scrim ${mobileScreen === 'list' ? 'active' : ''} ${isSwipingLeft ? 'is-swiping' : ''}`}
        onClick={() => setMobileScreen('chat')}
        aria-hidden="true"
      />
      <div
        className={`ag-conv-col ${mobileScreen === 'list' ? 'open' : ''} ${isSwipingLeft ? 'is-swiping' : ''}`}
        aria-hidden={mobileScreen === 'chat' && !isSwipingLeft ? true : undefined}
        inert={mobileScreen === 'chat' && !isSwipingLeft}
      >
        <BitchatChannelDrawer
          engine={engine}
          isMobileViewport={isMobileViewport}
          pwa={pwa}
          onClose={() => setMobileScreen('chat')}
          onBackToGlobe={handleBackToBitchatGlobe}
          onTuneChannel={handleTuneChannel}
          onOpenRoomInfo={handleOpenRoomInfo}
          onOpenMesh={isNativeAndroidBuild ? handleOpenMesh : undefined}
          meshSelected={isBitchatMesh}
          onOpenSettings={handleOpenSettings}
          onOpenOwnAgoraProfile={() => {
            setMobileScreen('chat')
            handleSelectWorkspace('agora')
            engine.agora.openProfile(engine.identity.masterPubkey)
          }}
          onOpenInstall={handleOpenInstall}
          onPlaySound={playSound}
        />
      </div>
    </>
  )

  const ownPubkeys = useMemo(() => {
    const set = new Set<string>()
    if (engine.identity.masterPubkey) set.add(engine.identity.masterPubkey.toLowerCase())
    if (engine.identity.activePubkey) set.add(engine.identity.activePubkey.toLowerCase())
    return set
  }, [engine.identity.masterPubkey, engine.identity.activePubkey])

  const contentFilterContextValue = useMemo(
    () => ({
      contentFilter: engine.contentFilter,
      ownPubkeys,
      isPeerBlocked: engine.isPeerBlocked,
    }),
    // Re-publish context when trusted/blocked sets change so mounted avatars re-check scope immediately
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [engine.contentFilter, ownPubkeys, engine.isPeerBlocked, engine.trustedPubkeys, engine.blockedPubkeys]
  )

  return (
    <ContentFilterProvider value={contentFilterContextValue}>
    <ContextMenuProvider>
    <div
      className={`ag-app ag-shell ${panicFlash ? 'ag-panic-active' : ''}`}
      data-workspace={workspace}
      data-chat-tab={listTab}
      data-bitchat-view={isBitchatWorkspace ? bitchatView : undefined}
      data-mobile-screen={mobileScreen}
      data-right-drawer={mobileUserListOpen ? 'open' : 'closed'}
      data-update-banner={pwa.updateAvailable ? 'true' : undefined}
    >
      {/* Global PWA Update-Ready Banner (visible across every workspace & tab) */}
      {pwa.updateAvailable && (
        <div
          className="ag-pwa-banner update ag-pwa-banner-global"
          role="status"
          aria-live="polite"
        >
          <div className="ag-pwa-banner-left">
            <RefreshCw size={14} aria-hidden="true" />
            <span>New version ready</span>
          </div>
          <div className="ag-pwa-banner-actions">
            <button
              type="button"
              className="ag-pwa-reload-btn"
              onClick={() => void pwa.applyUpdate()}
            >
              Reload
            </button>
            <button
              type="button"
              className="ag-pwa-dismiss-btn"
              onClick={pwa.dismissUpdate}
              title="Dismiss update notice"
              aria-label="Dismiss update notice"
            >
              <X size={14} />
            </button>
          </div>
        </div>
      )}

      <div
        ref={shellBodyRef}
        className={`ag-shell-body ${isSwipingLeft ? 'is-swiping-left' : ''} ${isSwipingRight ? 'is-swiping-right' : ''}`}
      >
        {!isMobileViewport && (
          <AppRail
            engine={engine}
            workspace={workspace}
            listTab={listTab}
            selectedServerId={selectedServerId}
            settingsActive={settingsState.open}
            bitchatEnabled={bitchatEnabled}
            onOpenNotificationOptions={
              offerNotificationOptions ? handleOpenNotificationOptions : undefined
            }
            pwa={pwa}
            agoraUnread={engine.agora.unreadNotificationCount}
            aggregateUpdates={engine.aggregate.outdatedHostCount}
            onSelectWorkspace={handleSelectWorkspace}
            onSelectChatTab={handleSelectChatTab}
            onSelectServer={handleSelectServer}
            onOpenServerHub={handleOpenServerHub}
            onOpenServerSettings={handleOpenServerSettings}
            onOpenSearch={handleOpenCommandPalette}
            onOpenSettings={handleOpenSettings}
            onOpenOwnAgoraProfile={() => {
              handleSelectWorkspace('agora')
              engine.agora.openProfile(engine.identity.masterPubkey)
            }}
            onOpenInstall={handleOpenInstall}
            onPlaySound={playSound}
          />
        )}

        {workspace === 'agora' ? (
          <div className="ag-workspace-stage">
            <Suspense fallback={workspaceLoadingFallback}>
              <AgoraView
                engine={engine}
                isMobileViewport={isMobileViewport}
                initialComposeOpen={agoraInitialCompose}
                onConsumedInitialCompose={() => setAgoraInitialCompose(false)}
                onOpenDm={handleOpenDm}
                onOpenAmailCompose={handleOpenAmailCompose}
                onOpenZap={handleOpenZap}
                onOpenLightbox={setLightboxImage}
                onPlaySound={playSound}
              />
            </Suspense>
          </div>
        ) : workspace === 'mail' ? (
          <div className="ag-workspace-stage">
            <Suspense fallback={workspaceLoadingFallback}>
              <AmailView
                open={true}
                embedded={true}
                inShell={isMobileViewport}
                onClose={closeAmail}
                engine={engine}
                initialSection={amailState.section}
                initialComposeTo={amailState.composeTo}
                notification={amailState.notification}
                onOpenScanner={handleOpenScanner}
                onOpenLightbox={setLightboxImage}
                onPlaySound={playSound}
              />
            </Suspense>
          </div>
        ) : workspace === 'wallet' ? (
          <div className="ag-workspace-stage">
            <Suspense fallback={workspaceLoadingFallback}>
              <WalletModal
                open={true}
                embedded={true}
                onClose={closeWallet}
                wallet={engine.wallet}
                zaps={engine.zaps}
                initialIntent={walletIntent}
                onOpenScanner={handleOpenScanner}
                onSendToChat={isDm || isServer || bitchatEnabled ? handleSendCashuToChat : undefined}
                activeChatLabel={activeChatLabel || undefined}
              />
            </Suspense>
          </div>
        ) : workspace === 'aggregate' ? (
          <div className="ag-workspace-stage">
            <Suspense fallback={workspaceLoadingFallback}>
              <AggregateView
                engine={engine}
                isMobileViewport={isMobileViewport}
                onPlaySound={playSound}
              />
            </Suspense>
          </div>
        ) : isBitchatGlobe ? (
          <div className="ag-workspace-stage ag-bitchat-globe-stage">
            <Suspense fallback={workspaceLoadingFallback}>
              <ExpandedRadarModal
                open={true}
                embedded={true}
                inShell={isMobileViewport}
                bitchatEnabled={bitchatEnabled}
                focusGeoKey={globeFocusKey}
                engine={engine}
                onClose={() => {
                  if (bitchatEnabled) setBitchatView('room')
                }}
                onTuneChannel={handleTuneChannel}
                onOpenNearby={bitchatEnabled && isNativeMacBuild ? handleOpenMesh : undefined}
                onOpenPinnedMesh={bitchatEnabled && isNativeAndroidBuild ? handleOpenMesh : undefined}
                onPlaySound={playSound}
              />
            </Suspense>
          </div>
        ) : isBitchatMesh && !panicFlash ? (
          <>
            {isNativeAndroidBuild && bitchatChannelDrawer}
            <Suspense fallback={workspaceLoadingFallback}>
              <MeshRoom nearby={engine.nearby} geohash={engine.activeGeohash}
                nickname={engine.identity.nickname} mobile={isMobileViewport}
                onGlobe={handleBackToBitchatGlobe}
                onOpenChannels={isNativeAndroidBuild && isMobileViewport ? () => handleLeftDrawerOpenChange(true) : undefined}
                onOpenSettings={() => handleOpenSettings('network')}
                onGeo={() => handleTuneChannel(engine.activeGeohash)} />
            </Suspense>
          </>
        ) : (
          <>
            {isBitchatWorkspace ? (
              bitchatChannelDrawer
            ) : (
              <>
                {/* Dimmed Interactive Scrim behind Mobile Left Slide-Over Sidebar */}
                <div
                  className={`ag-drawer-scrim ${mobileScreen === 'list' ? 'active' : ''} ${isSwipingLeft ? 'is-swiping' : ''}`}
                  onClick={() => setMobileScreen('chat')}
                  aria-hidden="true"
                />

                {/* Left Pane (Desktop 256px) / Interactive Slide-Over Sidebar Drawer (Mobile <868px) */}
                <div
                  className={`ag-conv-col ${mobileScreen === 'list' ? 'open' : ''} ${isSwipingLeft ? 'is-swiping' : ''}`}
                  aria-hidden={
                    isMobileViewport && mobileScreen === 'chat' && !isSwipingLeft ? true : undefined
                  }
                >
                  <ConversationList
                    engine={engine}
                    activeTab={listTab}
                    collapsed={sidebarCollapsed}
                    isMobileViewport={isMobileViewport}
                    selectedServerId={selectedServerId}
                    onSelectServer={handleSelectServer}
                    onTabChange={handleSelectChatTab}
                    onTuneChannel={handleTuneChannel}
                    onOpenDm={handleOpenDm}
                    onCloseDmThread={handleCloseDmThread}
                    onSelectServerChannel={handleSelectServerChannel}
                    onOpenServerHub={handleOpenServerHub}
                    onOpenServerSettings={handleOpenServerSettings}
                    onOpenCommandPalette={() => setCmdkOpen(true)}
                    onExpandRadar={handleExpandRadar}
                    onOpenSettings={handleOpenSettings}
                    onOpenOwnAgoraProfile={() => {
                      handleSelectWorkspace('agora')
                      engine.agora.openProfile(engine.identity.masterPubkey)
                    }}
                    amailOpen={false}
                    onOpenAmail={handleOpenAmail}
                    onOpenAmailCompose={handleOpenAmailCompose}
                    onOpenWallet={handleOpenWallet}
                    onOpenZap={handleOpenZap}
                    onLocateMe={() => void handleLocateMe()}
                    onFocusActiveCall={() => {
                      setMobileScreen('chat')
                      setCallExpanded(true)
                    }}
                    onInspectPeer={setInspectedPeer}
                    onEditPeerNote={handleOpenPeerNote}
                    onShowQr={setQrShareTarget}
                    onOpenScanner={handleOpenScanner}
                    onResolvedShareTarget={handleResolvedShareTarget}
                    pwa={pwa}
                    onOpenInstall={handleOpenInstall}
                    onPlaySound={playSound}
                  />
                </div>
              </>
            )}

            {/* Main Chat Stage (or Calm Empty Stage when no DM / Group is open) */}
            {isGroupsEmptyStage ? (
              <main className="ag-main ag-dm-empty-stage" aria-label="Groups">
                <div className="ag-dm-empty-card">
                  <div className="ag-dm-empty-icon" aria-hidden="true">
                    <Users size={26} strokeWidth={1.85} />
                    <span className="ag-dm-empty-lock">
                      <Lock size={11} strokeWidth={2.4} />
                    </span>
                  </div>
                  <h2 className="ag-dm-empty-title">Groups</h2>
                  <p className="ag-dm-empty-sub">
                    Create an encrypted group or join one with an invite link.
                  </p>
                  <div className="ag-dm-empty-actions">
                    <button
                      type="button"
                      className="ag-btn ag-btn-primary"
                      onClick={() => handleOpenServerHub('create')}
                    >
                      <Plus size={14} />
                      <span>New Group</span>
                    </button>
                    <button
                      type="button"
                      className="ag-btn"
                      onClick={() => handleOpenServerHub('join')}
                    >
                      <QrCode size={14} />
                      <span>Join Group</span>
                    </button>
                  </div>
                </div>
              </main>
            ) : isPeopleEmptyStage ? (
              <main className="ag-main dm-mode ag-dm-empty-stage" aria-label="Direct Messages">
                <div className="ag-dm-empty-card">
                  <div className="ag-dm-empty-icon" aria-hidden="true">
                    <MessageCircle size={26} strokeWidth={1.85} />
                    <span className="ag-dm-empty-lock">
                      <Lock size={11} strokeWidth={2.4} />
                    </span>
                  </div>
                  <h2 className="ag-dm-empty-title">Direct Messages</h2>
                  <p className="ag-dm-empty-sub">
                    Choose someone from People or start a new encrypted conversation.
                  </p>
                  <div className="ag-dm-empty-actions">
                    <button
                      type="button"
                      className="ag-btn ag-btn-primary"
                      onClick={handleOpenCommandPalette}
                    >
                      <Search size={14} />
                      <span>Find Someone</span>
                    </button>
                    <button
                      type="button"
                      className="ag-btn"
                      onClick={handleOpenScanner}
                    >
                      <QrCode size={14} />
                      <span>Scan QR</span>
                    </button>
                  </div>
                </div>
              </main>
            ) : (
              <>
                <main
                  className={`ag-main ${isDm ? 'dm-mode' : isServerE2ee ? 'server-e2ee-mode' : ''}`}
                >
                  <ChannelHeader
                    engine={engine}
                    sidebarCollapsed={sidebarCollapsed}
                    userListOpen={isMobileViewport ? mobileUserListOpen : !userListCollapsed}
                    roomInfoOpen={roomInfoOpen}
                    searchOpen={searchOpen}
                    hasOtherUnread={totalUnreadBadge > 0}
                    onMobileBack={handleMobileBack}
                    onOpenBitchatChannels={
                      isMobileViewport && isBitchatRoom ? () => handleLeftDrawerOpenChange(true) : undefined
                    }
                    bitchatChannelsOpen={mobileScreen === 'list'}
                    onBackToGlobe={isBitchatRoom ? handleBackToBitchatGlobe : undefined}
                    onOpenMesh={isNativeMacBuild && isBitchatRoom ? handleOpenMesh : undefined}
                    onTuneChannel={handleTuneChannel}
                    onToggleSidebar={() => setSidebarCollapsed((v) => !v)}
                    onToggleUserList={handleToggleUserList}
                    onOpenRoomInfo={handleOpenRoomInfo}
                    onOpenServerSettings={handleOpenServerSettings}
                    onOpenTrustedSettings={() => handleOpenSettings('privacy')}
                    onToggleSearch={() => {
                      setSearchOpen((v) => {
                        if (v) setSearchQuery('')
                        return !v
                      })
                    }}
                    onExpandRadar={handleExpandRadar}
                    onFocusActiveCall={() => setCallExpanded(true)}
                    onOpenGameLauncher={handleOpenGameLauncher}
                    onOpenZap={handleOpenZap}
                  />

                  {/* Compact PWA Offline Status Strip */}
                  {pwa.isOffline && (
                    <div className="ag-pwa-banner offline" role="status" aria-live="polite">
                      <div className="ag-pwa-banner-left">
                        <WifiOff size={14} />
                        <span>{bitchatEnabled && engine.nearby.state.peers.some(p => p.gateway) && isBitchatRoom ? 'Offline · Bluetooth gateway available for public geohash text' : 'Offline · Viewing cached messages'}</span>
                      </div>
                    </div>
                  )}

                  {/* Docked Call Stage Portal Target (keeps single CallStage mounted across all workspaces with zero audio dropout) */}
                  <div ref={setCallDockSlotEl} className="ag-call-dock-slot" />

                  {/* Live Bitchat Group Call Join Banner (shown when peers are in this room's call) */}
                  {showGeoCallJoinBanner && (
                    <div className="ag-geo-call-banner" role="region" aria-label="Active room call">
                      <div className="ag-geo-call-banner-left">
                        <span className="ag-live-dot" aria-hidden="true" />
                        <span className="ag-geo-call-banner-count tabular">
                          {activeGeoCallCount} in call
                        </span>
                        <span className="ag-geo-call-banner-peers truncate">
                          {activeGeoCallPresence
                            .slice(0, 2)
                            .map((p) => p.nickname || p.displayHandle)
                            .join(', ')}
                          {activeGeoCallPresence.length > 2
                            ? ` +${activeGeoCallPresence.length - 2}`
                            : ''}
                        </span>
                      </div>
                      <div className="ag-geo-call-banner-actions">
                        <button
                          type="button"
                          className="ag-geo-call-join-btn primary"
                          disabled={isActiveGeoCallFull}
                          onClick={() => void engine.calls.joinGeoCall(engine.activeGeohash, 'audio')}
                          title={
                            isActiveGeoCallFull
                              ? `Call full (${engine.calls.maxParticipants}/${engine.calls.maxParticipants})`
                              : `Join ${formatBitchatChannelLabel(engine.activeGeohash)} voice call`
                          }
                        >
                          <Phone size={13} />
                          <span>{isActiveGeoCallFull ? 'Full 6/6' : 'Join Voice'}</span>
                        </button>
                        {!isActiveGeoCallFull && (
                          <button
                            type="button"
                            className="ag-geo-call-join-btn"
                            onClick={() => void engine.calls.joinGeoCall(engine.activeGeohash, 'video')}
                            title={`Join ${formatBitchatChannelLabel(engine.activeGeohash)} video call`}
                            aria-label={`Join ${formatBitchatChannelLabel(engine.activeGeohash)} video call`}
                          >
                            <Video size={13} />
                            <span>Video</span>
                          </button>
                        )}
                      </div>
                    </div>
                  )}

                  {/* Incoming 1-on-1 DM Chess / Go Challenge Invite Banner */}
                  {isDm && incomingGameInviteHere && (
                    <div
                      className="ag-game-banner is-invite"
                      role="region"
                      aria-label="Incoming game challenge"
                    >
                      <div className="ag-game-banner-left">
                        <span className="ag-game-banner-icon" aria-hidden="true">
                          <Gamepad2 size={14} />
                        </span>
                        <span className="ag-game-banner-text truncate">
                          <strong>{incomingGameInviteHere.fromDisplayName}</strong> challenged you
                          to{' '}
                          {incomingGameInviteHere.kind === 'chess' ? (
                            <>
                              Chess (You play{' '}
                              {incomingGameInviteHere.challengerColor === 'w' ? 'Black' : 'White'})
                            </>
                          ) : incomingGameInviteHere.goConfig ? (
                            <>
                              Go {incomingGameInviteHere.goConfig.boardSize}×
                              {incomingGameInviteHere.goConfig.boardSize} · Komi{' '}
                              {incomingGameInviteHere.goConfig.komi} ·{' '}
                              {incomingGameInviteHere.goConfig.scoring === 'chinese'
                                ? 'Chinese'
                                : 'Japanese'}
                            </>
                          ) : (
                            <>Go</>
                          )}
                        </span>
                      </div>
                      <div className="ag-game-banner-actions">
                        <button
                          type="button"
                          className="ag-game-banner-btn primary"
                          onClick={() => {
                            playSound('click')
                            void engine.games.acceptGameInvite(incomingGameInviteHere.gameId)
                          }}
                        >
                          Accept
                        </button>
                        <button
                          type="button"
                          className="ag-game-banner-btn"
                          onClick={() => {
                            playSound('click')
                            void engine.games.declineGameInvite(incomingGameInviteHere.gameId)
                          }}
                        >
                          Decline
                        </button>
                      </div>
                    </div>
                  )}

                  {/* Viewing a room game never takes a seat or joins a call. */}
                  {showLiveRoomGameBanner && liveRoomGameHere && currentGameScope !== 'dm' && (
                    <div
                      className={`ag-game-banner is-${liveRoomGameHere.kind}`}
                      role="region"
                      aria-label={
                        liveRoomGameHere.kind === 'poker'
                          ? 'Live poker table'
                          : liveRoomGameHere.kind === 'mafia'
                            ? 'Live Mafia game'
                            : 'Live Quickdraw game'
                      }
                    >
                      <div className="ag-game-banner-left">
                        <span className="ag-game-banner-icon" aria-hidden="true">
                          {liveRoomGameHere.kind === 'poker' ? (
                            <Spade size={14} />
                          ) : liveRoomGameHere.kind === 'mafia' ? (
                            <Eye size={14} />
                          ) : (
                            <Paintbrush size={14} />
                          )}
                        </span>
                        <span className="ag-game-banner-text truncate">
                          {liveRoomGameHere.kind === 'poker' ? (
                            <>
                              <strong>Texas Hold&apos;em Poker</strong> ·{' '}
                              <span className="mono">
                                {liveRoomGameHere.seatedCount}/{liveRoomGameHere.maxSeats}
                              </span>{' '}
                              seated ·{' '}
                              <span className="mono">
                                {liveRoomGameHere.fixedBuyIn.toLocaleString()}
                              </span>{' '}
                              buy-in
                            </>
                          ) : liveRoomGameHere.kind === 'mafia' ? (
                            <>
                              <strong>Mafia</strong> ·{' '}
                              <span className="mono">
                                {liveRoomGameHere.seatedCount}/{liveRoomGameHere.maxPlayers}
                              </span>{' '}
                              players ·{' '}
                              {liveRoomGameHere.phase === 'lobby'
                                ? 'Lobby'
                                : liveRoomGameHere.phase === 'night'
                                  ? `Night ${liveRoomGameHere.dayNumber}`
                                  : liveRoomGameHere.phase === 'day'
                                    ? `Day ${liveRoomGameHere.dayNumber}`
                                    : 'Finished'}
                            </>
                          ) : (
                            <>
                              <strong>Quickdraw</strong> ·{' '}
                              <span className="mono">
                                {liveRoomGameHere.seatedCount}/{liveRoomGameHere.maxPlayers}
                              </span>{' '}
                              players ·{' '}
                              {liveRoomGameHere.phase === 'lobby'
                                ? 'Lobby'
                                : liveRoomGameHere.phase === 'finished'
                                  ? 'Finished'
                                  : `Round ${Math.max(1, liveRoomGameHere.round)}/${liveRoomGameHere.totalRounds}`}
                            </>
                          )}
                        </span>
                      </div>
                      <div className="ag-game-banner-actions">
                        <button
                          type="button"
                          className="ag-game-banner-btn primary"
                          onClick={() => {
                            playSound('click')
                            if (liveRoomGameHere.kind === 'poker') {
                              void engine.games.watchPokerTable(
                                currentGameScope,
                                liveRoomGameHere.targetId,
                                liveRoomGameHere.tableId
                              )
                            } else if (liveRoomGameHere.kind === 'mafia') {
                              void engine.games.watchMafiaGame(
                                currentGameScope,
                                liveRoomGameHere.targetId,
                                liveRoomGameHere.gameId
                              )
                            } else {
                              void engine.games.watchQuickdrawGame(
                                currentGameScope,
                                liveRoomGameHere.targetId,
                                liveRoomGameHere.gameId
                              )
                            }
                          }}
                        >
                          {liveRoomGameHere.kind === 'poker' ? 'View table' : 'View game'}
                        </button>
                      </div>
                    </div>
                  )}

                  <SearchBar
                    open={searchOpen}
                    query={searchQuery}
                    matchCount={searchMatchIds.length}
                    activeMatchIndex={searchMatchIdx}
                    onQueryChange={setSearchQuery}
                    onPrev={() =>
                      setSearchMatchIdx((i) =>
                        searchMatchIds.length
                          ? (i - 1 + searchMatchIds.length) % searchMatchIds.length
                          : 0
                      )
                    }
                    onNext={() =>
                      setSearchMatchIdx((i) =>
                        searchMatchIds.length ? (i + 1) % searchMatchIds.length : 0
                      )
                    }
                    onClose={() => {
                      setSearchOpen(false)
                      setSearchQuery('')
                    }}
                  />

                  <div className="ag-chat-content">
                    <div ref={setGameChatDock} className="ag-game-chat-slot" />

                    <MessageStream
                      isMobileViewport={isMobileViewport}
                      engine={engine}
                      searchQuery={searchOpen ? searchQuery : ''}
                      activeSearchMessageId={activeSearchMessageId}
                      onReply={handleReply}
                      onReact={handleReact}
                      onReplyServer={handleReplyServer}
                      onReactServer={handleReactServer}
                      canEditMessage={engine.servers.canEditMessage}
                      canDeleteMessage={engine.servers.canDeleteMessage}
                      onEditMessage={engine.servers.editMessage}
                      editingMessageId={editingMessageId}
                      onSetEditingMessageId={handleSetEditingMessageId}
                      onStepEditMessage={handleStepEditMessage}
                      onFinishEdit={handleFinishEdit}
                      onInspectPeer={setInspectedPeer}
                      onStartDm={handleOpenDm}
                      onMentionPeer={handleMentionPeer}
                      onTuneChannel={handleTuneChannel}
                      onClickMention={handleClickInlineMention}
                      onLocateMe={() => void handleLocateMe()}
                      onExpandRadar={handleExpandRadar}
                      onOpenServerSettings={handleOpenServerSettings}
                      onOpenLightbox={setLightboxImage}
                      onOpenZap={handleOpenZap}
                      onClaimCashuToken={handleClaimCashuToken}
                    />
                  </div>

                  <Composer
                    engine={engine}
                    externalDraftToken={externalDraftToken}
                    focusToken={composerFocusToken}
                    isMutedInActiveServer={engine.servers.isMutedInActiveServer}
                    canSendMessage={
                      engine.activeView.type !== 'server' ||
                      engine.servers.myPermissions.sendMessages
                    }
                    onSent={(isEncrypted) => bitchatAudio.play(isEncrypted ? 'dm' : 'send')}
                    onEditPreviousMessage={handleEditPreviousFromComposer}
                  />
                </main>

                {/* Dimmed Interactive Scrim behind Mobile Right Slide-Out User List Tray */}
                <div
                  className={`ag-right-drawer-scrim ${mobileUserListOpen ? 'active' : ''} ${isSwipingRight ? 'is-swiping' : ''}`}
                  onClick={() => setMobileUserListOpen(false)}
                  aria-hidden="true"
                />

                {/* Right Pane (Desktop User List) / Interactive Swipe-Left Slide-Out Tray (Mobile <868px) */}
                <div
                  className={`ag-users-col ${mobileUserListOpen ? 'open' : ''} ${isSwipingRight ? 'is-swiping' : ''}`}
                  aria-hidden={
                    isMobileViewport && !mobileUserListOpen && !isSwipingRight ? true : undefined
                  }
                >
                  <UserListPane
                    engine={engine}
                    roomRoster={roomRoster}
                    collapsed={userListCollapsed}
                    onCloseMobile={() => setMobileUserListOpen(false)}
                    onInspectPeer={setInspectedPeer}
                    onStartDm={handleOpenDm}
                    onMentionPeer={handleMentionPeer}
                    onEditPeerNote={handleOpenPeerNote}
                    onOpenZap={handleOpenZap}
                    onOpenAmailCompose={({ pubkey, nickname }) =>
                      handleOpenAmailCompose(pubkey, nickname)
                    }
                    onPlaySound={playSound}
                  />
                </div>
              </>
            )}
          </>
        )}

        {/* Clean Chat / Room / Server Info Slide-Over Sheet (Lazy loaded on open) */}
        {roomInfoOpen && (
          <Suspense fallback={null}>
            <RoomInfoSheet
              open={roomInfoOpen}
              swipeProgress={undefined}
              isSwiping={false}
              inShell={isMobileViewport}
              engine={engine}
              roomRoster={roomRoster}
              onClose={() => setRoomInfoOpen(false)}
              onInspectPeer={setInspectedPeer}
              onStartDm={handleOpenDm}
              onCloseDmThread={handleCloseDmThread}
              onTuneChannel={handleTuneChannel}
              onExpandRadar={handleExpandRadar}
              onOpenServerSettings={handleOpenServerSettings}
              onExportTranscript={handleExport}
              onLeftServer={handleLeftServer}
              onShowQr={setQrShareTarget}
              onOpenScanner={handleOpenScanner}
              onOpenZap={handleOpenZap}
              onPlaySound={playSound}
            />
          </Suspense>
        )}

        {/* Mobile In-Shell Map & Settings Overlays (Sit above Always-Present Pannable Bottom Bar) */}
        {isMobileViewport && radarExpanded && (
          <Suspense fallback={null}>
            <ExpandedRadarModal
              open={radarExpanded}
              inShell={true}
              bitchatEnabled={bitchatEnabled}
              engine={engine}
              onClose={() => setRadarExpanded(false)}
              onTuneChannel={handleTuneChannel}
              onPlaySound={playSound}
            />
          </Suspense>
        )}
        {isMobileViewport && settingsState.open && (
          <Suspense fallback={null}>
            <SettingsModal
              open={settingsState.open}
              inShell={true}
              engine={engine}
              pwa={pwa}
              initialTab={settingsState.tab}
              notificationsOnly={settingsState.notificationsOnly}
              onClose={() => setSettingsState((prev) => ({ ...prev, open: false }))}
              onOpenInstall={handleOpenInstall}
              onShowQr={setQrShareTarget}
              onOpenScanner={handleOpenScanner}
              onPlaySound={playSound}
            />
          </Suspense>
        )}
      </div>

      {isMobileViewport && (
        <MobileTabBar
          workspace={workspace}
          activeTab={mobileNavActiveTab}
          agoraUnread={engine.agora.unreadNotificationCount}
          bitchatEnabled={bitchatEnabled}
          bitchatUnread={bitchatEnabled ? engine.totalGeoUnread : 0}
          bitchatMentions={bitchatEnabled ? engine.totalGeoMentions : 0}
          dmUnread={engine.totalDmUnread}
          serverUnread={engine.servers.totalServerUnread}
          serverMentions={engine.servers.totalServerMentions}
          mailUnread={engine.amail.unreadInboxCount}
          aggregateOnline={engine.aggregate.onlineAuthorizedCount}
          aggregateUpdates={engine.aggregate.outdatedHostCount}
          settingsActive={settingsState.open && !settingsState.notificationsOnly}
          onOpenSearch={handleOpenCommandPalette}
          onOpenNotificationOptions={offerNotificationOptions ? handleOpenNotificationOptions : undefined}
          onSelectAgora={() => {
            bitchatAudio.play('click')
            handleSelectAgora()
          }}
          onSelectTab={handleMobileSelectTab}
          onSelectMail={() => {
            bitchatAudio.play('click')
            handleOpenAmail('inbox')
          }}
          onSelectWallet={() => {
            bitchatAudio.play('click')
            handleOpenWallet({ tab: 'overview' })
          }}
          onSelectAggregate={() => {
            bitchatAudio.play('click')
            handleOpenAggregate()
          }}
          onOpenSettings={() => {
            bitchatAudio.play('click')
            handleOpenSettings()
          }}
        />
      )}

      {/* Desktop Unified Calm Settings Modal (Lazy loaded on open) */}
      {!isMobileViewport && settingsState.open && (
        <Suspense fallback={null}>
          <SettingsModal
            open={settingsState.open}
            inShell={false}
            engine={engine}
            pwa={pwa}
            initialTab={settingsState.tab}
            notificationsOnly={settingsState.notificationsOnly}
            onClose={() => setSettingsState((prev) => ({ ...prev, open: false }))}
            onOpenInstall={handleOpenInstall}
            onShowQr={setQrShareTarget}
            onOpenScanner={handleOpenScanner}
            onPlaySound={playSound}
          />
        </Suspense>
      )}

      {/* Peer Profile & Moderation Modal */}
      {inspectedPeer && (
        <Suspense fallback={null}>
          <PeerInspectorModal
            peer={inspectedPeer}
            engine={engine}
            onClose={() => setInspectedPeer(null)}
            onStartDm={handleOpenDm}
            onMentionPeer={handleMentionPeer}
            onOpenZap={handleOpenZap}
            onOpenAgoraProfile={(pubkey) => {
              setInspectedPeer(null)
              handleSelectWorkspace('agora')
              engine.agora.closeThread()
              engine.agora.openProfile(pubkey)
            }}
          />
        </Suspense>
      )}

      {/* Desktop Full-Screen Expandable Geohash Map Modal */}
      {!isMobileViewport && radarExpanded && (
        <Suspense fallback={null}>
          <ExpandedRadarModal
            open={radarExpanded}
            inShell={false}
            bitchatEnabled={bitchatEnabled}
            engine={engine}
            onClose={() => setRadarExpanded(false)}
            onTuneChannel={handleTuneChannel}
            onPlaySound={playSound}
          />
        </Suspense>
      )}

      {/* PWA Install Guide / Native Install Modal */}
      {installModalOpen && (
        <Suspense fallback={null}>
          <PwaInstallModal
            open={installModalOpen}
            pwa={pwa}
            onClose={() => setInstallModalOpen(false)}
            onPlaySound={playSound}
          />
        </Suspense>
      )}

      {/* Create / Join / Explore Servers Hub Modal */}
      {serverHubState.open && (
        <Suspense fallback={null}>
          <ServerHubModal
            open={serverHubState.open}
            initialTab={serverHubState.tab}
            servers={engine.servers}
            engine={engine}
            onClose={closeServerHub}
            onJoinedServer={handleJoinedServer}
            onShowQr={setQrShareTarget}
            onOpenScanner={handleOpenScanner}
            onPlaySound={playSound}
          />
        </Suspense>
      )}

      {/* Server Settings, Invite & Moderation Modal */}
      {settingsServer && (
        <Suspense fallback={null}>
          <ServerSettingsModal
            server={settingsServer}
            initialTab={serverSettingsState.tab}
            engine={engine}
            servers={engine.servers}
            onClose={() => setServerSettingsState({ serverId: null, tab: 'overview' })}
            onLeftServer={handleLeftServer}
            onShowQr={setQrShareTarget}
            onOpenScanner={handleOpenScanner}
            onPlaySound={playSound}
          />
        </Suspense>
      )}

      {/* Quick Switcher & Command Palette (Cmd+K) */}
      {cmdkOpen && (
        <Suspense fallback={null}>
          <CommandPalette
            open={cmdkOpen}
            engine={engine}
            onClose={() => setCmdkOpen(false)}
            onTuneChannel={handleTuneChannel}
            onOpenDm={handleOpenDm}
            onSelectServerChannel={handleSelectServerChannel}
            onOpenServerHub={handleOpenServerHub}
            onExpandRadar={handleExpandRadar}
            onLocateMe={() => void handleLocateMe()}
            onOpenRoomInfo={handleOpenRoomInfo}
            onOpenSettings={handleOpenSettings}
            onOpenAgora={handleSelectAgora}
            onSelectBitchat={handleSelectBitchat}
            onSelectPeople={handleSelectPeople}
            onSelectGroups={handleSelectGroups}
            onOpenAmail={handleOpenAmail}
            onOpenWallet={handleOpenWallet}
            onOpenAggregate={handleOpenAggregate}
            onToggleSound={handleToggleSound}
            onRunCommand={handleRunCommand}
            onExport={handleExport}
            onShowQr={setQrShareTarget}
            onOpenScanner={handleOpenScanner}
            onResolvedShareTarget={handleResolvedShareTarget}
            pwa={pwa}
            onOpenInstall={handleOpenInstall}
          />
        </Suspense>
      )}

      {/* Fullscreen Image Lightbox Viewer */}
      {lightboxImage && (
        <Suspense fallback={null}>
          <ImageLightboxModal
            payload={lightboxImage}
            onClose={() => setLightboxImage(null)}
          />
        </Suspense>
      )}

      {/* Shareable QR Code Modal (DMs & Community Invites) */}
      {qrShareTarget && (
        <Suspense fallback={null}>
          <QrShareModal target={qrShareTarget} onClose={() => setQrShareTarget(null)} />
        </Suspense>
      )}

      {/* Camera / Image QR Code Scanner Modal (DMs & Community Invites) */}
      {qrScannerOpen && (
        <Suspense fallback={null}>
          <QrScannerModal
            open={qrScannerOpen}
            onClose={() => setQrScannerOpen(false)}
            onResolved={handleResolvedShareTarget}
          />
        </Suspense>
      )}

      {/* Incoming Encrypted P2P Call Offer Takeover / Card */}
      {engine.calls.incomingCall && (
        <IncomingCallBanner
          incoming={engine.calls.incomingCall}
          callerAvatarUrl={engine.getProfilePicture(engine.calls.incomingCall.callerPubkey)}
          mode="dm"
          isRinging={engine.notifications.isRinging}
          isRingMuted={engine.notifications.isRingMuted}
          isStandalonePwa={pwa.isInstalled}
          onMuteRing={engine.notifications.muteCurrentRing}
          onAcceptAudio={() => {
            const offer = engine.calls.incomingCall
            if (offer) {
              setWorkspace('chat')
              engine.openDmThread(offer.callerPubkey, offer.callerNickname)
              setListTab('dms')
              setMobileScreen('chat')
            }
            void engine.calls.acceptIncomingCall('audio')
          }}
          onAcceptVideo={() => {
            const offer = engine.calls.incomingCall
            if (offer) {
              setWorkspace('chat')
              engine.openDmThread(offer.callerPubkey, offer.callerNickname)
              setListTab('dms')
              setMobileScreen('chat')
            }
            void engine.calls.acceptIncomingCall('video')
          }}
          onDecline={() => {
            bitchatAudio.play('call-leave')
            engine.calls.declineIncomingCall()
          }}
        />
      )}

      {/* Lightning Zap Modal */}
      {zapTarget && (
        <Suspense fallback={null}>
          <ZapModal
            target={zapTarget}
            onClose={() => setZapTarget(null)}
            wallet={zapModalWallet}
            zaps={zapModalZaps}
            onOpenWallet={handleOpenWallet}
          />
        </Suspense>
      )}

      {/* Global Trust Peer Security Warning Confirmation Dialog */}
      <TrustConfirmModal
        request={engine.pendingTrustRequest}
        avatarUrl={
          engine.pendingTrustRequest
            ? engine.getProfilePicture(engine.pendingTrustRequest.pubkey)
            : undefined
        }
        onConfirm={engine.confirmPendingTrust}
        onCancel={engine.cancelPendingTrust}
      />

      {/* Global Untrusted External Link Confirmation Warning Modal */}
      <UntrustedLinkModal />

      {/* Global Mandatory P2P Torrent Download Confirmation Disclaimer Modal */}
      <TorrentDownloadModal
        request={engine.torrents.pendingDownloadRequest}
        avatarUrl={
          engine.torrents.pendingDownloadRequest
            ? engine.getProfilePicture(engine.torrents.pendingDownloadRequest.senderPubkey)
            : undefined
        }
        onConfirm={engine.torrents.confirmPendingDownload}
        onCancel={engine.torrents.cancelPendingDownload}
      />

      <TorrentSaveFilesModal
        key={engine.torrents.pendingSaveShareId}
        share={engine.torrents.pendingSaveShareId ? engine.torrents.getShare(engine.torrents.pendingSaveShareId) : undefined}
        onPrepare={engine.torrents.prepareLocalFile}
        onClose={engine.torrents.closePendingSave}
      />

      {/* Global P2P File Shares Manager Modal */}
      <TorrentSharesModal
        open={engine.torrents.sharesModalOpen}
        torrents={engine.torrents}
        onClose={() => engine.torrents.setSharesModalOpen(false)}
      />

      {/* Universal Delete Private Chat Confirmation Modal */}
      {pendingDeleteDm &&
        typeof document !== 'undefined' &&
        createPortal(
          <div
            className="ag-inline-dialog-backdrop"
            onClick={() => setPendingDeleteDm(null)}
          >
            <div
              className="ag-inline-dialog"
              role="alertdialog"
              aria-modal="true"
              aria-labelledby="ag-delete-dm-title"
              aria-describedby="ag-delete-dm-desc"
              onClick={(e) => e.stopPropagation()}
            >
              <div className="ag-inline-dialog-head">
                <div className="ag-inline-dialog-emblem danger" aria-hidden="true">
                  <Trash2 size={18} />
                </div>
                <div className="ag-inline-dialog-title-wrap">
                  <h2 id="ag-delete-dm-title" className="ag-inline-dialog-title">
                    Delete private chat?
                  </h2>
                </div>
                <button
                  type="button"
                  className="ag-circle-btn ag-inline-dialog-close"
                  onClick={() => setPendingDeleteDm(null)}
                  aria-label="Cancel"
                >
                  <X size={16} />
                </button>
              </div>

              <p id="ag-delete-dm-desc" className="ag-inline-dialog-body">
                Remove your conversation with <strong>{pendingDeleteDm.displayName}</strong> from
                this device?
                {pendingDeleteDm.isTrusted ? ' They will remain in Trusted Friends.' : ''}
              </p>

              <div className="ag-inline-dialog-actions">
                <button
                  ref={deleteDmCancelBtnRef}
                  type="button"
                  className="ag-inline-dialog-btn secondary"
                  onClick={() => setPendingDeleteDm(null)}
                >
                  Cancel
                </button>
                <button
                  type="button"
                  className="ag-inline-dialog-btn danger"
                  onClick={handleConfirmDeleteDm}
                >
                  Delete Chat
                </button>
              </div>
            </div>
          </div>,
          document.body
        )}

      {/* Sleek Borderless People Private Note Editor Modal */}
      {noteEditorPeer &&
        typeof document !== 'undefined' &&
        createPortal(
          <div
            className="ag-inline-dialog-backdrop"
            onClick={() => setNoteEditorPeer(null)}
          >
            <div
              className="ag-inline-dialog ag-note-dialog"
              role="dialog"
              aria-modal="true"
              aria-labelledby="ag-peer-note-title"
              onClick={(e) => e.stopPropagation()}
            >
              <div className="ag-inline-dialog-head">
                <AvatarImg
                  pubkey={noteEditorPeer.pubkey}
                  pictureUrl={engine.getProfilePicture(noteEditorPeer.pubkey)}
                  alt=""
                  className="ag-note-dialog-avatar"
                />
                <div className="ag-inline-dialog-title-wrap">
                  <h2 id="ag-peer-note-title" className="ag-inline-dialog-title truncate">
                    {noteEditorPeer.displayHandle}
                  </h2>
                  <span className="ag-note-dialog-sub">Private note</span>
                </div>
                <button
                  type="button"
                  className="ag-circle-btn ag-inline-dialog-close"
                  onClick={() => setNoteEditorPeer(null)}
                  aria-label="Close"
                >
                  <X size={16} />
                </button>
              </div>

              <textarea
                ref={noteTextareaRef}
                rows={3}
                maxLength={400}
                className="ag-note-modal-textarea"
                placeholder="Private note…"
                aria-label={`Private note for ${noteEditorPeer.displayHandle}`}
                value={noteDraft}
                onChange={(e) => setNoteDraft(e.target.value)}
                onKeyDown={(e) => {
                  if ((e.metaKey || e.ctrlKey) && e.key === 'Enter') {
                    e.preventDefault()
                    handleSavePeerNote()
                  }
                }}
              />

              <div className="ag-note-dialog-footer">
                <div className="ag-note-dialog-left">
                  <span className="ag-note-dialog-count tabular">{noteDraft.length}/400</span>
                  {(noteDraft.trim().length > 0 ||
                    Boolean(engine.peerNotes[noteEditorPeer.pubkey.toLowerCase()])) && (
                    <button
                      type="button"
                      className="ag-note-dialog-clear"
                      onClick={handleClearPeerNote}
                    >
                      Clear
                    </button>
                  )}
                </div>
                <div className="ag-inline-dialog-actions">
                  <button
                    type="button"
                    className="ag-inline-dialog-btn secondary"
                    onClick={() => setNoteEditorPeer(null)}
                  >
                    Cancel
                  </button>
                  <button
                    type="button"
                    className="ag-inline-dialog-btn primary"
                    onClick={handleSavePeerNote}
                  >
                    Save
                  </button>
                </div>
              </div>
            </div>
          </div>,
          document.body
        )}

      {/* Subtle On-Device Safety Filter Loading / Ready Floating Popup */}
      {cfPopupState && (
        <div
          className={`ag-cf-status-popup is-${cfPopupState}`}
          role="status"
          aria-live="polite"
        >
          {cfPopupState === 'loading' ? (
            <Loader2 size={14} className="ag-cf-popup-icon ag-spin" aria-hidden="true" />
          ) : cfPopupState === 'ready' ? (
            <ShieldCheck size={14} className="ag-cf-popup-icon" aria-hidden="true" />
          ) : (
            <ShieldAlert size={14} className="ag-cf-popup-icon" aria-hidden="true" />
          )}

          <span className="ag-cf-popup-text truncate">
            {cfPopupState === 'loading'
              ? cfPct > 0 && cfPct < 100
                ? `Loading safety filter · ${cfPct}%`
                : 'Loading safety filter…'
              : cfPopupState === 'ready'
                ? 'Safety filter ready'
                : 'Safety filter unavailable'}
          </span>

          {cfPopupState === 'ready' && cfRuntimeLabel && (
            <span className="ag-cf-popup-tag">{cfRuntimeLabel}</span>
          )}

          {cfPopupState === 'error' && (
            <button
              type="button"
              className="ag-cf-popup-retry"
              onClick={() => {
                setCfPopupDismissed(false)
                void engine.contentFilter.preloadModel({ silent: true })
              }}
            >
              Retry
            </button>
          )}

          <button
            type="button"
            className="ag-cf-popup-dismiss"
            onClick={() => {
              setCfPopupDismissed(true)
              setCfReadyVisible(false)
            }}
            aria-label="Dismiss safety filter notification"
            title="Dismiss"
          >
            <X size={13} />
          </button>
        </div>
      )}

      {(activeCall || engine.transcription.endedCallTranscript || hasAnyActiveGame) && (
        <ActivityStages engine={engine} expanded={callExpanded} onSetExpanded={setCallExpanded}
          compactFloating={callCompactFloating} floatingContext={callFloatingContext}
          gameChatDock={inChatRoomMain ? gameChatDock : null}
          allowBackgroundGameLinks={!isMobileViewport || mobileScreen !== 'list'} onRequestGameChat={handleOpenGameChat}
          dockContainer={inChatRoomMain ? callDockSlotEl : null} onInspectPeer={setInspectedPeer}
          onOpenDm={handleOpenDm} onReturnToCall={handleReturnToActiveCall} onPlaySound={playSound} />
      )}

      {/* Lazy-Loaded Context-Scoped Game Setup Launcher Modal */}
      {gameSetupOpen && (
        <Suspense fallback={null}>
          <GameSetupModal
            open={gameSetupOpen}
            scope={currentGameScope}
            targetLabel={currentGameTargetLabel}
            hasActiveGameInScope={hasActiveGameInCurrentScope}
            onClose={() => setGameSetupOpen(false)}
            onStartChess={handleStartChessFromModal}
            onStartGo={handleStartGoFromModal}
            onStartPoker={handleStartPokerFromModal}
            onStartMafia={handleStartMafiaFromModal}
            onStartQuickdraw={handleStartQuickdrawFromModal}
            onResumeExisting={handleResumeExistingGame}
          />
        </Suspense>
      )}

      {/* Non-Blocking Notifications */}
      <ToastStack toasts={engine.toasts} onDismiss={engine.dismissToast} />
    </div>
    <EmojiAutocompleteOverlay />
    </ContextMenuProvider>
    </ContentFilterProvider>
  )
}

export default App
