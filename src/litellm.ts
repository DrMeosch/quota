import type { Gateway, GatewayBudget } from './config.ts';
import { ReadError, requestJson, toList, toNumber, toTime } from './request.ts';
import { addMonths, DAY, HOUR, MINUTE, SECOND } from './time.ts';

/** One gateway budget as LiteLLM reports it. Start and end are null if LiteLLM names no reset. */
export interface BudgetReading {
  limit: number;
  spend: number;
  start: number | null;
  end: number | null;
}

const CLOCK_DIFFERENCE = 5 * MINUTE;

export const NEEDS: Record<GatewayBudget['kind'], string> = {
  provider: 'a LiteLLM key with the proxy_admin_viewer role',
  key: 'a LiteLLM key with the proxy_admin_viewer role, or the budgeted key itself',
};

export async function readBudget(
  gateway: Gateway,
  budget: GatewayBudget,
  secret: string,
  now: number,
): Promise<BudgetReading> {
  const get = (path: string) =>
    requestJson(`${gateway.url}${path}`, {
      headers: { authorization: `Bearer ${secret}` },
      needs: NEEDS[budget.kind],
    });

  if (budget.kind === 'provider') {
    const found = (await get('/provider/budgets'))?.providers?.[budget.name];
    if (!found) throw new ReadError('LiteLLM has no provider budget with this name');
    const reading = toReading(found.budget_limit, found.spend, found.budget_reset_at, found.time_period, 'provider');
    return { ...reading, ...plausibleWindow(reading, found.time_period, now) };
  }

  let hash = budget.name;
  if (!/^[0-9a-f]{64}$/.test(hash)) {
    const answer = await get(`/key/list?key_alias=${encodeURIComponent(budget.name)}`);
    const keys = toList(answer?.keys, 'keys');
    if (keys.length !== 1 || typeof keys[0] !== 'string') {
      throw new ReadError(`LiteLLM shows ${keys.length} keys with this alias to this credential, expected 1`);
    }
    hash = keys[0];
  }
  const info = (await get(`/key/info?key=${encodeURIComponent(hash)}`))?.info;
  if (!info) throw new ReadError('unexpected answer: info is missing');
  if (/^(deleted|expired|revoked)$/.test(info.status))
    throw new ReadError(`LiteLLM reports this key as ${info.status}`);

  // A key can have its own budget, one from a shared budget table, and extra windows. All of them block.
  const shared = info.litellm_budget_table;
  const limit = info.max_budget ?? shared?.max_budget;
  const readings: BudgetReading[] = [];
  if (limit !== null && limit !== undefined) {
    const reset = info.budget_reset_at ?? shared?.budget_reset_at;
    readings.push(toReading(limit, info.spend, reset, info.budget_duration ?? shared?.budget_duration, 'key'));
  }
  for (const window of info.budget_limits ?? []) {
    const spend = info.budget_limits_usage?.[window?.budget_duration]?.current_spend;
    readings.push(toReading(window?.max_budget, spend, window?.reset_at, window?.budget_duration, 'key'));
  }
  const smallest = readings.sort((a, b) => a.limit - a.spend - (b.limit - b.spend))[0];
  if (!smallest) throw new ReadError('this LiteLLM key has no budget');
  return smallest;
}

function toReading(
  limit: unknown,
  spend: unknown,
  resetAt: unknown,
  duration: unknown,
  kind: GatewayBudget['kind'],
): BudgetReading {
  if (limit === null || limit === undefined) throw new ReadError('this LiteLLM budget has no limit');
  const end = resetAt ? toTime(resetAt, 'budget_reset_at') : null;
  return {
    limit: toNumber(limit, 'the budget limit'),
    spend: toNumber(spend, 'spend'),
    start: end === null ? null : windowStart(end, duration, kind),
    end,
  };
}

/**
 * Without Redis, LiteLLM (seen in 1.115.0) reports the reset of a provider budget decades too late: it adds the
 * Unix time of the reset to the current time. Undone only if the window would otherwise start in the future.
 */
function plausibleWindow({ start, end }: BudgetReading, duration: unknown, now: number) {
  const started = (time: number | null) => time === null || time <= now + CLOCK_DIFFERENCE;
  if (end === null || started(start)) return { start, end };
  const reset = end - now;
  const resetStart = windowStart(reset, duration, 'provider');
  return reset > now && started(resetStart) ? { start: resetStart, end: reset } : { start: null, end: null };
}

/** LiteLLM runs `30d` as a calendar month for keys, but as 30 days for providers. */
function windowStart(end: number, duration: unknown, kind: GatewayBudget['kind']): number | null {
  const words: Record<string, string> = { hourly: '1h', daily: '24h', weekly: '7d', monthly: '30d' };
  const text = String(duration).trim().toLowerCase();
  const match = /^(\d+)(mo|[smhdw])$/.exec(words[text] ?? text);
  const count = Number(match?.[1]);
  if (!match || !count) return null;
  const unit = match[2] as 'mo' | 's' | 'm' | 'h' | 'd' | 'w';
  if (unit === 'mo') return addMonths(end, -count);
  if (unit === 'd' && count === 30 && kind === 'key') return addMonths(end, -1);
  return end - count * { s: SECOND, m: MINUTE, h: HOUR, d: DAY, w: 7 * DAY }[unit];
}
