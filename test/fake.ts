import { createServer, type IncomingMessage } from 'node:http';
import type { AddressInfo } from 'node:net';

const DAY = 86_400_000;

/** Made-up credentials. No test uses a real one. */
export const SECRETS = {
  openai: 'fake-openai-admin-key-1111',
  anthropic: 'fake-anthropic-admin-key-2222',
  azurePassword: 'fake-azure-password-3333',
  azureToken: 'fake-azure-access-token-4444',
  gateway: 'fake-gateway-key-5555',
};
export const AZURE_LOGIN = JSON.stringify({ appId: 'app', password: SECRETS.azurePassword, tenant: 'tenant' });
/** What one unit of any other currency is worth in US dollars at the made-up Azure. */
export const USD_RATE = 1.25;
export const KEY_HASH = 'a'.repeat(64);

export interface Cost {
  provider: 'openai' | 'anthropic' | 'azure';
  /** UTC day, for example 2027-01-05. */
  day: string;
  amount: number;
  /** OpenAI project or Anthropic workspace. */
  part?: string;
}

export interface FakeState {
  costs: Cost[];
  currency: string;
  /** `denied` repeats the credential in every field of the error, as a careless provider might. */
  mode: 'ok' | 'down' | 'denied' | 'limited' | 'redirect';
  providerBudgets: Record<string, object>;
  keyInfo: object;
}

/**
 * Behaves like the documented interfaces of the providers and of LiteLLM, including their limits:
 * credentials, required headers, at most 31 days per request, and pages.
 */
export async function startFake(port = 0) {
  const state: FakeState = { costs: [], currency: 'USD', mode: 'ok', providerBudgets: {}, keyInfo: {} };
  const requests: string[] = [];

  const server = createServer(async (request, response) => {
    let body = '';
    for await (const chunk of request) body += chunk;
    const url = new URL(request.url!, 'http://fake');
    const send = (status: number, answer: unknown, headers = {}) =>
      response.writeHead(status, { 'content-type': 'application/json', ...headers }).end(JSON.stringify(answer));

    if (url.pathname === '/_state') {
      Object.assign(state, JSON.parse(body));
      return send(200, state);
    }
    requests.push(`${request.method} ${request.url}`);
    if (state.mode === 'down') return request.socket.destroy();
    if (state.mode === 'redirect') return send(302, {}, { location: '/elsewhere' });
    if (state.mode === 'limited') return send(429, { error: { type: 'rate_limit_error' } }, { 'retry-after': '7200' });
    if (state.mode === 'denied') {
      const echo = `${request.headers.authorization} ${request.headers['x-api-key']} ${body}`;
      return send(403, { error: { message: echo, code: echo, type: echo }, detail: echo });
    }
    const [status, answer] = route(request, url, body);
    return send(status, answer);
  });

  function route(request: IncomingMessage, url: URL, body: string): [number, unknown] {
    const bearer = request.headers.authorization?.replace('Bearer ', '');
    const query = url.searchParams;
    const costs = (provider: Cost['provider'], from: number, to: number) =>
      state.costs.filter((c) => c.provider === provider && Date.parse(c.day) >= from && Date.parse(c.day) < to);

    if (url.pathname === '/v1/organization/costs') {
      if (bearer !== SECRETS.openai) return [401, { error: { code: 'invalid_api_key' } }];
      const start = Number(query.get('start_time')) * 1000 + Number(query.get('page') ?? 0) * DAY;
      const last = Math.max(start, ...costs('openai', start, Infinity).map((c) => Date.parse(c.day)));
      const limit = Number(query.get('limit') ?? 7);
      const days = Math.min((last - start) / DAY + 1, limit);
      const data = Array.from({ length: days }, (_, i) => {
        const day = start + i * DAY;
        const results = costs('openai', day, day + DAY).map((c) => ({
          // Sent as text on purpose: both forms must work.
          amount: { value: String(c.amount), currency: state.currency.toLowerCase() },
          project_id: query.get('group_by') === 'project_id' ? c.part : null,
        }));
        return { start_time: day / 1000, end_time: (day + DAY) / 1000, results };
      });
      const next = Number(query.get('page') ?? 0) + days;
      const more = start + days * DAY <= last;
      return [200, { object: 'page', data, has_more: more, next_page: more ? String(next) : null }];
    }

    if (url.pathname === '/v1/organizations/analytics/cost') {
      if (request.headers['x-api-key'] !== SECRETS.anthropic) return [401, { error: { type: 'authentication_error' } }];
      if (!request.headers['anthropic-version'] || !request.headers['anthropic-beta']) return [400, {}];
      const from = Date.parse(query.get('starting_at')!);
      const to = Date.parse(query.get('ending_at') ?? new Date(from + 31 * DAY).toISOString());
      if (to <= from || to - from > 31 * DAY) return [400, { error: { type: 'invalid_request_error' } }];
      const wanted = query.getAll('workspace_ids[]');
      const rows = costs('anthropic', from, to).filter((c) => !wanted.length || wanted.includes(c.part!));
      // One row per page, amounts in cents.
      const page = Number(query.get('page') ?? 0);
      const row = rows[page];
      const more = page + 1 < rows.length;
      return [
        200,
        {
          data: row ? [{ cost: { amount: (row.amount * 100).toFixed(6), currency: state.currency } }] : [],
          has_more: more,
          next_page: more ? String(page + 1) : null,
          data_refreshed_at: rows.length ? `${rows.at(-1)!.day}T08:00:00Z` : null,
        },
      ];
    }

    if (url.pathname === '/tenant/oauth2/v2.0/token') {
      const valid = new URLSearchParams(body).get('client_secret') === SECRETS.azurePassword;
      return valid ? [200, { access_token: SECRETS.azureToken }] : [401, { error: 'invalid_client' }];
    }

    if (url.pathname.endsWith('/providers/Microsoft.CostManagement/query')) {
      if (request.method !== 'POST') return [405, {}];
      if (bearer !== SECRETS.azureToken) return [401, { error: { code: 'InvalidAuthenticationToken' } }];
      const { timePeriod, dataset } = JSON.parse(body);
      const names = Object.values<{ name: string }>(dataset.aggregation).map((a) => a.name);
      const from = Date.parse(timePeriod.from);
      const to = Date.parse(timePeriod.to) + 1000;
      if (to - from > 31 * DAY) return [400, { error: { code: 'BadRequest' } }];
      const rows = costs('azure', from, to).map((c) => [
        ...names.map((name) => (name === 'CostUSD' && state.currency !== 'USD' ? c.amount * USD_RATE : c.amount)),
        Number(c.day.replaceAll('-', '')),
        state.currency,
      ]);
      const page = Number(query.get('$skiptoken') ?? 0);
      const next = new URL(url);
      next.host = request.headers.host!;
      next.searchParams.set('$skiptoken', String(page + 1));
      return [
        200,
        {
          properties: {
            columns: [...names, 'UsageDate', 'Currency'].map((name) => ({ name })),
            rows: rows.slice(page, page + 1),
            nextLink: page + 1 < rows.length ? next.href : null,
          },
        },
      ];
    }

    if (bearer !== SECRETS.gateway) return [401, { error: { type: 'auth_error', code: '401' } }];
    if (url.pathname === '/provider/budgets') return [200, { providers: state.providerBudgets }];
    if (url.pathname === '/key/list') return [200, { keys: query.get('key_alias') === 'agents' ? [KEY_HASH] : [] }];
    if (url.pathname === '/key/info' && query.get('key') === KEY_HASH) return [200, { info: state.keyInfo }];
    return [404, { detail: 'Not Found' }];
  }

  await new Promise<void>((resolve) => server.listen(port, resolve));
  return {
    url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    state,
    requests,
    close: () => new Promise((resolve) => server.close(resolve)),
  };
}

if (import.meta.main) await startFake(9000);
