# Agnostr
Cross-platform Bitchat client (Nostr)

## Personal Cloud

Open **Apps → Aggregate → Personal Cloud**. Agnostr derives the encryption
key locally from your profile’s private key. Back up your profile key
(`nsec`) before saving files. Use the same profile to access a paired host
from another device.

Select **This device** or a paired [Aggregate Host](aggregate-host/README.md#personal-cloud-and-file-pickup)
running version 0.3.1 or newer. Starting in 0.3.2, Aggregate automatically
recognizes the host on this computer. Choose **This browser** or
**Aggregate Host** under the same device card.
**Add files** and **Back up chats** save to that location only.
For redundancy, open a file’s **Copies** panel, choose
a different computer and select **Add copy**. Browse the other computer
directly when the original goes offline. **Move** verifies the new copy
before removing the old one.

Open a file for a local preview. Use **Share** on a file or **Share from
device** to send an encrypted torrent by DM or create a browser link.
Anyone with the complete link can receive the file without an account.
Large transfers verify and save in pieces. Allow disk space for an
encrypted copy on each end and for the recipient’s saved file. Keep the
sender online or choose an Aggregate Host for pickup.
[Storage, sharing, privacy and recovery details](pwa-nostr-chat/docs/personal-cloud.md).

## Aggregate SSH

With [Aggregate Host 0.3.4](https://github.com/hinsley/Agnostr/releases/tag/aggregate-host-v0.3.4)
on macOS or Linux, you can use `ssh my-aggregate` without a static IP or an
inbound SSH port. SSH is off by default. Enable **SSH Access…** on the
destination, then open **Apps → Aggregate → Computers → SSH** on any computer
signed in with the same Agnostr owner key. Run the enrollment command on
the connecting computer and approve its code. Approval grants a full shell
as the user running Aggregate Host.
[Setup, remote revocation and relay options](aggregate-host/README.md#aggregate-ssh-experimental-macos-and-linux).

## Message delivery and recovery

Use the clock beside the chat composer to inspect queued DMs, group messages
and Bitchat messages, schedule text, retry or cancel. Each profile has an
encrypted outbox on this device. It saves a message before relay delivery
and reuses the same signed event after a disconnect or restart. Media enters
the queue once its upload or torrent preparation has completed. If the app
is closed or suspended, scheduled sends resume when the app can run again.
Stopping retries cannot recall a message already accepted by a relay.

Encrypted V2 groups check for missing messages when you open or resume a
channel. You can also choose **Check for missing messages**. A connected
member with a cached signed copy can supply recent events missing from
relays. The app verifies the original events and checks membership, bans,
key epochs and deletions. This requires a local signing key and overlapping
online time with a compatible peer. Each check covers up to 80 recent
messages and excludes events larger than 8 KiB, including most inline media.

## Bitchat room history

Scroll upward to pause following the live feed. Incoming messages are counted
without moving what you're reading. Tap the new-message counter to return to
live chat, or use **Load earlier messages** / **Load newer messages** to browse
the history saved on this device.

Public Bitchat rooms keep up to 5,000 recent confirmed messages per room, capped
at 20,000 across profiles and rooms. The app mounts no more than 160 messages
at once. This cache does not fetch older messages from relays, does not include
DMs or group chats, and does not sync between devices. Oversized events stay in
the recent cache only; available history depends on what the client saw and
what the browser has retained. To clear a room's saved history, use `/clear`.

## Android APK

Agnostr can also run as a locally bundled Capacitor Android app. See the
[Android build and signing guide](pwa-nostr-chat/docs/android.md) for the
toolchain, CI artifact, and release APK commands.
