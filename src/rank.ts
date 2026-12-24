import { type Config, currencyOf, GATEWAY_CURRENCY, type GatewayBudget, type Provider, type Rules } from './config.ts';
import { budgetKey, providerKey, type State } from './poll.ts';
import { DAY, HOUR, iso, isoOrNull, MINUTE, type Period, periodAt } from './time.ts';

export type Status = 'ok' | 'low' | 'exhausted' | 'unknown';

/** One line of the answer, with the field names of the API. */
export interface Entry {
  rank?: number;
  group: number;
  id: string;
  type: string;
  models: string[];
  /** The models that fit the filter; only present with a filter. */
  matching_models?: string[];
  status: Status;
  limited_by: 'gateway' | 'provider' | null;
  remaining: { value: number; unit: string } | null;
  remaining_percent: number | null;
  resets_at: string | null;
  surplus: number | null;
  lasts_until_reset: boolean | null;
  source: Provider['source'];
  estimated: boolean;
  reason: string;
  fetched_at: string | null;
  data_until: string | null;
  stale: boolean;
  error: string | null;
}

export interface Filter {
  models: string[];
  /** Set only if exactly this model was asked for: budgets for single models then count. */
  model: string | null;
}

/** What is left, either at the provider or in a gateway budget. */
interface Amount {
  remaining: number | null;
  percent: number | null;
  unit: string | null;
  end: number | null;
  surplus: number | null;
  fetchedAt: number | null;
}

interface ProviderAmount extends Amount {
  dataUntil: number | null;
  stale: boolean;
  /** Replaces the usual reason, for a credit outside its time. */
  note: string | null;
}

export type States = ReadonlyMap<string, State>;

const SEVERITY: Status[] = ['unknown', 'ok', 'low', 'exhausted'];

export function rankProviders(config: Config, states: States, now: number, filter: Filter | null = null): Entry[] {
  const entries = config.providers
    .filter((p) => !filter || p.models.some((m) => filter.models.includes(m)))
    .map((provider) => ({ provider, entry: evaluate(config, provider, states, now, filter) }));
  entries.sort(
    (a, b) =>
      a.entry.group - b.entry.group ||
      (a.entry.group === 1 ? 0 : a.provider.priority - b.provider.priority) ||
      (b.entry.exactSurplus ?? -Infinity) - (a.entry.exactSurplus ?? -Infinity) ||
      (a.provider.id < b.provider.id ? -1 : 1),
  );
  return entries.map(({ entry: { exactSurplus, ...entry } }, i) => ({ rank: i + 1, ...entry }));
}

export function describeProvider(config: Config, provider: Provider, states: States, now: number): Entry {
  const { exactSurplus, ...entry } = evaluate(config, provider, states, now, null);
  return entry;
}

function evaluate(
  config: Config,
  provider: Provider,
  states: States,
  now: number,
  filter: Filter | null,
): Entry & { exactSurplus: number | null } {
  const { rules } = provider;
  const state = states.get(providerKey(provider.id));
  const own = providerAmount(provider, state, now);
  // Outside its time a credit is gone for certain: neither the last poll nor the gateway matters.
  const gateway = own.note ? NO_GATEWAY : gatewayAmount(config, provider, states, now, filter?.model ?? null);
  const errors = own.note ? [] : [state?.error, ...gateway.errors, ...gateway.warnings];

  const ownStatus = own.note ? 'exhausted' : statusOf(own.percent, rules);
  const budgetStatus = gateway.budget ? statusOf(gateway.budget.percent, rules) : 'unknown';
  // An exhausted budget blocks every call, even if the provider is unknown. A healthy one does not make it known.
  const status = ownStatus === 'unknown' && budgetStatus !== 'exhausted' ? 'unknown' : worse(ownStatus, budgetStatus);
  const byGateway = gateway.budget !== null && status !== 'unknown' && isSmaller(gateway.budget, own);
  const shown: Amount = byGateway ? gateway.budget! : own;
  const { surplus } = shown;
  const stale = own.stale || gateway.errors.length > 0;
  const group = groupOf(status, stale, surplus, rules);

  let verdict = VERDICTS[group];
  if (own.stale) verdict = `value from ${iso(own.fetchedAt!)} is out of date`;
  else if (stale) verdict = 'gateway budget cannot be read';
  else if (!byGateway && status !== ownStatus) {
    verdict = `gateway budget ${gateway.name} has ${percentText(gateway.budget!.percent!)} left`;
  } else if (byGateway && status !== budgetStatus) {
    verdict = `the provider itself has ${percentText(own.percent!)} left`;
  } else if (group === 2 && surplus === null) verdict = undefined;
  const oneOff = provider.schedule?.repeat === 'none' && !byGateway;
  const reason = [
    `${byGateway ? `gateway budget ${gateway.name}: ` : ''}${percentText(shown.percent ?? 0)} left`,
    shown.end === null ? 'no reset date' : `${oneOff ? 'expires' : 'resets'} in ${durationText(shown.end - now)}`,
    verdict,
  ];

  const matching = filter ? provider.models.filter((m) => filter.models.includes(m)) : null;
  return {
    group,
    id: provider.id,
    type: provider.type,
    models: provider.models,
    ...(matching && { matching_models: matching }),
    status,
    limited_by: byGateway ? 'gateway' : ownStatus === 'low' || ownStatus === 'exhausted' ? 'provider' : null,
    remaining: shown.remaining === null ? null : { value: floor2(shown.remaining), unit: shown.unit! },
    remaining_percent: shown.percent === null ? null : floor2(shown.percent),
    resets_at: isoOrNull(shown.end),
    surplus: surplus === null ? null : floor2(surplus),
    lasts_until_reset: lasts(status, surplus, rules),
    source: provider.source,
    estimated: provider.source === 'calculated',
    reason:
      own.note ??
      (status === 'unknown' ? UNKNOWN[state?.error ? 'failed' : 'waiting'] : reason.filter(Boolean).join(', ')),
    fetched_at: isoOrNull(shown.fetchedAt),
    data_until: isoOrNull(own.dataUntil),
    stale,
    error: errors.filter(Boolean).join('; ') || null,
    exactSurplus: surplus,
  };
}

const VERDICTS: Record<number, string | undefined> = {
  1: 'would go unused',
  2: 'on pace',
  3: 'behind an even pace',
  4: 'low',
  6: 'exhausted',
};

const UNKNOWN = { failed: 'nothing known, the provider cannot be read', waiting: 'nothing known yet, not read so far' };

function lasts(status: Status, surplus: number | null, rules: Rules): boolean | null {
  if (status === 'exhausted') return false;
  return status === 'unknown' || surplus === null ? null : surplus >= -rules.pace_tolerance;
}

function providerAmount(provider: Provider, state: State | undefined, now: number): ProviderAmount {
  const { schedule } = provider;
  const period = schedule && periodAt(schedule, now);
  const unit = currencyOf(provider);
  const empty = { unit, end: period?.end ?? null, surplus: null, note: null };

  // Outside its time a one-off credit cannot be used, however much of it was left.
  if (schedule?.repeat === 'none' && (now < schedule.startsAt || now >= schedule.expiresAt)) {
    const note =
      now < schedule.startsAt
        ? `credit starts at ${iso(schedule.startsAt)}`
        : `credit expired at ${iso(schedule.expiresAt)}`;
    const reading = provider.source === 'manual' ? { fetchedAt: provider.asOf, dataUntil: null } : state?.reading;
    return {
      ...empty,
      remaining: unit === null ? null : 0,
      percent: 0,
      fetchedAt: reading?.fetchedAt ?? null,
      dataUntil: reading?.dataUntil ?? null,
      stale: false,
      note,
    };
  }

  if (provider.source === 'manual') {
    const { value, asOf } = provider;
    const remaining = 'percent' in value ? null : value.remaining;
    const percent = 'percent' in value ? value.percent : percentOf(value.remaining, value.budget);
    const resetPassed = schedule !== null && schedule.repeat !== 'none' && asOf < period!.start;
    return {
      ...empty,
      remaining,
      percent,
      surplus: resetPassed ? null : surplusOf(percent, period, Math.min(asOf, now)),
      fetchedAt: asOf,
      dataUntil: null,
      stale: resetPassed || now - asOf > provider.rules.stale_after,
    };
  }

  const reading = state?.reading;
  if (!reading) return { ...empty, remaining: null, percent: null, fetchedAt: null, dataUntil: null, stale: false };
  const remaining = Math.min(Math.max(provider.budget - reading.spend, 0), provider.budget);
  const percent = percentOf(remaining, provider.budget);
  // The budget is full again since the reset, but how much of it is spent is not known yet.
  const resetPassed = reading.start !== period!.start;
  return {
    ...empty,
    remaining,
    percent,
    surplus: resetPassed ? null : surplusOf(percent, period, reading.fetchedAt - provider.dataDelay),
    fetchedAt: reading.fetchedAt,
    dataUntil: reading.dataUntil,
    stale: resetPassed || now - reading.fetchedAt > 3 * provider.pollInterval,
  };
}

interface GatewayAmount {
  /** The smallest budget that applies, null if none can be read. */
  budget: Amount | null;
  name: string;
  /** Budgets that cannot be read. */
  errors: string[];
  /** Failed polls of budgets whose last reading still counts. */
  warnings: string[];
}

const NO_GATEWAY: GatewayAmount = { budget: null, name: '', errors: [], warnings: [] };

function gatewayAmount(
  config: Config,
  provider: Provider,
  states: States,
  now: number,
  model: string | null,
): GatewayAmount {
  const result: GatewayAmount = { ...NO_GATEWAY, errors: [], warnings: [] };
  const applies = (budget: GatewayBudget) =>
    budget.covers.includes(provider.id) && (!budget.models || (model !== null && budget.models.includes(model)));
  for (const budget of config.gateway?.budgets.filter(applies) ?? []) {
    const state = states.get(budgetKey(budget));
    const reading = state?.reading;
    // A budget that was reset since the last poll is as good as not read.
    const usable =
      reading &&
      now - reading.fetchedAt <= 3 * config.gateway!.pollInterval &&
      !(reading.end !== null && reading.end <= now && reading.fetchedAt < reading.end);
    if (!usable) {
      result.errors.push(`gateway budget ${budget.name}: ${state?.error ?? 'not read yet'}`);
      continue;
    }
    if (state.error) result.warnings.push(`gateway budget ${budget.name}: ${state.error}`);
    const remaining = Math.max(reading.limit! - reading.spend, 0);
    const percent = percentOf(Math.min(remaining, reading.limit!), reading.limit!);
    const period = reading.start !== null && reading.end !== null ? { start: reading.start, end: reading.end } : null;
    const amount: Amount = {
      remaining,
      percent,
      unit: GATEWAY_CURRENCY,
      end: reading.end,
      surplus: surplusOf(percent, period, reading.fetchedAt),
      fetchedAt: reading.fetchedAt,
    };
    const best = result.budget;
    if (!best || isSmaller(amount, best) || (remaining === best.remaining && percent < best.percent!)) {
      result.budget = amount;
      result.name = budget.name;
    }
  }
  return result;
}

/** Compares amounts. A manual percentage has no amount, then the percentages are compared. */
function isSmaller(a: Amount, b: Amount): boolean {
  if (b.percent === null) return true;
  if (a.remaining === null || b.remaining === null) return a.percent! < b.percent;
  return a.remaining < b.remaining;
}

/** Cuts off float noise, so that exactly 15% left is not below 15. */
const exact = (n: number): number => Math.round(n * 1e6) / 1e6;

const percentOf = (part: number, whole: number): number => (whole > 0 ? exact((part * 100) / whole) : 0);

/** Rounds down, so that a value just below a threshold is never shown as the threshold. */
const floor2 = (n: number): number => Math.floor(exact(n * 100)) / 100;

const percentText = (percent: number): string => `${Math.floor(exact(percent * 10)) / 10}%`;

function durationText(time: number): string {
  const [length, unit] = time >= 1.5 * DAY ? [DAY, 'day'] : time >= 1.5 * HOUR ? [HOUR, 'hour'] : [MINUTE, 'minute'];
  const count = Math.max(Math.round(time / length), 1);
  return `${count} ${unit}${count === 1 ? '' : 's'}`;
}

/** `asOf` is when `percent` was true: compared with a later time, an old value would look better every day. */
function surplusOf(percent: number, period: Period | null | undefined, asOf: number): number | null {
  if (!period) return null;
  const left = Math.min(Math.max(period.end - asOf, 0), period.end - period.start);
  return exact(percent - (left * 100) / (period.end - period.start));
}

function statusOf(percent: number | null, rules: Rules): Status {
  if (percent === null) return 'unknown';
  if (percent < rules.exhausted_below) return 'exhausted';
  return percent < rules.low_below ? 'low' : 'ok';
}

const worse = (a: Status, b: Status): Status => (SEVERITY.indexOf(a) >= SEVERITY.indexOf(b) ? a : b);

function groupOf(status: Status, stale: boolean, surplus: number | null, rules: Rules): number {
  if (stale || status === 'unknown') return 5;
  if (status === 'exhausted') return 6;
  if (status === 'low') return 4;
  if (surplus === null) return 2;
  if (surplus >= rules.use_first_above) return 1;
  return surplus >= -rules.pace_tolerance ? 2 : 3;
}
