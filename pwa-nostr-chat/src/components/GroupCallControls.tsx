import { useLayoutEffect, useRef, useState, type ReactNode } from 'react'
import { createPortal } from 'react-dom'
import {
  Captions, Check, ChevronDown, Circle, Ellipsis, HeadphoneOff, Headphones, Mic, MicOff,
  MonitorOff, MonitorUp, PhoneOff, Square, Video, VideoOff, X,
} from 'lucide-react'
import { useBackHandler } from '../hooks/useBackNavigation.ts'
import { RECORDING_QUALITY_PRESETS, getRecordingQualitySpec } from '../lib/callRecorder.ts'
import type { ActiveCallSession, CallEngine } from '../types/calls.ts'
import type { AgnostrEngine } from '../types/protocol.ts'
import type { SoundCue } from '../utils/sound.ts'

type Panel = 'Audio devices' | 'More call controls' | 'Recording quality'

function CallPanel({ title, anchor, onClose, children }: {
  title: Panel
  anchor: HTMLElement
  onClose: () => void
  children: ReactNode
}) {
  const ref = useRef<HTMLDialogElement>(null)
  useBackHandler(true, onClose)
  useLayoutEffect(() => {
    const dialog = ref.current!
    dialog.showModal()
    const position = () => {
      const bounds = anchor.getBoundingClientRect()
      const gap = 10
      const above = bounds.top - dialog.offsetHeight - gap
      const below = bounds.bottom + gap
      const top = above >= gap ? above : Math.min(below, window.innerHeight - dialog.offsetHeight - gap)
      const left = bounds.left + (bounds.width - dialog.offsetWidth) / 2
      dialog.style.top = Math.max(gap, top) + 'px'
      dialog.style.left = Math.max(gap, Math.min(left, window.innerWidth - dialog.offsetWidth - gap)) + 'px'
    }
    position()
    const observer = new ResizeObserver(position)
    observer.observe(dialog)
    observer.observe(anchor)
    window.addEventListener('resize', position)
    return () => {
      observer.disconnect()
      window.removeEventListener('resize', position)
      dialog.close()
    }
  }, [anchor])

  return createPortal(
    <dialog ref={ref} className="ag-call-panel" aria-label={title} data-no-swipe="true"
      onCancel={event => { event.preventDefault(); onClose() }}
      onKeyDown={event => { if (event.key === 'Escape') event.stopPropagation() }}
      onClick={event => { if (event.target === ref.current) onClose() }}>
      <div className="ag-call-panel-inner">
        <div className="ag-call-panel-head">
          <strong>{title === 'More call controls' ? 'Call controls' : title}</strong>
          <button type="button" aria-label="Close" onClick={onClose}><X size={18} /></button>
        </div>
        {children}
      </div>
    </dialog>, document.body,
  )
}

interface Props {
  call: ActiveCallSession
  calls: CallEngine
  transcription: AgnostrEngine['transcription']
  audioDevices: (close: () => void) => ReactNode
  onPlaySound?: (cue: SoundCue) => void
  onMute: () => void
  onCamera: () => void
  onScreen: () => void
  onDeafen: () => void
  onRecord: () => Promise<void>
  onLeave: () => void
  togglingRec: boolean
}

export function GroupCallControls({
  call, calls, transcription, audioDevices, onPlaySound,
  onMute, onCamera, onScreen, onDeafen, onRecord, onLeave, togglingRec,
}: Props) {
  const [panel, setPanel] = useState<{ title: Panel; anchor: HTMLElement } | null>(null)
  const open = (title: Panel, anchor: HTMLElement) => {
    onPlaySound?.('click')
    setPanel({ title, anchor })
    if (title === 'Audio devices') void calls.refreshAudioDevices()
  }
  const close = () => setPanel(null)
  const captions = transcription.liveCaptionsEnabled
  const quality = getRecordingQualitySpec(call.localRecordingQuality ?? calls.recordingQuality)
  const leaveLabel = call.mode === 'geo' ? 'Leave Bitchat call' : 'Leave voice lounge'
  const muteLabel = call.localMuted ? 'Unmute microphone' : 'Mute microphone'
  const shareLabel = call.localScreenSharing ? 'Stop screen share' : 'Share screen'
  const cameraLabel = call.localCameraOn ? 'Turn camera off' : 'Turn camera on'
  const recordLabel = !call.recordingSupported ? 'Recording unavailable'
    : call.localRecording ? 'Stop recording call' : 'Record call'
  const deafen = (
    <button type="button" className="ag-call-tool" aria-pressed={call.localDeafened}
      aria-label={call.localDeafened ? 'Undeafen audio' : 'Deafen audio'}
      title={call.localDeafened ? 'Undeafen audio' : 'Deafen audio'} onClick={() => { close(); onDeafen() }}>
      {call.localDeafened ? <HeadphoneOff /> : <Headphones />}
      <span>{call.localDeafened ? 'Undeafen' : 'Deafen'}</span>
    </button>
  )
  const captionButton = (
    <button type="button" className="ag-call-tool ag-call-captions" aria-pressed={captions}
      aria-label={captions ? 'Disable live captions' : 'Enable live captions'}
      title={`Live captions · ${transcription.activeModel.label}`}
      onClick={() => { close(); onPlaySound?.('click'); transcription.toggleLiveCaptions() }}>
      <Captions /><span>Captions</span>
    </button>
  )
  const record = (
    <button type="button" className="ag-call-tool ag-call-record" disabled={!call.recordingSupported || togglingRec}
      aria-pressed={call.localRecording} aria-label={recordLabel} title={recordLabel}
      onClick={() => { close(); void onRecord() }}>
      {call.localRecording ? <Square fill="currentColor" /> : <Circle />}
      <span>{call.localRecording ? 'Stop recording' : 'Record'}</span>
    </button>
  )

  return (
    <div className="ag-call-controls" role="group" aria-label="Call controls">
      <div className="ag-call-dock">
        <div className="ag-call-pair">
          <button type="button" className="ag-call-tool ag-call-mute" onClick={onMute}
            aria-pressed={call.localMuted} aria-label={muteLabel} title={muteLabel}>
            {call.localMuted ? <MicOff /> : <Mic />}
            <span>{call.localMuted ? 'Unmute' : 'Mute'}</span>
          </button>
          <button type="button" className="ag-call-tool ag-call-caret" aria-haspopup="dialog"
            aria-expanded={panel?.title === 'Audio devices'} aria-label="Audio output and microphone devices"
            title="Audio devices" onClick={event => open('Audio devices', event.currentTarget)}>
            <ChevronDown />
          </button>
        </div>
        <button type="button" className="ag-call-tool" onClick={onCamera}
          aria-pressed={call.localCameraOn} aria-label={cameraLabel} title={cameraLabel}>
          {call.localCameraOn ? <Video /> : <VideoOff />}<span>Camera</span>
        </button>
        <div className="ag-call-wide">{deafen}</div>
        <div className="ag-call-divider ag-call-wide" />
        {call.screenShareSupported && (
          <button type="button" className="ag-call-tool" onClick={onScreen}
            aria-pressed={call.localScreenSharing} aria-label={shareLabel} title={shareLabel}>
            {call.localScreenSharing ? <MonitorOff /> : <MonitorUp />}
            <span>{call.localScreenSharing ? 'Stop share' : 'Share'}</span>
          </button>
        )}
        <div className="ag-call-wide">{captionButton}</div>
        <div className="ag-call-pair ag-call-wide">
          {record}
          {call.recordingSupported && !call.localRecording && (
            <button type="button" className="ag-call-tool ag-call-caret" aria-haspopup="dialog"
              aria-expanded={panel?.title === 'Recording quality'} aria-label={`Recording quality: ${quality.label}`}
              title={`Recording quality · ${quality.shortLabel}`}
              onClick={event => open('Recording quality', event.currentTarget)}>
              <ChevronDown />
            </button>
          )}
        </div>
        <button type="button" className="ag-call-tool ag-call-more" aria-haspopup="dialog"
          aria-label="More call controls" title="More call controls" aria-expanded={panel?.title === 'More call controls'}
          onClick={event => open('More call controls', event.currentTarget)}>
          <Ellipsis /><span>More</span>
          {(call.localRecording || call.localDeafened || captions) && <i aria-hidden="true" />}
        </button>
        <div className="ag-call-divider" />
        <button type="button" className="ag-call-tool ag-call-hangup-btn" onClick={onLeave}
          aria-label={leaveLabel} title={leaveLabel}>
          <PhoneOff /><span>Leave</span>
        </button>
      </div>
      {panel && (
        <CallPanel title={panel.title} anchor={panel.anchor} onClose={close}>
          {panel.title === 'Audio devices' ? audioDevices(close) : <>
            {panel.title === 'More call controls' && <>
              {deafen}
              {captionButton}
              {record}
            </>}
            {call.recordingSupported && !call.localRecording && <>
              {panel.title === 'More call controls' && <h3>Recording quality</h3>}
              {RECORDING_QUALITY_PRESETS.map(spec => (
                <button key={spec.id} type="button" className="ag-call-preset"
                  aria-pressed={calls.recordingQuality === spec.id} onClick={() => {
                    calls.setRecordingQuality(spec.id)
                    onPlaySound?.('click')
                    if (panel.title === 'Recording quality') close()
                  }}>
                  <span>{spec.label}<small>{spec.shortLabel} · {spec.approxMbPerMin}</small></span>
                  {calls.recordingQuality === spec.id && <Check size={18} />}
                </button>
              ))}
            </>}
          </>}
        </CallPanel>
      )}
    </div>
  )
}
