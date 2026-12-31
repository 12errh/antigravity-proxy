/**
 * Images returned by tools (view_file on a screenshot) must reach the model.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mapContentsToMessages, limitInlineImages } from '../src/mapper.js';
import { estimateMessageTokens } from '../src/token-estimator.js';

const image = { inlineData: { mimeType: 'image/png', data: 'AAAA' } };
const URL = 'data:image/png;base64,AAAA';
const call = { role: 'model', parts: [{ functionCall: { name: 'view_file', args: {} } }, { functionCall: { name: 'ls', args: {} } }] };
const viewed = { functionResponse: { name: 'view_file', response: { result: 'ok' }, parts: [image] } };
const listed = { functionResponse: { name: 'ls', response: { result: 'a.png' } } };
const urls = (messages: any[]) => messages.flatMap(m => (Array.isArray(m.content) ? m.content : []))
  .filter((p: any) => p.type === 'image_url').map((p: any) => p.image_url.url);

test('image nested in a functionResponse follows all parallel tool results', () => {
  for (const results of [
    [{ role: 'user', parts: [viewed, listed] }],
    [{ role: 'user', parts: [viewed] }, { role: 'user', parts: [listed] }],
  ]) {
    const { messages } = mapContentsToMessages([call, ...results, { role: 'model', parts: [{ text: 'done' }] }] as any);
    assert.deepEqual(messages.map(m => m.role), ['assistant', 'tool', 'tool', 'user', 'assistant']);
    assert.deepEqual(urls(messages), [URL]);
  }
});

test('image next to a functionResponse is kept', () => {
  const { messages } = mapContentsToMessages([call, { role: 'user', parts: [listed, image] }] as any);
  assert.deepEqual(messages.map(m => m.role), ['assistant', 'tool', 'user']);
  assert.deepEqual(urls(messages), [URL]);
});

test('tool results without media add no message', () => {
  const { messages } = mapContentsToMessages([call, { role: 'user', parts: [listed] }] as any);
  assert.deepEqual(messages.map(m => m.role), ['assistant', 'tool']);
});

test('oldest images are dropped over budget, newest always kept', () => {
  const msg = (c: string) => ({ role: 'user' as const, content: [{ type: 'image_url' as const, image_url: { url: `data:${c.repeat(95)}` } }] });
  const history = [msg('a'), msg('b'), msg('c')];
  assert.deepEqual(urls(limitInlineImages(history, 200)), urls(history.slice(1)));
  assert.deepEqual(urls(limitInlineImages(history, 10)), urls(history.slice(2)));
  assert.equal(urls(history).length, 3);
});

test('image size does not inflate the token estimate', () => {
  const url = `data:image/png;base64,${'A'.repeat(4_000_000)}`;
  assert.ok(estimateMessageTokens([{ role: 'user', content: [{ type: 'image_url', image_url: { url } }] }]) < 5000);
});
