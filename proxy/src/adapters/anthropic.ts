import { logger } from '../logger.js';
import type { OpenAIMessage } from '../mapper.js';
import type { StreamChunk, ModelAdapter } from './types.js';
import { poolFetch } from '../http-pool.js';
import { parseToolArgs } from '../utils/parse-tool-args.js';
import type { StoredThinkingBlock } from '../thinking-store.js';

export class AnthropicAdapter implements ModelAdapter {
  provider = 'anthropic';
  protected baseUrl: string;
  protected apiKey: string;

  constructor(baseUrl: string, apiKey: string) {
    this.baseUrl = baseUrl.replace(/\/+$/, '');
    this.apiKey = apiKey;
  }

  /** Endpoint path — '/messages' for Anthropic and compatible gateways. */
  protected endpointPath(): string {
    return '/messages';
  }

  /** Request headers. Overridden by gateway adapters (Bearer + session). */
  protected buildHeaders(_config?: Record<string, unknown>): Record<string, string> {
    return {
      'Content-Type': 'application/json',
      'x-api-key': this.apiKey,
      'anthropic-version': '2023-06-01',
    };
  }

  /**
   * Thinking budget for `thinking: { type: 'enabled', budget_tokens }`.
   * Returns null when thinking should be off. Overridden by gateway adapters
   * that always run maximum thinking.
   */
  protected thinkingBudget(maxTokens: number, config?: Record<string, unknown>): number | null {
    const providerOptions = (config as any)?.providerOptions;
    const reasoningEffort: string | undefined = providerOptions?.openai?.reasoningEffort;
    if (!reasoningEffort) return null;
    // Approximate budget_tokens by effort level. Anthropic requires
    // budget_tokens >= 1024, and <= max_tokens.
    const budgetByLevel: Record<string, number> = {
      low: Math.min(2048, maxTokens - 1),
      medium: Math.min(8192, maxTokens - 1),
      high: Math.min(16384, maxTokens - 1),
    };
    const budget = budgetByLevel[reasoningEffort] ?? Math.min(8192, maxTokens - 1);
    // Ensure we respect Anthropic's minimum (1024) and stay below max_tokens.
    return Math.max(1024, budget);
  }

  async *stream(
    model: string,
    messages: OpenAIMessage[],
    tools?: Record<string, unknown>,
    config?: Record<string, unknown>,
    signal?: AbortSignal,
    system?: string,
  ): AsyncGenerator<StreamChunk> {
    // If system instruction provided and no system message exists, prepend it
    const finalMessages = system && !messages.some(m => m.role === 'system')
      ? [{ role: 'system' as const, content: system }, ...messages]
      : messages;
    const body = this.buildRequest(model, finalMessages, tools, config);
    const response = await this.fetchResponse(body, signal, config);

    const reader = response.body!.getReader();
    const decoder = new TextDecoder();
    let buffer = '';
    // B10: track per-block state in a Map keyed by event.index so that
    // multiple parallel tool_use blocks in the same response don't overwrite
    // each other. Anthropic's SSE protocol assigns a unique `index` to each
    // content_block_start/delta/stop triplet.
    const toolBlocks = new Map<number, { name: string; args: string }>();
    // Thinking/redacted_thinking blocks, keyed by index, so their signatures
    // can be handed back to subclasses (Claude OAuth needs them for replay).
    const thinkingBlocks = new Map<number, StoredThinkingBlock>();
    // Diagnostics: when the stream ends without yielding any content, record
    // the event histogram + stop_reason so an "empty response" is diagnosable.
    const eventCounts: Record<string, number> = {};
    let lastStopReason: string | undefined;
    let lastRefusalDetail: string | undefined;
    let yieldedContent = false;

    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        const lines = buffer.split('\n');
        buffer = lines.pop() || '';
        for (const line of lines) {
          const trimmed = line.trim();
          if (trimmed.startsWith('event: ')) continue;
          if (!trimmed.startsWith('data: ')) continue;
          const data = trimmed.slice(6).trim();
          if (data === '[DONE]') { yield { type: 'done' }; return; }
          let event: any;
          try { event = JSON.parse(data); } catch { continue; }
          eventCounts[String(event?.type ?? '?')] = (eventCounts[String(event?.type ?? '?')] ?? 0) + 1;

          if (event.type === 'error') {
            const message = event.error?.message || event.message || 'stream error';
            throw new Error(`[${this.provider}] stream error: ${message}`);
          }
          if (event.type === 'message_delta' && event.delta?.stop_reason) {
            lastStopReason = String(event.delta.stop_reason);
            const details = event.delta.stop_details;
            if (details?.type === 'refusal' || details?.category || details?.explanation) {
              lastRefusalDetail = [details.category, details.explanation].filter(Boolean).join(': ');
            }
          }

          if (event.type === 'content_block_start') {
            const cb = event.content_block;
            if (cb?.type === 'thinking' && typeof event.index === 'number') {
              thinkingBlocks.set(event.index, {
                type: 'thinking',
                thinking: cb.thinking || '',
                signature: cb.signature || '',
              });
              if (cb.thinking) {
                yield { type: 'thought', content: cb.thinking };
              }
            }
            if (cb?.type === 'redacted_thinking' && typeof event.index === 'number') {
              thinkingBlocks.set(event.index, {
                type: 'redacted_thinking',
                data: cb.data || '',
              });
              yield { type: 'thought', content: '[Reasoning redacted]' };
            }
            if (cb?.type === 'tool_use' && typeof event.index === 'number') {
              toolBlocks.set(event.index, {
                name: cb.name || '',
                args: '',
              });
            }
          }
          if (event.type === 'content_block_delta') {
            const delta = event.delta;
            if ((delta?.type === 'thinking_delta' || delta?.type === 'thinking') && typeof delta.thinking === 'string') {
              if (typeof event.index === 'number') {
                const block = thinkingBlocks.get(event.index);
                if (block) block.thinking = (block.thinking || '') + delta.thinking;
              }
              if (delta.thinking) yield { type: 'thought', content: delta.thinking };
            }
            if (delta?.type === 'signature_delta' && typeof delta.signature === 'string' && typeof event.index === 'number') {
              const block = thinkingBlocks.get(event.index);
              if (block) block.signature = (block.signature || '') + delta.signature;
            }
            if (delta?.text) {
              yieldedContent = true;
              yield { type: 'text', content: delta.text };
            }
            if (delta?.partial_json && typeof event.index === 'number') {
              const block = toolBlocks.get(event.index);
              if (block) block.args += delta.partial_json;
            }
          }
          if (event.type === 'content_block_stop') {
            if (typeof event.index === 'number') {
              const thinking = thinkingBlocks.get(event.index);
              if (thinking) {
                const onThinkingBlock = (config as any)?.onThinkingBlock;
                if (typeof onThinkingBlock === 'function') {
                  onThinkingBlock(thinking);
                }
                thinkingBlocks.delete(event.index);
              }
              const block = toolBlocks.get(event.index);
              if (block) {
                yieldedContent = true;
                yield { type: 'tool-call', name: block.name, args: this.parseToolArgs(block.args) };
                toolBlocks.delete(event.index);
              }
            }
          }
        }
      }
    } finally {
      reader.releaseLock();
    }
    if (yieldedContent && lastStopReason === 'max_tokens') yield { type: 'done', finishReason: 'MAX_TOKENS' };
    if (!yieldedContent) {
      logger.warn(`[${this.provider}] stream ended with no -> text/tool content`, {
        model,
        stopReason: lastStopReason,
        events: eventCounts,
      });
      // Safety refusals come back as a content-free stream with
      // stop_reason=refusal. Surface an error so the router can fail over
      // instead of returning an empty response the client loops on.
      if (lastStopReason === 'refusal') {
        const detail = lastRefusalDetail ? ` (${lastRefusalDetail})` : '';
        throw new Error(`[${this.provider}] model refused (stop_reason=refusal)${detail}`);
      }
    }
  }

  protected buildRequest(
    model: string,
    messages: OpenAIMessage[],
    tools?: Record<string, unknown>,
    config?: Record<string, unknown>,
  ): Record<string, unknown> {
    const systemMessages = messages.filter(m => m.role === 'system');
    const nonSystemMessages = messages.filter(m => m.role !== 'system');

    const maxTokens = (config?.maxTokens as number) || 4096;
    const body: Record<string, unknown> = {
      model,
      max_tokens: maxTokens,
      stream: true,
      messages: this.convertMessages(nonSystemMessages),
    };
    if (systemMessages.length > 0) {
      body.system = systemMessages.map(m => m.content).join('\n');
    }
    if (tools && Object.keys(tools).length > 0) {
      (body as any).tools = Object.entries(tools).map(([name, tool]: [string, any]) => ({
        name,
        description: tool.description || '',
        input_schema: tool.parameters || { type: 'object', properties: {} },
      }));
    }

    // A3: translate OpenAI-style `reasoningEffort` to Anthropic's `thinking`.
    // Antigravity sets providerOptions.openai.reasoningEffort = 'low'|'medium'|'high'
    // when the user wants visible chain-of-thought. Anthropic uses a different
    // shape: `thinking: { type: 'enabled', budget_tokens: N }`.
    const budget = this.thinkingBudget(maxTokens, config);
    if (budget != null) {
      (body as any).thinking = { type: 'enabled', budget_tokens: budget };
    } else {
      // Anthropic rejects temperature/top_p alongside thinking — only send
      // them for non-reasoning requests.
      if (config?.temperature != null) body.temperature = config.temperature;
      if (config?.topP != null) body.top_p = config.topP;
    }
    if ((config as any)?.stopSequences?.length) body.stop_sequences = (config as any).stopSequences;

    return body;
  }

  protected convertMessages(
    messages: OpenAIMessage[],
    thinkingBlocks?: Map<number, StoredThinkingBlock[]>,
  ): any[] {
    const result: any[] = [];
    // Anthropic requires all tool_result blocks for a turn in a single user
    // message; consecutive OpenAI `tool` messages are merged into it.
    let pendingToolResultUser: { role: 'user'; content: any[] } | null = null;
    for (let i = 0; i < messages.length; i++) {
      const m = messages[i];
      if (m.role === 'tool') {
        const block = {
          type: 'tool_result',
          tool_use_id: m.tool_call_id || '',
          content: typeof m.content === 'string' ? m.content : '',
        };
        if (pendingToolResultUser) {
          pendingToolResultUser.content.push(block);
        } else {
          pendingToolResultUser = { role: 'user', content: [block] };
          result.push(pendingToolResultUser);
        }
        continue;
      }
      pendingToolResultUser = null;
      if (m.tool_calls && m.tool_calls.length > 0) {
        const content: any[] = [];
        const thinking = thinkingBlocks?.get(i);
        if (thinking && thinking.length > 0) {
          content.push(...thinking.map(b => this.toAnthropicThinkingBlock(b)));
        }
        if (m.content) {
          if (typeof m.content === 'string') {
            if (m.content) content.push({ type: 'text', text: m.content });
          } else if (Array.isArray(m.content)) {
            for (const p of m.content) {
              if (p.type === 'text' && p.text) content.push({ type: 'text', text: p.text });
            }
          }
        }
        for (const tc of m.tool_calls) {
          content.push({
            type: 'tool_use',
            id: tc.id,
            name: tc.function.name,
            input: this.parseToolArgs(tc.function.arguments),
          });
        }
        result.push({ role: 'assistant', content });
      } else if (Array.isArray(m.content)) {
        const blocks: any[] = [];
        const thinking = thinkingBlocks?.get(i);
        if (thinking && thinking.length > 0) {
          blocks.push(...thinking.map(b => this.toAnthropicThinkingBlock(b)));
        }
        for (const p of m.content) {
          if (p.type === 'image_url' && p.image_url?.url) {
            const url = p.image_url.url;
            const m2 = url.match(/^data:([^;]+);base64,(.+)$/);
            if (m2) {
              blocks.push({ type: 'image', source: { type: 'base64', media_type: m2[1], data: m2[2] } });
            } else if (/^(https?:|file:)/i.test(url)) {
              blocks.push({ type: 'image', source: { type: 'url', url } });
            }
          } else if (p.type === 'text' && p.text) {
            blocks.push({ type: 'text', text: p.text });
          } else if (typeof p === 'string') {
            blocks.push({ type: 'text', text: p });
          }
        }
        if (blocks.length > 0) { result.push({ role: m.role as string, content: blocks }); continue; }
      } else {
        const thinking = thinkingBlocks?.get(i);
        if (thinking && thinking.length > 0 && m.content) {
          const blocks = thinking.map(b => this.toAnthropicThinkingBlock(b));
          blocks.push({ type: 'text', text: typeof m.content === 'string' ? m.content : '' });
          result.push({ role: m.role as string, content: blocks });
          continue;
        }
        result.push({ role: m.role as string, content: typeof m.content === 'string' ? m.content : '' });
      }
    }
    return result;
  }

  protected toAnthropicThinkingBlock(b: StoredThinkingBlock): any {
    if (b.type === 'redacted_thinking') {
      return { type: 'redacted_thinking', data: b.data || '' };
    }
    return { type: 'thinking', thinking: b.thinking || '', signature: b.signature || '' };
  }

  protected async fetchResponse(body: Record<string, unknown>, signal?: AbortSignal, config?: Record<string, unknown>): Promise<Response> {
    const response = await poolFetch(`${this.baseUrl}${this.endpointPath()}`, {
      method: 'POST',
      headers: this.buildHeaders(config),
      body: JSON.stringify(body),
      signal,
    });
    if (!response.ok) {
      const err = await response.text().catch(() => 'unknown');
      logger.debug(`[${this.provider}] rejected body`, {
        body: JSON.stringify(body).substring(0, 4000),
      });
      throw new Error(`[${this.provider}] API error ${response.status}: ${err}`);
    }
    return response;
  }

  private parseToolArgs(raw: string): Record<string, unknown> {
    return parseToolArgs(raw);
  }
}
