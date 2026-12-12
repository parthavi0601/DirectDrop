# DirectDrop – self-hosted P2P large-file transfer

Browser-to-browser transfer over WebRTC DataChannels. The server only does signaling, room auth and TURN credentials; file bytes
never touch it (except encrypted relay through your own coturn when a direct path is impossible).
Design, protocol and limits: [docs/DESIGN.md](docs/DESIGN.md). Test plan: [docs/TESTING.md](docs/TESTING.md).

## Run locally
```
cd server && npm install && npm run dev      # http://localhost:3001
cd client && npm install && npm run dev      # http://localhost:5173 (proxies /api and /socket.io)
```
Open the client in Chrome/Edge, **Create Transfer**, open the link in a second window/computer.
Automated tests: `npm test` in `client/` (protocol, resume, integrity over a loopback transport) and in `server/`.

## Deploy (Docker, single VPS)
1. Point a DNS name at the VPS. Open TCP 80/443, UDP+TCP 3478, TCP 5349, UDP 49160-49200.
2. `cp .env.example .env`; set `DOMAIN`, `PUBLIC_ORIGIN`, and `TURN_SECRET` (`openssl rand -hex 32`).
3. Edit `deploy/turnserver.conf`: `realm`, `external-ip` (needed on NAT'd clouds), `static-auth-secret` (= `TURN_SECRET`). For `turns:` on 5349 mount certs in `deploy/certs`.
4. `docker compose up -d --build`. Caddy obtains HTTPS certificates automatically (secure WebSockets come with it).
5. Verify: `https://DOMAIN/healthz`, `https://DOMAIN/readyz`; test TURN with the Trickle ICE page (relay candidates must appear).

**Split hosting** (frontend on Vercel/Netlify): build `client` with `VITE_SERVER_URL=https://api.example.com`, and set the server's
`CORS_ORIGINS` to the frontend origin.

## Operations
* Logs: JSON lines on stdout (`docker compose logs -f server`). Monitor `/healthz` (liveness) and `/readyz` (room counts).
* Persistent state: only `rooms.json` (hashed tokens + expiry) in volume `room-data`. Backup: `docker run --rm -v <proj>_room-data:/d -v $PWD:/b alpine cp /d/rooms.json /b/`.
  Restore by putting the file back before starting the server. Losing it only invalidates open rooms; no file data is stored.
* Restarting the server: active P2P transfers continue; clients auto-rejoin.

## Honest limitations
* Receiving to a folder requires Chrome/Edge (File System Access API). Other browsers can send, and receive ≤1 GB into memory only after an explicit warning.
* Chrome commits `createWritable()` data on close, so a partially received file cannot survive a receiver tab close/crash/restart.
  Resume works across network drops, Wi-Fi switching, ICE failure, signaling restarts and sender reloads. See DESIGN.md §3.
* If the peer link dies while signaling is also down, reconnecting needs signaling to return.
* Integrity: every chunk is SHA-256 verified; per-file root is SHA-256 over chunk hashes (no streaming whole-file SHA-256 in WebCrypto).
* Not yet verified in this repository: real 5 GB / 40 GB runs, TURN relay, browser-level network-switching. These need manual runs per TESTING.md; nothing here claims they passed.
