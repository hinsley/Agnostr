import { chatRetries } from '../lib/chatDelivery'
import React from 'react'
import { AlertCircle, AlertTriangle, CheckCircle2, Info, Trash2, X } from 'lucide-react'
import type { ToastItem } from '../types/protocol'

export interface ToastStackProps {
  toasts: ToastItem[]
  onDismiss: (id: string) => void
}

const iconForLevel = (level: ToastItem['level']) => {
  switch (level) {
    case 'success':
      return <CheckCircle2 size={16} />
    case 'warning':
      return <AlertTriangle size={16} />
    case 'error':
      return <AlertCircle size={16} />
    default:
      return <Info size={16} />
  }
}

export const ToastStack: React.FC<ToastStackProps> = ({ toasts, onDismiss }) => {
  if (!toasts.length) return null

  return (
    <div className="ag-toast-stack" role="region" aria-label="Notifications" aria-live="polite">
      {toasts.map((toast) => {
        const canRetry = Boolean(toast.retryMessageId && chatRetries.has(toast.retryMessageId))
        const canDiscard = Boolean(
          toast.retryMessageId && chatRetries.canDiscard(toast.retryMessageId)
        )
        return (
          <div key={toast.id} className={`ag-toast ${toast.level}`} role="status">
            <span className="ag-toast-icon" aria-hidden="true">
              {iconForLevel(toast.level)}
            </span>
            <div className="ag-toast-body">
              <div className="ag-toast-title">{toast.title}</div>
              {toast.detail && <div className="ag-toast-detail">{toast.detail}</div>}
              {(canRetry || canDiscard) && (
                <div
                  className="ag-msg-failed-actions ag-toast-failed-actions"
                  role="group"
                  aria-label="Failed message actions"
                >
                  {canRetry && (
                    <button
                      type="button"
                      className="ag-msg-delivery failed ag-msg-retry"
                      onClick={() => {
                        onDismiss(toast.id)
                        if (toast.retryMessageId) void chatRetries.retry(toast.retryMessageId)
                      }}
                    >
                      Retry
                    </button>
                  )}
                  {canDiscard && (
                    <button
                      type="button"
                      className="ag-msg-delivery failed ag-msg-discard"
                      aria-label="Delete failed message"
                      title="Stop trying and delete this unsent message"
                      onClick={() => {
                        onDismiss(toast.id)
                        if (toast.retryMessageId) chatRetries.discard(toast.retryMessageId)
                      }}
                    >
                      <Trash2 size={11} aria-hidden="true" />
                      <span>Delete</span>
                    </button>
                  )}
                </div>
              )}
            </div>
            <button
              type="button"
              className="ag-icon-btn"
              style={{ height: 24, minWidth: 24 }}
              aria-label="Dismiss notification"
              onClick={() => onDismiss(toast.id)}
            >
              <X size={14} />
            </button>
          </div>
        )
      })}
    </div>
  )
}

export default ToastStack
