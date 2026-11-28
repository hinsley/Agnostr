import type { AgoraNote } from '../../types/agora.ts'

export interface FollowGraphNode {
  pubkey: string
  x: number
  y: number
  vx: number
  vy: number
  pinned?: boolean
  isRoot: boolean
  depth: number
  expanded: boolean
  loadingFollows: boolean
  totalFollowsKnown: number | null
  shownFollowsCount: number
  inDegree: number
  outDegree: number
}

export interface FollowGraphEdge {
  id: string
  source: string
  target: string
}

export interface NodeSamplePostsState {
  status: 'idle' | 'loading' | 'ready' | 'error'
  notes: AgoraNote[]
  fetchedAt?: number
}

export interface FollowGraphSearchMatch {
  pubkey: string
  displayName: string
  nip05?: string
  picture?: string
  isFollowing: boolean
}

export interface FollowGraphController {
  rootPubkey: string
  breadcrumbs: string[]
  nodes: FollowGraphNode[]
  edges: FollowGraphEdge[]
  selectedPubkey: string | null
  selectedNode: FollowGraphNode | null
  selectedSamplePosts: NodeSamplePostsState
  selectedIncomingEndorsers: string[]
  hideFollowing: boolean
  setHideFollowing: (v: boolean) => void
  highlightShared: boolean
  setHighlightShared: (v: boolean) => void
  selectNode: (pubkey: string | null) => void
  expandNode: (pubkey: string) => Promise<void>
  loadMoreForNode: (pubkey: string) => void
  collapseNode: (pubkey: string) => void
  recenterOn: (pubkey: string) => Promise<void>
  jumpToBreadcrumb: (index: number) => Promise<void>
  resetGraph: () => Promise<void>
  setNodePosition: (pubkey: string, x: number, y: number, pinned?: boolean) => void
  searchProfiles: (query: string) => FollowGraphSearchMatch[]
  resolveStartInput: (raw: string) => Promise<string | null>
  layoutTick: number
}
