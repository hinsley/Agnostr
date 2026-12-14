import { useId, useRef, useState } from 'react'
import { Bell, Check, Radio, LayoutGrid, Mail, Monitor, Search, Settings, Wallet, X } from 'lucide-react'
import type { ActiveWorkspace } from './AppRail'

interface AppLauncherProps {
  variant: 'mobile' | 'rail'
  workspace: ActiveWorkspace
  settingsActive?: boolean
  agoraUnread: number
  mailUnread: number
  walletSats?: number
  aggregateOnline: number
  aggregateUpdates: number
  onOpen: (workspace: 'mail' | 'wallet' | 'aggregate' | 'agora') => void
  includeAggregate?: boolean
  onOpenSearch?: () => void
  onOpenSettings?: () => void
  onOpenNotificationOptions?: () => void
}

export function AppLauncher({
  variant, workspace, settingsActive, agoraUnread, mailUnread, walletSats, aggregateOnline,
  aggregateUpdates, onOpen, includeAggregate = true, onOpenSearch, onOpenSettings,
  onOpenNotificationOptions,
}: AppLauncherProps) {
  const [open, setOpen] = useState(false)
  const dialogRef = useRef<HTMLDialogElement>(null)
  const triggerRef = useRef<HTMLButtonElement>(null)
  const choosingRef = useRef(false)
  const dialogId = useId()
  const mobile = variant === 'mobile'
  const active = !settingsActive && (
    workspace === 'agora' || workspace === 'mail' || workspace === 'wallet' || workspace === 'aggregate'
  )
  const rows = [
    {
      id: 'mail', label: 'Agmail', Icon: Mail, count: mailUnread,
      detail: mailUnread > 0 ? `${mailUnread} unread` : 'Inbox and messages',
    },
    {
      id: 'wallet', label: 'Agwallet', Icon: Wallet, count: 0,
      detail: walletSats ? `${walletSats.toLocaleString()} sats` : 'Wallet and payments',
    },
    {
      id: 'agora', label: 'Agora', Icon: Radio, count: agoraUnread,
      detail: agoraUnread > 0 ? `${agoraUnread} new notification${agoraUnread === 1 ? '' : 's'}` : 'Public posts and articles',
    },
    ...(includeAggregate ? [{
      id: 'aggregate' as const, label: 'Aggregate', Icon: Monitor, count: aggregateUpdates,
      detail: [
        aggregateUpdates > 0 ? `${aggregateUpdates} host update${aggregateUpdates === 1 ? '' : 's'} ready` : '',
        aggregateOnline > 0 ? `${aggregateOnline} online` : '',
      ].filter(Boolean).join(' · ') || 'Remote desktop and cloud storage',
    }] : []),
  ] as const
  const alerts = rows.filter(row => row.count > 0)
  const triggerLabel = alerts.length
    ? 'Apps, ' + alerts.map(row => `${row.label} ${row.detail}`).join(', ')
    : 'Apps'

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
        aria-label={triggerLabel}
        aria-current={active ? 'page' : undefined}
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
          {alerts.length > 0 && <span className="ag-launcher-dot" aria-hidden="true" />}
        </span>
        <span className={mobile ? 'ag-mtab-label' : 'ag-rail-app-label'}>Apps</span>
      </button>
      {!mobile && (
        <div className="ag-app-links" role="group" aria-label="Apps">
          {rows.map(({ id, label, Icon, detail, count }) => (
            <button
              type="button"
              key={id}
              title={detail}
              aria-label={count ? `${label}, ${detail}` : label}
              aria-current={active && workspace === id ? 'page' : undefined}
              onClick={() => onOpen(id)}
            >
              <Icon size={19} aria-hidden="true" />
              {label}
              <AppBadge count={count} />
            </button>
          ))}
        </div>
      )}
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
          {rows.map(({ id, label, Icon, detail, count }) => (
            <button
              key={id}
              type="button"
              className="ag-launcher-option"
              aria-current={active && workspace === id ? 'page' : undefined}
              onClick={() => choose(() => onOpen(id))}
            >
              <Icon size={19} aria-hidden="true" />
              <span><strong>{label}</strong><small>{detail}</small></span>
              <AppBadge count={count} />
              {active && workspace === id && <Check size={16} className="ag-launcher-current" aria-hidden="true" />}
            </button>
          ))}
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

function AppBadge({ count }: { count: number }) {
  if (count <= 0) return null
  return <span className="ag-launcher-badge tabular" aria-hidden="true">{count > 99 ? '99+' : count}</span>
}
