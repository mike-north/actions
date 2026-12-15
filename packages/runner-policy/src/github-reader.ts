import { isCommit, validRequest } from './references.js';

export interface RemoteRequest { owner: string; repo: string; path: string; ref: string }
export type RemoteResult = { status: 'found'; text: string; commit: string } | { status: 'not-found' } | { status: 'unavailable' } | { status: 'too-large' };
export interface GitHubReaderOptions { token?: string; apiUrl?: string; fetch?: typeof fetch; timeoutMs?: number }
type ReadResult = { status: 'found'; text: string } | Exclude<RemoteResult, { status: 'found' }>;

/** Creates a bounded, credential-safe GitHub contents reader. */
export function createGitHubReader(options: GitHubReaderOptions = {}): (request: RemoteRequest) => Promise<RemoteResult> {
  const base = new URL(options.apiUrl ?? 'https://api.github.com');
  if (base.username || base.password || base.search || base.hash || (base.protocol !== 'https:' && !(options.apiUrl && base.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(base.hostname)))) throw new Error('GitHub API URL must use HTTPS (HTTP is allowed for localhost)');
  const prefix = base.pathname.replace(/\/$/, '');
  const fetcher = options.fetch ?? globalThis.fetch;
  const commits = new Map<string, Promise<ReadResult>>();
  let active = 0;
  const queue: (() => void)[] = [];
  async function acquire() { if (active >= 4) await new Promise<void>(resolve => queue.push(resolve)); else active++; }
  function release() { const next = queue.shift(); if (next) next(); else active--; }
  async function read(path: string, query: string, accept: string, signal: AbortSignal): Promise<ReadResult> {
    let url = new URL(`${prefix}${path}${query}`, base.origin);
    const suffix = path.replace(/^\/repos\/[^/]+\/[^/]+/, '');
    for (let redirects = 0; redirects <= 5; redirects++) {
      const headers: Record<string, string> = { Accept: accept, 'X-GitHub-Api-Version': '2022-11-28' };
      if (options.token) headers.Authorization = `Bearer ${options.token}`;
      const response = await fetcher(url, { headers, redirect: 'manual', signal });
      if ([301, 302, 303, 307, 308].includes(response.status)) {
        const location = response.headers.get('location');
        if (!location || redirects === 5) return { status: 'not-found' };
        const next = new URL(location, url);
        const expected = new RegExp(`^${prefix.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}/repositories/[0-9]+${suffix.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`);
        if (next.origin !== base.origin || next.username || next.password || next.hash || !expected.test(next.pathname) || next.search !== query) return { status: 'not-found' };
        url = next;
        continue;
      }
      if (response.status === 429 || response.status === 403 && (response.headers.get('x-ratelimit-remaining') === '0' || response.headers.has('retry-after'))) return { status: 'unavailable' };
      if ([401, 403, 404].includes(response.status)) return { status: 'not-found' };
      if (!response.ok || !response.body) return { status: 'unavailable' };
      if (Number(response.headers.get('content-length')) > 2000000) return { status: 'too-large' };
      const reader = response.body.getReader();
      const chunks: Uint8Array[] = [];
      let size = 0;
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        size += value.byteLength;
        if (size > 2000000) { void reader.cancel().catch(() => {}); return { status: 'too-large' }; }
        chunks.push(value);
      }
      const bytes = new Uint8Array(size);
      let offset = 0;
      for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.length; }
      return { status: 'found', text: new TextDecoder().decode(bytes) };
    }
    return { status: 'not-found' };
  }
  return async request => {
    if (!validRequest(request)) return { status: 'not-found' };
    await acquire();
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const operation = async (): Promise<RemoteResult> => {
        const repo = `/repos/${encodeURIComponent(request.owner)}/${encodeURIComponent(request.repo)}`;
        let commit = request.ref;
        if (!isCommit(commit)) {
          const key = `${request.owner.toLowerCase()}/${request.repo.toLowerCase()}@${request.ref}`;
          let pending = commits.get(key);
          if (!pending) {
            pending = (async () => {
              const encoded = encodeURIComponent(request.ref);
              const tag = await read(`${repo}/commits/tags/${encoded}`, '', 'application/vnd.github.sha', controller.signal);
              return tag.status === 'not-found' ? read(`${repo}/commits/heads/${encoded}`, '', 'application/vnd.github.sha', controller.signal) : tag;
            })();
            commits.set(key, pending);
          }
          const resolved = await pending;
          if (resolved.status !== 'found') return resolved;
          commit = resolved.text.trim();
          if (!isCommit(commit)) return { status: 'not-found' };
        }
        const content = await read(`${repo}/contents/${request.path.split('/').map(encodeURIComponent).join('/')}`, `?ref=${encodeURIComponent(commit)}`, 'application/vnd.github.raw+json', controller.signal);
        return content.status === 'found' ? { ...content, commit } : content;
      };
      return await Promise.race([operation(), new Promise<RemoteResult>(resolve => { timer = setTimeout(() => { controller.abort(); resolve({ status: 'unavailable' }); }, options.timeoutMs ?? 10000); })]);
    } catch { return { status: 'unavailable' }; }
    finally { if (timer) clearTimeout(timer); release(); }
  };
}
