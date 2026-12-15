import { createHmac, randomBytes } from 'node:crypto';
import type { Config } from './config.js';

export interface IceServer {
  urls: string[];
  username?: string;
  credential?: string;
}

type Fetcher = typeof fetch;
let cache: { at: number; servers: IceServer[] } | null = null;

function normalize(data: unknown): IceServer[] {
  const raw = Array.isArray(data) ? data : (data as { iceServers?: unknown })?.iceServers;
  const list = Array.isArray(raw) ? raw : raw ? [raw] : [];
  const out: IceServer[] = [];
  for (const s of list as { urls?: string | string[]; username?: string; credential?: string }[]) {
    if (!s?.urls) continue;
    out.push({ urls: Array.isArray(s.urls) ? s.urls : [s.urls], username: s.username, credential: s.credential });
  }
  return out;
}

/**
 * Hosted TURN providers (free tiers): Cloudflare Realtime TURN or Metered.
 * Credentials are fetched server-side so API keys never reach the browser; results are cached for half their TTL.
 */
export async function getHostedTurn(cfg: Config, f: Fetcher = fetch, now = Date.now()): Promise<IceServer[]> {
  const ttlMs = Math.min(cfg.turnTtlSeconds, 6 * 3600) * 1000;
  if (cache && now - cache.at < ttlMs / 2) return cache.servers;
  try {
    let servers: IceServer[] = [];
    if (cfg.cloudflareKeyId && cfg.cloudflareApiToken) {
      const r = await f(`https://rtc.live.cloudflare.com/v1/turn/keys/${cfg.cloudflareKeyId}/credentials/generate-ice-servers`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${cfg.cloudflareApiToken}`, 'content-type': 'application/json' },
        body: JSON.stringify({ ttl: Math.min(cfg.turnTtlSeconds, 86400) }),
        signal: AbortSignal.timeout(5000),
      });
      if (r.ok) servers = normalize(await r.json());
    } else if (cfg.meteredApp && cfg.meteredApiKey) {
      const r = await f(`https://${cfg.meteredApp}.metered.live/api/v1/turn/credentials?apiKey=${encodeURIComponent(cfg.meteredApiKey)}`, {
        signal: AbortSignal.timeout(5000),
      });
      if (r.ok) servers = normalize(await r.json());
    }
    if (servers.length) cache = { at: now, servers };
    return servers;
  } catch (e) {
    console.error(JSON.stringify({ level: 'error', msg: 'hosted TURN fetch failed', err: String(e) }));
    return cache?.servers ?? [];
  }
}

export async function getIceServers(cfg: Config, f: Fetcher = fetch): Promise<IceServer[]> {
  return [...buildIceServers(cfg), ...(await getHostedTurn(cfg, f))];
}

/** coturn "use-auth-secret" (REST API) credentials: username=<expiry>:<rand>, credential=base64(HMAC-SHA1). */
export function buildIceServers(cfg: Config, now = Date.now()): IceServer[] {
  const servers: IceServer[] = [];
  if (cfg.stunUrls.length) servers.push({ urls: cfg.stunUrls });
  if (cfg.turnUrls.length && cfg.turnStaticUser && cfg.turnStaticCredential) {
    // Fixed credentials from a hosted provider (e.g. ExpressTURN); only ever served to authenticated room members.
    servers.push({ urls: cfg.turnUrls, username: cfg.turnStaticUser, credential: cfg.turnStaticCredential });
  } else if (cfg.turnUrls.length && cfg.turnSecret) {
    const expiry = Math.floor(now / 1000) + cfg.turnTtlSeconds;
    const username = `${expiry}:${randomBytes(6).toString('hex')}`;
    const credential = createHmac('sha1', cfg.turnSecret).update(username).digest('base64');
    servers.push({ urls: cfg.turnUrls, username, credential });
  }
  return servers;
}
