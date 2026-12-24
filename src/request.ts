import { readFileSync } from 'node:fs';
import { SECOND } from './time.ts';

const TIMEOUT = 30 * SECOND;

/**
 * An error whose text is safe to show and log.
 * It never contains text from a provider: an answer may repeat the credential.
 */
export class ReadError extends Error {
  readonly rateLimited: boolean;
  readonly retryAfter: number;

  constructor(message: string, rateLimited = false, retryAfter = 0) {
    super(message);
    this.rateLimited = rateLimited;
    this.retryAfter = retryAfter;
  }
}

export interface Request {
  method?: 'GET' | 'POST';
  headers?: Record<string, string>;
  body?: string;
  /** What the credential must be allowed to do, shown when access is refused. */
  needs: string;
}

/** Sends one request and returns the JSON answer, or undefined for "204 No Content". */
export async function requestJson(url: string, { needs, ...init }: Request, now = Date.now()): Promise<any> {
  let response: Response;
  let text: string;
  try {
    // A redirect could carry the credential to another host.
    response = await fetch(url, { ...init, redirect: 'error', signal: AbortSignal.timeout(TIMEOUT) });
    text = await response.text();
  } catch (error) {
    throw new ReadError(connectionProblem(error));
  }
  if (response.status === 204) return undefined;
  let answer: any;
  try {
    answer = JSON.parse(text);
  } catch {
    if (response.ok) throw new ReadError('the answer is not JSON');
  }
  if (response.ok) return answer;

  const code = errorCode(answer);
  const status = `HTTP ${response.status}${code ? ` ${code}` : ''}`;
  if (response.status === 401) throw new ReadError(`credential rejected (${status}); needs ${needs}`);
  if (response.status === 403) throw new ReadError(`permission missing (${status}); needs ${needs}`);
  if (response.status === 429) throw new ReadError(`rate limited (${status})`, true, retryAfter(response.headers, now));
  throw new ReadError(`request failed (${status})`, false, retryAfter(response.headers, now));
}

function connectionProblem(error: unknown): string {
  const { name, cause } = error as { name?: string; cause?: { code?: unknown } };
  if (name === 'TimeoutError') return `no answer within ${TIMEOUT / SECOND} seconds`;
  const code = cause?.code;
  return typeof code === 'string' && /^[A-Z_]+$/.test(code) ? `cannot connect (${code})` : 'cannot connect';
}

/** The short code of an error answer, such as `AuthorizationFailed` or `invalid_client`. */
function errorCode(answer: any): string | null {
  const error = answer?.error;
  for (const code of [error, error?.code, error?.type]) {
    if (typeof code === 'string' && /^[A-Za-z][A-Za-z_]{2,50}$/.test(code)) return code;
  }
  return null;
}

/** Longest wait asked for by `Retry-After` or one of the Azure variants of that header. */
function retryAfter(headers: Headers, now: number): number {
  let longest = 0;
  for (const [name, value] of headers) {
    if (!name.endsWith('retry-after')) continue;
    const wait = /^\d+$/.test(value) ? Number(value) * SECOND : Date.parse(value) - now;
    if (wait > longest) longest = wait;
  }
  return longest;
}

/** Reads a number that some providers send as a string. */
export function toNumber(value: unknown, what: string): number {
  const number = typeof value === 'string' && value.trim() !== '' ? Number(value) : value;
  if (typeof number !== 'number' || !Number.isFinite(number))
    throw new ReadError(`unexpected answer: ${what} is not a number`);
  return number;
}

/** Reads any ISO 8601 time as UTC. A time without a zone is taken as UTC. */
export function toTime(value: unknown, what: string): number {
  const text = typeof value === 'string' ? value : '';
  const time = Date.parse(/(Z|[+-]\d{2}:?\d{2})$/i.test(text) ? text : `${text}Z`);
  if (Number.isNaN(time)) throw new ReadError(`unexpected answer: ${what} is not a time`);
  return time;
}

export function toList(value: unknown, what: string): any[] {
  if (!Array.isArray(value)) throw new ReadError(`unexpected answer: ${what} is missing`);
  return value;
}

/** The secret in `NAME`, or in the file named by `NAME_FILE`; null if neither is set. */
export function readSecret(env: NodeJS.ProcessEnv, name: string): string | null {
  const file = env[`${name}_FILE`];
  if (!file) return env[name]?.trim() || null;
  if (env[name]) throw new ReadError(`both ${name} and ${name}_FILE are set`);
  let secret: string;
  try {
    secret = readFileSync(file, 'utf8').trim();
  } catch (error) {
    throw new ReadError(`cannot read the file named by ${name}_FILE (${(error as NodeJS.ErrnoException).code})`);
  }
  if (!secret) throw new ReadError(`the file named by ${name}_FILE is empty`);
  return secret;
}
