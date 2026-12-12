import { useId, useRef, useState } from 'react'
import { Bell, Check, Cloud, LayoutGrid, Mail, Monitor, Search, Settings, Wallet, X } from 'lucide-react'
import type { ActiveWorkspace } from './AppRail'

interface AppLauncherProps {
  variant: 'mobile' | 'rail'
  workspace: ActiveWorkspace
  settingsActive?: boolean
  mailUnread: number
  walletSats?: number
  aggregateOnline: number
  aggregateUpdates: number
  onOpen: (workspace: 'mail' | 'wallet' | 'aggregate') => void
  includeAggregate?: boolean
  onOpenSearch?: () => void
  onOpenCloud: () => void
  onOpenSettings?: () => void
  onOpenNotificationOptions?: () => void
}

export function AppLauncher({
  variant, workspace, settingsActive, mailUnread, walletSats, aggregateOnline,
  aggregateUpdates, onOpenCloud, onOpen, includeAggregate = true, onOpenSearch, onOpenSettings,
  onOpenNotificationOptions,
}: AppLauncherProps) {
  const [open, setOpen] = useState(false)
  const dialogRef = useRef<HTMLDialogElement>(null)
  const triggerRef = useRef<HTMLButtonElement>(null)
  const choosingRef = useRef(false)
  const dialogId = useId()
  const mobile = variant === 'mobile'
  const active = !settingsActive && (
    workspace === 'mail' || workspace === 'wallet' || workspace === 'aggregate'
  )
  const needsAttention = mailUnread > 0 || aggregateUpdates > 0 || Boolean(onOpenNotificationOptions)
  const rows = [
    {
      id: 'mail', label: 'Agmail', Icon: Mail,
      detail: mailUnread > 0 ? `${mailUnread} unread` : 'Inbox and messages',
    },
    {
      id: 'wallet', label: 'Agwallet', Icon: Wallet,
      detail: walletSats ? `${walletSats.toLocaleString()} sats` : 'Wallet and payments',
    },
    ...(includeAggregate ? [{
      id: 'aggregate' as const, label: 'Aggregate', Icon: Monitor,
      detail: [
        aggregateUpdates > 0 ? `${aggregateUpdates} host update${aggregateUpdates === 1 ? '' : 's'} ready` : '',
        aggregateOnline > 0 ? `${aggregateOnline} online` : '',
      ].filter(Boolean).join(' · ') || 'Remote computers',
    }] : []),
  ] as const

  function close() {
    dialogRef.current?.close()
  }

  function choose(action: () => void) {
    choosingRef.current = true
    close()
    action()
  }

  return (
    <>
      <button
        ref={triggerRef}
        type="button"
        className={`${mobile ? 'ag-mtab-btn' : 'ag-rail-app-tile'} ${active || open ? 'active' : ''}`}
        data-mtab-id={mobile ? 'apps' : undefined}
        data-rail-nav={!mobile ? 'apps' : undefined}
        aria-label={needsAttention ? 'Apps, updates available' : 'Apps'}
        aria-haspopup="dialog"
        aria-expanded={open}
        aria-controls={dialogId}
        onClick={() => {
          if (!dialogRef.current?.open) {
            dialogRef.current?.showModal()
            setOpen(true)
          }
        }}
      >
        {!mobile && <span className="ag-rail-indicator" aria-hidden="true" />}
        <span className={mobile ? 'ag-mtab-icon-wrap' : 'ag-launcher-icon'}>
          <LayoutGrid size={mobile ? 19 : 18} strokeWidth={active || open ? 2.15 : 1.8} aria-hidden="true" />
          {needsAttention && <span className="ag-launcher-dot" aria-hidden="true" />}
        </span>
        <span className={mobile ? 'ag-mtab-label' : 'ag-rail-app-label'}>Apps</span>
      </button>
      <dialog
        ref={dialogRef}
        id={dialogId}
        aria-labelledby={`${dialogId}-title`}
        className={`ag-launcher-sheet ag-launcher-${variant}`}
        data-no-swipe="true"
        onClose={() => {
          setOpen(false)
          // Dismissal restores the launcher. Choosing lets the destination manage focus.
          if (!choosingRef.current) triggerRef.current?.focus({ preventScroll: true })
          choosingRef.current = false
        }}
        onKeyDown={(event) => event.stopPropagation()}
        onClick={(event) => {
          if (event.target !== event.currentTarget) return
          const { left, right, top, bottom } = event.currentTarget.getBoundingClientRect()
          if (event.clientX < left || event.clientX > right || event.clientY < top || event.clientY > bottom) close()
        }}
      >
        <header className="ag-launcher-header">
          <h2 id={`${dialogId}-title`}>Apps</h2>
          <button type="button" className="ag-launcher-close" aria-label="Close Apps" autoFocus onClick={close}>
            <X size={19} aria-hidden="true" />
          </button>
        </header>
        <div className="ag-launcher-list" aria-label="Standalone apps">
          {rows.map(({ id, label, Icon, detail }) => (
            <button
              key={id}
              type="button"
              className="ag-launcher-option"
              aria-current={active && workspace === id ? 'page' : undefined}
              onClick={() => choose(() => onOpen(id))}
            >
              <Icon size={19} aria-hidden="true" />
              <span><strong>{label}</strong><small>{detail}</small></span>
              {active && workspace === id && <Check size={16} className="ag-launcher-current" aria-hidden="true" />}
            </button>
          ))}
          <button type="button" className="ag-launcher-option" onClick={() => choose(onOpenCloud)}>
            <Cloud size={19} aria-hidden="true" />
            <span><strong>Personal Cloud</strong><small>Encrypted files and backups</small></span>
          </button>
        </div>
        {(onOpenSearch || onOpenSettings || onOpenNotificationOptions) && (
          <div className="ag-launcher-utilities" aria-label="Utilities">
            {onOpenSearch && <button type="button" onClick={() => choose(onOpenSearch)}><Search size={16} aria-hidden="true" /> Search</button>}
            {onOpenSettings && <button type="button" onClick={() => choose(onOpenSettings)}><Settings size={16} aria-hidden="true" /> Settings</button>}
            {onOpenNotificationOptions && (
              <button type="button" onClick={() => choose(onOpenNotificationOptions)} aria-label="Notification options">
                <Bell size={16} aria-hidden="true" /> Alerts
              </button>
            )}
          </div>
        )}
      </dialog>
    </>
  )
}
