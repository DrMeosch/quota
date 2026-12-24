import { LineCounter, parseDocument } from 'yaml';
import { DAY, HOUR, MINUTE, parseUtc, type Schedule, SECOND } from './time.ts';

/** Provider types that v1 can read. */
export const CALCULATED_TYPES = ['azure_subscription', 'openai_api', 'anthropic_api'] as const;
/** Known, but v1 accepts them only with `source: manual`. */
const MANUAL_TYPES = ['openai_subscription', 'anthropic_subscription', 'gemini_api'] as const;

export type CalculatedType = (typeof CALCULATED_TYPES)[number];
export type ProviderType = CalculatedType | (typeof MANUAL_TYPES)[number];

export interface Rules {
  low_below: number;
  exhausted_below: number;
  pace_tolerance: number;
  use_first_above: number;
  stale_after: number;
}

interface ProviderBase {
  id: string;
  type: ProviderType;
  models: string[];
  priority: number;
  rules: Rules;
}

export interface CalculatedProvider extends ProviderBase {
  source: 'calculated';
  type: CalculatedType;
  credentialEnv: string;
  pollInterval: number;
  /** How late spend usually shows up at the provider. */
  dataDelay: number;
  budget: number;
  currency: string;
  schedule: Schedule;
  /** Azure only: `/subscriptions/<id>`. */
  scope: string;
  /** OpenAI projects or Anthropic workspaces; empty means the whole organization. */
  only: string[];
  baseUrl: string;
  /** Azure only: where the access token comes from. */
  loginUrl: string;
}

export interface ManualProvider extends ProviderBase {
  source: 'manual';
  asOf: number;
  schedule: Schedule | null;
  value: { percent: number } | { remaining: number; budget: number; currency: string };
}

export type Provider = CalculatedProvider | ManualProvider;

export interface GatewayBudget {
  kind: 'provider' | 'key';
  name: string;
  covers: string[];
  /** Null means the budget applies to every model. */
  models: string[] | null;
}

export interface Gateway {
  url: string;
  credentialEnv: string;
  pollInterval: number;
  budgets: GatewayBudget[];
}

export interface Config {
  providers: Provider[];
  families: Map<string, string[]>;
  gateway: Gateway | null;
}

/** LiteLLM keeps every amount in US dollars. */
export const GATEWAY_CURRENCY = 'USD';

const DEFAULT_RULES: Rules = {
  low_below: 15,
  exhausted_below: 5,
  pace_tolerance: 10,
  use_first_above: 50,
  stale_after: 7 * DAY,
};

const DEFAULTS: Record<CalculatedType, { pollInterval: number; dataDelay: number; baseUrl: string }> = {
  azure_subscription: { pollInterval: 4 * HOUR, dataDelay: DAY, baseUrl: 'https://management.azure.com' },
  openai_api: { pollInterval: HOUR, dataDelay: 0, baseUrl: 'https://api.openai.com' },
  anthropic_api: { pollInterval: HOUR, dataDelay: 4 * HOUR, baseUrl: 'https://api.anthropic.com' },
};

/** How far back Anthropic reports cost: its guide says 365 days, its API reference 456. The smaller one is safe. */
const ANTHROPIC_MAX_CREDIT = 365 * DAY;

/** Every problem found in the file. Texts name the place, not the value: it could be a misplaced secret. */
export class ConfigError extends Error {
  readonly problems: string[];

  constructor(problems: string[]) {
    super(problems.join('\n'));
    this.problems = problems;
  }
}

/** Reads the keys of one YAML mapping and remembers which were used, so that the rest can be refused. */
class Section {
  readonly path: string;
  private readonly values: Record<string, unknown>;
  private readonly known = new Set<string>();
  private readonly problems: string[];

  constructor(value: unknown, path: string, problems: string[]) {
    this.path = path;
    this.problems = problems;
    this.values = isMapping(value) ? value : {};
    if (!isMapping(value)) problems.push(`${path || 'the file'}: must be a mapping`);
  }

  at(key: string): string {
    return this.path ? `${this.path}.${key}` : key;
  }

  fail(key: string, problem: string): void {
    this.problems.push(`${this.at(key)}: ${problem}`);
  }

  has(key: string): boolean {
    this.known.add(key);
    return this.values[key] !== undefined && this.values[key] !== null;
  }

  /** The value if `accept` takes it; otherwise reports `must be <what>`. */
  private read<T>(key: string, what: string, accept: (value: unknown) => T | null, fallback?: T): T | null {
    if (!this.has(key)) {
      if (fallback === undefined) this.fail(key, `is required, ${what}`);
      return fallback ?? null;
    }
    const value = accept(this.values[key]);
    if (value === null) this.fail(key, `must be ${what}`);
    return value;
  }

  text(key: string, what: string, pattern: RegExp, fallback?: string): string {
    return this.read(key, what, (v) => (typeof v === 'string' && pattern.test(v) ? v : null), fallback) ?? '';
  }

  number(key: string, what: string, accept: (n: number) => boolean, fallback?: number): number {
    const number = this.read(
      key,
      what,
      (v) => (typeof v === 'number' && Number.isFinite(v) && accept(v) ? v : null),
      fallback,
    );
    return number ?? 0;
  }

  choice<T extends string>(key: string, options: readonly T[], fallback?: T): T | null {
    return this.read(key, `one of ${options.join(', ')}`, (v) => options.find((o) => o === v) ?? null, fallback);
  }

  time(key: string, midnight = false): number {
    const what = midnight ? 'a day at 00:00:00Z, like 2027-01-01T00:00:00Z' : 'a UTC time like 2027-01-01T00:00:00Z';
    const time = this.read(key, what, (v) => {
      const parsed = typeof v === 'string' ? parseUtc(v) : null;
      return parsed === null || (midnight && parsed % DAY !== 0) ? null : parsed;
    });
    return time ?? 0;
  }

  duration(key: string, fallback: number, max: number, allowZero = false): number {
    const units = { s: SECOND, m: MINUTE, h: HOUR, d: DAY };
    const what = `a duration like 5m, 4h or 7d, ${allowZero ? '' : 'above 0 and '}at most ${max / DAY}d`;
    const duration = this.read(
      key,
      what,
      (v) => {
        const match = typeof v === 'string' ? /^(\d+)([smhd])$/.exec(v) : null;
        if (!match) return null;
        const length = Number(match[1]) * units[match[2] as keyof typeof units];
        return (length > 0 || allowZero) && length <= max ? length : null;
      },
      fallback,
    );
    return duration ?? fallback;
  }

  url(key: string, fallback?: string): string {
    return this.address(key, 'an http or https URL without user name, query or fragment', () => true, fallback);
  }

  /** An address that receives a provider key: plain http only if the request never leaves the machine. */
  secureUrl(key: string, fallback: string): string {
    return this.address(
      key,
      'an https URL without user name, query or fragment (http only for 127.0.0.1, [::1] or localhost)',
      (url) => url.protocol === 'https:' || ['127.0.0.1', '[::1]', 'localhost'].includes(url.hostname),
      fallback,
    );
  }

  private address(key: string, what: string, allow: (url: URL) => boolean, fallback?: string): string {
    const url = this.read(
      key,
      what,
      (v) => {
        const parsed = typeof v === 'string' ? URL.parse(v) : null;
        const plain = parsed && !parsed.username && !parsed.password && !parsed.search && !parsed.hash;
        return plain && /^https?:$/.test(parsed.protocol) && allow(parsed) ? parsed.href : null;
      },
      fallback,
    );
    return (url ?? '').replace(/\/+$/, '');
  }

  /** A non-empty list of different names. */
  names(key: string, what: string): string[] {
    const names = this.read(key, `a list of different ${what} (quote names that look like numbers)`, (v) => {
      const valid = Array.isArray(v) && v.length > 0 && v.every((n) => typeof n === 'string' && /^\S+$/.test(n));
      return valid && new Set(v).size === v.length ? (v as string[]) : null;
    });
    return names ?? [];
  }

  credential(): string {
    // A secret pasted here by mistake must not be repeated in the message.
    return this.text(
      'credential_env',
      'the name of an environment variable, not the secret itself',
      /^[A-Za-z_][A-Za-z0-9_]*$/,
    );
  }

  sections(key: string): Section[] {
    const list = this.read(key, 'a list with at least one entry', (v) => (Array.isArray(v) && v.length ? v : null));
    return (list ?? []).map((value, i) => new Section(value, `${this.at(key)}[${i}]`, this.problems));
  }

  section(key: string): Section | null {
    return this.has(key) ? new Section(this.values[key], this.at(key), this.problems) : null;
  }

  keys(): string[] {
    return Object.keys(this.values);
  }

  /** Call last: every key that was never asked for is a mistake. */
  refuseUnknown(note = ''): void {
    for (const key of this.keys()) if (!this.known.has(key)) this.fail(key, `unknown key${note}`);
  }
}

const isMapping = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

export function parseConfig(text: string): Config {
  const lines = new LineCounter();
  const document = parseDocument(text, { lineCounter: lines, prettyErrors: false });
  if (document.errors.length) {
    // The parser's own message can quote the file.
    throw new ConfigError(
      document.errors.map((e) => `line ${lines.linePos(e.pos[0]).line}: not valid YAML (${e.code})`),
    );
  }
  const problems: string[] = [];
  const root = new Section(document.toJS(), '', problems);

  const defaults = root.section('recommendation');
  const rules = defaults ? readRules(defaults, DEFAULT_RULES) : DEFAULT_RULES;
  defaults?.refuseUnknown();

  const providers = root.sections('providers').map((section) => readProvider(section, rules));
  const byId = new Map(providers.map((p) => [p.id, p]));
  if (byId.size < providers.length) problems.push('providers: every id must be different');

  const offered = new Set(providers.flatMap((p) => p.models));
  const families = new Map<string, string[]>();
  const familySection = root.section('model_families');
  for (const name of familySection?.keys() ?? []) {
    const models = familySection?.names(name, 'model IDs') ?? [];
    families.set(name, models);
    for (const model of models) {
      if (!offered.has(model)) familySection?.fail(name, `no provider offers ${model}`);
    }
  }

  const gatewaySection = root.section('gateway');
  const gateway = gatewaySection && readGateway(gatewaySection, byId);

  root.refuseUnknown();
  if (problems.length) throw new ConfigError(problems);
  return { providers, families, gateway };
}

function readRules(section: Section, defaults: Rules): Rules {
  const percent = (key: 'low_below' | 'exhausted_below' | 'pace_tolerance' | 'use_first_above') =>
    section.number(key, 'a number from 0 to 100', (n) => n >= 0 && n <= 100, defaults[key]);
  const rules = {
    low_below: percent('low_below'),
    exhausted_below: percent('exhausted_below'),
    pace_tolerance: percent('pace_tolerance'),
    use_first_above: percent('use_first_above'),
    stale_after: section.duration('stale_after', defaults.stale_after, 3650 * DAY),
  };
  if (rules.exhausted_below > rules.low_below) section.fail('exhausted_below', 'must not be above low_below');
  return rules;
}

function readProvider(section: Section, defaults: Rules): Provider {
  const base = {
    id: section.text('id', 'letters, digits, ".", "_" or "-"', /^[A-Za-z0-9][A-Za-z0-9._-]*$/),
    models: section.names('models', 'model IDs'),
    priority: section.number('priority', 'a whole number from 1', (n) => Number.isInteger(n) && n >= 1, 100),
    rules: readRules(section, defaults),
  };
  const known = section.choice('type', [...CALCULATED_TYPES, ...MANUAL_TYPES]);
  const type = known ?? 'openai_api';
  const source = section.choice('source', ['calculated', 'manual'] as const, 'calculated');
  if (source === 'manual') return readManual(section, { ...base, type });

  if (!isCalculated(type)) section.fail('type', `${type} cannot be read yet, use "source: manual"`);
  const calculated = isCalculated(type) ? type : 'openai_api';
  const provider: CalculatedProvider = {
    ...base,
    source: 'calculated',
    type: calculated,
    credentialEnv: section.credential(),
    pollInterval: section.duration('poll_interval', DEFAULTS[calculated].pollInterval, 7 * DAY),
    dataDelay: section.duration('data_delay', DEFAULTS[calculated].dataDelay, 3 * DAY, true),
    budget: section.number('budget', 'a number above 0', (n) => n > 0),
    currency: readCurrency(section),
    schedule: readSchedule(section, true),
    scope: '',
    only: [],
    baseUrl: section.secureUrl('base_url', DEFAULTS[calculated].baseUrl),
    loginUrl: '',
  };
  if (type === 'azure_subscription') {
    provider.scope = section.text('scope', '/subscriptions/<subscription id>', /^\/subscriptions\/[0-9A-Za-z-]+$/);
    provider.loginUrl = section.secureUrl('login_url', 'https://login.microsoftonline.com');
  } else {
    const key = type === 'openai_api' ? 'project_ids' : 'workspace_ids';
    if (section.has(key)) provider.only = section.names(key, 'IDs');
  }
  const { schedule } = provider;
  if (
    type === 'anthropic_api' &&
    schedule.repeat === 'none' &&
    schedule.expiresAt - schedule.startsAt > ANTHROPIC_MAX_CREDIT
  ) {
    section.fail('expires_at', 'must be at most 365 days after starts_at, Anthropic reports no older cost');
  }
  // Which keys are allowed depends on the type.
  if (known) section.refuseUnknown();
  return provider;
}

const isCalculated = (type: ProviderType): type is CalculatedType =>
  (CALCULATED_TYPES as readonly string[]).includes(type);

function readManual(section: Section, base: ProviderBase): ManualProvider {
  let value: ManualProvider['value'];
  if (section.has('remaining') || section.has('budget')) {
    const budget = section.number('budget', 'a number above 0', (n) => n > 0);
    const remaining = section.number('remaining', 'a number from 0 to budget', (n) => n >= 0 && n <= budget);
    value = { remaining, budget, currency: readCurrency(section) };
    if (section.has('remaining_percent')) {
      section.fail('remaining_percent', 'use either remaining_percent or remaining with budget');
    }
  } else {
    value = { percent: section.number('remaining_percent', 'a number from 0 to 100', (n) => n >= 0 && n <= 100) };
  }
  const provider: ManualProvider = {
    ...base,
    source: 'manual',
    asOf: section.time('as_of'),
    schedule: ['repeat', 'reset_at', 'starts_at', 'expires_at'].some((key) => section.has(key))
      ? readSchedule(section, false)
      : null,
    value,
  };
  section.refuseUnknown(' for "source: manual"');
  return provider;
}

const readCurrency = (section: Section): string => section.text('currency', 'a currency code like USD', /^[A-Z]{3}$/);

/** `midnight`: spend is reported per UTC day, so a calculated period cannot begin or end inside a day. */
function readSchedule(section: Section, midnight: boolean): Schedule {
  const repeat = section.choice('repeat', ['monthly', 'weekly', 'none'] as const);
  if (repeat !== 'none') return { repeat: repeat ?? 'monthly', resetAt: section.time('reset_at', midnight) };
  const startsAt = section.time('starts_at', midnight);
  const expiresAt = section.time('expires_at', midnight);
  if (startsAt && expiresAt && expiresAt <= startsAt) section.fail('expires_at', 'must be after starts_at');
  return { repeat, startsAt, expiresAt };
}

function readGateway(section: Section, providers: Map<string, Provider>): Gateway {
  section.choice('type', ['litellm'] as const);
  const gateway: Gateway = {
    url: section.url('url'),
    credentialEnv: section.credential(),
    pollInterval: section.duration('poll_interval', 5 * MINUTE, 7 * DAY),
    budgets: section.sections('budgets').map((entry) => {
      const budget: GatewayBudget = {
        kind: entry.choice('kind', ['provider', 'key'] as const) ?? 'provider',
        name: entry.text('name', 'a name', /\S/),
        covers: entry.names('covers', 'provider ids'),
        models: entry.has('models') ? entry.names('models', 'model IDs') : null,
      };
      if (budget.kind === 'key' && budget.name.startsWith('sk-')) {
        entry.fail('name', 'must be the alias or the hash of the key, not the key itself');
      }
      const covered = budget.covers.map((id) => providers.get(id));
      if (covered.includes(undefined)) entry.fail('covers', 'names a provider id that does not exist');
      for (const provider of covered) {
        const currency = provider && currencyOf(provider);
        if (currency && currency !== GATEWAY_CURRENCY) {
          const hint = provider.type === 'azure_subscription' ? `; its budget can be in ${GATEWAY_CURRENCY} too` : '';
          entry.fail(
            'covers',
            `${provider.id} uses ${currency}, but LiteLLM budgets are in ${GATEWAY_CURRENCY}${hint}`,
          );
        }
      }
      for (const model of budget.models ?? []) {
        if (!covered.some((p) => p?.models.includes(model))) {
          entry.fail('models', `no covered provider offers ${model}`);
        }
      }
      entry.refuseUnknown();
      return budget;
    }),
  };
  section.refuseUnknown();
  return gateway;
}

export function currencyOf(provider: Provider): string | null {
  if (provider.source === 'calculated') return provider.currency;
  return 'currency' in provider.value ? provider.value.currency : null;
}
