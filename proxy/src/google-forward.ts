import dns from 'dns';
import https from 'https';
import { pipeline } from 'stream';
import type http from 'http';
import type http2 from 'http2';
import { config } from './config.js';
import { sanitizeForwardHeaders } from './forward-headers.js';
import { logger } from './logger.js';

const BACKEND_TTL_MS = 5 * 60 * 1000;
const PUBLIC_DNS = ['8.8.8.8', '1.1.1.1'];

export function isLoopbackAddress(ip: string): boolean {
  const v4 = ip.replace(/^::ffff:/, '');
  return v4 === '::1' || v4.startsWith('127.');
}

/**
 * Find Google's real address. Our own hosts entries point the hostname at this
 * proxy, so loopback answers are rejected: forwarding there would loop forever.
 */
async function resolveBackend(hostname: string): Promise<string> {
  const configured = new dns.promises.Resolver({ timeout: 2000, tries: 2 });
  const pub = new dns.promises.Resolver({ timeout: 2000, tries: 2 });
  pub.setServers(PUBLIC_DNS);
  const lookups = [
    async () => (await dns.promises.lookup(hostname, { family: 4 })).address,
    async () => (await configured.resolve4(hostname))[0],
    async () => (await pub.resolve4(hostname))[0],
  ];
  let lastError: unknown;
  for (const lookup of lookups) {
    try {
      const ip = await lookup();
      if (ip && !isLoopbackAddress(ip)) return ip;
    } catch (err) { lastError = err; }
  }
  throw new Error(`Cannot resolve ${hostname}: ${(lastError as Error)?.message ?? 'only loopback answers'}`);
}

/** Cache with expiry; concurrent callers share one lookup, and a failed refresh keeps the last good address. */
export function createBackendCache(resolve: (host: string) => Promise<string>, ttlMs = BACKEND_TTL_MS) {
  const entries = new Map<string, { ip: string; at: number }>();
  const pending = new Map<string, Promise<string>>();
  return {
    async get(host: string): Promise<string> {
      const hit = entries.get(host);
      if (hit && Date.now() - hit.at < ttlMs) return hit.ip;
      let lookup = pending.get(host);
      if (!lookup) {
        lookup = resolve(host)
          .then(ip => { entries.set(host, { ip, at: Date.now() }); return ip; })
          .catch(err => { if (hit) return hit.ip; throw err; })
          .finally(() => pending.delete(host));
        pending.set(host, lookup);
      }
      return lookup;
    },
    /** Look the address up again next time (it stopped answering). */
    expire(host: string): void {
      const hit = entries.get(host);
      if (hit) hit.at = 0;
    },
  };
}

export const backend = createBackendCache(async host => process.env.GOOGLE_BACKEND_IP || resolveBackend(host));

/** Stream a request to the real Google endpoint and its response back. */
export async function forwardToGoogle(
  req: http.IncomingMessage | http2.Http2ServerRequest,
  res: http.ServerResponse | http2.Http2ServerResponse,
): Promise<void> {
  const url = req.url || '/';
  const authority = String(req.headers[':authority'] || req.headers.host || '').toLowerCase();
  const hostname = authority.includes('daily-cloudcode')
    ? 'daily-cloudcode-pa.googleapis.com' : 'cloudcode-pa.googleapis.com';

  const fail = (message: string) => {
    logger.error('Forward error', { url, error: message });
    if (res.destroyed || res.writableEnded) return;
    // Once headers are out, only a reset tells the client the body is incomplete.
    if (res.headersSent) { res.destroy(); return; }
    res.writeHead(502);
    res.end(`Proxy error: ${message}`);
  };

  let ip: string;
  try {
    ip = await backend.get(hostname);
  } catch (err: any) {
    fail(err.message);
    return;
  }

  const upstream = https.request(
    {
      hostname: ip, port: 443, path: url, method: req.method || 'GET',
      servername: hostname, rejectUnauthorized: true, timeout: config.requestTimeoutMs,
      headers: { ...sanitizeForwardHeaders(req.headers), host: hostname },
    },
    (upstreamRes) => {
      res.writeHead(upstreamRes.statusCode || 200, sanitizeForwardHeaders(upstreamRes.headers));
      pipeline(upstreamRes, res as NodeJS.WritableStream, (err) => {
        if (err) logger.debug('Forward ended early', { url, error: err.message });
      });
    },
  );
  upstream.on('timeout', () => upstream.destroy(new Error('Google did not respond in time')));
  upstream.on('error', (err) => {
    if (!res.headersSent) backend.expire(hostname);
    fail(err.message);
  });
  res.on('close', () => upstream.destroy());
  req.pipe(upstream);
}
