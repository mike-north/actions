import { formatAnnotations } from '../annotations.js';
import type { Finding, LintResult } from '../lint.js';
import type { checkRuntime } from '../runtime.js';
import type { resolveVisibility } from '../visibility.js';

type Visibility = Awaited<ReturnType<typeof resolveVisibility>>;
type Runtime = ReturnType<typeof checkRuntime>;

export interface Sinks {
  log: (line: string) => void;
  output: (name: string, value: string) => void;
  summary: (text: string) => void;
}

const reportLimit = 500_000;
const errorLimit = 10_000;
const annotationLimit = 100;
const summaryLimit = 100_000;
const summaryRows = 200;

export function escapeCommand(value: string): string {
  return value.replace(/%/g, '%25').replace(/\r/g, '%0D').replace(/\n/g, '%0A');
}

export function redactToken(value: string, token: string): string {
  return token ? value.replaceAll(token, '[redacted]') : value;
}

function escapeTable(value: string): string {
  return value
    .replace(
      /[\x21-\x2f\x3a-\x40\x5b-\x60\x7b-\x7e]/g,
      (char) => `&#${char.charCodeAt(0)};`,
    )
    .replace(/[\r\n]/g, ' ');
}

function reportJson(
  visibility: Visibility,
  runtime: Runtime,
  result: LintResult,
  token: string,
): string {
  const header = JSON.stringify(
    { ...visibility, runtime },
    (_, value: unknown) =>
      typeof value === 'string' ? redactToken(value, token) : value,
  ).slice(0, -1);
  const envelope = (violations: string, warnings: string, truncated: boolean) =>
    `${header},"violations":[${violations}],"warnings":[${warnings}],"truncated":${truncated}}`;
  let remaining = reportLimit - Buffer.byteLength(envelope('', '', false));

  function collect(findings: Finding[]): string[] {
    const entries: string[] = [];
    for (const { source, reason, message } of findings) {
      const entry = JSON.stringify(
        { source, reason, message },
        (_, value: unknown) =>
          typeof value === 'string' ? redactToken(value, token) : value,
      );
      const size = Buffer.byteLength(entry) + (entries.length ? 1 : 0);
      if (size > remaining) break;
      entries.push(entry);
      remaining -= size;
    }
    return entries;
  }

  const violations = collect(result.violations);
  const warnings = collect(result.warnings);
  const truncated =
    violations.length < result.violations.length ||
    warnings.length < result.warnings.length;
  return envelope(violations.join(','), warnings.join(','), truncated);
}

/** Reports a run that stopped before the lint finished. */
export function errorReport(
  visibility: Visibility,
  runtime: Runtime,
  message: string,
  token: string,
): string {
  const redacted = redactToken(message, token);
  const error = redacted.slice(0, errorLimit);
  return JSON.stringify(
    {
      ...visibility,
      runtime,
      violations: [],
      warnings: [],
      truncated: error.length < redacted.length,
      error,
    },
    (_, value: unknown) =>
      typeof value === 'string' ? redactToken(value, token) : value,
  );
}

function makeSummary(
  runtime: Runtime,
  violations: Finding[],
  omitted: number,
  token: string,
): string {
  const cell = (value: string) => escapeTable(redactToken(value, token));
  let summary = `## Runner policy\n\n${cell(runtime.message)}\n\n| Location | Job chain | Runner |\n| --- | --- | --- |\n`;
  const footer = (included: number) =>
    `\n${violations.length - included} violations omitted. ${omitted} annotations omitted.\n`;
  let included = 0;
  for (const finding of violations.slice(0, summaryRows)) {
    const location = cell(`${finding.source.file}:${finding.source.line}`);
    const chain = cell(finding.chain.join(' → '));
    const runner = cell(JSON.stringify(finding.runsOn) ?? '');
    const row = `| ${location} | ${chain} | ${runner} |\n`;
    if (
      Buffer.byteLength(summary) +
        Buffer.byteLength(row) +
        Buffer.byteLength(footer(included)) >
      summaryLimit
    )
      break;
    summary += row;
    included++;
  }
  return summary + footer(included);
}

export function publish(
  sinks: Sinks,
  visibility: Visibility,
  runtime: Runtime,
  result: LintResult,
  token: string,
) {
  sinks.output('violations', String(result.violations.length));
  sinks.output('report', reportJson(visibility, runtime, result, token));
  const violations = result.violations.slice(0, annotationLimit);
  const warnings = result.warnings.slice(
    0,
    annotationLimit - violations.length,
  );
  const redactFinding = (finding: Finding) => ({
    ...finding,
    source: {
      ...finding.source,
      file: redactToken(finding.source.file, token),
    },
    message: redactToken(finding.message, token),
  });
  const annotations = formatAnnotations({
    jobs: [],
    violations: violations.map(redactFinding),
    warnings: warnings.map(redactFinding),
  });
  for (const annotation of annotations) sinks.log(annotation);
  const omitted =
    result.violations.length + result.warnings.length - annotations.length;
  const counts = `${result.violations.length} violations, ${result.warnings.length} warnings.`;
  sinks.log(`Runner policy: ${counts} ${omitted} annotations omitted.`);
  sinks.summary(makeSummary(runtime, result.violations, omitted, token));
}
