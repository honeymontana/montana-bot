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

export const JOIN_DEFAULT_TEXT = `Обычно перед оплатой любого IT-клуба в голове крутится один немой вопрос: «Окей, спишутся деньги, а внутри не окажется очередной мёртвый канал со свалкой старых ссылок?»

Montanium живёт и растёт уже больше двух лет. В ту же минуту, как проходит оплата в Tribute, бот автоматически выдаёт тебе доступ ко всей начинке:
• Курс по базе Python с нуля: 20+ плотных уроков по 10–20 минут уже открыты (к концу декабря будут все 30). Никаких кубиков «переменная это коробочка»: с первых минут работаем в терминале, разбираем байты, память и живой код
• Курсы 2027 года внутри этого же клуба: следом за Python выходят Linux (командная строка и инструменты разработчика) и язык Си
• Двухлетняя библиотека из 15+ моих гайдов: деньги, английский с ИИ, вайбкодинг, медийка в 2 частях, нетворкинг, продуктивность и поиск заказов в IT до 18 лет
• Записи закрытых эфиров (включая стрим с Владом Теном), живой чат и Discord, где разбирают конкретно твой код, когда ты застрял

По экономике до 31 декабря расклад такой:
• 3 месяца: 2290р (с 1 января 2990р). Спокойно хватит, чтобы пройти всю базу Python на практике и проверить формат в деле
• Навсегда: 4900р (с 1 января 9900р). По деньгам это буквально два продления по три месяца, только платишь один раз и забираешь вечный доступ сразу ко всем будущим модулям по Linux и Си без доплат

Выбирай тариф в Tribute по кнопке ниже. Если не проходит зарубежная карта, нужна оплата криптой или остался вопрос перед входом, просто напиши его ответным сообщением прямо в этот чат.`;
export const JOIN_BUTTON_TEXT = 'Перейти к оплате в Tribute';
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
    await this.bot.sendMessage(chatId, this.text(), {
      disable_web_page_preview: true,
      reply_markup: { inline_keyboard: [[{ text: buttonText, url: this.settings.url }]] },
    });
    log.info('Montanium join link sent', { chatId });
    return true;
  }

  /** The file is read on every tap, so a text edit applies without a restart. */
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
