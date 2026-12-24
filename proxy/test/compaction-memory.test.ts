import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { compactIfNeeded, getCompactionConfig, selectMessagesToCompact } from '../src/compaction.js';
import { classifyProviderError } from '../src/router.js';
import { clearContextWindows, loadContextWindowsFromModels } from '../src/context-windows.js';
import type { OpenAIMessage } from '../src/mapper.js';

function history(tag: string, tokens: number): OpenAIMessage[] {
  const msgs: OpenAIMessage[] = [
    { role: 'user', content: 'new board message' },
    { role: 'user', content: `${tag}: you are the ui auditor` },
  ];
  for (let t = 0; t < tokens; t += 10_000) {
    msgs.push({ role: 'assistant', content: `step ${t}` }, { role: 'user', content: 'x'.repeat(40_000) });
  }
  return msgs;
}

function fakeRouter(reply: string) {
  const r = { calls: 0, async *execute() { r.calls++; if (reply) yield { type: 'text', content: reply }; } };
  return r;
}

// Long enough to pass as a summary of a long history.
const LONG = ' detail'.repeat(200);

const run = (messages: OpenAIMessage[], r: any) => compactIfNeeded({ messages, system: '' } as any, 'big', r);

describe('compaction keeps agents on task', () => {
  const saved = { ...process.env };
  beforeEach(() => {
    for (const k of Object.keys(process.env)) if (k.startsWith('COMPACTION_')) delete process.env[k];
    loadContextWindowsFromModels({ big: 1_048_576 });
  });
  afterEach(() => { process.env = { ...saved }; clearContextWindows(); });

  it('triggers at 400k tokens, not before', async () => {
    assert.equal(getCompactionConfig().maxTokens, 400_000);
    const r = fakeRouter(LONG);
    await run(history('below', 390_000), r);
    assert.equal(r.calls, 0);
    await run(history('above', 410_000), r);
    assert.equal(r.calls, 1);
  });

  it('keeps the original request and reuses the summary on the next request', async () => {
    const r = fakeRouter('SUMMARY' + LONG);
    const msgs = history('reuse', 410_000);
    const first = await run(msgs, r);
    assert.match(String(first.messages[0].content), /SUMMARY[\s\S]*reuse: you are the ui auditor/);
    const second = await run([...msgs, { role: 'assistant', content: 'more' }], r);
    assert.equal(r.calls, 1);
    assert.equal(second.messages[0], first.messages[0]);
    assert.equal(second.messages.at(-1)!.content, 'more');
  });

  it('still sends the newest message after a rewind', async () => {
    const r = fakeRouter('SUMMARY' + LONG);
    const msgs = history('rewind', 900_000);
    await run(msgs, r);
    const rewound = msgs.slice(0, -4);
    assert.equal((await run(rewound, r)).messages.at(-1), rewound.at(-1));
  });

  it('sends the full history when the summary is empty and it still fits', async () => {
    const msgs = history('empty', 410_000);
    assert.deepEqual((await run(msgs, fakeRouter(''))).messages, msgs);
  });

  it('keeps the task and plenty of recent history when it must truncate', async () => {
    const out = (await run(history('huge', 700_000), fakeRouter(''))).messages;
    assert.match(String(out[0].content), /truncated[\s\S]*huge: you are the ui auditor/);
    assert.ok(out.length > 10, `kept only ${out.length}`);
  });

  it('summarizes a history too big for one request in parts', async () => {
    const sizes: number[] = [];
    const r = { async *execute(_p: any, _m: any, msgs: any) { sizes.push(Buffer.byteLength(JSON.stringify(msgs))); yield { type: 'text', content: `PART${sizes.length}${LONG}` }; } };
    const out = await run(history('parts', 1_600_000), r);
    assert.ok(sizes.length >= 3, `${sizes.length} parts`);
    assert.ok(Math.max(...sizes) < 4_000_000);
    assert.ok(String(out.messages[0].content).includes(`PART${sizes.length}`));
  });

  it('retries a suspiciously short summary once, then keeps the history', async () => {
    const replies = ['Let me continue.', `GOOD${LONG}`, 'Ok.', 'Ok.'];
    let n = 0;
    const r = { async *execute() { yield { type: 'text', content: replies[n++] }; } };
    const good = await run(history('short-then-good', 410_000), r);
    assert.match(String(good.messages[0].content), /GOOD/);
    const msgs = history('always-short', 410_000);
    assert.deepEqual((await run(msgs, r)).messages, msgs);
    assert.equal(n, 4);
  });

  it('does not orphan tool results', () => {
    const msgs: OpenAIMessage[] = [
      { role: 'user', content: 'a' }, { role: 'assistant', content: null, tool_calls: [] as any },
      ...Array.from({ length: 5 }, (_, i): OpenAIMessage => ({ role: 'tool', tool_call_id: `${i}`, content: 'r' })),
    ];
    assert.equal(selectMessagesToCompact(msgs, 1).toPreserve[0].role, 'assistant');
  });

  it('does not retry an oversized request', () => {
    assert.equal(classifyProviderError('[openai] API error 413: Request Entity Too Large'), 'failover');
    assert.equal(classifyProviderError('API error 413: Request too large for TPM'), 'retry');
  });
});
