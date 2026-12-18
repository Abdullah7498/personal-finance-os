import { partialReply, readAssistantStream } from '@/features/assistant/assistantStream';

it('shows only the reply while JSON is still arriving', () => {
  expect(partialReply('{"action":{"name":"private"},"reply":"Hello\\nthere')).toBe('Hello\nthere');
  expect(partialReply('{"reply":"Hello\\')).toBe('Hello');
  expect(partialReply('{"reply":"Hi \\u00')).toBe('Hi ');
  expect(partialReply('{"reply":"Hi \\u20ac","action":null}')).toBe('Hi €');
});

it('reads split SSE events and emits the growing reply', async () => {
  const raw = '{"reply":"Hello","action":null}';
  const event = (content: string) =>
    'data: ' + JSON.stringify({ choices: [{ delta: { content } }] }) + '\n\n';
  const bytes = new TextEncoder().encode(
    event('{"reply":"Hel') + event('lo","action":null}') + 'data: [DONE]\n\n',
  );
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(bytes.slice(0, 17));
      controller.enqueue(bytes.slice(17));
      controller.close();
    },
  });
  const updates: string[] = [];
  expect(await readAssistantStream(body, (text) => updates.push(text))).toBe(raw);
  expect(updates).toEqual(['Hel', 'Hello']);
});
