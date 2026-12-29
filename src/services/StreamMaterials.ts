import * as fs from 'fs';
import TelegramBot, * as BotApi from 'node-telegram-bot-api';
import { log } from '../utils/logger';

/**
 * Sends the stream materials (a PDF) and, as a reply to the file, the Montanium offer.
 *
 * GigaCRM cannot send files from a funnel yet, so the bot does it: when a person
 * presses the CRM button with the materials event (callback e:<enrollment>:<event>),
 * or opens the deep link /start <payload>. The button is still forwarded to the
 * CRM, which records the click.
 *
 * After a CRM button the offer's "join" button is a CRM button of the same
 * enrollment, so the press is counted too (see JoinButton). After the deep link
 * there is no enrollment and the offer keeps a plain link.
 */
export interface StreamMaterialsSettings {
  file: string;
  replyFile: string;
  fileName: string;
  event: string;
  startPayload: string;
  joinUrl: string;
  /** CRM event of the "join" button; empty keeps a plain link in the offer. */
  joinEvent: string;
}

type MaterialsBot = Pick<TelegramBot, 'sendDocument' | 'sendMessage'>;

/** A second tap within this window does not send the file again. */
const REPEAT_WINDOW_MS = 60 * 1000;
/** GigaCRM enrollment ids are UUIDs; anything else never goes into a button. */
const ENROLLMENT_ID = /^[0-9a-fA-F-]{36}$/;
export const JOIN_TEXT = 'Вступить в Montanium';

export interface StreamDelivery {
  afterDocument(): Promise<void>;
  offer(): Promise<{ text: string; button: BotApi.InlineKeyboardButton } | null>;
}

export class StreamMaterials {
  private fileId: string | null = null;
  private readonly lastSent = new Map<number, number>();

  constructor(
    private readonly bot: MaterialsBot,
    private readonly settings: StreamMaterialsSettings,
    private readonly now: () => number = Date.now
  ) {}

  /** Returns null when not configured or the files are missing, leaving the bot unchanged. */
  static fromSettings(
    bot: MaterialsBot,
    settings: StreamMaterialsSettings
  ): StreamMaterials | null {
    if (!settings.file || !settings.replyFile) return null;
    for (const file of [settings.file, settings.replyFile]) {
      if (!fs.existsSync(file)) {
        log.warn('Stream materials disabled: file is missing', { file });
        return null;
      }
    }
    return new StreamMaterials(bot, settings);
  }

  isRequestButton(data: string | undefined): boolean {
    if (!data) return false;
    const parts = data.split(':');
    return (
      parts.length === 3 && parts[0] === 'e' && parts[1] !== '' && parts[2] === this.settings.event
    );
  }

  /** The enrollment of a CRM materials button, or null. */
  enrollmentOf(data: string | undefined): string | null {
    if (!this.isRequestButton(data)) return null;
    const id = (data as string).split(':')[1];
    return ENROLLMENT_ID.test(id) ? id : null;
  }

  isRequestStart(payload: string | undefined): boolean {
    return !!payload && payload === this.settings.startPayload;
  }

  /** Sends the PDF, then the offer as a reply to it. Returns false for a repeated tap. */
  async send(chatId: number, enrollmentId: string | null = null, delivery?: StreamDelivery): Promise<boolean> {
    const now = this.now();
    const last = this.lastSent.get(chatId);
    if (last !== undefined && now - last < REPEAT_WINDOW_MS) return false;
    this.lastSent.set(chatId, now);

    const document = this.fileId ?? fs.createReadStream(this.settings.file);
    const sent = await this.bot.sendDocument(
      chatId,
      document,
      {},
      { filename: this.settings.fileName, contentType: 'application/pdf' }
    );
    if (!this.fileId && sent.document?.file_id) this.fileId = sent.document.file_id;

    if (delivery) {
      await delivery.afterDocument();
      const offer = await delivery.offer();
      if (offer)
        await this.bot.sendMessage(chatId, offer.text, {
          reply_parameters: { message_id: sent.message_id },
          link_preview_options: { is_disabled: true },
          reply_markup: { inline_keyboard: [[offer.button]] },
        });
      log.info('Stream materials sent', { chatId });
      return true;
    }

    const text = fs.readFileSync(this.settings.replyFile, 'utf8').trim();
    const join: BotApi.InlineKeyboardButton =
      enrollmentId && ENROLLMENT_ID.test(enrollmentId) && this.settings.joinEvent
        ? { text: JOIN_TEXT, callback_data: `e:${enrollmentId}:${this.settings.joinEvent}` }
        : { text: JOIN_TEXT, url: this.settings.joinUrl };
    await this.bot.sendMessage(chatId, text, {
      reply_parameters: { message_id: sent.message_id },
      link_preview_options: { is_disabled: true },
      reply_markup: { inline_keyboard: [[join]] },
    });
    log.info('Stream materials sent', { chatId });
    return true;
  }
}
