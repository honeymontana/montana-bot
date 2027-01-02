import { MONTANIUM_COPY_DEFAULTS } from './montaniumCopyDefaults';
import { offerEnd } from './MontaniumCopy';
import { lessonPrices, currentOfferCopy } from './MontaniumFreeLessonCopy';
import * as fs from 'fs';
import TelegramBot from 'node-telegram-bot-api';
import { log } from '../utils/logger';
import { copyStore } from './DynamicCopyStore';

/**
 * The "Вступить в Montanium" button that GigaCRM can count.
 *
 * Telegram never tells a bot that someone opened a URL button, so the funnel
 * shows a regular button (callback e:<enrollment>:<event>). The bot forwards it
 * to the CRM, which records the press and tags the person, and answers here
 * with the payment link.
 */
export interface JoinButtonSettings {
  event: string;
  /** Optional text shown above the payment button; editable without a release. */
  textFile: string;
  url: string;
}

type JoinBot = Pick<TelegramBot, 'sendMessage'>;

export const JOIN_DEFAULT_TEXT = MONTANIUM_COPY_DEFAULTS['montanium-advent'].join;
export const JOIN_BUTTON_TEXT = MONTANIUM_COPY_DEFAULTS['montanium-advent'].buttons.payment;
/** A double tap should not send the link twice. */
const REPEAT_WINDOW_MS = 5 * 1000;

export class JoinButton {
  private readonly lastSent = new Map<number, number>();

  constructor(
    private readonly bot: JoinBot,
    private readonly settings: JoinButtonSettings,
    private readonly now: () => number = Date.now
  ) {}

  get event(): string {
    return this.settings.event;
  }

  isRequest(data: string | undefined): boolean {
    if (!data || !this.settings.event) return false;
    const parts = data.split(':');
    return (
      parts.length === 3 && parts[0] === 'e' && parts[1] !== '' && parts[2] === this.settings.event
    );
  }

  /** Sends the payment link. Returns false for a repeated tap. */
  async send(chatId: number): Promise<boolean> {
    const now = this.now();
    const last = this.lastSent.get(chatId);
    if (last !== undefined && now - last < REPEAT_WINDOW_MS) return false;
    this.lastSent.set(chatId, now);

    const buttonText = copyStore.hasRemote('montanium-advent')
      ? copyStore.advent().buttons.payment
      : JOIN_BUTTON_TEXT;
    const text = now >= offerEnd() ? lessonPrices(now) : currentOfferCopy(this.text(), now);
    await this.bot.sendMessage(chatId, text, {
      link_preview_options: { is_disabled: true },
      reply_markup: { inline_keyboard: [[{ text: buttonText, url: this.settings.url }]] },
    });
    log.info('Montanium join link sent', { chatId });
    return true;
  }

  /** The file contains the old offer. Only read it before the deadline. */
  private text(): string {
    if (this.settings.textFile) {
      try {
        const text = fs.readFileSync(this.settings.textFile, 'utf8').trim();
        if (text) return text;
      } catch (error) {
        log.warn('Join text file is unreadable, using the default text', {
          file: this.settings.textFile,
          error: error instanceof Error ? error.message : String(error),
        });
      }
    }
    if (copyStore.hasRemote('montanium-advent')) {
      return copyStore.advent().join;
    }
    return JOIN_DEFAULT_TEXT;
  }
}
