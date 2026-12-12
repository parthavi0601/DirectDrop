# Testing strategy

## Automated (run in CI: `npm test` in `client/` and `server/`)
| Area | Covered |
|---|---|
| Chunk ordering | late/reordered chunks land at the right offset |
| Duplicates | duplicated frames cause exactly one disk write |
| Missing chunks / resume | disconnect mid-transfer → re-attach → only missing chunks are written, each exactly once |
| Sender reload | new `SenderSession` for same files → same transfer id → resumes from receiver bitmap |
| Integrity | corrupted chunk → NACK → retry; root-hash order sensitivity; bad frames/controls/offers rejected |
| Backpressure | un-acked sender data is capped at the window |
| Disk full / write error | receiver errors, sender gets cancel |
| Multi-file, empty file, reject | included |
| Server | token auth, expiry, persistence across restart, rate limiter, TURN credential expiry |

These run over an in-memory loopback transport; they exercise the real protocol code but **not** real WebRTC, browsers or disks.

## Manual matrix (must be executed before claiming each item)
Use Chrome/Edge, two machines (or two profiles). Record SHA-256 of source and result (`certutil -hashfile f SHA256`).
Memory: Chrome Task Manager (Shift+Esc) → watch both tabs' memory; must stay roughly flat (tens–hundreds of MB), never near file size.

1. 100 MB · 2. 5 GB · 3. 40 GB · 4. several files at once.
5/6. Unplug sender / receiver network for 30–120 s: status shows *Interrupted*, then resumes; no restart from 0 (watch chunk counter).
7. `docker compose restart server` mid-transfer: transfer continues; header shows signaling offline then online.
8. Restart server before peer joins: both rejoin automatically.
9–10. Throttle with Chrome DevTools (Network → custom) or Windows `clumsy` / Linux `tc netem` (e.g. `delay 300ms loss 2%`).
11. Switch Wi-Fi ↔ hotspot mid-transfer: expect ICE restart → resume.
12. Block UDP with a firewall rule: expect fallback to TURN (UI says "relayed").
13. Force relay: temporarily set `iceTransportPolicy: 'relay'` in `peer.ts` and confirm UI shows relayed.
14. Close/reopen receiver tab: expected result is **not resumable** (see DESIGN §3); verify the UI says so and no corrupt file is left committed. Sender reload: reselect files → resumes.
15. Compare hashes. 16. Receiver on a nearly-full disk: expect a clear write error and sender "cancelled".
