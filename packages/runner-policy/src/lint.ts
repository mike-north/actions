import { LineCounter, isAlias, isMap, isScalar, isSeq, parseDocument } from 'yaml';
import { classify, isClassAllowed, type ClassifyOptions, type RunnerClass } from './classify.js';
import { asciiKey, certainDecimal, resolve, unresolved } from './expressions.js';
import { matrices } from './matrix.js';
import type { Visibility } from './visibility.js';

export interface LintOptions {
  visibility: Visibility;
  readFile: (repoRelativePath: string) => Promise<string | undefined>;
  entryFiles: readonly string[];
  classifyOptions?: ClassifyOptions;
}
export interface Finding { file: string; line: number; chain: string[]; runsOn: unknown; class: RunnerClass; message: string }
export interface LintResult { jobs: Finding[]; violations: Finding[]; warnings: Finding[] }
const record = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === 'object' && !Array.isArray(v);
function runnerValue(value: unknown): unknown {
  if (value === unresolved) return '${{ unresolved }}';
  if (Array.isArray(value)) return value.map(runnerValue);
  if (record(value)) return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, runnerValue(item)]));
  return value;
}
function inputValue(type: unknown, value: unknown, dispatch = false): unknown {
  if (!dispatch && type !== 'string' && type !== 'number' && type !== 'boolean') return unresolved;
  if (type === 'string' || type === 'choice' || type === 'environment') {
    return typeof value === 'string' ? value : typeof value === 'boolean' || typeof value === 'number' && Number.isSafeInteger(value) && !Object.is(value, -0) ? String(value) : unresolved;
  }
  return (type === 'number' && typeof value === 'number' || type === 'boolean' && typeof value === 'boolean') ? value : unresolved;
}
type Workflow = { data: Record<string, unknown>; lines: Map<string, number> };
type LoadResult = { workflow: Workflow } | { error: string; line: number; read: boolean };

// Validate mapping keys and preserve uncertain numbers as unresolved values.
function validateYaml(node: unknown, aliasTarget: (alias: import('yaml').Alias) => unknown, path: string[] = [], depth = 0, budget = { nodes: 0, aliasOffset: 0 }, active = new Set<unknown>()): { message: string; offset: number } | undefined {
  const offset = (node as { range?: number[] } | null)?.range?.[0] ?? 0;
  if (++budget.nodes > 75000 || depth > 100) return { message: 'Workflow YAML structure limit exceeded', offset };
  if (!node || typeof node !== 'object') return;
  if (isAlias(node)) {
    if (!active.size) budget.aliasOffset = offset;
    const target = aliasTarget(node);
    if (!target || active.has(target)) return;
    active.add(target);
    const error = validateYaml(target, aliasTarget, path, depth + 1, budget, active);
    active.delete(target);
    return error;
  }
  if (isMap(node)) {
    const keys = new Set<string>();
    const folded = new Set<string>();
    const compared = path.length === 0 || path[0] === 'jobs' && (path.length <= 2 || path[2] === 'strategy' && (path.length <= 4 || path[3] === 'matrix') || path[2] === 'with' && path.length === 3) || path[0] === 'on' && (path.length <= 2 || path[2] === 'inputs' && path.length <= 4);
    for (const pair of node.items) {
      const keyOffset = (pair.key as { range?: number[] } | null)?.range?.[0] ?? offset;
      if (!isScalar(pair.key) || pair.key.value === null || typeof pair.key.value === 'object') return { message: 'Workflow YAML mapping key must be a scalar', offset: keyOffset };
      const name = String(pair.key.value);
      const lower = name.toLowerCase();
      if (name === '<<' && pair.key.type === 'PLAIN') return { message: 'Workflow YAML merge keys are unsupported', offset: keyOffset };
      if (keys.has(name)) return { message: `Duplicate workflow YAML key: ${name}`, offset: keyOffset };
      if (compared && folded.has(lower)) return { message: `Case-insensitive workflow YAML key collision: ${name}`, offset: keyOffset };
      keys.add(name); folded.add(lower);
      const error = validateYaml(pair.value, aliasTarget, [...path, lower], depth + 1, budget, active);
      if (error) return error;
    }
  } else if (isSeq(node)) {
    for (const item of node.items) { const error = validateYaml(item, aliasTarget, path, depth + 1, budget, active); if (error) return error; }
  }
  else if (isScalar(node)) {
    if (node.type === 'PLAIN' && typeof node.value === 'number') {
      const source = node.source ?? '';
      if (!certainDecimal(source)) node.value = unresolved;
    }
  }
}

export async function lint(options: LintOptions): Promise<LintResult> {
  const result: LintResult = { jobs: [], violations: [], warnings: [] };
  const seen = new Set<string>();
  const cache = new Map<string, Promise<LoadResult>>();
  let scanWork = 0;
  const charge = (amount: number) => { if ((scanWork += amount) > 1000000) throw new Error('evaluation limit'); };
  let work = 0;
  let capped = false;
  function add(target: Finding[], finding: Finding) {
    const key = JSON.stringify([target === result.violations ? 'v' : 'w', finding]);
    if (!seen.has(key)) { seen.add(key); target.push(finding); }
  }
  function problem(file: string, line: number, chain: string[], message: string, runsOn: unknown = undefined, runnerClass: RunnerClass = 'unknown') {
    add(result.violations, { file, line, chain, runsOn, class: runnerClass, message });
  }
  function load(file: string): Promise<LoadResult> {
    let promise = cache.get(file);
    if (promise) return promise;
    promise = (async () => {
      let text: string | undefined;
      try { text = await options.readFile(file); } catch { return { error: 'Workflow could not be read', line: 1, read: true }; }
      if (text === undefined) return { error: 'Workflow could not be read', line: 1, read: true };
      if (text.length > 2000000) return { error: 'Workflow exceeds size limit', line: 1, read: false };
      const counter = new LineCounter();
      try {
        const doc = parseDocument(text, { lineCounter: counter, uniqueKeys: false });
        if (doc.errors.length || !isMap(doc.contents)) {
          const offset = doc.errors[0]?.pos[0] ?? 0;
          return { error: doc.errors.length ? `Invalid workflow YAML: ${doc.errors[0]!.message}` : 'Workflow must be a mapping', line: counter.linePos(offset).line, read: false };
        }
        const budget = { nodes: 0, aliasOffset: 0 };
        const invalid = validateYaml(doc.contents, alias => alias.resolve(doc), [], 0, budget);
        if (invalid) return { error: invalid.message, line: counter.linePos(invalid.offset).line, read: false };
        let data: unknown;
        try { data = doc.toJS(); }
        catch (error) { return { error: `Invalid workflow YAML: ${error instanceof Error ? error.message : 'alias expansion failed'}`, line: counter.linePos(budget.aliasOffset).line, read: false }; }
        if (!record(data)) return { error: 'Workflow must be a mapping', line: 1, read: false };
        const lines = new Map<string, number>();
        for (const pair of doc.contents.items) {
          if (String((pair.key as { value?: unknown })?.value) !== 'jobs' || !isMap(pair.value)) continue;
          for (const job of pair.value.items) {
            const id = String((job.key as { value?: unknown })?.value);
            const jobOffset = (job.key as { range?: number[] })?.range?.[0] ?? 0;
            lines.set(id, counter.linePos(jobOffset).line);
            const jobValue = isAlias(job.value) ? job.value.resolve(doc) : job.value;
            if (isMap(jobValue)) for (const field of jobValue.items) {
              const key = String((field.key as { value?: unknown })?.value);
              const offset = (field.key as { range?: number[] })?.range?.[0] ?? jobOffset;
              lines.set(`${id}:${key}`, counter.linePos(offset).line);
            }
          }
        }
        return { workflow: { data, lines } };
      } catch (error) { return { error: `Invalid workflow YAML: ${error instanceof Error ? error.message : 'unknown error'}`, line: 1, read: false }; }
    })();
    cache.set(file, promise);
    return promise;
  }
  function triggers(on: unknown): string[] | undefined {
    if (typeof on === 'string' && on) return [on];
    if (Array.isArray(on) && on.length && on.every(v => typeof v === 'string' && v)) return on;
    if (record(on) && Object.keys(on).length) return Object.keys(on);
    return undefined;
  }
  function defaults(definitions: unknown, dispatch = false): Record<string, unknown> {
    if (!record(definitions)) return {};
    return Object.fromEntries(Object.entries(definitions).map(([key, raw]) => {
      const def = record(raw) ? raw : {};
      const type = dispatch && def.type === undefined ? 'string' : def.type;
      const value = Object.hasOwn(def, 'default') ? def.default : type === 'boolean' ? false : type === 'number' ? 0 : '';
      const resolved = resolve(value, { inputs: unresolved, matrix: unresolved }, false, charge);
      return [key, inputValue(type, resolved, dispatch)];
    }));
  }
  function contexts(on: unknown, events: string[], file: string, workflow: Workflow, id: string, job: unknown, inputValues: Map<string, unknown[]>): (Record<string, unknown> | typeof unresolved)[] {
    const all: (Record<string, unknown> | typeof unresolved)[] = [];
    if (events.includes('workflow_dispatch')) {
      const dispatch = record(on) && record(on.workflow_dispatch) ? on.workflow_dispatch : {};
      const defs = record(dispatch.inputs) ? dispatch.inputs : {};
      const relevant = JSON.stringify(record(job) ? [job['runs-on'], job.strategy, job.uses, job.with] : []).toLowerCase();
      let variants: Record<string, unknown>[] = [{}];
      for (const [key, raw] of Object.entries(defs)) {
        if (!relevant.includes(key.toLowerCase())) {
          variants = variants.map(v => ({ ...v, [key]: unresolved }));
          continue;
        }
        let uniqueValues = inputValues.get(key);
        if (!uniqueValues) {
          const def = record(raw) ? raw : {};
          const fallback = defaults({ [key]: def }, true)[key];
          const values = def.type === 'boolean' ? [true, false] : def.type === 'number' && typeof fallback === 'number' ? [fallback, Object.hasOwn(def, 'default') ? String(fallback) : ''] : def.type === 'choice' && Array.isArray(def.options) && def.options.length ? def.options.map(value => inputValue(def.type, resolve(value, { inputs: unresolved, matrix: unresolved }, false, charge), true)) : [fallback];
          if (Object.hasOwn(def, 'default') && !values.includes(fallback)) values.push(fallback);
          uniqueValues = [...new Set(values)];
          inputValues.set(key, uniqueValues);
        }
        if (variants.length * uniqueValues.length > 256) {
          problem(file, workflow.lines.get(id) ?? 1, [`job "${id}"`], 'Workflow dispatch expansion limit exceeded');
          all.push(unresolved);
          variants = [];
          break;
        }
        variants = variants.flatMap(v => uniqueValues.map(value => ({ ...v, [key]: value })));
      }
      all.push(...variants);
    }
    return all;
  }
  function validJob(file: string, workflow: Workflow, id: string, raw: unknown, chain: string[]): raw is Record<string, unknown> {
    const line = workflow.lines.get(id) ?? 1;
    if (!record(raw)) { problem(file, line, chain, 'Job must be a mapping'); return false; }
    const hasRuns = Object.hasOwn(raw, 'runs-on');
    if (hasRuns === Object.hasOwn(raw, 'uses')) {
      problem(file, workflow.lines.get(`${id}:${hasRuns ? 'runs-on' : 'uses'}`) ?? line, chain, 'Job must have exactly one of runs-on or uses');
      return false;
    }
    return true;
  }
  async function visit(file: string, workflow: Workflow, inputs: unknown, chain: string[], stack: string[], entryJob?: string) {
    const jobs = workflow.data.jobs;
    if (!record(jobs) || !Object.keys(jobs).length) { problem(file, 1, chain, 'Workflow has missing or empty jobs'); return; }
    for (const [id, raw] of Object.entries(jobs)) {
      if (entryJob !== undefined && id !== entryJob) continue;
      const jobChain = [...chain, `job "${id}"`];
      const line = workflow.lines.get(id) ?? 1;
      if (!validJob(file, workflow, id, raw, jobChain)) continue;
      const hasRuns = Object.hasOwn(raw, 'runs-on');
      const strategy = record(raw.strategy) ? raw.strategy : {};
      try {
      for (const matrix of matrices(strategy.matrix, inputs, charge)) {
        if (++work > 10000) {
          if (!capped) { problem(file, workflow.lines.get(`${id}:${hasRuns ? 'runs-on' : 'uses'}`) ?? line, jobChain, 'Workflow evaluation limit exceeded'); capped = true; }
          return;
        }
        const scope = { inputs, matrix };
        if (hasRuns) {
          const value = resolve(raw['runs-on'], scope, typeof raw['runs-on'] !== 'string', charge);
          const whollyUnresolved = value === unresolved;
          const resolved = whollyUnresolved ? raw['runs-on'] : runnerValue(value);
          const runner = whollyUnresolved ? { class: 'unknown' as const } : classify(resolved, options.classifyOptions);
          const at = workflow.lines.get(`${id}:runs-on`) ?? line;
          const display = resolved === undefined ? 'undefined' : JSON.stringify(resolved);
          const description = whollyUnresolved ? 'runs-on is unresolved' : runner.class === 'unknown' ? 'runner is unknown' : `${runner.class === 'github-hosted' ? 'GitHub-hosted' : 'self-hosted'} runner in a ${options.visibility} repo`;
          const finding: Finding = { file, line: at, chain: jobChain, runsOn: resolved, class: runner.class, message: `${jobChain.join(' -> ')} runs on ${display}: ${description}` };
          add(result.jobs, finding);
          if (!isClassAllowed(runner.class, options.visibility)) add(result.violations, finding);
          if (runner.class === 'self-hosted' && runner.unknownLabels.length) add(result.warnings, { ...finding, message: `${jobChain.join(' -> ')} has unknown self-hosted labels: ${runner.unknownLabels.join(', ')}` });
          continue;
        }
        const at = workflow.lines.get(`${id}:uses`) ?? line;
        const uses = raw.uses;
        if (typeof uses !== 'string' || !/^\.\/\.github\/workflows\/[^/\\.][^/\\]*\.ya?ml$/.test(uses) || uses.includes('..')) {
          problem(file, at, jobChain, 'Unsupported reusable workflow reference; remote resolution is a later PR'); continue;
        }
        const path = uses.slice(2);
        if (stack.includes(path)) { problem(file, at, jobChain, 'Reusable workflow call cycle'); continue; }
        if (stack.length >= 10) { problem(file, at, jobChain, 'Reusable workflow nesting exceeds 10 levels'); continue; }
        const loaded = await load(path);
        if ('error' in loaded) {
          if (loaded.read) problem(file, at, jobChain, `Reusable workflow ${uses} could not be read`);
          else problem(path, loaded.line, [...jobChain, uses], loaded.error);
          continue;
        }
        const callee = loaded.workflow;
        const events = triggers(callee.data.on);
        if (!events?.includes('workflow_call')) { problem(file, at, jobChain, `Reusable workflow ${uses} does not declare workflow_call`); continue; }
        const call = record(callee.data.on) && record(callee.data.on.workflow_call) ? callee.data.on.workflow_call : {};
        const provided = raw.with === undefined ? {} : resolve(raw.with, scope, false, charge);
        if (!record(provided)) { problem(file, at, jobChain, 'Reusable workflow inputs are unresolved or invalid'); continue; }
        if ([...Object.keys(provided), ...Object.keys(record(call.inputs) ? call.inputs : {})].some(key => !asciiKey(key))) { problem(file, at, jobChain, 'Reusable workflow inputs are unresolved or invalid'); continue; }
        const supplied = new Set(Object.keys(provided).map(key => key.toLowerCase()));
        const definitions = record(call.inputs) ? Object.fromEntries(Object.entries(call.inputs).filter(([key]) => !supplied.has(key.toLowerCase()))) : {};
        const declared = record(call.inputs) ? call.inputs : {};
        const normalized = Object.fromEntries(Object.entries(provided).map(([key, value]) => {
          const name = Object.keys(declared).find(k => k.toLowerCase() === key.toLowerCase());
          const def = name === undefined ? undefined : declared[name];
          return [key, inputValue(record(def) ? def.type : undefined, value)];
        }));
        await visit(path, callee, { ...defaults(definitions), ...normalized }, [...jobChain, uses], [...stack, path]);
      }
      } catch { problem(file, workflow.lines.get(`${id}:${hasRuns ? 'runs-on' : 'uses'}`) ?? line, jobChain, 'Workflow evaluation limit exceeded or invalid data'); }
    }
  }
  for (const file of options.entryFiles) {
    const loaded = await load(file);
    if ('error' in loaded) { problem(file, loaded.line, [], loaded.error); continue; }
    const workflow = loaded.workflow;
    const events = triggers(workflow.data.on);
    if (!events) { problem(file, 1, [], 'Workflow has missing or invalid on'); continue; }
    // Validate jobs even for uncalled reusable workflows.
    if (!record(workflow.data.jobs) || !Object.keys(workflow.data.jobs).length) { problem(file, 1, [], 'Workflow has missing or empty jobs'); continue; }
    if (!events.some(e => e !== 'workflow_call')) {
      for (const [id, raw] of Object.entries(workflow.data.jobs)) {
        validJob(file, workflow, id, raw, [`job "${id}"`]);
      }
    }
    const inputValues = new Map<string, unknown[]>();
    if (events.includes('workflow_dispatch')) for (const [id, job] of Object.entries(workflow.data.jobs)) {
      let variants: (Record<string, unknown> | typeof unresolved)[];
      try { variants = contexts(workflow.data.on, events, file, workflow, id, job, inputValues); }
      catch { problem(file, workflow.lines.get(id) ?? 1, [`job "${id}"`], 'Workflow evaluation limit exceeded or invalid data'); continue; }
      for (const context of variants) await visit(file, workflow, context, [], [file], id);
    }
    if (events.some(e => e !== 'workflow_call' && e !== 'workflow_dispatch')) {
      try { await visit(file, workflow, {}, [], [file]); }
      catch { problem(file, 1, [], 'Workflow contains invalid or excessively complex data'); }
    }
  }
  return result;
}
