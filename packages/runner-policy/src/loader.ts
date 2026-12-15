import { readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { lint, type LintOptions, type LintResult } from './lint.js';

export async function lintDirectory(root: string, options: Omit<LintOptions, 'entryFiles' | 'readFile'>): Promise<LintResult> {
  const directory = join(root, '.github', 'workflows');
  let files: string[];
  try { files = (await readdir(directory)).filter(name => /\.ya?ml$/.test(name)).sort(); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { jobs: [], violations: [], warnings: [] };
    throw error;
  }
  return lint({ ...options, entryFiles: files.map(name => `.github/workflows/${name}`), readFile: async path => {
    try { return await readFile(join(root, path), 'utf8'); }
    catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined; throw error; }
  } });
}
