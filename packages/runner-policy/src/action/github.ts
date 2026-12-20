import { createGitHubReader } from '../github-reader.js';
import { isCommit } from '../references.js';
import { isRecord, type readInputs } from './inputs.js';

type Inputs = ReturnType<typeof readInputs>;
const configPath = '/contents/.github/runner-policy.yml';

export function createRepositoryAccess(
  inputs: Inputs,
  token: string,
  fetcher: typeof fetch,
) {
  const { owner, repo, sha, apiUrl } = inputs;
  const reader = createGitHubReader({ token, apiUrl, fetch: fetcher });
  const repoPath = `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}`;
  const query = (ref: string) => `?ref=${encodeURIComponent(ref)}`;
  const request = (path: string, ref?: string) =>
    reader.request(repoPath + path, ref ? query(ref) : '');

  // The SHA media type keeps the response small however large the commit is.
  const requestCommit = (ref: string) =>
    reader.request(
      `${repoPath}/commits/${ref}`,
      '',
      'application/vnd.github.sha',
    );

  async function resolveCommit(ref: string, label: string, expected?: string) {
    const response = await requestCommit(ref);
    if (response.status !== 'found')
      throw new Error(
        `The ${label} could not be read; the token needs contents: read`,
      );
    const commit = response.text.trim().toLowerCase();
    if (!isCommit(commit) || (expected && commit !== expected.toLowerCase())) {
      throw new Error(`Invalid ${label} response`);
    }
    return commit;
  }

  async function readMetadata() {
    const response = await request('');
    if (response.status !== 'found')
      throw new Error('Repository metadata could not be read');
    const data: unknown = JSON.parse(response.text);
    if (!isRecord(data)) throw new Error('Invalid repository metadata');
    return data;
  }

  let metadata: ReturnType<typeof readMetadata> | undefined;
  return {
    getMetadata: () => (metadata ??= readMetadata()),
    resolvePolicyCommit: (ref: string, expected?: string) =>
      resolveCommit(ref, 'trusted runner-policy commit', expected),
    async readConfig(ref: string) {
      const response = await request(configPath, ref);
      if (response.status === 'not-found') return undefined;
      if (response.status !== 'found')
        throw new Error('Unable to read runner-policy config');
      const data: unknown = JSON.parse(response.text);
      if (
        !isRecord(data) ||
        data.encoding !== 'base64' ||
        typeof data.content !== 'string'
      ) {
        throw new Error('Invalid runner-policy config response');
      }
      const encoded = data.content.replace(/[\r\n]/g, '');
      const bytes = Buffer.from(encoded, 'base64');
      if (bytes.toString('base64') !== encoded)
        throw new Error('Invalid runner-policy config base64 content');
      return new TextDecoder('utf-8', { fatal: true }).decode(bytes);
    },
    async listWorkflows() {
      const response = await request('/contents/.github/workflows', sha);
      if (response.status === 'not-found') {
        // Only a readable commit proves that the directory is absent rather than out of reach.
        await resolveCommit(sha, 'commit under test', sha);
        return [];
      }
      if (response.status !== 'found')
        throw new Error(
          'Workflow directory could not be read; the token needs contents: read',
        );
      return workflowFiles(JSON.parse(response.text));
    },
    async readWorkflow(path: string) {
      const response = await reader({ owner, repo, path, ref: sha });
      return response.status === 'found' ? response.text : undefined;
    },
    reader,
  };
}

function workflowFiles(listing: unknown): string[] {
  if (!Array.isArray(listing))
    throw new Error('Invalid workflow directory listing');
  if (listing.length >= 1000)
    throw new Error('Workflow directory listing reached the 1000 entry limit');
  const files: string[] = [];
  for (const entry of listing) {
    if (
      !isRecord(entry) ||
      typeof entry.name !== 'string' ||
      typeof entry.type !== 'string'
    ) {
      throw new Error('Invalid workflow directory entry');
    }
    if (
      (entry.type === 'file' || entry.type === 'symlink') &&
      /^[^/]+\.ya?ml$/.test(entry.name)
    ) {
      files.push(`.github/workflows/${entry.name}`);
    }
  }
  return files.sort();
}
