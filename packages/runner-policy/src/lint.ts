import {
  LineCounter,
  isAlias,
  isMap,
  isScalar,
  isSeq,
  parseDocument,
} from 'yaml';
import {
  classify,
  isClassAllowed,
  type ClassifyOptions,
  type RunnerClass,
} from './classify.js';
import {
  asciiKey,
  hasUnresolved,
  isPartial,
  mapPossible,
  partialPrefix,
  possibleValues,
  resolve,
  unresolved,
} from './expressions.js';
import { expandMatrix, validMatrixStructure } from './matrix.js';
import { validateYaml } from './yaml-validation.js';
import { isCommit, validRequest } from './references.js';
import type { Visibility } from './visibility.js';
import type {
  RemoteRequest,
  RemoteResult,
  RemoteReader,
} from './github-reader.js';

export interface LintOptions {
  visibility: Visibility;
  readFile: (repoRelativePath: string) => Promise<string | undefined>;
  entryFiles: readonly string[];
  classifyOptions?: ClassifyOptions;
  readRemote?: RemoteReader;
  unavailable?: 'warn' | 'error';
  /** Trusted exceptions; callers are responsible for loading these from base-commit configuration. */
  allowUnresolved?: readonly string[];
  requireShaPins?: 'off' | 'warn' | 'error';
}
export type FindingReason =
  | 'runner'
  | 'unresolved-runner'
  | 'remote-unavailable'
  | 'remote-unreadable'
  | 'remote-rejected'
  | 'remote-limit'
  | 'unresolved-inputs'
  | 'invalid'
  | 'sha-pin'
  | 'stale-exception';
export interface Finding {
  source: { file: string; line: number };
  reason: FindingReason;
  file: string;
  line: number;
  chain: string[];
  runsOn: unknown;
  class: RunnerClass;
  message: string;
}
export interface LintResult {
  jobs: Finding[];
  violations: Finding[];
  warnings: Finding[];
}
const record = (v: unknown): v is Record<string, unknown> =>
  v !== null &&
  typeof v === 'object' &&
  !Array.isArray(v) &&
  !possibleValues(v);
const refKey = (ref: string) => (isCommit(ref) ? ref.toLowerCase() : ref);
const remoteKey = (remote: RemoteRequest) =>
  `${remote.owner.toLowerCase()}/${remote.repo.toLowerCase()}/${remote.path}@${refKey(remote.ref)}`;
const validInput = (value: unknown) =>
  value === unresolved ||
  !!possibleValues(value) ||
  isPartial(value) ||
  typeof value === 'string' ||
  typeof value === 'number' ||
  typeof value === 'boolean';
function validRunner(value: unknown): boolean {
  const scalar = (v: unknown) =>
    v === unresolved ||
    !!possibleValues(v) ||
    isPartial(v) ||
    (typeof v === 'string' && !!v.trim());
  const labels = (v: unknown) =>
    scalar(v) || (Array.isArray(v) && v.every(scalar));
  return (
    labels(value) ||
    (record(value) &&
      Object.keys(value).every((k) => k === 'group' || k === 'labels') &&
      (!Object.hasOwn(value, 'group') || scalar(value.group)) &&
      (!Object.hasOwn(value, 'labels') || labels(value.labels)))
  );
}
function runnerValue(value: unknown): unknown {
  if (possibleValues(value))
    return `possible values: ${JSON.stringify(possibleValues(value))}`;
  if (value === unresolved) return '${{ unresolved }}';
  if (isPartial(value)) return `${partialPrefix(value)}\${{ unresolved }}`;
  if (Array.isArray(value)) return value.map(runnerValue);
  if (record(value))
    return Object.fromEntries(
      Object.entries(value).map(([key, item]) => [key, runnerValue(item)]),
    );
  return value;
}
function containsPossibilities(value: unknown): boolean {
  return (
    !!possibleValues(value) ||
    (Array.isArray(value)
      ? value.some(containsPossibilities)
      : record(value) && Object.values(value).some(containsPossibilities))
  );
}
function couldBeAllowed(
  value: unknown,
  visibility: Visibility,
  options?: ClassifyOptions,
  budget = { remaining: 256 },
): boolean {
  if (--budget.remaining < 0) return true;
  const choices = possibleValues(value);
  if (choices)
    return choices.some((choice) =>
      couldBeAllowed(choice, visibility, options, budget),
    );
  if (Array.isArray(value)) {
    const index = value.findIndex((item) => possibleValues(item));
    if (index >= 0)
      return possibleValues(value[index])!.some((choice) =>
        couldBeAllowed(
          value.map((item, i) => (i === index ? choice : item)),
          visibility,
          options,
          budget,
        ),
      );
  }
  if (record(value)) {
    const key = Object.keys(value).find(
      (k) =>
        possibleValues(value[k]) ||
        (Array.isArray(value[k]) &&
          (value[k] as unknown[]).some((item) => possibleValues(item))),
    );
    if (key) {
      const item = value[key];
      const variants =
        possibleValues(item) ??
        (item as unknown[]).flatMap(
          (entry, i, list) =>
            possibleValues(entry)?.map((choice) =>
              list.map((v, j) => (i === j ? choice : v)),
            ) ?? [],
        );
      return variants.some((choice) =>
        couldBeAllowed(
          { ...value, [key]: choice },
          visibility,
          options,
          budget,
        ),
      );
    }
  }
  if (value === unresolved) return true;
  const mapping = record(value) && !isPartial(value) ? value : undefined;
  const labels = mapping ? mapping.labels : value;
  const values =
    labels === undefined ? [] : Array.isArray(labels) ? labels : [labels];
  if (visibility === 'public') {
    return (
      (!mapping ||
        mapping.group === undefined ||
        mapping.group === unresolved ||
        (isPartial(mapping.group) && !partialPrefix(mapping.group))) &&
      values.every((label) => {
        if (label === unresolved) return true;
        if (!isPartial(label))
          return classify(label, options).class === 'github-hosted';
        const prefix = partialPrefix(label).toLowerCase();
        return [
          'ubuntu-',
          'windows-',
          'macos-',
          ...(options?.hostedLabels ?? []).map((item) => item.toLowerCase()),
        ].some(
          (hosted) => hosted.startsWith(prefix) || prefix.startsWith(hosted),
        );
      })
    );
  }
  if (visibility !== 'private' && visibility !== 'internal') return false;
  if (values.some((label) => label === unresolved || isPartial(label)))
    return true;
  if (
    (mapping?.group === unresolved || isPartial(mapping?.group)) &&
    (options?.selfHostedGroups?.length ?? 0) > 0
  )
    return true;
  const withoutUnknownGroup =
    mapping?.group === unresolved || isPartial(mapping?.group)
      ? Object.fromEntries(
          Object.entries(mapping!).filter(([key]) => key !== 'group'),
        )
      : value;
  const classified = classify(withoutUnknownGroup, options);
  return (
    classified.class === 'self-hosted' ||
    ('optIn' in classified && !!classified.optIn)
  );
}
function inputValue(type: unknown, value: unknown, dispatch = false): unknown {
  if (possibleValues(value))
    return mapPossible(value, (choice) => inputValue(type, choice, dispatch));
  if (!dispatch && type !== 'string' && type !== 'number' && type !== 'boolean')
    return unresolved;
  if (type === 'string' || type === 'choice' || type === 'environment') {
    if (isPartial(value)) return value;
    return typeof value === 'string'
      ? value
      : typeof value === 'boolean' ||
          (typeof value === 'number' &&
            Number.isFinite(value) &&
            Math.abs(value) < 1e15 &&
            !Object.is(value, -0))
        ? String(value)
        : unresolved;
  }
  return (type === 'number' && typeof value === 'number') ||
    (type === 'boolean' && typeof value === 'boolean')
    ? value
    : unresolved;
}
type Workflow = {
  commit?: string;
  data: Record<string, unknown>;
  lines: Map<string, number>;
  pins: { line: number; uses: string }[];
};
type LoadResult =
  | { workflow: Workflow }
  | {
      error: string;
      line: number;
      read: boolean;
      unavailable?: boolean;
      rejected?: boolean;
      limit?: boolean;
    };

export async function lint(options: LintOptions): Promise<LintResult> {
  const readRemote = options.readRemote?.forRun?.() ?? options.readRemote;
  const result: LintResult = { jobs: [], violations: [], warnings: [] };
  const seen = new Set<string>();
  const cache = new Map<string, Promise<LoadResult>>();
  const exceptions = (options.allowUnresolved ?? []).map((entry) => {
    const match = /^([^/:]+\.ya?ml):([A-Za-z_][A-Za-z0-9_-]*)$/.exec(entry);
    if (!match || match[1]!.includes('..'))
      throw new Error(`Malformed allowUnresolved entry: ${entry}`);
    return {
      entry,
      file: `.github/workflows/${match[1]}`,
      job: match[2]!,
      matched: false,
    };
  });
  let activeSource: { file: string; line: number } | undefined;
  let checkedJobs: { file: string; job: string }[] = [];
  const remoteFiles = new Set<string>();
  let scanWork = 0;
  const charge = (amount: number) => {
    if ((scanWork += amount) > 1000000) throw new Error('evaluation limit');
  };
  let work = 0;
  let capped = false;
  function add(target: Finding[], finding: Finding) {
    const key = JSON.stringify([
      target === result.violations ? 'v' : 'w',
      finding,
    ]);
    if (!seen.has(key)) {
      seen.add(key);
      target.push(finding);
    }
  }
  function report(finding: Finding) {
    if (
      finding.reason === 'remote-unavailable' &&
      options.unavailable === 'error'
    ) {
      add(result.violations, finding);
      return;
    }
    const allowed = [
      'unresolved-runner',
      'remote-unavailable',
      'remote-unreadable',
      'unresolved-inputs',
    ].includes(finding.reason)
      ? exceptions.filter((e) =>
          checkedJobs.some((j) => j.file === e.file && j.job === e.job),
        )
      : [];
    if (allowed.length) {
      allowed.forEach((e) => {
        e.matched = true;
      });
      add(result.warnings, {
        ...finding,
        message: `${finding.message} (allowed by allowUnresolved)`,
      });
    } else if (
      finding.reason === 'remote-unavailable' &&
      options.unavailable === 'warn'
    )
      add(result.warnings, finding);
    else add(result.violations, finding);
  }
  function problem(
    file: string,
    line: number,
    chain: string[],
    message: string,
    runsOn: unknown = undefined,
    runnerClass: RunnerClass = 'unknown',
    reason: FindingReason = 'invalid',
  ) {
    report({
      file,
      line,
      chain,
      runsOn,
      class: runnerClass,
      message,
      reason,
      source: activeSource ?? { file, line },
    });
  }
  function load(file: string, remote?: RemoteRequest): Promise<LoadResult> {
    const key = remote ? remoteKey(remote) : file;
    let promise = cache.get(key);
    if (promise) return promise;
    promise = (async () => {
      let text: string | undefined;
      let commit: string | undefined;
      if (remote) {
        let response: RemoteResult;
        try {
          response = readRemote
            ? await readRemote(remote)
            : { status: 'unavailable' };
        } catch {
          response = { status: 'unavailable' };
        }
        if (response.status === 'too-large')
          return {
            error: 'Workflow exceeds size limit',
            line: 1,
            read: false,
            limit: true,
          };
        if (response.status !== 'found')
          return {
            error: 'Workflow could not be read',
            line: 1,
            read: true,
            unavailable: response.status === 'unavailable',
            rejected: response.status === 'rejected',
          };
        if (
          !isCommit(response.commit ?? '') ||
          (isCommit(remote.ref) &&
            response.commit.toLowerCase() !== remote.ref.toLowerCase())
        )
          return {
            error: 'Workflow commit is unreadable',
            line: 1,
            read: true,
            rejected: true,
          };
        commit = response.commit.toLowerCase();
        text = response.text;
      } else {
        try {
          text = await options.readFile(file);
        } catch {
          return { error: 'Workflow could not be read', line: 1, read: true };
        }
        if (text === undefined)
          return { error: 'Workflow could not be read', line: 1, read: true };
      }
      if (text.length > 2000000)
        return {
          error: 'Workflow exceeds size limit',
          line: 1,
          read: false,
          limit: !!remote,
        };
      const counter = new LineCounter();
      try {
        const doc = parseDocument(text, {
          lineCounter: counter,
          uniqueKeys: false,
        });
        if (doc.errors.length || !isMap(doc.contents)) {
          const offset = doc.errors[0]?.pos[0] ?? 0;
          return {
            error: doc.errors.length
              ? `Invalid workflow YAML: ${doc.errors[0]!.message}`
              : 'Workflow must be a mapping',
            line: counter.linePos(offset).line,
            read: false,
          };
        }
        const budget = { nodes: 0, aliasOffset: 0 };
        const invalid = validateYaml(
          doc.contents,
          (alias) => alias.resolve(doc),
          [],
          0,
          budget,
        );
        if (invalid)
          return {
            error: invalid.message,
            line: counter.linePos(invalid.offset).line,
            read: false,
          };
        let data: unknown;
        try {
          data = doc.toJS();
        } catch (error) {
          return {
            error: `Invalid workflow YAML: ${error instanceof Error ? error.message : 'alias expansion failed'}`,
            line: counter.linePos(budget.aliasOffset).line,
            read: false,
          };
        }
        if (!record(data))
          return { error: 'Workflow must be a mapping', line: 1, read: false };
        const lines = new Map<string, number>();
        const pins: { line: number; uses: string }[] = [];
        const pin = (pair: import('yaml').Pair, occurrence?: number) => {
          const value = isAlias(pair.value)
            ? pair.value.resolve(doc)
            : pair.value;
          if (
            String((pair.key as { value?: unknown })?.value) !== 'uses' ||
            !isScalar(value) ||
            typeof value.value !== 'string'
          )
            return;
          const uses = value.value;
          if (
            !/^(?:\.\/|\$\/|docker:\/\/)/.test(uses) &&
            /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+(?:\/[^@\s]+)?@[^@\s]+$/.test(
              uses,
            ) &&
            !/^[0-9a-f]{40}$/i.test(uses.slice(uses.lastIndexOf('@') + 1))
          ) {
            pins.push({
              line: counter.linePos(
                occurrence ??
                  (pair.key as { range?: number[] })?.range?.[0] ??
                  0,
              ).line,
              uses,
            });
          }
        };
        for (const pair of doc.contents.items) {
          if (
            String((pair.key as { value?: unknown })?.value) !== 'jobs' ||
            !isMap(pair.value)
          )
            continue;
          for (const job of pair.value.items) {
            const id = String((job.key as { value?: unknown })?.value);
            const jobOffset =
              (job.key as { range?: number[] })?.range?.[0] ?? 0;
            lines.set(id, counter.linePos(jobOffset).line);
            const jobValue = isAlias(job.value)
              ? job.value.resolve(doc)
              : job.value;
            if (isMap(jobValue))
              for (const field of jobValue.items) {
                pin(field, isAlias(job.value) ? jobOffset : undefined);
                if (
                  String((field.key as { value?: unknown })?.value) === 'steps'
                ) {
                  const steps = isAlias(field.value)
                    ? field.value.resolve(doc)
                    : field.value;
                  const stepsOffset = isAlias(job.value)
                    ? jobOffset
                    : isAlias(field.value)
                      ? field.value.range?.[0]
                      : undefined;
                  if (isSeq(steps))
                    for (const step of steps.items) {
                      const stepValue = isAlias(step)
                        ? step.resolve(doc)
                        : step;
                      const occurrence =
                        stepsOffset ??
                        (isAlias(step) ? step.range?.[0] : undefined);
                      if (isMap(stepValue))
                        for (const item of stepValue.items)
                          pin(item, occurrence);
                    }
                }
                const key = String((field.key as { value?: unknown })?.value);
                const offset =
                  (field.key as { range?: number[] })?.range?.[0] ?? jobOffset;
                lines.set(`${id}:${key}`, counter.linePos(offset).line);
              }
          }
        }
        return { workflow: { data, lines, pins, commit } };
      } catch (error) {
        return {
          error: `Invalid workflow YAML: ${error instanceof Error ? error.message : 'unknown error'}`,
          line: 1,
          read: false,
        };
      }
    })();
    cache.set(key, promise);
    return promise;
  }
  function triggers(on: unknown): string[] | undefined {
    if (typeof on === 'string' && on) return [on];
    if (
      Array.isArray(on) &&
      on.length &&
      on.every((v) => typeof v === 'string' && v)
    )
      return on;
    if (record(on) && Object.keys(on).length) return Object.keys(on);
    return undefined;
  }
  function defaults(
    definitions: unknown,
    dispatch = false,
  ): Record<string, unknown> {
    if (!record(definitions)) return {};
    return Object.fromEntries(
      Object.entries(definitions).map(([key, raw]) => {
        const def = record(raw) ? raw : {};
        const type = dispatch && def.type === undefined ? 'string' : def.type;
        const value = Object.hasOwn(def, 'default')
          ? def.default
          : type === 'boolean'
            ? false
            : type === 'number'
              ? 0
              : '';
        const resolved = resolve(
          value,
          { inputs: unresolved, matrix: unresolved },
          false,
          charge,
        );
        return [key, inputValue(type, resolved, dispatch)];
      }),
    );
  }
  function contexts(
    on: unknown,
    events: string[],
    file: string,
    workflow: Workflow,
    id: string,
    job: unknown,
    inputValues: Map<string, unknown[]>,
  ): (Record<string, unknown> | typeof unresolved)[] {
    const all: (Record<string, unknown> | typeof unresolved)[] = [];
    if (events.includes('workflow_dispatch')) {
      const dispatch =
        record(on) && record(on.workflow_dispatch) ? on.workflow_dispatch : {};
      const defs = record(dispatch.inputs) ? dispatch.inputs : {};
      const strings: string[] = [];
      const collect = (value: unknown): void => {
        if (typeof value === 'string') strings.push(value);
        else if (Array.isArray(value)) value.forEach(collect);
        else if (record(value))
          for (const [key, item] of Object.entries(value)) {
            strings.push(key);
            collect(item);
          }
      };
      if (record(job))
        [job['runs-on'], job.strategy, job.uses, job.with].forEach(collect);
      const relevant = strings.join('\n').toLowerCase();
      const computed = strings.some(
        (value) =>
          value.includes('${{') &&
          /\binputs\b/i.test(
            value
              .replace(/\binputs\s*\[\s*'(?:[^']|'')*'\s*\]/gi, '')
              .replace(/\binputs\s*\.\s*[a-z_][\w-]*/gi, ''),
          ),
      );
      let variants: Record<string, unknown>[] = [{}];
      for (const [key, raw] of Object.entries(defs)) {
        if (!computed && !relevant.includes(key.toLowerCase())) {
          variants = variants.map((v) => ({ ...v, [key]: unresolved }));
          continue;
        }
        let uniqueValues = inputValues.get(key);
        if (!uniqueValues) {
          const def = record(raw) ? raw : {};
          const fallback = defaults({ [key]: def }, true)[key];
          const values =
            def.type === 'boolean'
              ? [true, false]
              : def.type === 'number' && typeof fallback === 'number'
                ? [
                    fallback,
                    Object.hasOwn(def, 'default') ? String(fallback) : '',
                  ]
                : def.type === 'choice' &&
                    Array.isArray(def.options) &&
                    def.options.length
                  ? def.options.map((value) =>
                      inputValue(
                        def.type,
                        resolve(
                          value,
                          { inputs: unresolved, matrix: unresolved },
                          false,
                          charge,
                        ),
                        true,
                      ),
                    )
                  : [fallback];
          if (Object.hasOwn(def, 'default') && !values.includes(fallback))
            values.push(fallback);
          uniqueValues = [...new Set(values)];
          inputValues.set(key, uniqueValues);
        }
        if (variants.length * uniqueValues.length > 256) {
          problem(
            file,
            workflow.lines.get(id) ?? 1,
            [`job "${id}"`],
            'Workflow dispatch expansion limit exceeded',
          );
          all.push(unresolved);
          variants = [];
          break;
        }
        variants = variants.flatMap((v) =>
          uniqueValues.map((value) => ({ ...v, [key]: value })),
        );
      }
      all.push(...variants);
    }
    return all;
  }
  function validJob(
    file: string,
    workflow: Workflow,
    id: string,
    raw: unknown,
    chain: string[],
  ): raw is Record<string, unknown> {
    const line = workflow.lines.get(id) ?? 1;
    if (!record(raw)) {
      problem(file, line, chain, 'Job must be a mapping');
      return false;
    }
    const hasRuns = Object.hasOwn(raw, 'runs-on');
    if (hasRuns === Object.hasOwn(raw, 'uses')) {
      problem(
        file,
        workflow.lines.get(`${id}:${hasRuns ? 'runs-on' : 'uses'}`) ?? line,
        chain,
        'Job must have exactly one of runs-on or uses',
      );
      return false;
    }
    if (
      !hasRuns &&
      Object.keys(raw).some(
        (key) =>
          ![
            'name',
            'uses',
            'with',
            'secrets',
            'strategy',
            'needs',
            'if',
            'concurrency',
            'permissions',
          ].includes(key),
      )
    ) {
      problem(file, line, chain, 'Invalid reusable workflow job field');
      return false;
    }
    if (
      !hasRuns &&
      Object.hasOwn(raw, 'secrets') &&
      raw.secrets !== 'inherit' &&
      !record(raw.secrets)
    ) {
      problem(file, line, chain, 'Invalid reusable workflow secrets');
      return false;
    }
    if (hasRuns && !validRunner(raw['runs-on'])) {
      problem(
        file,
        workflow.lines.get(`${id}:runs-on`) ?? line,
        chain,
        'Invalid runs-on declaration',
      );
      return false;
    }
    if (raw.with !== undefined) {
      const provided = raw.with;
      if (
        !(typeof provided === 'string' && provided.includes('${{')) &&
        (!record(provided) ||
          Object.keys(provided).some((key) => !asciiKey(key)) ||
          Object.values(provided).some((value) => !validInput(value)))
      ) {
        problem(
          file,
          workflow.lines.get(`${id}:with`) ?? line,
          chain,
          'Invalid reusable workflow inputs',
        );
        return false;
      }
    }
    if (raw.strategy !== undefined && !record(raw.strategy)) {
      problem(
        file,
        workflow.lines.get(`${id}:strategy`) ?? line,
        chain,
        'Invalid strategy declaration',
      );
      return false;
    }
    if (record(raw.strategy) && !validMatrixStructure(raw.strategy.matrix)) {
      problem(
        file,
        workflow.lines.get(`${id}:strategy`) ?? line,
        chain,
        'Invalid matrix declaration',
      );
      return false;
    }
    return true;
  }
  async function visit(
    file: string,
    workflow: Workflow,
    inputs: unknown,
    chain: string[],
    stack: { symbolic: string; immutable: string }[],
    entryJob?: string,
    remote?: RemoteRequest,
  ) {
    const jobs = workflow.data.jobs;
    if (!record(jobs) || !Object.keys(jobs).length) {
      problem(file, 1, chain, 'Workflow has missing or empty jobs');
      return;
    }
    const parentJobs = checkedJobs;
    try {
      for (const [id, raw] of Object.entries(jobs)) {
        checkedJobs = parentJobs;
        if (entryJob !== undefined && id !== entryJob) continue;
        if (!remote) checkedJobs = [...checkedJobs, { file, job: id }];
        const jobChain = [...chain, `job "${id}"`];
        const line = workflow.lines.get(id) ?? 1;
        if (!validJob(file, workflow, id, raw, jobChain)) continue;
        const hasRuns = Object.hasOwn(raw, 'runs-on');
        const strategy = record(raw.strategy) ? raw.strategy : {};
        try {
          const expansion = expandMatrix(strategy.matrix, inputs, charge);
          if (expansion.status !== 'ok') {
            problem(
              file,
              workflow.lines.get(`${id}:strategy`) ?? line,
              jobChain,
              expansion.status === 'limit'
                ? 'Matrix expansion limit exceeded'
                : 'Invalid matrix declaration',
            );
            continue;
          }
          const rows = expansion.rows;
          const providedRows = !hasRuns
            ? rows.map((matrix) => {
                const value =
                  raw.with === undefined
                    ? {}
                    : resolve(raw.with, { inputs, matrix }, false, charge);
                return isPartial(value) || possibleValues(value)
                  ? unresolved
                  : value;
              })
            : [];
          const invalidInputs = providedRows.map(
            (provided) =>
              provided !== unresolved &&
              (!record(provided) ||
                Object.keys(provided).some((key) => !asciiKey(key)) ||
                Object.values(provided).some((value) => !validInput(value))),
          );
          if (invalidInputs.some(Boolean))
            problem(
              file,
              workflow.lines.get(`${id}:with`) ?? line,
              jobChain,
              'Invalid reusable workflow inputs',
            );
          for (const [rowIndex, matrix] of rows.entries()) {
            if (++work > 10000) {
              if (!capped) {
                problem(
                  file,
                  workflow.lines.get(`${id}:${hasRuns ? 'runs-on' : 'uses'}`) ??
                    line,
                  jobChain,
                  'Workflow evaluation limit exceeded',
                );
                capped = true;
              }
              return;
            }
            const scope = { inputs, matrix };
            if (hasRuns) {
              const declaration = raw['runs-on'];
              const value = resolve(declaration, scope, false, charge);
              if (!validRunner(value)) {
                problem(
                  file,
                  workflow.lines.get(`${id}:runs-on`) ?? line,
                  jobChain,
                  'Invalid runs-on declaration',
                );
                continue;
              }
              const whollyUnresolved = value === unresolved;
              const resolved = whollyUnresolved
                ? raw['runs-on']
                : runnerValue(value);
              const runner =
                whollyUnresolved ||
                (hasUnresolved(value) && containsPossibilities(value))
                  ? { class: 'unknown' as const }
                  : classify(resolved, options.classifyOptions);
              const at = workflow.lines.get(`${id}:runs-on`) ?? line;
              const display =
                resolved === undefined ? 'undefined' : JSON.stringify(resolved);
              const description = whollyUnresolved
                ? 'runs-on is unresolved'
                : runner.class === 'unknown'
                  ? 'runner is unknown'
                  : `${runner.class === 'github-hosted' ? 'GitHub-hosted' : 'self-hosted'} runner in a ${options.visibility} repo`;
              const finding: Finding = {
                file,
                line: at,
                source: activeSource ?? { file, line: at },
                reason:
                  hasUnresolved(value) &&
                  couldBeAllowed(
                    value,
                    options.visibility,
                    options.classifyOptions,
                  )
                    ? 'unresolved-runner'
                    : 'runner',
                chain: jobChain,
                runsOn: resolved,
                class: runner.class,
                message: `${jobChain.join(' -> ')} runs on ${display}: ${description}`,
              };
              add(result.jobs, finding);
              if (
                !isClassAllowed(
                  runner.class,
                  options.visibility,
                  'optIn' in runner && !!runner.optIn,
                )
              )
                report(finding);
              if (runner.class === 'self-hosted' && runner.unknownLabels.length)
                add(result.warnings, {
                  ...finding,
                  message: `${jobChain.join(' -> ')} has unknown self-hosted labels: ${runner.unknownLabels.join(', ')}`,
                });
              continue;
            }
            const at = workflow.lines.get(`${id}:uses`) ?? line;
            const uses = raw.uses;
            const provided = providedRows[rowIndex];
            const local =
              typeof uses === 'string' &&
              /^(?:\.\/|\$\/)\.github\/workflows\/[A-Za-z0-9_][A-Za-z0-9_.-]*\.ya?ml$/.test(
                uses,
              ) &&
              !uses.includes('..');
            const match =
              typeof uses === 'string'
                ? /^([A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?)\/([A-Za-z0-9_.-]+)\/(\.github\/workflows\/[A-Za-z0-9_][A-Za-z0-9_.-]*\.ya?ml)@([^@\s]+)$/.exec(
                    uses,
                  )
                : null;
            if (
              !local &&
              (!match ||
                match[3]!.includes('..') ||
                !validRequest({
                  owner: match[1]!,
                  repo: match[2]!,
                  path: match[3]!,
                  ref: match[4]!,
                }))
            ) {
              problem(
                file,
                at,
                jobChain,
                'Invalid or unsupported reusable workflow reference',
              );
              continue;
            }
            const path = local ? (uses as string).slice(2) : match![3]!;
            const target: RemoteRequest | undefined = local
              ? remote
                ? { ...remote, path }
                : undefined
              : {
                  owner: match![1]!,
                  repo: match![2]!,
                  path,
                  ref: refKey(match![4]!),
                };
            const identity = target ? remoteKey(target) : path;
            const displayFile = target
              ? `${target.owner}/${target.repo}/${target.path}@${target.ref}`
              : path;
            const inStack = (key: string) =>
              stack.some(
                (item) => item.symbolic === key || item.immutable === key,
              );
            if (inStack(identity)) {
              problem(file, at, jobChain, 'Reusable workflow call cycle');
              continue;
            }
            if (stack.length >= 10) {
              problem(
                file,
                at,
                jobChain,
                'Reusable workflow nesting exceeds 10 levels',
              );
              continue;
            }
            if (invalidInputs[rowIndex]) continue;
            if (target && !remoteFiles.has(identity)) {
              if (remoteFiles.size >= 100) {
                problem(
                  file,
                  at,
                  jobChain,
                  'Remote workflow file limit exceeded',
                );
                continue;
              }
              remoteFiles.add(identity);
            }
            const loaded = await load(displayFile, target);
            if ('error' in loaded) {
              if (loaded.read) {
                if (target)
                  problem(
                    file,
                    at,
                    jobChain,
                    loaded.rejected
                      ? `Reusable workflow ${uses} could not be read: unexpected redirect or commit in the answer`
                      : `Reusable workflow ${uses} could not be read${loaded.unavailable ? ' (temporarily unavailable)' : '; a token with contents read is needed if it is in a private repo'}`,
                    undefined,
                    'unknown',
                    loaded.rejected
                      ? 'remote-rejected'
                      : loaded.unavailable
                        ? 'remote-unavailable'
                        : 'remote-unreadable',
                  );
                else
                  problem(
                    file,
                    at,
                    jobChain,
                    `Reusable workflow ${uses} could not be read`,
                  );
              } else {
                const saved = activeSource;
                if (target && !saved) activeSource = { file, line: at };
                problem(
                  displayFile,
                  loaded.line,
                  [...jobChain, uses as string],
                  loaded.error,
                  undefined,
                  'unknown',
                  loaded.limit ? 'remote-limit' : 'invalid',
                );
                activeSource = saved;
              }
              continue;
            }
            const callee = loaded.workflow;
            const immutableTarget =
              target && callee.commit
                ? { ...target, ref: callee.commit }
                : target;
            const immutableIdentity = immutableTarget
              ? remoteKey(immutableTarget)
              : identity;
            if (target) {
              cache.set(immutableIdentity, Promise.resolve(loaded));
              remoteFiles.delete(identity);
              remoteFiles.add(immutableIdentity);
            }
            if (immutableIdentity !== identity && inStack(immutableIdentity)) {
              problem(file, at, jobChain, 'Reusable workflow call cycle');
              continue;
            }
            const events = triggers(callee.data.on);
            if (!events?.includes('workflow_call')) {
              problem(
                file,
                at,
                jobChain,
                `Reusable workflow ${uses} does not declare workflow_call`,
              );
              continue;
            }
            const call =
              record(callee.data.on) && record(callee.data.on.workflow_call)
                ? callee.data.on.workflow_call
                : {};
            const suppliedValues: Record<string, unknown> = record(provided)
              ? provided
              : Object.fromEntries(
                  Object.keys(record(call.inputs) ? call.inputs : {}).map(
                    (key) => [key, unresolved],
                  ),
                );
            if (
              [
                ...Object.keys(suppliedValues),
                ...Object.keys(record(call.inputs) ? call.inputs : {}),
              ].some((key) => !asciiKey(key))
            ) {
              problem(
                file,
                at,
                jobChain,
                'Reusable workflow inputs are unresolved or invalid',
              );
              continue;
            }
            const supplied = new Set(
              Object.keys(suppliedValues).map((key) => key.toLowerCase()),
            );
            const definitions = record(call.inputs)
              ? Object.fromEntries(
                  Object.entries(call.inputs).filter(
                    ([key]) => !supplied.has(key.toLowerCase()),
                  ),
                )
              : {};
            const declared = record(call.inputs) ? call.inputs : {};
            const normalized = Object.fromEntries(
              Object.entries(suppliedValues).map(([key, value]) => {
                const name = Object.keys(declared).find(
                  (k) => k.toLowerCase() === key.toLowerCase(),
                );
                const def = name === undefined ? undefined : declared[name];
                return [
                  key,
                  inputValue(record(def) ? def.type : undefined, value),
                ];
              }),
            );
            const savedSource = activeSource;
            if (target && !activeSource) activeSource = { file, line: at };
            try {
              await visit(
                displayFile,
                callee,
                { ...defaults(definitions), ...normalized },
                [...jobChain, uses as string],
                [
                  ...stack,
                  { symbolic: identity, immutable: immutableIdentity },
                ],
                undefined,
                immutableTarget,
              );
            } finally {
              activeSource = savedSource;
            }
          }
        } catch {
          problem(
            file,
            workflow.lines.get(`${id}:${hasRuns ? 'runs-on' : 'uses'}`) ?? line,
            jobChain,
            'Workflow evaluation limit exceeded or invalid data',
          );
        }
      }
    } finally {
      checkedJobs = parentJobs;
    }
  }
  for (const file of options.entryFiles) {
    const loaded = await load(file);
    if ('error' in loaded) {
      problem(file, loaded.line, [], loaded.error);
      continue;
    }
    const workflow = loaded.workflow;
    const pinLines = new Set<number>();
    if (options.requireShaPins !== 'off')
      for (const pin of workflow.pins) {
        if (pinLines.has(pin.line)) continue;
        pinLines.add(pin.line);
        const finding: Finding = {
          file,
          line: pin.line,
          source: { file, line: pin.line },
          reason: 'sha-pin',
          chain: [],
          runsOn: undefined,
          class: 'unknown',
          message: `Remote uses ${pin.uses} is not pinned to a full SHA`,
        };
        add(
          options.requireShaPins === 'error'
            ? result.violations
            : result.warnings,
          finding,
        );
      }
    const events = triggers(workflow.data.on);
    if (!events) {
      problem(file, 1, [], 'Workflow has missing or invalid on');
      continue;
    }
    // Validate jobs even for uncalled reusable workflows.
    if (
      !record(workflow.data.jobs) ||
      !Object.keys(workflow.data.jobs).length
    ) {
      problem(file, 1, [], 'Workflow has missing or empty jobs');
      continue;
    }
    if (!events.some((e) => e !== 'workflow_call')) {
      for (const [id, raw] of Object.entries(workflow.data.jobs)) {
        validJob(file, workflow, id, raw, [`job "${id}"`]);
      }
    }
    const inputValues = new Map<string, unknown[]>();
    if (events.includes('workflow_dispatch'))
      for (const [id, job] of Object.entries(workflow.data.jobs)) {
        let variants: (Record<string, unknown> | typeof unresolved)[];
        try {
          variants = contexts(
            workflow.data.on,
            events,
            file,
            workflow,
            id,
            job,
            inputValues,
          );
        } catch {
          problem(
            file,
            workflow.lines.get(id) ?? 1,
            [`job "${id}"`],
            'Workflow evaluation limit exceeded or invalid data',
          );
          continue;
        }
        for (const context of variants)
          await visit(
            file,
            workflow,
            context,
            [],
            [{ symbolic: file, immutable: file }],
            id,
          );
      }
    if (
      events.some((e) => e !== 'workflow_call' && e !== 'workflow_dispatch')
    ) {
      try {
        await visit(
          file,
          workflow,
          {},
          [],
          [{ symbolic: file, immutable: file }],
        );
      } catch {
        problem(
          file,
          1,
          [],
          'Workflow contains invalid or excessively complex data',
        );
      }
    }
  }
  for (const entry of exceptions.filter((e) => !e.matched)) {
    const finding: Finding = {
      file: entry.file,
      line: 1,
      source: { file: entry.file, line: 1 },
      reason: 'stale-exception',
      chain: [],
      runsOn: undefined,
      class: 'unknown',
      message: `Unused allowUnresolved entry: ${entry.entry}`,
    };
    add(result.warnings, finding);
  }
  return result;
}
