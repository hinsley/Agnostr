import { memo, useCallback, useLayoutEffect, useRef, useState } from 'react'
import type { CSSProperties, KeyboardEvent, PointerEvent } from 'react'
import { AppRail, type AppRailProps } from './AppRail'
import { ConversationList, type ConversationListProps } from './ConversationList'

const COMPACT = 64
const MIN_CHAT_WIDTH = 360
const NAVIGATION = { key: 'agnostr:v2:navigation_tray', min: 168, initial: 192, max: 320 }
const CONVERSATIONS = { key: 'agnostr:v2:conversation_tray', min: 180, initial: 240, max: 480 }
const Rail = memo(AppRail)
const List = memo(ConversationList)

interface TraySize {
  width: number
  compact: boolean
}

type Limits = typeof NAVIGATION

function loadSize({ key, min, max }: Limits): TraySize | null {
  try {
    const saved = JSON.parse(localStorage.getItem(key) ?? 'null')
    if (Number.isInteger(saved?.width) && saved.width >= min && saved.width <= max) {
      return { width: saved.width, compact: saved.compact === true }
    }
  } catch {
    // Use the default width when the browser blocks storage or the saved value is invalid.
  }
  return null
}

interface TrayOptions {
  limits: Limits
  label: string
  controls: string
  enabled: boolean
  maxWidth: number
  startCompact?: boolean
}

function useTraySize({ limits, label, controls, enabled, maxWidth, startCompact = false }: TrayOptions) {
  const [saved, setSaved] = useState(() => loadSize(limits))
  const [preview, setPreview] = useState<number | null>(null)
  const drag = useRef<{ pointerId: number; x: number; width: number } | null>(null)
  const preferred = saved?.width ?? limits.initial
  const width = Math.min(maxWidth, preview ?? ((saved?.compact ?? startCompact) ? COMPACT : preferred))
  const compact = enabled && width === COMPACT

  useLayoutEffect(() => {
    if (!enabled) {
      drag.current = null
      setPreview(null)
    }
  }, [enabled])

  const save = useCallback((next: TraySize) => {
    setSaved(next)
    try {
      localStorage.setItem(limits.key, JSON.stringify(next))
    } catch {
      // Keep the selection in memory when the browser cannot save it.
    }
  }, [limits.key])
  const expand = useCallback(() => save({ width: preferred, compact: false }), [preferred, save])
  const toggle = () => save({ width: preferred, compact: !compact })
  const commit = (value: number) => save({
    compact: value === COMPACT,
    width: value === COMPACT ? preferred : value,
  })

  const draggedWidth = (clientX: number) => {
    const start = drag.current
    if (!start) return width
    const next = Math.round(start.width + clientX - start.x)
    return next <= limits.min - 36 ? COMPACT : Math.min(maxWidth, Math.max(limits.min, next))
  }

  const cancel = () => {
    drag.current = null
    setPreview(null)
  }

  const endDrag = (event: PointerEvent<HTMLDivElement>) => {
    const start = drag.current
    if (start?.pointerId !== event.pointerId) return
    if (event.clientX !== start.x) commit(draggedWidth(event.clientX))
    cancel()
  }

  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.key === 'Escape') {
      cancel()
      return
    }
    if (drag.current || event.altKey || event.metaKey || event.ctrlKey) return
    const step = event.shiftKey ? 32 : 8
    switch (event.key) {
      case 'ArrowLeft':
        commit(width <= limits.min ? COMPACT : Math.max(limits.min, width - step))
        break
      case 'ArrowRight':
        commit(compact ? limits.min : Math.min(maxWidth, width + step))
        break
      case 'Home': commit(COMPACT); break
      case 'End': commit(maxWidth); break
      case 'Enter': toggle(); break
      default: return
    }
    event.preventDefault()
  }

  return {
    width, compact, expand,
    divider: enabled && (
      <div
        className="ag-tray-divider"
        data-resizing={preview !== null || undefined}
        role="separator"
        aria-label={`Resize ${label}`}
        aria-controls={controls}
        aria-orientation="vertical"
        aria-valuemin={COMPACT}
        aria-valuemax={maxWidth}
        aria-valuenow={width}
        aria-valuetext={compact ? 'Icons only' : `${width} pixels`}
        title={`Drag to resize ${label}. Double-click to ${compact ? 'expand' : 'show icons only'}.`}
        tabIndex={0}
        onKeyDown={onKeyDown}
        onDoubleClick={toggle}
        onPointerDown={event => {
          if (!event.isPrimary || event.button !== 0) return
          event.currentTarget.setPointerCapture(event.pointerId)
          drag.current = { pointerId: event.pointerId, x: event.clientX, width }
          setPreview(width)
        }}
        onPointerMove={event => {
          if (drag.current?.pointerId === event.pointerId) setPreview(draggedWidth(event.clientX))
        }}
        onPointerUp={endDrag}
        onLostPointerCapture={cancel}
      />
    ),
  }
}

function useTrayBounds(limits: Limits, enabled: boolean, userListVisible: boolean) {
  const column = useRef<HTMLDivElement>(null)
  const [maxWidth, setMaxWidth] = useState(limits.max)
  const [startCompact, setStartCompact] = useState(() => window.innerWidth <= 1140)
  useLayoutEffect(() => {
    const shell = column.current?.parentElement
    if (!enabled || !shell) return
    const users = userListVisible ? shell.querySelector<HTMLElement>('.ag-users-pane') : null
    const rail = limits === CONVERSATIONS ? shell.querySelector<HTMLElement>('.ag-rail-col') : null
    const measure = () => {
      // Reserve space for the conversation list when the navigation rail grows.
      const otherTray = limits === NAVIGATION ? CONVERSATIONS.min : (rail?.offsetWidth ?? 0)
      const available = shell.clientWidth - otherTray - (users?.offsetWidth ?? 0) - MIN_CHAT_WIDTH
      setMaxWidth(Math.max(limits.min, Math.min(limits.max, available)))
      if (limits === NAVIGATION) setStartCompact(shell.clientWidth <= 1140)
    }
    measure()
    const observer = new ResizeObserver(measure)
    observer.observe(shell)
    if (rail) observer.observe(rail)
    if (users) observer.observe(users)
    return () => observer.disconnect()
  }, [limits, enabled, userListVisible])
  return { column, maxWidth, startCompact }
}

export function NavigationTray({ userListVisible, ...props }: AppRailProps & { userListVisible: boolean }) {
  const { column, maxWidth, startCompact } = useTrayBounds(NAVIGATION, true, userListVisible)
  const { width, divider } = useTraySize({
    limits: NAVIGATION,
    label: 'navigation',
    controls: 'ag-navigation',
    enabled: true,
    startCompact,
    maxWidth,
  })

  return (
    <>
      <div ref={column} className="ag-rail-col" style={{ '--rail-w': `${width}px` } as CSSProperties}>
        <Rail {...props} />
      </div>
      {divider}
    </>
  )
}

interface TrayProps extends ConversationListProps {
  mobileOpen: boolean
  swiping: boolean
  userListVisible: boolean
}

export function ConversationTray({ mobileOpen, swiping, userListVisible, ...props }: TrayProps) {
  const { isMobileViewport, collapsed, activeTab } = props
  const enabled = !isMobileViewport && !collapsed
  const { column, maxWidth } = useTrayBounds(CONVERSATIONS, enabled, userListVisible)
  const { width, compact, expand, divider } = useTraySize({
    limits: CONVERSATIONS,
    label: activeTab === 'servers' ? 'channel list' : 'People list',
    controls: 'ag-conversations',
    enabled,
    maxWidth,
  })

  return (
    <div
      ref={column}
      className={`ag-conv-col ${mobileOpen ? 'open' : ''} ${swiping ? 'is-swiping' : ''}`}
      style={isMobileViewport ? undefined : { '--sidebar-w': `${width}px` } as CSSProperties}
      inert={isMobileViewport ? !mobileOpen && !swiping : collapsed}
    >
      <List {...props} compact={compact} onExpand={expand} />
      {divider}
    </div>
  )
}
