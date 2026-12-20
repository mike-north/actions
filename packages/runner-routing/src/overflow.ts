export interface UsageItem {
  product?: unknown;
  unitType?: unknown;
  grossQuantity?: unknown;
  grossAmount?: unknown;
  netAmount?: unknown;
}
export type Unit = 'usd' | 'minutes';
export interface Usage {
  used: number;
  netAmount: number;
}

const num = (value: unknown) =>
  typeof value === 'number' && Number.isFinite(value) ? value : 0;

/** Sums this month's GitHub Actions usage from a billing usage summary response. */
export function summarizeUsage(body: unknown, unit: Unit): Usage {
  const items =
    typeof body === 'object' &&
    body !== null &&
    Array.isArray((body as { usageItems?: unknown }).usageItems)
      ? (body as { usageItems: UsageItem[] }).usageItems
      : undefined;
  if (!items) throw new Error('Billing response has no usageItems');
  let used = 0;
  let netAmount = 0;
  for (const item of items) {
    if (
      typeof item !== 'object' ||
      item === null ||
      String(item.product).toLowerCase() !== 'actions'
    )
      continue;
    netAmount += num(item.netAmount);
    if (unit === 'usd') used += num(item.grossAmount);
    else if (String(item.unitType).toLowerCase() === 'minutes')
      used += num(item.grossQuantity);
  }
  return { used, netAmount };
}

/** Overflow once the included allowance is spent, or once anything is billed beyond it. */
export function isOverflowActive(usage: Usage, allowance: number): boolean {
  return usage.used >= allowance || usage.netAmount > 0;
}

export interface RouterDeps {
  fetch: typeof fetch;
  apiUrl: string;
  token: string;
  owner: string;
  allowance: number;
  unit: Unit;
  variable: string;
  dryRun: boolean;
  now: Date;
  log: (line: string) => void;
}

export interface RouterResult {
  active: boolean;
  previous: string | undefined;
  changed: boolean;
  used: number;
  netAmount: number;
}

async function api(
  deps: RouterDeps,
  method: string,
  path: string,
  body?: unknown,
) {
  const response = await deps.fetch(
    `${deps.apiUrl.replace(/\/$/, '')}${path}`,
    {
      method,
      headers: {
        accept: 'application/vnd.github+json',
        authorization: `Bearer ${deps.token}`,
        'x-github-api-version': '2022-11-28',
        ...(body === undefined ? {} : { 'content-type': 'application/json' }),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
      redirect: 'error',
    },
  );
  return response;
}

/** Throws on any failure, leaving the variable untouched. */
export async function route(deps: RouterDeps): Promise<RouterResult> {
  const owner = encodeURIComponent(deps.owner);
  const name = encodeURIComponent(deps.variable);
  const query = `year=${deps.now.getUTCFullYear()}&month=${deps.now.getUTCMonth() + 1}&product=actions`;
  const billing = await api(
    deps,
    'GET',
    `/organizations/${owner}/settings/billing/usage/summary?${query}`,
  );
  if (!billing.ok)
    throw new Error(
      `Billing lookup failed with HTTP ${billing.status}; the token needs organization Administration: read`,
    );
  const usage = summarizeUsage(await billing.json(), deps.unit);
  const active = isOverflowActive(usage, deps.allowance);

  const current = await api(
    deps,
    'GET',
    `/orgs/${owner}/actions/variables/${name}`,
  );
  let previous: string | undefined;
  if (current.status === 404) previous = undefined;
  else if (current.ok) {
    const data = (await current.json()) as { value?: unknown };
    previous = typeof data.value === 'string' ? data.value : undefined;
  } else
    throw new Error(
      `Reading variable ${deps.variable} failed with HTTP ${current.status}`,
    );

  const value = String(active);
  const changed = previous !== value;
  deps.log(
    `Actions usage ${usage.used} of ${deps.allowance} ${deps.unit}, net billed ${usage.netAmount}: ${deps.variable} ${previous ?? '(unset)'} -> ${value}${changed ? '' : ' (unchanged)'}`,
  );
  if (changed && !deps.dryRun) {
    const response =
      previous === undefined
        ? await api(deps, 'POST', `/orgs/${owner}/actions/variables`, {
            name: deps.variable,
            value,
            visibility: 'private',
          })
        : await api(deps, 'PATCH', `/orgs/${owner}/actions/variables/${name}`, {
            value,
          });
    if (!response.ok)
      throw new Error(
        `Writing variable ${deps.variable} failed with HTTP ${response.status}; the token needs organization Variables: write`,
      );
  } else if (changed) deps.log('Dry run: variable not written');
  return {
    active,
    previous,
    changed,
    used: usage.used,
    netAmount: usage.netAmount,
  };
}
