import assert from 'node:assert/strict';
import { type ChildProcess, spawn } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import type { Entry } from '../src/rank.ts';
import { AZURE_LOGIN, SECRETS, startFake } from './fake.ts';
import { calculated } from './helpers.ts';

const fake = await startFake();
const folder = mkdtempSync(join(tmpdir(), 'quota-'));
const children: ChildProcess[] = [];
after(async () => {
  for (const child of children) child.kill('SIGKILL');
  await fake.close();
  rmSync(folder, { recursive: true });
});

const today = new Date().toISOString().slice(0, 10);
const providers = [
  calculated({ id: 'openai', base_url: fake.url, credential_env: 'OPENAI' }),
  calculated({ id: 'anthropic', type: 'anthropic_api', base_url: fake.url, credential_env: 'ANTHROPIC' }),
  calculated({
    id: 'azure',
    type: 'azure_subscription',
    base_url: fake.url,
    login_url: fake.url,
    scope: '/subscriptions/sub-1',
    credential_env: 'AZURE',
  }),
];
const gateway = {
  type: 'litellm',
  url: fake.url,
  credential_env: 'GATEWAY',
  budgets: [{ kind: 'provider', name: 'azure', covers: ['azure'] }],
};
const path = join(folder, 'quota.yaml');
writeFileSync(path, JSON.stringify({ providers, gateway }));

const env = {
  PATH: process.env.PATH,
  TZ: 'America/Los_Angeles',
  QUOTA_CONFIG: path,
  QUOTA_TOKEN: 'made-up-api-token',
  OPENAI: SECRETS.openai,
  ANTHROPIC: SECRETS.anthropic,
  AZURE: AZURE_LOGIN,
  GATEWAY: SECRETS.gateway,
};

async function start(database: string, port: number) {
  const main = new URL('../src/main.ts', import.meta.url).pathname;
  const child = spawn(process.execPath, [main], {
    env: { ...env, QUOTA_DB: join(folder, database), PORT: String(port) },
  });
  children.push(child);
  let log = '';
  child.stdout.on('data', (chunk) => (log += chunk));
  child.stderr.on('data', (chunk) => (log += chunk));
  const exit = new Promise<number | null>((resolve) => child.on('exit', resolve));
  const get = async (target: string) => {
    const headers = { accept: 'application/json', authorization: `Bearer ${env.QUOTA_TOKEN}` };
    return (await fetch(`http://127.0.0.1:${port}${target}`, { headers })).text();
  };
  /** Asks until every provider has been polled. */
  const entries = async (done: (entry: Entry) => boolean): Promise<Entry[]> => {
    for (let i = 0; i < 100; i++) {
      const list: Entry[] = await get('/').then(
        (text) => JSON.parse(text).providers,
        () => [],
      );
      if (list.length && list.every(done)) return list;
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    throw new Error(`no such answer; log:\n${log}`);
  };
  const stop = () => {
    child.kill('SIGTERM');
    return exit;
  };
  return { get, entries, stop, exit, log: () => log };
}

const PORT = 20_000 + (process.pid % 20_000);

test('the app reads every provider, stops cleanly and starts again with its values while all are down', async () => {
  fake.state.costs = (['openai', 'anthropic', 'azure'] as const).map((provider) => ({
    provider,
    day: today,
    amount: 22,
  }));
  fake.state.providerBudgets = { azure: { budget_limit: 10, time_period: '30d', spend: 9.9, budget_reset_at: null } };
  const first = await start('values.db', PORT);
  const before = await first.entries((e) => e.fetched_at !== null && !e.stale);
  assert.deepEqual(before.map((e) => [e.id, e.remaining?.value, e.limited_by, e.error]).sort(), [
    ['anthropic', new Date().getUTCHours() || new Date().getUTCDate() > 1 ? 78 : 100, null, null],
    ['azure', 0.1, 'gateway', null],
    ['openai', 78, null, null],
  ]);
  assert.equal(await first.stop(), 0);
  assert.match(first.log(), /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ info listening/m);

  fake.state.mode = 'down';
  const second = await start('values.db', PORT);
  const after = await second.entries((e) => e.error !== null);
  assert.deepEqual(after.map((e) => e.remaining?.value).sort(), before.map((e) => e.remaining?.value).sort());
  assert.deepEqual(
    after.map((e) => e.stale),
    [false, false, false],
  );
  await second.stop();
});

test('no secret appears in output or logs, even if a provider repeats it in its error', async () => {
  fake.state.mode = 'denied';
  const app = await start('secrets.db', PORT + 1);
  await app.entries((e) => e.error !== null);
  const output = `${await app.get('/')}${await app.get('/providers/azure')}${app.log()}`;
  assert.match(
    output,
    /permission missing \(HTTP 403\); needs the Cost Management Reader role|needs a valid service principal/,
  );
  for (const secret of [...Object.values(SECRETS), env.QUOTA_TOKEN]) assert.ok(!output.includes(secret), secret);
  await app.stop();
});

test('an invalid file stops the start with every problem', async () => {
  writeFileSync(path, JSON.stringify({ providers: [calculated({ budget: -1, colour: 'red' })] }));
  const app = await start('invalid.db', PORT + 2);
  assert.equal(await app.exit, 1);
  assert.match(app.log(), /providers\[0\]\.budget: must be a number above 0\n.*providers\[0\]\.colour: unknown key/);
});
