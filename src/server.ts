import { createHash, timingSafeEqual } from 'node:crypto';
import { createServer, type Server } from 'node:http';
import type { Config } from './config.ts';
import type { Log } from './poll.ts';
import { describeProvider, type Entry, type Filter, rankProviders, type States } from './rank.ts';
import { iso } from './time.ts';

interface Answer {
  status: number;
  /** Null if the answer is plain text whatever was asked for. */
  json: object | null;
  text: string;
  headers?: Record<string, string>;
}

export interface App {
  config: Config;
  states: States;
  /** Null switches the check off. */
  token: string | null;
  now?: () => number;
  log: Log;
}

export function createApp(app: App): Server {
  return createServer((request, response) => {
    let answer: Answer;
    try {
      answer = respond(app, request.method ?? '', request.url ?? '', request.headers.authorization);
    } catch (error) {
      app.log('error', `request failed: ${(error as Error).stack}`);
      answer = failure(500, 'internal error');
    }
    const json = answer.json && request.headers.accept?.toLowerCase().includes('application/json');
    response.writeHead(answer.status, {
      'content-type': json ? 'application/json; charset=utf-8' : 'text/plain; charset=utf-8',
      'cache-control': 'no-store',
      vary: 'Accept',
      ...answer.headers,
    });
    response.end(json ? `${JSON.stringify(answer.json)}\n` : `${answer.text}\n`);
  });
}

function respond(
  { config, states, token, now = Date.now }: App,
  method: string,
  target: string,
  auth?: string,
): Answer {
  const url = URL.parse(target, 'http://localhost');
  if (!url) return failure(400, 'invalid URL');
  const health = url.pathname === '/healthz';
  if (!health && token !== null && !sameText(auth ?? '', `Bearer ${token}`)) {
    return failure(401, 'missing or wrong bearer token', undefined, { 'www-authenticate': 'Bearer' });
  }
  if (method !== 'GET') return failure(405, 'only GET is allowed', undefined, { allow: 'GET' });
  if (health) return { status: 200, json: null, text: 'ok' };

  if (url.pathname === '/') {
    const filter = readFilter(config, url.searchParams);
    if (filter && 'status' in filter) return filter;
    const time = now();
    const providers = rankProviders(config, states, time, filter);
    return { status: 200, json: { generated_at: iso(time), providers }, text: table(providers) };
  }
  const id = /^\/providers\/([^/]+)$/.exec(url.pathname)?.[1];
  if (!id) return failure(404, 'unknown path', ['/', '/providers/{id}', '/healthz']);
  if (url.searchParams.size) return failure(400, 'this path takes no parameters');
  const provider = config.providers.find((p) => p.id === id);
  if (!provider)
    return failure(
      404,
      'unknown provider',
      config.providers.map((p) => p.id),
    );
  const entry = describeProvider(config, provider, states, now());
  return { status: 200, json: entry, text: table([entry]) };
}

function readFilter(config: Config, query: URLSearchParams): Filter | Answer | null {
  const names = [...query.keys()];
  // A mistyped filter must not look like an answer to the question.
  if (names.some((name) => name !== 'model' && name !== 'family')) {
    return failure(400, 'unknown parameter', ['model', 'family']);
  }
  if (names.length > 1) return failure(400, 'use one model or one family');
  const model = query.get('model');
  if (model !== null) {
    const known = [...new Set(config.providers.flatMap((p) => p.models))].sort();
    return known.includes(model) ? { models: [model], model } : failure(404, 'unknown model', known);
  }
  const family = query.get('family');
  if (family === null) return null;
  const models = config.families.get(family);
  return models ? { models, model: null } : failure(404, 'unknown family', [...config.families.keys()].sort());
}

function failure(status: number, error: string, known?: string[], headers?: Record<string, string>): Answer {
  const text = known ? `${error}; known: ${known.join(', ') || 'none'}` : error;
  return { status, json: { error, ...(known && { known }) }, text, headers };
}

/** One line per provider: rank, id, status, remaining, reason. */
function table(entries: Entry[]): string {
  const rows = entries.map((entry) => [
    ...(entry.rank ? [`${entry.rank}.`] : []),
    entry.id,
    entry.status,
    remainingText(entry),
    entry.matching_models ? `${entry.reason} (${entry.matching_models.join(', ')})` : entry.reason,
  ]);
  const widths = rows[0]?.map((_, column) => Math.max(...rows.map((row) => row[column]!.length))) ?? [];
  return rows
    .map((row) => row.map((cell, i) => (i < row.length - 1 ? cell.padEnd(widths[i]!) : cell)).join('  '))
    .join('\n');
}

function remainingText({ remaining, remaining_percent }: Entry): string {
  if (remaining) return `${remaining.value.toFixed(2)} ${remaining.unit}`;
  return remaining_percent === null ? '-' : `${remaining_percent}%`;
}

function sameText(a: string, b: string): boolean {
  const hash = (text: string) => createHash('sha256').update(text).digest();
  return timingSafeEqual(hash(a), hash(b));
}
