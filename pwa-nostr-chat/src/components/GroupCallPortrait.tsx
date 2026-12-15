import { memo, useId, type CSSProperties } from 'react'
import { MicOff, ShieldAlert } from 'lucide-react'
import type { CallParticipant } from '../types/calls.ts'
import { pubkeyToHue } from '../utils/identicon.ts'
import { AvatarImg } from './AvatarImg.tsx'

const palettes = [
  ['#231934', '#a05083', '#ffa577', '#562b54', '#211930'],
  ['#121e39', '#3560a8', '#86dcff', '#244880', '#101d39'],
  ['#191631', '#6857bc', '#f3a4dc', '#4c377e', '#211a40'],
  ['#0b2334', '#247586', '#8ff5cc', '#185269', '#0a2434'],
  ['#241835', '#9b4774', '#ff93a2', '#702e60', '#271733'],
  ['#161d3a', '#5965cb', '#90cbff', '#38367b', '#171636'],
  ['#1a2333', '#84506a', '#ffbf71', '#704158', '#251c30'],
  ['#0d2439', '#3677b0', '#84ebe1', '#234e86', '#132544'],
]

function paletteFor(seed: number) {
  return palettes[Math.floor(seed * palettes.length / 360)]
}

// Keep the ridges and the sky fixed as the audio level changes.
const Landscape = memo(function Landscape({ seed }: { seed: number }) {
  const id = useId()
  const [sky, haze, light, ridge, shadow] = paletteFor(seed)
  const horizon = Math.floor(seed / 8) % 2 ? 0.75 : 0.23
  const stars = Array.from({ length: 52 }, (_, i) => {
    const x = (i * 379 + seed * 17) % 797
    const y = (i * i * 87 + seed * 73) % 227
    const r = i % 6 === 0 ? 1.6 : 0.95
    return `M${x} ${y}h${r}`
  }).join('')
  return (
    <svg className="ag-call-landscape" viewBox="0 0 800 400" preserveAspectRatio="none" aria-hidden="true">
      <defs>
        <radialGradient id={id + 'sky'} cx={horizon} cy=".72" r=".79">
          <stop stopColor={light} />
          <stop offset=".24" stopColor={haze} />
          <stop offset=".66" stopColor={sky} />
          <stop offset="1" stopColor="#101321" />
        </radialGradient>
        <linearGradient id={id + 'ridge'} x1="0" x2="0" y1="0" y2="1">
          <stop stopColor={ridge} />
          <stop offset="1" stopColor={shadow} />
        </linearGradient>
        <linearGradient id={id + 'mist'}>
          <stop stopColor={light} stopOpacity="0" />
          <stop offset={horizon} stopColor={light} stopOpacity=".72" />
          <stop offset="1" stopColor={light} stopOpacity="0" />
        </linearGradient>
      </defs>
      <path fill={`url(#${id}sky)`} d="M0 0H800V400H0Z" />
      <path d={stars} stroke="white" strokeWidth="2" strokeLinecap="round" opacity=".42" />
      {Array.from({ length: 5 }, (_, i) => {
        const phase = seed * 0.7 + i * 1.9
        const points = Array.from({ length: 161 }, (_, j) => {
          const x = j / 160
          const distance = Math.abs(x - horizon)
          const y = 248 + 36 * i - distance * (97 - i * 6)
            + 35 * Math.sin(x * 7 + phase) + 17 * Math.cos(x * 13 + phase * 2)
            + (Math.sin(x * 31 + phase) * 6 + Math.cos(x * 71 - phase) * 3
              + Math.sin(x * 180 + phase) * 2 + Math.sin(j * 2.7)) * (1 - i * .16)
          return `${j * 5},${Math.round(y)}`
        })
        const d = 'M' + points.join(' ') + 'V410H0Z'
        return (
          <g key={i}>
            <path d={d} fill={i < 3 ? `url(#${id}ridge)` : shadow} />
            {i < 3 && <path d={d} fill={`url(#${id}mist)`} opacity={.73 - .27 * i} />}
            {i > 1 && <path d={d} fill="#080d1b" opacity={(i - 1) * .22} />}
          </g>
        )
      })}
    </svg>
  )
})

function initials(nickname: string) {
  return nickname.trim().split(/\s+/).slice(0, 2).map(word => Array.from(word)[0]).join('').toUpperCase()
}

export const GroupCallAvatar = memo(function GroupCallAvatar({ pubkey, name, avatarUrl }: {
  pubkey: string
  name: string
  avatarUrl?: string
}) {
  const [, mid, light, , shade] = paletteFor(pubkeyToHue(pubkey))
  const style = {
    '--portrait-mid': mid, '--portrait-light': light, '--portrait-shade': shade,
  } as CSSProperties
  return (
    <span className="ag-call-face-image" style={style} aria-hidden="true">
      <span>{initials(name) || '?'}</span>
      {avatarUrl && <AvatarImg pubkey={pubkey} pictureUrl={avatarUrl} width={144} height={144} alt="" />}
    </span>
  )
})

export function GroupCallPortrait({ participant, avatarUrl, shielded, onTrust }: {
  participant: CallParticipant
  avatarUrl?: string
  shielded: boolean
  onTrust?: () => void
}) {
  const seed = pubkeyToHue(participant.pubkey)
  const speaking = !shielded && participant.isSpeaking && !participant.audioMuted
  const name = participant.nickname || participant.displayHandle
  const tag = participant.displayHandle.match(/#[a-f0-9]{4}$/i)?.[0]
  const style = {
    '--voice-level': speaking ? Math.min(1, Math.max(0, participant.audioLevel)) : 0,
  } as CSSProperties

  return (
    <div className="ag-call-portrait" style={style}>
      <Landscape seed={seed} />
      <div className="ag-call-face" aria-hidden="true">
        <GroupCallAvatar pubkey={participant.pubkey} name={name} avatarUrl={avatarUrl} />
        {shielded ? <span className="ag-call-face-status"><ShieldAlert /></span>
          : participant.audioMuted ? <span className="ag-call-face-status muted"><MicOff /></span>
          : speaking && <span className="ag-call-face-status speaking"><i /><i /><i /><i /><i /></span>}
      </div>
      <div className="ag-call-person" title={participant.displayHandle}>
        <span className="ag-call-person-name">
          <bdi className="truncate">{name}</bdi>
          {participant.isSelf && <span className="ag-call-self">You</span>}
          {!participant.isSelf && tag && <span className="ag-call-tag">{tag}</span>}
        </span>
        {shielded && <span className="ag-call-private">Audio and video hidden</span>}
      </div>
      {shielded && onTrust && (
        <button type="button" className="ag-call-trust" onClick={onTrust}
          title={`Trust ${participant.displayHandle} to connect audio and video`}
          aria-label={`Trust ${participant.displayHandle}`}>Trust</button>
      )}
    </div>
  )
}
