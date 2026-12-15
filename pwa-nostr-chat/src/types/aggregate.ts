export type AggregateOs = 'macos' | 'linux' | 'windows' | 'android' | 'unknown'
export type AggregateQualityPreset = 'auto' | 'crisp' | 'balanced' | 'low'
export type AggregateScaleMode = 'fit' | 'actual'
export type AggregateTouchMode = 'trackpad' | 'direct'
export type AggregateConnectionPhase =
  | 'idle'
  | 'signaling'
  | 'connecting'
  | 'connected'
  | 'reconnecting'
  | 'error'
export type AggregateComboName =
  | 'ctrl-alt-del'
  | 'cmd-space'
  | 'alt-tab'
  | 'ctrl-c'
  | 'ctrl-v'
  | 'esc'
  | 'android-back'
  | 'android-home'
  | 'android-recents'

export type AggregateHostUpdatePhase =
  | 'idle'
  | 'requested'
  | 'checking'
  | 'downloading'
  | 'building'
  | 'installing'
  | 'restarting'
  | 'up-to-date'
  | 'error'

export interface AggregateHostUpdateState {
  requestId: string
  phase: AggregateHostUpdatePhase
  targetVersion: string
  message?: string
  updatedAt: number
}

export interface AggregateDisplayInfo {
  id: number
  name: string
  width: number
  height: number
  isPrimary: boolean
  isVirtual?: boolean
}

export interface AggregateVirtualDisplaySpec {
  width: number
  height: number
  name?: string
  hiDpi?: boolean
}

export interface AggregateHostDevice {
  hostPubkey: string
  hostNpub: string
  deviceId: string
  name: string
  customLabel?: string
  os: AggregateOs
  arch: string
  version: string
  displays: AggregateDisplayInfo[]
  capabilities: string[]
  online: boolean
  busy: boolean
  authorized: boolean
  isLocalMachine: boolean
  updateAvailable: boolean
  supportsRemoteUpdate: boolean
  supportsGuestInvite: boolean
  supportsVirtualDisplay: boolean
  screenRecordingMissing: boolean
  accessibilityMissing: boolean
  updateState: AggregateHostUpdateState | null
  lastSeenAt: number
  addedAt: number
}

export interface AggregatePairingSession {
  token: string
  suggestedName: string
  createdAt: number
  expiresAt: number
  matchedHostPubkey: string | null
  isThisComputer?: boolean
}

export interface AggregateSessionStats {
  rttMs: number | null
  fps: number | null
  bitrateKbps: number | null
  transport: 'direct-p2p' | 'stun-p2p' | 'turn-relay' | 'connecting'
  codec: 'h264' | 'vp8' | 'jpeg-dc' | null
  dtlsFingerprintVerified: boolean
  e2eeCipher: string
}

export interface AggregateHostCursor {
  x: number
  y: number
  visible: boolean
  updatedAt: number
}

export interface AggregateActiveSession {
  sessionId: string
  hostPubkey: string
  hostName: string
  hostOs?: AggregateOs
  isGuestSession?: boolean
  viewOnly?: boolean
  localViewOnly?: boolean
  supportsVirtualDisplay?: boolean
  virtualDisplayBusy?: boolean
  hostCursor?: AggregateHostCursor | null
  screenRecordingMissing?: boolean
  accessibilityMissing?: boolean
  phase: AggregateConnectionPhase
  error?: string
  activeDisplayIndex: number
  displays: AggregateDisplayInfo[]
  quality: AggregateQualityPreset
  remoteStream: MediaStream | null
  fallbackFrameDataUrl: string | null
  fallbackFrameSize: { width: number; height: number } | null
  stats: AggregateSessionStats
  startedAt: number
}

export interface AggregateGuestInviteLink {
  inviteId: string
  hostPubkey: string
  hostName: string
  url: string
  expiresAt: number
  viewOnly: boolean
  status: 'creating' | 'active' | 'claimed' | 'ended' | 'revoked' | 'error'
  guestPubkey?: string
  sessionId?: string
  error?: string
}

export interface AggregateIncomingGuestInvite {
  v: 1
  hostPubkey: string
  inviteId: string
  inviteSecret: string
  hostName: string
  expiresAt: number
  viewOnly: boolean
  relays: string[]
}

export interface AggregateAndroidHostState {
  supported: boolean
  enabled: boolean
  capturing: boolean
  accessibilityEnabled: boolean
  hostPubkey: string | null
  hostNpub: string | null
  deviceName: string
  width: number
  height: number
  activeClientCount: number
  error: string | null
}

export interface AggregateInstallCommands {
  oneLiner: string
  scriptFilename: string
  scriptContent: string
  sourceBuildCmd: string
}

export interface AggregateSyncedSettingsFieldTimestamps {
  defaultQuality: number
  scaleMode: number
  mobileTouchMode: number
  desktopTouchMode: number
  touchBarCollapsed: number
}

export interface AggregateSyncedSettings {
  defaultQuality: AggregateQualityPreset
  scaleMode: AggregateScaleMode
  mobileTouchMode: AggregateTouchMode
  desktopTouchMode: AggregateTouchMode
  touchBarCollapsed: boolean
  preferredDisplayByHost: Record<string, number>
  preferredQualityByHost: Record<string, AggregateQualityPreset>
  fieldUpdatedAt: AggregateSyncedSettingsFieldTimestamps
  preferredDisplayUpdatedAt: Record<string, number>
  preferredQualityUpdatedAt: Record<string, number>
  updatedAt: number
}

export interface AggregateSettingsPatch {
  defaultQuality?: AggregateQualityPreset
  scaleMode?: AggregateScaleMode
  mobileTouchMode?: AggregateTouchMode
  desktopTouchMode?: AggregateTouchMode
  touchBarCollapsed?: boolean
}

export interface CloudHostInventory {
  capacityBytes: number
  availableBytes: number
  usedBytes: number
  objects: { id: string; size: number; updatedAt: number }[]
}

export interface CloudHostClient {
  stat(host: string): Promise<Omit<CloudHostInventory, 'objects'>>
  list(host: string): Promise<CloudHostInventory>
  get(host: string, id: string): Promise<Uint8Array>
  /** Omit the digest to replace, pass null to create, or require the current SHA-256. */
  put(host: string, id: string, bytes: Uint8Array, expectedSha256?: string | null): Promise<void>
  remove(host: string, id: string): Promise<void>
  putShared(host: string, token: string, bytes: Uint8Array): Promise<string>
  pickup(host: string, token: string): Promise<Uint8Array>
}

export type SshAction =
  | { action: 'list' }
  | { action: 'approve'; code: string; name: string; challenge: string }
  | { action: 'revoke' | 'disconnect'; client: string; challenge: string }

export interface SshAccess {
  type: 'ssh-access'
  v: 1
  requestId: string
  ts: number
  challenge: string
  fingerprint: string
  clients: { name: string; pubkey: string }[]
  active: string | null
  error: string | null
}

export interface AggregateEngine {
  manageSsh: (host: string, action: SshAction) => Promise<SshAccess>
  cloud: CloudHostClient
  getProfileCloudKey: () => Promise<CryptoKey>
  active: boolean
  activate: () => void
  myPubkey: string
  myNpub: string
  relays: string[]
  hosts: AggregateHostDevice[]
  pendingHosts: AggregateHostDevice[]
  onlineAuthorizedCount: number
  latestHostVersion: string
  outdatedHostCount: number
  settings: AggregateSyncedSettings
  activeSession: AggregateActiveSession | null
  pairingSession: AggregatePairingSession | null
  guestInvitesByHost: Record<string, AggregateGuestInviteLink[]>
  incomingGuestInvite: AggregateIncomingGuestInvite | null
  androidHost: AggregateAndroidHostState
  refreshing: boolean
  refreshHosts: () => void
  startPairing: (suggestedName?: string, isThisComputer?: boolean) => AggregatePairingSession
  clearPairing: () => void
  authorizeHost: (hostPubkey: string, customLabel?: string) => Promise<boolean>
  addHostByNpub: (npubOrHex: string, customLabel?: string) => Promise<{ ok: boolean; error?: string }>
  renameHost: (hostPubkey: string, label: string) => Promise<void>
  removeHost: (hostPubkey: string) => Promise<void>
  checkHostLocality: (hostPubkey: string) => Promise<boolean | null>
  updateSettings: (patch: AggregateSettingsPatch) => Promise<void>
  setHostPreferredDisplay: (hostPubkey: string, displayIndex: number) => Promise<void>
  setHostPreferredQuality: (hostPubkey: string, preset: AggregateQualityPreset) => Promise<void>
  createGuestInvite: (
    hostPubkey: string,
    opts?: { ttlMinutes?: number; viewOnly?: boolean }
  ) => Promise<AggregateGuestInviteLink | null>
  revokeGuestInvite: (hostPubkey: string, inviteId: string) => Promise<void>
  disconnectGuestSession: (hostPubkey: string, sessionId: string) => Promise<void>
  connectWithGuestInvite: (invite?: AggregateIncomingGuestInvite) => Promise<void>
  consumeGuestInviteUrl: (urlOrHash: string) => { ok: boolean; error?: string }
  dismissIncomingGuestInvite: () => void
  startAndroidHost: (deviceName?: string) => Promise<{ ok: boolean; error?: string }>
  stopAndroidHost: () => Promise<void>
  disconnectAndroidHostSession: () => void
  openAndroidAccessibilitySettings: () => Promise<void>
  refreshAndroidHostStatus: () => Promise<void>
  updateHost: (hostPubkey: string) => Promise<{
    ok: boolean
    mode: 'remote' | 'manual'
    manualCommand?: string
    error?: string
  }>
  updateAllOutdatedHosts: () => Promise<void>
  clearHostUpdateError: (hostPubkey: string) => void
  getManualUpdateCommand: (os: AggregateOs) => string
  connectToHost: (
    hostPubkey: string,
    displayIndex?: number,
    opts?: { viewOnly?: boolean; createVirtualDisplay?: AggregateVirtualDisplaySpec }
  ) => Promise<void>
  disconnectSession: (reason?: string) => void
  endHostSession: (hostPubkey: string) => Promise<void>
  selectDisplay: (index: number) => void
  setSessionViewOnly: (viewOnly: boolean) => void
  createVirtualDisplay: (spec: AggregateVirtualDisplaySpec) => void
  removeVirtualDisplay: (displayIndex?: number) => void
  setQualityPreset: (preset: AggregateQualityPreset) => void
  sendPointerMove: (xNorm: number, yNorm: number) => void
  sendPointerButton: (
    type: 'down' | 'up',
    button: 0 | 1 | 2,
    xNorm: number,
    yNorm: number
  ) => void
  sendWheel: (dx: number, dy: number, anchor?: { x: number; y: number }) => void
  sendKey: (
    type: 'down' | 'up',
    payload: {
      code: string
      key: string
      shift?: boolean
      ctrl?: boolean
      alt?: boolean
      meta?: boolean
    }
  ) => void
  sendText: (text: string) => void
  sendCombo: (name: AggregateComboName) => void
  sendClipboard: (text: string) => void
  getInstallCommands: (
    os: 'macos' | 'linux' | 'windows',
    pairing: AggregatePairingSession
  ) => AggregateInstallCommands
  resetAll: () => void
}
