import { isCommit, validRequest } from '../references.js';

export type Env = Record<string, string | undefined>;
export type Pins = 'off' | 'warn' | 'error';
export const pinLevels = ['off', 'warn', 'error'] as const;

export function isPinLevel(value: unknown): value is Pins {
  return value === 'off' || value === 'warn' || value === 'error';
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

export function readInputs(env: Env, event: unknown) {
  if (!isRecord(event))
    throw new Error('GITHUB_EVENT_PATH must contain a JSON object');
  const repoParts = env.GITHUB_REPOSITORY?.split('/');
  const [owner, repo] = repoParts ?? [];
  if (
    repoParts?.length !== 2 ||
    !owner ||
    !repo ||
    !validRequest({ owner, repo, path: 'metadata', ref: 'main' })
  ) {
    throw new Error('Missing or malformed GITHUB_REPOSITORY');
  }
  const sha = env.GITHUB_SHA;
  if (!sha || !isCommit(sha))
    throw new Error('Missing or malformed GITHUB_SHA');
  const eventName = env.GITHUB_EVENT_NAME;
  if (!eventName || !/^[a-z][a-z0-9_]*$/.test(eventName))
    throw new Error('Missing or malformed GITHUB_EVENT_NAME');
  const apiUrl = env.GITHUB_API_URL;
  if (!apiUrl) throw new Error('Missing GITHUB_API_URL');
  const environment = env.RUNNER_ENVIRONMENT;
  if (!environment) throw new Error('Missing RUNNER_ENVIRONMENT');

  const mode = (env.INPUT_MODE ?? '').trim() || 'auto';
  if (mode !== 'auto' && mode !== 'private' && mode !== 'public') {
    throw new Error(`Invalid mode input: ${mode}`);
  }
  const pins = (env['INPUT_REQUIRE-SHA-PINS'] ?? '').trim();
  if (pins && !isPinLevel(pins))
    throw new Error(`Invalid require-sha-pins input: ${pins}`);

  const repository = isRecord(event.repository) ? event.repository : {};
  const pinInput = isPinLevel(pins) ? pins : undefined;
  return {
    owner,
    repo,
    sha,
    eventName,
    event,
    repository,
    apiUrl,
    environment,
    mode,
    pins: pinInput,
  };
}
