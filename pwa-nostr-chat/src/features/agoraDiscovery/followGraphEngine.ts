import type { Event as NostrEvent } from 'nostr-tools'
import type { AgoraEngine, AgoraNote } from '../../types/agora.ts'
import {
  AGORA_SEARCH_RELAYS,
  AGORA_SOCIAL_RELAYS,
  KIND_AGORA_FOLLOW_LIST,
  KIND_AGORA_NOTE,
  KIND_AGORA_PROFILE,
  isHex64,
  parseAgoraJumpTarget,
  parseAgoraNote,
  parseAgoraProfile,
  parseFollowList,
} from '../../lib/agoraProtocol.ts'
import { verifyEventCached } from '../../lib/bitchatProtocol.ts'
import { decodePubkeyInput } from '../../lib/identity.ts'
import type {
  FollowGraphEdge,
  FollowGraphNode,
  FollowGraphSearchMatch,
} from './types.ts'

export const FOLLOW_PAGE_SIZE = 12
export const MAX_SHOWN_PER_NODE = 60
export const MAX_GRAPH_NODES = 140

export const EDGE_REST_LENGTH = 135
export const LAYOUT_DAMPING = 0.78
export const LAYOUT_SETTLE_ENERGY = 0.08

const MIN_NODE_SEPARATION = 88
const MAX_STEP_PX = 28

export function buildFollowEdgeId(source: string, target: string): string {
  return `${source}->${target}`
}

export function createRootGraphNode(pubkey: string): FollowGraphNode {
  return {
    pubkey: pubkey.toLowerCase(),
    x: 0,
    y: 0,
    vx: 0,
    vy: 0,
    pinned: true,
    isRoot: true,
    depth: 0,
    expanded: false,
    loadingFollows: false,
    totalFollowsKnown: null,
    shownFollowsCount: 0,
    inDegree: 0,
    outDegree: 0,
  }
}

/**
 * Recomputes `inDegree`, `outDegree`, and shortest BFS `depth` from `rootPubkey`.
 */
export function syncGraphMetrics(
  nodes: readonly FollowGraphNode[],
  edges: readonly FollowGraphEdge[],
  rootPubkey: string
): FollowGraphNode[] {
  const root = rootPubkey.toLowerCase()
  const inMap = new Map<string, number>()
  const outMap = new Map<string, number>()
  const adj = new Map<string, string[]>()

  for (const e of edges) {
    outMap.set(e.source, (outMap.get(e.source) ?? 0) + 1)
    inMap.set(e.target, (inMap.get(e.target) ?? 0) + 1)
    const list = adj.get(e.source)
    if (list) list.push(e.target)
    else adj.set(e.source, [e.target])
  }

  // BFS depth from root
  const depthMap = new Map<string, number>([[root, 0]])
  const queue: string[] = [root]
  while (queue.length > 0) {
    const cur = queue.shift()!
    const curDepth = depthMap.get(cur) ?? 0
    const nexts = adj.get(cur)
    if (!nexts) continue
    for (const nxt of nexts) {
      if (!depthMap.has(nxt)) {
        depthMap.set(nxt, curDepth + 1)
        queue.push(nxt)
      }
    }
  }

  return nodes.map((n) => ({
    ...n,
    isRoot: n.pubkey === root,
    depth: depthMap.get(n.pubkey) ?? n.depth,
    inDegree: inMap.get(n.pubkey) ?? 0,
    outDegree: outMap.get(n.pubkey) ?? 0,
    shownFollowsCount: outMap.get(n.pubkey) ?? 0,
  }))
}

export interface SpawnFollowPageResult {
  nodes: FollowGraphNode[]
  edges: FollowGraphEdge[]
  newlyAddedPubkeys: string[]
  addedEdgesCount: number
}

/**
 * Pure pagination helper: appends up to `pageSize` (default 12) follows for `sourcePubkey`,
 * reusing any already-present node to form cross-link edges (boosting `inDegree`),
 * and placing newly spawned nodes gently outward along the radial vector from `(0, 0)`.
 */
export function spawnFollowPage(params: {
  nodes: readonly FollowGraphNode[]
  edges: readonly FollowGraphEdge[]
  rootPubkey: string
  sourcePubkey: string
  allFollows: readonly string[]
  blockedSet?: ReadonlySet<string>
  pageSize?: number
  maxShownPerNode?: number
  maxGraphNodes?: number
}): SpawnFollowPageResult {
  const sourcePk = params.sourcePubkey.toLowerCase()
  const rootPk = params.rootPubkey.toLowerCase()
  const pageSize = params.pageSize ?? FOLLOW_PAGE_SIZE
  const maxShown = params.maxShownPerNode ?? MAX_SHOWN_PER_NODE
  const maxNodes = params.maxGraphNodes ?? MAX_GRAPH_NODES
  const blocked = params.blockedSet

  const nextNodes = params.nodes.map((n) => ({ ...n }))
  const nextEdges = params.edges.map((e) => ({ ...e }))

  const nodeByPk = new Map<string, FollowGraphNode>()
  for (const n of nextNodes) nodeByPk.set(n.pubkey, n)

  const sourceNode = nodeByPk.get(sourcePk)
  if (!sourceNode) {
    return {
      nodes: nextNodes,
      edges: nextEdges,
      newlyAddedPubkeys: [],
      addedEdgesCount: 0,
    }
  }

  // Deduplicate & sanitize follow list
  const cleanFollows: string[] = []
  const seenFollows = new Set<string>()
  for (const raw of params.allFollows) {
    if (!isHex64(raw)) continue
    const lower = raw.toLowerCase()
    if (lower === sourcePk || blocked?.has(lower) || seenFollows.has(lower)) continue
    seenFollows.add(lower)
    cleanFollows.push(lower)
  }

  const existingOutgoing = new Set<string>()
  const existingEdgeIds = new Set<string>()
  for (const e of nextEdges) {
    existingEdgeIds.add(e.id)
    if (e.source === sourcePk) {
      existingOutgoing.add(e.target)
    }
  }

  const remainingForNode = Math.max(0, maxShown - existingOutgoing.size)
  const batchBudget = Math.min(pageSize, remainingForNode)

  const candidatesToLink: string[] = []
  let newNodesPlanned = 0
  for (const targetPk of cleanFollows) {
    if (candidatesToLink.length >= batchBudget) break
    if (existingOutgoing.has(targetPk)) continue
    const alreadyExists = nodeByPk.has(targetPk)
    if (!alreadyExists && nextNodes.length + newNodesPlanned >= maxNodes) {
      continue
    }
    candidatesToLink.push(targetPk)
    if (!alreadyExists) newNodesPlanned += 1
  }

  const toSpawn = candidatesToLink.filter((pk) => !nodeByPk.has(pk))
  const newlyAddedPubkeys: string[] = []
  let addedEdgesCount = 0

  // Compute radial spawn geometry so newly expanded children fan cleanly outward
  const baseAngle =
    sourceNode.isRoot || (Math.abs(sourceNode.x) < 1 && Math.abs(sourceNode.y) < 1)
      ? -Math.PI / 2 + (existingOutgoing.size > 0 ? existingOutgoing.size * 0.42 : Math.PI / Math.max(2, toSpawn.length))
      : Math.atan2(sourceNode.y, sourceNode.x)
  const isFullRing = sourceNode.isRoot && existingOutgoing.size === 0
  const fanSpread = isFullRing
    ? Math.PI * 2
    : Math.min(Math.PI * 1.25, Math.max(0.65, toSpawn.length * 0.32))

  let spawnIdx = 0
  for (const targetPk of candidatesToLink) {
    if (!nodeByPk.has(targetPk)) {
      const count = Math.max(1, toSpawn.length)
      const angle = isFullRing
        ? baseAngle + (spawnIdx / count) * Math.PI * 2
        : count === 1
          ? baseAngle
          : baseAngle - fanSpread / 2 + (spawnIdx / (count - 1)) * fanSpread
      const radius = EDGE_REST_LENGTH * (0.94 + (spawnIdx % 2) * 0.14)
      const created: FollowGraphNode = {
        pubkey: targetPk,
        x: sourceNode.x + Math.cos(angle) * radius,
        y: sourceNode.y + Math.sin(angle) * radius,
        vx: 0,
        vy: 0,
        pinned: false,
        isRoot: false,
        depth: sourceNode.depth + 1,
        expanded: false,
        loadingFollows: false,
        totalFollowsKnown: null,
        shownFollowsCount: 0,
        inDegree: 0,
        outDegree: 0,
      }
      nextNodes.push(created)
      nodeByPk.set(targetPk, created)
      newlyAddedPubkeys.push(targetPk)
      spawnIdx += 1
    }

    const eid = buildFollowEdgeId(sourcePk, targetPk)
    if (!existingEdgeIds.has(eid)) {
      existingEdgeIds.add(eid)
      nextEdges.push({ id: eid, source: sourcePk, target: targetPk })
      addedEdgesCount += 1
    }
  }

  sourceNode.expanded = true
  sourceNode.loadingFollows = false
  sourceNode.totalFollowsKnown = cleanFollows.length

  const syncedNodes = syncGraphMetrics(nextNodes, nextEdges, rootPk)
  return {
    nodes: syncedNodes,
    edges: nextEdges,
    newlyAddedPubkeys,
    addedEdgesCount,
  }
}

/**
 * Collapses `sourcePubkey`: removes its outgoing follow edges and prunes any
 * non-root nodes that are no longer reachable from `rootPubkey` via directed BFS.
 */
export function collapseNodeInGraph(
  nodes: readonly FollowGraphNode[],
  edges: readonly FollowGraphEdge[],
  sourcePubkey: string,
  rootPubkey: string
): { nodes: FollowGraphNode[]; edges: FollowGraphEdge[] } {
  const sourcePk = sourcePubkey.toLowerCase()
  const rootPk = rootPubkey.toLowerCase()

  const survivingEdges = edges.filter((e) => e.source !== sourcePk)

  // Directed BFS from root over surviving edges
  const adj = new Map<string, string[]>()
  for (const e of survivingEdges) {
    const list = adj.get(e.source)
    if (list) list.push(e.target)
    else adj.set(e.source, [e.target])
  }

  const reachable = new Set<string>([rootPk])
  const queue: string[] = [rootPk]
  while (queue.length > 0) {
    const cur = queue.shift()!
    const nexts = adj.get(cur)
    if (!nexts) continue
    for (const nxt of nexts) {
      if (!reachable.has(nxt)) {
        reachable.add(nxt)
        queue.push(nxt)
      }
    }
  }

  const prunedEdges = survivingEdges.filter(
    (e) => reachable.has(e.source) && reachable.has(e.target)
  )
  const prunedNodes = nodes
    .filter((n) => reachable.has(n.pubkey))
    .map((n) =>
      n.pubkey === sourcePk
        ? { ...n, expanded: false, loadingFollows: false, shownFollowsCount: 0 }
        : { ...n }
    )

  return {
    nodes: syncGraphMetrics(prunedNodes, prunedEdges, rootPk),
    edges: prunedEdges,
  }
}

/**
 * Pure 2D damped force-directed layout step.
 * - Center-pins root at `(0, 0)` and respects `node.pinned`
 * - Coulomb repulsion with minimum separation so avatars never collide
 * - Hooke spring along edges (`restLength = 135`)
 * - Mild origin gravity + velocity damping (`0.78`)
 * Returns total kinetic energy (`sum(vx^2 + vy^2)`) so animation loops auto-halt at 0% idle CPU.
 */
export function stepFollowGraphLayout(
  nodes: FollowGraphNode[],
  edges: readonly FollowGraphEdge[]
): number {
  const count = nodes.length
  if (count <= 1) {
    if (count === 1 && nodes[0].isRoot) {
      nodes[0].x = 0
      nodes[0].y = 0
      nodes[0].vx = 0
      nodes[0].vy = 0
    }
    return 0
  }

  const fx = new Float64Array(count)
  const fy = new Float64Array(count)
  const indexByPk = new Map<string, number>()

  for (let i = 0; i < count; i += 1) {
    const n = nodes[i]
    indexByPk.set(n.pubkey, i)
    if (n.isRoot) {
      n.x = 0
      n.y = 0
      n.vx = 0
      n.vy = 0
    }
  }

  // 1. Pairwise Coulomb repulsion + hard-core avatar overlap separation
  for (let i = 0; i < count; i += 1) {
    const a = nodes[i]
    for (let j = i + 1; j < count; j += 1) {
      const b = nodes[j]
      let dx = b.x - a.x
      let dy = b.y - a.y
      let distSq = dx * dx + dy * dy
      if (distSq < 1) {
        const angle = ((i * 7 + j * 13) % 360) * (Math.PI / 180)
        dx = Math.cos(angle)
        dy = Math.sin(angle)
        distSq = 1
      }
      const dist = Math.sqrt(distSq)
      let force = 11500 / Math.max(distSq, 900)
      if (dist < MIN_NODE_SEPARATION) {
        force += (MIN_NODE_SEPARATION - dist) * 0.28
      }
      const ux = dx / dist
      const uy = dy / dist
      const pushX = ux * force
      const pushY = uy * force
      fx[i] -= pushX
      fy[i] -= pushY
      fx[j] += pushX
      fy[j] += pushY
    }
  }

  // 2. Hooke springs along directed follow edges
  for (const edge of edges) {
    const si = indexByPk.get(edge.source)
    const ti = indexByPk.get(edge.target)
    if (si === undefined || ti === undefined || si === ti) continue
    const a = nodes[si]
    const b = nodes[ti]
    const dx = b.x - a.x
    const dy = b.y - a.y
    const dist = Math.sqrt(dx * dx + dy * dy) || 1
    const dynamicRest =
      a.outDegree > 16 ? EDGE_REST_LENGTH + Math.min(45, (a.outDegree - 16) * 2.2) : EDGE_REST_LENGTH
    const pull = (dist - dynamicRest) * 0.045
    const ux = dx / dist
    const uy = dy / dist
    fx[si] += ux * pull
    fy[si] += uy * pull
    fx[ti] -= ux * pull
    fy[ti] -= uy * pull
  }

  // 3. Mild radial centering gravity + velocity damping + integration
  let kineticEnergy = 0
  for (let i = 0; i < count; i += 1) {
    const n = nodes[i]
    if (n.isRoot || n.pinned) {
      n.vx = 0
      n.vy = 0
      continue
    }

    fx[i] -= n.x * 0.0075
    fy[i] -= n.y * 0.0075

    let vx = (n.vx + fx[i]) * LAYOUT_DAMPING
    let vy = (n.vy + fy[i]) * LAYOUT_DAMPING
    const speed = Math.sqrt(vx * vx + vy * vy)
    if (speed > MAX_STEP_PX) {
      const scale = MAX_STEP_PX / speed
      vx *= scale
      vy *= scale
    }

    n.vx = vx
    n.vy = vy
    n.x += vx
    n.y += vy
    kineticEnergy += vx * vx + vy * vy
  }

  return kineticEnergy
}

function resolveAuthorRelays(agora: AgoraEngine, pubkey: string): string[] {
  const cached = agora.authorRelaysByPubkey[pubkey]
  const out = new Set<string>()
  if (cached) {
    for (const r of cached.write.slice(0, 3)) out.add(r)
    for (const r of cached.all.slice(0, 2)) out.add(r)
  }
  for (const r of agora.socialRelays) out.add(r)
  for (const r of AGORA_SOCIAL_RELAYS) out.add(r)
  return Array.from(out).slice(0, 8)
}

/**
 * Just-in-time single-node `kind: 3` follow fetcher.
 * Zero pre-crawling: fetches ONLY the requested pubkey's contact list on demand.
 */
export async function fetchFollowsJustInTime(
  agora: AgoraEngine,
  pubkey: string,
  blockedSet?: ReadonlySet<string>
): Promise<string[]> {
  if (!isHex64(pubkey)) return []
  const pk = pubkey.toLowerCase()

  if (pk === agora.myPubkey.toLowerCase() && agora.followingPubkeys.length > 0) {
    const seen = new Set<string>()
    const out: string[] = []
    for (const raw of agora.followingPubkeys) {
      if (!isHex64(raw)) continue
      const lower = raw.toLowerCase()
      if (lower === pk || blockedSet?.has(lower) || seen.has(lower)) continue
      seen.add(lower)
      out.push(lower)
    }
    return out
  }

  const relays = resolveAuthorRelays(agora, pk)
  let bestEvent: NostrEvent | null = null

  const { promise } = agora.queryRelaysOneShot(
    'fg-follows',
    relays,
    [{ kinds: [KIND_AGORA_FOLLOW_LIST], authors: [pk], limit: 2 }],
    {
      timeoutMs: 3200,
      targetEose: Math.min(2, relays.length),
      onEvent: (ev) => {
        if (!verifyEventCached(ev)) return
        if (ev.kind !== KIND_AGORA_FOLLOW_LIST || ev.pubkey.toLowerCase() !== pk) return
        if (!bestEvent || ev.created_at > bestEvent.created_at) {
          bestEvent = ev
        }
      },
    }
  )

  await promise
  if (!bestEvent) return []
  const parsed = parseFollowList(bestEvent)
  if (!parsed) return []

  const seen = new Set<string>()
  const out: string[] = []
  for (const raw of parsed.pubkeys) {
    if (!isHex64(raw)) continue
    const lower = raw.toLowerCase()
    if (lower === pk || blockedSet?.has(lower) || seen.has(lower)) continue
    seen.add(lower)
    out.push(lower)
  }
  return out
}

/**
 * Just-in-time single-node `kind: 1` sample post fetcher (invoked ONLY when clicking a node).
 * Returns up to 3 latest original non-reply notes (falling back to all notes if 0 originals).
 */
export async function fetchSamplePostsJustInTime(
  agora: AgoraEngine,
  pubkey: string
): Promise<AgoraNote[]> {
  if (!isHex64(pubkey)) return []
  const pk = pubkey.toLowerCase()
  const relays = resolveAuthorRelays(agora, pk)

  const byId = new Map<string, AgoraNote>()
  for (const existing of Object.values(agora.notesById)) {
    if (existing.pubkey === pk) {
      byId.set(existing.id, existing)
    }
  }

  const { promise } = agora.queryRelaysOneShot(
    'fg-samples',
    relays,
    [{ kinds: [KIND_AGORA_NOTE], authors: [pk], limit: 16 }],
    {
      timeoutMs: 3000,
      targetEose: Math.min(2, relays.length),
      onEvent: (ev) => {
        if (!verifyEventCached(ev)) return
        if (ev.kind !== KIND_AGORA_NOTE || ev.pubkey.toLowerCase() !== pk) return
        const note = parseAgoraNote(ev)
        if (note && !byId.has(note.id)) {
          byId.set(note.id, note)
        }
      },
    }
  )

  await promise
  const all = Array.from(byId.values()).sort((a, b) => b.createdAt - a.createdAt)
  const originals = all.filter((n) => !n.isReply)
  return (originals.length > 0 ? originals : all).slice(0, 3)
}

/**
 * Instant local search over cached Agora profiles for the "Start from anyone…" dropdown.
 */
export function searchCachedProfiles(
  agora: AgoraEngine,
  query: string,
  blockedSet?: ReadonlySet<string>
): FollowGraphSearchMatch[] {
  const q = query.trim().toLowerCase().replace(/^@+/, '')
  if (!q) return []

  const ranked: Array<{ match: FollowGraphSearchMatch; score: number }> = []
  for (const prof of Object.values(agora.profilesByPubkey)) {
    if (blockedSet?.has(prof.pubkey)) continue
    const displayName = (prof.displayName || prof.name || '').trim()
    const nameLower = (prof.name || '').toLowerCase()
    const displayLower = displayName.toLowerCase()
    const nip05Lower = (prof.nip05 || '').toLowerCase()
    const pkLower = prof.pubkey.toLowerCase()

    let score = 0
    if (displayLower === q || nameLower === q || nip05Lower === q) score = 100
    else if (
      displayLower.startsWith(q) ||
      nameLower.startsWith(q) ||
      nip05Lower.startsWith(q)
    ) {
      score = 70
    } else if (
      displayLower.includes(q) ||
      nameLower.includes(q) ||
      nip05Lower.includes(q) ||
      pkLower.startsWith(q)
    ) {
      score = 40
    } else {
      continue
    }

    const following = agora.isFollowing(prof.pubkey)
    if (following) score += 12
    if (prof.picture) score += 4

    ranked.push({
      score,
      match: {
        pubkey: pkLower,
        displayName: displayName || `anon${pkLower.slice(-4)}`,
        ...(prof.nip05 ? { nip05: prof.nip05 } : {}),
        ...(prof.picture ? { picture: prof.picture } : {}),
        isFollowing: following,
      },
    })
  }

  return ranked
    .sort((a, b) => b.score - a.score || a.match.displayName.localeCompare(b.match.displayName))
    .slice(0, 10)
    .map((r) => r.match)
}

/**
 * Resolves `npub1…`, `nprofile1…`, 64-hex pubkey, cached displayName/nip05,
 * or falls back to a quick one-shot `kind: 0` NIP-50 profile search.
 */
export async function resolveProfileInput(
  agora: AgoraEngine,
  raw: string,
  blockedSet?: ReadonlySet<string>
): Promise<string | null> {
  const trimmed = raw.trim()
  if (!trimmed) return null

  // 1. Direct NIP-19 (`npub1…` / `nprofile1…`) or 64-hex pubkey
  const jump = parseAgoraJumpTarget(trimmed)
  if (jump && jump.kind === 'profile' && isHex64(jump.pubkey)) {
    const pk = jump.pubkey.toLowerCase()
    return blockedSet?.has(pk) ? null : pk
  }
  const decoded = decodePubkeyInput(trimmed)
  if (decoded && isHex64(decoded)) {
    const pk = decoded.toLowerCase()
    return blockedSet?.has(pk) ? null : pk
  }

  // 2. Cached profile match (displayName / name / nip05)
  const localMatches = searchCachedProfiles(agora, trimmed, blockedSet)
  if (localMatches.length > 0) {
    return localMatches[0].pubkey
  }

  // 3. Fallback quick NIP-50 `kind: 0` profile search across search relays
  const cleanSearch = trimmed.replace(/^@+/, '').trim()
  if (cleanSearch.length < 2) return null

  const relays = Array.from(new Set([...AGORA_SEARCH_RELAYS, ...agora.socialRelays])).slice(0, 6)
  let bestPubkey: string | null = null
  let bestUpdatedAt = -1

  const { promise } = agora.queryRelaysOneShot(
    'fg-search-prof',
    relays,
    [{ kinds: [KIND_AGORA_PROFILE], search: cleanSearch, limit: 8 }],
    {
      timeoutMs: 2800,
      targetEose: Math.min(2, relays.length),
      onEvent: (ev) => {
        if (!verifyEventCached(ev)) return
        const prof = parseAgoraProfile(ev)
        if (!prof || blockedSet?.has(prof.pubkey)) return
        const q = cleanSearch.toLowerCase()
        const matchesQuery =
          prof.displayName?.toLowerCase().includes(q) ||
          prof.name?.toLowerCase().includes(q) ||
          prof.nip05?.toLowerCase().includes(q)
        if (!matchesQuery) return
        if (prof.updatedAt > bestUpdatedAt) {
          bestUpdatedAt = prof.updatedAt
          bestPubkey = prof.pubkey
        }
      },
    }
  )

  await promise
  if (bestPubkey) {
    agora.ensureProfiles([bestPubkey])
  }
  return bestPubkey
}
