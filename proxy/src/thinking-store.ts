/**
 * In-memory store of Anthropic thinking blocks (with signatures) keyed by the
 * proxy's conversation/session id.
 *
 * The Antigravity client strips thought parts before the next turn, and the
 * proxy rebuilds conversation history from scratch on every request. Anthropic
 * requires the exact signed thinking blocks to be replayed before tool_use
 * blocks whenever extended/adaptive thinking is enabled, otherwise the API
 * rejects the request with:
 *   "Expected `thinking` or `redacted_thinking`, but found `tool_use`"
 *
 * The adapter saves each response's thinking blocks here and matches them back
 * to assistant messages on the next request via the thought text that the
 * proxy's reasoning store injects (see engine.injectReasoning).
 */

export interface StoredThinkingBlock {
  type: 'thinking' | 'redacted_thinking';
  /** Visible thinking text (for 'thinking' blocks). Kept byte-for-byte from the stream. */
  thinking?: string;
  /** Opaque signature from `signature_delta` chunks. */
  signature?: string;
  /** Opaque data payload for 'redacted_thinking' blocks. */
  data?: string;
}

export interface ThinkingResponseEntry {
  blocks: StoredThinkingBlock[];
  /** Concatenated thought text as emitted to the client, for matching reasoning_content. */
  text: string;
  timestamp: number;
}

const TTL_MS = 24 * 60 * 60 * 1000;
const MAX_SESSIONS = 5000;
const MAX_RESPONSES_PER_SESSION = 200;

const store = new Map<string, ThinkingResponseEntry[]>();

function cleanup(): void {
  const now = Date.now();
  for (const [key, entries] of store) {
    const alive = entries.filter(e => now - e.timestamp <= TTL_MS);
    if (alive.length === 0) store.delete(key);
    else if (alive.length !== entries.length) store.set(key, alive);
  }
  while (store.size > MAX_SESSIONS) {
    const oldest = store.keys().next().value;
    if (oldest === undefined) break;
    store.delete(oldest);
  }
}

export function saveThinkingResponse(sessionKey: string, blocks: StoredThinkingBlock[], text: string): void {
  if (!sessionKey || blocks.length === 0) return;
  const entries = store.get(sessionKey) || [];
  entries.push({ blocks: blocks.map(b => ({ ...b })), text, timestamp: Date.now() });
  if (entries.length > MAX_RESPONSES_PER_SESSION) {
    entries.splice(0, entries.length - MAX_RESPONSES_PER_SESSION);
  }
  store.set(sessionKey, entries);
  cleanup();
}

export function getThinkingResponses(sessionKey: string): ThinkingResponseEntry[] {
  if (!sessionKey) return [];
  const entries = store.get(sessionKey);
  if (!entries) return [];
  const now = Date.now();
  return entries.filter(e => now - e.timestamp <= TTL_MS);
}

/**
 * Find the stored thinking blocks whose emitted text matches the assistant
 * message's injected `reasoning_content`. Returns null when there is no match
 * (e.g., history from before the proxy started or after compaction), so the
 * caller can fall back to sending the request without thinking.
 */
export function findThinkingBlocksForText(sessionKey: string, reasoningText: string | undefined | null): StoredThinkingBlock[] | null {
  if (!sessionKey || !reasoningText) return null;
  const entries = getThinkingResponses(sessionKey);
  // Search from newest to oldest in case two responses shared the same text.
  for (let i = entries.length - 1; i >= 0; i--) {
    if (entries[i].text === reasoningText && entries[i].blocks.length > 0) {
      return entries[i].blocks;
    }
  }
  return null;
}

export function clearThinkingStore(): void {
  store.clear();
}

// Periodic cleanup (unref'd so it never holds the process open).
setInterval(cleanup, 30 * 60 * 1000).unref();
