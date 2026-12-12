import { createHmac, randomBytes } from 'node:crypto';
import type { Config } from './config.js';

export interface IceServer {
  urls: string[];
  username?: string;
  credential?: string;
}

/** coturn "use-auth-secret" (REST API) credentials: username=<expiry>:<rand>, credential=base64(HMAC-SHA1). */
export function buildIceServers(cfg: Config, now = Date.now()): IceServer[] {
  const servers: IceServer[] = [];
  if (cfg.stunUrls.length) servers.push({ urls: cfg.stunUrls });
  if (cfg.turnUrls.length && cfg.turnSecret) {
    const expiry = Math.floor(now / 1000) + cfg.turnTtlSeconds;
    const username = `${expiry}:${randomBytes(6).toString('hex')}`;
    const credential = createHmac('sha1', cfg.turnSecret).update(username).digest('base64');
    servers.push({ urls: cfg.turnUrls, username, credential });
  }
  return servers;
}
