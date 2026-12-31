import type { OpenAIMessage } from './mapper.js';

// Only models verified to accept images: telling a blind model it can see is worse.
const SEES_IMAGES = /^deepseek-v4\.1-flash/i;
const OCR = /tesseract|easyocr|paddleocr|\bocr\b/i;

/**
 * Agents that have been running OCR keep copying themselves even though they can
 * open images. Measured on DeepSeek: a rule in the system prompt or on older
 * results changes nothing, the same text at the very end of the conversation
 * works every time. Chats without OCR in their history are left alone.
 */
export function remindToViewImages(model: string, messages: OpenAIMessage[], tools?: Record<string, unknown>): OpenAIMessage[] {
  const viewer = ['read_file', 'view_file'].find(name => tools?.[name]);
  const last = messages[messages.length - 1];
  if (!viewer || !last || last.role === 'assistant' || !SEES_IMAGES.test(model)) return messages;
  const usedOcr = messages.some(m => m.tool_calls?.some(tc => OCR.test(tc.function.arguments))
    || (typeof m.content === 'string' && m.content.startsWith('[Context compacted') && OCR.test(m.content)));
  if (!usedOcr) return messages;

  const note = `[Reminder: you can see images. To inspect a screenshot or any other image, open it with ${viewer} and look at it. Do not use OCR (tesseract etc.) or pixel-analysis scripts for that, even if earlier turns did, unless the user explicitly asked for OCR.]`;
  const content = Array.isArray(last.content)
    ? [...last.content, { type: 'text' as const, text: note }]
    : `${last.content ?? ''}\n\n${note}`;
  return [...messages.slice(0, -1), { ...last, content }];
}
