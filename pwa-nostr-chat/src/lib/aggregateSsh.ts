import type { SshAccess, SshAction } from '../types/aggregate.ts'

export type ManageRequest = SshAction & {
  type: 'ssh-manage'
  v: 1
  ts: number
  requestId: string
}

const publicKey = /^[0-9a-f]{64}$/
const id = /^[0-9a-f]{32}$/
const fingerprint = /^SHA256:[a-zA-Z0-9+/]{43}$/

export function parseSshAccess(r: Record<string, unknown>): SshAccess | null {
  if (r.type !== 'ssh-access' || r.v !== 1 ||
      typeof r.requestId !== 'string' || !id.test(r.requestId) ||
      typeof r.challenge !== 'string' || !id.test(r.challenge) ||
      typeof r.fingerprint !== 'string' || !fingerprint.test(r.fingerprint) ||
      typeof r.ts !== 'number' || !Number.isSafeInteger(r.ts) || Math.abs(Date.now() - r.ts) > 30000 ||
      !Array.isArray(r.clients) || r.clients.length > 32 ||
      !(r.active === null || typeof r.active === 'string' && publicKey.test(r.active)) ||
      !(r.error === null || typeof r.error === 'string' && r.error.length <= 160)) return null
  const clients: SshAccess['clients'] = []
  for (const entry of r.clients) {
    if (!entry || typeof entry.pubkey !== 'string' || !publicKey.test(entry.pubkey) ||
        typeof entry.name !== 'string' || !entry.name.trim() || Array.from(entry.name).length > 48) return null
    clients.push({ name: entry.name, pubkey: entry.pubkey })
  }
  return {
    type: 'ssh-access', v: 1, requestId: r.requestId, ts: r.ts, challenge: r.challenge,
    fingerprint: r.fingerprint, active: r.active, error: r.error, clients,
  }
}

export function enrollmentCommand(host: string, pin: string, alias: string): string {
  if (!publicKey.test(host) || !fingerprint.test(pin) || !/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,62}$/.test(alias)) return ''
  return ['aggregate-host ssh-enroll --host', host, '--fingerprint', pin, '--alias', alias].join(' ')
}

interface Pending {
  host: string
  finish: (reply: SshAccess | Error) => void
}

export class SshAccessRequests {
  private pending = new Map<string, Pending>()
  private send: (host: string, signal: ManageRequest) => Promise<boolean>
  private allowed: (host: string) => boolean

  constructor(
    allowed: (host: string) => boolean,
    send: (host: string, signal: ManageRequest) => Promise<boolean>
  ) {
    this.allowed = allowed
    this.send = send
  }

  request = async (host: string, action: SshAction): Promise<SshAccess> => {
    if (!publicKey.test(host) || !this.allowed(host)) throw new Error('Select a saved computer in this account.')
    const requestId = crypto.randomUUID().replaceAll('-', '')
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => finish(new Error('No reply. Check that SSH is enabled on the computer and refresh.')), 18000)
      const finish = (reply: SshAccess | Error) => {
        if (!this.pending.delete(requestId)) return
        clearTimeout(timer)
        if (reply instanceof Error) reject(reply)
        else resolve(reply)
      }
      this.pending.set(requestId, { host, finish })
      const fail = () => finish(new Error('Unable to sign or send the SSH request.'))
      void this.send(host, { ...action, type: 'ssh-manage', v: 1, requestId, ts: Date.now() })
        .then(ok => { if (!ok) fail() }, fail)
    })
  }

  receive(sender: string, reply: SshAccess) {
    const pending = this.pending.get(reply.requestId)
    if (pending?.host === sender && this.allowed(sender)) pending.finish(reply)
  }

  close() {
    for (const entry of this.pending.values()) entry.finish(new Error('Account changed.'))
  }
}
