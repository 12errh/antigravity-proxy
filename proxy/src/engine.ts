import fs from 'fs';
import path from 'path';
import { createHash } from 'crypto';
import { config } from './config.js';
import { logger } from './logger.js';
import { USER_DATA_DIR } from './data-paths.js';
import { Router } from './router.js';
import { modelResolver } from './models.js';
import { reload as reloadReasoningEffort } from './reasoning-effort.js';
import { ANTIGRAVITY_CONTEXT } from './antigravity-context.js';
import { registerBuiltinPlugins } from './plugins/builtin-plugins.js';
import { toolCapabilityRegistry } from './tool-capabilities.js';
import { normalizeToolCall } from './tool-normalizer.js';
import type { MappedRequest } from './mapper.js';
import type { OpenAIMessage } from './mapper.js';

// Ensure built-in plugins are registered at module load time
registerBuiltinPlugins();

export function extractConvId(requestId: string): string {
  const parts = requestId?.split('/') || [];
  return parts.length >= 2 ? parts.slice(0, 2).join('/') : requestId;
}

interface ReasoningEntry {
  /** One item per reply, oldest first. `key` identifies the reply the thought belongs to. */
  data: { thought: string; key: string }[];
  timestamp: number;
}

const REASONING_TTL_MS = 30 * 60 * 1000; // 30 minutes in memory; the files below outlive it
const REASONING_MAX_SIZE = 1000;
const REASONING_DIR = path.join(USER_DATA_DIR, 'reasoning');
const REASONING_FILE_TTL_MS = 7 * 24 * 60 * 60 * 1000;

function reasoningFile(convId: string): string {
  return path.join(REASONING_DIR, `${createHash('sha256').update(String(convId)).digest('hex')}.jsonl`);
}

function replyKey(text: string, toolNames: string[]): string {
  return createHash('sha256').update(JSON.stringify([text.replace(/\s+/g, ' ').trim(), toolNames])).digest('hex').slice(0, 16);
}

/** Entry from memory, or from disk after a restart or a long pause. */
function loadReasoning(convId: string): ReasoningEntry | undefined {
  const cached = reasoningStore.get(convId);
  if (cached) return cached;
  let raw: string;
  try { raw = fs.readFileSync(reasoningFile(convId), 'utf-8'); } catch { return undefined; }
  const data = raw.split('\n').flatMap(line => {
    try { return [JSON.parse(line)]; } catch { return []; } // blank or half-written line
  });
  const entry = { data, timestamp: Date.now() };
  reasoningStore.set(convId, entry);
  return entry;
}

function deleteOldReasoningFiles(): void {
  try {
    for (const name of fs.readdirSync(REASONING_DIR)) {
      const file = path.join(REASONING_DIR, name);
      if (Date.now() - fs.statSync(file).mtimeMs > REASONING_FILE_TTL_MS) fs.unlinkSync(file);
    }
  } catch { /* nothing saved yet */ }
}

export const reasoningStore = new Map<string, ReasoningEntry>();

export function cleanupReasoningStore(): void {
  const now = Date.now();
  for (const [key, entry] of reasoningStore) {
    if (now - entry.timestamp > REASONING_TTL_MS) {
      reasoningStore.delete(key);
    }
  }

  // Enforce max size (delete oldest)
  if (reasoningStore.size > REASONING_MAX_SIZE) {
    const entries = Array.from(reasoningStore.entries())
      .sort((a, b) => a[1].timestamp - b[1].timestamp);
    const toDelete = entries.slice(0, entries.length - REASONING_MAX_SIZE);
    for (const [key] of toDelete) {
      reasoningStore.delete(key);
    }
  }
}

/** Record the thinking behind a reply, identified by the reply's text and tool calls. */
export function saveReasoning(convId: string, thought: string, text = '', toolNames: string[] = []): void {
  cleanupReasoningStore();
  const item = { thought, key: replyKey(text, toolNames) };
  const entry = loadReasoning(convId) || { data: [], timestamp: 0 };
  entry.data.push(item);
  entry.timestamp = Date.now();
  reasoningStore.set(convId, entry);
  try {
    fs.mkdirSync(REASONING_DIR, { recursive: true, mode: 0o700 });
    fs.appendFileSync(reasoningFile(convId), JSON.stringify(item) + '\n', { mode: 0o600 });
  } catch (err: any) {
    logger.warn(`[reasoning] could not save to disk: ${err.message}`);
  }
}

/**
 * Put saved thinking back on the replies it came from. Walks both lists from the
 * newest, so replies without thinking, aborted ones and rewinds shift nothing.
 */
export function injectReasoning(messages: OpenAIMessage[], convId: string): void {
  const data = loadReasoning(convId)?.data || [];
  let end = data.length;
  let replies = 0;
  let matched = 0;
  for (let i = messages.length - 1; i >= 0; i--) {
    const msg = messages[i];
    if (msg.role !== 'assistant') continue;
    replies++;
    const text = typeof msg.content === 'string' ? msg.content : '';
    const key = replyKey(text, (msg.tool_calls || []).map(tc => tc.function.name));
    let at = end - 1;
    while (at >= 0 && data[at].key !== key) at--;
    if (at >= 0) {
      end = at;
      matched++;
      if (data[at].thought) msg.reasoning_content = data[at].thought;
    }
    // Some reasoning models reject assistant messages without this field.
    if (!msg.reasoning_content) msg.reasoning_content = text || ' ';
  }
  if (replies > 0) logger.info(`[reasoning] matched ${matched}/${replies} replies`);
}

let router: Router;

export function getRouter(): Router {
  if (!router) {
    router = new Router(config.providers, modelResolver, { retries: config.retries, backoffMs: config.backoffMs });
  }
  return router;
}

export function reloadRouter(): void {
  config.reload();
  if (router) {
    router.updateProviders(config.providers, { retries: config.retries, backoffMs: config.backoffMs });
  }
  modelResolver.reload();
  reloadReasoningEffort();
  logger.info('[engine] Router, config, and model maps reloaded');
}

/**
 * Normalize a tool call from an external LLM (param names, types, defaults)
 * against the tools declared in the SAME request. The registry is global and
 * swarm agents stream concurrently, so re-register right before use: another
 * request may have replaced its contents since this one started.
 *
 * toolAction/toolSummary are kept when the request declares them; Antigravity
 * rejects calls that omit them. Undeclared params are still dropped.
 */
export function normalizeToolArgs(
  args: Record<string, unknown>,
  toolName: string,
  tools: MappedRequest['tools'],
): Record<string, unknown> {
  toolCapabilityRegistry.setDynamicTools(tools);
  const result = normalizeToolCall(toolName, args);
  if (result.warnings) {
    logger.info(`[normalizer] ${result.warnings.join('; ')}`);
  }
  return result.args;
}

export type StreamResponseChunk =
  | { type: 'done'; finishReason?: string }
  | { type: 'text'; content: string; provider?: string; resolvedModel?: string; sessionId?: string }
  | { type: 'thought'; content: string; provider?: string; resolvedModel?: string; sessionId?: string }
  | { type: 'tool-call'; name: string; args: Record<string, unknown>; provider?: string; resolvedModel?: string }
  | { type: 'attempt'; provider: string; resolvedModel: string; attempt: number; status: string; fallback?: boolean };

export async function* streamResponse(
  mapped: MappedRequest,
  modelId?: string,
  abortSignal?: AbortSignal,
): AsyncGenerator<StreamResponseChunk> {
  const model = modelId || 'default';
  const r = getRouter();
  const providerIds = config.providerPriority;

    logger.info(`Intercept: ${model}`, {
      messageCount: mapped.messages.length,
      hasTools: !!mapped.tools && Object.keys(mapped.tools).length > 0,
      hasSystem: !!mapped.system,
      contextStripMode: config.contextStripMode,
    });

  try {
    const gen = r.execute(providerIds, model, mapped.messages, mapped.tools as any, {
      maxTokens: mapped.maxTokens,
      temperature: mapped.temperature,
      topP: mapped.topP,
      stopSequences: mapped.stopSequences,
      providerOptions: mapped.providerOptions,
      requestTimeoutMs: config.requestTimeoutMs,
      requestedModel: model,
    }, abortSignal, mapped.system);

    for await (const chunk of gen) {
      const prov = (chunk as any).provider;
      const rmodel = (chunk as any).resolvedModel;
      const sid = (chunk as any).sessionId as string | undefined;
      if (chunk.type === 'text') {
        yield { type: 'text', content: chunk.content || '', provider: prov, resolvedModel: rmodel, sessionId: sid };
      } else if (chunk.type === 'thought') {
        yield { type: 'thought', content: chunk.content || '', provider: prov, resolvedModel: rmodel, sessionId: sid };
      } else if (chunk.type === 'tool-call') {
        const toolName = chunk.name || 'unknown';
        yield { type: 'tool-call', name: toolName, args: normalizeToolArgs(chunk.args || {}, toolName, mapped.tools), provider: prov, resolvedModel: rmodel };
      } else if (chunk.type === 'done') {
        yield { type: 'done', finishReason: chunk.finishReason };
      } else if (chunk.type === 'attempt') {
        // A4: surface router's attempt events to the dashboard so failover
        // telemetry is visible. The downstream consumer in index.ts already
        // handles 'attempt' chunks — it was just never receiving them.
        yield {
          type: 'attempt',
          provider: prov || '',
          resolvedModel: rmodel || '',
          attempt: (chunk as any).attempt ?? 1,
          status: (chunk as any).status || 'trying',
          fallback: (chunk as any).fallback,
        };
      } else if (chunk.type === 'error') {
        throw new Error(chunk.content || 'router error');
      }
    }
  } catch (err: any) {
    logger.error(`[engine] stream error`, { error: err.message });
    throw err;
  }
}

export async function generateResponse(
  mapped: MappedRequest,
  modelId?: string,
): Promise<{ text: string; finishReason: string | null }> {
  const model = modelId || 'default';
  const r = getRouter();
  const providerIds = config.providerPriority;

  try {
    const gen = r.execute(providerIds, model, mapped.messages, mapped.tools as any, {
      maxTokens: mapped.maxTokens,
      temperature: mapped.temperature,
      topP: mapped.topP,
      stopSequences: mapped.stopSequences,
      providerOptions: mapped.providerOptions,
      requestedModel: model,
    }, undefined, mapped.system);

    let text = '';
    for await (const chunk of gen) {
      if (chunk.type === 'text') text += chunk.content || '';
      if (chunk.type === 'error') throw new Error(chunk.content);
    }
    return { text, finishReason: 'STOP' };
  } catch (err: any) {
    logger.error(`[engine] generate error`, { error: err.message });
    return { text: `Error: ${err.message}`, finishReason: 'ERROR' };
  }
}

// Auto-cleanup every 5 minutes
setInterval(cleanupReasoningStore, 5 * 60 * 1000).unref();
deleteOldReasoningFiles();
setInterval(deleteOldReasoningFiles, 24 * 60 * 60 * 1000).unref();
