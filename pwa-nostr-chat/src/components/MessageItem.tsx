import React, {
  Suspense,
  lazy,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from 'react'
import { createPortal } from 'react-dom'
import {
  AlertCircle,
  AtSign,
  Ban,
  Captions,
  Check,
  CheckCheck,
  Copy,
  CornerUpLeft,
  ExternalLink,
  Hash,
  Image as ImageIcon,
  Info,
  Languages,
  Link2,
  Loader2,
  LogOut,
  Maximize2,
  MessageCircle,
  Pencil,
  Phone,
  Plus,
  RefreshCw,
  Shield,
  ShieldCheck,
  ShieldOff,
  Smile,
  Trash2,
  User,
  UserMinus,
  UserPlus,
  Video,
  VolumeX,
  Waves,
  Zap,
} from 'lucide-react'
import type { GeoMessage, ImageAttachment, VoiceMemoAttachment } from '../types/protocol'
import type { TorrentEngine } from '../types/torrent'
import type { ContentFilterEngine } from '../types/contentFilter'
import type {
  MemoTranscriptState,
  TranscriptionModelStatus,
} from '../types/transcription'
import type { CashuTokenPreview, ZapReceiptSummary, ZapTarget } from '../types/wallet'
import { clientAvatarRingClass, isEmoteContent } from '../lib/bitchatProtocol'
import { decodeCashuTokenPreview, extractCashuTokensFromText } from '../lib/cashuWallet'
import { chatRetries } from '../lib/chatDelivery'
import { usePinnedReactions } from '../lib/reactionEmojis'
import { parseAgoraShareUrl } from '../lib/shareLinks'
import { formatTorrentFallbackText } from '../lib/torrentProtocol'
import { copyImageToClipboard, isCopyableImageElement } from '../utils/clipboardImage'
import { pubkeyToColor, formatHandle } from '../utils/identicon'
import { RichMessageContent } from '../utils/markdown'
import { AvatarImg } from './AvatarImg'
import { useOptionalContentFilter } from './ContentFilterContext'
import { useContextMenu, type ContextMenuItem, type ContextMenuReaction } from './ContextMenu'
import { ReactionPickerPopover } from './ReactionPickerPopover'
import { requestUntrustedLinkOpen, tryOpenInternalAgoraLink } from './UntrustedLinkModal'
import { VoiceMemoPlayer } from './VoiceMemoPlayer'
import { ImageAttachmentCard, type LightboxImagePayload } from './ImageAttachmentCard'

const MessageFailureDetails = lazy(() => import('./MessageFailureDetails'))
import { TorrentAttachmentCard } from './TorrentAttachmentCard'
import { PostEmbedCard } from './PostEmbedCard'
import { extractPostEmbedLinks } from '../lib/postEmbed'
import { parseInlineChatVoice } from '../lib/inlineChatVoice'
import { parseInlineChatImage } from '../lib/inlineChatImage'

function sanitizeHttpsEmojiUrl(raw: string | undefined): string | null {
  if (typeof raw !== 'string') return null
  const trimmed = raw.trim()
  if (!trimmed || trimmed.length > 2048 || !/^https:\/\//i.test(trimmed)) return null
  try {
    const parsed = new URL(trimmed)
    if (parsed.protocol !== 'https:' || parsed.username || parsed.password || parsed.port) {
      return null
    }
    return parsed.toString()
  } catch {
    return null
  }
}

interface CustomReactionEmojiProps {
  emoji: string
  customEmojiUrl?: string
  pubkeys: readonly string[]
  reactedByMe: boolean
}

const CustomReactionEmoji: React.FC<CustomReactionEmojiProps> = React.memo(
  ({ emoji, customEmojiUrl, pubkeys, reactedByMe }) => {
    const ctx = useOptionalContentFilter()
    const safeUrl = useMemo(() => sanitizeHttpsEmojiUrl(customEmojiUrl), [customEmojiUrl])
    const [failedUrl, setFailedUrl] = useState<string | null>(null)

    const normalizedPubkeys = useMemo(
      () => pubkeys.map((pk) => pk.trim().toLowerCase()).filter(Boolean),
      [pubkeys]
    )
    const primaryReactor =
      normalizedPubkeys.find((pk) => !(ctx?.isPeerBlocked && ctx.isPeerBlocked(pk))) ??
      normalizedPubkeys[0] ??
      ''
    const allReactorsBlocked = Boolean(
      ctx?.isPeerBlocked &&
        !reactedByMe &&
        normalizedPubkeys.length > 0 &&
        normalizedPubkeys.every((pk) => !ctx.ownPubkeys.has(pk) && ctx.isPeerBlocked!(pk))
    )
    const endorsedBySelfOrTrusted = Boolean(
      ctx &&
        (reactedByMe ||
          normalizedPubkeys.some((pk) => {
            if (ctx.ownPubkeys.has(pk)) return true
            if (ctx.isPeerBlocked && ctx.isPeerBlocked(pk)) return false
            return !ctx.contentFilter.shouldScreenMedia(pk, false)
          }))
    )
    const needsScreening = Boolean(
      ctx && safeUrl && !allReactorsBlocked && !endorsedBySelfOrTrusted
    )
    const cacheKey = safeUrl ? `emoji:${safeUrl}` : null

    const verdict =
      needsScreening && cacheKey && ctx
        ? (ctx.contentFilter.verdicts[cacheKey] ?? ctx.contentFilter.getVerdict(cacheKey))
        : null
    const safeObjUrl =
      needsScreening && cacheKey && ctx
        ? ctx.contentFilter.getSafeImageObjectUrl(cacheKey)
        : null

    useEffect(() => {
      if (!ctx || !needsScreening || !safeUrl || !cacheKey) return
      const currentVerdict =
        ctx.contentFilter.verdicts[cacheKey] ?? ctx.contentFilter.getVerdict(cacheKey)
      const currentSafeUrl = ctx.contentFilter.getSafeImageObjectUrl(cacheKey)
      const shouldStart =
        !currentVerdict ||
        currentVerdict.status === 'idle' ||
        (currentVerdict.status === 'safe' && !currentSafeUrl)
      if (!shouldStart) return

      void ctx.contentFilter.screenExternalImageUrl(
        cacheKey,
        safeUrl,
        primaryReactor || 'anon',
        { pinSafeUrl: false }
      )
    }, [ctx, needsScreening, safeUrl, cacheKey, primaryReactor, verdict?.status, safeObjUrl])

    if (!safeUrl) {
      return <span>{emoji}</span>
    }

    if (allReactorsBlocked) {
      return <span className="ag-reaction-shortcode">{emoji}</span>
    }

    if (needsScreening) {
      const canShowScreened = Boolean(
        verdict?.status === 'safe' &&
          verdict.safe &&
          !verdict.flagged &&
          safeObjUrl &&
          failedUrl !== safeObjUrl
      )
      if (!canShowScreened || !safeObjUrl) {
        return <span className="ag-reaction-shortcode">{emoji}</span>
      }
      return (
        <img
          src={safeObjUrl}
          alt={emoji}
          title={emoji}
          className="ag-reaction-custom-emoji"
          loading="lazy"
          decoding="async"
          referrerPolicy="no-referrer"
          onError={() => setFailedUrl(safeObjUrl)}
        />
      )
    }

    if (failedUrl === safeUrl) {
      return <span className="ag-reaction-shortcode">{emoji}</span>
    }

    return (
      <img
        src={safeUrl}
        alt={emoji}
        title={emoji}
        className="ag-reaction-custom-emoji"
        loading="lazy"
        decoding="async"
        referrerPolicy="no-referrer"
        onError={() => setFailedUrl(safeUrl)}
      />
    )
  }
)

CustomReactionEmoji.displayName = 'CustomReactionEmoji'

function formatMintHost(url: string): string {
  try {
    return new URL(url).host.replace(/^www\./i, '')
  } catch {
    return url.slice(0, 28)
  }
}

function stripCashuTokens(text: string, tokens: readonly string[]): string {
  if (tokens.length === 0) return text
  let out = text
  for (const tok of tokens) {
    out = out.split(`cashu:${tok}`).join('').split(tok).join('')
  }
  return out.replace(/\n{3,}/g, '\n\n').trim()
}

function extractMediaCaption(
  content: string,
  voiceUrl?: string,
  imageUrl?: string
): string {
  let text = content.trim()
  if (!text) return ''
  for (const rawUrl of [voiceUrl, imageUrl]) {
    const target = rawUrl?.trim()
    if (!target) continue
    if (text === target) return ''
    text = text.split(target).join('')
  }
  return text.replace(/\n{3,}/g, '\n\n').trim()
}

const messageClock = new Intl.DateTimeFormat(undefined, { hour: 'numeric', minute: '2-digit' })

function formatClock(unixSec: number): string {
  try {
    return messageClock.format(unixSec * 1000)
  } catch {
    return ''
  }
}

function formatFullTimestamp(unixSec: number): string {
  try {
    return new Date(unixSec * 1000).toLocaleString()
  } catch {
    return ''
  }
}

function formatReplyAuthorLabel(nickname?: string, pubkey?: string): string {
  const clean = nickname?.trim().replace(/^@+/, '')
  const suffix = pubkey && pubkey.length >= 4 ? pubkey.slice(-4).toLowerCase() : ''
  if (clean) {
    if (suffix && !/#[0-9a-f]{4}$/i.test(clean)) {
      return `${clean}#${suffix}`
    }
    return clean
  }
  if (suffix) return `#${suffix}`
  return 'Reply'
}

interface InlineMessageEditorProps {
  initialContent: string
  onCommit: (nextContent: string) => Promise<boolean> | boolean | void
  onCancel: () => void
  onStepEdit?: (direction: 'prev' | 'next') => void
}

const InlineMessageEditor: React.FC<InlineMessageEditorProps> = ({
  initialContent,
  onCommit,
  onCancel,
  onStepEdit,
}) => {
  const [editDraft, setEditDraft] = useState(initialContent)
  const [savingEdit, setSavingEdit] = useState(false)
  const editInputRef = useRef<HTMLTextAreaElement | null>(null)

  useLayoutEffect(() => {
    const el = editInputRef.current
    if (!el) return
    el.focus({ preventScroll: true })
    el.setSelectionRange(el.value.length, el.value.length)
    const rafId = window.requestAnimationFrame(() => {
      const current = editInputRef.current
      if (!current || document.activeElement === current) return
      current.focus({ preventScroll: true })
      current.setSelectionRange(current.value.length, current.value.length)
    })
    return () => window.cancelAnimationFrame(rafId)
  }, [])

  const handleCommit = useCallback(async () => {
    if (savingEdit) return
    const trimmed = editDraft.trim()
    if (!trimmed) return
    if (trimmed === initialContent.trim()) {
      onCancel()
      return
    }
    setSavingEdit(true)
    try {
      const res = await onCommit(trimmed)
      if (res !== false) {
        onCancel()
        return
      }
      setSavingEdit(false)
    } catch {
      setSavingEdit(false)
    }
  }, [editDraft, initialContent, onCancel, onCommit, savingEdit])

  return (
    <div
      className="ag-msg-edit-box"
      onClick={(e) => e.stopPropagation()}
      data-no-swipe="true"
    >
      <textarea
        ref={editInputRef}
        className="ag-msg-edit-input"
        rows={2}
        value={editDraft}
        disabled={savingEdit}
        aria-label="Edit message text"
        onChange={(e) => setEditDraft(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === 'Escape') {
            e.preventDefault()
            e.stopPropagation()
            onCancel()
            return
          }
          if (e.key === 'Enter' && !e.shiftKey) {
            e.preventDefault()
            void handleCommit()
            return
          }
          if (
            !savingEdit &&
            onStepEdit &&
            !e.altKey &&
            !e.ctrlKey &&
            !e.metaKey &&
            !e.shiftKey &&
            (e.key === 'ArrowUp' || e.key === 'ArrowDown')
          ) {
            const selStart = e.currentTarget.selectionStart ?? 0
            const selEnd = e.currentTarget.selectionEnd ?? 0
            const unmodified = editDraft === initialContent
            const singleLine = !editDraft.includes('\n')
            if (e.key === 'ArrowUp') {
              const atFirstLine =
                selStart === selEnd && !editDraft.slice(0, selStart).includes('\n')
              if (unmodified || singleLine || atFirstLine) {
                e.preventDefault()
                onStepEdit('prev')
              }
            } else {
              const atLastLine =
                selStart === selEnd && !editDraft.slice(selEnd).includes('\n')
              if (unmodified || singleLine || atLastLine) {
                e.preventDefault()
                onStepEdit('next')
              }
            }
          }
        }}
      />
      <div className="ag-msg-edit-actions">
        <span className="ag-msg-edit-hint">
          {onStepEdit ? 'Enter to save · Esc to cancel · ↑/↓ switch' : 'Enter to save · Esc to cancel'}
        </span>
        <div className="ag-msg-edit-btns">
          <button
            type="button"
            className="ag-btn ag-btn-ghost ag-btn-xs"
            disabled={savingEdit}
            onClick={onCancel}
          >
            Cancel
          </button>
          <button
            type="button"
            className="ag-btn ag-btn-primary ag-btn-xs"
            disabled={savingEdit || !editDraft.trim()}
            onClick={() => void handleCommit()}
          >
            {savingEdit ? <Loader2 size={11} className="ag-spin" /> : 'Save'}
          </button>
        </div>
      </div>
    </div>
  )
}

export interface MessageV2MemberModeration {
  roles: Array<{ id: string; name: string; color: string; rank: number }>
  currentRoleId?: string
  isMuted?: boolean
  canManageRoles: boolean
  canMute: boolean
  canKickBan: boolean
  onAssignRole: (roleId: string) => void
  onToggleMute: () => void
  onKick: () => void
  onBan: () => void
}

export interface MessageItemProps {
  message: GeoMessage
  grouped: boolean
  continuesGroup?: boolean
  isLive: boolean
  isMentioned: boolean
  isSearchActive: boolean
  actionsRevealed: boolean
  deferActions?: boolean
  highlightQuery?: string
  knownHandles?: readonly string[]
  showBridgeBadges: boolean
  localRadio?: boolean
  allowUntrustedLinks?: boolean
  isDmMode?: boolean
  isEncryptedContext?: boolean
  isSenderTrusted: boolean
  isSenderExplicitlyTrusted: boolean
  canLoadVoiceMemo?: boolean
  fetchVoiceMemoBlob: (memo: VoiceMemoAttachment, senderPubkey: string) => Promise<string>
  fetchImageAttachmentBlob: (image: ImageAttachment, senderPubkey: string) => Promise<string>
  autoTranscribe?: boolean
  memoTranscript?: MemoTranscriptState
  transcriptionModelStatus?: TranscriptionModelStatus
  transcriptionDownloadProgress?: number
  activeTranscriptionModelLabel?: string
  onTranscribeMemo?: (
    memoKey: string,
    memo: VoiceMemoAttachment,
    senderPubkey: string
  ) => Promise<void> | void
  onOpenLightbox: (payload: LightboxImagePayload) => void
  onToggleActions: (messageId: string | null) => void
  onTrustSender: (pubkey: string, nickname: string) => void
  onUntrustSender?: (pubkey: string) => void
  onBlockSender: (pubkey: string, displayHandle: string) => void
  onStartDm?: (pubkey: string, nickname?: string) => void
  onStartCall?: (pubkey: string, mediaType: 'audio' | 'video', nickname?: string) => void
  onMentionAuthor?: (handle: string) => void
  onReply?: (message: GeoMessage) => void
  onReact?: (message: GeoMessage, emoji: string) => void
  resolveReactorName?: (pubkey: string) => string
  onDelete?: (message: GeoMessage) => void
  canEdit?: boolean
  isEditing?: boolean
  onStartEdit?: (messageId: string) => void
  onEndEdit?: () => void
  onStepEdit?: (messageId: string, direction: 'prev' | 'next') => void
  onEditMessage?: (message: GeoMessage, nextContent: string) => Promise<boolean> | boolean | void
  roleBadge?: { id: string; name: string; color: string }
  v2MemberModeration?: MessageV2MemberModeration
  editedAt?: number
  editedByModerator?: boolean
  onRetrySend?: () => void
  onDiscardFailed?: () => void
  onInspectAuthor?: (pubkey: string, nickname: string) => void
  onTuneGeohash?: (geohash: string) => void
  onClickMention?: (mention: string) => void
  onJumpToMessage?: (messageId: string) => void
  onCopyText?: (text: string) => void
  onNotify?: (title: string) => void
  // On-device Image Content Filter
  contentFilter?: ContentFilterEngine
  // P2P E2EE Torrent Filesharing Engine
  torrents?: TorrentEngine
  // Verified kind: 0 profile picture URL (falls back to identicon)
  senderAvatarUrl?: string
  // Cashu Ecash, NIP-57 Lightning Zaps & NIP-61 Nutzaps
  senderLightningAddress?: string | null
  canZapSender?: boolean
  zapTotalSats?: number
  zapReceipts?: readonly ZapReceiptSummary[]
  onOpenZap?: (target: ZapTarget) => void
  onClaimCashuToken?: (token: string) => void
  // Single-Column Translator Mode overrides
  displayContentOverride?: string
  originalContentInlay?: string
  translationStatus?: 'idle' | 'pending' | 'loading' | 'done' | 'error'
  translationLoadingLabel?: string
  translationError?: string
  translationBadge?: string
  onRetryTranslation?: () => void
  compactTranslatorRow?: boolean
  underlyingCollapsed?: boolean
  isOriginalColumn?: boolean
}

export const MessageItem: React.FC<MessageItemProps> = React.memo(
  ({
    message,
    grouped,
    continuesGroup = false,
    isLive,
    isMentioned,
    isSearchActive,
    actionsRevealed,
    deferActions = false,
    highlightQuery,
    knownHandles,
    showBridgeBadges,
    localRadio = false,
    allowUntrustedLinks = false,
    isDmMode = false,
    isEncryptedContext = false,
    isSenderTrusted,
    isSenderExplicitlyTrusted,
    canLoadVoiceMemo,
    fetchVoiceMemoBlob,
    fetchImageAttachmentBlob,
    autoTranscribe,
    memoTranscript,
    transcriptionModelStatus,
    transcriptionDownloadProgress,
    activeTranscriptionModelLabel,
    onTranscribeMemo,
    onOpenLightbox,
    onToggleActions,
    onTrustSender,
    onUntrustSender,
    onBlockSender,
    onStartDm,
    onStartCall,
    onMentionAuthor,
    onReply,
    onReact,
    resolveReactorName,
    onDelete,
    canEdit = false,
    isEditing,
    onStartEdit,
    onEndEdit,
    onStepEdit,
    onEditMessage,
    v2MemberModeration,
    editedAt,
    onRetrySend,
    onDiscardFailed,
    onInspectAuthor,
    onTuneGeohash,
    onClickMention,
    onJumpToMessage,
    onCopyText,
    onNotify,
    contentFilter,
    torrents,
    senderAvatarUrl,
    senderLightningAddress = null,
    canZapSender: canZapSenderProp,
    zapTotalSats = 0,
    zapReceipts,
    onOpenZap,
    onClaimCashuToken,
    displayContentOverride,
    originalContentInlay,
    translationStatus,
    translationLoadingLabel,
    translationError,
    translationBadge,
    onRetryTranslation,
    compactTranslatorRow = false,
    underlyingCollapsed = false,
    isOriginalColumn = false,
  }) => {
    const pinnedReactions = usePinnedReactions()
    const [pickerOpen, setPickerOpen] = useState(false)
    const [quickPickerLayout, setQuickPickerLayout] = useState<{
      left: number
      top: number
      maxWidth: number
      placement: 'above' | 'below'
      ready: boolean
    }>({
      left: 0,
      top: 0,
      maxWidth: 234,
      placement: 'below',
      ready: false,
    })
    const [expandedPickerAnchor, setExpandedPickerAnchor] = useState<DOMRect | null>(null)
    const [copied, setCopied] = useState(false)
    const [confirmDeleteMsgId, setConfirmDeleteMsgId] = useState<string | null>(null)
    const confirmDeleteTimerRef = useRef<number | null>(null)
    const confirmDelete = confirmDeleteMsgId === message.id
    const [localEditing, setLocalEditing] = useState(false)
    const editing = isEditing !== undefined ? isEditing : localEditing
    const [failureDetailsMsgId, setFailureDetailsMsgId] = useState<string | null>(null)
    const quickPickerWrapRef = useRef<HTMLDivElement | null>(null)
    const reactBtnRef = useRef<HTMLButtonElement | null>(null)
    const quickPopoverRef = useRef<HTMLDivElement | null>(null)
    const messageBodyRef = useRef<HTMLDivElement | null>(null)
    const [hoveredReaction, setHoveredReaction] = useState<{
      emoji: string
      left: number
      top: number
      placement: 'above' | 'below'
    } | null>(null)
    const [hoveredZap, setHoveredZap] = useState<{
      left: number
      top: number
      placement: 'above' | 'below'
    } | null>(null)
    const { openContextMenu } = useContextMenu()

    const [toolbarFocused, setToolbarFocused] = useState(false)
    const canRevealTime = isDmMode ? continuesGroup : grouped
    const timeRevealed = canRevealTime && actionsRevealed
    const toggleActions = () => {
      setToolbarFocused(false)
      onToggleActions(actionsRevealed ? null : message.id)
    }
    useEffect(() => {
      if (!timeRevealed || toolbarFocused || pickerOpen || expandedPickerAnchor || confirmDelete) return
      const timer = window.setTimeout(() => onToggleActions(null), 3000)
      return () => window.clearTimeout(timer)
    }, [timeRevealed, toolbarFocused, pickerOpen, expandedPickerAnchor, confirmDelete, onToggleActions])

    const warnUntrustedLinks = !message.isOwn && !isSenderTrusted && !allowUntrustedLinks
    const linkPreviewMode = (message.isOwn || isSenderExplicitlyTrusted) && displayContentOverride === undefined
      ? (isEncryptedContext ? 'manual' : 'automatic') : undefined

    const myActiveEmojis = useMemo(
      () => message.reactions.filter((r) => r.reactedByMe).map((r) => r.emoji),
      [message.reactions]
    )

    useEffect(() => {
      return () => {
        if (confirmDeleteTimerRef.current !== null) {
          window.clearTimeout(confirmDeleteTimerRef.current)
          confirmDeleteTimerRef.current = null
        }
      }
    }, [])

    useEffect(() => {
      if (!pickerOpen) return
      const onPointerDown = (e: PointerEvent) => {
        if (e.target instanceof Node) {
          if (quickPickerWrapRef.current?.contains(e.target)) return
          if (quickPopoverRef.current?.contains(e.target)) return
        }
        setPickerOpen(false)
      }
      const onKeyDown = (e: KeyboardEvent) => {
        if (e.key === 'Escape') {
          setPickerOpen(false)
        }
      }
      document.addEventListener('pointerdown', onPointerDown, true)
      window.addEventListener('keydown', onKeyDown)
      return () => {
        document.removeEventListener('pointerdown', onPointerDown, true)
        window.removeEventListener('keydown', onKeyDown)
      }
    }, [pickerOpen])

    // Measure & position the portaled quick reaction box inside the current visible chat view.
    // Opens downwards by default; flips upwards ONLY when it would otherwise extend past viewBottom.
    useLayoutEffect(() => {
      if (!pickerOpen || typeof window === 'undefined') return

      const streamEl = reactBtnRef.current?.closest('.ag-stream-scroll') ?? null

      const updateQuickPopoverPosition = () => {
        const btn = reactBtnRef.current
        const pop = quickPopoverRef.current
        if (!btn || !pop) return

        const trigger = btn.getBoundingClientRect()
        const vv = window.visualViewport
        const vpLeft = vv ? Math.max(0, vv.offsetLeft) : 0
        const vpTop = vv ? Math.max(0, vv.offsetTop) : 0
        const vpRight = vpLeft + (vv ? vv.width : window.innerWidth)
        const vpBottom = vpTop + (vv ? vv.height : window.innerHeight)

        const streamRect = streamEl?.getBoundingClientRect() ?? null
        const visTopEdge = Math.max(vpTop, streamRect?.top ?? vpTop)
        const visBottomEdge = Math.min(vpBottom, streamRect?.bottom ?? vpBottom)

        // Close if trigger scrolls completely out of the visible stream view
        if (streamRect && (trigger.bottom <= visTopEdge || trigger.top >= visBottomEdge)) {
          setPickerOpen(false)
          return
        }

        const viewLeft = Math.max(vpLeft, streamRect?.left ?? vpLeft) + 6
        const viewRight = Math.min(vpRight, streamRect?.right ?? vpRight) - 6
        const viewTop = visTopEdge + 6
        const viewBottom = visBottomEdge - 6

        const maxWidth = Math.max(36, Math.min(234, Math.floor(viewRight - viewLeft)))
        // Apply maxWidth before measuring so wrapped 1-row/2-row height is exact in a single pass
        pop.style.maxWidth = `${maxWidth}px`
        const popoverRect = pop.getBoundingClientRect()
        const actualWidth = Math.min(pop.offsetWidth || popoverRect.width, maxWidth)
        const actualHeight = pop.offsetHeight || popoverRect.height

        const belowTop = trigger.bottom + 6
        const wouldOverflowBelow = belowTop + actualHeight > viewBottom
        const aboveTop = trigger.top - 6 - actualHeight
        const fitsAbove = aboveTop >= viewTop
        const spaceAbove = trigger.top - viewTop
        const spaceBelow = viewBottom - trigger.bottom
        const maxAllowedTop = Math.max(viewTop, viewBottom - actualHeight)

        let placement: 'above' | 'below'
        let top: number
        if (!wouldOverflowBelow) {
          placement = 'below'
          top = Math.max(viewTop, belowTop)
        } else if (fitsAbove || spaceAbove > spaceBelow) {
          placement = 'above'
          top = Math.max(viewTop, Math.min(aboveTop, maxAllowedTop))
        } else {
          placement = 'below'
          top = Math.max(viewTop, Math.min(belowTop, maxAllowedTop))
        }

        const maxAllowedLeft = Math.max(viewLeft, viewRight - actualWidth)
        const left = Math.max(viewLeft, Math.min(trigger.left, maxAllowedLeft))
        const nextLeft = Math.round(left)
        const nextTop = Math.round(top)

        setQuickPickerLayout((prev) => {
          if (
            prev.ready &&
            prev.left === nextLeft &&
            prev.top === nextTop &&
            prev.maxWidth === maxWidth &&
            prev.placement === placement
          ) {
            return prev
          }
          return {
            left: nextLeft,
            top: nextTop,
            maxWidth,
            placement,
            ready: true,
          }
        })
      }

      updateQuickPopoverPosition()

      const vv = window.visualViewport
      streamEl?.addEventListener('scroll', updateQuickPopoverPosition, { passive: true })
      window.addEventListener('resize', updateQuickPopoverPosition)
      vv?.addEventListener('resize', updateQuickPopoverPosition)
      vv?.addEventListener('scroll', updateQuickPopoverPosition)

      return () => {
        streamEl?.removeEventListener('scroll', updateQuickPopoverPosition)
        window.removeEventListener('resize', updateQuickPopoverPosition)
        vv?.removeEventListener('resize', updateQuickPopoverPosition)
        vv?.removeEventListener('scroll', updateQuickPopoverPosition)
      }
    }, [pickerOpen, pinnedReactions.length])

    const hideReactionTooltip = useCallback(() => {
      setHoveredReaction(null)
    }, [])

    const hideZapTooltip = useCallback(() => {
      setHoveredZap(null)
    }, [])

    const showReactionTooltip = useCallback((emoji: string, el: HTMLElement) => {
      const rect = el.getBoundingClientRect()
      const vw = window.innerWidth || 390
      const vh = window.innerHeight || 800
      const placement: 'above' | 'below' = rect.top < 110 ? 'below' : 'above'
      const halfMax = 110
      const rawCenter = rect.left + rect.width / 2
      const left =
        vw <= halfMax * 2 + 20
          ? vw / 2
          : Math.max(10 + halfMax, Math.min(vw - 10 - halfMax, rawCenter))
      const top =
        placement === 'above'
          ? Math.max(10, rect.top - 8)
          : Math.min(vh - 10, rect.bottom + 8)
      setHoveredZap(null)
      setHoveredReaction({ emoji, left, top, placement })
    }, [])

    const showZapTooltip = useCallback((el: HTMLElement) => {
      const rect = el.getBoundingClientRect()
      const vw = window.innerWidth || 390
      const vh = window.innerHeight || 800
      const placement: 'above' | 'below' = rect.top < 140 ? 'below' : 'above'
      const halfMax = 120
      const rawCenter = rect.left + rect.width / 2
      const left =
        vw <= halfMax * 2 + 20
          ? vw / 2
          : Math.max(10 + halfMax, Math.min(vw - 10 - halfMax, rawCenter))
      const top =
        placement === 'above'
          ? Math.max(10, rect.top - 8)
          : Math.min(vh - 10, rect.bottom + 8)
      setHoveredReaction(null)
      setHoveredZap({ left, top, placement })
    }, [])

    const handleStartEdit = useCallback(() => {
      if (!canEdit || !onEditMessage) return
      if (onStartEdit) {
        onStartEdit(message.id)
      } else {
        setLocalEditing(true)
      }
      onToggleActions(null)
    }, [canEdit, onEditMessage, onStartEdit, message.id, onToggleActions])

    const handleCancelEdit = useCallback(() => {
      if (onEndEdit) {
        onEndEdit()
      } else {
        setLocalEditing(false)
      }
    }, [onEndEdit])

    const handleCommitEdit = useCallback(
      (nextContent: string) => {
        if (!onEditMessage) return false
        return onEditMessage(message, nextContent)
      },
      [message, onEditMessage]
    )

    const handleStepEdit = useMemo(
      () => (onStepEdit ? (direction: 'prev' | 'next') => onStepEdit(message.id, direction) : undefined),
      [message.id, onStepEdit]
    )

    useEffect(() => {
      if (!hoveredReaction && !hoveredZap) return
      const onScroll = () => {
        setHoveredReaction(null)
        setHoveredZap(null)
      }
      window.addEventListener('scroll', onScroll, { capture: true, passive: true })
      return () => window.removeEventListener('scroll', onScroll, { capture: true })
    }, [hoveredReaction, hoveredZap])

    const zapTooltipContent = useMemo(() => {
      if (!hoveredZap || zapTotalSats <= 0) return null
      const totalsByKey = new Map<
        string,
        { label: string; isSelf: boolean; totalSats: number }
      >()

      for (const receipt of zapReceipts ?? []) {
        const sats = Math.max(0, Math.round(receipt.amountSats || 0))
        if (sats <= 0) continue
        const rawPk = receipt.senderPubkey?.trim().toLowerCase() || ''
        if (!rawPk) {
          const prev = totalsByKey.get('__anon__')
          if (prev) {
            prev.totalSats += sats
          } else {
            totalsByKey.set('__anon__', { label: 'Anonymous', isSelf: false, totalSats: sats })
          }
          continue
        }
        const existing = totalsByKey.get(rawPk)
        if (existing) {
          existing.totalSats += sats
        } else {
          const resolved = resolveReactorName ? resolveReactorName(rawPk) : `anon${rawPk.slice(-4)}`
          const isSelf = resolved === 'You'
          const label = isSelf ? 'You' : resolved.startsWith('@') ? resolved : `@${resolved}`
          totalsByKey.set(rawPk, { label, isSelf, totalSats: sats })
        }
      }

      const sorted = Array.from(totalsByKey.values()).sort((a, b) => {
        if (b.totalSats !== a.totalSats) return b.totalSats - a.totalSats
        if (a.isSelf !== b.isSelf) return a.isSelf ? -1 : 1
        return a.label.localeCompare(b.label)
      })

      const visibleEntries = sorted.slice(0, 5)
      const extraCount = Math.max(0, sorted.length - visibleEntries.length)
      return { visibleEntries, extraCount, totalSats: zapTotalSats }
    }, [hoveredZap, zapTotalSats, zapReceipts, resolveReactorName])

    const activeHoveredReaction = useMemo(() => {
      if (!hoveredReaction) return null
      return message.reactions.find((r) => r.emoji === hoveredReaction.emoji) ?? null
    }, [hoveredReaction, message.reactions])

    const reactionTooltipContent = useMemo(() => {
      if (!activeHoveredReaction) return null
      const seen = new Set<string>()
      const resolvedNames: string[] = []
      let hasYou = false

      for (const rawPk of activeHoveredReaction.pubkeys ?? []) {
        const pk = rawPk.trim().toLowerCase()
        if (!pk || seen.has(pk)) continue
        seen.add(pk)
        const name = resolveReactorName ? resolveReactorName(pk) : `anon${pk.slice(-4)}`
        if (name === 'You') {
          hasYou = true
        } else {
          resolvedNames.push(name)
        }
      }

      if (activeHoveredReaction.reactedByMe || hasYou) {
        resolvedNames.unshift('You')
      }

      const totalCount = Math.max(activeHoveredReaction.count, resolvedNames.length)
      const visibleNames = resolvedNames.slice(0, 5)
      const extraCount = Math.max(0, totalCount - visibleNames.length)

      return {
        emoji: activeHoveredReaction.emoji,
        customEmojiUrl: activeHoveredReaction.customEmojiUrl,
        pubkeys: activeHoveredReaction.pubkeys ?? [],
        reactedByMe: activeHoveredReaction.reactedByMe,
        visibleNames,
        extraCount,
        totalCount,
      }
    }, [activeHoveredReaction, resolveReactorName])

    const rawVisibleContent = useMemo(() => {
      if (message.isSystem) return message.content
      const inline = message.imageAttachment?.inlineMarker
        ? parseInlineChatImage(message.content, message.tags)
        : undefined
      const caption = inline?.caption ?? message.content
      const inlineVoice = message.voiceMemo?.inlineVoiceMarker
        ? parseInlineChatVoice(caption, message.tags)
        : undefined
      let out =
        message.voiceMemo || message.imageAttachment
          ? extractMediaCaption(
              inlineVoice?.caption ?? caption,
              inlineVoice ? undefined : message.voiceMemo?.url,
              inline ? undefined : message.imageAttachment?.url
            )
          : message.content
      if (message.torrentAttachment) {
        const fallback = formatTorrentFallbackText(message.torrentAttachment)
        const trimmedOut = out.trim()
        if (trimmedOut === fallback) {
          out = ''
        } else if (trimmedOut.includes(fallback)) {
          out = trimmedOut.split(fallback).join('').replace(/\n{3,}/g, '\n\n').trim()
        }
      }
      return out
    }, [
      message.isSystem,
      message.voiceMemo,
      message.imageAttachment,
      message.torrentAttachment,
      message.content,
      message.tags,
    ])

    // Extract Cashu Ecash tokens (fast check -> empty array for 99.9% of messages)
    const cashuTokens: CashuTokenPreview[] = useMemo(() => {
      if (message.isSystem || !rawVisibleContent) return []
      if (!rawVisibleContent.includes('cashuA') && !rawVisibleContent.includes('cashuB')) {
        return []
      }
      const found = extractCashuTokensFromText(rawVisibleContent)
      const previews: CashuTokenPreview[] = []
      for (const tok of found) {
        const preview = decodeCashuTokenPreview(tok)
        if (preview) previews.push(preview)
      }
      return previews
    }, [message.isSystem, rawVisibleContent])

    // Strict trust gate: extract client-side post card links ONLY for own messages & trusted peers
    const postEmbedLinks = useMemo(
      () =>
        (message.isOwn || isSenderTrusted) &&
        !message.isBlockedPlaceholder &&
        !message.isSystem
          ? extractPostEmbedLinks(rawVisibleContent)
          : [],
      [
        message.isOwn,
        isSenderTrusted,
        message.isBlockedPlaceholder,
        message.isSystem,
        rawVisibleContent,
      ]
    )

    // Annotate external http(s) links inside message text when sender is untrusted
    useLayoutEffect(() => {
      const root = messageBodyRef.current
      if (!root) return
      const anchors = root.querySelectorAll<HTMLAnchorElement>(
        'a.ag-md-link:not(.ag-md-link-internal)'
      )
      for (const anchor of anchors) {
        const rawHref = (anchor.getAttribute('href') || '').trim()
        if (!/^https?:\/\//i.test(rawHref)) continue
        if (warnUntrustedLinks) {
          if (anchor.dataset.origTitle === undefined) {
            anchor.dataset.origTitle = anchor.getAttribute('title') ?? ''
          }
          anchor.classList.add('ag-untrusted-link')
          anchor.setAttribute('title', 'Untrusted sender — click to review link before opening')
        } else {
          anchor.classList.remove('ag-untrusted-link')
          if (anchor.dataset.origTitle !== undefined) {
            if (anchor.dataset.origTitle) {
              anchor.setAttribute('title', anchor.dataset.origTitle)
            } else {
              anchor.removeAttribute('title')
            }
            delete anchor.dataset.origTitle
          }
        }
      }
    }, [warnUntrustedLinks, message.content, displayContentOverride, originalContentInlay])

    // System notice row (left-aligned with subtle accent rail)
    if (message.isSystem) {
      const sysKindTag = message.tags?.find(
        (t) => Array.isArray(t) && t[0] === 'agnostr-sys' && typeof t[1] === 'string'
      )?.[1]
      const membershipKind =
        sysKindTag === 'join' ||
        sysKindTag === 'leave' ||
        sysKindTag === 'kick' ||
        sysKindTag === 'ban'
          ? sysKindTag
          : null
      const sysModifierClass = membershipKind ? `is-sys-${membershipKind}` : ''
      const sysLabel =
        membershipKind === 'join'
          ? 'Joined'
          : membershipKind === 'leave'
            ? 'Left'
            : membershipKind === 'kick'
              ? 'Kicked'
              : membershipKind === 'ban'
                ? 'Banned'
                : 'System'
      const sysIcon =
        membershipKind === 'join' ? (
          <UserPlus size={13} />
        ) : membershipKind === 'leave' ? (
          <LogOut size={13} />
        ) : membershipKind === 'kick' ? (
          <UserMinus size={13} />
        ) : membershipKind === 'ban' ? (
          <Ban size={13} />
        ) : null

      return (
        <div
          id={`msg-${message.id}`}
          className={`ag-msg-row is-system ${sysModifierClass} ${isLive ? 'is-live' : ''} ${isSearchActive ? 'is-search-active' : ''}`}
          role="note"
        >
          <div className="ag-msg-gutter">
            {sysIcon ? (
              <span className="ag-msg-sys-icon" aria-hidden="true">
                {sysIcon}
              </span>
            ) : (
              <span className="ag-msg-sys-dot" aria-hidden="true" />
            )}
          </div>
          <div className="ag-msg-content">
            <div className="ag-msg-head">
              <span className="ag-msg-sys-label">{sysLabel}</span>
              <time
                className="ag-msg-time tabular"
                dateTime={new Date(message.createdAt * 1000).toISOString()}
                title={formatFullTimestamp(message.createdAt)}
              >
                {formatClock(message.createdAt)}
              </time>
            </div>
            <div className="ag-msg-sys-body">
              <RichMessageContent
                content={message.content}
                onTuneGeohash={onTuneGeohash}
                onClickMention={onClickMention}
                highlightQuery={highlightQuery}
                knownHandles={knownHandles}
              />
            </div>
          </div>
        </div>
      )
    }

    const handle = formatHandle(message.nickname, message.pubkey)
    const authorColor = message.isOwn ? undefined : pubkeyToColor(message.pubkey)
    const baseTextContent =
      displayContentOverride !== undefined ? displayContentOverride : rawVisibleContent
    const visibleContent =
      cashuTokens.length > 0
        ? stripCashuTokens(
            baseTextContent,
            cashuTokens.map((t) => t.raw)
          )
        : baseTextContent
    const hideRawUntranslatedBody =
      displayContentOverride === undefined &&
      ((compactTranslatorRow &&
        (translationStatus === 'loading' ||
          translationStatus === 'pending' ||
          translationStatus === 'error')) ||
        translationStatus === 'loading')

    const canZapSender = Boolean(
      !message.isOwn && (canZapSenderProp || senderLightningAddress) && onOpenZap
    )

    const handleTriggerZap = () => {
      if (!canZapSender || !onOpenZap) return
      onOpenZap({
        pubkey: message.pubkey,
        nickname: handle.base,
        lud16: senderLightningAddress,
        eventId: message.id,
      })
    }

    const handleCopy = () => {
      const toCopy = visibleContent || message.content
      navigator.clipboard?.writeText(toCopy).catch(() => {})
      onCopyText?.(toCopy)
      setCopied(true)
      onToggleActions(null)
      window.setTimeout(() => setCopied(false), 1200)
    }

    const handleRowClick = (e: React.MouseEvent<HTMLElement>) => {
      const target = e.target as HTMLElement | null
      if (
        e.defaultPrevented ||
        target?.closest(
          'button, a, img, audio, video, input, textarea, select, [contenteditable], [role="button"], .ag-voice-waveform, .ag-codeblock-copy, .ag-nostr-chip, .ag-post-embed, .ag-msg-fail-details'
        )
      ) {
        return
      }
      const sel = window.getSelection?.()
      if (sel && sel.toString().length > 0) return

      toggleActions()
    }

    const failureInfo =
      message.isOwn && message.deliveryStatus === 'failed'
        ? (message.deliveryFailure ?? chatRetries.getFailure(message.id))
        : undefined
    const showFailureDetails = Boolean(
      failureInfo && message.deliveryStatus === 'failed' && failureDetailsMsgId === message.id
    )

    const failedActionsBar =
      message.isOwn &&
      message.deliveryStatus === 'failed' &&
      (onRetrySend || onDiscardFailed || failureInfo) ? (
        <span className="ag-msg-failed-actions" role="group" aria-label="Failed message actions">
          {onRetrySend && (
            <button
              type="button"
              className="ag-msg-delivery failed ag-msg-retry"
              title="Failed to send. Retry sending this message."
              aria-label="Retry sending message"
              onClick={(event) => {
                event.stopPropagation()
                onRetrySend()
              }}
            >
              <AlertCircle size={12} aria-hidden="true" />
              <span>Retry</span>
            </button>
          )}
          {onDiscardFailed && (
            <button
              type="button"
              className="ag-msg-delivery failed ag-msg-discard"
              title="Stop trying and delete this unsent message"
              aria-label="Delete failed message"
              onClick={(event) => {
                event.stopPropagation()
                onDiscardFailed()
              }}
            >
              <Trash2 size={11} aria-hidden="true" />
              <span>Delete</span>
            </button>
          )}
          {failureInfo && (
            <button
              type="button"
              className={`ag-msg-failed-info-btn ${showFailureDetails ? 'is-open' : ''}`}
              aria-expanded={showFailureDetails}
              aria-label="Show why message failed to send"
              title={failureInfo.summary || "Why didn't this send?"}
              onClick={(event) => {
                event.stopPropagation()
                setFailureDetailsMsgId((curr) => (curr === message.id ? null : message.id))
              }}
            >
              <Info size={12} aria-hidden="true" />
            </button>
          )}
        </span>
      ) : null

    const deliveryIcon =
      failedActionsBar ? (
        failedActionsBar
      ) : message.isOwn && message.deliveryStatus ? (
        <span
          className={`ag-msg-delivery ${message.deliveryStatus}`}
          title={
            message.deliveryStatus === 'sending'
              ? 'Sending…'
              : message.deliveryStatus === 'failed'
                ? 'Failed to send'
                : message.relayCount
                  ? `Sent to ${message.relayCount} relay${message.relayCount === 1 ? '' : 's'}`
                  : 'Sent'
          }
        >
          {message.deliveryStatus === 'sending' && <Loader2 size={11} className="ag-spin" />}
          {message.deliveryStatus === 'sent' &&
            (message.relayCount && message.relayCount > 1 ? (
              <CheckCheck size={13} />
            ) : (
              <Check size={13} />
            ))}
          {message.deliveryStatus === 'failed' && <AlertCircle size={12} />}
        </span>
      ) : null

    const isEmote = Boolean(
      message.isEmote ||
        (!message.isSystem && !message.isBlockedPlaceholder && isEmoteContent(visibleContent))
    )

    const actionsOpen = actionsRevealed || pickerOpen || Boolean(expandedPickerAnchor) || confirmDelete
    const rowClasses = [
      'ag-msg-row',
      message.isOwn ? 'is-own' : 'is-other',
      grouped ? 'grouped' : '',
      isDmMode && continuesGroup ? 'continues-group' : '',
      timeRevealed ? 'time-revealed' : '',
      isLive ? 'is-live' : '',
      isEmote ? 'is-emote' : '',
      isMentioned ? 'is-mentioned' : '',
      isSearchActive ? 'is-search-active' : '',
      actionsOpen ? 'actions-open' : '',
    ]
      .filter(Boolean)
      .join(' ')

    const appendV2ModerationItems = (targetItems: ContextMenuItem[]) => {
      if (!v2MemberModeration || message.isOwn || localRadio) return
      const {
        roles,
        currentRoleId,
        isMuted,
        canManageRoles,
        canMute,
        canKickBan,
        onAssignRole,
        onToggleMute,
        onKick,
        onBan,
      } = v2MemberModeration
      let addedModDivider = false
      const markModDivider = () => {
        if (addedModDivider) return false
        addedModDivider = true
        return targetItems.length > 0
      }

      if (canManageRoles && roles.length > 0) {
        const activeRoleId = currentRoleId ?? 'member'
        targetItems.push({
          id: 'v2-set-role',
          label: 'Set Role',
          icon: <Shield size={15} />,
          dividerBefore: markModDivider(),
          children: roles.map((role) => ({
            id: `v2-set-role-${role.id}`,
            label: role.name,
            colorDot: role.color,
            checked: activeRoleId === role.id,
            onSelect: () => onAssignRole(role.id),
          })),
        })
      }

      if (canMute) {
        targetItems.push({
          id: isMuted ? 'v2-unmute-member' : 'v2-mute-member',
          label: isMuted ? 'Unmute in Group' : 'Mute in Group (24h)',
          icon: <VolumeX size={15} />,
          dividerBefore: markModDivider(),
          onSelect: onToggleMute,
        })
      }

      if (canKickBan) {
        targetItems.push(
          {
            id: 'v2-kick-member',
            label: 'Kick',
            icon: <UserMinus size={15} />,
            danger: true,
            dividerBefore: markModDivider(),
            onSelect: onKick,
          },
          {
            id: 'v2-ban-member',
            label: 'Ban',
            icon: <Ban size={15} />,
            danger: true,
            onSelect: onBan,
          }
        )
      }
    }

    const handleAuthorContextMenu = (e: React.MouseEvent<HTMLElement>) => {
      e.preventDefault()
      e.stopPropagation()

      const items: ContextMenuItem[] = []

      if (onInspectAuthor) {
        items.push({
          id: 'author-profile',
          label: 'View Profile',
          icon: <User size={15} />,
          onSelect: () => onInspectAuthor(message.pubkey, handle.base),
        })
      }

      if (!isDmMode && onMentionAuthor) {
        items.push({
          id: 'author-mention',
          label: `Mention @${handle.base}`,
          icon: <AtSign size={15} />,
          onSelect: () => onMentionAuthor(handle.full),
        })
      }

      if (!message.isOwn && !localRadio) {
        if (!isDmMode && onStartDm) {
          items.push({
            id: 'author-dm',
            label: 'Direct Message',
            icon: <MessageCircle size={15} />,
            onSelect: () => onStartDm(message.pubkey, handle.base),
          })
        }

        if (isSenderExplicitlyTrusted && onStartCall) {
          items.push(
            {
              id: 'author-voice-call',
              label: 'Voice Call',
              icon: <Phone size={15} />,
              onSelect: () => onStartCall(message.pubkey, 'audio', handle.base),
            },
            {
              id: 'author-video-call',
              label: 'Video Call',
              icon: <Video size={15} />,
              onSelect: () => onStartCall(message.pubkey, 'video', handle.base),
            }
          )
        }

        if (isSenderExplicitlyTrusted && onUntrustSender) {
          items.push({
            id: 'author-untrust',
            label: 'Remove Trust',
            icon: <ShieldOff size={15} />,
            dividerBefore: items.length > 0,
            onSelect: () => onUntrustSender(message.pubkey),
          })
        } else {
          items.push({
            id: 'author-trust',
            label: 'Trust Peer',
            icon: <ShieldCheck size={15} />,
            dividerBefore: items.length > 0,
            onSelect: () => onTrustSender(message.pubkey, handle.base),
          })
        }

        items.push({
          id: 'author-block',
          label: 'Block Peer',
          icon: <Ban size={15} />,
          danger: true,
          onSelect: () => onBlockSender(message.pubkey, handle.full),
        })

        appendV2ModerationItems(items)
      }

      openContextMenu(e, {
        header: handle.full,
        items,
      })
    }

    const handleContextMenu = (e: React.MouseEvent<HTMLElement>) => {
      const items: ContextMenuItem[] = []

      // 1. If right-click landed on a link inside the message, surface link actions at top
      const targetEl = e.target as HTMLElement | null
      const anchorEl = targetEl?.closest('a[href]') as HTMLAnchorElement | null
      const rawHref = anchorEl?.getAttribute('href')?.trim() || ''
      const lowerHref = rawHref.toLowerCase()
      const isInternalHref =
        lowerHref.startsWith('#dm=') ||
        lowerHref.startsWith('#invite=') ||
        lowerHref.startsWith('#topic=')
      const isSafeExternalHref =
        lowerHref.startsWith('https://') ||
        lowerHref.startsWith('http://') ||
        lowerHref.startsWith('mailto:')

      if (anchorEl && (isInternalHref || isSafeExternalHref)) {
        const resolvedUrl = isInternalHref
          ? `${window.location.origin}${window.location.pathname}${rawHref}`
          : anchorEl.href
        items.push(
          {
            id: 'msg-open-link',
            label: 'Open Link',
            icon: <ExternalLink size={15} />,
            onSelect: () => {
              if (isInternalHref) {
                window.location.hash = rawHref
              } else if (warnUntrustedLinks && /^https?:\/\//i.test(resolvedUrl)) {
                requestUntrustedLinkOpen({
                  url: resolvedUrl,
                  senderHandle: handle.full,
                  senderPubkey: message.pubkey,
                })
              } else if (parseAgoraShareUrl(resolvedUrl) && tryOpenInternalAgoraLink(resolvedUrl)) {
                // Opened directly inside Agora
              } else {
                window.open(resolvedUrl, '_blank', 'noopener,noreferrer')
              }
            },
          },
          {
            id: 'msg-copy-link',
            label: 'Copy Link Address',
            icon: <Link2 size={15} />,
            onSelect: () => {
              navigator.clipboard?.writeText(resolvedUrl).catch(() => {})
              onNotify?.('Link copied')
            },
          }
        )
      }

      const hasLinkSection = items.length > 0
      let addedCoreDivider = false
      const markCoreDivider = () => {
        if (!hasLinkSection || addedCoreDivider) return false
        addedCoreDivider = true
        return true
      }

      // 2. Core message actions (Reply, Edit, Delete & Copy right at top)
      if (onReply) {
        items.push({
          id: 'msg-reply',
          label: 'Reply',
          icon: <CornerUpLeft size={15} />,
          dividerBefore: markCoreDivider(),
          onSelect: () => onReply(message),
        })
      }

      if (canEdit && onEditMessage) {
        items.push({
          id: 'msg-edit',
          label: 'Edit Message',
          icon: <Pencil size={15} />,
          dividerBefore: markCoreDivider(),
          onSelect: handleStartEdit,
        })
      }

      if (onDelete) {
        items.push({
          id: 'msg-delete',
          label: 'Delete Message',
          confirmLabel: 'Confirm Delete',
          icon: <Trash2 size={15} />,
          danger: true,
          dividerBefore: markCoreDivider(),
          onSelect: () => onDelete(message),
        })
      } else if (onDiscardFailed && message.isOwn && message.deliveryStatus === 'failed') {
        items.push({
          id: 'msg-discard-failed',
          label: 'Delete Failed Message',
          icon: <Trash2 size={15} />,
          danger: true,
          dividerBefore: markCoreDivider(),
          onSelect: () => onDiscardFailed(),
        })
      }

      const selectedText = window.getSelection?.()?.toString().trim() || ''
      if (selectedText) {
        items.push({
          id: 'msg-copy-selected',
          label: 'Copy Selected Text',
          icon: <Copy size={15} />,
          dividerBefore: markCoreDivider(),
          onSelect: () => {
            navigator.clipboard?.writeText(selectedText).catch(() => {})
            onNotify?.('Selected text copied')
          },
        })
      }

      const textToCopy = visibleContent || (!message.voiceMemo && !message.imageAttachment ? message.content : '')
      if (textToCopy) {
        items.push({
          id: 'msg-copy-text',
          label: 'Copy Text',
          icon: <Copy size={15} />,
          dividerBefore: markCoreDivider(),
          onSelect: handleCopy,
        })
      }

      // Voice memo transcript actions
      const allowVoiceMemo = canLoadVoiceMemo ?? isSenderTrusted
      if (message.voiceMemo) {
        const voiceMemoKey = message.voiceMemo.sha256 || message.voiceMemo.url || message.id
        if (memoTranscript?.status === 'done' && memoTranscript.text) {
          const transcriptText = memoTranscript.text
          items.push({
            id: 'msg-copy-transcript',
            label: 'Copy Transcript',
            icon: <Captions size={15} />,
            onSelect: () => {
              navigator.clipboard?.writeText(transcriptText).catch(() => {})
              onNotify?.('Transcript copied')
            },
          })
        } else if (
          allowVoiceMemo &&
          onTranscribeMemo &&
          memoTranscript?.status !== 'loading'
        ) {
          const memo = message.voiceMemo
          items.push({
            id: 'msg-transcribe',
            label: 'Transcribe Voice Memo',
            icon: <Captions size={15} />,
            onSelect: () => {
              void onTranscribeMemo(voiceMemoKey, memo, message.pubkey)
            },
          })
        }
      }

      // Trusted image attachment actions
      const rawClickedImg = targetEl?.closest('img')
      const copyableClickedImg =
        rawClickedImg instanceof HTMLImageElement && isCopyableImageElement(rawClickedImg)
          ? rawClickedImg
          : null

      if (message.imageAttachment && isSenderTrusted) {
        const img = message.imageAttachment
        const cardImgEl =
          copyableClickedImg?.classList.contains('ag-img-media')
            ? copyableClickedImg
            : (e.currentTarget.querySelector('img.ag-img-media') as HTMLImageElement | null)
        const readyAttachmentImg = isCopyableImageElement(cardImgEl) ? cardImgEl : null

        items.push(
          {
            id: 'msg-view-image',
            label: 'View Fullscreen',
            icon: <Maximize2 size={15} />,
            onSelect: () => {
              void fetchImageAttachmentBlob(img, message.pubkey)
                .then((blobUrl) => {
                  onOpenLightbox({
                    blobUrl,
                    image: img,
                    senderDisplayHandle: handle.full,
                    caption: visibleContent || undefined,
                  })
                })
                .catch(() => {})
            },
          },
          {
            id: 'msg-copy-image',
            label: 'Copy Image',
            icon: <ImageIcon size={15} />,
            onSelect: () => {
              const source =
                readyAttachmentImg ?? (() => fetchImageAttachmentBlob(img, message.pubkey))
              void copyImageToClipboard(source).then((res) => {
                onNotify?.(res.ok ? 'Image copied' : 'Could not copy image')
              })
            },
          },
          {
            id: 'msg-copy-image-link',
            label: 'Copy Image Link',
            icon: <Link2 size={15} />,
            onSelect: () => {
              navigator.clipboard?.writeText(img.url).catch(() => {})
              onNotify?.('Image link copied')
            },
          }
        )
      } else if (copyableClickedImg) {
        items.push({
          id: 'msg-copy-image',
          label: 'Copy Image',
          icon: <ImageIcon size={15} />,
          onSelect: () => {
            void copyImageToClipboard(copyableClickedImg).then((res) => {
              onNotify?.(res.ok ? 'Image copied' : 'Could not copy image')
            })
          },
        })
      }

      if (!isDmMode && onMentionAuthor) {
        items.push({
          id: 'msg-mention',
          label: `Mention @${handle.base}`,
          icon: <AtSign size={15} />,
          onSelect: () => onMentionAuthor(handle.full),
        })
      }

      // Nearby identities are not Nostr identities: never expose Nostr trust/block operations for them.
      if (!message.isOwn && !localRadio) {
        let addedPeerDivider = false
        const markPeerDivider = () => {
          if (addedPeerDivider) return false
          addedPeerDivider = true
          return items.length > 0
        }

        if (canZapSender) {
          items.push({
            id: 'msg-zap-peer',
            label: `Zap @${handle.base}`,
            icon: <Zap size={15} />,
            dividerBefore: markPeerDivider(),
            onSelect: handleTriggerZap,
          })
        }

        if (!isDmMode && onStartDm) {
          items.push({
            id: 'msg-dm-peer',
            label: 'Direct Message',
            icon: <MessageCircle size={15} />,
            dividerBefore: markPeerDivider(),
            onSelect: () => onStartDm(message.pubkey, handle.base),
          })
        }

        if (isSenderExplicitlyTrusted && onStartCall) {
          items.push(
            {
              id: 'msg-voice-call',
              label: 'Voice Call',
              icon: <Phone size={15} />,
              dividerBefore: markPeerDivider(),
              onSelect: () => onStartCall(message.pubkey, 'audio', handle.base),
            },
            {
              id: 'msg-video-call',
              label: 'Video Call',
              icon: <Video size={15} />,
              onSelect: () => onStartCall(message.pubkey, 'video', handle.base),
            }
          )
        }

        if (isSenderExplicitlyTrusted && onUntrustSender) {
          items.push({
            id: 'msg-untrust',
            label: 'Remove Trust',
            icon: <ShieldOff size={15} />,
            dividerBefore: markPeerDivider(),
            onSelect: () => onUntrustSender(message.pubkey),
          })
        } else {
          items.push({
            id: 'msg-trust',
            label: 'Trust Peer',
            icon: <ShieldCheck size={15} />,
            dividerBefore: markPeerDivider(),
            onSelect: () => onTrustSender(message.pubkey, handle.base),
          })
        }

        if (onInspectAuthor) {
          items.push({
            id: 'msg-profile',
            label: 'View Profile',
            icon: <User size={15} />,
            dividerBefore: markPeerDivider(),
            onSelect: () => onInspectAuthor(message.pubkey, handle.base),
          })
        }

        items.push({
          id: 'msg-block',
          label: 'Block Peer',
          icon: <Ban size={15} />,
          danger: true,
          onSelect: () => onBlockSender(message.pubkey, handle.full),
        })

        appendV2ModerationItems(items)
      }

      // 4. Event ID
      items.push({
        id: 'msg-copy-id',
        label: 'Copy Event ID',
        icon: <Hash size={15} />,
        dividerBefore: items.length > 0,
        onSelect: () => {
          navigator.clipboard?.writeText(message.id).catch(() => {})
          onNotify?.('Event ID copied')
        },
      })

      const reactions: ContextMenuReaction[] | undefined =
        onReact
          ? pinnedReactions.map((emoji) => ({
              emoji,
              active: message.reactions.some((r) => r.emoji === emoji && r.reactedByMe),
              onSelect: () => onReact(message, emoji),
            }))
          : undefined

      const onExpandReactions =
        onReact
          ? (anchorRect: DOMRect) => {
              setPickerOpen(false)
              setExpandedPickerAnchor(anchorRect)
            }
          : undefined

      openContextMenu(e, {
        header: handle.full,
        reactions,
        onExpandReactions,
        items,
      })
    }

    const avatarRingClass = clientAvatarRingClass(message.clientName, message.isAgnostrClient)

    const interceptMessageLinkClick = (e: React.MouseEvent<HTMLDivElement>) => {
      const target = e.target as HTMLElement | null
      const anchor = target?.closest('a[href]') as HTMLAnchorElement | null
      if (!anchor || anchor.classList.contains('ag-md-link-internal')) return
      const rawHref = (anchor.getAttribute('href') || '').trim()
      if (!/^https?:\/\//i.test(rawHref)) return
      const resolvedUrl = anchor.href || rawHref
      if (warnUntrustedLinks) {
        e.preventDefault()
        e.stopPropagation()
        requestUntrustedLinkOpen({
          url: resolvedUrl,
          senderHandle: handle.full,
          senderPubkey: message.pubkey,
        })
        return
      }
      if (parseAgoraShareUrl(resolvedUrl) && tryOpenInternalAgoraLink(resolvedUrl)) {
        e.preventDefault()
        e.stopPropagation()
      }
    }

    const interceptMessageLinkAuxClick = (e: React.MouseEvent<HTMLDivElement>) => {
      if (!warnUntrustedLinks || e.button !== 1) return
      interceptMessageLinkClick(e)
    }

    const timestamp = (
      <time
        className={`${!isDmMode && grouped ? 'ag-msg-gutter-time' : 'ag-msg-time'} tabular`}
        dateTime={new Date(message.createdAt * 1000).toISOString()}
        title={formatFullTimestamp(message.createdAt)}
      >
        {formatClock(message.createdAt)}
      </time>
    )

    const gatewayIndicator = message.viaMeshGateway && (
      <span
        className="ag-mesh-inline-icon"
        title={message.isOwn ? 'Queued over Bluetooth. Relay delivery is unconfirmed.' : 'Received through a Bluetooth gateway'}
        aria-label={message.isOwn ? 'Queued via Bluetooth gateway' : 'Received via Bluetooth gateway'}
      >
        <Waves size={12} />
      </span>
    )

    return (
      <article
        id={isOriginalColumn ? `msg-${message.id}-orig` : `msg-${message.id}`}
        data-message-id={isOriginalColumn ? undefined : message.id}
        className={rowClasses}
        onClick={handleRowClick}
        onContextMenu={handleContextMenu}
        tabIndex={canRevealTime ? 0 : undefined}
        onKeyDown={event => {
          if (!canRevealTime || event.target !== event.currentTarget) return
          if (event.key === 'Enter' || event.key === ' ') {
            event.preventDefault()
            if (!event.repeat) toggleActions()
          }
          if (event.key === 'Escape') onToggleActions(null)
        }}
      >
        <div className="ag-msg-gutter">
          {!grouped ? (
            <button
              type="button"
              className="ag-msg-avatar-btn"
              onClick={() => onInspectAuthor?.(message.pubkey, handle.base)}
              onContextMenu={handleAuthorContextMenu}
              title={`View ${handle.full}`}
              aria-label={`View ${handle.full}`}
            >
              <AvatarImg
                pubkey={message.pubkey}
                pictureUrl={senderAvatarUrl}
                alt=""
                width={34}
                height={34}
                className={`ag-stream-avatar ${avatarRingClass}`}
                loading="lazy"
              />
            </button>
          ) : !isDmMode && timestamp}
        </div>

        <div className="ag-msg-content">
          {/* Group Header Line (First Message of Consecutive Group) */}
          {!grouped && !isDmMode && (
            <div className="ag-msg-head">
              <button
                type="button"
                className={`ag-msg-author ${message.isOwn ? 'self' : ''}`}
                style={authorColor ? { color: authorColor } : undefined}
                onClick={() => onInspectAuthor?.(message.pubkey, handle.base)}
                onContextMenu={handleAuthorContextMenu}
                title={handle.full}
              >
                {handle.base}
                {handle.suffix && !handle.base.toLowerCase().endsWith(`#${handle.suffix}`) && (
                  <span className="ag-msg-author-suffix mono">#{handle.suffix}</span>
                )}
              </button>

              {isSenderExplicitlyTrusted && !message.isOwn && (
                <span
                  className="ag-trusted-shield-icon"
                  title={`Trusted peer (${handle.full})`}
                  aria-label="Trusted peer"
                >
                  <ShieldCheck size={13} />
                </span>
              )}

              {gatewayIndicator}
              {showBridgeBadges && message.isMeshBridge && (
                <span
                  className="ag-mesh-inline-icon"
                  title={
                    message.bridgeClient
                      ? `Bridged via ${message.bridgeClient}`
                      : 'Bridged from Bitchat mesh'
                  }
                  aria-label="Mesh bridge"
                >
                  <Waves size={12} />
                </span>
              )}

              {timestamp}

              {editedAt && (
                <span
                  className="ag-msg-edited"
                  title={`Edited ${formatFullTimestamp(editedAt)}`}
                >
                  (edited)
                </span>
              )}

              {deliveryIcon}
            </div>
          )}

          {/* Compact Inline Reply Reference Strip */}
          {message.replyTo &&
            (message.replyTo.id.trim() ? (
              <button
                type="button"
                className={`ag-reply-quote ${isEncryptedContext ? 'encrypted' : ''}`}
                onClick={() => message.replyTo && onJumpToMessage?.(message.replyTo.id)}
                title="Jump to replied message"
              >
                <CornerUpLeft size={12} className="ag-reply-quote-icon" />
                <span className="ag-reply-quote-author">
                  {formatReplyAuthorLabel(message.replyTo.nickname, message.replyTo.pubkey)}
                </span>
                <span className="ag-reply-quote-text">
                  {message.replyTo.preview || 'Referenced message'}
                </span>
              </button>
            ) : (
              <div
                className={`ag-reply-quote is-static ${isEncryptedContext ? 'encrypted' : ''}`}
                style={{ cursor: 'default' }}
              >
                <CornerUpLeft size={12} className="ag-reply-quote-icon" />
                <span className="ag-reply-quote-author">
                  {formatReplyAuthorLabel(message.replyTo.nickname, message.replyTo.pubkey)}
                </span>
                <span className="ag-reply-quote-text">
                  {message.replyTo.preview || 'Referenced message'}
                </span>
              </div>
            ))}

          {/* Inline Edit Box OR Full-Width Message Text Body */}
          {editing && canEdit ? (
            <InlineMessageEditor
              key={message.id}
              initialContent={message.content}
              onCommit={handleCommitEdit}
              onCancel={handleCancelEdit}
              onStepEdit={handleStepEdit}
            />
          ) : (
            (visibleContent.length > 0 ||
              translationStatus === 'loading' ||
              translationStatus === 'pending' ||
              translationStatus === 'error') && (
              <div
                className="ag-msg-body"
                ref={messageBodyRef}
                onClickCapture={interceptMessageLinkClick}
                onAuxClickCapture={interceptMessageLinkAuxClick}
              >
                {hideRawUntranslatedBody ? (
                  translationStatus === 'loading' ? (
                    <div className="ag-translator-inline-status">
                      <Loader2 size={12} className="ag-spin" />
                      <span>{translationLoadingLabel || 'Translating…'}</span>
                    </div>
                  ) : translationStatus === 'pending' ? (
                    <div className="ag-translator-inline-status pending">
                      <span>Queued…</span>
                    </div>
                  ) : null
                ) : visibleContent.length > 0 ? (
                  originalContentInlay ? (
                    <div className="ag-msg-translation-row">
                      <div className="ag-msg-translated-main">
                        <RichMessageContent
                          content={visibleContent}
                          chatActions
                          linkPreviewMode={linkPreviewMode}
                          onTuneGeohash={onTuneGeohash}
                          onClickMention={onClickMention}
                          highlightQuery={highlightQuery}
                          knownHandles={knownHandles}
                        />
                      </div>
                      <aside className="ag-msg-original-inlay" aria-label="Original message">
                        {originalContentInlay}
                      </aside>
                    </div>
                  ) : (
                    <RichMessageContent
                      content={visibleContent}
                      chatActions
                      linkPreviewMode={linkPreviewMode}
                      onTuneGeohash={onTuneGeohash}
                      onClickMention={onClickMention}
                      highlightQuery={highlightQuery}
                      knownHandles={knownHandles}
                    />
                  )
                ) : null}

                {grouped && !isDmMode && editedAt && (
                  <span
                    className="ag-msg-edited ag-msg-edited-grouped"
                    title={`Edited ${formatFullTimestamp(editedAt)}`}
                  >
                    (edited)
                  </span>
                )}

                {translationBadge && (
                  <div className="ag-translator-msg-meta" title={translationBadge}>
                    <Languages size={11} style={{ flexShrink: 0 }} aria-hidden="true" />
                    <span>{translationBadge}</span>
                  </div>
                )}

                {translationStatus === 'error' && (
                  <div className="ag-translator-error-wrap">
                    <div className="ag-translator-inline-status error">
                      <AlertCircle size={12} />
                      <span className="truncate">{translationError || 'Translation failed'}</span>
                      {onRetryTranslation && (
                        <button
                          type="button"
                          className="ag-translator-retry-btn"
                          onClick={(e) => {
                            e.stopPropagation()
                            onRetryTranslation()
                          }}
                        >
                          <RefreshCw size={11} />
                          <span>Retry</span>
                        </button>
                      )}
                    </div>
                    {underlyingCollapsed && hideRawUntranslatedBody && visibleContent.length > 0 && (
                      <div className="ag-translator-error-fallback">
                        <span className="ag-translator-error-fallback-label">Original:</span>{' '}
                        {visibleContent}
                      </div>
                    )}
                  </div>
                )}
              </div>
            )
          )}

          {/* Client-Side Post Card Previews (Trusted People & Own Messages Only) */}
          {postEmbedLinks.length > 0 && !editing && (
            <div className="ag-post-embed-list">
              {postEmbedLinks.map((postLink) => (
                <PostEmbedCard
                  key={postLink.statusId}
                  link={postLink}
                  onOpenLightbox={onOpenLightbox}
                />
              ))}
            </div>
          )}

          {/* Inline Cashu Ecash Token Claim Cards */}
          {cashuTokens.length > 0 && (
            <div className="ag-cashu-token-list">
              {cashuTokens.map((tok, idx) => (
                <div key={`${tok.raw.slice(0, 18)}-${idx}`} className="ag-cashu-token-card">
                  <div className="ag-cashu-token-left">
                    <span className="ag-cashu-token-icon" aria-hidden="true">
                      <Zap size={14} />
                    </span>
                    <div className="ag-cashu-token-copy">
                      <div className="ag-cashu-token-title tabular">
                        <span>{tok.amountSats.toLocaleString()} sats</span>
                      </div>
                      <div className="ag-cashu-token-sub truncate">
                        <span>{formatMintHost(tok.mintUrl)}</span>
                        {tok.memo ? <span> · {tok.memo}</span> : null}
                      </div>
                    </div>
                  </div>
                  <div className="ag-cashu-token-actions">
                    <button
                      type="button"
                      className="ag-cashu-token-copy-btn"
                      onClick={(e) => {
                        e.stopPropagation()
                        navigator.clipboard?.writeText(tok.raw).catch(() => {})
                        onNotify?.('Token copied')
                      }}
                      title="Copy token"
                      aria-label="Copy token"
                    >
                      <Copy size={13} />
                    </button>
                    {onClaimCashuToken && (
                      <button
                        type="button"
                        className="ag-cashu-claim-btn"
                        onClick={(e) => {
                          e.stopPropagation()
                          onClaimCashuToken(tok.raw)
                        }}
                      >
                        Claim
                      </button>
                    )}
                  </div>
                </div>
              ))}
            </div>
          )}

          {/* Left-Aligned Voice Memo Player / Untrusted Shielded Card */}
          {message.voiceMemo && (
            <div className="ag-msg-media-slot">
              <VoiceMemoPlayer
                memo={message.voiceMemo}
                memoKey={message.voiceMemo.sha256 || message.voiceMemo.url || message.id}
                senderPubkey={message.pubkey}
                senderNickname={handle.base}
                senderDisplayHandle={handle.full}
                isTrusted={isSenderTrusted}
                isAllowed={canLoadVoiceMemo ?? isSenderTrusted}
                isDmMode={isEncryptedContext}
                autoTranscribe={autoTranscribe}
                fetchVoiceMemoBlob={fetchVoiceMemoBlob}
                memoTranscript={memoTranscript}
                transcriptionModelStatus={transcriptionModelStatus}
                transcriptionDownloadProgress={transcriptionDownloadProgress}
                activeTranscriptionModelLabel={activeTranscriptionModelLabel}
                onTranscribeMemo={onTranscribeMemo}
                onTrustSender={onTrustSender}
                onInspectSender={(pk, nick) => onInspectAuthor?.(pk, nick)}
                onBlockSender={onBlockSender}
              />
            </div>
          )}

          {/* Left-Aligned Image Attachment / Untrusted Shielded Card */}
          {message.imageAttachment && (
            <div className="ag-msg-media-slot" onClickCapture={interceptMessageLinkClick} onAuxClickCapture={interceptMessageLinkAuxClick}>
              <ImageAttachmentCard
                image={message.imageAttachment}
                senderPubkey={message.pubkey}
                senderNickname={handle.base}
                senderDisplayHandle={handle.full}
                isTrusted={isSenderTrusted}
                isOwn={message.isOwn}
                isDmMode={isEncryptedContext}
                caption={visibleContent || undefined}
                contentFilter={contentFilter}
                fetchImageAttachmentBlob={fetchImageAttachmentBlob}
                onTrustSender={onTrustSender}
                onInspectSender={(pk, nick) => onInspectAuthor?.(pk, nick)}
                onBlockSender={onBlockSender}
                onOpenLightbox={onOpenLightbox}
              />
            </div>
          )}

          {/* Left-Aligned P2P E2EE Torrent Attachment / Untrusted Shielded Card */}
          {message.torrentAttachment && torrents && (
            <div className="ag-msg-media-slot">
              <TorrentAttachmentCard
                torrent={message.torrentAttachment}
                senderPubkey={message.pubkey}
                senderNickname={handle.base}
                senderDisplayHandle={handle.full}
                isTrusted={isSenderTrusted}
                isOwn={message.isOwn}
                isDmMode={isEncryptedContext}
                torrents={torrents}
                onTrustSender={onTrustSender}
                onInspectSender={(pk, nick) => onInspectAuthor?.(pk, nick)}
                onBlockSender={onBlockSender}
              />
            </div>
          )}

          {isDmMode && (
            <div className="ag-dm-meta">
              {gatewayIndicator}
              {timestamp}
              {editedAt && (
                <span className="ag-msg-edited" title={formatFullTimestamp(editedAt)}>(edited)</span>
              )}
              {deliveryIcon}
            </div>
          )}
          {!isDmMode && grouped && failedActionsBar && (
            <div className="ag-msg-failed-inline">{failedActionsBar}</div>
          )}

          {/* Aggregated Emoji Reactions & Live NIP-57 Zap Receipt Total */}
          {(message.reactions.length > 0 || zapTotalSats > 0) && (
            <div className="ag-reactions" role="group" aria-label="Message reactions and zaps">
              {zapTotalSats > 0 && (
                <button
                  type="button"
                  className={`ag-zap-receipt-pill tabular ${!canZapSender ? 'is-readonly' : ''}`}
                  aria-disabled={!canZapSender || undefined}
                  aria-label={
                    canZapSender
                      ? `${zapTotalSats.toLocaleString()} sats zapped — click to zap @${handle.base}`
                      : `${zapTotalSats.toLocaleString()} sats zapped`
                  }
                  onClick={() => {
                    hideZapTooltip()
                    if (canZapSender) handleTriggerZap()
                  }}
                  onMouseEnter={(e) => showZapTooltip(e.currentTarget)}
                  onMouseLeave={hideZapTooltip}
                  onFocus={(e) => showZapTooltip(e.currentTarget)}
                  onBlur={hideZapTooltip}
                >
                  <Zap size={12} fill="currentColor" />
                  <span>{zapTotalSats.toLocaleString()}</span>
                </button>
              )}
              {message.reactions.map((rx) => (
                  <button
                    key={rx.emoji}
                    type="button"
                    className={`ag-reaction-pill ${rx.reactedByMe ? 'mine' : ''}`}
                    onClick={() => {
                      hideReactionTooltip()
                      onReact?.(message, rx.emoji)
                    }}
                    onMouseEnter={(e) => showReactionTooltip(rx.emoji, e.currentTarget)}
                    onMouseLeave={hideReactionTooltip}
                    onFocus={(e) => showReactionTooltip(rx.emoji, e.currentTarget)}
                    onBlur={hideReactionTooltip}
                    aria-label={`React with ${rx.emoji} (${rx.count})`}
                  >
                    <CustomReactionEmoji
                      emoji={rx.emoji}
                      customEmojiUrl={rx.customEmojiUrl}
                      pubkeys={rx.pubkeys}
                      reactedByMe={rx.reactedByMe}
                    />
                    <span className="ag-reaction-count tabular">{rx.count}</span>
                  </button>
                ))}
            </div>
          )}
          {/* Expandable Send Failure Diagnostics Panel */}
          {showFailureDetails && failureInfo && (
            <Suspense fallback={null}>
              <MessageFailureDetails
                failure={failureInfo}
                onClose={() => setFailureDetailsMsgId(null)}
              />
            </Suspense>
          )}
        </div>

        {/* Unclipped Floating Portal Tooltip Showing Zap Breakdown (Greatest -> Least, Top 5) */}
        {hoveredZap &&
          zapTooltipContent &&
          typeof document !== 'undefined' &&
          createPortal(
            <div
              className={`ag-reaction-tooltip ag-zap-tooltip is-${hoveredZap.placement}`}
              role="tooltip"
              style={{
                left: `${hoveredZap.left}px`,
                top: `${hoveredZap.top}px`,
              }}
            >
              <span className="ag-reaction-tooltip-emoji ag-zap-tooltip-icon" aria-hidden="true">
                <Zap size={13} fill="currentColor" />
              </span>
              <div className="ag-reaction-tooltip-body">
                {zapTooltipContent.visibleEntries.length > 0 ? (
                  <div className="ag-zap-tooltip-list">
                    {zapTooltipContent.visibleEntries.map((entry, idx) => (
                      <span key={`${entry.label}-${idx}`} className="ag-zap-tooltip-row tabular">
                        <span className="ag-reaction-tooltip-names">{entry.label}</span>
                        <span className="ag-reaction-tooltip-more">
                          {' '}
                          · {entry.totalSats.toLocaleString()} sats
                        </span>
                      </span>
                    ))}
                    {zapTooltipContent.extraCount > 0 && (
                      <span className="ag-reaction-tooltip-more">
                        and {zapTooltipContent.extraCount} more
                      </span>
                    )}
                  </div>
                ) : (
                  <span className="ag-reaction-tooltip-more tabular">
                    {zapTooltipContent.totalSats.toLocaleString()} sats zapped
                  </span>
                )}
              </div>
            </div>,
            document.body
          )}

        {/* Unclipped Floating Portal Tooltip Showing Who Reacted */}
        {hoveredReaction &&
          reactionTooltipContent &&
          typeof document !== 'undefined' &&
          createPortal(
            <div
              className={`ag-reaction-tooltip is-${hoveredReaction.placement}`}
              role="tooltip"
              style={{
                left: `${hoveredReaction.left}px`,
                top: `${hoveredReaction.top}px`,
              }}
            >
              <span className="ag-reaction-tooltip-emoji" aria-hidden="true">
                <CustomReactionEmoji
                  emoji={reactionTooltipContent.emoji}
                  customEmojiUrl={reactionTooltipContent.customEmojiUrl}
                  pubkeys={reactionTooltipContent.pubkeys}
                  reactedByMe={reactionTooltipContent.reactedByMe}
                />
              </span>
              <div className="ag-reaction-tooltip-body">
                {reactionTooltipContent.visibleNames.length > 0 ? (
                  <>
                    <span className="ag-reaction-tooltip-names">
                      {reactionTooltipContent.visibleNames.join(', ')}
                    </span>
                    {reactionTooltipContent.extraCount > 0 && (
                      <span className="ag-reaction-tooltip-more">
                        {' '}
                        and {reactionTooltipContent.extraCount} more
                      </span>
                    )}
                  </>
                ) : (
                  <span className="ag-reaction-tooltip-more">
                    {reactionTooltipContent.totalCount}{' '}
                    {reactionTooltipContent.totalCount === 1 ? 'reaction' : 'reactions'}
                  </span>
                )}
              </div>
            </div>,
            document.body
          )}

        {/* Desktop reserves space for hover actions. On mobile the bar is hidden until tapped. */}
        {(!deferActions || actionsOpen) && <div
          className={`ag-msg-actions ${pickerOpen || expandedPickerAnchor ? 'picker-open' : ''}`}
          role="toolbar"
          aria-label="Message actions"
          onFocus={event => setToolbarFocused(event.target.matches(':focus-visible'))}
          onBlur={() => setToolbarFocused(false)}
        >
          {onReact && (
            <div ref={quickPickerWrapRef} style={{ position: 'relative' }}>
              <button
                ref={reactBtnRef}
                type="button"
                className="ag-msg-act-btn"
                onClick={(e) => {
                  if (pinnedReactions.length === 0) {
                    setPickerOpen(false)
                    setExpandedPickerAnchor(e.currentTarget.getBoundingClientRect())
                    return
                  }
                  if (!pickerOpen) {
                    setQuickPickerLayout((prev) =>
                      prev.ready ? { ...prev, ready: false } : prev
                    )
                  }
                  setPickerOpen((open) => !open)
                }}
                title="React"
                aria-label="Add reaction"
                aria-expanded={pickerOpen || Boolean(expandedPickerAnchor)}
              >
                <Smile size={15} />
              </button>
              {pickerOpen &&
                typeof document !== 'undefined' &&
                createPortal(
                  <div
                    ref={quickPopoverRef}
                    className={`ag-emoji-popover is-${quickPickerLayout.placement}${
                      quickPickerLayout.ready ? ' is-ready' : ''
                    }`}
                    role="menu"
                    aria-label="Quick reactions"
                    data-no-swipe="true"
                    data-no-long-press="true"
                    style={{
                      position: 'fixed',
                      left: `${quickPickerLayout.left}px`,
                      top: `${quickPickerLayout.top}px`,
                      maxWidth: `${quickPickerLayout.maxWidth}px`,
                    }}
                    onClick={(e) => e.stopPropagation()}
                    onContextMenu={(e) => e.stopPropagation()}
                  >
                    {pinnedReactions.map((emoji) => {
                      const reacted = myActiveEmojis.includes(emoji)
                      return (
                        <button
                          key={emoji}
                          type="button"
                          className={`ag-emoji-opt ${reacted ? 'active' : ''}`}
                          aria-label={`React with ${emoji}`}
                          aria-pressed={reacted}
                          onClick={() => {
                            onReact(message, emoji)
                            setPickerOpen(false)
                            onToggleActions(null)
                          }}
                        >
                          {emoji}
                        </button>
                      )
                    })}
                    <button
                      type="button"
                      className="ag-emoji-opt ag-emoji-expand-btn"
                      onClick={(e) => {
                        e.stopPropagation()
                        const rect =
                          reactBtnRef.current?.getBoundingClientRect() ??
                          e.currentTarget.getBoundingClientRect()
                        setPickerOpen(false)
                        setExpandedPickerAnchor(rect)
                      }}
                      title="More reactions & pin emojis"
                      aria-label="More emoji reactions"
                    >
                      <Plus size={14} strokeWidth={2.3} />
                    </button>
                  </div>,
                  document.body
                )}
            </div>
          )}

          {onReply && (
            <button
              type="button"
              className="ag-msg-act-btn"
              onClick={() => {
                onReply(message)
                onToggleActions(null)
              }}
              title="Reply"
              aria-label="Reply to message"
            >
              <CornerUpLeft size={15} />
            </button>
          )}

          <button
            type="button"
            className="ag-msg-act-btn"
            onClick={handleCopy}
            title={copied ? 'Copied' : 'Copy'}
            aria-label="Copy message"
          >
            {copied ? (
              <Check size={15} style={{ color: 'var(--accent)' }} />
            ) : (
              <Copy size={15} />
            )}
          </button>

          {canEdit && onEditMessage && (
            <button
              type="button"
              className="ag-msg-act-btn"
              onClick={handleStartEdit}
              title="Edit"
              aria-label="Edit message"
            >
              <Pencil size={14} />
            </button>
          )}

          {onDelete && (
            <button
              type="button"
              className={`ag-msg-act-btn danger ${confirmDelete ? 'confirming' : ''}`}
              onClick={() => {
                if (!confirmDelete) {
                  if (confirmDeleteTimerRef.current !== null) {
                    window.clearTimeout(confirmDeleteTimerRef.current)
                  }
                  setConfirmDeleteMsgId(message.id)
                  confirmDeleteTimerRef.current = window.setTimeout(() => {
                    confirmDeleteTimerRef.current = null
                    setConfirmDeleteMsgId(null)
                  }, 4000)
                  return
                }
                if (confirmDeleteTimerRef.current !== null) {
                  window.clearTimeout(confirmDeleteTimerRef.current)
                  confirmDeleteTimerRef.current = null
                }
                setConfirmDeleteMsgId(null)
                onDelete(message)
                onToggleActions(null)
              }}
              title={confirmDelete ? 'Click again to delete message' : 'Delete'}
              aria-label={confirmDelete ? 'Confirm delete message' : 'Delete message'}
            >
              <Trash2 size={13} />
              {confirmDelete && <span className="ag-msg-act-confirm-label">Confirm</span>}
            </button>
          )}
        </div>}

        {/* Expanded Detailed Emoji Reaction & Pin Picker (Portaled, Unclipped) */}
        {expandedPickerAnchor && onReact && (
          <ReactionPickerPopover
            anchorRect={expandedPickerAnchor}
            activeEmojis={myActiveEmojis}
            onSelect={(emoji) => {
              onReact(message, emoji)
              setExpandedPickerAnchor(null)
              onToggleActions(null)
            }}
            onClose={() => {
              setExpandedPickerAnchor(null)
            }}
          />
        )}
      </article>
    )
  }
)

MessageItem.displayName = 'MessageItem'

export default MessageItem
