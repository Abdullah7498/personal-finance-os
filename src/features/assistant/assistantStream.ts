/** Extract the visible reply from an incomplete JSON response without exposing action data. */
export function partialReply(raw: string): string {
  const match = /"reply"\s*:\s*"/.exec(raw);
  if (!match) return '';
  const start = match.index + match[0].length;
  let end = start;
  while (end < raw.length) {
    if (raw[end] === '"') break;
    if (raw[end] === '\\') {
      const length = raw[end + 1] === 'u' ? 6 : 2;
      if (end + length > raw.length) break;
      end += length;
    } else {
      end += 1;
    }
  }
  try {
    return JSON.parse('"' + raw.slice(start, end) + '"') as string;
  } catch {
    return '';
  }
}

export async function readAssistantStream(
  body: ReadableStream<Uint8Array>,
  onPartial: (text: string) => void,
): Promise<string> {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  let content = '';
  let done = false;
  try {
    while (!done) {
      const chunk = await reader.read();
      buffer += decoder.decode(chunk.value, { stream: !chunk.done });
      const lines = buffer.split('\n');
      buffer = lines.pop() ?? '';
      for (const line of lines) {
        if (!line.startsWith('data:')) continue;
        const data = line.slice(5).trim();
        if (data === '[DONE]') {
          done = true;
          break;
        }
        const event = JSON.parse(data) as { choices?: { delta?: { content?: string } }[] };
        const delta = event.choices?.[0]?.delta?.content;
        if (delta) {
          content += delta;
          onPartial(partialReply(content));
        }
      }
      if (chunk.done) break;
    }
    return content;
  } finally {
    await reader.cancel().catch(() => undefined);
  }
}
