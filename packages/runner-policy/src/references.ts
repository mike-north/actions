export const isCommit = (ref: string): boolean => /^[0-9a-f]{40}$/i.test(ref);

export function validRef(ref: string): boolean {
  return (
    !!ref &&
    !ref.includes('${{') &&
    ref !== '@' &&
    !ref.startsWith('/') &&
    !ref.endsWith('/') &&
    !ref.endsWith('.') &&
    !ref.includes('..') &&
    !ref.includes('//') &&
    !ref.includes('@{') &&
    !/[\x00-\x20\x7f ~^:?*\[\\]/.test(ref) &&
    ref
      .split('/')
      .every(
        (part) => !!part && !part.startsWith('.') && !part.endsWith('.lock'),
      )
  );
}

export function validRequest(request: {
  owner: string;
  repo: string;
  path: string;
  ref: string;
}): boolean {
  return (
    /^[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?$/.test(request.owner) &&
    /^[A-Za-z0-9_.-]+$/.test(request.repo) &&
    request.repo !== '.' &&
    request.repo !== '..' &&
    request.path
      .split('/')
      .every((part) => !!part && part !== '.' && part !== '..') &&
    validRef(request.ref)
  );
}
