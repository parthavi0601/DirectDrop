import { useEffect, useRef, useState, useSyncExternalStore } from 'react';
import QRCode from 'qrcode';
import { Controller } from './controller';
import { formatBytes, formatDuration } from './lib/metrics';
import { loadSession } from './lib/sessionStore';
import { API_BASE } from './lib/signaling';
import type { TransferSnapshot } from './lib/types';

const controller = new Controller();
let booted = false;

function useApp() {
  return useSyncExternalStore(controller.subscribe, controller.getState);
}

const btn = 'rounded border border-neutral-900 px-4 py-2 text-sm hover:bg-neutral-100 disabled:opacity-40 disabled:hover:bg-white';
const btnPrimary = 'rounded bg-neutral-900 px-4 py-2 text-sm text-white hover:bg-neutral-700 disabled:opacity-40';

export function App() {
  const s = useApp();

  useEffect(() => {
    if (booted) return;
    booted = true;
    void fetch(`${API_BASE}/healthz`).catch(() => undefined); // wake a sleeping free-tier backend early
    const m = location.hash.match(/^#\/join\/([A-Za-z0-9]{8})\/([A-Za-z0-9_-]{32})$/);
    if (m) {
      history.replaceState(null, '', location.pathname); // keep the token out of the address bar/history
      void controller.join(`${m[1]}.${m[2]}`);
    } else {
      void loadSession().then((saved) => saved && controller.restore(saved));
    }
  }, []);

  return (
    <main className="mx-auto max-w-2xl px-4 py-8">
      <header className="mb-6 flex items-baseline justify-between border-b border-neutral-300 pb-3">
        <h1 className="text-xl font-semibold">DirectDrop</h1>
        <span className="text-xs text-neutral-500">peer-to-peer · files never touch the server</span>
      </header>
      {s.error && (
        <div role="alert" className="mb-4 flex justify-between border border-red-700 bg-red-50 p-3 text-sm text-red-900">
          <span>{s.error}</span>
          <button className="underline" onClick={() => controller.dismissError()}>dismiss</button>
        </div>
      )}
      {s.notice && <div className="mb-4 border border-neutral-400 bg-neutral-50 p-3 text-sm">{s.notice}</div>}
      {s.screen === 'home' ? <Home /> : <Room />}
    </main>
  );
}

function Home() {
  const [code, setCode] = useState('');
  const [joining, setJoining] = useState(false);
  return (
    <section className="space-y-6">
      <div>
        <button className={btnPrimary} onClick={() => void controller.createRoom()}>Create Transfer</button>
        <p className="mt-2 text-sm text-neutral-600">Send files directly to another computer. No account needed.</p>
      </div>
      <div>
        {!joining ? (
          <button className={btn} onClick={() => setJoining(true)}>Join Transfer</button>
        ) : (
          <form
            className="flex gap-2"
            onSubmit={(e) => {
              e.preventDefault();
              void controller.join(code);
            }}
          >
            <input
              autoFocus
              value={code}
              onChange={(e) => setCode(e.target.value)}
              placeholder="Paste join link or code"
              className="flex-1 rounded border border-neutral-400 px-3 py-2 text-sm"
            />
            <button className={btnPrimary} type="submit">Join</button>
          </form>
        )}
      </div>
    </section>
  );
}

function Room() {
  const s = useApp();
  const active = ['transferring', 'paused', 'interrupted', 'complete', 'cancelled', 'error', 'rejected'].includes(s.snapshot.status) || (s.role === 'sender' && s.snapshot.status === 'waiting');
  return (
    <section className="space-y-5">
      <div className="flex items-center justify-between text-sm">
        <div>
          Room <span className="font-mono font-semibold tracking-wider">{s.roomId}</span>
        </div>
        <button className="underline" onClick={() => controller.leave()}>Leave room</button>
      </div>
      <StatusLine />
      {s.role === 'sender' ? <SenderPanel /> : <ReceiverPanel />}
      {active && <TransferPanel snap={s.snapshot} />}
    </section>
  );
}

function StatusLine() {
  const s = useApp();
  const route = s.link.route === 'relayed' ? 'relayed via TURN' : s.link.route === 'direct' ? 'direct' : '';
  const conn =
    s.link.connection === 'connected'
      ? `Connected${route ? ` (${route})` : ''}`
      : s.link.connection === 'reconnecting'
        ? `Reconnecting… attempt ${s.link.attempt}`
        : s.link.connection === 'connecting'
          ? 'Connecting…'
          : s.peerOnline
            ? 'Peer is online, connecting…'
            : `Waiting for the ${s.role === 'sender' ? 'receiver' : 'sender'} to join`;
  return (
    <ul className="space-y-1 border border-neutral-300 p-3 text-sm">
      <li>Signaling server: {s.signaling === 'online' ? 'online' : 'offline – reconnecting (active transfers are not affected)'}</li>
      <li>Peer: {s.peerOnline ? 'in room' : 'not in room'}</li>
      <li>Connection: {conn}{s.link.connection === 'connected' && s.lanes > 0 ? ` · ${s.lanes} parallel connection(s)` : ''}</li>
      {s.link.connection === 'connected' && (
        <li>
          <button className="underline" onClick={() => void controller.runSpeedTest()}>Test connection speed</button>
          {s.speedTest && <span className="ml-2">{s.speedTest}</span>}
        </li>
      )}
    </ul>
  );
}

function SenderPanel() {
  const s = useApp();
  const canvas = useRef<HTMLCanvasElement>(null);
  const [copied, setCopied] = useState(false);
  useEffect(() => {
    if (canvas.current && s.shareLink) void QRCode.toCanvas(canvas.current, s.shareLink, { width: 160, margin: 1 });
  }, [s.shareLink]);
  const locked = ['transferring', 'paused', 'waiting'].includes(s.snapshot.status) && s.files.length > 0 && s.snapshot.status !== 'idle';
  return (
    <div className="space-y-4">
      {s.shareLink ? (
        <div className="flex gap-4">
          <canvas ref={canvas} className="h-40 w-40 border border-neutral-300" aria-label="QR code with join link" />
          <div className="min-w-0 flex-1 space-y-2 text-sm">
            <p>Share this link with the receiver (it contains the secret join key):</p>
            <input readOnly value={s.shareLink} className="w-full rounded border border-neutral-400 px-2 py-1 font-mono text-xs" onFocus={(e) => e.target.select()} />
            <button
              className={btn}
              onClick={() => {
                void navigator.clipboard.writeText(s.shareLink).then(() => setCopied(true));
                setTimeout(() => setCopied(false), 2000);
              }}
            >
              {copied ? 'Copied' : 'Copy link'}
            </button>
          </div>
        </div>
      ) : (
        <p className="text-sm text-neutral-600">Join link unavailable after reload. Create a new room to share a link.</p>
      )}
      <div>
        <label className={`${btn} inline-block cursor-pointer`}>
          Select files
          <input
            type="file"
            multiple
            className="hidden"
            disabled={locked}
            onChange={(e) => void controller.setFiles([...(e.target.files ?? [])])}
          />
        </label>
        {s.files.length > 0 && (
          <ul className="mt-3 divide-y divide-neutral-200 border border-neutral-300 text-sm">
            {s.files.map((f, i) => (
              <li key={i} className="flex justify-between px-3 py-1">
                <span className="truncate">{f.name}</span>
                <span className="ml-4 shrink-0 text-neutral-600">{formatBytes(f.size)}</span>
              </li>
            ))}
          </ul>
        )}
      </div>
      <button
        className={btnPrimary}
        disabled={s.files.length === 0 || s.link.connection !== 'connected' || s.snapshot.status !== 'idle'}
        onClick={() => controller.startTransfer()}
      >
        Start transfer
      </button>
      {s.link.connection !== 'connected' && s.files.length > 0 && <p className="text-xs text-neutral-500">Start becomes available once the receiver is connected.</p>}
    </div>
  );
}

function ReceiverPanel() {
  const s = useApp();
  const [ackMemory, setAckMemory] = useState(false);
  const offerTotal = s.offer?.files.reduce((a, f) => a + f.size, 0) ?? 0;
  return (
    <div className="space-y-4">
      {!s.fsSupported && (
        <div className="border border-amber-700 bg-amber-50 p-3 text-sm">
          <strong>Browser limitation:</strong> this browser cannot write directly into a folder. Use Chrome or Edge on a desktop to receive large files.
          Files up to 1 GB can be received into memory and downloaded afterwards.
        </div>
      )}
      {s.offer ? (
        <div className="space-y-3 border border-neutral-900 p-4 text-sm">
          <p className="font-semibold">Incoming transfer: {s.offer.files.length} file(s), {formatBytes(offerTotal)}</p>
          <ul className="divide-y divide-neutral-200 border border-neutral-300">
            {s.offer.files.map((f, i) => (
              <li key={i} className="flex justify-between px-3 py-1">
                <span className="truncate">{f.name}</span>
                <span className="ml-4 shrink-0 text-neutral-600">{formatBytes(f.size)}</span>
              </li>
            ))}
          </ul>
          {s.fsSupported ? (
            <div className="flex items-center gap-3">
              <button className={btn} onClick={() => void controller.pickFolder()}>Choose destination folder</button>
              <span className="text-neutral-600">{s.destination ?? 'No folder selected'}</span>
            </div>
          ) : (
            <label className="flex items-center gap-2">
              <input type="checkbox" checked={ackMemory} onChange={(e) => setAckMemory(e.target.checked)} />
              I understand files are held in memory and downloaded at the end.
            </label>
          )}
          <div className="flex gap-2">
            <button className={btnPrimary} disabled={s.fsSupported ? !s.destination : !ackMemory} onClick={() => void controller.acceptOffer(ackMemory)}>
              Accept
            </button>
            <button className={btn} onClick={() => controller.declineOffer()}>Decline</button>
          </div>
        </div>
      ) : (
        s.snapshot.status === 'idle' && <p className="text-sm text-neutral-600">Waiting for the sender to start a transfer…</p>
      )}
    </div>
  );
}

function TransferPanel({ snap }: { snap: TransferSnapshot }) {
  const s = useApp();
  const pct = snap.totalBytes ? (snap.bytesDone / snap.totalBytes) * 100 : 0;
  const cur = snap.files[snap.currentFile];
  const running = snap.status === 'transferring' || snap.status === 'paused' || snap.status === 'interrupted' || snap.status === 'waiting';
  const connLabel =
    snap.status === 'interrupted'
      ? `Interrupted – reconnecting${s.link.attempt ? ` (attempt ${s.link.attempt})` : ''}`
      : s.link.connection === 'connected'
        ? `Connected (${s.link.route})`
        : s.link.connection;
  return (
    <div className="space-y-3 border border-neutral-300 p-4 text-sm">
      <div className="flex justify-between">
        <span className="truncate font-medium">{cur?.name ?? '—'}</span>
        <span className="ml-3 shrink-0 text-neutral-600">{cur ? formatBytes(cur.size) : ''}</span>
      </div>
      <div className="h-3 w-full border border-neutral-900" role="progressbar" aria-valuenow={Math.round(pct)} aria-valuemin={0} aria-valuemax={100}>
        <div className="h-full bg-neutral-900" style={{ width: `${pct}%` }} />
      </div>
      <dl className="grid grid-cols-2 gap-x-4 gap-y-1">
        <dt className="text-neutral-500">Progress</dt><dd>{pct.toFixed(1)}% ({formatBytes(snap.bytesDone)} / {formatBytes(snap.totalBytes)})</dd>
        <dt className="text-neutral-500">Speed</dt><dd>{formatBytes(snap.speed)}/s (avg {formatBytes(snap.avgSpeed)}/s)</dd>
        <dt className="text-neutral-500">Time remaining</dt><dd>{formatDuration(snap.etaSeconds)}</dd>
        <dt className="text-neutral-500">Chunks</dt><dd>{snap.chunksDone} / {snap.chunksTotal}</dd>
        <dt className="text-neutral-500">Retries</dt><dd>{snap.retries}</dd>
        <dt className="text-neutral-500">Connection</dt><dd>{connLabel}</dd>
        {snap.rttMs !== null && (<><dt className="text-neutral-500">Latency</dt><dd>{snap.rttMs} ms</dd></>)}
      </dl>
      {snap.files.length > 1 && (
        <ul className="text-xs text-neutral-600">
          {snap.files.map((f, i) => (
            <li key={i}>{f.verified ? '✓' : '·'} {f.name}</li>
          ))}
        </ul>
      )}
      {snap.message && <p className={snap.status === 'error' ? 'text-red-800' : 'text-neutral-700'}>{snap.message}</p>}
      {snap.remotePaused && <p className="text-neutral-700">The other side paused the transfer.</p>}
      {running && (
        <div className="flex gap-2">
          {snap.localPaused ? (
            <button className={btn} onClick={() => controller.resume()}>Resume</button>
          ) : (
            <button className={btn} disabled={snap.status === 'waiting'} onClick={() => controller.pause()}>Pause</button>
          )}
          <button className={btn} onClick={() => controller.cancel()}>Cancel</button>
        </div>
      )}
    </div>
  );
}
