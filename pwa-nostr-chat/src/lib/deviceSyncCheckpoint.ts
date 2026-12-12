import { sha256 } from '@noble/hashes/sha256'
import { finalizeEvent, verifyEvent, type Event as NostrEvent } from 'nostr-tools'
import type { DeviceSyncCrdtState } from '../types/deviceSync.ts'
import { bytesToHex, type SigningKeyMaterial } from './identity.ts'
import type { RelayPool } from './relayPool.ts'
import { base64UrlDecodeV2, base64UrlEncodeV2 } from './secureGroupV2.ts'
import {
  buildSignedDeviceSyncCheckpointEvent,
  decryptSelfPayload,
  deviceCheckpointAddress,
  deviceCheckpointAddressOf,
  DEVICE_CHECKPOINT_TOPIC,
  DEVICE_SYNC_CHECKPOINT_D_TAG,
  encryptSelfPayload,
  KIND_DEVICE_SYNC_CHECKPOINT,
  MAX_NIP44_CHUNK_BYTES,
  projectWireState,
  sanitizeRemoteCrdtState,
} from './deviceSync.ts'

const MAX_EXPANDED_BYTES = 2 * 1024 * 1024
const PART_BYTES = 32 * 1024
const MAX_PARTS = 12
const encoder = new TextEncoder()
const decoder = new TextDecoder('utf-8', { fatal: true })
const digest = (bytes: Uint8Array) => bytesToHex(sha256(bytes))
const cursorKey = 'agnostr:v2:device_sync_checkpoint_cursor'

interface Cursor {
  address: string
  issued: number
  committed: number
}

let memoryCursor: Cursor | null = null
function cursor(address: string): Cursor {
  const result = memoryCursor?.address === address ? memoryCursor : { address, issued: 0, committed: 0 }
  if (typeof window === 'undefined') return result
  try {
    const saved = JSON.parse(localStorage.getItem(cursorKey) || 'null')
    if (saved?.address === address && Number.isSafeInteger(saved.issued) && Number.isSafeInteger(saved.committed)) {
      result.issued = Math.max(result.issued, saved.issued)
      result.committed = Math.max(result.committed, saved.committed)
    }
  } catch { /* The current browser session can still track its writes. */ }
  return result
}

function saveCursor(next: Cursor) {
  memoryCursor = next
  if (typeof window === 'undefined') return
  try { localStorage.setItem(cursorKey, JSON.stringify(next)) } catch { /* Storage may be full. */ }
}

// Keep the last committed set of parts readable until its replacement is complete.
// The low bit of the signed timestamp selects one of two sets of replaceable addresses.
export function reserveCheckpointTime(address: string, now = Math.floor(Date.now() / 1000)): number {
  const current = cursor(address)
  let issued = Math.max(now, current.issued + 1)
  if (current.committed && issued % 2 === current.committed % 2) issued++
  saveCursor({ ...current, issued })
  return issued
}

export function rememberCheckpointTime(address: string, time: number) {
  const current = cursor(address)
  if (time > current.committed) saveCursor({ address, issued: Math.max(current.issued, time), committed: time })
}

function partAddress(address: string, createdAt: number, index: number): string {
  return 'agnostr-device-part:' + digest(encoder.encode(JSON.stringify([address, createdAt % 2, index]))).slice(0, 32)
}

async function compress(bytes: Uint8Array<ArrayBuffer>): Promise<Uint8Array> {
  if (typeof CompressionStream !== 'undefined') {
    const stream = new Blob([bytes]).stream().pipeThrough(new CompressionStream('deflate'))
    return new Uint8Array(await new Response(stream).arrayBuffer())
  }
  const { deflate } = await import('pako')
  return deflate(bytes, { level: 3 })
}

async function expand(bytes: Uint8Array, size: number): Promise<Uint8Array> {
  const output = new Uint8Array(size)
  let offset = 0
  const write = (part: Uint8Array) => {
    if (offset + part.length > size) throw Error('Oversized sync checkpoint')
    output.set(part, offset)
    offset += part.length
  }
  if (typeof DecompressionStream !== 'undefined') {
    const stream = new Blob([new Uint8Array(bytes)]).stream().pipeThrough(new DecompressionStream('deflate'))
    const reader = stream.getReader()
    try {
      for (;;) {
        const { done, value } = await reader.read()
        if (done) break
        write(value)
      }
    } finally {
      await reader.cancel()
    }
  } else {
    const { Inflate } = await import('pako')
    const inflate = new Inflate({ chunkSize: 16 * 1024 })
    inflate.onData = chunk => {
      if (typeof chunk === 'string') throw Error('Unexpected sync checkpoint type')
      write(new Uint8Array(chunk))
    }
    if (!inflate.push(bytes, true) || inflate.err) throw Error('Invalid sync checkpoint')
  }
  if (offset !== size) throw Error('Truncated sync checkpoint')
  return output
}

interface PackedCheckpoint {
  v: 3
  bytes: number
  sha256: string
  inline?: string
  ids?: string[]
}

export interface CheckpointUpload {
  head: NostrEvent
  parts: NostrEvent[]
}

/** Only signed event IDs appear in the encrypted index. Relays see opaque,
 * bounded replaceable addresses and never receive a plaintext content digest. */
export async function buildCheckpointUpload(
  state: DeviceSyncCrdtState,
  material: SigningKeyMaterial,
  deviceId: string,
  createdAt: number
): Promise<CheckpointUpload | null> {
  const secret = material.secretKey
  if (!secret) throw Error('Automatic sync requires a local signing key')
  const raw = encoder.encode(JSON.stringify(projectWireState(state)))
  if (raw.length > MAX_EXPANDED_BYTES) return null
  if (raw.length <= MAX_NIP44_CHUNK_BYTES) {
    const head = await buildSignedDeviceSyncCheckpointEvent(state, material, false, deviceId, createdAt)
    if (!head) throw Error('Could not encrypt sync checkpoint')
    return { head, parts: [] }
  }
  const compressed = await compress(raw)
  if (compressed.length > MAX_PARTS * PART_BYTES) return null
  const address = deviceCheckpointAddress(material.pubkey, deviceId)
  const sign = async (body: string, tags: string[][]) => {
    const content = await encryptSelfPayload(body, material)
    if (!content) throw Error('Could not encrypt sync checkpoint')
    return finalizeEvent({ kind: KIND_DEVICE_SYNC_CHECKPOINT, created_at: createdAt, tags, content }, secret)
  }
  const packed: PackedCheckpoint = { v: 3, bytes: raw.length, sha256: digest(raw) }
  const parts: NostrEvent[] = []
  if (compressed.length <= PART_BYTES) {
    packed.inline = base64UrlEncodeV2(compressed)
  } else {
    for (let start = 0; start < compressed.length; start += PART_BYTES) {
      const data = base64UrlEncodeV2(compressed.subarray(start, start + PART_BYTES))
      parts.push(await sign(data, [['d', partAddress(address, createdAt, parts.length)]]))
    }
    packed.ids = parts.map(event => event.id)
  }
  const head = await sign(JSON.stringify(packed), [['d', address], ['t', DEVICE_CHECKPOINT_TOPIC]])
  return { head, parts }
}

export async function publishCheckpointUpload(
  pool: Pick<RelayPool, 'publish'>,
  relays: string[],
  upload: CheckpointUpload,
  isCurrent: () => boolean
): Promise<boolean> {
  // Large snapshots can contain hundreds of kilobytes. Try four relay replicas
  // first and fall back to the next set if none accepted the complete copy.
  const targets = [...new Set(relays)]
  const batchSize = upload.parts.length ? 4 : Math.max(1, targets.length)
  for (let start = 0; start < targets.length; start += batchSize) {
    let common = targets.slice(start, start + batchSize)
    for (let i = 0; i < upload.parts.length; i += 3) {
      if (!isCurrent()) return false
      const results = await Promise.all(upload.parts.slice(i, i + 3).map(part => pool.publish(common, part, 4500)))
      common = common.filter(url => results.every(result => result.acceptedRelays.includes(url)))
      if (!common.length) break
    }
    if (!isCurrent()) return false
    if (common.length && (await pool.publish(common, upload.head, 4500)).acceptedRelays.length) return isCurrent()
  }
  return false
}

function authentic(event: NostrEvent, owner: string): boolean {
  if (event.kind !== KIND_DEVICE_SYNC_CHECKPOINT || event.pubkey !== owner ||
      !Array.isArray(event.tags) || typeof event.content !== 'string' || event.content.length > 100_000) return false
  // Check the received bytes even if another relay already supplied this ID.
  const { id, pubkey, sig, kind, tags, content, created_at } = event
  try { return verifyEvent({ id, pubkey, sig, kind, tags, content, created_at }) } catch { return false }
}

export type CheckpointRead =
  | { status: 'ready'; state: DeviceSyncCrdtState }
  | { status: 'incomplete' }
  | { status: 'invalid' }

export async function readCheckpoint(
  head: NostrEvent,
  material: SigningKeyMaterial,
  fetchParts: (ids: string[], accept: (event: NostrEvent) => boolean) => Promise<NostrEvent[]>,
  allowExtensionPrompt = false,
  isCurrent: () => boolean = () => true
): Promise<CheckpointRead> {
  const invalid = { status: 'invalid' } as const
  try {
    if (!isCurrent() || !authentic(head, material.pubkey)) return invalid
    const address = deviceCheckpointAddressOf(head)
    if (!address) return invalid
    const plaintext = await decryptSelfPayload(head.content, material, allowExtensionPrompt)
    if (!plaintext || !isCurrent()) return invalid
    let value = JSON.parse(plaintext)
    if (value?.v === 3 && address !== DEVICE_SYNC_CHECKPOINT_D_TAG) {
      const { bytes, sha256: expected, inline, ids } = value as PackedCheckpoint
      if (!Number.isSafeInteger(bytes) || bytes < 1 || bytes > MAX_EXPANDED_BYTES ||
          typeof expected !== 'string' || !/^[0-9a-f]{64}$/.test(expected)) return invalid
      let compressed: Uint8Array
      if (typeof inline === 'string' && ids === undefined) {
        const data = base64UrlDecodeV2(inline)
        if (!data || data.length > PART_BYTES) return invalid
        compressed = data
      } else {
        if (inline !== undefined || !Array.isArray(ids) || ids.length < 2 || ids.length > MAX_PARTS ||
            ids.some(id => typeof id !== 'string' || !/^[0-9a-f]{64}$/.test(id)) ||
            new Set(ids).size !== ids.length) return invalid
        const accept = (part: NostrEvent) => {
          const index = ids.indexOf(part.id)
          return index !== -1 && part.created_at === head.created_at && authentic(part, material.pubkey) &&
            part.tags.find(t => t[0] === 'd')?.[1] === partAddress(address, head.created_at, index)
        }
        const events = await fetchParts(ids, accept)
        const byId = new Map(events.map(event => [event.id, event]))
        const output = new Uint8Array(ids.length * PART_BYTES)
        let offset = 0
        for (const id of ids) {
          const part = byId.get(id)
          if (!part || !accept(part)) return { status: 'incomplete' }
          if (!isCurrent()) return invalid
          const text = await decryptSelfPayload(part.content, material, allowExtensionPrompt)
          const data = text && base64UrlDecodeV2(text)
          if (!data || data.length > PART_BYTES) return invalid
          output.set(data, offset)
          offset += data.length
        }
        compressed = output.subarray(0, offset)
      }
      const raw = await expand(compressed, bytes)
      if (!isCurrent() || digest(raw) !== expected) return invalid
      value = JSON.parse(decoder.decode(raw))
    }
    const state = sanitizeRemoteCrdtState(value)
    return state ? { status: 'ready', state } : invalid
  } catch {
    return invalid
  }
}

let partSequence = 0
export async function fetchCheckpointParts(
  pool: Pick<RelayPool, 'subscribe'>,
  relays: string[],
  owner: string,
  ids: string[],
  accept: (event: NostrEvent) => boolean,
  signal: AbortSignal
): Promise<NostrEvent[]> {
  const found = new Map<string, NostrEvent>()
  for (let attempt = 0; attempt < 2 && !signal.aborted && found.size !== ids.length; attempt++) {
    const missing = ids.filter(id => !found.has(id))
    await new Promise<void>(resolve => {
      let unsubscribe: () => void = () => undefined
      let done = false
      const finish = () => {
        if (done) return
        done = true
        clearTimeout(timer)
        signal.removeEventListener('abort', finish)
        unsubscribe()
        resolve()
      }
      const timer = setTimeout(finish, attempt ? 4000 : 2000)
      signal.addEventListener('abort', finish, { once: true })
      const answered = new Set<string>()
      unsubscribe = pool.subscribe(
        'agnostr-devsync-parts-' + ++partSequence, relays,
        [{ kinds: [KIND_DEVICE_SYNC_CHECKPOINT], authors: [owner], ids: missing, limit: missing.length }],
        {
          onEvent(event) {
            if (!done && missing.includes(event.id) && !found.has(event.id) && accept(event)) {
              found.set(event.id, event)
              if (found.size === ids.length) finish()
            }
          },
          onRelayReset: relay => { answered.delete(relay) },
          onEose(relay) {
            answered.add(relay)
            if (answered.size >= relays.length) finish()
          },
        }
      )
      if (done) unsubscribe()
    })
  }
  return [...found.values()]
}
