export interface ChooseInputs {
  lightOverride?: string;
  heavyOverride?: string;
  overflowActive?: string;
  hostedLight?: string;
  hostedHeavy?: string;
  overflowLight?: string;
  overflowHeavy?: string;
  fallback?: string;
}

export interface ChosenRunners {
  /** Why these runners were chosen, for the job summary. */
  source: Record<
    'light' | 'heavy',
    'override' | 'overflow' | 'hosted' | 'fallback'
  >;
  light: string;
  heavy: string;
}

export const defaults = {
  hostedLight: 'ubuntu-slim',
  hostedHeavy: 'ubuntu-latest',
  overflowLight: 'ubicloud-standard-2',
  overflowHeavy: 'ubicloud-standard-8',
} as const;

/** Parses an input that is a JSON label, a JSON label array, or a bare label. Returns compact JSON. */
export function normalizeRunner(name: string, raw: string): string {
  const text = raw.trim();
  let value: unknown = text;
  if (text.startsWith('[') || text.startsWith('"')) {
    try {
      value = JSON.parse(text);
    } catch {
      throw new Error(`Input ${name} is not valid JSON: ${text}`);
    }
  }
  const labels = Array.isArray(value) ? value : [value];
  if (
    labels.length === 0 ||
    !labels.every(
      (label) =>
        typeof label === 'string' && label.trim() && !/[\r\n]/.test(label),
    )
  ) {
    throw new Error(
      `Input ${name} must be a label or a nonempty array of labels`,
    );
  }
  return JSON.stringify(value);
}

const blank = (value: string | undefined) => !value || !value.trim();

export function chooseRunners(input: ChooseInputs): ChosenRunners {
  const flag = (input.overflowActive ?? '').trim().toLowerCase();
  if (flag !== '' && flag !== 'true' && flag !== 'false') {
    throw new Error(
      `Input overflow-active must be true, false, or empty: ${input.overflowActive}`,
    );
  }
  const pick = (
    size: 'light' | 'heavy',
  ): [string, ChosenRunners['source']['light']] => {
    const cap = size === 'light' ? 'Light' : 'Heavy';
    const override =
      input[`${size}Override` as 'lightOverride' | 'heavyOverride'];
    if (!blank(override))
      return [normalizeRunner(`${size}-override`, override!), 'override'];
    if (flag === 'true') {
      return [
        normalizeRunner(
          `overflow-${size}`,
          input[`overflow${cap}` as 'overflowLight' | 'overflowHeavy'] ||
            defaults[`overflow${cap}` as 'overflowLight' | 'overflowHeavy'],
        ),
        'overflow',
      ];
    }
    if (flag === 'false' || blank(input.fallback)) {
      return [
        normalizeRunner(
          `hosted-${size}`,
          input[`hosted${cap}` as 'hostedLight' | 'hostedHeavy'] ||
            defaults[`hosted${cap}` as 'hostedLight' | 'hostedHeavy'],
        ),
        'hosted',
      ];
    }
    return [normalizeRunner('fallback', input.fallback!), 'fallback'];
  };
  const [light, lightSource] = pick('light');
  const [heavy, heavySource] = pick('heavy');
  return { light, heavy, source: { light: lightSource, heavy: heavySource } };
}
