import { isClassAllowed } from './classify.js';
import type { Visibility } from './visibility.js';

export function checkRuntime(
  environment: unknown,
  visibility: Visibility,
): { allowed: boolean; message: string } {
  const runnerClass =
    environment === 'self-hosted' || environment === 'github-hosted'
      ? environment
      : 'unknown';
  const allowed = isClassAllowed(runnerClass, visibility);
  return {
    allowed,
    message: `Repository visibility ${visibility}; runner environment ${String(environment)}: ${allowed ? 'allowed' : 'denied'}.`,
  };
}
