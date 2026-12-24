import { it } from 'node:test';
import assert from 'node:assert/strict';
import { OpenAICompatAdapter } from '../src/adapters/openai.js';
import { getEffortForModel } from '../src/reasoning-effort.js';

it('lowEffort lowers a configured effort and adds nothing otherwise', () => {
  const adapter = new OpenAICompatAdapter('openai', 'http://x', 'k') as any;
  const effort = (model: string, config: object) => adapter.buildRequest(model, [], undefined, config).reasoning_effort;
  const model = 'deepseek-v4-pro';
  assert.equal(effort(model, {}), getEffortForModel(model));
  assert.equal(effort(model, { lowEffort: true }), 'low');
  assert.equal(effort('model-without-effort', { lowEffort: true }), undefined);
});
