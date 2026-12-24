import type { CalculatedProvider, CalculatedType } from './config.ts';
import { ReadError, requestJson, toList, toNumber, toTime } from './request.ts';
import { DAY, HOUR, iso, type Period, SECOND } from './time.ts';

/** Spend in one budget period, as far as the provider knows it. */
export interface Spend {
  spend: number;
  dataUntil: number;
}

type Reader = (provider: CalculatedProvider, secret: string, period: Period, now: number) => Promise<Spend>;

/** Azure and Anthropic answer for at most 31 days per request. */
const WINDOW = 31 * DAY;
/** Azure allows 12 query units in 10 seconds; one window costs one or two. */
const AZURE_PAUSE = 2 * SECOND;
const MAX_PAGES = 100;

export const READERS: Record<CalculatedType, { read: Reader; needs: string }> = {
  openai_api: { read: readOpenAi, needs: 'an organization admin key that may read usage' },
  anthropic_api: {
    read: readAnthropic,
    needs: 'an Admin API key, or for Claude Enterprise a key with the read:analytics scope',
  },
  azure_subscription: { read: readAzure, needs: 'the Cost Management Reader role on the subscription' },
};

async function readOpenAi(provider: CalculatedProvider, secret: string, period: Period, now: number): Promise<Spend> {
  const total = new Total(provider, period, now);
  let page: string | null = null;
  let pages = 0;
  do {
    const query = new URLSearchParams({ start_time: String(period.start / SECOND), bucket_width: '1d', limit: '180' });
    // Costs are filtered here and not by the provider, so an ignored filter cannot count foreign projects.
    if (provider.only.length) query.set('group_by', 'project_id');
    if (page) query.set('page', page);
    const answer = await requestJson(`${provider.baseUrl}/v1/organization/costs?${query}`, {
      headers: { authorization: `Bearer ${secret}` },
      needs: READERS.openai_api.needs,
    });
    for (const bucket of toList(answer?.data, 'data')) {
      const day = toNumber(bucket?.start_time, 'start_time') * SECOND;
      for (const result of toList(bucket.results, 'results')) {
        if (provider.only.length && !provider.only.includes(result?.project_id)) continue;
        total.add(result?.amount?.value, result?.amount?.currency, day);
      }
    }
    page = answer.has_more ? nextPage(answer.next_page, ++pages) : null;
  } while (page);
  return total.spend();
}

async function readAnthropic(
  provider: CalculatedProvider,
  secret: string,
  period: Period,
  now: number,
): Promise<Spend> {
  const total = new Total(provider, period, now);
  for (const window of windows(period, now)) {
    // The range is rounded down to full hours; a range without one is not valid.
    if (now - window.start < HOUR) break;
    let page: string | null = null;
    let pages = 0;
    do {
      const query = new URLSearchParams({ starting_at: iso(window.start) });
      // Left out for the current window: the provider then answers up to now.
      if (window.end <= now) query.set('ending_at', iso(window.end));
      for (const id of provider.only) query.append('workspace_ids[]', id);
      if (page) query.set('page', page);
      const answer = await requestJson(`${provider.baseUrl}/v1/organizations/analytics/cost?${query}`, {
        headers: {
          'x-api-key': secret,
          'anthropic-version': '2026-10-21',
          'anthropic-beta': 'analytics-usage-cost-2026-08-24',
        },
        needs: READERS.anthropic_api.needs,
      });
      for (const row of toList(answer?.data, 'data')) {
        total.add(toNumber(row?.cost?.amount, 'amount') / 100, row.cost.currency);
      }
      if (answer.data_refreshed_at) total.knownUntil(toTime(answer.data_refreshed_at, 'data_refreshed_at'));
      page = answer.has_more ? nextPage(answer.next_page, ++pages) : null;
    } while (page);
  }
  return total.spend();
}

async function readAzure(provider: CalculatedProvider, secret: string, period: Period, now: number): Promise<Spend> {
  const { needs } = READERS.azure_subscription;
  const headers = { authorization: `Bearer ${await azureToken(provider, secret)}`, 'content-type': 'application/json' };
  const total = new Total(provider, period, now);
  // Azure bills in a local currency, but can report the same cost in US dollars.
  const aggregation = {
    totalCost: { name: 'Cost', function: 'Sum' },
    ...(provider.currency === 'USD' && { totalCostUSD: { name: 'CostUSD', function: 'Sum' } }),
  };
  for (const window of windows(period, now)) {
    if (window.start > period.start) await new Promise((resolve) => setTimeout(resolve, AZURE_PAUSE));
    const body = JSON.stringify({
      type: 'ActualCost',
      timeframe: 'Custom',
      timePeriod: { from: iso(window.start), to: iso(window.end - SECOND) },
      dataset: { granularity: 'Daily', aggregation },
    });
    let url: string | null =
      `${provider.baseUrl}${provider.scope}/providers/Microsoft.CostManagement/query?api-version=2026-06-01`;
    let pages = 0;
    while (url) {
      const answer = await requestJson(url, { method: 'POST', headers, body, needs });
      if (answer === undefined) break;
      const columns = toList(answer?.properties?.columns, 'columns').map((c) => String(c?.name).toLowerCase());
      const [cost, day, currency] = [['cost', 'pretaxcost', 'totalcost'], ['usagedate'], ['currency']].map((names) =>
        columns.findIndex((column) => names.includes(column)),
      ) as [number, number, number];
      if (Math.min(cost, day, currency) < 0)
        throw new ReadError('unexpected answer: a cost, date or currency column is missing');
      const usd = columns.findIndex((column) => ['costusd', 'totalcostusd'].includes(column));
      for (const row of toList(answer.properties.rows, 'rows')) {
        const convert = provider.currency === 'USD' && usd >= 0 && row[currency] !== 'USD';
        total.add(row[convert ? usd : cost], convert ? 'USD' : row[currency], usageDate(row[day]));
      }
      const { nextLink } = answer.properties;
      url = nextLink ? nextPage(nextLink, ++pages) : null;
      if (url && URL.parse(url)?.origin !== new URL(provider.baseUrl).origin) {
        throw new ReadError('unexpected answer: the next page is on another host');
      }
    }
  }
  return total.spend();
}

async function azureToken(provider: CalculatedProvider, secret: string): Promise<string> {
  let login: { appId?: unknown; password?: unknown; tenant?: unknown };
  try {
    login = JSON.parse(secret) ?? {};
  } catch {
    login = {};
  }
  const { appId, password, tenant } = login;
  if (
    typeof appId !== 'string' ||
    typeof password !== 'string' ||
    typeof tenant !== 'string' ||
    !/^[\w.-]+$/.test(tenant)
  ) {
    throw new ReadError(`${provider.credentialEnv} must be JSON with appId, password and tenant`);
  }
  const answer = await requestJson(`${provider.loginUrl}/${tenant}/oauth2/v2.0/token`, {
    method: 'POST',
    body: new URLSearchParams({
      grant_type: 'client_credentials',
      client_id: appId,
      client_secret: password,
      scope: `${provider.baseUrl}/.default`,
    }).toString(),
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    needs: 'a valid service principal',
  });
  if (typeof answer?.access_token !== 'string') throw new ReadError('unexpected answer: access_token is missing');
  return answer.access_token;
}

/** Adds up cost rows and checks their currency. */
class Total {
  private sum = 0;
  private until: number;
  private readonly currency: string;
  private readonly now: number;

  constructor(provider: CalculatedProvider, period: Period, now: number) {
    this.currency = provider.currency;
    this.until = period.start;
    this.now = now;
  }

  /** `day` is the UTC day of the cost, for providers that do not say how fresh their data is. */
  add(amount: unknown, currency: unknown, day?: number): void {
    const found = String(currency).toUpperCase();
    if (found !== this.currency) {
      const shown = /^[A-Z]{3}$/.test(found) ? found : 'an unknown currency';
      throw new ReadError(`the provider reports ${shown}, but the budget is in ${this.currency}`);
    }
    this.sum += toNumber(amount, 'amount');
    // Today is still incomplete, so spend is known at most up to its start.
    if (day !== undefined) this.knownUntil(Math.min(day + DAY, this.now - (this.now % DAY)));
  }

  knownUntil(time: number): void {
    this.until = Math.max(this.until, Math.min(time, this.now));
  }

  spend(): Spend {
    return { spend: this.sum, dataUntil: this.until };
  }
}

function windows(period: Period, now: number): Period[] {
  const list: Period[] = [];
  for (let start = period.start; start <= now && start < period.end; start += WINDOW) {
    list.push({ start, end: Math.min(start + WINDOW, period.end) });
  }
  return list;
}

function nextPage(value: unknown, pages: number): string {
  if (typeof value !== 'string' || !value) throw new ReadError('unexpected answer: the next page is missing');
  // Better no value than one that silently leaves out spend.
  if (pages >= MAX_PAGES) throw new ReadError(`unexpected answer: more than ${MAX_PAGES} pages`);
  return value;
}

/** Azure writes a day as the number 20270131. */
function usageDate(value: unknown): number {
  const match = /^(\d{4})(\d{2})(\d{2})$/.exec(String(value));
  return toTime(match ? `${match[1]}-${match[2]}-${match[3]}T00:00:00Z` : null, 'UsageDate');
}
