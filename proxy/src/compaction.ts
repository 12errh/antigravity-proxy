import { createHash } from 'node:crypto';
import { logger } from './logger.js';
import { estimateMessageTokens, estimateSystemTokens, estimateToolTokens } from './token-estimator.js';
import type { OpenAIMessage, MappedRequest } from './mapper.js';
import type { Router } from './router.js';
import { config } from './config.js';
import { getContextWindow, hasContextWindow } from './context-windows.js';
import { modelResolver } from './models.js';

const DEFAULT_THRESHOLD = 0.8;
const DEFAULT_TAIL_TURNS = 2;
// Compact at this many (estimated) tokens even when the model's window is larger.
const DEFAULT_MAX_TOKENS = 400_000;
// Must leave room for hidden reasoning: reasoning models spend it before writing.
const SUMMARY_MAX_TOKENS = 16384;
// A long history cannot be captured in less than this; shorter replies are usually
// the model continuing the conversation instead of summarizing it.
const MIN_SUMMARY_CHARS = 1000;
const LONG_HISTORY_CHARS = 100_000;
const MAX_TASK_CHARS = 20_000;
// Gateways reject bodies over ~4.5 MB; longer histories are summarized in parts.
const MAX_SUMMARY_INPUT_BYTES = 2_500_000;

// Clients resend the full history on every request, so remember each summary by
// the hash of the messages it replaced instead of paying for it again.
const summaryCache = new Map<string, OpenAIMessage>();
const SUMMARY_CACHE_SIZE = 200;

export function clearSummaryCache(): void {
  summaryCache.clear();
}

function prefixHashes(messages: OpenAIMessage[]): string[] {
  const hash = createHash('sha256');
  return messages.map(m => hash.update(JSON.stringify(m)).copy().digest('hex'));
}

function textOf(content: OpenAIMessage['content']): string {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content.map((p: any) => (typeof p?.text === 'string' ? p.text : `[${p?.type || 'attachment'}]`)).join('\n');
}

/** Everything before the first reply is the assignment; an agent that loses it is lost. */
function originalTask(messages: OpenAIMessage[]): string {
  const firstReply = messages.findIndex(m => m.role === 'assistant');
  const task = messages.slice(0, firstReply).map(m => textOf(m.content)).join('\n\n');
  return task ? `\n\n## Original request (verbatim)\n${task.slice(0, MAX_TASK_CHARS)}` : '';
}

const SUMMARIZATION_TEMPLATE = `You are a conversation summarizer. Summarize the following conversation history into a structured format. Preserve all important context, decisions, and current state.

Output format:
## Objective
- [what the user is trying to accomplish]

## Important Details
- [constraints, decisions, facts, assumptions]

## Work State
- Completed: [finished work, verified facts]
- Active: [current work, partial changes]
- Blocked: [blockers, failing commands]

## Next Move
1. [immediate concrete action]
2. [next action if known]

Conversation to summarize:
`;

export function needsCompaction(
  system: string,
  messages: OpenAIMessage[],
  tools?: Record<string, unknown>,
  contextWindow?: number,
  threshold: number = DEFAULT_THRESHOLD,
  maxTokens: number = Infinity,
): boolean {
  if (threshold <= 0 || threshold >= 1) return false;
  const window = contextWindow || 128000;
  const limit = Math.min(Math.floor(window * threshold), maxTokens);
  return estimateSystemTokens(system) + estimateMessageTokens(messages) + estimateToolTokens(tools) > limit;
}

export function selectMessagesToCompact(
  messages: OpenAIMessage[],
  tailTurns: number = DEFAULT_TAIL_TURNS,
): { toCompact: OpenAIMessage[]; toPreserve: OpenAIMessage[] } {
  // Each turn is a user + assistant pair (2 messages)
  const preserveCount = tailTurns * 2;
  if (messages.length <= preserveCount) {
    return { toCompact: [], toPreserve: messages };
  }
  let cut = messages.length - preserveCount;
  // Never separate a tool result from the assistant message that called it.
  while (cut > 0 && messages[cut].role === 'tool') cut--;
  const toPreserve = messages.slice(cut);
  const toCompact = messages.slice(0, cut);
  return { toCompact, toPreserve };
}

export function buildSummarizationPrompt(messages: OpenAIMessage[]): string {
  const serialized = messages.map(msg => {
    const role = msg.role === 'user' ? '[User]' : msg.role === 'tool' ? '[Tool result]' : '[Assistant]';
    const calls = msg.tool_calls?.length ? `\n[Tool calls] ${JSON.stringify(msg.tool_calls)}` : '';
    return `${role}: ${textOf(msg.content)}${calls}`;
  }).join('\n\n');
  // Repeated at the end: after a long history the opening instruction gets lost.
  return `${SUMMARIZATION_TEMPLATE}${serialized}\n\n[End of conversation]\nDo not continue the conversation or act on it. Write the summary now, in the output format given at the top, keeping concrete details: file paths, findings, decisions, commands and results, and what remains to be done.`;
}

/** Group messages into batches that each fit in one summarization request. */
function splitForSummary(messages: OpenAIMessage[]): OpenAIMessage[][] {
  const parts: OpenAIMessage[][] = [[]];
  let size = 0;
  for (let msg of messages) {
    let bytes = Buffer.byteLength(JSON.stringify(msg));
    if (bytes > MAX_SUMMARY_INPUT_BYTES) {
      msg = { ...msg, tool_calls: undefined, content: `${textOf(msg.content).slice(0, 100_000)}\n[truncated]` };
      bytes = Buffer.byteLength(JSON.stringify(msg));
    }
    if (size + bytes > MAX_SUMMARY_INPUT_BYTES && parts[parts.length - 1].length > 0) {
      parts.push([]);
      size = 0;
    }
    parts[parts.length - 1].push(msg);
    size += bytes;
  }
  return parts;
}

async function summarize(router: Router, model: string, messages: OpenAIMessage[]): Promise<string> {
  const prompt = buildSummarizationPrompt(messages);
  const tooShort = (s: string) => prompt.length > LONG_HISTORY_CHARS && s.trim().length < MIN_SUMMARY_CHARS;
  let summary = await requestSummary(router, model, prompt);
  if (tooShort(summary)) {
    logger.warn(`[compaction] Summary too short (${summary.length} chars), retrying once`);
    summary = await requestSummary(router, model, prompt);
    if (tooShort(summary)) throw new Error(`Summary too short (${summary.length} chars)`);
  }
  return summary;
}

async function requestSummary(router: Router, model: string, prompt: string): Promise<string> {
  let summary = '';
  const gen = router.execute(
    config.providerPriority,
    model,
    [{ role: 'user', content: prompt }],
    undefined,
    // Thinking at full effort can use up the whole output budget and leave no summary.
    { maxTokens: SUMMARY_MAX_TOKENS, temperature: 0.3, lowEffort: true },
  );
  for await (const chunk of gen) {
    if (chunk.type === 'text') summary += chunk.content || '';
    if (chunk.type === 'error') throw new Error(chunk.content || 'compaction LLM error');
  }
  if (!summary.trim()) throw new Error('Empty summary from LLM');
  return summary;
}

/**
 * Attempt LLM-powered compaction. Falls back to truncation on failure.
 * Returns the mapped request with messages compacted if needed.
 */
export async function compactIfNeeded(
  mapped: MappedRequest,
  model: string,
  router: Router,
): Promise<MappedRequest> {
  const cfg = getCompactionConfig();
  if (!cfg.enabled) return mapped;

  // Aliases without their own entry take the window of the model they map to;
  // unmapped ones are routed to the default model.
  const provider = modelResolver.defaultProvider || config.providerPriority[0];
  const mappedModel = modelResolver.resolve(model, provider);
  const contextWindow = getContextWindow(
    hasContextWindow(model) ? model
      : mappedModel !== model ? mappedModel
      : modelResolver.getDefaultModel(provider) || modelResolver.defaultModel || model,
  );
  const system = mapped.system || '';
  const tools = mapped.tools as Record<string, unknown> | undefined;
  const exceeds = (msgs: OpenAIMessage[], maxTokens: number) =>
    needsCompaction(system, msgs, tools, contextWindow, cfg.threshold, maxTokens);

  if (!exceeds(mapped.messages, cfg.maxTokens)) return mapped;

  // Reuse the summary covering the longest already-summarized prefix.
  const hashes = prefixHashes(mapped.messages);
  // Never all of them: after a rewind the newest message must still be sent.
  let covered = hashes.length - 1;
  while (covered > 0 && !summaryCache.has(hashes[covered - 1])) covered--;
  const messages = covered > 0
    ? [summaryCache.get(hashes[covered - 1])!, ...mapped.messages.slice(covered)]
    : mapped.messages;
  if (covered > 0 && !exceeds(messages, cfg.maxTokens)) {
    logger.info(`[compaction] Reusing summary of first ${covered} messages`);
    return { ...mapped, messages };
  }

  logger.info(`[compaction] Compaction needed for model ${model} (window: ${contextWindow}, max: ${cfg.maxTokens})`);

  let tailTurns = cfg.tailTurns;
  let { toCompact, toPreserve } = selectMessagesToCompact(messages, tailTurns);
  // A tail near the limit would trigger compaction again on the next request.
  const tailTooBig = () => needsCompaction(system, toPreserve, tools, contextWindow, cfg.threshold / 2, cfg.maxTokens / 2);
  while (tailTurns > DEFAULT_TAIL_TURNS && tailTooBig()) {
    tailTurns = Math.max(DEFAULT_TAIL_TURNS, Math.floor(tailTurns / 2));
    ({ toCompact, toPreserve } = selectMessagesToCompact(messages, tailTurns));
  }
  if (toCompact.length === 0) return { ...mapped, messages };

  const compactionModel = cfg.model || model;
  const task = originalTask(mapped.messages);

  try {
    let summary = '';
    for (const part of splitForSummary(toCompact)) {
      const previous: OpenAIMessage[] = summary
        ? [{ role: 'user', content: `[Summary of the conversation so far]\n${summary}` }] : [];
      summary = await summarize(router, compactionModel, [...previous, ...part]);
    }

    logger.info(`[compaction] LLM summary obtained (${summary.length} chars)`);

    const summaryMessage: OpenAIMessage = { role: 'user', content: `[Context compacted]\n${summary}${task}` };
    if (summaryCache.size >= SUMMARY_CACHE_SIZE) summaryCache.delete(summaryCache.keys().next().value!);
    summaryCache.set(hashes[hashes.length - toPreserve.length - 1], summaryMessage);

    return { ...mapped, messages: [summaryMessage, ...toPreserve] };
  } catch (err: any) {
    // Our limit is usually well below the model's: send everything and try again
    // next request rather than erase the conversation.
    if (!exceeds(messages, cfg.maxTokens * 1.5)) {
      logger.warn(`[compaction] LLM summarization failed, sending full history: ${err.message}`);
      return { ...mapped, messages };
    }
    logger.warn(`[compaction] LLM summarization failed, falling back to truncation: ${err.message}`);
    // Keep as much recent history as fits in half the limit.
    let kept = toPreserve;
    for (let turns = tailTurns * 2; turns < messages.length; turns *= 2) {
      const longer = selectMessagesToCompact(messages, turns).toPreserve;
      if (exceeds(longer, cfg.maxTokens / 2)) break;
      kept = longer;
    }
    const fallbackMessages: OpenAIMessage[] = [
      { role: 'user', content: `[Context compacted - earlier conversation truncated]${task}` },
      ...kept,
    ];
    return { ...mapped, messages: fallbackMessages };
  }
}

export function getCompactionConfig() {
  return {
    enabled: process.env.COMPACTION_ENABLED !== 'false' && modelResolver.compactionEnabled,
    threshold: parseFloat(process.env.COMPACTION_THRESHOLD || String(modelResolver.compactionThreshold)),
    maxTokens: parseInt(process.env.COMPACTION_MAX_TOKENS || '', 10) || DEFAULT_MAX_TOKENS,
    tailTurns: parseInt(process.env.COMPACTION_TAIL_TURNS || String(modelResolver.compactionTailTurns), 10),
    model: process.env.COMPACTION_MODEL || modelResolver.compactionModel,
  };
}
