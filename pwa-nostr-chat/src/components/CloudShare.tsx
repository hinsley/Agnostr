import { readCloudBlob } from '../lib/cloudBlob.ts'
import { useMemo, useState } from 'react'
import { Check, Copy, HardDrive, Link2, Send, Share2 } from 'lucide-react'
import type { AgnostrEngine } from '../types/protocol.ts'
import type { CloudEntry, PersonalVault } from '../lib/cloudVault.ts'
import { decodePubkeyInput, encodeNpubSafe } from '../lib/identity.ts'
import { fileFormat, formatSize } from '../lib/previewFormat.ts'
import { MAX_TORRENT_FILE_BYTES } from '../lib/torrentProtocol.ts'
import { buildTorrentLink } from '../lib/torrentLink.ts'

type Transfer = (signal: AbortSignal, progress: (n: number, total: number) => void) => Promise<string>

type Source = { entry: CloudEntry; vault: PersonalVault; local?: never } | { local: File; entry?: never; vault?: never }

export default function CloudShare({ engine, entry, vault, local, busy, run, done }: Source & {
  engine: AgnostrEngine
  busy: boolean
  run: (title: string, fn: Transfer) => Promise<void>
  done: () => void
}) {
  const [mode, setMode] = useState<'link' | 'dm'>('link')
  const [query, setQuery] = useState('')
  const [recipient, setRecipient] = useState('')
  const [caption, setCaption] = useState('')
  const [host, setHost] = useState('')
  const [link, setLink] = useState('')
  const [copied, setCopied] = useState('')
  const { torrents, identity, dmThreads, trustedPubkeys, blockedPubkeys, aggregate } = engine
  const hosts = aggregate.hosts.filter(h => h.authorized && h.online && h.capabilities.includes('cloud-v1'))
  const contacts = useMemo(() => {
    const known = new Map<string, string>()
    for (const peer of dmThreads) known.set(peer.peerPubkey, peer.peerNickname || peer.peerDisplayHandle)
    for (const peer of trustedPubkeys) known.set(peer.pubkey, peer.label || known.get(peer.pubkey) || 'Trusted contact')
    const direct = decodePubkeyInput(query)
    if (direct && !known.has(direct)) known.set(direct, 'New recipient')
    known.delete(identity.masterPubkey)
    for (const pk of blockedPubkeys) known.delete(pk)
    return [...known].filter(([pk, label]) => pk === direct ||
      (label + ' ' + pk + ' ' + encodeNpubSafe(pk)).toLowerCase().includes(query.trim().toLowerCase())).slice(0, 20)
  }, [dmThreads, trustedPubkeys, identity.masterPubkey, blockedPubkeys, query])

  const size = (local ?? entry).size
  if ((entry && entry.kind !== 'file') || size > MAX_TORRENT_FILE_BYTES || !size) {
    return <p>Choose a non-empty file up to {formatSize(MAX_TORRENT_FILE_BYTES)} to share a torrent.</p>
  }
  const send = () => void run(mode === 'dm' ? 'Sending encrypted torrent' : 'Creating encrypted torrent', async (signal, progress) => {
    const file = local ?? new File([
      await readCloudBlob(vault, entry, signal, (n, t) => progress(n, t * 3)),
    ], entry.name, { type: fileFormat(entry).mime })
    signal.throwIfAborted()
    const update = local ? progress : (n: number, total: number) => progress(1 + 2 * n / total, 3)
    if (mode === 'dm') {
      const ok = await engine.sendTorrentAttachment([file], caption, { peerPubkey: recipient, signal, progress: update })
      signal.throwIfAborted()
      if (!ok) throw new Error('Could not queue the torrent. Check File Shares and your connection.')
      done()
      return 'Encrypted torrent queued for your contact. Keep Agnostr open to seed.'
    }
    const torrent = await torrents.createAndSeedFile([file], {
      scope: 'link', targetLabel: 'Anyone with the link',
      signal, pickupHost: host || undefined, progress: update,
    })
    signal.throwIfAborted()
    const record = torrent && torrents.getShare(torrent.swarmId)
    if (!record) throw new Error('Could not create the link. Check available storage.')
    setLink(buildTorrentLink(record))
    return ''
  })

  if (link) return <div className="ac-share">
    <h3><Check size={18} />Link ready</h3>
    <p>{host ? 'The selected host can serve this file while your browser is closed.' : 'Keep Agnostr open on this device until the recipient finishes.'}</p>
    <input aria-label="Download link" readOnly value={link} onFocus={e => e.target.select()} />
    <div className="ac-row">
      <button className="ac-primary" onClick={async () => {
        try { await navigator.clipboard.writeText(link); setCopied('Link copied') }
        catch { setCopied('Select and copy the link above.') }
      }}><Copy size={15} />Copy link</button>
      {typeof navigator.share === 'function' && <button onClick={() => {
        void navigator.share({ title: 'Encrypted file', url: link }).catch(err => {
          if (err?.name !== 'AbortError') setCopied('Use Copy link to share manually.')
        })
      }}><Share2 size={15} />Share link</button>}
      <button onClick={done}>Done</button>
    </div>
    {copied && <small role="status">{copied}</small>}
    <small>The link includes the file key. Use File Shares to copy it again or close downloads.</small>
  </div>

  return <div className="ac-share">
    <div className="ac-switch" role="group" aria-label="Sharing method">
      <button disabled={busy} aria-pressed={mode === 'link'} onClick={() => setMode('link')}><Link2 size={16} />Share link</button>
      <button disabled={busy} aria-pressed={mode === 'dm'} onClick={() => setMode('dm')}><Send size={15} />Agnostr DM</button>
    </div>
    {mode === 'link' ? <>
      <p>Anyone with the link can download this file without an account. Only share it with people you trust.</p>
      {hosts.length > 0 && <label><HardDrive size={16} />Available from
        <select disabled={busy} value={host} onChange={e => setHost(e.target.value)}>
          <option value="">This browser only</option>
          {hosts.map(h => <option value={h.hostPubkey} key={h.hostPubkey}>Also on {h.customLabel || h.name}</option>)}
        </select>
      </label>}
    </> : <>
      <input type="search" placeholder="Contact name, npub or public key" aria-label="Find a recipient" disabled={busy} value={query}
        onChange={e => { setQuery(e.target.value); setRecipient('') }} />
      <div className="ac-contacts">
        {contacts.map(([pk, label]) => {
          const npub = encodeNpubSafe(pk)
          return <button key={pk} aria-pressed={recipient === pk} onClick={() => setRecipient(pk)} disabled={busy} title={npub}>
            <span className="ac-grow"><strong>{label}</strong><small>{npub.slice(0, 17)}…{npub.slice(-8)}</small></span>
            {recipient === pk && <Check size={16} />}
          </button>
        })}
        {!contacts.length && <small>Enter the recipient’s public key or search your chats and trusted contacts.</small>}
      </div>
      <input placeholder="Add a message (optional)" aria-label="Message" disabled={busy} value={caption} maxLength={1000} onChange={e => setCaption(e.target.value)} />
      <small>The recipient must trust your profile to download from the encrypted DM.</small>
    </>}
    <small>{mode === 'link' && host ? 'The host will keep an extra encrypted copy so you can close Agnostr.' :
      'Keep Agnostr open during transfers.'} Direct connections may reveal your IP address.</small>
    <small>Seeding uses {formatSize(size)} plus encryption overhead here until you remove the share.</small>
    {mode === 'link' ? <button disabled={busy || !!host && !hosts.some(h => h.hostPubkey === host)} className="ac-primary" onClick={send}><Link2 size={16} />Create link</button> :
      <button disabled={busy || !contacts.some(([pk]) => pk === recipient)} className="ac-primary" onClick={send}><Send size={16} />Send encrypted torrent</button>}
  </div>
}
