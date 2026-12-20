import { constants } from 'node:fs';
import { lstat, open, readdir, realpath, stat } from 'node:fs/promises';
import { isAbsolute, join, relative } from 'node:path';
import { lint, type LintOptions, type LintResult } from './lint.js';

export async function lintDirectory(
  root: string,
  options: Omit<LintOptions, 'entryFiles' | 'readFile'>,
): Promise<LintResult> {
  const repo = await realpath(root);
  const directory = join(repo, '.github', 'workflows');
  const inside = (path: string) => {
    const rel = relative(repo, path);
    return (
      rel !== '..' &&
      !rel.startsWith(`..${process.platform === 'win32' ? '\\' : '/'}`) &&
      !isAbsolute(rel)
    );
  };
  let files: string[];
  try {
    const github = join(repo, '.github');
    try {
      const target = await realpath(github);
      if (!inside(target) || !(await stat(target)).isDirectory())
        throw new Error('Invalid .github directory');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
        try {
          await lstat(github);
        } catch (e) {
          if ((e as NodeJS.ErrnoException).code === 'ENOENT')
            return { jobs: [], violations: [], warnings: [] };
        }
      }
      throw error;
    }
    const target = await realpath(directory);
    if (!inside(target) || !(await stat(target)).isDirectory())
      throw new Error('Invalid workflows directory');
    files = (await readdir(target))
      .filter((name) => /\.ya?ml$/.test(name))
      .sort();
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      try {
        await lstat(directory);
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code === 'ENOENT')
          return { jobs: [], violations: [], warnings: [] };
      }
    }
    return lint({
      ...options,
      entryFiles: ['.github/workflows'],
      readFile: async () => undefined,
    });
  }
  return lint({
    ...options,
    entryFiles: files.map((name) => `.github/workflows/${name}`),
    readFile: async (path) => {
      const target = await realpath(join(repo, path));
      if (!inside(target)) throw new Error('Workflow outside repository');
      const file = await open(
        target,
        constants.O_RDONLY | constants.O_NONBLOCK | (constants.O_NOFOLLOW ?? 0),
      );
      try {
        if (!(await file.stat()).isFile())
          throw new Error('Workflow is not a regular file');
        return await file.readFile('utf8');
      } finally {
        await file.close();
      }
    },
  });
}
