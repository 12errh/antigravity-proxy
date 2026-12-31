/**
 * Claude Code OAuth adapter.
 *
 * Speaks Anthropic Messages API using a Claude Pro/Max OAuth access token
 * obtained through `antigravity login` (or the dashboard). Request shaping
 * mirrors the pi harness's OAuth mode:
 *   - Authorization: Bearer <sk-ant-oat...> (no x-api-key)
 *   - anthropic-beta: claude-code-20250219,oauth-2025-04-20
 *   - user-agent: claude-cli/<version>, x-app: cli
 *   - system prompt begins with the Claude Code identity block
 *   - adaptive models (Opus 4.6+, Sonnet 4.6+, Opus/Sonnet 5.x) use
 *     `thinking: { type: 'adaptive' }` + `output_config: { effort }`
 *
 * Antigravity's native tools are passed through unchanged so the desktop app
 * keeps using its own tool set.
 */

import { logger } from '../logger.js';
import type { OpenAIMessage } from '../mapper.js';
import type { StreamChunk } from './types.js';
import { AnthropicAdapter } from './anthropic.js';
import { poolFetch } from '../http-pool.js';
import {
  CLAUDE_CODE_IDENTITY,
  CLAUDE_CODE_VERSION,
  CLAUDE_OAUTH_BETA_CLAUDE_CODE,
  CLAUDE_OAUTH_BETA_INTERLEAVED,
  CLAUDE_OAUTH_BETA_MID_CONVO_CONFIG,
  CLAUDE_OAUTH_BETA_OAUTH,
  CLAUDE_OAUTH_BETA_THINKING_BINDING,
  getClaudeOAuthAccessToken,
} from '../claude-oauth.js';
import {
  findThinkingBlocksForText,
  getThinkingResponses,
  saveThinkingResponse,
  type StoredThinkingBlock,
} from '../thinking-store.js';

const DEFAULT_MAX_TOKENS = 16384;

const EFFORT_SUFFIX_RE = /-(low|medium|high|max|xhigh)$/i;
const DOTTED_VERSION_RE = /^(claude-(?:opus|sonnet|haiku)-)(\d+)\.(\d+)/i;
const ADAPTIVE_THINKING_RE = /^claude-(?:opus-(?:4-[678]|5)|sonnet-(?:4-6|5)|haiku-5|fable-5|mythos-5)/i;
// Mirrors pi's supportsClaudeMidConvoEffort().
const MID_CONVO_EFFORT_RE = /^claude-(?:opus-5(?:-[56])?(?:-\d{8})?|sonnet-5-[56](?:-\d{8})?|haiku-5-5(?:-\d{8})?|(?:fable|mythos)-5-[12](?:-\d{8})?)$/i;
// Mirrors pi's TEMPERATURE_UNSUPPORTED list.
const TEMPERATURE_UNSUPPORTED_RE = /^claude-(?:opus-(?:4-[78]|5)|sonnet-5|haiku-5-5)/i;

function extractEffortSuffix(name?: string): string | undefined {
  if (!name) return undefined;
  const m = name.trim().match(EFFORT_SUFFIX_RE);
  return m ? m[1].toLowerCase() : undefined;
}

/**
 * Strip Antigravity's routing suffixes from a model name and return the real
 * Anthropic model id + any effort encoded in the alias
 * (e.g. `claude-opus-5-5-high` → `claude-opus-5-5`, effort `high`).
 */
export function normalizeClaudeModel(
  model: string,
  requestedModel?: string,
): { apiModel: string; effort?: string } {
  const requested = (requestedModel || '').trim();
  const resolved = (model || '').trim();
  const effort = extractEffortSuffix(requested) || extractEffortSuffix(resolved);

  let apiModel = resolved
    .replace(/^models\//, '')
    .replace(EFFORT_SUFFIX_RE, '')
    .replace(/-thinking$/i, '');
  apiModel = apiModel.replace(DOTTED_VERSION_RE, '$1$2-$3');
  return { apiModel, ...(effort ? { effort } : {}) };
}

export function isAdaptiveThinkingModel(apiModel: string): boolean {
  const id = (apiModel || '').toLowerCase().replace(/^~?anthropic\//, '').replace(/\./g, '-');
  return ADAPTIVE_THINKING_RE.test(id);
}

export function supportsMidConvoEffort(apiModel: string): boolean {
  const id = (apiModel || '').toLowerCase().replace(/^~?anthropic\//, '').replace(/\./g, '-');
  return MID_CONVO_EFFORT_RE.test(id);
}

function supportsTemperatureForModel(apiModel: string): boolean {
  const id = (apiModel || '').toLowerCase().replace(/^~?anthropic\//, '').replace(/\./g, '-');
  return !TEMPERATURE_UNSUPPORTED_RE.test(id);
}

/**
 * Per-model max output tokens (Anthropic rejects `max_tokens` above these).
 * Antigravity requests up to 262144, so clamp before sending.
 */
export function getMaxOutputTokens(apiModel: string): number {
  const id = (apiModel || '').toLowerCase().replace(/^~?anthropic\//, '').replace(/\./g, '-');
  if (/^claude-(?:opus-5|sonnet-5|haiku-5|fable-5|mythos-5)/.test(id)) return 128000;
  if (/^claude-(?:opus-4-[678]|sonnet-4-[67])/.test(id)) return 128000;
  if (/^claude-(?:opus-4-5|sonnet-4-5|haiku-4-5)/.test(id)) return 64000;
  if (/^claude-3-[57]/.test(id)) return 64000;
  if (/^claude-3/.test(id)) return 8192;
  return 64000;
}

function normalizeEffort(raw: string): string {
  switch ((raw || '').toLowerCase()) {
    case 'minimal':
    case 'low':
      return 'low';
    case 'medium':
      return 'medium';
    case 'high':
      return 'high';
    case 'xhigh':
      return 'xhigh';
    case 'max':
      return 'max';
    default:
      return 'high';
  }
}

export function getClaudeOAuthBetas(apiModel: string, thinking?: unknown): string[] {
  const features: string[] = [CLAUDE_OAUTH_BETA_CLAUDE_CODE, CLAUDE_OAUTH_BETA_OAUTH];
  const adaptive = isAdaptiveThinkingModel(apiModel);
  const thinkingType = (thinking as any)?.type;
  if (thinkingType === 'enabled' && !adaptive) {
    features.push(CLAUDE_OAUTH_BETA_INTERLEAVED);
  }
  if (adaptive && supportsMidConvoEffort(apiModel)) {
    features.push(CLAUDE_OAUTH_BETA_MID_CONVO_CONFIG, CLAUDE_OAUTH_BETA_THINKING_BINDING);
  }
  return [...new Set(features)];
}

export function buildClaudeOAuthHeaders(
  token: string,
  apiModel: string,
  thinking?: unknown,
): Record<string, string> {
  return {
    'Content-Type': 'application/json',
    'Accept': 'application/json',
    'Authorization': `Bearer ${token}`,
    'anthropic-version': '2023-06-01',
    'anthropic-beta': getClaudeOAuthBetas(apiModel, thinking).join(','),
    'user-agent': `claude-cli/${CLAUDE_CODE_VERSION}`,
    'x-app': 'cli',
    'anthropic-dangerous-direct-browser-access': 'true',
  };
}

export class ClaudeOAuthAdapter extends AnthropicAdapter {
  constructor(baseUrl: string, _apiKey = '') {
    super(baseUrl || 'https://api.anthropic.com/v1', '');
    this.provider = 'claude-oauth';
  }

  protected override buildHeaders(config?: Record<string, unknown>): Record<string, string> {
    const token = String((config as any)?.__oauthToken || '');
    const model = String((config as any)?.__oauthModel || '');
    return buildClaudeOAuthHeaders(token, model, (config as any)?.__oauthThinking);
  }

  override async *stream(
    model: string,
    messages: OpenAIMessage[],
    tools?: Record<string, unknown>,
    config?: Record<string, unknown>,
    signal?: AbortSignal,
    system?: string,
  ): AsyncGenerator<StreamChunk> {
    const sessionId = String(((config as any)?.providerOptions?.sessionId) ?? '');
    const blocks: StoredThinkingBlock[] = [];
    let thoughtText = '';
    let completed = false;
    const wrappedConfig: Record<string, unknown> = {
      ...(config || {}),
      onThinkingBlock: (block: StoredThinkingBlock) => { blocks.push(block); },
    };
    try {
      for await (const chunk of super.stream(model, messages, tools, wrappedConfig, signal, system)) {
        if (chunk.type === 'thought') thoughtText += chunk.content || '';
        yield chunk;
      }
      completed = true;
    } finally {
      if (completed && sessionId && blocks.length > 0) {
        saveThinkingResponse(sessionId, blocks, thoughtText);
      }
    }
  }

  protected override async fetchResponse(
    body: Record<string, unknown>,
    signal?: AbortSignal,
    _config?: Record<string, unknown>,
  ): Promise<Response> {
    const apiModel = String(body.model || '');
    const thinking = body.thinking;
    let token: string | null;
    try {
      token = await getClaudeOAuthAccessToken();
    } catch (err: any) {
      throw new Error(
        `[${this.provider}] API error 401: ${err.message} — run \`antigravity login\` to sign in again`,
      );
    }
    if (!token) {
      throw new Error(
        `[${this.provider}] API error 401: Not signed in — run \`antigravity login\` to sign in with Claude.`,
      );
    }

    const doFetch = (accessToken: string) => poolFetch(`${this.baseUrl}${this.endpointPath()}`, {
      method: 'POST',
      headers: buildClaudeOAuthHeaders(accessToken, apiModel, thinking),
      body: JSON.stringify(body),
      signal,
    });

    let response = await doFetch(token);
    let firstErrorText = '';
    if (response.status === 401 && !signal?.aborted) {
      // Token may have been revoked or expired early — force a refresh and retry once.
      firstErrorText = await response.text().catch(() => 'unknown');
      try {
        const refreshed = await getClaudeOAuthAccessToken({ forceRefresh: true });
        if (refreshed) {
          logger.info(`[${this.provider}] token rejected, refreshed and retrying`);
          token = refreshed;
          response = await doFetch(token);
          firstErrorText = '';
        }
      } catch (err: any) {
        logger.warn(`[${this.provider}] token refresh after 401 failed: ${err.message}`);
      }
    }
    if (!response.ok) {
      const err = firstErrorText || await response.text().catch(() => 'unknown');
      logger.debug(`[${this.provider}] rejected body`, {
        body: JSON.stringify(body).substring(0, 4000),
      });
      throw new Error(`[${this.provider}] API error ${response.status}: ${err}`);
    }
    return response;
  }

  protected override buildRequest(
    model: string,
    messages: OpenAIMessage[],
    tools?: Record<string, unknown>,
    config?: Record<string, unknown>,
  ): Record<string, unknown> {
    const requestedModel = (config as any)?.requestedModel as string | undefined;
    const { apiModel, effort: aliasEffort } = normalizeClaudeModel(model, requestedModel);
    const explicitEffort = (config as any)?.providerOptions?.openai?.reasoningEffort as string | undefined;
    // Legacy Antigravity aliases like `claude-opus-4-6-thinking` imply thinking;
    // default them to high effort when the request carries no explicit level.
    const thinkingAlias = /-thinking$/i.test(requestedModel || '') || /-thinking$/i.test(model || '');
    const effortRaw = aliasEffort || explicitEffort || (thinkingAlias ? 'high' : undefined);
    const adaptive = isAdaptiveThinkingModel(apiModel);

    const systemMessages = messages.filter(m => m.role === 'system');
    const nonSystemMessages = messages.filter(m => m.role !== 'system');
    const systemText = systemMessages
      .map(m => (typeof m.content === 'string' ? m.content : ''))
      .filter(Boolean)
      .join('\n');

    let maxTokens = typeof (config as any)?.maxTokens === 'number' && (config as any).maxTokens > 0
      ? (config as any).maxTokens as number
      : DEFAULT_MAX_TOKENS;
    const maxOutput = getMaxOutputTokens(apiModel);
    if (maxTokens > maxOutput) maxTokens = maxOutput;

    let thinking: Record<string, unknown> | null = null;
    let outputConfig: Record<string, unknown> | undefined;
    let blocksByIndex: Map<number, StoredThinkingBlock[]> | undefined;

    if (effortRaw) {
      const sessionKey = String(((config as any)?.providerOptions?.sessionId) ?? '');
      blocksByIndex = this.buildThinkingBlockMap(sessionKey, nonSystemMessages);
      if (this.canReplayThinking(nonSystemMessages, blocksByIndex)) {
        const effort = normalizeEffort(effortRaw);
        if (adaptive) {
          thinking = { type: 'adaptive', display: 'summarized' };
          outputConfig = { effort };
        } else {
          const budget = Math.max(1024, Math.min(16384, maxTokens - 1024));
          thinking = { type: 'enabled', budget_tokens: Math.min(budget, maxTokens - 1), display: 'summarized' };
          // Anthropic requires budget_tokens < max_tokens (and max_tokens <= the model cap).
          maxTokens = Math.min(maxOutput, Math.max(maxTokens, budget + 1024));
        }
      } else {
        logger.debug(`[${this.provider}] thinking replay unavailable for ${apiModel}; sending without thinking`);
      }
    }

    const body: Record<string, unknown> = {
      model: apiModel,
      max_tokens: maxTokens,
      stream: true,
      system: [
        { type: 'text', text: CLAUDE_CODE_IDENTITY },
        ...(systemText ? [{ type: 'text', text: systemText }] : []),
      ],
      messages: this.convertMessages(nonSystemMessages, thinking ? blocksByIndex : undefined),
    };

    if (tools && Object.keys(tools).length > 0) {
      body.tools = Object.entries(tools).map(([name, tool]: [string, any]) => ({
        name,
        description: tool.description || '',
        input_schema: tool.parameters || { type: 'object', properties: {} },
      }));
    }

    if (thinking) {
      body.thinking = thinking;
      if (outputConfig) body.output_config = outputConfig;
    } else if (supportsTemperatureForModel(apiModel)) {
      if ((config as any)?.temperature != null) body.temperature = (config as any).temperature;
      if ((config as any)?.topP != null) body.top_p = (config as any).topP;
    }
    if ((config as any)?.stopSequences?.length) body.stop_sequences = (config as any).stopSequences;

    return body;
  }

  /** Map assistant message index → signed thinking blocks from a previous response. */
  private buildThinkingBlockMap(
    sessionKey: string,
    messages: OpenAIMessage[],
  ): Map<number, StoredThinkingBlock[]> | undefined {
    if (!sessionKey) return undefined;
    const assistantIdxs: number[] = [];
    for (let i = 0; i < messages.length; i++) {
      if (messages[i].role === 'assistant') assistantIdxs.push(i);
    }
    if (assistantIdxs.length === 0) return undefined;

    const map = new Map<number, StoredThinkingBlock[]>();
    let matched = 0;
    for (const idx of assistantIdxs) {
      const blocks = findThinkingBlocksForText(sessionKey, messages[idx].reasoning_content);
      if (blocks && blocks.length > 0) {
        map.set(idx, blocks);
        matched++;
      }
    }
    if (matched === assistantIdxs.length) return map;

    // Fallback: the engine's reasoning store (30-min TTL) may have evicted the
    // thought text before this turn while our block store still has it. If the
    // number of stored responses matches the number of assistant messages
    // exactly (no missing/extra turns), align them positionally.
    const responses = getThinkingResponses(sessionKey);
    if (responses.length === assistantIdxs.length) {
      for (let i = 0; i < assistantIdxs.length; i++) {
        const idx = assistantIdxs[i];
        if (map.has(idx)) continue;
        const blocks = responses[i].blocks;
        if (blocks && blocks.length > 0) {
          map.set(idx, blocks);
          matched++;
        }
      }
      if (matched === assistantIdxs.length) return map;
    }
    return map;
  }

  /**
   * Anthropic requires every assistant message that precedes tool results to
   * start with a signed thinking block when thinking is enabled. If we cannot
   * replay all of them (e.g. conversation started before sign-in, proxy
   * restarted mid-conversation, or compaction rewrote history), send the
   * request without thinking instead of getting a 400.
   */
  private canReplayThinking(
    messages: OpenAIMessage[],
    blocksByIndex?: Map<number, StoredThinkingBlock[]>,
  ): boolean {
    for (let i = 0; i < messages.length; i++) {
      const m = messages[i];
      if (m.role === 'assistant' && m.tool_calls && m.tool_calls.length > 0) {
        const blocks = blocksByIndex?.get(i);
        if (!blocks || blocks.length === 0) return false;
        const valid = blocks.some(b =>
          b.type === 'redacted_thinking' ? !!b.data : !!b.signature,
        );
        if (!valid) return false;
      }
    }
    return true;
  }
}
