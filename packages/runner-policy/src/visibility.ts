export type Visibility = 'public' | 'private' | 'internal';
export type VisibilitySource = 'mode' | 'event' | 'api';

export function isPrivateLike(visibility: Visibility): boolean {
  return visibility !== 'public';
}

function readVisibility(value: unknown): Visibility | undefined {
  if (value === null || typeof value !== 'object') return undefined;
  const record = value as Record<string, unknown>;
  if (record.visibility != null) {
    if (record.visibility !== 'public' && record.visibility !== 'private' && record.visibility !== 'internal') return undefined;
    if (typeof record.private === 'boolean' && record.private !== (record.visibility !== 'public')) return undefined;
    return record.visibility;
  }
  if (typeof record.private === 'boolean') return record.private ? 'private' : 'public';
  return undefined;
}

export async function resolveVisibility(
  eventPayload: unknown,
  apiFetcher?: () => Promise<unknown>,
  options: { mode?: string } = {},
): Promise<{ visibility: Visibility; source: VisibilitySource }> {
  const mode = options.mode;
  if (mode && mode !== 'auto') {
    if (mode !== 'private' && mode !== 'public') throw new Error(`Invalid mode input: ${mode}`);
    return { visibility: mode, source: 'mode' };
  }
  const repository = eventPayload !== null && typeof eventPayload === 'object'
    ? (eventPayload as Record<string, unknown>).repository : undefined;
  const eventVisibility = readVisibility(repository);
  if (eventVisibility) return { visibility: eventVisibility, source: 'event' };
  let cause: unknown;
  if (apiFetcher) {
    try {
      const apiVisibility = readVisibility(await apiFetcher());
      if (apiVisibility) return { visibility: apiVisibility, source: 'api' };
    } catch (error) {
      cause = error;
    }
  }
  throw new Error('Unable to determine repository visibility; set the `mode` input.', { cause });
}
