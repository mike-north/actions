import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import { parse } from 'yaml';

export type Confidence = 'low' | 'medium' | 'high';
const RANK: Record<Confidence, number> = { low: 0, medium: 1, high: 2 };

export interface Rule { name: string; regex: RegExp; confidence: Confidence }
export interface Finding { file: string; line: number; rule: string }

const MAX_FILE_BYTES = 512 * 1024;

export function isConfidence(value: string): value is Confidence {
  return value in RANK;
}

/** Parse secrets-patterns-db `rules-stable.yml`. Returns usable rules and how many were skipped. */
export function loadRules(yamlText: string, min: Confidence): { rules: Rule[]; skipped: number } {
  const doc = parse(yamlText) as { patterns?: { pattern?: { name?: string; regex?: string; confidence?: string } }[] };
  const rules: Rule[] = [];
  let skipped = 0;
  for (const entry of doc.patterns ?? []) {
    const p = entry.pattern;
    if (!p?.name || !p.regex || !p.confidence || !isConfidence(p.confidence)) { skipped++; continue; }
    if (RANK[p.confidence] < RANK[min]) continue;
    // The db has a few PCRE-style leading inline flags; JS has no such syntax.
    const insensitive = p.regex.startsWith('(?i)');
    try {
      rules.push({ name: p.name, regex: new RegExp(insensitive ? p.regex.slice(4) : p.regex, insensitive ? 'i' : ''), confidence: p.confidence });
    } catch {
      skipped++;
    }
  }
  return { rules, skipped };
}

export function listFiles(root: string): string[] {
  const out: string[] = [];
  const walk = (dir: string) => {
    for (const name of readdirSync(dir)) {
      if (name === '.git' || name === 'node_modules') continue;
      const path = join(dir, name);
      const st = statSync(path);
      if (st.isDirectory()) walk(path);
      else if (st.isFile() && st.size <= MAX_FILE_BYTES) out.push(path);
    }
  };
  walk(root);
  return out.sort();
}

/** Findings never include the matched text, so the log cannot leak the secret it found. */
export function scanText(file: string, text: string, rules: Rule[]): Finding[] {
  if (text.includes('\0')) return [];
  const findings: Finding[] = [];
  text.split('\n').forEach((line, i) => {
    for (const rule of rules) {
      if (rule.regex.test(line)) findings.push({ file, line: i + 1, rule: rule.name });
    }
  });
  return findings;
}

export function scanDir(root: string, rules: Rule[], cwd = process.cwd()): Finding[] {
  return listFiles(root).flatMap((f) => scanText(relative(cwd, f), readFileSync(f, 'utf8'), rules));
}
