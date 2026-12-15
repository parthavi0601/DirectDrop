const list = (v: string | undefined, d: string): string[] =>
  (v ?? d).split(',').map((s) => s.trim()).filter(Boolean);

const num = (v: string | undefined, d: number): number => {
  const n = Number(v);
  return v !== undefined && v !== '' && Number.isFinite(n) ? n : d;
};

export interface Config {
  port: number;
  corsOrigins: string[];
  dataDir: string;
  roomTtlMs: number;
  trustProxy: boolean;
  stunUrls: string[];
  turnUrls: string[];
  turnSecret: string;
  turnTtlSeconds: number;
  cloudflareKeyId: string;
  cloudflareApiToken: string;
  meteredApp: string; // e.g. "myapp" for myapp.metered.live
  meteredApiKey: string;
  turnStaticUser: string;
  turnStaticCredential: string;
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  return {
    port: num(env.PORT, 3001),
    corsOrigins: list(env.CORS_ORIGINS, 'http://localhost:5173'),
    dataDir: env.DATA_DIR ?? './data',
    roomTtlMs: num(env.ROOM_TTL_MINUTES, 720) * 60_000,
    trustProxy: env.TRUST_PROXY === 'true',
    stunUrls: list(env.STUN_URLS, 'stun:stun.l.google.com:19302'),
    turnUrls: list(env.TURN_URLS, ''),
    turnSecret: env.TURN_SECRET ?? '',
    turnTtlSeconds: num(env.TURN_TTL_SECONDS, 6 * 3600),
    cloudflareKeyId: env.CLOUDFLARE_TURN_KEY_ID ?? '',
    cloudflareApiToken: env.CLOUDFLARE_TURN_API_TOKEN ?? '',
    meteredApp: env.METERED_APP ?? '',
    meteredApiKey: env.METERED_API_KEY ?? '',
    turnStaticUser: env.TURN_USERNAME ?? '',
    turnStaticCredential: env.TURN_CREDENTIAL ?? '',
  };
}
