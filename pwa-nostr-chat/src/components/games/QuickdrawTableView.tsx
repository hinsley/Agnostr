import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type FormEvent,
  type PointerEvent as ReactPointerEvent,
} from 'react'
import {
  Check,
  Clock,
  Crown,
  Eraser,
  Flame,
  LogOut,
  Medal,
  Paintbrush,
  Pencil,
  Play,
  RotateCcw,
  SendHorizontal,
  Sparkles,
  Trash2,
  Trophy,
  Undo2,
  UserPlus,
} from 'lucide-react'
import type {
  ActiveQuickdrawSession,
  QuickdrawCategory,
  QuickdrawPublicState,
  QuickdrawStroke,
} from '../../types/games.ts'
import type { SoundCue } from '../../utils/sound.ts'
import { AvatarImg } from '../AvatarImg.tsx'

export interface QuickdrawTableViewProps {
  session: ActiveQuickdrawSession
  publicState: QuickdrawPublicState
  compact?: boolean
  isSeated: boolean
  onJoin: () => void
  onLeave: () => void
  onStart: () => void
  onChooseWord: (choiceIndex: number) => void
  onStroke: (stroke: QuickdrawStroke) => void
  onCanvasOp: (op: 'undo' | 'clear') => void
  onGuess: (guess: string) => void
  onRestart: () => void
  resolveAvatar: (pubkey: string) => string | undefined
  onPlaySound?: (cue: SoundCue) => void
}

const QUICKDRAW_MIN_PLAYERS = 2
const MAX_POINTS_PER_STROKE = 120
const STREAM_FLUSH_MS = 180
const STREAM_CHUNK_POINT_LIMIT = 80
const CLOSE_HINT_DURATION_MS = 2600

const COLOR_PALETTE: readonly { hex: string; label: string }[] = [
  { hex: '#18181b', label: 'Black' },
  { hex: '#64748b', label: 'Slate' },
  { hex: '#ef4444', label: 'Red' },
  { hex: '#f97316', label: 'Orange' },
  { hex: '#eab308', label: 'Yellow' },
  { hex: '#22c55e', label: 'Green' },
  { hex: '#14b8a6', label: 'Teal' },
  { hex: '#3b82f6', label: 'Blue' },
  { hex: '#a855f7', label: 'Purple' },
  { hex: '#92400e', label: 'Brown' },
]

const BRUSH_SIZES: readonly { id: 's' | 'm' | 'l'; label: string; size: number; dotPx: number }[] = [
  { id: 's', label: 'Small brush', size: 4, dotPx: 5 },
  { id: 'm', label: 'Medium brush', size: 10, dotPx: 9 },
  { id: 'l', label: 'Large brush', size: 20, dotPx: 14 },
]

const ERASER_SIZE = 22

const CATEGORY_LABELS: Record<QuickdrawCategory, string> = {
  mixed: 'Mixed',
  animals: 'Animals',
  food: 'Food',
  objects: 'Objects',
  places: 'Places',
  actions: 'Actions',
}

interface ActiveStrokeDraft {
  pointerId: number
  baseId: string
  chunkSeq: number
  color: string
  size: number
  eraser: boolean
  points: number[]
  lastFlushMs: number
}

function formatCountdown(remainingSec: number): string {
  const safe = Math.max(0, Math.ceil(remainingSec))
  if (safe < 60) return `${safe}s`
  const mins = Math.floor(safe / 60)
  const secs = safe % 60
  return `${mins}:${secs < 10 ? '0' : ''}${secs}`
}

function downsampleFlatPoints(points: readonly number[], maxPairs = MAX_POINTS_PER_STROKE): number[] {
  const pairCount = Math.floor(points.length / 2)
  if (pairCount <= maxPairs) return points.slice(0, pairCount * 2)
  const out: number[] = []
  const denom = Math.max(1, maxPairs - 1)
  for (let i = 0; i < maxPairs; i += 1) {
    const idx = Math.min(pairCount - 1, Math.round((i * (pairCount - 1)) / denom))
    out.push(points[idx * 2], points[idx * 2 + 1])
  }
  return out
}

function renderStrokeOnContext(
  ctx: CanvasRenderingContext2D,
  stroke: Pick<QuickdrawStroke, 'color' | 'size' | 'eraser' | 'points'>,
  cssWidth: number,
  cssHeight: number,
): void {
  const pts = stroke.points
  if (pts.length < 2) return
  const lineWidth = Math.max(1.5, (stroke.size / 640) * cssWidth)
  const fillColor = stroke.eraser ? '#ffffff' : stroke.color

  const toX = (n: number) => (n / 1000) * cssWidth
  const toY = (n: number) => (n / 1000) * cssHeight

  ctx.save()
  ctx.lineCap = 'round'
  ctx.lineJoin = 'round'
  ctx.lineWidth = lineWidth
  ctx.strokeStyle = fillColor
  ctx.fillStyle = fillColor

  if (pts.length === 2 || (pts.length === 4 && pts[0] === pts[2] && pts[1] === pts[3])) {
    ctx.beginPath()
    ctx.arc(toX(pts[0]), toY(pts[1]), lineWidth / 2, 0, Math.PI * 2)
    ctx.fill()
    ctx.restore()
    return
  }

  ctx.beginPath()
  ctx.moveTo(toX(pts[0]), toY(pts[1]))
  if (pts.length === 4) {
    ctx.lineTo(toX(pts[2]), toY(pts[3]))
  } else {
    for (let i = 2; i < pts.length - 2; i += 2) {
      const cx = toX(pts[i])
      const cy = toY(pts[i + 1])
      const midX = (cx + toX(pts[i + 2])) / 2
      const midY = (cy + toY(pts[i + 3])) / 2
      ctx.quadraticCurveTo(cx, cy, midX, midY)
    }
    ctx.lineTo(toX(pts[pts.length - 2]), toY(pts[pts.length - 1]))
  }
  ctx.stroke()
  ctx.restore()
}

export function QuickdrawTableView({
  session,
  publicState,
  compact = false,
  isSeated,
  onJoin,
  onLeave,
  onStart,
  onChooseWord,
  onStroke,
  onCanvasOp,
  onGuess,
  onRestart,
  resolveAvatar,
  onPlaySound,
}: QuickdrawTableViewProps) {
  const [selectedColor, setSelectedColor] = useState<string>(COLOR_PALETTE[0].hex)
  const [brushSize, setBrushSize] = useState<number>(BRUSH_SIZES[1].size)
  const [eraserOn, setEraserOn] = useState<boolean>(false)
  const [guessInput, setGuessInput] = useState<string>('')
  const [nowMs, setNowMs] = useState<number>(() => Date.now())

  const canvasWrapRef = useRef<HTMLDivElement | null>(null)
  const canvasRef = useRef<HTMLCanvasElement | null>(null)
  const canvasSizeRef = useRef<{ width: number; height: number; dpr: number }>({
    width: 0,
    height: 0,
    dpr: 1,
  })
  const activeStrokeRef = useRef<ActiveStrokeDraft | null>(null)
  const strokeCounterRef = useRef<number>(0)
  const guessesScrollRef = useRef<HTMLDivElement | null>(null)
  const strokesRef = useRef<readonly QuickdrawStroke[]>(session.strokes)

  const myPk = session.localPubkey.trim().toLowerCase()
  const hostPk = publicState.hostPubkey.trim().toLowerCase()
  const drawerPk = publicState.drawerPubkey?.trim().toLowerCase() ?? null
  const isDrawer = Boolean(drawerPk && drawerPk === myPk)

  const mePlayer = useMemo(
    () => publicState.players.find((p) => p.pubkey.toLowerCase() === myPk) ?? null,
    [publicState.players, myPk],
  )
  const drawerPlayer = useMemo(
    () => (drawerPk ? publicState.players.find((p) => p.pubkey.toLowerCase() === drawerPk) ?? null : null),
    [publicState.players, drawerPk],
  )

  const mySecret =
    session.mySecret && session.mySecret.turnIndex === publicState.turnIndex
      ? session.mySecret
      : null

  const canDrawNow = isSeated && isDrawer && publicState.phase === 'drawing'
  const canGuessNow =
    isSeated && !isDrawer && publicState.phase === 'drawing' && !mePlayer?.hasGuessed

  const hasActiveTimer =
    publicState.phaseEndsAtMs !== null &&
    (publicState.phase === 'choosing' ||
      publicState.phase === 'drawing' ||
      publicState.phase === 'turn_reveal')

  const showCloseHint = Boolean(
    session.lastCloseGuessAtMs && nowMs - session.lastCloseGuessAtMs < CLOSE_HINT_DURATION_MS,
  )

  useEffect(() => {
    if (!hasActiveTimer && !showCloseHint) return
    const id = window.setInterval(() => setNowMs(Date.now()), 400)
    return () => window.clearInterval(id)
  }, [hasActiveTimer, showCloseHint])

  // Immediately clear any in-progress pointer stroke when phase or turn transitions
  useEffect(() => {
    activeStrokeRef.current = null
  }, [publicState.phase, publicState.turnIndex, canDrawNow])

  // Auto-scroll live guess feed to latest guess
  const guessCount = publicState.guesses.length
  useEffect(() => {
    const el = guessesScrollRef.current
    if (!el) return
    el.scrollTop = el.scrollHeight
  }, [guessCount, publicState.turnIndex])

  const redrawCanvas = useCallback(() => {
    const canvas = canvasRef.current
    if (!canvas) return
    const ctx = canvas.getContext('2d')
    if (!ctx) return
    const { width, height, dpr } = canvasSizeRef.current
    if (width <= 0 || height <= 0) return

    ctx.setTransform(dpr, 0, 0, dpr, 0, 0)
    ctx.fillStyle = '#ffffff'
    ctx.fillRect(0, 0, width, height)

    const committed = strokesRef.current
    for (let i = 0; i < committed.length; i += 1) {
      renderStrokeOnContext(ctx, committed[i], width, height)
    }
    const live = activeStrokeRef.current
    if (live && live.points.length >= 2) {
      renderStrokeOnContext(ctx, live, width, height)
    }
  }, [])

  useEffect(() => {
    strokesRef.current = session.strokes
    redrawCanvas()
  }, [session.strokes, redrawCanvas])

  // Sync HiDPI backing store to canvas wrapper dimensions
  useEffect(() => {
    const wrap = canvasWrapRef.current
    const canvas = canvasRef.current
    if (!wrap || !canvas) return

    const syncDimensions = () => {
      const rect = wrap.getBoundingClientRect()
      const cssW = Math.max(1, Math.round(rect.width))
      const cssH = Math.max(1, Math.round(rect.height))
      const dpr = Math.min(window.devicePixelRatio || 1, 2.5)
      const pixelW = Math.max(1, Math.round(cssW * dpr))
      const pixelH = Math.max(1, Math.round(cssH * dpr))
      if (canvas.width !== pixelW || canvas.height !== pixelH) {
        canvas.width = pixelW
        canvas.height = pixelH
      }
      canvasSizeRef.current = { width: cssW, height: cssH, dpr }
      redrawCanvas()
    }

    syncDimensions()
    if (typeof ResizeObserver === 'undefined') {
      window.addEventListener('resize', syncDimensions)
      return () => window.removeEventListener('resize', syncDimensions)
    }
    const ro = new ResizeObserver(syncDimensions)
    ro.observe(wrap)
    return () => ro.disconnect()
  }, [redrawCanvas])

  const quantizePointer = useCallback((e: ReactPointerEvent<HTMLCanvasElement>): [number, number] | null => {
    const canvas = canvasRef.current
    if (!canvas) return null
    const rect = canvas.getBoundingClientRect()
    if (rect.width <= 0 || rect.height <= 0) return null
    const x = Math.max(0, Math.min(1000, Math.round(((e.clientX - rect.left) / rect.width) * 1000)))
    const y = Math.max(0, Math.min(1000, Math.round(((e.clientY - rect.top) / rect.height) * 1000)))
    return [x, y]
  }, [])

  const flushActiveChunk = useCallback(
    (isFinal: boolean) => {
      const draft = activeStrokeRef.current
      if (!draft) return
      if (draft.points.length < 2) {
        if (isFinal) activeStrokeRef.current = null
        return
      }
      const chunkId = `${draft.baseId}-${draft.chunkSeq}`
      draft.chunkSeq += 1
      const payloadPoints = downsampleFlatPoints(draft.points, MAX_POINTS_PER_STROKE)
      const lastX = draft.points[draft.points.length - 2]
      const lastY = draft.points[draft.points.length - 1]

      const strokePayload: QuickdrawStroke = draft.eraser
        ? {
            id: chunkId,
            color: '#ffffff',
            size: draft.size,
            eraser: true,
            points: payloadPoints,
          }
        : {
            id: chunkId,
            color: draft.color,
            size: draft.size,
            points: payloadPoints,
          }

      if (isFinal) {
        activeStrokeRef.current = null
      } else {
        // Seed next chunk with overlap point so live streamed segments connect seamlessly
        draft.points = [lastX, lastY]
        draft.lastFlushMs = Date.now()
      }

      onStroke(strokePayload)
      redrawCanvas()
    },
    [onStroke, redrawCanvas],
  )

  const handlePointerDown = useCallback(
    (e: ReactPointerEvent<HTMLCanvasElement>) => {
      if (!canDrawNow) return
      if (e.pointerType === 'mouse' && e.button !== 0) return
      const pt = quantizePointer(e)
      if (!pt) return
      e.preventDefault()
      try {
        e.currentTarget.setPointerCapture(e.pointerId)
      } catch {
        // ignore capture error if pointer detached
      }
      strokeCounterRef.current += 1
      activeStrokeRef.current = {
        pointerId: e.pointerId,
        baseId: `s${publicState.turnIndex}-${Date.now().toString(36)}-${strokeCounterRef.current}`,
        chunkSeq: 0,
        color: eraserOn ? '#ffffff' : selectedColor,
        size: eraserOn ? ERASER_SIZE : brushSize,
        eraser: eraserOn,
        points: [pt[0], pt[1]],
        lastFlushMs: Date.now(),
      }
      redrawCanvas()
    },
    [canDrawNow, quantizePointer, publicState.turnIndex, eraserOn, selectedColor, brushSize, redrawCanvas],
  )

  const handlePointerMove = useCallback(
    (e: ReactPointerEvent<HTMLCanvasElement>) => {
      const draft = activeStrokeRef.current
      if (!draft || draft.pointerId !== e.pointerId || !canDrawNow) return
      const pt = quantizePointer(e)
      if (!pt) return
      e.preventDefault()
      const prevX = draft.points[draft.points.length - 2]
      const prevY = draft.points[draft.points.length - 1]
      const dx = pt[0] - prevX
      const dy = pt[1] - prevY
      if (dx * dx + dy * dy < 16) return
      draft.points.push(pt[0], pt[1])
      redrawCanvas()

      const now = Date.now()
      const pairCount = draft.points.length / 2
      if (
        pairCount >= STREAM_CHUNK_POINT_LIMIT ||
        (pairCount >= 3 && now - draft.lastFlushMs >= STREAM_FLUSH_MS)
      ) {
        flushActiveChunk(false)
      }
    },
    [canDrawNow, quantizePointer, redrawCanvas, flushActiveChunk],
  )

  const handlePointerFinish = useCallback(
    (e: ReactPointerEvent<HTMLCanvasElement>) => {
      const draft = activeStrokeRef.current
      if (!draft || draft.pointerId !== e.pointerId) return
      const pt = quantizePointer(e)
      if (pt) {
        const prevX = draft.points[draft.points.length - 2]
        const prevY = draft.points[draft.points.length - 1]
        if (pt[0] !== prevX || pt[1] !== prevY) {
          draft.points.push(pt[0], pt[1])
        }
      }
      try {
        if (e.currentTarget.hasPointerCapture(e.pointerId)) {
          e.currentTarget.releasePointerCapture(e.pointerId)
        }
      } catch {
        // ignore release error
      }
      flushActiveChunk(true)
    },
    [quantizePointer, flushActiveChunk],
  )

  const handleSubmitGuess = (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault()
    if (!canGuessNow) return
    const trimmed = guessInput.trim()
    if (!trimmed) return
    onPlaySound?.('click')
    setGuessInput('')
    onGuess(trimmed)
  }

  const remainingSec =
    hasActiveTimer && publicState.phaseEndsAtMs !== null
      ? Math.max(0, (publicState.phaseEndsAtMs - nowMs) / 1000)
      : null
  const isTimerUrgent = remainingSec !== null && remainingSec <= 10

  const rankedPlayers = useMemo(() => {
    return [...publicState.players].sort((a, b) => b.score - a.score)
  }, [publicState.players])

  const turnScorers = useMemo(() => {
    return publicState.players
      .filter((p) => p.turnDelta > 0)
      .sort((a, b) => b.turnDelta - a.turnDelta)
  }, [publicState.players])

  const canStart =
    session.isHost &&
    publicState.phase === 'lobby' &&
    publicState.players.length >= QUICKDRAW_MIN_PLAYERS
  const isFull = publicState.players.length >= publicState.config.maxPlayers

  const nonDrawerCount = Math.max(0, publicState.players.length - (drawerPk ? 1 : 0))
  const solvedCount = publicState.solvedPubkeys.length

  return (
    <div
      className={`ag-qd-view is-phase-${publicState.phase}${compact ? ' is-compact' : ''}`}
      data-phase={publicState.phase}
    >
      {/* Top HUD: Round, Word Prompt / Mask, Countdown */}
      <div className="ag-qd-hud">
        <div className="ag-qd-hud-left">
          <span className="ag-qd-round-pill mono tabular">
            {publicState.phase === 'lobby'
              ? `Lobby · ${publicState.players.length}/${publicState.config.maxPlayers}`
              : publicState.phase === 'finished'
                ? 'Final Podium'
                : `Round ${Math.max(1, publicState.round)}/${publicState.totalRounds}`}
          </span>

          {remainingSec !== null && (
            <span
              className={`ag-qd-timer mono tabular${isTimerUrgent ? ' is-urgent' : ''}`}
              aria-label={`Time remaining: ${formatCountdown(remainingSec)}`}
            >
              <Clock size={12} aria-hidden="true" />
              <span>{formatCountdown(remainingSec)}</span>
            </span>
          )}
        </div>

        <div className="ag-qd-word-bar" aria-live="polite">
          {publicState.phase === 'drawing' ? (
            isDrawer && mySecret?.chosenWord ? (
              <span className="ag-qd-prompt-drawer">
                <Pencil size={12} aria-hidden="true" />
                <span>Draw:</span>
                <strong>{mySecret.chosenWord}</strong>
              </span>
            ) : (
              <span className="ag-qd-prompt-mask">
                <span className="ag-qd-mask-letters mono">
                  {publicState.wordMask || '_ _ _'}
                </span>
                {publicState.wordLength > 0 && (
                  <span className="ag-qd-mask-len mono tabular">
                    {publicState.wordLength}
                  </span>
                )}
              </span>
            )
          ) : publicState.phase === 'choosing' ? (
            <span className="ag-qd-prompt-status">
              {isDrawer
                ? 'Choose a word to draw'
                : `${drawerPlayer?.displayName ?? 'Drawer'} is choosing a word…`}
            </span>
          ) : publicState.phase === 'turn_reveal' && publicState.revealedWord ? (
            <span className="ag-qd-prompt-reveal">
              <span>Word:</span>
              <strong>{publicState.revealedWord}</strong>
            </span>
          ) : (
            <span className="ag-qd-prompt-status">
              {CATEGORY_LABELS[publicState.config.category]} · {publicState.config.rounds}{' '}
              {publicState.config.rounds === 1 ? 'round' : 'rounds'} · {publicState.config.turnSeconds}s
            </span>
          )}
        </div>
      </div>

      {/* Horizontal Scoreboard Strip (Visible on Mobile & Compact Stage) */}
      <div className="ag-qd-score-strip" role="list" aria-label="Scoreboard">
        {rankedPlayers.map((p) => {
          const pk = p.pubkey.toLowerCase()
          const drawing = drawerPk === pk && (publicState.phase === 'choosing' || publicState.phase === 'drawing')
          const isMe = pk === myPk
          return (
            <div
              key={p.pubkey}
              role="listitem"
              className={`ag-qd-score-chip${drawing ? ' is-drawer' : ''}${
                p.hasGuessed ? ' is-solved' : ''
              }${isMe ? ' is-me' : ''}`}
            >
              <AvatarImg
                pubkey={p.pubkey}
                pictureUrl={resolveAvatar(p.pubkey)}
                alt=""
                width={20}
                height={20}
                className="ag-qd-chip-avatar"
              />
              <span className="ag-qd-chip-name truncate">{p.displayName}</span>
              <span className="ag-qd-chip-pts mono tabular">{p.score}</span>
              {drawing && (
                <span className="ag-qd-badge-icon is-drawer" title="Drawing">
                  <Pencil size={10} aria-hidden="true" />
                </span>
              )}
              {p.hasGuessed && (
                <span className="ag-qd-badge-icon is-solved" title="Guessed it">
                  <Check size={10} aria-hidden="true" />
                </span>
              )}
            </div>
          )
        })}
      </div>

      {/* Main Split Workspace: Canvas + Drawer Toolbar (Left) & Scoreboard + Guess Feed (Right) */}
      <div className="ag-qd-workspace">
        <div className="ag-qd-canvas-col">
          <div
            ref={canvasWrapRef}
            className={`ag-qd-canvas-wrap${canDrawNow ? ' is-drawable' : ''}`}
          >
            <canvas
              ref={canvasRef}
              className={`ag-qd-canvas${canDrawNow ? ' is-drawable' : ''}${
                eraserOn && canDrawNow ? ' is-eraser' : ''
              }`}
              onPointerDown={handlePointerDown}
              onPointerMove={handlePointerMove}
              onPointerUp={handlePointerFinish}
              onPointerCancel={handlePointerFinish}
            />

            {/* Lobby Overlay */}
            {publicState.phase === 'lobby' && (
              <div className="ag-qd-overlay is-lobby">
                <div className="ag-qd-overlay-card">
                  <div className="ag-qd-overlay-title">
                    <Paintbrush size={18} aria-hidden="true" />
                    <span>Quickdraw Lobby</span>
                  </div>
                  <p className="ag-qd-overlay-sub">
                    {publicState.config.rounds}{' '}
                    {publicState.config.rounds === 1 ? 'round' : 'rounds'} ·{' '}
                    {publicState.config.turnSeconds}s turns ·{' '}
                    {CATEGORY_LABELS[publicState.config.category]} pack
                  </p>
                  <p className="ag-qd-overlay-hint">
                    Discuss in group chat or voice call · Need 2+ players to start
                  </p>
                  <div className="ag-qd-overlay-actions">
                    {!isSeated ? (
                      <button
                        type="button"
                        className="ag-qd-btn is-primary"
                        disabled={isFull}
                        onClick={() => {
                          onPlaySound?.('click')
                          onJoin()
                        }}
                      >
                        <UserPlus size={14} aria-hidden="true" />
                        <span>{isFull ? 'Lobby Full' : 'Join Game'}</span>
                      </button>
                    ) : (
                      <>
                        {session.isHost && (
                          <button
                            type="button"
                            className="ag-qd-btn is-primary"
                            disabled={!canStart}
                            onClick={() => {
                              onPlaySound?.('click')
                              onStart()
                            }}
                          >
                            <Play size={14} aria-hidden="true" />
                            <span>
                              {canStart
                                ? 'Start Quickdraw'
                                : `${publicState.players.length}/${QUICKDRAW_MIN_PLAYERS} min`}
                            </span>
                          </button>
                        )}
                        <button
                          type="button"
                          className="ag-qd-btn is-ghost"
                          onClick={() => {
                            onPlaySound?.('click')
                            onLeave()
                          }}
                        >
                          <LogOut size={13} aria-hidden="true" />
                          <span>Leave</span>
                        </button>
                      </>
                    )}
                  </div>
                </div>
              </div>
            )}

            {/* Word Chooser Overlay */}
            {publicState.phase === 'choosing' && (
              <div className="ag-qd-overlay is-choosing">
                <div className="ag-qd-overlay-card">
                  {isDrawer ? (
                    <>
                      <div className="ag-qd-overlay-title">
                        <Sparkles size={16} aria-hidden="true" />
                        <span>Pick a word to draw</span>
                      </div>
                      {mySecret?.choices && mySecret.choices.length > 0 ? (
                        <div className="ag-qd-choice-grid">
                          {mySecret.choices.map((word, idx) => (
                            <button
                              key={`${word}-${idx}`}
                              type="button"
                              className="ag-qd-choice-btn"
                              onClick={() => {
                                onPlaySound?.('click')
                                onChooseWord(idx)
                              }}
                            >
                              {word}
                            </button>
                          ))}
                        </div>
                      ) : (
                        <p className="ag-qd-overlay-sub">Loading word choices…</p>
                      )}
                    </>
                  ) : (
                    <>
                      <div className="ag-qd-overlay-title">
                        <Pencil size={16} aria-hidden="true" />
                        <span>
                          {drawerPlayer?.displayName ?? 'Drawer'} is choosing a word…
                        </span>
                      </div>
                      {remainingSec !== null && (
                        <p className="ag-qd-overlay-sub mono tabular">
                          Starting in {formatCountdown(remainingSec)}
                        </p>
                      )}
                    </>
                  )}
                </div>
              </div>
            )}

            {/* Turn Reveal Overlay */}
            {publicState.phase === 'turn_reveal' && (
              <div className="ag-qd-overlay is-reveal">
                <div className="ag-qd-overlay-card">
                  <span className="ag-qd-reveal-kicker">The word was</span>
                  <div className="ag-qd-reveal-word">
                    {publicState.revealedWord ?? '—'}
                  </div>
                  {turnScorers.length > 0 ? (
                    <div className="ag-qd-reveal-deltas">
                      {turnScorers.slice(0, 5).map((p) => (
                        <div key={p.pubkey} className="ag-qd-reveal-row">
                          <span className="truncate">{p.displayName}</span>
                          <span className="ag-qd-delta-pts mono tabular">+{p.turnDelta}</span>
                        </div>
                      ))}
                    </div>
                  ) : (
                    <p className="ag-qd-overlay-sub">Nobody guessed the word this turn</p>
                  )}
                  {remainingSec !== null && (
                    <p className="ag-qd-overlay-hint mono tabular">
                      Next turn in {formatCountdown(remainingSec)}
                    </p>
                  )}
                </div>
              </div>
            )}

            {/* Finished Podium Overlay */}
            {publicState.phase === 'finished' && (
              <div className="ag-qd-overlay is-finished">
                <div className="ag-qd-overlay-card is-podium">
                  <div className="ag-qd-overlay-title">
                    <Trophy size={18} aria-hidden="true" />
                    <span>Final Standings</span>
                  </div>
                  <div className="ag-qd-podium-list">
                    {rankedPlayers.map((p, idx) => (
                      <div
                        key={p.pubkey}
                        className={`ag-qd-podium-row${
                          idx === 0
                            ? ' is-gold'
                            : idx === 1
                              ? ' is-silver'
                              : idx === 2
                                ? ' is-bronze'
                                : ''
                        }`}
                      >
                        <span className="ag-qd-podium-rank mono tabular">
                          {idx < 3 ? <Medal size={14} aria-hidden="true" /> : `#${idx + 1}`}
                        </span>
                        <AvatarImg
                          pubkey={p.pubkey}
                          pictureUrl={resolveAvatar(p.pubkey)}
                          alt=""
                          width={24}
                          height={24}
                          className="ag-qd-podium-avatar"
                        />
                        <span className="ag-qd-podium-name truncate">{p.displayName}</span>
                        <span className="ag-qd-podium-score mono tabular">
                          {p.score} pts
                        </span>
                      </div>
                    ))}
                  </div>
                  <div className="ag-qd-overlay-actions">
                    {session.isHost && (
                      <button
                        type="button"
                        className="ag-qd-btn is-primary"
                        onClick={() => {
                          onPlaySound?.('click')
                          onRestart()
                        }}
                      >
                        <RotateCcw size={14} aria-hidden="true" />
                        <span>Play Again</span>
                      </button>
                    )}
                    <button
                      type="button"
                      className="ag-qd-btn is-ghost"
                      onClick={() => {
                        onPlaySound?.('click')
                        onLeave()
                      }}
                    >
                      <LogOut size={13} aria-hidden="true" />
                      <span>Leave</span>
                    </button>
                  </div>
                </div>
              </div>
            )}
          </div>

          {/* Drawer Toolbar (Active Drawer during Drawing only) */}
          {canDrawNow && (
            <div className="ag-qd-toolbar" role="toolbar" aria-label="Drawing tools">
              <div className="ag-qd-swatches" role="group" aria-label="Brush color">
                {COLOR_PALETTE.map((swatch) => {
                  const active = !eraserOn && selectedColor === swatch.hex
                  return (
                    <button
                      key={swatch.hex}
                      type="button"
                      className={`ag-qd-swatch${active ? ' is-active' : ''}`}
                      style={{ backgroundColor: swatch.hex }}
                      aria-label={swatch.label}
                      aria-pressed={active}
                      title={swatch.label}
                      onClick={() => {
                        setEraserOn(false)
                        setSelectedColor(swatch.hex)
                      }}
                    />
                  )
                })}
              </div>

              <div className="ag-qd-tool-group">
                <div className="ag-qd-sizes" role="group" aria-label="Brush size">
                  {BRUSH_SIZES.map((b) => {
                    const active = !eraserOn && brushSize === b.size
                    return (
                      <button
                        key={b.id}
                        type="button"
                        className={`ag-qd-tool-btn${active ? ' is-active' : ''}`}
                        aria-label={b.label}
                        aria-pressed={active}
                        title={b.label}
                        onClick={() => {
                          setEraserOn(false)
                          setBrushSize(b.size)
                        }}
                      >
                        <span
                          className="ag-qd-size-dot"
                          style={{ width: b.dotPx, height: b.dotPx }}
                          aria-hidden="true"
                        />
                      </button>
                    )
                  })}
                </div>

                <button
                  type="button"
                  className={`ag-qd-tool-btn${eraserOn ? ' is-active' : ''}`}
                  aria-label="Eraser"
                  aria-pressed={eraserOn}
                  title="Eraser"
                  onClick={() => setEraserOn((prev) => !prev)}
                >
                  <Eraser size={14} aria-hidden="true" />
                </button>

                <button
                  type="button"
                  className="ag-qd-tool-btn"
                  disabled={session.strokes.length === 0}
                  aria-label="Undo stroke"
                  title="Undo"
                  onClick={() => {
                    onPlaySound?.('click')
                    onCanvasOp('undo')
                  }}
                >
                  <Undo2 size={14} aria-hidden="true" />
                </button>

                <button
                  type="button"
                  className="ag-qd-tool-btn is-danger"
                  disabled={session.strokes.length === 0}
                  aria-label="Clear canvas"
                  title="Clear"
                  onClick={() => {
                    onPlaySound?.('click')
                    onCanvasOp('clear')
                  }}
                >
                  <Trash2 size={14} aria-hidden="true" />
                </button>
              </div>
            </div>
          )}
        </div>

        {/* Right Sidebar (Desktop) / Bottom Guess Panel (Mobile) */}
        <aside className="ag-qd-side">
          {/* Desktop Scoreboard List */}
          <div className="ag-qd-players-panel">
            <div className="ag-qd-panel-head">
              <span>Players ({publicState.players.length})</span>
              {publicState.phase === 'drawing' && nonDrawerCount > 0 && (
                <span className="mono tabular">
                  {solvedCount}/{nonDrawerCount} solved
                </span>
              )}
            </div>
            <div className="ag-qd-players-list" role="list" aria-label="Player scores">
              {rankedPlayers.map((p) => {
                const pk = p.pubkey.toLowerCase()
                const drawing =
                  drawerPk === pk &&
                  (publicState.phase === 'choosing' || publicState.phase === 'drawing')
                const isMe = pk === myPk
                const isHostRow = pk === hostPk
                return (
                  <div
                    key={p.pubkey}
                    role="listitem"
                    className={`ag-qd-player-row${drawing ? ' is-drawer' : ''}${
                      p.hasGuessed ? ' is-solved' : ''
                    }${isMe ? ' is-me' : ''}`}
                  >
                    <AvatarImg
                      pubkey={p.pubkey}
                      pictureUrl={resolveAvatar(p.pubkey)}
                      alt=""
                      width={24}
                      height={24}
                      className="ag-qd-row-avatar"
                    />
                    <div className="ag-qd-row-ident">
                      <span className="ag-qd-row-name truncate">
                        {p.displayName}
                        {isMe ? ' (You)' : ''}
                      </span>
                      <span className="ag-qd-row-sub">
                        {drawing ? 'Drawing' : p.hasGuessed ? 'Guessed it!' : isHostRow ? 'Host' : 'Guessing'}
                      </span>
                    </div>
                    <div className="ag-qd-row-right">
                      {drawing && (
                        <span className="ag-qd-badge-icon is-drawer" title="Drawing">
                          <Pencil size={11} aria-hidden="true" />
                        </span>
                      )}
                      {p.hasGuessed && (
                        <span className="ag-qd-badge-icon is-solved" title="Guessed it">
                          <Check size={11} aria-hidden="true" />
                        </span>
                      )}
                      {isHostRow && !drawing && !p.hasGuessed && (
                        <Crown size={11} className="ag-qd-host-crown" aria-hidden="true" />
                      )}
                      <span className="ag-qd-row-score mono tabular">{p.score}</span>
                    </div>
                  </div>
                )
              })}
            </div>
          </div>

          {/* Live Guess Feed + Dedicated Word Guess Form */}
          <div className="ag-qd-guess-panel">
            <div className="ag-qd-panel-head">
              <span>Guesses</span>
              <span className="ag-qd-discuss-note">Discuss in group chat / call</span>
            </div>

            <div
              ref={guessesScrollRef}
              className="ag-qd-guess-feed"
              role="log"
              aria-live="polite"
              aria-label="Live word guesses"
            >
              {publicState.guesses.length === 0 ? (
                <p className="ag-qd-guess-empty">
                  {publicState.phase === 'drawing'
                    ? 'Guesses appear here live as players try to solve the word.'
                    : 'No guesses yet this turn.'}
                </p>
              ) : (
                publicState.guesses.map((entry) => (
                  <div
                    key={entry.id}
                    className={`ag-qd-guess-row${entry.isCorrect ? ' is-correct' : ''}`}
                  >
                    {entry.isCorrect ? (
                      <>
                        <Check size={12} className="ag-qd-guess-check" aria-hidden="true" />
                        <span className="ag-qd-guess-text">
                          <strong>{entry.displayName}</strong> guessed it!
                          {typeof entry.pointsAwarded === 'number' && entry.pointsAwarded > 0 && (
                            <span className="ag-qd-guess-pts mono tabular">
                              {' '}
                              (+{entry.pointsAwarded})
                            </span>
                          )}
                        </span>
                      </>
                    ) : (
                      <span className="ag-qd-guess-text">
                        <strong>{entry.displayName}:</strong> {entry.text ?? ''}
                      </span>
                    )}
                  </div>
                ))
              )}
            </div>

            {showCloseHint && canGuessNow && (
              <div className="ag-qd-close-badge" role="status">
                <Flame size={12} aria-hidden="true" />
                <span>So close!</span>
              </div>
            )}

            {publicState.phase === 'drawing' && (
              isDrawer ? (
                <div className="ag-qd-guess-status is-drawing">
                  <Pencil size={13} aria-hidden="true" />
                  <span>
                    You are drawing · {solvedCount}/{nonDrawerCount} guessed
                  </span>
                </div>
              ) : !isSeated ? (
                <div className="ag-qd-guess-status">
                  <span>Watching round ·</span>
                  {!isFull && (
                    <button
                      type="button"
                      className="ag-qd-inline-join"
                      onClick={() => {
                        onPlaySound?.('click')
                        onJoin()
                      }}
                    >
                      Join game
                    </button>
                  )}
                </div>
              ) : mePlayer?.hasGuessed ? (
                <div className="ag-qd-guess-status is-solved">
                  <Check size={14} aria-hidden="true" />
                  <span>You guessed it!</span>
                </div>
              ) : (
                <form className="ag-qd-guess-form" onSubmit={handleSubmitGuess}>
                  <input
                    type="text"
                    className="ag-qd-guess-input"
                    value={guessInput}
                    onChange={(e) => setGuessInput(e.target.value)}
                    placeholder="Type your guess…"
                    maxLength={48}
                    autoComplete="off"
                    autoCorrect="off"
                    spellCheck={false}
                    aria-label="Submit word guess"
                  />
                  <button
                    type="submit"
                    className="ag-qd-guess-submit"
                    disabled={!guessInput.trim()}
                    aria-label="Guess"
                    title="Submit guess"
                  >
                    <SendHorizontal size={14} aria-hidden="true" />
                  </button>
                </form>
              )
            )}
          </div>
        </aside>
      </div>
    </div>
  )
}

export default QuickdrawTableView
