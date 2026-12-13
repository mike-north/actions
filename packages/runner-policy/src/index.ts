/**
 * Placeholder for the runner-policy library (PR 2): the runs-on classifier,
 * visibility detection and runtime check. This file only keeps the workspace
 * building and testable until then.
 */
export type Visibility = 'public' | 'private' | 'internal';

export function isPrivateLike(visibility: Visibility): boolean {
  return visibility !== 'public';
}
