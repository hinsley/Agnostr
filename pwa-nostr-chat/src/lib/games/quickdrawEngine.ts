import {
  DEFAULT_QUICKDRAW_OPTIONS,
  type QuickdrawCategory,
  type QuickdrawGuessEntry,
  type QuickdrawPhase,
  type QuickdrawPrivateSecret,
  type QuickdrawPublicPlayer,
  type QuickdrawPublicState,
  type QuickdrawSetupOptions,
  type QuickdrawStroke,
} from '../../types/games.ts'
import { pickWordChoices, QUICKDRAW_CATEGORIES } from './quickdrawWords.ts'

export const QUICKDRAW_MIN_PLAYERS = 2
export const QUICKDRAW_MAX_PLAYERS = 12
export const QUICKDRAW_MIN_ROUNDS = 1
export const QUICKDRAW_MAX_ROUNDS = 8
export const QUICKDRAW_MIN_TURN_SECONDS = 30
export const QUICKDRAW_MAX_TURN_SECONDS = 120
export const QUICKDRAW_CHOOSE_SECONDS = 12
export const QUICKDRAW_REVEAL_SECONDS = 5
export const QUICKDRAW_MAX_STROKES = 250
export const QUICKDRAW_MAX_STROKE_POINTS = 120
export const QUICKDRAW_MAX_GUESSES_PER_TURN = 60
export const QUICKDRAW_MAX_GUESS_LENGTH = 64

const HEX_PUBKEY_RE = /^[0-9a-f]{64}$/i
const VALID_QUICKDRAW_PHASES = new Set<QuickdrawPhase>([
  'lobby',
  'choosing',
  'drawing',
  'turn_reveal',
  'finished',
])
const VALID_QUICKDRAW_CATEGORIES = new Set<QuickdrawCategory>(QUICKDRAW_CATEGORIES)
const VALID_COLOR_RE = /^(#[0-9a-f]{3,8}|rgb\(\s*\d{1,3}\s*,\s*\d{1,3}\s*,\s*\d{1,3}\s*\)|[a-z]{3,16})$/i

/** Host-authoritative Quickdraw state. Secret active words are NEVER put into publicState until reveal. */
export interface QuickdrawHostState {
  publicState: QuickdrawPublicState
  wordChoices: string[]
  currentWord: string | null
  revealedHintIndices: number[]
  hintOrder: number[]
  usedWords: string[]
  strokes: QuickdrawStroke[]
}

export interface QuickdrawGuessResult {
  hostState: QuickdrawHostState
  accepted: boolean
  matched: boolean
  close: boolean
  turnEnded: boolean
}

export interface QuickdrawTimerTickResult {
  hostState: QuickdrawHostState
  changed: boolean
  drawerSecretChanged: boolean
  strokesReset: boolean
}

function clampInt(val: unknown, fallback: number, min: number, max: number): number {
  if (typeof val !== 'number' || !Number.isFinite(val)) return fallback
  return Math.max(min, Math.min(max, Math.floor(val)))
}

function normalizePubkey(pk: string): string {
  return pk.trim().toLowerCase()
}

function sanitizeDisplayName(name: string): string {
  const clean = name.trim().slice(0, 40)
  return clean || 'Player'
}

function randomIntBelow(maxExclusive: number): number {
  if (maxExclusive <= 1) return 0
  const maxUint32 = 0x100000000
  const limit = maxUint32 - (maxUint32 % maxExclusive)
  const buf = new Uint32Array(1)
  while (true) {
    crypto.getRandomValues(buf)
    if (buf[0] < limit) return buf[0] % maxExclusive
  }
}

function shuffleInPlace<T>(items: T[]): T[] {
  for (let i = items.length - 1; i > 0; i -= 1) {
    const j = randomIntBelow(i + 1)
    const tmp = items[i]
    items[i] = items[j]
    items[j] = tmp
  }
  return items
}

export function normalizeQuickdrawOptions(
  raw?: Partial<QuickdrawSetupOptions>,
): QuickdrawSetupOptions {
  const rounds = clampInt(
    raw?.rounds,
    DEFAULT_QUICKDRAW_OPTIONS.rounds,
    QUICKDRAW_MIN_ROUNDS,
    QUICKDRAW_MAX_ROUNDS,
  )
  const turnSeconds = clampInt(
    raw?.turnSeconds,
    DEFAULT_QUICKDRAW_OPTIONS.turnSeconds,
    QUICKDRAW_MIN_TURN_SECONDS,
    QUICKDRAW_MAX_TURN_SECONDS,
  )
  const category: QuickdrawCategory =
    typeof raw?.category === 'string' &&
    VALID_QUICKDRAW_CATEGORIES.has(raw.category as QuickdrawCategory)
      ? (raw.category as QuickdrawCategory)
      : DEFAULT_QUICKDRAW_OPTIONS.category
  const maxPlayers = clampInt(
    raw?.maxPlayers,
    DEFAULT_QUICKDRAW_OPTIONS.maxPlayers,
    QUICKDRAW_MIN_PLAYERS,
    QUICKDRAW_MAX_PLAYERS,
  )
  return { rounds, turnSeconds, category, maxPlayers }
}

export function countWordLetters(word: string): number {
  let count = 0
  for (let i = 0; i < word.length; i += 1) {
    if (/[a-z0-9]/i.test(word[i])) count += 1
  }
  return count
}

export function buildQuickdrawWordMask(word: string, revealedIndices: readonly number[]): string {
  if (!word) return ''
  const revealed = new Set<number>(revealedIndices)
  const tokens: string[] = []
  for (let i = 0; i < word.length; i += 1) {
    const ch = word[i]
    if (ch === ' ') {
      tokens.push(' ')
    } else if (!/[a-z0-9]/i.test(ch)) {
      tokens.push(ch)
    } else if (revealed.has(i)) {
      tokens.push(ch.toUpperCase())
    } else {
      tokens.push('_')
    }
  }
  return tokens.join(' ')
}

function buildHintOrderForWord(word: string): number[] {
  const indices: number[] = []
  for (let i = 0; i < word.length; i += 1) {
    if (/[a-z0-9]/i.test(word[i])) indices.push(i)
  }
  return shuffleInPlace(indices)
}

export function normalizeQuickdrawText(raw: string): string {
  return raw
    .trim()
    .toLowerCase()
    .replace(/[-'’_]+/g, ' ')
    .replace(/^[^a-z0-9]+|[^a-z0-9]+$/g, '')
    .replace(/\s+/g, ' ')
}

function levenshteinDistance(a: string, b: string): number {
  if (a === b) return 0
  const m = a.length
  const n = b.length
  if (m === 0) return n
  if (n === 0) return m
  if (Math.abs(m - n) > 3) return Math.abs(m - n)

  let prev = new Array<number>(n + 1)
  let curr = new Array<number>(n + 1)
  for (let j = 0; j <= n; j += 1) prev[j] = j

  for (let i = 1; i <= m; i += 1) {
    curr[0] = i
    for (let j = 1; j <= n; j += 1) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1
      curr[j] = Math.min(prev[j] + 1, curr[j - 1] + 1, prev[j - 1] + cost)
    }
    const tmp = prev
    prev = curr
    curr = tmp
  }
  return prev[n]
}

export function isCloseQuickdrawGuess(normalizedGuess: string, normalizedWord: string): boolean {
  if (!normalizedGuess || !normalizedWord || normalizedGuess.length < 3) return false
  if (normalizedGuess === normalizedWord) return false
  const compactGuess = normalizedGuess.replace(/\s+/g, '')
  const compactWord = normalizedWord.replace(/\s+/g, '')
  if (compactGuess === compactWord) return false

  const dist = Math.min(
    levenshteinDistance(normalizedGuess, normalizedWord),
    levenshteinDistance(compactGuess, compactWord),
  )
  const threshold = compactWord.length >= 7 ? 2 : 1
  return dist > 0 && dist <= threshold
}

function computeWinners(players: readonly QuickdrawPublicPlayer[]): string[] {
  if (players.length === 0) return []
  let maxScore = -1
  for (const p of players) {
    if (p.score > maxScore) maxScore = p.score
  }
  return players.filter((p) => p.score === maxScore).map((p) => p.pubkey)
}

export function sanitizeQuickdrawStroke(raw: unknown): QuickdrawStroke | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
  const obj = raw as Record<string, unknown>
  if (typeof obj.id !== 'string') return null
  const id = obj.id.trim()
  if (!id || id.length > 64) return null
  if (typeof obj.color !== 'string') return null
  const color = obj.color.trim()
  if (!color || color.length > 24 || !VALID_COLOR_RE.test(color)) return null
  if (typeof obj.size !== 'number' || !Number.isFinite(obj.size)) return null
  const size = Math.max(1, Math.min(48, Math.round(obj.size)))
  const eraser = obj.eraser === true
  if (!Array.isArray(obj.points)) return null
  if (obj.points.length < 2 || obj.points.length % 2 !== 0) return null
  if (obj.points.length > QUICKDRAW_MAX_STROKE_POINTS * 2) return null

  const points: number[] = []
  for (let i = 0; i < obj.points.length; i += 1) {
    const coord = obj.points[i]
    if (typeof coord !== 'number' || !Number.isFinite(coord)) return null
    if (coord < 0 || coord > 1000) return null
    points.push(Math.round(coord))
  }

  return eraser ? { id, color, size, eraser: true, points } : { id, color, size, points }
}

export function appendQuickdrawStroke(
  strokes: readonly QuickdrawStroke[],
  rawStroke: QuickdrawStroke,
): QuickdrawStroke[] {
  const clean = sanitizeQuickdrawStroke(rawStroke)
  if (!clean) return [...strokes]
  if (strokes.some((s) => s.id === clean.id)) return [...strokes]
  if (strokes.length >= QUICKDRAW_MAX_STROKES) {
    return [...strokes.slice(strokes.length - QUICKDRAW_MAX_STROKES + 1), clean]
  }
  return [...strokes, clean]
}

function getQuickdrawStrokeBaseId(id: string): string {
  const match = /^(.+)-\d+$/.exec(id)
  return match ? match[1] : id
}

export function applyQuickdrawCanvasOp(
  strokes: readonly QuickdrawStroke[],
  op: 'undo' | 'clear',
): QuickdrawStroke[] {
  if (op === 'clear') return []
  if (strokes.length === 0) return []
  const lastBaseId = getQuickdrawStrokeBaseId(strokes[strokes.length - 1].id)
  let cut = strokes.length - 1
  while (cut > 0 && getQuickdrawStrokeBaseId(strokes[cut - 1].id) === lastBaseId) {
    cut -= 1
  }
  return strokes.slice(0, cut)
}

export function createQuickdrawGameState(params: {
  gameId: string
  hostPubkey: string
  hostDisplayName: string
  options?: Partial<QuickdrawSetupOptions>
  nowMs?: number
}): QuickdrawHostState {
  const now = params.nowMs ?? Date.now()
  const hostPk = normalizePubkey(params.hostPubkey)
  const hostName = sanitizeDisplayName(params.hostDisplayName)
  const config = normalizeQuickdrawOptions(params.options)

  return {
    publicState: {
      gameId: params.gameId,
      hostPubkey: hostPk,
      phase: 'lobby',
      config,
      players: [
        {
          pubkey: hostPk,
          displayName: hostName,
          score: 0,
          turnDelta: 0,
          hasGuessed: false,
        },
      ],
      round: 0,
      totalRounds: config.rounds,
      turnIndex: 0,
      totalTurns: 0,
      drawerPubkey: null,
      phaseEndsAtMs: null,
      wordMask: '',
      wordLength: 0,
      revealedWord: null,
      guesses: [],
      solvedPubkeys: [],
      winnerPubkeys: [],
      updatedAtMs: now,
    },
    wordChoices: [],
    currentWord: null,
    revealedHintIndices: [],
    hintOrder: [],
    usedWords: [],
    strokes: [],
  }
}

export function canStartQuickdrawGame(state: QuickdrawPublicState): boolean {
  return state.phase === 'lobby' && state.players.length >= QUICKDRAW_MIN_PLAYERS
}

export function joinQuickdrawPlayer(
  hostState: QuickdrawHostState,
  pubkey: string,
  displayName: string,
  nowMs = Date.now(),
): QuickdrawHostState | null {
  const pk = normalizePubkey(pubkey)
  if (!HEX_PUBKEY_RE.test(pk)) return null
  const cleanName = sanitizeDisplayName(displayName)
  const pub = hostState.publicState

  const existingIdx = pub.players.findIndex((p) => p.pubkey === pk)
  if (existingIdx >= 0) {
    if (pub.players[existingIdx].displayName === cleanName) return null
    return {
      ...hostState,
      publicState: {
        ...pub,
        players: pub.players.map((p, i) => (i === existingIdx ? { ...p, displayName: cleanName } : p)),
        updatedAtMs: nowMs,
      },
    }
  }

  if (pub.phase !== 'lobby') return null
  if (pub.players.length >= pub.config.maxPlayers) return null

  return {
    ...hostState,
    publicState: {
      ...pub,
      players: [
        ...pub.players,
        {
          pubkey: pk,
          displayName: cleanName,
          score: 0,
          turnDelta: 0,
          hasGuessed: false,
        },
      ],
      updatedAtMs: nowMs,
    },
  }
}

function beginChoosingTurn(
  players: QuickdrawPublicPlayer[],
  basePublic: QuickdrawPublicState,
  usedWords: string[],
  turnIndex: number,
  totalTurns: number,
  nowMs: number,
): QuickdrawHostState {
  const drawer = players[turnIndex % players.length]
  const round = Math.floor(turnIndex / players.length) + 1
  const choices = pickWordChoices(basePublic.config.category, usedWords, 3)

  return {
    publicState: {
      ...basePublic,
      phase: 'choosing',
      players: players.map((p) => ({
        ...p,
        turnDelta: 0,
        hasGuessed: false,
      })),
      round,
      totalRounds: basePublic.config.rounds,
      turnIndex,
      totalTurns,
      drawerPubkey: drawer.pubkey,
      phaseEndsAtMs: nowMs + QUICKDRAW_CHOOSE_SECONDS * 1000,
      wordMask: '',
      wordLength: 0,
      revealedWord: null,
      guesses: [],
      solvedPubkeys: [],
      winnerPubkeys: [],
      updatedAtMs: nowMs,
    },
    wordChoices: choices,
    currentWord: null,
    revealedHintIndices: [],
    hintOrder: [],
    usedWords,
    strokes: [],
  }
}

export function startQuickdrawGameState(
  hostState: QuickdrawHostState,
  nowMs = Date.now(),
): QuickdrawHostState | null {
  const pub = hostState.publicState
  if (!canStartQuickdrawGame(pub)) return null

  const resetPlayers: QuickdrawPublicPlayer[] = pub.players.map((p) => ({
    ...p,
    score: 0,
    turnDelta: 0,
    hasGuessed: false,
  }))
  const totalTurns = resetPlayers.length * pub.config.rounds
  return beginChoosingTurn(resetPlayers, pub, [], 0, totalTurns, nowMs)
}

export function buildQuickdrawPrivateSecretForPlayer(
  hostState: QuickdrawHostState,
  pubkey: string,
): QuickdrawPrivateSecret | null {
  const pk = normalizePubkey(pubkey)
  const pub = hostState.publicState
  if (pub.drawerPubkey !== pk) return null
  if (pub.phase === 'choosing' && hostState.wordChoices.length > 0) {
    return {
      turnIndex: pub.turnIndex,
      choices: [...hostState.wordChoices],
    }
  }
  if (pub.phase === 'drawing' && hostState.currentWord) {
    return {
      turnIndex: pub.turnIndex,
      chosenWord: hostState.currentWord,
    }
  }
  return null
}

export function chooseQuickdrawWordState(
  hostState: QuickdrawHostState,
  actorPubkey: string,
  choiceIndex: number,
  nowMs = Date.now(),
): QuickdrawHostState | null {
  const pub = hostState.publicState
  if (pub.phase !== 'choosing') return null
  const actor = normalizePubkey(actorPubkey)
  if (pub.drawerPubkey !== actor) return null
  if (hostState.wordChoices.length === 0) return null
  const idx = clampInt(choiceIndex, 0, 0, hostState.wordChoices.length - 1)
  const chosenWord = hostState.wordChoices[idx]
  if (!chosenWord) return null

  const hintOrder = buildHintOrderForWord(chosenWord)
  const nextUsed = hostState.usedWords.includes(chosenWord.toLowerCase())
    ? hostState.usedWords
    : [...hostState.usedWords, chosenWord.toLowerCase()]

  return {
    ...hostState,
    publicState: {
      ...pub,
      phase: 'drawing',
      phaseEndsAtMs: nowMs + pub.config.turnSeconds * 1000,
      wordMask: buildQuickdrawWordMask(chosenWord, []),
      wordLength: countWordLetters(chosenWord),
      revealedWord: null,
      guesses: [],
      solvedPubkeys: [],
      updatedAtMs: nowMs,
    },
    wordChoices: [],
    currentWord: chosenWord,
    revealedHintIndices: [],
    hintOrder,
    usedWords: nextUsed,
    strokes: [],
  }
}

export function enterQuickdrawTurnReveal(
  hostState: QuickdrawHostState,
  nowMs = Date.now(),
): QuickdrawHostState {
  const pub = hostState.publicState
  if (pub.phase !== 'drawing' && pub.phase !== 'choosing') return hostState
  const revealed = hostState.currentWord ?? hostState.wordChoices[0] ?? null
  const allIndices = revealed ? Array.from({ length: revealed.length }, (_, i) => i) : []

  return {
    ...hostState,
    publicState: {
      ...pub,
      phase: 'turn_reveal',
      phaseEndsAtMs: nowMs + QUICKDRAW_REVEAL_SECONDS * 1000,
      wordMask: revealed ? buildQuickdrawWordMask(revealed, allIndices) : pub.wordMask,
      revealedWord: revealed,
      updatedAtMs: nowMs,
    },
    wordChoices: [],
  }
}

export function advanceQuickdrawAfterReveal(
  hostState: QuickdrawHostState,
  nowMs = Date.now(),
): QuickdrawHostState {
  const pub = hostState.publicState
  if (pub.phase !== 'turn_reveal') return hostState

  const nextTurnIndex = pub.turnIndex + 1
  if (nextTurnIndex >= pub.totalTurns || pub.players.length < QUICKDRAW_MIN_PLAYERS) {
    return {
      ...hostState,
      publicState: {
        ...pub,
        phase: 'finished',
        phaseEndsAtMs: null,
        drawerPubkey: null,
        winnerPubkeys: computeWinners(pub.players),
        updatedAtMs: nowMs,
      },
      wordChoices: [],
      currentWord: null,
      revealedHintIndices: [],
      hintOrder: [],
    }
  }

  return beginChoosingTurn(
    pub.players,
    pub,
    hostState.usedWords,
    nextTurnIndex,
    pub.totalTurns,
    nowMs,
  )
}

export function submitQuickdrawGuessState(
  hostState: QuickdrawHostState,
  guesserPubkey: string,
  rawGuess: string,
  nowMs = Date.now(),
): QuickdrawGuessResult {
  const pub = hostState.publicState
  if (pub.phase !== 'drawing' || !hostState.currentWord) {
    return { hostState, accepted: false, matched: false, close: false, turnEnded: false }
  }

  const guesser = normalizePubkey(guesserPubkey)
  if (pub.drawerPubkey === guesser) {
    return { hostState, accepted: false, matched: false, close: false, turnEnded: false }
  }

  const player = pub.players.find((p) => p.pubkey === guesser)
  if (!player || player.hasGuessed || pub.solvedPubkeys.includes(guesser)) {
    return { hostState, accepted: false, matched: false, close: false, turnEnded: false }
  }

  const displayGuess = rawGuess.trim().replace(/\s+/g, ' ').slice(0, QUICKDRAW_MAX_GUESS_LENGTH)
  const normalizedGuess = normalizeQuickdrawText(displayGuess)
  if (!normalizedGuess) {
    return { hostState, accepted: false, matched: false, close: false, turnEnded: false }
  }

  const normalizedWord = normalizeQuickdrawText(hostState.currentWord)
  const matched =
    normalizedGuess === normalizedWord ||
    normalizedGuess.replace(/\s+/g, '') === normalizedWord.replace(/\s+/g, '')

  if (matched) {
    const turnMs = Math.max(1_000, pub.config.turnSeconds * 1000)
    const remainingMs = Math.max(0, (pub.phaseEndsAtMs ?? nowMs) - nowMs)
    const remainingRatio = Math.max(0, Math.min(1, remainingMs / turnMs))
    const isFirst = pub.solvedPubkeys.length === 0
    const guesserPoints = 100 + Math.round(remainingRatio * 100) + (isFirst ? 25 : 0)
    const drawerPoints = 40

    // Correct guess entry STRICTLY omits `text` so the word is never spoiled!
    const correctEntry: QuickdrawGuessEntry = {
      id: `g-${pub.turnIndex}-${nowMs}-${pub.guesses.length + 1}`,
      pubkey: guesser,
      displayName: player.displayName,
      isCorrect: true,
      pointsAwarded: guesserPoints,
      ts: nowMs,
    }

    const nextSolved = [...pub.solvedPubkeys, guesser]
    const nextPlayers = pub.players.map((p) => {
      if (p.pubkey === guesser) {
        return {
          ...p,
          score: p.score + guesserPoints,
          turnDelta: p.turnDelta + guesserPoints,
          hasGuessed: true,
        }
      }
      if (p.pubkey === pub.drawerPubkey) {
        return {
          ...p,
          score: p.score + drawerPoints,
          turnDelta: p.turnDelta + drawerPoints,
        }
      }
      return p
    })

    const nextGuesses = [...pub.guesses, correctEntry].slice(-QUICKDRAW_MAX_GUESSES_PER_TURN)
    const updatedHost: QuickdrawHostState = {
      ...hostState,
      publicState: {
        ...pub,
        players: nextPlayers,
        guesses: nextGuesses,
        solvedPubkeys: nextSolved,
        updatedAtMs: nowMs,
      },
    }

    const nonDrawerCount = Math.max(0, nextPlayers.length - 1)
    if (nonDrawerCount > 0 && nextSolved.length >= nonDrawerCount) {
      return {
        hostState: enterQuickdrawTurnReveal(updatedHost, nowMs),
        accepted: true,
        matched: true,
        close: false,
        turnEnded: true,
      }
    }

    return {
      hostState: updatedHost,
      accepted: true,
      matched: true,
      close: false,
      turnEnded: false,
    }
  }

  const close = isCloseQuickdrawGuess(normalizedGuess, normalizedWord)
  const wrongEntry: QuickdrawGuessEntry = {
    id: `g-${pub.turnIndex}-${nowMs}-${pub.guesses.length + 1}`,
    pubkey: guesser,
    displayName: player.displayName,
    text: displayGuess,
    isCorrect: false,
    ts: nowMs,
  }

  return {
    hostState: {
      ...hostState,
      publicState: {
        ...pub,
        guesses: [...pub.guesses, wrongEntry].slice(-QUICKDRAW_MAX_GUESSES_PER_TURN),
        updatedAtMs: nowMs,
      },
    },
    accepted: true,
    matched: false,
    close,
    turnEnded: false,
  }
}

export function applyQuickdrawHostStroke(
  hostState: QuickdrawHostState,
  actorPubkey: string,
  turnIndex: number,
  stroke: QuickdrawStroke,
): QuickdrawHostState | null {
  const pub = hostState.publicState
  if (pub.phase !== 'drawing' || pub.turnIndex !== turnIndex) return null
  if (pub.drawerPubkey !== normalizePubkey(actorPubkey)) return null
  const clean = sanitizeQuickdrawStroke(stroke)
  if (!clean) return null
  const nextStrokes = appendQuickdrawStroke(hostState.strokes, clean)
  if (nextStrokes.length === hostState.strokes.length && hostState.strokes.some((s) => s.id === clean.id)) {
    return null
  }
  return {
    ...hostState,
    strokes: nextStrokes,
  }
}

export function applyQuickdrawHostCanvasOp(
  hostState: QuickdrawHostState,
  actorPubkey: string,
  turnIndex: number,
  op: 'undo' | 'clear',
): QuickdrawHostState | null {
  const pub = hostState.publicState
  if (pub.phase !== 'drawing' || pub.turnIndex !== turnIndex) return null
  if (pub.drawerPubkey !== normalizePubkey(actorPubkey)) return null
  return {
    ...hostState,
    strokes: applyQuickdrawCanvasOp(hostState.strokes, op),
  }
}

export function tickQuickdrawTimer(
  hostState: QuickdrawHostState,
  nowMs = Date.now(),
): QuickdrawTimerTickResult {
  const pub = hostState.publicState
  if (pub.phase === 'lobby' || pub.phase === 'finished' || pub.phaseEndsAtMs === null) {
    return { hostState, changed: false, drawerSecretChanged: false, strokesReset: false }
  }

  if (pub.phase === 'choosing') {
    if (nowMs < pub.phaseEndsAtMs || !pub.drawerPubkey) {
      return { hostState, changed: false, drawerSecretChanged: false, strokesReset: false }
    }
    const autoChosen = chooseQuickdrawWordState(hostState, pub.drawerPubkey, 0, nowMs)
    if (!autoChosen) {
      return { hostState, changed: false, drawerSecretChanged: false, strokesReset: false }
    }
    return { hostState: autoChosen, changed: true, drawerSecretChanged: true, strokesReset: true }
  }

  if (pub.phase === 'drawing') {
    if (nowMs >= pub.phaseEndsAtMs) {
      return {
        hostState: enterQuickdrawTurnReveal(hostState, nowMs),
        changed: true,
        drawerSecretChanged: false,
        strokesReset: false,
      }
    }

    // Progressive hints for words with >= 4 letters: 1st hint at <=50%, 2nd hint at <=25%
    if (hostState.currentWord && pub.wordLength >= 4) {
      const turnMs = Math.max(1_000, pub.config.turnSeconds * 1000)
      const remainingRatio = Math.max(0, (pub.phaseEndsAtMs - nowMs) / turnMs)
      const targetHintCount = remainingRatio <= 0.25 ? 2 : remainingRatio <= 0.5 ? 1 : 0
      const clampedTarget = Math.min(targetHintCount, hostState.hintOrder.length)
      if (clampedTarget > hostState.revealedHintIndices.length) {
        const nextRevealed = hostState.hintOrder.slice(0, clampedTarget)
        return {
          hostState: {
            ...hostState,
            revealedHintIndices: nextRevealed,
            publicState: {
              ...pub,
              wordMask: buildQuickdrawWordMask(hostState.currentWord, nextRevealed),
              updatedAtMs: nowMs,
            },
          },
          changed: true,
          drawerSecretChanged: false,
          strokesReset: false,
        }
      }
    }
    return { hostState, changed: false, drawerSecretChanged: false, strokesReset: false }
  }

  if (pub.phase === 'turn_reveal') {
    if (nowMs < pub.phaseEndsAtMs) {
      return { hostState, changed: false, drawerSecretChanged: false, strokesReset: false }
    }
    const next = advanceQuickdrawAfterReveal(hostState, nowMs)
    return {
      hostState: next,
      changed: true,
      drawerSecretChanged: next.publicState.phase === 'choosing',
      strokesReset: next.publicState.phase === 'choosing',
    }
  }

  return { hostState, changed: false, drawerSecretChanged: false, strokesReset: false }
}

export function leaveQuickdrawPlayer(
  hostState: QuickdrawHostState,
  pubkey: string,
  nowMs = Date.now(),
): { hostState: QuickdrawHostState; drawerSecretChanged: boolean; strokesReset: boolean } | null {
  const pk = normalizePubkey(pubkey)
  const pub = hostState.publicState
  if (!pub.players.some((p) => p.pubkey === pk)) return null
  if (pk === pub.hostPubkey) return null

  const remainingPlayers = pub.players.filter((p) => p.pubkey !== pk)
  if (pub.phase === 'lobby' || pub.phase === 'finished') {
    return {
      hostState: {
        ...hostState,
        publicState: {
          ...pub,
          players: remainingPlayers,
          updatedAtMs: nowMs,
        },
      },
      drawerSecretChanged: false,
      strokesReset: false,
    }
  }

  if (remainingPlayers.length < QUICKDRAW_MIN_PLAYERS) {
    return {
      hostState: {
        ...hostState,
        publicState: {
          ...pub,
          phase: 'finished',
          players: remainingPlayers,
          phaseEndsAtMs: null,
          drawerPubkey: null,
          revealedWord: hostState.currentWord ?? pub.revealedWord,
          winnerPubkeys: computeWinners(remainingPlayers),
          updatedAtMs: nowMs,
        },
        wordChoices: [],
        currentWord: null,
      },
      drawerSecretChanged: false,
      strokesReset: false,
    }
  }

  const nextSolved = pub.solvedPubkeys.filter((s) => s !== pk)
  const nextTotalTurns = Math.max(pub.turnIndex + 1, remainingPlayers.length * pub.config.rounds)
  const updatedBase: QuickdrawHostState = {
    ...hostState,
    publicState: {
      ...pub,
      players: remainingPlayers,
      solvedPubkeys: nextSolved,
      totalTurns: nextTotalTurns,
      updatedAtMs: nowMs,
    },
  }

  if (pub.drawerPubkey === pk) {
    if (pub.phase === 'drawing') {
      return {
        hostState: enterQuickdrawTurnReveal(updatedBase, nowMs),
        drawerSecretChanged: false,
        strokesReset: false,
      }
    }
    if (pub.phase === 'choosing') {
      const next = beginChoosingTurn(
        remainingPlayers,
        updatedBase.publicState,
        hostState.usedWords,
        pub.turnIndex,
        nextTotalTurns,
        nowMs,
      )
      return { hostState: next, drawerSecretChanged: true, strokesReset: true }
    }
  }

  const nonDrawerCount = Math.max(0, remainingPlayers.length - 1)
  if (pub.phase === 'drawing' && nonDrawerCount > 0 && nextSolved.length >= nonDrawerCount) {
    return {
      hostState: enterQuickdrawTurnReveal(updatedBase, nowMs),
      drawerSecretChanged: false,
      strokesReset: false,
    }
  }

  return { hostState: updatedBase, drawerSecretChanged: false, strokesReset: false }
}

export function restartQuickdrawGameState(
  hostState: QuickdrawHostState,
  nowMs = Date.now(),
): QuickdrawHostState {
  const pub = hostState.publicState
  return {
    publicState: {
      ...pub,
      phase: 'lobby',
      players: pub.players.map((p) => ({
        ...p,
        score: 0,
        turnDelta: 0,
        hasGuessed: false,
      })),
      round: 0,
      totalRounds: pub.config.rounds,
      turnIndex: 0,
      totalTurns: 0,
      drawerPubkey: null,
      phaseEndsAtMs: null,
      wordMask: '',
      wordLength: 0,
      revealedWord: null,
      guesses: [],
      solvedPubkeys: [],
      winnerPubkeys: [],
      updatedAtMs: nowMs,
    },
    wordChoices: [],
    currentWord: null,
    revealedHintIndices: [],
    hintOrder: [],
    usedWords: [],
    strokes: [],
  }
}

export function isValidQuickdrawPublicState(raw: unknown): raw is QuickdrawPublicState {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return false
  const obj = raw as Record<string, unknown>
  if (typeof obj.gameId !== 'string' || !obj.gameId.trim() || obj.gameId.length > 64) return false
  if (typeof obj.hostPubkey !== 'string' || !HEX_PUBKEY_RE.test(obj.hostPubkey)) return false
  if (typeof obj.phase !== 'string' || !VALID_QUICKDRAW_PHASES.has(obj.phase as QuickdrawPhase)) {
    return false
  }
  if (!obj.config || typeof obj.config !== 'object' || Array.isArray(obj.config)) return false
  if (
    !Array.isArray(obj.players) ||
    obj.players.length < 1 ||
    obj.players.length > QUICKDRAW_MAX_PLAYERS
  ) {
    return false
  }
  const seen = new Set<string>()
  for (const p of obj.players) {
    if (!p || typeof p !== 'object' || Array.isArray(p)) return false
    const pl = p as Record<string, unknown>
    if (typeof pl.pubkey !== 'string' || !HEX_PUBKEY_RE.test(pl.pubkey)) return false
    const pk = pl.pubkey.toLowerCase()
    if (seen.has(pk)) return false
    seen.add(pk)
    if (typeof pl.displayName !== 'string' || pl.displayName.length > 48) return false
    if (typeof pl.score !== 'number' || !Number.isFinite(pl.score) || pl.score < 0) return false
    if (typeof pl.turnDelta !== 'number' || !Number.isFinite(pl.turnDelta)) return false
    if (typeof pl.hasGuessed !== 'boolean') return false
  }
  if (typeof obj.round !== 'number' || !Number.isSafeInteger(obj.round) || obj.round < 0) {
    return false
  }
  if (
    typeof obj.totalRounds !== 'number' ||
    !Number.isSafeInteger(obj.totalRounds) ||
    obj.totalRounds < 1
  ) {
    return false
  }
  if (
    typeof obj.turnIndex !== 'number' ||
    !Number.isSafeInteger(obj.turnIndex) ||
    obj.turnIndex < 0
  ) {
    return false
  }
  if (
    typeof obj.totalTurns !== 'number' ||
    !Number.isSafeInteger(obj.totalTurns) ||
    obj.totalTurns < 0
  ) {
    return false
  }
  if (
    obj.drawerPubkey !== null &&
    (typeof obj.drawerPubkey !== 'string' || !HEX_PUBKEY_RE.test(obj.drawerPubkey))
  ) {
    return false
  }
  if (
    obj.phaseEndsAtMs !== null &&
    (typeof obj.phaseEndsAtMs !== 'number' || !Number.isFinite(obj.phaseEndsAtMs))
  ) {
    return false
  }
  if (typeof obj.wordMask !== 'string' || obj.wordMask.length > 256) return false
  if (
    typeof obj.wordLength !== 'number' ||
    !Number.isSafeInteger(obj.wordLength) ||
    obj.wordLength < 0 ||
    obj.wordLength > 100
  ) {
    return false
  }
  // Never accept leaked revealedWord during active drawing/choosing phases
  if (
    (obj.phase === 'choosing' || obj.phase === 'drawing') &&
    obj.revealedWord !== null
  ) {
    return false
  }
  if (
    obj.revealedWord !== null &&
    (typeof obj.revealedWord !== 'string' || obj.revealedWord.length > 80)
  ) {
    return false
  }
  if (!Array.isArray(obj.guesses) || obj.guesses.length > QUICKDRAW_MAX_GUESSES_PER_TURN + 10) {
    return false
  }
  for (const g of obj.guesses) {
    if (!g || typeof g !== 'object' || Array.isArray(g)) return false
    const ge = g as Record<string, unknown>
    if (typeof ge.id !== 'string' || typeof ge.pubkey !== 'string' || !HEX_PUBKEY_RE.test(ge.pubkey)) {
      return false
    }
    if (typeof ge.displayName !== 'string' || typeof ge.isCorrect !== 'boolean') return false
    if (ge.isCorrect && ge.text !== undefined) return false
    if (!ge.isCorrect && (typeof ge.text !== 'string' || ge.text.length > QUICKDRAW_MAX_GUESS_LENGTH + 8)) {
      return false
    }
  }
  if (
    !Array.isArray(obj.solvedPubkeys) ||
    !obj.solvedPubkeys.every((pk) => typeof pk === 'string' && HEX_PUBKEY_RE.test(pk))
  ) {
    return false
  }
  if (
    !Array.isArray(obj.winnerPubkeys) ||
    !obj.winnerPubkeys.every((pk) => typeof pk === 'string' && HEX_PUBKEY_RE.test(pk))
  ) {
    return false
  }
  return true
}
