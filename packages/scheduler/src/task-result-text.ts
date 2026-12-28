/**
 * PTTP-4 (#369): pull the assistant's final text out of a harness controller event.
 * `message_update` replays the accumulated message, so the latest non-empty text is the output.
 * Unknown shapes return undefined — the durable path reads `output.text` directly.
 */

function textOfContent(content: unknown): string | undefined {
  if (typeof content === 'string') {
    const trimmed = content.trim();
    return trimmed || undefined;
  }
  if (!Array.isArray(content)) return undefined;
  const parts: string[] = [];
  for (const part of content) {
    if (typeof part === 'string') {
      if (part) parts.push(part);
      continue;
    }
    if (!part || typeof part !== 'object') continue;
    const record = part as { type?: unknown; text?: unknown };
    if (record.type && record.type !== 'text') continue;
    if (typeof record.text === 'string' && record.text) parts.push(record.text);
  }
  const joined = parts.join('').trim();
  return joined || undefined;
}

export function assistantTextFromControllerEvent(event: { type?: string; message?: unknown }): string | undefined {
  if (event.type !== 'message_update' && event.type !== 'message_end') return undefined;
  const message = event.message;
  if (!message || typeof message !== 'object') return undefined;
  const record = message as { role?: unknown; content?: unknown };
  if (typeof record.role === 'string' && record.role !== 'assistant') return undefined;
  return textOfContent(record.content);
}
