import { readFileSync } from 'node:fs';
import { relative } from 'node:path';
import { isConfidence, listFiles, loadRules, scanText, type Finding } from './scan.js';
import { checkTransient } from './transient.js';

const input = (name: string) => (process.env[`INPUT_${name.toUpperCase()}`] ?? '').trim();
const esc = (s: string) => s.replace(/[\r\n%]/g, ' ');

async function main() {
  const path = input('path') || '.claude/skills';
  const ref = input('patterns-ref');
  const min = input('min-confidence') || 'high';
  if (!/^[0-9a-f]{40}$/.test(ref)) throw new Error('patterns-ref must be a full 40-character commit SHA');
  if (!isConfidence(min)) throw new Error('min-confidence must be low, medium, or high');

  let files: string[];
  try { files = listFiles(path); } catch {
    console.log(`${path} does not exist; nothing to audit.`);
    return;
  }

  const url = `https://raw.githubusercontent.com/mazen160/secrets-patterns-db/${ref}/db/rules-stable.yml`;
  const res = await fetch(url);
  if (!res.ok) throw new Error(`Could not fetch patterns (${res.status}) from ${url}`);
  const { rules, skipped } = loadRules(await res.text(), min);
  console.log(`Scanning ${files.length} files with ${rules.length} patterns (${skipped} unusable, skipped). Patterns: secrets-patterns-db@${ref.slice(0, 7)}`);

  const findings: Finding[] = files.flatMap((f) => scanText(relative(process.cwd(), f), readFileSync(f, 'utf8'), rules));
  for (const f of findings) console.log(`::error file=${esc(f.file)},line=${f.line}::Possible secret (${esc(f.rule)}). The match is not shown.`);

  const apiKey = input('anthropic-api-key');
  if (input('transient-check') === 'true') {
    if (!apiKey) throw new Error('transient-check needs anthropic-api-key');
    const model = input('transient-model') || 'claude-haiku-5-5';
    for (const f of files.filter((x) => /\.mdx?$/i.test(x))) {
      const rel = relative(process.cwd(), f);
      for (const hit of await checkTransient(readFileSync(f, 'utf8'), apiKey, model)) {
        console.log(`::warning file=${esc(rel)},line=${hit.line}::Transient content: ${esc(hit.text)}`);
      }
    }
  }

  if (findings.length) {
    process.exitCode = 1;
    console.log(`${findings.length} possible secret(s) found.`);
  }
}

main().catch((error) => {
  console.log(`::error::${esc(error instanceof Error ? error.message : 'Unknown error')}`);
  process.exitCode = 1;
});
