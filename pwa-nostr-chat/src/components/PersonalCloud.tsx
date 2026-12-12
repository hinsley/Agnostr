import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import {
  ArrowLeft, ArrowRight, ArrowUpDown, Check, ChevronDown, Cloud, Copy, Database, Download, Ellipsis, Eye, FolderInput, FolderPlus, HardDrive,
  LayoutGrid, Link2, List, ListFilter, LockKeyhole, Pencil, Plus, RefreshCw, Search, Send, Server, Share2, Trash2, X,
} from 'lucide-react'
import { useBackHandler } from '../hooks/useBackNavigation.ts'
import { Breadcrumbs, CloudDialog, FileNavigation, FileRow, FolderPicker, NameForm, type Panel } from './CloudBrowser.tsx'
import CloudShare from './CloudShare.tsx'
import { FilePreview } from './FilePreview.tsx'
import { fileFormat, formatSize as size } from '../lib/previewFormat.ts'
import type { AgnostrEngine } from '../types/protocol.ts'
import { PersonalVault, hostStore, type CloudEntry, type CloudOrder } from '../lib/cloudVault.ts'
import { localCloudStore, uploadJournal } from '../lib/cloudLocal.ts'
import { cloudDevices, deviceCapacity, type CloudLocation, type Capacity } from '../lib/cloudDevices.ts'
import { sampleDeviceStorage } from '../lib/deviceStorage.ts'
import './personalCloud.css'

const filters = ['All types', 'Images', 'Videos', 'Audio', 'Documents', 'Backups'] as const
type Filter = typeof filters[number]
function matches(filter: Filter, entry: CloudEntry) {
  const { type } = fileFormat(entry)
  switch (filter) {
    case 'Images': return type === 'image'
    case 'Videos': return type === 'video'
    case 'Audio': return type === 'audio'
    case 'Backups': return type === 'history'
    case 'Documents': return ['pdf', 'docx', 'pptx', 'xlsx', 'text'].includes(type)
    default: return true
  }
}
const errorText = (err: unknown) => err instanceof Error ? err.message : String(err)
type Page = Awaited<ReturnType<PersonalVault['browse']>>
function capacityLabel(location: CloudLocation, stat: Capacity | null | undefined) {
  return location.problem ?? (stat ? `${size(stat.availableBytes)} free of ${size(stat.capacityBytes)}`
    : stat === null ? 'Estimate unavailable' : 'Checking…')
}

type Transfer = (signal: AbortSignal, progress: (n: number, total: number) => void) => Promise<string>
type SavePicker = (options: { suggestedName: string }) => Promise<{ createWritable(): Promise<WritableStream<Uint8Array>> }>
const pageSize = 24
function listingSummary(page: Page, subset: boolean, offset: number) {
  if (subset && (offset || page.more)) return 'Items ' + (offset + 1) + '–' + (offset + page.entries.length)
  const count = subset ? page.entries.length : page.count
  const bytes = subset ? page.entries.reduce((total, item) => total + item.size, 0) : page.bytes
  return count.toLocaleString() + (count === 1 ? ' item' : ' items') + ' · ' + size(bytes)
}

async function readSmall(vault: PersonalVault, entry: CloudEntry, progress: (n: number, total: number) => void, signal: AbortSignal) {
  if (entry.size > 128 * 1024 * 1024) throw new Error('Files over 128 MiB need a browser that supports streaming downloads.')
  const parts: BlobPart[] = []
  for await (const part of vault.download(entry, progress, signal)) parts.push(part)
  signal.throwIfAborted()
  return new Blob(parts, { type: 'application/octet-stream' })
}

async function downloadFile(vault: PersonalVault, entry: CloudEntry, progress: (n: number, total: number) => void, signal: AbortSignal) {
  const picker = (window as Window & { showSaveFilePicker?: SavePicker }).showSaveFilePicker
  if (picker) {
    const handle = await picker.call(window, { suggestedName: entry.name })
    const writer = (await handle.createWritable()).getWriter()
    try {
      for await (const part of vault.download(entry, progress, signal)) await writer.write(part)
      signal.throwIfAborted()
      await writer.close()
    } catch (err) {
      await writer.abort().catch(() => {})
      throw err
    }
  } else {
    const url = URL.createObjectURL(await readSmall(vault, entry, progress, signal))
    const anchor = document.createElement('a')
    anchor.href = url
    anchor.download = entry.name
    anchor.click()
    setTimeout(() => URL.revokeObjectURL(url), 60_000)
  }
}

export default function PersonalCloud({ engine, checkingLocal, onBusyChange }: {
  engine: AgnostrEngine
  checkingLocal: readonly string[]
  onBusyChange: (busy: boolean) => void
}) {
  const { aggregate, identity, deviceSync } = engine
  const owner = identity.masterPubkey
  const { cloud, getProfileCloudKey } = aggregate
  const [location, setLocation] = useState('local')
  const [path, setPath] = useState<CloudEntry[]>([])
  const folder = path.at(-1)
  const [order, setOrder] = useState<CloudOrder>('name')
  const [filter, setFilter] = useState<Filter>('All types')
  const [grid, setGrid] = useState(() => {
    try { return localStorage.getItem('agnostr:cloud:view') === 'grid' } catch { return false }
  })
  const [expanded, setExpanded] = useState(false)
  const changeView = (next: boolean) => {
    setGrid(next)
    try { localStorage.setItem('agnostr:cloud:view', next ? 'grid' : 'list') } catch { /* View stays in memory. */ }
  }
  const [dropTarget, setDropTarget] = useState('')
  const dragged = useRef<CloudEntry | undefined>(undefined)
  const [panel, setPanel] = useState<Panel>()
  const [stats, setStats] = useState<Record<string, Capacity | null>>({})
  const [key, setKey] = useState<CryptoKey>()
  const [keyError, setKeyError] = useState('')
  const [persistent, setPersistent] = useState<boolean>()
  const [query, setQuery] = useState('')
  const [offset, setOffset] = useState(0)
  const [interrupted, setInterrupted] = useState(0)
  const [page, setPage] = useState<Page>()
  const fullListing = useRef<Page | undefined>(undefined)
  const [loadError, setLoadError] = useState('')
  const search = useRef<HTMLInputElement>(null)
  const heading = useRef<HTMLDivElement>(null)
  const [error, setError] = useState('')
  const [notice, setNotice] = useState('')
  const [task, setTask] = useState('')
  const [fraction, setFraction] = useState<number>()
  const [refresh, setRefresh] = useState(0)
  const abort = useRef<AbortController | null>(null)
  const [local, setLocal] = useState<File>()
  const input = useRef<HTMLInputElement>(null)
  const pick = (share: boolean) => {
    if (!input.current) return
    input.current.multiple = !share
    input.current.click()
  }

  useEffect(() => {
    let live = true
    if (typeof navigator.storage?.persisted === 'function' && typeof navigator.storage?.persist === 'function') {
      void navigator.storage.persisted().then(value => { if (live) setPersistent(value) }).catch(() => {})
    }
    void getProfileCloudKey().then(next => {
      if (live) setKey(next)
    }).catch(err => {
      if (live) setKeyError(errorText(err))
    })
    return () => { live = false; abort.current?.abort() }
  }, [getProfileCloudKey])

  const devices = cloudDevices(aggregate.hosts.filter(h =>
    h.hostPubkey === location || !checkingLocal.includes(h.hostPubkey)))
  const locations = devices.flatMap(d => d.locations)
  const selectedDevice = devices.find(d => d.locations.some(l => l.id === location))
  const targets = locations.filter(l => !l.problem)
  const locationIds = targets.map(l => l.id).sort().join(',')
  const selected = locations.find(l => l.id === location)
  const active = selected && !selected.problem
  const storeFor = useCallback((id: string) => ({
    ...(id === 'local' ? localCloudStore(owner) : hostStore(cloud, id)),
    journal: uploadJournal(owner, `profile/${id}`),
  }), [owner, cloud])
  const vault = useMemo(() => key && active ? new PersonalVault(storeFor(location), owner, key) : null, [key, active, location, owner, storeFor])

  useEffect(() => {
    let live = true
    for (const id of locationIds.split(',')) {
      const request = id === 'local' ? sampleDeviceStorage(true) : cloud.stat(id)
      void request.catch(() => null).then(value => {
        if (live) setStats(prev => ({ ...prev, [id]: value ?? null }))
      })
    }
    return () => { live = false }
  }, [cloud, locationIds, refresh])

  const capacities = devices.map(d => deviceCapacity(d, stats))
  const available = capacities.reduce((sum, stat) => sum + (stat?.availableBytes ?? 0), 0)
  const selectedStat = stats[location]

  useEffect(() => {
    let current = true
    void vault?.pendingCleanup().then(n => { if (current) setInterrupted(n) }).catch(() => {})
    return () => { current = false }
  }, [vault, refresh])

  useEffect(() => {
    fullListing.current = undefined
  }, [vault, folder, order, refresh])

  useEffect(() => {
    if (fullListing.current && !offset) return
    const controller = new AbortController()
    let current = true
    const timer = setTimeout(() => {
      if (!vault) return
      void vault.browse(query, offset, pageSize, {
        folder, order, signal: controller.signal, accept: filter === 'All types' ? undefined : entry => matches(filter, entry),
      }).then(result => {
        if (!current) return
        if (!result.entries.length && offset) { setOffset(0); return }
        if (!result.more && !offset && !query && filter === 'All types') fullListing.current = result
        setLoadError('')
        setPage(result)
      }).catch(err => {
        if (current) { setPage(undefined); setLoadError(errorText(err)) }
      })
    }, query ? 125 : 0)
    return () => { current = false; controller.abort(); clearTimeout(timer) }
  }, [vault, query, offset, refresh, folder, order, filter])

  const run = async (title: string, fn: Transfer) => {
    if (abort.current) return
    const controller = new AbortController()
    abort.current = controller
    setTask(title)
    setNotice('')
    setError('')
    setFraction(undefined)
    try {
      const message = await fn(controller.signal, (n, total) => setFraction(total ? n / total : 1))
      setNotice(message)
    } catch (err) {
      if (err instanceof DOMException && err.name === 'AbortError') setNotice('Cancelled.')
      else setError(errorText(err))
    } finally {
      abort.current = null
      setTask('')
      setRefresh(r => r + 1)
    }
  }
  useEffect(() => {
    if (!notice || panel) return
    const timer = setTimeout(() => setNotice(''), 4500)
    return () => clearTimeout(timer)
  }, [notice, panel])
  const busy = Boolean(task)
  useEffect(() => {
    if (busy || local || panel || engine.torrents.sharesModalOpen) return
    const shortcut = (event: KeyboardEvent) => {
      if (event.defaultPrevented || event.key !== '/' || event.ctrlKey || event.metaKey || event.altKey ||
          !(event.target instanceof HTMLElement) || event.target.isContentEditable ||
          event.target.closest('input, select, textarea, dialog, [role="dialog"]') ||
          !search.current?.getClientRects().length) return
      event.preventDefault()
      search.current.focus()
      search.current.select()
    }
    window.addEventListener('keydown', shortcut)
    return () => window.removeEventListener('keydown', shortcut)
  }, [busy, local, panel, engine.torrents.sharesModalOpen])
  useEffect(() => {
    if (!busy) return
    onBusyChange(true)
    return () => onBusyChange(false)
  }, [busy, onBusyChange])

  const switchLocation = (id: string) => {
    setPage(undefined)
    setOffset(0)
    setQuery('')
    setError('')
    setNotice('')
    setLoadError('')
    setPath([])
    setPanel(undefined)
    setFilter('All types')
    setInterrupted(0)
    setLocation(id)
    setExpanded(false)
  }

  const navigate = (next: CloudEntry[]) => {
    if (next.at(-1)?.id !== folder?.id) heading.current?.scrollIntoView({ block: 'nearest' })
    setPath(next)
    setOffset(0)
    setFilter('All types')
    setQuery('')
    setPage(undefined)
    setRefresh(n => n + 1)
    setPanel(undefined)
    setError('')
    setNotice('')
    setLoadError('')
  }
  const changePage = (at: number) => {
    setPage(undefined)
    setOffset(at)
    heading.current?.scrollIntoView({ block: 'nearest' })
  }
  const find = (value: string, type: Filter) => {
    setQuery(value)
    setFilter(type)
    setOffset(0)
    const listing = fullListing.current
    if (listing) {
      const prefix = value.normalize('NFKC').toLowerCase()
      const entries = listing.entries.filter(item => item.name.normalize('NFKC').toLowerCase().startsWith(prefix) && matches(type, item))
      setPage({ ...listing, entries })
    } else setPage(undefined)
  }
  const close = () => { if (!busy) { setPanel(undefined); setLocal(undefined); setError(''); setNotice('') } }
  const show = (next: Panel) => {
    if (busy) return
    setError('')
    setNotice('')
    if (next.action === 'preview' && next.entry.kind === 'folder') navigate([...path, next.entry])
    else setPanel(next)
  }
  const filtered = Boolean(query) || filter !== 'All types'
  useBackHandler((expanded || filtered || !!folder) && !panel && !local, () => {
    if (busy) return
    if (expanded) setExpanded(false)
    else if (filtered) find('', 'All types')
    else navigate(path.slice(0, -1))
  })

  const upload = (files: File[], target = folder) => {
    if (!files.length || !vault || !selected || busy || !page) return
    void run('Encrypting files', async (signal, progress) => {
      for (const [i, file] of files.entries()) {
        signal.throwIfAborted()
        setTask('Encrypting ' + file.name + ' · ' + (i + 1) + '/' + files.length)
        await vault.upload(file.name, file, 'file', progress, signal, target)
      }
      navigate(path)
      return 'Saved ' + files.length + (files.length === 1 ? ' file' : ' files') + (target ? ' in ' + target.name : '') + '.'
    })
  }
  const rowAt = (node: EventTarget) => {
    const id = node instanceof Element && node.closest<HTMLElement>('[data-cloud-id]')?.dataset.cloudId
    return id ? page?.entries.find(item => item.id === id) : undefined
  }
  const move = (file: CloudEntry, target?: CloudEntry) => {
    if (!vault || busy) return
    void run('Moving file', async () => {
      await vault.moveToFolder(file, target)
      setPanel(undefined)
      return 'Moved to ' + (target?.name ?? 'All files') + '.'
    })
  }

  const save = (entry: CloudEntry) => {
    if (!vault) return
    void run('Downloading', async (signal, progress) => {
      await downloadFile(vault, entry, progress, signal)
      return 'Decrypted for download.'
    })
  }
  const toast = notice && !error && !task && !panel && !local
  const status = (task || notice || error) && <div className={'ac-row ac-status' + (toast ? ' is-toast' : '')} role={error ? 'alert' : 'status'}>
    {task ? <>
      <span className="ac-grow">{task}<progress value={fraction} max={1} /></span>
      {fraction !== undefined && <button onClick={() => abort.current?.abort()}>Cancel</button>}
    </> : toast ? <>
      {notice !== 'Cancelled.' && <Check size={17} />}{notice}
    </> : <>
      <span className={'ac-grow' + (error ? ' ac-error' : '')}>{error || notice}</span>
      <button className="ac-icon" aria-label="Dismiss" onClick={() => { setError(''); setNotice('') }}><X size={15} /></button>
    </>}
  </div>
  const sendFile = <button disabled={busy || !key} onClick={() => pick(true)} title="Share from device" aria-label="Share from device">
    <Send size={18} /><span className="ac-send-long">Share from device</span><span className="ac-send-short">Send</span>
  </button>
  const entry = panel?.entry
  const summary = page && active ? listingSummary(page, !!folder || filtered, offset) : 'Personal Cloud'
  const canUpload = !!page && !busy && !!vault && !!selected
  return <div className="ag-cloud">
    <input ref={input} type="file" multiple hidden onChange={e => {
      const files = Array.from(e.target.files ?? [])
      const share = !e.target.multiple
      e.target.value = ''
      e.target.multiple = true
      if (share && files.length) {
        setError('')
        setNotice('')
        setLocal(files[0])
      } else upload(files)
    }} />
    <div className="ac-compact">
      <button aria-expanded={expanded} aria-controls="ac-storage-panel" onClick={() => setExpanded(!expanded)} title="Storage devices">
        <Cloud size={20} /><span>{selected?.name ?? 'Choose storage'}</span><ChevronDown size={15} />
      </button>
      {sendFile}
      <button disabled={busy} aria-label="File Shares" title="File Shares" onClick={() => engine.torrents.setSharesModalOpen(true)}>
        <Link2 size={19} />Shares{engine.torrents.activeShareCount > 0 && <i />}
      </button>
    </div>
    <aside className={'ac-storage' + (expanded ? ' is-expanded' : '')} id="ac-storage-panel">
      <div className="ac-row ac-storage-title">
        <div className="ac-grow"><small>Total free space</small><strong className="ac-total">{capacities.some(Boolean) ? size(available) : '—'}</strong></div>
        <button className="ac-icon" disabled={busy} title="Refresh storage" aria-label="Refresh storage" onClick={() => {
          setStats({}); setRefresh(r => r + 1); aggregate.refreshHosts()
        }}><RefreshCw size={16} /></button>
      </div>
      <div className="ac-devices" role="group" aria-label="Storage devices">
        {devices.map((device, index) => {
          const first = device.locations[0]
          const grouped = device.locations.length > 1
          const stat = capacities[index]
          const Icon = first.localDisk ? HardDrive : Server
          const current = device === selectedDevice
          return <button key={device.id} className="ac-device" disabled={busy || !!first.problem} aria-pressed={current}
            onClick={() => {
              if (!current) switchLocation(first.id)
              else if (!grouped) setExpanded(false)
            }}>
            <Icon size={19} aria-hidden="true" />
            <span className="ac-grow"><strong>{device.name}</strong>
              <small>{grouped && stat ? size(stat.availableBytes) + ' available' : capacityLabel(first, stats[first.id])}</small>
              {stat && <meter aria-label={device.name + ' space used'} min={0} max={stat.capacityBytes} value={stat.capacityBytes - stat.availableBytes} />}
            </span>
            {current && <Check size={15} aria-hidden="true" />}
          </button>
        })}
      </div>
      {checkingLocal.length > 0 && <small role="status">Checking local storage…</small>}
      {selected && selectedDevice && selectedDevice.locations.length > 1 && <div className="ac-libraries">
        <div role="group" aria-label="Storage on this computer" className="ac-switch">
          {selectedDevice.locations.map(l => <button key={l.id} disabled={busy || !!l.problem}
            aria-pressed={l.id === location} onClick={() => { if (l.id !== location) switchLocation(l.id) }}>
            {l.name}{l.problem && ' · ' + l.problem}
          </button>)}
        </div>
        <small>{capacityLabel(selected, selectedStat)}</small>
      </div>}
      <details className="ac-settings">
        <summary>Storage details</summary>
        <small>The estimate counts each computer once using its larger free space estimate. Browser files are deleted if you clear site data.</small>
        {active && selectedStat?.usedBytes !== undefined && <small>{size(selectedStat.usedBytes)} stored, including shares</small>}
        {persistent !== undefined && <>
          <small>Local storage · {persistent ? 'persistent' : 'best effort'}</small>
          {!persistent && <button disabled={busy} onClick={() => void run('Requesting persistent storage', async () => {
            const granted = await navigator.storage.persist()
            setPersistent(granted)
            return granted ? 'Persistent storage enabled.' : 'Your browser kept the default storage policy.'
          })}>Request persistent storage</button>}
        </>}
        {deviceSync.linkedDevices.length > 0 && <>
          <strong>Linked browsers</strong>
          {deviceSync.linkedDevices.map(d => <div key={d.deviceId}>
            {d.label}<small>{d.storage ? size(d.storage.availableBytes) + ' free · ' + new Date(d.storage.measuredAt).toLocaleString() : 'No report'}</small>
          </div>)}
          <small>Storage reports are excluded from the total.</small>
        </>}
        <small>To connect another computer, install <a href="https://github.com/hinsley/Agnostr/tree/main/aggregate-host#personal-cloud-and-file-pickup" target="_blank" rel="noreferrer">Aggregate Host {aggregate.latestHostVersion}</a> and pair it under Computers. Choose a folder and quota in its tray menu.</small>
      </details>
      <div className="ac-utilities">
        {sendFile}
        <button disabled={!canUpload} title="Save cached direct messages and group chats in this folder" onClick={() => void run('Backing up chats', async (signal, progress) => {
          const file = deviceSync.exportCloudHistory()
          if (file.size > 128 * 1024 * 1024) throw new Error('Chat backup exceeds the 128 MiB restore limit.')
          await vault!.upload('Chats ' + new Date().toISOString().slice(0, 19).replaceAll(':', '-') + '.json', file, 'history', progress, signal, folder)
          navigate(path)
          return 'Saved chat backup in ' + (folder?.name ?? selected?.name) + '.'
        })}><Database size={18} />Back up chats</button>
        <button disabled={busy} onClick={() => engine.torrents.setSharesModalOpen(true)}><Link2 size={19} />File Shares
          {engine.torrents.activeShareCount > 0 && <span>{engine.torrents.activeShareCount}</span>}
        </button>
      </div>
    </aside>
    <div className={'ac-library' + (dropTarget === 'library' ? ' is-dropping' : '')}
      onDragStart={e => {
        const file = rowAt(e.target)
        if (!file || !canUpload || file.kind === 'folder') return
        dragged.current = file
        e.dataTransfer.effectAllowed = 'move'
        e.dataTransfer.setData('application/x-agnostr-cloud', 'move')
      }}
      onDragEnd={() => { dragged.current = undefined; setDropTarget('') }}
      onDragOver={e => {
        if (!dragged.current && !e.dataTransfer.types.includes('Files')) return
        e.preventDefault()
        const target = rowAt(e.target)
        const id = target?.kind === 'folder' ? target.id : dragged.current ? '' : 'library'
        e.dataTransfer.dropEffect = !canUpload || !id ? 'none' : dragged.current ? 'move' : 'copy'
        if (canUpload) setDropTarget(id)
      }}
      onDragLeave={e => { if (!e.currentTarget.contains(e.relatedTarget as Node | null)) setDropTarget('') }}
      onDrop={e => {
        e.preventDefault()
        const file = dragged.current
        dragged.current = undefined
        setDropTarget('')
        if (!canUpload) return
        const item = rowAt(e.target)
        const target = item?.kind === 'folder' ? item : undefined
        if (!file) upload(Array.from(e.dataTransfer.files), target)
        else if (target && page.entries.includes(file)) move(file, target)
      }}
    >
      <div className="ac-row ac-heading" ref={heading}>
        <div className="ac-grow">
          <Breadcrumbs path={path} busy={busy} navigate={navigate} />
          <small className="ac-key" title="Encrypted with your Agnostr private key">
            <LockKeyhole size={13} aria-label="Encrypted" /><span className="ac-location">{selected?.name ?? 'Device removed'} · </span>
            {summary}
          </small>
        </div>
        <div className="ac-row ac-add">
          <button className="ac-icon" title="New folder" aria-label="New folder" disabled={!canUpload} onClick={() => show({ action: 'new' })}><FolderPlus size={21} /></button>
          <button className="ac-primary" title="Add files" aria-label="Add files" disabled={!canUpload} onClick={() => pick(false)}><Plus size={21} /><span>Add files</span></button>
        </div>
      </div>
      {!panel && !local && status}
      {keyError ? <p className="ac-error" role="alert">{keyError}</p> : !key ? <p>Opening encrypted library…</p> :
        !active ? <p>Select an available device.</p> : loadError ? <div className="ac-row">
          <p className="ac-error ac-grow" role="alert">{loadError}</p>
          <button onClick={() => { setLoadError(''); setRefresh(r => r + 1) }}>Retry</button>
        </div> : vault && <>
        {interrupted > 0 && <button disabled={busy} onClick={() => {
          if (window.confirm('Discard incomplete transfers on this device? This includes uploads idle for over 30 minutes. Completed files will remain.')) {
            void run('Reclaiming space', async signal => {
              await vault.reclaimInterrupted(signal)
              return 'Removed incomplete uploads.'
            })
          }
        }}>Clean up interrupted uploads ({interrupted})</button>}
        {(!page || !!page.entries.length || filtered) && <div className="ac-toolbar">
          <label className="ac-search"><Search size={17} /><input ref={search} type="search" aria-label="Find files by name" placeholder="Search files" title="Search by the start of a name (/)" value={query}
            disabled={busy} onChange={e => find(e.target.value, filter)} /></label>
          <label className={'ac-filter' + (filter !== 'All types' ? ' is-active' : '')} title={'File type · ' + filter}>
            <ListFilter size={20} /><select aria-label="File type" value={filter} disabled={busy} onChange={e => find(query, e.target.value as Filter)}>
              {filters.map(f => <option key={f}>{f}</option>)}
            </select><ChevronDown size={14} /></label>
          <label className={'ac-sort' + (order !== 'name' ? ' is-active' : '')} title="Sort files"><ArrowUpDown size={17} />
            <select aria-label="Sort files" disabled={busy} value={order} onChange={e => {
              setOrder(e.target.value as CloudOrder); setOffset(0); setPage(undefined)
            }}>
              <option value="name">Name A–Z</option><option value="reverse">Name Z–A</option>
              <option value="newest">Newest</option><option value="largest">Largest</option>
            </select><ChevronDown size={14} />
          </label>
          <div className="ac-switch" role="group" aria-label="View">
            <button className="ac-icon" aria-label="List view" title="List view" aria-pressed={!grid} onClick={() => changeView(false)}><List size={17} /></button>
            <button className="ac-icon" aria-label="Grid view" title="Grid view" aria-pressed={grid} onClick={() => changeView(true)}><LayoutGrid size={16} /></button>
          </div>
        </div>}
        {filter !== 'All types' && <button className="ac-clear-filter" disabled={busy}
          onClick={() => find(query, 'All types')}>{filter}<X size={14} /></button>}
        {!page ? <div className="ac-empty" role="status">Reading encrypted index…</div> :
          !page.entries.length ? <div className="ac-empty">
            {filtered ? <><Search size={32} /><h3>No matching files</h3>
              <button disabled={busy} onClick={() => find('', 'All types')}>Clear filters</button></> :
              <><div className="ac-empty-folder" aria-hidden="true"><LockKeyhole size={27} /></div>
                <h3>{folder ? 'This folder is empty' : 'No files yet'}</h3>
                <p>Files here are encrypted {location === 'local' ? 'in this browser' : 'on ' + selected.name}.</p>
                <button className="ac-primary" disabled={!canUpload} onClick={() => pick(false)}>Choose files</button>
                {location === 'local' && <small>Clearing site data removes local files. Use Copies to keep a backup on another device.</small>}</>}
          </div> : <>
            <div className={grid ? 'ac-files is-grid' : 'ac-files'}>
              {page.entries.map(item => <FileRow key={item.id} entry={item} vault={vault} thumbnails={location === 'local'} highlighted={dropTarget === item.id}
                busy={busy} onOpen={action => show({ entry: item, action })} save={() => save(item)} />)}
            </div>
            {(offset > 0 || page.more) && <div className="ac-row ac-pagination">
              <button disabled={busy || !offset} onClick={() => changePage(offset - pageSize)}><ArrowLeft size={14} />Previous</button>
              <small>{offset + 1}–{offset + page.entries.length}</small>
              <button disabled={busy || !page.more} onClick={() => changePage(offset + pageSize)}>Next<ArrowRight size={14} /></button>
            </div>}
          </>}
      </>}
    </div>
    {local && key && <CloudDialog title={local.name} type={fileFormat(local).type} subtitle={size(local.size) + ' · This device'} onClose={close}>
      <CloudShare engine={engine} local={local} busy={busy} run={run} done={() => setLocal(undefined)} />
      {status}
    </CloudDialog>}
    {panel && key && vault && selected && <CloudDialog title={panel.action === 'new' ? 'New folder' : panel.entry.name}
      type={entry && fileFormat(entry).type}
      subtitle={entry && (entry.kind === 'folder' ? 'Folder' : size(entry.size)) + ' · ' + selected.name}
      wide={panel.action === 'preview'} onClose={close}>
      {panel.action === 'new' || panel.action === 'rename' ? <NameForm entry={entry} busy={busy} onSave={name => {
        void run(entry ? 'Renaming' : 'Creating folder', async () => {
          if (entry) await vault.rename(entry, name)
          else await vault.createFolder(name, folder)
          navigate(path)
          return entry ? 'Renamed.' : 'Folder created.'
        })
      }} /> : entry && <>
        {panel.action === 'preview' ? <>
          <FilePreview key={entry.id} vault={vault} file={entry} />
          <div className="ac-row ac-preview-bar">
            <small className="ac-grow">{size(entry.size)}</small>
            {!busy && <FileNavigation entries={page?.entries ?? []} entry={entry} onSelect={next => show({ action: 'preview', entry: next })} />}
            <button disabled={busy} onClick={() => save(entry)}><Download size={15} />Save</button>
            {entry.kind === 'file' && <button disabled={busy} className="ac-primary" onClick={() => show({ action: 'share', entry })}><Share2 size={15} />Share</button>}
            <button className="ac-icon" aria-label="More actions" disabled={busy} onClick={() => show({ action: 'more', entry })}><Ellipsis size={20} /></button>
          </div>
        </> : <>
          {panel.action === 'share' ? <CloudShare engine={engine} entry={entry} vault={vault} busy={busy} run={run} done={() => setPanel(undefined)} /> :
            panel.action === 'move' ? <FolderPicker entry={entry} vault={vault} busy={busy} onMove={target => move(entry, target)} /> :
            panel.action === 'copies' ? <div className="ac-copies">
              <small>Each additional copy uses {size(entry.size)} plus encryption overhead. Choose another physical device for protection against outages. Copies are independent.</small>
              {devices.map(device => <div key={device.id} className="ac-copy-device">
                {device.locations.length > 1 && <strong>{device.name} · This computer</strong>}
                {device.locations.map(other => <CopyLocation key={other.id} source={selected} location={other} available={stats[other.id]?.availableBytes}
                  vault={vault} entry={entry} storeFor={storeFor} owner={owner} cloudKey={key} busy={busy} run={run} refresh={refresh}
                  onMove={() => setPanel(undefined)} />)}
              </div>)}
              {devices.length === 1 && <small>Pair another computer under Computers for a separate backup.</small>}
            </div> : <div className="ac-actions">
              <small>{new Date(entry.createdAt).toLocaleString()}</small>
              <button disabled={busy} onClick={() => show({ action: 'preview', entry })}><Eye size={17} />{entry.kind === 'folder' ? 'Open folder' : 'Preview'}</button>
              {entry.kind !== 'folder' && <>
                <button disabled={busy} onClick={() => save(entry)}><Download size={17} />Save</button>
                {entry.kind === 'history' ? <button disabled={busy} onClick={() => {
                  if (window.confirm('Merge this backup into your current chat history?')) void run('Restoring chats', async (signal, progress) => {
                    const text = await (await readSmall(vault, entry, progress, signal)).text()
                    signal.throwIfAborted()
                    return 'Merged ' + deviceSync.restoreCloudHistory(text) + ' messages.'
                  })
                }}><Database size={17} />Restore</button> :
                  <button disabled={busy} onClick={() => show({ action: 'share', entry })}><Share2 size={17} />Share</button>}
                <button disabled={busy} onClick={() => show({ action: 'copies', entry })}><Copy size={17} />Copies</button>
                <button disabled={busy} onClick={() => show({ action: 'move', entry })}><FolderInput size={17} />Move to folder</button>
              </>}
              <button disabled={busy} onClick={() => show({ action: 'rename', entry })}><Pencil size={17} />Rename</button>
              <button className="ac-remove" aria-label={'Delete ' + entry.name} disabled={busy} onClick={() => {
                if (window.confirm('Delete “' + entry.name + '” from ' + selected.name + '? File Shares and independent copies are separate.')) {
                  void run('Deleting', async () => {
                    await vault.remove(entry)
                    setPanel(undefined)
                    return entry.kind === 'folder' ? 'Folder deleted.' : 'File deleted.'
                  })
                }
              }}><Trash2 size={17} />Delete</button>
            </div>}
        </>}
      </>}
      {status}
    </CloudDialog>}
  </div>
}

function CopyLocation({ source, location, available, vault, entry, storeFor, owner, cloudKey, busy, run, refresh, onMove }: {
  source: CloudLocation
  location: CloudLocation
  available?: number
  vault: PersonalVault
  entry: CloudEntry
  storeFor: (id: string) => ReturnType<typeof localCloudStore>
  owner: string
  cloudKey: CryptoKey
  busy: boolean
  run: (title: string, fn: Transfer) => Promise<void>
  refresh: number
  onMove: () => void
}) {
  const current = source.id === location.id
  const other = useMemo(() => current ? vault : new PersonalVault(storeFor(location.id), owner, cloudKey),
    [current, vault, storeFor, location.id, owner, cloudKey])
  const [copy, setCopy] = useState<CloudEntry | null>()
  const [verified, setVerified] = useState('')
  const [problem, setProblem] = useState('')
  useEffect(() => {
    if (location.problem) return
    let live = true
    void other.findCopy(entry).then(result => {
      if (live) { setCopy(result ?? null); setProblem('') }
    }).catch(err => {
      if (live) { setCopy(undefined); setProblem(errorText(err)) }
    })
    return () => { live = false }
  }, [other, entry, location.problem, refresh])

  const place = (move: boolean) => {
    const prompt = move
      ? `Move “${entry.name}” to ${location.name}? The copy on ${source.name} will be removed after verification.`
      : `Keep an additional ${size(entry.size)} copy of “${entry.name}” on ${location.name}?`
    if (!window.confirm(prompt)) return
    void run(`${move ? 'Moving' : 'Copying'} to ${location.name}`, async (signal, progress) => {
      const result = await vault.transfer(entry, other, move, progress, signal)
      if (move) onMove()
      setCopy(result)
      setVerified(result.manifest)
      return `${move ? 'Moved' : 'Copied'} and verified on ${location.name}.`
    })
  }
  const shortage = available !== undefined && available < entry.size
  const status = location.problem || problem || (copy === undefined ? 'Checking…'
    : copy ? verified === copy.manifest ? 'Verified this session' : 'In library'
    : shortage ? 'Insufficient space' : 'No copy')
  return <div className="ac-row">
    <div className="ac-grow"><strong>{location.name}</strong>
      <small>{status}{!current && source.localDisk && location.localDisk && ' · Same computer'}</small>
    </div>
    {!location.problem && !problem && (copy ? <button disabled={busy} onClick={() => {
      void run(`Verifying on ${location.name}`, async (signal, progress) => {
        setVerified('')
        await other.verify(copy, progress, signal)
        setVerified(copy.manifest)
        return `Verified “${entry.name}” on ${location.name}.`
      })
    }}>Verify</button> : !current && copy === null && <>
      <button disabled={busy || shortage} onClick={() => place(false)}>Add copy</button>
      <button disabled={busy || shortage} onClick={() => place(true)}>Move</button>
    </>)}
  </div>
}
