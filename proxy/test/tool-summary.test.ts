import { test } from 'node:test';
import assert from 'node:assert/strict';
import { normalizeToolArgs } from '../src/engine.js';

const tool = (props: string[]) => ({ run_command: { parameters: {
  type: 'object', properties: Object.fromEntries(props.map(p => [p, { type: 'string' }])), required: props,
} } });

test('toolSummary/toolAction survive when declared, per request, and are dropped otherwise', () => {
  const args = { CommandLine: 'ls', toolSummary: 'List', toolAction: 'Listing' };
  const declared = tool(['CommandLine', 'toolSummary', 'toolAction']);
  assert.deepEqual(normalizeToolArgs(args, 'run_command', declared), args);
  // A concurrent request with other tools must not affect the next call.
  assert.deepEqual(normalizeToolArgs(args, 'run_command', tool(['CommandLine'])), { CommandLine: 'ls' });
  assert.deepEqual(normalizeToolArgs(args, 'run_command', declared), args);
});
