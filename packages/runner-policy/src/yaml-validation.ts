import { isAlias, isMap, isScalar, isSeq } from 'yaml';
import { certainDecimal, unresolved } from './expressions.js';

// Validate mapping keys and preserve uncertain numbers as unresolved values.
export function validateYaml(
  node: unknown,
  aliasTarget: (alias: import('yaml').Alias) => unknown,
  path: string[] = [],
  depth = 0,
  budget = { nodes: 0, aliasOffset: 0 },
  active = new Set<unknown>(),
): { message: string; offset: number } | undefined {
  const offset = (node as { range?: number[] } | null)?.range?.[0] ?? 0;
  if (++budget.nodes > 75000 || depth > 100)
    return { message: 'Workflow YAML structure limit exceeded', offset };
  if (!node || typeof node !== 'object') return;
  if (isAlias(node)) {
    if (!active.size) budget.aliasOffset = offset;
    const target = aliasTarget(node);
    if (!target) return;
    if (active.has(target))
      return { message: 'Recursive workflow YAML alias', offset };
    active.add(target);
    const error = validateYaml(
      target,
      aliasTarget,
      path,
      depth + 1,
      budget,
      active,
    );
    active.delete(target);
    return error;
  }
  if (isMap(node)) {
    const keys = new Set<string>();
    const folded = new Set<string>();
    const compared =
      path.length === 0 ||
      (path[0] === 'jobs' &&
        (path.length <= 2 ||
          (path[2] === 'strategy' &&
            (path.length <= 4 || path[3] === 'matrix')) ||
          (path[2] === 'with' && path.length === 3))) ||
      (path[0] === 'on' &&
        (path.length <= 2 || (path[2] === 'inputs' && path.length <= 4)));
    for (const pair of node.items) {
      const keyOffset =
        (pair.key as { range?: number[] } | null)?.range?.[0] ?? offset;
      if (
        !isScalar(pair.key) ||
        pair.key.value === null ||
        typeof pair.key.value === 'object'
      )
        return {
          message: 'Workflow YAML mapping key must be a scalar',
          offset: keyOffset,
        };
      const name = String(pair.key.value);
      const lower = name.toLowerCase();
      if (name === '<<' && pair.key.type === 'PLAIN')
        return {
          message: 'Workflow YAML merge keys are unsupported',
          offset: keyOffset,
        };
      if (keys.has(name))
        return {
          message: `Duplicate workflow YAML key: ${name}`,
          offset: keyOffset,
        };
      if (compared && folded.has(lower))
        return {
          message: `Case-insensitive workflow YAML key collision: ${name}`,
          offset: keyOffset,
        };
      keys.add(name);
      folded.add(lower);
      const error = validateYaml(
        pair.value,
        aliasTarget,
        [...path, lower],
        depth + 1,
        budget,
        active,
      );
      if (error) return error;
    }
  } else if (isSeq(node)) {
    for (const item of node.items) {
      const error = validateYaml(
        item,
        aliasTarget,
        path,
        depth + 1,
        budget,
        active,
      );
      if (error) return error;
    }
  } else if (isScalar(node)) {
    if (
      node.type === 'PLAIN' &&
      (typeof node.value === 'number' || node.value === unresolved)
    ) {
      const source = node.source ?? '';
      if (!certainDecimal(source)) {
        if (path[0] === 'jobs' && path[2] === 'runs-on')
          return { message: 'Invalid runs-on declaration', offset };
        node.value = unresolved;
      }
    }
  }
}
