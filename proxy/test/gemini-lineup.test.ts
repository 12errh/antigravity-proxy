/**
 * Tests for the current Antigravity Gemini 4 lineup routing
 * (Helium / Hydrogen / Carbon / Neon) and Claude Opus 5.6 ("extra high").
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ModelResolver } from '../src/models.js';
import { ClaudeOAuthAdapter, normalizeClaudeModel, supportsMidConvoEffort } from '../src/adapters/claude-oauth.js';

const resolver = new ModelResolver();

test('lineup: Gemini Helium stays on DeepSeek (default route)', () => {
  for (const alias of ['gemini-helium', 'gemini-helium-low', 'gemini-helium-medium', 'gemini-helium-high', 'gemini-helium-xhigh']) {
    assert.deepEqual(resolver.getProvidersForModel(alias), ['openai'], alias);
    assert.equal(resolver.resolve(alias, 'openai'), 'deepseek-v4.1-flash-1214', alias);
  }
});

test('lineup: Gemini 4 Hydrogen maps to Claude Opus 5.6 via claude-oauth', () => {
  for (const alias of [
    'gemini-4-hydrogen',
    'gemini-4-hydrogen-low',
    'gemini-4-hydrogen-medium',
    'gemini-4-hydrogen-high',
    'gemini-4-hydrogen-xhigh',
  ]) {
    assert.deepEqual(resolver.getProvidersForModel(alias), ['claude-oauth'], alias);
    assert.equal(resolver.resolve(alias, 'claude-oauth'), 'claude-opus-5-6', alias);
  }
});

test('lineup: Carbon and Neon are recognised with context windows', () => {
  for (const alias of ['gemini-4-carbon-high', 'gemini-4-neon-xhigh']) {
    assert.ok(resolver.getProvidersForModel(alias), `${alias} should be known`);
  }
});

test('lineup: gemini-4-hydrogen-xhigh resolves to Opus 5.6 with xhigh adaptive effort', () => {
  const { apiModel, effort } = normalizeClaudeModel('claude-opus-5-6', 'gemini-4-hydrogen-xhigh');
  assert.equal(apiModel, 'claude-opus-5-6');
  assert.equal(effort, 'xhigh');
  assert.equal(supportsMidConvoEffort('claude-opus-5-6'), true);

  const adapter = new ClaudeOAuthAdapter('https://api.anthropic.com/v1');
  const body = (adapter as any).buildRequest('claude-opus-5-6', [{ role: 'user', content: 'hi' }], undefined, {
    requestedModel: 'gemini-4-hydrogen-xhigh',
    maxTokens: 4096,
  }) as any;
  assert.equal(body.model, 'claude-opus-5-6');
  assert.deepEqual(body.thinking, { type: 'adaptive', display: 'summarized' });
  assert.deepEqual(body.output_config, { effort: 'xhigh' });
  assert.equal(body.temperature, undefined);
});

test('lineup: hydrogen variants carry their own effort suffix', () => {
  const adapter = new ClaudeOAuthAdapter('https://api.anthropic.com/v1');
  for (const [alias, expected] of [
    ['gemini-4-hydrogen-low', 'low'],
    ['gemini-4-hydrogen-medium', 'medium'],
    ['gemini-4-hydrogen-high', 'high'],
    ['gemini-4-hydrogen-xhigh', 'xhigh'],
  ]) {
    const body = (adapter as any).buildRequest('claude-opus-5-6', [{ role: 'user', content: 'hi' }], undefined, {
      requestedModel: alias,
      maxTokens: 4096,
    }) as any;
    assert.deepEqual(body.output_config, { effort: expected }, alias);
  }
});
