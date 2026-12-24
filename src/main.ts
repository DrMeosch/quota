import { readFileSync } from 'node:fs';
import { type Config, ConfigError, parseConfig } from './config.ts';
import { consoleLog as log, Poller, sourcesOf } from './poll.ts';
import { readSecret } from './request.ts';
import { createApp } from './server.ts';
import { Store } from './store.ts';

const { env } = process;
const configPath = env.QUOTA_CONFIG || '/config/quota.yaml';
const databasePath = env.QUOTA_DB || '/data/quota.db';
const port = Number(env.PORT || 8080);

/** Ends the start with a clear reason. */
function attempt<T>(what: string, action: () => T): T {
  try {
    return action();
  } catch (error) {
    const problems = error instanceof ConfigError ? error.problems : [(error as Error).message];
    for (const problem of problems) log('error', `${what}: ${problem}`);
    process.exit(1);
  }
}

const config: Config = attempt(configPath, () => parseConfig(readFileSync(configPath, 'utf8')));
const token = attempt('API token', () => readSecret(env, 'QUOTA_TOKEN'));
const store = attempt(databasePath, () => new Store(databasePath));

const poller = new Poller(sourcesOf(config), store, env, log);
const server = createApp({ config, states: poller.states, token, log });
server.on('error', (error) => {
  log('error', `cannot listen on port ${port}: ${error.message}`);
  process.exit(1);
});
server.listen(port, () => {
  log('info', `listening on port ${port}, ${config.providers.length} providers`);
  log('info', token ? 'a bearer token is required' : 'no QUOTA_TOKEN set: everyone on this network can read');
  poller.start();
});

for (const signal of ['SIGTERM', 'SIGINT'] as const) {
  process.on(signal, () => {
    poller.stop();
    server.close();
    store.close();
    process.exit(0);
  });
}
