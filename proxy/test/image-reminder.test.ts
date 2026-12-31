import { test } from 'node:test';
import assert from 'node:assert/strict';
import { remindToViewImages } from '../src/image-reminder.js';

const MODEL = 'deepseek-v4.1-flash-1214';
const tools = { read_file: {} };
const chat = (command: string): any[] => [
  { role: 'assistant', content: null, tool_calls: [{ id: '1', type: 'function', function: { name: 'run_command', arguments: JSON.stringify({ command }) } }] },
  { role: 'tool', tool_call_id: '1', content: 'out' },
];

test('chats that used OCR get the reminder on the last message only', () => {
  const messages = chat('tesseract a.png stdout');
  const result = remindToViewImages(MODEL, messages, tools);
  assert.match(result[1].content as string, /^out\n\n\[Reminder: .*read_file/);
  assert.equal(result[0], messages[0]);
  assert.equal(messages[1].content, 'out');
  const image = { type: 'image_url', image_url: { url: 'data:x' } };
  const withImage = remindToViewImages(MODEL, [...messages, { role: 'user', content: [image] } as any], tools);
  assert.equal((withImage[2].content as any[]).length, 2);
});

test('nothing is added without OCR, without a viewer tool, or for other models', () => {
  for (const [model, messages, t] of [
    [MODEL, chat('ls'), tools], [MODEL, chat('tesseract a.png'), {}], ['gpt-oss-120b', chat('tesseract a.png'), tools],
  ] as any) assert.equal(remindToViewImages(model, messages, t), messages);
});
