import type { Event as NostrEvent } from 'nostr-tools'
export type GameScope = 'dm' | 'geo' | 'server'

export type GameKind = 'chess' | 'go' | 'poker' | 'mafia' | 'quickdraw'

export type DmGameKind = 'chess' | 'go'

export type RoomGameKind = 'poker' | 'mafia' | 'quickdraw'

export type RoomGameScope = 'geo' | 'server'

export type GameScopeKey = string

export type ColorPreference = 'first' | 'second' | 'random'

export type ChessPieceColor = 'w' | 'b'

export type GoStoneColor = 'b' | 'w'

export type GoBoardDimension = 9 | 13 | 19

export type GoScoringMode = 'chinese' | 'japanese'

export type PokerCardSuit = 's' | 'h' | 'd' | 'c'

export type PokerCardRank = 2 | 3 | 4 | 5 | 6 | 7 | 8 | 9 | 10 | 11 | 12 | 13 | 14

export interface PokerWireCard {
  rank: PokerCardRank
  suit: PokerCardSuit
}

export type PokerGamePhase =
  | 'lobby'
  | 'preflop'
  | 'flop'
  | 'turn'
  | 'river'
  | 'showdown'
  | 'finished'

export type PokerWireActionType = 'fold' | 'check' | 'call' | 'bet' | 'raise' | 'all-in'

export interface PokerWireAction {
  type: PokerWireActionType
  amount?: number
}

export interface ChessWireMove {
  from: number
  to: number
  promotion?: 'q' | 'r' | 'b' | 'n'
}

export type GoWireMove = { type: 'play'; row: number; col: number } | { type: 'pass' }

export interface GoGameConfig {
  boardSize: GoBoardDimension
  komi: number
  handicap: number
  scoring: GoScoringMode
}

export interface GoSetupOptions extends GoGameConfig {
  colorPref: GoStoneColor | 'random'
}

export interface ChessSetupOptions {
  colorPref: ChessPieceColor | 'random'
}

export interface PokerSetupOptions {
  fixedBuyIn: number
  maxSeats: number
}

/* --------------------------------------------------------------------------
   Mafia Types (Group & Bitchat Channel Social Deduction — No In-Game Chat)
   -------------------------------------------------------------------------- */
export type MafiaRole = 'mafia' | 'doctor' | 'detective' | 'villager'

export type MafiaPhase = 'lobby' | 'night' | 'day' | 'finished'

export type MafiaWinner = 'town' | 'mafia'

export const MAFIA_SKIP_VOTE_TARGET = '__skip__'

export interface MafiaSetupOptions {
  maxPlayers: number
  mafiaCount: 'auto' | 1 | 2 | 3
  enableDoctor: boolean
  enableDetective: boolean
  nightSeconds: number
  daySeconds: number
  revealRoleOnDeath: boolean
}

export const DEFAULT_MAFIA_OPTIONS: MafiaSetupOptions = {
  maxPlayers: 10,
  mafiaCount: 'auto',
  enableDoctor: true,
  enableDetective: true,
  nightSeconds: 40,
  daySeconds: 90,
  revealRoleOnDeath: true,
}

export interface MafiaInspectionRecord {
  night: number
  targetPubkey: string
  isMafia: boolean
}

export interface MafiaPrivateRoleState {
  roundId: number
  role: MafiaRole
  fellowMafiaPubkeys: string[]
  inspections: MafiaInspectionRecord[]
  /** For Mafia role only: fellow Mafia pubkey -> chosen night target pubkey for the current night */
  mafiaTargets?: Record<string, string>
  /** For Doctor role only: pubkey protected on the previous night (cannot repeat consecutively) */
  lastProtectedPubkey?: string | null
}

export interface MafiaPublicPlayer {
  pubkey: string
  displayName: string
  alive: boolean
  /** Populated ONLY after death when revealRoleOnDeath=true, or when phase==='finished'. */
  revealedRole?: MafiaRole
  eliminatedOnPhase?: 'night' | 'day'
  eliminatedDay?: number
}

export interface MafiaHistoryEntry {
  id: string
  dayNumber: number
  phase: 'night' | 'day'
  text: string
  eliminatedPubkey?: string
  revealedRole?: MafiaRole
  ts: number
}

export interface MafiaPublicState {
  gameId: string
  hostPubkey: string
  roundId: number
  phase: MafiaPhase
  dayNumber: number
  phaseEndsAtMs: number | null
  config: MafiaSetupOptions
  players: MafiaPublicPlayer[]
  /** voterPubkey -> targetPubkey | '__skip__' */
  dayVotes: Record<string, string>
  /** Night action progress count (masked to 0 when revealRoleOnDeath is false to prevent role leakage) */
  nightSubmittedCount: number
  nightExpectedCount: number
  lastAnnouncement: string
  history: MafiaHistoryEntry[]
  winner: MafiaWinner | null
  updatedAtMs: number
}

/* --------------------------------------------------------------------------
   Quickdraw Types (Group & Bitchat Channel Drawing & Word Guessing)
   -------------------------------------------------------------------------- */
export type QuickdrawPhase = 'lobby' | 'choosing' | 'drawing' | 'turn_reveal' | 'finished'

export type QuickdrawCategory = 'mixed' | 'animals' | 'food' | 'objects' | 'places' | 'actions'

export interface QuickdrawSetupOptions {
  rounds: number
  turnSeconds: number
  category: QuickdrawCategory
  maxPlayers: number
}

export const DEFAULT_QUICKDRAW_OPTIONS: QuickdrawSetupOptions = {
  rounds: 3,
  turnSeconds: 75,
  category: 'mixed',
  maxPlayers: 10,
}

export interface QuickdrawStroke {
  id: string
  color: string
  size: number
  eraser?: boolean
  /** Flat interleaved quantized 0..1000 coordinates [x0, y0, x1, y1, ...] */
  points: number[]
}

export interface QuickdrawGuessEntry {
  id: string
  pubkey: string
  displayName: string
  /** Present ONLY when isCorrect is false; MUST be omitted when isCorrect is true */
  text?: string
  isCorrect: boolean
  pointsAwarded?: number
  ts: number
}

export interface QuickdrawPrivateSecret {
  turnIndex: number
  choices?: string[]
  chosenWord?: string
}

export interface QuickdrawPublicPlayer {
  pubkey: string
  displayName: string
  score: number
  turnDelta: number
  hasGuessed: boolean
}

export interface QuickdrawPublicState {
  gameId: string
  hostPubkey: string
  phase: QuickdrawPhase
  config: QuickdrawSetupOptions
  players: QuickdrawPublicPlayer[]
  round: number
  totalRounds: number
  turnIndex: number
  totalTurns: number
  drawerPubkey: string | null
  phaseEndsAtMs: number | null
  /** Progressive hint mask e.g. "_ _ _ _   _ _ _ _"; empty in lobby/choosing */
  wordMask: string
  /** Number of letters (excluding spaces/hyphens) in the active word */
  wordLength: number
  /** Populated ONLY during 'turn_reveal' or 'finished'; ALWAYS null during 'choosing'/'drawing' */
  revealedWord: string | null
  /** Public word guesses for the current turn (capped at 60; exact correct guesses omit text) */
  guesses: QuickdrawGuessEntry[]
  /** Pubkeys of players who solved the current turn in solve order */
  solvedPubkeys: string[]
  /** Top-scoring winner pubkey(s) when phase === 'finished' */
  winnerPubkeys: string[]
  updatedAtMs: number
}

const DM_ALLOWED_GAMES: readonly DmGameKind[] = ['go', 'chess']
const ROOM_ALLOWED_GAMES: readonly RoomGameKind[] = ['poker', 'mafia', 'quickdraw']

/**
 * Enforces context-scoped game availability:
 * - People (1-on-1 DMs): Go & Chess ONLY
 * - Bitchat channels & Groups: Poker, Mafia & Quickdraw ONLY (never Go/Chess)
 */
export function getAllowedGamesForScope(scope: GameScope): readonly GameKind[] {
  if (scope === 'dm') return DM_ALLOWED_GAMES
  return ROOM_ALLOWED_GAMES
}

export function isGameAllowedInScope(scope: GameScope, kind: GameKind): boolean {
  return getAllowedGamesForScope(scope).includes(kind)
}

/**
 * Canonical per-channel / per-person / per-group scope key guaranteeing
 * strictly 1 active game at a time in each context.
 */
export function makeGameScopeKey(scope: GameScope, targetId: string): GameScopeKey {
  const clean = targetId.trim()
  if (scope === 'dm') return `dm:${clean.toLowerCase()}`
  if (scope === 'geo') return `geo:${clean.replace(/^#+/, '').toLowerCase()}`
  return `server:${clean}`
}

export interface IncomingGameInvite {
  gameId: string
  kind: DmGameKind
  scopeKey: GameScopeKey
  fromPubkey: string
  fromDisplayName: string
  challengerColor: 'w' | 'b'
  goConfig?: GoGameConfig
  createdAtMs: number
}

export interface RoomPokerAnnouncement {
  tableId: string
  scope: RoomGameScope
  scopeKey: GameScopeKey
  targetId: string
  hostPubkey: string
  hostDisplayName: string
  fixedBuyIn: number
  smallBlind: number
  bigBlind: number
  seatedCount: number
  maxSeats: number
  phase: PokerGamePhase
  updatedAtMs: number
}

export interface RoomMafiaAnnouncement {
  kind: 'mafia'
  gameId: string
  scope: RoomGameScope
  scopeKey: GameScopeKey
  targetId: string
  hostPubkey: string
  hostDisplayName: string
  seatedCount: number
  maxPlayers: number
  phase: MafiaPhase
  dayNumber: number
  updatedAtMs: number
}

export interface RoomQuickdrawAnnouncement {
  kind: 'quickdraw'
  gameId: string
  scope: RoomGameScope
  scopeKey: GameScopeKey
  targetId: string
  hostPubkey: string
  hostDisplayName: string
  seatedCount: number
  maxPlayers: number
  phase: QuickdrawPhase
  round: number
  totalRounds: number
  updatedAtMs: number
}

export type RoomGameAnnouncement =
  | (RoomPokerAnnouncement & { kind: 'poker' })
  | RoomMafiaAnnouncement
  | RoomQuickdrawAnnouncement

/* --------------------------------------------------------------------------
   Nostr Signaling Payload Discriminated Union (kind: 25055)
   -------------------------------------------------------------------------- */
export interface GameInviteSignal {
  v: 1
  type: 'game-invite'
  gameId: string
  kind: DmGameKind
  challengerColor: 'w' | 'b'
  displayName?: string
  goConfig?: GoGameConfig
  ts: number
}

export interface GameAcceptSignal {
  v: 1
  type: 'game-accept'
  gameId: string
  kind: DmGameKind
  displayName?: string
  ts: number
}

export interface GameDeclineSignal {
  v: 1
  type: 'game-decline'
  gameId: string
  reason?: string
  ts: number
}

export interface GameMoveSignal {
  v: 1
  type: 'game-move'
  gameId: string
  kind: DmGameKind
  seq: number
  /** Compact JSON-serialized ChessMove or GoMove */
  move: string
  ts: number
}

export interface GameScoringToggleSignal {
  v: 1
  type: 'game-scoring-toggle'
  gameId: string
  seq: number
  row: number
  col: number
  ts: number
}

export interface GameScoringAcceptSignal {
  v: 1
  type: 'game-scoring-accept'
  gameId: string
  seq: number
  ts: number
}

export interface GameScoringResumeSignal {
  v: 1
  type: 'game-scoring-resume'
  gameId: string
  seq: number
  ts: number
}

export interface GameDrawOfferSignal {
  v: 1
  type: 'game-draw-offer'
  gameId: string
  ts: number
}

export interface GameDrawResponseSignal {
  v: 1
  type: 'game-draw-response'
  gameId: string
  accept: boolean
  ts: number
}

export interface GameResignSignal {
  v: 1
  type: 'game-resign'
  gameId: string
  ts: number
}

export interface GameEndSignal {
  v: 1
  type: 'game-end'
  gameId: string
  reason?: string
  ts: number
}

export interface GameSyncReqSignal {
  v: 1
  type: 'game-sync-req'
  gameId: string
  lastSeq: number
  ts: number
}

export interface GameSyncStateSignal {
  v: 1
  type: 'game-sync-state'
  gameId: string
  kind: DmGameKind
  seq: number
  /** Compact JSON-serialized full ChessState or GoState */
  stateJson: string
  ts: number
}

export interface PokerAnnounceSignal {
  v: 1
  type: 'poker-announce'
  tableId: string
  scope: RoomGameScope
  targetId: string
  hostPubkey: string
  hostDisplayName: string
  fixedBuyIn: number
  smallBlind: number
  bigBlind: number
  seatedCount: number
  maxSeats: number
  phase: PokerGamePhase
  ts: number
}

export interface PokerStateSignal {
  v: 1
  type: 'poker-state'
  tableId: string
  seq: number
  /** Compact JSON-serialized PokerPublicState */
  publicState: string
  ts: number
}

export interface PokerJoinSignal {
  v: 1
  type: 'poker-join'
  tableId: string
  displayName: string
  ts: number
}

export interface PokerLeaveSignal {
  v: 1
  type: 'poker-leave'
  tableId: string
  round?: string
  ts: number
}

export interface PokerVoteOutSignal {
  v: 1
  type: 'poker-vote-out'
  tableId: string
  room: string
  round: string
  target: string
  ts: number
}

export interface PokerRosterProofSignal {
  v: 1
  type: 'poker-roster-proof'
  tableId: string
  /** Original events independently signed by the exiting seat or seated voters. */
  events: NostrEvent[]
  ts: number
}

export interface PokerStartSignal {
  v: 1
  type: 'poker-start'
  tableId: string
  ts: number
}

export interface PokerActionSignal {
  v: 1
  type: 'poker-action'
  tableId: string
  handNumber: number
  /** Compact JSON-serialized PokerAction */
  action: string
  ts: number
}

export interface PokerEndSignal {
  v: 1
  type: 'poker-end'
  tableId: string
  reason?: string
  ts: number
}

/** Private NIP-44 encrypted direct message sent strictly to the seated player's pubkey */
export interface PokerHoleCardsSignal {
  v: 1
  type: 'poker-hole-cards'
  tableId: string
  handNumber: number
  cards: [PokerWireCard, PokerWireCard]
  ts: number
}

/* --------------------------------------------------------------------------
   Mafia Signaling Payloads
   -------------------------------------------------------------------------- */
export interface MafiaAnnounceSignal {
  v: 1
  type: 'mafia-announce'
  gameId: string
  scope: RoomGameScope
  targetId: string
  hostPubkey: string
  hostDisplayName: string
  seatedCount: number
  maxPlayers: number
  phase: MafiaPhase
  dayNumber: number
  ts: number
}

export interface MafiaStateSignal {
  v: 1
  type: 'mafia-state'
  gameId: string
  seq: number
  /** Compact JSON-serialized MafiaPublicState (strictly sanitized — no secret living roles) */
  publicState: string
  ts: number
}

export interface MafiaJoinSignal {
  v: 1
  type: 'mafia-join'
  gameId: string
  displayName: string
  ts: number
}

export interface MafiaLeaveSignal {
  v: 1
  type: 'mafia-leave'
  gameId: string
  ts: number
}

export interface MafiaStartSignal {
  v: 1
  type: 'mafia-start'
  gameId: string
  ts: number
}

/** Private NIP-44 direct message sent strictly from night-role player to host */
export interface MafiaNightActionSignal {
  v: 1
  type: 'mafia-night-action'
  gameId: string
  roundId: number
  dayNumber: number
  targetPubkey: string
  ts: number
}

export interface MafiaDayVoteSignal {
  v: 1
  type: 'mafia-day-vote'
  gameId: string
  roundId: number
  dayNumber: number
  /** Living target pubkey or MAFIA_SKIP_VOTE_TARGET ('__skip__') */
  targetPubkey: string
  ts: number
}

export interface MafiaAdvanceSignal {
  v: 1
  type: 'mafia-advance'
  gameId: string
  ts: number
}

export interface MafiaRestartSignal {
  v: 1
  type: 'mafia-restart'
  gameId: string
  ts: number
}

export interface MafiaEndSignal {
  v: 1
  type: 'mafia-end'
  gameId: string
  reason?: string
  ts: number
}

/** Private NIP-44 direct message sent strictly from host to seated player */
export interface MafiaRoleSignal {
  v: 1
  type: 'mafia-role'
  gameId: string
  roundId: number
  role: MafiaRole
  fellowMafiaPubkeys: string[]
  inspections?: MafiaInspectionRecord[]
  mafiaTargets?: Record<string, string>
  lastProtectedPubkey?: string | null
  ts: number
}

/** Private NIP-44 direct message sent strictly from host to Detective */
export interface MafiaInspectResultSignal {
  v: 1
  type: 'mafia-inspect-result'
  gameId: string
  roundId: number
  night: number
  targetPubkey: string
  isMafia: boolean
  ts: number
}

/* --------------------------------------------------------------------------
   Quickdraw Signaling Payloads
   -------------------------------------------------------------------------- */
export interface QuickdrawAnnounceSignal {
  v: 1
  type: 'quickdraw-announce'
  gameId: string
  scope: RoomGameScope
  targetId: string
  hostPubkey: string
  hostDisplayName: string
  seatedCount: number
  maxPlayers: number
  phase: QuickdrawPhase
  round: number
  totalRounds: number
  ts: number
}

export interface QuickdrawStateSignal {
  v: 1
  type: 'quickdraw-state'
  gameId: string
  seq: number
  /** Compact JSON-serialized QuickdrawPublicState (NEVER contains active word during choosing/drawing) */
  publicState: string
  strokes?: QuickdrawStroke[]
  ts: number
}

export interface QuickdrawJoinSignal {
  v: 1
  type: 'quickdraw-join'
  gameId: string
  displayName: string
  ts: number
}

export interface QuickdrawLeaveSignal {
  v: 1
  type: 'quickdraw-leave'
  gameId: string
  ts: number
}

export interface QuickdrawStartSignal {
  v: 1
  type: 'quickdraw-start'
  gameId: string
  ts: number
}

/** Private NIP-44 direct message sent from current drawer to host */
export interface QuickdrawWordChooseSignal {
  v: 1
  type: 'quickdraw-word-choose'
  gameId: string
  turnIndex: number
  choiceIndex: number
  ts: number
}

export interface QuickdrawStrokeSignal {
  v: 1
  type: 'quickdraw-stroke'
  gameId: string
  turnIndex: number
  stroke: QuickdrawStroke
  ts: number
}

export interface QuickdrawCanvasOpSignal {
  v: 1
  type: 'quickdraw-canvas-op'
  gameId: string
  turnIndex: number
  op: 'undo' | 'clear'
  ts: number
}

/** Private NIP-44 direct message sent from guesser to host so exact guesses never spoil on the wire */
export interface QuickdrawGuessSignal {
  v: 1
  type: 'quickdraw-guess'
  gameId: string
  turnIndex: number
  guess: string
  ts: number
}

export interface QuickdrawRestartSignal {
  v: 1
  type: 'quickdraw-restart'
  gameId: string
  ts: number
}

export interface QuickdrawEndSignal {
  v: 1
  type: 'quickdraw-end'
  gameId: string
  reason?: string
  ts: number
}

/** Private NIP-44 direct message sent strictly from host to current drawer */
export interface QuickdrawWordChoicesSignal {
  v: 1
  type: 'quickdraw-word-choices'
  gameId: string
  turnIndex: number
  choices?: string[]
  chosenWord?: string
  ts: number
}

export interface QuickdrawStrokeSyncSignal {
  v: 1
  type: 'quickdraw-stroke-sync'
  gameId: string
  turnIndex: number
  strokes: QuickdrawStroke[]
  ts: number
}

/** Private NIP-44 direct message sent strictly from host to a guesser whose wrong guess was close */
export interface QuickdrawCloseHintSignal {
  v: 1
  type: 'quickdraw-close-hint'
  gameId: string
  turnIndex: number
  ts: number
}

export type GameSignalPayload =
  | GameInviteSignal
  | GameAcceptSignal
  | GameDeclineSignal
  | GameMoveSignal
  | GameScoringToggleSignal
  | GameScoringAcceptSignal
  | GameScoringResumeSignal
  | GameDrawOfferSignal
  | GameDrawResponseSignal
  | GameResignSignal
  | GameEndSignal
  | GameSyncReqSignal
  | GameSyncStateSignal
  | PokerAnnounceSignal
  | PokerStateSignal
  | PokerJoinSignal
  | PokerLeaveSignal
  | PokerVoteOutSignal
  | PokerRosterProofSignal
  | PokerStartSignal
  | PokerActionSignal
  | PokerEndSignal
  | PokerHoleCardsSignal
  | MafiaAnnounceSignal
  | MafiaStateSignal
  | MafiaJoinSignal
  | MafiaLeaveSignal
  | MafiaStartSignal
  | MafiaNightActionSignal
  | MafiaDayVoteSignal
  | MafiaAdvanceSignal
  | MafiaRestartSignal
  | MafiaEndSignal
  | MafiaRoleSignal
  | MafiaInspectResultSignal
  | QuickdrawAnnounceSignal
  | QuickdrawStateSignal
  | QuickdrawJoinSignal
  | QuickdrawLeaveSignal
  | QuickdrawStartSignal
  | QuickdrawWordChooseSignal
  | QuickdrawStrokeSignal
  | QuickdrawCanvasOpSignal
  | QuickdrawGuessSignal
  | QuickdrawRestartSignal
  | QuickdrawEndSignal
  | QuickdrawWordChoicesSignal
  | QuickdrawStrokeSyncSignal
  | QuickdrawCloseHintSignal

/* --------------------------------------------------------------------------
   Active Game Session & Hook Engine Contract
   -------------------------------------------------------------------------- */
export type GameSessionStatus = 'inviting' | 'active' | 'finished'

export interface ActiveGameSessionBase {
  gameId: string
  kind: GameKind
  scope: GameScope
  scopeKey: GameScopeKey
  targetId: string
  title: string
  status: GameSessionStatus
  localPubkey: string
  seq: number
  createdAtMs: number
  updatedAtMs: number
}

export interface ActiveChessSession extends ActiveGameSessionBase {
  kind: 'chess'
  scope: 'dm'
  opponentPubkey: string
  opponentDisplayName: string
  localColor: ChessPieceColor
  /** Serialized or live ChessState managed by useGames */
  stateJson: string
}

export interface ActiveGoSession extends ActiveGameSessionBase {
  kind: 'go'
  scope: 'dm'
  opponentPubkey: string
  opponentDisplayName: string
  localColor: GoStoneColor
  goConfig: GoGameConfig
  /** Serialized or live GoState managed by useGames */
  stateJson: string
}

export interface ActivePokerSession extends ActiveGameSessionBase {
  kind: 'poker'
  scope: RoomGameScope
  tableId: string
  hostPubkey: string
  hostDisplayName: string
  isHost: boolean
  /** Serialized or live PokerPublicState managed by useGames */
  publicStateJson: string
  myHoleCards: [PokerWireCard, PokerWireCard] | null
  myHoleHandNumber: number
  myVoteTargets?: string[]
}

export interface ActiveMafiaSession extends ActiveGameSessionBase {
  kind: 'mafia'
  scope: RoomGameScope
  tableId: string
  hostPubkey: string
  hostDisplayName: string
  isHost: boolean
  /** Serialized MafiaPublicState */
  publicStateJson: string
  mySecret: MafiaPrivateRoleState | null
  myNightTarget: string | null
}

export interface ActiveQuickdrawSession extends ActiveGameSessionBase {
  kind: 'quickdraw'
  scope: RoomGameScope
  tableId: string
  hostPubkey: string
  hostDisplayName: string
  isHost: boolean
  /** Serialized QuickdrawPublicState */
  publicStateJson: string
  mySecret: QuickdrawPrivateSecret | null
  strokes: QuickdrawStroke[]
  /** Local-only timestamp when this player's latest guess was very close to the answer */
  lastCloseGuessAtMs?: number | null
}

export type ActiveGameSession =
  | ActiveChessSession
  | ActiveGoSession
  | ActivePokerSession
  | ActiveMafiaSession
  | ActiveQuickdrawSession

export interface GameEngine {
  activeGamesByScope: Record<GameScopeKey, ActiveGameSession>
  incomingInvites: IncomingGameInvite[]
  roomPokerTables: Record<GameScopeKey, RoomPokerAnnouncement>
  roomGames: Record<GameScopeKey, RoomGameAnnouncement>
  focusedScopeKey: GameScopeKey | null
  minimized: boolean
  setFocusedScopeKey: (scopeKey: GameScopeKey | null) => void
  setMinimized: (minimized: boolean) => void
  startChessGame: (
    peerPubkey: string,
    peerDisplayName: string,
    options: ChessSetupOptions,
  ) => Promise<boolean>
  startGoGame: (
    peerPubkey: string,
    peerDisplayName: string,
    options: GoSetupOptions,
  ) => Promise<boolean>
  acceptGameInvite: (gameId: string) => Promise<boolean>
  declineGameInvite: (gameId: string) => Promise<void>
  makeChessMove: (scopeKey: GameScopeKey, move: ChessWireMove) => Promise<boolean>
  makeGoMove: (scopeKey: GameScopeKey, move: GoWireMove) => Promise<boolean>
  toggleGoDeadStone: (scopeKey: GameScopeKey, row: number, col: number) => Promise<void>
  acceptGoScore: (scopeKey: GameScopeKey) => Promise<void>
  resumeGoGame: (scopeKey: GameScopeKey) => Promise<void>
  offerDraw: (scopeKey: GameScopeKey) => Promise<void>
  respondDrawOffer: (scopeKey: GameScopeKey, accept: boolean) => Promise<void>
  resignGame: (scopeKey: GameScopeKey) => Promise<void>
  endGame: (scopeKey: GameScopeKey) => Promise<void>
  createPokerTable: (
    scope: RoomGameScope,
    targetId: string,
    options: PokerSetupOptions,
  ) => Promise<boolean>
  watchPokerTable: (scope: RoomGameScope, targetId: string, tableId: string) => Promise<boolean>
  joinPokerTable: (
    scope: RoomGameScope,
    targetId: string,
    tableId: string,
  ) => Promise<boolean>
  leavePokerTable: (scopeKey: GameScopeKey) => Promise<void>
  startPokerHand: (scopeKey: GameScopeKey) => Promise<boolean>
  sendPokerAction: (scopeKey: GameScopeKey, action: PokerWireAction) => Promise<boolean>
  voteOutPokerPlayer: (scopeKey: GameScopeKey, targetPubkey: string) => Promise<boolean>
  createMafiaGame: (
    scope: RoomGameScope,
    targetId: string,
    options: MafiaSetupOptions,
  ) => Promise<boolean>
  watchMafiaGame: (scope: RoomGameScope, targetId: string, gameId: string) => Promise<boolean>
  joinMafiaGame: (scope: RoomGameScope, targetId: string, gameId: string) => Promise<boolean>
  leaveMafiaGame: (scopeKey: GameScopeKey) => Promise<void>
  startMafiaGame: (scopeKey: GameScopeKey) => Promise<boolean>
  submitMafiaNightAction: (scopeKey: GameScopeKey, targetPubkey: string) => Promise<boolean>
  submitMafiaDayVote: (scopeKey: GameScopeKey, targetPubkey: string) => Promise<boolean>
  advanceMafiaPhase: (scopeKey: GameScopeKey) => Promise<boolean>
  restartMafiaGame: (scopeKey: GameScopeKey) => Promise<boolean>
  createQuickdrawGame: (
    scope: RoomGameScope,
    targetId: string,
    options: QuickdrawSetupOptions,
  ) => Promise<boolean>
  watchQuickdrawGame: (scope: RoomGameScope, targetId: string, gameId: string) => Promise<boolean>
  joinQuickdrawGame: (scope: RoomGameScope, targetId: string, gameId: string) => Promise<boolean>
  leaveQuickdrawGame: (scopeKey: GameScopeKey) => Promise<void>
  startQuickdrawGame: (scopeKey: GameScopeKey) => Promise<boolean>
  chooseQuickdrawWord: (scopeKey: GameScopeKey, choiceIndex: number) => Promise<boolean>
  sendQuickdrawStroke: (scopeKey: GameScopeKey, stroke: QuickdrawStroke) => Promise<boolean>
  sendQuickdrawCanvasOp: (scopeKey: GameScopeKey, op: 'undo' | 'clear') => Promise<boolean>
  submitQuickdrawGuess: (scopeKey: GameScopeKey, guess: string) => Promise<boolean>
  restartQuickdrawGame: (scopeKey: GameScopeKey) => Promise<boolean>
  getRoomGame: (scope: RoomGameScope, targetId: string) => RoomGameAnnouncement | null
}
