import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { ComputerIcon, PersonalCloudIcon } from './AggregateIcons.tsx'
import { AggregateSsh } from './AggregateSsh.tsx'
import { createPortal } from 'react-dom'
import {
  AlertTriangle,
  ArrowLeft,
  ArrowUpDown,
  Check,
  ChevronDown,
  ChevronUp,
  ClipboardPaste,
  Copy,
  CornerDownLeft,
  Download,
  Eye,
  Hand,
  Home,
  KeyRound,
  Keyboard,
  Laptop,
  Link2,
  Lock,
  Maximize2,
  Minimize2,
  Monitor,
  MoreHorizontal,
  MousePointer2,
  MousePointerClick,
  Pencil,
  Play,
  Plus,
  PlusSquare,
  Power,
  RefreshCw,
  RotateCcw,
  Share2,
  ShieldCheck,
  Sliders,
  Smartphone,
  Square,
  Terminal,
  Trash2,
  X,
} from 'lucide-react'
import type { AgnostrEngine } from '../types/protocol.ts'
import type {
  AggregateComboName,
  AggregateGuestInviteLink,
  AggregateHostDevice,
  AggregateHostUpdatePhase,
  AggregateHostUpdateState,
  AggregateOs,
  AggregateQualityPreset,
  AggregateScaleMode,
  AggregateTouchMode,
  AggregateVirtualDisplaySpec,
} from '../types/aggregate.ts'
import { useBackHandler } from '../hooks/useBackNavigation.ts'
import { shortPubkey } from '../utils/identicon.ts'
import type { SoundCue } from '../utils/sound.ts'
import '../styles/aggregate.css'

const PersonalCloud = React.lazy(() => import('./PersonalCloud.tsx'))

export interface AggregateViewProps {
  engine: AgnostrEngine
  isMobileViewport?: boolean
  onPlaySound?: (cue: SoundCue) => void
}

type InstallOs = 'macos' | 'linux' | 'windows'

interface ModifierLatchState {
  ctrl: boolean
  alt: boolean
  meta: boolean
  shift: boolean
}

type ModifierKeyId = keyof ModifierLatchState

const MOD_ORDER: ReadonlyArray<ModifierKeyId> = ['ctrl', 'alt', 'meta', 'shift']

const MOD_CODE: Record<ModifierKeyId, string> = {
  ctrl: 'ControlLeft',
  alt: 'AltLeft',
  meta: 'MetaLeft',
  shift: 'ShiftLeft',
}

const MOD_KEY: Record<ModifierKeyId, string> = {
  ctrl: 'Control',
  alt: 'Alt',
  meta: 'Meta',
  shift: 'Shift',
}

const PURE_MODIFIER_KEYS = new Set(['Control', 'Shift', 'Alt', 'Meta', 'CapsLock', 'AltGraph'])

interface NavigatorWithKeyboardLock extends Navigator {
  keyboard?: {
    lock?: (keyCodes?: string[]) => Promise<void>
    unlock?: () => void
  }
}

interface HeldHardwareKey {
  code: string
  key: string
}

function normalizeDomKey(rawKey: string, rawCode: string): { key: string; code: string } {
  const key = rawKey === 'OS' ? 'Meta' : rawKey
  const code =
    rawCode === 'OSLeft'
      ? 'MetaLeft'
      : rawCode === 'OSRight'
        ? 'MetaRight'
        : rawCode || key
  return { key, code }
}

function isEditableElement(el: Element | null): boolean {
  if (!el) return false
  const tag = el.tagName
  if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return true
  return (el as HTMLElement).isContentEditable === true
}

const QUALITY_OPTIONS: ReadonlyArray<{ id: AggregateQualityPreset; label: string }> = [
  { id: 'auto', label: 'Auto' },
  { id: 'crisp', label: 'Crisp' },
  { id: 'balanced', label: 'Balanced' },
  { id: 'low', label: 'Low' },
]

const SPECIAL_COMBOS: ReadonlyArray<{ id: AggregateComboName; label: string; hint: string }> = [
  { id: 'ctrl-alt-del', label: 'Ctrl + Alt + Del', hint: 'Security screen' },
  { id: 'cmd-space', label: 'Cmd / Super + Space', hint: 'Launcher' },
  { id: 'alt-tab', label: 'Alt + Tab', hint: 'Switch window' },
  { id: 'ctrl-c', label: 'Ctrl + C', hint: 'Copy' },
  { id: 'ctrl-v', label: 'Ctrl + V', hint: 'Paste' },
  { id: 'esc', label: 'Escape', hint: 'Esc' },
]

const ANDROID_NAV_COMBOS: ReadonlyArray<{ id: AggregateComboName; label: string; hint: string }> = [
  { id: 'android-back', label: 'Back', hint: 'Android Back' },
  { id: 'android-home', label: 'Home', hint: 'Android Home' },
  { id: 'android-recents', label: 'Recents', hint: 'App Switcher' },
]

const GUEST_INVITE_TTLS: ReadonlyArray<{ minutes: number; label: string }> = [
  { minutes: 10, label: '10 min' },
  { minutes: 15, label: '15 min' },
  { minutes: 60, label: '1 hour' },
]

const VIRTUAL_DISPLAY_PRESETS: ReadonlyArray<{
  id: string
  label: string
  hint: string
  width: number
  height: number
  name: string
  hiDpi: boolean
}> = [
  {
    id: '1920x1080',
    label: '1920×1080',
    hint: '16:9 HD',
    width: 1920,
    height: 1080,
    name: 'Aggregate HD',
    hiDpi: false,
  },
  {
    id: '2560x1440',
    label: '2560×1440',
    hint: '16:9 QHD',
    width: 2560,
    height: 1440,
    name: 'Aggregate QHD',
    hiDpi: true,
  },
  {
    id: '1600x1200',
    label: '1600×1200',
    hint: '4:3 Tablet',
    width: 1600,
    height: 1200,
    name: 'Aggregate Tablet',
    hiDpi: false,
  },
]

const MIN_LOCAL_ZOOM = 1.0
const MAX_LOCAL_ZOOM = 5.0
const EDGE_PAN_BAND_PX = 44
const MOUSE_EDGE_PAN_MAX_SPEED_PX = 520

function clamp(v: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, v))
}

function clampEven(v: number, min: number, max: number): number {
  const clamped = clamp(Math.round(v), min, max)
  const even = clamped - (clamped % 2)
  return Math.max(min, even)
}

function computeMatchThisScreenSpec(): AggregateVirtualDisplaySpec {
  if (typeof window === 'undefined') {
    return { width: 1920, height: 1080, name: 'Aggregate Display', hiDpi: false }
  }
  const vw = Math.max(320, window.innerWidth || 1280)
  const vh = Math.max(320, window.innerHeight || 800)
  const dpr = clamp(window.devicePixelRatio || 1, 1, 2)
  const aspect = vw / vh

  let width = clampEven(vw * dpr, 1280, 2560)
  let height = clampEven(width / aspect, 640, 2160)
  if (Math.abs(width / height - aspect) > 0.08) {
    height = clampEven(vh * dpr, 720, 1920)
    width = clampEven(height * aspect, 640, 2560)
  }

  return {
    width,
    height,
    name: 'Aggregate Display',
    hiDpi: dpr >= 1.5,
  }
}

function detectClientOs(): InstallOs {
  if (typeof navigator === 'undefined') return 'macos'
  const ua = `${navigator.platform ?? ''} ${navigator.userAgent ?? ''}`.toLowerCase()
  if (ua.includes('win')) return 'windows'
  if (ua.includes('linux') && !ua.includes('android')) return 'linux'
  return 'macos'
}

function desktopOs(): InstallOs | null {
  if (typeof navigator === 'undefined' || /android|iphone|ipad|ipod/i.test(navigator.userAgent)) return null
  const os = detectClientOs()
  if (os === 'macos' && navigator.maxTouchPoints > 1) return null
  return os
}

function useLocalComputerCheck({ aggregate, identity }: AgnostrEngine) {
  const { hosts, checkHostLocality, activeSession } = aggregate
  const os = desktopOs()
  const eligible = !activeSession && os && identity.signMode !== 'extension'
    ? hosts.filter(h => h.authorized && h.online && h.os === os && h.capabilities.includes('locality-v1'))
    : []
  const ids = eligible.map(h => h.hostPubkey).sort().join(',')
  const [checked, setChecked] = useState<ReadonlySet<string>>(new Set())

  useEffect(() => {
    if (!ids) return
    let live = true
    const hosts = ids.split(',')
    const timers = new Set<number>()
    const finish = (id: string) => {
      if (live) setChecked(prev => prev.has(id) ? prev : new Set(prev).add(id))
    }
    const check = async (id: string, attempt = 0) => {
      if (!live || document.hidden) return
      const result = await checkHostLocality(id)
      if (!live) return
      finish(id)
      if (result === null && attempt < 2) {
        timers.add(window.setTimeout(() => void check(id, attempt + 1), 35_000 * (attempt + 1)))
      }
    }
    const start = () => {
      if (document.hidden) return
      for (const timer of timers) window.clearTimeout(timer)
      timers.clear()
      // Keep setup and storage usable if an online announcement outlives the connection.
      timers.add(window.setTimeout(() => hosts.forEach(finish), 6500))
      for (const id of hosts) void check(id)
    }
    start()
    document.addEventListener('visibilitychange', start)
    window.addEventListener('online', start)
    return () => {
      live = false
      for (const timer of timers) window.clearTimeout(timer)
      document.removeEventListener('visibilitychange', start)
      window.removeEventListener('online', start)
    }
  }, [checkHostLocality, ids])

  return eligible.filter(h => !h.isLocalMachine && !checked.has(h.hostPubkey)).map(h => h.hostPubkey)
}

function detectCoarsePointer(): boolean {
  if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return false
  return window.matchMedia('(pointer: coarse)').matches
}

function defaultDeviceNameForOs(os: InstallOs): string {
  if (os === 'windows') return 'My Windows PC'
  if (os === 'linux') return 'My Linux PC'
  return 'My Mac'
}

function formatOsLabel(os: AggregateOs): string {
  switch (os) {
    case 'macos':
      return 'macOS'
    case 'linux':
      return 'Linux'
    case 'windows':
      return 'Windows'
    case 'android':
      return 'Android'
    default:
      return 'Desktop'
  }
}

function formatGuestInviteStatus(invite: AggregateGuestInviteLink, nowMs: number): string {
  if (invite.status === 'creating') return 'Creating link…'
  if (invite.status === 'claimed') return 'Guest connected'
  if (invite.status === 'ended') return 'Session ended'
  if (invite.status === 'revoked') return 'Revoked'
  if (invite.status === 'error') return 'Error'
  if (invite.expiresAt <= nowMs) return 'Expired'
  return 'Waiting for guest…'
}

function formatTransportLabel(
  transport: 'direct-p2p' | 'stun-p2p' | 'turn-relay' | 'connecting'
): string {
  switch (transport) {
    case 'direct-p2p':
      return 'Direct P2P'
    case 'stun-p2p':
      return 'STUN P2P'
    case 'turn-relay':
      return 'TURN Relay'
    default:
      return 'Connecting…'
  }
}

function formatRelativeSeen(tsMs: number): string {
  if (!tsMs) return 'never'
  const diffSec = Math.max(0, Math.floor((Date.now() - tsMs) / 1000))
  if (diffSec < 45) return 'just now'
  if (diffSec < 3600) return `${Math.floor(diffSec / 60)}m ago`
  if (diffSec < 86_400) return `${Math.floor(diffSec / 3600)}h ago`
  return `${Math.floor(diffSec / 86_400)}d ago`
}

function formatCountdown(expiresAtMs: number, nowMs: number): string {
  const remSec = Math.max(0, Math.floor((expiresAtMs - nowMs) / 1000))
  const m = Math.floor(remSec / 60)
  const s = remSec % 60
  return `${m}:${String(s).padStart(2, '0')}`
}

async function copyTextSafe(text: string): Promise<boolean> {
  try {
    if (navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(text)
      return true
    }
  } catch {
    // Fallback below
  }
  try {
    const ta = document.createElement('textarea')
    ta.value = text
    ta.style.position = 'fixed'
    ta.style.opacity = '0'
    document.body.appendChild(ta)
    ta.focus()
    ta.select()
    const ok = document.execCommand('copy')
    document.body.removeChild(ta)
    return ok
  } catch {
    return false
  }
}

function downloadTextFile(filename: string, content: string): void {
  const blob = new Blob([content], { type: 'text/plain;charset=utf-8' })
  const url = URL.createObjectURL(blob)
  const a = document.createElement('a')
  a.href = url
  a.download = filename
  document.body.appendChild(a)
  a.click()
  document.body.removeChild(a)
  window.setTimeout(() => URL.revokeObjectURL(url), 1000)
}

function keyCodeForSingleChar(ch: string): string {
  const upper = ch.toUpperCase()
  if (upper >= 'A' && upper <= 'Z') return `Key${upper}`
  if (ch >= '0' && ch <= '9') return `Digit${ch}`
  if (ch === ' ') return 'Space'
  return ''
}

function isActiveUpdatePhase(phase: AggregateHostUpdatePhase | undefined): boolean {
  return (
    phase === 'requested' ||
    phase === 'checking' ||
    phase === 'downloading' ||
    phase === 'building' ||
    phase === 'installing' ||
    phase === 'restarting'
  )
}

function formatUpdatePhaseLabel(state: AggregateHostUpdateState): string {
  if (state.message && state.message.trim()) return state.message.trim()
  switch (state.phase) {
    case 'requested':
      return 'Sending update command…'
    case 'checking':
      return 'Checking for update…'
    case 'downloading':
      return 'Downloading release…'
    case 'building':
      return 'Building update…'
    case 'installing':
      return 'Installing service…'
    case 'restarting':
      return 'Restarting daemon…'
    case 'up-to-date':
      return 'Already up to date'
    case 'error':
      return 'Update failed'
    default:
      return 'Updating…'
  }
}

/* ==========================================================================
   Sub-component 1: In-Tab "Set Up This Computer" Daemon Installer Modal
   ========================================================================== */
interface SetupInstallerModalProps {
  open: boolean
  engine: AgnostrEngine
  isMobileViewport: boolean
  isTouchClient: boolean
  onClose: () => void
  onConnectHost: (hostPubkey: string) => void
  onPlaySound?: (cue: SoundCue) => void
}

const SetupInstallerModal: React.FC<SetupInstallerModalProps> = ({
  open,
  engine,
  isMobileViewport,
  isTouchClient,
  onClose,
  onConnectHost,
  onPlaySound,
}) => {
  const { aggregate } = engine
  const detectedOs = useMemo(() => detectClientOs(), [])
  const [selectedOs, setSelectedOs] = useState<InstallOs>(() => detectClientOs())
  const [deviceName, setDeviceName] = useState<string>(() =>
    defaultDeviceNameForOs(detectClientOs())
  )
  const [copiedId, setCopiedId] = useState<'oneliner' | 'source' | null>(null)
  const [showSourceBuild, setShowSourceBuild] = useState(false)
  const [nowMs, setNowMs] = useState<number>(() => Date.now())
  const startedPairingForOpenRef = useRef(false)
  const isThisComputer = selectedOs === detectedOs && !isMobileViewport

  useBackHandler(open, onClose)

  useEffect(() => {
    if (!open) {
      startedPairingForOpenRef.current = false
      return
    }
    if (!startedPairingForOpenRef.current) {
      startedPairingForOpenRef.current = true
      setNowMs(Date.now())
      if (!aggregate.pairingSession || aggregate.pairingSession.expiresAt <= Date.now()) {
        aggregate.startPairing(
          deviceName.trim() || defaultDeviceNameForOs(selectedOs),
          isThisComputer
        )
      }
    }
  }, [open, aggregate, deviceName, selectedOs, isThisComputer])

  useEffect(() => {
    if (!open) return
    const tick = window.setInterval(() => setNowMs(Date.now()), 1000)
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault()
        onClose()
      }
    }
    window.addEventListener('keydown', onKey)
    return () => {
      window.clearInterval(tick)
      window.removeEventListener('keydown', onKey)
    }
  }, [open, onClose])

  const effectivePairing = useMemo(() => {
    const base = aggregate.pairingSession
    if (!base) return null
    return {
      ...base,
      suggestedName: deviceName.trim() || defaultDeviceNameForOs(selectedOs),
    }
  }, [aggregate.pairingSession, deviceName, selectedOs])

  const commands = useMemo(() => {
    if (!effectivePairing) return null
    return aggregate.getInstallCommands(selectedOs, effectivePairing)
  }, [aggregate, effectivePairing, selectedOs])

  if (!open || typeof document === 'undefined') return null

  const matchedPk = effectivePairing?.matchedHostPubkey ?? null
  const matchedHost = matchedPk
    ? aggregate.hosts.find((h) => h.hostPubkey.toLowerCase() === matchedPk.toLowerCase()) ?? null
    : null
  const isExpired = Boolean(effectivePairing && effectivePairing.expiresAt <= nowMs && !matchedPk)

  const handleSelectOs = (os: InstallOs) => {
    onPlaySound?.('click')
    setSelectedOs(os)
    const trimmed = deviceName.trim()
    const nextName =
      !trimmed ||
      trimmed === 'My Mac' ||
      trimmed === 'My Linux PC' ||
      trimmed === 'My Windows PC'
        ? defaultDeviceNameForOs(os)
        : deviceName
    if (nextName !== deviceName) {
      setDeviceName(nextName)
    }
    const nextIsLocal = os === detectedOs && !isMobileViewport
    if (
      !matchedPk &&
      aggregate.pairingSession &&
      Boolean(aggregate.pairingSession.isThisComputer) !== nextIsLocal
    ) {
      aggregate.startPairing(nextName.trim() || defaultDeviceNameForOs(os), nextIsLocal)
    }
  }

  const handleCopy = async (kind: 'oneliner' | 'source', text: string) => {
    const ok = await copyTextSafe(text)
    if (ok) {
      onPlaySound?.('click')
      setCopiedId(kind)
      engine.pushToast('success', 'Install command copied')
      window.setTimeout(() => setCopiedId((cur) => (cur === kind ? null : cur)), 2000)
    } else {
      engine.pushToast('error', 'Clipboard copy failed')
    }
  }

  const handleShareCommand = async () => {
    if (!commands || typeof navigator === 'undefined' || !navigator.share) return
    try {
      await navigator.share({
        title: 'Aggregate Host Install Command',
        text: commands.oneLiner,
      })
    } catch {
      // User dismissed share sheet
    }
  }

  const handleDownloadScript = () => {
    if (!commands) return
    onPlaySound?.('click')
    downloadTextFile(commands.scriptFilename, commands.scriptContent)
    engine.pushToast('success', `Downloaded ${commands.scriptFilename}`)
  }

  const permissionsSteps = selectedOs === 'macos' ? (
    <>
      <li>In <strong>System Settings → Privacy &amp; Security</strong>, allow Aggregate Host in
        Screen &amp; System Audio Recording and Accessibility.</li>
      <li>If missing, add <code className="ag-inline-code">~/Applications/Aggregate Host.app</code>.</li>
      <li>Run <code className="ag-inline-code">aggregate-host restart-service</code>.</li>
    </>
  ) : selectedOs === 'linux' ? (
    <>
      <li>On Wayland, approve screen sharing when prompted.</li>
      <li>Check the service with <code className="ag-inline-code">systemctl --user status aggregate-host</code>.</li>
    </>
  ) : (
    <>
      <li>Aggregate Host starts at sign-in.</li>
      <li>If prompted, allow private networks in Windows Firewall.</li>
    </>
  )

  const modalEl = (
    <div
      className="ag-agg-modal-backdrop"
      role="presentation"
      data-no-swipe="true"
      onClick={onClose}
    >
      <div
        className="ag-agg-modal"
        role="dialog"
        aria-modal="true"
        aria-label="Set up a computer"
        onClick={(e) => e.stopPropagation()}
      >
        <header className="ag-agg-modal-head">
          <div className="ag-agg-modal-title-wrap">
            <span className="ag-agg-modal-icon" aria-hidden="true">
              <Monitor size={17} />
            </span>
            <div>
              <h2 className="ag-agg-modal-title">Set up a computer</h2>
            </div>
          </div>
          <button
            type="button"
            className="ag-agg-icon-btn"
            onClick={onClose}
            aria-label="Close setup modal"
          >
            <X size={16} />
          </button>
        </header>

        <div className="ag-agg-modal-body">
          {isTouchClient && (
            <div className="ag-agg-mobile-note" role="note">
              <Laptop size={15} aria-hidden="true" />
              <span>
                Run the installer on the computer you want to control.
              </span>
            </div>
          )}

          {/* Live Pairing Status Banner */}
          <div
            className={`ag-agg-pair-status${matchedPk ? ' is-paired' : ''}${
              isExpired ? ' is-expired' : ''
            }`}
            role="status"
            aria-live="polite"
          >
            <div className="ag-agg-pair-status-left">
              <span
                className={`ag-agg-status-dot${
                  matchedPk ? ' online' : isExpired ? ' offline' : ' listening'
                }`}
                aria-hidden="true"
              />
              <div className="ag-agg-pair-status-copy">
                {matchedPk ? (
                  <>
                    <strong>{matchedHost?.customLabel || matchedHost?.name || 'Computer'} paired</strong>
                    {matchedHost?.isLocalMachine && <span>Connect from another device.</span>}
                  </>
                ) : isExpired ? (
                  <>
                    <strong>Pairing token expired</strong>
                  </>
                ) : (
                  <>
                    <strong>Waiting for pairing</strong>
                    <span className="tabular">
                      Auto-approval expires in{' '}
                      {effectivePairing ? formatCountdown(effectivePairing.expiresAt, nowMs) : '15:00'}
                    </span>
                  </>
                )}
              </div>
            </div>

            {matchedPk ? (
              !matchedHost?.isLocalMachine ? (
                <button
                  type="button"
                  className="ag-agg-btn primary"
                  onClick={() => {
                    onPlaySound?.('click')
                    onClose()
                    onConnectHost(matchedPk)
                  }}
                >
                  <Play size={13} aria-hidden="true" />
                  <span>Connect</span>
                </button>
              ) : null
            ) : isExpired ? (
              <button
                type="button"
                className="ag-agg-btn primary"
                onClick={() => {
                  onPlaySound?.('click')
                  aggregate.startPairing(
                    deviceName.trim() || defaultDeviceNameForOs(selectedOs),
                    isThisComputer
                  )
                }}
              >
                <RefreshCw size={13} aria-hidden="true" />
                <span>New token</span>
              </button>
            ) : null}
          </div>

          {/* OS Selector + Device Name */}
          <div className="ag-agg-setup-row">
            <div className="ag-agg-os-tabs" role="tablist" aria-label="Target operating system">
              {(
                [
                  { id: 'macos', label: 'macOS' },
                  { id: 'linux', label: 'Linux' },
                  { id: 'windows', label: 'Windows' },
                ] as const
              ).map((item) => (
                <button
                  key={item.id}
                  type="button"
                  role="tab"
                  aria-selected={selectedOs === item.id}
                  className={`ag-agg-os-tab${selectedOs === item.id ? ' active' : ''}`}
                  onClick={() => handleSelectOs(item.id)}
                >
                  {item.label}
                </button>
              ))}
            </div>

            <label className="ag-agg-field">
              <span className="ag-agg-field-label">Computer name</span>
              <input
                type="text"
                className="ag-agg-input"
                value={deviceName}
                onChange={(e) => setDeviceName(e.target.value)}
                maxLength={48}
                placeholder={defaultDeviceNameForOs(selectedOs)}
              />
            </label>
          </div>

          {commands && (
            <>
              {selectedOs === 'windows' ? (
                <>
                  <section className="ag-agg-install-card">
                    <div className="ag-agg-install-head">
                      <div className="ag-agg-install-title-row">
                        <Download size={14} aria-hidden="true" />
                        <h3>Windows installer</h3>
                      </div>
                      <button
                        type="button"
                        className="ag-agg-btn primary sm"
                        onClick={handleDownloadScript}
                      >
                        <Download size={13} aria-hidden="true" />
                        <span>Download</span>
                      </button>
                    </div>
                  </section>

                  <section className="ag-agg-install-card">
                    <div className="ag-agg-install-head">
                      <div className="ag-agg-install-title-row">
                        <Terminal size={14} aria-hidden="true" />
                        <h3>PowerShell</h3>
                      </div>
                      <div className="ag-agg-install-btns">
                        <button
                          type="button"
                          className="ag-agg-btn sm"
                          onClick={() => void handleCopy('oneliner', commands.oneLiner)}
                        >
                          {copiedId === 'oneliner' ? <Check size={13} /> : <Copy size={13} />}
                          <span>{copiedId === 'oneliner' ? 'Copied' : 'Copy command'}</span>
                        </button>
                        {typeof navigator !== 'undefined' &&
                          typeof navigator.share === 'function' && (
                            <button
                              type="button"
                              className="ag-agg-btn sm"
                              onClick={() => void handleShareCommand()}
                              aria-label="Share PowerShell install command"
                            >
                              <Share2 size={13} />
                              <span>Share</span>
                            </button>
                          )}
                      </div>
                    </div>
                    <pre className="ag-agg-code mono">
                      <code>{commands.oneLiner}</code>
                    </pre>
                  </section>
                </>
              ) : (
                <>
                  <section className="ag-agg-install-card">
                    <div className="ag-agg-install-head">
                      <div className="ag-agg-install-title-row">
                        <Terminal size={14} aria-hidden="true" />
                        <h3>Terminal</h3>
                      </div>
                      <div className="ag-agg-install-btns">
                        <button
                          type="button"
                          className="ag-agg-btn primary sm"
                          onClick={() => void handleCopy('oneliner', commands.oneLiner)}
                        >
                          {copiedId === 'oneliner' ? <Check size={13} /> : <Copy size={13} />}
                          <span>{copiedId === 'oneliner' ? 'Copied' : 'Copy command'}</span>
                        </button>
                        {typeof navigator !== 'undefined' &&
                          typeof navigator.share === 'function' && (
                            <button
                              type="button"
                              className="ag-agg-btn sm"
                              onClick={() => void handleShareCommand()}
                              aria-label="Share install command"
                            >
                              <Share2 size={13} />
                              <span>Share</span>
                            </button>
                          )}
                      </div>
                    </div>
                    <pre className="ag-agg-code mono">
                      <code>{commands.oneLiner}</code>
                    </pre>
                  </section>

                  <section className="ag-agg-install-card">
                    <div className="ag-agg-install-head">
                      <div className="ag-agg-install-title-row">
                        <Download size={14} aria-hidden="true" />
                        <h3>Installer</h3>
                      </div>
                      <button
                        type="button"
                        className="ag-agg-btn sm"
                        onClick={handleDownloadScript}
                      >
                        <Download size={13} aria-hidden="true" />
                        <span>Download</span>
                      </button>
                    </div>
                  </section>
                </>
              )}

              <section className="ag-agg-install-card is-collapsible">
                <button
                  type="button"
                  className="ag-agg-collapse-trigger"
                  aria-expanded={showSourceBuild}
                  onClick={() => {
                    onPlaySound?.('click')
                    setShowSourceBuild((v) => !v)
                  }}
                >
                  <span className="ag-agg-install-title-row">
                    <Terminal size={14} aria-hidden="true" />
                    <span>Build from source</span>
                  </span>
                  {showSourceBuild ? <ChevronUp size={15} /> : <ChevronDown size={15} />}
                </button>
                {showSourceBuild && (
                  <div className="ag-agg-collapse-body">
                    <pre className="ag-agg-code mono">
                      <code>{commands.sourceBuildCmd}</code>
                    </pre>
                    <button
                      type="button"
                      className="ag-agg-btn sm"
                      onClick={() => void handleCopy('source', commands.sourceBuildCmd)}
                    >
                      {copiedId === 'source' ? <Check size={13} /> : <Copy size={13} />}
                      <span>{copiedId === 'source' ? 'Copied' : 'Copy command'}</span>
                    </button>
                  </div>
                )}
              </section>

              {/* OS Permissions Guide */}
              <section className="ag-agg-perms-box" aria-label="Operating system permissions">
                <div className="ag-agg-perms-head">
                  <ShieldCheck size={14} aria-hidden="true" />
                  <span>{formatOsLabel(selectedOs)} Permissions</span>
                </div>
                <ol className="ag-agg-perms-list">
                  {permissionsSteps}
                </ol>
              </section>
            </>
          )}
        </div>
      </div>
    </div>
  )

  return createPortal(modalEl, document.body)
}

/* ==========================================================================
   Sub-component 2: Full-Stage P2P Remote Desktop Viewer (Desktop + Touchscreen)
   ========================================================================== */
interface RemoteDesktopViewerProps {
  engine: AgnostrEngine
  isMobileViewport: boolean
  isTouchClient: boolean
  onPlaySound?: (cue: SoundCue) => void
}

const RemoteDesktopViewer: React.FC<RemoteDesktopViewerProps> = ({
  engine,
  isMobileViewport,
  isTouchClient,
  onPlaySound,
}) => {
  const { aggregate } = engine
  const session = aggregate.activeSession!
  const viewerRootRef = useRef<HTMLDivElement | null>(null)
  const stageRef = useRef<HTMLDivElement | null>(null)
  const mediaSurfaceRef = useRef<HTMLDivElement | null>(null)
  const mediaFrameRef = useRef<HTMLDivElement | null>(null)
  const videoRef = useRef<HTMLVideoElement | null>(null)
  const textBoxInputRef = useRef<HTMLInputElement | null>(null)

  const isTouchPrimary = isTouchClient || isMobileViewport
  const isGuestViewOnly = Boolean(session.viewOnly)
  const isLocalViewOnly = Boolean(session.localViewOnly)
  const isViewOnly = isGuestViewOnly || isLocalViewOnly
  const isAndroidHost = session.hostOs === 'android'
  const touchMode: AggregateTouchMode = isTouchPrimary
    ? aggregate.settings.mobileTouchMode
    : aggregate.settings.desktopTouchMode
  const fitMode: AggregateScaleMode = aggregate.settings.scaleMode
  const touchBarCollapsed = aggregate.settings.touchBarCollapsed

  const [isFullscreen, setIsFullscreen] = useState(false)
  const [textBoxOpen, setTextBoxOpen] = useState(false)
  const [textBoxDraft, setTextBoxDraft] = useState('')
  const [permWarnDismissed, setPermWarnDismissed] = useState(false)
  const [dragLock, setDragLock] = useState(false)
  const [scrollMode, setScrollMode] = useState(false)
  const [modifiers, setModifiers] = useState<ModifierLatchState>({
    ctrl: false,
    alt: false,
    meta: false,
    shift: false,
  })
  const [openMenu, setOpenMenu] = useState<
    null | 'stats' | 'displays' | 'combos' | 'clipboard' | 'overflow'
  >(null)
  const [clipboardDraft, setClipboardDraft] = useState('')
  const [zoomState, setZoomState] = useState<{ scale: number; panX: number; panY: number }>({
    scale: 1,
    panX: 0,
    panY: 0,
  })
  const [cursorNorm, setCursorNorm] = useState<{ x: number; y: number }>({ x: 0.5, y: 0.5 })
  const [cursorPulse, setCursorPulse] = useState(false)
  const [videoDims, setVideoDims] = useState<{ width: number; height: number } | null>(null)
  const [stageSize, setStageSize] = useState<{ width: number; height: number }>({
    width: 0,
    height: 0,
  })

  const activeDisplay =
    session.displays[session.activeDisplayIndex] ?? session.displays[0] ?? null
  const intrinsicW =
    videoDims?.width ??
    session.fallbackFrameSize?.width ??
    activeDisplay?.width ??
    1920
  const intrinsicH =
    videoDims?.height ??
    session.fallbackFrameSize?.height ??
    activeDisplay?.height ??
    1080

  const frameDims = useMemo(() => {
    const stageW = stageSize.width
    const stageH = stageSize.height
    if (fitMode === 'actual') {
      return {
        width: Math.max(1, intrinsicW),
        height: Math.max(1, intrinsicH),
      }
    }
    if (stageW <= 0 || stageH <= 0 || intrinsicW <= 0 || intrinsicH <= 0) {
      return { width: 0, height: 0 }
    }
    const boxAspect = stageW / stageH
    const mediaAspect = intrinsicW / intrinsicH
    if (boxAspect > mediaAspect) {
      return { width: stageH * mediaAspect, height: stageH }
    }
    return { width: stageW, height: stageW / mediaAspect }
  }, [fitMode, intrinsicH, intrinsicW, stageSize.height, stageSize.width])

  const cursorRef = useRef<{ x: number; y: number }>({ x: 0.5, y: 0.5 })
  const zoomRef = useRef(zoomState)
  const stageSizeRef = useRef(stageSize)
  const frameDimsRef = useRef(frameDims)
  const dragLockRef = useRef(dragLock)
  const touchModeRef = useRef(touchMode)
  const modifiersRef = useRef(modifiers)
  const heldHardwareKeysRef = useRef<Map<string, HeldHardwareKey>>(new Map())
  const lastMoveSentAtRef = useRef(0)
  const pendingMoveRef = useRef<{ x: number; y: number } | null>(null)
  const moveRafRef = useRef<number | null>(null)
  const pulseTimerRef = useRef<number | null>(null)
  const mouseEdgeClientRef = useRef<{ x: number; y: number } | null>(null)
  const mouseEdgePanRafRef = useRef<number | null>(null)
  const mouseEdgeLastTsRef = useRef<number>(0)

  // Active touch gesture tracking
  const activeTouchesRef = useRef<Map<number, { x: number; y: number }>>(new Map())
  const gestureRef = useRef<{
    kind: 'none' | 'one' | 'two'
    motion: 'pending' | 'pinch' | 'scroll'
    startX: number
    startY: number
    lastX: number
    lastY: number
    totalMove: number
    startedAt: number
    longPressTriggered: boolean
    longPressDragActive: boolean
    longPressTimer: number | null
    pinchStartDist: number
    pinchStartScale: number
    scrollX: number
    scrollY: number
    wheelSent: boolean
  }>({
    kind: 'none',
    motion: 'pending',
    startX: 0,
    startY: 0,
    lastX: 0,
    lastY: 0,
    totalMove: 0,
    startedAt: 0,
    longPressTriggered: false,
    longPressDragActive: false,
    longPressTimer: null,
    pinchStartDist: 0,
    pinchStartScale: 1,
    scrollX: 0,
    scrollY: 0,
    wheelSent: false,
  })

  useEffect(() => {
    zoomRef.current = zoomState
  }, [zoomState])

  useEffect(() => {
    stageSizeRef.current = stageSize
  }, [stageSize])

  useEffect(() => {
    frameDimsRef.current = frameDims
  }, [frameDims])

  useEffect(() => {
    dragLockRef.current = dragLock
  }, [dragLock])

  useEffect(() => {
    touchModeRef.current = touchMode
  }, [touchMode])

  useEffect(() => {
    modifiersRef.current = modifiers
  }, [modifiers])

  // Track live stage dimensions for exact 1:1 aspect-fitted media frame & edge-pan bounds
  useEffect(() => {
    const el = stageRef.current
    if (!el) return
    const update = () => {
      const w = el.clientWidth
      const h = el.clientHeight
      setStageSize((prev) => (prev.width === w && prev.height === h ? prev : { width: w, height: h }))
    }
    update()
    if (typeof ResizeObserver !== 'undefined') {
      const ro = new ResizeObserver(update)
      ro.observe(el)
      return () => ro.disconnect()
    }
    window.addEventListener('resize', update)
    return () => window.removeEventListener('resize', update)
  }, [])

  // Intercept hardware/browser back to disconnect viewer before leaving Aggregate
  useBackHandler(true, () => {
    aggregate.disconnectSession('user-back')
  })

  const syncVideoDimsFromElement = useCallback((v: HTMLVideoElement) => {
    if (v.videoWidth > 0 && v.videoHeight > 0) {
      setVideoDims((prev) =>
        prev && prev.width === v.videoWidth && prev.height === v.videoHeight
          ? prev
          : { width: v.videoWidth, height: v.videoHeight }
      )
    }
  }, [])

  // Attach remote MediaStream to <video>, recover play() on track unmute, and run a bounded decode watchdog
  useEffect(() => {
    const vid = videoRef.current
    if (!vid) return
    const stream = session.remoteStream
    if (!stream) {
      if (vid.srcObject) {
        vid.srcObject = null
      }
      return
    }

    if (vid.srcObject !== stream) {
      vid.srcObject = stream
    }
    vid.play().catch(() => {})
    syncVideoDimsFromElement(vid)

    const tracks = stream.getVideoTracks()
    const onTrackUnmute = () => {
      vid.play().catch(() => {})
      syncVideoDimsFromElement(vid)
    }
    for (const track of tracks) {
      track.addEventListener('unmute', onTrackUnmute)
    }

    let checks = 0
    const watchdog = window.setInterval(() => {
      checks += 1
      syncVideoDimsFromElement(vid)
      if (vid.paused || vid.readyState < 2 || vid.videoWidth === 0) {
        vid.play().catch(() => {})
      }
      if ((!vid.paused && vid.videoWidth > 0) || checks >= 8) {
        window.clearInterval(watchdog)
      }
    }, 800)

    return () => {
      window.clearInterval(watchdog)
      for (const track of tracks) {
        track.removeEventListener('unmute', onTrackUnmute)
      }
    }
  }, [session.remoteStream, syncVideoDimsFromElement])

  // Track Fullscreen API state cleanly & unlock Keyboard Lock API when exiting fullscreen
  useEffect(() => {
    const onFsChange = () => {
      const fs = Boolean(document.fullscreenElement)
      setIsFullscreen(fs)
      if (!fs && typeof navigator !== 'undefined') {
        try {
          ;(navigator as NavigatorWithKeyboardLock).keyboard?.unlock?.()
        } catch {
          // Ignore unlock error
        }
      }
    }
    document.addEventListener('fullscreenchange', onFsChange)
    return () => {
      document.removeEventListener('fullscreenchange', onFsChange)
      if (typeof navigator !== 'undefined') {
        try {
          ;(navigator as NavigatorWithKeyboardLock).keyboard?.unlock?.()
        } catch {
          // Ignore unlock error
        }
      }
    }
  }, [])

  // Cleanup timers on unmount
  useEffect(() => {
    const gRef = gestureRef
    return () => {
      if (moveRafRef.current !== null) window.cancelAnimationFrame(moveRafRef.current)
      if (pulseTimerRef.current !== null) window.clearTimeout(pulseTimerRef.current)
      if (mouseEdgePanRafRef.current !== null) {
        window.cancelAnimationFrame(mouseEdgePanRafRef.current)
        mouseEdgePanRafRef.current = null
      }
      if (gRef.current.longPressTimer !== null) {
        window.clearTimeout(gRef.current.longPressTimer)
      }
    }
  }, [])

  // Dismiss popovers on outside click
  useEffect(() => {
    if (!openMenu) return
    const onDown = (e: PointerEvent) => {
      const target = e.target as HTMLElement | null
      if (target?.closest('.ag-agg-popover-anchor')) return
      setOpenMenu(null)
    }
    window.addEventListener('pointerdown', onDown)
    return () => window.removeEventListener('pointerdown', onDown)
  }, [openMenu])

  const triggerCursorPulse = useCallback(() => {
    setCursorPulse(true)
    if (pulseTimerRef.current !== null) window.clearTimeout(pulseTimerRef.current)
    pulseTimerRef.current = window.setTimeout(() => {
      setCursorPulse(false)
      pulseTimerRef.current = null
    }, 240)
  }, [])

  const schedulePointerMove = useCallback(
    (xNorm: number, yNorm: number) => {
      if (isViewOnly) return
      const nx = clamp(xNorm, 0, 1)
      const ny = clamp(yNorm, 0, 1)
      cursorRef.current = { x: nx, y: ny }
      setCursorNorm({ x: nx, y: ny })
      pendingMoveRef.current = { x: nx, y: ny }
      const now = performance.now()
      if (now - lastMoveSentAtRef.current >= 14) {
        lastMoveSentAtRef.current = now
        aggregate.sendPointerMove(nx, ny)
        pendingMoveRef.current = null
        return
      }
      if (moveRafRef.current === null) {
        moveRafRef.current = window.requestAnimationFrame(() => {
          moveRafRef.current = null
          const pt = pendingMoveRef.current
          if (pt) {
            lastMoveSentAtRef.current = performance.now()
            aggregate.sendPointerMove(pt.x, pt.y)
            pendingMoveRef.current = null
          }
        })
      }
    },
    [aggregate, isViewOnly]
  )

  const clearLatchedModifiers = useCallback(() => {
    const cur = modifiersRef.current
    const activeMods = MOD_ORDER.filter((mod) => cur[mod])
    if (activeMods.length === 0) return
    const cleared: ModifierLatchState = { ctrl: false, alt: false, meta: false, shift: false }
    modifiersRef.current = cleared
    setModifiers(cleared)
    const remaining: ModifierLatchState = { ...cur }
    for (let i = activeMods.length - 1; i >= 0; i--) {
      const mod = activeMods[i]
      remaining[mod] = false
      aggregate.sendKey('up', {
        code: MOD_CODE[mod],
        key: MOD_KEY[mod],
        ctrl: remaining.ctrl,
        alt: remaining.alt,
        meta: remaining.meta,
        shift: remaining.shift,
      })
    }
  }, [aggregate])

  const releaseAllHeldHardwareKeys = useCallback(() => {
    const held = heldHardwareKeysRef.current
    if (held.size === 0) return
    const entries = Array.from(held.values())
    held.clear()
    const nonMods: HeldHardwareKey[] = []
    const mods: HeldHardwareKey[] = []
    for (const entry of entries) {
      if (PURE_MODIFIER_KEYS.has(entry.key)) mods.push(entry)
      else nonMods.push(entry)
    }
    for (const entry of [...nonMods, ...mods]) {
      aggregate.sendKey('up', {
        code: entry.code,
        key: entry.key,
        shift: false,
        ctrl: false,
        alt: false,
        meta: false,
      })
    }
  }, [aggregate])

  // Capture-phase window hardware keyboard forwarding when connected (non-view-only)
  useEffect(() => {
    if (session.phase !== 'connected' || isViewOnly) {
      releaseAllHeldHardwareKeys()
      clearLatchedModifiers()
      return
    }

    const onKeyDown = (e: KeyboardEvent) => {
      if (
        isEditableElement(document.activeElement) ||
        isEditableElement(e.target instanceof Element ? e.target : null)
      ) {
        return
      }
      const { key, code } = normalizeDomKey(e.key, e.code)
      e.preventDefault()
      e.stopPropagation()
      e.stopImmediatePropagation()

      // Ignore OS key-repeat on pure modifier keys so holding Ctrl/Shift/Cmd sends one crisp down
      if (e.repeat && PURE_MODIFIER_KEYS.has(key)) return

      heldHardwareKeysRef.current.set(code, { code, key })
      const m = modifiersRef.current
      aggregate.sendKey('down', {
        code,
        key,
        shift: e.shiftKey || m.shift || key === 'Shift',
        ctrl: e.ctrlKey || m.ctrl || key === 'Control',
        alt: e.altKey || m.alt || key === 'Alt' || key === 'AltGraph',
        meta: e.metaKey || m.meta || key === 'Meta',
      })
    }

    const onKeyUp = (e: KeyboardEvent) => {
      const { key, code } = normalizeDomKey(e.key, e.code)
      const wasHeld = heldHardwareKeysRef.current.has(code)
      if (
        !wasHeld &&
        (isEditableElement(document.activeElement) ||
          isEditableElement(e.target instanceof Element ? e.target : null))
      ) {
        return
      }
      e.preventDefault()
      e.stopPropagation()
      e.stopImmediatePropagation()

      heldHardwareKeysRef.current.delete(code)
      const m = modifiersRef.current
      aggregate.sendKey('up', {
        code,
        key,
        shift: e.shiftKey || m.shift,
        ctrl: e.ctrlKey || m.ctrl,
        alt: e.altKey || m.alt,
        meta: e.metaKey || m.meta,
      })
    }

    const onBlur = () => {
      releaseAllHeldHardwareKeys()
    }

    const onVisibilityChange = () => {
      if (document.visibilityState === 'hidden') {
        releaseAllHeldHardwareKeys()
      }
    }

    window.addEventListener('keydown', onKeyDown, { capture: true })
    window.addEventListener('keyup', onKeyUp, { capture: true })
    window.addEventListener('blur', onBlur)
    document.addEventListener('visibilitychange', onVisibilityChange)

    return () => {
      window.removeEventListener('keydown', onKeyDown, { capture: true })
      window.removeEventListener('keyup', onKeyUp, { capture: true })
      window.removeEventListener('blur', onBlur)
      document.removeEventListener('visibilitychange', onVisibilityChange)
      releaseAllHeldHardwareKeys()
      clearLatchedModifiers()
    }
  }, [aggregate, clearLatchedModifiers, isViewOnly, releaseAllHeldHardwareKeys, session.phase])

  const toggleDragLock = useCallback(() => {
    onPlaySound?.('click')
    setScrollMode(false)
    setDragLock((prev) => {
      const next = !prev
      const { x, y } = cursorRef.current
      aggregate.sendPointerButton(next ? 'down' : 'up', 0, x, y)
      if (!next) {
        clearLatchedModifiers()
      }
      return next
    })
  }, [aggregate, clearLatchedModifiers, onPlaySound])

  // Exact rendered remote media rectangle in viewport coordinates (accounts for zoom, pan, and aspect framing)
  const getMediaRect = useCallback((): {
    left: number
    top: number
    width: number
    height: number
  } | null => {
    const frame = mediaFrameRef.current
    if (frame) {
      const r = frame.getBoundingClientRect()
      if (r.width > 0 && r.height > 0) {
        return { left: r.left, top: r.top, width: r.width, height: r.height }
      }
    }
    const surface = mediaSurfaceRef.current
    if (!surface) return null
    const rect = surface.getBoundingClientRect()
    if (rect.width <= 0 || rect.height <= 0) return null
    if (intrinsicW <= 0 || intrinsicH <= 0) {
      return { left: rect.left, top: rect.top, width: rect.width, height: rect.height }
    }
    const boxAspect = rect.width / rect.height
    const mediaAspect = intrinsicW / intrinsicH
    if (boxAspect > mediaAspect) {
      const renderedW = rect.height * mediaAspect
      const padX = (rect.width - renderedW) / 2
      return { left: rect.left + padX, top: rect.top, width: renderedW, height: rect.height }
    }
    const renderedH = rect.width / mediaAspect
    const padY = (rect.height - renderedH) / 2
    return { left: rect.left, top: rect.top + padY, width: rect.width, height: renderedH }
  }, [intrinsicH, intrinsicW])

  const clientPointToNormalized = useCallback(
    (clientX: number, clientY: number): { x: number; y: number } | null => {
      const rect = getMediaRect()
      if (!rect || rect.width <= 0 || rect.height <= 0) return null
      return {
        x: clamp((clientX - rect.left) / rect.width, 0, 1),
        y: clamp((clientY - rect.top) / rect.height, 0, 1),
      }
    },
    [getMediaRect]
  )

  const clampPan = useCallback((scale: number, panX: number, panY: number) => {
    if (scale <= 1.001) return { scale: 1, panX: 0, panY: 0 }
    const stageW = stageSizeRef.current.width || stageRef.current?.clientWidth || 360
    const stageH = stageSizeRef.current.height || stageRef.current?.clientHeight || 600
    const frameW = frameDimsRef.current.width > 0 ? frameDimsRef.current.width : stageW
    const frameH = frameDimsRef.current.height > 0 ? frameDimsRef.current.height : stageH
    const maxX = Math.max(0, (frameW * scale - stageW) / 2)
    const maxY = Math.max(0, (frameH * scale - stageH) / 2)
    return {
      scale,
      panX: clamp(panX, -maxX, maxX),
      panY: clamp(panY, -maxY, maxY),
    }
  }, [])

  // Keep pan clamped if stage or media aspect dimensions change while zoomed in
  useEffect(() => {
    if (zoomRef.current.scale <= 1.001) return
    const next = clampPan(zoomRef.current.scale, zoomRef.current.panX, zoomRef.current.panY)
    if (next.panX !== zoomRef.current.panX || next.panY !== zoomRef.current.panY) {
      zoomRef.current = next
      setZoomState(next)
    }
  }, [clampPan, frameDims.height, frameDims.width, stageSize.height, stageSize.width])

  const stopMouseEdgePan = useCallback(() => {
    mouseEdgeClientRef.current = null
    if (mouseEdgePanRafRef.current !== null) {
      window.cancelAnimationFrame(mouseEdgePanRafRef.current)
      mouseEdgePanRafRef.current = null
    }
  }, [])

  const startMouseEdgePan = useCallback(() => {
    if (mouseEdgePanRafRef.current !== null) return
    mouseEdgeLastTsRef.current = performance.now()
    const tick = (now: number) => {
      mouseEdgePanRafRef.current = null
      const mouse = mouseEdgeClientRef.current
      const stageEl = stageRef.current
      const cur = zoomRef.current
      if (!mouse || !stageEl || cur.scale <= 1.02) {
        mouseEdgeClientRef.current = null
        return
      }
      const sr = stageEl.getBoundingClientRect()
      if (sr.width <= 0 || sr.height <= 0) return

      const distLeft = mouse.x - sr.left
      const distRight = sr.right - mouse.x
      const distTop = mouse.y - sr.top
      const distBottom = sr.bottom - mouse.y

      let vx = 0
      let vy = 0
      if (distLeft < EDGE_PAN_BAND_PX) {
        vx += ((EDGE_PAN_BAND_PX - Math.max(0, distLeft)) / EDGE_PAN_BAND_PX) * MOUSE_EDGE_PAN_MAX_SPEED_PX
      } else if (distRight < EDGE_PAN_BAND_PX) {
        vx -= ((EDGE_PAN_BAND_PX - Math.max(0, distRight)) / EDGE_PAN_BAND_PX) * MOUSE_EDGE_PAN_MAX_SPEED_PX
      }
      if (distTop < EDGE_PAN_BAND_PX) {
        vy += ((EDGE_PAN_BAND_PX - Math.max(0, distTop)) / EDGE_PAN_BAND_PX) * MOUSE_EDGE_PAN_MAX_SPEED_PX
      } else if (distBottom < EDGE_PAN_BAND_PX) {
        vy -= ((EDGE_PAN_BAND_PX - Math.max(0, distBottom)) / EDGE_PAN_BAND_PX) * MOUSE_EDGE_PAN_MAX_SPEED_PX
      }

      if (vx === 0 && vy === 0) {
        mouseEdgeClientRef.current = null
        return
      }

      const dt = Math.min(0.05, Math.max(0.008, (now - mouseEdgeLastTsRef.current) / 1000))
      mouseEdgeLastTsRef.current = now

      const clamped = clampPan(cur.scale, cur.panX + vx * dt, cur.panY + vy * dt)
      if (clamped.panX !== cur.panX || clamped.panY !== cur.panY) {
        zoomRef.current = clamped
        setZoomState(clamped)
        const frameW = frameDimsRef.current.width > 0 ? frameDimsRef.current.width : sr.width
        const frameH = frameDimsRef.current.height > 0 ? frameDimsRef.current.height : sr.height
        const scaledW = frameW * clamped.scale
        const scaledH = frameH * clamped.scale
        const mediaLeft = sr.left + sr.width / 2 - scaledW / 2 + clamped.panX
        const mediaTop = sr.top + sr.height / 2 - scaledH / 2 + clamped.panY
        if (scaledW > 0 && scaledH > 0) {
          schedulePointerMove(
            clamp((mouse.x - mediaLeft) / scaledW, 0, 1),
            clamp((mouse.y - mediaTop) / scaledH, 0, 1)
          )
        }
      }

      mouseEdgePanRafRef.current = window.requestAnimationFrame(tick)
    }
    mouseEdgePanRafRef.current = window.requestAnimationFrame(tick)
  }, [clampPan, schedulePointerMove])

  useEffect(() => {
    if (session.phase !== 'connected' || zoomState.scale <= 1.02) {
      stopMouseEdgePan()
    }
  }, [session.phase, stopMouseEdgePan, zoomState.scale])

  const resetZoom = useCallback(() => {
    onPlaySound?.('click')
    stopMouseEdgePan()
    const reset = { scale: 1, panX: 0, panY: 0 }
    zoomRef.current = reset
    setZoomState(reset)
  }, [onPlaySound, stopMouseEdgePan])

  const clearLongPressTimer = () => {
    if (gestureRef.current.longPressTimer !== null) {
      window.clearTimeout(gestureRef.current.longPressTimer)
      gestureRef.current.longPressTimer = null
    }
  }

  const scrollFromTouch = () => {
    const g = gestureRef.current
    // The host rounds each 40 wheel units to one step. Keep movement below a step for the next event.
    const pixelsPerStep = 20
    const stepsX = Math.trunc((g.scrollX - g.lastX) / pixelsPerStep)
    const stepsY = Math.trunc((g.scrollY - g.lastY) / pixelsPerStep)
    if (!stepsX && !stepsY) return
    g.scrollX -= stepsX * pixelsPerStep
    g.scrollY -= stepsY * pixelsPerStep
    let anchor
    if (!g.wheelSent) {
      anchor = touchModeRef.current === 'direct'
        ? clientPointToNormalized(g.startX, g.startY) ?? undefined
        : cursorRef.current
    }
    aggregate.sendWheel(stepsX * 40, stepsY * 40, anchor)
    g.wheelSent = true
  }

  // Pointer handlers (Desktop Mouse + Full Multi-Touch Trackpad / Direct / Pinch-Zoom)
  const handleStagePointerDown = (e: React.PointerEvent<HTMLDivElement>) => {
    if (session.phase !== 'connected') return
    if (e.pointerType === 'mouse') {
      if (isViewOnly) return
      stageRef.current?.focus({ preventScroll: true })
      const pt = clientPointToNormalized(e.clientX, e.clientY)
      if (!pt) return
      const btn: 0 | 1 | 2 = e.button === 2 ? 2 : e.button === 1 ? 1 : 0
      schedulePointerMove(pt.x, pt.y)
      aggregate.sendPointerButton('down', btn, pt.x, pt.y)
      return
    }

    // Touch / Pen gesture handling (pinch-zoom & local pan still allowed in View-Only mode)
    e.preventDefault()
    try {
      e.currentTarget.setPointerCapture(e.pointerId)
    } catch {
      // ignore
    }
    activeTouchesRef.current.set(e.pointerId, { x: e.clientX, y: e.clientY })
    const touches = Array.from(activeTouchesRef.current.values())
    const g = gestureRef.current
    g.wheelSent = false
    g.motion = 'pending'

    if (touches.length === 1) {
      clearLongPressTimer()
      g.kind = 'one'
      g.scrollX = g.lastX = g.startX = e.clientX
      g.scrollY = g.lastY = g.startY = e.clientY
      g.totalMove = 0
      g.startedAt = Date.now()
      g.longPressTriggered = false
      g.longPressDragActive = false

      if (!isViewOnly && scrollMode && touchMode === 'trackpad' && !touchBarCollapsed && !dragLock) {
        g.motion = 'scroll'
      } else if (!isViewOnly) {
        const startClientX = e.clientX
        const startClientY = e.clientY
        g.longPressTimer = window.setTimeout(() => {
          if (g.kind !== 'one' || g.motion !== 'pending' || g.totalMove >= 10) return
          g.longPressTriggered = true
          if (touchModeRef.current === 'direct') {
            // Direct mode long-press => Right Click at exact touch location
            const pt = clientPointToNormalized(startClientX, startClientY)
            if (pt) {
              schedulePointerMove(pt.x, pt.y)
              aggregate.sendPointerButton('down', 2, pt.x, pt.y)
              aggregate.sendPointerButton('up', 2, pt.x, pt.y)
              triggerCursorPulse()
            }
          } else {
            // Trackpad mode long-press => Click & Hold Drag until lift
            g.longPressDragActive = true
            const { x, y } = cursorRef.current
            aggregate.sendPointerButton('down', 0, x, y)
            triggerCursorPulse()
          }
        }, 390)
      }
    } else {
      clearLongPressTimer()
      if (g.longPressDragActive && !isViewOnly) {
        const { x, y } = cursorRef.current
        aggregate.sendPointerButton('up', 0, x, y)
        g.longPressDragActive = false
      }
      if (touches.length > 2) {
        g.kind = 'none'
        return
      }
      const [t0, t1] = touches
      const dist = Math.hypot(t1.x - t0.x, t1.y - t0.y)
      const midX = (t0.x + t1.x) / 2
      const midY = (t0.y + t1.y) / 2
      g.kind = 'two'
      g.startedAt = Date.now()
      g.totalMove = 0
      g.pinchStartDist = Math.max(10, dist)
      g.pinchStartScale = zoomRef.current.scale
      g.scrollX = g.lastX = g.startX = midX
      g.scrollY = g.lastY = g.startY = midY
    }
  }

  const handleStagePointerMove = (e: React.PointerEvent<HTMLDivElement>) => {
    if (session.phase !== 'connected') return
    if (e.pointerType === 'mouse') {
      if (!isViewOnly) {
        const pt = clientPointToNormalized(e.clientX, e.clientY)
        if (pt) schedulePointerMove(pt.x, pt.y)
      }

      if (zoomRef.current.scale > 1.02 && stageRef.current) {
        const sr = stageRef.current.getBoundingClientRect()
        const inEdgeBand =
          e.clientX - sr.left < EDGE_PAN_BAND_PX ||
          sr.right - e.clientX < EDGE_PAN_BAND_PX ||
          e.clientY - sr.top < EDGE_PAN_BAND_PX ||
          sr.bottom - e.clientY < EDGE_PAN_BAND_PX
        if (inEdgeBand) {
          mouseEdgeClientRef.current = { x: e.clientX, y: e.clientY }
          startMouseEdgePan()
        } else {
          stopMouseEdgePan()
        }
      } else {
        stopMouseEdgePan()
      }
      return
    }

    if (!activeTouchesRef.current.has(e.pointerId)) return
    e.preventDefault()
    activeTouchesRef.current.set(e.pointerId, { x: e.clientX, y: e.clientY })
    const touches = Array.from(activeTouchesRef.current.values())
    const g = gestureRef.current

    if (touches.length === 1 && g.kind === 'one') {
      const dx = e.clientX - g.lastX
      const dy = e.clientY - g.lastY
      g.lastX = e.clientX
      g.lastY = e.clientY
      g.totalMove += Math.hypot(dx, dy)
      if (g.totalMove >= 10) clearLongPressTimer()

      if (isViewOnly) {
        if (zoomRef.current.scale > 1.02) {
          const next = clampPan(
            zoomRef.current.scale,
            zoomRef.current.panX + dx,
            zoomRef.current.panY + dy
          )
          zoomRef.current = next
          setZoomState(next)
        }
      } else if (g.motion === 'scroll' || (
        touchModeRef.current === 'direct' && e.pointerType === 'touch' &&
        zoomRef.current.scale <= 1.02 && !dragLockRef.current && !g.longPressTriggered && g.totalMove >= 10
      )) {
        g.motion = 'scroll'
        if (!isAndroidHost) scrollFromTouch()
      } else if (touchModeRef.current === 'trackpad') {
        const stageW = stageSizeRef.current.width || stageRef.current?.clientWidth || 360
        const stageH = stageSizeRef.current.height || stageRef.current?.clientHeight || 600
        const frameW = frameDimsRef.current.width > 0 ? frameDimsRef.current.width : stageW
        const frameH = frameDimsRef.current.height > 0 ? frameDimsRef.current.height : stageH
        const curZoom = zoomRef.current
        const baseW = Math.max(220, frameW) * curZoom.scale
        const baseH = Math.max(160, frameH) * curZoom.scale
        const sensitivity = 1.25
        const nextX = clamp(cursorRef.current.x + (dx / baseW) * sensitivity, 0, 1)
        const nextY = clamp(cursorRef.current.y + (dy / baseH) * sensitivity, 0, 1)
        schedulePointerMove(nextX, nextY)

        if (curZoom.scale > 1.02) {
          const relX = (nextX - 0.5) * frameW * curZoom.scale + curZoom.panX
          const relY = (nextY - 0.5) * frameH * curZoom.scale + curZoom.panY
          const halfVisX = Math.max(20, stageW / 2 - Math.min(EDGE_PAN_BAND_PX, stageW * 0.14))
          const halfVisY = Math.max(20, stageH / 2 - Math.min(EDGE_PAN_BAND_PX, stageH * 0.14))
          let nextPanX = curZoom.panX
          let nextPanY = curZoom.panY
          if (relX > halfVisX) nextPanX -= relX - halfVisX
          else if (relX < -halfVisX) nextPanX -= relX + halfVisX
          if (relY > halfVisY) nextPanY -= relY - halfVisY
          else if (relY < -halfVisY) nextPanY -= relY + halfVisY
          if (nextPanX !== curZoom.panX || nextPanY !== curZoom.panY) {
            const clamped = clampPan(curZoom.scale, nextPanX, nextPanY)
            if (clamped.panX !== curZoom.panX || clamped.panY !== curZoom.panY) {
              zoomRef.current = clamped
              setZoomState(clamped)
            }
          }
        }
      } else if (dragLockRef.current) {
        const pt = clientPointToNormalized(e.clientX, e.clientY)
        if (pt) schedulePointerMove(pt.x, pt.y)
      } else if (zoomRef.current.scale > 1.02) {
        const next = clampPan(zoomRef.current.scale, zoomRef.current.panX + dx, zoomRef.current.panY + dy)
        zoomRef.current = next
        setZoomState(next)
      }
    } else if (touches.length === 2 && g.kind === 'two') {
      const [t0, t1] = touches
      const dist = Math.hypot(t1.x - t0.x, t1.y - t0.y)
      const midX = (t0.x + t1.x) / 2
      const midY = (t0.y + t1.y) / 2
      if (g.motion === 'pending') {
        const travel = Math.hypot(midX - g.startX, midY - g.startY)
        const spread = Math.abs(dist - g.pinchStartDist)
        // Browsers report one pointer at a time. Wait for a second sample before distinguishing a swipe from a pinch.
        const firstMove = g.totalMove === 0
        g.totalMove = Math.max(g.totalMove, travel, spread)
        if (firstMove) return
        if (spread > Math.max(10, g.pinchStartDist * 0.08) && spread > travel) {
          g.motion = 'pinch'
        } else if (travel >= 8 && travel >= spread) {
          g.motion = 'scroll'
        } else {
          return
        }
      }
      const dMidX = midX - g.lastX
      const dMidY = midY - g.lastY
      g.lastX = midX
      g.lastY = midY
      if (g.motion === 'pinch') {
        const pinchRatio = dist / g.pinchStartDist
        const targetScale = clamp(g.pinchStartScale * pinchRatio, MIN_LOCAL_ZOOM, MAX_LOCAL_ZOOM)
        const next = clampPan(targetScale, zoomRef.current.panX + dMidX, zoomRef.current.panY + dMidY)
        zoomRef.current = next
        setZoomState(next)
      } else if (!isViewOnly && !isAndroidHost) {
        scrollFromTouch()
      }
    }
  }

  const handleStagePointerUp = (e: React.PointerEvent<HTMLDivElement>) => {
    if (session.phase !== 'connected') return
    if (e.pointerType === 'mouse') {
      if (isViewOnly) return
      const pt = clientPointToNormalized(e.clientX, e.clientY)
      if (!pt) return
      const btn: 0 | 1 | 2 = e.button === 2 ? 2 : e.button === 1 ? 1 : 0
      aggregate.sendPointerButton('up', btn, pt.x, pt.y)
      clearLatchedModifiers()
      return
    }

    if (!activeTouchesRef.current.delete(e.pointerId)) return
    try {
      if (e.currentTarget.hasPointerCapture(e.pointerId)) {
        e.currentTarget.releasePointerCapture(e.pointerId)
      }
    } catch {
      // ignore
    }

    const g = gestureRef.current
    clearLongPressTimer()

    if (isViewOnly) {
      if (activeTouchesRef.current.size === 0) g.kind = 'none'
      return
    }

    if (e.type === 'pointercancel' && !g.longPressDragActive) {
      g.kind = 'none'
      return
    }
    if (g.kind === 'none' || activeTouchesRef.current.size > 0) return
    if (g.motion !== 'pending') {
      // Each Android wheel message starts a swipe that cancels the previous one.
      if (isAndroidHost && g.motion === 'scroll') scrollFromTouch()
      g.kind = 'none'
      return
    }

    if (g.kind === 'one') {
      const elapsed = Date.now() - g.startedAt
      if (g.longPressDragActive) {
        const { x, y } = cursorRef.current
        aggregate.sendPointerButton('up', 0, x, y)
        g.longPressDragActive = false
        clearLatchedModifiers()
      } else if (!g.longPressTriggered && g.totalMove < 10 && elapsed < 300) {
        if (touchModeRef.current === 'direct') {
          const pt = clientPointToNormalized(e.clientX, e.clientY)
          if (pt) {
            schedulePointerMove(pt.x, pt.y)
            aggregate.sendPointerButton('down', 0, pt.x, pt.y)
            aggregate.sendPointerButton('up', 0, pt.x, pt.y)
            triggerCursorPulse()
            clearLatchedModifiers()
          }
        } else if (!dragLockRef.current) {
          const { x, y } = cursorRef.current
          aggregate.sendPointerButton('down', 0, x, y)
          aggregate.sendPointerButton('up', 0, x, y)
          triggerCursorPulse()
          clearLatchedModifiers()
        }
      }
      g.kind = 'none'
    } else if (g.kind === 'two') {
      const elapsed = Date.now() - g.startedAt
      if (g.totalMove < 10 && elapsed < 280) {
        const { x, y } = cursorRef.current
        aggregate.sendPointerButton('down', 2, x, y)
        aggregate.sendPointerButton('up', 2, x, y)
        triggerCursorPulse()
        clearLatchedModifiers()
      }
      g.kind = 'none'
    }
  }

  const handleStageWheel = (e: React.WheelEvent<HTMLDivElement>) => {
    if (session.phase !== 'connected' || isViewOnly) return
    e.preventDefault()
    aggregate.sendWheel(e.deltaX, e.deltaY)
  }

  // Buffered Mobile Text-Box Keyboard + Explicit Live Latched Modifier Chords
  const sendKeyTapWithLatchedMods = useCallback(
    (key: string, code: string, extraMods?: Partial<ModifierLatchState>) => {
      const m = modifiersRef.current
      const ctrl = Boolean(m.ctrl || extraMods?.ctrl)
      const alt = Boolean(m.alt || extraMods?.alt)
      const meta = Boolean(m.meta || extraMods?.meta)
      const shift = Boolean(m.shift || extraMods?.shift)

      // Only press extraMods not already held down by the touch latch
      const extraModIds = MOD_ORDER.filter((id) => Boolean(extraMods?.[id]) && !m[id])
      const running: ModifierLatchState = { ...m }
      for (const id of extraModIds) {
        running[id] = true
        aggregate.sendKey('down', {
          code: MOD_CODE[id],
          key: MOD_KEY[id],
          ctrl: running.ctrl,
          alt: running.alt,
          meta: running.meta,
          shift: running.shift,
        })
      }

      const effectiveCode = code || key
      aggregate.sendKey('down', {
        code: effectiveCode,
        key,
        ctrl,
        alt,
        meta,
        shift,
      })
      aggregate.sendKey('up', {
        code: effectiveCode,
        key,
        ctrl,
        alt,
        meta,
        shift,
      })

      for (let i = extraModIds.length - 1; i >= 0; i--) {
        const id = extraModIds[i]
        running[id] = false
        aggregate.sendKey('up', {
          code: MOD_CODE[id],
          key: MOD_KEY[id],
          ctrl: running.ctrl,
          alt: running.alt,
          meta: running.meta,
          shift: running.shift,
        })
      }

      if (m.ctrl || m.alt || m.meta || m.shift) {
        clearLatchedModifiers()
      }
    },
    [aggregate, clearLatchedModifiers]
  )

  const toggleModifierLatch = useCallback(
    (mod: ModifierKeyId) => {
      if (isViewOnly) return
      onPlaySound?.('click')
      const prev = modifiersRef.current
      const willBeDown = !prev[mod]
      const next: ModifierLatchState = {
        ...prev,
        [mod]: willBeDown,
      }
      modifiersRef.current = next
      setModifiers(next)
      aggregate.sendKey(willBeDown ? 'down' : 'up', {
        code: MOD_CODE[mod],
        key: MOD_KEY[mod],
        ctrl: next.ctrl,
        alt: next.alt,
        meta: next.meta,
        shift: next.shift,
      })
    },
    [aggregate, isViewOnly, onPlaySound]
  )

  const handleToggleTouchMode = useCallback(() => {
    onPlaySound?.('click')
    setScrollMode(false)
    const nextMode: AggregateTouchMode = touchMode === 'trackpad' ? 'direct' : 'trackpad'
    void aggregate.updateSettings(
      isTouchPrimary ? { mobileTouchMode: nextMode } : { desktopTouchMode: nextMode }
    )
  }, [aggregate, isTouchPrimary, onPlaySound, touchMode])

  const handleToggleFitMode = useCallback(() => {
    onPlaySound?.('click')
    const nextScale: AggregateScaleMode = fitMode === 'fit' ? 'actual' : 'fit'
    void aggregate.updateSettings({ scaleMode: nextScale })
  }, [aggregate, fitMode, onPlaySound])

  const handleToggleTouchBarCollapsed = useCallback(() => {
    onPlaySound?.('click')
    setScrollMode(false)
    void aggregate.updateSettings({ touchBarCollapsed: !touchBarCollapsed })
  }, [aggregate, onPlaySound, touchBarCollapsed])

  const handleToggleKeyboard = useCallback(() => {
    onPlaySound?.('click')
    const next = !textBoxOpen
    setTextBoxOpen(next)
    if (next) {
      if (touchBarCollapsed) {
        void aggregate.updateSettings({ touchBarCollapsed: false })
      }
      window.requestAnimationFrame(() => {
        textBoxInputRef.current?.focus({ preventScroll: true })
      })
    } else {
      textBoxInputRef.current?.blur()
    }
  }, [aggregate, onPlaySound, textBoxOpen, touchBarCollapsed])

  const handleSubmitBufferedText = useCallback(
    (withEnter: boolean) => {
      if (!textBoxDraft) return
      onPlaySound?.('click')
      const m = modifiersRef.current
      const hasChordMod = m.ctrl || m.alt || m.meta
      if (hasChordMod && textBoxDraft.length === 1) {
        sendKeyTapWithLatchedMods(textBoxDraft, keyCodeForSingleChar(textBoxDraft))
      } else {
        const textToSend =
          m.shift && textBoxDraft.length === 1 ? textBoxDraft.toUpperCase() : textBoxDraft
        if (m.ctrl || m.alt || m.meta || m.shift) clearLatchedModifiers()
        aggregate.sendText(textToSend)
      }
      if (withEnter) {
        sendKeyTapWithLatchedMods('Enter', 'Enter')
      }
      setTextBoxDraft('')
      textBoxInputRef.current?.focus({ preventScroll: true })
    },
    [aggregate, clearLatchedModifiers, onPlaySound, sendKeyTapWithLatchedMods, textBoxDraft]
  )

  const handleToggleFullscreen = async () => {
    onPlaySound?.('click')
    const el = viewerRootRef.current
    if (!el) return
    const kb =
      typeof navigator !== 'undefined'
        ? (navigator as NavigatorWithKeyboardLock).keyboard
        : undefined
    try {
      if (document.fullscreenElement) {
        try {
          kb?.unlock?.()
        } catch {
          // Ignore unlock error
        }
        await document.exitFullscreen()
      } else if (el.requestFullscreen) {
        await el.requestFullscreen()
        try {
          await kb?.lock?.()
        } catch {
          // Keyboard Lock API may be unsupported or denied
        }
      }
    } catch {
      // Ignore fullscreen denial
    }
  }

  const handleSendClipboard = (e: React.FormEvent) => {
    e.preventDefault()
    if (!clipboardDraft || isViewOnly) return
    onPlaySound?.('click')
    aggregate.sendClipboard(clipboardDraft)
    setClipboardDraft('')
    setOpenMenu(null)
    engine.pushToast('success', 'Sent clipboard to remote desktop')
  }

  const handleSendQuickKey = (key: string, code: string) => {
    if (isViewOnly) return
    onPlaySound?.('click')
    sendKeyTapWithLatchedMods(key, code)
  }

  const handleSendAndroidNav = (combo: 'android-back' | 'android-home' | 'android-recents') => {
    if (isViewOnly) return
    onPlaySound?.('click')
    aggregate.sendCombo(combo)
  }

  const phaseHeadline =
    session.phase === 'signaling'
      ? 'Exchanging NIP-44 encrypted handshake…'
      : session.phase === 'connecting'
        ? 'Establishing direct P2P WebRTC tunnel…'
        : session.phase === 'reconnecting'
          ? 'Reconnecting encrypted P2P session…'
          : session.phase === 'error'
            ? 'Connection failed'
            : ''

  const showVirtualCursor =
    !isViewOnly && session.phase === 'connected' && touchMode === 'trackpad'
  const showTouchBar =
    !isViewOnly && (isTouchClient || isMobileViewport || touchMode === 'trackpad' || isAndroidHost)
  const hasStreamOrFrame = Boolean(session.remoteStream || session.fallbackFrameDataUrl)
  const availableCombos = isAndroidHost ? [...ANDROID_NAV_COMBOS, ...SPECIAL_COMBOS] : SPECIAL_COMBOS
  const showViewerPermWarn =
    !permWarnDismissed &&
    session.hostOs === 'macos' &&
    Boolean(session.screenRecordingMissing || session.accessibilityMissing)

  return (
    <div
      ref={viewerRootRef}
      className={`ag-agg-viewer${isFullscreen ? ' is-fullscreen' : ''}`}
      data-no-swipe="true"
    >
      {/* Top Viewer Control Bar */}
      <header className="ag-agg-viewer-bar">
        <div className="ag-agg-viewer-left">
          <span
            className={`ag-agg-status-dot${
              session.phase === 'connected'
                ? ' online'
                : session.phase === 'error'
                  ? ' error'
                  : ' listening'
            }`}
            aria-hidden="true"
          />
          <span className="ag-agg-viewer-host truncate">{session.hostName}</span>

          {session.isGuestSession && (
            <span className="ag-agg-guest-pill" title="Connected via single-use guest invite">
              {isGuestViewOnly ? (
                <Eye size={11} aria-hidden="true" />
              ) : (
                <Link2 size={11} aria-hidden="true" />
              )}
              <span>{isGuestViewOnly ? 'View Only' : 'Guest'}</span>
            </span>
          )}

          {/* E2EE P2P Security & Stats Pill */}
          <div className="ag-agg-popover-anchor">
            <button
              type="button"
              className={`ag-agg-e2ee-pill${openMenu === 'stats' ? ' active' : ''}`}
              onClick={() => setOpenMenu((m) => (m === 'stats' ? null : 'stats'))}
              aria-expanded={openMenu === 'stats'}
              title={`${session.stats.e2eeCipher || 'DTLS-SRTP + AES-256-GCM'} · ${formatTransportLabel(session.stats.transport)}`}
            >
              <Lock size={11} aria-hidden="true" />
              <span>E2EE P2P</span>
              {session.stats.rttMs !== null && !isMobileViewport && (
                <span className="ag-agg-stat-mini tabular">{Math.round(session.stats.rttMs)}ms</span>
              )}
            </button>
            {openMenu === 'stats' && (
              <div className="ag-agg-popover" role="dialog" aria-label="Connection security and telemetry">
                <div className="ag-agg-popover-title">
                  <ShieldCheck size={14} aria-hidden="true" />
                  <span>Double-Layer End-to-End Encryption</span>
                </div>
                <dl className="ag-agg-stats-dl tabular">
                  <div>
                    <dt>Encryption</dt>
                    <dd>{session.stats.e2eeCipher || 'DTLS-SRTP + AES-256-GCM'}</dd>
                  </div>
                  <div>
                    <dt>Transport</dt>
                    <dd>{formatTransportLabel(session.stats.transport)}</dd>
                  </div>
                  <div>
                    <dt>DTLS Check</dt>
                    <dd>{session.stats.dtlsFingerprintVerified ? 'Verified' : 'Pending'}</dd>
                  </div>
                  <div>
                    <dt>Latency (RTT)</dt>
                    <dd>{session.stats.rttMs !== null ? `${Math.round(session.stats.rttMs)} ms` : '—'}</dd>
                  </div>
                  <div>
                    <dt>Video</dt>
                    <dd>
                      {session.stats.codec ? session.stats.codec.toUpperCase() : '—'}
                      {session.stats.fps !== null ? ` · ${Math.round(session.stats.fps)} fps` : ''}
                      {session.stats.bitrateKbps !== null
                        ? ` · ${Math.round(session.stats.bitrateKbps)} kbps`
                        : ''}
                    </dd>
                  </div>
                </dl>
              </div>
            )}
          </div>
        </div>

        <div className="ag-agg-viewer-controls">
          {/* Owner Control / View-Only (Second-Monitor) Mode Toggle */}
          {!session.isGuestSession && (
            <button
              type="button"
              className={`ag-agg-ctrl-btn ag-agg-viewonly-btn${isLocalViewOnly ? ' active' : ''}`}
              aria-pressed={isLocalViewOnly}
              onClick={() => {
                onPlaySound?.('click')
                const nextViewOnly = !isLocalViewOnly
                if (nextViewOnly) {
                  setTextBoxOpen(false)
                  setOpenMenu((cur) => (cur === 'combos' || cur === 'clipboard' ? null : cur))
                }
                aggregate.setSessionViewOnly(nextViewOnly)
              }}
              title={
                isLocalViewOnly
                  ? 'View Only active (mouse & keyboard paused) — click to resume Control'
                  : 'Switch to View Only (distraction-free second monitor mode)'
              }
              aria-label={
                isLocalViewOnly ? 'View Only mode active — resume control' : 'Switch to View Only mode'
              }
            >
              {isLocalViewOnly ? (
                <Eye size={14} aria-hidden="true" />
              ) : (
                <MousePointer2 size={14} aria-hidden="true" />
              )}
              <span className="ag-agg-ctrl-label">{isLocalViewOnly ? 'View Only' : 'Control'}</span>
            </button>
          )}

          {/* Dedicated Multi-Monitor Switcher List + Virtual Extended Display Controls (Desktop AND Mobile) */}
          {(session.displays.length > 0 ||
            (session.supportsVirtualDisplay && !session.isGuestSession)) && (
            <div className="ag-agg-popover-anchor">
              <button
                type="button"
                className={`ag-agg-ctrl-btn ag-agg-displays-btn${openMenu === 'displays' ? ' active' : ''}`}
                onClick={() => setOpenMenu((m) => (m === 'displays' ? null : 'displays'))}
                aria-expanded={openMenu === 'displays'}
                aria-haspopup="menu"
                aria-label={`Select display (${activeDisplay?.name || `Display ${session.activeDisplayIndex + 1}`})`}
                title={
                  session.displays.length > 1
                    ? `Displays (${session.activeDisplayIndex + 1}/${session.displays.length})`
                    : activeDisplay?.name || 'Display 1'
                }
              >
                <Monitor size={14} aria-hidden="true" />
                <span className="ag-agg-ctrl-label">Display</span>
                <span className="ag-agg-displays-badge tabular">
                  {session.displays.length > 1
                    ? `${session.activeDisplayIndex + 1}/${session.displays.length}`
                    : String(Math.max(1, session.displays.length))}
                </span>
              </button>
              {openMenu === 'displays' && (() => {
                const matchScreenSpec = computeMatchThisScreenSpec()
                return (
                  <div
                    className="ag-agg-popover ag-agg-popover-right ag-agg-displays-pop"
                    role="menu"
                    aria-label="Displays and monitors"
                  >
                    <div className="ag-agg-popover-title">
                      <Monitor size={13} aria-hidden="true" />
                      <span>Displays / Monitors</span>
                    </div>
                    <div className="ag-agg-displays-list">
                      {session.displays.map((d, idx) => {
                        const isSelected = idx === session.activeDisplayIndex
                        const showRemove = Boolean(d.isVirtual && !session.isGuestSession)
                        return (
                          <div
                            key={`${d.id}-${idx}`}
                            className={`ag-agg-display-row${isSelected ? ' active' : ''}`}
                          >
                            <button
                              type="button"
                              role="menuitem"
                              aria-current={isSelected ? 'true' : undefined}
                              className={`ag-agg-display-item${isSelected ? ' active' : ''}`}
                              onClick={() => {
                                onPlaySound?.('click')
                                aggregate.selectDisplay(idx)
                                setOpenMenu(null)
                              }}
                            >
                              <span className="ag-agg-display-item-main">
                                <span className="ag-agg-display-item-top">
                                  <strong className="truncate">
                                    {idx + 1}. {d.name || `Display ${idx + 1}`}
                                  </strong>
                                  {d.isPrimary && <span className="ag-agg-primary-pill">Primary</span>}
                                  {d.isVirtual && <span className="ag-agg-virtual-pill">Virtual</span>}
                                </span>
                                <span className="ag-agg-display-item-res tabular">
                                  {d.width}×{d.height}
                                </span>
                              </span>
                              {isSelected && (
                                <Check
                                  size={14}
                                  className="ag-agg-display-check"
                                  aria-hidden="true"
                                />
                              )}
                            </button>
                            {showRemove && (
                              <button
                                type="button"
                                className="ag-agg-display-remove-btn"
                                disabled={Boolean(session.virtualDisplayBusy)}
                                onClick={() => {
                                  onPlaySound?.('click')
                                  aggregate.removeVirtualDisplay(idx)
                                }}
                                aria-label="Remove virtual display"
                                title="Remove virtual display"
                              >
                                <Trash2 size={12} aria-hidden="true" />
                              </button>
                            )}
                          </div>
                        )
                      })}
                    </div>

                    {session.supportsVirtualDisplay && !session.isGuestSession && (
                      <div className="ag-agg-vdisp-section">
                        <div className="ag-agg-vdisp-head">
                          {session.virtualDisplayBusy ? (
                            <RefreshCw size={11} className="ag-spin" aria-hidden="true" />
                          ) : (
                            <PlusSquare size={11} aria-hidden="true" />
                          )}
                          <span>
                            {session.virtualDisplayBusy
                              ? 'Updating Extended Display…'
                              : '+ Create Extended Display'}
                          </span>
                        </div>
                        <div className="ag-agg-vdisp-presets">
                          <button
                            type="button"
                            className="ag-agg-vdisp-preset-btn"
                            disabled={Boolean(session.virtualDisplayBusy)}
                            onClick={() => {
                              onPlaySound?.('click')
                              aggregate.createVirtualDisplay(matchScreenSpec)
                            }}
                          >
                            <strong>Match This Screen</strong>
                            <span className="tabular">
                              {matchScreenSpec.width}×{matchScreenSpec.height}
                            </span>
                          </button>
                          {VIRTUAL_DISPLAY_PRESETS.map((preset) => (
                            <button
                              key={preset.id}
                              type="button"
                              className="ag-agg-vdisp-preset-btn"
                              disabled={Boolean(session.virtualDisplayBusy)}
                              onClick={() => {
                                onPlaySound?.('click')
                                aggregate.createVirtualDisplay({
                                  width: preset.width,
                                  height: preset.height,
                                  name: preset.name,
                                  hiDpi: preset.hiDpi,
                                })
                              }}
                            >
                              <strong className="tabular">{preset.label}</strong>
                              <span>{preset.hint}</span>
                            </button>
                          ))}
                        </div>
                      </div>
                    )}
                  </div>
                )
              })()}
            </div>
          )}

          {/* Touch / Trackpad Mode Toggle */}
          {!isViewOnly && (
            <button
              type="button"
              className={`ag-agg-ctrl-btn${touchMode === 'trackpad' ? ' active' : ''}`}
              onClick={handleToggleTouchMode}
              title={
                touchMode === 'trackpad'
                  ? 'Trackpad mode (drag moves virtual cursor) — tap for Direct Touch'
                  : 'Direct mode (tap clicks exact spot) — tap for Trackpad'
              }
              aria-label={`Switch pointer mode (current: ${touchMode})`}
            >
              {touchMode === 'trackpad' ? <MousePointer2 size={14} /> : <Hand size={14} />}
              <span className="ag-agg-ctrl-label">
                {touchMode === 'trackpad' ? 'Trackpad' : 'Direct'}
              </span>
            </button>
          )}

          {/* Buffered Keyboard Text-Box Toggle (Always reachable on mobile & touch) */}
          {!isViewOnly && (
            <button
              type="button"
              className={`ag-agg-ctrl-btn${textBoxOpen ? ' active' : ''}`}
              onMouseDown={(e) => e.preventDefault()}
              onClick={handleToggleKeyboard}
              aria-pressed={textBoxOpen}
              title="Toggle buffered text keyboard"
              aria-label="Toggle keyboard"
            >
              <Keyboard size={14} />
              <span className="ag-agg-ctrl-label">Keys</span>
            </button>
          )}

          {/* Quick Android Nav Keys on Desktop Viewer Bar */}
          {!isMobileViewport && isAndroidHost && !isViewOnly && (
            <div className="ag-agg-android-nav-group" role="group" aria-label="Android navigation">
              <button
                type="button"
                className="ag-agg-ctrl-btn"
                onClick={() => handleSendAndroidNav('android-back')}
                title="Android Back"
                aria-label="Android Back"
              >
                <ArrowLeft size={13} />
                <span className="ag-agg-ctrl-label">Back</span>
              </button>
              <button
                type="button"
                className="ag-agg-ctrl-btn"
                onClick={() => handleSendAndroidNav('android-home')}
                title="Android Home"
                aria-label="Android Home"
              >
                <Home size={13} />
                <span className="ag-agg-ctrl-label">Home</span>
              </button>
              <button
                type="button"
                className="ag-agg-ctrl-btn"
                onClick={() => handleSendAndroidNav('android-recents')}
                title="Android Recents"
                aria-label="Android Recents"
              >
                <Square size={12} />
                <span className="ag-agg-ctrl-label">Recents</span>
              </button>
            </div>
          )}

          {/* Desktop Controls (collapsed into overflow menu on <= 640px mobile) */}
          {!isMobileViewport && (
            <>
              <select
                className="ag-agg-ctrl-select"
                value={session.quality}
                onChange={(e) => {
                  onPlaySound?.('click')
                  aggregate.setQualityPreset(e.target.value as AggregateQualityPreset)
                }}
                aria-label="Stream quality preset"
              >
                {QUALITY_OPTIONS.map((q) => (
                  <option key={q.id} value={q.id}>
                    {q.label}
                  </option>
                ))}
              </select>

              {!isViewOnly && (
                <>
                  <div className="ag-agg-popover-anchor">
                    <button
                      type="button"
                      className={`ag-agg-ctrl-btn${openMenu === 'combos' ? ' active' : ''}`}
                      onClick={() => setOpenMenu((m) => (m === 'combos' ? null : 'combos'))}
                      aria-expanded={openMenu === 'combos'}
                      title="Send special key combinations"
                    >
                      <KeyRound size={14} />
                      <span className="ag-agg-ctrl-label">Combos</span>
                    </button>
                    {openMenu === 'combos' && (
                      <div className="ag-agg-popover ag-agg-popover-right" role="menu">
                        <div className="ag-agg-popover-title">Special Keys</div>
                        <div className="ag-agg-menu-list">
                          {availableCombos.map((combo) => (
                            <button
                              key={combo.id}
                              type="button"
                              role="menuitem"
                              className="ag-agg-menu-item"
                              onClick={() => {
                                onPlaySound?.('click')
                                aggregate.sendCombo(combo.id)
                                setOpenMenu(null)
                              }}
                            >
                              <span>{combo.label}</span>
                              <span className="ag-agg-menu-hint">{combo.hint}</span>
                            </button>
                          ))}
                        </div>
                      </div>
                    )}
                  </div>

                  <div className="ag-agg-popover-anchor">
                    <button
                      type="button"
                      className={`ag-agg-ctrl-btn${openMenu === 'clipboard' ? ' active' : ''}`}
                      onClick={() => setOpenMenu((m) => (m === 'clipboard' ? null : 'clipboard'))}
                      aria-expanded={openMenu === 'clipboard'}
                      title="Send text to remote clipboard"
                    >
                      <ClipboardPaste size={14} />
                    </button>
                    {openMenu === 'clipboard' && (
                      <div className="ag-agg-popover ag-agg-popover-right" role="dialog" aria-label="Send clipboard">
                        <div className="ag-agg-popover-title">Send to Remote Clipboard</div>
                        <form className="ag-agg-clip-form" onSubmit={handleSendClipboard}>
                          <textarea
                            className="ag-agg-clip-input"
                            rows={3}
                            value={clipboardDraft}
                            onChange={(e) => setClipboardDraft(e.target.value)}
                            placeholder="Paste or type text to sync…"
                          />
                          <button
                            type="submit"
                            className="ag-agg-btn primary sm"
                            disabled={!clipboardDraft}
                          >
                            Send Clipboard
                          </button>
                        </form>
                      </div>
                    )}
                  </div>
                </>
              )}

              <button
                type="button"
                className={`ag-agg-ctrl-btn${fitMode === 'actual' ? ' active' : ''}`}
                onClick={handleToggleFitMode}
                title={fitMode === 'fit' ? 'Switch to 1:1 native pixels' : 'Fit screen to viewport'}
              >
                <span className="mono">{fitMode === 'fit' ? 'Fit' : '1:1'}</span>
              </button>

              <button
                type="button"
                className="ag-agg-ctrl-btn"
                onClick={() => void handleToggleFullscreen()}
                title={isFullscreen ? 'Exit fullscreen' : 'Fullscreen'}
                aria-label={isFullscreen ? 'Exit fullscreen' : 'Enter fullscreen'}
              >
                {isFullscreen ? <Minimize2 size={14} /> : <Maximize2 size={14} />}
              </button>
            </>
          )}

          {/* Mobile Overflow Menu (Quality, Combos, Clipboard, Fit, Fullscreen) */}
          {isMobileViewport && (
            <div className="ag-agg-popover-anchor">
              <button
                type="button"
                className={`ag-agg-ctrl-btn${openMenu === 'overflow' ? ' active' : ''}`}
                onClick={() => setOpenMenu((m) => (m === 'overflow' ? null : 'overflow'))}
                aria-expanded={openMenu === 'overflow'}
                aria-label="More remote controls"
                title="More controls"
              >
                <MoreHorizontal size={15} />
              </button>
              {openMenu === 'overflow' && (
                <div className="ag-agg-popover ag-agg-popover-right ag-agg-overflow-pop" role="dialog">
                  <label className="ag-agg-ov-row">
                    <span>Quality</span>
                    <select
                      className="ag-agg-ctrl-select"
                      value={session.quality}
                      onChange={(e) =>
                        aggregate.setQualityPreset(e.target.value as AggregateQualityPreset)
                      }
                    >
                      {QUALITY_OPTIONS.map((q) => (
                        <option key={q.id} value={q.id}>
                          {q.label}
                        </option>
                      ))}
                    </select>
                  </label>
                  {!isViewOnly && (
                    <>
                      <div className="ag-agg-ov-section">
                        <span className="ag-agg-ov-label">Special Keys</span>
                        <div className="ag-agg-ov-chips">
                          {availableCombos.map((combo) => (
                            <button
                              key={combo.id}
                              type="button"
                              className="ag-agg-ov-chip"
                              onClick={() => {
                                onPlaySound?.('click')
                                aggregate.sendCombo(combo.id)
                                setOpenMenu(null)
                              }}
                            >
                              {combo.label}
                            </button>
                          ))}
                        </div>
                      </div>
                      <form className="ag-agg-clip-form" onSubmit={handleSendClipboard}>
                        <input
                          type="text"
                          className="ag-agg-input"
                          value={clipboardDraft}
                          onChange={(e) => setClipboardDraft(e.target.value)}
                          placeholder="Send text to clipboard…"
                        />
                        <button
                          type="submit"
                          className="ag-agg-btn primary sm"
                          disabled={!clipboardDraft}
                        >
                          Send
                        </button>
                      </form>
                    </>
                  )}
                  <div className="ag-agg-ov-actions">
                    <button
                      type="button"
                      className="ag-agg-btn sm"
                      onClick={() => {
                        handleToggleFitMode()
                        setOpenMenu(null)
                      }}
                    >
                      <Sliders size={13} />
                      <span>{fitMode === 'fit' ? 'Scale: Fit' : 'Scale: 1:1'}</span>
                    </button>
                    <button
                      type="button"
                      className="ag-agg-btn sm"
                      onClick={() => {
                        setOpenMenu(null)
                        void handleToggleFullscreen()
                      }}
                    >
                      {isFullscreen ? <Minimize2 size={13} /> : <Maximize2 size={13} />}
                      <span>{isFullscreen ? 'Exit Full' : 'Fullscreen'}</span>
                    </button>
                  </div>
                </div>
              )}
            </div>
          )}

          {/* Disconnect Button */}
          <button
            type="button"
            className="ag-agg-ctrl-btn danger"
            onClick={() => {
              onPlaySound?.('click')
              aggregate.disconnectSession('user-disconnect')
            }}
            aria-label="Disconnect remote desktop"
            title="Disconnect"
          >
            <Power size={14} />
            <span className="ag-agg-ctrl-label">Disconnect</span>
          </button>
        </div>
      </header>

      {/* macOS Missing Screen Recording / Accessibility Permission Warning Banner */}
      {showViewerPermWarn && (
        <div className="ag-agg-viewer-perm-banner" role="status" aria-live="polite">
          <AlertTriangle size={14} aria-hidden="true" />
          <span className="ag-agg-viewer-perm-copy">
            {session.screenRecordingMissing && session.accessibilityMissing
              ? 'Screen Recording and Accessibility permissions are off on this Mac — enable Aggregate Host in System Settings → Privacy & Security (both Screen & System Audio Recording and Accessibility), then run aggregate-host restart-service.'
              : session.screenRecordingMissing
                ? 'Screen Recording permission is off on this Mac — macOS only shares the empty desktop wallpaper until Aggregate Host is enabled in System Settings → Privacy & Security → Screen & System Audio Recording, then run aggregate-host restart-service.'
                : 'Accessibility permission is off on this Mac — mouse & keyboard control require enabling Aggregate Host in System Settings → Privacy & Security → Accessibility, then running aggregate-host restart-service.'}
          </span>
          <button
            type="button"
            className="ag-agg-viewer-perm-close"
            onClick={() => setPermWarnDismissed(true)}
            aria-label="Dismiss permission warning"
          >
            <X size={13} />
          </button>
        </div>
      )}

      {/* Interactive Full-Bleed Remote Desktop Stage */}
      <div
        ref={stageRef}
        tabIndex={0}
        className={`ag-agg-stage${fitMode === 'actual' ? ' is-actual' : ''}${
          showVirtualCursor ? ' has-virtual-cursor' : ''
        }`}
        role="application"
        aria-label={`Remote desktop stream for ${session.hostName}`}
        onPointerDown={handleStagePointerDown}
        onPointerMove={handleStagePointerMove}
        onPointerUp={handleStagePointerUp}
        onPointerCancel={handleStagePointerUp}
        onPointerLeave={stopMouseEdgePan}
        onWheel={handleStageWheel}
        onContextMenu={(e) => e.preventDefault()}
      >
        <div
          ref={mediaSurfaceRef}
          className="ag-agg-viewport-inner"
          style={{
            transform: `translate(${zoomState.panX.toFixed(1)}px, ${zoomState.panY.toFixed(
              1
            )}px) scale(${zoomState.scale.toFixed(3)})`,
          }}
        >
          <div
            ref={mediaFrameRef}
            className="ag-agg-media-frame"
            style={
              frameDims.width > 0 && frameDims.height > 0
                ? {
                    width: `${frameDims.width}px`,
                    height: `${frameDims.height}px`,
                  }
                : undefined
            }
          >
            {session.remoteStream ? (
              <video
                ref={videoRef}
                className="ag-agg-video"
                autoPlay
                playsInline
                muted
                onLoadedMetadata={(e) => {
                  const v = e.currentTarget
                  syncVideoDimsFromElement(v)
                  v.play().catch(() => {})
                }}
                onLoadedData={(e) => {
                  const v = e.currentTarget
                  syncVideoDimsFromElement(v)
                  v.play().catch(() => {})
                }}
                onPlaying={(e) => {
                  syncVideoDimsFromElement(e.currentTarget)
                }}
                onCanPlay={(e) => {
                  e.currentTarget.play().catch(() => {})
                }}
                onResize={(e) => {
                  syncVideoDimsFromElement(e.currentTarget)
                }}
              />
            ) : session.fallbackFrameDataUrl ? (
              <img
                src={session.fallbackFrameDataUrl}
                alt={`Live remote screen of ${session.hostName}`}
                className="ag-agg-video"
                draggable={false}
              />
            ) : null}

            {/* Lightweight Virtual Cursor Overlay (1:1 locked to remote display frame) */}
            {showVirtualCursor && hasStreamOrFrame && (
              <div
                className={`ag-agg-vcursor${cursorPulse ? ' is-pulse' : ''}${
                  dragLock ? ' is-drag-locked' : ''
                }`}
                style={{
                  left: `${(cursorNorm.x * 100).toFixed(3)}%`,
                  top: `${(cursorNorm.y * 100).toFixed(3)}%`,
                  transformOrigin: '3px 2px',
                  transform: `translate(-3px, -2px) scale(${(
                    (1 / Math.max(1, zoomState.scale)) *
                    (cursorPulse ? 1.22 : 1)
                  ).toFixed(4)})`,
                }}
                aria-hidden="true"
              >
                <svg width="20" height="20" viewBox="0 0 20 20" fill="none">
                  <path
                    d="M3 2L16.5 9.8L10.3 11.4L7.7 17.3L3 2Z"
                    fill="#ffffff"
                    stroke="#0b0e14"
                    strokeWidth="1.6"
                    strokeLinejoin="round"
                  />
                </svg>
              </div>
            )}

            {/* Actual Host OS Mouse Cursor Overlay in View-Only / Second-Monitor Mode */}
            {session.phase === 'connected' && isViewOnly && session.hostCursor?.visible && (
              <div
                className="ag-agg-host-cursor"
                data-testid="host-cursor"
                style={{
                  left: `${(clamp(session.hostCursor.x, 0, 1) * 100).toFixed(3)}%`,
                  top: `${(clamp(session.hostCursor.y, 0, 1) * 100).toFixed(3)}%`,
                  transformOrigin: '3px 2px',
                  transform: `translate(-3px, -2px) scale(${(
                    1 / Math.max(1, zoomState.scale)
                  ).toFixed(4)})`,
                }}
                aria-hidden="true"
              >
                <svg width="20" height="20" viewBox="0 0 20 20" fill="none">
                  <path
                    d="M3 2L16.5 9.8L10.3 11.4L7.7 17.3L3 2Z"
                    fill="#0b0e14"
                    stroke="#ffffff"
                    strokeWidth="1.7"
                    strokeLinejoin="round"
                  />
                </svg>
              </div>
            )}
          </div>
        </div>

        {/* Floating Reset Zoom Pill */}
        {zoomState.scale > 1.02 && (
          <button
            type="button"
            className="ag-agg-reset-zoom-pill mono"
            onPointerDown={(e) => e.stopPropagation()}
            onClick={resetZoom}
          >
            <RotateCcw size={12} aria-hidden="true" />
            <span>Reset Zoom ({zoomState.scale.toFixed(1)}×)</span>
          </button>
        )}

        {/* Connecting / Reconnecting / Error Overlay */}
        {session.phase !== 'connected' && (
          <div
            className="ag-agg-stage-overlay"
            role="status"
            aria-live="polite"
            onPointerDown={(e) => e.stopPropagation()}
          >
            <div className="ag-agg-stage-card">
              {session.phase === 'error' ? (
                <Power size={24} className="ag-agg-overlay-err-icon" aria-hidden="true" />
              ) : (
                <RefreshCw size={24} className="ag-spin ag-agg-overlay-spin" aria-hidden="true" />
              )}
              <h3 className="ag-agg-overlay-title">{phaseHeadline}</h3>
              <p className="ag-agg-overlay-sub">
                {session.phase === 'error'
                  ? session.error || 'Could not establish an encrypted peer-to-peer connection.'
                  : `Securing direct P2P WebRTC stream to ${session.hostName} with DTLS-SRTP + AES-256-GCM.`}
              </p>
              <div className="ag-agg-overlay-actions">
                {session.phase === 'error' && !session.isGuestSession && (
                  <button
                    type="button"
                    className="ag-agg-btn primary"
                    onClick={() => {
                      onPlaySound?.('click')
                      void aggregate.connectToHost(session.hostPubkey, session.activeDisplayIndex)
                    }}
                  >
                    <RefreshCw size={13} />
                    <span>Retry</span>
                  </button>
                )}
                <button
                  type="button"
                  className="ag-agg-btn"
                  onClick={() => {
                    onPlaySound?.('click')
                    aggregate.disconnectSession('user-back')
                  }}
                >
                  <span>Back to Devices</span>
                </button>
              </div>
            </div>
          </div>
        )}
      </div>

      {/* Visible Buffered Text-Box Keyboard Bar (Phone types into box, submits cleanly to remote host) */}
      {textBoxOpen && !isViewOnly && (
        <div
          className="ag-agg-quicktext-bar"
          role="region"
          aria-label="Send text to remote computer"
          data-no-swipe="true"
        >
          <form
            className="ag-agg-quicktext-form"
            onSubmit={(e) => {
              e.preventDefault()
              handleSubmitBufferedText(false)
            }}
          >
            <input
              ref={textBoxInputRef}
              type="text"
              className="ag-agg-quicktext-input"
              value={textBoxDraft}
              onChange={(e) => setTextBoxDraft(e.target.value)}
              placeholder="Type text to send…"
              aria-label="Buffered text to send to remote computer"
              enterKeyHint="send"
              onKeyDown={(e) => {
                if (e.key === 'Escape') {
                  e.preventDefault()
                  setTextBoxOpen(false)
                }
              }}
            />
            <button
              type="submit"
              className="ag-agg-quicktext-btn primary"
              onMouseDown={(e) => e.preventDefault()}
              disabled={!textBoxDraft}
            >
              Send
            </button>
            <button
              type="button"
              className="ag-agg-quicktext-btn"
              onMouseDown={(e) => e.preventDefault()}
              disabled={!textBoxDraft}
              onClick={() => handleSubmitBufferedText(true)}
              title="Send text followed by Enter"
              aria-label="Send text with Enter"
            >
              <span>Send</span>
              <CornerDownLeft size={12} aria-hidden="true" />
            </button>
            <button
              type="button"
              className="ag-agg-quicktext-close"
              onClick={() => setTextBoxOpen(false)}
              aria-label="Close keyboard text box"
              title="Close"
            >
              <X size={14} />
            </button>
          </form>
        </div>
      )}

      {/* Collapsible Mobile Touchscreen Action Bar */}
      {showTouchBar && (
        <div
          className={`ag-agg-touch-bar${touchBarCollapsed ? ' is-collapsed' : ''}`}
          role="toolbar"
          aria-label="Touch controller bar"
        >
          <button
            type="button"
            className="ag-agg-touch-collapse-btn"
            onClick={handleToggleTouchBarCollapsed}
            aria-expanded={!touchBarCollapsed}
            aria-label={touchBarCollapsed ? 'Show touch controls' : 'Hide touch controls'}
          >
            {touchBarCollapsed ? <ChevronUp size={14} /> : <ChevronDown size={14} />}
          </button>

          {!touchBarCollapsed && (
            <>
              {isTouchPrimary && touchMode === 'trackpad' && (
                <button
                  type="button"
                  className={`ag-agg-touch-btn ag-agg-scroll-btn${scrollMode ? ' active' : ''}`}
                  aria-pressed={scrollMode}
                  disabled={dragLock || session.phase !== 'connected'}
                  title="Scroll with one finger"
                  onClick={() => setScrollMode(!scrollMode)}
                >
                  <ArrowUpDown size={15} aria-hidden="true" />
                  Scroll
                </button>
              )}
              <div className="ag-agg-touch-strip">
                {/* Quick Primary Touch Actions: Buffered Keyboard + Prominent Enter */}
                <button
                  type="button"
                  className={`ag-agg-touch-btn${textBoxOpen ? ' active' : ''}`}
                  aria-pressed={textBoxOpen}
                  onMouseDown={(e) => e.preventDefault()}
                  onClick={handleToggleKeyboard}
                >
                  <Keyboard size={13} />
                  <span>Keyboard</span>
                </button>

                <button
                  type="button"
                  className="ag-agg-touch-btn ag-agg-enter-btn mono"
                  onMouseDown={(e) => e.preventDefault()}
                  onClick={() => handleSendQuickKey('Enter', 'Enter')}
                  aria-label="Enter"
                  title="Send Enter"
                >
                  <CornerDownLeft size={12} aria-hidden="true" />
                  <span>Enter</span>
                </button>

                {isAndroidHost && (
                  <>
                    <button
                      type="button"
                      className="ag-agg-touch-btn"
                      onMouseDown={(e) => e.preventDefault()}
                      onClick={() => handleSendAndroidNav('android-back')}
                      aria-label="Android Back"
                    >
                      <ArrowLeft size={12} aria-hidden="true" />
                      <span>Back</span>
                    </button>
                    <button
                      type="button"
                      className="ag-agg-touch-btn"
                      onMouseDown={(e) => e.preventDefault()}
                      onClick={() => handleSendAndroidNav('android-home')}
                      aria-label="Android Home"
                    >
                      <Home size={12} aria-hidden="true" />
                      <span>Home</span>
                    </button>
                    <button
                      type="button"
                      className="ag-agg-touch-btn"
                      onMouseDown={(e) => e.preventDefault()}
                      onClick={() => handleSendAndroidNav('android-recents')}
                      aria-label="Android Recents"
                    >
                      <Square size={11} aria-hidden="true" />
                      <span>Recents</span>
                    </button>
                  </>
                )}

                <button
                  type="button"
                  className="ag-agg-touch-btn"
                  onClick={() => {
                    onPlaySound?.('click')
                    const { x, y } = cursorRef.current
                    aggregate.sendPointerButton('down', 2, x, y)
                    aggregate.sendPointerButton('up', 2, x, y)
                    triggerCursorPulse()
                    clearLatchedModifiers()
                  }}
                >
                  <MousePointerClick size={13} />
                  <span>Right-Click</span>
                </button>

                <button
                  type="button"
                  className={`ag-agg-touch-btn${dragLock ? ' active' : ''}`}
                  aria-pressed={dragLock}
                  onClick={toggleDragLock}
                >
                  <Hand size={13} />
                  <span>Drag Lock</span>
                </button>

                {/* Latchable Modifiers */}
                {(
                  [
                    { id: 'ctrl', label: 'Ctrl' },
                    { id: 'alt', label: 'Alt' },
                    { id: 'meta', label: 'Cmd' },
                    { id: 'shift', label: 'Shift' },
                  ] as const
                ).map((mod) => (
                  <button
                    key={mod.id}
                    type="button"
                    className={`ag-agg-touch-btn mono${modifiers[mod.id] ? ' active' : ''}`}
                    aria-pressed={modifiers[mod.id]}
                    onMouseDown={(e) => e.preventDefault()}
                    onClick={() => toggleModifierLatch(mod.id)}
                  >
                    {mod.label}
                  </button>
                ))}

                <button
                  type="button"
                  className="ag-agg-touch-btn mono"
                  onMouseDown={(e) => e.preventDefault()}
                  onClick={() => handleSendQuickKey('Escape', 'Escape')}
                >
                  Esc
                </button>

                <button
                  type="button"
                  className="ag-agg-touch-btn mono"
                  onMouseDown={(e) => e.preventDefault()}
                  onClick={() => handleSendQuickKey('Tab', 'Tab')}
                >
                  Tab
                </button>

                <button
                  type="button"
                  className="ag-agg-touch-btn mono"
                  onMouseDown={(e) => e.preventDefault()}
                  onClick={() => handleSendQuickKey('Delete', 'Delete')}
                  aria-label="Delete"
                  title="Send Delete"
                >
                  Del
                </button>

                <button
                  type="button"
                  className="ag-agg-touch-btn mono"
                  onMouseDown={(e) => e.preventDefault()}
                  onClick={() => handleSendQuickKey('Home', 'Home')}
                  aria-label="Home key"
                  title="Send Home key"
                >
                  Home
                </button>

                <button
                  type="button"
                  className="ag-agg-touch-btn mono"
                  onMouseDown={(e) => e.preventDefault()}
                  onClick={() => handleSendQuickKey('End', 'End')}
                  aria-label="End key"
                  title="Send End key"
                >
                  End
                </button>

                <button
                  type="button"
                  className="ag-agg-touch-btn mono"
                  onMouseDown={(e) => e.preventDefault()}
                  onClick={() => handleSendQuickKey('ArrowLeft', 'ArrowLeft')}
                  aria-label="Arrow Left"
                  title="Send Left Arrow"
                >
                  ←
                </button>

                <button
                  type="button"
                  className="ag-agg-touch-btn mono"
                  onMouseDown={(e) => e.preventDefault()}
                  onClick={() => handleSendQuickKey('ArrowUp', 'ArrowUp')}
                  aria-label="Arrow Up"
                  title="Send Up Arrow"
                >
                  ↑
                </button>

                <button
                  type="button"
                  className="ag-agg-touch-btn mono"
                  onMouseDown={(e) => e.preventDefault()}
                  onClick={() => handleSendQuickKey('ArrowDown', 'ArrowDown')}
                  aria-label="Arrow Down"
                  title="Send Down Arrow"
                >
                  ↓
                </button>

                <button
                  type="button"
                  className="ag-agg-touch-btn mono"
                  onMouseDown={(e) => e.preventDefault()}
                  onClick={() => handleSendQuickKey('ArrowRight', 'ArrowRight')}
                  aria-label="Arrow Right"
                  title="Send Right Arrow"
                >
                  →
                </button>

                <button
                  type="button"
                  className={`ag-agg-touch-btn${touchMode === 'trackpad' ? ' active' : ''}`}
                  onClick={handleToggleTouchMode}
                >
                  {touchMode === 'trackpad' ? 'Trackpad' : 'Touch'}
                </button>

                {zoomState.scale > 1.02 && (
                  <button type="button" className="ag-agg-touch-btn active" onClick={resetZoom}>
                    Reset Zoom
                  </button>
                )}
              </div>

              {/* Pinned Right-Thumb Backspace Button */}
              <button
                type="button"
                className="ag-agg-touch-backspace-btn mono"
                onMouseDown={(e) => e.preventDefault()}
                onClick={() => handleSendQuickKey('Backspace', 'Backspace')}
                aria-label="Backspace"
                title="Send Backspace"
              >
                ⌫
              </button>
            </>
          )}
        </div>
      )}
    </div>
  )
}

/* ==========================================================================
   Sub-component 3: One-Time Guest Access Link Modal (Owner Share + Revoke)
   ========================================================================== */
interface GuestInviteModalProps {
  host: AggregateHostDevice | null
  engine: AgnostrEngine
  onClose: () => void
  onPlaySound?: (cue: SoundCue) => void
}

const GuestInviteModal: React.FC<GuestInviteModalProps> = ({
  host,
  engine,
  onClose,
  onPlaySound,
}) => {
  const { aggregate } = engine
  const [ttlMinutes, setTtlMinutes] = useState<number>(15)
  const [viewOnly, setViewOnly] = useState(false)
  const [creating, setCreating] = useState(false)
  const [copiedId, setCopiedId] = useState<string | null>(null)
  const [nowMs, setNowMs] = useState<number>(() => Date.now())
  const copiedTimerRef = useRef<number | null>(null)

  useBackHandler(Boolean(host), onClose)

  useEffect(() => {
    if (!host) return
    setNowMs(Date.now())
    const tick = window.setInterval(() => setNowMs(Date.now()), 1000)
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault()
        onClose()
      }
    }
    window.addEventListener('keydown', onKey)
    return () => {
      window.clearInterval(tick)
      window.removeEventListener('keydown', onKey)
      if (copiedTimerRef.current !== null) {
        window.clearTimeout(copiedTimerRef.current)
        copiedTimerRef.current = null
      }
    }
  }, [host, onClose])

  if (!host || typeof document === 'undefined') return null

  const displayName = host.customLabel || host.name
  const invites = aggregate.guestInvitesByHost[host.hostPubkey] ?? []
  const hasLiveInvite = invites.some(
    (inv) =>
      inv.status === 'claimed' ||
      inv.status === 'creating' ||
      (inv.status === 'active' && inv.expiresAt > nowMs)
  )
  const canGenerate = host.online && host.supportsGuestInvite && !creating

  const markCopiedTemporarily = (inviteId: string, durationMs: number) => {
    setCopiedId(inviteId)
    if (copiedTimerRef.current !== null) {
      window.clearTimeout(copiedTimerRef.current)
    }
    copiedTimerRef.current = window.setTimeout(() => {
      copiedTimerRef.current = null
      setCopiedId((cur) => (cur === inviteId ? null : cur))
    }, durationMs)
  }

  const handleGenerate = async () => {
    if (!canGenerate) return
    onPlaySound?.('click')
    setCreating(true)
    try {
      const created = await aggregate.createGuestInvite(host.hostPubkey, { ttlMinutes, viewOnly })
      if (created?.url) {
        const ok = await copyTextSafe(created.url)
        if (ok) {
          markCopiedTemporarily(created.inviteId, 2500)
          engine.pushToast('success', 'One-time link copied to clipboard')
        } else {
          engine.pushToast(
            'info',
            'One-time link ready',
            'Tap Copy to copy the link to your clipboard.'
          )
        }
      }
    } finally {
      setCreating(false)
    }
  }

  const handleCopyInvite = async (invite: AggregateGuestInviteLink) => {
    const ok = await copyTextSafe(invite.url)
    if (ok) {
      onPlaySound?.('click')
      markCopiedTemporarily(invite.inviteId, 2000)
      engine.pushToast('success', 'One-time link copied')
    } else {
      engine.pushToast('error', 'Clipboard copy failed')
    }
  }

  const handleShareInvite = async (invite: AggregateGuestInviteLink) => {
    if (typeof navigator === 'undefined' || !navigator.share) return
    try {
      await navigator.share({
        title: `One-time Aggregate invite for ${displayName}`,
        text: invite.url,
      })
    } catch {
      // User dismissed share sheet
    }
  }

  const modalEl = (
    <div
      className="ag-agg-modal-backdrop"
      role="presentation"
      data-no-swipe="true"
      onClick={onClose}
    >
      <div
        className="ag-agg-modal ag-agg-guest-modal"
        role="dialog"
        aria-modal="true"
        aria-label={`One-Time Guest Link for ${displayName}`}
        onClick={(e) => e.stopPropagation()}
      >
        <header className="ag-agg-modal-head">
          <div className="ag-agg-modal-title-wrap">
            <span className="ag-agg-modal-icon" aria-hidden="true">
              <Link2 size={17} />
            </span>
            <div>
              <h2 className="ag-agg-modal-title">Guest link</h2>
              <p className="ag-agg-modal-sub">
                {displayName} · One use
              </p>
            </div>
          </div>
          <button
            type="button"
            className="ag-agg-icon-btn"
            onClick={onClose}
            aria-label="Close guest link modal"
          >
            <X size={16} />
          </button>
        </header>

        <div className="ag-agg-modal-body">
          {!host.online ? (
            <div className="ag-agg-perm-warn" role="note">
              <AlertTriangle size={14} aria-hidden="true" />
              <span>
                Bring {displayName} online to create a link.
              </span>
            </div>
          ) : !host.supportsGuestInvite ? (
            <div className="ag-agg-perm-warn" role="note">
              <AlertTriangle size={14} aria-hidden="true" />
              <span>
                Update {displayName} to v{aggregate.latestHostVersion} to share a link.
              </span>
            </div>
          ) : null}

          <section className="ag-agg-install-card">
            <div className="ag-agg-guest-form-row">
              <div className="ag-agg-guest-field">
                <span className="ag-agg-field-label">Expires in</span>
                <div className="ag-agg-os-tabs" role="group" aria-label="Link expiration">
                  {GUEST_INVITE_TTLS.map((opt) => (
                    <button
                      key={opt.minutes}
                      type="button"
                      aria-pressed={ttlMinutes === opt.minutes}
                      className={`ag-agg-os-tab${ttlMinutes === opt.minutes ? ' active' : ''}`}
                      onClick={() => {
                        onPlaySound?.('click')
                        setTtlMinutes(opt.minutes)
                      }}
                    >
                      {opt.label}
                    </button>
                  ))}
                </div>
              </div>

              <label className="ag-agg-checkbox-row">
                <input
                  type="checkbox"
                  checked={viewOnly}
                  onChange={(e) => setViewOnly(e.target.checked)}
                />
                <span>View only</span>
              </label>
            </div>

            <button
              type="button"
              className="ag-agg-btn primary"
              disabled={!canGenerate}
              onClick={() => void handleGenerate()}
            >
              {creating ? (
                <RefreshCw size={14} className="ag-spin" aria-hidden="true" />
              ) : (
                <Link2 size={14} aria-hidden="true" />
              )}
              <span>
                {creating
                  ? 'Generating…'
                  : hasLiveInvite
                    ? 'Replace and copy link'
                    : 'Create and copy link'}
              </span>
            </button>
            <p className="ag-agg-install-hint">
              {viewOnly ? 'Guests can only view the screen.' : 'Guests can control this device.'}
              {hasLiveInvite && ' Replacing the link ends existing guest access.'}
            </p>
          </section>

          {invites.length > 0 && (
            <div className="ag-agg-invite-list">
              {invites.map((invite) => {
                const isExpired = invite.status === 'active' && invite.expiresAt <= nowMs
                const isWaiting = invite.status === 'active' && !isExpired
                const isClaimed = invite.status === 'claimed'
                const statusLabel = formatGuestInviteStatus(invite, nowMs)
                const statusClass = isClaimed
                  ? 'is-claimed'
                  : isWaiting
                    ? 'is-active'
                    : invite.status === 'error'
                      ? 'is-error'
                      : 'is-muted'

                return (
                  <div key={invite.inviteId} className="ag-agg-invite-item">
                    <div className="ag-agg-invite-head">
                      <div className="ag-agg-invite-badges">
                        <span className={`ag-agg-invite-status ${statusClass}`}>{statusLabel}</span>
                        <span className="ag-agg-meta-chip">
                          {invite.viewOnly ? 'View Only' : 'Full Control'}
                        </span>
                        {(isWaiting || invite.status === 'creating') && (
                          <span className="ag-agg-meta-chip mono tabular">
                            {formatCountdown(invite.expiresAt, nowMs)}
                          </span>
                        )}
                      </div>
                      <div className="ag-agg-invite-actions">
                        {(isWaiting || invite.status === 'creating') && (
                          <>
                            <button
                              type="button"
                              className="ag-agg-btn primary sm"
                              onClick={() => void handleCopyInvite(invite)}
                            >
                              {copiedId === invite.inviteId ? (
                                <Check size={12} />
                              ) : (
                                <Copy size={12} />
                              )}
                              <span>{copiedId === invite.inviteId ? 'Copied' : 'Copy link'}</span>
                            </button>
                            {typeof navigator !== 'undefined' &&
                              typeof navigator.share === 'function' && (
                                <button
                                  type="button"
                                  className="ag-agg-btn sm"
                                  onClick={() => void handleShareInvite(invite)}
                                  aria-label="Share one-time link"
                                >
                                  <Share2 size={12} />
                                </button>
                              )}
                            <button
                              type="button"
                              className="ag-agg-btn danger sm"
                              onClick={() => {
                                onPlaySound?.('click')
                                void aggregate.revokeGuestInvite(host.hostPubkey, invite.inviteId)
                              }}
                            >
                              Revoke link
                            </button>
                          </>
                        )}
                        {isClaimed && invite.sessionId && (
                          <button
                            type="button"
                            className="ag-agg-btn danger sm"
                            onClick={() => {
                              onPlaySound?.('click')
                              void aggregate.disconnectGuestSession(
                                host.hostPubkey,
                                invite.sessionId!
                              )
                            }}
                          >
                            <Power size={12} />
                            <span>End guest session</span>
                          </button>
                        )}
                      </div>
                    </div>

                    {(isWaiting || invite.status === 'creating') && (
                      <pre className="ag-agg-code mono ag-agg-invite-url">
                        <code>{invite.url}</code>
                      </pre>
                    )}

                    {invite.status === 'error' && invite.error && (
                      <p className="ag-agg-form-error">{invite.error}</p>
                    )}
                  </div>
                )
              })}
            </div>
          )}
        </div>
      </div>
    </div>
  )

  return createPortal(modalEl, document.body)
}

function AggregateDialog({ title, children, onClose }: {
  title: string
  children: React.ReactNode
  onClose: () => void
}) {
  const ref = useRef<HTMLDialogElement>(null)
  useBackHandler(true, onClose)
  useEffect(() => {
    const dialog = ref.current!
    dialog.showModal()
    dialog.querySelector('input')?.focus()
    return () => dialog.close()
  }, [])

  return (
    <dialog ref={ref} className="ag-agg-dialog" aria-label={title} data-no-swipe="true"
      onCancel={(e) => { e.preventDefault(); onClose() }}
      onClick={(e) => { if (e.target === ref.current) onClose() }}>
      <div className="ag-agg-dialog-body">
        <div className="ag-agg-manual-head">
          <h2>{title}</h2>
          <button type="button" className="ag-agg-icon-btn" onClick={onClose} aria-label="Close">
            <X size={18} />
          </button>
        </div>
        {children}
      </div>
    </dialog>
  )
}

export const AggregateView: React.FC<AggregateViewProps> = ({
  engine,
  isMobileViewport = false,
  onPlaySound,
}) => {
  const { aggregate } = engine
  const [cloudOpen, setCloudOpen] = useState(false)
  const [cloudBusy, setCloudBusy] = useState(false)
  const [setupOpen, setSetupOpen] = useState(false)
  const [manualPairOpen, setManualPairOpen] = useState(false)
  const [expandedHost, setExpandedHost] = useState<string | null>(null)
  const [updatesOpen, setUpdatesOpen] = useState(false)
  const [manualNpub, setManualNpub] = useState('')
  const [manualLabel, setManualLabel] = useState('')
  const [manualError, setManualError] = useState<string | null>(null)
  const [manualBusy, setManualBusy] = useState(false)
  const [renamingPk, setRenamingPk] = useState<string | null>(null)
  const [renameDraft, setRenameDraft] = useState('')
  const [confirmRemovePk, setConfirmRemovePk] = useState<string | null>(null)
  const [copiedNpubPk, setCopiedNpubPk] = useState<string | null>(null)
  const [manualUpgradeHost, setManualUpgradeHost] = useState<AggregateHostDevice | null>(null)
  const [copiedManualUpgrade, setCopiedManualUpgrade] = useState(false)
  const [sshHostPk, setSshHostPk] = useState<string | null>(null)
  const sshHost = aggregate.hosts.find(host => host.hostPubkey === sshHostPk && host.authorized)
  const [guestInviteHostPk, setGuestInviteHostPk] = useState<string | null>(null)
  const [joinLinkOpen, setJoinLinkOpen] = useState(false)
  const [joinLinkDraft, setJoinLinkDraft] = useState('')
  const [joinLinkError, setJoinLinkError] = useState<string | null>(null)
  const [androidDeviceName, setAndroidDeviceName] = useState<string>(
    () => aggregate.androidHost.deviceName || 'My Android Phone'
  )
  const [androidDeviceNameEdited, setAndroidDeviceNameEdited] = useState(false)
  const [androidHostBusy, setAndroidHostBusy] = useState(false)
  const [dashboardNowMs, setDashboardNowMs] = useState<number>(() => Date.now())

  const isTouchClient = useMemo(
    () => isMobileViewport || detectCoarsePointer(),
    [isMobileViewport]
  )

  useEffect(() => {
    if (!androidDeviceNameEdited && aggregate.androidHost.deviceName) {
      setAndroidDeviceName(aggregate.androidHost.deviceName)
    }
  }, [aggregate.androidHost.deviceName, androidDeviceNameEdited])

  const hasLiveInviteTimers = Boolean(
    aggregate.incomingGuestInvite ||
      Object.values(aggregate.guestInvitesByHost).some((list) =>
        list.some((i) => i.status === 'active' || i.status === 'creating')
      )
  )

  useEffect(() => {
    if (!hasLiveInviteTimers) return
    setDashboardNowMs(Date.now())
    const tick = window.setInterval(() => setDashboardNowMs(Date.now()), 1000)
    return () => window.clearInterval(tick)
  }, [hasLiveInviteTimers])

  useBackHandler(cloudOpen && !aggregate.activeSession, () => {
    if (!cloudBusy) setCloudOpen(false)
  })
  useBackHandler(Boolean(manualUpgradeHost), () => setManualUpgradeHost(null))

  useEffect(() => {
    if (!manualUpgradeHost) return
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault()
        setManualUpgradeHost(null)
      }
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [manualUpgradeHost])

  // Activate Aggregate signaling & presence discovery on workspace mount
  useEffect(() => {
    aggregate.activate()
  }, [aggregate])

  const sortedHosts = useMemo(() => {
    return [...aggregate.hosts].sort((a, b) => {
      if (a.online !== b.online) return a.online ? -1 : 1
      const nameA = (a.customLabel || a.name).trim()
      const nameB = (b.customLabel || b.name).trim()
      const byName = nameA.localeCompare(nameB, undefined, { sensitivity: 'base', numeric: true })
      if (byName !== 0) return byName
      return a.hostPubkey.localeCompare(b.hostPubkey)
    })
  }, [aggregate.hosts])

  // Keep setup hidden while a known local host is offline or restarting.
  const hasLocalHost =
    sortedHosts.some((host) => host.isLocalMachine) ||
    aggregate.pendingHosts.some((host) => host.isLocalMachine) ||
    aggregate.androidHost.enabled
  const checkingLocal = useLocalComputerCheck(engine)
  const showSetup = !hasLocalHost && checkingLocal.length === 0

  const outdatedHosts = useMemo(
    () => sortedHosts.filter((h) => h.updateAvailable),
    [sortedHosts]
  )
  const remoteUpdatableOnlineHosts = useMemo(
    () => outdatedHosts.filter((h) => h.online && h.supportsRemoteUpdate),
    [outdatedHosts]
  )
  const legacyOutdatedHosts = useMemo(
    () => outdatedHosts.filter((h) => !h.supportsRemoteUpdate),
    [outdatedHosts]
  )
  const activeUpdatingHosts = useMemo(
    () => sortedHosts.filter((h) => isActiveUpdatePhase(h.updateState?.phase)),
    [sortedHosts]
  )
  const anyHostUpdating = activeUpdatingHosts.length > 0

  const handleUpdateHost = async (host: AggregateHostDevice) => {
    onPlaySound?.('click')
    if (!host.supportsRemoteUpdate) {
      setManualUpgradeHost(host)
      return
    }
    const res = await aggregate.updateHost(host.hostPubkey)
    if (!res.ok && res.mode === 'manual') {
      setManualUpgradeHost(host)
    } else if (!res.ok && res.error) {
      engine.pushToast('error', 'Update failed', res.error)
    }
  }

  const handleBannerPrimaryUpdate = async () => {
    onPlaySound?.('click')
    if (remoteUpdatableOnlineHosts.length > 0) {
      await aggregate.updateAllOutdatedHosts()
      return
    }
    if (legacyOutdatedHosts.length > 0) {
      setManualUpgradeHost(legacyOutdatedHosts[0])
      return
    }
    if (outdatedHosts.length > 0) {
      setManualUpgradeHost(outdatedHosts[0])
    }
  }

  const handleCopyManualUpgrade = async (cmd: string) => {
    const ok = await copyTextSafe(cmd)
    if (ok) {
      onPlaySound?.('click')
      setCopiedManualUpgrade(true)
      engine.pushToast('success', 'Upgrade command copied')
      window.setTimeout(() => setCopiedManualUpgrade(false), 2000)
    } else {
      engine.pushToast('error', 'Clipboard copy failed')
    }
  }

  const handleManualPairSubmit = async (e: React.FormEvent) => {
    e.preventDefault()
    if (!manualNpub.trim() || manualBusy) return
    setManualBusy(true)
    setManualError(null)
    try {
      const res = await aggregate.addHostByNpub(manualNpub.trim(), manualLabel.trim() || undefined)
      if (res.ok) {
        onPlaySound?.('click')
        setManualNpub('')
        setManualLabel('')
        setManualPairOpen(false)
        engine.pushToast('success', 'Computer authorized')
      } else {
        setManualError(res.error || 'Invalid host npub or hex public key.')
      }
    } finally {
      setManualBusy(false)
    }
  }

  const toggleDevice = (key: string) => {
    setRenamingPk(null)
    setConfirmRemovePk(null)
    setExpandedHost((prev) => prev === key ? null : key)
  }

  const handleStartRename = (host: AggregateHostDevice) => {
    onPlaySound?.('click')
    setRenamingPk(host.hostPubkey)
    setRenameDraft(host.customLabel || host.name)
    setConfirmRemovePk(null)
  }

  const handleCommitRename = async (host: AggregateHostDevice) => {
    const clean = renameDraft.trim()
    setRenamingPk(null)
    const currentCustom = (host.customLabel ?? '').trim()
    if (clean === currentCustom) return
    if (!currentCustom && (!clean || clean === host.name.trim())) return
    await aggregate.renameHost(host.hostPubkey, clean)
    onPlaySound?.('click')
  }

  const handleConnect = (hostPubkey: string) => {
    onPlaySound?.('click')
    const chosen = aggregate.settings.preferredDisplayByHost[hostPubkey]
    void aggregate.connectToHost(hostPubkey, chosen)
  }

  const handleConnectSecondMonitor = (hostPubkey: string) => {
    onPlaySound?.('click')
    const matchScreenSpec = computeMatchThisScreenSpec()
    void aggregate.connectToHost(hostPubkey, undefined, {
      viewOnly: true,
      createVirtualDisplay: matchScreenSpec,
    })
  }

  const handleCopyHostNpub = async (host: AggregateHostDevice) => {
    const ok = await copyTextSafe(host.hostNpub)
    if (ok) {
      onPlaySound?.('click')
      setCopiedNpubPk(host.hostPubkey)
      window.setTimeout(() => setCopiedNpubPk((cur) => (cur === host.hostPubkey ? null : cur)), 1800)
    }
  }

  const handleJoinLinkSubmit = (e: React.FormEvent) => {
    e.preventDefault()
    const raw = joinLinkDraft.trim()
    if (!raw) return
    const res = aggregate.consumeGuestInviteUrl(raw)
    if (res.ok) {
      onPlaySound?.('click')
      setJoinLinkDraft('')
      setJoinLinkError(null)
      setJoinLinkOpen(false)
    } else {
      setJoinLinkError(res.error || 'Invalid or expired one-time invite link.')
    }
  }

  const handleToggleAndroidHost = async () => {
    if (androidHostBusy) return
    onPlaySound?.('click')
    setAndroidHostBusy(true)
    try {
      if (aggregate.androidHost.capturing) {
        await aggregate.stopAndroidHost()
      } else {
        const res = await aggregate.startAndroidHost(androidDeviceName.trim() || undefined)
        if (!res.ok && res.error) {
          engine.pushToast('error', 'Android hosting failed', res.error)
        }
      }
    } finally {
      setAndroidHostBusy(false)
    }
  }

  const guestInviteHost = guestInviteHostPk
    ? aggregate.hosts.find((h) => h.hostPubkey === guestInviteHostPk) ?? null
    : null

  // Full-stage P2P Remote Desktop Viewer when a session is active
  if (aggregate.activeSession) {
    return (
      <RemoteDesktopViewer
        engine={engine}
        isMobileViewport={isMobileViewport}
        isTouchClient={isTouchClient}
        onPlaySound={onPlaySound}
      />
    )
  }

  const setupButton = showSetup && (
    <button type="button" className="ag-agg-btn primary ag-agg-setup-btn" aria-label="Set up a computer"
      onClick={() => { onPlaySound?.('click'); setSetupOpen(true) }}>
      <Plus size={17} aria-hidden="true" />Set up
    </button>
  )
  const pairButton = (
    <button type="button" className="ag-agg-btn ag-agg-pair-btn" aria-haspopup="dialog"
      onClick={() => { onPlaySound?.('click'); setManualError(null); setManualPairOpen(true) }}>
      <KeyRound size={16} aria-hidden="true" />Pair by key
    </button>
  )
  const refreshButton = (
    <button type="button" className="ag-agg-icon-btn" disabled={aggregate.refreshing}
      onClick={() => { onPlaySound?.('click'); aggregate.refreshHosts() }}
      aria-label="Refresh computers" title="Refresh computers">
      <RefreshCw size={16} className={aggregate.refreshing ? 'ag-spin' : undefined} aria-hidden="true" />
    </button>
  )

  const renderComputers = () => {
    return (
      <div key="computers" className="ag-agg-scroll">
        <div className="ag-agg-container">
          {/* Incoming One-Time Guest Invite Card */}
          {aggregate.incomingGuestInvite && (() => {
            const invite = aggregate.incomingGuestInvite
            const isExpired = invite.expiresAt <= dashboardNowMs
            return (
              <section
                className="ag-agg-incoming-invite"
                role="region"
                aria-label="Guest invitation"
              >
                <div className="ag-agg-incoming-invite-left">
                  <span className="ag-agg-update-banner-icon" aria-hidden="true">
                    <Link2 size={16} />
                  </span>
                  <div className="ag-agg-incoming-invite-copy">
                    <div className="ag-agg-incoming-invite-head">
                      <strong>{invite.hostName}</strong>
                      <span className="ag-agg-local-badge">
                        {invite.viewOnly ? 'View Only' : 'Full Control'}
                      </span>
                      <span className="ag-agg-meta-chip mono tabular">
                        {isExpired ? 'Expired' : formatCountdown(invite.expiresAt, dashboardNowMs)}
                      </span>
                    </div>
                  </div>
                </div>
                <div className="ag-agg-update-banner-actions">
                  <button
                    type="button"
                    className="ag-agg-btn primary sm"
                    disabled={isExpired}
                    onClick={() => {
                      onPlaySound?.('click')
                      void aggregate.connectWithGuestInvite(invite)
                    }}
                  >
                    <Play size={13} aria-hidden="true" />
                    <span>{isExpired ? 'Expired' : 'Connect'}</span>
                  </button>
                  <button
                    type="button"
                    className="ag-agg-btn sm"
                    onClick={() => {
                      onPlaySound?.('click')
                      aggregate.dismissIncomingGuestInvite()
                    }}
                  >
                    <X size={13} aria-hidden="true" />
                    <span>Dismiss</span>
                  </button>
                </div>
              </section>
            )
          })()}

          {/* Share This Android Device Card (Capacitor Android Host Runtime) */}
          {aggregate.androidHost.supported && (
            <section className="ag-agg-android-host-card" aria-label="Share This Android Device">
              <div className="ag-agg-android-host-head">
                <div className="ag-agg-android-host-title-wrap">
                  <span className="ag-agg-device-icon" aria-hidden="true">
                    <Smartphone size={18} />
                  </span>
                  <div>
                    <div className="ag-agg-device-title-row">
                      <h2 className="ag-agg-device-name">Share this phone</h2>
                      <span
                        className={`ag-agg-android-status-pill${
                          aggregate.androidHost.capturing ? ' is-live' : ''
                        }`}
                      >
                        <span
                          className={`ag-agg-status-dot${
                            aggregate.androidHost.capturing ? ' online' : ' offline'
                          }`}
                          aria-hidden="true"
                        />
                        <span>{aggregate.androidHost.capturing ? 'Hosting' : 'Ready'}</span>
                      </span>
                      {aggregate.androidHost.capturing &&
                        aggregate.androidHost.activeClientCount > 0 && (
                          <span className="ag-agg-local-badge tabular">
                            {aggregate.androidHost.activeClientCount} connected
                          </span>
                        )}
                    </div>
                    <p className="ag-agg-android-host-sub">Your devices and invited guests can access this screen.</p>
                  </div>
                </div>
              </div>

              <div className="ag-agg-android-host-controls">
                <label className="ag-agg-field">
                  <span className="ag-agg-field-label">Device name</span>
                  <input
                    type="text"
                    className="ag-agg-input"
                    value={androidDeviceName}
                    onChange={(e) => {
                      setAndroidDeviceName(e.target.value)
                      setAndroidDeviceNameEdited(true)
                    }}
                    maxLength={48}
                    placeholder="My Android Phone"
                    disabled={aggregate.androidHost.capturing}
                  />
                </label>

                <button
                  type="button"
                  className={`ag-agg-btn ${aggregate.androidHost.capturing ? 'danger' : 'primary'}`}
                  disabled={androidHostBusy}
                  onClick={() => void handleToggleAndroidHost()}
                >
                  {androidHostBusy ? (
                    <RefreshCw size={14} className="ag-spin" aria-hidden="true" />
                  ) : aggregate.androidHost.capturing ? (
                    <Power size={14} aria-hidden="true" />
                  ) : (
                    <Play size={14} aria-hidden="true" />
                  )}
                  <span>
                    {aggregate.androidHost.capturing
                      ? 'Stop hosting'
                      : 'Start hosting'}
                  </span>
                </button>

                {aggregate.androidHost.activeClientCount > 0 && (
                  <button
                    type="button"
                    className="ag-agg-btn danger ag-agg-end-session-btn"
                    onClick={() => {
                      onPlaySound?.('click')
                      aggregate.disconnectAndroidHostSession()
                    }}
                    title="Disconnect the active remote viewer from this Android device"
                  >
                    <Power size={14} aria-hidden="true" />
                    <span>End session</span>
                  </button>
                )}
              </div>

              <div className="ag-agg-android-perms">
                <div className="ag-agg-android-perm-row">
                  <span className="ag-agg-android-perm-label">Screen Capture</span>
                  <span
                    className={`ag-agg-android-perm-state${
                      aggregate.androidHost.capturing ? ' is-ok' : ''
                    }`}
                  >
                    {aggregate.androidHost.capturing
                      ? aggregate.androidHost.width > 0 && aggregate.androidHost.height > 0
                        ? `Active (${aggregate.androidHost.width}×${aggregate.androidHost.height})`
                        : 'Active'
                      : 'Starts on tap'}
                  </span>
                </div>

                <div className="ag-agg-android-perm-row">
                  <span className="ag-agg-android-perm-label">
                    Touch control
                  </span>
                  <div className="ag-agg-android-perm-right">
                    <span
                      className={`ag-agg-android-perm-state${
                        aggregate.androidHost.accessibilityEnabled ? ' is-ok' : ' is-warn'
                      }`}
                    >
                      {aggregate.androidHost.accessibilityEnabled ? 'Enabled' : 'Not enabled'}
                    </span>
                    {!aggregate.androidHost.accessibilityEnabled && (
                      <button
                        type="button"
                        className="ag-agg-btn sm"
                        onClick={() => {
                          onPlaySound?.('click')
                          void aggregate.openAndroidAccessibilitySettings()
                        }}
                      >
                        Open settings
                      </button>
                    )}
                    <button
                      type="button"
                      className="ag-agg-icon-btn"
                      onClick={() => {
                        onPlaySound?.('click')
                        void aggregate.refreshAndroidHostStatus()
                      }}
                      aria-label="Refresh Android permission status"
                      title="Refresh permission status"
                    >
                      <RefreshCw size={13} />
                    </button>
                  </div>
                </div>
              </div>

              {aggregate.androidHost.error && (
                <p className="ag-agg-form-error">{aggregate.androidHost.error}</p>
              )}
            </section>
          )}
          {/* Pending Authorization Requests */}
          {aggregate.pendingHosts.length > 0 && (
            <section className="ag-agg-section" aria-label="Pending computer authorization requests">
              <div className="ag-agg-section-head">
                <h2 className="ag-agg-section-title">
                  <ShieldCheck size={14} aria-hidden="true" />
                  <span>Pairing requests ({aggregate.pendingHosts.length})</span>
                </h2>
              </div>
              <div className="ag-agg-pending-list">
                {aggregate.pendingHosts.map((host) => (
                  <div key={host.hostPubkey} className="ag-agg-pending-card">
                    <div className="ag-agg-pending-info">
                      <div className="ag-agg-device-title-row">
                        <strong>{host.name}</strong>
                        <span className="ag-agg-os-badge">{formatOsLabel(host.os)}</span>
                      </div>
                      <span className="ag-agg-npub mono">{shortPubkey(host.hostNpub, 12, 8)}</span>
                    </div>
                    <div className="ag-agg-pending-actions">
                      <button
                        type="button"
                        className="ag-agg-btn primary sm"
                        onClick={() => {
                          onPlaySound?.('click')
                          void aggregate.authorizeHost(host.hostPubkey)
                        }}
                      >
                        <Check size={13} />
                        <span>Approve</span>
                      </button>
                      <button
                        type="button"
                        className="ag-agg-btn sm"
                        onClick={() => {
                          onPlaySound?.('click')
                          void aggregate.removeHost(host.hostPubkey)
                        }}
                      >
                        <X size={13} />
                        <span>Dismiss</span>
                      </button>
                    </div>
                  </div>
                ))}
              </div>
            </section>
          )}

          {sortedHosts.length === 0 ? (
            <section className="ag-agg-empty">
              <ComputerIcon pair />
              <h2>{checkingLocal.length ? 'Checking computers…' : 'No computers yet'}</h2>
              <div className="ag-agg-empty-actions">{setupButton}{pairButton}</div>
            </section>
          ) : (
            <section className="ag-agg-section" aria-label="Authorized computers">
              <div className="ag-agg-toolbar">
                <div className="ag-agg-count">
                  <span>{aggregate.onlineAuthorizedCount} of {sortedHosts.length} online</span>
                  {refreshButton}
                </div>
                <div className="ag-agg-tools">
                  {outdatedHosts.length > 0 && (
                    <button type="button" className="ag-agg-btn ag-agg-updates"
                      aria-expanded={updatesOpen} aria-controls="ag-agg-updates"
                      onClick={() => setUpdatesOpen(!updatesOpen)}>
                      {anyHostUpdating ? <RefreshCw size={15} className="ag-spin" /> : <Download size={15} />}
                      {outdatedHosts.length === 1 ? '1 update' : `${outdatedHosts.length} updates`}
                    </button>
                  )}
                  {pairButton}
                </div>
              </div>
              {outdatedHosts.length > 0 && (
                <div className="ag-agg-update-banner" id="ag-agg-updates" hidden={!updatesOpen}>
                  <div>
                    <strong>Host v{aggregate.latestHostVersion} · {outdatedHosts.map(h => h.customLabel || h.name).join(', ')}</strong>
                    <p>{remoteUpdatableOnlineHosts.length
                      ? 'Updating restarts the host and ends active sessions.'
                      : legacyOutdatedHosts.length ? 'Run the command on the older host.' : 'Go online for remote updates.'}</p>
                  </div>
                  <div className="ag-agg-update-banner-actions">
                    <button type="button" className="ag-agg-btn primary sm"
                      disabled={anyHostUpdating} onClick={() => void handleBannerPrimaryUpdate()}>
                      {anyHostUpdating ? 'Updating…' : remoteUpdatableOnlineHosts.length > 1
                        ? `Update ${remoteUpdatableOnlineHosts.length} online` :
                          remoteUpdatableOnlineHosts.length === 1 ? 'Update' : 'Manual update'}
                    </button>
                    {remoteUpdatableOnlineHosts.length > 0 && legacyOutdatedHosts.length > 0 && (
                      <button type="button" className="ag-agg-btn sm" onClick={() => setManualUpgradeHost(legacyOutdatedHosts[0])}>
                        Manual update
                      </button>
                    )}
                  </div>
                </div>
              )}

              <div className="ag-agg-grid">
                {sortedHosts.map((host) => {
                  const displayName = host.customLabel || host.name
                  const primaryDisplay =
                    host.displays.find((d) => d.isPrimary) ?? host.displays[0] ?? null
                  const selectedDisplayIdx = Math.min(
                    aggregate.settings.preferredDisplayByHost[host.hostPubkey] ?? 0,
                    Math.max(0, host.displays.length - 1)
                  )
                  const isRenaming = renamingPk === host.hostPubkey
                  const isConfirmingRemove = confirmRemovePk === host.hostPubkey
                  const isAndroidCard = host.os === 'android'
                  const expanded = expandedHost === host.hostPubkey
                  const hostInvites = aggregate.guestInvitesByHost[host.hostPubkey] ?? []
                  const hasClaimedGuest = hostInvites.some((i) => i.status === 'claimed')
                  const hasActiveInvite = hostInvites.some(
                    (i) => i.status === 'active' && i.expiresAt > dashboardNowMs
                  )
                  const status = !host.online ? 'Offline' : hasClaimedGuest ? 'Guest connected' :
                    host.busy ? 'In session' : hasActiveInvite ? 'Guest link active' : 'Online'
                  const deviceInfo = [
                    host.isLocalMachine ? 'This device' : formatOsLabel(host.os),
                    host.online && host.displays.length > 1 && `${host.displays.length} displays`,
                    !host.online && host.lastSeenAt > 0 && formatRelativeSeen(host.lastSeenAt),
                  ].filter(Boolean).join(' · ')
                  const showMacPermWarn =
                    host.os === 'macos' &&
                    host.online &&
                    Boolean(host.screenRecordingMissing || host.accessibilityMissing)

                  return (
                    <article
                      key={host.hostPubkey}
                      className={`ag-agg-device-card${host.online ? ' is-online' : ' is-offline'}${
                        host.isLocalMachine ? ' is-local' : ''
                      }`}
                    >
                      <div className="ag-agg-device-top">
                        <button type="button" className="ag-agg-device-toggle" aria-expanded={expanded}
                          aria-controls={`ag-agg-host-${host.hostPubkey}`} onClick={() => toggleDevice(host.hostPubkey)}>
                          <ComputerIcon phone={isAndroidCard} />
                          <span className="ag-agg-device-head-copy">
                            <span className="ag-agg-device-label">
                              <span className="ag-agg-device-name truncate" title={displayName}>{displayName}</span>
                              {host.updateAvailable && (
                                <span className="ag-agg-update-mark" title={`Update available for ${displayName}`}>
                                  <Download size={14} aria-label="Update available" />
                                </span>
                              )}
                            </span>
                            <span className="ag-agg-device-sub truncate">{deviceInfo}</span>
                          </span>
                          <span className="ag-agg-availability">
                            <span className={`ag-agg-status-dot ${!host.online ? 'offline' : host.busy ? 'busy' : 'online'}`} />
                            <span className="truncate">
                              {status}
                              {host.isLocalMachine && <span className="ag-agg-self"> · This device</span>}
                            </span>
                          </span>
                          <ChevronDown className="ag-agg-chevron" size={18} aria-hidden="true" />
                        </button>
                        <div className="ag-agg-quick-actions">
                          {host.online && !host.busy && !host.isLocalMachine && (
                            <button type="button" className="ag-agg-btn ag-agg-connect-btn"
                              aria-label={`Connect to ${displayName}`} onClick={() => handleConnect(host.hostPubkey)}>
                              Connect
                            </button>
                          )}
                          {host.online && host.busy && (
                            <button
                              type="button"
                              className="ag-agg-btn ag-agg-end-session-btn"
                              onClick={() => {
                                onPlaySound?.('click')
                                void aggregate.endHostSession(host.hostPubkey)
                              }}
                              title={`End the active remote session on ${displayName}`}
                              aria-label={`End active session on ${displayName}`}
                            >
                              <Power size={13} aria-hidden="true" />
                              <span>End<span className="ag-agg-hide-sm"> session</span></span>
                            </button>
                          )}
                        </div>
                      </div>

                      {showMacPermWarn && (
                        <div className="ag-agg-perm-warn" role="status">
                          <AlertTriangle size={14} aria-hidden="true" />
                          <span>
                            Allow Aggregate Host in System Settings → Privacy &amp; Security →{' '}
                            {[host.screenRecordingMissing && 'Screen & System Audio Recording',
                              host.accessibilityMissing && 'Accessibility'].filter(Boolean).join(' and ')}.
                            Then run <code>aggregate-host restart-service</code>.
                          </span>
                        </div>
                      )}

                      {host.updateState && isActiveUpdatePhase(host.updateState.phase) && (
                        <div className="ag-agg-update-progress" role="status" aria-live="polite">
                          <RefreshCw size={13} className="ag-spin" aria-hidden="true" />
                          <span className="ag-agg-update-progress-text">
                            {formatUpdatePhaseLabel(host.updateState)}
                          </span>
                        </div>
                      )}

                      {host.updateState?.phase === 'error' && (
                        <div className="ag-agg-update-progress is-error" role="alert">
                          <span className="ag-agg-update-progress-text">
                            {host.updateState.message || 'Remote update failed.'}
                          </span>
                          <div className="ag-agg-update-err-actions">
                            {host.supportsRemoteUpdate && host.online && (
                              <button
                                type="button"
                                className="ag-agg-btn sm"
                                onClick={() => void handleUpdateHost(host)}
                              >
                                Retry
                              </button>
                            )}
                            <button
                              type="button"
                              className="ag-agg-btn sm"
                              onClick={() => {
                                onPlaySound?.('click')
                                setManualUpgradeHost(host)
                              }}
                            >
                              Manual update
                            </button>
                            <button
                              type="button"
                              className="ag-agg-icon-btn"
                              onClick={() => aggregate.clearHostUpdateError(host.hostPubkey)}
                              aria-label="Dismiss update error"
                              title="Dismiss"
                            >
                              <X size={12} />
                            </button>
                          </div>
                        </div>
                      )}

                      <div className="ag-agg-device-details" id={`ag-agg-host-${host.hostPubkey}`} hidden={!expanded}>
                        {isRenaming ? (
                          <form
                            className="ag-agg-rename-form"
                            onSubmit={(e) => {
                              e.preventDefault()
                              void handleCommitRename(host)
                            }}
                          >
                            <input
                              type="text"
                              className="ag-agg-input sm"
                              value={renameDraft}
                              onChange={(e) => setRenameDraft(e.target.value)}
                              maxLength={48}
                              autoFocus
                              aria-label="Device name"
                            />
                            <button type="submit" className="ag-agg-icon-btn" aria-label="Save name">
                              <Check size={14} />
                            </button>
                            <button
                              type="button"
                              className="ag-agg-icon-btn"
                              onClick={() => setRenamingPk(null)}
                              aria-label="Cancel rename"
                            >
                              <X size={14} />
                            </button>
                          </form>
                        ) : (
                          <div className="ag-agg-device-meta">
                            <span>{formatOsLabel(host.os)}{host.arch && host.arch !== 'unknown' ? ` · ${host.arch}` : ''}</span>
                            {primaryDisplay && host.displays.length === 1 && (
                              <span className="tabular">{primaryDisplay.width}×{primaryDisplay.height}</span>
                            )}
                            {host.version && <span>v{host.version}</span>}
                            <button
                              type="button"
                              className="ag-agg-npub-btn mono"
                              onClick={() => void handleCopyHostNpub(host)}
                              title="Copy host npub"
                            >
                              <span>{shortPubkey(host.hostNpub, 12, 8)}</span>
                              {copiedNpubPk === host.hostPubkey ? (
                                <Check size={11} />
                              ) : (
                                <Copy size={11} />
                              )}
                            </button>
                          </div>
                        )}
                        {isConfirmingRemove ? (
                          <div className="ag-agg-remove-confirm">
                            <span>Revoke access to {displayName}?</span>
                            <div className="ag-agg-remove-btns">
                              <button type="button" className="ag-agg-btn sm" onClick={() => setConfirmRemovePk(null)}>
                                Cancel
                              </button>
                              <button type="button" className="ag-agg-btn danger sm" onClick={() => {
                                onPlaySound?.('click')
                                setConfirmRemovePk(null)
                                setExpandedHost(null)
                                void aggregate.removeHost(host.hostPubkey)
                              }}>Revoke</button>
                            </div>
                          </div>
                        ) : (
                          <div className="ag-agg-device-footer">
                            {host.displays.length > 1 && (
                              <select
                                className="ag-agg-display-select"
                                value={selectedDisplayIdx}
                                onChange={(e) => {
                                  onPlaySound?.('click')
                                  void aggregate.setHostPreferredDisplay(
                                    host.hostPubkey,
                                    Number(e.target.value)
                                  )
                                }}
                                aria-label={`Display for ${displayName}`}
                              >
                                {host.displays.map((d, idx) => (
                                  <option key={`${d.id}-${idx}`} value={idx}>
                                    {idx + 1}. {d.name || `Display ${idx + 1}`} ({d.width}×{d.height})
                                    {d.isPrimary ? ' · Primary' : ''}
                                    {d.isVirtual ? ' · Virtual' : ''}
                                  </option>
                                ))}
                              </select>
                            )}
                            {host.online && !host.isLocalMachine && host.supportsVirtualDisplay && (
                              <button
                                type="button"
                                className="ag-agg-btn sm ag-agg-second-mon-btn"
                                disabled={host.busy}
                                onClick={() => handleConnectSecondMonitor(host.hostPubkey)}
                                title={`Create a wireless extended monitor matched to this screen for ${displayName} (View Only)`}
                                aria-label={`Use as 2nd Monitor for ${displayName}`}
                              >
                                <PlusSquare size={13} aria-hidden="true" />
                                <span>Second monitor</span>
                              </button>
                            )}

                            {host.capabilities.includes('ssh-v1') && (
                              <button type="button" className="ag-agg-btn sm" disabled={!host.online}
                                aria-label={`Manage SSH access to ${displayName}`} onClick={() => setSshHostPk(host.hostPubkey)}>
                                <Terminal size={13} aria-hidden="true" /> SSH
                              </button>
                            )}

                            <button
                              type="button"
                              className="ag-agg-btn sm ag-agg-share-link-btn"
                              onClick={() => {
                                onPlaySound?.('click')
                                setGuestInviteHostPk(host.hostPubkey)
                              }}
                              title={`Generate a one-time guest access link for ${displayName}`}
                              aria-label={`Share one-time link for ${displayName}`}
                            >
                              <Link2 size={13} aria-hidden="true" />
                              <span>Share link</span>
                            </button>

                            {host.updateAvailable && (
                              <button
                                type="button"
                                className="ag-agg-btn sm ag-agg-update-btn"
                                disabled={
                                  isActiveUpdatePhase(host.updateState?.phase) ||
                                  (host.supportsRemoteUpdate && !host.online)
                                }
                                title={
                                  host.supportsRemoteUpdate && !host.online
                                    ? 'Computer must be online to install remotely'
                                    : host.supportsRemoteUpdate
                                      ? `Auto-update ${displayName} to v${aggregate.latestHostVersion}`
                                      : `Show 1-time upgrade command for v${aggregate.latestHostVersion}`
                                }
                                onClick={() => void handleUpdateHost(host)}
                              >
                                {isActiveUpdatePhase(host.updateState?.phase) ? (
                                  <RefreshCw size={12} className="ag-spin" aria-hidden="true" />
                                ) : (
                                  <Download size={12} aria-hidden="true" />
                                )}
                                <span>
                                  {isActiveUpdatePhase(host.updateState?.phase)
                                    ? 'Updating…'
                                    : 'Update'}
                                </span>
                              </button>
                            )}
                            <div className="ag-agg-card-tools">
                              <button type="button" className="ag-agg-icon-btn" onClick={() => handleStartRename(host)}
                                aria-label={`Rename ${displayName}`} title="Rename">
                                <Pencil size={16} />
                              </button>
                              <button type="button" className="ag-agg-icon-btn danger"
                                onClick={() => { setRenamingPk(null); setConfirmRemovePk(host.hostPubkey) }}
                                aria-label={`Revoke ${displayName}`} title="Revoke access">
                                <Trash2 size={16} />
                              </button>
                            </div>
                          </div>
                        )}
                        {host.updateAvailable && host.online && host.supportsRemoteUpdate && (
                          <span className="ag-agg-restart-note">Updating restarts the host and ends active sessions.</span>
                        )}
                      </div>
                    </article>
                  )
                })}
              </div>
            </section>
          )}

        </div>
      </div>
    )
  }

  return (
    <div className={'ag-agg-workspace' + (cloudOpen ? ' is-cloud' : '')} aria-label="Aggregate">
      <header className="ag-agg-header">
        <div className="ag-agg-heading">
          <h1>Aggregate</h1>
          <div className="ag-agg-header-actions">
            {cloudOpen ? (
              <button type="button" className="ag-agg-btn" disabled={cloudBusy}
                onClick={() => engine.torrents.setSharesModalOpen(true)}>
                <Link2 size={17} aria-hidden="true" />File shares
                {engine.torrents.activeShareCount > 0 && <span>{engine.torrents.activeShareCount}</span>}
              </button>
            ) : (
              <>
                {sortedHosts.length === 0 && refreshButton}
                <button type="button" className="ag-agg-btn" aria-haspopup="dialog" aria-label="Join with link"
                  onClick={() => { onPlaySound?.('click'); setJoinLinkError(null); setJoinLinkOpen(true) }}>
                  <Link2 size={17} aria-hidden="true" /><span>Join<span className="ag-agg-hide-sm"> with link</span></span>
                </button>
                {sortedHosts.length > 0 && setupButton}
              </>
            )}
          </div>
        </div>
        <div className="ag-agg-sections" role="group" aria-label="Aggregate sections">
          <button type="button" aria-pressed={!cloudOpen} disabled={cloudBusy}
            onClick={() => setCloudOpen(false)}>
            <ComputerIcon pair />Computers
          </button>
          <button type="button" aria-pressed={cloudOpen} onClick={() => setCloudOpen(true)}>
            <PersonalCloudIcon />Personal Cloud
          </button>
        </div>
      </header>

      {joinLinkOpen && (
        <AggregateDialog title="Join with link" onClose={() => setJoinLinkOpen(false)}>
          <form className="ag-agg-manual-form" onSubmit={handleJoinLinkSubmit}>
            <input
              type="text"
              className="ag-agg-input mono"
              value={joinLinkDraft}
              onChange={(e) => {
                setJoinLinkDraft(e.target.value)
                if (joinLinkError) setJoinLinkError(null)
              }}
              placeholder="Invite link or token"
              aria-label="One-time guest invite link"
              required
            />
            <button
              type="submit"
              className="ag-agg-btn primary"
              disabled={!joinLinkDraft.trim()}
            >
              <Link2 size={14} />
              <span>Open invite</span>
            </button>
          </form>
          {joinLinkError && <p className="ag-agg-form-error">{joinLinkError}</p>}
        </AggregateDialog>
      )}
      {manualPairOpen && (
        <AggregateDialog title="Pair by key" onClose={() => setManualPairOpen(false)}>
          <form className="ag-agg-manual-form" onSubmit={(e) => void handleManualPairSubmit(e)}>
            <input
              type="text"
              className="ag-agg-input mono"
              value={manualNpub}
              onChange={(e) => {
                setManualNpub(e.target.value)
                if (manualError) setManualError(null)
              }}
              placeholder="Host npub or hex key"
              aria-label="Host public key"
              required
            />
            <input
              type="text"
              className="ag-agg-input"
              value={manualLabel}
              onChange={(e) => setManualLabel(e.target.value)}
              placeholder="Device name (optional)"
              maxLength={48}
              aria-label="Optional device label"
            />
            <button
              type="submit"
              className="ag-agg-btn primary"
              disabled={!manualNpub.trim() || manualBusy}
            >
              <Check size={14} />
              <span>{manualBusy ? 'Authorizing…' : 'Authorize computer'}</span>
            </button>
          </form>
          {manualError && <p className="ag-agg-form-error">{manualError}</p>}
        </AggregateDialog>
      )}

      {cloudOpen ? (
        <div key="cloud" className="ag-agg-scroll">
          <div className="ag-agg-container ag-agg-cloud-container">
            <React.Suspense fallback={<p>Opening Personal Cloud…</p>}>
              <PersonalCloud
                key={`${engine.identity.masterPubkey}:${engine.identity.signMode}`}
                engine={engine}
                checkingLocal={checkingLocal}
                onBusyChange={setCloudBusy}
              />
            </React.Suspense>
          </div>
        </div>
      ) : renderComputers()}

      <SetupInstallerModal
        open={setupOpen}
        engine={engine}
        isMobileViewport={isMobileViewport}
        isTouchClient={isTouchClient}
        onClose={() => setSetupOpen(false)}
        onConnectHost={handleConnect}
        onPlaySound={onPlaySound}
      />

      {sshHost && <AggregateSsh key={aggregate.myPubkey + sshHost.hostPubkey}
        host={sshHost} manage={aggregate.manageSsh} onClose={() => setSshHostPk(null)} />}

      {/* One-Time Guest Access Link Modal */}
      <GuestInviteModal
        host={guestInviteHost}
        engine={engine}
        onClose={() => setGuestInviteHostPk(null)}
        onPlaySound={onPlaySound}
      />

      {/* 1-Time Legacy Upgrade Command Modal (for hosts pre-v0.2.0 or error fallback) */}
      {manualUpgradeHost &&
        typeof document !== 'undefined' &&
        createPortal(
          <div
            className="ag-agg-modal-backdrop"
            role="presentation"
            data-no-swipe="true"
            onClick={() => setManualUpgradeHost(null)}
          >
            <div
              className="ag-agg-modal ag-agg-upgrade-modal"
              role="dialog"
              aria-modal="true"
              aria-label={`Update ${manualUpgradeHost.customLabel || manualUpgradeHost.name} to v${aggregate.latestHostVersion}`}
              onClick={(e) => e.stopPropagation()}
            >
              <header className="ag-agg-modal-head">
                <div className="ag-agg-modal-title-wrap">
                  <span className="ag-agg-modal-icon" aria-hidden="true">
                    <Download size={17} />
                  </span>
                  <div>
                    <h2 className="ag-agg-modal-title">
                      Update {manualUpgradeHost.customLabel || manualUpgradeHost.name} to v
                      {aggregate.latestHostVersion}
                    </h2>
                    <p className="ag-agg-modal-sub">
                      Run on {manualUpgradeHost.customLabel || manualUpgradeHost.name}.
                    </p>
                  </div>
                </div>
                <button
                  type="button"
                  className="ag-agg-icon-btn"
                  onClick={() => setManualUpgradeHost(null)}
                  aria-label="Close upgrade helper"
                >
                  <X size={16} />
                </button>
              </header>

              <div className="ag-agg-modal-body">
                <section className="ag-agg-install-card">
                  <div className="ag-agg-install-head">
                    <div className="ag-agg-install-title-row">
                      <Terminal size={14} aria-hidden="true" />
                      <h3>Update ({formatOsLabel(manualUpgradeHost.os)})</h3>
                    </div>
                    <button
                      type="button"
                      className="ag-agg-btn primary sm"
                      onClick={() =>
                        void handleCopyManualUpgrade(
                          aggregate.getManualUpdateCommand(manualUpgradeHost.os)
                        )
                      }
                    >
                      {copiedManualUpgrade ? <Check size={13} /> : <Copy size={13} />}
                      <span>{copiedManualUpgrade ? 'Copied' : 'Copy command'}</span>
                    </button>
                  </div>
                  <pre className="ag-agg-code mono">
                    <code>{aggregate.getManualUpdateCommand(manualUpgradeHost.os)}</code>
                  </pre>
                </section>

              </div>
            </div>
          </div>,
          document.body
        )}
    </div>
  )
}

export default AggregateView
