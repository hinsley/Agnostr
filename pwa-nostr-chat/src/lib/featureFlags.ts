/**
 * Master feature flag for the public Bitchat protocol (geohash `kind: 20000`,
 * topic `kind: 23333`, geohash presence `kind: 20001`, location dead-drop notes,
 * Bitchat room calls/games/typing, BLE Bitchat mesh, and Bitchat UI surfaces).
 *
 * When `false`, all Bitchat code is preserved cleanly behind this flag while
 * completely disabling Bitchat receiving, sending, relay subscriptions,
 * discovery, notifications, and UI entry points.
 */
export const BITCHAT_ENABLED = false
