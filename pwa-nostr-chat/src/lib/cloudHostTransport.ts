import { sha256 } from '@noble/hashes/sha256'
import { bytesToHex, hexToBytes } from '@noble/hashes/utils'
import type { AggregateSignalPayload } from './aggregateProtocol.ts'
import type { CloudHostClient, CloudHostInventory } from '../types/aggregate.ts'

const MAX_OBJECT_BYTES = 64 * 1024 * 1024
const MAX_FRAME = 16 * 1024
const IDLE_MS = 30000
const KEY = /^[0-9a-f]{64}$/
const decoder = new TextDecoder('utf-8', { fatal: true })

interface Options {
  authorize: (host: string) => boolean
  activate: () => void
  iceServers: () => RTCIceServer[]
  signal: (host: string, payload: AggregateSignalPayload) => Promise<boolean>
}

type Request =
  | { op: 'locality' }
  | { op: 'stat' }
  | { op: 'list'; after: string }
  | { op: 'get' | 'remove'; id: string }
  | { op: 'put'; id: string; size: number; shared?: boolean; expected?: string }
  | { op: 'pickup'; token: string }

function checkKey(id: string) {
  if (typeof id !== 'string' || !KEY.test(id)) throw new Error('Invalid cloud key')
}

function checkSize(size: number) {
  if (!Number.isSafeInteger(size) || size < 1 || size > MAX_OBJECT_BYTES) {
    throw new Error('Invalid cloud object size')
  }
}

async function gather(pc: RTCPeerConnection) {
  await pc.setLocalDescription(await pc.createOffer())
  if (pc.iceGatheringState !== 'complete') {
    await new Promise<void>((resolve) => {
      const finish = () => {
        clearTimeout(timer)
        pc.onicegatheringstatechange = null
        resolve()
      }
      const timer = setTimeout(finish, 4000)
      pc.onicegatheringstatechange = () => {
        if (pc.iceGatheringState === 'complete') finish()
      }
    })
  }
  const sdp = pc.localDescription?.sdp
  if (!sdp || sdp.length > 32768) throw new Error('Invalid cloud offer')
  return sdp
}

class CloudSession {
  readonly id = bytesToHex(crypto.getRandomValues(new Uint8Array(16)))
  readonly pc: RTCPeerConnection
  readonly channel: RTCDataChannel
  private timer?: ReturnType<typeof setTimeout>
  private reject?: (err: Error) => void
  private answered = false
  private readonly didClose: (session: CloudSession) => void
  private lastResponse = 0
  closed = false

  constructor(servers: RTCIceServer[], didClose: (session: CloudSession) => void) {
    this.didClose = didClose
    this.pc = new RTCPeerConnection({ iceServers: servers })
    this.channel = this.pc.createDataChannel('agnostr-cloud-v1', { ordered: true })
    this.channel.binaryType = 'arraybuffer'
    this.channel.onerror = this.channel.onclose = () => this.close()
    this.pc.onconnectionstatechange = () => {
      if (['failed', 'closed'].includes(this.pc.connectionState)) this.close()
    }
  }

  answer(sdp: string) {
    if (this.answered || this.closed) return
    this.answered = true
    this.pc.setRemoteDescription({ type: 'answer', sdp }).catch(() => this.close())
  }

  reusable() {
    // Backgrounded browsers can suspend timers while the host closes an idle peer.
    return !this.closed && this.channel.readyState === 'open' &&
      this.pc.connectionState !== 'disconnected' && Date.now() - this.lastResponse < IDLE_MS
  }

  private timeout(ms: number) {
    clearTimeout(this.timer)
    this.timer = setTimeout(() => this.close(new Error('Cloud host timed out')), ms)
  }

  close(error = new Error('Cloud connection closed')) {
    if (this.closed) return
    this.closed = true
    clearTimeout(this.timer)
    this.reject?.(error)
    this.reject = undefined
    this.channel.onmessage = this.channel.onopen = null
    this.channel.close()
    this.pc.close()
    this.didClose(this)
  }

  async connect(options: Options, host: string, token?: string) {
    this.timeout(30000)
    return new Promise<void>((resolve, reject) => {
      this.reject = reject
      this.channel.onopen = () => {
        this.reject = undefined
        this.channel.onopen = null
        resolve()
      }
      void gather(this.pc).then(async (sdp) => {
        if (this.closed) return
        const base = { v: 1, sessionId: this.id, sdp, ts: Date.now() } as const
        const sent = await options.signal(host, token
          ? { ...base, type: 'pickup-offer', token }
          : { ...base, type: 'cloud-offer' })
        if (!sent && !this.answered) this.close(new Error('No relay reached the cloud host'))
      }).catch(() => this.close(new Error('Could not connect to cloud host')))
    })
  }

  private async upload(bytes: Uint8Array) {
    for (let i = 0; i < bytes.length; i += MAX_FRAME) {
      if (this.channel.bufferedAmount > 512 * 1024) {
        while (!this.closed && this.channel.bufferedAmount > 256 * 1024) {
          await new Promise((resolve) => setTimeout(resolve, 12))
        }
        if (this.closed) return
        this.timeout(45000)
      }
      this.channel.send(bytes.slice(i, i + MAX_FRAME))
    }
  }

  request(request: Request, upload?: Uint8Array): Promise<Uint8Array> {
    if (this.closed) return Promise.reject(new Error('Cloud connection closed'))
    this.timeout(45000)
    return new Promise((resolve, reject) => {
      this.reject = reject
      let data: Uint8Array | undefined
      let offset = 0
      let ready = false
      const finish = () => {
        this.reject = undefined
        this.channel.onmessage = null
        this.lastResponse = Date.now()
        this.timeout(IDLE_MS)
      }
      this.channel.onmessage = (event) => {
        try {
          if (typeof event.data === 'string') {
            if (event.data.length > 1024 || data) throw new Error()
            const header = JSON.parse(event.data)
            if (typeof header.error === 'string') {
              finish()
              reject(new Error(header.error))
              return
            }
            if (header.ready === true && upload && !ready) {
              ready = true
              void this.upload(upload).catch(() => this.close())
              return
            }
            if (header.ok !== true || (upload && !ready)) throw new Error()
            if (request.op === 'put' || request.op === 'remove') {
              if (header.size !== 0) throw new Error()
            } else {
              checkSize(header.size)
              if ((request.op === 'stat' || request.op === 'locality') && header.size > 1024) throw new Error()
              if (request.op === 'list' && header.size > 128 * 1024) throw new Error()
            }
            data = new Uint8Array(header.size)
          } else {
            if (!data || !(event.data instanceof ArrayBuffer)) throw new Error()
            const frame = new Uint8Array(event.data)
            if (!frame.length || frame.length > MAX_FRAME) throw new Error()
            data.set(frame, offset)
            offset += frame.length
            if (offset % (512 * 1024) < MAX_FRAME) this.timeout(45000)
          }
          if (offset === data.length) {
            finish()
            resolve(data)
          }
        } catch {
          this.close(new Error('Invalid cloud response'))
        }
      }
      try {
        this.channel.send(JSON.stringify(request))
      } catch {
        this.close()
      }
    })
  }
}

export class CloudHostTransport implements CloudHostClient {
  private readonly options: Options
  private readonly sessions = new Map<string, CloudSession>()
  private readonly queue = new Map<string, Promise<void>>()
  private readonly checks = new Map<string, { expires: number; result: Promise<boolean | null> }>()
  private generation = 0

  constructor(options: Options) {
    this.options = options
  }

  acceptAnswer(host: string, sessionId: string, sdp: string) {
    for (const key of [host, `pickup-${host}`]) {
      const session = this.sessions.get(key)
      if (session?.id === sessionId) session.answer(sdp)
    }
  }

  closeUnauthorized() {
    for (const host of this.checks.keys()) {
      if (!this.options.authorize(host)) this.checks.delete(host)
    }
    for (const [key, session] of this.sessions) {
      if (!key.startsWith('pickup-') && !this.options.authorize(key)) {
        session.close()
      }
    }
  }

  closeAll() {
    this.generation++
    for (const session of this.sessions.values()) session.close()
    this.checks.clear()
    this.sessions.clear()
    this.queue.clear()
  }

  private async run(host: string, request: Request, bytes?: Uint8Array) {
    checkKey(host)
    if ('id' in request) checkKey(request.id)
    if (bytes) checkSize(bytes.length)
    const token = request.op === 'pickup' ? request.token : undefined
    if (request.op === 'pickup') checkKey(request.token)
    const key = token ? `pickup-${host}` : host
    const generation = this.generation
    // An ordered channel carries one complete request and response at a time.
    const operation = (this.queue.get(key) ?? Promise.resolve()).then(async () => {
      if (generation !== this.generation || (!token && !this.options.authorize(host))) {
        throw new Error('Cloud host not authorized')
      }
      let session = this.sessions.get(key)
      if (!session?.reusable()) {
        session?.close()
        this.options.activate()
        session = new CloudSession(this.options.iceServers(), (closed) => {
          if (this.sessions.get(key) === closed) this.sessions.delete(key)
        })
        this.sessions.set(key, session)
        await session.connect(this.options, host, token)
      }
      return session.request(request, bytes)
    })
    const done = operation.then(() => {}, () => {})
    this.queue.set(key, done)
    try {
      return await operation
    } finally {
      if (this.queue.get(key) === done) this.queue.delete(key)
    }
  }

  async checkLocality(host: string): Promise<boolean | null> {
    if (!this.options.authorize(host)) return null
    const cached = this.checks.get(host)
    if (cached && cached.expires > Date.now()) return cached.result

    // Share the data channel with storage requests and coalesce repeated presence announcements.
    const result = this.run(host, { op: 'locality' }).then(bytes => {
      const reply = JSON.parse(decoder.decode(bytes))
      return typeof reply?.sameMachine === 'boolean' ? reply.sameMachine as boolean : null
    }).catch(() => null)
    const entry = { result, expires: Infinity }
    this.checks.set(host, entry)
    const value = await result
    entry.expires = Date.now() + (value === null ? 30_000 : 300_000)
    return value
  }

  async stat(host: string) {
    const { capacityBytes, usedBytes, availableBytes } = JSON.parse(
      decoder.decode(await this.run(host, { op: 'stat' }))
    )
    for (const n of [capacityBytes, usedBytes, availableBytes]) {
      if (!Number.isSafeInteger(n) || n < 0) throw new Error('Invalid cloud storage totals')
    }
    return { capacityBytes, usedBytes, availableBytes } as Omit<CloudHostInventory, 'objects'>
  }

  async list(host: string): Promise<CloudHostInventory> {
    const objects: CloudHostInventory['objects'] = []
    let after = ''
    for (;;) {
      const page = JSON.parse(decoder.decode(await this.run(host, { op: 'list', after })))
      if (!Array.isArray(page) || page.length > 512) throw new Error('Invalid cloud listing')
      for (const item of page) {
        const { id, size, updatedAt } = item
        checkKey(id)
        checkSize(size)
        if (id <= after || !Number.isSafeInteger(updatedAt)) throw new Error('Invalid cloud entry')
        objects.push({ id, size, updatedAt })
        after = id
      }
      if (page.length < 512) return { objects, ...await this.stat(host) }
    }
  }

  get(host: string, id: string) {
    return this.run(host, { op: 'get', id })
  }

  async put(host: string, id: string, bytes: Uint8Array, expectedSha256?: string | null) {
    if (expectedSha256 != null) checkKey(expectedSha256)
    const expected = expectedSha256 === null ? '' : expectedSha256
    await this.run(host, { op: 'put', id, size: bytes.length, expected }, bytes)
  }

  async remove(host: string, id: string) {
    await this.run(host, { op: 'remove', id })
  }

  async putShared(host: string, token: string, bytes: Uint8Array) {
    checkKey(token)
    const id = bytesToHex(sha256(hexToBytes(token)))
    await this.run(host, { op: 'put', id, size: bytes.length, shared: true }, bytes)
    return id
  }

  pickup(host: string, token: string) {
    return this.run(host, { op: 'pickup', token })
  }
}
