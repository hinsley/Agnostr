import { Capacitor, registerPlugin, type PluginListenerHandle } from '@capacitor/core'
import { finalizeEvent, generateSecretKey, getPublicKey, type Event as NostrEvent } from 'nostr-tools'
import type { AggregateDisplayInfo } from '../types/aggregate.ts'
import type { TurnServerConfig } from '../types/calls.ts'
import {
  AGGREGATE_ACCESSIBILITY_MISSING_CAPABILITY,
  AGGREGATE_DC_CONTROL,
  AGGREGATE_DC_POINTER,
  AGGREGATE_DIR_HOST_TO_OWNER,
  AGGREGATE_DIR_OWNER_TO_HOST,
  AGGREGATE_GUEST_INVITE_CAPABILITY,
  AGGREGATE_SIGNAL_TAG,
  buildAggregateSignalTemplate,
  computeNip44ConversationKey,
  decryptAggregatePacket,
  deriveAggregateSessionKey,
  encryptAggregatePacket,
  extractSdpDtlsFingerprints,
  generateRandomHex,
  generateSessionNonce,
  isHex64,
  KIND_AGGREGATE_SIGNAL,
  LATEST_AGGREGATE_HOST_VERSION,
  PacketReplayGuard,
  parseAggregateSignalEvent,
  verifyGuestInviteSecret,
  type AggregateControlMessage,
  type AggregateIceCandidatePayload,
  type AggregateSignalPayload,
} from './aggregateProtocol.ts'
import { bytesToHex, encodeNpubSafe, hexToBytes, type SigningKeyMaterial } from './identity.ts'
import type { RelayPool } from './relayPool.ts'
import { buildIceServers } from './webrtcMesh.ts'

export const AGGREGATE_ANDROID_HOST_KEY_STORAGE_KEY = 'agnostr:v1:aggregate_android_host_key'
export const AGGREGATE_ANDROID_HOST_DEVICE_ID_KEY = 'agnostr:v1:aggregate_android_host_device_id'

const PRESENCE_HEARTBEAT_MS = 25_000
const ICE_BATCH_FLUSH_MS = 80
const MAX_SEEN_SIGNAL_IDS = 512
const MAX_CONTROL_DC_BUFFERED_BYTES = 196_608 // 192 KB backpressure guard

export interface AndroidHostPluginStatus {
  supported: boolean
  capturing: boolean
  accessibilityEnabled: boolean
  deviceName: string
  model: string
  width: number
  height: number
  androidSdk: number
}

export interface AndroidHostFrameEvent {
  w: number
  h: number
  b64: string
  ts: number
}

export interface AndroidHostStateEvent {
  capturing: boolean
  accessibilityEnabled: boolean
  width?: number
  height?: number
  error?: string
}

export interface AgnostrAggregateHostPlugin {
  getStatus: () => Promise<AndroidHostPluginStatus>
  startCapture: (options?: {
    maxWidth?: number
    maxFps?: number
    jpegQuality?: number
  }) => Promise<{
    started?: boolean
    capturing?: boolean
    width?: number
    height?: number
    accessibilityEnabled?: boolean
  }>
  stopCapture: () => Promise<{ stopped: boolean }>
  updateCaptureConfig: (options: {
    maxWidth?: number
    maxFps?: number
    jpegQuality?: number
  }) => Promise<void>
  openAccessibilitySettings: () => Promise<{ opened: boolean }>
  injectInput: (options: {
    msg: AggregateControlMessage
  }) => Promise<{ ok: boolean; accessibilityEnabled: boolean }>
  addListener: ((
    eventName: 'frame',
    listenerFunc: (event: AndroidHostFrameEvent) => void
  ) => Promise<PluginListenerHandle>) &
    ((
      eventName: 'state',
      listenerFunc: (event: AndroidHostStateEvent) => void
    ) => Promise<PluginListenerHandle>)
}

export const AgnostrAggregateHost =
  registerPlugin<AgnostrAggregateHostPlugin>('AgnostrAggregateHost')

export function isAndroidAggregateHostSupported(): boolean {
  try {
    return Capacitor.isNativePlatform() && Capacitor.getPlatform() === 'android'
  } catch {
    return false
  }
}

export function getOrCreateAndroidHostMaterial(): SigningKeyMaterial {
  try {
    const stored = localStorage.getItem(AGGREGATE_ANDROID_HOST_KEY_STORAGE_KEY)
    if (stored) {
      const bytes = hexToBytes(stored)
      if (bytes && bytes.length === 32) {
        const pubkey = getPublicKey(bytes).toLowerCase()
        return { mode: 'local', pubkey, secretKey: bytes }
      }
    }
  } catch {
    // Fall through and generate fresh dedicated host key
  }

  const secretKey = generateSecretKey()
  const pubkey = getPublicKey(secretKey).toLowerCase()
  try {
    localStorage.setItem(AGGREGATE_ANDROID_HOST_KEY_STORAGE_KEY, bytesToHex(secretKey))
  } catch {
    // Ignore storage quota errors
  }
  return { mode: 'local', pubkey, secretKey }
}

export function getOrCreateAndroidHostDeviceId(): string {
  try {
    const existing = localStorage.getItem(AGGREGATE_ANDROID_HOST_DEVICE_ID_KEY)?.trim()
    if (existing && existing.length >= 12) return existing
  } catch {
    // Fall through
  }
  const created = `android-${generateRandomHex(10)}`
  try {
    localStorage.setItem(AGGREGATE_ANDROID_HOST_DEVICE_ID_KEY, created)
  } catch {
    // Ignore storage quota errors
  }
  return created
}

export function clearAndroidHostStorage(): void {
  try {
    localStorage.removeItem(AGGREGATE_ANDROID_HOST_KEY_STORAGE_KEY)
    localStorage.removeItem(AGGREGATE_ANDROID_HOST_DEVICE_ID_KEY)
  } catch {
    // Ignore storage errors
  }
}

interface PendingGuestInvite {
  inviteId: string
  secretHash: string
  expiresAt: number
  viewOnly: boolean
  label?: string
}

interface ActiveHostClientSession {
  sessionId: string
  peerPubkey: string
  isGuest: boolean
  guestInviteId?: string
  viewOnly: boolean
  conversationKey: Uint8Array
  aesKey: CryptoKey
  pc: RTCPeerConnection
  controlDc: RTCDataChannel | null
  pointerDc: RTCDataChannel | null
  txSeq: bigint
  sendQueue: Promise<void>
  frameEncryptInFlight: boolean
  controlReplayGuard: PacketReplayGuard
  pointerReplayGuard: PacketReplayGuard
  outboundIceBuffer: AggregateIceCandidatePayload[]
  outboundIceTimer: number | null
  closed: boolean
}

export interface AndroidAggregateHostRuntimeOptions {
  relayPool: RelayPool
  ownerPubkey: string
  getRelays: () => string[]
  getTurnConfig: () => TurnServerConfig | null
  deviceName: string
  width: number
  height: number
  accessibilityEnabled: boolean
  onStateChange?: (patch: {
    capturing?: boolean
    accessibilityEnabled?: boolean
    width?: number
    height?: number
    activeClientCount?: number
    error?: string | null
  }) => void
}

function qualityToCaptureConfig(fps: number, bitrateKbps: number): {
  maxWidth: number
  maxFps: number
  jpegQuality: number
} {
  if (bitrateKbps >= 5000) {
    return { maxWidth: 960, maxFps: Math.min(18, Math.max(8, fps)), jpegQuality: 74 }
  }
  if (bitrateKbps <= 1200) {
    return { maxWidth: 480, maxFps: Math.min(8, Math.max(4, fps)), jpegQuality: 50 }
  }
  return { maxWidth: 720, maxFps: Math.min(14, Math.max(6, fps)), jpegQuality: 62 }
}

/**
 * In-WebView Nostr signaling + E2EE WebRTC host runtime for Android Capacitor builds.
 * Pairs with the native `AgnostrAggregateHost` plugin (MediaProjection + AccessibilityService).
 */
export class AndroidAggregateHostRuntime {
  readonly hostMaterial: SigningKeyMaterial
  readonly hostPubkey: string
  readonly hostNpub: string
  readonly deviceId: string

  private readonly relayPool: RelayPool
  private readonly ownerPubkey: string
  private readonly getRelays: () => string[]
  private readonly getTurnConfig: () => TurnServerConfig | null
  private readonly onStateChange?: AndroidAggregateHostRuntimeOptions['onStateChange']

  private deviceName: string
  private width: number
  private height: number
  private accessibilityEnabled: boolean
  private capturing = true
  private stopped = false

  private unsubRelays: (() => void) | null = null
  private presenceTimer: number | null = null
  private frameListener: PluginListenerHandle | null = null
  private stateListener: PluginListenerHandle | null = null
  private readonly seenSignalIds = new Set<string>()
  private readonly pendingInvites = new Map<string, PendingGuestInvite>()
  private activeSession: ActiveHostClientSession | null = null

  constructor(options: AndroidAggregateHostRuntimeOptions) {
    this.hostMaterial = getOrCreateAndroidHostMaterial()
    this.hostPubkey = this.hostMaterial.pubkey.toLowerCase()
    this.hostNpub = encodeNpubSafe(this.hostPubkey)
    this.deviceId = getOrCreateAndroidHostDeviceId()
    this.relayPool = options.relayPool
    this.ownerPubkey = options.ownerPubkey.trim().toLowerCase()
    this.getRelays = options.getRelays
    this.getTurnConfig = options.getTurnConfig
    this.deviceName = options.deviceName.trim() || 'Android Phone'
    this.width = options.width > 0 ? options.width : 1080
    this.height = options.height > 0 ? options.height : 2400
    this.accessibilityEnabled = options.accessibilityEnabled
    this.onStateChange = options.onStateChange
  }

  getDisplayInfo(): AggregateDisplayInfo {
    return {
      id: 0,
      name: this.deviceName || 'Phone Screen',
      width: this.width,
      height: this.height,
      isPrimary: true,
    }
  }

  getCapabilities(): string[] {
    const caps = ['video', 'input', 'clipboard', 'android-touch', AGGREGATE_GUEST_INVITE_CAPABILITY]
    if (!this.accessibilityEnabled) {
      caps.push(AGGREGATE_ACCESSIBILITY_MISSING_CAPABILITY)
    }
    return caps
  }

  updateDeviceMeta(patch: {
    deviceName?: string
    width?: number
    height?: number
    accessibilityEnabled?: boolean
  }): void {
    if (patch.deviceName?.trim()) {
      this.deviceName = patch.deviceName.trim().slice(0, 64)
    }
    if (typeof patch.width === 'number' && patch.width > 0) {
      this.width = Math.trunc(patch.width)
    }
    if (typeof patch.height === 'number' && patch.height > 0) {
      this.height = Math.trunc(patch.height)
    }
    if (typeof patch.accessibilityEnabled === 'boolean') {
      this.accessibilityEnabled = patch.accessibilityEnabled
    }
    if (!this.stopped) {
      void this.publishPresence()
    }
  }

  disconnectActiveSession(reason = 'host-local-disconnect'): void {
    this.teardownActiveSession(true, reason)
  }

  async start(): Promise<void> {
    this.stopped = false
    const relays = this.getRelays()
    const since = Math.floor(Date.now() / 1000) - 30

    this.unsubRelays = this.relayPool.subscribe(
      `agg-ahost-${this.hostPubkey.slice(0, 10)}`,
      relays,
      [
        {
          kinds: [KIND_AGGREGATE_SIGNAL],
          '#p': [this.hostPubkey],
          '#t': [AGGREGATE_SIGNAL_TAG],
          since,
        },
      ],
      {
        onEvent: (ev: NostrEvent) => {
          void this.handleIncomingSignalEvent(ev)
        },
      }
    )

    try {
      this.frameListener = await AgnostrAggregateHost.addListener('frame', (frame) => {
        this.handleNativeFrame(frame)
      })
      this.stateListener = await AgnostrAggregateHost.addListener('state', (state) => {
        this.capturing = Boolean(state.capturing)
        this.accessibilityEnabled = Boolean(state.accessibilityEnabled)
        if (typeof state.width === 'number' && state.width > 0) this.width = Math.trunc(state.width)
        if (typeof state.height === 'number' && state.height > 0) {
          this.height = Math.trunc(state.height)
        }
        this.onStateChange?.({
          capturing: this.capturing,
          accessibilityEnabled: this.accessibilityEnabled,
          width: this.width,
          height: this.height,
          error: state.error ?? null,
        })
        if (!this.capturing && !this.stopped) {
          void this.stop()
        } else if (!this.stopped) {
          void this.publishPresence()
        }
      })
    } catch {
      // Listeners unavailable outside native Android runtime
    }

    await this.publishPresence()
    this.presenceTimer = window.setInterval(() => {
      if (!this.stopped) {
        this.pruneExpiredInvites()
        void this.publishPresence()
      }
    }, PRESENCE_HEARTBEAT_MS)
  }

  async stop(): Promise<void> {
    if (this.stopped) return
    this.stopped = true

    if (this.presenceTimer !== null) {
      window.clearInterval(this.presenceTimer)
      this.presenceTimer = null
    }
    this.teardownActiveSession(true, 'Android host stopped')
    this.pendingInvites.clear()
    this.unsubRelays?.()
    this.unsubRelays = null

    try {
      await this.frameListener?.remove()
    } catch {
      // Ignore cleanup error
    }
    this.frameListener = null
    try {
      await this.stateListener?.remove()
    } catch {
      // Ignore cleanup error
    }
    this.stateListener = null

    try {
      await AgnostrAggregateHost.stopCapture()
    } catch {
      // Ignore stop error if capture was already stopped
    }
    this.capturing = false
    this.onStateChange?.({
      capturing: false,
      activeClientCount: 0,
    })
  }

  private pruneExpiredInvites(): void {
    const now = Date.now()
    for (const [id, inv] of this.pendingInvites.entries()) {
      if (now > inv.expiresAt) {
        this.pendingInvites.delete(id)
      }
    }
  }

  private async publishSignal(
    targetPubkey: string,
    payload: AggregateSignalPayload
  ): Promise<boolean> {
    if (!this.hostMaterial.secretKey || !isHex64(targetPubkey)) return false
    try {
      const template = await buildAggregateSignalTemplate({
        targetPubkey,
        payload,
        senderMaterial: this.hostMaterial,
        deviceId: this.deviceId,
      })
      const signed = finalizeEvent(template, this.hostMaterial.secretKey)
      const res = await this.relayPool.publish(this.getRelays(), signed)
      return res.acceptedRelays.length > 0 || res.sentCount > 0
    } catch {
      return false
    }
  }

  async publishPresence(): Promise<void> {
    if (this.stopped || !isHex64(this.ownerPubkey)) return
    await this.publishSignal(this.ownerPubkey, {
      v: 1,
      type: 'presence',
      deviceId: this.deviceId,
      name: this.deviceName,
      os: 'android',
      arch: 'arm64',
      version: LATEST_AGGREGATE_HOST_VERSION,
      displays: [this.getDisplayInfo()],
      capabilities: this.getCapabilities(),
      busy: Boolean(this.activeSession && !this.activeSession.closed),
      ts: Date.now(),
    })
  }

  private async handleIncomingSignalEvent(ev: NostrEvent): Promise<void> {
    if (this.stopped) return
    if (this.seenSignalIds.has(ev.id)) return
    this.seenSignalIds.add(ev.id)
    if (this.seenSignalIds.size > MAX_SEEN_SIGNAL_IDS) {
      const first = this.seenSignalIds.values().next().value
      if (typeof first === 'string') this.seenSignalIds.delete(first)
    }

    const parsed = await parseAggregateSignalEvent(ev, this.hostMaterial)
    if (!parsed || this.stopped) return

    const { senderPubkey, payload } = parsed
    const isOwner = senderPubkey === this.ownerPubkey

    if (payload.type === 'ping-hosts') {
      if (!isOwner) return
      await this.publishPresence()
      return
    }

    if (payload.type === 'create-guest-invite') {
      if (!isOwner) return
      this.pruneExpiredInvites()
      if (payload.expiresAt <= Date.now()) {
        await this.publishSignal(this.ownerPubkey, {
          v: 1,
          type: 'guest-invite-ack',
          inviteId: payload.inviteId,
          ok: false,
          expiresAt: payload.expiresAt,
          error: 'Invite expiration time is in the past.',
          ts: Date.now(),
        })
        return
      }
      // Strictly at most 1 active guest link/session per host: evict all prior pending invites
      const replacedIds = Array.from(this.pendingInvites.keys()).filter(
        (id) => id !== payload.inviteId
      )
      this.pendingInvites.clear()
      const nowMs = Date.now()
      for (const oldId of replacedIds) {
        await this.publishSignal(this.ownerPubkey, {
          v: 1,
          type: 'guest-invite-status',
          inviteId: oldId,
          status: 'revoked',
          ts: nowMs,
        })
      }
      // Terminate any currently active guest session started from an earlier invite
      if (this.activeSession && !this.activeSession.closed && this.activeSession.isGuest) {
        this.teardownActiveSession(true, 'invite-replaced')
      }
      this.pendingInvites.set(payload.inviteId, {
        inviteId: payload.inviteId,
        secretHash: payload.secretHash,
        expiresAt: payload.expiresAt,
        viewOnly: Boolean(payload.viewOnly),
        label: payload.label,
      })
      await this.publishSignal(this.ownerPubkey, {
        v: 1,
        type: 'guest-invite-ack',
        inviteId: payload.inviteId,
        ok: true,
        expiresAt: payload.expiresAt,
        ts: Date.now(),
      })
      return
    }

    if (payload.type === 'revoke-guest-invite') {
      if (!isOwner) return
      this.pendingInvites.delete(payload.inviteId)
      if (
        this.activeSession &&
        !this.activeSession.closed &&
        this.activeSession.isGuest &&
        this.activeSession.guestInviteId === payload.inviteId
      ) {
        this.teardownActiveSession(true, 'Guest invite revoked by owner')
      }
      await this.publishSignal(this.ownerPubkey, {
        v: 1,
        type: 'guest-invite-status',
        inviteId: payload.inviteId,
        status: 'revoked',
        ts: Date.now(),
      })
      return
    }

    if (payload.type === 'connect-offer') {
      await this.handleConnectOffer(senderPubkey, isOwner, payload)
      return
    }

    if (payload.type === 'ice') {
      const sess = this.activeSession
      if (!sess || sess.closed || sess.sessionId !== payload.sessionId) return
      if (sess.peerPubkey !== senderPubkey) return
      for (const cand of payload.candidates) {
        void sess.pc
          .addIceCandidate({
            candidate: cand.candidate,
            sdpMid: cand.sdpMid ?? null,
            sdpMLineIndex: cand.sdpMLineIndex ?? null,
          })
          .catch(() => {})
      }
      return
    }

    if (payload.type === 'disconnect') {
      const sess = this.activeSession
      if (!sess || sess.closed) return
      const isWildcard = isOwner && payload.sessionId === '*'
      if (!isWildcard && sess.sessionId !== payload.sessionId) return
      // Peer or owner may terminate an active session
      if (sess.peerPubkey !== senderPubkey && !isOwner) return
      const notifyPeer = isWildcard || (isOwner && sess.peerPubkey !== senderPubkey)
      this.teardownActiveSession(notifyPeer, payload.reason || 'Disconnected by owner')
    }
  }

  private async handleConnectOffer(
    senderPubkey: string,
    isOwner: boolean,
    offer: Extract<AggregateSignalPayload, { type: 'connect-offer' }>
  ): Promise<void> {
    if (!this.hostMaterial.secretKey) return

    let isGuest = false
    let guestInviteId: string | undefined
    let viewOnly = false

    if (!isOwner) {
      this.pruneExpiredInvites()
      if (!offer.inviteId || !offer.inviteSecret) {
        await this.publishSignal(senderPubkey, {
          v: 1,
          type: 'disconnect',
          sessionId: offer.sessionId,
          reason: 'invite-invalid',
          ts: Date.now(),
        })
        return
      }
      const invite = this.pendingInvites.get(offer.inviteId)
      if (!invite) {
        await this.publishSignal(senderPubkey, {
          v: 1,
          type: 'disconnect',
          sessionId: offer.sessionId,
          reason: 'invite-invalid',
          ts: Date.now(),
        })
        return
      }
      if (Date.now() > invite.expiresAt) {
        this.pendingInvites.delete(invite.inviteId)
        await this.publishSignal(senderPubkey, {
          v: 1,
          type: 'disconnect',
          sessionId: offer.sessionId,
          reason: 'invite-expired',
          ts: Date.now(),
        })
        return
      }
      if (!verifyGuestInviteSecret(offer.inviteSecret, invite.secretHash)) {
        await this.publishSignal(senderPubkey, {
          v: 1,
          type: 'disconnect',
          sessionId: offer.sessionId,
          reason: 'invite-invalid',
          ts: Date.now(),
        })
        return
      }
      // Strict single-use burn on first valid connect
      this.pendingInvites.delete(invite.inviteId)
      isGuest = true
      guestInviteId = invite.inviteId
      viewOnly = invite.viewOnly
    }

    if (extractSdpDtlsFingerprints(offer.sdp).length === 0) {
      await this.publishSignal(senderPubkey, {
        v: 1,
        type: 'disconnect',
        sessionId: offer.sessionId,
        reason: 'Missing DTLS fingerprint in offer',
        ts: Date.now(),
      })
      return
    }

    // Replace any existing session cleanly
    if (this.activeSession) {
      this.teardownActiveSession(true, 'Replaced by new connection')
    }

    const hostNonce = generateSessionNonce()
    const conversationKey = computeNip44ConversationKey(this.hostMaterial.secretKey, senderPubkey)
    const aesKey = await deriveAggregateSessionKey({
      conversationKey,
      sessionId: offer.sessionId,
      clientNonce: offer.clientNonce,
      hostNonce,
    })

    const pc = new RTCPeerConnection({
      iceServers: buildIceServers(this.getTurnConfig()),
    })

    const session: ActiveHostClientSession = {
      sessionId: offer.sessionId,
      peerPubkey: senderPubkey,
      isGuest,
      guestInviteId,
      viewOnly,
      conversationKey,
      aesKey,
      pc,
      controlDc: null,
      pointerDc: null,
      txSeq: 0n,
      sendQueue: Promise.resolve(),
      frameEncryptInFlight: false,
      controlReplayGuard: new PacketReplayGuard(true),
      pointerReplayGuard: new PacketReplayGuard(false),
      outboundIceBuffer: [],
      outboundIceTimer: null,
      closed: false,
    }
    this.activeSession = session
    this.onStateChange?.({ activeClientCount: 1 })

    const flushIce = () => {
      if (session.closed || session.outboundIceBuffer.length === 0) return
      const batch = session.outboundIceBuffer.splice(0, session.outboundIceBuffer.length)
      void this.publishSignal(session.peerPubkey, {
        v: 1,
        type: 'ice',
        sessionId: session.sessionId,
        candidates: batch,
        ts: Date.now(),
      })
    }

    pc.onicecandidate = (ev) => {
      if (session.closed || !ev.candidate?.candidate) return
      session.outboundIceBuffer.push({
        candidate: ev.candidate.candidate,
        ...(typeof ev.candidate.sdpMid === 'string' ? { sdpMid: ev.candidate.sdpMid } : {}),
        ...(typeof ev.candidate.sdpMLineIndex === 'number'
          ? { sdpMLineIndex: ev.candidate.sdpMLineIndex }
          : {}),
      })
      if (session.outboundIceTimer === null) {
        session.outboundIceTimer = window.setTimeout(() => {
          session.outboundIceTimer = null
          flushIce()
        }, ICE_BATCH_FLUSH_MS)
      }
    }

    pc.onconnectionstatechange = () => {
      if (session.closed || this.activeSession !== session) return
      if (pc.connectionState === 'failed' || pc.connectionState === 'closed') {
        this.teardownActiveSession(false)
      }
    }

    const bindIncomingChannel = (dc: RTCDataChannel, ordered: boolean) => {
      dc.binaryType = 'arraybuffer'
      if (ordered) {
        session.controlDc = dc
        dc.onopen = () => {
          if (session.closed || this.activeSession !== session) return
          this.sendEncryptedToSession(session, {
            t: 'displays',
            displays: [this.getDisplayInfo()],
            activeIndex: 0,
          })
        }
      } else {
        session.pointerDc = dc
      }
      dc.onmessage = (ev) => {
        if (session.closed || this.activeSession !== session) return
        if (!(ev.data instanceof ArrayBuffer)) return
        const packet = new Uint8Array(ev.data)
        void decryptAggregatePacket({
          aesKey: session.aesKey,
          sessionId: session.sessionId,
          expectedDirection: AGGREGATE_DIR_OWNER_TO_HOST,
          packet,
        })
          .then((decrypted) => {
            if (session.closed || this.activeSession !== session) return
            const guard = ordered ? session.controlReplayGuard : session.pointerReplayGuard
            if (!guard.accept(decrypted.seq)) return
            this.handleClientControlMessage(session, decrypted.message)
          })
          .catch(() => {
            // Drop malformed or tampered packets
          })
      }
    }

    pc.ondatachannel = (ev) => {
      if (session.closed) return
      const dc = ev.channel
      if (dc.label === AGGREGATE_DC_CONTROL) {
        bindIncomingChannel(dc, true)
      } else if (dc.label === AGGREGATE_DC_POINTER) {
        bindIncomingChannel(dc, false)
      }
    }

    try {
      await pc.setRemoteDescription({ type: 'offer', sdp: offer.sdp })
      const answer = await pc.createAnswer()
      await pc.setLocalDescription(answer)
      if (!answer.sdp || session.closed || this.activeSession !== session) return

      const capCfg = qualityToCaptureConfig(offer.maxFps, offer.maxBitrateKbps)
      void AgnostrAggregateHost.updateCaptureConfig(capCfg).catch(() => {})

      const display = this.getDisplayInfo()
      await this.publishSignal(senderPubkey, {
        v: 1,
        type: 'connect-answer',
        sessionId: offer.sessionId,
        sdp: answer.sdp,
        hostNonce,
        activeDisplay: display,
        displays: [display],
        codec: 'jpeg-dc',
        ts: Date.now(),
      })

      if (isGuest && guestInviteId) {
        await this.publishSignal(this.ownerPubkey, {
          v: 1,
          type: 'guest-invite-status',
          inviteId: guestInviteId,
          status: 'claimed',
          sessionId: offer.sessionId,
          guestPubkey: senderPubkey,
          ts: Date.now(),
        })
      }

      void this.publishPresence()
    } catch {
      this.teardownActiveSession(false)
    }
  }

  private handleClientControlMessage(
    session: ActiveHostClientSession,
    msg: AggregateControlMessage
  ): void {
    if (msg.t === 'ping') {
      this.sendEncryptedToSession(session, { t: 'pong', ts: msg.ts })
      return
    }
    if (msg.t === 'ds') {
      this.sendEncryptedToSession(session, {
        t: 'displays',
        displays: [this.getDisplayInfo()],
        activeIndex: 0,
      })
      return
    }
    if (msg.t === 'q') {
      const cfg = qualityToCaptureConfig(msg.fps, msg.bitrateKbps)
      void AgnostrAggregateHost.updateCaptureConfig(cfg).catch(() => {})
      return
    }
    if (
      msg.t === 'pong' ||
      msg.t === 'frame' ||
      msg.t === 'displays' ||
      msg.t === 'cursor' ||
      msg.t === 'vdisp-create' ||
      msg.t === 'vdisp-remove' ||
      msg.t === 'vdisp-error'
    ) {
      return
    }
    // Enforce view-only restriction on guest sessions
    if (session.viewOnly) return

    void AgnostrAggregateHost.injectInput({ msg }).catch(() => {})
  }

  private sendEncryptedToSession(
    session: ActiveHostClientSession,
    message: AggregateControlMessage
  ): void {
    if (session.closed) return
    const dc = session.controlDc
    if (!dc || dc.readyState !== 'open') return
    session.sendQueue = session.sendQueue
      .then(async () => {
        if (session.closed || !session.controlDc || session.controlDc.readyState !== 'open') return
        const seq = ++session.txSeq
        const packet = await encryptAggregatePacket({
          aesKey: session.aesKey,
          sessionId: session.sessionId,
          direction: AGGREGATE_DIR_HOST_TO_OWNER,
          seq,
          message,
        })
        if (session.closed || !session.controlDc || session.controlDc.readyState !== 'open') return
        session.controlDc.send(packet as Uint8Array<ArrayBuffer>)
      })
      .catch(() => {})
  }

  private handleNativeFrame(frame: AndroidHostFrameEvent): void {
    const session = this.activeSession
    if (!session || session.closed) return
    const dc = session.controlDc
    if (!dc || dc.readyState !== 'open') return
    if (session.frameEncryptInFlight || dc.bufferedAmount > MAX_CONTROL_DC_BUFFERED_BYTES) return
    if (!frame.b64 || frame.w <= 0 || frame.h <= 0) return

    session.frameEncryptInFlight = true
    session.sendQueue = session.sendQueue
      .then(async () => {
        if (
          session.closed ||
          !session.controlDc ||
          session.controlDc.readyState !== 'open' ||
          session.controlDc.bufferedAmount > MAX_CONTROL_DC_BUFFERED_BYTES
        ) {
          return
        }
        const seq = ++session.txSeq
        const packet = await encryptAggregatePacket({
          aesKey: session.aesKey,
          sessionId: session.sessionId,
          direction: AGGREGATE_DIR_HOST_TO_OWNER,
          seq,
          message: {
            t: 'frame',
            w: Math.trunc(frame.w),
            h: Math.trunc(frame.h),
            mime: 'image/jpeg',
            b64: frame.b64,
            ts: frame.ts || Date.now(),
          },
        })
        if (session.closed || !session.controlDc || session.controlDc.readyState !== 'open') return
        session.controlDc.send(packet as Uint8Array<ArrayBuffer>)
      })
      .catch(() => {})
      .finally(() => {
        session.frameEncryptInFlight = false
      })
  }

  private teardownActiveSession(notifyPeer: boolean, reason?: string): void {
    const sess = this.activeSession
    if (!sess) return
    this.activeSession = null
    sess.closed = true

    if (sess.outboundIceTimer !== null) {
      window.clearTimeout(sess.outboundIceTimer)
      sess.outboundIceTimer = null
    }
    if (notifyPeer) {
      void this.publishSignal(sess.peerPubkey, {
        v: 1,
        type: 'disconnect',
        sessionId: sess.sessionId,
        ...(reason ? { reason } : {}),
        ts: Date.now(),
      })
    }
    if (sess.isGuest && sess.guestInviteId) {
      void this.publishSignal(this.ownerPubkey, {
        v: 1,
        type: 'guest-invite-status',
        inviteId: sess.guestInviteId,
        status: 'ended',
        sessionId: sess.sessionId,
        guestPubkey: sess.peerPubkey,
        ts: Date.now(),
      })
    }
    try {
      sess.controlDc?.close()
    } catch {
      // Ignore
    }
    try {
      sess.pointerDc?.close()
    } catch {
      // Ignore
    }
    try {
      sess.pc.close()
    } catch {
      // Ignore
    }
    sess.conversationKey.fill(0)
    this.onStateChange?.({ activeClientCount: 0 })
    if (!this.stopped) {
      void this.publishPresence()
    }
  }
}
