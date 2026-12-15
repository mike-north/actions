import { isMap, parseDocument } from 'yaml';
import { createGitHubReader } from '../github-reader.js';
import { resolveVisibility } from '../visibility.js';
import { checkRuntime } from '../runtime.js';
import { lint, type LintResult } from '../lint.js';
import { formatAnnotations } from '../annotations.js';
import { validateYaml } from '../yaml-validation.js';

type Env = Record<string, string | undefined>;
type Pins = 'off' | 'warn' | 'error';
interface Config { hostedLabels?: string[]; knownLabels?: string[]; allowUnresolved?: string[]; pins: Pins }
export interface Dependencies { env: Env; event: unknown; fetch: typeof fetch; log: (line: string) => void; output: (name: string, value: string) => void; summary: (text: string) => void }
const record = (value: unknown): value is Record<string, unknown> => !!value && typeof value === 'object' && !Array.isArray(value);
const escapeCommand = (value: string) => value.replace(/%/g, '%25').replace(/\r/g, '%0D').replace(/\n/g, '%0A');
const escapeTable = (value: unknown) => String(value ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/\|/g, '&#124;').replace(/[\r\n]/g, ' ');
function parseConfig(text: string): Config {
  const config: Config = { pins: 'warn' };
  if (!text.trim()) return config;
  const doc = parseDocument(text, { uniqueKeys: false });
  if (doc.errors.length) throw new Error(`Invalid runner-policy config: ${doc.errors[0]!.message}`);
  if (!isMap(doc.contents)) throw new Error('runner-policy config must be a mapping');
  const invalid = validateYaml(doc.contents, alias => alias.resolve(doc));
  if (invalid) throw new Error(`Invalid runner-policy config: ${invalid.message}`);
  const value: unknown = doc.toJS();
  if (!record(value)) throw new Error('runner-policy config must be a mapping');
  for (const [key, item] of Object.entries(value)) {
    if (key === 'require-sha-pins') {
      if (item !== 'off' && item !== 'warn' && item !== 'error') throw new Error(`Invalid config key ${key}`);
      config.pins = item;
      continue;
    }
    if (!['hosted-labels', 'known-labels', 'allow-unresolved'].includes(key)) throw new Error(`Unknown config key: ${key}`);
    if (!Array.isArray(item) || item.some(entry => typeof entry !== 'string' || !entry.trim())) throw new Error(`Invalid config key ${key}: expected a list of nonempty strings`);
    if (key === 'hosted-labels') {
      if (item.some(entry => entry.trim().toLowerCase() === 'self-hosted')) throw new Error('Invalid hosted-labels entry: self-hosted');
      config.hostedLabels = item;
    } else if (key === 'known-labels') config.knownLabels = item;
    else {
      for (const entry of item) if (!/^[^/:]+\.ya?ml:[A-Za-z_][A-Za-z0-9_-]*$/.test(entry) || entry.includes('..')) throw new Error(`Invalid allow-unresolved entry: ${entry}`);
      config.allowUnresolved = item;
    }
  }
  return config;
}
function baseRef(eventName: string, event: Record<string, unknown>, repository: Record<string, unknown>): string {
  let ref: unknown;
  if (/^pull_request(?:_|$)/.test(eventName)) {
    const pr = event.pull_request;
    ref = record(pr) && record(pr.base) ? pr.base.sha : undefined;
  } else if (eventName === 'merge_group') {
    ref = record(event.merge_group) ? event.merge_group.base_sha : undefined;
  } else ref = repository.default_branch;
  if (typeof ref !== 'string' || !ref.trim()) throw new Error('Unable to determine trusted base ref for runner-policy config');
  if ((eventName.startsWith('pull_request') || eventName === 'merge_group') && !/^[a-f0-9]{40}$/i.test(ref)) throw new Error('Invalid trusted base commit SHA');
  return ref;
}
function reportJson(visibility: unknown, source: unknown, runtime: unknown, result: LintResult): string {
  const compact = (list: typeof result.violations) => list.map(({ source: location, reason, message }) => ({ source: location, reason, message }));
  const report = { visibility, source, runtime, violations: compact(result.violations), warnings: compact(result.warnings), truncated: false };
  while (Buffer.byteLength(JSON.stringify(report)) > 500000 && (report.violations.length || report.warnings.length)) {
    report.truncated = true;
    if (report.warnings.length >= report.violations.length) report.warnings.pop(); else report.violations.pop();
  }
  return JSON.stringify(report);
}
export async function run(deps: Dependencies): Promise<number> {
  const { env, log, output } = deps;
  const mode = (env.INPUT_MODE ?? '').trim() || 'auto';
  const pinInput = (env['INPUT_REQUIRE-SHA-PINS'] ?? '').trim();
  const token = (env.INPUT_TOKEN ?? '').trim();
  if (!['auto', 'private', 'public'].includes(mode)) throw new Error(`Invalid mode input: ${mode}`);
  if (pinInput && !['off', 'warn', 'error'].includes(pinInput)) throw new Error(`Invalid require-sha-pins input: ${pinInput}`);
  const repo = env.GITHUB_REPOSITORY?.match(/^([A-Za-z0-9-]+)\/([A-Za-z0-9_.-]+)$/);
  const sha = env.GITHUB_SHA;
  const eventName = env.GITHUB_EVENT_NAME;
  if (!repo || !sha || !/^[a-f0-9]{40}$/i.test(sha) || !eventName || !env.GITHUB_API_URL || !env.RUNNER_ENVIRONMENT || !record(deps.event)) throw new Error('Missing or malformed GitHub event, repository, SHA, event name, API URL, or runner environment');
  const owner = repo[1]!;
  const name = repo[2]!;
  const reader = createGitHubReader({ token, apiUrl: env.GITHUB_API_URL, fetch: deps.fetch });
  const api = reader.request!;
  const repoPath = `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(name)}`;
  let metadata: Record<string, unknown> | undefined;
  async function getMetadata() {
    if (metadata) return metadata;
    const response = await api(repoPath);
    if (response.status !== 'found') throw new Error('Repository metadata could not be read');
    const data: unknown = JSON.parse(response.text);
    if (!record(data)) throw new Error('Invalid repository metadata');
    metadata = data;
    return data;
  }
  const visibility = await resolveVisibility(deps.event, getMetadata, { mode });
  output('visibility', visibility.visibility);
  if (visibility.source === 'mode') log('::warning::Repository visibility could not be verified; using mode input.');
  const runtime = checkRuntime(env.RUNNER_ENVIRONMENT, visibility.visibility);
  if (!runtime.allowed) log(`::error::${escapeCommand(runtime.message)}`);
  const eventRepository = record(deps.event.repository) ? deps.event.repository : {};
  let baseRepository = eventRepository;
  if (!eventName.startsWith('pull_request') && eventName !== 'merge_group' && typeof eventRepository.default_branch !== 'string') baseRepository = await getMetadata();
  const base = baseRef(eventName, deps.event, baseRepository);
  const configPath = '.github/runner-policy.yml';
  // Branch names are read directly through contents so the default branch is not confused with a tag.
  const configResponse = await api(`${repoPath}/contents/${configPath}`, `?ref=${encodeURIComponent(base)}`);
  if (configResponse.status !== 'found' && configResponse.status !== 'not-found') throw new Error('Unable to read base runner-policy config');
  let configText = '';
  if (configResponse.status === 'found') {
    const data: unknown = JSON.parse(configResponse.text);
    if (!record(data) || data.encoding !== 'base64' || typeof data.content !== 'string') throw new Error('Invalid base runner-policy config response');
    configText = Buffer.from(data.content, 'base64').toString('utf8');
  }
  const config = parseConfig(configText);
  const head = await api(`${repoPath}/contents/${configPath}`, `?ref=${encodeURIComponent(sha)}`);
  if (head.status === 'found' || head.status === 'not-found') {
    try {
      let headText = '';
      if (head.status === 'found') {
        const data: unknown = JSON.parse(head.text);
        if (!record(data) || data.encoding !== 'base64' || typeof data.content !== 'string') throw new Error('Invalid content');
        headText = Buffer.from(data.content, 'base64').toString('utf8');
      }
      if (headText !== configText || (head.status === 'found') !== (configResponse.status === 'found')) log('::notice::Changes to .github/runner-policy.yml take effect after they are merged.');
    } catch { /* Comparison is best effort. */ }
  }
  const levels: Pins[] = ['off', 'warn', 'error'];
  if (pinInput) {
    if (levels.indexOf(pinInput as Pins) < levels.indexOf(config.pins)) log('::notice::The require-sha-pins input cannot loosen the base policy and was ignored.');
    else config.pins = pinInput as Pins;
  }
  const listing = await api(`${repoPath}/contents/.github/workflows`, `?ref=${encodeURIComponent(sha)}`);
  let files: string[] = [];
  if (listing.status === 'not-found') {
    const commit = await api(`${repoPath}/commits/${sha}`);
    if (commit.status !== 'found') throw new Error('Commit is unreadable; the token needs contents: read');
  } else {
    if (listing.status !== 'found') throw new Error('Workflow directory could not be read; the token needs contents: read');
    const entries: unknown = JSON.parse(listing.text);
    if (!Array.isArray(entries)) throw new Error('Invalid workflow directory listing');
    if (entries.length >= 1000) throw new Error('Workflow directory listing reached the 1000 entry limit');
    files = entries.filter(item => record(item) && (item.type === 'file' || item.type === 'symlink') && typeof item.name === 'string' && /^[^/]+\.ya?ml$/.test(item.name)).map(item => `.github/workflows/${item.name}`).sort();
  }
  const readFile = async (path: string) => {
    const response = await reader({ owner, repo: name, path, ref: sha });
    return response.status === 'found' ? response.text : undefined;
  };
  const result = await lint({ visibility: visibility.visibility, entryFiles: files, readFile, readRemote: reader, classifyOptions: { hostedLabels: config.hostedLabels, knownLabels: config.knownLabels }, allowUnresolved: config.allowUnresolved, requireShaPins: config.pins });
  output('violations', String(result.violations.length));
  output('report', reportJson(visibility.visibility, visibility.source, runtime, result));
  const annotations = formatAnnotations(result);
  for (const annotation of annotations.slice(0, 100)) log(annotation);
  log(`Runner policy: ${result.violations.length} violations, ${result.warnings.length} warnings. ${Math.max(0, annotations.length - 100)} annotations omitted.`);
  const rows = result.violations.slice(0, 200).map(finding => `| ${escapeTable(`${finding.source.file}:${finding.source.line}`)} | ${escapeTable(finding.chain.join(' → '))} | ${escapeTable(JSON.stringify(finding.runsOn))} |`);
  let summary = `## Runner policy\n\n${escapeTable(runtime.message)}\n\n| Location | Job chain | Runner |\n| --- | --- | --- |\n`;
  let included = 0;
  for (const row of rows) {
    if (summary.length + row.length > 100000) break;
    summary += `${row}\n`;
    included++;
  }
  summary += `\n${result.violations.length - included} violations omitted. ${Math.max(0, annotations.length - 100)} annotations omitted.\n`;
  deps.summary(summary);
  return runtime.allowed && result.violations.length === 0 ? 0 : 1;
}
