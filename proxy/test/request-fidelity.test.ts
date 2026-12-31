/**
 * What Antigravity sends must reach the model intact, and cut-off replies must be reported.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mapContentsToMessages, mapGenerationConfig, mapTools } from '../src/mapper.js';
import { normalizeToolArgs } from '../src/engine.js';
import { OpenAICompatAdapter } from '../src/adapters/openai.js';
import { getReasoningEffortConfig } from '../src/reasoning-effort.js';

test('tool schemas keep their constraints', () => {
  const parameters = { type: 'OBJECT', required: ['x'], properties: {
    x: { anyOf: [{ type: 'STRING' }, { type: 'ARRAY', items: { type: 'INTEGER' }, minItems: '1' }] },
    type: { type: 'INTEGER', minimum: 1, default: 2, nullable: true },
  } };
  const json = { $schema: 'x', type: 'object', properties: { path: { type: 'string' } }, required: ['path'] };
  const tools = mapTools([{ functionDeclarations: [
    { name: 'a', description: '', parameters }, { name: 'b', description: '', parametersJsonSchema: json }, { name: 'c', description: '' },
  ] }] as any)!;
  assert.deepEqual(tools.a.parameters, { type: 'object', required: ['x'], properties: {
    x: { anyOf: [{ type: 'string' }, { type: 'array', items: { type: 'integer' }, minItems: 1 }] },
    type: { type: 'integer', minimum: 1, default: 2, nullable: true },
  } });
  assert.deepEqual(tools.b.parameters, { type: 'object', properties: json.properties, required: ['path'] });
  assert.equal(tools.c.parameters, undefined);
  // Union params are passed on as the model wrote them, and optional defaults are not invented.
  assert.deepEqual(normalizeToolArgs({ x: [1, 2] }, 'a', tools), { x: [1, 2] });
});

test('text next to a tool result is kept', () => {
  const { messages } = mapContentsToMessages([
    { role: 'model', parts: [{ functionCall: { name: 'ls', args: {} } }] },
    { role: 'user', parts: [{ functionResponse: { name: 'ls', response: { result: 'a' } } }, { text: 'stop after this' }] },
  ] as any);
  assert.deepEqual(messages.slice(1).map(m => [m.role, m.content]), [['tool', '{"result":"a"}'], ['user', 'stop after this']]);
});

test('configured effort beats the default, but not an explicit request', () => {
  getReasoningEffortConfig().models['effort-test'] = 'high';
  const adapter = new OpenAICompatAdapter('openai', 'http://x', 'k') as any;
  const effort = (model: string, cfg: any) => adapter.buildRequest(model, [], undefined, cfg).reasoning_effort;
  const client = mapGenerationConfig({ thinkingConfig: { includeThoughts: true } });
  assert.equal(effort('effort-test', client), 'high');
  assert.equal(effort('unconfigured', client), 'medium');
  assert.equal(effort('effort-test', { providerOptions: { openai: { reasoningEffort: 'low' } } }), 'low');
  delete getReasoningEffortConfig().models['effort-test'];
});

test('a reply cut off by the output limit is reported', async () => {
  let reason = 'length';
  const server = createServer((_req, res) => {
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.end(`data: ${JSON.stringify({ choices: [{ delta: { content: 'half an ans' }, finish_reason: reason }] })}\n\ndata: [DONE]\n\n`);
  });
  await new Promise<void>(r => server.listen(0, '127.0.0.1', r));
  try {
    const adapter = new OpenAICompatAdapter('openai', `http://127.0.0.1:${(server.address() as any).port}`, 'k');
    const run = async () => { const out: any[] = []; for await (const c of adapter.stream('m', [])) out.push(c); return out; };
    assert.equal((await run()).at(-1).finishReason, 'MAX_TOKENS');
    reason = 'stop';
    assert.ok((await run()).every(c => c.type !== 'done'));
  } finally { server.close(); }
});
