import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type { AgnostrEngine } from '../../types/protocol.ts'
import { isHex64 } from '../../lib/agoraProtocol.ts'
import {
  FOLLOW_PAGE_SIZE,
  LAYOUT_SETTLE_ENERGY,
  MAX_GRAPH_NODES,
  MAX_SHOWN_PER_NODE,
  collapseNodeInGraph,
  createRootGraphNode,
  fetchFollowsJustInTime,
  fetchSamplePostsJustInTime,
  resolveProfileInput,
  searchCachedProfiles,
  spawnFollowPage,
  stepFollowGraphLayout,
} from './followGraphEngine.ts'
import type {
  FollowGraphController,
  FollowGraphEdge,
  FollowGraphNode,
  FollowGraphSearchMatch,
  NodeSamplePostsState,
} from './types.ts'

export interface UseFollowGraphOptions {
  engine: AgnostrEngine
  initialRootPubkey?: string | null
}

const IDLE_SAMPLES: NodeSamplePostsState = {
  status: 'idle',
  notes: [],
}

const MAX_LAYOUT_FRAMES = 180

export function useFollowGraph(options: UseFollowGraphOptions): FollowGraphController {
  const { engine, initialRootPubkey } = options
  const { agora } = engine
  const myPubkey = agora.myPubkey.toLowerCase()

  const initialStart =
    initialRootPubkey && isHex64(initialRootPubkey)
      ? initialRootPubkey.toLowerCase()
      : myPubkey

  const [rootPubkey, setRootPubkey] = useState<string>(initialStart)
  const [breadcrumbs, setBreadcrumbs] = useState<string[]>([initialStart])
  const [nodes, setNodes] = useState<FollowGraphNode[]>(() => [createRootGraphNode(initialStart)])
  const [edges, setEdges] = useState<FollowGraphEdge[]>([])
  const [selectedPubkey, setSelectedPubkey] = useState<string | null>(initialStart)
  const [selectedSamplePosts, setSelectedSamplePosts] =
    useState<NodeSamplePostsState>(IDLE_SAMPLES)
  const [hideFollowing, setHideFollowing] = useState<boolean>(false)
  const [highlightShared, setHighlightShared] = useState<boolean>(true)
  const [layoutTick, setLayoutTick] = useState<number>(0)

  const blockedSet = useMemo(
    () => new Set(engine.blockedPubkeys.map((pk) => pk.toLowerCase())),
    [engine.blockedPubkeys]
  )

  // Stable refs for async handlers and rAF physics loop
  const agoraRef = useRef(agora)
  agoraRef.current = agora
  const myPubkeyRef = useRef(myPubkey)
  myPubkeyRef.current = myPubkey
  const blockedSetRef = useRef(blockedSet)
  blockedSetRef.current = blockedSet

  const rootPubkeyRef = useRef(rootPubkey)
  rootPubkeyRef.current = rootPubkey
  const breadcrumbsRef = useRef(breadcrumbs)
  breadcrumbsRef.current = breadcrumbs
  const nodesRef = useRef<FollowGraphNode[]>(nodes)
  const edgesRef = useRef<FollowGraphEdge[]>(edges)
  const selectedPubkeyRef = useRef<string | null>(selectedPubkey)
  selectedPubkeyRef.current = selectedPubkey

  // Lazy per-session in-memory caches (zero localStorage bloat)
  const followsCacheRef = useRef<Map<string, string[]>>(new Map())
  const samplesCacheRef = useRef<Map<string, NodeSamplePostsState>>(new Map())
  const expandingInFlightRef = useRef<Set<string>>(new Set())
  const samplesInFlightRef = useRef<Set<string>>(new Set())
  const nip05CheckedRef = useRef<Set<string>>(new Set())

  const graphGenRef = useRef(0)
  const mountedRef = useRef(true)
  const rafIdRef = useRef<number | null>(null)
  const rafFramesRef = useRef(0)

  const stopLayoutAnimation = useCallback(() => {
    if (rafIdRef.current !== null) {
      window.cancelAnimationFrame(rafIdRef.current)
      rafIdRef.current = null
    }
    rafFramesRef.current = 0
  }, [])

  const commitGraphState = useCallback(
    (nextNodes: FollowGraphNode[], nextEdges: FollowGraphEdge[]) => {
      nodesRef.current = nextNodes
      edgesRef.current = nextEdges
      setNodes(nextNodes.map((n) => ({ ...n })))
      setEdges(nextEdges)
      setLayoutTick((t) => t + 1)
    },
    []
  )

  const kickLayout = useCallback(() => {
    if (!mountedRef.current) return
    rafFramesRef.current = 0
    if (rafIdRef.current !== null) return

    const tick = () => {
      rafIdRef.current = null
      if (!mountedRef.current) return
      const curNodes = nodesRef.current
      const curEdges = edgesRef.current
      if (curNodes.length <= 1) return

      const energy = stepFollowGraphLayout(curNodes, curEdges)
      rafFramesRef.current += 1
      setNodes(curNodes.map((n) => ({ ...n })))
      setLayoutTick((t) => t + 1)

      if (energy >= LAYOUT_SETTLE_ENERGY && rafFramesRef.current < MAX_LAYOUT_FRAMES) {
        rafIdRef.current = window.requestAnimationFrame(tick)
      }
    }

    rafIdRef.current = window.requestAnimationFrame(tick)
  }, [])

  // Cleanup animation loop & mark unmounted on teardown
  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
      graphGenRef.current += 1
      stopLayoutAnimation()
    }
  }, [stopLayoutAnimation])

  // Lazy sample-post loader + profile/NIP-05 verifier invoked ONLY when a node is selected
  const selectNode = useCallback((pubkey: string | null) => {
    if (!pubkey || !isHex64(pubkey)) {
      selectedPubkeyRef.current = null
      setSelectedPubkey(null)
      setSelectedSamplePosts(IDLE_SAMPLES)
      return
    }

    const pk = pubkey.toLowerCase()
    selectedPubkeyRef.current = pk
    setSelectedPubkey(pk)

    agoraRef.current.ensureProfiles([pk])
    const prof = agoraRef.current.profilesByPubkey[pk]
    if (prof?.nip05) {
      const checkKey = `${pk}:${prof.nip05.trim().toLowerCase()}`
      if (!nip05CheckedRef.current.has(checkKey)) {
        nip05CheckedRef.current.add(checkKey)
        agoraRef.current.ensureNip05Verified(pk, prof.nip05)
      }
    }

    const cached = samplesCacheRef.current.get(pk)
    if (cached && cached.status === 'ready') {
      setSelectedSamplePosts(cached)
      return
    }

    const loadingState: NodeSamplePostsState = { status: 'loading', notes: [] }
    setSelectedSamplePosts(loadingState)

    if (samplesInFlightRef.current.has(pk)) return
    samplesInFlightRef.current.add(pk)

    void fetchSamplePostsJustInTime(agoraRef.current, pk)
      .then((notes) => {
        samplesInFlightRef.current.delete(pk)
        const readyState: NodeSamplePostsState = {
          status: 'ready',
          notes,
          fetchedAt: Date.now(),
        }
        samplesCacheRef.current.set(pk, readyState)
        if (mountedRef.current && selectedPubkeyRef.current === pk) {
          setSelectedSamplePosts(readyState)
        }
      })
      .catch(() => {
        samplesInFlightRef.current.delete(pk)
        const errState: NodeSamplePostsState = { status: 'error', notes: [] }
        if (mountedRef.current && selectedPubkeyRef.current === pk) {
          setSelectedSamplePosts(errState)
        }
      })
  }, [])

  // Trigger NIP-05 verification automatically if the selected node's profile arrives after click
  useEffect(() => {
    if (!selectedPubkey) return
    const prof = agora.profilesByPubkey[selectedPubkey]
    if (!prof?.nip05) return
    const checkKey = `${selectedPubkey}:${prof.nip05.trim().toLowerCase()}`
    if (nip05CheckedRef.current.has(checkKey)) return
    nip05CheckedRef.current.add(checkKey)
    agoraRef.current.ensureNip05Verified(selectedPubkey, prof.nip05)
  }, [selectedPubkey, agora.profilesByPubkey])

  // Just-in-time single-node follow expansion (first 12 follows only!)
  const expandNode = useCallback(
    async (pubkey: string): Promise<void> => {
      if (!isHex64(pubkey)) return
      const pk = pubkey.toLowerCase()
      const existing = nodesRef.current.find((n) => n.pubkey === pk)
      if (!existing || existing.expanded || expandingInFlightRef.current.has(pk)) return

      const gen = graphGenRef.current
      expandingInFlightRef.current.add(pk)

      // Mark node as loading follows immediately
      const loadingNodes = nodesRef.current.map((n) =>
        n.pubkey === pk ? { ...n, loadingFollows: true } : n
      )
      nodesRef.current = loadingNodes
      setNodes(loadingNodes.map((n) => ({ ...n })))

      try {
        let follows = followsCacheRef.current.get(pk)
        if (
          !follows ||
          (pk === myPubkeyRef.current &&
            follows.length === 0 &&
            agoraRef.current.followingPubkeys.length > 0)
        ) {
          follows = await fetchFollowsJustInTime(agoraRef.current, pk, blockedSetRef.current)
          followsCacheRef.current.set(pk, follows)
        }

        if (!mountedRef.current || graphGenRef.current !== gen) return

        const spawned = spawnFollowPage({
          nodes: nodesRef.current,
          edges: edgesRef.current,
          rootPubkey: rootPubkeyRef.current,
          sourcePubkey: pk,
          allFollows: follows,
          blockedSet: blockedSetRef.current,
          pageSize: FOLLOW_PAGE_SIZE,
          maxShownPerNode: MAX_SHOWN_PER_NODE,
          maxGraphNodes: MAX_GRAPH_NODES,
        })

        commitGraphState(spawned.nodes, spawned.edges)
        if (spawned.newlyAddedPubkeys.length > 0) {
          agoraRef.current.ensureProfiles(spawned.newlyAddedPubkeys)
        }
        if (spawned.addedEdgesCount > 0 || spawned.newlyAddedPubkeys.length > 0) {
          kickLayout()
        }
      } finally {
        expandingInFlightRef.current.delete(pk)
        if (mountedRef.current && graphGenRef.current === gen) {
          const cleared = nodesRef.current.map((n) =>
            n.pubkey === pk && n.loadingFollows ? { ...n, loadingFollows: false } : n
          )
          nodesRef.current = cleared
          setNodes(cleared.map((n) => ({ ...n })))
        }
      }
    },
    [commitGraphState, kickLayout]
  )

  // Paginate the next 12 follows from session cache (zero extra relay requests!)
  const loadMoreForNode = useCallback(
    (pubkey: string) => {
      if (!isHex64(pubkey)) return
      const pk = pubkey.toLowerCase()
      const follows = followsCacheRef.current.get(pk)
      if (!follows) {
        void expandNode(pk)
        return
      }

      const spawned = spawnFollowPage({
        nodes: nodesRef.current,
        edges: edgesRef.current,
        rootPubkey: rootPubkeyRef.current,
        sourcePubkey: pk,
        allFollows: follows,
        blockedSet: blockedSetRef.current,
        pageSize: FOLLOW_PAGE_SIZE,
        maxShownPerNode: MAX_SHOWN_PER_NODE,
        maxGraphNodes: MAX_GRAPH_NODES,
      })

      commitGraphState(spawned.nodes, spawned.edges)
      if (spawned.newlyAddedPubkeys.length > 0) {
        agoraRef.current.ensureProfiles(spawned.newlyAddedPubkeys)
      }
      if (spawned.addedEdgesCount > 0 || spawned.newlyAddedPubkeys.length > 0) {
        kickLayout()
      }
    },
    [commitGraphState, expandNode, kickLayout]
  )

  // Collapse a node's outgoing follows & BFS-prune unreachable non-root descendants
  const collapseNode = useCallback(
    (pubkey: string) => {
      if (!isHex64(pubkey)) return
      const pk = pubkey.toLowerCase()
      const collapsed = collapseNodeInGraph(
        nodesRef.current,
        edgesRef.current,
        pk,
        rootPubkeyRef.current
      )
      commitGraphState(collapsed.nodes, collapsed.edges)

      const curSel = selectedPubkeyRef.current
      if (curSel && !collapsed.nodes.some((n) => n.pubkey === curSel)) {
        const fallback = collapsed.nodes.some((n) => n.pubkey === pk)
          ? pk
          : rootPubkeyRef.current
        selectNode(fallback)
      }
      if (collapsed.nodes.length > 1) {
        kickLayout()
      }
    },
    [commitGraphState, kickLayout, selectNode]
  )

  // Reset canvas cleanly around a chosen root node and expand ONLY its first 12 follows
  const resetCanvasToRoot = useCallback(
    async (targetPk: string, nextBreadcrumbs: string[]): Promise<void> => {
      if (!isHex64(targetPk)) return
      const pk = targetPk.toLowerCase()

      stopLayoutAnimation()
      graphGenRef.current += 1
      expandingInFlightRef.current.clear()

      rootPubkeyRef.current = pk
      breadcrumbsRef.current = nextBreadcrumbs
      setRootPubkey(pk)
      setBreadcrumbs(nextBreadcrumbs)

      const rootNode = createRootGraphNode(pk)
      commitGraphState([rootNode], [])
      agoraRef.current.ensureProfiles([pk])
      selectNode(pk)
      await expandNode(pk)
    },
    [commitGraphState, expandNode, selectNode, stopLayoutAnimation]
  )

  // Separate mount/identity initialization from non-null `initialRootPubkey` deep-links
  // so consuming `initialRootPubkey` back to `null` never bounces the graph back to `myPubkey`.
  const initialRootPubkeyRef = useRef<string | null | undefined>(initialRootPubkey)
  initialRootPubkeyRef.current = initialRootPubkey
  const initializedForIdentityRef = useRef<string>('')
  const lastAppliedDeepLinkRef = useRef<string | null>(null)

  useEffect(() => {
    if (!isHex64(myPubkey)) return
    if (initializedForIdentityRef.current === myPubkey) return
    initializedForIdentityRef.current = myPubkey

    const rawDeepLink = initialRootPubkeyRef.current
    const startPk =
      rawDeepLink && isHex64(rawDeepLink) ? rawDeepLink.toLowerCase() : myPubkey
    if (rawDeepLink && isHex64(rawDeepLink)) {
      lastAppliedDeepLinkRef.current = startPk
    } else {
      lastAppliedDeepLinkRef.current = null
    }

    const trail = startPk !== myPubkey ? [myPubkey, startPk] : [myPubkey]
    void resetCanvasToRoot(startPk, trail)

    return () => {
      initializedForIdentityRef.current = ''
      lastAppliedDeepLinkRef.current = null
    }
  }, [myPubkey, resetCanvasToRoot])

  useEffect(() => {
    if (!initialRootPubkey || !isHex64(initialRootPubkey)) {
      lastAppliedDeepLinkRef.current = null
      return
    }
    const targetPk = initialRootPubkey.toLowerCase()
    if (lastAppliedDeepLinkRef.current === targetPk) return
    lastAppliedDeepLinkRef.current = targetPk

    const me = myPubkeyRef.current
    const trail = targetPk !== me && isHex64(me) ? [me, targetPk] : [targetPk]
    void resetCanvasToRoot(targetPk, trail)
  }, [initialRootPubkey, resetCanvasToRoot])

  // Graceful bootstrap sync: if own `kind: 3` follows arrive right after opening Explore on self, spawn initial ring
  useEffect(() => {
    if (rootPubkeyRef.current !== myPubkey) return
    if (agora.followingPubkeys.length === 0) return
    const rootNode = nodesRef.current.find((n) => n.pubkey === myPubkey)
    if (!rootNode || rootNode.loadingFollows || rootNode.shownFollowsCount > 0) return
    if (expandingInFlightRef.current.has(myPubkey)) return

    followsCacheRef.current.set(myPubkey, agora.followingPubkeys)
    const spawned = spawnFollowPage({
      nodes: nodesRef.current,
      edges: edgesRef.current,
      rootPubkey: myPubkey,
      sourcePubkey: myPubkey,
      allFollows: agora.followingPubkeys,
      blockedSet: blockedSetRef.current,
      pageSize: FOLLOW_PAGE_SIZE,
      maxShownPerNode: MAX_SHOWN_PER_NODE,
      maxGraphNodes: MAX_GRAPH_NODES,
    })
    commitGraphState(spawned.nodes, spawned.edges)
    if (spawned.newlyAddedPubkeys.length > 0) {
      agoraRef.current.ensureProfiles(spawned.newlyAddedPubkeys)
      kickLayout()
    }
  }, [agora.followingPubkeys, myPubkey, commitGraphState, kickLayout])

  const recenterOn = useCallback(
    async (pubkey: string): Promise<void> => {
      if (!isHex64(pubkey)) return
      const pk = pubkey.toLowerCase()
      const currentTrail = breadcrumbsRef.current
      const existingIdx = currentTrail.indexOf(pk)
      const nextTrail =
        existingIdx >= 0
          ? currentTrail.slice(0, existingIdx + 1)
          : [...currentTrail.slice(-11), pk]
      await resetCanvasToRoot(pk, nextTrail)
    },
    [resetCanvasToRoot]
  )

  const jumpToBreadcrumb = useCallback(
    async (index: number): Promise<void> => {
      const trail = breadcrumbsRef.current
      if (index < 0 || index >= trail.length) return
      const targetPk = trail[index]
      await resetCanvasToRoot(targetPk, trail.slice(0, index + 1))
    },
    [resetCanvasToRoot]
  )

  const resetGraph = useCallback(async (): Promise<void> => {
    const me = myPubkeyRef.current
    if (!isHex64(me)) return
    await resetCanvasToRoot(me, [me])
  }, [resetCanvasToRoot])

  const setNodePosition = useCallback(
    (pubkey: string, x: number, y: number, pinned?: boolean) => {
      if (!isHex64(pubkey)) return
      const pk = pubkey.toLowerCase()
      let found = false
      const updated = nodesRef.current.map((n) => {
        if (n.pubkey !== pk) return n
        found = true
        return {
          ...n,
          x: n.isRoot ? 0 : x,
          y: n.isRoot ? 0 : y,
          vx: 0,
          vy: 0,
          pinned: n.isRoot ? true : pinned !== undefined ? pinned : n.pinned,
        }
      })
      if (!found) return
      nodesRef.current = updated
      setNodes(updated.map((n) => ({ ...n })))
      setLayoutTick((t) => t + 1)
      if (pinned === false) {
        kickLayout()
      }
    },
    [kickLayout]
  )

  const searchProfiles = useCallback(
    (query: string): FollowGraphSearchMatch[] =>
      searchCachedProfiles(agoraRef.current, query, blockedSetRef.current),
    []
  )

  const resolveStartInput = useCallback(
    async (raw: string): Promise<string | null> =>
      await resolveProfileInput(agoraRef.current, raw, blockedSetRef.current),
    []
  )

  const selectedNode = useMemo(
    () => (selectedPubkey ? nodes.find((n) => n.pubkey === selectedPubkey) ?? null : null),
    [nodes, selectedPubkey]
  )

  const selectedIncomingEndorsers = useMemo(() => {
    if (!selectedPubkey) return []
    const out: string[] = []
    const seen = new Set<string>()
    for (const e of edges) {
      if (e.target === selectedPubkey && !seen.has(e.source)) {
        seen.add(e.source)
        out.push(e.source)
      }
    }
    return out
  }, [edges, selectedPubkey])

  return useMemo<FollowGraphController>(
    () => ({
      rootPubkey,
      breadcrumbs,
      nodes,
      edges,
      selectedPubkey,
      selectedNode,
      selectedSamplePosts,
      selectedIncomingEndorsers,
      hideFollowing,
      setHideFollowing,
      highlightShared,
      setHighlightShared,
      selectNode,
      expandNode,
      loadMoreForNode,
      collapseNode,
      recenterOn,
      jumpToBreadcrumb,
      resetGraph,
      setNodePosition,
      searchProfiles,
      resolveStartInput,
      layoutTick,
    }),
    [
      rootPubkey,
      breadcrumbs,
      nodes,
      edges,
      selectedPubkey,
      selectedNode,
      selectedSamplePosts,
      selectedIncomingEndorsers,
      hideFollowing,
      highlightShared,
      selectNode,
      expandNode,
      loadMoreForNode,
      collapseNode,
      recenterOn,
      jumpToBreadcrumb,
      resetGraph,
      setNodePosition,
      searchProfiles,
      resolveStartInput,
      layoutTick,
    ]
  )
}
