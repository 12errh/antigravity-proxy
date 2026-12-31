/**
 * Native Claude Code OAuth login + token management.
 *
 * Mirrors the Claude Pro/Max OAuth flow used by the pi harness
 * (badlogic/pi-mono packages/ai/src/auth/oauth/anthropic.ts):
 *   - PKCE S256 authorization-code flow against claude.ai
 *   - localhost callback server on 127.0.0.1:53692/callback
 *   - "copy code" fallback for headless machines
 *   - token refresh via platform.claude.com/v1/oauth/token
 *
 * Credentials are stored in ~/.antigravity/claude-oauth.json (mode 0600)
 * so they live alongside the rest of the proxy's user data. They are
 * independent from Claude Code's own ~/.claude/.credentials.json: refreshing
 * rotates the refresh token, so sharing that file would break Claude Code.
 */

import crypto from 'crypto';
import fs from 'fs';
import http from 'http';
import path from 'path';
import { USER_DATA_DIR, chownIfRoot } from './data-paths.js';
import { atomicWrite } from './utils/atomic-write.js';
import { logger } from './logger.js';

// Base64 of "9d1c250a-e61b-44d9-88ed-5944d1962f5e" (Claude Code's public OAuth client id).
export const CLAUDE_OAUTH_CLIENT_ID = 'OWQxYzI1MGEtZTYxYi00NGQ5LTg4ZWQtNTk0NGQxOTYyZjVl';

export const CLAUDE_OAUTH_AUTHORIZE_URL = 'https://claude.ai/oauth/authorize';
export const CLAUDE_OAUTH_TOKEN_URL = 'https://platform.claude.com/v1/oauth/token';
export const CLAUDE_OAUTH_SCOPES =
  'org:create_api_key user:profile user:inference user:sessions:claude_code user:mcp_servers user:file_upload';
export const CLAUDE_OAUTH_COPY_CODE_REDIRECT_URI = 'https://platform.claude.com/oauth/code/callback';

export const CLAUDE_OAUTH_CALLBACK_PORT = 53692;
export const CLAUDE_OAUTH_CALLBACK_PATH = '/callback';
const CALLBACK_REDIRECT_HOST = 'localhost';

/** 5 minutes before the server-side expiry, matching pi. */
const EXPIRY_SKEW_MS = 5 * 60 * 1000;
const DEFAULT_EXPIRES_IN = 3600;
const REQUEST_TIMEOUT_MS = 30_000;

export interface ClaudeOAuthCredential {
  type: 'oauth';
  access: string;
  refresh: string;
  /** Epoch milliseconds; already skewed 5 minutes early like pi's credential. */
  expires: number;
  /** Optional metadata copied through when available. */
  subscriptionType?: string;
  accountUuid?: string;
  organizationUuid?: string;
}

export interface ClaudeOAuthStatus {
  signedIn: boolean;
  expired: boolean;
  expiresAt: number | null;
  subscriptionType?: string;
}

function getTokenUrl(): string {
  return process.env.CLAUDE_OAUTH_TOKEN_URL || CLAUDE_OAUTH_TOKEN_URL;
}

function getCallbackHost(): string {
  return process.env.CLAUDE_OAUTH_CALLBACK_HOST || '127.0.0.1';
}

function credentialPath(): string {
  return process.env.CLAUDE_OAUTH_CREDENTIALS_PATH
    || path.join(USER_DATA_DIR, 'claude-oauth.json');
}

// ─── PKCE ──────────────────────────────────────────────────────────────

export function generatePKCE(): { verifier: string; challenge: string } {
  const verifier = crypto.randomBytes(32).toString('base64url');
  const challenge = crypto.createHash('sha256').update(verifier).digest('base64url');
  return { verifier, challenge };
}

// ─── Authorization URL + input parsing ─────────────────────────────────

export function buildClaudeAuthorizeUrl(params: {
  challenge: string;
  state: string;
  redirectUri: string;
}): string {
  const search = new URLSearchParams({
    code: 'true',
    client_id: Buffer.from(CLAUDE_OAUTH_CLIENT_ID, 'base64').toString('utf-8'),
    response_type: 'code',
    redirect_uri: params.redirectUri,
    scope: CLAUDE_OAUTH_SCOPES,
    code_challenge: params.challenge,
    code_challenge_method: 'S256',
    state: params.state,
  });
  return `${CLAUDE_OAUTH_AUTHORIZE_URL}?${search.toString()}`;
}

/**
 * Parse whatever the user pasted: the final redirect URL, `code#state`,
 * `code=...&state=...`, or a bare authorization code.
 */
export function parseAuthorizationInput(input: string): { code?: string; state?: string } {
  const value = (input || '').trim();
  if (!value) return {};

  try {
    const url = new URL(value);
    return {
      code: url.searchParams.get('code') ?? undefined,
      state: url.searchParams.get('state') ?? undefined,
    };
  } catch {
    // not a URL
  }

  if (value.includes('#')) {
    const [code, state] = value.split('#', 2);
    return { code, state };
  }

  if (value.includes('code=')) {
    const params = new URLSearchParams(value.replace(/^\?/, ''));
    return {
      code: params.get('code') ?? undefined,
      state: params.get('state') ?? undefined,
    };
  }

  return { code: value };
}

// ─── Token HTTP ────────────────────────────────────────────────────────

async function postTokenRequest(body: Record<string, string>, signal?: AbortSignal): Promise<any> {
  const timeout = AbortSignal.timeout(REQUEST_TIMEOUT_MS);
  const combined = signal ? AbortSignal.any([signal, timeout]) : timeout;
  const response = await fetch(getTokenUrl(), {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Accept: 'application/json',
    },
    body: JSON.stringify(body),
    signal: combined,
  });
  const text = await response.text();
  if (!response.ok) {
    throw new Error(`HTTP ${response.status}: ${text.slice(0, 1000)}`);
  }
  let data: any;
  try {
    data = JSON.parse(text);
  } catch {
    throw new Error(`invalid JSON response: ${text.slice(0, 500)}`);
  }
  if (typeof data?.access_token !== 'string' || !data.access_token) {
    throw new Error(`token response missing access_token: ${text.slice(0, 500)}`);
  }
  return data;
}

function credentialFromTokenResponse(
  data: any,
  previousRefresh?: string,
  previous?: ClaudeOAuthCredential,
): ClaudeOAuthCredential {
  const expiresIn = typeof data.expires_in === 'number' && data.expires_in > 0
    ? data.expires_in
    : DEFAULT_EXPIRES_IN;
  const refresh = typeof data.refresh_token === 'string' && data.refresh_token
    ? data.refresh_token
    : previousRefresh || '';
  const cred: ClaudeOAuthCredential = {
    type: 'oauth',
    access: data.access_token,
    refresh,
    expires: Date.now() + expiresIn * 1000 - EXPIRY_SKEW_MS,
  };
  // Preserve optional metadata when refreshing.
  if (previous?.subscriptionType) cred.subscriptionType = previous.subscriptionType;
  if (previous?.accountUuid) cred.accountUuid = previous.accountUuid;
  if (previous?.organizationUuid) cred.organizationUuid = previous.organizationUuid;
  if (typeof data.subscription_type === 'string') cred.subscriptionType = data.subscription_type;
  return cred;
}

export async function exchangeAuthorizationCode(params: {
  code: string;
  state: string;
  verifier: string;
  redirectUri: string;
  signal?: AbortSignal;
}): Promise<ClaudeOAuthCredential> {
  const data = await postTokenRequest({
    grant_type: 'authorization_code',
    client_id: Buffer.from(CLAUDE_OAUTH_CLIENT_ID, 'base64').toString('utf-8'),
    code: params.code,
    state: params.state,
    redirect_uri: params.redirectUri,
    code_verifier: params.verifier,
  }, params.signal).catch((err: any) => {
    throw new Error(`Claude OAuth token exchange failed: ${err.message}`);
  });
  return credentialFromTokenResponse(data);
}

/**
 * Refresh an access token. Note: the `scope` parameter is deliberately
 * omitted — Anthropic rejects refresh requests that include it with
 * `invalid_scope` (same bug/fix as pi's anthropic.ts).
 */
export async function refreshClaudeOAuthToken(
  refreshToken: string,
  opts?: { signal?: AbortSignal; previous?: ClaudeOAuthCredential },
): Promise<ClaudeOAuthCredential> {
  const data = await postTokenRequest({
    grant_type: 'refresh_token',
    client_id: Buffer.from(CLAUDE_OAUTH_CLIENT_ID, 'base64').toString('utf-8'),
    refresh_token: refreshToken,
  }, opts?.signal).catch((err: any) => {
    throw new Error(`Claude OAuth token refresh failed: ${err.message}`);
  });
  return credentialFromTokenResponse(data, refreshToken, opts?.previous);
}

// ─── Credential storage ────────────────────────────────────────────────

function normalizeCredential(raw: any): ClaudeOAuthCredential | null {
  if (!raw || typeof raw !== 'object') return null;
  // Own format (+ pi's auth.json shape is { anthropic: { type, access, refresh, expires } }).
  const sources = [raw, raw.anthropic, raw.claudeAiOauth];
  for (const src of sources) {
    if (!src || typeof src !== 'object') continue;
    const access = src.access ?? src.accessToken;
    const refresh = src.refresh ?? src.refreshToken;
    const expiresRaw = src.expires ?? src.expiresAt;
    if (typeof access !== 'string' && typeof refresh !== 'string') continue;
    const expires = typeof expiresRaw === 'number' && Number.isFinite(expiresRaw)
      ? expiresRaw
      : 0;
    return {
      type: 'oauth',
      access: typeof access === 'string' ? access : '',
      refresh: typeof refresh === 'string' ? refresh : '',
      expires,
      ...(typeof src.subscriptionType === 'string' ? { subscriptionType: src.subscriptionType } : {}),
      ...(typeof src.accountUuid === 'string' ? { accountUuid: src.accountUuid } : {}),
      ...(typeof src.organizationUuid === 'string' ? { organizationUuid: src.organizationUuid } : {}),
    };
  }
  return null;
}

export function readClaudeOAuthCredential(): ClaudeOAuthCredential | null {
  try {
    const file = credentialPath();
    if (!fs.existsSync(file)) return null;
    const raw = fs.readFileSync(file, 'utf-8');
    return normalizeCredential(JSON.parse(raw));
  } catch (err: any) {
    logger.warn(`[claude-oauth] Could not read credentials: ${err.message}`);
    return null;
  }
}

export function hasClaudeOAuthCredential(): boolean {
  const cred = readClaudeOAuthCredential();
  return !!(cred && (cred.access || cred.refresh));
}

export function saveClaudeOAuthCredential(cred: ClaudeOAuthCredential): void {
  const file = credentialPath();
  fs.mkdirSync(path.dirname(file), { recursive: true });
  atomicWrite(file, JSON.stringify({
    type: 'oauth',
    access: cred.access,
    refresh: cred.refresh,
    expires: cred.expires,
    ...(cred.subscriptionType ? { subscriptionType: cred.subscriptionType } : {}),
    ...(cred.accountUuid ? { accountUuid: cred.accountUuid } : {}),
    ...(cred.organizationUuid ? { organizationUuid: cred.organizationUuid } : {}),
  }, null, 2) + '\n');
  try {
    fs.chmodSync(file, 0o600);
    chownIfRoot(file);
  } catch { /* best-effort */ }
}

export function clearClaudeOAuthCredential(): boolean {
  const file = credentialPath();
  try {
    if (!fs.existsSync(file)) return false;
    fs.unlinkSync(file);
    return true;
  } catch (err: any) {
    logger.warn(`[claude-oauth] Could not remove credentials: ${err.message}`);
    return false;
  }
}

export function getClaudeOAuthStatus(): ClaudeOAuthStatus {
  const cred = readClaudeOAuthCredential();
  if (!cred || (!cred.access && !cred.refresh)) {
    return { signedIn: false, expired: false, expiresAt: null };
  }
  const expired = !cred.access || cred.expires <= Date.now();
  return {
    signedIn: true,
    expired,
    expiresAt: cred.expires || null,
    ...(cred.subscriptionType ? { subscriptionType: cred.subscriptionType } : {}),
  };
}

// ─── Access token resolution + refresh (deduped) ───────────────────────

let refreshInFlight: Promise<ClaudeOAuthCredential> | null = null;

async function doRefresh(stale: ClaudeOAuthCredential): Promise<ClaudeOAuthCredential> {
  // Re-read the file first: another process may have already refreshed and
  // rotated the token. Using the stale refresh token would fail.
  const onDisk = readClaudeOAuthCredential();
  if (onDisk && onDisk.access && onDisk.expires > Date.now()
    && onDisk.access !== stale.access) {
    return onDisk;
  }
  if (!stale.refresh) {
    throw new Error('Claude OAuth credential has no refresh token — run `antigravity login`');
  }
  let refreshed: ClaudeOAuthCredential;
  try {
    refreshed = await refreshClaudeOAuthToken(stale.refresh, { previous: stale });
  } catch (err) {
    // Another process (e.g. the CLI) may have rotated the refresh token while
    // we were refreshing; prefer the freshly written credential if usable.
    const latest = readClaudeOAuthCredential();
    if (latest && latest.access && latest.expires > Date.now() && latest.access !== stale.access) {
      return latest;
    }
    throw err;
  }
  saveClaudeOAuthCredential(refreshed);
  logger.info('[claude-oauth] Access token refreshed');
  return refreshed;
}

/**
 * Return a usable access token (refreshing and persisting when needed).
 * Returns null when no credential is stored. Throws when refresh fails.
 */
export async function getClaudeOAuthAccessToken(opts?: { forceRefresh?: boolean }): Promise<string | null> {
  const cred = readClaudeOAuthCredential();
  if (!cred || (!cred.access && !cred.refresh)) return null;

  if (!opts?.forceRefresh && cred.access && cred.expires > Date.now()) {
    return cred.access;
  }
  if (!cred.refresh) {
    if (cred.access) return cred.access;
    return null;
  }

  if (!refreshInFlight) {
    refreshInFlight = doRefresh(cred).finally(() => { refreshInFlight = null; });
  }
  const refreshed = await refreshInFlight;
  return refreshed.access;
}

/** Sync snapshot for places that only need to know whether we can try. */
export function hasUsableClaudeOAuthToken(): boolean {
  const cred = readClaudeOAuthCredential();
  return !!(cred && (cred.access || cred.refresh));
}

// ─── Localhost callback server ─────────────────────────────────────────

function escapeHtml(s: string): string {
  return String(s)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function page(title: string, message: string): string {
  return `<!doctype html><html><head><meta charset="utf-8"><title>${escapeHtml(title)}</title>
<style>body{font-family:system-ui,-apple-system,sans-serif;background:#0f0f14;color:#eee;display:grid;place-items:center;height:100vh;margin:0}
.card{background:#1a1a22;border:1px solid #2c2c3a;border-radius:12px;padding:32px 40px;max-width:520px;text-align:center}
h2{margin:0 0 10px;font-size:18px}p{margin:0;color:#a0a0b0;font-size:14px;line-height:1.5;word-break:break-word}</style>
</head><body><div class="card"><h2>${escapeHtml(title)}</h2><p>${escapeHtml(message)}</p></div></body></html>`;
}

interface CallbackServerHandle {
  redirectUri: string;
  close(): void;
}

async function listenServer(server: http.Server, host: string, port: number): Promise<number> {
  return new Promise<number>((resolve, reject) => {
    const onError = (err: NodeJS.ErrnoException) => {
      server.off('listening', onListening);
      reject(err);
    };
    const onListening = () => {
      server.off('error', onError);
      const addr = server.address();
      if (!addr || typeof addr === 'string') {
        reject(new Error('OAuth callback server did not bind to a TCP port'));
        return;
      }
      resolve(addr.port);
    };
    server.once('error', onError);
    server.once('listening', onListening);
    server.listen(port, host);
  });
}

async function startCallbackServer(opts: {
  host: string;
  port: number;
  path: string;
  state: string;
  onCode: (code: string, redirectUri: string) => Promise<void>;
}): Promise<CallbackServerHandle> {
  let claimed = false;
  let redirectUri = '';
  const server = http.createServer((req, res) => {
    void (async () => {
      const url = new URL(req.url || '/', 'http://localhost');
      const send = (status: number, html: string) => {
        res.writeHead(status, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
        res.end(html);
      };
      if (req.method !== 'GET' || url.pathname !== opts.path) {
        send(404, page('Not found', 'Callback route not found.'));
        return;
      }
      if (url.searchParams.get('state') !== opts.state) {
        send(400, page('Sign-in failed', 'State mismatch. Please retry the sign-in from the proxy.'));
        return;
      }
      if (claimed) {
        send(409, page('Already handled', 'This sign-in has already been completed.'));
        return;
      }
      const error = url.searchParams.get('error');
      if (error) {
        const desc = url.searchParams.get('error_description') || error;
        send(400, page('Sign-in failed', `Anthropic authorization failed: ${desc}`));
        return;
      }
      const code = url.searchParams.get('code');
      if (!code) {
        send(400, page('Sign-in failed', 'Missing authorization code.'));
        return;
      }
      claimed = true;
      try {
        await opts.onCode(code, redirectUri);
        send(200, page('Signed in', 'Signed in to Claude. You may close this page and return to the proxy.'));
      } catch (err: any) {
        send(502, page('Sign-in failed', err?.message || String(err)));
      }
    })();
  });

  let port: number;
  try {
    port = await listenServer(server, opts.host, opts.port);
  } catch (err: any) {
    // Preferred port busy (or unavailable) — Anthropic accepts any loopback port.
    if (opts.port !== 0 && (err?.code === 'EADDRINUSE' || err?.code === 'EACCES')) {
      port = await listenServer(server, opts.host, 0);
    } else {
      throw err;
    }
  }
  const hostForUrl = CALLBACK_REDIRECT_HOST;
  redirectUri = `http://${hostForUrl}:${port}${opts.path}`;
  return {
    redirectUri,
    close: () => {
      try { server.close(); } catch { /* ignore */ }
      (server as any).closeAllConnections?.();
    },
  };
}

// ─── Login session orchestration ───────────────────────────────────────

export type ClaudeOAuthLoginMode = 'browser' | 'copy_code';

export interface ClaudeOAuthLoginSession {
  /** Authorization URL to open in a browser. */
  url: string;
  redirectUri: string;
  mode: ClaudeOAuthLoginMode;
  /** Resolves when the browser callback or a pasted code completes the login. */
  wait(): Promise<ClaudeOAuthCredential>;
  /** Complete the login from a pasted code / redirect URL (headless fallback). */
  submitCode(input: string): Promise<ClaudeOAuthCredential>;
  /** Stop the callback server without completing. */
  close(): void;
}

/**
 * Begin a Claude OAuth login. In browser mode a loopback callback server is
 * started; in copy_code mode the user pastes the code Anthropic displays.
 * Either way `submitCode()` can be used to complete manually.
 */
export async function beginClaudeOAuthLogin(opts?: {
  mode?: ClaudeOAuthLoginMode;
  callbackPort?: number;
  timeoutMs?: number;
  signal?: AbortSignal;
}): Promise<ClaudeOAuthLoginSession> {
  const mode: ClaudeOAuthLoginMode = opts?.mode ?? 'browser';
  const { verifier, challenge } = generatePKCE();

  let resolveWait!: (cred: ClaudeOAuthCredential) => void;
  let rejectWait!: (err: Error) => void;
  const waitPromise = new Promise<ClaudeOAuthCredential>((resolve, reject) => {
    resolveWait = resolve;
    rejectWait = reject;
  });
  // A session that is never awaited must not crash the process.
  waitPromise.catch(() => {});

  let settled = false;
  let server: CallbackServerHandle | undefined;
  let timer: NodeJS.Timeout | undefined;
  let claimed = false;

  const settle = (fn: () => void) => {
    if (settled) return;
    settled = true;
    if (timer) clearTimeout(timer);
    fn();
  };

  const closeServerSoon = () => {
    // Let the browser receive the success/error page before closing sockets.
    setTimeout(() => { try { server?.close(); } catch { /* ignore */ } }, 250).unref?.();
  };

  const finishWithError = (err: Error) => {
    settle(() => rejectWait(err));
    closeServerSoon();
  };

  const completeWith = async (
    code: string,
    state: string,
    redirectUri: string,
  ): Promise<ClaudeOAuthCredential> => {
    if (settled) throw new Error('Sign-in already completed');
    if (claimed) throw new Error('Sign-in already in progress');
    if (state !== verifier) throw new Error('OAuth state mismatch');
    if (!code) throw new Error('Missing authorization code');
    claimed = true;
    let cred: ClaudeOAuthCredential;
    try {
      cred = await exchangeAuthorizationCode({
        code,
        state,
        verifier,
        redirectUri,
        signal: opts?.signal,
      });
    } catch (err: any) {
      const failure = err instanceof Error ? err : new Error(String(err));
      finishWithError(failure);
      throw failure;
    }
    saveClaudeOAuthCredential(cred);
    settle(() => resolveWait(cred));
    closeServerSoon();
    return cred;
  };

  const redirectUri = mode === 'copy_code'
    ? CLAUDE_OAUTH_COPY_CODE_REDIRECT_URI
    : `http://${CALLBACK_REDIRECT_HOST}:${opts?.callbackPort ?? CLAUDE_OAUTH_CALLBACK_PORT}${CLAUDE_OAUTH_CALLBACK_PATH}`;

  const session: ClaudeOAuthLoginSession = {
    url: buildClaudeAuthorizeUrl({ challenge, state: verifier, redirectUri }),
    redirectUri,
    mode,
    wait: () => waitPromise,
    async submitCode(input: string) {
      const parsed = parseAuthorizationInput(input);
      if (parsed.state && parsed.state !== verifier) {
        throw new Error('OAuth state mismatch');
      }
      if (!parsed.code) throw new Error('Missing authorization code');
      const targetRedirect = mode === 'copy_code' ? CLAUDE_OAUTH_COPY_CODE_REDIRECT_URI : (server?.redirectUri || redirectUri);
      return completeWith(parsed.code, parsed.state || verifier, targetRedirect);
    },
    close: () => {
      try { server?.close(); } catch { /* ignore */ }
      settle(() => rejectWait(new Error('Login cancelled')));
    },
  };

  if (mode === 'browser') {
    try {
      server = await startCallbackServer({
        host: getCallbackHost(),
        port: opts?.callbackPort ?? CLAUDE_OAUTH_CALLBACK_PORT,
        path: CLAUDE_OAUTH_CALLBACK_PATH,
        state: verifier,
        onCode: async (code, cbRedirectUri) => {
          await completeWith(code, verifier, cbRedirectUri);
        },
      });
      session.redirectUri = server.redirectUri;
      session.url = buildClaudeAuthorizeUrl({ challenge, state: verifier, redirectUri: server.redirectUri });
    } catch (err: any) {
      finishWithError(err instanceof Error ? err : new Error(String(err)));
      throw err;
    }
  }

  const timeoutMs = opts?.timeoutMs ?? 10 * 60 * 1000;
  timer = setTimeout(() => {
    if (!claimed) finishWithError(new Error('Claude sign-in timed out'));
  }, timeoutMs);
  timer.unref?.();

  if (opts?.signal) {
    const onAbort = () => finishWithError(new Error('Login cancelled'));
    if (opts.signal.aborted) onAbort();
    else opts.signal.addEventListener('abort', onAbort, { once: true });
  }

  return session;
}

// ─── Claude Code version / request constants ──────────────────────────

/** Client version sent as `user-agent: claude-cli/<version>` with OAuth. */
export const CLAUDE_CODE_VERSION = '2.1.322';

export const CLAUDE_CODE_IDENTITY = "You are Claude Code, Anthropic's official CLI for Claude.";

export const CLAUDE_OAUTH_BETA_CLAUDE_CODE = 'claude-code-20250219';
export const CLAUDE_OAUTH_BETA_OAUTH = 'oauth-2025-04-20';
export const CLAUDE_OAUTH_BETA_INTERLEAVED = 'interleaved-thinking-2025-05-14';
export const CLAUDE_OAUTH_BETA_MID_CONVO_CONFIG = 'mid-conversation-output-config-2026-07-01';
export const CLAUDE_OAUTH_BETA_THINKING_BINDING = 'thinking-binding-controls-2026-08-01';
