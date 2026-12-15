import { hasUnresolved, resolve, unresolved } from './expressions.js';

const record = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === 'object' && !Array.isArray(v);
const equal = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);

export function matrices(raw: unknown, inputs: unknown): unknown[] {
  if (raw === undefined) return [{}];
  const matrix = resolve(raw, { inputs, matrix: unresolved });
  if (!record(matrix) || hasUnresolved(matrix)) return [unresolved];
  const { include = [], exclude = [], ...axes } = matrix;
  if (!Array.isArray(include) || !include.every(record) || !Array.isArray(exclude) || !exclude.every(record) || Object.values(axes).some(v => !Array.isArray(v))) return [unresolved];
  let combinations: Record<string, unknown>[] = [{}];
  for (const [key, values] of Object.entries(axes)) {
    const next: Record<string, unknown>[] = [];
    for (const item of combinations) for (const value of values as unknown[]) {
      next.push({ ...item, [key]: value });
      if (next.length > 256) return [unresolved];
    }
    combinations = next;
  }
  if (!Object.keys(axes).length) combinations = [];
  combinations = combinations.filter(item => !exclude.some(e => Object.entries(e).every(([k, v]) => k in item && equal(item[k], v))));
  const originals = combinations.map(item => ({ ...item }));
  for (const addition of include) {
    let matched = false;
    originals.forEach((original, i) => {
      if (Object.entries(addition).every(([k, v]) => !(k in original) || equal(original[k], v))) {
        Object.assign(combinations[i]!, addition); matched = true;
      }
    });
    if (!matched) combinations.push({ ...addition });
    if (combinations.length > 256) return [unresolved];
  }
  return combinations.length ? combinations : [unresolved];
}
