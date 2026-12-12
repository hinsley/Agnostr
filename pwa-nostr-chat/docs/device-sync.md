# Same-profile device sync

Browsers signed in with the **same Nostr key** can catch up at different times. A phone can publish its changes and go offline before the desktop connects. Recovery depends on at least one reachable relay retaining the signed, encrypted records. Keep independent backups of important history and your signing key.

| Data | What travels |
| --- | --- |
| Profile | Display nickname and public Lightning receiving address |
| People | Trusted and blocked peers, private notes, labels, recent DM nicknames, read markers, and clear cutoffs |
| Groups | Joined groups, order, channels, membership, access keys, and recent group messages. Current clients compare edits and reactions even on previously received messages. |
| BitChat | Pinned channels, unpin records, order, and recent messages in active or pinned channels |
| DMs | Recent conversations, delivery status, reply references, and reactions. Merging an existing ID preserves the original message body. |
| Agmail | Up to 200 recent messages and drafts, attachment descriptors, contacts, folders, deletion records, and timestamped folder order preferences |
| Calls | Finalized recent call transcripts when available |
| Device list | Label and last seen and sync times. Forgetting a device removes the list entry. A device with the signing key can come back. |

Signing keys, wallet custody material, balances, provider credentials, push endpoints, AI and language preferences, model files, permissions, appearance, active views, unread badges, and relay overrides stay local. Sync never grants or revokes cryptographic access for a particular browser.

## How changes reach another device

- Live devices exchange encrypted fingerprints and request missing records in bounded batches. The first greeting prompts a reply so a new sibling can catch up without waiting for the next 45-second heartbeat. The heartbeat pauses when the tab is hidden or offline.
- Each local-key device publishes a replaceable kind 30078 checkpoint at its own pseudonymous address. Updates are grouped for 2.5 seconds and a pending update is attempted on hide. A failed write leaves a retry marker for reconnect, the next heartbeat, or a later launch.
- A checkpoint that fits in 45,000 plaintext bytes stays in the original format. Larger states are compressed before NIP-44 encryption. Up to 32 KiB of compressed bytes fit inline. Larger snapshots use at most 12 signed encrypted parts and a signed encrypted index listing their event IDs. The receiver checks each signature, owner, address, timestamp, ID and final SHA-256 digest before applying the assembled snapshot.
- Multipart uploads try four relay replicas at a time. A relay receives the index only after accepting every part. Each device alternates two sets of replaceable addresses so a failed upload leaves the last committed set intact. The receiver asks for missing pieces again, then retries incomplete transfers on reconnect or heartbeat. **Sync Now** also pulls the retained records.
- Older clients can read a bounded compatibility copy at the shared address when it fits. That copy can omit whole group states while retaining the founder, current revision, keys, and routing details for relay recovery. Individual deletion records remain intact in any included group state.
- Events are signed and encrypted to the same profile. Relays see the public key, event kinds, tags, sizes, and timing. NIP-07 extensions need NIP-44 support. They use manual sync and single-packet publication to avoid background prompts. Reading a large checkpoint may prompt once for each encrypted part.

## Coverage and recovery limits

Recent offline history covers up to 15 messages in each of 10 DMs, 12 messages in each of 10 group channels, and 10 messages in each of 6 BitChat channels. Live queries can exchange up to 150 recent messages in a scope. This leaves long-term device history local.

The expanded checkpoint limit is 2 MiB and the compressed limit is 384 KiB. If optional archives exceed either bound, the app tries a smaller copy with profile, group, and recent-message records, then the core records alone. Settings reports reduced coverage, failed publication, and incomplete restores. If the core alone exceeds the bounds the device keeps the previous relay checkpoint and reports the issue.

Most order and preference conflicts use timestamps. Clock skew can affect the winner. Channel pins also keep separate membership and removal timestamps. Per-peer clear cutoffs and bounded Agmail deletion records prevent stale copies from bringing back deleted data.

## Local checks

Run the unit suite with `npm run test:device-sync`. After building and starting a local preview, run the following checks in a second terminal.

```sh
node --experimental-strip-types scripts/check-device-sync-ui.mjs http://127.0.0.1:4173/
node --experimental-strip-types scripts/check-device-sync-ui.mjs http://127.0.0.1:4173/ --multipart
```

The browser checks use three temporary Chrome profiles, a throwaway signing key, and a simulated relay. They exercise disjoint offline edits, rejected publication and restart, cold recovery, a dropped part, live metadata updates, and device-local model preferences. They leave real identities and production relays untouched.
