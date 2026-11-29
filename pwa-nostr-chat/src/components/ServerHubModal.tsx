import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type { ChangeEvent, CSSProperties, FormEvent } from 'react'
import {
  Camera,
  Check,
  Hash,
  Link2,
  Loader2,
  Plus,
  QrCode,
  ShieldAlert,
  Sparkles,
  Trash2,
  Upload,
  X,
} from 'lucide-react'
import type { AgnostrEngine } from '../types/protocol.ts'
import type {
  ServerInvite,
  ServersEngine,
  ServerSummary,
} from '../types/servers.ts'
import type { SoundCue } from '../utils/sound.ts'
import { shortPubkey } from '../utils/identicon.ts'
import {
  getGroupSpecifier,
  hasUploadedGroupPicture,
  sanitizeGroupSpecifier,
} from '../utils/groupIcon.ts'
import { AvatarImg } from './AvatarImg.tsx'
import { IconCropModal } from './IconCropModal.tsx'
import type { QrShareTarget } from './QrShareModal.tsx'

export type ServerHubTab = 'create' | 'join'

export interface ServerHubModalProps {
  open: boolean
  initialTab?: ServerHubTab
  engine?: AgnostrEngine
  servers: ServersEngine
  onClose: () => void
  onJoinedServer?: (server: ServerSummary) => void
  onPlaySound?: (cue: SoundCue) => void
  onShowQr?: (target: QrShareTarget) => void
  onOpenScanner?: () => void
}

const ACCENT_CHOICES = [
  { id: 'blue', hex: '#3B82F6', label: 'Cobalt' },
  { id: 'indigo', hex: '#6366F1', label: 'Indigo' },
  { id: 'sky', hex: '#38BDF8', label: 'Sky' },
  { id: 'violet', hex: '#8B5CF6', label: 'Violet' },
  { id: 'amber', hex: '#F59E0B', label: 'Amber' },
  { id: 'rose', hex: '#FB7185', label: 'Coral' },
] as const

function readVerifiedCachedPicture(pubkey: string | undefined): string | undefined {
  if (!pubkey || typeof localStorage === 'undefined') return undefined
  const pk = pubkey.trim().toLowerCase()
  if (!/^[0-9a-f]{64}$/.test(pk)) return undefined
  try {
    const raw = localStorage.getItem('agnostr:v2:agora_profiles')
    if (!raw) return undefined
    const parsed = JSON.parse(raw) as unknown
    if (!Array.isArray(parsed)) return undefined
    for (const item of parsed) {
      if (!item || typeof item !== 'object') continue
      const entry = item as { pubkey?: unknown; picture?: unknown }
      if (typeof entry.pubkey === 'string' && entry.pubkey.toLowerCase() === pk) {
        if (typeof entry.picture === 'string' && /^https:\/\//i.test(entry.picture.trim())) {
          return entry.picture.trim()
        }
        return undefined
      }
    }
  } catch {
    // Ignore storage parse failures
  }
  return undefined
}

export function ServerHubModal({
  open,
  initialTab = 'create',
  engine,
  servers,
  onClose,
  onJoinedServer,
  onPlaySound,
  onOpenScanner,
}: ServerHubModalProps) {
  const [tab, setTab] = useState<ServerHubTab>(initialTab)

  // Create Group state
  const [nameDraft, setNameDraft] = useState('')
  const [descDraft, setDescDraft] = useState('')
  const [specifierDraft, setSpecifierDraft] = useState('')
  const [accentDraft, setAccentDraft] = useState<string>(ACCENT_CHOICES[0].hex)
  const [pendingIconBlob, setPendingIconBlob] = useState<Blob | null>(null)
  const [pendingIconPreviewUrl, setPendingIconPreviewUrl] = useState<string | null>(null)
  const [cropFile, setCropFile] = useState<File | null>(null)
  const [uploadingPendingIcon, setUploadingPendingIcon] = useState(false)
  const [failedPictureUrls, setFailedPictureUrls] = useState<Record<string, boolean>>({})
  const createIconInputRef = useRef<HTMLInputElement | null>(null)
  const pendingIconUrlRef = useRef<string | null>(null)
  const [channelsDraft, setChannelsDraft] = useState<string[]>(['general', 'off-topic'])
  const [newChannelDraft, setNewChannelDraft] = useState('')
  const [createError, setCreateError] = useState<string | null>(null)

  const setPendingIcon = useCallback((blob: Blob | null) => {
    if (pendingIconUrlRef.current) {
      URL.revokeObjectURL(pendingIconUrlRef.current)
      pendingIconUrlRef.current = null
    }
    if (blob) {
      const nextUrl = URL.createObjectURL(blob)
      pendingIconUrlRef.current = nextUrl
      setPendingIconBlob(blob)
      setPendingIconPreviewUrl(nextUrl)
    } else {
      setPendingIconBlob(null)
      setPendingIconPreviewUrl(null)
    }
  }, [])

  useEffect(() => {
    return () => {
      if (pendingIconUrlRef.current) {
        URL.revokeObjectURL(pendingIconUrlRef.current)
        pendingIconUrlRef.current = null
      }
    }
  }, [])

  // Join Invite state
  const [inviteDraft, setInviteDraft] = useState('')
  const [joiningInvite, setJoiningInvite] = useState(false)
  const [joinError, setJoinError] = useState<string | null>(null)

  // Sync tab & pending invite on open
  useEffect(() => {
    if (!open) return
    if (servers.pendingInvite) {
      setTab('join')
      setInviteDraft(servers.pendingInvite.rawCode)
      setJoinError(null)
    } else {
      setTab(initialTab)
    }
  }, [open, initialTab, servers.pendingInvite])

  // Escape key closes modal
  useEffect(() => {
    if (!open) return
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        if (cropFile || document.querySelector('[data-icon-crop-modal="true"]')) {
          return
        }
        e.preventDefault()
        if (servers.pendingInvite) servers.clearPendingInvite()
        onClose()
      }
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [open, cropFile, onClose, servers])

  const parsedInvite: ServerInvite | null = useMemo(() => {
    const trimmed = inviteDraft.trim()
    if (!trimmed) return servers.pendingInvite
    return servers.parseInviteInput(trimmed)
  }, [inviteDraft, servers])

  const inviterPubkey = parsedInvite?.inviterPubkey
  const ensureProfilePictures = engine?.ensureProfilePictures
  useEffect(() => {
    if (!open || !inviterPubkey || !ensureProfilePictures) return
    ensureProfilePictures([inviterPubkey])
  }, [open, inviterPubkey, ensureProfilePictures])

  const inviterPictureUrl = useMemo(() => {
    if (!inviterPubkey) return undefined
    return engine?.getProfilePicture(inviterPubkey) ?? readVerifiedCachedPicture(inviterPubkey)
  }, [engine, inviterPubkey])

  if (!open) return null

  const handleDismiss = () => {
    if (servers.pendingInvite) servers.clearPendingInvite()
    onClose()
  }

  const handleAddInitialChannel = () => {
    const clean = newChannelDraft
      .trim()
      .toLowerCase()
      .replace(/^#+/, '')
      .replace(/[^a-z0-9-_]+/g, '-')
      .replace(/^-+|-+$/g, '')
    if (!clean) return
    if (!channelsDraft.includes(clean)) {
      setChannelsDraft((prev) => [...prev, clean])
    }
    setNewChannelDraft('')
  }

  const handleCreateIconSelect = (e: ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0]
    e.target.value = ''
    if (!file || servers.creating || uploadingPendingIcon) return
    if (!file.type.startsWith('image/')) {
      setCreateError('Choose an image file (PNG, JPG, GIF, or WebP).')
      return
    }
    setCreateError(null)
    setCropFile(file)
  }

  const handleCreateSubmit = async (e: FormEvent) => {
    e.preventDefault()
    const cleanName = nameDraft.trim()
    if (!cleanName) {
      setCreateError('Give your group a name')
      return
    }
    setCreateError(null)
    const cleanSpecifier = sanitizeGroupSpecifier(specifierDraft)

    const created = await servers.createVirtualServer({
      name: cleanName,
      description: descDraft.trim() || undefined,
      icon: cleanSpecifier || undefined,
      accentColor: accentDraft,
      encrypted: true,
      channels: channelsDraft,
    })

    if (created) {
      let finalServer = created
      if (pendingIconBlob) {
        setUploadingPendingIcon(true)
        try {
          const uploadRes = await servers.uploadServerIcon(created.id, pendingIconBlob)
          if (uploadRes.ok && uploadRes.pictureUrl) {
            finalServer = { ...created, picture: uploadRes.pictureUrl }
          }
        } finally {
          setUploadingPendingIcon(false)
        }
      }
      onPlaySound?.('tune')
      setNameDraft('')
      setDescDraft('')
      setSpecifierDraft('')
      setPendingIcon(null)
      onJoinedServer?.(finalServer)
      onClose()
    } else {
      setCreateError('Failed to create group. Check relay connectivity.')
    }
  }

  const handleJoinInviteSubmit = async (e: FormEvent) => {
    e.preventDefault()
    if (!parsedInvite) {
      setJoinError('Paste a valid group invite link (#invite=ag2… / #invite=ag1…) or code')
      return
    }
    setJoinError(null)
    setJoiningInvite(true)
    try {
      const joined = await servers.joinFromInvite(parsedInvite)
      if (joined) {
        onPlaySound?.('tune')
        setInviteDraft('')
        servers.clearPendingInvite()
        onJoinedServer?.(joined)
        onClose()
      } else {
        setJoinError('Could not join group from this invite.')
      }
    } finally {
      setJoiningInvite(false)
    }
  }

  return (
    <div className="ag-modal-backdrop" onClick={handleDismiss} role="presentation">
      <div
        className="ag-srv-modal"
        role="dialog"
        aria-modal="true"
        aria-labelledby="ag-srv-hub-title"
        onClick={(e) => e.stopPropagation()}
      >
        {/* Header */}
        <div className="ag-srv-modal-head">
          <div className="ag-srv-modal-title-group">
            <h2 id="ag-srv-hub-title" className="ag-srv-modal-title">
              Groups
            </h2>
            <p className="ag-srv-modal-sub">
              Create or join a group.
            </p>
          </div>
          <button
            type="button"
            className="ag-icon-btn-sm"
            onClick={handleDismiss}
            aria-label="Close groups hub"
          >
            <X size={15} />
          </button>
        </div>

        {/* Primary Tabs */}
        <div className="ag-segmented ag-srv-hub-tabs" role="tablist" aria-label="Groups hub sections">
          <button
            type="button"
            role="tab"
            aria-selected={tab === 'create'}
            className={tab === 'create' ? 'active' : ''}
            onClick={() => {
              onPlaySound?.('click')
              setTab('create')
            }}
          >
            <Sparkles size={12} />
            <span>Create Group</span>
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={tab === 'join'}
            className={tab === 'join' ? 'active' : ''}
            onClick={() => {
              onPlaySound?.('click')
              setTab('join')
            }}
          >
            <Link2 size={12} />
            <span>Join Group</span>
          </button>
        </div>

        {/* Scrollable Body */}
        <div className="ag-srv-modal-body">
          {/* TAB 1: CREATE GROUP */}
          {tab === 'create' && (
            <form className="ag-srv-form" onSubmit={(e) => void handleCreateSubmit(e)}>
              {/* Name & Description */}
              <div className="ag-srv-field-row">
                <div>
                  <label className="ag-field-label" htmlFor="ag-srv-name-input">
                    Group Name
                  </label>
                  <input
                    id="ag-srv-name-input"
                    type="text"
                    maxLength={48}
                    className="ag-input"
                    placeholder="Field Ops"
                    value={nameDraft}
                    onChange={(e) => {
                      setNameDraft(e.target.value)
                      if (createError) setCreateError(null)
                    }}
                    required
                  />
                </div>
              </div>

              <div>
                <label className="ag-field-label" htmlFor="ag-srv-desc-input">
                  Description (optional)
                </label>
                <input
                  id="ag-srv-desc-input"
                  type="text"
                  maxLength={140}
                  className="ag-input"
                  placeholder="Short topic or rules for members…"
                  value={descDraft}
                  onChange={(e) => setDescDraft(e.target.value)}
                />
              </div>

              {/* Emblem Preview, 2-Letter Specifier, Custom Icon Upload & Accent Color */}
              <div className="ag-srv-customize-grid">
                <div className="ag-srv-create-identity">
                  <span className="ag-field-label">Group Icon</span>
                  <div className="ag-srv-create-emblem-row">
                    <input
                      ref={createIconInputRef}
                      type="file"
                      accept="image/*"
                      style={{ display: 'none' }}
                      onChange={handleCreateIconSelect}
                    />
                    <button
                      type="button"
                      className="ag-srv-create-emblem-preview ag-srv-emblem-btn"
                      style={{ '--srv-accent': accentDraft } as CSSProperties}
                      disabled={servers.creating || uploadingPendingIcon}
                      onClick={() => createIconInputRef.current?.click()}
                      aria-label={pendingIconPreviewUrl ? 'Change group icon' : 'Upload group icon'}
                      title={pendingIconPreviewUrl ? 'Change group icon' : 'Upload group icon'}
                    >
                      {pendingIconPreviewUrl ? (
                        <img src={pendingIconPreviewUrl} alt="" />
                      ) : (
                        <span className="mono">
                          {getGroupSpecifier(nameDraft, specifierDraft)}
                        </span>
                      )}
                      <span className="ag-srv-emblem-overlay" aria-hidden="true">
                        <Camera size={15} />
                      </span>
                    </button>

                    <div className="ag-srv-create-emblem-controls">
                      <div className="ag-srv-emblem-actions">
                        <button
                          type="button"
                          className="ag-btn ag-btn-secondary ag-btn-xs"
                          disabled={servers.creating || uploadingPendingIcon}
                          onClick={() => createIconInputRef.current?.click()}
                        >
                          <Upload size={12} />
                          <span>{pendingIconPreviewUrl ? 'Change Icon' : 'Upload Icon'}</span>
                        </button>
                        {pendingIconPreviewUrl && (
                          <button
                            type="button"
                            className="ag-btn ag-btn-ghost ag-btn-xs"
                            disabled={servers.creating || uploadingPendingIcon}
                            onClick={() => setPendingIcon(null)}
                          >
                            <Trash2 size={12} />
                            <span>Remove</span>
                          </button>
                        )}
                      </div>
                      <div className="ag-srv-specifier-inline">
                        <label
                          className="ag-srv-specifier-inline-label"
                          htmlFor="ag-srv-create-specifier"
                        >
                          2-Letter Specifier
                        </label>
                        <input
                          id="ag-srv-create-specifier"
                          type="text"
                          maxLength={2}
                          className="ag-input mono ag-srv-specifier-input"
                          value={specifierDraft}
                          onChange={(e) =>
                            setSpecifierDraft(sanitizeGroupSpecifier(e.target.value))
                          }
                          placeholder={getGroupSpecifier(nameDraft)}
                          aria-label="2-letter group specifier (optional)"
                        />
                      </div>
                    </div>
                  </div>
                </div>

                <div>
                  <span className="ag-field-label">Accent Color</span>
                  <div className="ag-color-swatches">
                    {ACCENT_CHOICES.map((c) => (
                      <button
                        key={c.id}
                        type="button"
                        className={`ag-color-swatch ${accentDraft === c.hex ? 'active' : ''}`}
                        style={{ backgroundColor: c.hex }}
                        onClick={() => setAccentDraft(c.hex)}
                        title={c.label}
                        aria-label={c.label}
                      >
                        {accentDraft === c.hex && <Check size={12} />}
                      </button>
                    ))}
                  </div>
                </div>
              </div>

              {/* Group Channels Editor */}
              <div>
                <span className="ag-field-label">Initial Channels</span>
                <div className="ag-channel-chips">
                  {channelsDraft.map((ch) => (
                    <span key={ch} className="ag-srv-edit-chip mono">
                      <Hash size={10} />
                      <span>{ch}</span>
                      {ch !== 'general' && (
                        <button
                          type="button"
                          className="ag-srv-chip-rm"
                          onClick={() =>
                            setChannelsDraft((prev) => prev.filter((item) => item !== ch))
                          }
                          aria-label={`Remove #${ch}`}
                        >
                          <X size={10} />
                        </button>
                      )}
                    </span>
                  ))}
                </div>
                <div className="ag-jump-form" style={{ marginTop: '0.38rem' }}>
                  <input
                    type="text"
                    className="ag-input mono"
                    placeholder="Add #channel (e.g. alerts)"
                    maxLength={24}
                    value={newChannelDraft}
                    onChange={(e) => setNewChannelDraft(e.target.value)}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter') {
                        e.preventDefault()
                        handleAddInitialChannel()
                      }
                    }}
                  />
                  <button
                    type="button"
                    className="ag-btn ag-btn-secondary"
                    onClick={handleAddInitialChannel}
                    disabled={!newChannelDraft.trim()}
                  >
                    <Plus size={13} />
                    <span>Add</span>
                  </button>
                </div>
              </div>

              {createError && <p className="ag-field-hint ag-field-hint-danger">{createError}</p>}

              <div className="ag-srv-modal-footer">
                <button type="button" className="ag-btn ag-btn-ghost" onClick={handleDismiss}>
                  Cancel
                </button>
                <button
                  type="submit"
                  className="ag-btn ag-btn-primary"
                  disabled={servers.creating || uploadingPendingIcon || !nameDraft.trim()}
                >
                  {servers.creating || uploadingPendingIcon ? (
                    <>
                      <Loader2 size={14} className="ag-spin" />
                      <span>{uploadingPendingIcon ? 'Uploading icon…' : 'Creating…'}</span>
                    </>
                  ) : (
                    <>
                      <Sparkles size={14} />
                      <span>Create Group</span>
                    </>
                  )}
                </button>
              </div>
            </form>
          )}

          {/* TAB 2: JOIN GROUP */}
          {tab === 'join' && (
            <form className="ag-srv-form" onSubmit={(e) => void handleJoinInviteSubmit(e)}>
              <div>
                <div className="ag-srv-join-head">
                  <label className="ag-field-label" htmlFor="ag-srv-invite-input">
                    Invite Link or Code
                  </label>
                  {onOpenScanner && (
                    <button
                      type="button"
                      className="ag-btn ag-btn-secondary ag-btn-xs"
                      onClick={() => {
                        onPlaySound?.('click')
                        handleDismiss()
                        onOpenScanner()
                      }}
                    >
                      <QrCode size={13} />
                      <span>Scan Invite QR</span>
                    </button>
                  )}
                </div>
                <textarea
                  id="ag-srv-invite-input"
                  className="ag-textarea mono"
                  rows={3}
                  placeholder="Paste https://…/#invite=ag2… or an ag2… / ag1… invite code"
                  value={inviteDraft}
                  onChange={(e) => {
                    setInviteDraft(e.target.value)
                    if (joinError) setJoinError(null)
                  }}
                />
              </div>

              {parsedInvite ? (
                <div
                  className="ag-srv-invite-preview"
                  style={
                    {
                      '--srv-accent': parsedInvite.accentColor || 'var(--accent)',
                    } as CSSProperties
                  }
                >
                  <div className="ag-srv-preview-head">
                    <div className="ag-srv-info-avatar">
                      {hasUploadedGroupPicture(parsedInvite.picture) &&
                      !failedPictureUrls[parsedInvite.picture!] ? (
                        <img
                          src={parsedInvite.picture}
                          alt=""
                          loading="lazy"
                          referrerPolicy="no-referrer"
                          onError={() =>
                            setFailedPictureUrls((prev) => ({
                              ...prev,
                              [parsedInvite.picture!]: true,
                            }))
                          }
                        />
                      ) : (
                        <span className="mono">
                          {getGroupSpecifier(parsedInvite.name, parsedInvite.icon)}
                        </span>
                      )}
                    </div>
                    <div className="ag-srv-info-meta">
                      <span className="ag-srv-info-name truncate">
                        {parsedInvite.name || 'Group'}
                      </span>
                      <div className="ag-srv-info-badges">
                        <span className="ag-badge ag-badge-accent">
                          {parsedInvite.v === 2 ? 'Group' : 'Invite'}
                        </span>
                        {parsedInvite.channels && parsedInvite.channels.length > 0 && (
                          <span className="ag-badge ag-badge-muted">
                            {parsedInvite.channels.length}{' '}
                            {parsedInvite.channels.length === 1 ? 'channel' : 'channels'}
                          </span>
                        )}
                      </div>
                    </div>
                  </div>

                  {parsedInvite.v === 2 && (
                    <div className="ag-srv-preview-meta mono">
                      <Link2 size={11} />
                      <span>
                        {parsedInvite.founderPubkey
                          ? `Founder ${shortPubkey(parsedInvite.founderPubkey, 8, 6)}`
                          : 'Verified founder'}
                        {parsedInvite.v2Relays && parsedInvite.v2Relays.length > 0
                          ? ` · ${parsedInvite.v2Relays.length} ${
                              parsedInvite.v2Relays.length === 1 ? 'relay' : 'relays'
                            }`
                          : ''}
                        {' · Revocable invite'}
                      </span>
                    </div>
                  )}

                  {parsedInvite.description && (
                    <p className="ag-field-hint">{parsedInvite.description}</p>
                  )}

                  {parsedInvite.inviterPubkey && (
                    <div className="ag-srv-preview-inviter">
                      <AvatarImg
                        pubkey={parsedInvite.inviterPubkey}
                        pictureUrl={inviterPictureUrl}
                        width={20}
                        height={20}
                        className="ag-srv-tiny-avatar"
                      />
                      <span className="mono">
                        Invited by {shortPubkey(parsedInvite.inviterPubkey, 8, 6)}
                      </span>
                    </div>
                  )}

                  <div className="ag-safety-notice">
                    <ShieldAlert size={13} />
                    <span>
                      Media from untrusted senders stays hidden until trusted.
                    </span>
                  </div>
                </div>
              ) : inviteDraft.trim().length > 0 ? (
                <p className="ag-field-hint ag-field-hint-warn">
                  Unrecognized invite — paste an <code className="mono">#invite=ag2…</code> or{' '}
                  <code className="mono">#invite=ag1…</code> group invite link or code.
                </p>
              ) : (
                <p className="ag-field-hint">
                  Paste an invite link or code to preview before joining.
                </p>
              )}

              {joinError && <p className="ag-field-hint ag-field-hint-danger">{joinError}</p>}

              <div className="ag-srv-modal-footer">
                <button type="button" className="ag-btn ag-btn-ghost" onClick={handleDismiss}>
                  Cancel
                </button>
                <button
                  type="submit"
                  className="ag-btn ag-btn-primary"
                  disabled={!parsedInvite || joiningInvite}
                >
                  {joiningInvite ? (
                    <>
                      <Loader2 size={14} className="ag-spin" />
                      <span>Joining…</span>
                    </>
                  ) : (
                    <>
                      <Link2 size={14} />
                      <span>Join Group</span>
                    </>
                  )}
                </button>
              </div>
            </form>
          )}
        </div>
      </div>

      <IconCropModal
        file={cropFile}
        label={nameDraft.trim() || 'New Group'}
        onCancel={() => setCropFile(null)}
        onConfirm={(croppedBlob) => {
          setPendingIcon(croppedBlob)
          setCropFile(null)
          onPlaySound?.('click')
        }}
      />
    </div>
  )
}

export default ServerHubModal
