"use strict";

// packages/runner-routing/src/overflow-main.ts
var import_node_fs = require("node:fs");

// packages/runner-routing/src/overflow.ts
var num = (value) => typeof value === "number" && Number.isFinite(value) ? value : 0;
function summarizeUsage(body, unit) {
  const items = typeof body === "object" && body !== null && Array.isArray(body.usageItems) ? body.usageItems : void 0;
  if (!items) throw new Error("Billing response has no usageItems");
  let used = 0;
  let netAmount = 0;
  for (const item of items) {
    if (typeof item !== "object" || item === null || String(item.product).toLowerCase() !== "actions")
      continue;
    netAmount += num(item.netAmount);
    if (unit === "usd") used += num(item.grossAmount);
    else if (String(item.unitType).toLowerCase() === "minutes")
      used += num(item.grossQuantity);
  }
  return { used, netAmount };
}
function isOverflowActive(usage, allowance) {
  return usage.used >= allowance || usage.netAmount > 0;
}
async function api(deps, method, path, body) {
  const response = await deps.fetch(
    `${deps.apiUrl.replace(/\/$/, "")}${path}`,
    {
      method,
      headers: {
        accept: "application/vnd.github+json",
        authorization: `Bearer ${deps.token}`,
        "x-github-api-version": "2022-11-28",
        ...body === void 0 ? {} : { "content-type": "application/json" }
      },
      body: body === void 0 ? void 0 : JSON.stringify(body),
      redirect: "error"
    }
  );
  return response;
}
async function route(deps) {
  const owner = encodeURIComponent(deps.owner);
  const name = encodeURIComponent(deps.variable);
  const query = `year=${deps.now.getUTCFullYear()}&month=${deps.now.getUTCMonth() + 1}&product=actions`;
  const billing = await api(
    deps,
    "GET",
    `/organizations/${owner}/settings/billing/usage/summary?${query}`
  );
  if (!billing.ok)
    throw new Error(
      `Billing lookup failed with HTTP ${billing.status}; the token needs organization Administration: read`
    );
  const usage = summarizeUsage(await billing.json(), deps.unit);
  const active = isOverflowActive(usage, deps.allowance);
  const current = await api(
    deps,
    "GET",
    `/orgs/${owner}/actions/variables/${name}`
  );
  let previous;
  if (current.status === 404) previous = void 0;
  else if (current.ok) {
    const data = await current.json();
    previous = typeof data.value === "string" ? data.value : void 0;
  } else
    throw new Error(
      `Reading variable ${deps.variable} failed with HTTP ${current.status}`
    );
  const value = String(active);
  const changed = previous !== value;
  deps.log(
    `Actions usage ${usage.used} of ${deps.allowance} ${deps.unit}, net billed ${usage.netAmount}: ${deps.variable} ${previous ?? "(unset)"} -> ${value}${changed ? "" : " (unchanged)"}`
  );
  if (changed && !deps.dryRun) {
    const response = previous === void 0 ? await api(deps, "POST", `/orgs/${owner}/actions/variables`, {
      name: deps.variable,
      value,
      visibility: "private"
    }) : await api(deps, "PATCH", `/orgs/${owner}/actions/variables/${name}`, {
      value
    });
    if (!response.ok)
      throw new Error(
        `Writing variable ${deps.variable} failed with HTTP ${response.status}; the token needs organization Variables: write`
      );
  } else if (changed) deps.log("Dry run: variable not written");
  return {
    active,
    previous,
    changed,
    used: usage.used,
    netAmount: usage.netAmount
  };
}

// packages/runner-routing/src/overflow-main.ts
var input = (name) => (process.env[`INPUT_${name.toUpperCase()}`] ?? "").trim();
async function main() {
  const token = input("token");
  try {
    const owner = input("owner");
    if (!/^[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?$/.test(owner))
      throw new Error("Input owner must be an organization login");
    const allowance = Number(input("allowance"));
    if (!input("allowance") || !Number.isFinite(allowance) || allowance <= 0)
      throw new Error("Input allowance must be a positive number");
    const unit = (input("unit") || "usd").toLowerCase();
    if (unit !== "usd" && unit !== "minutes")
      throw new Error("Input unit must be usd or minutes");
    const variable = input("variable") || "CI_OVERFLOW_ACTIVE";
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(variable))
      throw new Error("Input variable is not a valid variable name");
    if (!token) throw new Error("Input token is required");
    const result = await route({
      fetch: globalThis.fetch,
      apiUrl: process.env.GITHUB_API_URL || "https://api.github.com",
      token,
      owner,
      allowance,
      unit,
      variable,
      dryRun: input("dry-run").toLowerCase() === "true",
      now: /* @__PURE__ */ new Date(),
      log: console.log
    });
    const out = process.env.GITHUB_OUTPUT;
    if (out)
      (0, import_node_fs.appendFileSync)(
        out,
        `active=${result.active}
changed=${result.changed}
used=${result.used}
`
      );
  } catch (error) {
    const message = (error instanceof Error ? error.message : "Unknown error").split(token || "\0").join("***").replace(/[\r\n%]/g, " ");
    console.log(
      `::error::Overflow router failed and left the variable unchanged: ${message}`
    );
    process.exitCode = 1;
  }
}
void main();
