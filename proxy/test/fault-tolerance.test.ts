/** Runs the real server against a gateway that fails in the ways real ones do. */
import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, execFileSync, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import http2 from 'node:http2';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { createBackendCache } from '../src/google-forward.js';
import { atomicWrite } from '../src/utils/atomic-write.js';

const root = path.resolve(import.meta.dirname, '..');
const delta = (d: object, finish: string | null = null) => `data: ${JSON.stringify({ choices: [{ delta: d, finish_reason: finish }] })}\n\n`;
const toolCall = (args: string) => ({ tool_calls: [{ index: 0, id: 'c', function: { name: 'run_command', arguments: args } }] });
const DONE = 'data: [DONE]\n\n';
const pause = (ms: number) => new Promise(r => setTimeout(r, ms));
const freePort = () => new Promise<number>(r => {
  const s = net.createServer().listen(0, () => { const { port } = s.address() as net.AddressInfo; s.close(() => r(port)); });
});

const attempts = new Map<string, number>();
const gateway = http.createServer(async (req, res) => {
  let raw = '';
  for await (const c of req) raw += c;
  const body = JSON.parse(raw || '{}');
  const scenario = JSON.stringify(body.messages ?? '').match(/scenario:([\w-]+)/)?.[1] ?? '';
  const n = (attempts.get(scenario) ?? 0) + 1;
  attempts.set(scenario, n);
  if (scenario === 'error-500' && n === 1) { res.writeHead(500); res.end('boom'); return; }
  res.writeHead(200, { 'content-type': 'text/event-stream' });
  const ok = delta({ content: 'recovered' }, 'stop') + DONE;
  switch (scenario) {
    case 'hang': res.write(delta({ reasoning_content: 'hm' })); return;
    case 'slow': for (let i = 0; i < 8; i++) { res.write(delta({ content: `${i}` })); await pause(400); } res.end(delta({}, 'stop') + DONE); return;
    case 'tool-stop': res.end(delta(toolCall('{"CommandLine":"ls"}')) + delta({}, 'stop') + DONE); return;
    case 'cut-tool': if (n > 1) { res.end(ok); return; } res.end(delta(toolCall('{"CommandLine":"rm -r'))); return;
    case 'bad-args': if (n > 1) { res.end(ok); return; } res.end(delta(toolCall('{"CommandLine":"rm -r'), 'tool_calls') + DONE); return;
    case 'reset': if (n > 1) { res.end(ok); return; } res.write(delta({ reasoning_content: 'hm' })); await pause(50); res.destroy(); return;
    case 'empty': if (n > 1) { res.end(ok); return; } res.end(delta({}, 'stop') + DONE); return;
    default: res.end(ok);
  }
});

let proxy: ChildProcess;
let home: string;
let port: number;

function ask(scenario: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const session = http2.connect(`https://127.0.0.1:${port}`, { rejectUnauthorized: false });
    session.on('error', reject);
    const req = session.request({ ':method': 'POST', ':path': '/v1internal:streamGenerateContent?alt=sse', 'content-type': 'application/json' });
    let out = '';
    const timer = setTimeout(() => { session.destroy(); reject(new Error(`${scenario}: client left hanging, got ${out}`)); }, 12_000);
    req.on('data', d => { out += d; });
    req.on('error', reject);
    req.on('end', () => { clearTimeout(timer); session.close(); resolve(out); });
    req.end(JSON.stringify({ requestId: `t/${scenario}/1`, request: { contents: [{ role: 'user', parts: [{ text: `scenario:${scenario}` }] }] }, model: 'gemini-helium-high' }));
  });
}

describe('proxy survives a misbehaving gateway', { concurrency: true }, () => {
  before(async () => {
    home = fs.mkdtempSync(path.join(os.tmpdir(), 'agproxy-'));
    const certs = path.join(home, '.antigravity', 'certs');
    fs.mkdirSync(certs, { recursive: true });
    execFileSync('openssl', ['req', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:prime256v1', '-nodes', '-days', '1',
      '-subj', '/CN=localhost', '-keyout', path.join(certs, 'key.pem'), '-out', path.join(certs, 'cert.pem')], { stdio: 'ignore' });
    await new Promise<void>(r => gateway.listen(0, '127.0.0.1', r));
    port = await freePort();
    const env = {
      PATH: process.env.PATH, HOME: home, PROXY_PORT: String(port), API_PORT: String(await freePort()),
      OPENAI_API_KEY: 'sk-test-0123456789abcdef0123456789', OPENAI_BASE_URL: `http://127.0.0.1:${(gateway.address() as net.AddressInfo).port}/v1`,
      PROVIDER_PRIORITY: 'openai', PROXY_RETRIES: '1', PROXY_BACKOFF_MS: '50', REQUEST_TIMEOUT_MS: '1500', GOOGLE_BACKEND_IP: '192.0.2.1',
    };
    proxy = spawn(process.execPath, ['--import', 'tsx/esm', 'src/index.ts'], { cwd: root, env, stdio: 'ignore' });
    for (let i = 0; i < 100; i++) {
      const up = await new Promise(r => { const s = net.connect(port, '127.0.0.1', () => { s.destroy(); r(true); }).on('error', () => r(false)); });
      if (up) return;
      await pause(100);
    }
    throw new Error('proxy did not start');
  });
  after(() => {
    proxy?.kill('SIGKILL');
    gateway.closeAllConnections();
    gateway.close();
    if (home) fs.rmSync(home, { recursive: true, force: true });
  });

  it('ends the response with an error when the gateway hangs', async () => {
    assert.match(await ask('hang'), /timed out: no data/);
  });
  it('does not cut off a slow reply that outlasts the timeout', async () => {
    const out = await ask('slow');
    for (let i = 0; i < 8; i++) assert.ok(out.includes(`"text":"${i}"`), `missing part ${i}`);
    assert.doesNotMatch(out, /Error/);
  });
  it('delivers tool calls when the stream ends with "stop"', async () => {
    assert.match(await ask('tool-stop'), /"functionCall":\{"name":"run_command","args":\{"CommandLine":"ls"/);
  });
  for (const scenario of ['cut-tool', 'bad-args', 'reset', 'empty', 'error-500']) {
    it(`retries after ${scenario}`, async () => {
      const out = await ask(scenario);
      assert.match(out, /recovered/);
      assert.doesNotMatch(out, /functionCall/);
    });
  }
  it('handles 60 requests at once', async () => {
    const all = await Promise.all(Array.from({ length: 60 }, () => ask('load')));
    assert.ok(all.every(o => o.includes('recovered')));
  });
});

describe('google address cache', () => {
  it('retries after a failed lookup, then survives later failures', async () => {
    let n = 0;
    const cache = createBackendCache(async () => { n++; if (n !== 2) throw new Error('no network'); return '1.2.3.4'; }, 0);
    await assert.rejects(cache.get('h'));
    assert.equal(await cache.get('h'), '1.2.3.4');
    assert.equal(await cache.get('h'), '1.2.3.4');
    assert.equal(n, 3);
  });
});

it('atomicWrite keeps private files private and leaves no temp file', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agwrite-'));
  const file = path.join(dir, '.env');
  fs.writeFileSync(file, 'old', { mode: 0o600 });
  atomicWrite(file, 'new');
  assert.equal(fs.readFileSync(file, 'utf-8'), 'new');
  assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  assert.deepEqual(fs.readdirSync(dir), ['.env']);
  fs.rmSync(dir, { recursive: true });
});
