import React, { useState } from 'react'
import { createRoot } from 'react-dom/client'
import { CallStage } from '../../src/components/CallStage'
import { ContextMenuProvider } from '../../src/components/ContextMenu'
import { ConversationList } from '../../src/components/ConversationList'
import '../../src/styles/tokens.css'
import '../../src/styles/base.css'
import '../../src/styles/layout.css'
import '../../src/styles/components.css'
import '../../src/styles/servers.css'
import '../../src/styles/calls.css'

const params = new URLSearchParams(location.search)
const mode = params.get('mode') ?? 'server'
const names = ['Ada', 'Leon Chen', 'Maya', 'Theo', 'Sofia', 'Noah']
const keys = ['eca5', '5aad', '7c4e', 'fd09', 'ab76', 'be2d'].map(id => id.repeat(16))
const server = { id: 'night', name: 'Night Owls', channels: [] }
const now = Date.now() - 1903000
const noop = () => {}
const videos = Number(params.get('videos') ?? 0)
const count = Number(params.get('count') ?? 4)
document.documentElement.dataset.theme = params.get('theme') || 'phosphor'
if (params.has('accent')) document.documentElement.style.setProperty('--accent', '#' + params.get('accent'))

// Canvas tracks let the viewer exercise video controls without asking for camera access.
const canvas = document.createElement('canvas')
canvas.width = 960
canvas.height = 540
const ctx = canvas.getContext('2d')
const gradient = ctx.createLinearGradient(0, 0, 960, 540)
gradient.addColorStop(0, '#47679d')
gradient.addColorStop(1, '#172042')
ctx.fillStyle = gradient
ctx.fillRect(0, 0, 960, 540)
const stream = canvas.captureStream(2)

function GroupCall() {
  const [expanded, setExpanded] = useState(!params.has('dock'))
  const [state, update] = useState({ localMuted: false, localDeafened: false, localCameraOn: false,
    localRecording: false, localScreenSharing: false, captions: false, quality: 'standard',
    shield: params.has('shield'), input: '', output: '' })
  const toggle = key => update(prev => ({ ...prev, [key]: !prev[key] }))
  const set = (key, value) => update(prev => ({ ...prev, [key]: value }))
  const participants = names.slice(0, count).map((nickname, i) => {
    const sharing = i === 0 ? state.localScreenSharing : i === 1 && params.has('share')
    const video = i === 0 ? state.localCameraOn : i <= videos
    const pubkey = keys[i]
    const muted = i === 0 ? state.localMuted : i === 2
    return { nickname, pubkey, displayHandle: '@' + nickname + '#' + pubkey.slice(-4), isSelf: i === 0,
      isSpeaking: i === 1 && !muted, audioMuted: muted, audioLevel: i === 1 ? .64 : 0,
      videoEnabled: video, screenSharing: sharing, stream: video || sharing ? stream : null,
      isRecording: i === 0 ? state.localRecording : i === 1 && params.has('recording'),
      iceState: params.has('slow') && i === 2 ? 'disconnected' : 'connected', rttMs: i === 0 ? null : 21 + 7 * i,
      joinedAt: now }
  })
  const activeCall = { ...state, participants, mode, serverId: server.id, callId: 'fixture', status: 'active', encrypted: mode === 'server',
    title: 'Night Owls · Voice Lounge', geohash: '#lounge', startedAt: now, connectedAt: now, maxParticipants: 6,
    recordingSupported: !params.has('noRecord'), screenShareSupported: !params.has('noShare'),
    localRecordingStartedAt: now, localRecordingBytes: 4056333 }
  const calls = {
    serverCallRosters: {}, getServerCallCount: () => count, maxParticipants: 6,
    activeCall, recordingQuality: state.quality, setRecordingQuality: value => set('quality', value),
    audioOutputDevices: [{ deviceId: 'out', label: 'Headphones' }], supportsAudioOutputSelection: true,
    audioInputDevices: [{ deviceId: 'default', label: 'Default microphone' }, { deviceId: 'mic', label: 'USB microphone' }],
    selectedAudioInputId: state.input, selectedAudioOutputId: state.output, refreshAudioDevices: noop,
    selectAudioInput: async id => { set('input', id); return true }, selectAudioOutput: id => set('output', id),
    toggleMute: () => toggle('localMuted'), toggleDeafen: () => toggle('localDeafened'),
    toggleCamera: () => toggle('localCameraOn'), toggleScreenShare: () => toggle('localScreenSharing'),
    toggleRecording: () => toggle('localRecording'), leaveCall: () => set('ended', true),
  }
  const trusted = key => !(state.shield && key === keys[count - 1])
  const engine = { calls, identity: { masterPubkey: keys[0] }, bitchatEnabled: true,
    pushToast: (_, title, text) => set('toast', title + ' ' + text),
    profiles: { profiles: [] }, dmThreads: [], trustedPubkeys: [], peers: [], messages: [], pinnedChannels: [], pulseRooms: [],
    activeGeohash: '', activeView: { type: 'server', serverId: server.id }, servers: { joinedServers: [server] },
    isTrusted: trusted, isExplicitlyTrusted: trusted, getPeerByPubkey: noop, trustPubkey: () => set('shield', false),
    ensureProfilePictures: noop, getProfilePicture: noop, contentFilter: {
      shouldAllowScreenedCallVideo: () => false, shouldScreenCallVideo: () => params.has('screen'),
    },
    transcription: { liveCaptionsEnabled: state.captions, toggleLiveCaptions: () => toggle('captions'),
      liveCaptions: state.captions ? [{ id: 'line', timestamp: Date.now(), pubkey: keys[1], nickname: 'Leon', displayHandle: 'Leon', text: 'This is a caption.' }] : [],
      activeModel: { label: 'Test' }, modelStatus: 'ready' },
  }
  if (state.ended) return <output>Ended</output>
  return <ContextMenuProvider>
    {state.toast && <output hidden>{state.toast}</output>}
    <div style={{ display: 'flex', height: '100dvh', width: params.get('width') || '100%', margin: 'auto' }}>
      {params.has('sidebar') && <ConversationList activeTab="servers" engine={engine} onFocusActiveCall={() => setExpanded(true)} />}
      <main className="ag-main">
        <CallStage engine={engine} calls={calls} expanded={expanded} compactFloating={params.has('float')}
          floatingDock={document.querySelector('.ag-activity-dock')}
          onToggleExpand={() => setExpanded(!expanded)} />
        <div style={{ flex: 1 }} />
      </main>
    </div>
  </ContextMenuProvider>
}

createRoot(document.querySelector('#root')).render(<GroupCall />)
