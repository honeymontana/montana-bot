import * as fs from 'fs';
import TelegramBot from 'node-telegram-bot-api';
import { log } from '../utils/logger';

/**
 * Sends the stream materials (a PDF) and, as a reply to the file, the Montanium offer.
 *
 * GigaCRM cannot send files from a funnel yet, so the bot does it: when a person
 * presses the CRM button with the materials event (callback e:<enrollment>:<event>),
 * or opens the deep link /start <payload>. The button is still forwarded to the
 * CRM, which records the click.
 */
export interface StreamMaterialsSettings {
  file: string;
  replyFile: string;
  fileName: string;
  event: string;
  startPayload: string;
  joinUrl: string;
}

type MaterialsBot = Pick<TelegramBot, 'sendDocument' | 'sendMessage'>;

/** A second tap within this window does not send the file again. */
const REPEAT_WINDOW_MS = 60 * 1000;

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

  isRequestStart(payload: string | undefined): boolean {
    return !!payload && payload === this.settings.startPayload;
  }

  /** Sends the PDF, then the offer as a reply to it. Returns false for a repeated tap. */
  async send(chatId: number): Promise<boolean> {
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

    const text = fs.readFileSync(this.settings.replyFile, 'utf8').trim();
    await this.bot.sendMessage(chatId, text, {
      reply_to_message_id: sent.message_id,
      disable_web_page_preview: true,
      reply_markup: {
        inline_keyboard: [[{ text: 'Вступить в Montanium', url: this.settings.joinUrl }]],
      },
    });
    log.info('Stream materials sent', { chatId });
    return true;
  }
}
