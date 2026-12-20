export interface TransientHit { line: number; text: string }

const PROMPT = `You review an agent skill file (Markdown). Skills must hold durable guidance. List lines that hold transient content: task lists or TODOs, dated status updates, "this week"/"currently"/"right now" style time-bound statements, or work-in-progress notes. Reply with only a JSON array of {"line": <1-based line number>, "text": "<short reason>"}. Reply [] if there are none.`;

export function parseHits(reply: string): TransientHit[] {
  const match = reply.match(/\[[\s\S]*\]/);
  if (!match) return [];
  try {
    const arr = JSON.parse(match[0]) as unknown;
    if (!Array.isArray(arr)) return [];
    return arr
      .filter((h): h is TransientHit => typeof h?.line === 'number' && typeof h?.text === 'string')
      .map((h) => ({ line: h.line, text: h.text.slice(0, 120) }));
  } catch {
    return [];
  }
}

export async function checkTransient(content: string, apiKey: string, model: string): Promise<TransientHit[]> {
  const numbered = content.split('\n').map((l, i) => `${i + 1}: ${l}`).join('\n').slice(0, 40_000);
  const res = await fetch('https://api.anthropic.com/v1/messages', {
    method: 'POST',
    headers: { 'x-api-key': apiKey, 'anthropic-version': '2023-06-01', 'content-type': 'application/json' },
    body: JSON.stringify({ model, max_tokens: 1024, system: PROMPT, messages: [{ role: 'user', content: numbered }] }),
  });
  if (!res.ok) throw new Error(`Anthropic API returned ${res.status}`);
  const body = (await res.json()) as { content?: { type: string; text?: string }[] };
  return parseHits(body.content?.find((c) => c.type === 'text')?.text ?? '');
}
