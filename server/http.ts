import { sleep } from './cache.js';

export class HttpError extends Error {
  constructor(
    readonly status: number,
    readonly url: string,
    readonly body: string,
  ) {
    super(`HTTP ${status} from ${url}: ${body.slice(0, 240)}`);
    this.name = 'HttpError';
  }
}

export interface FetchOptions {
  timeoutMs?: number;
  retries?: number;
  headers?: Record<string, string>;
}

/** JSON fetch with a timeout and exponential backoff on 429/5xx. */
export async function fetchJson<T>(
  url: string,
  options: FetchOptions = {},
): Promise<{ data: T; at: string }> {
  const { timeoutMs = 20_000, retries = 4, headers = {} } = options;
  let lastError: unknown;

  for (let attempt = 0; attempt <= retries; attempt++) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const response = await fetch(url, {
        headers: { accept: 'application/json', ...headers },
        signal: controller.signal,
      });
      const text = await response.text();
      if (response.status === 429 || response.status >= 500) {
        const retryAfter = Number(response.headers.get('retry-after'));
        throw Object.assign(new HttpError(response.status, url, text), {
          retryAfterMs: Number.isFinite(retryAfter) && retryAfter > 0 ? retryAfter * 1000 : 0,
        });
      }
      if (!response.ok) throw new HttpError(response.status, url, text);
      const data = JSON.parse(text) as T;
      return { data, at: new Date().toISOString() };
    } catch (error) {
      lastError = error;
      const retryable =
        error instanceof HttpError
          ? error.status === 429 || error.status >= 500
          : error instanceof Error && error.name === 'AbortError';
      if (!retryable || attempt === retries) break;
      const hinted = (error as { retryAfterMs?: number }).retryAfterMs ?? 0;
      const wait = Math.max(hinted, Math.min(25_000, 4_000 * 2 ** attempt)) + Math.random() * 400;
      await sleep(wait);
    } finally {
      clearTimeout(timer);
    }
  }
  throw lastError instanceof Error ? lastError : new Error(String(lastError));
}
