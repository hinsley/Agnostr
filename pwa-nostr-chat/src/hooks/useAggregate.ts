import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { generateSecretKey, getPublicKey, type Event as NostrEvent } from 'nostr-tools'
import type {
  AggregateActiveSession,
  AggregateAndroidHostState,
  AggregateComboName,
  AggregateDisplayInfo,
  AggregateEngine,
  AggregateGuestInviteLink,
  AggregateHostDevice,
  AggregateHostUpdateState,
  AggregateIncomingGuestInvite,
  AggregateInstallCommands,
  AggregateOs,
  AggregatePairingSession,
  AggregateQualityPreset,
  AggregateSessionStats,
  AggregateSettingsPatch,
  AggregateSyncedSettings,
  AggregateVirtualDisplaySpec,
} from '../types/aggregate.ts'
import type { TurnServerConfig } from '../types/calls.ts'
import type { ToastLevel } from '../types/protocol.ts'
import {
  AGGREGATE_ACCESSIBILITY_MISSING_CAPABILITY,
  AGGREGATE_DC_CONTROL,
  AGGREGATE_DC_POINTER,
  AGGREGATE_DEFAULT_RELAYS,
  AGGREGATE_DIR_HOST_TO_OWNER,
  AGGREGATE_DIR_OWNER_TO_HOST,
  AGGREGATE_GUEST_INVITE_CAPABILITY,
  AGGREGATE_HOSTS_D_TAG,
  AGGREGATE_MAX_CLIPBOARD_LEN,
  AGGREGATE_MAX_TEXT_INPUT_LEN,
  AGGREGATE_PAIRING_TTL_MS,
  AGGREGATE_PRESENCE_TTL_MS,
  AGGREGATE_REMOTE_UPDATE_CAPABILITY,
  AGGREGATE_SCREEN_RECORDING_MISSING_CAPABILITY,
  AGGREGATE_SIGNAL_TAG,
  AGGREGATE_VIRTUAL_DISPLAY_CAPABILITY,
  buildAggregateSignalTemplate,
  buildAuthorizedHostsSyncTemplate,
  buildGuestInviteUrl,
  buildInstallCommands,
  buildManualUpdateCommand,
  clamp01,
  clearCachedAggregateSyncState,
  computeNip44ConversationKey,
  createDefaultAggregateSettings,
  decryptAggregatePacket,
  deriveAggregateSessionKey,
  encryptAggregatePacket,
  extractSdpDtlsFingerprints,
  generateGuestInviteSecret,
  generatePairToken,
  generateSessionId,
  generateSessionNonce,
  getQualityParams,
  isHex64,
  isNewerHostVersion,
  KIND_AGGREGATE_HOST_LIST,
  KIND_AGGREGATE_SIGNAL,
  LATEST_AGGREGATE_HOST_VERSION,
  loadCachedAggregateSyncState,
  mergeAggregateSyncState,
  PacketReplayGuard,
  parseAggregateSignalEvent,
  parseAuthorizedHostsSyncEvent,
  parseGuestInviteFromUrlOrHash,
  sanitizeRemovedHosts,
  sanitizeVirtualDisplaySpec,
  saveCachedAggregateSyncState,
  verifyPairingProof,
  type AggregateControlMessage,
  type AggregateIceCandidatePayload,
  type AggregatePresencePayload,
  type AggregateSignalPayload,
  type CachedAggregateSyncState,
  type StoredAggregateHostRecord,
} from '../lib/aggregateProtocol.ts'
import {
  AgnostrAggregateHost,
  AndroidAggregateHostRuntime,
  clearAndroidHostStorage,
  isAndroidAggregateHostSupported,
} from '../lib/androidAggregateHost.ts'
import { normalizeRelayUrl } from '../lib/geoRelays.ts'
import {
  decodePubkeyInput,
  encodeNpubSafe,
  type IdentityManager,
  type SigningKeyMaterial,
} from '../lib/identity.ts'
import type { RelayPool } from '../lib/relayPool.ts'
import { buildIceServers } from '../lib/webrtcMesh.ts'
import { SshAccessRequests } from '../lib/aggregateSsh.ts'
import { CloudHostTransport } from '../lib/cloudHostTransport.ts'

export interface UseAggregateOptions {
  relayPool: RelayPool
  identityManager: IdentityManager
  masterPubkey: string
  customRelays: readonly string[]
  turnConfig: TurnServerConfig | null
  pushToast?: (level: ToastLevel, title: string, detail?: string) => void
}

interface LivePresenceEntry {
  hostPubkey: string
  deviceId: string
  name: string
  os: AggregateOs
  arch: string
  version: string
  displays: AggregateDisplayInfo[]
  capabilities: string[]
  busy: boolean
  lastSeenAt: number
}

interface ActiveRtcRuntime {
  sessionId: string
  hostPubkey: string
  sessionMaterial: SigningKeyMaterial
  isEphemeralSessionKey: boolean
  guestSigUnsub: (() => void) | null
  guestEoseTimer: number | null
  guestEoseResolve: (() => void) | null
  relaysOverride?: string[]
  clientNonce: string
  conversationKey: Uint8Array
  aesKey: CryptoKey | null
  pc: RTCPeerConnection
  controlDc: RTCDataChannel | null
  pointerDc: RTCDataChannel | null
  txSeq: bigint
  controlSendQueue: Promise<void>
  controlReplayGuard: PacketReplayGuard
  pointerReplayGuard: PacketReplayGuard
  remoteDescriptionSet: boolean
  pendingRemoteIce: AggregateIceCandidatePayload[]
  outboundIceBuffer: AggregateIceCandidatePayload[]
  outboundIceTimer: number | null
  connectTimeoutTimer: number | null
  reconnectGraceTimer: number | null
  statsIntervalTimer: number | null
  pingIntervalTimer: number | null
  keyframeFollowUpTimer: number | null
  keyframeNudgeCount: number
  virtualDisplayBusyTimer: number | null
  pointerThrottleTimer: number | null
  queuedPointerMove: { x: number; y: number } | null
  lastPointerSentAt: number
  lastVideoBytes: number
  lastVideoTimestamp: number
  lastFramesDecoded: number
  fallbackFrameTimestamps: number[]
  closed: boolean
}

const MAX_SEEN_SIGNAL_IDS = 500
const MAX_PENDING_REMOTE_ICE = 96
const ICE_BATCH_FLUSH_MS = 80
const CONNECT_HANDSHAKE_TIMEOUT_MS = 22_000
const GUEST_RELAY_EOSE_TIMEOUT_MS = 3_500
const RECONNECT_GRACE_TIMEOUT_MS = 12_000
const STATS_POLL_INTERVAL_MS = 2_000
const PING_INTERVAL_MS = 6_000
const PRESENCE_SWEEP_INTERVAL_MS = 15_000
const POINTER_MOVE_INTERVAL_MS = 16
const AGGREGATE_LOCAL_HOSTS_STORAGE_KEY = 'agnostr:v1:aggregate_local_hosts'

function loadLocalHostPubkeys(): Set<string> {
  try {
    const raw = localStorage.getItem(AGGREGATE_LOCAL_HOSTS_STORAGE_KEY)
    if (!raw) return new Set()
    const parsed = JSON.parse(raw) as unknown
    if (!Array.isArray(parsed)) return new Set()
    const out = new Set<string>()
    for (const item of parsed) {
      if (typeof item === 'string' && isHex64(item)) {
        out.add(item.trim().toLowerCase())
        if (out.size >= 64) break
      }
    }
    return out
  } catch {
    return new Set()
  }
}

function saveLocalHostPubkeys(pubkeys: ReadonlySet<string>): void {
  try {
    const list = Array.from(pubkeys)
      .filter((pk) => isHex64(pk))
      .map((pk) => pk.toLowerCase())
      .slice(0, 64)
    localStorage.setItem(AGGREGATE_LOCAL_HOSTS_STORAGE_KEY, JSON.stringify(list))
  } catch {
    // Ignore storage quota errors
  }
}

function clearLocalHostPubkeys(): void {
  try {
    localStorage.removeItem(AGGREGATE_LOCAL_HOSTS_STORAGE_KEY)
  } catch {
    // Ignore storage errors
  }
}

function isDesktopBrowserDefault(): boolean {
  if (typeof window === 'undefined') return true
  const isTouchPhoneOrTablet =
    typeof window.matchMedia === 'function' &&
    window.matchMedia('(pointer: coarse)').matches &&
    window.innerWidth <= 900
  return !isTouchPhoneOrTablet
}

const HOST_UPDATE_TIMEOUT_MS = 5 * 60 * 1000
const GUEST_INVITE_ACK_TIMEOUT_MS = 12_000

const INITIAL_SESSION_STATS: AggregateSessionStats = {
  rttMs: null,
  fps: null,
  bitrateKbps: null,
  transport: 'connecting',
  codec: null,
  dtlsFingerprintVerified: false,
  e2eeCipher: 'DTLS-SRTP + AES-256-GCM',
}

function makeInitialAndroidHostState(): AggregateAndroidHostState {
  return {
    supported: isAndroidAggregateHostSupported(),
    enabled: false,
    capturing: false,
    accessibilityEnabled: false,
    hostPubkey: null,
    hostNpub: null,
    deviceName: 'Android Phone',
    width: 1080,
    height: 2400,
    activeClientCount: 0,
    error: null,
  }
}

function compareAggregateHosts(a: AggregateHostDevice, b: AggregateHostDevice): number {
  if (a.online !== b.online) return a.online ? -1 : 1
  const nameA = (a.customLabel || a.name).trim()
  const nameB = (b.customLabel || b.name).trim()
  const byName = nameA.localeCompare(nameB, undefined, { sensitivity: 'base', numeric: true })
  if (byName !== 0) return byName
  return a.hostPubkey.localeCompare(b.hostPubkey)
}

function makeDefaultHostDevice(
  record: StoredAggregateHostRecord,
  live: LivePresenceEntry | undefined,
  nowMs: number,
  isLocalMachine: boolean,
  latestHostVersion: string,
  updateState: AggregateHostUpdateState | null
): AggregateHostDevice {
  const lastSeenAt = Math.max(record.lastSeenAt, live?.lastSeenAt ?? 0)
  const online = Boolean(live && nowMs - live.lastSeenAt <= AGGREGATE_PRESENCE_TTL_MS)
  const version = live?.version || record.version
  const os = live?.os && live.os !== 'unknown' ? live.os : record.os
  const capabilities =
    live && live.capabilities.length > 0 ? live.capabilities : record.capabilities
  return {
    hostPubkey: record.hostPubkey,
    hostNpub: encodeNpubSafe(record.hostPubkey),
    deviceId: live?.deviceId || record.deviceId,
    name: live?.name || record.name,
    ...(record.customLabel ? { customLabel: record.customLabel } : {}),
    os,
    arch: live?.arch || record.arch,
    version,
    displays: live && live.displays.length > 0 ? live.displays : record.displays,
    capabilities,
    online,
    busy: online ? Boolean(live?.busy) : false,
    authorized: true,
    isLocalMachine,
    // Android hosts ship with the app and cannot install desktop binaries.
    updateAvailable: os !== 'android' && isNewerHostVersion(version, latestHostVersion),
    supportsRemoteUpdate: capabilities.includes(AGGREGATE_REMOTE_UPDATE_CAPABILITY),
    supportsGuestInvite: capabilities.includes(AGGREGATE_GUEST_INVITE_CAPABILITY),
    supportsVirtualDisplay: capabilities.includes(AGGREGATE_VIRTUAL_DISPLAY_CAPABILITY),
    screenRecordingMissing: capabilities.includes(AGGREGATE_SCREEN_RECORDING_MISSING_CAPABILITY),
    accessibilityMissing: capabilities.includes(AGGREGATE_ACCESSIBILITY_MISSING_CAPABILITY),
    updateState,
    lastSeenAt,
    addedAt: record.addedAt,
  }
}

export function useAggregate(options: UseAggregateOptions): AggregateEngine {
  const { relayPool, identityManager, masterPubkey, customRelays, turnConfig } = options

  const myPubkey = useMemo(
    () => (masterPubkey || identityManager.getMasterKeyMaterial().pubkey).trim().toLowerCase(),
    [identityManager, masterPubkey]
  )
  const myNpub = useMemo(() => encodeNpubSafe(myPubkey), [myPubkey])

  const myPubkeyRef = useRef<string>(myPubkey)
  myPubkeyRef.current = myPubkey
  const prevPubkeyRef = useRef<string>(myPubkey)

  const turnConfigRef = useRef<TurnServerConfig | null>(turnConfig)
  turnConfigRef.current = turnConfig

  const pushToastRef = useRef(options.pushToast)
  pushToastRef.current = options.pushToast

  const relays = useMemo(() => {
    const out = new Set<string>()
    for (const raw of customRelays) {
      const clean = normalizeRelayUrl(raw)
      if (clean && clean.startsWith('wss://')) out.add(clean)
    }
    for (const r of AGGREGATE_DEFAULT_RELAYS) out.add(r)
    return Array.from(out).slice(0, 10)
  }, [customRelays])
  const relaysRef = useRef<string[]>(relays)
  relaysRef.current = relays

  const [extraGuestRelays, setExtraGuestRelays] = useState<string[]>([])
  const signalRelays = useMemo(
    () => Array.from(new Set([...relays, ...extraGuestRelays])).slice(0, 14),
    [relays, extraGuestRelays]
  )
  const signalRelaysRef = useRef<string[]>(signalRelays)
  signalRelaysRef.current = signalRelays

  const [active, setActive] = useState(false)
  const activeRef = useRef(false)
  activeRef.current = active

  const initialSyncStateRef = useRef<CachedAggregateSyncState | null>(null)
  if (initialSyncStateRef.current === null) {
    initialSyncStateRef.current = loadCachedAggregateSyncState(myPubkey)
  }

  const [authorizedRecords, setAuthorizedRecords] = useState<StoredAggregateHostRecord[]>(
    () => initialSyncStateRef.current?.hosts ?? []
  )
  const authorizedRecordsRef = useRef<StoredAggregateHostRecord[]>(authorizedRecords)
  authorizedRecordsRef.current = authorizedRecords

  const removedHostsRef = useRef<Record<string, number>>(
    initialSyncStateRef.current?.removedHosts ?? {}
  )

  const [settings, setSettings] = useState<AggregateSyncedSettings>(
    () => initialSyncStateRef.current?.settings ?? createDefaultAggregateSettings()
  )
  const settingsRef = useRef<AggregateSyncedSettings>(settings)
  settingsRef.current = settings

  const syncUpdatedAtRef = useRef<number>(initialSyncStateRef.current?.updatedAt ?? 0)
  const [syncEpoch, setSyncEpoch] = useState(0)

  // Strictly device-local (NEVER synced via kind:30078) pubkeys belonging to this physical computer
  const [localHostPubkeys, setLocalHostPubkeys] = useState<string[]>(() =>
    Array.from(loadLocalHostPubkeys())
  )
  const localHostPubkeysSet = useMemo(() => new Set(localHostPubkeys), [localHostPubkeys])
  const localHostPubkeysRef = useRef<Set<string>>(localHostPubkeysSet)
  localHostPubkeysRef.current = localHostPubkeysSet

  const [livePresenceByPk, setLivePresenceByPk] = useState<Record<string, LivePresenceEntry>>({})
  const livePresenceRef = useRef<Record<string, LivePresenceEntry>>(livePresenceByPk)
  livePresenceRef.current = livePresenceByPk

  const [latestHostVersion, setLatestHostVersion] = useState<string>(LATEST_AGGREGATE_HOST_VERSION)
  const latestHostVersionRef = useRef<string>(latestHostVersion)
  latestHostVersionRef.current = latestHostVersion

  const [hostUpdateStates, setHostUpdateStates] = useState<
    Record<string, AggregateHostUpdateState>
  >({})
  const hostUpdateStatesRef = useRef<Record<string, AggregateHostUpdateState>>(hostUpdateStates)
  hostUpdateStatesRef.current = hostUpdateStates
  const updateTimersRef = useRef<Map<string, number>>(new Map())
  const [versionCheck, setVersionCheck] = useState(0)

  const [nowTick, setNowTick] = useState<number>(() => Date.now())
  const [refreshing, setRefreshing] = useState(false)
  const [pairingSession, setPairingSession] = useState<AggregatePairingSession | null>(null)
  const pairingSessionRef = useRef<AggregatePairingSession | null>(pairingSession)
  pairingSessionRef.current = pairingSession

  const [activeSession, setActiveSession] = useState<AggregateActiveSession | null>(null)
  const activeSessionRef = useRef<AggregateActiveSession | null>(activeSession)
  activeSessionRef.current = activeSession

  const [guestInvitesByHost, setGuestInvitesByHost] = useState<
    Record<string, AggregateGuestInviteLink[]>
  >({})
  const guestInvitesByHostRef = useRef<Record<string, AggregateGuestInviteLink[]>>(
    guestInvitesByHost
  )
  guestInvitesByHostRef.current = guestInvitesByHost
  const guestInviteAckTimersRef = useRef<Map<string, number>>(new Map())

  const [incomingGuestInvite, setIncomingGuestInvite] =
    useState<AggregateIncomingGuestInvite | null>(null)
  const incomingGuestInviteRef = useRef<AggregateIncomingGuestInvite | null>(incomingGuestInvite)
  incomingGuestInviteRef.current = incomingGuestInvite

  const [androidHost, setAndroidHost] = useState<AggregateAndroidHostState>(() =>
    makeInitialAndroidHostState()
  )
  const androidHostRuntimeRef = useRef<AndroidAggregateHostRuntime | null>(null)

  const rtcRef = useRef<ActiveRtcRuntime | null>(null)
  const handleParsedSignalRef = useRef<
    ((senderPubkey: string, payload: AggregateSignalPayload) => Promise<void>) | null
  >(null)
  const seenSignalIdsRef = useRef<Set<string>>(new Set())
  const seenSyncEventIdsRef = useRef<Set<string>>(new Set())
  const lastSyncCreatedAtSecRef = useRef<number>(0)
  const convergencePublishTimerRef = useRef<number | null>(null)
  const lastWakeSyncAtRef = useRef<number>(0)
  const refreshTimerRef = useRef<number | null>(null)
  const syncSubCancelRef = useRef<(() => void) | null>(null)

  const activate = useCallback(() => {
    setActive(true)
  }, [])

  const signAndPublishSignal = useCallback(
    async (
      targetPubkey: string,
      payload: AggregateSignalPayload,
      deviceId?: string,
      relaysOverride?: readonly string[],
      materialOverride?: SigningKeyMaterial
    ): Promise<boolean> => {
      try {
        const material = materialOverride ?? identityManager.getMasterKeyMaterial()
        const template = await buildAggregateSignalTemplate({
          targetPubkey,
          payload,
          senderMaterial: material,
          deviceId,
        })
        const signed = await identityManager.signEventWithMaterial(template, material)
        const targetRelays =
          relaysOverride && relaysOverride.length > 0
            ? Array.from(new Set([...relaysOverride, ...relaysRef.current])).slice(0, 14)
            : signalRelaysRef.current
        const res = await relayPool.publish(targetRelays, signed)
        return res.acceptedRelays.length > 0 || res.sentCount > 0
      } catch {
        return false
      }
    },
    [identityManager, relayPool]
  )

  const sshAccess = useMemo(() => new SshAccessRequests(
    host => myPubkey === myPubkeyRef.current &&
      authorizedRecordsRef.current.some(record => record.hostPubkey === host),
    async (host, payload) => {
      const material = identityManager.getMasterKeyMaterial()
      return material.pubkey === myPubkey && signAndPublishSignal(host, payload, undefined, undefined, material)
    }
  ), [identityManager, myPubkey, signAndPublishSignal])
  useEffect(() => () => sshAccess.close(), [sshAccess])

  const getProfileCloudKey = useCallback(async () => {
    const { deriveProfileCloudKey } = await import('../lib/cloudVault.ts')
    const material = identityManager.getMasterKeyMaterial()
    if (identityManager.getSignMode() === 'extension' && material.mode !== 'extension') {
      throw new Error('Connect your signing extension to identify this profile.')
    }
    return deriveProfileCloudKey(myPubkey, material)
  }, [identityManager, myPubkey])

  const cloud = useMemo(() => new CloudHostTransport({
    activate,
    authorize: (host) => myPubkey === myPubkeyRef.current &&
      authorizedRecordsRef.current.some((r) => r.hostPubkey === host),
    iceServers: () => buildIceServers(turnConfigRef.current),
    signal: async (host, payload) => myPubkey === myPubkeyRef.current &&
      signAndPublishSignal(host, payload),
  }), [activate, myPubkey, signAndPublishSignal])

  useEffect(() => () => cloud.closeAll(), [cloud])
  useEffect(() => cloud.closeUnauthorized(), [cloud, authorizedRecords])

  const publishSyncState = useCallback(
    async (nextState: CachedAggregateSyncState): Promise<void> => {
      const ownerPk = myPubkeyRef.current
      if (convergencePublishTimerRef.current !== null) {
        window.clearTimeout(convergencePublishTimerRef.current)
        convergencePublishTimerRef.current = null
      }
      authorizedRecordsRef.current = nextState.hosts
      removedHostsRef.current = nextState.removedHosts
      settingsRef.current = nextState.settings
      syncUpdatedAtRef.current = nextState.updatedAt
      setAuthorizedRecords(nextState.hosts)
      setSettings(nextState.settings)
      saveCachedAggregateSyncState(ownerPk, nextState)

      if (!isHex64(ownerPk)) return
      try {
        const material = identityManager.getMasterKeyMaterial()
        const createdAtSec = Math.max(
          Math.floor(Date.now() / 1000),
          lastSyncCreatedAtSecRef.current + 1
        )
        lastSyncCreatedAtSecRef.current = createdAtSec
        const template = await buildAuthorizedHostsSyncTemplate({
          material,
          hosts: nextState.hosts,
          removedHosts: nextState.removedHosts,
          settings: nextState.settings,
          updatedAt: nextState.updatedAt,
          createdAtSec,
        })
        const signed = await identityManager.signEventWithMaterial(template, material)
        seenSyncEventIdsRef.current.add(signed.id)
        if (seenSyncEventIdsRef.current.size > 128) {
          const first = seenSyncEventIdsRef.current.values().next().value
          if (typeof first === 'string') seenSyncEventIdsRef.current.delete(first)
        }
        await relayPool.publish(relaysRef.current, signed)
      } catch {
        // Local persistence still succeeded; remote sync will reconcile on next update
      }
    },
    [identityManager, relayPool]
  )

  const teardownRtc = useCallback(
    (notifyPeer: boolean, reason?: string) => {
      const rt = rtcRef.current
      if (!rt) return
      rtcRef.current = null
      rt.closed = true

      if (rt.outboundIceTimer !== null) window.clearTimeout(rt.outboundIceTimer)
      if (rt.connectTimeoutTimer !== null) window.clearTimeout(rt.connectTimeoutTimer)
      if (rt.reconnectGraceTimer !== null) window.clearTimeout(rt.reconnectGraceTimer)
      if (rt.statsIntervalTimer !== null) window.clearInterval(rt.statsIntervalTimer)
      if (rt.pingIntervalTimer !== null) window.clearInterval(rt.pingIntervalTimer)
      if (rt.keyframeFollowUpTimer !== null) window.clearTimeout(rt.keyframeFollowUpTimer)
      if (rt.virtualDisplayBusyTimer !== null) window.clearTimeout(rt.virtualDisplayBusyTimer)
      if (rt.pointerThrottleTimer !== null) window.clearTimeout(rt.pointerThrottleTimer)
      if (rt.guestEoseTimer !== null) {
        window.clearTimeout(rt.guestEoseTimer)
        rt.guestEoseTimer = null
      }
      if (rt.guestEoseResolve) {
        const resolveEose = rt.guestEoseResolve
        rt.guestEoseResolve = null
        resolveEose()
      }
      if (rt.guestSigUnsub) {
        const unsubGuest = rt.guestSigUnsub
        rt.guestSigUnsub = null
        try {
          unsubGuest()
        } catch {
          // Ignore unsubscribe error
        }
      }

      const ephemeralSk = rt.isEphemeralSessionKey ? rt.sessionMaterial.secretKey : null

      if (notifyPeer) {
        void signAndPublishSignal(
          rt.hostPubkey,
          {
            v: 1,
            type: 'disconnect',
            sessionId: rt.sessionId,
            ...(reason ? { reason } : {}),
            ts: Date.now(),
          },
          undefined,
          rt.relaysOverride,
          rt.sessionMaterial
        ).finally(() => {
          ephemeralSk?.fill(0)
        })
      } else {
        ephemeralSk?.fill(0)
      }

      try {
        rt.controlDc?.close()
      } catch {
        // Ignore
      }
      try {
        rt.pointerDc?.close()
      } catch {
        // Ignore
      }
      try {
        rt.pc.close()
      } catch {
        // Ignore
      }
      rt.conversationKey.fill(0)
      rt.aesKey = null
    },
    [signAndPublishSignal]
  )

  const sendEncryptedMessage = useCallback(
    (message: AggregateControlMessage, channel: 'control' | 'pointer' = 'control') => {
      const rt = rtcRef.current
      if (!rt || rt.closed || !rt.aesKey) return

      const aesKey = rt.aesKey
      const sessionId = rt.sessionId

      if (channel === 'pointer') {
        const dc =
          rt.pointerDc && rt.pointerDc.readyState === 'open'
            ? rt.pointerDc
            : rt.controlDc && rt.controlDc.readyState === 'open'
              ? rt.controlDc
              : null
        if (!dc) return
        // Backpressure protection: drop pointer move if buffer is already congested
        if (dc.bufferedAmount > 64 * 1024) return
        const seq = ++rt.txSeq
        void encryptAggregatePacket({
          aesKey,
          sessionId,
          direction: AGGREGATE_DIR_OWNER_TO_HOST,
          seq,
          message,
        })
          .then((packet) => {
            if (rt.closed || dc.readyState !== 'open') return
            const buf = new Uint8Array(packet.byteLength)
            buf.set(packet)
            dc.send(buf)
          })
          .catch(() => {
            // Non-fatal drop on unordered pointer channel
          })
        return
      }

      // Strictly serialize control packets so ordered `aggregate-control` always transmits ascending seq
      rt.controlSendQueue = rt.controlSendQueue
        .then(async () => {
          if (rt.closed || !rt.aesKey) return
          const dc = rt.controlDc
          if (!dc || dc.readyState !== 'open') return
          const seq = ++rt.txSeq
          const packet = await encryptAggregatePacket({
            aesKey,
            sessionId,
            direction: AGGREGATE_DIR_OWNER_TO_HOST,
            seq,
            message,
          })
          if (rt.closed || dc.readyState !== 'open') return
          const buf = new Uint8Array(packet.byteLength)
          buf.set(packet)
          dc.send(buf)
        })
        .catch(() => {
          // Keep queue alive even if one send fails
        })
    },
    []
  )

  const handleIncomingControlMessage = useCallback(
    (rt: ActiveRtcRuntime, msg: AggregateControlMessage) => {
      if (rt.closed || rtcRef.current !== rt) return

      switch (msg.t) {
        case 'pong': {
          const rttMs = Math.max(0, Math.min(10_000, Math.round(Date.now() - msg.ts)))
          setActiveSession((prev) =>
            prev && prev.sessionId === rt.sessionId
              ? { ...prev, stats: { ...prev.stats, rttMs } }
              : prev
          )
          break
        }
        case 'ping': {
          sendEncryptedMessage({ t: 'pong', ts: msg.ts }, 'control')
          break
        }
        case 'frame': {
          const now = Date.now()
          rt.fallbackFrameTimestamps.push(now)
          const cutoff = now - 1000
          while (
            rt.fallbackFrameTimestamps.length > 0 &&
            rt.fallbackFrameTimestamps[0] < cutoff
          ) {
            rt.fallbackFrameTimestamps.shift()
          }
          const fps = rt.fallbackFrameTimestamps.length
          const dataUrl = `data:image/jpeg;base64,${msg.b64}`
          setActiveSession((prev) => {
            if (!prev || prev.sessionId !== rt.sessionId) return prev
            return {
              ...prev,
              phase: 'connected',
              error: undefined,
              fallbackFrameDataUrl: dataUrl,
              fallbackFrameSize: { width: msg.w, height: msg.h },
              stats: {
                ...prev.stats,
                fps,
                codec: 'jpeg-dc',
              },
            }
          })
          break
        }
        case 'displays': {
          if (rt.virtualDisplayBusyTimer !== null) {
            window.clearTimeout(rt.virtualDisplayBusyTimer)
            rt.virtualDisplayBusyTimer = null
          }
          if (msg.displays.length === 0) {
            setActiveSession((prev) =>
              prev && prev.sessionId === rt.sessionId
                ? { ...prev, virtualDisplayBusy: false }
                : prev
            )
            break
          }
          const safeIdx = Math.max(0, Math.min(msg.displays.length - 1, msg.activeIndex))
          setActiveSession((prev) =>
            prev && prev.sessionId === rt.sessionId
              ? {
                  ...prev,
                  displays: msg.displays,
                  activeDisplayIndex: safeIdx,
                  virtualDisplayBusy: false,
                  ...(prev.activeDisplayIndex !== safeIdx ? { hostCursor: null } : {}),
                }
              : prev
          )
          setLivePresenceByPk((prev) => {
            const existing = prev[rt.hostPubkey]
            if (!existing) return prev
            const next = {
              ...prev,
              [rt.hostPubkey]: { ...existing, displays: msg.displays },
            }
            livePresenceRef.current = next
            return next
          })
          break
        }
        case 'cursor': {
          const nextCursor = {
            x: clamp01(msg.x),
            y: clamp01(msg.y),
            visible: Boolean(msg.visible),
            updatedAt: Date.now(),
          }
          setActiveSession((prev) =>
            prev && prev.sessionId === rt.sessionId
              ? { ...prev, hostCursor: nextCursor }
              : prev
          )
          break
        }
        case 'vdisp-error': {
          if (rt.virtualDisplayBusyTimer !== null) {
            window.clearTimeout(rt.virtualDisplayBusyTimer)
            rt.virtualDisplayBusyTimer = null
          }
          setActiveSession((prev) =>
            prev && prev.sessionId === rt.sessionId
              ? { ...prev, virtualDisplayBusy: false }
              : prev
          )
          pushToastRef.current?.('error', 'Extended display unavailable', msg.message)
          break
        }
        case 'cb': {
          if (
            typeof navigator !== 'undefined' &&
            navigator.clipboard?.writeText &&
            typeof document !== 'undefined' &&
            document.hasFocus()
          ) {
            void navigator.clipboard.writeText(msg.text).catch(() => {
              // Clipboard permissions vary by browser
            })
          }
          break
        }
        default:
          break
      }
    },
    [sendEncryptedMessage]
  )

  const nudgeHostKeyframe = useCallback(
    (rt: ActiveRtcRuntime) => {
      if (rt.closed || rtcRef.current !== rt) return
      if (!rt.aesKey || rt.controlDc?.readyState !== 'open') return
      const preset = activeSessionRef.current?.quality ?? 'auto'
      const { maxFps, maxBitrateKbps } = getQualityParams(preset)
      sendEncryptedMessage({ t: 'q', fps: maxFps, bitrateKbps: maxBitrateKbps }, 'control')
    },
    [sendEncryptedMessage]
  )

  const scheduleInitialKeyframeNudges = useCallback(
    (rt: ActiveRtcRuntime) => {
      nudgeHostKeyframe(rt)
      if (rt.keyframeFollowUpTimer !== null) {
        window.clearTimeout(rt.keyframeFollowUpTimer)
      }
      rt.keyframeFollowUpTimer = window.setTimeout(() => {
        rt.keyframeFollowUpTimer = null
        nudgeHostKeyframe(rt)
      }, 600)
    },
    [nudgeHostKeyframe]
  )

  const attachDataChannelHandlers = useCallback(
    (rt: ActiveRtcRuntime, dc: RTCDataChannel, ordered: boolean) => {
      dc.binaryType = 'arraybuffer'
      const replayGuard = ordered ? rt.controlReplayGuard : rt.pointerReplayGuard

      dc.onopen = () => {
        if (rt.closed || rtcRef.current !== rt) return
        if (ordered && rt.aesKey) {
          if (rt.connectTimeoutTimer !== null) {
            window.clearTimeout(rt.connectTimeoutTimer)
            rt.connectTimeoutTimer = null
          }
          setActiveSession((prev) =>
            prev && prev.sessionId === rt.sessionId && prev.phase !== 'connected'
              ? { ...prev, phase: 'connected', error: undefined }
              : prev
          )
          sendEncryptedMessage({ t: 'ping', ts: Date.now() }, 'control')
          scheduleInitialKeyframeNudges(rt)
        }
      }

      dc.onmessage = (ev: MessageEvent<unknown>) => {
        if (rt.closed || rtcRef.current !== rt || !rt.aesKey) return
        const aesKey = rt.aesKey
        const rawData = ev.data

        const handleBytes = (bytes: Uint8Array) => {
          void decryptAggregatePacket({
            aesKey,
            sessionId: rt.sessionId,
            expectedDirection: AGGREGATE_DIR_HOST_TO_OWNER,
            packet: bytes,
          })
            .then((decrypted) => {
              if (rt.closed || rtcRef.current !== rt) return
              if (!replayGuard.accept(decrypted.seq)) return
              handleIncomingControlMessage(rt, decrypted.message)
            })
            .catch(() => {
              // Reject tampered, wrong-AAD, or wrong-key packets silently
            })
        }

        if (rawData instanceof ArrayBuffer) {
          handleBytes(new Uint8Array(rawData))
        } else if (ArrayBuffer.isView(rawData)) {
          handleBytes(new Uint8Array(rawData.buffer, rawData.byteOffset, rawData.byteLength))
        } else if (typeof Blob !== 'undefined' && rawData instanceof Blob) {
          void rawData
            .arrayBuffer()
            .then((ab) => handleBytes(new Uint8Array(ab)))
            .catch(() => {})
        }
      }
    },
    [handleIncomingControlMessage, scheduleInitialKeyframeNudges, sendEncryptedMessage]
  )

  const authorizeHostInternal = useCallback(
    async (
      hostPubkey: string,
      customLabel?: string,
      presenceOverride?: AggregatePresencePayload
    ): Promise<boolean> => {
      if (!isHex64(hostPubkey)) return false
      const pk = hostPubkey.trim().toLowerCase()
      const live = livePresenceRef.current[pk]
      const cleanLabel = customLabel?.trim().slice(0, 64) || undefined
      const nowMs = Date.now()

      const existing = authorizedRecordsRef.current.find((r) => r.hostPubkey === pk)
      const prevRemovedAt = removedHostsRef.current[pk] ?? 0
      const nextRemoved = { ...removedHostsRef.current }
      delete nextRemoved[pk]

      const effectiveAddedAt =
        prevRemovedAt > 0
          ? Math.max(nowMs, prevRemovedAt + 1)
          : (existing?.addedAt ?? nowMs)
      const labelUpdatedAt = cleanLabel ? nowMs : existing?.labelUpdatedAt

      const nextRecord: StoredAggregateHostRecord = {
        hostPubkey: pk,
        deviceId: presenceOverride?.deviceId || live?.deviceId || existing?.deviceId || pk.slice(0, 16),
        name:
          presenceOverride?.name ||
          live?.name ||
          existing?.name ||
          cleanLabel ||
          `Computer ${encodeNpubSafe(pk).slice(0, 12)}`,
        ...(cleanLabel
          ? { customLabel: cleanLabel }
          : existing?.customLabel
            ? { customLabel: existing.customLabel }
            : {}),
        ...(labelUpdatedAt ? { labelUpdatedAt } : {}),
        os: presenceOverride?.os || live?.os || existing?.os || 'unknown',
        arch: presenceOverride?.arch || live?.arch || existing?.arch || 'unknown',
        version: presenceOverride?.version || live?.version || existing?.version || '0.1.0',
        displays:
          presenceOverride?.displays && presenceOverride.displays.length > 0
            ? presenceOverride.displays
            : live?.displays && live.displays.length > 0
              ? live.displays
              : existing?.displays ?? [],
        capabilities:
          presenceOverride?.capabilities && presenceOverride.capabilities.length > 0
            ? presenceOverride.capabilities
            : live?.capabilities && live.capabilities.length > 0
              ? live.capabilities
              : existing?.capabilities ?? ['video', 'input'],
        addedAt: effectiveAddedAt,
        lastSeenAt: Math.max(existing?.lastSeenAt ?? 0, live?.lastSeenAt ?? 0, presenceOverride ? nowMs : 0),
        updatedAt: nowMs,
      }

      const nextList = existing
        ? authorizedRecordsRef.current.map((r) => (r.hostPubkey === pk ? nextRecord : r))
        : [...authorizedRecordsRef.current, nextRecord]

      await publishSyncState({
        hosts: nextList,
        removedHosts: nextRemoved,
        settings: settingsRef.current,
        updatedAt: Math.max(nowMs, syncUpdatedAtRef.current + 1),
      })
      return true
    },
    [publishSyncState]
  )

  const authorizeHost = useCallback(
    async (hostPubkey: string, customLabel?: string): Promise<boolean> => {
      const ok = await authorizeHostInternal(hostPubkey, customLabel)
      if (ok) {
        const pk = hostPubkey.trim().toLowerCase()
        const rec = authorizedRecordsRef.current.find((r) => r.hostPubkey === pk)
        pushToastRef.current?.(
          'success',
          'Computer authorized',
          `${rec?.customLabel || rec?.name || 'Host'} is ready for E2EE remote access.`
        )
      }
      return ok
    },
    [authorizeHostInternal]
  )

  const addHostByNpub = useCallback(
    async (npubOrHex: string, customLabel?: string): Promise<{ ok: boolean; error?: string }> => {
      const decoded = decodePubkeyInput(npubOrHex)
      if (!decoded || !isHex64(decoded)) {
        return { ok: false, error: 'Enter a valid host npub or 64-character hex public key.' }
      }
      if (decoded === myPubkeyRef.current) {
        return { ok: false, error: 'Enter the host daemon npub, not your own account npub.' }
      }
      await authorizeHostInternal(decoded, customLabel)
      void signAndPublishSignal(decoded, {
        v: 1,
        type: 'ping-hosts',
        ts: Date.now(),
      })
      pushToastRef.current?.(
        'success',
        'Host added',
        'Pinged computer over Nostr relays to check online status.'
      )
      return { ok: true }
    },
    [authorizeHostInternal, signAndPublishSignal]
  )

  const renameHost = useCallback(
    async (hostPubkey: string, label: string): Promise<void> => {
      const pk = hostPubkey.trim().toLowerCase()
      const clean = label.trim().slice(0, 64)
      const nowMs = Date.now()
      let updatedRecord: StoredAggregateHostRecord | null = null
      const next = authorizedRecordsRef.current.map((r) => {
        if (r.hostPubkey !== pk) return r
        const updated: StoredAggregateHostRecord = {
          ...r,
          labelUpdatedAt: Math.max(nowMs, (r.labelUpdatedAt ?? 0) + 1),
          updatedAt: Math.max(nowMs, (r.updatedAt ?? 0) + 1),
        }
        if (clean) updated.customLabel = clean
        else delete updated.customLabel
        updatedRecord = updated
        return updated
      })
      if (!updatedRecord) return
      await publishSyncState({
        hosts: next,
        removedHosts: removedHostsRef.current,
        settings: settingsRef.current,
        updatedAt: Math.max(nowMs, syncUpdatedAtRef.current + 1),
      })
      if (activeSessionRef.current?.hostPubkey === pk) {
        const live = livePresenceRef.current[pk]
        const nextName =
          clean || live?.name || (updatedRecord as StoredAggregateHostRecord).name
        setActiveSession((prev) =>
          prev && prev.hostPubkey === pk ? { ...prev, hostName: nextName } : prev
        )
      }
    },
    [publishSyncState]
  )

  const updateSettings = useCallback(
    async (patch: AggregateSettingsPatch): Promise<void> => {
      const nowMs = Date.now()
      const cur = settingsRef.current
      const nextFieldTs = { ...cur.fieldUpdatedAt }
      const nextSettings: AggregateSyncedSettings = {
        ...cur,
        fieldUpdatedAt: nextFieldTs,
      }
      let mutated = false

      if (patch.defaultQuality !== undefined) {
        nextSettings.defaultQuality = patch.defaultQuality
        nextFieldTs.defaultQuality = Math.max(nowMs, cur.fieldUpdatedAt.defaultQuality + 1)
        mutated = true
      }
      if (patch.scaleMode !== undefined) {
        nextSettings.scaleMode = patch.scaleMode
        nextFieldTs.scaleMode = Math.max(nowMs, cur.fieldUpdatedAt.scaleMode + 1)
        mutated = true
      }
      if (patch.mobileTouchMode !== undefined) {
        nextSettings.mobileTouchMode = patch.mobileTouchMode
        nextFieldTs.mobileTouchMode = Math.max(nowMs, cur.fieldUpdatedAt.mobileTouchMode + 1)
        mutated = true
      }
      if (patch.desktopTouchMode !== undefined) {
        nextSettings.desktopTouchMode = patch.desktopTouchMode
        nextFieldTs.desktopTouchMode = Math.max(nowMs, cur.fieldUpdatedAt.desktopTouchMode + 1)
        mutated = true
      }
      if (patch.touchBarCollapsed !== undefined) {
        nextSettings.touchBarCollapsed = patch.touchBarCollapsed
        nextFieldTs.touchBarCollapsed = Math.max(nowMs, cur.fieldUpdatedAt.touchBarCollapsed + 1)
        mutated = true
      }
      if (!mutated) return

      nextSettings.updatedAt = Math.max(nowMs, cur.updatedAt + 1)
      await publishSyncState({
        hosts: authorizedRecordsRef.current,
        removedHosts: removedHostsRef.current,
        settings: nextSettings,
        updatedAt: Math.max(nowMs, syncUpdatedAtRef.current + 1),
      })
    },
    [publishSyncState]
  )

  const setHostPreferredDisplay = useCallback(
    async (hostPubkey: string, displayIndex: number): Promise<void> => {
      if (!isHex64(hostPubkey)) return
      const pk = hostPubkey.trim().toLowerCase()
      const safeIdx = Math.max(0, Math.min(15, Math.trunc(displayIndex)))
      const nowMs = Date.now()
      const cur = settingsRef.current
      const nextTs = Math.max(nowMs, (cur.preferredDisplayUpdatedAt[pk] ?? 0) + 1)
      const nextSettings: AggregateSyncedSettings = {
        ...cur,
        preferredDisplayByHost: { ...cur.preferredDisplayByHost, [pk]: safeIdx },
        preferredDisplayUpdatedAt: { ...cur.preferredDisplayUpdatedAt, [pk]: nextTs },
        updatedAt: Math.max(nextTs, cur.updatedAt + 1),
      }
      await publishSyncState({
        hosts: authorizedRecordsRef.current,
        removedHosts: removedHostsRef.current,
        settings: nextSettings,
        updatedAt: Math.max(nextTs, syncUpdatedAtRef.current + 1),
      })
    },
    [publishSyncState]
  )

  const setHostPreferredQuality = useCallback(
    async (hostPubkey: string, preset: AggregateQualityPreset): Promise<void> => {
      if (!isHex64(hostPubkey)) return
      const pk = hostPubkey.trim().toLowerCase()
      const nowMs = Date.now()
      const cur = settingsRef.current
      const nextTs = Math.max(nowMs, (cur.preferredQualityUpdatedAt[pk] ?? 0) + 1)
      const nextSettings: AggregateSyncedSettings = {
        ...cur,
        preferredQualityByHost: { ...cur.preferredQualityByHost, [pk]: preset },
        preferredQualityUpdatedAt: { ...cur.preferredQualityUpdatedAt, [pk]: nextTs },
        updatedAt: Math.max(nextTs, cur.updatedAt + 1),
      }
      await publishSyncState({
        hosts: authorizedRecordsRef.current,
        removedHosts: removedHostsRef.current,
        settings: nextSettings,
        updatedAt: Math.max(nextTs, syncUpdatedAtRef.current + 1),
      })
    },
    [publishSyncState]
  )

  useEffect(() => {
    const syncLocalHosts = (event: StorageEvent) => {
      if (event.key !== AGGREGATE_LOCAL_HOSTS_STORAGE_KEY && event.key !== null) return
      const next = loadLocalHostPubkeys()
      localHostPubkeysRef.current = next
      setLocalHostPubkeys(Array.from(next))
    }
    window.addEventListener('storage', syncLocalHosts)
    return () => window.removeEventListener('storage', syncLocalHosts)
  }, [])

  const setHostIsLocalMachine = useCallback((hostPubkey: string, isLocal: boolean) => {
    if (!isHex64(hostPubkey)) return
    const pk = hostPubkey.trim().toLowerCase()
    const current = localHostPubkeysRef.current
    if (isLocal && current.has(pk)) return
    if (!isLocal && !current.has(pk)) return
    const next = new Set(current)
    if (isLocal) next.add(pk)
    else next.delete(pk)
    localHostPubkeysRef.current = next
    saveLocalHostPubkeys(next)
    setLocalHostPubkeys(Array.from(next))
  }, [])

  const checkHostLocality = useCallback(async (hostPubkey: string) => {
    const live = livePresenceRef.current[hostPubkey]
    if (!live?.capabilities.includes('locality-v1') ||
        Date.now() - live.lastSeenAt > AGGREGATE_PRESENCE_TTL_MS ||
        identityManager.getSignMode() === 'extension') return null
    const deviceId = live.deviceId
    const result = await cloud.checkLocality(hostPubkey)
    if (result === null || myPubkeyRef.current !== myPubkey ||
        livePresenceRef.current[hostPubkey]?.deviceId !== deviceId ||
        !authorizedRecordsRef.current.some(h => h.hostPubkey === hostPubkey)) return null
    setHostIsLocalMachine(hostPubkey, result)
    return result
  }, [cloud, identityManager, myPubkey, setHostIsLocalMachine])

  const clearHostUpdateTimer = useCallback((hostPk: string) => {
    const existing = updateTimersRef.current.get(hostPk)
    if (existing !== undefined) {
      window.clearTimeout(existing)
      updateTimersRef.current.delete(hostPk)
    }
  }, [])

  const clearHostUpdateState = useCallback(
    (hostPk: string) => {
      const pk = hostPk.trim().toLowerCase()
      clearHostUpdateTimer(pk)
      if (!hostUpdateStatesRef.current[pk]) return
      setHostUpdateStates((prev) => {
        if (!prev[pk]) return prev
        const next = { ...prev }
        delete next[pk]
        hostUpdateStatesRef.current = next
        return next
      })
    },
    [clearHostUpdateTimer]
  )

  const clearHostUpdateError = useCallback(
    (hostPubkey: string) => {
      if (!isHex64(hostPubkey)) return
      clearHostUpdateState(hostPubkey)
    },
    [clearHostUpdateState]
  )

  const armHostUpdateTimeout = useCallback(
    (hostPk: string, requestId: string, targetVersion: string) => {
      clearHostUpdateTimer(hostPk)
      const timerId = window.setTimeout(() => {
        updateTimersRef.current.delete(hostPk)
        const cur = hostUpdateStatesRef.current[hostPk]
        if (!cur || cur.requestId !== requestId) return
        if (cur.phase === 'error' || cur.phase === 'up-to-date' || cur.phase === 'idle') return
        const timedOut: AggregateHostUpdateState = {
          requestId,
          phase: 'error',
          targetVersion,
          message: 'Timed out waiting for host update to finish. Retry or run manually.',
          updatedAt: Date.now(),
        }
        setHostUpdateStates((prev) => {
          const next = { ...prev, [hostPk]: timedOut }
          hostUpdateStatesRef.current = next
          return next
        })
      }, HOST_UPDATE_TIMEOUT_MS)
      updateTimersRef.current.set(hostPk, timerId)
    },
    [clearHostUpdateTimer]
  )

  const getManualUpdateCommand = useCallback(
    (os: AggregateOs): string => buildManualUpdateCommand(os),
    []
  )

  const updateHost = useCallback(
    async (
      hostPubkey: string
    ): Promise<{
      ok: boolean
      mode: 'remote' | 'manual'
      manualCommand?: string
      error?: string
    }> => {
      if (!isHex64(hostPubkey)) {
        return { ok: false, mode: 'remote', error: 'Invalid host public key.' }
      }
      const pk = hostPubkey.trim().toLowerCase()
      const record = authorizedRecordsRef.current.find((r) => r.hostPubkey === pk)
      const live = livePresenceRef.current[pk]
      const os: AggregateOs = live?.os && live.os !== 'unknown' ? live.os : (record?.os ?? 'unknown')
      const capabilities =
        live && live.capabilities.length > 0 ? live.capabilities : (record?.capabilities ?? [])
      const supportsRemote = capabilities.includes(AGGREGATE_REMOTE_UPDATE_CAPABILITY)
      if (!supportsRemote) {
        return {
          ok: false,
          mode: 'manual',
          manualCommand: buildManualUpdateCommand(os),
        }
      }

      const online = Boolean(live && Date.now() - live.lastSeenAt <= AGGREGATE_PRESENCE_TTL_MS)
      if (!online) {
        const msg = 'Computer is offline. Wake it up before sending a remote update.'
        pushToastRef.current?.('warning', 'Computer offline', msg)
        return { ok: false, mode: 'remote', error: msg }
      }

      const existing = hostUpdateStatesRef.current[pk]
      if (
        existing &&
        (existing.phase === 'requested' ||
          existing.phase === 'checking' ||
          existing.phase === 'downloading' ||
          existing.phase === 'building' ||
          existing.phase === 'installing' ||
          existing.phase === 'restarting')
      ) {
        return { ok: true, mode: 'remote' }
      }

      const requestId = generateSessionId()
      const targetVersion = latestHostVersionRef.current
      const initialState: AggregateHostUpdateState = {
        requestId,
        phase: 'requested',
        targetVersion,
        message: 'Sending encrypted update command…',
        updatedAt: Date.now(),
      }
      setHostUpdateStates((prev) => {
        const next = { ...prev, [pk]: initialState }
        hostUpdateStatesRef.current = next
        return next
      })
      armHostUpdateTimeout(pk, requestId, targetVersion)

      const sent = await signAndPublishSignal(pk, {
        v: 1,
        type: 'update-host',
        requestId,
        targetVersion,
        ts: Date.now(),
      })
      if (!sent) {
        clearHostUpdateTimer(pk)
        const errMsg = 'Failed to send encrypted update command to Nostr relays.'
        const failedState: AggregateHostUpdateState = {
          requestId,
          phase: 'error',
          targetVersion,
          message: errMsg,
          updatedAt: Date.now(),
        }
        setHostUpdateStates((prev) => {
          const next = { ...prev, [pk]: failedState }
          hostUpdateStatesRef.current = next
          return next
        })
        pushToastRef.current?.('error', 'Update command failed', errMsg)
        return { ok: false, mode: 'remote', error: errMsg }
      }

      return { ok: true, mode: 'remote' }
    },
    [armHostUpdateTimeout, clearHostUpdateTimer, signAndPublishSignal]
  )

  const updateAllOutdatedHosts = useCallback(async (): Promise<void> => {
    const nowMs = Date.now()
    const targetVersion = latestHostVersionRef.current
    const eligible: string[] = []
    for (const rec of authorizedRecordsRef.current) {
      const live = livePresenceRef.current[rec.hostPubkey]
      const online = Boolean(live && nowMs - live.lastSeenAt <= AGGREGATE_PRESENCE_TTL_MS)
      if (!online || live?.os === 'android') continue
      const version = live?.version || rec.version
      const capabilities =
        live && live.capabilities.length > 0 ? live.capabilities : rec.capabilities
      if (
        version &&
        isNewerHostVersion(version, targetVersion) &&
        capabilities.includes(AGGREGATE_REMOTE_UPDATE_CAPABILITY)
      ) {
        eligible.push(rec.hostPubkey)
      }
    }
    if (eligible.length === 0) return
    await Promise.all(eligible.map((pk) => updateHost(pk)))
  }, [updateHost])

  const removeHost = useCallback(
    async (hostPubkey: string): Promise<void> => {
      const pk = hostPubkey.trim().toLowerCase()
      const existingRec = authorizedRecordsRef.current.find((r) => r.hostPubkey === pk)
      const wasAuthorized = Boolean(existingRec)
      if (rtcRef.current?.hostPubkey === pk) {
        teardownRtc(true, 'Host revoked by owner')
        setActiveSession(null)
      }
      if (wasAuthorized) {
        const nowMs = Date.now()
        const tombstoneTs = Math.max(nowMs, (existingRec?.addedAt ?? 0) + 1)
        const nextHosts = authorizedRecordsRef.current.filter((r) => r.hostPubkey !== pk)
        const nextRemoved = sanitizeRemovedHosts({
          ...removedHostsRef.current,
          [pk]: tombstoneTs,
        })
        const curSettings = settingsRef.current
        const nextDisp = { ...curSettings.preferredDisplayByHost }
        const nextDispTs = { ...curSettings.preferredDisplayUpdatedAt }
        const nextQual = { ...curSettings.preferredQualityByHost }
        const nextQualTs = { ...curSettings.preferredQualityUpdatedAt }
        delete nextDisp[pk]
        delete nextDispTs[pk]
        delete nextQual[pk]
        delete nextQualTs[pk]
        const nextSettings: AggregateSyncedSettings = {
          ...curSettings,
          preferredDisplayByHost: nextDisp,
          preferredDisplayUpdatedAt: nextDispTs,
          preferredQualityByHost: nextQual,
          preferredQualityUpdatedAt: nextQualTs,
          updatedAt: Math.max(nowMs, curSettings.updatedAt + 1),
        }
        await publishSyncState({
          hosts: nextHosts,
          removedHosts: nextRemoved,
          settings: nextSettings,
          updatedAt: Math.max(nowMs, syncUpdatedAtRef.current + 1),
        })
      }
      if (localHostPubkeysRef.current.has(pk)) {
        setHostIsLocalMachine(pk, false)
      }
      clearHostUpdateState(pk)
      setLivePresenceByPk((prev) => {
        if (!prev[pk]) return prev
        const copy = { ...prev }
        delete copy[pk]
        livePresenceRef.current = copy
        return copy
      })
      pushToastRef.current?.(
        'info',
        wasAuthorized ? 'Computer removed' : 'Request dismissed',
        wasAuthorized
          ? 'Revoked remote desktop authorization.'
          : 'Dismissed pending host announcement.'
      )
    },
    [clearHostUpdateState, publishSyncState, setHostIsLocalMachine, teardownRtc]
  )

  const pingSavedHosts = useCallback(() => {
    const hosts = authorizedRecordsRef.current
    setRefreshing(true)
    setNowTick(Date.now())
    if (refreshTimerRef.current !== null) {
      window.clearTimeout(refreshTimerRef.current)
    }
    refreshTimerRef.current = window.setTimeout(() => {
      refreshTimerRef.current = null
      setRefreshing(false)
    }, 1800)

    const nowMs = Date.now()
    for (const h of hosts) {
      void signAndPublishSignal(h.hostPubkey, {
        v: 1,
        type: 'ping-hosts',
        ts: nowMs,
      })
    }
  }, [signAndPublishSignal])

  const refreshHosts = useCallback(() => {
    pingSavedHosts()
    setVersionCheck((n) => n + 1)
  }, [pingSavedHosts])

  const startPairing = useCallback(
    (suggestedName?: string, isThisComputer?: boolean): AggregatePairingSession => {
      const now = Date.now()
      const cleanName = suggestedName?.trim().slice(0, 48) || ''
      const resolvedIsThisComputer =
        typeof isThisComputer === 'boolean' ? isThisComputer : isDesktopBrowserDefault()
      const session: AggregatePairingSession = {
        token: generatePairToken(),
        suggestedName: cleanName,
        createdAt: now,
        expiresAt: now + AGGREGATE_PAIRING_TTL_MS,
        matchedHostPubkey: null,
        isThisComputer: resolvedIsThisComputer,
      }
      pairingSessionRef.current = session
      setPairingSession(session)
      return session
    },
    []
  )

  const clearPairing = useCallback(() => {
    pairingSessionRef.current = null
    setPairingSession(null)
  }, [])

  const disconnectSession = useCallback(
    (reason?: string) => {
      teardownRtc(true, reason || 'Disconnected by viewer')
      setActiveSession(null)
      if (!incomingGuestInviteRef.current) {
        setExtraGuestRelays([])
      }
    },
    [teardownRtc]
  )

  const endHostSession = useCallback(
    async (hostPubkey: string): Promise<void> => {
      if (!isHex64(hostPubkey)) return
      const pk = hostPubkey.trim().toLowerCase()

      if (androidHostRuntimeRef.current?.hostPubkey === pk) {
        androidHostRuntimeRef.current.disconnectActiveSession('host-local-disconnect')
      }

      if (activeSessionRef.current?.hostPubkey === pk) {
        teardownRtc(false)
        setActiveSession(null)
        if (!incomingGuestInviteRef.current) {
          setExtraGuestRelays([])
        }
      }

      setLivePresenceByPk((prev) => {
        const existing = prev[pk]
        if (!existing || !existing.busy) return prev
        const next = { ...prev, [pk]: { ...existing, busy: false } }
        livePresenceRef.current = next
        return next
      })

      await signAndPublishSignal(pk, {
        v: 1,
        type: 'disconnect',
        sessionId: '*',
        reason: 'owner-ended-locally',
        ts: Date.now(),
      })

      pushToastRef.current?.(
        'info',
        'Disconnect sent to host',
        'Ended any active remote session on that device.'
      )
    },
    [signAndPublishSignal, teardownRtc]
  )

  const startRemoteSession = useCallback(
    async (params: {
      hostPubkey: string
      hostName: string
      hostOs?: AggregateOs
      displays: AggregateDisplayInfo[]
      displayIndex: number
      qualityPreset: AggregateQualityPreset
      isGuestSession?: boolean
      viewOnly?: boolean
      localViewOnly?: boolean
      supportsVirtualDisplay?: boolean
      createVirtualDisplay?: AggregateVirtualDisplaySpec
      screenRecordingMissing?: boolean
      accessibilityMissing?: boolean
      inviteId?: string
      inviteSecret?: string
      relaysOverride?: string[]
      sourceInvite?: AggregateIncomingGuestInvite
    }): Promise<void> => {
      const pk = params.hostPubkey.trim().toLowerCase()
      if (!isHex64(pk)) return

      const {
        hostName,
        hostOs,
        displays,
        displayIndex: safeDisplayIdx,
        qualityPreset,
        isGuestSession = false,
        viewOnly = false,
        localViewOnly = false,
        supportsVirtualDisplay = false,
        createVirtualDisplay,
        screenRecordingMissing = false,
        accessibilityMissing = false,
        inviteId,
        inviteSecret,
        relaysOverride,
        sourceInvite,
      } = params

      let sessionMaterial: SigningKeyMaterial
      let isEphemeralSessionKey = false
      if (isGuestSession) {
        // Fresh in-memory per-session secp256k1 guest keypair — works with zero account, storage, or NIP-07
        const sk = generateSecretKey()
        const guestPubkey = getPublicKey(sk).toLowerCase()
        sessionMaterial = { mode: 'local', pubkey: guestPubkey, secretKey: sk }
        isEphemeralSessionKey = true
      } else {
        sessionMaterial = identityManager.getMasterKeyMaterial()
      }

      if (!sessionMaterial.secretKey) {
        const msg =
          'NIP-07 browser extensions cannot export the NIP-44 conversation key required for double-layer AES-256-GCM remote control encryption. Switch to a local Agnostr key in Settings -> Identity to connect.'
        setActiveSession({
          sessionId: generateSessionId(),
          hostPubkey: pk,
          hostName,
          ...(hostOs ? { hostOs } : {}),
          isGuestSession,
          viewOnly,
          screenRecordingMissing,
          accessibilityMissing,
          phase: 'error',
          error: msg,
          activeDisplayIndex: safeDisplayIdx,
          displays,
          quality: qualityPreset,
          remoteStream: null,
          fallbackFrameDataUrl: null,
          fallbackFrameSize: null,
          stats: { ...INITIAL_SESSION_STATS },
          startedAt: Date.now(),
        })
        pushToastRef.current?.('warning', 'Local key required for E2EE Aggregate', msg)
        return
      }

      if (typeof RTCPeerConnection === 'undefined') {
        if (isEphemeralSessionKey) sessionMaterial.secretKey.fill(0)
        if (sourceInvite) {
          incomingGuestInviteRef.current = sourceInvite
          setIncomingGuestInvite(sourceInvite)
        }
        const msg = 'WebRTC is not available in this browser context.'
        pushToastRef.current?.('error', 'WebRTC unavailable', msg)
        return
      }

      teardownRtc(true, 'Starting new session')

      const sessionId = generateSessionId()
      const clientNonce = generateSessionNonce()
      const conversationKey = computeNip44ConversationKey(sessionMaterial.secretKey, pk)
      const { maxFps, maxBitrateKbps } = getQualityParams(qualityPreset)

      setActiveSession({
        sessionId,
        hostPubkey: pk,
        hostName,
        ...(hostOs ? { hostOs } : {}),
        isGuestSession,
        viewOnly,
        localViewOnly,
        supportsVirtualDisplay,
        virtualDisplayBusy: Boolean(createVirtualDisplay),
        screenRecordingMissing,
        accessibilityMissing,
        phase: 'signaling',
        activeDisplayIndex: safeDisplayIdx,
        displays,
        quality: qualityPreset,
        remoteStream: null,
        fallbackFrameDataUrl: null,
        fallbackFrameSize: null,
        stats: { ...INITIAL_SESSION_STATS },
        startedAt: Date.now(),
      })

      const pc = new RTCPeerConnection({
        iceServers: buildIceServers(turnConfigRef.current),
      })

      const rt: ActiveRtcRuntime = {
        sessionId,
        hostPubkey: pk,
        sessionMaterial,
        isEphemeralSessionKey,
        guestSigUnsub: null,
        guestEoseTimer: null,
        guestEoseResolve: null,
        ...(relaysOverride && relaysOverride.length > 0 ? { relaysOverride } : {}),
        clientNonce,
        conversationKey,
        aesKey: null,
        pc,
        controlDc: null,
        pointerDc: null,
        txSeq: 0n,
        controlSendQueue: Promise.resolve(),
        controlReplayGuard: new PacketReplayGuard(true),
        pointerReplayGuard: new PacketReplayGuard(false),
        remoteDescriptionSet: false,
        pendingRemoteIce: [],
        outboundIceBuffer: [],
        outboundIceTimer: null,
        connectTimeoutTimer: null,
        reconnectGraceTimer: null,
        statsIntervalTimer: null,
        pingIntervalTimer: null,
        keyframeFollowUpTimer: null,
        keyframeNudgeCount: 0,
        virtualDisplayBusyTimer: null,
        pointerThrottleTimer: null,
        queuedPointerMove: null,
        lastPointerSentAt: 0,
        lastVideoBytes: 0,
        lastVideoTimestamp: 0,
        lastFramesDecoded: 0,
        fallbackFrameTimestamps: [],
        closed: false,
      }
      rtcRef.current = rt

      try {
        // Request receive-only video stream from the native host
        pc.addTransceiver('video', { direction: 'recvonly' })

        // Create dual DataChannels: ordered control + unordered low-latency pointer
        const controlDc = pc.createDataChannel(AGGREGATE_DC_CONTROL, { ordered: true })
        const pointerDc = pc.createDataChannel(AGGREGATE_DC_POINTER, {
          ordered: false,
          maxRetransmits: 0,
        })
        rt.controlDc = controlDc
        rt.pointerDc = pointerDc
        attachDataChannelHandlers(rt, controlDc, true)
        attachDataChannelHandlers(rt, pointerDc, false)

        const flushOutboundIce = () => {
          rt.outboundIceTimer = null
          if (rt.closed || rt.outboundIceBuffer.length === 0) return
          const batch = rt.outboundIceBuffer.splice(0, 16)
          void signAndPublishSignal(
            pk,
            {
              v: 1,
              type: 'ice',
              sessionId,
              candidates: batch,
              ts: Date.now(),
            },
            undefined,
            relaysOverride,
            sessionMaterial
          )
          if (rt.outboundIceBuffer.length > 0) {
            rt.outboundIceTimer = window.setTimeout(flushOutboundIce, ICE_BATCH_FLUSH_MS)
          }
        }

        pc.onicecandidate = (ev) => {
          if (rt.closed || !ev.candidate || !ev.candidate.candidate) return
          rt.outboundIceBuffer.push({
            candidate: ev.candidate.candidate,
            ...(typeof ev.candidate.sdpMid === 'string' ? { sdpMid: ev.candidate.sdpMid } : {}),
            ...(typeof ev.candidate.sdpMLineIndex === 'number'
              ? { sdpMLineIndex: ev.candidate.sdpMLineIndex }
              : {}),
          })
          if (rt.outboundIceBuffer.length >= 8) {
            if (rt.outboundIceTimer !== null) {
              window.clearTimeout(rt.outboundIceTimer)
              rt.outboundIceTimer = null
            }
            flushOutboundIce()
          } else if (rt.outboundIceTimer === null) {
            rt.outboundIceTimer = window.setTimeout(flushOutboundIce, ICE_BATCH_FLUSH_MS)
          }
        }

        pc.ontrack = (ev) => {
          if (rt.closed || rtcRef.current !== rt) return
          const track = ev.track
          const stream = ev.streams[0] ?? new MediaStream([track])
          if (rt.connectTimeoutTimer !== null) {
            window.clearTimeout(rt.connectTimeoutTimer)
            rt.connectTimeoutTimer = null
          }
          setActiveSession((prev) =>
            prev && prev.sessionId === sessionId
              ? { ...prev, phase: 'connected', error: undefined, remoteStream: stream }
              : prev
          )
          track.onunmute = () => {
            if (rt.closed || rtcRef.current !== rt) return
            const unmutedStream = ev.streams[0] ?? new MediaStream([track])
            setActiveSession((prev) =>
              prev && prev.sessionId === sessionId
                ? { ...prev, phase: 'connected', error: undefined, remoteStream: unmutedStream }
                : prev
            )
          }
        }

        const handleConnState = () => {
          if (rt.closed || rtcRef.current !== rt) return
          const connState = pc.connectionState
          const iceState = pc.iceConnectionState
          if (connState === 'connected' || iceState === 'connected' || iceState === 'completed') {
            if (rt.connectTimeoutTimer !== null) {
              window.clearTimeout(rt.connectTimeoutTimer)
              rt.connectTimeoutTimer = null
            }
            if (rt.reconnectGraceTimer !== null) {
              window.clearTimeout(rt.reconnectGraceTimer)
              rt.reconnectGraceTimer = null
            }
            setActiveSession((prev) =>
              prev && prev.sessionId === sessionId
                ? { ...prev, phase: 'connected', error: undefined }
                : prev
            )
          } else if (connState === 'disconnected' || iceState === 'disconnected') {
            setActiveSession((prev) =>
              prev && prev.sessionId === sessionId && prev.phase === 'connected'
                ? { ...prev, phase: 'reconnecting' }
                : prev
            )
            if (rt.reconnectGraceTimer === null) {
              rt.reconnectGraceTimer = window.setTimeout(() => {
                rt.reconnectGraceTimer = null
                if (rt.closed || rtcRef.current !== rt) return
                if (pc.connectionState !== 'connected' && pc.iceConnectionState !== 'connected') {
                  teardownRtc(false)
                  setActiveSession((prev) =>
                    prev && prev.sessionId === sessionId
                      ? {
                          ...prev,
                          phase: 'error',
                          error: 'Connection lost. The remote host became unreachable.',
                        }
                      : prev
                  )
                }
              }, RECONNECT_GRACE_TIMEOUT_MS)
            }
          } else if (connState === 'failed' || iceState === 'failed') {
            teardownRtc(false)
            setActiveSession((prev) =>
              prev && prev.sessionId === sessionId
                ? {
                    ...prev,
                    phase: 'error',
                    error:
                      'Could not establish a direct P2P WebRTC tunnel. Check your network firewall or configure a TURN relay in Settings.',
                  }
                : prev
            )
          }
        }

        pc.onconnectionstatechange = handleConnState
        pc.oniceconnectionstatechange = handleConnState

        // Live WebRTC transport, RTT, FPS, and bitrate telemetry
        rt.statsIntervalTimer = window.setInterval(() => {
          if (rt.closed || rtcRef.current !== rt) return
          void pc
            .getStats()
            .then((report) => {
              if (rt.closed || rtcRef.current !== rt) return
              let rttMs: number | null = null
              let fps: number | null = null
              let bitrateKbps: number | null = null
              let transport: AggregateSessionStats['transport'] | null = null
              let codec: AggregateSessionStats['codec'] | null = null

              const localCandidates = new Map<string, string>()
              const remoteCandidates = new Map<string, string>()
              const codecs = new Map<string, string>()

              report.forEach((stat) => {
                const s = stat as Record<string, unknown>
                if (s.type === 'local-candidate' && typeof s.id === 'string') {
                  localCandidates.set(s.id, String(s.candidateType ?? ''))
                } else if (s.type === 'remote-candidate' && typeof s.id === 'string') {
                  remoteCandidates.set(s.id, String(s.candidateType ?? ''))
                } else if (s.type === 'codec' && typeof s.id === 'string') {
                  codecs.set(s.id, String(s.mimeType ?? '').toLowerCase())
                }
              })

              report.forEach((stat) => {
                const s = stat as Record<string, unknown>
                if (
                  s.type === 'candidate-pair' &&
                  (s.state === 'succeeded' || s.nominated === true)
                ) {
                  if (typeof s.currentRoundTripTime === 'number' && Number.isFinite(s.currentRoundTripTime)) {
                    rttMs = Math.round(s.currentRoundTripTime * 1000)
                  }
                  const localType =
                    typeof s.localCandidateId === 'string'
                      ? localCandidates.get(s.localCandidateId)
                      : ''
                  const remoteType =
                    typeof s.remoteCandidateId === 'string'
                      ? remoteCandidates.get(s.remoteCandidateId)
                      : ''
                  if (localType === 'relay' || remoteType === 'relay') {
                    transport = 'turn-relay'
                  } else if (
                    localType === 'srflx' ||
                    localType === 'prflx' ||
                    remoteType === 'srflx' ||
                    remoteType === 'prflx'
                  ) {
                    transport = 'stun-p2p'
                  } else if (localType === 'host' || remoteType === 'host') {
                    transport = 'direct-p2p'
                  }
                } else if (s.type === 'inbound-rtp' && s.kind === 'video') {
                  if (typeof s.framesPerSecond === 'number' && Number.isFinite(s.framesPerSecond)) {
                    fps = Math.round(s.framesPerSecond)
                  }
                  if (typeof s.framesDecoded === 'number' && Number.isFinite(s.framesDecoded)) {
                    rt.lastFramesDecoded = s.framesDecoded
                  }
                  if (typeof s.bytesReceived === 'number' && typeof s.timestamp === 'number') {
                    if (rt.lastVideoTimestamp > 0 && s.timestamp > rt.lastVideoTimestamp) {
                      const deltaBytes = Math.max(0, s.bytesReceived - rt.lastVideoBytes)
                      const deltaSec = (s.timestamp - rt.lastVideoTimestamp) / 1000
                      if (deltaSec > 0) {
                        bitrateKbps = Math.round((deltaBytes * 8) / deltaSec / 1000)
                      }
                    }
                    rt.lastVideoBytes = s.bytesReceived
                    rt.lastVideoTimestamp = s.timestamp
                  }
                  if (typeof s.codecId === 'string') {
                    const mime = codecs.get(s.codecId) ?? ''
                    if (mime.includes('h264')) codec = 'h264'
                    else if (mime.includes('vp8')) codec = 'vp8'
                  }
                }
              })

              // Watchdog: if connected on control channel with no decoded video yet, nudge host for a fresh IDR keyframe
              const curSession = activeSessionRef.current
              if (
                curSession &&
                curSession.sessionId === sessionId &&
                curSession.phase === 'connected' &&
                !curSession.fallbackFrameDataUrl &&
                rt.controlDc?.readyState === 'open' &&
                rt.aesKey &&
                (rt.lastVideoBytes === 0 || rt.lastFramesDecoded === 0) &&
                rt.keyframeNudgeCount < 3
              ) {
                rt.keyframeNudgeCount += 1
                nudgeHostKeyframe(rt)
              }

              setActiveSession((prev) => {
                if (!prev || prev.sessionId !== sessionId) return prev
                return {
                  ...prev,
                  stats: {
                    ...prev.stats,
                    ...(rttMs !== null ? { rttMs } : {}),
                    ...(fps !== null ? { fps } : {}),
                    ...(bitrateKbps !== null ? { bitrateKbps } : {}),
                    ...(transport !== null ? { transport } : {}),
                    ...(codec !== null ? { codec } : {}),
                  },
                }
              })
            })
            .catch(() => {
              // Ignore transient getStats error
            })
        }, STATS_POLL_INTERVAL_MS)

        // Periodic encrypted ping over DataChannel for RTT & keepalive
        rt.pingIntervalTimer = window.setInterval(() => {
          if (rt.closed || rtcRef.current !== rt) return
          if (rt.controlDc?.readyState === 'open' && rt.aesKey) {
            sendEncryptedMessage({ t: 'ping', ts: Date.now() }, 'control')
          }
        }, PING_INTERVAL_MS)

        rt.connectTimeoutTimer = window.setTimeout(() => {
          rt.connectTimeoutTimer = null
          if (rt.closed || rtcRef.current !== rt) return
          const cur = activeSessionRef.current
          if (cur && cur.sessionId === sessionId && cur.phase !== 'connected') {
            teardownRtc(true, 'Handshake timed out')
            setActiveSession((prev) =>
              prev && prev.sessionId === sessionId
                ? {
                    ...prev,
                    phase: 'error',
                    error:
                      'Timed out waiting for host response. Make sure aggregate-host is running on that computer.',
                  }
                : prev
            )
          }
        }, CONNECT_HANDSHAKE_TIMEOUT_MS)

        // For guest sessions, open dedicated ephemeral-pubkey REQ and wait for >=1 EOSE BEFORE sending connect-offer
        let guestRelayReadyPromise: Promise<void> | null = null
        if (isGuestSession) {
          const guestTargetRelays =
            relaysOverride && relaysOverride.length > 0
              ? Array.from(new Set([...relaysOverride, ...relaysRef.current])).slice(0, 14)
              : signalRelaysRef.current
          guestRelayReadyPromise = new Promise<void>((resolve) => {
            let settled = false
            const finishReady = () => {
              if (settled) return
              settled = true
              if (rt.guestEoseTimer !== null) {
                window.clearTimeout(rt.guestEoseTimer)
                rt.guestEoseTimer = null
              }
              rt.guestEoseResolve = null
              resolve()
            }
            rt.guestEoseResolve = finishReady
            rt.guestEoseTimer = window.setTimeout(finishReady, GUEST_RELAY_EOSE_TIMEOUT_MS)
            rt.guestSigUnsub = relayPool.subscribe(
              `agg-guest-sig-${sessionId.slice(0, 12)}`,
              guestTargetRelays,
              [
                {
                  kinds: [KIND_AGGREGATE_SIGNAL],
                  '#p': [sessionMaterial.pubkey],
                  '#t': [AGGREGATE_SIGNAL_TAG],
                },
              ],
              {
                onEvent: (ev: NostrEvent) => {
                  if (rt.closed || rtcRef.current !== rt) return
                  if (seenSignalIdsRef.current.has(ev.id)) return
                  seenSignalIdsRef.current.add(ev.id)
                  if (seenSignalIdsRef.current.size > MAX_SEEN_SIGNAL_IDS) {
                    const first = seenSignalIdsRef.current.values().next().value
                    if (typeof first === 'string') seenSignalIdsRef.current.delete(first)
                  }
                  void parseAggregateSignalEvent(ev, sessionMaterial).then((parsed) => {
                    if (!parsed || rt.closed || rtcRef.current !== rt) return
                    void handleParsedSignalRef.current?.(parsed.senderPubkey, parsed.payload)
                  })
                },
                onEose: () => {
                  finishReady()
                },
              }
            )
          })
        }

        const offer = await pc.createOffer()
        if (rt.closed || rtcRef.current !== rt) return

        if (guestRelayReadyPromise) {
          await guestRelayReadyPromise
          if (rt.closed || rtcRef.current !== rt) return
        }

        await pc.setLocalDescription(offer)
        if (rt.closed || rtcRef.current !== rt) return

        const sent = await signAndPublishSignal(
          pk,
          {
            v: 1,
            type: 'connect-offer',
            sessionId,
            sdp: offer.sdp ?? '',
            clientNonce,
            displayIndex: safeDisplayIdx,
            maxFps,
            maxBitrateKbps,
            ...(inviteId ? { inviteId } : {}),
            ...(inviteSecret ? { inviteSecret } : {}),
            ...(createVirtualDisplay ? { createVirtualDisplay } : {}),
            ts: Date.now(),
          },
          undefined,
          relaysOverride,
          sessionMaterial
        )
        if (!sent && !rt.closed && rtcRef.current === rt) {
          teardownRtc(false)
          if (sourceInvite) {
            incomingGuestInviteRef.current = sourceInvite
            setIncomingGuestInvite(sourceInvite)
            setActiveSession(null)
            pushToastRef.current?.(
              'error',
              'Could not reach Nostr relays',
              'Your one-time link was not used. Click Connect Now to retry.'
            )
          } else {
            setActiveSession((prev) =>
              prev && prev.sessionId === sessionId
                ? {
                    ...prev,
                    phase: 'error',
                    error: 'Failed to send NIP-44 encrypted handshake to Nostr relays.',
                  }
                : prev
            )
          }
        }
      } catch (err) {
        teardownRtc(false)
        const msg = err instanceof Error ? err.message : 'Unable to start remote desktop session.'
        if (sourceInvite) {
          incomingGuestInviteRef.current = sourceInvite
          setIncomingGuestInvite(sourceInvite)
          setActiveSession(null)
          pushToastRef.current?.('error', 'Connection could not start', msg)
        } else {
          setActiveSession((prev) =>
            prev && prev.sessionId === sessionId
              ? { ...prev, phase: 'error', error: msg }
              : prev
          )
        }
      }
    },
    [
      attachDataChannelHandlers,
      identityManager,
      nudgeHostKeyframe,
      relayPool,
      sendEncryptedMessage,
      signAndPublishSignal,
      teardownRtc,
    ]
  )

  const connectToHost = useCallback(
    async (
      hostPubkey: string,
      displayIndex?: number,
      opts?: { viewOnly?: boolean; createVirtualDisplay?: AggregateVirtualDisplaySpec }
    ): Promise<void> => {
      const pk = hostPubkey.trim().toLowerCase()
      if (!isHex64(pk)) return

      if (localHostPubkeysRef.current.has(pk)) {
        pushToastRef.current?.(
          'info',
          'This is this device',
          'Connect from your phone or another device instead.'
        )
        return
      }

      const record = authorizedRecordsRef.current.find((r) => r.hostPubkey === pk)
      const live = livePresenceRef.current[pk]
      const hostName =
        record?.customLabel || live?.name || record?.name || encodeNpubSafe(pk).slice(0, 14)
      const hostOs: AggregateOs =
        live?.os && live.os !== 'unknown' ? live.os : (record?.os ?? 'unknown')
      const displays =
        live?.displays && live.displays.length > 0 ? live.displays : (record?.displays ?? [])
      const capabilities =
        live && live.capabilities.length > 0 ? live.capabilities : (record?.capabilities ?? [])
      const desiredDisplayIdx = displayIndex ?? settingsRef.current.preferredDisplayByHost[pk] ?? 0
      const safeDisplayIdx =
        displays.length > 0
          ? Math.max(0, Math.min(displays.length - 1, Math.trunc(desiredDisplayIdx)))
          : 0
      const qualityPreset: AggregateQualityPreset =
        settingsRef.current.preferredQualityByHost[pk] ?? settingsRef.current.defaultQuality
      const cleanVirtualSpec = opts?.createVirtualDisplay
        ? sanitizeVirtualDisplaySpec(opts.createVirtualDisplay) ?? undefined
        : undefined

      await startRemoteSession({
        hostPubkey: pk,
        hostName,
        hostOs,
        displays,
        displayIndex: safeDisplayIdx,
        qualityPreset,
        isGuestSession: false,
        viewOnly: false,
        localViewOnly: Boolean(opts?.viewOnly),
        supportsVirtualDisplay: capabilities.includes(AGGREGATE_VIRTUAL_DISPLAY_CAPABILITY),
        ...(cleanVirtualSpec ? { createVirtualDisplay: cleanVirtualSpec } : {}),
        screenRecordingMissing: capabilities.includes(AGGREGATE_SCREEN_RECORDING_MISSING_CAPABILITY),
        accessibilityMissing: capabilities.includes(AGGREGATE_ACCESSIBILITY_MISSING_CAPABILITY),
      })
    },
    [startRemoteSession]
  )

  const clearGuestInviteAckTimer = useCallback((inviteId: string) => {
    const tid = guestInviteAckTimersRef.current.get(inviteId)
    if (tid !== undefined) {
      window.clearTimeout(tid)
      guestInviteAckTimersRef.current.delete(inviteId)
    }
  }, [])

  const createGuestInvite = useCallback(
    async (
      hostPubkey: string,
      opts?: { ttlMinutes?: number; viewOnly?: boolean }
    ): Promise<AggregateGuestInviteLink | null> => {
      if (!isHex64(hostPubkey)) return null
      const pk = hostPubkey.trim().toLowerCase()
      const ttlMin =
        typeof opts?.ttlMinutes === 'number' && Number.isFinite(opts.ttlMinutes)
          ? Math.max(1, Math.min(180, Math.trunc(opts.ttlMinutes)))
          : 15
      const viewOnly = Boolean(opts?.viewOnly)
      const nowMs = Date.now()
      const expiresAt = nowMs + ttlMin * 60_000
      const { inviteId, inviteSecret, secretHash } = generateGuestInviteSecret()

      const record = authorizedRecordsRef.current.find((r) => r.hostPubkey === pk)
      const live = livePresenceRef.current[pk]
      const hostName =
        record?.customLabel || live?.name || record?.name || encodeNpubSafe(pk).slice(0, 14)

      const url = buildGuestInviteUrl({
        hostPubkey: pk,
        inviteId,
        inviteSecret,
        hostName,
        expiresAt,
        viewOnly,
        relays: relaysRef.current,
      })

      const initialLink: AggregateGuestInviteLink = {
        inviteId,
        hostPubkey: pk,
        hostName,
        url,
        expiresAt,
        viewOnly,
        status: 'creating',
      }

      // Strictly 1 active one-time guest link per host: revoke prior pending links & disconnect active guest session
      const priorInvites = (guestInvitesByHostRef.current[pk] ?? []).filter(
        (item) =>
          item.inviteId !== inviteId &&
          (item.status === 'creating' || item.status === 'active' || item.status === 'claimed')
      )
      for (const prior of priorInvites) {
        clearGuestInviteAckTimer(prior.inviteId)
      }

      setGuestInvitesByHost((prev) => {
        const next = { ...prev, [pk]: [initialLink] }
        guestInvitesByHostRef.current = next
        return next
      })

      const priorOps: Promise<boolean>[] = []
      for (const prior of priorInvites) {
        priorOps.push(
          signAndPublishSignal(pk, {
            v: 1,
            type: 'revoke-guest-invite',
            inviteId: prior.inviteId,
            ts: nowMs,
          })
        )
        if (prior.status === 'claimed' && prior.sessionId) {
          priorOps.push(
            signAndPublishSignal(pk, {
              v: 1,
              type: 'disconnect',
              sessionId: prior.sessionId,
              reason: 'invite-replaced',
              ts: nowMs,
            })
          )
        }
      }
      if (priorOps.length > 0) {
        await Promise.all(priorOps)
      }

      const sent = await signAndPublishSignal(pk, {
        v: 1,
        type: 'create-guest-invite',
        inviteId,
        secretHash,
        expiresAt,
        viewOnly,
        label: hostName,
        ts: nowMs,
      })

      if (!sent) {
        const failedLink: AggregateGuestInviteLink = {
          ...initialLink,
          status: 'error',
          error: 'Failed to send encrypted invite to Nostr relays.',
        }
        setGuestInvitesByHost((prev) => {
          const list = (prev[pk] ?? []).map((item) =>
            item.inviteId === inviteId ? failedLink : item
          )
          const next = { ...prev, [pk]: list }
          guestInvitesByHostRef.current = next
          return next
        })
        pushToastRef.current?.(
          'error',
          'Could not create one-time link',
          'Failed to publish encrypted invite signal to relays.'
        )
        return failedLink
      }

      clearGuestInviteAckTimer(inviteId)
      const tid = window.setTimeout(() => {
        guestInviteAckTimersRef.current.delete(inviteId)
        setGuestInvitesByHost((prev) => {
          const curList = prev[pk] ?? []
          const target = curList.find((item) => item.inviteId === inviteId)
          if (!target || target.status !== 'creating') return prev
          const nextList = curList.map((item) =>
            item.inviteId === inviteId
              ? {
                  ...item,
                  status: 'error' as const,
                  error: 'Host did not confirm invite. Ensure the host is online and on v0.2.1+.',
                }
              : item
          )
          const next = { ...prev, [pk]: nextList }
          guestInvitesByHostRef.current = next
          return next
        })
      }, GUEST_INVITE_ACK_TIMEOUT_MS)
      guestInviteAckTimersRef.current.set(inviteId, tid)

      return initialLink
    },
    [clearGuestInviteAckTimer, signAndPublishSignal]
  )

  const revokeGuestInvite = useCallback(
    async (hostPubkey: string, inviteId: string): Promise<void> => {
      if (!isHex64(hostPubkey) || !inviteId.trim()) return
      const pk = hostPubkey.trim().toLowerCase()
      const cleanId = inviteId.trim()
      clearGuestInviteAckTimer(cleanId)

      setGuestInvitesByHost((prev) => {
        const curList = prev[pk] ?? []
        if (curList.length === 0) return prev
        const nextList = curList.map((item) =>
          item.inviteId === cleanId ? { ...item, status: 'revoked' as const } : item
        )
        const next = { ...prev, [pk]: nextList }
        guestInvitesByHostRef.current = next
        return next
      })

      await signAndPublishSignal(pk, {
        v: 1,
        type: 'revoke-guest-invite',
        inviteId: cleanId,
        ts: Date.now(),
      })
      pushToastRef.current?.(
        'info',
        'One-time link revoked',
        'The guest invite can no longer be used.'
      )
    },
    [clearGuestInviteAckTimer, signAndPublishSignal]
  )

  const disconnectGuestSession = useCallback(
    async (hostPubkey: string, sessionId: string): Promise<void> => {
      if (!isHex64(hostPubkey) || !sessionId.trim()) return
      const pk = hostPubkey.trim().toLowerCase()
      const cleanSessionId = sessionId.trim()

      await signAndPublishSignal(pk, {
        v: 1,
        type: 'disconnect',
        sessionId: cleanSessionId,
        reason: 'Ended by owner',
        ts: Date.now(),
      })

      setGuestInvitesByHost((prev) => {
        const curList = prev[pk] ?? []
        if (curList.length === 0) return prev
        const nextList = curList.map((item) =>
          item.sessionId === cleanSessionId ? { ...item, status: 'ended' as const } : item
        )
        const next = { ...prev, [pk]: nextList }
        guestInvitesByHostRef.current = next
        return next
      })
      pushToastRef.current?.('info', 'Guest session ended', 'Disconnected remote guest viewer.')
    },
    [signAndPublishSignal]
  )

  const applyIncomingGuestInvite = useCallback((parsed: AggregateIncomingGuestInvite) => {
    incomingGuestInviteRef.current = parsed
    setIncomingGuestInvite(parsed)
    if (parsed.relays.length > 0) {
      setExtraGuestRelays(parsed.relays)
    }
    setActive(true)
  }, [])

  const consumeGuestInviteUrl = useCallback(
    (urlOrHash: string): { ok: boolean; error?: string } => {
      const parsed = parseGuestInviteFromUrlOrHash(urlOrHash)
      if (!parsed) {
        return { ok: false, error: 'Invalid one-time remote access link.' }
      }
      if (Date.now() > parsed.expiresAt) {
        return { ok: false, error: 'This one-time access link has expired.' }
      }
      applyIncomingGuestInvite(parsed)
      return { ok: true }
    },
    [applyIncomingGuestInvite]
  )

  const dismissIncomingGuestInvite = useCallback(() => {
    incomingGuestInviteRef.current = null
    setIncomingGuestInvite(null)
    if (!activeSessionRef.current?.isGuestSession) {
      setExtraGuestRelays([])
    }
  }, [])

  const connectWithGuestInvite = useCallback(
    async (inviteArg?: AggregateIncomingGuestInvite): Promise<void> => {
      const invite = inviteArg ?? incomingGuestInviteRef.current
      if (!invite) return
      if (Date.now() > invite.expiresAt) {
        incomingGuestInviteRef.current = null
        setIncomingGuestInvite(null)
        pushToastRef.current?.(
          'warning',
          'Invite link expired',
          'Ask the host owner to generate a fresh one-time link.'
        )
        return
      }

      const mergedRelays = Array.from(new Set([...invite.relays, ...relaysRef.current])).slice(0, 14)
      setExtraGuestRelays(invite.relays)
      setActive(true)
      incomingGuestInviteRef.current = null
      setIncomingGuestInvite(null)

      await startRemoteSession({
        hostPubkey: invite.hostPubkey,
        hostName: invite.hostName,
        displays: [],
        displayIndex: 0,
        qualityPreset: settingsRef.current.defaultQuality,
        isGuestSession: true,
        viewOnly: invite.viewOnly,
        inviteId: invite.inviteId,
        inviteSecret: invite.inviteSecret,
        relaysOverride: mergedRelays,
        sourceInvite: invite,
      })
    },
    [startRemoteSession]
  )

  const refreshAndroidHostStatus = useCallback(async (): Promise<void> => {
    if (!isAndroidAggregateHostSupported()) {
      setAndroidHost((prev) => (prev.supported ? { ...prev, supported: false } : prev))
      return
    }
    try {
      const st = await AgnostrAggregateHost.getStatus()
      const runtime = androidHostRuntimeRef.current
      setAndroidHost((prev) => ({
        ...prev,
        supported: Boolean(st.supported),
        capturing: Boolean(st.capturing),
        enabled: Boolean(runtime && st.capturing),
        accessibilityEnabled: Boolean(st.accessibilityEnabled),
        deviceName: prev.enabled ? prev.deviceName : st.deviceName || st.model || prev.deviceName,
        width: st.width > 0 ? st.width : prev.width,
        height: st.height > 0 ? st.height : prev.height,
        hostPubkey: runtime?.hostPubkey ?? prev.hostPubkey,
        hostNpub: runtime?.hostNpub ?? prev.hostNpub,
      }))
      runtime?.updateDeviceMeta({
        width: st.width,
        height: st.height,
        accessibilityEnabled: Boolean(st.accessibilityEnabled),
      })
    } catch {
      // Native plugin unavailable in web build
    }
  }, [])

  const startAndroidHost = useCallback(
    async (deviceName?: string): Promise<{ ok: boolean; error?: string }> => {
      if (!isAndroidAggregateHostSupported()) {
        return {
          ok: false,
          error: 'Android screen hosting is only available inside the Agnostr Android app.',
        }
      }
      if (!isHex64(myPubkeyRef.current)) {
        return { ok: false, error: 'Identity keypair is not initialized yet.' }
      }

      try {
        const status = await AgnostrAggregateHost.getStatus()
        const finalName =
          deviceName?.trim().slice(0, 64) ||
          status.deviceName?.trim() ||
          status.model?.trim() ||
          'Android Phone'

        const cap = await AgnostrAggregateHost.startCapture({
          maxWidth: 720,
          maxFps: 12,
          jpegQuality: 62,
        })

        if (androidHostRuntimeRef.current) {
          await androidHostRuntimeRef.current.stop()
          androidHostRuntimeRef.current = null
        }

        const width = cap.width && cap.width > 0 ? cap.width : status.width || 1080
        const height = cap.height && cap.height > 0 ? cap.height : status.height || 2400
        const accessibilityEnabled =
          typeof cap.accessibilityEnabled === 'boolean'
            ? cap.accessibilityEnabled
            : Boolean(status.accessibilityEnabled)

        const runtime = new AndroidAggregateHostRuntime({
          relayPool,
          ownerPubkey: myPubkeyRef.current,
          getRelays: () => relaysRef.current,
          getTurnConfig: () => turnConfigRef.current,
          deviceName: finalName,
          width,
          height,
          accessibilityEnabled,
          onStateChange: (patch) => {
            setAndroidHost((prev) => ({
              ...prev,
              ...(typeof patch.capturing === 'boolean'
                ? { capturing: patch.capturing, enabled: patch.capturing }
                : {}),
              ...(typeof patch.accessibilityEnabled === 'boolean'
                ? { accessibilityEnabled: patch.accessibilityEnabled }
                : {}),
              ...(typeof patch.width === 'number' ? { width: patch.width } : {}),
              ...(typeof patch.height === 'number' ? { height: patch.height } : {}),
              ...(typeof patch.activeClientCount === 'number'
                ? { activeClientCount: patch.activeClientCount }
                : {}),
              ...(patch.error !== undefined ? { error: patch.error } : {}),
            }))
            if (patch.capturing === false && androidHostRuntimeRef.current === runtime) {
              androidHostRuntimeRef.current = null
            }
          },
        })
        androidHostRuntimeRef.current = runtime
        await runtime.start()

        // Sync this Android device to user's NIP-78 fleet and mark strictly device-local here
        await authorizeHostInternal(runtime.hostPubkey, undefined, {
          v: 1,
          type: 'presence',
          deviceId: runtime.deviceId,
          name: finalName,
          os: 'android',
          arch: 'arm64',
          version: LATEST_AGGREGATE_HOST_VERSION,
          displays: [runtime.getDisplayInfo()],
          capabilities: runtime.getCapabilities(),
          busy: false,
          ts: Date.now(),
        })
        setHostIsLocalMachine(runtime.hostPubkey, true)

        setAndroidHost({
          supported: true,
          enabled: true,
          capturing: true,
          accessibilityEnabled,
          hostPubkey: runtime.hostPubkey,
          hostNpub: runtime.hostNpub,
          deviceName: finalName,
          width,
          height,
          activeClientCount: 0,
          error: null,
        })
        pushToastRef.current?.(
          'success',
          'Android device is now hosting',
          `${finalName} is ready for encrypted remote access from your other devices.`
        )
        return { ok: true }
      } catch (err) {
        const msg =
          err instanceof Error
            ? err.message
            : 'Screen sharing permission was declined or unavailable.'
        setAndroidHost((prev) => ({
          ...prev,
          enabled: false,
          capturing: false,
          error: msg,
        }))
        return { ok: false, error: msg }
      }
    },
    [authorizeHostInternal, relayPool, setHostIsLocalMachine]
  )

  const stopAndroidHost = useCallback(async (): Promise<void> => {
    const runtime = androidHostRuntimeRef.current
    androidHostRuntimeRef.current = null
    if (runtime) {
      await runtime.stop()
    } else if (isAndroidAggregateHostSupported()) {
      await AgnostrAggregateHost.stopCapture().catch(() => {})
    }
    setAndroidHost((prev) => ({
      ...prev,
      enabled: false,
      capturing: false,
      activeClientCount: 0,
      error: null,
    }))
  }, [])

  const disconnectAndroidHostSession = useCallback((): void => {
    const runtime = androidHostRuntimeRef.current
    if (!runtime) return
    runtime.disconnectActiveSession('host-local-disconnect')
    pushToastRef.current?.(
      'info',
      'Ended active remote session',
      'Disconnected the active viewer from this Android device.'
    )
  }, [])

  const openAndroidAccessibilitySettings = useCallback(async (): Promise<void> => {
    if (!isAndroidAggregateHostSupported()) return
    try {
      await AgnostrAggregateHost.openAccessibilitySettings()
    } catch {
      // Ignore error outside Android runtime
    }
  }, [])

  const handleParsedSignal = useCallback(
    async (senderPubkey: string, payload: AggregateSignalPayload) => {
      if (payload.type === 'ssh-access') {
        sshAccess.receive(senderPubkey, payload)
        return
      }
      if (payload.type === 'cloud-answer') {
        cloud.acceptAnswer(senderPubkey, payload.sessionId, payload.sdp)
        return
      }
      const nowMs = Date.now()

      if (payload.type === 'presence') {
        const entry: LivePresenceEntry = {
          hostPubkey: senderPubkey,
          deviceId: payload.deviceId,
          name: payload.name,
          os: payload.os,
          arch: payload.arch,
          version: payload.version,
          displays: payload.displays,
          capabilities: payload.capabilities,
          busy: payload.busy,
          lastSeenAt: nowMs,
        }
        setLivePresenceByPk((prev) => {
          const next = { ...prev, [senderPubkey]: entry }
          livePresenceRef.current = next
          return next
        })

        // Refresh active session display list & TCC/capability flags if connected to this host
        if (activeSessionRef.current?.hostPubkey === senderPubkey) {
          const nextScreenMissing = payload.capabilities.includes(
            AGGREGATE_SCREEN_RECORDING_MISSING_CAPABILITY
          )
          const nextAxMissing = payload.capabilities.includes(
            AGGREGATE_ACCESSIBILITY_MISSING_CAPABILITY
          )
          const nextSupportsVdisp = payload.capabilities.includes(
            AGGREGATE_VIRTUAL_DISPLAY_CAPABILITY
          )
          setActiveSession((prev) =>
            prev && prev.hostPubkey === senderPubkey
              ? {
                  ...prev,
                  hostOs: payload.os,
                  supportsVirtualDisplay: nextSupportsVdisp,
                  screenRecordingMissing: nextScreenMissing,
                  accessibilityMissing: nextAxMissing,
                  ...(payload.displays.length > 0 ? { displays: payload.displays } : {}),
                }
              : prev
          )
        }

        // Check if host carries a valid SHA-256 pairing proof matching active pairing session
        const pairing = pairingSessionRef.current
        if (
          pairing &&
          nowMs <= pairing.expiresAt &&
          payload.pairProof &&
          verifyPairingProof(pairing.token, senderPubkey, payload.pairProof)
        ) {
          const alreadyMatched = pairing.matchedHostPubkey === senderPubkey
          const announcedName = payload.name.trim()
          const fallbackLabel = !announcedName ? pairing.suggestedName || undefined : undefined
          const ok = await authorizeHostInternal(senderPubkey, fallbackLabel, payload)
          if (ok && pairing.isThisComputer && !payload.capabilities.includes('locality-v1')) {
            setHostIsLocalMachine(senderPubkey, true)
          }
          if (ok && !alreadyMatched) {
            const updatedPairing: AggregatePairingSession = {
              ...pairing,
              matchedHostPubkey: senderPubkey,
            }
            pairingSessionRef.current = updatedPairing
            setPairingSession(updatedPairing)
            pushToastRef.current?.(
              'success',
              'Computer paired & online',
              `${announcedName || pairing.suggestedName || 'Computer'} connected with verified pairing proof.`
            )
          }
          return
        }

        // Keep cached display metadata fresh for already-authorized hosts
        const existingAuth = authorizedRecordsRef.current.find(
          (r) => r.hostPubkey === senderPubkey
        )
        if (existingAuth) {
          const updated = authorizedRecordsRef.current.map((r) =>
            r.hostPubkey === senderPubkey
              ? {
                  ...r,
                  deviceId: payload.deviceId || r.deviceId,
                  name: payload.name || r.name,
                  os: payload.os,
                  arch: payload.arch || r.arch,
                  version: payload.version || r.version,
                  displays: payload.displays.length > 0 ? payload.displays : r.displays,
                  capabilities:
                    payload.capabilities.length > 0 ? payload.capabilities : r.capabilities,
                  lastSeenAt: nowMs,
                }
              : r
          )
          authorizedRecordsRef.current = updated
          setAuthorizedRecords(updated)
          saveCachedAggregateSyncState(myPubkeyRef.current, {
            hosts: updated,
            removedHosts: removedHostsRef.current,
            settings: settingsRef.current,
            updatedAt: syncUpdatedAtRef.current,
          })
        }

        // Detect completed remote self-update once the host reconnects with the new version
        const pendingUpdate = hostUpdateStatesRef.current[senderPubkey]
        if (
          pendingUpdate &&
          payload.version &&
          !isNewerHostVersion(payload.version, latestHostVersionRef.current)
        ) {
          clearHostUpdateState(senderPubkey)
          const hostName =
            existingAuth?.customLabel || payload.name || existingAuth?.name || 'Computer'
          pushToastRef.current?.(
            'success',
            `${hostName} updated to v${payload.version}`,
            'Aggregate Host restarted and is ready.'
          )
        }
        return
      }

      if (payload.type === 'update-status') {
        const existingAuth = authorizedRecordsRef.current.find(
          (r) => r.hostPubkey === senderPubkey
        )
        if (!existingAuth) return
        const hostName =
          existingAuth.customLabel ||
          livePresenceRef.current[senderPubkey]?.name ||
          existingAuth.name ||
          'Computer'
        const targetVer = payload.targetVersion || latestHostVersionRef.current

        if (payload.phase === 'up-to-date') {
          clearHostUpdateState(senderPubkey)
          pushToastRef.current?.(
            'success',
            `${hostName} is up to date`,
            `Running Aggregate Host v${payload.currentVersion}.`
          )
          return
        }

        if (payload.phase === 'error') {
          clearHostUpdateTimer(senderPubkey)
          const errState: AggregateHostUpdateState = {
            requestId: payload.requestId,
            phase: 'error',
            targetVersion: targetVer,
            message: payload.message || 'Remote update failed.',
            updatedAt: nowMs,
          }
          setHostUpdateStates((prev) => {
            const next = { ...prev, [senderPubkey]: errState }
            hostUpdateStatesRef.current = next
            return next
          })
          pushToastRef.current?.(
            'error',
            `${hostName} update failed`,
            payload.message || 'Check host logs or run the update command manually.'
          )
          return
        }

        const nextState: AggregateHostUpdateState = {
          requestId: payload.requestId,
          phase: payload.phase,
          targetVersion: targetVer,
          ...(payload.message ? { message: payload.message } : {}),
          updatedAt: nowMs,
        }
        setHostUpdateStates((prev) => {
          const next = { ...prev, [senderPubkey]: nextState }
          hostUpdateStatesRef.current = next
          return next
        })
        armHostUpdateTimeout(senderPubkey, payload.requestId, targetVer)
        return
      }

      if (payload.type === 'guest-invite-ack') {
        clearGuestInviteAckTimer(payload.inviteId)
        const tracked = (guestInvitesByHostRef.current[senderPubkey] ?? []).some(
          (item) => item.inviteId === payload.inviteId
        )
        if (!tracked) return
        setGuestInvitesByHost((prev) => {
          const curList = prev[senderPubkey]
          if (!curList || curList.length === 0) return prev
          let found = false
          const nextList = curList.map((item) => {
            if (item.inviteId !== payload.inviteId) return item
            found = true
            return {
              ...item,
              expiresAt: payload.expiresAt || item.expiresAt,
              status: payload.ok ? ('active' as const) : ('error' as const),
              ...(payload.error ? { error: payload.error } : { error: undefined }),
            }
          })
          if (!found) return prev
          const next = { ...prev, [senderPubkey]: nextList }
          guestInvitesByHostRef.current = next
          return next
        })
        if (!payload.ok) {
          pushToastRef.current?.(
            'error',
            'Guest invite rejected by host',
            payload.error || 'Unable to register one-time access link.'
          )
        }
        return
      }

      if (payload.type === 'guest-invite-status') {
        clearGuestInviteAckTimer(payload.inviteId)
        const tracked = (guestInvitesByHostRef.current[senderPubkey] ?? []).some(
          (item) => item.inviteId === payload.inviteId
        )
        if (!tracked) return
        setGuestInvitesByHost((prev) => {
          const curList = prev[senderPubkey]
          if (!curList || curList.length === 0) return prev
          let found = false
          const nextList = curList.map((item) => {
            if (item.inviteId !== payload.inviteId) return item
            found = true
            return {
              ...item,
              status: payload.status,
              ...(payload.sessionId ? { sessionId: payload.sessionId } : {}),
              ...(payload.guestPubkey ? { guestPubkey: payload.guestPubkey } : {}),
            }
          })
          if (!found) return prev
          const next = { ...prev, [senderPubkey]: nextList }
          guestInvitesByHostRef.current = next
          return next
        })
        if (payload.status === 'claimed') {
          pushToastRef.current?.(
            'info',
            'Guest connected via one-time link',
            'A guest claimed your single-use link. You can end their session anytime.'
          )
        } else if (payload.status === 'ended') {
          pushToastRef.current?.('info', 'Guest session ended', 'The remote guest disconnected.')
        }
        return
      }

      const rt = rtcRef.current
      if (!rt || rt.closed || rt.hostPubkey !== senderPubkey) return

      if (payload.type === 'connect-answer' && payload.sessionId === rt.sessionId) {
        // Strict DTLS SHA-256 fingerprint check inside NIP-44 authenticated SDP
        const fingerprints = extractSdpDtlsFingerprints(payload.sdp)
        if (fingerprints.length === 0) {
          teardownRtc(true, 'Missing DTLS fingerprint in SDP answer')
          setActiveSession((prev) =>
            prev && prev.sessionId === rt.sessionId
              ? {
                  ...prev,
                  phase: 'error',
                  error: 'Rejected remote SDP answer without a valid SHA-256 DTLS fingerprint.',
                }
              : prev
          )
          return
        }

        try {
          const aesKey = await deriveAggregateSessionKey({
            conversationKey: rt.conversationKey,
            sessionId: rt.sessionId,
            clientNonce: rt.clientNonce,
            hostNonce: payload.hostNonce,
          })
          if (rt.closed || rtcRef.current !== rt) return
          rt.aesKey = aesKey

          await rt.pc.setRemoteDescription({
            type: 'answer',
            sdp: payload.sdp,
          })
          if (rt.closed || rtcRef.current !== rt) return
          rt.remoteDescriptionSet = true

          // Drain any ICE candidates that arrived prior to SDP answer
          const queued = rt.pendingRemoteIce.splice(0, rt.pendingRemoteIce.length)
          for (const cand of queued) {
            try {
              await rt.pc.addIceCandidate({
                candidate: cand.candidate,
                sdpMid: cand.sdpMid ?? null,
                sdpMLineIndex: cand.sdpMLineIndex ?? null,
              })
            } catch {
              // Ignore individual malformed ICE candidate
            }
          }

          if (payload.displays && payload.displays.length > 0) {
            setLivePresenceByPk((prev) => {
              const existing = prev[senderPubkey]
              if (!existing) return prev
              const next = {
                ...prev,
                [senderPubkey]: { ...existing, displays: payload.displays! },
              }
              livePresenceRef.current = next
              return next
            })
          }

          setActiveSession((prev) => {
            if (!prev || prev.sessionId !== rt.sessionId) return prev
            const mergedDisplays =
              payload.displays && payload.displays.length > 0
                ? payload.displays
                : prev.displays.length > 0
                  ? prev.displays
                  : [payload.activeDisplay]
            const activeIdx = mergedDisplays.findIndex(
              (d) => d.id === payload.activeDisplay.id
            )
            return {
              ...prev,
              phase: rt.controlDc?.readyState === 'open' ? 'connected' : 'connecting',
              activeDisplayIndex: activeIdx >= 0 ? activeIdx : prev.activeDisplayIndex,
              displays: mergedDisplays,
              virtualDisplayBusy: false,
              stats: {
                ...prev.stats,
                codec: payload.codec,
                dtlsFingerprintVerified: true,
              },
            }
          })

          if (rt.controlDc?.readyState === 'open') {
            sendEncryptedMessage({ t: 'ping', ts: Date.now() }, 'control')
            scheduleInitialKeyframeNudges(rt)
          }
        } catch (err) {
          teardownRtc(false)
          setActiveSession((prev) =>
            prev && prev.sessionId === rt.sessionId
              ? {
                  ...prev,
                  phase: 'error',
                  error:
                    err instanceof Error
                      ? err.message
                      : 'Failed to establish encrypted WebRTC session.',
                }
              : prev
          )
        }
        return
      }

      if (payload.type === 'ice' && payload.sessionId === rt.sessionId) {
        for (const cand of payload.candidates) {
          if (!rt.remoteDescriptionSet) {
            if (rt.pendingRemoteIce.length < MAX_PENDING_REMOTE_ICE) {
              rt.pendingRemoteIce.push(cand)
            }
          } else {
            void rt.pc
              .addIceCandidate({
                candidate: cand.candidate,
                sdpMid: cand.sdpMid ?? null,
                sdpMLineIndex: cand.sdpMLineIndex ?? null,
              })
              .catch(() => {})
          }
        }
        return
      }

      if (
        payload.type === 'disconnect' &&
        (payload.sessionId === rt.sessionId || payload.sessionId === '*')
      ) {
        if (payload.reason === 'self-connect') {
          setHostIsLocalMachine(senderPubkey, true)
          teardownRtc(false)
          setActiveSession(null)
          pushToastRef.current?.(
            'info',
            'Cannot connect to this computer from itself',
            'Open Agnostr on your phone or another device to control this computer.'
          )
          return
        }
        if (payload.reason === 'invite-invalid' || payload.reason === 'invite-expired') {
          teardownRtc(false)
          setActiveSession(null)
          if (!incomingGuestInviteRef.current) {
            setExtraGuestRelays([])
          }
          pushToastRef.current?.(
            payload.reason === 'invite-expired' ? 'warning' : 'error',
            payload.reason === 'invite-expired'
              ? 'One-time invite expired'
              : 'One-time invite invalid or already used',
            'Single-use links expire automatically and can only be claimed once. Ask the owner for a new link.'
          )
          return
        }
        teardownRtc(false)
        setActiveSession(null)
        if (!incomingGuestInviteRef.current) {
          setExtraGuestRelays([])
        }
        const endedLocally =
          payload.reason === 'host-local-disconnect' || payload.reason === 'owner-ended-locally'
        pushToastRef.current?.(
          'info',
          'Remote session ended',
          endedLocally
            ? 'Ended locally on the host device.'
            : payload.reason || 'The remote host closed the connection.'
        )
      }
    },
    [
      armHostUpdateTimeout,
      authorizeHostInternal,
      sshAccess,
      cloud,
      clearGuestInviteAckTimer,
      clearHostUpdateState,
      clearHostUpdateTimer,
      scheduleInitialKeyframeNudges,
      sendEncryptedMessage,
      setHostIsLocalMachine,
      teardownRtc,
    ]
  )
  handleParsedSignalRef.current = handleParsedSignal

  // Input & session controls
  const selectDisplay = useCallback(
    (index: number) => {
      const safeIdx = Math.max(0, Math.min(15, Math.trunc(index)))
      setActiveSession((prev) =>
        prev ? { ...prev, activeDisplayIndex: safeIdx, hostCursor: null } : prev
      )
      sendEncryptedMessage({ t: 'ds', index: safeIdx }, 'control')
      const curSession = activeSessionRef.current
      const activeHostPk = curSession?.hostPubkey
      if (activeHostPk && isHex64(activeHostPk) && !curSession?.isGuestSession) {
        void setHostPreferredDisplay(activeHostPk, safeIdx)
      }
    },
    [sendEncryptedMessage, setHostPreferredDisplay]
  )

  const setSessionViewOnly = useCallback((viewOnly: boolean) => {
    setActiveSession((prev) => {
      if (!prev) return prev
      // Cannot unlock a host-enforced guest view-only session
      if (prev.viewOnly && !viewOnly) return prev
      return { ...prev, localViewOnly: Boolean(viewOnly) }
    })
  }, [])

  const armVirtualDisplayBusyTimeout = useCallback((rt: ActiveRtcRuntime) => {
    if (rt.virtualDisplayBusyTimer !== null) {
      window.clearTimeout(rt.virtualDisplayBusyTimer)
    }
    rt.virtualDisplayBusyTimer = window.setTimeout(() => {
      rt.virtualDisplayBusyTimer = null
      if (rt.closed || rtcRef.current !== rt) return
      setActiveSession((prev) =>
        prev && prev.sessionId === rt.sessionId ? { ...prev, virtualDisplayBusy: false } : prev
      )
    }, 12_000)
  }, [])

  const createVirtualDisplay = useCallback(
    (spec: AggregateVirtualDisplaySpec) => {
      const curSession = activeSessionRef.current
      const rt = rtcRef.current
      if (!curSession || curSession.isGuestSession || !rt || rt.closed || !rt.aesKey) return
      const clean = sanitizeVirtualDisplaySpec(spec)
      if (!clean) return
      setActiveSession((prev) =>
        prev && prev.sessionId === rt.sessionId ? { ...prev, virtualDisplayBusy: true } : prev
      )
      armVirtualDisplayBusyTimeout(rt)
      sendEncryptedMessage({ t: 'vdisp-create', ...clean }, 'control')
    },
    [armVirtualDisplayBusyTimeout, sendEncryptedMessage]
  )

  const removeVirtualDisplay = useCallback(
    (displayIndex?: number) => {
      const curSession = activeSessionRef.current
      const rt = rtcRef.current
      if (!curSession || curSession.isGuestSession || !rt || rt.closed || !rt.aesKey) return
      const cleanIdx =
        typeof displayIndex === 'number' && Number.isFinite(displayIndex)
          ? Math.max(0, Math.min(15, Math.trunc(displayIndex)))
          : undefined
      setActiveSession((prev) =>
        prev && prev.sessionId === rt.sessionId ? { ...prev, virtualDisplayBusy: true } : prev
      )
      armVirtualDisplayBusyTimeout(rt)
      sendEncryptedMessage(
        { t: 'vdisp-remove', ...(cleanIdx !== undefined ? { index: cleanIdx } : {}) },
        'control'
      )
    },
    [armVirtualDisplayBusyTimeout, sendEncryptedMessage]
  )

  const setQualityPreset = useCallback(
    (preset: AggregateQualityPreset) => {
      const { maxFps, maxBitrateKbps } = getQualityParams(preset)
      setActiveSession((prev) => (prev ? { ...prev, quality: preset } : prev))
      sendEncryptedMessage({ t: 'q', fps: maxFps, bitrateKbps: maxBitrateKbps }, 'control')

      // Persist both per-host preferred quality (for owner's hosts) and global defaultQuality atomically
      const nowMs = Date.now()
      const cur = settingsRef.current
      const curSession = activeSessionRef.current
      const activeHostPk = !curSession?.isGuestSession
        ? curSession?.hostPubkey?.trim().toLowerCase()
        : undefined
      const nextDefaultTs = Math.max(nowMs, cur.fieldUpdatedAt.defaultQuality + 1)
      const nextPrefQual = { ...cur.preferredQualityByHost }
      const nextPrefQualTs = { ...cur.preferredQualityUpdatedAt }
      let maxTs = nextDefaultTs
      if (activeHostPk && isHex64(activeHostPk)) {
        const hostTs = Math.max(nowMs, (cur.preferredQualityUpdatedAt[activeHostPk] ?? 0) + 1)
        nextPrefQual[activeHostPk] = preset
        nextPrefQualTs[activeHostPk] = hostTs
        if (hostTs > maxTs) maxTs = hostTs
      }
      const nextSettings: AggregateSyncedSettings = {
        ...cur,
        defaultQuality: preset,
        preferredQualityByHost: nextPrefQual,
        preferredQualityUpdatedAt: nextPrefQualTs,
        fieldUpdatedAt: {
          ...cur.fieldUpdatedAt,
          defaultQuality: nextDefaultTs,
        },
        updatedAt: Math.max(maxTs, cur.updatedAt + 1),
      }
      void publishSyncState({
        hosts: authorizedRecordsRef.current,
        removedHosts: removedHostsRef.current,
        settings: nextSettings,
        updatedAt: Math.max(maxTs, syncUpdatedAtRef.current + 1),
      })
    },
    [publishSyncState, sendEncryptedMessage]
  )

  const sendPointerMove = useCallback(
    (xNorm: number, yNorm: number) => {
      if (activeSessionRef.current?.viewOnly || activeSessionRef.current?.localViewOnly) return
      const rt = rtcRef.current
      if (!rt || rt.closed || !rt.aesKey) return
      const x = clamp01(xNorm)
      const y = clamp01(yNorm)
      const now = performance.now()
      const elapsed = now - rt.lastPointerSentAt

      if (elapsed >= POINTER_MOVE_INTERVAL_MS) {
        rt.lastPointerSentAt = now
        rt.queuedPointerMove = null
        sendEncryptedMessage({ t: 'mm', x, y }, 'pointer')
        return
      }

      rt.queuedPointerMove = { x, y }
      if (rt.pointerThrottleTimer === null) {
        rt.pointerThrottleTimer = window.setTimeout(() => {
          rt.pointerThrottleTimer = null
          if (
            rt.closed ||
            !rt.queuedPointerMove ||
            activeSessionRef.current?.viewOnly ||
            activeSessionRef.current?.localViewOnly
          ) {
            return
          }
          const next = rt.queuedPointerMove
          rt.queuedPointerMove = null
          rt.lastPointerSentAt = performance.now()
          sendEncryptedMessage({ t: 'mm', x: next.x, y: next.y }, 'pointer')
        }, Math.max(4, POINTER_MOVE_INTERVAL_MS - elapsed))
      }
    },
    [sendEncryptedMessage]
  )

  const sendPointerButton = useCallback(
    (type: 'down' | 'up', button: 0 | 1 | 2, xNorm: number, yNorm: number) => {
      if (activeSessionRef.current?.viewOnly || activeSessionRef.current?.localViewOnly) return
      sendEncryptedMessage(
        {
          t: type === 'down' ? 'md' : 'mu',
          b: button,
          x: clamp01(xNorm),
          y: clamp01(yNorm),
        },
        'control'
      )
    },
    [sendEncryptedMessage]
  )

  const sendWheel = useCallback(
    (dx: number, dy: number, anchor?: { x: number; y: number }) => {
      if (activeSessionRef.current?.viewOnly || activeSessionRef.current?.localViewOnly) return
      if (!Number.isFinite(dx) || !Number.isFinite(dy)) return
      if (anchor) {
        // Send both events on the ordered channel so the first scroll reaches the intended window.
        sendEncryptedMessage({ t: 'mm', x: clamp01(anchor.x), y: clamp01(anchor.y) }, 'control')
      }
      sendEncryptedMessage(
        {
          t: 'mw',
          dx: Math.round(dx),
          dy: Math.round(dy),
        },
        'control'
      )
    },
    [sendEncryptedMessage]
  )

  const sendKey = useCallback(
    (
      type: 'down' | 'up',
      payload: {
        code: string
        key: string
        shift?: boolean
        ctrl?: boolean
        alt?: boolean
        meta?: boolean
      }
    ) => {
      if (activeSessionRef.current?.viewOnly || activeSessionRef.current?.localViewOnly) return
      sendEncryptedMessage(
        {
          t: type === 'down' ? 'kd' : 'ku',
          code: payload.code.slice(0, 48),
          key: payload.key.slice(0, 48),
          ...(payload.shift ? { shift: true } : {}),
          ...(payload.ctrl ? { ctrl: true } : {}),
          ...(payload.alt ? { alt: true } : {}),
          ...(payload.meta ? { meta: true } : {}),
        },
        'control'
      )
    },
    [sendEncryptedMessage]
  )

  const sendText = useCallback(
    (text: string) => {
      if (activeSessionRef.current?.viewOnly || activeSessionRef.current?.localViewOnly) return
      if (typeof text !== 'string' || text.length === 0) return
      const safe = text.slice(0, AGGREGATE_MAX_TEXT_INPUT_LEN)
      if (!safe) return
      sendEncryptedMessage({ t: 'txt', text: safe }, 'control')
    },
    [sendEncryptedMessage]
  )

  const sendCombo = useCallback(
    (name: AggregateComboName) => {
      if (activeSessionRef.current?.viewOnly || activeSessionRef.current?.localViewOnly) return
      sendEncryptedMessage({ t: 'combo', name }, 'control')
    },
    [sendEncryptedMessage]
  )

  const sendClipboard = useCallback(
    (text: string) => {
      if (activeSessionRef.current?.viewOnly || activeSessionRef.current?.localViewOnly) return
      if (typeof text !== 'string' || text.length === 0) return
      sendEncryptedMessage(
        { t: 'cb', text: text.slice(0, AGGREGATE_MAX_CLIPBOARD_LEN) },
        'control'
      )
    },
    [sendEncryptedMessage]
  )

  const getInstallCommands = useCallback(
    (os: 'macos' | 'linux' | 'windows', pairing: AggregatePairingSession): AggregateInstallCommands =>
      buildInstallCommands({
        os,
        myNpub,
        pairToken: pairing.token,
        suggestedName: pairing.suggestedName,
        relays: relaysRef.current,
      }),
    [myNpub]
  )

  // Reset per-identity state on identity switch / rotation
  useEffect(() => {
    if (prevPubkeyRef.current === myPubkey) return
    prevPubkeyRef.current = myPubkey
    teardownRtc(false)
    if (androidHostRuntimeRef.current) {
      const rt = androidHostRuntimeRef.current
      androidHostRuntimeRef.current = null
      void rt.stop()
      setAndroidHost((prev) => ({
        ...prev,
        enabled: false,
        capturing: false,
        activeClientCount: 0,
      }))
    }
    setActiveSession(null)
    pairingSessionRef.current = null
    setPairingSession(null)
    if (convergencePublishTimerRef.current !== null) {
      window.clearTimeout(convergencePublishTimerRef.current)
      convergencePublishTimerRef.current = null
    }
    for (const timerId of updateTimersRef.current.values()) {
      window.clearTimeout(timerId)
    }
    updateTimersRef.current.clear()
    for (const timerId of guestInviteAckTimersRef.current.values()) {
      window.clearTimeout(timerId)
    }
    guestInviteAckTimersRef.current.clear()
    guestInvitesByHostRef.current = {}
    setGuestInvitesByHost({})
    hostUpdateStatesRef.current = {}
    setHostUpdateStates({})
    seenSignalIdsRef.current.clear()
    seenSyncEventIdsRef.current.clear()
    lastSyncCreatedAtSecRef.current = 0
    const loaded = loadCachedAggregateSyncState(myPubkey)
    authorizedRecordsRef.current = loaded.hosts
    removedHostsRef.current = loaded.removedHosts
    settingsRef.current = loaded.settings
    syncUpdatedAtRef.current = loaded.updatedAt
    setAuthorizedRecords(loaded.hosts)
    setSettings(loaded.settings)
    livePresenceRef.current = {}
    setLivePresenceByPk({})
  }, [myPubkey, teardownRtc])

  // Parse one-time guest invite links from URL hash/query on boot & hashchange, immediately scrubbing secret from URL
  useEffect(() => {
    if (typeof window === 'undefined') return
    const checkLocationForInvite = () => {
      const rawHash = window.location.hash || ''
      const rawSearch = window.location.search || ''
      const parsed =
        parseGuestInviteFromUrlOrHash(rawHash) ?? parseGuestInviteFromUrlOrHash(rawSearch)
      if (!parsed) return
      applyIncomingGuestInvite(parsed)
      try {
        window.history.replaceState(window.history.state, '', '#aggregate')
      } catch {
        // Ignore history restrictions in sandboxed webviews
      }
    }
    checkLocationForInvite()
    window.addEventListener('hashchange', checkLocationForInvite)
    return () => {
      window.removeEventListener('hashchange', checkLocationForInvite)
    }
  }, [applyIncomingGuestInvite])

  // Probe native Android host capability/permissions on mount and when returning from Android Settings
  useEffect(() => {
    if (!isAndroidAggregateHostSupported()) return
    void refreshAndroidHostStatus()
    const onVisible = () => {
      if (document.visibilityState === 'visible') {
        void refreshAndroidHostStatus()
      }
    }
    document.addEventListener('visibilitychange', onVisible)
    return () => {
      document.removeEventListener('visibilitychange', onVisible)
    }
  }, [refreshAndroidHostStatus])

  // Subscribe to ephemeral kind:25058 signaling when Aggregate is active, user has saved hosts, or a guest invite/session is active
  const shouldListenPresence =
    active ||
    authorizedRecords.length > 0 ||
    Boolean(incomingGuestInvite) ||
    Boolean(activeSession)
  useEffect(() => {
    if (!shouldListenPresence || !isHex64(myPubkey)) return

    const subId = `agg-sig-${myPubkey.slice(0, 10)}`
    const unsub = relayPool.subscribe(
      subId,
      signalRelays,
      [
        {
          kinds: [KIND_AGGREGATE_SIGNAL],
          '#p': [myPubkey],
          '#t': [AGGREGATE_SIGNAL_TAG],
        },
      ],
      {
        onEvent: (ev: NostrEvent) => {
          if (seenSignalIdsRef.current.has(ev.id)) return
          seenSignalIdsRef.current.add(ev.id)
          if (seenSignalIdsRef.current.size > MAX_SEEN_SIGNAL_IDS) {
            const first = seenSignalIdsRef.current.values().next().value
            if (typeof first === 'string') seenSignalIdsRef.current.delete(first)
          }
          const material = identityManager.getMasterKeyMaterial()
          void parseAggregateSignalEvent(ev, material).then((parsed) => {
            if (!parsed) return
            void handleParsedSignal(parsed.senderPubkey, parsed.payload)
          })
        },
      }
    )

    const sweepTimer = window.setInterval(() => {
      const now = Date.now()
      setNowTick(now)
      const pairing = pairingSessionRef.current
      if (pairing && !pairing.matchedHostPubkey && now > pairing.expiresAt) {
        pairingSessionRef.current = null
        setPairingSession(null)
      }
    }, PRESENCE_SWEEP_INTERVAL_MS)

    return () => {
      unsub()
      window.clearInterval(sweepTimer)
    }
  }, [shouldListenPresence, myPubkey, signalRelays, relayPool, identityManager, handleParsedSignal])

  // Permanent live multi-device NIP-78 (kind:30078) sync for authorized hosts, tombstones & settings
  useEffect(() => {
    if (!isHex64(myPubkey)) return

    let cancelled = false
    let mergeChain: Promise<void> = Promise.resolve()
    const pingTimers = new Set<number>()

    const pingAddedHosts = (pubkeys: readonly string[], delayMs: number) => {
      if (pubkeys.length === 0) return
      const run = () => {
        if (cancelled) return
        const pingTs = Date.now()
        for (const pk of pubkeys) {
          void signAndPublishSignal(pk, {
            v: 1,
            type: 'ping-hosts',
            ts: pingTs,
          })
        }
      }
      if (delayMs <= 0) {
        run()
        return
      }
      const tid = window.setTimeout(() => {
        pingTimers.delete(tid)
        run()
      }, delayMs)
      pingTimers.add(tid)
    }

    const handleSyncEvent = (ev: NostrEvent) => {
      if (cancelled) return
      if (ev.pubkey.toLowerCase() !== myPubkey) return
      if (seenSyncEventIdsRef.current.has(ev.id)) return
      seenSyncEventIdsRef.current.add(ev.id)
      if (seenSyncEventIdsRef.current.size > 128) {
        const first = seenSyncEventIdsRef.current.values().next().value
        if (typeof first === 'string') seenSyncEventIdsRef.current.delete(first)
      }
      if (ev.created_at > lastSyncCreatedAtSecRef.current) {
        lastSyncCreatedAtSecRef.current = ev.created_at
      }

      mergeChain = mergeChain.then(async () => {
        if (cancelled) return
        const material = identityManager.getMasterKeyMaterial()
        const synced = await parseAuthorizedHostsSyncEvent(ev, material)
        if (cancelled || !synced) return

        const prevHosts = authorizedRecordsRef.current
        const prevHostSet = new Set(prevHosts.map((h) => h.hostPubkey))
        const localSnapshot: CachedAggregateSyncState = {
          hosts: prevHosts,
          removedHosts: removedHostsRef.current,
          settings: settingsRef.current,
          updatedAt: syncUpdatedAtRef.current,
        }
        const merged = mergeAggregateSyncState(localSnapshot, synced)

        if (merged.changed) {
          const nextHostByPk = new Map(merged.state.hosts.map((h) => [h.hostPubkey, h]))
          authorizedRecordsRef.current = merged.state.hosts
          removedHostsRef.current = merged.state.removedHosts
          settingsRef.current = merged.state.settings
          syncUpdatedAtRef.current = merged.state.updatedAt
          setAuthorizedRecords(merged.state.hosts)
          setSettings(merged.state.settings)
          saveCachedAggregateSyncState(myPubkey, merged.state)

          // Clean up any hosts that were revoked remotely
          const revokedPks: string[] = []
          for (const pk of prevHostSet) {
            if (!nextHostByPk.has(pk) && (merged.state.removedHosts[pk] ?? 0) > 0) {
              revokedPks.push(pk)
              clearHostUpdateState(pk)
            }
          }
          if (revokedPks.length > 0) {
            setLivePresenceByPk((prev) => {
              let mutated = false
              const copy = { ...prev }
              for (const pk of revokedPks) {
                if (pk in copy) {
                  delete copy[pk]
                  mutated = true
                }
              }
              if (!mutated) return prev
              livePresenceRef.current = copy
              return copy
            })
          }

          // Reconcile active session on remote revoke or rename
          const curSession = activeSessionRef.current
          if (curSession) {
            const activeRec = nextHostByPk.get(curSession.hostPubkey)
            if (!activeRec && (merged.state.removedHosts[curSession.hostPubkey] ?? 0) > 0) {
              teardownRtc(true, 'Host revoked on another device')
              setActiveSession(null)
              pushToastRef.current?.(
                'info',
                'Computer removed on another device',
                'Disconnected because this computer was removed from your account.'
              )
            } else if (activeRec) {
              const nextName =
                activeRec.customLabel ||
                livePresenceRef.current[curSession.hostPubkey]?.name ||
                activeRec.name
              if (nextName !== curSession.hostName) {
                setActiveSession((prev) =>
                  prev && prev.hostPubkey === curSession.hostPubkey
                    ? { ...prev, hostName: nextName }
                    : prev
                )
              }
            }
          }

          // Ping newly synced hosts so live online status & badge hydrate immediately
          if (
            merged.addedHostPubkeys.length > 0 &&
            (activeRef.current || merged.state.hosts.length > 0)
          ) {
            const presenceAlreadyOpen = activeRef.current || prevHosts.length > 0
            pingAddedHosts(merged.addedHostPubkeys, presenceAlreadyOpen ? 0 : 350)
          }
        }

        if (merged.needsRepublish) {
          if (convergencePublishTimerRef.current !== null) {
            window.clearTimeout(convergencePublishTimerRef.current)
          }
          convergencePublishTimerRef.current = window.setTimeout(() => {
            convergencePublishTimerRef.current = null
            if (cancelled) return
            void publishSyncState({
              hosts: authorizedRecordsRef.current,
              removedHosts: removedHostsRef.current,
              settings: settingsRef.current,
              updatedAt: Math.max(Date.now(), syncUpdatedAtRef.current + 1),
            })
          }, 400)
        }
      })
    }

    const unsub = relayPool.subscribe(
      `agg-sync-${myPubkey.slice(0, 10)}-${syncEpoch}`,
      relays,
      [
        {
          kinds: [KIND_AGGREGATE_HOST_LIST],
          authors: [myPubkey],
          '#d': [AGGREGATE_HOSTS_D_TAG],
          limit: 5,
        },
      ],
      {
        onEvent: handleSyncEvent,
      }
    )

    syncSubCancelRef.current = unsub

    return () => {
      cancelled = true
      unsub()
      if (syncSubCancelRef.current === unsub) {
        syncSubCancelRef.current = null
      }
      for (const tid of pingTimers) {
        window.clearTimeout(tid)
      }
      pingTimers.clear()
      if (convergencePublishTimerRef.current !== null) {
        window.clearTimeout(convergencePublishTimerRef.current)
        convergencePublishTimerRef.current = null
      }
    }
  }, [
    myPubkey,
    relays,
    syncEpoch,
    relayPool,
    identityManager,
    clearHostUpdateState,
    publishSyncState,
    signAndPublishSignal,
    teardownRtc,
  ])

  // Ping saved hosts immediately whenever the user opens the Aggregate tab
  useEffect(() => {
    if (!active || !isHex64(myPubkey)) return
    if (authorizedRecordsRef.current.length > 0) {
      pingSavedHosts()
    }
  }, [active, myPubkey, pingSavedHosts])

  // Refresh live kind:30078 sync subscription when returning from background or regaining network
  useEffect(() => {
    if (!isHex64(myPubkey)) return
    const triggerWakeResync = () => {
      if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return
      const now = Date.now()
      if (now - lastWakeSyncAtRef.current < 3000) return
      lastWakeSyncAtRef.current = now
      setSyncEpoch((n) => n + 1)
    }
    const onVisibility = () => {
      if (document.visibilityState === 'visible') {
        triggerWakeResync()
      }
    }
    document.addEventListener('visibilitychange', onVisibility)
    window.addEventListener('online', triggerWakeResync)
    return () => {
      document.removeEventListener('visibilitychange', onVisibility)
      window.removeEventListener('online', triggerWakeResync)
    }
  }, [myPubkey])

  // Recheck the release on manual refresh so an open tab can offer newly published updates.
  useEffect(() => {
    if (!shouldListenPresence) return
    const controller = new AbortController()
    const baseUrl = import.meta.env.BASE_URL || '/'
    const manifestUrl = `${baseUrl.endsWith('/') ? baseUrl : `${baseUrl}/`}aggregate/version.json`
    void fetch(manifestUrl, { cache: 'no-cache', signal: controller.signal })
      .then((res) => res.ok ? res.json() : null)
      .then((data) => {
        if (controller.signal.aborted || typeof data?.version !== 'string') return
        const version = data.version.trim()
        if (isNewerHostVersion(latestHostVersionRef.current, version)) {
          latestHostVersionRef.current = version
          setLatestHostVersion(version)
        }
      })
      .catch(() => {
        // Keep the latest known version if the manifest is unavailable.
      })
    return () => controller.abort()
  }, [shouldListenPresence, versionCheck])

  // Panic wipe / full reset
  const resetAll = useCallback(() => {
    cloud.closeAll()
    teardownRtc(true, 'Panic wipe')
    if (androidHostRuntimeRef.current) {
      const rt = androidHostRuntimeRef.current
      androidHostRuntimeRef.current = null
      void rt.stop()
    }
    if (refreshTimerRef.current !== null) {
      window.clearTimeout(refreshTimerRef.current)
      refreshTimerRef.current = null
    }
    if (convergencePublishTimerRef.current !== null) {
      window.clearTimeout(convergencePublishTimerRef.current)
      convergencePublishTimerRef.current = null
    }
    for (const timerId of updateTimersRef.current.values()) {
      window.clearTimeout(timerId)
    }
    updateTimersRef.current.clear()
    for (const timerId of guestInviteAckTimersRef.current.values()) {
      window.clearTimeout(timerId)
    }
    guestInviteAckTimersRef.current.clear()
    syncSubCancelRef.current?.()
    syncSubCancelRef.current = null
    seenSignalIdsRef.current.clear()
    seenSyncEventIdsRef.current.clear()
    lastSyncCreatedAtSecRef.current = 0
    syncUpdatedAtRef.current = 0
    clearCachedAggregateSyncState()
    clearLocalHostPubkeys()
    clearAndroidHostStorage()
    const freshSettings = createDefaultAggregateSettings()
    authorizedRecordsRef.current = []
    removedHostsRef.current = {}
    settingsRef.current = freshSettings
    localHostPubkeysRef.current = new Set()
    livePresenceRef.current = {}
    hostUpdateStatesRef.current = {}
    guestInvitesByHostRef.current = {}
    incomingGuestInviteRef.current = null
    pairingSessionRef.current = null
    activeSessionRef.current = null
    setActive(false)
    setRefreshing(false)
    setAuthorizedRecords([])
    setSettings(freshSettings)
    setLocalHostPubkeys([])
    setLivePresenceByPk({})
    setHostUpdateStates({})
    setGuestInvitesByHost({})
    setIncomingGuestInvite(null)
    setExtraGuestRelays([])
    setAndroidHost(makeInitialAndroidHostState())
    setPairingSession(null)
    setActiveSession(null)
  }, [cloud, teardownRtc])

  // Unmount cleanup
  useEffect(() => {
    const timers = updateTimersRef.current
    const inviteTimers = guestInviteAckTimersRef.current
    return () => {
      teardownRtc(false)
      if (androidHostRuntimeRef.current) {
        const rt = androidHostRuntimeRef.current
        androidHostRuntimeRef.current = null
        void rt.stop()
      }
      if (refreshTimerRef.current !== null) {
        window.clearTimeout(refreshTimerRef.current)
      }
      if (convergencePublishTimerRef.current !== null) {
        window.clearTimeout(convergencePublishTimerRef.current)
        convergencePublishTimerRef.current = null
      }
      for (const timerId of timers.values()) {
        window.clearTimeout(timerId)
      }
      timers.clear()
      for (const timerId of inviteTimers.values()) {
        window.clearTimeout(timerId)
      }
      inviteTimers.clear()
      syncSubCancelRef.current?.()
    }
  }, [teardownRtc])

  const hosts = useMemo<AggregateHostDevice[]>(() => {
    const list = authorizedRecords.map((rec) =>
      makeDefaultHostDevice(
        rec,
        livePresenceByPk[rec.hostPubkey],
        nowTick,
        localHostPubkeysSet.has(rec.hostPubkey),
        latestHostVersion,
        hostUpdateStates[rec.hostPubkey] ?? null
      )
    )
    return list.sort(compareAggregateHosts)
  }, [
    authorizedRecords,
    livePresenceByPk,
    nowTick,
    localHostPubkeysSet,
    latestHostVersion,
    hostUpdateStates,
  ])

  const pendingHosts = useMemo<AggregateHostDevice[]>(() => {
    const authSet = new Set(authorizedRecords.map((r) => r.hostPubkey))
    const out: AggregateHostDevice[] = []
    for (const live of Object.values(livePresenceByPk)) {
      if (authSet.has(live.hostPubkey)) continue
      if (nowTick - live.lastSeenAt > AGGREGATE_PRESENCE_TTL_MS) continue
      out.push({
        hostPubkey: live.hostPubkey,
        hostNpub: encodeNpubSafe(live.hostPubkey),
        deviceId: live.deviceId,
        name: live.name,
        os: live.os,
        arch: live.arch,
        version: live.version,
        displays: live.displays,
        capabilities: live.capabilities,
        online: true,
        busy: live.busy,
        authorized: false,
        isLocalMachine: localHostPubkeysSet.has(live.hostPubkey),
        updateAvailable: Boolean(
          live.os !== 'android' && isNewerHostVersion(live.version, latestHostVersion)
        ),
        supportsRemoteUpdate: live.capabilities.includes(AGGREGATE_REMOTE_UPDATE_CAPABILITY),
        supportsGuestInvite: live.capabilities.includes(AGGREGATE_GUEST_INVITE_CAPABILITY),
        supportsVirtualDisplay: live.capabilities.includes(AGGREGATE_VIRTUAL_DISPLAY_CAPABILITY),
        screenRecordingMissing: live.capabilities.includes(
          AGGREGATE_SCREEN_RECORDING_MISSING_CAPABILITY
        ),
        accessibilityMissing: live.capabilities.includes(
          AGGREGATE_ACCESSIBILITY_MISSING_CAPABILITY
        ),
        updateState: hostUpdateStates[live.hostPubkey] ?? null,
        lastSeenAt: live.lastSeenAt,
        addedAt: live.lastSeenAt,
      })
    }
    return out.sort(compareAggregateHosts)
  }, [
    authorizedRecords,
    livePresenceByPk,
    nowTick,
    localHostPubkeysSet,
    latestHostVersion,
    hostUpdateStates,
  ])

  const onlineAuthorizedCount = useMemo(
    () => hosts.reduce((acc, h) => acc + (h.online ? 1 : 0), 0),
    [hosts]
  )

  const outdatedHostCount = useMemo(
    () => hosts.reduce((acc, h) => acc + (h.updateAvailable ? 1 : 0), 0),
    [hosts]
  )

  return useMemo<AggregateEngine>(
    () => ({
      manageSsh: sshAccess.request,
      cloud,
      getProfileCloudKey,
      active,
      activate,
      myPubkey,
      myNpub,
      relays,
      hosts,
      pendingHosts,
      onlineAuthorizedCount,
      latestHostVersion,
      outdatedHostCount,
      settings,
      activeSession,
      pairingSession,
      guestInvitesByHost,
      incomingGuestInvite,
      androidHost,
      refreshing,
      refreshHosts,
      startPairing,
      clearPairing,
      authorizeHost,
      addHostByNpub,
      renameHost,
      removeHost,
      updateSettings,
      setHostPreferredDisplay,
      setHostPreferredQuality,
      createGuestInvite,
      revokeGuestInvite,
      disconnectGuestSession,
      connectWithGuestInvite,
      consumeGuestInviteUrl,
      dismissIncomingGuestInvite,
      startAndroidHost,
      stopAndroidHost,
      disconnectAndroidHostSession,
      openAndroidAccessibilitySettings,
      refreshAndroidHostStatus,
      checkHostLocality,
      updateHost,
      updateAllOutdatedHosts,
      clearHostUpdateError,
      getManualUpdateCommand,
      connectToHost,
      disconnectSession,
      endHostSession,
      selectDisplay,
      setSessionViewOnly,
      createVirtualDisplay,
      removeVirtualDisplay,
      setQualityPreset,
      sendPointerMove,
      sendPointerButton,
      sendWheel,
      sendKey,
      sendText,
      sendCombo,
      sendClipboard,
      getInstallCommands,
      resetAll,
    }),
    [
      sshAccess,
      cloud,
      getProfileCloudKey,
      active,
      activate,
      myPubkey,
      myNpub,
      relays,
      hosts,
      pendingHosts,
      onlineAuthorizedCount,
      latestHostVersion,
      outdatedHostCount,
      settings,
      activeSession,
      pairingSession,
      guestInvitesByHost,
      incomingGuestInvite,
      androidHost,
      refreshing,
      refreshHosts,
      startPairing,
      clearPairing,
      authorizeHost,
      addHostByNpub,
      renameHost,
      removeHost,
      updateSettings,
      setHostPreferredDisplay,
      setHostPreferredQuality,
      createGuestInvite,
      revokeGuestInvite,
      disconnectGuestSession,
      connectWithGuestInvite,
      consumeGuestInviteUrl,
      dismissIncomingGuestInvite,
      startAndroidHost,
      stopAndroidHost,
      disconnectAndroidHostSession,
      openAndroidAccessibilitySettings,
      refreshAndroidHostStatus,
      checkHostLocality,
      updateHost,
      updateAllOutdatedHosts,
      clearHostUpdateError,
      getManualUpdateCommand,
      connectToHost,
      disconnectSession,
      endHostSession,
      selectDisplay,
      setSessionViewOnly,
      createVirtualDisplay,
      removeVirtualDisplay,
      setQualityPreset,
      sendPointerMove,
      sendPointerButton,
      sendWheel,
      sendKey,
      sendText,
      sendCombo,
      sendClipboard,
      getInstallCommands,
      resetAll,
    ]
  )
}
