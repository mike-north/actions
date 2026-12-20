import type { LintResult } from './lint.js';

const data = (value: string) =>
  value.replace(/%/g, '%25').replace(/\r/g, '%0D').replace(/\n/g, '%0A');
const property = (value: string) =>
  data(value).replace(/:/g, '%3A').replace(/,/g, '%2C');

/** Formats findings as GitHub workflow commands without printing them. */
export function formatAnnotations(result: LintResult): string[] {
  return (
    [
      ['error', result.violations],
      ['warning', result.warnings],
    ] as const
  ).flatMap(([level, findings]) =>
    findings.map(
      (finding) =>
        `::${level} file=${property(finding.source.file)},line=${finding.source.line},title=${property('Runner policy')}::${data(finding.message)}`,
    ),
  );
}
