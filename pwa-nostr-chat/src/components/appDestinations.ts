import { Mail, Monitor, Radio, Wallet } from 'lucide-react'

export interface AppActivity {
  agoraUnread: number
  mailUnread: number
  walletSats?: number
  aggregateOnline: number
  aggregateUpdates: number
  includeAggregate?: boolean
}

export function appDestinations({
  agoraUnread, mailUnread, walletSats, aggregateOnline, aggregateUpdates, includeAggregate = true,
}: AppActivity) {
  return [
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
}
