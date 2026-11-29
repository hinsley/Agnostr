import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type { Event as NostrEvent } from 'nostr-tools'
import type {
  AggregateActiveSession,
  AggregateComboName,
  AggregateDisplayInfo,
  AggregateEngine,
  AggregateHostDevice,
  AggregateHostUpdateState,
  AggregateInstallCommands,
  AggregateOs,
  AggregatePairingSession,
  AggregateQualityPreset,
  AggregateSessionStats,
} from '../types/aggregate.ts'
import type { TurnServerConfig } from '../types/calls.ts'
import type { ToastLevel } from '../types/protocol.ts'
import {
  AGGREGATE_DC_CONTROL,
  AGGREGATE_DC_POINTER,
  AGGREGATE_DEFAULT_RELAYS,
  AGGREGATE_DIR_HOST_TO_OWNER,
  AGGREGATE_DIR_OWNER_TO_HOST,
  AGGREGATE_HOSTS_D_TAG,
  AGGREGATE_MAX_CLIPBOARD_LEN,
  AGGREGATE_MAX_TEXT_INPUT_LEN,
  AGGREGATE_PAIRING_TTL_MS,
  AGGREGATE_PRESENCE_TTL_MS,
  AGGREGATE_REMOTE_UPDATE_CAPABILITY,
  AGGREGATE_SIGNAL_TAG,
  buildAggregateSignalTemplate,
  buildAuthorizedHostsSyncTemplate,
  buildInstallCommands,
  buildManualUpdateCommand,
  clamp01,
  clearCachedAuthorizedHosts,
  computeNip44ConversationKey,
  decryptAggregatePacket,
  deriveAggregateSessionKey,
  encryptAggregatePacket,
  extractSdpDtlsFingerprints,
  generatePairToken,
  generateSessionId,
  generateSessionNonce,
  getQualityParams,
  isHex64,
  isNewerHostVersion,
  KIND_AGGREGATE_HOST_LIST,
  KIND_AGGREGATE_SIGNAL,
  LATEST_AGGREGATE_HOST_VERSION,
  loadCachedAuthorizedHosts,
  PacketReplayGuard,
  parseAggregateSignalEvent,
  parseAuthorizedHostsSyncEvent,
  saveCachedAuthorizedHosts,
  verifyPairingProof,
  type AggregateControlMessage,
  type AggregateIceCandidatePayload,
  type AggregatePresencePayload,
  type AggregateSignalPayload,
  type StoredAggregateHostRecord,
} from '../lib/aggregateProtocol.ts'
import { normalizeRelayUrl } from '../lib/geoRelays.ts'
import { decodePubkeyInput, encodeNpubSafe, type IdentityManager } from '../lib/identity.ts'
import type { RelayPool } from '../lib/relayPool.ts'
import { buildIceServers } from '../lib/webrtcMesh.ts'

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

const INITIAL_SESSION_STATS: AggregateSessionStats = {
  rttMs: null,
  fps: null,
  bitrateKbps: null,
  transport: 'connecting',
  codec: null,
  dtlsFingerprintVerified: false,
  e2eeCipher: 'DTLS-SRTP + AES-256-GCM',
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
  const capabilities =
    live && live.capabilities.length > 0 ? live.capabilities : record.capabilities
  return {
    hostPubkey: record.hostPubkey,
    hostNpub: encodeNpubSafe(record.hostPubkey),
    deviceId: live?.deviceId || record.deviceId,
    name: live?.name || record.name,
    ...(record.customLabel ? { customLabel: record.customLabel } : {}),
    os: live?.os && live.os !== 'unknown' ? live.os : record.os,
    arch: live?.arch || record.arch,
    version,
    displays: live && live.displays.length > 0 ? live.displays : record.displays,
    capabilities,
    online,
    busy: online ? Boolean(live?.busy) : false,
    authorized: true,
    isLocalMachine,
    updateAvailable: Boolean(version && isNewerHostVersion(version, latestHostVersion)),
    supportsRemoteUpdate: capabilities.includes(AGGREGATE_REMOTE_UPDATE_CAPABILITY),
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

  const turnConfigRef = useRef<TurnServerConfig | null>(turnConfig)
  turnConfigRef.current = turnConfig

  const pushToastRef = useRef(options.pushToast)
  pushToastRef.current = options.pushToast

  const relays = useMemo(() => {
    const out = new Set<string>(AGGREGATE_DEFAULT_RELAYS)
    for (const raw of customRelays) {
      const clean = normalizeRelayUrl(raw)
      if (clean && clean.startsWith('wss://')) out.add(clean)
    }
    return Array.from(out).slice(0, 8)
  }, [customRelays])
  const relaysRef = useRef<string[]>(relays)
  relaysRef.current = relays

  const [active, setActive] = useState(false)
  const activeRef = useRef(false)
  activeRef.current = active

  const [authorizedRecords, setAuthorizedRecords] = useState<StoredAggregateHostRecord[]>(() =>
    loadCachedAuthorizedHosts(myPubkey)
  )
  const authorizedRecordsRef = useRef<StoredAggregateHostRecord[]>(authorizedRecords)
  authorizedRecordsRef.current = authorizedRecords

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
  const versionManifestCheckedRef = useRef(false)

  const [nowTick, setNowTick] = useState<number>(() => Date.now())
  const [refreshing, setRefreshing] = useState(false)
  const [pairingSession, setPairingSession] = useState<AggregatePairingSession | null>(null)
  const pairingSessionRef = useRef<AggregatePairingSession | null>(pairingSession)
  pairingSessionRef.current = pairingSession

  const [activeSession, setActiveSession] = useState<AggregateActiveSession | null>(null)
  const activeSessionRef = useRef<AggregateActiveSession | null>(activeSession)
  activeSessionRef.current = activeSession

  const rtcRef = useRef<ActiveRtcRuntime | null>(null)
  const seenSignalIdsRef = useRef<Set<string>>(new Set())
  const refreshTimerRef = useRef<number | null>(null)
  const syncSubCancelRef = useRef<(() => void) | null>(null)
  const remoteSyncUpdatedAtRef = useRef<number>(0)

  const activate = useCallback(() => {
    setActive(true)
  }, [])

  const signAndPublishSignal = useCallback(
    async (
      targetPubkey: string,
      payload: AggregateSignalPayload,
      deviceId?: string
    ): Promise<boolean> => {
      try {
        const material = identityManager.getMasterKeyMaterial()
        const template = await buildAggregateSignalTemplate({
          targetPubkey,
          payload,
          senderMaterial: material,
          deviceId,
        })
        const signed = await identityManager.signEventWithMaterial(template, material)
        const res = await relayPool.publish(relaysRef.current, signed)
        return res.acceptedRelays.length > 0 || res.sentCount > 0
      } catch {
        return false
      }
    },
    [identityManager, relayPool]
  )

  const persistAndSyncAuthorizedHosts = useCallback(
    async (nextRecords: StoredAggregateHostRecord[]) => {
      const ownerPk = myPubkeyRef.current
      authorizedRecordsRef.current = nextRecords
      setAuthorizedRecords(nextRecords)
      saveCachedAuthorizedHosts(ownerPk, nextRecords)
      remoteSyncUpdatedAtRef.current = Date.now()

      if (!isHex64(ownerPk)) return
      try {
        const material = identityManager.getMasterKeyMaterial()
        const template = await buildAuthorizedHostsSyncTemplate({
          material,
          hosts: nextRecords,
        })
        const signed = await identityManager.signEventWithMaterial(template, material)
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
      if (rt.pointerThrottleTimer !== null) window.clearTimeout(rt.pointerThrottleTimer)

      if (notifyPeer) {
        void signAndPublishSignal(rt.hostPubkey, {
          v: 1,
          type: 'disconnect',
          sessionId: rt.sessionId,
          ...(reason ? { reason } : {}),
          ts: Date.now(),
        })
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
        addedAt: existing?.addedAt ?? nowMs,
        lastSeenAt: Math.max(existing?.lastSeenAt ?? 0, live?.lastSeenAt ?? 0, presenceOverride ? nowMs : 0),
      }

      const nextList = existing
        ? authorizedRecordsRef.current.map((r) => (r.hostPubkey === pk ? nextRecord : r))
        : [...authorizedRecordsRef.current, nextRecord]

      await persistAndSyncAuthorizedHosts(nextList)
      return true
    },
    [persistAndSyncAuthorizedHosts]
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
      const next = authorizedRecordsRef.current.map((r) => {
        if (r.hostPubkey !== pk) return r
        const updated = { ...r }
        if (clean) updated.customLabel = clean
        else delete updated.customLabel
        return updated
      })
      await persistAndSyncAuthorizedHosts(next)
      if (activeSessionRef.current?.hostPubkey === pk && clean) {
        setActiveSession((prev) => (prev && prev.hostPubkey === pk ? { ...prev, hostName: clean } : prev))
      }
    },
    [persistAndSyncAuthorizedHosts]
  )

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
      if (!online) continue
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
      const wasAuthorized = authorizedRecordsRef.current.some((r) => r.hostPubkey === pk)
      if (rtcRef.current?.hostPubkey === pk) {
        teardownRtc(true, 'Host revoked by owner')
        setActiveSession(null)
      }
      if (wasAuthorized) {
        const next = authorizedRecordsRef.current.filter((r) => r.hostPubkey !== pk)
        await persistAndSyncAuthorizedHosts(next)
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
    [clearHostUpdateState, persistAndSyncAuthorizedHosts, setHostIsLocalMachine, teardownRtc]
  )

  const refreshHosts = useCallback(() => {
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
    },
    [teardownRtc]
  )

  const connectToHost = useCallback(
    async (hostPubkey: string, displayIndex = 0): Promise<void> => {
      const pk = hostPubkey.trim().toLowerCase()
      if (!isHex64(pk)) return

      if (localHostPubkeysRef.current.has(pk)) {
        pushToastRef.current?.(
          'info',
          'This is this computer',
          'Connect from your phone or another device instead.'
        )
        return
      }

      const record = authorizedRecordsRef.current.find((r) => r.hostPubkey === pk)
      const live = livePresenceRef.current[pk]
      const hostName = record?.customLabel || live?.name || record?.name || encodeNpubSafe(pk).slice(0, 14)
      const displays =
        live?.displays && live.displays.length > 0
          ? live.displays
          : record?.displays ?? []
      const safeDisplayIdx =
        displays.length > 0 ? Math.max(0, Math.min(displays.length - 1, Math.trunc(displayIndex))) : 0

      const material = identityManager.getMasterKeyMaterial()
      if (!material.secretKey) {
        const msg =
          'NIP-07 browser extensions cannot export the NIP-44 conversation key required for double-layer AES-256-GCM remote control encryption. Switch to a local Agnostr key in Settings -> Identity to connect.'
        setActiveSession({
          sessionId: generateSessionId(),
          hostPubkey: pk,
          hostName,
          phase: 'error',
          error: msg,
          activeDisplayIndex: safeDisplayIdx,
          displays,
          quality: 'auto',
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
        const msg = 'WebRTC is not available in this browser context.'
        pushToastRef.current?.('error', 'WebRTC unavailable', msg)
        return
      }

      teardownRtc(true, 'Starting new session')

      const sessionId = generateSessionId()
      const clientNonce = generateSessionNonce()
      const conversationKey = computeNip44ConversationKey(material.secretKey, pk)
      const qualityPreset: AggregateQualityPreset = 'auto'
      const { maxFps, maxBitrateKbps } = getQualityParams(qualityPreset)

      setActiveSession({
        sessionId,
        hostPubkey: pk,
        hostName,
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
          void signAndPublishSignal(pk, {
            v: 1,
            type: 'ice',
            sessionId,
            candidates: batch,
            ts: Date.now(),
          })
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

        const offer = await pc.createOffer()
        if (rt.closed || rtcRef.current !== rt) return
        await pc.setLocalDescription(offer)
        if (rt.closed || rtcRef.current !== rt) return

        const sent = await signAndPublishSignal(pk, {
          v: 1,
          type: 'connect-offer',
          sessionId,
          sdp: offer.sdp ?? '',
          clientNonce,
          displayIndex: safeDisplayIdx,
          maxFps,
          maxBitrateKbps,
          ts: Date.now(),
        })
        if (!sent && !rt.closed && rtcRef.current === rt) {
          teardownRtc(false)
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
      } catch (err) {
        teardownRtc(false)
        const msg = err instanceof Error ? err.message : 'Unable to start remote desktop session.'
        setActiveSession((prev) =>
          prev && prev.sessionId === sessionId
            ? { ...prev, phase: 'error', error: msg }
            : prev
        )
      }
    },
    [
      attachDataChannelHandlers,
      identityManager,
      nudgeHostKeyframe,
      sendEncryptedMessage,
      signAndPublishSignal,
      teardownRtc,
    ]
  )

  const handleParsedSignal = useCallback(
    async (senderPubkey: string, payload: AggregateSignalPayload) => {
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

        // Refresh active session display list if connected to this host
        if (
          activeSessionRef.current?.hostPubkey === senderPubkey &&
          payload.displays.length > 0
        ) {
          setActiveSession((prev) =>
            prev && prev.hostPubkey === senderPubkey
              ? { ...prev, displays: payload.displays }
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
          if (ok && pairing.isThisComputer) {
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
          saveCachedAuthorizedHosts(myPubkeyRef.current, updated)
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

          setActiveSession((prev) => {
            if (!prev || prev.sessionId !== rt.sessionId) return prev
            const mergedDisplays =
              prev.displays.length > 0 ? prev.displays : [payload.activeDisplay]
            const activeIdx = mergedDisplays.findIndex(
              (d) => d.id === payload.activeDisplay.id
            )
            return {
              ...prev,
              phase: rt.controlDc?.readyState === 'open' ? 'connected' : 'connecting',
              activeDisplayIndex: activeIdx >= 0 ? activeIdx : prev.activeDisplayIndex,
              displays: mergedDisplays,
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

      if (payload.type === 'disconnect' && payload.sessionId === rt.sessionId) {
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
        teardownRtc(false)
        setActiveSession(null)
        pushToastRef.current?.(
          'info',
          'Remote session ended',
          payload.reason || 'The remote host closed the connection.'
        )
      }
    },
    [
      armHostUpdateTimeout,
      authorizeHostInternal,
      clearHostUpdateState,
      clearHostUpdateTimer,
      scheduleInitialKeyframeNudges,
      sendEncryptedMessage,
      setHostIsLocalMachine,
      teardownRtc,
    ]
  )

  // Input & session controls
  const selectDisplay = useCallback(
    (index: number) => {
      const safeIdx = Math.max(0, Math.min(15, Math.trunc(index)))
      setActiveSession((prev) => (prev ? { ...prev, activeDisplayIndex: safeIdx } : prev))
      sendEncryptedMessage({ t: 'ds', index: safeIdx }, 'control')
    },
    [sendEncryptedMessage]
  )

  const setQualityPreset = useCallback(
    (preset: AggregateQualityPreset) => {
      const { maxFps, maxBitrateKbps } = getQualityParams(preset)
      setActiveSession((prev) => (prev ? { ...prev, quality: preset } : prev))
      sendEncryptedMessage({ t: 'q', fps: maxFps, bitrateKbps: maxBitrateKbps }, 'control')
    },
    [sendEncryptedMessage]
  )

  const sendPointerMove = useCallback(
    (xNorm: number, yNorm: number) => {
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
          if (rt.closed || !rt.queuedPointerMove) return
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
    (dx: number, dy: number) => {
      if (!Number.isFinite(dx) && !Number.isFinite(dy)) return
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
      if (typeof text !== 'string' || text.length === 0) return
      const safe = text.slice(0, AGGREGATE_MAX_TEXT_INPUT_LEN)
      if (!safe) return
      sendEncryptedMessage({ t: 'txt', text: safe }, 'control')
    },
    [sendEncryptedMessage]
  )

  const sendCombo = useCallback(
    (name: AggregateComboName) => {
      sendEncryptedMessage({ t: 'combo', name }, 'control')
    },
    [sendEncryptedMessage]
  )

  const sendClipboard = useCallback(
    (text: string) => {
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
    teardownRtc(false)
    setActiveSession(null)
    pairingSessionRef.current = null
    setPairingSession(null)
    for (const timerId of updateTimersRef.current.values()) {
      window.clearTimeout(timerId)
    }
    updateTimersRef.current.clear()
    hostUpdateStatesRef.current = {}
    setHostUpdateStates({})
    seenSignalIdsRef.current.clear()
    remoteSyncUpdatedAtRef.current = 0
    const loaded = loadCachedAuthorizedHosts(myPubkey)
    authorizedRecordsRef.current = loaded
    setAuthorizedRecords(loaded)
    livePresenceRef.current = {}
    setLivePresenceByPk({})
  }, [myPubkey, teardownRtc])

  // Subscribe to ephemeral kind:25058 signaling when Aggregate is active OR user has saved hosts (for badge)
  const shouldListenPresence = active || authorizedRecords.length > 0
  useEffect(() => {
    if (!shouldListenPresence || !isHex64(myPubkey)) return

    const subId = `agg-sig-${myPubkey.slice(0, 10)}`
    const unsub = relayPool.subscribe(
      subId,
      relays,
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
  }, [shouldListenPresence, myPubkey, relays, relayPool, identityManager, handleParsedSignal])

  // Fetch NIP-78 synced authorized host fleet & ping hosts when Aggregate activates
  useEffect(() => {
    if (!active || !isHex64(myPubkey)) return

    let cancelled = false
    let bestEvent: NostrEvent | null = null
    let eoseCount = 0
    let settled = false
    let unsub: (() => void) | null = null

    const finish = () => {
      if (settled) return
      settled = true
      window.clearTimeout(timer)
      if (unsub) {
        unsub()
        unsub = null
      }
      syncSubCancelRef.current = null
      if (cancelled) return

      const material = identityManager.getMasterKeyMaterial()
      if (bestEvent) {
        void parseAuthorizedHostsSyncEvent(bestEvent, material).then((synced) => {
          if (cancelled || !synced) return
          if (synced.updatedAt <= remoteSyncUpdatedAtRef.current) return
          remoteSyncUpdatedAtRef.current = synced.updatedAt
          // Merge remote list as authoritative while preserving brand-new local additions after remote.updatedAt
          const byPk = new Map<string, StoredAggregateHostRecord>()
          for (const h of synced.hosts) byPk.set(h.hostPubkey, h)
          for (const local of authorizedRecordsRef.current) {
            if (local.addedAt > synced.updatedAt && !byPk.has(local.hostPubkey)) {
              byPk.set(local.hostPubkey, local)
            }
          }
          const merged = Array.from(byPk.values()).sort((a, b) => a.addedAt - b.addedAt)
          authorizedRecordsRef.current = merged
          setAuthorizedRecords(merged)
          saveCachedAuthorizedHosts(myPubkey, merged)
          for (const h of merged) {
            void signAndPublishSignal(h.hostPubkey, {
              v: 1,
              type: 'ping-hosts',
              ts: Date.now(),
            })
          }
        })
      }
    }

    const timer = window.setTimeout(finish, 3600)
    syncSubCancelRef.current = finish

    unsub = relayPool.subscribe(
      `agg-sync-${myPubkey.slice(0, 10)}`,
      relays,
      [
        {
          kinds: [KIND_AGGREGATE_HOST_LIST],
          authors: [myPubkey],
          '#d': [AGGREGATE_HOSTS_D_TAG],
          limit: 2,
        },
      ],
      {
        onEvent: (ev) => {
          if (ev.pubkey.toLowerCase() !== myPubkey) return
          if (!bestEvent || ev.created_at > bestEvent.created_at) {
            bestEvent = ev
          }
        },
        onEose: () => {
          eoseCount += 1
          if (eoseCount >= Math.min(2, relays.length)) {
            finish()
          }
        },
      }
    )

    // Immediately ping any already-cached hosts for fresh live presence
    if (authorizedRecordsRef.current.length > 0) {
      refreshHosts()
    }

    return () => {
      cancelled = true
      finish()
    }
  }, [active, myPubkey, relays, relayPool, identityManager, refreshHosts, signAndPublishSignal])

  // Gentle once-per-session fetch of aggregate/version.json to detect newly deployed host versions
  useEffect(() => {
    if (versionManifestCheckedRef.current || !shouldListenPresence) return
    let cancelled = false
    let settled = false
    versionManifestCheckedRef.current = true
    const baseUrl =
      typeof import.meta !== 'undefined' && import.meta.env?.BASE_URL
        ? import.meta.env.BASE_URL
        : '/'
    const manifestUrl = `${baseUrl.endsWith('/') ? baseUrl : `${baseUrl}/`}aggregate/version.json`
    void fetch(manifestUrl, { cache: 'no-cache' })
      .then((res) => (res.ok ? (res.json() as Promise<unknown>) : null))
      .then((data) => {
        settled = true
        if (cancelled || !data || typeof data !== 'object') return
        const rec = data as Record<string, unknown>
        if (
          typeof rec.version === 'string' &&
          isNewerHostVersion(latestHostVersionRef.current, rec.version)
        ) {
          const nextVer = rec.version.trim()
          latestHostVersionRef.current = nextVer
          setLatestHostVersion(nextVer)
        }
      })
      .catch(() => {
        settled = true
        // Offline or manifest unavailable — built-in LATEST_AGGREGATE_HOST_VERSION remains active
      })
    return () => {
      cancelled = true
      if (!settled) {
        versionManifestCheckedRef.current = false
      }
    }
  }, [shouldListenPresence])

  // Panic wipe / full reset
  const resetAll = useCallback(() => {
    teardownRtc(true, 'Panic wipe')
    if (refreshTimerRef.current !== null) {
      window.clearTimeout(refreshTimerRef.current)
      refreshTimerRef.current = null
    }
    for (const timerId of updateTimersRef.current.values()) {
      window.clearTimeout(timerId)
    }
    updateTimersRef.current.clear()
    syncSubCancelRef.current?.()
    syncSubCancelRef.current = null
    seenSignalIdsRef.current.clear()
    remoteSyncUpdatedAtRef.current = 0
    clearCachedAuthorizedHosts()
    clearLocalHostPubkeys()
    authorizedRecordsRef.current = []
    localHostPubkeysRef.current = new Set()
    livePresenceRef.current = {}
    hostUpdateStatesRef.current = {}
    pairingSessionRef.current = null
    activeSessionRef.current = null
    setActive(false)
    setRefreshing(false)
    setAuthorizedRecords([])
    setLocalHostPubkeys([])
    setLivePresenceByPk({})
    setHostUpdateStates({})
    setPairingSession(null)
    setActiveSession(null)
  }, [teardownRtc])

  // Unmount cleanup
  useEffect(() => {
    const timers = updateTimersRef.current
    return () => {
      teardownRtc(false)
      if (refreshTimerRef.current !== null) {
        window.clearTimeout(refreshTimerRef.current)
      }
      for (const timerId of timers.values()) {
        window.clearTimeout(timerId)
      }
      timers.clear()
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
    return list.sort((a, b) => {
      if (a.online !== b.online) return a.online ? -1 : 1
      return a.addedAt - b.addedAt
    })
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
          live.version && isNewerHostVersion(live.version, latestHostVersion)
        ),
        supportsRemoteUpdate: live.capabilities.includes(AGGREGATE_REMOTE_UPDATE_CAPABILITY),
        updateState: hostUpdateStates[live.hostPubkey] ?? null,
        lastSeenAt: live.lastSeenAt,
        addedAt: live.lastSeenAt,
      })
    }
    return out.sort((a, b) => b.lastSeenAt - a.lastSeenAt)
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
      activeSession,
      pairingSession,
      refreshing,
      refreshHosts,
      startPairing,
      clearPairing,
      authorizeHost,
      addHostByNpub,
      renameHost,
      removeHost,
      setHostIsLocalMachine,
      updateHost,
      updateAllOutdatedHosts,
      clearHostUpdateError,
      getManualUpdateCommand,
      connectToHost,
      disconnectSession,
      selectDisplay,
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
      activeSession,
      pairingSession,
      refreshing,
      refreshHosts,
      startPairing,
      clearPairing,
      authorizeHost,
      addHostByNpub,
      renameHost,
      removeHost,
      setHostIsLocalMachine,
      updateHost,
      updateAllOutdatedHosts,
      clearHostUpdateError,
      getManualUpdateCommand,
      connectToHost,
      disconnectSession,
      selectDisplay,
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
