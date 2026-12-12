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
   On phones, tap the device name above the folder to see storage and backups.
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

## Browsing and previews

Open a folder or choose **New folder** next to **Add files**. Drop files
onto a folder to put them there. Dragging a file from the open library
moves it. Dragging one from your device adds an encrypted copy.
Press `/` or tap Search to find files by the start of a name. Select
list or grid view, filter by type or sort by name, size or date. All files
shows the library totals. Inside a folder or search, the heading shows
the matching totals or current range. Both views generate thumbnails
locally for visible browser images up to 6 MiB. Remote files load
when you open them.

Select a file to preview it. Swipe between photos, use the arrows below
a preview, or use the left and right arrow keys. Right-click a file or
open **More actions** for renaming,
moving to a folder, copies and deletion. Delete folders only when empty.
Renaming a folder keeps its contents. Moving a file between folders
updates the index without copying file contents. Copies between devices
go to the destination library’s top level and can be organized separately.

- Images, audio and video depend on browser codec support. When a PWA
  service worker controls the page, the player can seek directly to
  authenticated chunks. The worker never caches the decrypted media.
  Playback without streaming supports files up to 256 MiB.
- The browser renders PDFs one page at a time using a locally loaded
  PDF.js reader. Images and PDFs have a 48 MiB preview limit.
- Text previews support up to 2 MiB. DOCX and PPTX show text and
  XLSX shows cell values. Office previews omit layout, images, macros
  and external content. They support up to 16 MiB with additional limits
  on expanded XML, cell counts and document complexity.
- No document is sent to a preview service. Use **Save** for the original
  file when a format, codec or size is unsupported.

## Sharing an encrypted torrent

Choose **Share** on a file in any reachable library, or **Share from
device** (**Send** on phones) to pick a file without adding it to
the library. Select one non-empty file. Chat backups
are excluded from the sharing controls.

- **Agnostr DM** sends the torrent metadata in an encrypted direct
  message. Pick a contact or paste a public key. The recipient must
  trust your profile to download through the regular DM flow.
- **Share link** creates a separate torrent with a fresh file key. Copy
  the link into a conversation or use the system share sheet where
  available. **Anyone with the complete link can download the file.**
  The URL fragment contains the filename, sender public key, transfer
  metadata and file key. It is not part of the HTTP request. The link
  can remain in browser history, clipboard contents and messages.
  Never post it publicly unless you intend to grant public access.

Both methods create an encrypted seed in this browser. Keep Agnostr open
and online while the recipient downloads. To allow link downloads while
the browser is closed, explicitly choose a paired host when creating the
link. This stores additional encrypted pieces on that host. It must stay
online. If host pickup fails the receiver tries the sending browser.
Files on hosts are decrypted locally and encrypted again for the torrent.
The library key is never included in a share. The sender’s saved link
metadata is encrypted with the profile key in the browser.

A link opens a standalone receiver. The recipient chooses **Receive
file** before any relay or peer connection begins. It uses a temporary
signing key, stores no Agnostr profile and does not reseed. It verifies
the file length, Merkle root and full SHA-256 before offering **Save
file** and supported previews. Direct WebRTC connections can reveal IP
addresses to peers and may fail on restrictive networks. Relays see
signaling metadata and signed availability changes, never the file bytes.

Open **File Shares** (**Shares** on phones) to copy an active link again, close downloads,
reopen a share or remove its local seed. If host removal is pending,
retry with the host online. Closing a link cannot recall downloaded files.
Deleting the original library entry does not close the separate share.

### Large transfers

- Keep the source available during preparation. The sender reads it once
  to calculate the checksums and again to encrypt and store the pieces.
  A file on a remote host travels to the sending browser twice. If the
  contents change between passes, preparation stops.
- Allow room in browser storage for an encrypted copy on each end, plus
  the recipient’s destination file. The sender’s copy survives a reload.
  A guest’s encrypted pieces are temporary and are discarded on cancellation
  or when leaving the page. A browser quota can be smaller than free disk
  space. A failed storage write stops the transfer.
- Files over 16 MiB save through a writable file picker or a download
  streamed by the service worker. Keep the page open through the save.
  If neither method is available, use a browser with streaming downloads.
  Preview limits apply independently.
- For large transfers the sender and receiver compute the Merkle root
  incrementally. The receiver authenticates each encrypted piece and
  verifies the entire file before allowing saves or reseeding. For a
  large bundle, local per-file checksums allow each save to read only
  the pieces containing that file.
- Use current clients on both ends. Each piece has a 32-bit index in its
  encryption nonce. At 2 MiB per piece the format can address 2³² pieces,
  with a maximum safe byte count of 2⁵³ − 1. Device storage, browser quotas
  and filesystem limits usually apply much sooner.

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
  Folder IDs delimit ranges. A second encrypted lookup by file ID keeps
  moved and renamed files discoverable across independent libraries.
  Both indexes change in one conditional update. Filtering and size or
  date sorting can read more index pages but never fetch file contents.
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
- Regular files use the same streaming save options as large transfers.
  Chat snapshots have a 128 MiB restore limit. Copying files between
  locations processes one chunk at a time.

## Agmail pickup

In Agmail, explicitly select a host for encrypted torrent pickup to keep
a file available with the sender’s browser closed. This uses the torrent’s
own encryption key. Recipients do not need the sender’s profile key. A
separate secret token derived for each ciphertext batch authorizes only
that download. If the host is unavailable, Agmail can fall back to the
sender. Use **File Shares** to stop sharing or retry incomplete cleanup.
This cannot revoke copies already downloaded.
