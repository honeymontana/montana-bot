import axios, { AxiosInstance } from 'axios';
import { log } from '../utils/logger';
import { TributeRecord } from './OldOffer';

/**
 * Tribute GET /api/v1/subscribers: everyone whose access is still valid, in one
 * request. Tribute marks the method internal, so every failure is expected and
 * handled. The answer is cached for a few minutes and shared by all callers.
 */
export interface TributeApiOptions {
  url: string;
  apiKey: string;
  ttlMs?: number;
  timeoutMs?: number;
  strict?: boolean;
}

const DEFAULT_TTL_MS = 5 * 60 * 1000;
const DEFAULT_TIMEOUT_MS = 10 * 1000;

export class TributeApi {
  private cached: { at: number; records: TributeRecord[] } | null = null;
  private pending: Promise<TributeRecord[]> | null = null;

  constructor(
    private readonly options: TributeApiOptions,
    private readonly http: AxiosInstance = axios.create(),
    private readonly now: () => number = Date.now
  ) {}

  /** All records. Throws when Tribute does not answer properly. */
  async subscribers(): Promise<TributeRecord[]> {
    const ttl = this.options.ttlMs ?? DEFAULT_TTL_MS;
    if (this.cached && this.now() - this.cached.at < ttl) return this.cached.records;
    if (!this.pending) {
      this.pending = this.fetch().finally(() => {
        this.pending = null;
      });
    }
    return this.pending;
  }

  /** One person's records, or null when Tribute does not answer. */
  async recordsOf(telegramUserId: number): Promise<TributeRecord[] | null> {
    try {
      const records = await this.subscribers();
      return records.filter((record) => record.telegramUserId === telegramUserId);
    } catch {
      return null;
    }
  }

  private async fetch(): Promise<TributeRecord[]> {
    let response;
    try {
      response = await this.http.get(this.options.url, {
        headers: { 'Api-Key': this.options.apiKey, Accept: 'application/json' },
        timeout: this.options.timeoutMs ?? DEFAULT_TIMEOUT_MS,
        maxRedirects: 0,
        validateStatus: () => true,
      });
    } catch (error) {
      // Never log the axios error itself: its request config carries the API key.
      const code = (error as { code?: unknown })?.code;
      const reason = typeof code === 'string' ? code : 'network error';
      log.warn('Tribute API request failed', { reason });
      throw new Error(`Tribute API request failed: ${reason}`);
    }

    if (response.status !== 200) {
      log.warn('Tribute API answered with an error', { status: response.status });
      throw new Error(`Tribute API status ${response.status}`);
    }

    const rows: unknown = (response.data as { result?: unknown } | null)?.result;
    if (!Array.isArray(rows)) {
      log.warn('Tribute API answer has no result list');
      throw new Error('Tribute API answer has no result list');
    }

    const records: TributeRecord[] = [];
    let malformed = 0;
    for (const row of rows) {
      if (!isRecord(row)) {
        malformed++;
        continue;
      }
      // Tribute reports 0 when it does not know the Telegram account.
      if (row.telegramUserId !== 0) records.push(row);
    }
    if (malformed > 0) log.warn('Tribute API: skipped malformed records', { malformed });
    if (this.options.strict && malformed) throw new Error('Tribute subscriber list is incomplete');

    this.cached = { at: this.now(), records };
    return records;
  }
}

function isRecord(row: unknown): row is TributeRecord {
  if (!row || typeof row !== 'object') return false;
  const record = row as Record<string, unknown>;
  return (
    typeof record.telegramUserId === 'number' &&
    typeof record.subscriptionId === 'number' &&
    typeof record.period === 'string' &&
    typeof record.status === 'string' &&
    typeof record.activatedAt === 'string' &&
    typeof record.expireAt === 'string' &&
    typeof record.link === 'string'
  );
}
