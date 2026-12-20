import { isCommit, validRequest } from './references.js';

export interface RemoteRequest {
  owner: string;
  repo: string;
  path: string;
  ref: string;
}
export type RemoteResult =
  | { status: 'found'; text: string; commit: string }
  | { status: 'not-found' }
  | { status: 'rejected' }
  | { status: 'unavailable' }
  | { status: 'too-large' };
export interface GitHubReaderOptions {
  token?: string;
  apiUrl?: string;
  fetch?: typeof fetch;
  timeoutMs?: number;
}
type ReadResult =
  | { status: 'found'; text: string; repositoryId?: string }
  | Exclude<RemoteResult, { status: 'found' }>;
export type RemoteReader = ((
  request: RemoteRequest,
) => Promise<RemoteResult>) & {
  forRun?: () => RemoteReader;
  request?: (
    path: string,
    query?: string,
    accept?: string,
  ) => Promise<ReadResult>;
};

type GitHubReader = RemoteReader & {
  request: NonNullable<RemoteReader['request']>;
};

/** Creates a bounded, credential-safe GitHub contents reader. */
export function createGitHubReader(
  options: GitHubReaderOptions = {},
): GitHubReader {
  const base = new URL(options.apiUrl ?? 'https://api.github.com');
  if (
    base.username ||
    base.password ||
    base.search ||
    base.hash ||
    (base.protocol !== 'https:' &&
      !(
        options.apiUrl &&
        base.protocol === 'http:' &&
        ['localhost', '127.0.0.1', '[::1]'].includes(base.hostname)
      ))
  )
    throw new Error(
      'GitHub API URL must use HTTPS (HTTP is allowed for localhost)',
    );
  const prefix = base.pathname.replace(/\/$/, '');
  const fetcher = options.fetch ?? globalThis.fetch;
  let active = 0;
  const queue: (() => void)[] = [];
  async function acquire() {
    if (active >= 4) await new Promise<void>((resolve) => queue.push(resolve));
    else active++;
  }
  function release() {
    const next = queue.shift();
    if (next) next();
    else active--;
  }
  async function cancel(
    body: ReadableStream<Uint8Array> | null,
    signal: AbortSignal,
  ) {
    if (!body) return;
    let onAbort: (() => void) | undefined;
    try {
      await Promise.race([
        body.cancel().catch(() => {}),
        new Promise<void>((resolve) => {
          onAbort = () => resolve();
          if (signal.aborted) resolve();
          else signal.addEventListener('abort', onAbort, { once: true });
        }),
      ]);
    } finally {
      if (onAbort) signal.removeEventListener('abort', onAbort);
    }
  }
  async function read(
    path: string,
    query: string,
    accept: string,
    signal: AbortSignal,
    tagLookup = false,
    repository?: { key: string; ids: Map<string, string> },
    strict = false,
  ): Promise<ReadResult | { status: 'try-heads' }> {
    let url = new URL(base);
    url.pathname = `${prefix}${path}`;
    url.search = query;
    const suffix = path.replace(
      /^\/(?:repos\/[^/]+\/[^/]+|repositories\/[0-9]+)/,
      '',
    );
    const invalidRedirect = { status: 'rejected' } as const;
    for (let redirects = 0; redirects < 2; redirects++) {
      if (url.origin !== base.origin) return invalidRedirect;
      const headers: Record<string, string> = {
        Accept: accept,
        'X-GitHub-Api-Version': '2022-11-28',
      };
      if (options.token) headers.Authorization = `Bearer ${options.token}`;
      const response = await fetcher(url, {
        headers,
        redirect: 'manual',
        signal,
      });
      if (signal.aborted) {
        await cancel(response.body, signal);
        return { status: 'unavailable' };
      }
      if ([301, 302, 303, 307, 308].includes(response.status)) {
        const location = response.headers.get('location');
        await cancel(response.body, signal);
        if (!location || redirects !== 0) return invalidRedirect;
        let next: URL;
        try {
          next = new URL(location, url);
        } catch {
          return invalidRedirect;
        }
        const expected = new RegExp(
          `^${prefix.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}/repositories/([0-9]+)${suffix.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`,
        );
        const match = expected.exec(next.pathname);
        if (
          next.origin !== base.origin ||
          next.username ||
          next.password ||
          next.hash ||
          !match ||
          next.search !== query
        )
          return invalidRedirect;
        const id = match[1]!;
        if (repository) {
          const pinned = repository.ids.get(repository.key);
          if (pinned && pinned !== id) return invalidRedirect;
          repository.ids.set(repository.key, id);
        }
        url = next;
        continue;
      }
      if (
        response.status === 403 &&
        response.body &&
        response.headers.get('x-ratelimit-remaining') !== '0' &&
        !response.headers.has('retry-after')
      ) {
        const body = response.body.getReader();
        const abort = () => {
          void body.cancel().catch(() => {});
        };
        signal.addEventListener('abort', abort, { once: true });
        const chunks: Uint8Array[] = [];
        let size = 0;
        try {
          while (size < 65536 && !signal.aborted) {
            const { done, value } = await body.read();
            if (done) break;
            const part = value.subarray(0, 65536 - size);
            chunks.push(part);
            size += part.length;
          }
        } finally {
          signal.removeEventListener('abort', abort);
          body.releaseLock();
          await cancel(response.body, signal);
        }
        const text = chunks
          .map((chunk) => new TextDecoder().decode(chunk))
          .join('');
        if (signal.aborted || /rate limit|abuse detection/i.test(text))
          return { status: 'unavailable' };
      }
      if (
        !response.ok ||
        !response.body ||
        Number(response.headers.get('content-length')) > 2000000
      ) {
        await cancel(response.body, signal);
        if (
          response.status === 429 ||
          (response.status === 403 &&
            (response.headers.get('x-ratelimit-remaining') === '0' ||
              response.headers.has('retry-after')))
        )
          return { status: 'unavailable' };
        if (tagLookup && [404, 422].includes(response.status))
          return { status: 'try-heads' };
        // Only a definite refusal means the file cannot be read; any other error may be temporary.
        const refused = strict
          ? response.status === 404
          : [400, 401, 403, 404, 410, 422, 451].includes(response.status);
        if (
          (!response.ok && !refused) ||
          (response.ok && !response.body) ||
          (strict && response.ok)
        )
          return { status: 'unavailable' };
        if (!response.ok || !response.body) return { status: 'not-found' };
        return { status: 'too-large' };
      }
      const reader = response.body.getReader();
      const abortReader = () => {
        void reader.cancel().catch(() => {});
      };
      signal.addEventListener('abort', abortReader, { once: true });
      const chunks: Uint8Array[] = [];
      let size = 0;
      try {
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          size += value.byteLength;
          if (size > 2000000) {
            reader.releaseLock();
            await cancel(response.body, signal);
            return { status: 'too-large' };
          }
          chunks.push(value);
        }
      } finally {
        signal.removeEventListener('abort', abortReader);
      }
      if (signal.aborted) return { status: 'unavailable' };
      const bytes = new Uint8Array(size);
      let offset = 0;
      for (const chunk of chunks) {
        bytes.set(chunk, offset);
        offset += chunk.length;
      }
      return {
        status: 'found',
        text: new TextDecoder().decode(bytes),
        repositoryId: repository && repository.ids.get(repository.key),
      };
    }
    return invalidRedirect;
  }
  // Each lint run gets its own ref and immutable-content caches; standalone reads retain neither.
  function session(): RemoteReader {
    const ids = new Map<string, string>();
    const commits = new Map<string, Promise<ReadResult>>();
    const contents = new Map<
      string,
      Promise<ReadResult | { status: 'try-heads' }>
    >();
    return async (request) => {
      if (!validRequest(request)) return { status: 'not-found' };
      await acquire();
      const controller = new AbortController();
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        const operation = async (): Promise<RemoteResult> => {
          const repoKey = `${request.owner.toLowerCase()}/${request.repo.toLowerCase()}`;
          const repository = { key: repoKey, ids };
          const repo = () =>
            ids.has(repoKey)
              ? `/repositories/${ids.get(repoKey)}`
              : `/repos/${encodeURIComponent(request.owner)}/${encodeURIComponent(request.repo)}`;
          let commit = isCommit(request.ref)
            ? request.ref.toLowerCase()
            : request.ref;
          if (!isCommit(commit)) {
            const key = `${request.owner.toLowerCase()}/${request.repo.toLowerCase()}@${request.ref}`;
            let pending = commits.get(key);
            if (!pending) {
              pending = (async () => {
                const encoded = encodeURIComponent(request.ref);
                const tag = await read(
                  `${repo()}/commits/tags/${encoded}`,
                  '',
                  'application/vnd.github.sha',
                  controller.signal,
                  true,
                  repository,
                );
                const resolved =
                  tag.status === 'try-heads'
                    ? await read(
                        `${repo()}/commits/heads/${encoded}`,
                        '',
                        'application/vnd.github.sha',
                        controller.signal,
                        false,
                        repository,
                      )
                    : tag;
                return resolved.status === 'try-heads'
                  ? { status: 'not-found' }
                  : resolved;
              })();
              commits.set(key, pending);
            }
            const resolved = await pending;
            if (resolved.status !== 'found') return resolved;
            commit = resolved.text.trim().toLowerCase();
            if (!isCommit(commit)) return { status: 'rejected' };
          }
          const contentKey = `${request.owner.toLowerCase()}/${request.repo.toLowerCase()}/${request.path}@${commit}`;
          let pendingContent = contents.get(contentKey);
          if (!pendingContent) {
            pendingContent = read(
              `${repo()}/contents/${request.path.split('/').map(encodeURIComponent).join('/')}`,
              `?ref=${encodeURIComponent(commit)}`,
              'application/vnd.github.raw+json',
              controller.signal,
              false,
              repository,
            );
            contents.set(contentKey, pendingContent);
          }
          const content = await pendingContent;
          return content.status === 'found'
            ? { status: 'found', text: content.text, commit }
            : content.status === 'try-heads'
              ? { status: 'not-found' }
              : content;
        };
        return await Promise.race([
          operation(),
          new Promise<RemoteResult>((resolve) => {
            timer = setTimeout(() => {
              controller.abort();
              resolve({ status: 'unavailable' });
            }, options.timeoutMs ?? 10000);
          }),
        ]);
      } catch {
        return { status: 'unavailable' };
      } finally {
        if (timer) clearTimeout(timer);
        release();
      }
    };
  }
  const reader = (request: RemoteRequest) => session()(request);
  reader.request = async (
    path: string,
    query = '',
    accept = 'application/vnd.github+json',
  ): Promise<ReadResult> => {
    await acquire();
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const operation = read(
        path,
        query,
        accept,
        controller.signal,
        false,
        undefined,
        true,
      );
      const result = await Promise.race([
        operation,
        new Promise<ReadResult>((resolve) => {
          timer = setTimeout(() => {
            controller.abort();
            resolve({ status: 'unavailable' });
          }, options.timeoutMs ?? 10000);
        }),
      ]);
      return result.status === 'try-heads' ? { status: 'not-found' } : result;
    } catch {
      return { status: 'unavailable' };
    } finally {
      if (timer) clearTimeout(timer);
      release();
    }
  };
  reader.forRun = session;
  return reader;
}
