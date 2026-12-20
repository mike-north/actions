"use strict";

// packages/runner-routing/src/choose-main.ts
var import_node_fs = require("node:fs");
var import_node_crypto = require("node:crypto");

// packages/runner-routing/src/choose.ts
var defaults = {
  hostedLight: "ubuntu-slim",
  hostedHeavy: "ubuntu-latest",
  overflowLight: "ubicloud-standard-2",
  overflowHeavy: "ubicloud-standard-8"
};
function normalizeRunner(name, raw) {
  const text = raw.trim();
  let value = text;
  if (text.startsWith("[") || text.startsWith('"')) {
    try {
      value = JSON.parse(text);
    } catch {
      throw new Error(`Input ${name} is not valid JSON: ${text}`);
    }
  }
  const labels = Array.isArray(value) ? value : [value];
  if (labels.length === 0 || !labels.every(
    (label) => typeof label === "string" && label.trim() && !/[\r\n]/.test(label)
  )) {
    throw new Error(
      `Input ${name} must be a label or a nonempty array of labels`
    );
  }
  return JSON.stringify(value);
}
var blank = (value) => !value || !value.trim();
function chooseRunners(input2) {
  const flag = (input2.overflowActive ?? "").trim().toLowerCase();
  if (flag !== "" && flag !== "true" && flag !== "false") {
    throw new Error(
      `Input overflow-active must be true, false, or empty: ${input2.overflowActive}`
    );
  }
  const pick = (size) => {
    const cap = size === "light" ? "Light" : "Heavy";
    const override = input2[`${size}Override`];
    if (!blank(override))
      return [normalizeRunner(`${size}-override`, override), "override"];
    if (flag === "true") {
      return [
        normalizeRunner(
          `overflow-${size}`,
          input2[`overflow${cap}`] || defaults[`overflow${cap}`]
        ),
        "overflow"
      ];
    }
    if (flag === "false" || blank(input2.fallback)) {
      return [
        normalizeRunner(
          `hosted-${size}`,
          input2[`hosted${cap}`] || defaults[`hosted${cap}`]
        ),
        "hosted"
      ];
    }
    return [normalizeRunner("fallback", input2.fallback), "fallback"];
  };
  const [light, lightSource] = pick("light");
  const [heavy, heavySource] = pick("heavy");
  return { light, heavy, source: { light: lightSource, heavy: heavySource } };
}

// packages/runner-routing/src/choose-main.ts
var input = (name) => process.env[`INPUT_${name.toUpperCase()}`] ?? "";
function output(name, value) {
  const path = process.env.GITHUB_OUTPUT;
  if (!path) throw new Error("Missing GITHUB_OUTPUT");
  const delimiter = `choose_runner_${(0, import_node_crypto.randomUUID)()}`;
  (0, import_node_fs.appendFileSync)(path, `${name}<<${delimiter}
${value}
${delimiter}
`);
}
try {
  const chosen = chooseRunners({
    lightOverride: input("light-override"),
    heavyOverride: input("heavy-override"),
    overflowActive: input("overflow-active"),
    hostedLight: input("hosted-light"),
    hostedHeavy: input("hosted-heavy"),
    overflowLight: input("overflow-light"),
    overflowHeavy: input("overflow-heavy"),
    fallback: input("fallback")
  });
  output("light_runner", chosen.light);
  output("heavy_runner", chosen.heavy);
  console.log(`light: ${chosen.light} (${chosen.source.light})`);
  console.log(`heavy: ${chosen.heavy} (${chosen.source.heavy})`);
} catch (error) {
  console.log(
    `::error::${(error instanceof Error ? error.message : "Unknown error").replace(/[\r\n%]/g, " ")}`
  );
  process.exitCode = 1;
}
