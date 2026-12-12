# Design: P2P Large File Transfer

## 1. Architecture

```
 Sender browser ◄──── WebRTC DataChannel (DTLS-encrypted, direct or TURN) ────► Receiver browser
      │  ▲                                                                          │  ▲
      │  └─ Socket.IO (signaling only: SDP / ICE / presence) ──┐   ┌── Socket.IO ───┘  │
      └─── HTTPS: POST /api/rooms, POST /api/ice ──────────────┴─► Node/Express ◄──────┘
                                                                    │ rooms.json (atomic, hashed tokens)
                                                    coturn ◄── short-lived HMAC credentials (REST API scheme)
```

The server never sees file bytes. It creates rooms, authenticates two role tokens, relays SDP/ICE and mints TURN credentials.
Only if the direct path fails does traffic go through coturn (an encrypted relay, not storage).

Modules (client `src/lib`): `bitmap` (chunk bookkeeping), `integrity` (SHA-256), `chunker` (bounded file reads),
`protocol` (wire format + validation), `sender`/`receiver` (transfer sessions = scheduler + resume logic),
`diskWriter` (File System Access sinks), `peer` (WebRTC lifecycle), `signaling`, `backoff`, `metrics`, `sessionStore` (IndexedDB), `controller` (UI state).
Server: `config`, `rooms`, `security`, `signaling`, `turn`, `index`.

## 2. Bottlenecks and failure points
| Point | Mitigation |
|---|---|
| Sender reads/hashes | one chunk at a time, `File.slice` (never whole file) |
| DataChannel buffer | `bufferedAmount` high-water 4 MiB / `bufferedAmountLowThreshold` 1 MiB |
| Receiver disk slower than network | acks are sent only *after* the write completes; sender window (32–256 chunks) bounds unacked data, so receiver RAM is bounded |
| SCTP max message size (Chrome 256 KiB) | default chunk 250 KiB, header 41 B → frame < 262144 |
| Peer link drop | ICE restart → fresh `RTCPeerConnection`; session layer re-syncs from receiver bitmap |
| Signaling down | established channel unaffected; socket.io auto-reconnect (exp. backoff + jitter) re-joins room |
| Corruption | per-chunk SHA-256 verified before write; NACK → resend; file-level root hash |

## 3. Browser limitations (honest)
* Writing into a user-chosen folder needs the File System Access API: **Chrome/Edge desktop only**. Firefox/Safari can *send*; receiving is only allowed
  into memory for files ≤ 1 GiB after an explicit warning. Larger files are refused (no silent RAM buffering).
* `createWritable()` in Chrome writes to a swap file and **commits on `close()`**. Therefore partial data is not usable after tab close/crash.
  Resume works across: network drops, Wi-Fi switches, ICE failures, signaling restarts, sender tab reload (re-select same files).
  It does **not** work across receiver tab close / browser restart. The UI never claims otherwise.
* Browsers throttle background tabs; keep the tab open. A 40 GB transfer is bounded by the slower uplink/downlink.
* The browser cannot reserve disk space; disk-full surfaces as a write error → transfer pauses with an error.

## 4. Transfer protocol
One ordered, reliable DataChannel `transfer`. Text frames = JSON control; binary frames = chunks.

Chunk frame: `u8 type(1) | u32 file | u32 chunk | 32 B SHA-256(payload) | payload` (big endian).

Control: `offer{transferId,files[]}` → `accept{transferId,have[],done[]}` | `reject` → chunks →
`ack{f,chunks[]}` (batched, after disk write) / `nack{f,i}` → `file-done{f,root}` → `file-result{f,ok}`; `pause`/`resume`/`cancel`; `ping/pong` heartbeat (stall detection).

* `transferId` = SHA-256 of (name,size,mtime) list ⇒ re-selecting the same files after a reload yields the same id.
* `root` = SHA-256 over the concatenation of all chunk hashes in order (hash-of-hashes). Every chunk is itself verified, so this
  binds order/completeness. (WebCrypto has no streaming SHA-256; a whole-file digest would need a second full read pass.)
* Duplicate chunks are ignored (re-acked). Out-of-range / wrong-size chunks are dropped. Retries are counted.

## 5. Reconnect / resume
1. `RTCPeerConnection` `disconnected` → wait 3 s → ICE restart; `failed`/stall → backoff (1 s·2ⁿ ≤ 30 s, full jitter) alternating ICE restart and fresh connection.
2. On new channel open, both sessions `attach()`; sender re-sends `offer`; receiver (same `transferId` already accepted) answers `accept` with its **bitmap** of written chunks.
3. Sender resumes only missing chunks. Never restarts from zero.
4. Receiver-held state lives in memory + open file writers; the sender is stateless apart from its `File` objects.

## 6. Disk writing
`showDirectoryPicker({mode:'readwrite'})` → per file `getFileHandle(name,{create:true})` (existing names are never overwritten: `name (1).ext`) →
`createWritable()` → `write({type:'write',position,data})` per verified chunk (random access, so resume order doesn't matter) → `close()` after root verification.

## 7. Server failure behavior
* Rooms persist to `DATA_DIR/rooms.json` (atomic rename) with hashed tokens and TTL; restored at boot, expired rooms swept.
* Peers reconnect via socket.io and re-`join` with their token. Presence is recomputed; a `peer-online` event triggers renegotiation only if no live channel.
* Established DataChannels never touch the server. Limit: if the peer link *also* dies while signaling is down, a new connection cannot be negotiated until signaling returns.

## 8. Security
Role tokens (192-bit, stored SHA-256, constant-time compare), room TTL, schema validation, per-IP HTTP and per-socket rate limits, 2-peer cap,
TURN HMAC credentials (`TURN_SECRET` only on server), CORS allow-list, DTLS-SRTP transport, explicit receiver approval, filename sanitization.
Receiver token is in the URL **fragment** (not sent to servers in HTTP requests).
