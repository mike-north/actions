import type { Visibility } from './visibility.js';

export type RunnerClass = 'self-hosted' | 'github-hosted' | 'unknown';
export type Classification =
  | { class: 'self-hosted'; unknownLabels: string[] }
  | { class: 'github-hosted' | 'unknown'; optIn?: boolean };

export interface ClassifyOptions {
  selfHostedGroups?: readonly string[];
  hostedLabels?: readonly string[];
  knownLabels?: readonly string[];
  /** Labels a private or internal repo opted in to (exact, or a trailing `*` for a prefix). Never loosens public repos. */
  overflowLabels?: readonly string[];
}

export function matchesLabelPattern(
  label: string,
  patterns: readonly string[],
): boolean {
  const value = label.toLowerCase();
  return patterns.some((raw) => {
    const pattern = raw.trim().toLowerCase();
    return pattern.endsWith('*')
      ? value.startsWith(pattern.slice(0, -1))
      : value === pattern;
  });
}

export function classify(
  runsOn: unknown,
  options: ClassifyOptions = {},
): Classification {
  let labels: unknown = runsOn;
  let group: string | undefined;
  if (runsOn !== null && typeof runsOn === 'object' && !Array.isArray(runsOn)) {
    const mapping = runsOn as Record<string, unknown>;
    if (Object.keys(mapping).some((key) => key !== 'group' && key !== 'labels'))
      return { class: 'unknown' };
    if (Object.hasOwn(mapping, 'group')) {
      if (typeof mapping.group !== 'string' || !mapping.group.trim())
        return { class: 'unknown' };
      group = mapping.group;
    }
    labels = Object.hasOwn(mapping, 'labels') ? mapping.labels : [];
  }
  const values = typeof labels === 'string' ? [labels] : labels;
  if (
    !Array.isArray(values) ||
    values.some((label) => typeof label !== 'string' || !label.trim())
  ) {
    return { class: 'unknown' };
  }
  const normalized = (values as string[]).map((label) => label.toLowerCase());
  const inList = (value: string, list: readonly string[]) =>
    list.some((item) => item.toLowerCase() === value);
  if (
    normalized.includes('self-hosted') ||
    (group !== undefined &&
      !group.includes('${{') &&
      inList(group.toLowerCase(), options.selfHostedGroups ?? []))
  ) {
    const known = options.knownLabels ?? ['self-hosted', 'pod-host', 'mthr-ci'];
    return {
      class: 'self-hosted',
      unknownLabels: (values as string[]).filter(
        (label) => !inList(label.toLowerCase(), known),
      ),
    };
  }
  const hostedLabel = (label: string) =>
    /^(ubuntu|windows|macos)-.+/.test(label) ||
    inList(label, options.hostedLabels ?? []);
  if (
    group === undefined &&
    normalized.length > 0 &&
    (options.overflowLabels?.length ?? 0) > 0 &&
    normalized.every(
      (label) =>
        !label.includes('${{') &&
        matchesLabelPattern(label, options.overflowLabels!),
    )
  ) {
    return {
      class: normalized.every(hostedLabel) ? 'github-hosted' : 'unknown',
      optIn: true,
    };
  }
  if (
    group === undefined &&
    normalized.length > 0 &&
    normalized.every(
      (label) =>
        !label.includes('${{') &&
        (/^(ubuntu|windows|macos)-.+/.test(label) ||
          inList(label, options.hostedLabels ?? [])),
    )
  )
    return { class: 'github-hosted' };
  return { class: 'unknown' };
}

export function isClassAllowed(
  runnerClass: RunnerClass,
  visibility: Visibility,
  optIn = false,
): boolean {
  if (visibility === 'public') return runnerClass === 'github-hosted';
  if (visibility !== 'private' && visibility !== 'internal') return false;
  return runnerClass === 'self-hosted' || optIn;
}
