import React from 'react'
import {
  Globe,
  Landmark,
  MessageCircle,
  Users,
} from 'lucide-react'
import { AppLauncher } from './AppLauncher'
import type { ActiveWorkspace } from './AppRail'
import type { ListTab } from './ConversationList'

export interface MobileTabBarProps {
  workspace: ActiveWorkspace
  activeTab: ListTab
  agoraUnread?: number
  bitchatEnabled?: boolean
  bitchatUnread?: number
  bitchatMentions?: number
  dmUnread: number
  serverUnread: number
  serverMentions?: number
  mailUnread?: number
  aggregateOnline?: number
  aggregateUpdates?: number
  settingsActive?: boolean
  onSelectAgora: () => void
  onSelectTab: (tab: ListTab) => void
  onSelectMail: () => void
  onSelectWallet: () => void
  onSelectAggregate?: () => void
  onOpenSearch: () => void
  onOpenCloud: () => void
  onOpenSettings: () => void
  onOpenNotificationOptions?: () => void
}

function formatBadgeCount(count: number): string {
  return count > 99 ? '99+' : String(count)
}

export const MobileTabBar: React.FC<MobileTabBarProps> = ({
  workspace,
  activeTab,
  agoraUnread = 0,
  bitchatEnabled = false,
  bitchatUnread = 0,
  bitchatMentions = 0,
  dmUnread,
  serverUnread,
  serverMentions = 0,
  mailUnread = 0,
  aggregateOnline = 0,
  aggregateUpdates = 0,
  settingsActive = false,
  onSelectAgora,
  onSelectTab,
  onSelectMail,
  onSelectWallet,
  onSelectAggregate,
  onOpenSearch,
  onOpenCloud,
  onOpenSettings,
  onOpenNotificationOptions,
}) => {
  const isAgoraActive = !settingsActive && workspace === 'agora'
  const isBitchatActive = !settingsActive && workspace === 'chat' && activeTab === 'bitchat'
  const isDmsActive = !settingsActive && workspace === 'chat' && activeTab === 'dms'
  const isGroupsActive = !settingsActive && workspace === 'chat' && activeTab === 'servers'
  return (
    <nav className="ag-mobile-tabbar" data-no-swipe="true" aria-label="Primary navigation">
      {/* 1. Globe (3D Solar System & optional Bitchat) */}
      <button
        type="button"
        data-mtab-id="bitchat"
        className={`ag-mtab-btn ${isBitchatActive ? 'active' : ''}`}
        onClick={() => onSelectTab('bitchat')}
        aria-current={isBitchatActive ? 'page' : undefined}
        aria-label="Globe"
      >
        <span className="ag-mtab-icon-wrap">
          <Globe size={19} strokeWidth={isBitchatActive ? 2.15 : 1.75} />
          {bitchatEnabled && bitchatMentions > 0 ? (
            <span
              className="ag-mtab-badge ping tabular"
              aria-label={`${bitchatMentions} Globe pings`}
            >
              {formatBadgeCount(bitchatMentions)}
            </span>
          ) : bitchatEnabled && bitchatUnread > 0 ? (
            <span
              className="ag-mtab-badge unread tabular"
              aria-label={`${bitchatUnread} unread Globe messages`}
            >
              {formatBadgeCount(bitchatUnread)}
            </span>
          ) : null}
        </span>
        <span className="ag-mtab-label">Globe</span>
      </button>

      {/* 2. People */}
      <button
        type="button"
        data-mtab-id="dms"
        className={`ag-mtab-btn dm ${isDmsActive ? 'active' : ''}`}
        onClick={() => onSelectTab('dms')}
        aria-current={isDmsActive ? 'page' : undefined}
      >
        <span className="ag-mtab-icon-wrap">
          <MessageCircle size={19} strokeWidth={isDmsActive ? 2.15 : 1.75} />
          {dmUnread > 0 && (
            <span
              className="ag-mtab-badge ping tabular"
              aria-label={`${dmUnread} unread messages`}
            >
              {formatBadgeCount(dmUnread)}
            </span>
          )}
        </span>
        <span className="ag-mtab-label">People</span>
      </button>

      {/* 3. Groups */}
      <button
        type="button"
        data-mtab-id="servers"
        className={`ag-mtab-btn ${isGroupsActive ? 'active' : ''}`}
        onClick={() => onSelectTab('servers')}
        aria-current={isGroupsActive ? 'page' : undefined}
      >
        <span className="ag-mtab-icon-wrap">
          <Users size={19} strokeWidth={isGroupsActive ? 2.15 : 1.75} />
          {serverMentions > 0 ? (
            <span
              className="ag-mtab-badge ping tabular"
              aria-label={`${serverMentions} group pings`}
            >
              {formatBadgeCount(serverMentions)}
            </span>
          ) : serverUnread > 0 ? (
            <span
              className="ag-mtab-badge unread tabular"
              aria-label={`${serverUnread} unread group messages`}
            >
              {formatBadgeCount(serverUnread)}
            </span>
          ) : null}
        </span>
        <span className="ag-mtab-label">Groups</span>
      </button>

      {/* 4. Agora */}
      <button
        type="button"
        data-mtab-id="agora"
        className={`ag-mtab-btn ${isAgoraActive ? 'active' : ''}`}
        onClick={onSelectAgora}
        aria-current={isAgoraActive ? 'page' : undefined}
        aria-label={agoraUnread > 0 ? `Agora (${agoraUnread} unread)` : 'Agora'}
      >
        <span className="ag-mtab-icon-wrap">
          <Landmark size={19} strokeWidth={isAgoraActive ? 2.15 : 1.75} />
          {agoraUnread > 0 && (
            <span
              className="ag-mtab-badge ping tabular"
              aria-label={`${agoraUnread} unread Agora notifications`}
            >
              {formatBadgeCount(agoraUnread)}
            </span>
          )}
        </span>
        <span className="ag-mtab-label">Agora</span>
      </button>

      <AppLauncher
        variant="mobile"
        workspace={workspace}
        settingsActive={settingsActive}
        mailUnread={mailUnread}
        aggregateOnline={aggregateOnline}
        aggregateUpdates={aggregateUpdates}
        includeAggregate={Boolean(onSelectAggregate)}
        onOpen={(app) => {
          if (app === 'mail') onSelectMail()
          else if (app === 'wallet') onSelectWallet()
          else onSelectAggregate?.()
        }}
        onOpenSearch={onOpenSearch}
        onOpenCloud={onOpenCloud}
        onOpenSettings={onOpenSettings}
        onOpenNotificationOptions={onOpenNotificationOptions}
      />
    </nav>
  )
}

export default MobileTabBar
