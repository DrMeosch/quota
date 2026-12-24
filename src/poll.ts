import type { Config } from './config.ts';
import { readBudget } from './litellm.ts';
import { READERS } from './providers.ts';
import { ReadError, readSecret } from './request.ts';
import type { Reading, Store } from './store.ts';
import { DAY, HOUR, iso, MINUTE, periodAt, SECOND } from './time.ts';

/** Something that is polled: a provider or one gateway budget. */
export interface Source {
  key: string;
  /** What is asked, so that a stored answer to another question is not used. */
  question: string;
  credentialEnv: string;
  interval: number;
  /** When there is something to read: a one-off credit has none before its start and after its end. */
  active: { from: number; until: number };
  read(secret: string, now: number): Promise<Omit<Reading, 'fetchedAt'>>;
}

export interface State {
  reading: Reading | null;
  /** The problem of the last poll, null if it worked. */
  error: string | null;
}

export type Log = (level: 'info' | 'error', message: string) => void;

const FIRST_RETRY = MINUTE;
/** Node cannot wait longer than 24.8 days. */
const MAX_WAIT = 20 * DAY;

export const providerKey = (id: string): string => `provider:${id}`;
export const budgetKey = (budget: { kind: string; name: string }): string => `gateway:${budget.kind}:${budget.name}`;

export function sourcesOf(config: Config): Source[] {
  const sources = new Map<string, Source>();
  for (const provider of config.providers) {
    if (provider.source === 'manual') continue;
    const { type, credentialEnv, schedule, scope, only, baseUrl, currency } = provider;
    sources.set(providerKey(provider.id), {
      key: providerKey(provider.id),
      question: JSON.stringify({ type, credentialEnv, baseUrl, scope, only, currency, schedule }),
      credentialEnv,
      interval: provider.pollInterval,
      active:
        schedule.repeat === 'none'
          ? { from: schedule.startsAt, until: schedule.expiresAt }
          : { from: -Infinity, until: Infinity },
      async read(secret, now) {
        const period = periodAt(schedule, now);
        return { ...(await READERS[type].read(provider, secret, period, now)), ...period, limit: null };
      },
    });
  }
  const { gateway } = config;
  for (const budget of gateway?.budgets ?? []) {
    // The same budget may be listed twice, for example with other models.
    sources.set(budgetKey(budget), {
      key: budgetKey(budget),
      question: JSON.stringify({ url: gateway!.url }),
      credentialEnv: gateway!.credentialEnv,
      interval: gateway!.pollInterval,
      active: { from: -Infinity, until: Infinity },
      read: async (secret, now) => ({ ...(await readBudget(gateway!, budget, secret, now)), dataUntil: null }),
    });
  }
  return [...sources.values()];
}

/** Reads every source in the background and keeps the latest value of each. */
export class Poller {
  readonly states = new Map<string, State>();
  /** Failed polls in a row; no entry before the first poll. */
  private readonly failures = new Map<string, number>();
  private readonly timers = new Map<string, NodeJS.Timeout>();
  private readonly sources: Source[];
  private readonly store: Store;
  private readonly env: NodeJS.ProcessEnv;
  private readonly log: Log;

  constructor(sources: Source[], store: Store, env: NodeJS.ProcessEnv, log: Log) {
    this.sources = sources;
    this.store = store;
    this.env = env;
    this.log = log;
    for (const { key, question } of sources)
      this.states.set(key, { reading: store.latest(key, question), error: null });
  }

  start(): void {
    for (const source of this.sources) void this.run(source);
  }

  stop(): void {
    for (const timer of this.timers.values()) clearTimeout(timer);
    this.timers.clear();
  }

  private async run(source: Source): Promise<void> {
    const wait = await this.poll(source, Date.now());
    if (wait === null) return;
    this.timers.set(
      source.key,
      setTimeout(() => void this.run(source), Math.min(wait, MAX_WAIT)),
    );
  }

  /** Polls once and returns how long to wait for the next poll, null if there is nothing left to read. */
  async poll(source: Source, now: number): Promise<number | null> {
    if (now >= source.active.until) return null;
    if (now < source.active.from) return source.active.from - now;

    const state = this.states.get(source.key)!;
    let secret: string | null = null;
    try {
      secret = readSecret(this.env, source.credentialEnv);
      if (!secret)
        throw new ReadError(`credential missing: set ${source.credentialEnv} or ${source.credentialEnv}_FILE`);
      state.reading = { ...(await source.read(secret, now)), fetchedAt: now };
      if (this.failures.get(source.key) !== 0) this.log('info', `${source.key}: reading works`);
      this.failures.set(source.key, 0);
      state.error = null;
    } catch (error) {
      return this.failed(source, state, error, secret);
    }
    try {
      this.store.save(source.key, source.question, state.reading);
    } catch (error) {
      // The value is still served; only a restart would lose it.
      this.log('error', `${source.key}: cannot store the value (${(error as Error).message})`);
    }
    // Read again right after a reset, not up to one interval later.
    const { end } = state.reading;
    return end !== null && end > now ? Math.min(source.interval, end - now + 5 * SECOND) : source.interval;
  }

  private failed(source: Source, state: State, error: unknown, secret: string | null): number {
    const failures = (this.failures.get(source.key) ?? 0) + 1;
    this.failures.set(source.key, failures);
    // Other errors can quote what they choked on, so only their kind is shown.
    const { message, rateLimited, retryAfter } =
      error instanceof ReadError ? error : new ReadError(`unexpected answer (${(error as Error)?.name})`);
    const text = secret ? message.replaceAll(secret, '***') : message;
    if (text !== state.error) this.log('error', `${source.key}: ${text}`);
    state.error = text;
    const longest = rateLimited ? Math.max(source.interval, HOUR) : source.interval;
    return Math.max(retryAfter, Math.min(FIRST_RETRY * 2 ** (failures - 1), longest));
  }
}

export const consoleLog: Log = (level, message) => console.log(`${iso(Date.now())} ${level} ${message}`);
