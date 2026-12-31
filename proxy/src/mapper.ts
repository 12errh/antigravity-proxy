import type { Content, Part, Tool, GenerationConfig } from './types.js';
import { logger } from './logger.js';

export interface OpenAITextPart {
  type: 'text';
  text: string;
}

export interface OpenAIImagePart {
  type: 'image_url';
  image_url: { url: string; detail?: 'auto' | 'low' | 'high' };
}

export interface OpenAIInputAudioPart {
  type: 'input_audio';
  input_audio: { data: string; format: string };
}

export interface OpenAIVideoPart {
  type: 'video_url';
  video_url: { url: string };
}

export type OpenAIMediaPart = OpenAIImagePart | OpenAIInputAudioPart | OpenAIVideoPart;

export type OpenAIContentPart = OpenAITextPart | OpenAIMediaPart;

export interface OpenAIMessage {
  role: 'system' | 'user' | 'assistant' | 'tool';
  content: string | OpenAIContentPart[] | null;
  reasoning_content?: string;
  tool_calls?: Array<{
    id: string;
    type: 'function';
    function: { name: string; arguments: string };
  }>;
  tool_call_id?: string;
}

export interface CoreTool {
  description?: string;
  parameters?: Record<string, unknown>;
}

export interface MappedRequest {
  system?: string;
  messages: OpenAIMessage[];
  tools?: Record<string, CoreTool>;
  maxTokens?: number;
  temperature?: number;
  topP?: number;
  topK?: number;
  stopSequences?: string[];
  providerOptions?: { openai?: { reasoningEffort?: string; isDefaultEffort?: boolean } };
}

export interface MappedConfig {
  maxTokens?: number;
  temperature?: number;
  topP?: number;
  topK?: number;
  stopSequences?: string[];
  providerOptions?: { openai?: { reasoningEffort?: string; isDefaultEffort?: boolean } };
}

function callId(name: string, idx: number): string {
  const safeName = (name || 'tool')
    .replace(/[^A-Za-z0-9_-]/g, '_')
    .slice(0, 48);
  return `call_${safeName}_${idx}`;
}

const AUDIO_FORMAT_BY_MIME: Record<string, string> = {
  'audio/wav': 'wav',
  'audio/wave': 'wav',
  'audio/x-wav': 'wav',
  'audio/vnd.wave': 'wav',
  'audio/mpeg': 'mp3',
  'audio/mp3': 'mp3',
  'audio/aiff': 'aiff',
  'audio/x-aiff': 'aiff',
  'audio/aac': 'aac',
  'audio/ogg': 'ogg',
  'audio/vorbis': 'ogg',
  'audio/flac': 'flac',
  'audio/x-flac': 'flac',
  'audio/mp4': 'm4a',
  'audio/m4a': 'm4a',
  'audio/x-m4a': 'm4a',
  'audio/l16': 'pcm16',
  'audio/pcm16': 'pcm16',
};

function baseMime(mime: string): string {
  return mime.split(';')[0].trim().toLowerCase();
}

function audioFormatFor(mime: string): string | null {
  return AUDIO_FORMAT_BY_MIME[baseMime(mime)] || null;
}

function audioDataUrlToPart(uri: string): OpenAIInputAudioPart | null {
  const m = uri.match(/^data:([^;]+);base64,(.+)$/);
  if (!m) return null;
  const format = audioFormatFor(m[1]);
  if (!format) return null;
  return { type: 'input_audio', input_audio: { data: m[2], format } };
}

function partToOpenAIPart(p: any): string | OpenAIMediaPart | null {
  if (!p) return null;
  if (p.text) return p.text;
  if (p.type === 'text' && p.text) return p.text;
  if (p.type === 'image' || p.type === 'image_url') {
    const url = p.image_url?.url || p.url;
    if (typeof url === 'string') return { type: 'image_url', image_url: { url } };
  }
  if (p.inlineData?.data && p.inlineData?.mimeType) {
    const mime = p.inlineData.mimeType;
    if (baseMime(mime).startsWith('audio/')) {
      const format = audioFormatFor(mime);
      if (!format) {
        logger.warn(`Dropping audio part with unsupported MIME type: ${mime}`);
        return null;
      }
      // OpenAI-compatible audio parts carry raw base64 plus a bare format
      // token (OpenRouter: wav/mp3/aiff/aac/ogg/flac/m4a/pcm16/pcm24).
      return { type: 'input_audio', input_audio: { data: p.inlineData.data, format } };
    }
    if (baseMime(mime).startsWith('video/')) {
      return { type: 'video_url', video_url: { url: `data:${mime};base64,${p.inlineData.data}` } };
    }
    return { type: 'image_url', image_url: { url: `data:${mime};base64,${p.inlineData.data}` } };
  }
  if (typeof p.image === 'string') {
    return { type: 'image_url', image_url: { url: p.image.startsWith('data:') ? p.image : `data:image/png;base64,${p.image}` } };
  }
  if (p.fileData?.fileUri && p.fileData?.mimeType) {
    const uri = p.fileData.fileUri;
    const mime = p.fileData.mimeType;
    // Only forward as URL if the provider can actually fetch it (http/https/data/file).
    // Google-style `files/abc123` or `gs://` references are NOT fetchable by OpenAI-compat
    // providers — drop them to avoid 400 errors like "URL must be HTTP, data or file URL".
    if (/^(https?:|data:|file:)/i.test(uri)) {
      if (baseMime(mime).startsWith('audio/')) {
        const part = uri.startsWith('data:') ? audioDataUrlToPart(uri) : null;
        if (!part) {
          logger.warn(`Dropping audio file reference (only base64 data URLs are supported for audio): ${mime}`);
        }
        return part;
      }
      if (baseMime(mime).startsWith('video/')) {
        return { type: 'video_url', video_url: { url: uri } };
      }
      return { type: 'image_url', image_url: { url: uri } };
    }
    // Drop silently — Gemini/Antigravity-specific file references don't translate
    return null;
  }
  return null;
}

export function mapContentsToMessages(contents: Content[], systemInstruction?: string): MappedRequest {
  const messages: OpenAIMessage[] = [];
  let callIndex = 0;
  const recentCallIds: Map<string, string[]> = new Map();

  // Tool messages are text-only in most APIs, so media returned by tools, and text
  // sent alongside the results, follow in a user message. It waits until every parallel tool result has been sent:
  // nothing may come between those.
  let toolMedia: OpenAIContentPart[] = [];
  const flushToolMedia = () => {
    if (toolMedia.length > 0) {
      const onlyText = toolMedia.every(p => p.type === 'text');
      messages.push({
        role: 'user',
        content: onlyText ? toolMedia.map(p => (p as OpenAITextPart).text).join('\n') : toolMedia,
      });
    }
    toolMedia = [];
  };

  for (const content of contents) {
    const role = content.role === 'model' ? 'assistant' : content.role as OpenAIMessage['role'];
    const parts = content.parts || (Array.isArray(content.content) ? content.content : []);

    if (!parts.some((p: any) => p.functionResponse || p.type === 'tool-result')) flushToolMedia();

    if (parts.length === 0 && content.content && typeof content.content === 'string') {
      messages.push({ role, content: content.content });
      continue;
    }



    const thoughtParts = parts
      .filter((p: any) => p.thought && p.text)
      .map((p: any) => p.text)
      .join('');

    const textParts = parts
      .filter((p: any) => (p.text || (p.type === 'text' && p.text)) && !p.thought)
      .map((p: any) => p.text || '')
      .join('');

    const mediaParts: OpenAIMediaPart[] = [];
    for (const p of parts) {
      const ip = partToOpenAIPart(p);
      if (ip && typeof ip === 'object') mediaParts.push(ip);
    }

    const googleToolCalls = parts.filter((p: any) => p.functionCall);
    const googleToolResults = parts.filter((p: any) => p.functionResponse);
    const sdkToolCalls = googleToolResults.length === 0 ? parts.filter((p: any) => p.type === 'tool-call') : [];
    const sdkToolResults = googleToolResults.length === 0 ? parts.filter((p: any) => p.type === 'tool-result') : [];

    if (googleToolCalls.length > 0 || sdkToolCalls.length > 0) {
      const toolParts = googleToolCalls.length > 0 ? googleToolCalls : sdkToolCalls;
      const toolCalls = toolParts.map((p: any) => {
        const fc = p.functionCall || {};
        const name = fc.name || p.toolName || 'unknown';
        const args = parseJSONArgs(fc.args || p.args);
        const id = callId(name, callIndex++);
        const ids = recentCallIds.get(name) || [];
        ids.push(id);
        recentCallIds.set(name, ids);
        return { id, type: 'function' as const, function: { name, arguments: JSON.stringify(args) } };
      });
      messages.push({ role: 'assistant', content: textParts || null, reasoning_content: thoughtParts || undefined, tool_calls: toolCalls });
    } else if (googleToolResults.length > 0 || sdkToolResults.length > 0) {
      const results = googleToolResults.length > 0 ? googleToolResults : sdkToolResults;
      for (const p of results) {
        const fr = p.functionResponse || {};
        const name = fr.name || p.toolName || 'unknown';
        const resultObj = fr.response || p.result || {};
        const contentStr = typeof resultObj === 'string' ? resultObj : JSON.stringify(parseJSONArgs(resultObj));
        const ids = recentCallIds.get(name) || [];
        const id = ids.shift() || callId(name, callIndex++);
        messages.push({ role: 'tool', tool_call_id: id, content: contentStr });
        const media = (fr.parts || []).map(partToOpenAIPart).filter((m: any) => m && typeof m === 'object');
        if (media.length > 0) toolMedia.push({ type: 'text', text: `[Media returned by ${name}]` }, ...media);
      }
      if (textParts) toolMedia.push({ type: 'text', text: textParts });
      toolMedia.push(...mediaParts);
    } else if (mediaParts.length > 0) {
      const content: OpenAIContentPart[] = [];
      if (textParts) {
        content.push({ type: 'text', text: textParts });
      }
      content.push(...mediaParts);
      messages.push({ role, content: content.length === 1 && content[0].type === 'text' ? (content[0] as OpenAITextPart).text : content });
    } else {
      messages.push({ role, content: textParts, reasoning_content: thoughtParts || undefined });
    }
  }

  flushToolMedia();
  return { system: systemInstruction, messages };
}

// Clients resend every image on every request, and gateways reject bodies over ~4.5 MB.
const MAX_IMAGE_CHARS = 2_500_000;

/** Replace the oldest inline images with a note once they exceed the budget. The newest is always kept. */
export function limitInlineImages(messages: OpenAIMessage[], maxChars = MAX_IMAGE_CHARS): OpenAIMessage[] {
  let used = 0;
  return messages.slice().reverse().map(m => {
    if (!Array.isArray(m.content)) return m;
    const content = m.content.slice().reverse().map((p): OpenAIContentPart => {
      if (p.type !== 'image_url' || !p.image_url.url.startsWith('data:')) return p;
      const first = used === 0;
      used += p.image_url.url.length;
      return first || used <= maxChars ? p : { type: 'text', text: '[Older image omitted. View the file again if needed.]' };
    }).reverse();
    return { ...m, content };
  }).reverse();
}

export function mapExternalMessagesToCore(messages: any[]): MappedRequest {
  const coreMessages: OpenAIMessage[] = [];

  for (const msg of messages) {
    const role = msg.role === 'assistant' ? 'assistant'
      : msg.role === 'system' ? 'system'
      : msg.role === 'tool' ? 'tool'
      : 'user';

    if (msg.parts && Array.isArray(msg.parts)) {
      const text = msg.parts.map((p: any) => p.text || '').join('');
      coreMessages.push({ role, content: text });
    } else if (msg.content) {
      coreMessages.push({ role, content: msg.content });
    }
  }

  return { messages: coreMessages };
}

export function mapTools(tools: Tool[] | undefined): Record<string, CoreTool> | undefined {
  if (!tools || tools.length === 0) return undefined;

  const result: Record<string, CoreTool> = {};
  for (const tool of tools) {
    if (tool.functionDeclarations) {
      for (const fd of tool.functionDeclarations) {
        const schema = fd.parameters || fd.parametersJsonSchema;
        result[fd.name] = {
          description: fd.description || '',
          parameters: schema ? { type: 'object', ...mapSchema(schema) } : undefined,
        };
      }
    }
  }
  return Object.keys(result).length > 0 ? result : undefined;
}

const TYPE_MAP: Record<string, string> = {
  STRING: 'string',
  INTEGER: 'integer',
  BOOLEAN: 'boolean',
  ARRAY: 'array',
  OBJECT: 'object',
  NUMBER: 'number',
};

const SCHEMA_MAPS = new Set(['properties', 'patternProperties', '$defs', 'definitions']);
const SCHEMA_LISTS = new Set(['anyOf', 'oneOf', 'allOf', 'prefixItems']);
const SCHEMA_CHILDREN = new Set(['items', 'additionalProperties', 'not']);
// Gemini serializes these int64 limits as strings.
const SCHEMA_COUNTS = new Set(['minItems', 'maxItems', 'minLength', 'maxLength', 'minProperties', 'maxProperties']);

/** Gemini schema (or plain JSON Schema) to JSON Schema: lowercase the types, keep every other constraint. */
function mapSchema(schema: any): Record<string, unknown> {
  if (!schema || typeof schema !== 'object' || Array.isArray(schema)) return schema;
  const result: Record<string, unknown> = {};
  for (const [key, val] of Object.entries<any>(schema)) {
    if (key === '$schema' || val == null) continue;
    if (key === 'type') {
      if (val !== 'TYPE_UNSPECIFIED') result.type = typeof val === 'string' ? TYPE_MAP[val] || val : val;
    } else if (SCHEMA_MAPS.has(key)) {
      result[key] = Object.fromEntries(Object.entries(val).map(([k, v]) => [k, mapSchema(v)]));
    } else if (SCHEMA_LISTS.has(key) && Array.isArray(val)) {
      result[key] = val.map(mapSchema);
    } else if (SCHEMA_CHILDREN.has(key)) {
      result[key] = mapSchema(val);
    } else {
      result[key] = SCHEMA_COUNTS.has(key) ? Number(val) : val;
    }
  }
  return result;
}

export function mapGenerationConfig(config: GenerationConfig | null | undefined): MappedConfig {
  if (!config) return {};
  const result: MappedConfig = {
    maxTokens: config.maxOutputTokens,
    temperature: config.temperature,
    topP: config.topP,
    topK: config.topK,
    stopSequences: config.stopSequences,
  };
  if (config.thinkingConfig?.includeThoughts) {
    result.providerOptions = {
      openai: { reasoningEffort: 'medium', isDefaultEffort: true },
    };
  }
  return result;
}

export function constructToolCallText(name: string, args: Record<string, unknown>): string {
  return `<function_calls><invoke name="${name}">${JSON.stringify(args)}</invoke></function_calls>`;
}

function parseJSONArgs(args: Buffer | string | Record<string, unknown> | undefined): Record<string, unknown> {
  if (!args) return {};
  if (typeof args === 'object' && !Buffer.isBuffer(args)) return args as Record<string, unknown>;
  try {
    const str = Buffer.isBuffer(args) ? args.toString('utf-8') : args;
    return JSON.parse(str);
  } catch {
    return {};
  }
}
