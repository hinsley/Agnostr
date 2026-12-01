/**
 * Default value for the runtime `settings.bitchatEnabled` opt-in setting.
 *
 * Strictly `false` by default: Bitchat receiving, sending, relay subscriptions,
 * discovery, BLE mesh, notifications, and UI remain completely OFF until the
 * user explicitly enables Bitchat in Settings (and tear down immediately if
 * turned back OFF).
 */
export const DEFAULT_BITCHAT_ENABLED = false

/**
 * Legacy static default alias kept for gradual migration; runtime code reads
 * `settings.bitchatEnabled` / `engine.bitchatEnabled`.
 */
export const BITCHAT_ENABLED = DEFAULT_BITCHAT_ENABLED
