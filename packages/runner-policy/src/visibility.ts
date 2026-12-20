export type Visibility = 'public' | 'private' | 'internal';
export type VisibilitySource = 'mode' | 'event' | 'api';

export function isPrivateLike(visibility: Visibility): boolean {
  return visibility !== 'public';
}

function readVisibility(value: unknown): Visibility | undefined {
  if (value === null || typeof value !== 'object') return undefined;
  const record = value as Record<string, unknown>;
  if (record.visibility != null) {
    if (
      record.visibility !== 'public' &&
      record.visibility !== 'private' &&
      record.visibility !== 'internal'
    )
      return undefined;
    if (
      typeof record.private === 'boolean' &&
      record.private !== (record.visibility !== 'public')
    )
      return undefined;
    return record.visibility;
  }
  if (typeof record.private === 'boolean')
    return record.private ? 'private' : 'public';
  return undefined;
}

export class VisibilityContradiction extends Error {
  constructor(
    mode: string,
    readonly visibility: Visibility,
  ) {
    super(
      `mode: ${mode} contradicts this repository's visibility (${visibility})`,
    );
  }
}

export async function resolveVisibility(
  eventPayload: unknown,
  apiFetcher?: () => Promise<unknown>,
  options: { mode?: string } = {},
): Promise<{ visibility: Visibility; source: VisibilitySource }> {
  const mode = options.mode || 'auto';
  if (!['auto', 'private', 'public'].includes(mode))
    throw new Error(`Invalid mode input: ${mode}`);
  const repository =
    eventPayload !== null && typeof eventPayload === 'object'
      ? (eventPayload as Record<string, unknown>).repository
      : undefined;
  let visibility = readVisibility(repository);
  let source: VisibilitySource = 'event';
  let cause: unknown;
  if (!visibility && apiFetcher) {
    try {
      visibility = readVisibility(await apiFetcher());
      source = 'api';
    } catch (error) {
      cause = error;
      // A supplied mode can be used when the API cannot verify visibility.
    }
  }
  if (visibility) {
    if (mode !== 'auto' && (mode === 'public') !== (visibility === 'public')) {
      throw new VisibilityContradiction(mode, visibility);
    }
    return { visibility, source };
  }
  if (mode === 'private' || mode === 'public')
    return { visibility: mode, source: 'mode' };
  throw new Error(
    'Unable to determine repository visibility; set the `mode` input.',
    { cause },
  );
}
