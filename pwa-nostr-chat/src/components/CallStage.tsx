import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type MouseEvent as ReactMouseEvent,
  type PointerEvent as ReactPointerEvent,
  type TouchEvent as ReactTouchEvent,
} from 'react'
import { createPortal } from 'react-dom'
import { nip19 } from 'nostr-tools'
import {
  AlertCircle,
  ArrowDown,
  Bluetooth,
  Captions,
  Check,
  ChevronDown,
  Ellipsis,
  Circle,
  Copy,
  Download,
  FileText,
  Globe,
  Gamepad2,
  Hash,
  AudioLines,
  Headphones,
  Link2,
  Loader2,
  Lock,
  Maximize2,
  MessageCircle,
  Mic,
  MicOff,
  Minimize2,
  MonitorOff,
  MonitorUp,
  Signal,
  PhoneOff,
  Pin,
  PinOff,
  ShieldAlert,
  ShieldCheck,
  Smartphone,
  Square,
  SwitchCamera,
  Trash2,
  User,
  Users,
  Video,
  VideoOff,
  Volume2,
  Waves,
  WifiOff,
  X,
} from 'lucide-react'
import type { AgnostrEngine, PeerInfo } from '../types/protocol.ts'
import type { CallEngine, CallParticipant, PeerIceConnectionState } from '../types/calls.ts'
import type { ContentFilterEngine } from '../types/contentFilter.ts'
import type { LiveCaptionEntry } from '../types/transcription.ts'
import '../styles/groupCalls.css'
import { GroupCallPortrait } from './GroupCallPortrait.tsx'
import { GroupCallControls } from './GroupCallControls.tsx'
import { buildDmShareUrl } from '../lib/shareLinks.ts'
import { formatBitchatChannelLabel, isTopicChannel } from '../lib/bitchatChannel.ts'
import type { SoundCue } from '../utils/sound.ts'
import { useBackHandler } from '../hooks/useBackNavigation.ts'
import { pubkeyToColor } from '../utils/identicon.ts'
import { AvatarImg } from './AvatarImg.tsx'
import { useContextMenu, type ContextMenuItem } from './ContextMenu.tsx'

export type CallFloatingContext = 'globe' | 'chat' | 'workspace'

export interface CallStageProps {
  calls: CallEngine
  engine: AgnostrEngine
  expanded: boolean
  compactFloating?: boolean
  floatingContext?: CallFloatingContext
  gameFeed?: { label: string; pin: () => void }
  roomGameFeed?: { gameId: string; label: string; paneRef: (el: HTMLDivElement | null) => void }
  gameVideoDock?: HTMLElement | null
  onCompactCall?: () => void
  floatingDock?: HTMLElement | null
  dockContainer?: HTMLElement | null
  onToggleExpand: () => void
  onPlaySound?: (cue: SoundCue) => void
  onInspectPeer?: (peer: PeerInfo) => void
  onOpenDm?: (pubkey: string, nickname?: string) => void
  onReturnToCall?: () => void
}

function formatCallDuration(startedAtMs: number, nowMs: number): string {
  const totalSec = Math.max(0, Math.floor((nowMs - startedAtMs) / 1000))
  const hrs = Math.floor(totalSec / 3600)
  const mins = Math.floor((totalSec % 3600) / 60)
  const secs = totalSec % 60
  if (hrs > 0) {
    return `${hrs}:${mins.toString().padStart(2, '0')}:${secs.toString().padStart(2, '0')}`
  }
  return `${mins.toString().padStart(2, '0')}:${secs.toString().padStart(2, '0')}`
}

function formatRecordingBytes(bytes: number): string {
  const safe = Math.max(0, Number.isFinite(bytes) ? bytes : 0)
  if (safe < 1023.5 * 1024) {
    const kb = safe === 0 ? 0 : Math.max(1, Math.round(safe / 1024))
    return `${kb} KB`
  }
  if (safe < 1023.95 * 1024 * 1024) {
    return `${(safe / (1024 * 1024)).toFixed(1)} MB`
  }
  return `${(safe / (1024 * 1024 * 1024)).toFixed(2)} GB`
}

function formatCaptionClock(unixMs: number): string {
  try {
    return new Date(unixMs).toLocaleTimeString([], {
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
      hour12: false,
    })
  } catch {
    return ''
  }
}

function formatTranscriptLine(entry: LiveCaptionEntry, startedAtMs: number): string {
  const who = entry.isSelf ? `${entry.displayHandle} (you)` : entry.displayHandle
  const wallClock = formatCaptionClock(entry.timestamp)
  const elapsed =
    startedAtMs > 0
      ? ` | +${formatCallDuration(startedAtMs, Math.max(startedAtMs, entry.timestamp))}`
      : ''
  const ts = wallClock ? `[${wallClock}${elapsed}] ` : ''
  return `${ts}${who}: ${entry.text}`
}

function formatIceStateLabel(state: PeerIceConnectionState): string {
  if (state === 'new' || state === 'checking') return 'Connecting…'
  if (state === 'connected' || state === 'completed') return 'Connected'
  if (state === 'disconnected') return 'Reconnecting…'
  if (state === 'failed') return 'Failed'
  return 'Ended'
}

type AudioRouteKind = 'bluetooth' | 'headphones' | 'earpiece' | 'speaker'

function classifyAudioRoute(label: string): AudioRouteKind {
  const lower = label.toLowerCase()
  if (
    /bluetooth|airpods|buds|bose|beats|jabra|jbl|sony|wf-|wh-|hands-free|headset/.test(lower)
  ) {
    return 'bluetooth'
  }
  if (/earpiece|receiver|handset|phone speaker/.test(lower)) {
    return 'earpiece'
  }
  if (/headphone|earphone|earbud|usb audio|aux|wired|jack/.test(lower)) {
    return 'headphones'
  }
  return 'speaker'
}

function formatAudioDeviceLabel(
  device: MediaDeviceInfo,
  index: number,
  kind: 'audiooutput' | 'audioinput',
): string {
  const clean = device.label.trim()
  if (clean) return clean
  if (device.deviceId === 'default' || device.deviceId === '') {
    return kind === 'audiooutput' ? 'System Default' : 'Default Microphone'
  }
  if (device.deviceId === 'communications') {
    return kind === 'audiooutput' ? 'Communications Output' : 'Communications Mic'
  }
  return kind === 'audiooutput' ? `Audio Output ${index + 1}` : `Microphone ${index + 1}`
}

function renderAudioRouteIcon(route: AudioRouteKind, size: number, isInput = false) {
  if (route === 'bluetooth') return <Bluetooth size={size} />
  if (route === 'headphones') return <Headphones size={size} />
  if (route === 'earpiece') return <Smartphone size={size} />
  return isInput ? <Mic size={size} /> : <Volume2 size={size} />
}

function hasParticipantLiveVideo(participant: CallParticipant, shielded: boolean): boolean {
  if (shielded || !participant.stream || (!participant.videoEnabled && !participant.screenSharing)) {
    return false
  }
  return participant.stream.getVideoTracks().some((t) => t.readyState === 'live')
}

/**
 * Persistent remote audio sink so audio playback never interrupts when switching
 * between docked, full-screen expanded, and compact floating call bar modes.
 * Hardened for iOS Safari / Android PWA async remote-track arrival, autoplay unlock,
 * and live setSinkId() output device routing (speakerphone / earpiece / Bluetooth).
 */
function RemoteAudioTrack({
  stream,
  deafened,
  sinkId,
}: {
  stream: MediaStream | null
  deafened: boolean
  sinkId?: string
}) {
  const audioRef = useRef<HTMLAudioElement | null>(null)
  const liveAudioTrack =
    stream?.getAudioTracks().find((t) => t.readyState === 'live') ?? null
  const audioTrackId = liveAudioTrack?.id ?? null

  useEffect(() => {
    const el = audioRef.current
    if (!el) return

    let cancelled = false
    let unlockListener: (() => void) | null = null

    const cleanupUnlock = () => {
      if (!unlockListener) return
      window.removeEventListener('pointerdown', unlockListener, true)
      window.removeEventListener('touchend', unlockListener, true)
      window.removeEventListener('click', unlockListener, true)
      unlockListener = null
    }

    const attemptPlay = () => {
      if (cancelled || el.muted || !el.srcObject) return
      const playResult = el.play()
      if (!playResult || typeof playResult.then !== 'function') return
      playResult
        .then(() => {
          cleanupUnlock()
        })
        .catch(() => {
          // iOS Safari / Android PWA may reject async remote audio with NotAllowedError;
          // retry synchronously on the next user gesture anywhere in the window.
          if (cancelled || unlockListener) return
          unlockListener = () => {
            cleanupUnlock()
            attemptPlay()
          }
          window.addEventListener('pointerdown', unlockListener, {
            capture: true,
            once: true,
          })
          window.addEventListener('touchend', unlockListener, {
            capture: true,
            once: true,
          })
          window.addEventListener('click', unlockListener, {
            capture: true,
            once: true,
          })
        })
    }

    const syncAudioSource = () => {
      const activeTrack =
        stream?.getAudioTracks().find((t) => t.readyState === 'live') ?? null
      const activeId = activeTrack?.id ?? null

      if (!stream || !activeId) {
        if (el.srcObject) {
          el.srcObject = null
        }
        cleanupUnlock()
        return
      }

      const currentSrc = el.srcObject
      const alreadyAttached =
        currentSrc instanceof MediaStream &&
        currentSrc
          .getAudioTracks()
          .some((t) => t.id === activeId && t.readyState === 'live')

      // Do not reset srcObject when only a peer video track changes
      if (!alreadyAttached) {
        el.srcObject = stream
      }

      el.muted = deafened
      if (!deafened && (!alreadyAttached || el.paused)) {
        attemptPlay()
      }
    }

    el.muted = deafened
    if (deafened) {
      cleanupUnlock()
    }
    syncAudioSource()

    const handleTrackAdded = (ev: MediaStreamTrackEvent) => {
      if (ev.track.kind === 'audio') {
        syncAudioSource()
      }
    }

    const handleTrackUnmute = () => {
      if (!deafened && el.paused) {
        attemptPlay()
      }
    }

    stream?.addEventListener('addtrack', handleTrackAdded)
    liveAudioTrack?.addEventListener('unmute', handleTrackUnmute)

    return () => {
      cancelled = true
      cleanupUnlock()
      stream?.removeEventListener('addtrack', handleTrackAdded)
      liveAudioTrack?.removeEventListener('unmute', handleTrackUnmute)
    }
  }, [stream, audioTrackId, liveAudioTrack, deafened])

  useEffect(() => {
    const el = audioRef.current as
      | (HTMLAudioElement & { setSinkId?: (id: string) => Promise<void> })
      | null
    if (!el || typeof el.setSinkId !== 'function') return
    el.setSinkId(sinkId || '').catch(() => {
      // Browser may reject unavailable/unpermitted sinkId; keep default route silently
    })
  }, [sinkId, audioTrackId])

  return <audio ref={audioRef} autoPlay playsInline className="sr-only" />
}

function safeEncodeNpub(pubkey: string): string {
  try {
    return nip19.npubEncode(pubkey)
  } catch {
    return pubkey
  }
}

function ParticipantTile({
  participant,
  avatarUrl,
  shielded,
  screenVideo = false,
  contentFilter,
  isPinned = false,
  stripMode = false,
  onTogglePin,
  onTrustPeer,
  onContextMenu,
}: {
  participant: CallParticipant
  avatarUrl?: string
  shielded: boolean
  screenVideo?: boolean
  contentFilter?: ContentFilterEngine
  isPinned?: boolean
  stripMode?: boolean
  onTogglePin?: () => void
  onTrustPeer?: () => void
  onContextMenu?: (e: ReactMouseEvent) => void
}) {
  const videoRef = useRef<HTMLVideoElement | null>(null)
  const lastTapRef = useRef<{ time: number; x: number; y: number } | null>(null)
  const lastTouchToggleAtRef = useRef<number>(0)
  const screenInFlightRef = useRef(false)
  const screenSeqRef = useRef(0)
  const [videoScreenStatus, setVideoScreenStatus] = useState<'screening' | 'safe' | 'flagged'>(
    'screening',
  )
  const [videoFlagDetail, setVideoFlagDetail] = useState('')

  const liveVideoTrack =
    !shielded && participant.stream && (participant.videoEnabled || participant.screenSharing)
      ? (participant.stream.getVideoTracks().find((t) => t.readyState === 'live') ?? null)
      : null
  const liveVideoTrackId = liveVideoTrack?.id ?? null
  const hasLiveVideo = !shielded && liveVideoTrack !== null

  useEffect(() => {
    const el = videoRef.current
    if (!el) return

    let cancelled = false
    let unlockListener: (() => void) | null = null

    const cleanupUnlock = () => {
      if (!unlockListener) return
      window.removeEventListener('pointerdown', unlockListener, true)
      window.removeEventListener('touchend', unlockListener, true)
      window.removeEventListener('click', unlockListener, true)
      unlockListener = null
    }

    if (shielded) {
      if (el.srcObject) {
        el.srcObject = null
      }
      return
    }

    const attemptPlay = () => {
      if (cancelled || !el.srcObject) return
      el.muted = true
      el.playsInline = true
      const playResult = el.play()
      if (!playResult || typeof playResult.then !== 'function') return
      playResult
        .then(() => {
          cleanupUnlock()
        })
        .catch(() => {
          if (cancelled || unlockListener) return
          unlockListener = () => {
            cleanupUnlock()
            attemptPlay()
          }
          window.addEventListener('pointerdown', unlockListener, {
            capture: true,
            once: true,
          })
          window.addEventListener('touchend', unlockListener, {
            capture: true,
            once: true,
          })
          window.addEventListener('click', unlockListener, {
            capture: true,
            once: true,
          })
        })
    }

    if (hasLiveVideo && participant.stream && liveVideoTrackId) {
      const currentSrc = el.srcObject
      const alreadyAttached =
        currentSrc instanceof MediaStream &&
        currentSrc
          .getVideoTracks()
          .some((t) => t.id === liveVideoTrackId && t.readyState === 'live')

      if (!alreadyAttached) {
        el.srcObject = participant.stream
      }
      if (!alreadyAttached || el.paused) {
        attemptPlay()
      }
    } else if (el.srcObject) {
      el.srcObject = null
      cleanupUnlock()
    }

    const handleTrackUnmute = () => {
      if (el.paused) {
        attemptPlay()
      }
    }

    liveVideoTrack?.addEventListener('unmute', handleTrackUnmute)

    return () => {
      cancelled = true
      cleanupUnlock()
      liveVideoTrack?.removeEventListener('unmute', handleTrackUnmute)
    }
  }, [shielded, hasLiveVideo, participant.stream, liveVideoTrackId, liveVideoTrack])

  // Periodic offscreen frame screening via on-device Safety Filter when user opted into video screening
  useEffect(() => {
    if (!screenVideo || !hasLiveVideo || !contentFilter || shielded) {
      setVideoScreenStatus('screening')
      setVideoFlagDetail('')
      return
    }

    let cancelled = false
    setVideoScreenStatus('screening')
    setVideoFlagDetail('')

    const sampleAndScreen = async () => {
      if (cancelled || screenInFlightRef.current) return
      const el = videoRef.current
      if (!el || el.readyState < 2 || el.videoWidth <= 0 || el.videoHeight <= 0) return

      const maxDim = 384
      const scale = Math.min(1, maxDim / Math.max(el.videoWidth, el.videoHeight))
      const w = Math.max(32, Math.round(el.videoWidth * scale))
      const h = Math.max(32, Math.round(el.videoHeight * scale))
      const canvas = document.createElement('canvas')
      canvas.width = w
      canvas.height = h
      const ctx = canvas.getContext('2d')
      if (!ctx) return
      ctx.drawImage(el, 0, 0, w, h)

      const blob = await new Promise<Blob | null>((resolve) => {
        canvas.toBlob((b) => resolve(b), 'image/jpeg', 0.78)
      })
      if (!blob || cancelled) return

      screenInFlightRef.current = true
      try {
        const seq = ++screenSeqRef.current
        const verdict = await contentFilter.screenImageBlob(
          `call-frame:${participant.pubkey}:${seq}`,
          blob,
          { skipCache: true },
        )
        if (cancelled) return
        if (verdict.flagged) {
          const cats =
            verdict.categories.length > 0
              ? verdict.categories
                  .map((c) => (c === 'nsfw' ? 'NSFW' : c === 'illegal' ? 'Illegal' : 'Custom'))
                  .join(', ')
              : verdict.reason || 'Policy'
          setVideoFlagDetail(cats)
          setVideoScreenStatus('flagged')
        } else if (verdict.safe) {
          setVideoFlagDetail('')
          setVideoScreenStatus('safe')
        }
      } catch {
        // Keep veiled until a frame passes screening
      } finally {
        screenInFlightRef.current = false
      }
    }

    const el = videoRef.current
    const onFrameReady = () => {
      void sampleAndScreen()
    }
    el?.addEventListener('loadeddata', onFrameReady)
    el?.addEventListener('playing', onFrameReady)

    const initialTimer = window.setTimeout(() => {
      void sampleAndScreen()
    }, 600)
    const intervalId = window.setInterval(() => {
      void sampleAndScreen()
    }, 4500)

    return () => {
      cancelled = true
      window.clearTimeout(initialTimer)
      window.clearInterval(intervalId)
      el?.removeEventListener('loadeddata', onFrameReady)
      el?.removeEventListener('playing', onFrameReady)
    }
  }, [screenVideo, hasLiveVideo, liveVideoTrackId, contentFilter, shielded, participant.pubkey])

  const speaking = !shielded && participant.isSpeaking && !participant.audioMuted
  const connected = participant.iceState === 'connected' || participant.iceState === 'completed'
  const connection = formatIceStateLabel(participant.iceState)
  const latency = participant.rttMs == null ? '' : Math.round(participant.rttMs) + ' ms'
  const status = shielded ? 'Audio and video hidden' : participant.audioMuted ? 'Muted' : speaking ? 'Speaking' : ''
  const isVideoVeiled = screenVideo && hasLiveVideo && videoScreenStatus !== 'safe'
  const canPinVideo = hasLiveVideo && !isVideoVeiled && Boolean(onTogglePin)

  const handleTileDoubleClick = (e: ReactMouseEvent<HTMLDivElement>) => {
    if (!canPinVideo || !onTogglePin) return
    if ((e.target as HTMLElement | null)?.closest('button')) return
    if (Date.now() - lastTouchToggleAtRef.current < 450) return
    e.preventDefault()
    onTogglePin()
  }

  const handleTileTouchEnd = (e: ReactTouchEvent<HTMLDivElement>) => {
    if (!canPinVideo || !onTogglePin) return
    if (e.changedTouches.length !== 1) {
      lastTapRef.current = null
      return
    }
    if ((e.target as HTMLElement | null)?.closest('button')) return
    const touch = e.changedTouches[0]
    const now = Date.now()
    const prev = lastTapRef.current
    if (
      prev &&
      now - prev.time < 320 &&
      Math.hypot(touch.clientX - prev.x, touch.clientY - prev.y) < 28
    ) {
      e.preventDefault()
      lastTapRef.current = null
      lastTouchToggleAtRef.current = now
      onTogglePin()
    } else {
      lastTapRef.current = { time: now, x: touch.clientX, y: touch.clientY }
    }
  }

  return (
    <div
      role={stripMode ? 'listitem' : 'group'}
      aria-label={[participant.displayHandle, participant.isSelf && 'You', status].filter(Boolean).join(', ')}
      className={`ag-call-tile ${speaking ? 'speaking' : ''} ${shielded ? 'is-shielded' : ''} ${
        hasLiveVideo ? 'has-video' : 'audio-only'
      } ${participant.screenSharing ? 'is-screen' : ''} ${
        participant.isRecording ? 'is-recording' : ''
      } ${isPinned ? 'is-pinned' : ''} ${stripMode ? 'is-strip' : ''} ${
        canPinVideo ? 'is-pinnable' : ''
      }`}
      onContextMenu={onContextMenu}
      onDoubleClick={handleTileDoubleClick}
      onTouchEnd={handleTileTouchEnd}
      title={
        canPinVideo
          ? isPinned
            ? 'Double-click or double-tap to unpin video'
            : 'Double-click or double-tap to pin video solo'
          : undefined
      }
    >
      {hasLiveVideo ? (
        <>
          <video
            ref={videoRef}
            autoPlay
            playsInline
            muted
            className={`ag-call-video ${
              participant.isSelf && !participant.screenSharing ? 'mirrored' : ''
            } ${participant.screenSharing || isPinned ? 'contain' : ''} ${
              isVideoVeiled ? 'is-veiled' : ''
            }`}
          />
          {isVideoVeiled && (
            <div
              className={`ag-call-video-veil ${videoScreenStatus === 'flagged' ? 'flagged' : ''}`}
              role="status"
              aria-live="polite"
            >
              {videoScreenStatus === 'flagged' ? (
                <>
                  <span className="ag-call-veil-icon flagged" aria-hidden="true">
                    <ShieldAlert size={20} />
                  </span>
                  <span className="ag-call-veil-title">
                    Video blocked by Safety Filter · Flagged
                  </span>
                  {videoFlagDetail && (
                    <span className="ag-call-veil-sub">{videoFlagDetail}</span>
                  )}
                </>
              ) : (
                <>
                  <span className="ag-call-veil-icon" aria-hidden="true">
                    <Loader2 size={18} className="ag-spin" />
                  </span>
                  <span className="ag-call-veil-title">
                    {contentFilter?.modelStatus === 'downloading'
                      ? `Downloading Safety Filter · ${Math.round(contentFilter.downloadProgress)}%`
                      : 'Screening video…'}
                  </span>
                </>
              )}
            </div>
          )}
        </>
      ) : (
        <GroupCallPortrait participant={participant} avatarUrl={avatarUrl} shielded={shielded} onTrust={onTrustPeer} />
      )}
      <div className="ag-call-tile-top">
        {!shielded && !participant.isSelf && (
          <span className={`ag-call-signal${connected ? '' : ' reconnecting'}`}
            role="img" title={[connection, latency].filter(Boolean).join(' · ')} aria-label={connection}>
            {connected ? <Signal size={15} /> : <WifiOff size={15} />}
            <span>{connected ? latency : connection}</span>
          </span>
        )}
        {participant.isRecording && (
          <span className="ag-call-rec-dot" role="status" title={`${participant.displayHandle} is recording this call`}
            aria-label={`${participant.displayHandle} is recording`} />
        )}
        {screenVideo && hasLiveVideo && videoScreenStatus === 'safe' && (
          <ShieldCheck size={16} aria-label="Video screened on this device" />
        )}
        {!shielded && participant.screenSharing && <MonitorUp size={16} aria-label="Sharing screen" />}
      </div>
      <div className="ag-call-tile-actions">
        {(canPinVideo || isPinned) && (
          <button type="button" className="ag-call-unpin-btn"
            onClick={onTogglePin} aria-pressed={isPinned} title={isPinned ? 'Unpin video' : 'Pin video'}
            aria-label={isPinned ? 'Unpin video' : 'Pin video'}>
            {isPinned ? <PinOff size={16} /> : <Pin size={16} />}
          </button>
        )}
        {onContextMenu && (
          <button type="button" className="ag-call-peer-menu" onClick={onContextMenu}
            aria-haspopup="menu" aria-label={`Options for ${participant.displayHandle}`} title="Participant options">
            <Ellipsis size={19} />
          </button>
        )}
      </div>
      {hasLiveVideo && (
        <div className="ag-call-video-name">
          {participant.audioMuted && <MicOff size={15} aria-label="Muted" />}
          <span className="truncate" title={participant.displayHandle}>{participant.nickname || participant.displayHandle}</span>
          {participant.isSelf && <span className="ag-call-self">You</span>}
        </div>
      )}
    </div>
  )
}

/**
 * Hardened video element for 1-on-1 Direct Call full-bleed remote feed & floating self PiP.
 * Handles iOS Safari / Android PWA async track arrival, autoplay unlock, and optional Safety Filter veil.
 */
function DmVideoFeed({
  stream,
  pubkey,
  mirrored = false,
  contain = false,
  screenVideo = false,
  contentFilter,
  className = '',
}: {
  stream: MediaStream | null
  pubkey: string
  mirrored?: boolean
  contain?: boolean
  screenVideo?: boolean
  contentFilter?: ContentFilterEngine
  className?: string
}) {
  const videoRef = useRef<HTMLVideoElement | null>(null)
  const screenInFlightRef = useRef(false)
  const screenSeqRef = useRef(0)
  const [trackVersion, setTrackVersion] = useState(0)
  const [screenStatus, setScreenStatus] = useState<'screening' | 'safe' | 'flagged'>('screening')
  const [flagDetail, setFlagDetail] = useState('')

  // Re-evaluate live video tracks whenever the MediaStream mutates tracks in-place
  useEffect(() => {
    if (!stream) return
    const bump = () => setTrackVersion((v) => v + 1)
    stream.addEventListener('addtrack', bump)
    stream.addEventListener('removetrack', bump)
    return () => {
      stream.removeEventListener('addtrack', bump)
      stream.removeEventListener('removetrack', bump)
    }
  }, [stream])

  const liveVideoTrack = useMemo(() => {
    void trackVersion
    return stream?.getVideoTracks().find((t) => t.readyState === 'live') ?? null
  }, [stream, trackVersion])
  const liveVideoTrackId = liveVideoTrack?.id ?? null

  useEffect(() => {
    const el = videoRef.current
    if (!el) return

    let cancelled = false
    let unlockListener: (() => void) | null = null

    const cleanupUnlock = () => {
      if (!unlockListener) return
      window.removeEventListener('pointerdown', unlockListener, true)
      window.removeEventListener('touchend', unlockListener, true)
      window.removeEventListener('click', unlockListener, true)
      unlockListener = null
    }

    const attemptPlay = () => {
      if (cancelled || !el.srcObject) return
      el.muted = true
      el.playsInline = true
      const playResult = el.play()
      if (!playResult || typeof playResult.then !== 'function') return
      playResult
        .then(() => {
          cleanupUnlock()
        })
        .catch(() => {
          if (cancelled || unlockListener) return
          unlockListener = () => {
            cleanupUnlock()
            attemptPlay()
          }
          window.addEventListener('pointerdown', unlockListener, { capture: true, once: true })
          window.addEventListener('touchend', unlockListener, { capture: true, once: true })
          window.addEventListener('click', unlockListener, { capture: true, once: true })
        })
    }

    if (stream && liveVideoTrack && liveVideoTrackId) {
      const currentSrc = el.srcObject
      const alreadyAttached =
        currentSrc === stream &&
        currentSrc.getVideoTracks().some((t) => t.id === liveVideoTrackId && t.readyState === 'live')
      if (!alreadyAttached) {
        el.srcObject = stream
      }
      if (!alreadyAttached || el.paused || el.readyState < 2) {
        attemptPlay()
      }
    } else if (el.srcObject) {
      el.srcObject = null
      cleanupUnlock()
    }

    const handleUnmute = () => {
      if (cancelled || !stream || !liveVideoTrackId) return
      if (el.srcObject !== stream) {
        el.srcObject = stream
      }
      if (el.paused || el.readyState < 2) {
        attemptPlay()
      }
    }

    const handleVideoKick = () => {
      if (cancelled || !el.srcObject) return
      if (el.paused || el.readyState < 2) {
        attemptPlay()
      }
    }

    const handleTrackEnded = () => {
      setTrackVersion((v) => v + 1)
    }

    liveVideoTrack?.addEventListener('unmute', handleUnmute)
    liveVideoTrack?.addEventListener('ended', handleTrackEnded)
    el.addEventListener('loadedmetadata', handleVideoKick)
    el.addEventListener('resize', handleVideoKick)
    el.addEventListener('stalled', handleVideoKick)

    return () => {
      cancelled = true
      cleanupUnlock()
      liveVideoTrack?.removeEventListener('unmute', handleUnmute)
      liveVideoTrack?.removeEventListener('ended', handleTrackEnded)
      el.removeEventListener('loadedmetadata', handleVideoKick)
      el.removeEventListener('resize', handleVideoKick)
      el.removeEventListener('stalled', handleVideoKick)
    }
  }, [stream, liveVideoTrackId, liveVideoTrack, trackVersion, contain])

  useEffect(() => {
    if (!screenVideo || !liveVideoTrackId || !contentFilter) {
      setScreenStatus('screening')
      setFlagDetail('')
      return
    }
    let cancelled = false
    setScreenStatus('screening')
    setFlagDetail('')

    const sampleAndScreen = async () => {
      if (cancelled || screenInFlightRef.current) return
      const el = videoRef.current
      if (!el || el.readyState < 2 || el.videoWidth <= 0 || el.videoHeight <= 0) return

      const maxDim = 384
      const scale = Math.min(1, maxDim / Math.max(el.videoWidth, el.videoHeight))
      const w = Math.max(32, Math.round(el.videoWidth * scale))
      const h = Math.max(32, Math.round(el.videoHeight * scale))
      const canvas = document.createElement('canvas')
      canvas.width = w
      canvas.height = h
      const ctx = canvas.getContext('2d')
      if (!ctx) return
      ctx.drawImage(el, 0, 0, w, h)

      const blob = await new Promise<Blob | null>((resolve) => {
        canvas.toBlob((b) => resolve(b), 'image/jpeg', 0.78)
      })
      if (!blob || cancelled) return

      screenInFlightRef.current = true
      try {
        const seq = ++screenSeqRef.current
        const verdict = await contentFilter.screenImageBlob(
          `dm-call-frame:${pubkey}:${seq}`,
          blob,
          { skipCache: true },
        )
        if (cancelled) return
        if (verdict.flagged) {
          const cats =
            verdict.categories.length > 0
              ? verdict.categories
                  .map((c) => (c === 'nsfw' ? 'NSFW' : c === 'illegal' ? 'Illegal' : 'Custom'))
                  .join(', ')
              : verdict.reason || 'Policy'
          setFlagDetail(cats)
          setScreenStatus('flagged')
        } else if (verdict.safe) {
          setFlagDetail('')
          setScreenStatus('safe')
        }
      } catch {
        // Keep veiled until a frame clears screening
      } finally {
        screenInFlightRef.current = false
      }
    }

    const el = videoRef.current
    const onReady = () => {
      void sampleAndScreen()
    }
    el?.addEventListener('loadeddata', onReady)
    el?.addEventListener('playing', onReady)
    const initialTimer = window.setTimeout(() => void sampleAndScreen(), 600)
    const intervalId = window.setInterval(() => void sampleAndScreen(), 4500)

    return () => {
      cancelled = true
      window.clearTimeout(initialTimer)
      window.clearInterval(intervalId)
      el?.removeEventListener('loadeddata', onReady)
      el?.removeEventListener('playing', onReady)
    }
  }, [screenVideo, liveVideoTrackId, contentFilter, pubkey])

  const veiled = screenVideo && Boolean(liveVideoTrackId) && screenStatus !== 'safe'

  return (
    <>
      <video
        ref={videoRef}
        autoPlay
        playsInline
        muted
        className={`${className} ${mirrored ? 'mirrored' : ''} ${contain ? 'contain' : ''} ${
          veiled ? 'is-veiled' : ''
        }`}
      />
      {veiled && (
        <div
          className={`ag-call-video-veil ${screenStatus === 'flagged' ? 'flagged' : ''}`}
          role="status"
          aria-live="polite"
        >
          {screenStatus === 'flagged' ? (
            <>
              <span className="ag-call-veil-icon flagged" aria-hidden="true">
                <ShieldAlert size={22} />
              </span>
              <span className="ag-call-veil-title">
                Video blocked by Safety Filter · Flagged
              </span>
              {flagDetail && <span className="ag-call-veil-sub">{flagDetail}</span>}
            </>
          ) : (
            <>
              <span className="ag-call-veil-icon" aria-hidden="true">
                <Loader2 size={20} className="ag-spin" />
              </span>
              <span className="ag-call-veil-title">
                {contentFilter?.modelStatus === 'downloading'
                  ? `Downloading Safety Filter · ${Math.round(contentFilter.downloadProgress)}%`
                  : 'Screening video…'}
              </span>
            </>
          )}
        </div>
      )}
    </>
  )
}

type PipCornerHandle = 'nw' | 'ne' | 'sw' | 'se'

const PIP_CORNER_HANDLES: readonly PipCornerHandle[] = ['nw', 'ne', 'sw', 'se']
const MINI_PIP_WIDTH_STORAGE_KEY = 'agnostr.call.miniPipWidth.v1'
const SELF_PIP_WIDTH_STORAGE_KEY = 'agnostr.call.selfPipWidth.v1'

function readStoredPipWidth(storageKey: string): number | null {
  if (typeof window === 'undefined') return null
  try {
    const raw = window.localStorage.getItem(storageKey)
    if (!raw) return null
    const parsed = Number.parseFloat(raw)
    if (!Number.isFinite(parsed) || parsed <= 0) return null
    return Math.round(parsed)
  } catch {
    return null
  }
}

function writeStoredPipWidth(storageKey: string, width: number): void {
  if (typeof window === 'undefined') return
  try {
    window.localStorage.setItem(storageKey, String(Math.round(width)))
  } catch {
    // ignore storage quota / private mode failures
  }
}

function clampNumber(val: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, val))
}

interface UseResizablePipOptions {
  storageKey: string
  defaultWidth: number
  minWidth: number
  maxWidth: number
  aspectRatio: number
}

function useResizablePip({
  storageKey,
  defaultWidth,
  minWidth,
  maxWidth,
  aspectRatio,
}: UseResizablePipOptions) {
  const [savedWidth, setSavedWidth] = useState<number | null>(() => readStoredPipWidth(storageKey))
  const [resizing, setResizing] = useState(false)
  const width = clampNumber(savedWidth ?? defaultWidth, minWidth, maxWidth)

  const widthRef = useRef(width)
  const boundsRef = useRef({ minWidth, maxWidth, aspectRatio, storageKey })
  const dragRef = useRef<{
    pointerId: number
    corner: PipCornerHandle
    startX: number
    startY: number
    startWidth: number
  } | null>(null)
  const pinchRef = useRef<{
    startDist: number
    startWidth: number
  } | null>(null)
  const suppressClickUntilRef = useRef(0)

  useLayoutEffect(() => {
    widthRef.current = width
    boundsRef.current = { minWidth, maxWidth, aspectRatio, storageKey }
  }, [width, minWidth, maxWidth, aspectRatio, storageKey])

  useEffect(() => {
    if (!resizing) return
    const onPointerMove = (e: PointerEvent) => {
      const drag = dragRef.current
      if (!drag || drag.pointerId !== e.pointerId) return
      const { minWidth: minW, maxWidth: maxW, aspectRatio: ratio } = boundsRef.current
      const dx = e.clientX - drag.startX
      const dy = e.clientY - drag.startY
      const signedX = drag.corner === 'nw' || drag.corner === 'sw' ? -dx : dx
      const signedY = drag.corner === 'nw' || drag.corner === 'ne' ? -dy : dy
      const yAsWidth = signedY / Math.max(0.25, ratio)
      const deltaW = Math.abs(signedX) >= Math.abs(yAsWidth) ? signedX : yAsWidth
      const nextWidth = clampNumber(Math.round(drag.startWidth + deltaW), minW, maxW)
      widthRef.current = nextWidth
      setSavedWidth(nextWidth)
      if (Math.abs(dx) > 2 || Math.abs(dy) > 2) {
        suppressClickUntilRef.current = Date.now() + 360
      }
    }

    const onPointerEnd = (e: PointerEvent) => {
      const drag = dragRef.current
      if (!drag || drag.pointerId !== e.pointerId) return
      dragRef.current = null
      suppressClickUntilRef.current = Date.now() + 360
      writeStoredPipWidth(boundsRef.current.storageKey, widthRef.current)
      setResizing(false)
    }

    window.addEventListener('pointermove', onPointerMove)
    window.addEventListener('pointerup', onPointerEnd)
    window.addEventListener('pointercancel', onPointerEnd)
    return () => {
      window.removeEventListener('pointermove', onPointerMove)
      window.removeEventListener('pointerup', onPointerEnd)
      window.removeEventListener('pointercancel', onPointerEnd)
    }
  }, [resizing])

  const startCornerResize = useCallback(
    (corner: PipCornerHandle, e: ReactPointerEvent<HTMLDivElement>) => {
      if (e.pointerType === 'mouse' && e.button !== 0) return
      if (pinchRef.current) return
      e.preventDefault()
      e.stopPropagation()
      try {
        e.currentTarget.setPointerCapture(e.pointerId)
      } catch {
        // ignore pointer capture failures on detached/synthetic pointers
      }
      dragRef.current = {
        pointerId: e.pointerId,
        corner,
        startX: e.clientX,
        startY: e.clientY,
        startWidth: widthRef.current,
      }
      suppressClickUntilRef.current = Date.now() + 360
      setResizing(true)
    },
    [],
  )

  const handleTouchStart = useCallback((e: ReactTouchEvent<HTMLElement>) => {
    if (e.touches.length !== 2) return
    const t0 = e.touches[0]
    const t1 = e.touches[1]
    const dist = Math.hypot(t1.clientX - t0.clientX, t1.clientY - t0.clientY)
    if (dist < 8) return
    e.stopPropagation()
    dragRef.current = null
    pinchRef.current = {
      startDist: dist,
      startWidth: widthRef.current,
    }
    suppressClickUntilRef.current = Date.now() + 450
    setResizing(true)
  }, [])

  const handleTouchMove = useCallback((e: ReactTouchEvent<HTMLElement>) => {
    const pinch = pinchRef.current
    if (!pinch || e.touches.length !== 2) return
    const t0 = e.touches[0]
    const t1 = e.touches[1]
    const dist = Math.hypot(t1.clientX - t0.clientX, t1.clientY - t0.clientY)
    if (dist < 4) return
    e.stopPropagation()
    const { minWidth: minW, maxWidth: maxW } = boundsRef.current
    const scale = dist / Math.max(8, pinch.startDist)
    const nextWidth = clampNumber(Math.round(pinch.startWidth * scale), minW, maxW)
    widthRef.current = nextWidth
    setSavedWidth(nextWidth)
    suppressClickUntilRef.current = Date.now() + 450
  }, [])

  const handleTouchEnd = useCallback((e: ReactTouchEvent<HTMLElement>) => {
    if (!pinchRef.current || e.touches.length >= 2) return
    pinchRef.current = null
    suppressClickUntilRef.current = Date.now() + 450
    writeStoredPipWidth(boundsRef.current.storageKey, widthRef.current)
    setResizing(false)
  }, [])

  const shouldSuppressClick = useCallback(() => Date.now() < suppressClickUntilRef.current, [])

  return {
    width,
    resizing,
    startCornerResize,
    shouldSuppressClick,
    pinchProps: {
      onTouchStart: handleTouchStart,
      onTouchMove: handleTouchMove,
      onTouchEnd: handleTouchEnd,
      onTouchCancel: handleTouchEnd,
    },
  }
}

function PipResizeHandles({
  onStartResize,
}: {
  onStartResize: (corner: PipCornerHandle, e: ReactPointerEvent<HTMLDivElement>) => void
}) {
  return (
    <>
      {PIP_CORNER_HANDLES.map((corner) => (
        <div
          key={corner}
          role="presentation"
          className={`ag-pip-resize-handle corner-${corner}`}
          data-pip-resize-corner={corner}
          onPointerDown={(e) => onStartResize(corner, e)}
          onClick={(e) => e.stopPropagation()}
        />
      ))}
    </>
  )
}

export function CallStage({
  calls,
  engine,
  expanded,
  compactFloating = false,
  floatingContext = 'workspace',
  dockContainer,
  floatingDock,
  gameFeed,
  roomGameFeed,
  gameVideoDock,
  onCompactCall,
  onToggleExpand,
  onPlaySound,
  onInspectPeer,
  onOpenDm,
  onReturnToCall,
}: CallStageProps) {
  const { activeCall } = calls
  const { transcription, contentFilter } = engine
  const { openContextMenu } = useContextMenu()
  const [nowMs, setNowMs] = useState(() => Date.now())
  const [togglingRec, setTogglingRec] = useState(false)
  const [audioMenuOpen, setAudioMenuOpen] = useState(false)
  const [switchingAudioInput, setSwitchingAudioInput] = useState(false)
  const [pinnedVideoPubkey, setPinnedVideoPubkey] = useState<string | null>(null)
  const [pinnedRoomGameKey, setPinnedRoomGameKey] = useState<string | null>(null)
  const roomGameKey = roomGameFeed && activeCall ? `${activeCall.callId}:${roomGameFeed.gameId}` : null
  const roomGamePinned = Boolean(roomGameKey && roomGameKey === pinnedRoomGameKey)
  const [dmMinimizedCallId, setDmMinimizedCallId] = useState<string | null>(null)
  const [pipCollapsed, setPipCollapsed] = useState(false)
  const [dmPipCorner, setDmPipCorner] = useState<'br' | 'bl' | 'tr' | 'tl'>('br')
  const [dmCameraRear, setDmCameraRear] = useState(false)
  const [viewportWidth, setViewportWidth] = useState<number>(() =>
    typeof window !== 'undefined' ? window.innerWidth : 1280,
  )

  useEffect(() => {
    if (typeof window === 'undefined') return
    const onResize = () => setViewportWidth(window.innerWidth)
    window.addEventListener('resize', onResize)
    return () => window.removeEventListener('resize', onResize)
  }, [])

  const isMobilePipViewport = viewportWidth <= 867
  const miniPipResize = useResizablePip({
    storageKey: MINI_PIP_WIDTH_STORAGE_KEY,
    defaultWidth: isMobilePipViewport ? 156 : 224,
    minWidth: isMobilePipViewport ? 156 : 180,
    maxWidth: isMobilePipViewport
      ? Math.max(156, Math.min(360, viewportWidth - 16))
      : Math.max(180, Math.min(520, viewportWidth - 24)),
    aspectRatio: 10 / 16,
  })

  const isCompactSelfPipViewport = viewportWidth <= 640
  const selfPipResize = useResizablePip({
    storageKey: SELF_PIP_WIDTH_STORAGE_KEY,
    defaultWidth: isCompactSelfPipViewport ? 112 : 188,
    minWidth: 88,
    maxWidth: Math.max(88, Math.min(260, Math.floor(viewportWidth * 0.55))),
    aspectRatio: isCompactSelfPipViewport ? 4 / 3 : 2 / 3,
  })
  const [transcriptOpen, setTranscriptOpen] = useState(false)
  const [transcriptListNode, setTranscriptListNode] = useState<HTMLDivElement | null>(null)
  const [transcriptScrolledUp, setTranscriptScrolledUp] = useState(false)
  const [transcriptNewCount, setTranscriptNewCount] = useState(0)
  const [copiedTranscript, setCopiedTranscript] = useState(false)
  const [promptCopied, setPromptCopied] = useState(false)
  const [promptSaved, setPromptSaved] = useState(false)
  const audioWrapRef = useRef<HTMLDivElement | null>(null)
  const transcriptListRef = useRef<HTMLDivElement | null>(null)
  const transcriptPinnedRef = useRef(true)
  const transcriptMountedReadyRef = useRef(false)
  const transcriptProgrammaticScrollRef = useRef(false)
  const transcriptSmoothTargetTimerRef = useRef<number | null>(null)
  const transcriptLastCaptionIdRef = useRef<string>('')
  const transcriptLastCountRef = useRef<number>(0)
  const transcriptLastCallIdRef = useRef<string | null>(null)
  const promptDismissTimerRef = useRef<number | null>(null)
  const promptCopyTimerRef = useRef<number | null>(null)
  const endedTranscript = transcription.endedCallTranscript
  const endedTranscriptId = endedTranscript?.id ?? null

  const clearTranscriptSmoothGuard = useCallback(() => {
    transcriptProgrammaticScrollRef.current = false
    if (transcriptSmoothTargetTimerRef.current !== null) {
      window.clearTimeout(transcriptSmoothTargetTimerRef.current)
      transcriptSmoothTargetTimerRef.current = null
    }
  }, [])

  const handleTranscriptListRef = useCallback(
    (node: HTMLDivElement | null) => {
      transcriptListRef.current = node
      setTranscriptListNode(node)
      if (!node) {
        transcriptMountedReadyRef.current = false
        clearTranscriptSmoothGuard()
      }
    },
    [clearTranscriptSmoothGuard],
  )

  const pinTranscriptToBottomNow = useCallback((el: HTMLDivElement | null) => {
    if (!el) return
    transcriptProgrammaticScrollRef.current = true
    el.scrollTop = el.scrollHeight
    window.requestAnimationFrame(() => {
      if (transcriptListRef.current === el && transcriptPinnedRef.current) {
        el.scrollTop = el.scrollHeight
      }
      transcriptProgrammaticScrollRef.current = false
    })
  }, [])

  // Prefetch verified kind: 0 profile pictures for all active call participants (+ DM callee during ringout)
  const callParticipantPubkeysKey = useMemo(() => {
    if (!activeCall) return ''
    const set = new Set<string>()
    if (activeCall.peerPubkey) {
      const peerPk = activeCall.peerPubkey.trim().toLowerCase()
      if (/^[0-9a-f]{64}$/.test(peerPk)) set.add(peerPk)
    }
    for (const p of activeCall.participants) {
      const pk = p.pubkey.trim().toLowerCase()
      if (/^[0-9a-f]{64}$/.test(pk)) set.add(pk)
    }
    return Array.from(set).sort().join(',')
  }, [activeCall])

  const ensureProfilePictures = engine.ensureProfilePictures
  useEffect(() => {
    if (!callParticipantPubkeysKey) return
    ensureProfilePictures(callParticipantPubkeysKey.split(','))
  }, [callParticipantPubkeysKey, ensureProfilePictures])

  useEffect(() => {
    setPromptCopied(false)
    setPromptSaved(false)
    return () => {
      if (promptDismissTimerRef.current !== null) {
        window.clearTimeout(promptDismissTimerRef.current)
        promptDismissTimerRef.current = null
      }
      if (promptCopyTimerRef.current !== null) {
        window.clearTimeout(promptCopyTimerRef.current)
        promptCopyTimerRef.current = null
      }
    }
  }, [endedTranscriptId])

  useEffect(() => {
    if (activeCall || !endedTranscript) return
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        transcription.dismissEndedCallTranscript()
      }
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [activeCall, endedTranscript, transcription])

  useEffect(() => {
    setPinnedRoomGameKey((prev) => prev === roomGameKey ? prev : null)
  }, [roomGameKey])

  const activeCallId = activeCall?.callId ?? null
  useEffect(() => {
    setPipCollapsed(false)
  }, [activeCallId])

  useEffect(() => {
    if (!activeCall) {
      setAudioMenuOpen(false)
      setPinnedVideoPubkey(null)
      setDmMinimizedCallId(null)
      setPipCollapsed(false)
      setDmCameraRear(false)
      return
    }
    setNowMs(Date.now())
    const id = window.setInterval(() => setNowMs(Date.now()), 1000)
    return () => window.clearInterval(id)
  }, [activeCall])

  // If App explicitly toggles expanded ON for an active 1-on-1 DM call, restore full-screen view
  useEffect(() => {
    if (expanded && activeCall?.mode === 'dm') {
      setDmMinimizedCallId(null)
    }
  }, [expanded, activeCall?.mode])

  // Auto-clear pinned solo video if participant leaves, stops video, or becomes untrusted/shielded
  useEffect(() => {
    if (!pinnedVideoPubkey || !activeCall) return
    const target = activeCall.participants.find((p) => p.pubkey === pinnedVideoPubkey)
    if (!target) {
      setPinnedVideoPubkey(null)
      return
    }
    const shielded =
      !target.isSelf &&
      !contentFilter.shouldAllowScreenedCallVideo(target.pubkey, false) &&
      (Boolean(target.isUntrusted) || !engine.isTrusted(target.pubkey))
    if (!hasParticipantLiveVideo(target, shielded)) {
      setPinnedVideoPubkey(null)
    }
  }, [pinnedVideoPubkey, activeCall, engine, contentFilter])

  const isDmCall = activeCall?.mode === 'dm'
  const isDmMinimized = Boolean(
    isDmCall && activeCall && !expanded && (dmMinimizedCallId === activeCall.callId || compactFloating),
  )
  const isDmFullScreen = Boolean(isDmCall && activeCall && !isDmMinimized)

  const liveCaptions = transcription.liveCaptions
  const liveCaptionsCount = liveCaptions.length
  const lastCaptionId = liveCaptionsCount > 0 ? liveCaptions[liveCaptionsCount - 1].id : ''

  // Cleanup smooth-scroll timer on unmount
  useEffect(() => {
    return () => {
      clearTranscriptSmoothGuard()
    }
  }, [clearTranscriptSmoothGuard])

  // Sticky bottom autoscroll for the call transcript pane:
  // - Remounts (e.g. leaving & returning to a group/channel or restoring minimized DM call)
  //   always open scrolled cleanly to the bottom before paint.
  // - Incoming captions (even past the 500-entry rolling cap) auto-scroll only while pinned;
  //   scrolling up keeps the reader in place and counts new lines cleanly.
  useLayoutEffect(() => {
    if (activeCallId !== transcriptLastCallIdRef.current || liveCaptionsCount === 0) {
      transcriptLastCallIdRef.current = activeCallId
      transcriptLastCaptionIdRef.current = lastCaptionId
      transcriptLastCountRef.current = liveCaptionsCount
      transcriptPinnedRef.current = true
      setTranscriptScrolledUp(false)
      setTranscriptNewCount(0)
    }

    if (!transcriptOpen || !transcriptListNode) return

    if (!transcriptMountedReadyRef.current) {
      transcriptPinnedRef.current = true
      setTranscriptScrolledUp(false)
      setTranscriptNewCount(0)
      transcriptLastCaptionIdRef.current = lastCaptionId
      transcriptLastCountRef.current = liveCaptionsCount
      pinTranscriptToBottomNow(transcriptListNode)
      transcriptMountedReadyRef.current = true
      return
    }

    if (lastCaptionId && lastCaptionId !== transcriptLastCaptionIdRef.current) {
      let added = 1
      const prevId = transcriptLastCaptionIdRef.current
      if (prevId) {
        let prevIdx = -1
        for (let i = liveCaptionsCount - 1; i >= 0; i -= 1) {
          if (liveCaptions[i].id === prevId) {
            prevIdx = i
            break
          }
        }
        added =
          prevIdx >= 0
            ? Math.max(1, liveCaptionsCount - 1 - prevIdx)
            : Math.max(1, liveCaptionsCount - transcriptLastCountRef.current)
      } else {
        added = Math.max(1, liveCaptionsCount - transcriptLastCountRef.current)
      }

      transcriptLastCaptionIdRef.current = lastCaptionId
      transcriptLastCountRef.current = liveCaptionsCount

      if (transcriptPinnedRef.current) {
        pinTranscriptToBottomNow(transcriptListNode)
      } else {
        setTranscriptNewCount((prev) => prev + added)
        setTranscriptScrolledUp(true)
      }
      return
    }

    if (transcriptPinnedRef.current) {
      pinTranscriptToBottomNow(transcriptListNode)
    }
  }, [
    transcriptOpen,
    transcriptListNode,
    compactFloating,
    isDmMinimized,
    expanded,
    activeCallId,
    liveCaptions,
    liveCaptionsCount,
    lastCaptionId,
    pinTranscriptToBottomNow,
  ])

  // Keep sticky bottom locked when the transcript pane resizes (docked <-> expanded, mobile keyboard)
  useEffect(() => {
    if (!transcriptOpen || !transcriptListNode || typeof ResizeObserver === 'undefined') return
    const ro = new ResizeObserver(() => {
      if (transcriptMountedReadyRef.current && transcriptPinnedRef.current) {
        pinTranscriptToBottomNow(transcriptListNode)
      }
    })
    ro.observe(transcriptListNode)
    return () => ro.disconnect()
  }, [transcriptOpen, transcriptListNode, pinTranscriptToBottomNow])

  // Break stickiness immediately on upward wheel / touch / keyboard scroll intent so live captions never fight reading
  useEffect(() => {
    if (!transcriptOpen || !transcriptListNode) return
    const container = transcriptListNode
    let touchStartY = 0
    let lastTouchY = 0

    const unpinIfScrollableUp = () => {
      clearTranscriptSmoothGuard()
      if (container.scrollTop > 0) {
        transcriptPinnedRef.current = false
        setTranscriptScrolledUp(true)
      }
    }

    const onWheel = (e: WheelEvent) => {
      if (e.deltaY < 0) {
        unpinIfScrollableUp()
      }
    }
    const onTouchStart = (e: TouchEvent) => {
      clearTranscriptSmoothGuard()
      touchStartY = e.touches[0]?.clientY ?? 0
      lastTouchY = touchStartY
    }
    const onTouchMove = (e: TouchEvent) => {
      const y = e.touches[0]?.clientY ?? touchStartY
      if (y > lastTouchY + 3 || (y >= lastTouchY && y > touchStartY + 4)) {
        unpinIfScrollableUp()
      }
      lastTouchY = y
    }
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'PageUp' || e.key === 'ArrowUp' || e.key === 'Home') {
        unpinIfScrollableUp()
      }
    }

    container.addEventListener('wheel', onWheel, { passive: true })
    container.addEventListener('touchstart', onTouchStart, { passive: true })
    container.addEventListener('touchmove', onTouchMove, { passive: true })
    container.addEventListener('keydown', onKeyDown)
    return () => {
      container.removeEventListener('wheel', onWheel)
      container.removeEventListener('touchstart', onTouchStart)
      container.removeEventListener('touchmove', onTouchMove)
      container.removeEventListener('keydown', onKeyDown)
    }
  }, [transcriptOpen, transcriptListNode, clearTranscriptSmoothGuard])

  const handleTranscriptScroll = useCallback(() => {
    const el = transcriptListRef.current
    if (!el || !transcriptMountedReadyRef.current) return
    const distFromBottom = el.scrollHeight - el.scrollTop - el.clientHeight
    if (transcriptProgrammaticScrollRef.current) {
      if (distFromBottom <= 48) {
        clearTranscriptSmoothGuard()
      }
      return
    }
    if (distFromBottom <= 48) {
      transcriptPinnedRef.current = true
      setTranscriptScrolledUp(false)
      setTranscriptNewCount(0)
    } else {
      transcriptPinnedRef.current = false
      setTranscriptScrolledUp(true)
    }
  }, [clearTranscriptSmoothGuard])

  const handleJumpTranscriptToLatest = useCallback(() => {
    const el = transcriptListRef.current
    transcriptPinnedRef.current = true
    setTranscriptScrolledUp(false)
    setTranscriptNewCount(0)
    onPlaySound?.('click')
    if (!el) return
    clearTranscriptSmoothGuard()
    transcriptProgrammaticScrollRef.current = true
    el.scrollTo({ top: el.scrollHeight, behavior: 'smooth' })
    transcriptSmoothTargetTimerRef.current = window.setTimeout(() => {
      transcriptSmoothTargetTimerRef.current = null
      transcriptProgrammaticScrollRef.current = false
      if (transcriptListRef.current === el && transcriptPinnedRef.current) {
        el.scrollTop = el.scrollHeight
      }
    }, 450)
  }, [clearTranscriptSmoothGuard, onPlaySound])

  const isAudioPopoverVisible = audioMenuOpen && Boolean(activeCall)

  useBackHandler(isDmFullScreen, () => {
    if (activeCall) {
      setDmMinimizedCallId(activeCall.callId)
      onCompactCall?.()
      if (expanded) onToggleExpand()
    }
  })
  useBackHandler(Boolean(activeCall && expanded && !isDmCall), () => {
    onCompactCall?.()
    onToggleExpand()
  })
  useBackHandler(Boolean(activeCall) && transcriptOpen, () => setTranscriptOpen(false))
  useBackHandler(Boolean(activeCall && (roomGamePinned || pinnedVideoPubkey)), () => {
    setPinnedRoomGameKey(null)
    setPinnedVideoPubkey(null)
  })
  useBackHandler(isAudioPopoverVisible, () => setAudioMenuOpen(false))

  useEffect(() => {
    if (!isAudioPopoverVisible) return
    const onPointerDown = (e: PointerEvent) => {
      if (audioWrapRef.current && !audioWrapRef.current.contains(e.target as Node)) {
        setAudioMenuOpen(false)
      }
    }
    document.addEventListener('pointerdown', onPointerDown)
    return () => document.removeEventListener('pointerdown', onPointerDown)
  }, [isAudioPopoverVisible])

  useEffect(() => {
    if (
      !activeCall ||
      (!expanded &&
        !isDmFullScreen &&
        !isAudioPopoverVisible &&
        !pinnedVideoPubkey &&
        !roomGamePinned &&
        !transcriptOpen)
    ) {
      return
    }
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault()
        if (isAudioPopoverVisible) {
          setAudioMenuOpen(false)
        } else if (roomGamePinned) {
          setPinnedRoomGameKey(null)
        } else if (pinnedVideoPubkey) {
          setPinnedVideoPubkey(null)
        } else if (transcriptOpen) {
          setTranscriptOpen(false)
        } else if (isDmFullScreen) {
          setDmMinimizedCallId(activeCall.callId)
          onCompactCall?.()
          if (expanded) onToggleExpand()
        } else if (expanded) {
          onCompactCall?.()
          onToggleExpand()
        }
      }
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [
    expanded,
    isDmFullScreen,
    activeCall,
    isAudioPopoverVisible,
    pinnedVideoPubkey,
    roomGamePinned,
    transcriptOpen,
    onToggleExpand,
    onCompactCall,
  ])

  if (!activeCall) {
    if (!endedTranscript) return null

    const lineCount = endedTranscript.entries.length

    const handlePromptSave = () => {
      if (promptSaved) return
      transcription.downloadEndedCallTranscript()
      onPlaySound?.('click')
      setPromptSaved(true)
      if (promptDismissTimerRef.current !== null) {
        window.clearTimeout(promptDismissTimerRef.current)
      }
      promptDismissTimerRef.current = window.setTimeout(() => {
        promptDismissTimerRef.current = null
        transcription.dismissEndedCallTranscript()
      }, 1100)
    }

    const handlePromptCopy = async () => {
      if (!endedTranscript.plainText.trim()) return
      try {
        await navigator.clipboard.writeText(endedTranscript.plainText)
        onPlaySound?.('click')
        setPromptCopied(true)
        engine.pushToast('success', 'Copied timestamped transcript')
        if (promptCopyTimerRef.current !== null) {
          window.clearTimeout(promptCopyTimerRef.current)
        }
        promptCopyTimerRef.current = window.setTimeout(() => {
          promptCopyTimerRef.current = null
          setPromptCopied(false)
        }, 1800)
      } catch {
        engine.pushToast('error', 'Failed to copy transcript')
      }
    }

    const handlePromptDismiss = () => {
      if (promptDismissTimerRef.current !== null) {
        window.clearTimeout(promptDismissTimerRef.current)
        promptDismissTimerRef.current = null
      }
      onPlaySound?.('click')
      transcription.dismissEndedCallTranscript()
    }

    return createPortal(
      <aside
        className="ag-transcript-save-prompt"
        role="status"
        aria-live="polite"
        aria-label="Call transcript saved"
      >
        <div className="ag-transcript-prompt-top">
          <span className="ag-transcript-prompt-icon" aria-hidden="true">
            <Captions size={15} />
          </span>
          <div className="ag-transcript-prompt-copy">
            <span className="ag-transcript-prompt-title">Call transcript saved</span>
            <span className="ag-transcript-prompt-sub truncate">
              {lineCount} {lineCount === 1 ? 'line' : 'lines'} · {endedTranscript.callTitle} · Kept
              30 days
            </span>
          </div>
          <button
            type="button"
            className="ag-transcript-prompt-dismiss"
            onClick={handlePromptDismiss}
            title="Dismiss"
            aria-label="Dismiss transcript prompt"
          >
            <X size={14} />
          </button>
        </div>

        <div className="ag-transcript-prompt-actions">
          <button
            type="button"
            className={`ag-transcript-prompt-btn primary ${promptSaved ? 'is-done' : ''}`}
            onClick={handlePromptSave}
          >
            {promptSaved ? <Check size={13} /> : <Download size={13} />}
            <span>{promptSaved ? 'Downloaded' : 'Download .md'}</span>
          </button>
          <button
            type="button"
            className="ag-transcript-prompt-btn"
            onClick={() => void handlePromptCopy()}
          >
            {promptCopied ? <Check size={13} /> : <Copy size={13} />}
            <span>{promptCopied ? 'Copied' : 'Copy'}</span>
          </button>
        </div>
      </aside>,
      document.body,
    )
  }

  const isParticipantShielded = (p: CallParticipant) => {
    if (p.isSelf) return false
    if (contentFilter.shouldAllowScreenedCallVideo(p.pubkey, false)) return false
    return Boolean(p.isUntrusted) || !engine.isTrusted(p.pubkey)
  }

  const remoteParticipants = activeCall.participants.filter((p) => !p.isSelf)
  const trustedRemoteParticipants = remoteParticipants.filter((p) => !isParticipantShielded(p))
  const activeSpeaker =
    activeCall.participants.find((p) => p.isSpeaking && !isParticipantShielded(p)) ?? null
  const count = Math.max(1, Math.min(activeCall.maxParticipants, activeCall.participants.length))

  const recorders = activeCall.participants.filter((p) => p.isRecording)
  const remoteRecorders = recorders.filter((p) => !p.isSelf)
  const isAnyRecording = activeCall.localRecording || recorders.length > 0
  const recTimer =
    activeCall.localRecording && activeCall.localRecordingStartedAt
      ? formatCallDuration(activeCall.localRecordingStartedAt, nowMs)
      : null

  const recSize = activeCall.localRecording
    ? formatRecordingBytes(activeCall.localRecordingBytes)
    : null

  let recPillLabel: string | null = null
  let recPillTitle = ''
  if (isAnyRecording) {
    if (activeCall.localRecording && remoteRecorders.length === 0) {
      recPillLabel = `REC · ${recTimer ?? '00:00'} · ${recSize ?? '0 KB'}`
      recPillTitle = `You are recording this call (${recSize ?? '0 KB'}${activeCall.localRecordingMode ? `, ${activeCall.localRecordingMode}` : ''})`
    } else if (activeCall.localRecording && remoteRecorders.length > 0) {
      recPillLabel = `REC · ${recTimer ?? '00:00'} · ${recSize ?? '0 KB'} · +${remoteRecorders.length}`
      recPillTitle = `You (${recSize ?? '0 KB'}) and ${remoteRecorders.map((p) => p.displayHandle).join(', ')} are recording this call`
    } else if (remoteRecorders.length === 1) {
      const peer = remoteRecorders[0]
      const shortName = peer.nickname ? `@${peer.nickname}` : peer.displayHandle
      recPillLabel = `REC · ${shortName}`
      recPillTitle = `${peer.displayHandle} is recording this call`
    } else {
      recPillLabel = `REC · ${remoteRecorders.length} recording`
      recPillTitle = `${remoteRecorders.map((p) => p.displayHandle).join(', ')} are recording this call`
    }
  }

  const isOutgoingRinging =
    calls.isOutgoingDmRinging || activeCall.status === 'ringing-out'

  const statusText =
    isOutgoingRinging
      ? 'Ringing…'
      : activeCall.status === 'connecting'
        ? 'Connecting…'
        : formatCallDuration(activeCall.connectedAt ?? activeCall.startedAt, nowMs)

  const handleToggleMute = () => {
    onPlaySound?.('click')
    calls.toggleMute()
  }

  const handleToggleDeafen = () => {
    onPlaySound?.('click')
    calls.toggleDeafen()
  }

  const handleToggleCamera = () => {
    onPlaySound?.('click')
    void calls.toggleCamera()
  }

  const handleToggleScreen = () => {
    onPlaySound?.('click')
    void calls.toggleScreenShare()
  }

  const handleToggleRecording = async () => {
    if (!activeCall.recordingSupported || togglingRec) return
    setTogglingRec(true)
    try {
      await calls.toggleRecording()
    } finally {
      setTogglingRec(false)
    }
  }

  const handleLeave = () => {
    onPlaySound?.('call-leave')
    calls.leaveCall()
  }

  const compactVideos = gameVideoDock && !expanded ? activeCall.participants.filter(
    (peer) => hasParticipantLiveVideo(peer, isParticipantShielded(peer)),
  ) : []
  const audioSinks = (
    <>
      <div className="sr-only" aria-hidden="true">
        {trustedRemoteParticipants.map((p) => (
          <RemoteAudioTrack
            key={p.pubkey}
            stream={p.stream}
            deafened={activeCall.localDeafened}
            sinkId={calls.selectedAudioOutputId}
          />
        ))}
      </div>
      {gameVideoDock && compactVideos.length > 0 && createPortal(
        <div className="ag-game-compact-video-rail" role="region" aria-label="Call videos">
          {compactVideos.map((peer) => {
            const name = peer.isSelf ? 'You' : peer.displayHandle || peer.nickname || 'Participant'
            const screenVideo = !peer.isSelf && contentFilter.shouldScreenCallVideo(peer.pubkey, false)
            return (
              <button key={peer.pubkey} type="button" className="ag-game-compact-video"
                aria-label={`Expand ${name} video`} title={`Expand ${name} video`}
                onClick={() => {
                  setPinnedVideoPubkey(peer.pubkey)
                  onToggleExpand()
                }}>
                <DmVideoFeed stream={peer.stream} pubkey={peer.pubkey} contain={peer.screenSharing}
                  mirrored={peer.isSelf && !peer.screenSharing && !dmCameraRear}
                  screenVideo={screenVideo} contentFilter={screenVideo ? contentFilter : undefined}
                  className="ag-game-compact-video-player" />
                <span className="truncate">{name}</span>
              </button>
            )
          })}
        </div>,
        gameVideoDock,
      )}
    </>
  )

  const recBadge = recPillLabel ? (
    <span className="ag-call-rec-pill mono" role="status" title={recPillTitle} aria-label={recPillTitle}>
      <span className="ag-call-rec-pill-dot" aria-hidden="true" />
      <span className="truncate">{recPillLabel}</span>
    </span>
  ) : null

  const isGeoCall = engine.bitchatEnabled && activeCall.mode === 'geo'
  const isTopicCall = isGeoCall && isTopicChannel(activeCall.geohash ?? '')
  const isGroupCall = activeCall.mode === 'server' || isGeoCall
  const geoTag = activeCall.geohash ? formatBitchatChannelLabel(activeCall.geohash) : null
  const roomTitle = isGeoCall ? geoTag || activeCall.title : activeCall.title.replace(/ · Voice Lounge$/, '')

  const handleReturnToCall = () => {
    onPlaySound?.('click')
    if (onReturnToCall) {
      onReturnToCall()
      return
    }
    if (isGeoCall && activeCall.geohash) {
      engine.tuneGeohash(activeCall.geohash)
    } else {
      onToggleExpand()
    }
  }

  const pinGameToCompactStage = gameFeed && !gameVideoDock ? (
    <button type="button" className="ag-call-mini-btn sm"
      onClick={gameFeed.pin} title={`Pin ${gameFeed.label} to compact stage`}
      aria-label={`Pin ${gameFeed.label} to compact stage`}>
      <Gamepad2 size={14} />
    </button>
  ) : null

  const toggleGameStageSize = () => {
    if (expanded) {
      if (activeCall.mode === 'dm') setDmMinimizedCallId(activeCall.callId)
      onCompactCall?.()
    }
    onToggleExpand()
  }

  // Dedicated native 1-on-1 stage remains the full-size DM call view.
  if (activeCall.mode === 'dm') {
    const selfParticipant = activeCall.participants.find((p) => p.isSelf) ?? null
    const remotePeer = activeCall.participants.find((p) => !p.isSelf) ?? null
    const dmPeerPubkey = remotePeer?.pubkey ?? activeCall.peerPubkey ?? ''
    const dmPeerName =
      remotePeer?.nickname || activeCall.title || remotePeer?.displayHandle || 'Direct Call'
    const dmPeerHandle =
      remotePeer?.displayHandle && remotePeer.displayHandle !== dmPeerName
        ? remotePeer.displayHandle
        : null
    const dmPeerAvatarUrl = dmPeerPubkey ? engine.getProfilePicture(dmPeerPubkey) : undefined
    const dmPeerColor = dmPeerPubkey ? pubkeyToColor(dmPeerPubkey) : undefined

    const dmStatusText = isOutgoingRinging
      ? 'Ringing…'
      : activeCall.status === 'connecting'
        ? remotePeer
          ? 'Connecting…'
          : 'Calling…'
        : formatCallDuration(activeCall.connectedAt ?? activeCall.startedAt, nowMs)

    const remoteHasVideo = Boolean(remotePeer && hasParticipantLiveVideo(remotePeer, false))
    const selfHasVideo = Boolean(selfParticipant && hasParticipantLiveVideo(selfParticipant, false))
    const isVideoStage =
      remoteHasVideo || selfHasVideo || activeCall.localCameraOn || activeCall.localScreenSharing
    const remoteSpeaking = Boolean(remotePeer?.isSpeaking)
    const remoteLevelScale = remotePeer
      ? 1 + Math.min(0.38, remotePeer.audioLevel * 0.55)
      : 1
    const isRingingOrCalling =
      isOutgoingRinging || activeCall.status === 'connecting'

    const switchCameraFn = (
      calls as CallEngine & { switchCamera?: () => Promise<boolean> }
    ).switchCamera
    const hasSwitchCamera = typeof switchCameraFn === 'function'

    const handleMinimizeDm = () => {
      onPlaySound?.('click')
      setAudioMenuOpen(false)
      setDmMinimizedCallId(activeCall.callId)
      onCompactCall?.()
      if (expanded) onToggleExpand()
    }

    const handleExpandDm = () => {
      onPlaySound?.('click')
      setDmMinimizedCallId(null)
      if ((compactFloating || gameFeed) && !expanded) {
        onToggleExpand()
      }
    }

    const handleFlipCamera = () => {
      if (!switchCameraFn) return
      onPlaySound?.('click')
      void switchCameraFn().then((ok) => {
        if (ok) setDmCameraRear((prev) => !prev)
      })
    }

    const handleTapPip = () => {
      onPlaySound?.('click')
      if (hasSwitchCamera && !activeCall.localScreenSharing) {
        handleFlipCamera()
        return
      }
      setDmPipCorner((prev) =>
        prev === 'br' ? 'bl' : prev === 'bl' ? 'tr' : prev === 'tr' ? 'tl' : 'br',
      )
    }

    const dmSelectedOutputDevice =
      calls.audioOutputDevices.find((d) => d.deviceId === calls.selectedAudioOutputId) ?? null
    const dmSelectedInputDevice =
      calls.audioInputDevices.find((d) => d.deviceId === calls.selectedAudioInputId) ?? null
    const dmActiveOutputRoute: AudioRouteKind = dmSelectedOutputDevice
      ? classifyAudioRoute(dmSelectedOutputDevice.label)
      : dmSelectedInputDevice && classifyAudioRoute(dmSelectedInputDevice.label) === 'bluetooth'
        ? 'bluetooth'
        : 'speaker'
    const dmHasDefaultOutputEntry = calls.audioOutputDevices.some(
      (d) => d.deviceId === '' || d.deviceId === 'default',
    )
    const dmRecentCaptions = transcription.liveCaptionsEnabled
      ? transcription.liveCaptions.slice(-3).filter((entry) => nowMs - entry.timestamp < 24_000)
      : []
    const dmShowCaptions =
      transcription.liveCaptionsEnabled &&
      (dmRecentCaptions.length > 0 ||
        transcription.modelStatus === 'downloading' ||
        transcription.modelStatus === 'error')
    const dmMiniCaptions = dmRecentCaptions.slice(-2)
    const dmMiniCaptionsDock = dmShowCaptions ? (
      <div
        className="ag-call-mini-cc-dock"
        role="log"
        aria-live="polite"
        aria-label="Live call captions"
      >
        {transcription.modelStatus === 'downloading' && (
          <div className="ag-call-mini-cc-status mono" role="status">
            <Loader2 size={11} className="ag-spin" />
            <span className="truncate">
              Loading {transcription.activeModel.label} ·{' '}
              {Math.round(transcription.downloadProgress)}%
            </span>
          </div>
        )}
        {transcription.modelStatus === 'error' && transcription.modelError && (
          <div className="ag-call-mini-cc-status error" role="alert">
            <AlertCircle size={11} />
            <span className="truncate">{transcription.modelError}</span>
          </div>
        )}
        {dmMiniCaptions.map((entry) => (
          <div
            key={entry.id}
            className={`ag-call-mini-cc-line ${
              nowMs - entry.timestamp >= 12_000 ? 'fading' : ''
            }`}
          >
            <span
              className="ag-call-cc-speaker"
              style={{ color: pubkeyToColor(entry.pubkey) }}
            >
              {entry.nickname ? `@${entry.nickname}` : entry.displayHandle}
            </span>
            <span className="ag-call-mini-cc-text">{entry.text}</span>
          </div>
        ))}
      </div>
    ) : null
    const screenRemoteVideo = Boolean(
      remotePeer && contentFilter.shouldScreenCallVideo(remotePeer.pubkey, false),
    )

    // Minimized / Out-of-Context Floating Direct Call UI (Compact Pill OR 16:10 Video PiP, always portaled!)
    if (isDmMinimized) {
      const dmPipParticipant =
        remoteHasVideo && remotePeer
          ? remotePeer
          : selfHasVideo && selfParticipant
            ? selfParticipant
            : null
      const dmHasLivePipVideo = Boolean(dmPipParticipant)
      const dmPipScreenVideo = Boolean(
        dmPipParticipant &&
          !dmPipParticipant.isSelf &&
          contentFilter.shouldScreenCallVideo(dmPipParticipant.pubkey, false),
      )

      if (dmHasLivePipVideo && dmPipParticipant && !pipCollapsed && !gameVideoDock) {
        return (
          <>
            {audioSinks}
            {typeof document !== 'undefined' &&
              createPortal(
                <div
                  className="ag-call-mini-pip-stack"
                  data-floating-context={floatingContext}
                  style={{ width: `${miniPipResize.width}px` }}
                >
                  {dmMiniCaptionsDock}
                  <div
                    className={`ag-call-mini-pip is-dm ${remoteSpeaking ? 'is-speaking' : ''} ${
                      isAnyRecording ? 'is-recording' : ''
                    } ${miniPipResize.resizing ? 'is-resizing' : ''}`}
                    data-floating-context={floatingContext}
                    role="region"
                    aria-label={`Active direct video call with ${dmPeerName}`}
                  >
                    <PipResizeHandles onStartResize={miniPipResize.startCornerResize} />
                    <div
                      className="ag-call-mini-pip-stage"
                      role="button"
                      tabIndex={0}
                      {...miniPipResize.pinchProps}
                      onClick={() => {
                        if (miniPipResize.shouldSuppressClick()) return
                        handleExpandDm()
                      }}
                      onKeyDown={(e) => {
                        if (e.key === 'Enter' || e.key === ' ') {
                          e.preventDefault()
                          handleExpandDm()
                        }
                      }}
                      title="Return to full-screen call"
                    >
                      <DmVideoFeed
                        stream={dmPipParticipant.stream}
                        pubkey={dmPipParticipant.pubkey}
                        mirrored={dmPipParticipant.isSelf && !dmPipParticipant.screenSharing}
                        contain={dmPipParticipant.screenSharing}
                        screenVideo={dmPipScreenVideo}
                        contentFilter={dmPipScreenVideo ? contentFilter : undefined}
                        className="ag-call-mini-pip-video"
                      />
                      <span className="ag-call-mini-pip-badge mono" aria-hidden="true">
                        <span
                          className={`ag-call-mini-dot ${
                            isAnyRecording
                              ? 'is-rec'
                              : isRingingOrCalling
                                ? 'is-warn'
                                : 'is-live'
                          }`}
                        />
                        <span>{isAnyRecording ? 'REC' : dmPipParticipant.isSelf ? 'YOU' : 'LIVE'}</span>
                      </span>
                      <button
                        type="button"
                        className="ag-call-mini-pip-collapse"
                        onClick={(e) => {
                          e.stopPropagation()
                          onPlaySound?.('click')
                          setPipCollapsed(true)
                        }}
                        title="Collapse to audio pill"
                        aria-label="Collapse video preview to audio pill"
                      >
                        <Minimize2 size={12} />
                      </button>
                    </div>

                    <div className="ag-call-mini-pip-bar">
                      <button
                        type="button"
                        className="ag-call-mini-pip-info"
                        onClick={handleExpandDm}
                        title="Return to full-screen call"
                      >
                        <span className="ag-call-mini-title truncate">{dmPeerName}</span>
                        <span className="ag-call-mini-meta mono">{dmStatusText}</span>
                      </button>
                      <div className="ag-call-mini-actions">
                        {pinGameToCompactStage}
                        <button
                          type="button"
                          className={`ag-call-mini-btn sm ${activeCall.localMuted ? 'is-muted' : ''}`}
                          onClick={handleToggleMute}
                          aria-pressed={activeCall.localMuted}
                          aria-label={activeCall.localMuted ? 'Unmute microphone' : 'Mute microphone'}
                          title={activeCall.localMuted ? 'Unmute' : 'Mute'}
                        >
                          {activeCall.localMuted ? <MicOff size={13} /> : <Mic size={13} />}
                        </button>
                        <button
                          type="button"
                          className="ag-call-mini-btn sm"
                          onClick={handleExpandDm}
                          aria-label="Expand call"
                          title="Expand call"
                        >
                          <Maximize2 size={13} />
                        </button>
                        <button
                          type="button"
                          className="ag-call-mini-btn sm hangup"
                          onClick={handleLeave}
                          aria-label="End call"
                          title="End call"
                        >
                          <PhoneOff size={13} />
                        </button>
                      </div>
                    </div>
                  </div>
                </div>,
                floatingDock ?? document.body,
              )}
          </>
        )
      }

      const dmMiniPillEl = (
        <div
          className={`ag-call-mini-pill ag-dm-call-pill ${remoteSpeaking ? 'is-speaking' : ''} ${
            isAnyRecording ? 'is-recording' : ''
          }`}
          data-floating-context={floatingContext}
          role="region"
          aria-label={`Active direct call with ${dmPeerName}`}
        >
          <button
            type="button"
            className="ag-call-mini-main ag-dm-call-pill-main"
            onClick={handleExpandDm}
            title="Return to full-screen call"
          >
            <span
              className={`ag-call-mini-dot ${
                isAnyRecording
                  ? 'is-rec'
                  : isRingingOrCalling
                    ? 'is-warn'
                    : 'is-live'
              }`}
              aria-hidden="true"
            />
            <span
              className={`ag-call-mini-avatar-wrap ag-dm-call-pill-avatar-wrap ${
                remoteSpeaking ? 'speaking' : ''
              }`}
            >
              <AvatarImg
                pubkey={dmPeerPubkey}
                pictureUrl={dmPeerAvatarUrl}
                width={26}
                height={26}
                className="ag-call-mini-avatar ag-dm-call-pill-avatar"
              />
            </span>
            <span className="ag-call-mini-copy ag-dm-call-pill-copy">
              <span className="ag-call-mini-title-row">
                <span className="ag-call-mini-title ag-dm-call-pill-name truncate">
                  {dmPeerName}
                </span>
                {remoteSpeaking && (
                  <Waves
                    size={11}
                    className="ag-call-mini-wave"
                    aria-hidden="true"
                  />
                )}
              </span>
              <span className="ag-call-mini-meta ag-dm-call-pill-status mono">
                {isAnyRecording && (
                  <span className="ag-call-rec-pill-dot" aria-hidden="true" />
                )}
                <span>{dmStatusText}</span>
              </span>
            </span>
          </button>

          <div className="ag-call-mini-actions ag-dm-call-pill-actions">
            {pinGameToCompactStage}
            {dmHasLivePipVideo && !gameVideoDock && (
              <button
                type="button"
                className="ag-call-mini-btn"
                onClick={() => {
                  onPlaySound?.('click')
                  setPipCollapsed(false)
                }}
                aria-label="Show video preview"
                title="Show video preview"
              >
                <Video size={13} />
              </button>
            )}
            <button
              type="button"
              className={`ag-call-mini-btn ag-dm-call-pill-btn ${
                activeCall.localMuted ? 'is-muted muted' : ''
              }`}
              onClick={handleToggleMute}
              aria-pressed={activeCall.localMuted}
              aria-label={activeCall.localMuted ? 'Unmute microphone' : 'Mute microphone'}
              title={activeCall.localMuted ? 'Unmute' : 'Mute'}
            >
              {activeCall.localMuted ? <MicOff size={14} /> : <Mic size={14} />}
            </button>
            <button
              type="button"
              className="ag-call-mini-btn ag-dm-call-pill-btn"
              onClick={handleExpandDm}
              aria-label="Expand call"
              title="Expand call"
            >
              <Maximize2 size={13} />
            </button>
            <button
              type="button"
              className="ag-call-mini-btn ag-dm-call-pill-btn hangup"
              onClick={handleLeave}
              aria-label="End call"
              title="End call"
            >
              <PhoneOff size={14} />
            </button>
          </div>
        </div>
      )

      return (
        <>
          {audioSinks}
          {typeof document !== 'undefined' &&
            createPortal(
              !gameVideoDock && dmMiniCaptionsDock ? (
                <div
                  className="ag-call-mini-pill-stack"
                  data-floating-context={floatingContext}
                >
                  {dmMiniCaptionsDock}
                  {dmMiniPillEl}
                </div>
              ) : (
                dmMiniPillEl
              ),
              floatingDock ?? document.body,
            )}
        </>
      )
    }

    // Full-Screen Native 1-on-1 Direct Call Experience (Audio & Video States)
    return (
      <>
        {audioSinks}
        {typeof document !== 'undefined' &&
          createPortal(
            <section
              className={`ag-dm-call-view ${isVideoStage ? 'is-video' : 'is-audio'}`}
              role="dialog"
              aria-modal="true"
              aria-label={`Direct call with ${dmPeerName}`}
            >
              {/* Full-Bleed Edge-to-Edge Video Layer (when remote video is live) */}
              {isVideoStage && remoteHasVideo && remotePeer && (
                <div className="ag-dm-call-video-stage">
                  <DmVideoFeed
                    stream={remotePeer.stream}
                    pubkey={remotePeer.pubkey}
                    contain={remotePeer.screenSharing}
                    screenVideo={screenRemoteVideo}
                    contentFilter={screenRemoteVideo ? contentFilter : undefined}
                    className="ag-dm-call-remote-video"
                  />
                </div>
              )}

              {/* Subtle Top Header Bar */}
              <header className={`ag-dm-call-top ${isVideoStage ? 'is-frosted' : ''}`}>
                <button
                  type="button"
                  className="ag-dm-call-min-btn"
                  onClick={handleMinimizeDm}
                  aria-label="Minimize call"
                  title="Minimize to floating pill (Esc)"
                >
                  <ChevronDown size={22} />
                </button>

                <div className="ag-dm-call-top-center">
                  {isVideoStage ? (
                    <div className="ag-dm-call-top-identity">
                      <span className="ag-dm-call-top-name truncate">{dmPeerName}</span>
                      <span className="ag-dm-call-top-sub mono">
                        <Lock size={10} aria-hidden="true" />
                        <span>{dmStatusText}</span>
                        {remotePeer?.audioMuted && <span>· Muted</span>}
                      </span>
                    </div>
                  ) : (
                    <span className="ag-dm-call-e2ee-pill">
                      <Lock size={12} aria-hidden="true" />
                      <span>End-to-end encrypted</span>
                    </span>
                  )}
                  {recBadge}
                </div>

                <div className="ag-dm-call-top-right">
                  {/* Audio Output / Mic Selector */}
                  <div
                    className={`ag-dm-call-audio-wrap ${isAudioPopoverVisible ? 'open' : ''}`}
                    ref={audioWrapRef}
                  >
                    <button
                      type="button"
                      className={`ag-dm-call-top-icon-btn ${
                        isAudioPopoverVisible || dmActiveOutputRoute !== 'speaker' ? 'active' : ''
                      }`}
                      onClick={() => {
                        onPlaySound?.('click')
                        setAudioMenuOpen((prev) => {
                          const next = !prev
                          if (next) void calls.refreshAudioDevices()
                          return next
                        })
                      }}
                      aria-haspopup="menu"
                      aria-expanded={isAudioPopoverVisible}
                      aria-label="Audio output and microphone devices"
                      title="Audio output & mic"
                    >
                      {renderAudioRouteIcon(dmActiveOutputRoute, 17)}
                    </button>

                    {isAudioPopoverVisible && (
                      <div
                        className="ag-call-audio-menu ag-dm-call-audio-menu"
                        role="menu"
                        aria-label="Audio output and microphone selection"
                      >
                        <div className="ag-call-audio-sec-head mono">AUDIO OUTPUT</div>
                        {calls.supportsAudioOutputSelection ? (
                          <div className="ag-call-audio-list">
                            {!dmHasDefaultOutputEntry && (
                              <button
                                type="button"
                                role="menuitemcheckbox"
                                aria-checked={calls.selectedAudioOutputId === ''}
                                className={`ag-call-audio-opt ${
                                  calls.selectedAudioOutputId === '' ? 'selected' : ''
                                }`}
                                onClick={() => {
                                  calls.selectAudioOutput('')
                                  onPlaySound?.('click')
                                  setAudioMenuOpen(false)
                                }}
                              >
                                <span className="ag-call-audio-opt-left">
                                  <Volume2 size={14} />
                                  <span className="truncate">System Default</span>
                                </span>
                                {calls.selectedAudioOutputId === '' && (
                                  <Check size={13} className="ag-call-quality-check" />
                                )}
                              </button>
                            )}
                            {calls.audioOutputDevices.map((dev, idx) => {
                              const label = formatAudioDeviceLabel(dev, idx, 'audiooutput')
                              const route = classifyAudioRoute(label)
                              const selected =
                                calls.selectedAudioOutputId === dev.deviceId ||
                                (calls.selectedAudioOutputId === '' && dev.deviceId === 'default')
                              return (
                                <button
                                  key={dev.deviceId || `dm-out-${idx}`}
                                  type="button"
                                  role="menuitemcheckbox"
                                  aria-checked={selected}
                                  className={`ag-call-audio-opt ${selected ? 'selected' : ''}`}
                                  onClick={() => {
                                    calls.selectAudioOutput(dev.deviceId)
                                    onPlaySound?.('click')
                                    setAudioMenuOpen(false)
                                  }}
                                >
                                  <span className="ag-call-audio-opt-left">
                                    {renderAudioRouteIcon(route, 14)}
                                    <span className="truncate">{label}</span>
                                  </span>
                                  {selected && (
                                    <Check size={13} className="ag-call-quality-check" />
                                  )}
                                </button>
                              )
                            })}
                          </div>
                        ) : !calls.supportsSystemAudioOutputPicker ? (
                          <p className="ag-call-audio-note">
                            Speaker &amp; Bluetooth output is routed via your device&apos;s system
                            audio picker.
                          </p>
                        ) : null}

                        {calls.supportsSystemAudioOutputPicker && (
                          <button
                            type="button"
                            role="menuitem"
                            className="ag-call-audio-sys-btn"
                            onClick={() => {
                              onPlaySound?.('click')
                              void calls.promptSystemAudioOutput().then((ok) => {
                                if (ok) setAudioMenuOpen(false)
                              })
                            }}
                          >
                            <Volume2 size={13} />
                            <span>Choose System Output…</span>
                          </button>
                        )}

                        <div className="ag-call-audio-sec-head mono ag-call-audio-sec-divider">
                          MICROPHONE / INPUT
                        </div>
                        <div className="ag-call-audio-list">
                          {calls.audioInputDevices.length === 0 ? (
                            <div className="ag-call-audio-opt selected">
                              <span className="ag-call-audio-opt-left">
                                <Mic size={14} />
                                <span className="truncate">Default Microphone</span>
                              </span>
                              <Check size={13} className="ag-call-quality-check" />
                            </div>
                          ) : (
                            calls.audioInputDevices.map((dev, idx) => {
                              const label = formatAudioDeviceLabel(dev, idx, 'audioinput')
                              const route = classifyAudioRoute(label)
                              const selected =
                                calls.selectedAudioInputId === dev.deviceId ||
                                (calls.selectedAudioInputId === '' &&
                                  (dev.deviceId === 'default' || idx === 0))
                              return (
                                <button
                                  key={dev.deviceId || `dm-in-${idx}`}
                                  type="button"
                                  role="menuitemcheckbox"
                                  aria-checked={selected}
                                  disabled={switchingAudioInput}
                                  className={`ag-call-audio-opt ${selected ? 'selected' : ''}`}
                                  onClick={() => {
                                    if (switchingAudioInput) return
                                    onPlaySound?.('click')
                                    setSwitchingAudioInput(true)
                                    void calls
                                      .selectAudioInput(dev.deviceId)
                                      .then((ok) => {
                                        if (ok) setAudioMenuOpen(false)
                                      })
                                      .finally(() => setSwitchingAudioInput(false))
                                  }}
                                >
                                  <span className="ag-call-audio-opt-left">
                                    {renderAudioRouteIcon(route, 14, true)}
                                    <span className="truncate">{label}</span>
                                  </span>
                                  {selected && (
                                    <Check size={13} className="ag-call-quality-check" />
                                  )}
                                </button>
                              )
                            })
                          )}
                        </div>
                      </div>
                    )}
                  </div>

                  <button
                    type="button"
                    className={`ag-dm-call-top-icon-btn ${
                      transcription.liveCaptionsEnabled ? 'active' : ''
                    }`}
                    onClick={() => {
                      onPlaySound?.('click')
                      transcription.toggleLiveCaptions()
                    }}
                    aria-pressed={transcription.liveCaptionsEnabled}
                    aria-label={
                      transcription.liveCaptionsEnabled
                        ? 'Disable live captions'
                        : 'Enable live captions'
                    }
                    title="Live captions"
                  >
                    <Captions size={17} />
                  </button>
                </div>
              </header>

              {/* Centered Audio Hero (shown for Audio-Only calls AND while local video waits for remote video) */}
              {(!isVideoStage || !remoteHasVideo) && (
                <div className="ag-dm-call-audio-hero">
                  <div
                    className={`ag-dm-call-avatar-wrap ${remoteSpeaking ? 'speaking' : ''} ${
                      isRingingOrCalling ? 'ringing' : ''
                    }`}
                  >
                    {(remoteSpeaking || isRingingOrCalling) && (
                      <>
                        <span
                          className="ag-dm-call-halo"
                          style={
                            remoteSpeaking
                              ? { transform: `scale(${remoteLevelScale})` }
                              : undefined
                          }
                          aria-hidden="true"
                        />
                        <span className="ag-dm-call-halo outer" aria-hidden="true" />
                      </>
                    )}
                    <AvatarImg
                      pubkey={dmPeerPubkey}
                      pictureUrl={dmPeerAvatarUrl}
                      width={116}
                      height={116}
                      className="ag-dm-call-avatar"
                    />
                  </div>

                  <div className="ag-dm-call-identity">
                    <h2 className="ag-dm-call-peer-name truncate">{dmPeerName}</h2>
                    {dmPeerHandle && (
                      <p
                        className="ag-dm-call-peer-handle truncate"
                        style={dmPeerColor ? { color: dmPeerColor } : undefined}
                      >
                        {dmPeerHandle}
                      </p>
                    )}
                    <p className="ag-dm-call-status tabular">{dmStatusText}</p>
                    {remotePeer?.audioMuted && (
                      <span className="ag-dm-call-muted-chip">
                        <MicOff size={11} />
                        <span>Muted</span>
                      </span>
                    )}
                  </div>
                </div>
              )}

              {/* Floating Rounded Self-Camera Picture-in-Picture Preview (Resizable) */}
              {isVideoStage && selfHasVideo && selfParticipant && (
                <div
                  role="button"
                  tabIndex={0}
                  className={`ag-dm-call-pip corner-${dmPipCorner} ${
                    selfPipResize.resizing ? 'is-resizing' : ''
                  }`}
                  style={{ width: `${selfPipResize.width}px` }}
                  {...selfPipResize.pinchProps}
                  onClick={() => {
                    if (selfPipResize.shouldSuppressClick()) return
                    handleTapPip()
                  }}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter' || e.key === ' ') {
                      e.preventDefault()
                      handleTapPip()
                    }
                  }}
                  title={
                    hasSwitchCamera && !activeCall.localScreenSharing
                      ? 'Tap to flip camera · Drag corners or pinch to resize'
                      : 'Tap to move preview corner · Drag corners or pinch to resize'
                  }
                  aria-label={
                    hasSwitchCamera && !activeCall.localScreenSharing
                      ? 'Flip camera'
                      : 'Move self video preview corner'
                  }
                >
                  <PipResizeHandles onStartResize={selfPipResize.startCornerResize} />
                  <DmVideoFeed
                    stream={selfParticipant.stream}
                    pubkey={selfParticipant.pubkey}
                    mirrored={!activeCall.localScreenSharing && !dmCameraRear}
                    contain={activeCall.localScreenSharing}
                    className="ag-dm-call-pip-video"
                  />
                  {activeCall.localMuted && (
                    <span className="ag-dm-call-pip-muted" aria-label="Your mic is muted">
                      <MicOff size={11} />
                    </span>
                  )}
                </div>
              )}

              {/* Bottom Stack: Anchors Live Captions directly above Action Dock (never dead center of video) */}
              <div className="ag-dm-call-bottom-stack">
                {dmShowCaptions && (
                  <div className="ag-dm-call-cc-dock">
                    {transcription.modelStatus === 'downloading' && (
                      <div className="ag-call-cc-status mono" role="status">
                        <Loader2 size={12} className="ag-spin" />
                        <span className="truncate">
                          Loading {transcription.activeModel.label} ·{' '}
                          {Math.round(transcription.downloadProgress)}%
                        </span>
                      </div>
                    )}
                    {transcription.modelStatus === 'error' && transcription.modelError && (
                      <div className="ag-call-cc-status error" role="alert">
                        <AlertCircle size={12} />
                        <span className="truncate">{transcription.modelError}</span>
                      </div>
                    )}
                    {dmRecentCaptions.length > 0 && (
                      <div
                        className="ag-call-cc-overlay"
                        role="log"
                        aria-live="polite"
                        aria-label="Live call captions"
                      >
                        {dmRecentCaptions.map((entry) => (
                          <div
                            key={entry.id}
                            className={`ag-call-cc-line ${
                              nowMs - entry.timestamp >= 12_000 ? 'fading' : ''
                            }`}
                          >
                            <span
                              className="ag-call-cc-speaker"
                              style={{ color: pubkeyToColor(entry.pubkey) }}
                            >
                              {entry.nickname ? `@${entry.nickname}` : entry.displayHandle}
                            </span>
                            <span className="ag-call-cc-text">{entry.text}</span>
                          </div>
                        ))}
                      </div>
                    )}
                  </div>
                )}

                {/* Bottom Floating Circular Phone-Style Action Dock */}
                <div
                  className={`ag-dm-call-dock ${isVideoStage ? 'is-frosted' : ''}`}
                  role="toolbar"
                  aria-label="Direct call controls"
                >
                <div className="ag-dm-call-dock-item">
                  <button
                    type="button"
                    className={`ag-dm-call-round-btn ${activeCall.localMuted ? 'is-active-light' : ''}`}
                    onClick={handleToggleMute}
                    aria-pressed={activeCall.localMuted}
                    aria-label={activeCall.localMuted ? 'Unmute microphone' : 'Mute microphone'}
                    title={activeCall.localMuted ? 'Unmute microphone' : 'Mute microphone'}
                  >
                    {activeCall.localMuted ? <MicOff size={22} /> : <Mic size={22} />}
                  </button>
                  <span className="ag-dm-call-dock-label">
                    {activeCall.localMuted ? 'Unmute' : 'Mute'}
                  </span>
                </div>

                <div className="ag-dm-call-dock-item">
                  <button
                    type="button"
                    className={`ag-dm-call-round-btn ${activeCall.localCameraOn ? 'is-active-light' : ''}`}
                    onClick={handleToggleCamera}
                    aria-pressed={activeCall.localCameraOn}
                    aria-label={activeCall.localCameraOn ? 'Turn camera off' : 'Turn camera on'}
                    title={activeCall.localCameraOn ? 'Turn camera off' : 'Turn camera on'}
                  >
                    {activeCall.localCameraOn ? <Video size={22} /> : <VideoOff size={22} />}
                  </button>
                  <span className="ag-dm-call-dock-label">Camera</span>
                </div>

                {hasSwitchCamera && activeCall.localCameraOn && !activeCall.localScreenSharing && (
                  <div className="ag-dm-call-dock-item">
                    <button
                      type="button"
                      className="ag-dm-call-round-btn"
                      onClick={handleFlipCamera}
                      aria-label="Flip camera"
                      title="Flip camera"
                    >
                      <SwitchCamera size={22} />
                    </button>
                    <span className="ag-dm-call-dock-label">Flip</span>
                  </div>
                )}

                {activeCall.screenShareSupported && (
                  <div className="ag-dm-call-dock-item ag-desktop-only">
                    <button
                      type="button"
                      className={`ag-dm-call-round-btn ${
                        activeCall.localScreenSharing ? 'is-active-accent' : ''
                      }`}
                      onClick={handleToggleScreen}
                      aria-pressed={activeCall.localScreenSharing}
                      aria-label={
                        activeCall.localScreenSharing ? 'Stop screen share' : 'Share screen'
                      }
                      title={activeCall.localScreenSharing ? 'Stop screen share' : 'Share screen'}
                    >
                      {activeCall.localScreenSharing ? (
                        <MonitorOff size={22} />
                      ) : (
                        <MonitorUp size={22} />
                      )}
                    </button>
                    <span className="ag-dm-call-dock-label">
                      {activeCall.localScreenSharing ? 'Stop' : 'Share'}
                    </span>
                  </div>
                )}

                {activeCall.recordingSupported && (
                  <div className="ag-dm-call-dock-item">
                    <button
                      type="button"
                      className={`ag-dm-call-round-btn ${
                        activeCall.localRecording ? 'is-recording' : ''
                      }`}
                      disabled={togglingRec}
                      onClick={() => void handleToggleRecording()}
                      aria-pressed={activeCall.localRecording}
                      aria-label={
                        activeCall.localRecording ? 'Stop recording call' : 'Record call'
                      }
                      title={activeCall.localRecording ? 'Stop recording' : 'Record call'}
                    >
                      {activeCall.localRecording ? (
                        <Square size={18} fill="currentColor" />
                      ) : (
                        <Circle size={19} fill="currentColor" className="ag-call-rec-icon" />
                      )}
                    </button>
                    <span className="ag-dm-call-dock-label">
                      {activeCall.localRecording ? 'Stop' : 'Record'}
                    </span>
                  </div>
                )}

                <div className="ag-dm-call-dock-item">
                  <button
                    type="button"
                    className="ag-dm-call-round-btn hangup"
                    onClick={handleLeave}
                    aria-label="End call"
                    title="End call"
                  >
                    <PhoneOff size={24} />
                  </button>
                  <span className="ag-dm-call-dock-label">End</span>
                </div>
              </div>
              </div>
            </section>,
            document.body,
          )}
      </>
    )
  }

  // Portaled Floating Compact Active-Call Pill OR Video PiP (Group / Bitchat when browsing Globe, another room, or another workspace)
  const shouldFloatGroupCall =
    !expanded && (compactFloating || (dockContainer !== undefined && dockContainer === null))

  if (shouldFloatGroupCall) {
    const liveVideoCandidates = activeCall.participants.filter(
      (p) => !isParticipantShielded(p) && hasParticipantLiveVideo(p, false),
    )
    const pipVideoParticipant =
      (pinnedVideoPubkey
        ? liveVideoCandidates.find((p) => p.pubkey === pinnedVideoPubkey)
        : null) ??
      liveVideoCandidates.find((p) => !p.isSelf && p.isSpeaking) ??
      liveVideoCandidates.find((p) => !p.isSelf && p.screenSharing) ??
      liveVideoCandidates.find((p) => !p.isSelf) ??
      liveVideoCandidates[0] ??
      null
    const hasPipVideo = Boolean(pipVideoParticipant)
    const pipScreenVideo = Boolean(
      pipVideoParticipant &&
        !pipVideoParticipant.isSelf &&
        contentFilter.shouldScreenCallVideo(pipVideoParticipant.pubkey, false),
    )
    const callTitleLabel = roomTitle
    const callRoomIcon = isGeoCall ? (
      isTopicCall ? (
        <Hash size={13} />
      ) : (
        <Globe size={13} />
      )
    ) : (
      <AudioLines size={18} />
    )
    const dotToneClass = isAnyRecording
      ? 'is-rec'
      : activeCall.status === 'active'
        ? 'is-live'
        : 'is-warn'

    if (hasPipVideo && pipVideoParticipant && !pipCollapsed) {
      return (
        <>
          {audioSinks}
          {typeof document !== 'undefined' &&
            createPortal(
              <div
                className="ag-call-mini-pip-stack"
                data-floating-context={floatingContext}
                style={{ width: `${miniPipResize.width}px` }}
              >
                <div
                  className={`ag-call-mini-pip ag-group-call-pip ${activeSpeaker ? 'is-speaking' : ''} ${
                    isAnyRecording ? 'is-recording' : ''
                  } ${miniPipResize.resizing ? 'is-resizing' : ''}`}
                  data-floating-context={floatingContext}
                  role="region"
                  aria-label={`Active video call: ${callTitleLabel}`}
                >
                  <PipResizeHandles onStartResize={miniPipResize.startCornerResize} />
                  <div
                    className="ag-call-mini-pip-stage"
                    role="button"
                    tabIndex={0}
                    {...miniPipResize.pinchProps}
                    onClick={() => {
                      if (miniPipResize.shouldSuppressClick()) return
                      handleReturnToCall()
                    }}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter' || e.key === ' ') {
                        e.preventDefault()
                        handleReturnToCall()
                      }
                    }}
                    title={`Return to ${callTitleLabel}`}
                  >
                    <DmVideoFeed
                      stream={pipVideoParticipant.stream}
                      pubkey={pipVideoParticipant.pubkey}
                      mirrored={pipVideoParticipant.isSelf && !pipVideoParticipant.screenSharing}
                      contain={pipVideoParticipant.screenSharing}
                      screenVideo={pipScreenVideo}
                      contentFilter={pipScreenVideo ? contentFilter : undefined}
                      className="ag-call-mini-pip-video"
                    />
                    <span className="ag-call-mini-pip-badge mono">
                      <span className={`ag-call-mini-dot ${dotToneClass}`} aria-hidden="true" />
                      <span className="truncate">
                        {isAnyRecording
                          ? 'REC'
                          : pipVideoParticipant.isSelf
                            ? 'YOU'
                            : pipVideoParticipant.displayHandle}
                      </span>
                    </span>
                    <button
                      type="button"
                      className="ag-call-mini-pip-collapse"
                      onClick={(e) => {
                        e.stopPropagation()
                        onPlaySound?.('click')
                        setPipCollapsed(true)
                      }}
                      title="Collapse to audio pill"
                      aria-label="Collapse video preview to audio pill"
                    >
                      <Minimize2 size={12} />
                    </button>
                  </div>

                  <div className="ag-call-mini-pip-bar">
                    <button
                      type="button"
                      className="ag-call-mini-pip-info"
                      onClick={handleReturnToCall}
                      title={`Return to ${callTitleLabel}`}
                    >
                      <span className="ag-call-mini-title truncate">{callTitleLabel}</span>
                      <span className="ag-call-mini-meta mono">
                        {statusText} · {count}/{activeCall.maxParticipants}
                      </span>
                    </button>
                    <div className="ag-call-mini-actions">
                      <button
                        type="button"
                        className={`ag-call-mini-btn sm ${activeCall.localMuted ? 'is-muted' : ''}`}
                        onClick={handleToggleMute}
                        title={activeCall.localMuted ? 'Unmute mic' : 'Mute mic'}
                        aria-label={activeCall.localMuted ? 'Unmute mic' : 'Mute mic'}
                        aria-pressed={activeCall.localMuted}
                      >
                        {activeCall.localMuted ? <MicOff size={13} /> : <Mic size={13} />}
                      </button>
                      <button
                        type="button"
                        className="ag-call-mini-btn sm"
                        onClick={() => {
                          onPlaySound?.('click')
                          onToggleExpand()
                        }}
                        title="Expand call stage"
                        aria-label="Expand call stage"
                      >
                        <Maximize2 size={13} />
                      </button>
                      <button
                        type="button"
                        className="ag-call-mini-btn sm hangup"
                        onClick={handleLeave}
                        title={isGroupCall ? 'Leave call' : 'Hang up'}
                        aria-label={isGroupCall ? 'Leave call' : 'Hang up call'}
                      >
                        <PhoneOff size={13} />
                      </button>
                    </div>
                  </div>
                </div>
              </div>,
              floatingDock ?? document.body,
            )}
        </>
      )
    }

    return (
      <>
        {audioSinks}
        {typeof document !== 'undefined' &&
          createPortal(
            <div
              className={`ag-call-mini-pill ag-group-call-pill ${activeSpeaker ? 'is-speaking' : ''} ${
                isAnyRecording ? 'is-recording' : ''
              }`}
              data-floating-context={floatingContext}
              role="region"
              aria-label={`Active call: ${callTitleLabel}`}
            >
              <button
                type="button"
                className="ag-call-mini-main"
                onClick={handleReturnToCall}
                title={`Return to ${callTitleLabel}`}
              >
                <span className={`ag-call-mini-dot ${dotToneClass}`} aria-hidden="true" />
                <span className="ag-call-mini-icon" aria-hidden="true">
                  {callRoomIcon}
                </span>
                <span className="ag-call-mini-copy">
                  <span className="ag-call-mini-title-row">
                    <span className={`ag-call-mini-title truncate ${isGeoCall ? 'mono' : ''}`}>
                      {callTitleLabel}
                    </span>
                    {activeSpeaker && (
                      <Waves
                        size={11}
                        className="ag-call-mini-wave"
                        aria-hidden="true"
                      />
                    )}
                  </span>
                  <span className="ag-call-mini-meta mono">
                    {isAnyRecording && (
                      <span className="ag-call-rec-pill-dot" aria-hidden="true" />
                    )}
                    <span>{statusText}</span>
                    <span aria-hidden="true">·</span>
                    <span>
                      {count}/{activeCall.maxParticipants}
                    </span>
                  </span>
                </span>
              </button>

              <div className="ag-call-mini-actions">
                {hasPipVideo && (
                  <button
                    type="button"
                    className="ag-call-mini-btn"
                    onClick={() => {
                      onPlaySound?.('click')
                      setPipCollapsed(false)
                    }}
                    title="Show video preview"
                    aria-label="Show video preview"
                  >
                    <Video size={13} />
                  </button>
                )}
                <button
                  type="button"
                  className={`ag-call-mini-btn ${activeCall.localMuted ? 'is-muted' : ''}`}
                  onClick={handleToggleMute}
                  title={activeCall.localMuted ? 'Unmute mic' : 'Mute mic'}
                  aria-label={activeCall.localMuted ? 'Unmute mic' : 'Mute mic'}
                  aria-pressed={activeCall.localMuted}
                >
                  {activeCall.localMuted ? <MicOff size={14} /> : <Mic size={14} />}
                </button>
                <button
                  type="button"
                  className="ag-call-mini-btn"
                  onClick={() => {
                    onPlaySound?.('click')
                    onToggleExpand()
                  }}
                  title="Expand call stage"
                  aria-label="Expand call stage"
                >
                  <Maximize2 size={13} />
                </button>
                <button
                  type="button"
                  className="ag-call-mini-btn hangup"
                  onClick={handleLeave}
                  title={isGroupCall ? 'Leave call' : 'Hang up'}
                  aria-label={isGroupCall ? 'Leave call' : 'Hang up call'}
                >
                  <PhoneOff size={14} />
                </button>
              </div>
            </div>,
            floatingDock ?? document.body,
          )}
      </>
    )
  }

  const showTranscriptTrigger =
    transcription.liveCaptionsEnabled || transcription.liveCaptions.length > 0
  const recentCaptions = transcription.liveCaptionsEnabled
    ? transcription.liveCaptions.slice(-3).filter((entry) => nowMs - entry.timestamp < 24_000)
    : []

  const transcriptStartMs =
    activeCall.connectedAt ?? activeCall.startedAt ?? transcription.liveCaptions[0]?.timestamp ?? 0

  const handleCopyTranscript = async () => {
    if (transcription.liveCaptions.length === 0) return
    const plainText = transcription.liveCaptions
      .map((entry) => formatTranscriptLine(entry, transcriptStartMs))
      .join('\n')
    if (!plainText.trim()) return
    try {
      await navigator.clipboard.writeText(plainText)
      setCopiedTranscript(true)
      onPlaySound?.('click')
      engine.pushToast('success', 'Copied timestamped transcript')
      window.setTimeout(() => setCopiedTranscript(false), 1800)
    } catch {
      engine.pushToast('error', 'Failed to copy transcript')
    }
  }

  const handleDownloadTranscript = () => {
    const { filename, content, mimeType } = transcription.exportCallTranscriptMarkdown()
    const blob = new Blob([content], { type: mimeType })
    const url = URL.createObjectURL(blob)
    const a = document.createElement('a')
    a.href = url
    a.download = filename
    document.body.appendChild(a)
    a.click()
    a.remove()
    window.setTimeout(() => URL.revokeObjectURL(url), 1000)
    onPlaySound?.('click')
    engine.pushToast('success', `Saved ${filename}`)
  }

  const copyCallText = async (value: string, toastTitle: string) => {
    try {
      await navigator.clipboard.writeText(value)
      onPlaySound?.('click')
      engine.pushToast('success', toastTitle)
    } catch {
      engine.pushToast('error', 'Failed to copy to clipboard')
    }
  }

  const togglePinVideo = (pubkey: string) => {
    onPlaySound?.('click')
    setPinnedRoomGameKey(null)
    setPinnedVideoPubkey((prev) => (prev === pubkey ? null : pubkey))
  }

  const openParticipantContextMenu = (e: ReactMouseEvent, participant: CallParticipant) => {
    const npub = safeEncodeNpub(participant.pubkey)
    const items: ContextMenuItem[] = []
    const shielded = isParticipantShielded(participant)
    const liveVideo = hasParticipantLiveVideo(participant, shielded)

    if (liveVideo) {
      const pinned = pinnedVideoPubkey === participant.pubkey
      items.push({
        id: 'pin-video',
        label: pinned ? 'Unpin Video' : 'Pin Video to Stage',
        icon: pinned ? <PinOff size={14} /> : <Pin size={14} />,
        onSelect: () => togglePinVideo(participant.pubkey),
      })
    }

    if (participant.isSelf) {
      items.push(
        {
          id: 'toggle-mute',
          label: activeCall.localMuted ? 'Unmute Microphone' : 'Mute Microphone',
          icon: activeCall.localMuted ? <Mic size={14} /> : <MicOff size={14} />,
          dividerBefore: liveVideo,
          onSelect: handleToggleMute,
        },
        {
          id: 'toggle-camera',
          label: activeCall.localCameraOn ? 'Turn Camera Off' : 'Turn Camera On',
          icon: activeCall.localCameraOn ? <VideoOff size={14} /> : <Video size={14} />,
          onSelect: handleToggleCamera,
        },
        {
          id: 'copy-handle',
          label: 'Copy Handle',
          icon: <Copy size={14} />,
          dividerBefore: true,
          onSelect: () => {
            void copyCallText(participant.displayHandle, 'Copied handle')
          },
        },
        {
          id: 'copy-npub',
          label: 'Copy npub',
          icon: <Copy size={14} />,
          onSelect: () => {
            void copyCallText(npub, 'Copied public key')
          },
        },
      )
    } else {
      const trusted = engine.isExplicitlyTrusted(participant.pubkey)
      const knownPeer = engine.getPeerByPubkey(participant.pubkey)

      if (onInspectPeer) {
        items.push({
          id: 'view-profile',
          label: 'View Profile',
          icon: <User size={14} />,
          onSelect: () => {
            onPlaySound?.('click')
            onInspectPeer(
              knownPeer ?? {
                pubkey: participant.pubkey,
                npub,
                nickname: participant.nickname,
                displayHandle: participant.displayHandle,
                lastSeenAt: Math.floor(Date.now() / 1000),
                isOnline: true,
                isSelf: false,
                isTeleported: false,
                isMeshBridge: false,
                isBlocked: engine.isPeerBlocked(participant.pubkey),
                isTrusted: trusted,
                messageCount: 0,
                channels: [],
              },
            )
          },
        })
      }

      items.push(
        {
          id: 'direct-message',
          label: 'Direct Message',
          icon: <MessageCircle size={14} />,
          onSelect: () => {
            onPlaySound?.('click')
            if (expanded) onToggleExpand()
            if (onOpenDm) {
              onOpenDm(participant.pubkey, participant.nickname)
            } else {
              engine.openDmThread(participant.pubkey, participant.nickname)
            }
          },
        },
        {
          id: 'copy-handle',
          label: 'Copy Handle',
          icon: <Copy size={14} />,
          dividerBefore: true,
          onSelect: () => {
            void copyCallText(participant.displayHandle, 'Copied handle')
          },
        },
        {
          id: 'copy-npub',
          label: 'Copy npub',
          icon: <Copy size={14} />,
          onSelect: () => {
            void copyCallText(npub, 'Copied public key')
          },
        },
        {
          id: 'copy-dm-link',
          label: 'Copy DM Link',
          icon: <Link2 size={14} />,
          onSelect: () => {
            void copyCallText(
              buildDmShareUrl(participant.pubkey, participant.nickname),
              'Copied DM link',
            )
          },
        },
        {
          id: 'trust-peer',
          label: trusted ? 'Remove Trust' : 'Trust Peer',
          icon: <ShieldCheck size={14} />,
          dividerBefore: true,
          onSelect: () => {
            onPlaySound?.('click')
            if (trusted) {
              engine.untrustPubkey(participant.pubkey)
            } else {
              engine.trustPubkey(participant.pubkey, participant.nickname)
            }
          },
        },
      )
    }

    openContextMenu(e, {
      header: participant.isSelf ? `${participant.displayHandle} (You)` : participant.displayHandle,
      items,
    })
  }

  const openTranscriptContextMenu = (
    e: ReactMouseEvent,
    entry: LiveCaptionEntry,
  ) => {
    openContextMenu(e, {
      header: entry.displayHandle,
      items: [
        {
          id: 'copy-line',
          label: 'Copy Line',
          icon: <Copy size={14} />,
          onSelect: () => {
            void copyCallText(
              formatTranscriptLine(entry, transcriptStartMs),
              'Copied transcript line',
            )
          },
        },
        {
          id: 'copy-transcript',
          label: 'Copy Full Transcript',
          icon: <FileText size={14} />,
          onSelect: () => {
            void handleCopyTranscript()
          },
        },
        {
          id: 'download-transcript',
          label: 'Download Markdown (.md)',
          icon: <Download size={14} />,
          dividerBefore: true,
          onSelect: handleDownloadTranscript,
        },
      ],
    })
  }

  // Stage priority ordering: active trusted screen/camera feeds FIRST, then trusted audio, then shielded
  const stageParticipants = activeCall.participants
    .map((participant, index) => {
      const shielded = isParticipantShielded(participant)
      const liveVideo = hasParticipantLiveVideo(participant, shielded)
      return { participant, shielded, liveVideo, index }
    })
    .sort((a, b) => {
      const rank = (item: {
        participant: CallParticipant
        shielded: boolean
        liveVideo: boolean
      }) => {
        if (item.liveVideo && item.participant.screenSharing) return 0
        if (item.liveVideo) return 1
        if (!item.shielded) return 2
        return 3
      }
      const diff = rank(a) - rank(b)
      return diff !== 0 ? diff : a.index - b.index
    })

  const pinnedStageItem = pinnedVideoPubkey
    ? (stageParticipants.find(
        (item) => item.participant.pubkey === pinnedVideoPubkey && item.liveVideo,
      ) ?? null)
    : null
  const videoStageItems = stageParticipants.filter((item) => item.liveVideo)
  const audioStageItems = stageParticipants.filter((item) => !item.liveVideo)
  const useVideoPrioritySplit =
    !pinnedStageItem && videoStageItems.length > 0 && audioStageItems.length > 0

  const hasDefaultOutputEntry = calls.audioOutputDevices.some(
    (d) => d.deviceId === '' || d.deviceId === 'default',
  )

  const audioDevices = (close: () => void) => (
    <>
      <div className="ag-call-audio-sec-head">Output</div>
      {calls.supportsAudioOutputSelection ? (
        <div className="ag-call-audio-list">
          {!hasDefaultOutputEntry && (
            <button
              type="button"
              aria-pressed={calls.selectedAudioOutputId === ''}
              className={`ag-call-audio-opt ${
                calls.selectedAudioOutputId === '' ? 'selected' : ''
              }`}
              onClick={() => {
                calls.selectAudioOutput('')
                onPlaySound?.('click')
                close()
              }}
            >
              <span className="ag-call-audio-opt-left">
                <Volume2 size={14} />
                <span className="truncate">System Default</span>
              </span>
              {calls.selectedAudioOutputId === '' && (
                <Check size={13} className="ag-call-quality-check" />
              )}
            </button>
          )}
          {calls.audioOutputDevices.map((dev, idx) => {
            const label = formatAudioDeviceLabel(dev, idx, 'audiooutput')
            const route = classifyAudioRoute(label)
            const selected =
              calls.selectedAudioOutputId === dev.deviceId ||
              (calls.selectedAudioOutputId === '' && dev.deviceId === 'default')
            return (
              <button
                key={dev.deviceId || `out-${idx}`}
                type="button"
                aria-pressed={selected}
                className={`ag-call-audio-opt ${selected ? 'selected' : ''}`}
                onClick={() => {
                  calls.selectAudioOutput(dev.deviceId)
                  onPlaySound?.('click')
                  close()
                }}
              >
                <span className="ag-call-audio-opt-left">
                  {renderAudioRouteIcon(route, 14)}
                  <span className="truncate">{label}</span>
                </span>
                {selected && <Check size={13} className="ag-call-quality-check" />}
              </button>
            )
          })}
        </div>
      ) : !calls.supportsSystemAudioOutputPicker ? (
        <p className="ag-call-audio-note">
          Use your device’s audio controls to switch outputs.
        </p>
      ) : null}

      {calls.supportsSystemAudioOutputPicker && (
        <button
          type="button"
          className="ag-call-audio-sys-btn"
          onClick={() => {
            onPlaySound?.('click')
            void calls.promptSystemAudioOutput().then((ok) => {
              if (ok) close()
            })
          }}
        >
          <Volume2 size={13} />
          <span>Choose System Output…</span>
        </button>
      )}

      <div className="ag-call-audio-sec-head ag-call-audio-sec-divider">
        Microphone
      </div>
      <div className="ag-call-audio-list">
        {calls.audioInputDevices.length === 0 ? (
          <div className="ag-call-audio-opt selected">
            <span className="ag-call-audio-opt-left">
              <Mic size={14} />
              <span className="truncate">Default Microphone</span>
            </span>
            <Check size={13} className="ag-call-quality-check" />
          </div>
        ) : (
          calls.audioInputDevices.map((dev, idx) => {
            const label = formatAudioDeviceLabel(dev, idx, 'audioinput')
            const route = classifyAudioRoute(label)
            const selected =
              calls.selectedAudioInputId === dev.deviceId ||
              (calls.selectedAudioInputId === '' &&
                (dev.deviceId === 'default' || idx === 0))
            return (
              <button
                key={dev.deviceId || `in-${idx}`}
                type="button"
                aria-pressed={selected}
                disabled={switchingAudioInput}
                className={`ag-call-audio-opt ${selected ? 'selected' : ''}`}
                onClick={() => {
                  if (switchingAudioInput) return
                  onPlaySound?.('click')
                  setSwitchingAudioInput(true)
                  void calls
                    .selectAudioInput(dev.deviceId)
                    .then((ok) => {
                      if (ok) close()
                    })
                    .finally(() => setSwitchingAudioInput(false))
                }}
              >
                <span className="ag-call-audio-opt-left">
                  {renderAudioRouteIcon(route, 14, true)}
                  <span className="truncate">{label}</span>
                </span>
                {selected && <Check size={13} className="ag-call-quality-check" />}
              </button>
            )
          })
        )}
      </div>
    </>
  )

  const renderParticipantTile = (
    item: (typeof stageParticipants)[number],
    opts?: { isPinned?: boolean; stripMode?: boolean },
  ) => {
    const screenVideo =
      !item.participant.isSelf &&
      !item.shielded &&
      contentFilter.shouldScreenCallVideo(item.participant.pubkey, false)
    return (
      <ParticipantTile
        key={item.participant.pubkey}
        participant={item.participant}
        avatarUrl={engine.getProfilePicture(item.participant.pubkey)}
        shielded={item.shielded}
        screenVideo={screenVideo}
        contentFilter={screenVideo ? contentFilter : undefined}
        isPinned={opts?.isPinned ?? false}
        stripMode={opts?.stripMode ?? false}
        onTogglePin={
          item.liveVideo ? () => togglePinVideo(item.participant.pubkey) : undefined
        }
        onTrustPeer={
          item.shielded
            ? () => {
                onPlaySound?.('click')
                engine.trustPubkey(item.participant.pubkey, item.participant.nickname)
              }
            : undefined
        }
        onContextMenu={(e) => openParticipantContextMenu(e, item.participant)}
      />
    )
  }

  const renderRoomGameTile = () => roomGameFeed && roomGameKey ? (
    <div className={`ag-call-tile ag-call-room-game-tile${roomGamePinned ? ' is-pinned' : ''}`}>
      <div ref={roomGameFeed.paneRef} className="ag-call-room-game-pane" />
      <button type="button" className="ag-call-unpin-btn"
        aria-pressed={roomGamePinned}
        aria-label={roomGamePinned ? `Unpin ${roomGameFeed.label}` : `Pin ${roomGameFeed.label} to stage`}
        title={roomGamePinned ? `Unpin ${roomGameFeed.label}` : `Pin ${roomGameFeed.label} to stage`}
        onClick={() => {
          onPlaySound?.('click')
          setPinnedVideoPubkey(null)
          setPinnedRoomGameKey(roomGamePinned ? null : roomGameKey)
        }}
      >
        {roomGamePinned ? <PinOff size={14} /> : <Pin size={14} />}
      </button>
    </div>
  ) : null

  const stageContent = (
    <section
      className={`ag-call-stage ${expanded ? 'ag-call-stage-expanded' : 'ag-call-stage-docked'}`}
      aria-label={`Active call: ${activeCall.title}`}
    >
      <header className="ag-call-head">
        <div className="ag-call-heading">
          <span className="ag-call-mark" aria-hidden="true">
            {isGeoCall ? (isTopicCall ? <Hash /> : <Globe />) : <AudioLines />}
          </span>
          <div className="ag-call-heading-text">
            <h2 className="truncate" title={activeCall.title}>
              {roomTitle}
            </h2>
            <div className="ag-call-info">
              {activeCall.encrypted && (
                <span title="End-to-end encrypted"><Lock size={12} aria-label="End-to-end encrypted" /></span>
              )}
              <span className="ag-call-type">{isGeoCall ? 'Bitchat' : 'Voice Lounge'}</span>
              <span className="ag-call-count" title={`${count} of ${activeCall.maxParticipants} participants`}>
                <Users size={13} /><span>{count}/{activeCall.maxParticipants}</span>
              </span>
              <span className="ag-call-timer">{statusText}</span>
            </div>
          </div>
        </div>
        {recBadge && (
          <button type="button" className="ag-call-recording-info" aria-label="Show who is recording"
            onClick={() => engine.pushToast('info', 'Call recording', recPillTitle)}>
            {recBadge}
          </button>
        )}
        <div className="ag-call-head-actions">
          {showTranscriptTrigger && (
            <button
              type="button"
              className={`ag-call-head-btn ${transcriptOpen ? 'active' : ''}`}
              onClick={() => {
                onPlaySound?.('click')
                setTranscriptOpen((v) => !v)
              }}
              aria-pressed={transcriptOpen}
              title={transcriptOpen ? 'Hide call transcript' : 'Show call transcript'}
              aria-label={transcriptOpen ? 'Hide call transcript' : 'Show call transcript'}
            >
              <FileText size={18} />
              <span className="ag-call-transcript-label">Transcript</span>
              {transcription.liveCaptions.length > 0 && (
                <span className="ag-call-head-btn-count mono">
                  {transcription.liveCaptions.length}
                </span>
              )}
            </button>
          )}
          <button
            type="button"
            className="ag-call-head-btn"
            onClick={() => { onPlaySound?.('click'); toggleGameStageSize() }}
            title={expanded ? 'Minimize call' : 'Expand call'}
            aria-label={expanded ? 'Minimize call stage' : 'Expand call stage'}
          >
            {expanded ? <Minimize2 size={19} /> : <Maximize2 size={19} />}
          </button>
        </div>
      </header>

      <div className={`ag-call-stage-body ${transcriptOpen ? 'with-transcript' : ''}`}>
        <div className="ag-call-stage-main">
          {roomGamePinned ? (
            <div className="ag-call-stage-pinned">{renderRoomGameTile()}</div>
          ) : pinnedStageItem ? (
            <div className="ag-call-stage-pinned">
              {renderParticipantTile(pinnedStageItem, { isPinned: true })}
            </div>
          ) : useVideoPrioritySplit ? (
            <div className="ag-call-stage-split">
              <div
                className="ag-call-video-stage"
                data-count={videoStageItems.length + Number(Boolean(roomGameFeed))}
              >
                {videoStageItems.map((item) => renderParticipantTile(item))}
                {renderRoomGameTile()}
              </div>
              <div className="ag-call-audio-strip" role="list" aria-label="Audio participants">
                {audioStageItems.map((item) =>
                  renderParticipantTile(item, { stripMode: true }),
                )}
              </div>
            </div>
          ) : (
            <div className="ag-call-grid" data-count={count + Number(Boolean(roomGameFeed))}>
              {stageParticipants.map((item) => renderParticipantTile(item))}
              {renderRoomGameTile()}
            </div>
          )}

          {/* Live Captions & Model Download Progress Overlay (popup captions hidden while transcript pane is open) */}
          {transcription.liveCaptionsEnabled &&
            (transcription.modelStatus === 'downloading' ||
              (transcription.modelStatus === 'error' && Boolean(transcription.modelError)) ||
              (!transcriptOpen && recentCaptions.length > 0)) && (
              <div className="ag-call-cc-dock">
                {transcription.modelStatus === 'downloading' && (
                  <div className="ag-call-cc-status mono" role="status">
                    <Loader2 size={12} className="ag-spin" />
                    <span className="truncate">
                      Loading {transcription.activeModel.label} ·{' '}
                      {Math.round(transcription.downloadProgress)}%
                    </span>
                  </div>
                )}

                {transcription.modelStatus === 'error' && transcription.modelError && (
                  <div className="ag-call-cc-status error" role="alert">
                    <AlertCircle size={12} />
                    <span className="truncate">{transcription.modelError}</span>
                  </div>
                )}

                {!transcriptOpen && recentCaptions.length > 0 && (
                  <div
                    className="ag-call-cc-overlay"
                    role="log"
                    aria-live="polite"
                    aria-label="Live call captions"
                  >
                    {recentCaptions.map((entry) => (
                      <div
                        key={entry.id}
                        className={`ag-call-cc-line ${
                          nowMs - entry.timestamp >= 12_000 ? 'fading' : ''
                        }`}
                      >
                        <span
                          className="ag-call-cc-speaker"
                          style={{ color: pubkeyToColor(entry.pubkey) }}
                        >
                          {entry.nickname ? `@${entry.nickname}` : entry.displayHandle}
                        </span>
                        <span className="ag-call-cc-text">{entry.text}</span>
                      </div>
                    ))}
                  </div>
                )}
              </div>
            )}
        </div>

        {/* Speaker-Attributed Call Transcript Panel */}
        {transcriptOpen && (
          <aside className="ag-call-transcript-pane" aria-label="Call transcript">
            <div className="ag-call-transcript-head">
              <div className="ag-call-transcript-title-wrap">
                <span className="ag-call-transcript-title">Transcript</span>
                <span className="ag-call-transcript-model mono truncate">
                  {transcription.activeModel.label}
                </span>
              </div>
              <div className="ag-call-transcript-actions">
                <button
                  type="button"
                  className="ag-icon-btn-xs"
                  disabled={transcription.liveCaptions.length === 0}
                  onClick={() => void handleCopyTranscript()}
                  title="Copy transcript"
                  aria-label="Copy transcript"
                >
                  {copiedTranscript ? (
                    <Check size={13} className="ag-tone-ok" />
                  ) : (
                    <Copy size={13} />
                  )}
                </button>
                <button
                  type="button"
                  className="ag-icon-btn-xs"
                  disabled={transcription.liveCaptions.length === 0}
                  onClick={handleDownloadTranscript}
                  title="Download Markdown (.md)"
                  aria-label="Download transcript as Markdown"
                >
                  <Download size={13} />
                </button>
                {transcription.liveCaptions.length > 0 && (
                  <button
                    type="button"
                    className="ag-icon-btn-xs ag-icon-btn-danger"
                    onClick={() => {
                      onPlaySound?.('click')
                      transcription.clearCallTranscript()
                    }}
                    title="Clear transcript"
                    aria-label="Clear call transcript"
                  >
                    <Trash2 size={13} />
                  </button>
                )}
                <button
                  type="button"
                  className="ag-icon-btn-xs"
                  onClick={() => setTranscriptOpen(false)}
                  title="Close transcript"
                  aria-label="Close transcript"
                >
                  <X size={13} />
                </button>
              </div>
            </div>

            <div
              className="ag-call-transcript-list"
              ref={handleTranscriptListRef}
              onScroll={handleTranscriptScroll}
            >
              {transcription.liveCaptions.length === 0 ? (
                <div className="ag-call-transcript-empty">
                  {transcription.modelStatus === 'downloading'
                    ? `Loading ${transcription.activeModel.label} (${Math.round(transcription.downloadProgress)}%)…`
                    : transcription.liveCaptionsEnabled
                      ? 'Listening locally for speech…'
                      : 'Enable CC to transcribe call speech on your device.'}
                </div>
              ) : (
                transcription.liveCaptions.map((entry) => (
                  <div
                    key={entry.id}
                    className="ag-call-transcript-row"
                    onContextMenu={(e) => openTranscriptContextMenu(e, entry)}
                  >
                    <div className="ag-call-transcript-meta">
                      <span
                        className="ag-call-transcript-speaker truncate"
                        style={{ color: pubkeyToColor(entry.pubkey) }}
                      >
                        {entry.displayHandle}
                      </span>
                      <span className="ag-call-transcript-time mono">
                        {formatCaptionClock(entry.timestamp)}
                      </span>
                    </div>
                    <p className="ag-call-transcript-text">{entry.text}</p>
                  </div>
                ))
              )}
            </div>

            {transcriptScrolledUp && liveCaptionsCount > 0 && (
              <button
                type="button"
                className={`ag-call-transcript-jump${transcriptNewCount > 0 ? ' has-new' : ''}`}
                onClick={handleJumpTranscriptToLatest}
                aria-label={
                  transcriptNewCount > 0
                    ? `Jump to ${transcriptNewCount} new transcript ${
                        transcriptNewCount === 1 ? 'line' : 'lines'
                      }`
                    : 'Jump to latest transcript'
                }
              >
                <ArrowDown size={12} aria-hidden="true" />
                <span>{transcriptNewCount > 0 ? `${transcriptNewCount} new` : 'Latest'}</span>
              </button>
            )}
          </aside>
        )}
      </div>

      <GroupCallControls
        calls={calls} call={activeCall} transcription={transcription} audioDevices={audioDevices}
        onPlaySound={onPlaySound} onMute={handleToggleMute} onCamera={handleToggleCamera}
        onDeafen={handleToggleDeafen} onScreen={handleToggleScreen} onLeave={handleLeave}
        onRecord={handleToggleRecording} togglingRec={togglingRec}
      />
    </section>
  )

  if (expanded) {
    return (
      <>
        {audioSinks}
        {typeof document !== 'undefined' &&
          createPortal(
            <div
              className="ag-call-modal-backdrop"
              onClick={toggleGameStageSize}
              role="presentation"
            >
              <div
                className="ag-call-modal-frame"
                role="dialog"
                aria-modal="true"
                aria-label={`Full-screen call: ${activeCall.title}`}
                onClick={(e) => e.stopPropagation()}
              >
                {stageContent}
              </div>
            </div>,
            document.body,
          )}
      </>
    )
  }

  return (
    <>
      {audioSinks}
      {dockContainer ? createPortal(stageContent, dockContainer) : stageContent}
    </>
  )
}

export default CallStage
