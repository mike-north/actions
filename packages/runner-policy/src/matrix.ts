import { asciiKey, hasUnresolved, resolve, unresolved } from './expressions.js';

const record = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === 'object' && !Array.isArray(v);
function equal(a: unknown, b: unknown): boolean {
  if (Array.isArray(a) && Array.isArray(b)) return a.length === b.length && a.every((v, i) => equal(v, b[i]));
  if (record(a) && record(b)) {
    const left = normalize(a), right = normalize(b);
    return !!left && !!right && Object.keys(left).length === Object.keys(right).length && Object.keys(left).every(k => Object.hasOwn(right, k) && equal(left[k], right[k]));
  }
  return a === b;
}

// Matrix variable names are case-insensitive. Reject ambiguous mappings.
function normalize(value: Record<string, unknown>): Record<string, unknown> | undefined {
  if (Object.keys(value).some(key => !asciiKey(key))) return undefined;
  const entries = Object.entries(value).map(([key, v]) => [key.toLowerCase(), v] as const);
  if (new Set(entries.map(([key]) => key)).size !== entries.length) return undefined;
  return Object.fromEntries(entries);
}

function safeKeys(value: unknown): boolean {
  if (Array.isArray(value)) return value.every(safeKeys);
  return !record(value) || Object.entries(value).every(([key, v]) => asciiKey(key) && safeKeys(v));
}

export function matrices(raw: unknown, inputs: unknown, charge: (amount: number) => void = () => {}): unknown[] {
  if (raw === undefined) return [{}];
  const resolved = resolve(raw, { inputs, matrix: unresolved }, false, charge);
  if (!record(resolved) || !safeKeys(resolved)) return [unresolved];
  const matrix = normalize(resolved);
  if (!matrix) return [unresolved];
  const { include = [], exclude = [], ...axes } = matrix;
  if (!Array.isArray(include) || !include.every(record) || !Array.isArray(exclude) || !exclude.every(record) || Object.values(axes).some(v => v !== unresolved && !Array.isArray(v))) return [unresolved];
  const additions = include.map(normalize);
  const exclusions = exclude.map(normalize);
  if (additions.some(v => !v) || exclusions.some(v => !v)) return [unresolved];
  const included = additions as Record<string, unknown>[];
  const excluded = exclusions as Record<string, unknown>[];
  // An unknown value can change whether an include or exclude matches.
  for (const entry of [...included, ...excluded]) {
    if (hasUnresolved(entry) || Object.keys(entry).some(key => Object.hasOwn(axes, key) && hasUnresolved(axes[key]))) return [unresolved];
  }
  const axisEntries = Object.entries(axes).map(([key, values]) => [key, values === unresolved ? [unresolved] : values as unknown[]] as const);
  const combinations: Record<string, unknown>[] = [];
  let expansionWork = 0;
  let exceeded = false;
  function enumerate(index: number, item: Record<string, unknown>) {
    charge(1);
    if (exceeded || ++expansionWork > 10000) { exceeded = true; return; }
    if (index === axisEntries.length) {
      for (const entry of excluded) {
        charge(1);
        if (++expansionWork > 10000) { exceeded = true; return; }
        if (Object.entries(entry).every(([k, v]) => Object.hasOwn(item, k) && equal(item[k], v))) return;
      }
      combinations.push(item);
      if (combinations.length > 256) exceeded = true;
      return;
    }
    const [key, values] = axisEntries[index]!;
    for (const value of values) {
      enumerate(index + 1, { ...item, [key]: value });
      if (exceeded) return;
    }
  }
  if (axisEntries.length) enumerate(0, {});
  if (exceeded) return [unresolved];
  const originals = combinations.map(item => ({ ...item }));
  for (const addition of included) {
    let matched = false;
    for (const [i, original] of originals.entries()) {
      charge(1);
      if (++expansionWork > 10000) return [unresolved];
      if (Object.entries(addition).every(([k, v]) => !Object.hasOwn(original, k) || equal(original[k], v))) {
        combinations[i] = { ...combinations[i], ...addition }; matched = true;
      }
    }
    if (!matched) combinations.push({ ...addition });
    if (combinations.length > 256) return [unresolved];
  }
  return combinations.length ? combinations : [unresolved];
}
