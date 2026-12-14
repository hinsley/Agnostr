import { useId, useRef, useState } from 'react'
import { Bell, Check, LayoutGrid, Search, Settings, X } from 'lucide-react'
import type { ActiveWorkspace } from './AppRail'
import { appDestinations, type AppActivity } from './appDestinations'

interface AppLauncherProps extends AppActivity {
  workspace: ActiveWorkspace
  settingsActive?: boolean
  onOpen: (workspace: Exclude<ActiveWorkspace, 'chat'>) => void
  onOpenSearch?: () => void
  onOpenSettings?: () => void
  onOpenNotificationOptions?: () => void
}

export function AppLauncher(props: AppLauncherProps) {
  const { workspace, settingsActive, onOpen, onOpenSearch, onOpenSettings, onOpenNotificationOptions } = props
  const [open, setOpen] = useState(false)
  const dialogRef = useRef<HTMLDialogElement>(null)
  const triggerRef = useRef<HTMLButtonElement>(null)
  const choosingRef = useRef(false)
  const dialogId = useId()
  const rows = appDestinations(props)
  const active = !settingsActive && rows.some(row => row.id === workspace)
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
        className={`ag-mtab-btn ${active || open ? 'active' : ''}`}
        data-mtab-id="apps"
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
        <span className="ag-mtab-icon-wrap">
          <LayoutGrid size={19} strokeWidth={active || open ? 2.15 : 1.8} aria-hidden="true" />
          {alerts.length > 0 && <span className="ag-launcher-dot" aria-hidden="true" />}
        </span>
        <span className="ag-mtab-label">Apps</span>
      </button>
      <dialog
        ref={dialogRef}
        id={dialogId}
        aria-labelledby={`${dialogId}-title`}
        className="ag-launcher-sheet ag-launcher-mobile"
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
