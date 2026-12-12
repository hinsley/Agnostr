import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { ArrowLeft, ArrowRight, Check, Cloud, Copy, Database, Download, File, HardDrive, Lock, RefreshCw, Search, Server, Trash2, Upload } from 'lucide-react'
import type { AgnostrEngine } from '../types/protocol.ts'
import { PersonalVault, hostStore, type CloudEntry } from '../lib/cloudVault.ts'
import { localCloudStore, uploadJournal } from '../lib/cloudLocal.ts'
import { cloudDevices, deviceCapacity, type CloudLocation, type Capacity } from '../lib/cloudDevices.ts'
import { sampleDeviceStorage } from '../lib/deviceStorage.ts'
import './personalCloud.css'

const units = ['B', 'KiB', 'MiB', 'GiB', 'TiB', 'PiB']
const size = (n: number) => {
  const i = n > 0 ? Math.min(units.length - 1, Math.floor(Math.log2(n) / 10)) : 0
  return `${(n / 1024 ** i).toLocaleString(undefined, { maximumFractionDigits: 1 })} ${units[i]}`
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

async function readSmall(vault: PersonalVault, entry: CloudEntry, progress: (n: number, total: number) => void, signal: AbortSignal) {
  if (entry.size > 128 * 1024 * 1024) throw new Error('This browser needs a streaming file picker for files over 128 MiB. Try downloading on desktop Chrome.')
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

export default function PersonalCloud({ engine, localOs, onBusyChange }: {
  engine: AgnostrEngine
  localOs: 'macos' | 'linux' | 'windows' | null
  onBusyChange: (busy: boolean) => void
}) {
  const { aggregate, identity, deviceSync } = engine
  const owner = identity.masterPubkey
  const { cloud, getProfileCloudKey } = aggregate
  const [location, setLocation] = useState('local')
  const [managing, setManaging] = useState('')
  const [stats, setStats] = useState<Record<string, Capacity | null>>({})
  const [key, setKey] = useState<CryptoKey>()
  const [keyError, setKeyError] = useState('')
  const [persistent, setPersistent] = useState<boolean>()
  const [query, setQuery] = useState('')
  const [offset, setOffset] = useState(0)
  const [interrupted, setInterrupted] = useState(0)
  const [page, setPage] = useState<Page>()
  const [loadError, setLoadError] = useState('')
  const [error, setError] = useState('')
  const [notice, setNotice] = useState('')
  const [task, setTask] = useState('')
  const [fraction, setFraction] = useState<number>()
  const [refresh, setRefresh] = useState(0)
  const abort = useRef<AbortController | null>(null)
  const input = useRef<HTMLInputElement>(null)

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

  const devices = cloudDevices(aggregate.hosts)
  const locations = devices.flatMap(d => d.locations)
  const selectedDevice = devices.find(d => d.locations.some(l => l.id === location))
  const targets = locations.filter(l => !l.problem)
  const locationIds = targets.map(l => l.id).sort().join(',')
  const selected = locations.find(l => l.id === location)
  const active = selected && !selected.problem
  const canMarkLocal = localOs && aggregate.hosts.some(h => h.authorized && h.hostPubkey === location && h.os === localOs)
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
    const timer = setTimeout(() => {
      if (!vault) return
      void vault.browse(query, offset, pageSize).then(result => {
        if (!current) return
        if (!result.entries.length && offset) { setOffset(0); return }
        setLoadError('')
        setPage(result)
      }).catch(err => {
        if (current) { setPage(undefined); setLoadError(errorText(err)) }
      })
    }, query ? 200 : 0)
    return () => { current = false; clearTimeout(timer) }
  }, [vault, query, offset, refresh])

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
  const busy = Boolean(task)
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
    setManaging('')
    setInterrupted(0)
    setLocation(id)
  }
  return <div className="ag-cloud">
    <section>
      <div className="ac-row">
        <Cloud size={21} />
        <div className="ac-grow"><strong className="ac-total">{capacities.some(Boolean) ? size(available) : '—'}</strong><small>Estimated space available now</small></div>
        <button disabled={busy} aria-label="Refresh storage" onClick={() => {
          setStats({}); setRefresh(r => r + 1); aggregate.refreshHosts()
        }}><RefreshCw size={15} />Refresh</button>
      </div>
      <div className="ac-devices" role="group" aria-label="Storage devices">
        {devices.map((device, index) => {
          const first = device.locations[0]
          const grouped = device.locations.length > 1
          const stat = capacities[index]
          const Icon = first.localDisk ? HardDrive : Server
          const current = device === selectedDevice
          return <button key={device.id} className="ac-device" disabled={busy || !!first.problem} aria-pressed={current}
            onClick={() => { if (!current) switchLocation(first.id) }}>
            <Icon size={18} aria-hidden="true" />
            <span className="ac-grow"><strong>{device.name}</strong>
              {grouped ? <small>This computer · {stat ? `${size(stat.availableBytes)} available` : capacityLabel(first, stats[first.id])}</small>
                : <small>{capacityLabel(first, stats[first.id])}</small>}
              {!grouped && stat?.usedBytes !== undefined && <small>{size(stat.usedBytes)} stored, including shares</small>}
              {!grouped && stat && <meter aria-label={`${device.name} space used`} min={0} max={stat.capacityBytes} value={stat.capacityBytes - stat.availableBytes} />}
            </span>
            {current && <Check size={16} aria-hidden="true" />}
          </button>
        })}
      </div>
      {canMarkLocal && <div className="ac-row">
        <button disabled={busy} onClick={() => aggregate.setHostIsLocalMachine(location, true)}>Mark as this computer</button>
        <small className="ac-grow">Group this host with the browser if both run on this computer.</small>
      </div>}
      {selected && selectedDevice && selectedDevice.locations.length > 1 && <div className="ac-libraries">
        <div role="group" aria-label="Storage on this computer" className="ac-row">
          {selectedDevice.locations.map(l => <button key={l.id} disabled={busy || !!l.problem}
            aria-pressed={l.id === location} onClick={() => { if (l.id !== location) switchLocation(l.id) }}>
            {l.name}{l.problem && ` · ${l.problem}`}
          </button>)}
        </div>
        <small>{capacityLabel(selected, selectedStat)}
          {active && selectedStat?.usedBytes !== undefined && ` · ${size(selectedStat.usedBytes)} stored, including shares`}
        </small>
        {active && selectedStat && <meter aria-label={`${selected.name} space used`} min={0} max={selectedStat.capacityBytes}
          value={selectedStat.capacityBytes - selectedStat.availableBytes} />}
        <small>Both libraries share this computer. The total uses the larger estimate.</small>
      </div>}
      {location === 'local' && <small>Clearing site data deletes browser files. Save to Aggregate Host for access from other devices.</small>}
      {persistent !== undefined && <details>
        <summary>Local storage · {persistent ? 'persistent' : 'best effort'}</summary>
        <small>Persistent storage helps protect local files and your outbox when the browser needs space. Clearing site data still removes them.</small>
        {!persistent && <button disabled={busy} onClick={() => void run('Requesting persistent storage', async () => {
          const granted = await navigator.storage.persist()
          setPersistent(granted)
          return granted ? 'Persistent storage enabled.' : 'Your browser kept the default storage policy.'
        })}>Request persistent storage</button>}
      </details>}
      {deviceSync.linkedDevices.length > 0 && <details>
        <summary>Linked devices · last reports</summary>
        {deviceSync.linkedDevices.map(d => <div className="ac-row" key={d.deviceId}>
          <span className="ac-grow">{d.label}</span>
          <small>{d.storage ? `${size(d.storage.availableBytes)} free · ${new Date(d.storage.measuredAt).toLocaleString()}` : 'No report'}</small>
        </div>)}
        <small>Reports come from encrypted device sync. These browsers are not storage hosts and are excluded from the total.</small>
      </details>}
      <details>
        <summary>Connect another computer</summary>
        <small>Install <a href="https://github.com/hinsley/Agnostr/tree/main/aggregate-host#personal-cloud-and-file-pickup" target="_blank" rel="noreferrer">Aggregate Host 0.3.1 or newer</a> on a computer you own, pair it under Computers, then refresh here. Use the same Agnostr profile on your other devices. Keep the host running for remote access. Use Cloud Storage in its tray menu to choose a folder and limit.</small>
      </details>
    </section>

    {error && <p className="ac-error" role="alert">{error}</p>}
    {notice && <p role="status">{notice}</p>}
    {task && <div className="ac-row" role="status"><span className="ac-grow">{task}<progress value={fraction} max={1} /></span>
      {fraction !== undefined && <button onClick={() => abort.current?.abort()}>Cancel</button>}
    </div>}
    {keyError ? <p className="ac-error" role="alert">{keyError}</p> : !key ? <p>Opening encrypted library…</p> : <section>
      <div className="ac-row ac-library-heading">
        <div className="ac-grow"><h3>{selected?.name ?? 'Device removed'}</h3>
          {active && page && <small>{page.count.toLocaleString()} {page.count === 1 ? 'file' : 'files'} · {size(page.bytes)}</small>}
        </div>
        <small className="ac-key"><Lock size={13} aria-hidden="true" />Encrypted with your Agnostr key</small>
      </div>
      {!active ? <p>Select an available device above.</p> : loadError ? <p role="alert" className="ac-error">{loadError}</p> : vault && <>
        {interrupted > 0 && <button disabled={busy} onClick={() => {
          if (window.confirm('Discard incomplete transfers on this device? This includes uploads idle for over 30 minutes. Completed files will remain.')) {
            void run('Reclaiming space', async signal => {
              await vault.reclaimInterrupted(signal)
              return 'Removed incomplete uploads.'
            })
          }
        }}>Clean up interrupted uploads ({interrupted})</button>}
        <input ref={input} type="file" multiple hidden onChange={e => {
          const files = Array.from(e.target.files ?? [])
          e.target.value = ''
          if (!files.length) return
          void run('Encrypting files', async (signal, progress) => {
            for (const [i, file] of files.entries()) {
              signal.throwIfAborted()
              setTask(`Encrypting ${file.name} · ${i + 1}/${files.length}`)
              await vault.upload(file.name, file, 'file', progress, signal)
            }
            setQuery(''); setOffset(0)
            return `Saved ${files.length} ${files.length === 1 ? 'file' : 'files'} on ${selected.id === 'local' ? 'this browser' : selected.name}.`
          })
        }} />
        <div className="ac-row">
          <button className="ac-primary" disabled={busy || !page} onClick={() => input.current?.click()}><Upload size={15} />Add files</button>
          <button disabled={busy || !page} onClick={() => void run('Backing up chats', async (signal, progress) => {
            const file = deviceSync.exportCloudHistory()
            if (file.size > 128 * 1024 * 1024) throw new Error('Chat backup exceeds the 128 MiB restore limit.')
            await vault.upload(`Chats ${new Date().toISOString().slice(0, 19).replaceAll(':', '-')}.json`, file, 'history', progress, signal)
            setQuery(''); setOffset(0)
            return `Saved chat backup on ${selected.id === 'local' ? 'this browser' : selected.name}.`
          })}><Database size={15} />Back up chats</button>
        </div>
        <small>Backups include cached direct messages and joined group chats. Restore merges missing messages into this profile.</small>
        <label className="ac-search"><Search size={16} /><input type="search" aria-label="Find files by name" placeholder="Search by start of filename" value={query} onChange={e => { setQuery(e.target.value); setOffset(0); setPage(undefined) }} /></label>
        {!page ? <small>Reading index…</small> : !page.entries.length ? <p>{query ? 'No matching files.' : 'No files in this library yet.'}</p> : <>
          {page.entries.map(entry => <div className="ac-file" key={entry.id}>
            <div className="ac-row">{entry.kind === 'history' ? <Database size={17} /> : <File size={17} />}
              <div className="ac-grow"><strong>{entry.name}</strong>
                <small>{size(entry.size)} · {new Date(entry.createdAt).toLocaleString()}</small></div>
            </div>
            <div className="ac-row">
              <button disabled={busy} onClick={() => void run('Downloading', async (signal, progress) => {
                await downloadFile(vault, entry, progress, signal)
                return 'Decrypted for download.'
              })}><Download size={14} />Save</button>
              {entry.kind === 'history' && <button disabled={busy} onClick={() => {
                if (window.confirm('Merge this backup into your current chat history?')) void run('Restoring chats', async (signal, progress) => {
                  const text = await (await readSmall(vault, entry, progress, signal)).text()
                  signal.throwIfAborted()
                  return `Merged ${deviceSync.restoreCloudHistory(text)} messages.`
                })
              }}>Restore</button>}
              <button disabled={busy} aria-expanded={managing === entry.id} onClick={() => setManaging(managing === entry.id ? '' : entry.id)}>
                <Copy size={14} />Copies
              </button>
              <button className="ac-remove" aria-label={`Delete ${entry.name}`} disabled={busy} onClick={() => {
                if (window.confirm(`Delete “${entry.name}” from ${selected.name}? This cannot be undone.`)) void run('Deleting file', async () => {
                  await vault.remove(entry)
                  return 'File deleted.'
                })
              }}><Trash2 size={15} /></button>
            </div>
            {managing === entry.id && <div className="ac-copies">
              <small>Each extra copy uses {size(entry.size)} plus encryption overhead. Choose a different physical device to protect against outages. Copies work independently and are never created automatically.</small>
              {devices.map(device => <div key={device.id} className="ac-copy-device">
                {device.locations.length > 1 && <strong>{device.name} · This computer</strong>}
                {device.locations.map(other => <CopyLocation key={other.id} source={selected} location={other} available={stats[other.id]?.availableBytes}
                  vault={vault} entry={entry} storeFor={storeFor} owner={owner} cloudKey={key} busy={busy} run={run} refresh={refresh} />)}
              </div>)}
              {devices.length === 1 && <small>Pair another computer under Computers for a separate backup.</small>}
            </div>}
          </div>)}
          {(offset > 0 || page.more) && <div className="ac-row">
            <button disabled={busy || !offset} onClick={() => { setPage(undefined); setOffset(offset - pageSize) }}><ArrowLeft size={14} />Previous</button>
            <small>{offset + 1}–{offset + page.entries.length}</small>
            <button disabled={busy || !page.more} onClick={() => { setPage(undefined); setOffset(offset + pageSize) }}>Next<ArrowRight size={14} /></button>
          </div>}
        </>}
      </>}
    </section>}
  </div>
}

function CopyLocation({ source, location, available, vault, entry, storeFor, owner, cloudKey, busy, run, refresh }: {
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
