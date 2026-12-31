/**
 * Tests for native Claude Code OAuth login + ClaudeOAuthAdapter.
 *
 * Covers: PKCE, authorize URL, input parsing, credential store, token
 * exchange/refresh (no `scope` on refresh), deduped refresh, loopback callback
 * server, headless copy-code flow, OAuth request headers/system prompt,
 * adaptive thinking + effort parsing, signed thinking-block replay, and
 * 401 → refresh → retry.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';

import {
  CLAUDE_OAUTH_CLIENT_ID,
  CLAUDE_OAUTH_COPY_CODE_REDIRECT_URI,
  CLAUDE_OAUTH_SCOPES,
  beginClaudeOAuthLogin,
  buildClaudeAuthorizeUrl,
  clearClaudeOAuthCredential,
  exchangeAuthorizationCode,
  generatePKCE,
  getClaudeOAuthAccessToken,
  getClaudeOAuthStatus,
  hasClaudeOAuthCredential,
  parseAuthorizationInput,
  readClaudeOAuthCredential,
  refreshClaudeOAuthToken,
  saveClaudeOAuthCredential,
} from '../src/claude-oauth.js';
import {
  ClaudeOAuthAdapter,
  buildClaudeOAuthHeaders,
  getClaudeOAuthBetas,
  getMaxOutputTokens,
  isAdaptiveThinkingModel,
  normalizeClaudeModel,
} from '../src/adapters/claude-oauth.js';
import { AnthropicAdapter } from '../src/adapters/anthropic.js';
import { clearThinkingStore, getThinkingResponses, saveThinkingResponse } from '../src/thinking-store.js';
import { providerRegistry } from '../src/provider-registry.js';
import { registerBuiltinPlugins } from '../src/plugins/builtin-plugins.js';
import { createAdapter } from '../src/adapter.js';
import { buildProviders } from '../src/config.js';
import type { OpenAIMessage } from '../src/mapper.js';

// ─── Helpers ───────────────────────────────────────────────────────────

const CLIENT_ID = Buffer.from(CLAUDE_OAUTH_CLIENT_ID, 'base64').toString('utf-8');

function tmpCredPath(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ag-claude-oauth-'));
  return path.join(dir, 'claude-oauth.json');
}

function withCredPath<T>(file: string | undefined, fn: () => Promise<T> | T): Promise<T> {
  return Promise.resolve().then(async () => {
    const prev = process.env.CLAUDE_OAUTH_CREDENTIALS_PATH;
    if (file === undefined) delete process.env.CLAUDE_OAUTH_CREDENTIALS_PATH;
    else process.env.CLAUDE_OAUTH_CREDENTIALS_PATH = file;
    try {
      return await fn();
    } finally {
      if (prev === undefined) delete process.env.CLAUDE_OAUTH_CREDENTIALS_PATH;
      else process.env.CLAUDE_OAUTH_CREDENTIALS_PATH = prev;
    }
  });
}

async function startServer(handler: http.RequestListener): Promise<{ url: string; port: number; close: () => Promise<void>; }> {
  const server = http.createServer(handler);
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => resolve());
  });
  const addr = server.address() as any;
  return {
    url: `http://127.0.0.1:${addr.port}`,
    port: addr.port,
    close: () => new Promise<void>((resolve) => {
      try { server.close(() => resolve()); } catch { resolve(); }
      (server as any).closeAllConnections?.();
    }),
  };
}

function readBody(req: http.IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    let body = '';
    req.on('data', c => { body += c; });
    req.on('end', () => resolve(body));
    req.on('error', reject);
  });
}

function sse(events: any[]): string {
  return events.map(e => `event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`).join('');
}

function sseRes(res: http.ServerResponse, events: any[]): void {
  res.writeHead(200, { 'content-type': 'text/event-stream' });
  res.end(sse(events));
}

const THINKING_SSE = [
  { type: 'message_start', message: { id: 'msg_1', model: 'claude-opus-5-5', usage: { input_tokens: 10, output_tokens: 0 } } },
  { type: 'content_block_start', index: 0, content_block: { type: 'thinking', thinking: '', signature: '' } },
  { type: 'content_block_delta', index: 0, delta: { type: 'thinking_delta', thinking: 'I should check the directory.' } },
  { type: 'content_block_delta', index: 0, delta: { type: 'signature_delta', signature: 'sig-abc-123' } },
  { type: 'content_block_stop', index: 0 },
  { type: 'content_block_start', index: 1, content_block: { type: 'text', text: '' } },
  { type: 'content_block_delta', index: 1, delta: { type: 'text_delta', text: 'Checking now.' } },
  { type: 'content_block_stop', index: 1 },
  { type: 'content_block_start', index: 2, content_block: { type: 'tool_use', id: 'toolu_1', name: 'run_command', input: {} } },
  { type: 'content_block_delta', index: 2, delta: { type: 'input_json_delta', partial_json: '{"CommandLine":' } },
  { type: 'content_block_delta', index: 2, delta: { type: 'input_json_delta', partial_json: '"ls -la"}' } },
  { type: 'content_block_stop', index: 2 },
  { type: 'message_delta', delta: { stop_reason: 'tool_use' }, usage: { output_tokens: 12 } },
  { type: 'message_stop' },
];

async function collect<T>(gen: AsyncGenerator<T>): Promise<T[]> {
  const out: T[] = [];
  for await (const x of gen) out.push(x);
  return out;
}

// ─── PKCE / URL / parsing ──────────────────────────────────────────────

test('CO1: PKCE verifier/challenge are base64url and challenge is SHA-256 of verifier', () => {
  const { verifier, challenge } = generatePKCE();
  assert.match(verifier, /^[A-Za-z0-9_-]{40,}$/);
  assert.match(challenge, /^[A-Za-z0-9_-]{40,}$/);
  const expected = crypto.createHash('sha256').update(verifier).digest('base64url');
  assert.equal(challenge, expected);
  const second = generatePKCE();
  assert.notEqual(second.verifier, verifier, 'verifier should be random');
});

test('CO1: buildClaudeAuthorizeUrl matches Claude Code OAuth params', () => {
  const url = new URL(buildClaudeAuthorizeUrl({
    challenge: 'chal',
    state: 'state123',
    redirectUri: 'http://localhost:53692/callback',
  }));
  assert.equal(url.origin + url.pathname, 'https://claude.ai/oauth/authorize');
  assert.equal(url.searchParams.get('client_id'), CLIENT_ID);
  assert.equal(url.searchParams.get('client_id'), '9d1c250a-e61b-44d9-88ed-5944d1962f5e');
  assert.equal(url.searchParams.get('response_type'), 'code');
  assert.equal(url.searchParams.get('code'), 'true');
  assert.equal(url.searchParams.get('code_challenge'), 'chal');
  assert.equal(url.searchParams.get('code_challenge_method'), 'S256');
  assert.equal(url.searchParams.get('state'), 'state123');
  assert.equal(url.searchParams.get('redirect_uri'), 'http://localhost:53692/callback');
  assert.equal(url.searchParams.get('scope'), CLAUDE_OAUTH_SCOPES);
});

test('CO1: parseAuthorizationInput handles URL, code#state, querystring, and raw code', () => {
  assert.deepEqual(
    parseAuthorizationInput('http://localhost:53692/callback?code=abc&state=xyz'),
    { code: 'abc', state: 'xyz' },
  );
  assert.deepEqual(parseAuthorizationInput('abc#xyz'), { code: 'abc', state: 'xyz' });
  assert.deepEqual(parseAuthorizationInput('code=abc&state=xyz'), { code: 'abc', state: 'xyz' });
  assert.deepEqual(parseAuthorizationInput('  rawcode  '), { code: 'rawcode' });
  assert.deepEqual(parseAuthorizationInput(''), {});
});

// ─── Credential store ──────────────────────────────────────────────────

test('CO2: credential store round-trip, status, clear', async () => {
  const file = tmpCredPath();
  await withCredPath(file, async () => {
    clearClaudeOAuthCredential();
    assert.equal(hasClaudeOAuthCredential(), false);
    assert.deepEqual(getClaudeOAuthStatus(), { signedIn: false, expired: false, expiresAt: null });

    const expires = Date.now() + 60 * 60 * 1000;
    saveClaudeOAuthCredential({ type: 'oauth', access: 'sk-ant-oat-1', refresh: 'sk-ant-ort-1', expires });
    const cred = readClaudeOAuthCredential();
    assert.ok(cred);
    assert.equal(cred!.access, 'sk-ant-oat-1');
    assert.equal(cred!.refresh, 'sk-ant-ort-1');
    assert.equal(cred!.expires, expires);
    assert.equal(hasClaudeOAuthCredential(), true);
    const status = getClaudeOAuthStatus();
    assert.equal(status.signedIn, true);
    assert.equal(status.expired, false);
    if (process.platform !== 'win32') {
      assert.equal(fs.statSync(file).mode & 0o777, 0o600, 'credential file should be 0600');
    }
    assert.equal(clearClaudeOAuthCredential(), true);
    assert.equal(hasClaudeOAuthCredential(), false);
  });
});

test('CO2: credential reader accepts Claude Code and pi credential shapes', async () => {
  const file = tmpCredPath();
  await withCredPath(file, () => {
    fs.writeFileSync(file, JSON.stringify({
      claudeAiOauth: {
        accessToken: 'sk-ant-oat-cc',
        refreshToken: 'sk-ant-ort-cc',
        expiresAt: Date.now() + 10000,
        subscriptionType: 'max',
      },
    }));
    const cred = readClaudeOAuthCredential();
    assert.equal(cred?.access, 'sk-ant-oat-cc');
    assert.equal(cred?.refresh, 'sk-ant-ort-cc');
    assert.equal(cred?.subscriptionType, 'max');

    fs.writeFileSync(file, JSON.stringify({
      anthropic: { type: 'oauth', access: 'sk-ant-oat-pi', refresh: 'sk-ant-ort-pi', expires: Date.now() + 10000 },
    }));
    const cred2 = readClaudeOAuthCredential();
    assert.equal(cred2?.access, 'sk-ant-oat-pi');
    assert.equal(cred2?.refresh, 'sk-ant-ort-pi');
  });
});

// ─── Token exchange + refresh ──────────────────────────────────────────

test('CO3: authorization-code exchange sends PKCE verifier and parses tokens', async () => {
  let captured: any = null;
  const srv = await startServer(async (req, res) => {
    if (req.url === '/oauth/token') {
      captured = JSON.parse(await readBody(req));
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ access_token: 'sk-ant-oat-acc', refresh_token: 'sk-ant-ort-ref', expires_in: 3600 }));
      return;
    }
    res.writeHead(404); res.end();
  });
  const prev = process.env.CLAUDE_OAUTH_TOKEN_URL;
  process.env.CLAUDE_OAUTH_TOKEN_URL = `${srv.url}/oauth/token`;
  try {
    const cred = await exchangeAuthorizationCode({
      code: 'the-code',
      state: 'the-state',
      verifier: 'the-verifier',
      redirectUri: 'http://localhost:53692/callback',
    });
    assert.equal(captured.grant_type, 'authorization_code');
    assert.equal(captured.client_id, CLIENT_ID);
    assert.equal(captured.code, 'the-code');
    assert.equal(captured.state, 'the-state');
    assert.equal(captured.code_verifier, 'the-verifier');
    assert.equal(captured.redirect_uri, 'http://localhost:53692/callback');
    assert.equal(cred.access, 'sk-ant-oat-acc');
    assert.equal(cred.refresh, 'sk-ant-ort-ref');
    const skew = cred.expires - Date.now();
    assert.ok(skew > 3600_000 - 5 * 60_000 - 5000 && skew <= 3600_000 - 5 * 60_000 + 1000,
      `expires should be ~55 minutes ahead, got ${skew}ms`);
  } finally {
    if (prev === undefined) delete process.env.CLAUDE_OAUTH_TOKEN_URL;
    else process.env.CLAUDE_OAUTH_TOKEN_URL = prev;
    await srv.close();
  }
});

test('CO3: refresh request omits scope (invalid_scope fix from pi)', async () => {
  let captured: any = null;
  const srv = await startServer(async (req, res) => {
    if (req.url === '/oauth/token') {
      captured = JSON.parse(await readBody(req));
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ access_token: 'sk-ant-oat-new', refresh_token: 'sk-ant-ort-new', expires_in: 7200 }));
      return;
    }
    res.writeHead(404); res.end();
  });
  const prev = process.env.CLAUDE_OAUTH_TOKEN_URL;
  process.env.CLAUDE_OAUTH_TOKEN_URL = `${srv.url}/oauth/token`;
  try {
    const cred = await refreshClaudeOAuthToken('sk-ant-ort-old');
    assert.equal(captured.grant_type, 'refresh_token');
    assert.equal(captured.client_id, CLIENT_ID);
    assert.equal(captured.refresh_token, 'sk-ant-ort-old');
    assert.equal('scope' in captured, false, 'refresh body must not include scope');
    assert.equal(cred.access, 'sk-ant-oat-new');
    assert.equal(cred.refresh, 'sk-ant-ort-new');
  } finally {
    if (prev === undefined) delete process.env.CLAUDE_OAUTH_TOKEN_URL;
    else process.env.CLAUDE_OAUTH_TOKEN_URL = prev;
    await srv.close();
  }
});

test('CO4: getClaudeOAuthAccessToken returns cached token, refreshes expired, persists, and dedupes', async () => {
  const file = tmpCredPath();
  let refreshCalls = 0;
  const srv = await startServer(async (req, res) => {
    if (req.url === '/oauth/token') {
      refreshCalls++;
      await readBody(req);
      // Small delay so concurrent callers overlap and exercise dedupe.
      await new Promise(r => setTimeout(r, 40));
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ access_token: `sk-ant-oat-refreshed-${refreshCalls}`, refresh_token: 'sk-ant-ort-r2', expires_in: 3600 }));
      return;
    }
    res.writeHead(404); res.end();
  });
  const prev = process.env.CLAUDE_OAUTH_TOKEN_URL;
  process.env.CLAUDE_OAUTH_TOKEN_URL = `${srv.url}/oauth/token`;
  try {
    await withCredPath(file, async () => {
      // Valid token: no network call
      saveClaudeOAuthCredential({ type: 'oauth', access: 'sk-ant-oat-valid', refresh: 'sk-ant-ort-1', expires: Date.now() + 60_000 });
      assert.equal(await getClaudeOAuthAccessToken(), 'sk-ant-oat-valid');
      assert.equal(refreshCalls, 0);

      // Expired token: one refresh shared by concurrent callers
      saveClaudeOAuthCredential({ type: 'oauth', access: 'sk-ant-oat-expired', refresh: 'sk-ant-ort-1', expires: Date.now() - 1000 });
      const [a, b, c] = await Promise.all([
        getClaudeOAuthAccessToken(),
        getClaudeOAuthAccessToken(),
        getClaudeOAuthAccessToken(),
      ]);
      assert.equal(refreshCalls, 1, 'concurrent callers should share a single refresh');
      assert.equal(a, 'sk-ant-oat-refreshed-1');
      assert.equal(b, a);
      assert.equal(c, a);
      const stored = readClaudeOAuthCredential();
      assert.equal(stored?.access, 'sk-ant-oat-refreshed-1');
      assert.equal(stored?.refresh, 'sk-ant-ort-r2');
      assert.ok(stored!.expires > Date.now());

      // forceRefresh ignores a cached future token
      await getClaudeOAuthAccessToken({ forceRefresh: true });
      assert.equal(refreshCalls, 2);
    });
  } finally {
    if (prev === undefined) delete process.env.CLAUDE_OAUTH_TOKEN_URL;
    else process.env.CLAUDE_OAUTH_TOKEN_URL = prev;
    await srv.close();
  }
});

test('CO4: missing credential returns null and refresh failure is actionable', async () => {
  const file = tmpCredPath();
  await withCredPath(file, async () => {
    assert.equal(await getClaudeOAuthAccessToken(), null);
    saveClaudeOAuthCredential({ type: 'oauth', access: 'old', refresh: 'bad-refresh', expires: Date.now() - 10_000 });
    const prev = process.env.CLAUDE_OAUTH_TOKEN_URL;
    const srv = await startServer(async (_req, res) => {
      res.writeHead(400, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: 'invalid_grant' }));
    });
    process.env.CLAUDE_OAUTH_TOKEN_URL = `${srv.url}/oauth/token`;
    try {
      await assert.rejects(() => getClaudeOAuthAccessToken(), /token refresh failed/i);
    } finally {
      if (prev === undefined) delete process.env.CLAUDE_OAUTH_TOKEN_URL;
      else process.env.CLAUDE_OAUTH_TOKEN_URL = prev;
      await srv.close();
    }
  });
});

// ─── Login session (loopback callback + copy code) ─────────────────────

test('CO5: browser login validates state, completes via callback, and saves credential', async () => {
  const file = tmpCredPath();
  let tokenCalls = 0;
  const srv = await startServer(async (req, res) => {
    if (req.url === '/oauth/token') {
      tokenCalls++;
      const body = JSON.parse(await readBody(req));
      assert.equal(body.grant_type, 'authorization_code');
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ access_token: 'sk-ant-oat-login', refresh_token: 'sk-ant-ort-login', expires_in: 3600 }));
      return;
    }
    res.writeHead(404); res.end();
  });
  const prev = process.env.CLAUDE_OAUTH_TOKEN_URL;
  process.env.CLAUDE_OAUTH_TOKEN_URL = `${srv.url}/oauth/token`;
  try {
    await withCredPath(file, async () => {
      const session = await beginClaudeOAuthLogin({ mode: 'browser', callbackPort: 0, timeoutMs: 5000 });
      const authUrl = new URL(session.url);
      const state = authUrl.searchParams.get('state')!;
      const redirect = new URL(authUrl.searchParams.get('redirect_uri')!);
      assert.equal(redirect.hostname, 'localhost');

      // Wrong state must be rejected and not complete the login.
      const callbackBase = `http://127.0.0.1:${redirect.port}${redirect.pathname}`;
      const bad = await fetch(`${callbackBase}?code=abc&state=wrong`);
      assert.equal(bad.status, 400);
      assert.equal(hasClaudeOAuthCredential(), false);

      // Correct state completes the flow.
      const good = await fetch(`${callbackBase}?code=the-code&state=${encodeURIComponent(state)}`);
      assert.equal(good.status, 200);
      assert.match(await good.text(), /Signed in/);
      const cred = await session.wait();
      assert.equal(cred.access, 'sk-ant-oat-login');
      const stored = readClaudeOAuthCredential();
      assert.equal(stored?.access, 'sk-ant-oat-login');
      assert.equal(tokenCalls, 1);
      session.close();
    });
  } finally {
    if (prev === undefined) delete process.env.CLAUDE_OAUTH_TOKEN_URL;
    else process.env.CLAUDE_OAUTH_TOKEN_URL = prev;
    await srv.close();
  }
});

test('CO5: copy-code login submits code#state with the copy-code redirect URI', async () => {
  const file = tmpCredPath();
  let captured: any = null;
  const srv = await startServer(async (req, res) => {
    if (req.url === '/oauth/token') {
      captured = JSON.parse(await readBody(req));
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ access_token: 'sk-ant-oat-copy', refresh_token: 'sk-ant-ort-copy', expires_in: 3600 }));
      return;
    }
    res.writeHead(404); res.end();
  });
  const prev = process.env.CLAUDE_OAUTH_TOKEN_URL;
  process.env.CLAUDE_OAUTH_TOKEN_URL = `${srv.url}/oauth/token`;
  try {
    await withCredPath(file, async () => {
      const session = await beginClaudeOAuthLogin({ mode: 'copy_code', timeoutMs: 5000 });
      const authUrl = new URL(session.url);
      assert.equal(authUrl.searchParams.get('redirect_uri'), CLAUDE_OAUTH_COPY_CODE_REDIRECT_URI);
      const state = authUrl.searchParams.get('state')!;

      await assert.rejects(() => session.submitCode(`code123#wrongstate`), /state mismatch/i);
      const cred = await session.submitCode(`code123#${state}`);
      assert.equal(cred.access, 'sk-ant-oat-copy');
      assert.equal(captured.code, 'code123');
      assert.equal(captured.state, state);
      assert.equal(captured.redirect_uri, CLAUDE_OAUTH_COPY_CODE_REDIRECT_URI);
      assert.equal(captured.code_verifier.length > 20, true);
      assert.equal(session.redirectUri, CLAUDE_OAUTH_COPY_CODE_REDIRECT_URI);
      session.close();
    });
  } finally {
    if (prev === undefined) delete process.env.CLAUDE_OAUTH_TOKEN_URL;
    else process.env.CLAUDE_OAUTH_TOKEN_URL = prev;
    await srv.close();
  }
});

// ─── Request shaping ───────────────────────────────────────────────────

test('CO6: normalizeClaudeModel extracts effort suffixes and normalizes ids', () => {
  assert.deepEqual(normalizeClaudeModel('claude-opus-5-5', 'claude-opus-5-5-high'), { apiModel: 'claude-opus-5-5', effort: 'high' });
  assert.deepEqual(normalizeClaudeModel('claude-opus-5-5-max'), { apiModel: 'claude-opus-5-5', effort: 'max' });
  assert.deepEqual(normalizeClaudeModel('claude-opus-4-6-thinking', 'claude-opus-4-6-thinking'), { apiModel: 'claude-opus-4-6' });
  assert.deepEqual(normalizeClaudeModel('claude-sonnet-4-6', 'claude-sonnet-4-6-low'), { apiModel: 'claude-sonnet-4-6', effort: 'low' });
  assert.deepEqual(normalizeClaudeModel('claude-sonnet-5.5', 'claude-sonnet-5.5-medium'), { apiModel: 'claude-sonnet-5-5', effort: 'medium' });
  assert.equal(isAdaptiveThinkingModel('claude-opus-5-5'), true);
  assert.equal(isAdaptiveThinkingModel('claude-opus-4-6'), true);
  assert.equal(isAdaptiveThinkingModel('claude-sonnet-4-5'), false);
});

test('CO6: OAuth headers use Bearer auth, Claude Code betas, and CLI identity', () => {
  const headers = buildClaudeOAuthHeaders('sk-ant-oat-test', 'claude-opus-5-5', { type: 'adaptive' });
  assert.equal(headers['Authorization'], 'Bearer sk-ant-oat-test');
  assert.equal(headers['x-api-key'], undefined);
  assert.match(headers['user-agent'], /^claude-cli\//);
  assert.equal(headers['x-app'], 'cli');
  assert.equal(headers['anthropic-version'], '2023-06-01');
  const betas = headers['anthropic-beta'].split(',');
  assert.ok(betas.includes('claude-code-20250219'));
  assert.ok(betas.includes('oauth-2025-04-20'));
  assert.ok(betas.includes('mid-conversation-output-config-2026-07-01'));
  assert.ok(betas.includes('thinking-binding-controls-2026-08-01'));

  // Legacy model with budget thinking gets the interleaved beta, not the adaptive-only ones.
  const legacyBetas = getClaudeOAuthBetas('claude-sonnet-4-5', { type: 'enabled' });
  assert.ok(legacyBetas.includes('interleaved-thinking-2025-05-14'));
  assert.ok(!legacyBetas.includes('mid-conversation-output-config-2026-07-01'));
});

test('CO6: buildRequest sends Claude Code identity, adaptive thinking effort, and keeps native tool names', async () => {
  const adapter = new ClaudeOAuthAdapter('https://api.anthropic.com/v1');
  const messages: OpenAIMessage[] = [
    { role: 'system', content: 'You are operating via the Antigravity Proxy.' },
    { role: 'user', content: 'list files' },
  ];
  const tools = {
    run_command: { description: 'Run a command', parameters: { type: 'object', properties: { CommandLine: { type: 'string' } } } },
    view_file: { description: 'Read a file', parameters: { type: 'object', properties: { AbsolutePath: { type: 'string' } } } },
  };
  const body = (adapter as any).buildRequest('claude-opus-5-5', messages, tools, {
    requestedModel: 'claude-opus-5-5-high',
    maxTokens: 4096,
    temperature: 0.7,
    topP: 0.9,
  }) as any;

  assert.equal(body.model, 'claude-opus-5-5');
  assert.equal(body.stream, true);
  assert.ok(Array.isArray(body.system));
  assert.equal(body.system[0].text, "You are Claude Code, Anthropic's official CLI for Claude.");
  assert.equal(body.system[1].text, 'You are operating via the Antigravity Proxy.');
  assert.deepEqual(body.thinking, { type: 'adaptive', display: 'summarized' });
  assert.deepEqual(body.output_config, { effort: 'high' });
  assert.equal(body.temperature, undefined, 'temperature must be omitted with thinking');
  assert.equal(body.top_p, undefined);
  assert.equal(body.max_tokens, 4096);
  assert.equal(body.messages[0].role, 'user');
  // Antigravity native tools are passed through unchanged.
  assert.deepEqual(body.tools.map((t: any) => t.name), ['run_command', 'view_file']);
  assert.equal(body.tools[0].input_schema.type, 'object');
});

test('CO6: buildRequest clamps max_tokens to the model output limit (Antigravity sends 262144)', () => {
  const adapter = new ClaudeOAuthAdapter('https://api.anthropic.com/v1');
  assert.equal(getMaxOutputTokens('claude-opus-5-6'), 128000);
  assert.equal(getMaxOutputTokens('claude-opus-5-5'), 128000);
  assert.equal(getMaxOutputTokens('claude-sonnet-4-6'), 128000);
  assert.equal(getMaxOutputTokens('claude-opus-4-5'), 64000);

  const body = (adapter as any).buildRequest('claude-opus-5-6', [{ role: 'user', content: 'hi' }], undefined, {
    requestedModel: 'gemini-4-hydrogen-high',
    maxTokens: 262144,
  }) as any;
  assert.equal(body.max_tokens, 128000);
  assert.equal(body.thinking.type, 'adaptive');

  const legacy = (adapter as any).buildRequest('claude-sonnet-4-5', [{ role: 'user', content: 'hi' }], undefined, {
    requestedModel: 'claude-sonnet-4-5-thinking',
    maxTokens: 262144,
  }) as any;
  assert.equal(legacy.max_tokens, 64000);
  assert.ok(legacy.thinking.budget_tokens < legacy.max_tokens);
});

test('CO6: adaptive model without effort omits thinking and temperature; legacy model uses budget thinking', async () => {
  const adapter = new ClaudeOAuthAdapter('https://api.anthropic.com/v1');
  const plain = (adapter as any).buildRequest('claude-opus-5-5', [{ role: 'user', content: 'hi' }], undefined, {
    temperature: 0.5,
  }) as any;
  assert.equal(plain.thinking, undefined);
  assert.equal(plain.temperature, undefined, 'Opus 5.5 does not accept temperature');

  const legacy = (adapter as any).buildRequest('claude-sonnet-4-5', [{ role: 'user', content: 'hi' }], undefined, {
    requestedModel: 'claude-sonnet-4-5-high',
    maxTokens: 4096,
    temperature: 0.5,
  }) as any;
  assert.equal(legacy.thinking.type, 'enabled');
  assert.ok(legacy.thinking.budget_tokens >= 1024 && legacy.thinking.budget_tokens < legacy.max_tokens);
  assert.equal(legacy.temperature, undefined);
});

test('CO6: thinking blocks are replayed with signatures only when all tool-use turns have them', async () => {
  clearThinkingStore();
  const adapter = new ClaudeOAuthAdapter('https://api.anthropic.com/v1');
  const sessionId = 'session-replay-test';
  saveThinkingResponse(sessionId, [{ type: 'thinking', thinking: 'I should check.', signature: 'sig-abc' }], 'I should check.');

  const messages: OpenAIMessage[] = [
    { role: 'system', content: 'sys' },
    { role: 'user', content: 'do it' },
    {
      role: 'assistant',
      content: null,
      reasoning_content: 'I should check.',
      tool_calls: [{ id: 'call_1', type: 'function', function: { name: 'run_command', arguments: '{"CommandLine":"ls"}' } }],
    },
    { role: 'tool', tool_call_id: 'call_1', content: '{"output":"ok"}' },
    { role: 'tool', tool_call_id: 'call_2', content: '{"output":"ok2"}' },
  ];
  const body = (adapter as any).buildRequest('claude-opus-5-5', messages, undefined, {
    requestedModel: 'claude-opus-5-5-high',
    providerOptions: { sessionId },
  }) as any;

  assert.equal(body.thinking.type, 'adaptive');
  const assistant = body.messages[1];
  assert.equal(assistant.role, 'assistant');
  assert.equal(assistant.content[0].type, 'thinking');
  assert.equal(assistant.content[0].thinking, 'I should check.');
  assert.equal(assistant.content[0].signature, 'sig-abc');
  assert.equal(assistant.content[1].type, 'tool_use');
  assert.equal(assistant.content[1].name, 'run_command');
  // Consecutive tool results are merged into a single user message.
  const toolResults = body.messages[2];
  assert.equal(toolResults.role, 'user');
  assert.equal(toolResults.content.length, 2);
  assert.equal(toolResults.content[0].type, 'tool_result');
  assert.equal(toolResults.content[1].type, 'tool_result');

  // Unknown session: thinking must be dropped to avoid a 400 on replay.
  const noReplay = (adapter as any).buildRequest('claude-opus-5-5', messages, undefined, {
    requestedModel: 'claude-opus-5-5-high',
    providerOptions: { sessionId: 'other-session' },
  }) as any;
  assert.equal(noReplay.thinking, undefined);
  assert.equal(noReplay.messages[1].content[0].type, 'tool_use', 'no unsigned thinking block');

  // Positional fallback: when the engine's reasoning text was evicted (no
  // reasoning_content) but stored responses line up with assistant messages,
  // replay the signed blocks anyway.
  const evicted: OpenAIMessage[] = [
    { role: 'system', content: 'sys' },
    { role: 'user', content: 'do it' },
    {
      role: 'assistant',
      content: null,
      reasoning_content: ' ',
      tool_calls: [{ id: 'call_1', type: 'function', function: { name: 'run_command', arguments: '{"CommandLine":"ls"}' } }],
    },
    { role: 'tool', tool_call_id: 'call_1', content: '{"output":"ok"}' },
  ];
  const bodyEvicted = (adapter as any).buildRequest('claude-opus-5-5', evicted, undefined, {
    requestedModel: 'claude-opus-5-5-high',
    providerOptions: { sessionId },
  }) as any;
  assert.equal(bodyEvicted.thinking?.type, 'adaptive');
  assert.equal(bodyEvicted.messages[1].content[0].type, 'thinking');
  assert.equal(bodyEvicted.messages[1].content[0].signature, 'sig-abc');
});

// ─── Streaming + end-to-end adapter ────────────────────────────────────

test('CO7: AnthropicAdapter parses thinking_delta, signature_delta, text_delta, and tool JSON deltas', async () => {
  const srv = await startServer(async (_req, res) => {
    sseRes(res, THINKING_SSE);
  });
  try {
    const adapter = new AnthropicAdapter(`${srv.url}/v1`, 'k');
    const blocks: any[] = [];
    const chunks = await collect(adapter.stream(
      'claude-opus-5-5',
      [{ role: 'user', content: 'hi' }],
      undefined,
      { onThinkingBlock: (b: any) => blocks.push(b) },
      undefined,
      undefined,
    ));
    const thoughts = chunks.filter(c => c.type === 'thought').map(c => c.content).join('');
    assert.equal(thoughts, 'I should check the directory.');
    const text = chunks.filter(c => c.type === 'text').map(c => c.content).join('');
    assert.equal(text, 'Checking now.');
    const toolCalls = chunks.filter(c => c.type === 'tool-call');
    assert.equal(toolCalls.length, 1);
    assert.equal(toolCalls[0].name, 'run_command');
    assert.deepEqual(toolCalls[0].args, { CommandLine: 'ls -la' });
    assert.equal(blocks.length, 1);
    assert.equal(blocks[0].type, 'thinking');
    assert.equal(blocks[0].thinking, 'I should check the directory.');
    assert.equal(blocks[0].signature, 'sig-abc-123');
  } finally {
    await srv.close();
  }
});

test('CO7: AnthropicAdapter surfaces SSE error events', async () => {
  const srv = await startServer(async (_req, res) => {
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.end(sse([{ type: 'error', error: { type: 'overloaded_error', message: 'Overloaded' } }]));
  });
  try {
    const adapter = new AnthropicAdapter(`${srv.url}/v1`, 'k');
    await assert.rejects(
      () => collect(adapter.stream('claude-x', [{ role: 'user', content: 'hi' }])),
      /stream error: Overloaded/,
    );
  } finally {
    await srv.close();
  }
});

test('CO8: ClaudeOAuthAdapter end-to-end sends OAuth request, saves thinking, replays it next turn', async () => {
  const file = tmpCredPath();
  const requests: { headers: http.IncomingHttpHeaders; body: any; path: string }[] = [];
  const srv = await startServer(async (req, res) => {
    if (req.url === '/oauth/token') {
      res.writeHead(500); res.end('should not refresh'); return;
    }
    if (req.url === '/v1/messages') {
      const body = JSON.parse(await readBody(req));
      requests.push({ headers: req.headers, body, path: req.url! });
      sseRes(res, THINKING_SSE);
      return;
    }
    res.writeHead(404); res.end();
  });
  const prev = process.env.CLAUDE_OAUTH_TOKEN_URL;
  process.env.CLAUDE_OAUTH_TOKEN_URL = `${srv.url}/oauth/token`;
  try {
    await withCredPath(file, async () => {
      clearThinkingStore();
      saveClaudeOAuthCredential({ type: 'oauth', access: 'sk-ant-oat-e2e', refresh: 'sk-ant-ort-e2e', expires: Date.now() + 10 * 60_000 });
      const adapter = new ClaudeOAuthAdapter(`${srv.url}/v1`);
      const sessionId = 'e2e-session';
      const messages: OpenAIMessage[] = [
        { role: 'system', content: 'Antigravity operating manual' },
        { role: 'user', content: 'list files' },
      ];
      const chunks = await collect(adapter.stream('claude-opus-5-5', messages, {
        run_command: { description: 'Run', parameters: { type: 'object', properties: { CommandLine: { type: 'string' } } } },
      }, { requestedModel: 'claude-opus-5-5-high', providerOptions: { sessionId }, maxTokens: 4096 }));

      assert.equal(chunks.filter(c => c.type === 'thought').map(c => c.content).join(''), 'I should check the directory.');
      assert.equal(chunks.filter(c => c.type === 'tool-call')[0].name, 'run_command');

      const first = requests[0];
      assert.equal(first.headers['authorization'], 'Bearer sk-ant-oat-e2e');
      assert.equal(first.headers['x-api-key'], undefined);
      assert.match(String(first.headers['user-agent']), /^claude-cli\//);
      assert.equal(first.headers['x-app'], 'cli');
      const betas = String(first.headers['anthropic-beta']).split(',');
      assert.ok(betas.includes('claude-code-20250219'));
      assert.ok(betas.includes('oauth-2025-04-20'));
      assert.equal(first.body.model, 'claude-opus-5-5');
      assert.equal(first.body.system[0].text, "You are Claude Code, Anthropic's official CLI for Claude.");
      assert.equal(first.body.system[1].text, 'Antigravity operating manual');
      assert.equal(first.body.thinking.type, 'adaptive');
      assert.deepEqual(first.body.output_config, { effort: 'high' });
      assert.equal(first.body.tools[0].name, 'run_command');

      // Thinking blocks were saved under the session id.
      const stored = getThinkingResponses(sessionId);
      assert.equal(stored.length, 1);
      assert.equal(stored[0].text, 'I should check the directory.');
      assert.equal(stored[0].blocks[0].signature, 'sig-abc-123');

      // Second turn: history contains the assistant tool call + tool result and
      // injected reasoning_content; the adapter must replay the signed block.
      const turn2: OpenAIMessage[] = [
        { role: 'system', content: 'Antigravity operating manual' },
        { role: 'user', content: 'list files' },
        {
          role: 'assistant',
          content: null,
          reasoning_content: 'I should check the directory.',
          tool_calls: [{ id: 'call_run_command_0', type: 'function', function: { name: 'run_command', arguments: '{"CommandLine":"ls -la"}' } }],
        },
        { role: 'tool', tool_call_id: 'call_run_command_0', content: '{"output":"ok"}' },
      ];
      await collect(adapter.stream('claude-opus-5-5', turn2, undefined, {
        requestedModel: 'claude-opus-5-5-high',
        providerOptions: { sessionId },
        maxTokens: 4096,
      }));
      const second = requests[1];
      const assistant = second.body.messages[1];
      assert.equal(assistant.role, 'assistant');
      assert.equal(assistant.content[0].type, 'thinking');
      assert.equal(assistant.content[0].thinking, 'I should check the directory.');
      assert.equal(assistant.content[0].signature, 'sig-abc-123');
      assert.equal(assistant.content[1].type, 'tool_use');
      assert.equal(assistant.content[1].name, 'run_command');
      assert.equal(second.body.thinking.type, 'adaptive');
    });
  } finally {
    if (prev === undefined) delete process.env.CLAUDE_OAUTH_TOKEN_URL;
    else process.env.CLAUDE_OAUTH_TOKEN_URL = prev;
    await srv.close();
  }
});

test('CO9: ClaudeOAuthAdapter refreshes and retries once on 401', async () => {
  const file = tmpCredPath();
  let messageCalls = 0;
  const seenTokens: string[] = [];
  let refreshCalls = 0;
  const srv = await startServer(async (req, res) => {
    if (req.url === '/oauth/token') {
      refreshCalls++;
      await readBody(req);
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ access_token: 'sk-ant-oat-fresh', refresh_token: 'sk-ant-ort-fresh', expires_in: 3600 }));
      return;
    }
    if (req.url === '/v1/messages') {
      messageCalls++;
      await readBody(req);
      const auth = String(req.headers['authorization'] || '');
      seenTokens.push(auth);
      if (auth === 'Bearer sk-ant-oat-stale') {
        res.writeHead(401, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: { type: 'authentication_error', message: 'token expired' } }));
        return;
      }
      sseRes(res, [
        { type: 'message_start', message: { id: 'msg_2', model: 'claude-opus-5-5' } },
        { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
        { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'ok' } },
        { type: 'content_block_stop', index: 0 },
        { type: 'message_stop' },
      ]);
      return;
    }
    res.writeHead(404); res.end();
  });
  const prev = process.env.CLAUDE_OAUTH_TOKEN_URL;
  process.env.CLAUDE_OAUTH_TOKEN_URL = `${srv.url}/oauth/token`;
  try {
    await withCredPath(file, async () => {
      saveClaudeOAuthCredential({ type: 'oauth', access: 'sk-ant-oat-stale', refresh: 'sk-ant-ort-old', expires: Date.now() + 10 * 60_000 });
      const adapter = new ClaudeOAuthAdapter(`${srv.url}/v1`);
      const chunks = await collect(adapter.stream('claude-opus-5-5', [{ role: 'user', content: 'hi' }], undefined, {
        requestedModel: 'claude-opus-5-5-high',
      }));
      assert.equal(chunks.filter(c => c.type === 'text').map(c => c.content).join(''), 'ok');
      assert.equal(messageCalls, 2);
      assert.deepEqual(seenTokens, ['Bearer sk-ant-oat-stale', 'Bearer sk-ant-oat-fresh']);
      assert.equal(refreshCalls, 1);
      assert.equal(readClaudeOAuthCredential()?.access, 'sk-ant-oat-fresh');
    });
  } finally {
    if (prev === undefined) delete process.env.CLAUDE_OAUTH_TOKEN_URL;
    else process.env.CLAUDE_OAUTH_TOKEN_URL = prev;
    await srv.close();
  }
});

test('CO9: ClaudeOAuthAdapter throws actionable 401 when not signed in', async () => {
  const file = tmpCredPath();
  await withCredPath(file, async () => {
    clearClaudeOAuthCredential();
    const adapter = new ClaudeOAuthAdapter('http://127.0.0.1:1/v1');
    await assert.rejects(
      () => collect(adapter.stream('claude-opus-5-5', [{ role: 'user', content: 'hi' }], undefined, { requestedModel: 'claude-opus-5-5-high' })),
      /API error 401: Not signed in/,
    );
  });
});

// ─── Provider plugin registration ──────────────────────────────────────

test('CO10: claude-oauth is registered as a provider plugin and creates ClaudeOAuthAdapter', () => {
  registerBuiltinPlugins();
  assert.equal(providerRegistry.hasProvider('claude-oauth'), true);
  const caps = providerRegistry.getCapabilities('claude-oauth');
  assert.ok(caps);
  assert.equal(caps!.supportsStreaming, true);
  assert.equal(caps!.supportsReasoning, true);

  const adapter = createAdapter({ id: 'claude-oauth', priority: 0, enabled: true });
  assert.ok(adapter instanceof ClaudeOAuthAdapter);
  assert.equal(adapter.provider, 'claude-oauth');
});

test('CO10: buildProviders auto-includes claude-oauth when signed in and keeps CLAUDE_OAUTH_BASE_URL', async () => {
  const file = tmpCredPath();
  const prevBase = process.env.CLAUDE_OAUTH_BASE_URL;
  process.env.CLAUDE_OAUTH_BASE_URL = 'http://127.0.0.1:9999/v1';
  try {
    await withCredPath(file, () => {
      clearClaudeOAuthCredential();
      const withoutCred = buildProviders(['openai']);
      assert.equal(withoutCred.some(p => p.id === 'claude-oauth'), false);

      saveClaudeOAuthCredential({ type: 'oauth', access: 'a', refresh: 'r', expires: Date.now() + 60_000 });
      const withCred = buildProviders(['openai']);
      const co = withCred.find(p => p.id === 'claude-oauth');
      assert.ok(co, 'claude-oauth should be appended when a credential exists');
      assert.equal(co!.enabled, true);
      assert.equal(co!.baseUrl, 'http://127.0.0.1:9999/v1');
      assert.equal(withCred[0].id, 'openai', 'existing priority order must be preserved');
    });
  } finally {
    if (prevBase === undefined) delete process.env.CLAUDE_OAUTH_BASE_URL;
    else process.env.CLAUDE_OAUTH_BASE_URL = prevBase;
  }
});
