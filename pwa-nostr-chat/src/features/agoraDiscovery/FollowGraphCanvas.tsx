import React, { useCallback, useEffect, useId, useMemo, useRef, useState } from 'react'
import { Compass, Maximize2, Minus, Plus } from 'lucide-react'
import type { AgnostrEngine } from '../../types/protocol.ts'
import { getProfileDisplayName, sanitizeHttpUrl } from '../../lib/agoraProtocol.ts'
import { identiconDataUrl } from '../../utils/identicon.ts'
import type { SoundCue } from '../../utils/sound.ts'
import type { FollowGraphEdge, FollowGraphNode } from './types.ts'

export interface FollowGraphCanvasProps {
  engine: AgnostrEngine
  nodes: FollowGraphNode[]
  edges: FollowGraphEdge[]
  selectedPubkey: string | null
  hideFollowing: boolean
  highlightShared: boolean
  layoutTick: number
  onSelectNode: (pubkey: string | null) => void
  onToggleExpand: (pubkey: string) => void
  onSetNodePosition: (pubkey: string, x: number, y: number, pinned?: boolean) => void
  onPlaySound?: (cue: SoundCue) => void
}

interface ViewportTransform {
  tx: number
  ty: number
  scale: number
}

const MIN_SCALE = 0.35
const MAX_SCALE = 2.2
const DRAG_THRESHOLD_PX = 5
const DOUBLE_CLICK_MS = 320

function clamp(v: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, v))
}

function getNodeRadius(node: FollowGraphNode, highlightShared: boolean): number {
  if (node.isRoot) return 26
  if (node.expanded) return 21
  if (highlightShared && node.inDegree >= 2) return 20
  return 17
}

function makeDirectedArcPath(
  x1: number,
  y1: number,
  r1: number,
  x2: number,
  y2: number,
  r2: number,
  curveOffset: number
): string | null {
  const dx = x2 - x1
  const dy = y2 - y1
  const dist = Math.hypot(dx, dy)
  if (dist < r1 + r2 + 8) return null

  const ux = dx / dist
  const uy = dy / dist
  const sx = x1 + ux * (r1 + 2)
  const sy = y1 + uy * (r1 + 2)
  const ex = x2 - ux * (r2 + 6)
  const ey = y2 - uy * (r2 + 6)

  const mx = (sx + ex) / 2
  const my = (sy + ey) / 2
  const nx = -uy
  const ny = ux
  const cx = mx + nx * curveOffset
  const cy = my + ny * curveOffset
  return `M ${sx.toFixed(1)} ${sy.toFixed(1)} Q ${cx.toFixed(1)} ${cy.toFixed(1)} ${ex.toFixed(1)} ${ey.toFixed(1)}`
}

function useSafeScreenedPictures(
  engine: AgnostrEngine,
  pubkeys: string[]
): Record<string, string> {
  const { agora, contentFilter } = engine
  const requestedRef = useRef<Set<string>>(new Set())

  const urlByPk = useMemo(() => {
    const out: Record<string, string> = {}
    for (const rawPk of pubkeys) {
      const pk = rawPk.trim().toLowerCase()
      if (!pk) continue
      const pic = sanitizeHttpUrl(agora.profilesByPubkey[pk]?.picture)
      if (pic && pic.startsWith('https://')) {
        out[pk] = pic
      }
    }
    return out
  }, [agora.profilesByPubkey, pubkeys])

  useEffect(() => {
    for (const [pk, safeUrl] of Object.entries(urlByPk)) {
      const cacheKey = `agora-img:${pk}:${safeUrl}`
      if (requestedRef.current.has(cacheKey)) continue
      const existing = contentFilter.getVerdict(cacheKey)
      if (!existing) {
        requestedRef.current.add(cacheKey)
        void contentFilter.screenExternalImageUrl(cacheKey, safeUrl, pk)
      }
    }
  }, [contentFilter, urlByPk])

  return useMemo(() => {
    const safe: Record<string, string> = {}
    for (const [pk, safeUrl] of Object.entries(urlByPk)) {
      const cacheKey = `agora-img:${pk}:${safeUrl}`
      const verdict = contentFilter.getVerdict(cacheKey)
      if (verdict?.status === 'safe') {
        const blobUrl = contentFilter.getSafeImageObjectUrl(cacheKey)
        if (blobUrl) safe[pk] = blobUrl
      }
    }
    return safe
  }, [contentFilter, urlByPk])
}

export const FollowGraphCanvas: React.FC<FollowGraphCanvasProps> = ({
  engine,
  nodes,
  edges,
  selectedPubkey,
  hideFollowing,
  highlightShared,
  layoutTick,
  onSelectNode,
  onToggleExpand,
  onSetNodePosition,
  onPlaySound,
}) => {
  const { agora } = engine
  const svgInstanceId = useId().replace(/[^a-zA-Z0-9_-]/g, '')
  const stageRef = useRef<HTMLDivElement | null>(null)
  const [stageSize, setStageSize] = useState<{ width: number; height: number }>({
    width: 640,
    height: 440,
  })
  const [view, setView] = useState<ViewportTransform>({ tx: 0, ty: 0, scale: 1 })
  const [hoveredPk, setHoveredPk] = useState<string | null>(null)
  const [isPanning, setIsPanning] = useState(false)
  const [draggingPk, setDraggingPk] = useState<string | null>(null)

  const panStateRef = useRef<{
    pointerId: number
    startClientX: number
    startClientY: number
    startTx: number
    startTy: number
    moved: number
  } | null>(null)

  const nodeDragRef = useRef<{
    pubkey: string
    pointerId: number
    startClientX: number
    startClientY: number
    startX: number
    startY: number
    moved: number
  } | null>(null)

  const lastClickRef = useRef<{ pubkey: string; time: number } | null>(null)
  const fittedRootRef = useRef<string | null>(null)

  // Observe container pixel dimensions so SVG renders at crisp 1:1 CSS pixels
  useEffect(() => {
    const el = stageRef.current
    if (!el || typeof ResizeObserver === 'undefined') return
    const update = () => {
      const rect = el.getBoundingClientRect()
      const w = Math.max(280, Math.round(rect.width))
      const h = Math.max(300, Math.round(rect.height))
      setStageSize((prev) => (prev.width === w && prev.height === h ? prev : { width: w, height: h }))
    }
    update()
    const obs = new ResizeObserver(update)
    obs.observe(el)
    return () => obs.disconnect()
  }, [])

  const nodePubkeys = useMemo(() => nodes.map((n) => n.pubkey.toLowerCase()), [nodes])
  const safePictures = useSafeScreenedPictures(engine, nodePubkeys)

  const nodeByPk = useMemo(() => {
    const map = new Map<string, FollowGraphNode>()
    for (const n of nodes) map.set(n.pubkey.toLowerCase(), n)
    return map
  }, [nodes])

  const rootNode = useMemo(() => nodes.find((n) => n.isRoot) ?? null, [nodes])

  const fitView = useCallback(() => {
    if (nodes.length === 0) {
      setView({ tx: 0, ty: 0, scale: 1 })
      return
    }
    if (nodes.length === 1) {
      setView({ tx: -nodes[0].x, ty: -nodes[0].y, scale: 1 })
      return
    }
    let minX = Infinity
    let maxX = -Infinity
    let minY = Infinity
    let maxY = -Infinity
    for (const n of nodes) {
      const r = getNodeRadius(n, highlightShared) + 26
      if (n.x - r < minX) minX = n.x - r
      if (n.x + r > maxX) maxX = n.x + r
      if (n.y - r < minY) minY = n.y - r
      if (n.y + r > maxY) maxY = n.y + r
    }
    const spanW = Math.max(120, maxX - minX)
    const spanH = Math.max(120, maxY - minY)
    const padX = Math.max(48, stageSize.width * 0.08)
    const padY = Math.max(54, stageSize.height * 0.1)
    const scaleX = (stageSize.width - padX) / spanW
    const scaleY = (stageSize.height - padY) / spanH
    const nextScale = clamp(Math.min(scaleX, scaleY), 0.42, 1.25)
    const midX = (minX + maxX) / 2
    const midY = (minY + maxY) / 2
    setView({
      tx: -midX * nextScale,
      ty: -midY * nextScale,
      scale: nextScale,
    })
  }, [highlightShared, nodes, stageSize.height, stageSize.width])

  // Auto-fit once when root changes and first wave of follows spawns
  useEffect(() => {
    const rootPk = rootNode?.pubkey.toLowerCase() ?? null
    if (!rootPk) return
    if (fittedRootRef.current !== rootPk && nodes.length > 1) {
      fittedRootRef.current = rootPk
      const id = window.setTimeout(() => fitView(), 80)
      return () => window.clearTimeout(id)
    }
    if (fittedRootRef.current !== rootPk && nodes.length <= 1) {
      setView({ tx: 0, ty: 0, scale: 1 })
    }
    return undefined
  }, [fitView, nodes.length, rootNode?.pubkey])

  const zoomBy = useCallback((factor: number, anchorX?: number, anchorY?: number) => {
    setView((prev) => {
      const nextScale = clamp(prev.scale * factor, MIN_SCALE, MAX_SCALE)
      if (Math.abs(nextScale - prev.scale) < 0.0005) return prev
      const ratio = nextScale / prev.scale
      const ax = anchorX ?? 0
      const ay = anchorY ?? 0
      return {
        scale: nextScale,
        tx: ax - (ax - prev.tx) * ratio,
        ty: ay - (ay - prev.ty) * ratio,
      }
    })
  }, [])

  // Smooth cursor-anchored wheel zoom without hijacking outer scroll unintentionally
  useEffect(() => {
    const el = stageRef.current
    if (!el) return
    const onWheel = (e: WheelEvent) => {
      e.preventDefault()
      const rect = el.getBoundingClientRect()
      const ax = e.clientX - rect.left - rect.width / 2
      const ay = e.clientY - rect.top - rect.height / 2
      const factor = e.deltaY < 0 ? 1.12 : 1 / 1.12
      zoomBy(factor, ax, ay)
    }
    el.addEventListener('wheel', onWheel, { passive: false })
    return () => el.removeEventListener('wheel', onWheel)
  }, [zoomBy])

  // Background pan handlers
  const handleStagePointerDown = (e: React.PointerEvent<SVGSVGElement>) => {
    if (e.button !== 0 && e.pointerType === 'mouse') return
    if (nodeDragRef.current) return
    e.currentTarget.setPointerCapture(e.pointerId)
    panStateRef.current = {
      pointerId: e.pointerId,
      startClientX: e.clientX,
      startClientY: e.clientY,
      startTx: view.tx,
      startTy: view.ty,
      moved: 0,
    }
    setIsPanning(true)
  }

  const handleStagePointerMove = (e: React.PointerEvent<SVGSVGElement>) => {
    const drag = nodeDragRef.current
    if (drag && drag.pointerId === e.pointerId) {
      const dx = e.clientX - drag.startClientX
      const dy = e.clientY - drag.startClientY
      drag.moved = Math.max(drag.moved, Math.hypot(dx, dy))
      if (drag.moved >= DRAG_THRESHOLD_PX) {
        onSetNodePosition(
          drag.pubkey,
          drag.startX + dx / view.scale,
          drag.startY + dy / view.scale,
          true
        )
      }
      return
    }

    const pan = panStateRef.current
    if (pan && pan.pointerId === e.pointerId) {
      const dx = e.clientX - pan.startClientX
      const dy = e.clientY - pan.startClientY
      pan.moved = Math.max(pan.moved, Math.hypot(dx, dy))
      setView((prev) => ({
        ...prev,
        tx: pan.startTx + dx,
        ty: pan.startTy + dy,
      }))
    }
  }

  const handleStagePointerUp = (e: React.PointerEvent<SVGSVGElement>) => {
    const drag = nodeDragRef.current
    if (drag && drag.pointerId === e.pointerId) {
      nodeDragRef.current = null
      setDraggingPk(null)
      try {
        e.currentTarget.releasePointerCapture(e.pointerId)
      } catch {
        // ignore if already released
      }
      if (drag.moved < DRAG_THRESHOLD_PX) {
        const now = Date.now()
        const prev = lastClickRef.current
        if (prev && prev.pubkey === drag.pubkey && now - prev.time <= DOUBLE_CLICK_MS) {
          lastClickRef.current = null
          onPlaySound?.('click')
          onToggleExpand(drag.pubkey)
        } else {
          lastClickRef.current = { pubkey: drag.pubkey, time: now }
          onPlaySound?.('click')
          onSelectNode(drag.pubkey)
        }
      }
      return
    }

    const pan = panStateRef.current
    if (pan && pan.pointerId === e.pointerId) {
      panStateRef.current = null
      setIsPanning(false)
      try {
        e.currentTarget.releasePointerCapture(e.pointerId)
      } catch {
        // ignore
      }
      if (pan.moved < DRAG_THRESHOLD_PX) {
        onSelectNode(null)
      }
    }
  }

  const handleNodePointerDown = (
    e: React.PointerEvent<SVGGElement>,
    node: FollowGraphNode
  ) => {
    if (e.button !== 0 && e.pointerType === 'mouse') return
    e.stopPropagation()
    const svgEl = e.currentTarget.ownerSVGElement
    if (svgEl) {
      try {
        svgEl.setPointerCapture(e.pointerId)
      } catch {
        // ignore
      }
    }
    const pk = node.pubkey.toLowerCase()
    nodeDragRef.current = {
      pubkey: pk,
      pointerId: e.pointerId,
      startClientX: e.clientX,
      startClientY: e.clientY,
      startX: node.x,
      startY: node.y,
      moved: 0,
    }
    setDraggingPk(pk)
  }

  const focusPk = (hoveredPk || selectedPubkey)?.toLowerCase() ?? null

  // Track bidirectional edge pairs so mutual follows curve smoothly apart
  const edgePairSet = useMemo(() => {
    const s = new Set<string>()
    for (const e of edges) {
      s.add(`${e.source.toLowerCase()}->${e.target.toLowerCase()}`)
    }
    return s
  }, [edges])

  const connectedToFocus = useMemo(() => {
    if (!focusPk) return null
    const set = new Set<string>([focusPk])
    for (const e of edges) {
      const s = e.source.toLowerCase()
      const t = e.target.toLowerCase()
      if (s === focusPk) set.add(t)
      if (t === focusPk) set.add(s)
    }
    return set
  }, [edges, focusPk])

  const showEmptyRootOverlay =
    rootNode !== null &&
    nodes.length <= 1 &&
    !rootNode.loadingFollows &&
    (rootNode.totalFollowsKnown === 0 || rootNode.expanded)

  return (
    <div
      ref={stageRef}
      data-layout-tick={layoutTick}
      className={`ag-fg-canvas-stage${isPanning ? ' is-panning' : ''}${
        draggingPk ? ' is-dragging-node' : ''
      }`}
    >
      <svg
        className="ag-fg-canvas-svg"
        viewBox={`0 0 ${stageSize.width} ${stageSize.height}`}
        role="img"
        aria-label="Interactive Nostr follow graph canvas"
        onPointerDown={handleStagePointerDown}
        onPointerMove={handleStagePointerMove}
        onPointerUp={handleStagePointerUp}
        onPointerCancel={handleStagePointerUp}
      >
        <defs>
          <marker
            id={`ag-fg-arrow-default-${svgInstanceId}`}
            viewBox="0 0 8 8"
            refX="6.5"
            refY="4"
            markerWidth="5.5"
            markerHeight="5.5"
            orient="auto-start-reverse"
          >
            <path d="M 0 1 L 7 4 L 0 7 z" fill="var(--border-strong, #64748b)" />
          </marker>
          <marker
            id={`ag-fg-arrow-out-${svgInstanceId}`}
            viewBox="0 0 8 8"
            refX="6.5"
            refY="4"
            markerWidth="6"
            markerHeight="6"
            orient="auto-start-reverse"
          >
            <path d="M 0 1 L 7 4 L 0 7 z" fill="#3b82f6" />
          </marker>
          <marker
            id={`ag-fg-arrow-in-${svgInstanceId}`}
            viewBox="0 0 8 8"
            refX="6.5"
            refY="4"
            markerWidth="6"
            markerHeight="6"
            orient="auto-start-reverse"
          >
            <path d="M 0 1 L 7 4 L 0 7 z" fill="#f59e0b" />
          </marker>

          {nodes.map((node) => {
            const pk = node.pubkey.toLowerCase()
            const r = getNodeRadius(node, highlightShared)
            return (
              <clipPath key={pk} id={`ag-fg-clip-${svgInstanceId}-${pk}`}>
                <circle cx={node.x} cy={node.y} r={Math.max(6, r - 2.4)} />
              </clipPath>
            )
          })}
        </defs>

        <g
          transform={`translate(${(stageSize.width / 2 + view.tx).toFixed(1)} ${(
            stageSize.height / 2 +
            view.ty
          ).toFixed(1)}) scale(${view.scale.toFixed(4)})`}
        >
          {/* Directed Curved Follow Edges */}
          <g className="ag-fg-edges-layer">
            {edges.map((edge) => {
              const sPk = edge.source.toLowerCase()
              const tPk = edge.target.toLowerCase()
              const from = nodeByPk.get(sPk)
              const to = nodeByPk.get(tPk)
              if (!from || !to) return null

              const r1 = getNodeRadius(from, highlightShared)
              const r2 = getNodeRadius(to, highlightShared)
              const isMutual = edgePairSet.has(`${tPk}->${sPk}`)
              const bend = isMutual ? 18 : 10
              const d = makeDirectedArcPath(from.x, from.y, r1, to.x, to.y, r2, bend)
              if (!d) return null

              const isOutgoing = focusPk !== null && sPk === focusPk
              const isIncoming = focusPk !== null && tPk === focusPk
              const isUnrelated = focusPk !== null && !isOutgoing && !isIncoming

              const stroke = isOutgoing
                ? '#3b82f6'
                : isIncoming
                  ? '#f59e0b'
                  : 'var(--border-strong, #64748b)'
              const strokeOpacity = isUnrelated ? 0.14 : isOutgoing || isIncoming ? 0.92 : 0.42
              const strokeWidth = isOutgoing || isIncoming ? 2 : 1.2
              const markerId = isOutgoing
                ? `ag-fg-arrow-out-${svgInstanceId}`
                : isIncoming
                  ? `ag-fg-arrow-in-${svgInstanceId}`
                  : `ag-fg-arrow-default-${svgInstanceId}`

              return (
                <path
                  key={edge.id}
                  d={d}
                  fill="none"
                  stroke={stroke}
                  strokeWidth={strokeWidth}
                  strokeOpacity={strokeOpacity}
                  strokeLinecap="round"
                  markerEnd={`url(#${markerId})`}
                  className={`ag-fg-edge${isOutgoing ? ' is-out' : ''}${
                    isIncoming ? ' is-in' : ''
                  }`}
                />
              )
            })}
          </g>

          {/* Interactive Person Nodes */}
          <g className="ag-fg-nodes-layer">
            {nodes.map((node) => {
              const pk = node.pubkey.toLowerCase()
              const profile = agora.profilesByPubkey[pk]
              const isSelf = pk === agora.myPubkey.toLowerCase()
              const displayName = isSelf ? 'You' : getProfileDisplayName(profile, pk)
              const shortLabel =
                displayName.length > 13 ? `${displayName.slice(0, 12)}…` : displayName
              const avatarSrc = safePictures[pk] || identiconDataUrl(pk || 'anon')
              const r = getNodeRadius(node, highlightShared)

              const isSelected = selectedPubkey?.toLowerCase() === pk
              const isHovered = hoveredPk === pk
              const isSharedBridge = highlightShared && !node.isRoot && node.inDegree >= 2
              const alreadyFollowing = !isSelf && agora.isFollowing(pk)
              const dimmedByFollowing =
                hideFollowing &&
                !node.isRoot &&
                alreadyFollowing &&
                !isSelected &&
                !isHovered &&
                !node.expanded
              const dimmedByFocus =
                connectedToFocus !== null && !connectedToFocus.has(pk) && !isSelected

              const opacity = dimmedByFollowing ? 0.26 : dimmedByFocus ? 0.42 : 1

              const ringColor = node.isRoot
                ? 'var(--accent, #22c55e)'
                : isSharedBridge
                  ? '#f59e0b'
                  : node.expanded
                    ? '#6366f1'
                    : 'var(--border-strong, #64748b)'

              const stateDesc = [
                node.isRoot ? 'root' : null,
                node.expanded ? 'expanded' : null,
                isSharedBridge ? `followed by ${node.inDegree} in graph` : null,
                alreadyFollowing ? 'following' : null,
              ]
                .filter(Boolean)
                .join(', ')

              return (
                <g
                  key={pk}
                  role="button"
                  tabIndex={0}
                  aria-label={`${displayName}${stateDesc ? ` (${stateDesc})` : ''}`}
                  aria-pressed={isSelected}
                  className={`ag-fg-node${node.isRoot ? ' is-root' : ''}${
                    node.expanded ? ' is-expanded' : ''
                  }${isSharedBridge ? ' is-shared' : ''}${isSelected ? ' is-selected' : ''}${
                    node.loadingFollows ? ' is-loading' : ''
                  }`}
                  style={{ opacity, cursor: draggingPk === pk ? 'grabbing' : 'grab' }}
                  onPointerDown={(e) => handleNodePointerDown(e, node)}
                  onMouseEnter={() => setHoveredPk(pk)}
                  onMouseLeave={() => setHoveredPk((cur) => (cur === pk ? null : cur))}
                  onFocus={() => setHoveredPk(pk)}
                  onBlur={() => setHoveredPk((cur) => (cur === pk ? null : cur))}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter' && e.shiftKey) {
                      e.preventDefault()
                      onPlaySound?.('click')
                      onToggleExpand(pk)
                    } else if (e.key === 'Enter' || e.key === ' ') {
                      e.preventDefault()
                      onPlaySound?.('click')
                      onSelectNode(pk)
                    } else if (e.key === 'e' || e.key === 'E') {
                      e.preventDefault()
                      onPlaySound?.('click')
                      onToggleExpand(pk)
                    }
                  }}
                >
                  {/* Root bright halo */}
                  {node.isRoot && (
                    <circle
                      cx={node.x}
                      cy={node.y}
                      r={r + 5}
                      fill="none"
                      stroke="var(--accent, #22c55e)"
                      strokeWidth={2}
                      strokeOpacity={0.38}
                    />
                  )}

                  {/* Selected crisp outer halo */}
                  {isSelected && (
                    <circle
                      cx={node.x}
                      cy={node.y}
                      r={r + (node.isRoot ? 8.5 : 5.5)}
                      fill="none"
                      stroke="var(--accent, #22c55e)"
                      strokeWidth={2.2}
                      strokeOpacity={0.95}
                    />
                  )}

                  {/* Loading animated dashed spinner ring */}
                  {node.loadingFollows && (
                    <circle
                      cx={node.x}
                      cy={node.y}
                      r={r + 4.5}
                      fill="none"
                      stroke="var(--accent, #22c55e)"
                      strokeWidth={2}
                      strokeDasharray="6 4"
                      className="ag-fg-node-spinner"
                      style={{ transformOrigin: `${node.x}px ${node.y}px` }}
                    />
                  )}

                  {/* Node Avatar Circle */}
                  <circle
                    cx={node.x}
                    cy={node.y}
                    r={r}
                    fill="var(--bg-elevated, #12171a)"
                    stroke={ringColor}
                    strokeWidth={node.isRoot ? 2.8 : node.expanded || isSharedBridge ? 2.3 : 1.6}
                  />
                  <image
                    href={avatarSrc}
                    x={node.x - (r - 2.4)}
                    y={node.y - (r - 2.4)}
                    width={(r - 2.4) * 2}
                    height={(r - 2.4) * 2}
                    preserveAspectRatio="xMidYMid slice"
                    clipPath={`url(#ag-fg-clip-${svgInstanceId}-${pk})`}
                  />

                  {/* Shared bridge ×N badge */}
                  {isSharedBridge && (
                    <g
                      className="ag-fg-shared-badge"
                      transform={`translate(${(node.x + r * 0.74).toFixed(1)}, ${(
                        node.y -
                        r * 0.74
                      ).toFixed(1)})`}
                    >
                      <rect
                        x={-11}
                        y={-8}
                        width={22}
                        height={15}
                        rx={7.5}
                        fill="#f59e0b"
                        stroke="var(--bg-canvas, #0b0e11)"
                        strokeWidth={1.6}
                      />
                      <text
                        x={0}
                        y={3.2}
                        textAnchor="middle"
                        className="ag-fg-shared-badge-text"
                      >
                        ×{node.inDegree}
                      </text>
                    </g>
                  )}

                  {/* Crisp Haloed Label */}
                  <text
                    x={node.x}
                    y={node.y + r + 13}
                    textAnchor="middle"
                    className={`ag-fg-node-label${isSelected || node.isRoot ? ' is-strong' : ''}`}
                  >
                    {shortLabel}
                  </text>
                </g>
              )
            })}
          </g>
        </g>
      </svg>

      {/* Floating Zoom & Fit Toolbar */}
      <div className="ag-fg-canvas-controls" role="group" aria-label="Graph zoom controls">
        <button
          type="button"
          className="ag-fg-zoom-btn"
          onClick={() => {
            onPlaySound?.('click')
            zoomBy(1.25)
          }}
          aria-label="Zoom in"
          title="Zoom in"
        >
          <Plus size={14} />
        </button>
        <button
          type="button"
          className="ag-fg-zoom-btn"
          onClick={() => {
            onPlaySound?.('click')
            zoomBy(1 / 1.25)
          }}
          aria-label="Zoom out"
          title="Zoom out"
        >
          <Minus size={14} />
        </button>
        <button
          type="button"
          className="ag-fg-zoom-btn"
          onClick={() => {
            onPlaySound?.('click')
            fitView()
          }}
          aria-label="Fit graph to view"
          title="Fit View"
        >
          <Maximize2 size={13} />
        </button>
      </div>

      {/* Concise Floating Legend */}
      <div className="ag-fg-canvas-legend" aria-label="Graph legend">
        <span className="ag-fg-legend-item">
          <span className="ag-fg-legend-dot is-root" aria-hidden="true" />
          <span>Root</span>
        </span>
        <span className="ag-fg-legend-item">
          <span className="ag-fg-legend-dot is-expanded" aria-hidden="true" />
          <span>Expanded</span>
        </span>
        <span className="ag-fg-legend-item">
          <span className="ag-fg-legend-dot is-shared" aria-hidden="true" />
          <span>Shared (2+)</span>
        </span>
        <span className="ag-fg-legend-tip">Double-click to expand</span>
      </div>

      {/* Friendly Empty Overlay when Root Has 0 Follows */}
      {showEmptyRootOverlay && (
        <div className="ag-fg-empty-overlay" role="status">
          <Compass size={18} aria-hidden="true" />
          <p>
            No follows on this account yet — search any name or paste an <code>npub</code> above to
            explore their follow graph!
          </p>
        </div>
      )}
    </div>
  )
}

export default FollowGraphCanvas
