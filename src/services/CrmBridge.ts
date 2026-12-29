import type { AudienceSnapshot } from './MontaniumAudience';
import axios, { AxiosInstance } from 'axios';
import TelegramBot, * as BotApi from 'node-telegram-bot-api';
import { log } from '../utils/logger';
import type { LessonReceipt } from './MontaniumFreeLessonCopy';
import type { WorkQaStatus } from './WorkQaCampaign';

/**
 * Forwards CRM funnel updates to GigaCRM.
 *
 * The bot keeps long polling: Telegram allows only one consumer per token, so
 * GigaCRM must never set a webhook for this bot. Instead the bot hands over the
 * few updates that belong to a CRM funnel (its /start links and inline buttons)
 * and GigaCRM answers through the Bot API with the same token. Every other update
 * is processed by the bot exactly as before.
 */
export interface CrmBridgeOptions {
  /** GigaCRM endpoint for this bot: https://<crm>/api/v1/telegram/<bot id> */
  url: string;
  /** Shared secret sent as X-Telegram-Bot-Api-Secret-Token */
  secret: string;
  /** /start payload prefixes owned by GigaCRM funnels, e.g. "f_" */
  startPrefixes: string[];
  /** Exact /start parameters handled locally and recorded in GigaCRM. */
  startParameters?: string[];
  /** callback_data prefixes owned by GigaCRM buttons, e.g. "e:" */
  callbackPrefixes: string[];
  timeoutMs?: number;
  attempts?: number;
}

export interface CrmBridgeSettings {
  url: string;
  secret: string;
  startPrefixes: string;
  callbackPrefixes: string;
}

type UpdateProcessor = (update: BotApi.Update) => void;
type BridgeBot = Pick<TelegramBot, 'processUpdate' | 'answerCallbackQuery'>;

export interface BridgeActions {
  accepts(update: BotApi.Update): boolean;
  prepare?(update: BotApi.Update): BotApi.Update;
  handle(update: BotApi.Update, reply: unknown, original?: BotApi.Update): Promise<void>;
}

export type CopyBundleResult =
  | {
      status: 'updated';
      etag: string;
      updatedAt?: string;
      revisions: Record<string, number>;
      scopes: Record<string, unknown>;
    }
  | { status: 'not_modified' }
  | { status: 'error' };

const START_COMMAND = /^\/start\s+(\S+)\s*$/;

function prefixes(value: string): string[] {
  return value
    .split(',')
    .map((item) => item.trim())
    .filter((item) => item.length > 0);
}

export class CrmBridge {
  private readonly http: AxiosInstance;

  constructor(
    private readonly options: CrmBridgeOptions,
    http?: AxiosInstance
  ) {
    this.http = http ?? axios.create();
  }

  /** Returns null when the bridge is not configured, leaving the bot unchanged. */
  static fromSettings(settings: CrmBridgeSettings, startParameters: string[] = []): CrmBridge | null {
    if (!settings.url || !settings.secret) return null;
    if (!settings.url.startsWith('https://')) {
      throw new Error('CRM_BRIDGE_URL must use https');
    }
    const startPrefixes = prefixes(settings.startPrefixes);
    const callbackPrefixes = prefixes(settings.callbackPrefixes);
    if (startPrefixes.length === 0 && callbackPrefixes.length === 0 && startParameters.length === 0) {
      return null;
    }
    return new CrmBridge({
      url: settings.url,
      secret: settings.secret,
      startPrefixes,
      startParameters,
      callbackPrefixes,
    });
  }

  /** True when the update belongs to a CRM funnel and must not reach the bot's own handlers. */
  matches(update: BotApi.Update): boolean {
    const callback = update.callback_query;
    if (callback) {
      const data = callback.data ?? '';
      return this.options.callbackPrefixes.some((prefix) => data.startsWith(prefix));
    }
    const message = update.message;
    if (!message || message.chat?.type !== 'private' || !message.text) return false;
    const command = START_COMMAND.exec(message.text);
    if (!command) return false;
    return (
      this.options.startParameters?.includes(command[1]) === true ||
      this.options.startPrefixes.some((prefix) => command[1].startsWith(prefix))
    );
  }

  async reportLesson(receipt: LessonReceipt): Promise<boolean> {
    return this.report('montanium-delivery', receipt);
  }

  async reportAudience(snapshot: AudienceSnapshot): Promise<boolean> {
    return this.report('montanium-audience', snapshot);
  }

  private async report(path: string, receipt: LessonReceipt | AudienceSnapshot): Promise<boolean> {
    const url = new URL(this.options.url);
    url.pathname = url.pathname.replace(/\/$/, '') + '/' + path;
    try {
      const response = await this.http.post<{ ok?: boolean }>(url.toString(), receipt, {
        headers: {
          'Content-Type': 'application/json',
          'X-Telegram-Bot-Api-Secret-Token': this.options.secret,
        },
        timeout: this.options.timeoutMs ?? 5000,
        maxRedirects: 0,
        validateStatus: () => true,
      });
      return response.status >= 200 && response.status < 300 && response.data?.ok === true;
    } catch {
      return false;
    }
  }

  /** null means the decision is unavailable. Scheduled sends must wait. */
  async promotionsStopped(uid: number): Promise<boolean | null> {
    const url = new URL(this.options.url);
    url.pathname = url.pathname.replace(/\/$/, '') + '/montanium-promotion-status';
    try {
      const { status, data } = await this.http.post<{ stopped?: boolean }>(
        url.toString(), { telegram_id: uid }, {
          headers: { 'X-Telegram-Bot-Api-Secret-Token': this.options.secret },
          timeout: this.options.timeoutMs ?? 5000,
          maxRedirects: 0,
          validateStatus: () => true,
        }
      );
      return status === 200 && typeof data?.stopped === 'boolean' ? data.stopped : null;
    } catch {
      return null;
    }
  }

  async workQaStatus(uid: number): Promise<WorkQaStatus | null> {
    const url = new URL(this.options.url);
    url.pathname = url.pathname.replace(/\/$/, '') + '/montanium-qa-status';
    try {
      const { status, data } = await this.http.post<WorkQaStatus>(url.toString(), { telegram_id: uid }, {
        headers: { 'X-Telegram-Bot-Api-Secret-Token': this.options.secret },
        timeout: this.options.timeoutMs ?? 5000,
        maxRedirects: 0,
        validateStatus: () => true,
      });
      if (status !== 200 || typeof data?.eligible !== 'boolean'
          || !['none', 'active', 'finished'].includes(data.qa)) return null;
      return data;
    } catch {
      return null;
    }
  }

  async fetchCopyBundle(etag?: string): Promise<CopyBundleResult> {
    const url = new URL(this.options.url);
    url.pathname = url.pathname.replace(/\/$/, '') + '/montanium-copy';
    try {
      const headers: Record<string, string> = {
        'X-Telegram-Bot-Api-Secret-Token': this.options.secret,
      };
      if (etag) headers['If-None-Match'] = etag;
      const response = await this.http.get<{
        etag?: string;
        updated_at?: string;
        revisions?: Record<string, number>;
        scopes?: Record<string, unknown>;
      }>(url.toString(), {
        headers,
        timeout: this.options.timeoutMs ?? 5000,
        maxRedirects: 0,
        validateStatus: () => true,
      });
      if (response.status === 304) {
        return { status: 'not_modified' };
      }
      if (
        response.status === 200 &&
        response.data &&
        typeof response.data.scopes === 'object' &&
        response.data.scopes !== null
      ) {
        const headerEtag = response.headers?.etag ?? response.headers?.ETag;
        const resolvedEtag =
          typeof headerEtag === 'string' && headerEtag
            ? headerEtag
            : typeof response.data.etag === 'string'
              ? response.data.etag
              : '';
        return {
          status: 'updated',
          etag: resolvedEtag,
          updatedAt: response.data.updated_at,
          revisions: response.data.revisions ?? {},
          scopes: response.data.scopes,
        };
      }
      return { status: 'error' };
    } catch {
      return { status: 'error' };
    }
  }

  /** Delivers the raw update. GigaCRM deduplicates by update_id, so retries are safe. */
  async forward(update: BotApi.Update, onReply?: (reply: unknown) => void): Promise<boolean> {
    const attempts = this.options.attempts ?? 3;
    const timeout = this.options.timeoutMs ?? 5000;
    for (let attempt = 1; attempt <= attempts; attempt++) {
      try {
        const response = await this.http.post(this.options.url, update, {
          headers: {
            'Content-Type': 'application/json',
            'X-Telegram-Bot-Api-Secret-Token': this.options.secret,
          },
          timeout,
          maxRedirects: 0,
          validateStatus: () => true,
        });
        if (response.status >= 200 && response.status < 300) {
          onReply?.(response.data);
          log.info('CRM bridge delivered update', { updateId: update.update_id, attempt });
          return true;
        }
        log.warn('CRM bridge rejected update', {
          updateId: update.update_id,
          status: response.status,
          attempt,
        });
        // A wrong secret or a malformed update will not succeed on retry.
        if (response.status < 500 && response.status !== 429) return false;
      } catch (error) {
        log.warn('CRM bridge request failed', {
          updateId: update.update_id,
          attempt,
          error: error instanceof Error ? error.message : String(error),
        });
      }
      if (attempt < attempts) {
        await new Promise((resolve) => setTimeout(resolve, 400 * attempt));
      }
    }
    return false;
  }
}

export function isForwardablePrivateMessage(update: BotApi.Update): boolean {
  if (update.callback_query) return false;
  const message = update.message;
  if (!message || message.chat?.type !== 'private') return false;
  if (!message.from?.id || message.from.is_bot || message.chat.id !== message.from.id) return false;
  const hasContent = Boolean(
    message.text ||
      message.caption ||
      message.photo ||
      message.document ||
      message.voice ||
      message.video
  );
  if (!hasContent) return false;
  return !(message.text ?? '').trim().startsWith('/');
}

/**
 * Routes CRM updates to GigaCRM before node-telegram-bot-api dispatches them.
 * If GigaCRM is unavailable, a funnel /start falls back to the regular welcome
 * (with the subscription link) and a funnel button gets a short notice, unless
 * the bot already handled the update itself (onForward returned true).
 */
export function attachCrmBridge(
  bot: BridgeBot,
  bridge: CrmBridge,
  onForward?: (update: BotApi.Update) => boolean | void,
  actions?: BridgeActions,
  forwardMessage?: (update: BotApi.Update) => boolean
): void {
  const processUpdate: UpdateProcessor = bot.processUpdate.bind(bot);
  bot.processUpdate = (update: BotApi.Update): void => {
    const managed = actions?.accepts(update) === true;
    if (!managed && !bridge.matches(update)) {
      if (forwardMessage?.(update) === true) {
        void bridge.forward(update).catch((error) => {
          log.warn('CRM inbox message forward failed', {
            updateId: update.update_id,
            error: error instanceof Error ? error.message : String(error),
          });
        });
      }
      processUpdate(update);
      return;
    }
    // Local work for a CRM update (e.g. sending a file) must not wait for the CRM.
    const handledHere = !managed && onForward?.(update) === true;
    const outbound = managed && actions?.prepare ? actions.prepare(update) : update;
    let reply: unknown;
    const forwarded = managed ? bridge.forward(outbound, data => { reply = data; }) : bridge.forward(outbound);
    void forwarded
      .then(async (delivered) => {
        if (delivered) {
          if (update.callback_query && !outbound.callback_query) {
            await Promise.resolve(bot.answerCallbackQuery(update.callback_query.id)).catch(() => {});
          }
          if (managed) {
            if (outbound !== update && outbound.callback_query)
              await actions?.handle(outbound, reply, update);
            else await actions?.handle(outbound, reply);
          }
          return;
        }
        if (update.callback_query) {
          // The CRM normally acknowledges the button; without it the spinner keeps turning.
          await bot.answerCallbackQuery(
            update.callback_query.id,
            handledHere ? {} : { text: 'Не получилось открыть, попробуйте через минуту' }
          );
          return;
        }
        if (!handledHere) processUpdate(update);
      })
      .catch((error) => {
        log.error('CRM bridge fallback failed', {
          updateId: update.update_id,
          error: error instanceof Error ? error.message : String(error),
        });
      });
  };
}
