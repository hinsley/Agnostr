# Personal Cloud

## Locations and recovery

Open **Apps → Aggregate → Personal Cloud**. Your active Agnostr profile
unlocks its files automatically. Back up its private key (`nsec`) before
storing files. Anyone with that key can decrypt the profile’s cloud data
if they obtain it. An extension-only signer cannot provide the local key
material required to unlock this library.

**This device** stores files in the current browser profile. Clearing site
data or deleting that profile removes those files. If available, **Request
persistent storage** asks the browser to reduce automatic eviction.

When Aggregate recognizes a local host, the computer has one device card.
Choose **This browser** for local files or **Aggregate Host** to make files
available to other devices. Each library has its own encrypted index.
Aggregate Host 0.3.2 and later check for a local browser automatically
over the owner's authenticated data channel. A confirmed match stays in
that browser during restarts. A relayed connection or an offline host
can delay first recognition until a direct connection is available.

For a computer that stays available while your phone is asleep, install
[Aggregate Host 0.3.1 or newer](../../aggregate-host/README.md#personal-cloud-and-file-pickup)
and pair it in **Apps → Aggregate → Computers**. Use **Cloud Storage** in the host tray
to choose its folder and quota. Remote access requires a running host, a
shared signaling relay and a WebRTC route. Desktop guests cannot browse
cloud storage.

The available total includes this browser’s estimated free space and
reachable hosts with storage reports. For a computer marked local in
Aggregate, the larger of its browser and host estimates counts once.
Browser quotas can change. Hosts can share physical disks, so this is a
planning estimate. The linked device list shows the latest browser reports
from encrypted device sync, with timestamps. A linked browser can see
paired hosts but cannot receive arbitrary remote writes.

1. Select the device and library where you want to store the file.
2. Select **Add files** or **Back up chats**. Only the selected location
   receives a copy. Use the beginning of a filename to search.
3. To protect a particular file or backup, open **Copies** and choose
   **Add copy** on a separate physical machine. The app reads the new
   ciphertext back, decrypts it, and checks the complete file before
   publishing the copy in that location’s index. **Verify** checks an
   existing copy and transfers the whole file. A repeated copy request
   checks the existing copy without storing a duplicate.
4. On another device, sign into the same profile and select the online
   host. Use **Save** to download a decrypted
   file. If a location is offline, select one holding a verified copy.
   **Move** removes the source after the destination verifies. Deleting a
   file affects only the selected location. Copies do not synchronize
   edits or recreate deleted data.
5. **Back up chats** takes a snapshot of cached DMs and joined group chat
   messages. **Restore** merges them into the current profile, honoring DM
   clear times, blocks, bans and known group deletions. It skips channels
   you have left. This does not back up identity keys, group memberships,
   wallets, the outbox, or the bytes behind media links. **Save** on a
   backup exports readable JSON. Keep any exported file private.

## Privacy and indexing

The client derives a non-extractable AES-256-GCM key using HKDF-SHA-256
with the profile’s private key, its public key as salt, and the context
`agnostr/cloud/profile/1`. Each encrypted object uses a fresh random
96-bit nonce. Files, names, chat snapshots and index pages are encrypted
on the client. Neither the profile’s private key nor the derived key is
sent to a host or relay. The derived key stays in memory while the library
is open. Nostr signing and encrypted signaling authenticate the connection.

The host sees the owner’s public key, opaque object IDs, ciphertext sizes,
timestamps, access patterns and shared-object flags. It can deny service,
delete objects or replay an older valid index. Authenticated encryption
detects changed bytes and substitutions. There is no external freshness
authority. Verify independent copies before relying on them.

- A small encrypted root references a sorted tree of encrypted index pages.
  Each page holds at most 96 records or child references. Child ranges,
  counts, names, file sizes and content fingerprints are encrypted. The
  client skips unrelated ranges and whole pages before the requested offset.
  It keeps at most 16 decrypted pages per open vault in memory.
- File contents are processed in 4 MiB chunks. Encrypted manifests hold
  pages of 256 chunk references. SHA-256 addresses verify each immutable
  ciphertext. Associated data binds chunks to a file ID and position.
  Copies retain file identity and use fresh encryption at each destination.
- Writes replace only affected pages. A conditional root update checks
  the previous ciphertext digest and retries after concurrent changes.
  Readers keep using the last committed index during uploads. A lost reply
  triggers a read of the root before reporting success.
- A local encrypted cleanup record tracks incomplete uploads. After an
  interruption, return to the same browser and location and refresh.
  **Clean up interrupted uploads** can discard failed transfers and those
  idle for more than 30 minutes. Reselect the source file to retry.
  An interruption during the final index update or cleanup can leave
  unreferenced encrypted objects. The app preserves data when it cannot
  establish which version committed.
- Streaming downloads use a writable file picker when available. Other
  browsers limit in-memory downloads to 128 MiB. Chat snapshots have the
  same limit. Copying files between locations processes one chunk at a time.

## Agmail pickup

In Agmail, explicitly select a host for encrypted torrent pickup to keep
a file available with the sender’s browser closed. This uses the torrent’s
own encryption key. Recipients do not need the sender’s profile key. A
separate secret token derived for each ciphertext batch authorizes only
that download. If the host is unavailable, Agmail can fall back to the
sender. Use **File Shares** to stop sharing or retry incomplete cleanup.
This cannot revoke copies already downloaded.
