import type { Visibility } from './visibility.js';

export type RunnerClass = 'self-hosted' | 'github-hosted' | 'unknown';
export type Classification =
  | { class: 'self-hosted'; unknownLabels: string[] }
  | { class: 'github-hosted' | 'unknown' };

export interface ClassifyOptions {
  selfHostedGroups?: readonly string[];
  hostedLabels?: readonly string[];
  knownLabels?: readonly string[];
}

export function classify(runsOn: unknown, options: ClassifyOptions = {}): Classification {
  let labels: unknown = runsOn;
  let group: string | undefined;
  if (runsOn !== null && typeof runsOn === 'object' && !Array.isArray(runsOn)) {
    const mapping = runsOn as Record<string, unknown>;
    if (Object.keys(mapping).some(key => key !== 'group' && key !== 'labels')) return { class: 'unknown' };
    if (Object.hasOwn(mapping, 'group')) {
      if (typeof mapping.group !== 'string' || !mapping.group.trim()) return { class: 'unknown' };
      group = mapping.group;
    }
    labels = Object.hasOwn(mapping, 'labels') ? mapping.labels : [];
  }
  const values = typeof labels === 'string' ? [labels] : labels;
  if (!Array.isArray(values) || values.some(label => typeof label !== 'string' || !label.trim())) {
    return { class: 'unknown' };
  }
  const normalized = (values as string[]).map(label => label.toLowerCase());
  const inList = (value: string, list: readonly string[]) => list.some(item => item.toLowerCase() === value);
  if (normalized.includes('self-hosted') || (group !== undefined && !group.includes('${{') && inList(group.toLowerCase(), options.selfHostedGroups ?? []))) {
    const known = options.knownLabels ?? ['self-hosted', 'pod-host', 'mthr-ci'];
    return { class: 'self-hosted', unknownLabels: (values as string[]).filter(label => !inList(label.toLowerCase(), known)) };
  }
  if (group === undefined && normalized.length > 0 && normalized.every(label =>
    !label.includes('${{') && (/^(ubuntu|windows|macos)-.+/.test(label) || inList(label, options.hostedLabels ?? []))
  )) return { class: 'github-hosted' };
  return { class: 'unknown' };
}

export function isClassAllowed(runnerClass: RunnerClass, visibility: Visibility): boolean {
  return visibility === 'public' ? runnerClass === 'github-hosted'
    : (visibility === 'private' || visibility === 'internal') && runnerClass === 'self-hosted';
}
