import TelegramBot from 'node-telegram-bot-api';

type ChannelBot = Pick<TelegramBot, 'getMe' | 'getChatMember' | 'sendMessage'>;
type Membership = 'inside' | 'outside' | 'unknown';

export function membershipStatus(member: TelegramBot.ChatMember, uid: number): Membership {
  if (!member?.user || member.user.id !== uid) return 'unknown';
  if (['member', 'administrator', 'creator'].includes(member.status)) return 'inside';
  if (member.status === 'restricted') {
    const restricted = member as { is_member?: boolean };
    if (typeof restricted.is_member === 'boolean')
      return restricted.is_member ? 'inside' : 'outside';
  }
  return ['left', 'kicked'].includes(member.status) ? 'outside' : 'unknown';
}

export class PublicChannelGate {
  private check: Promise<boolean> | null = null;
  private cached: { admin: boolean; expiresAt: number } | null = null;
  private readonly url: string;

  constructor(
    private readonly bot: ChannelBot,
    private readonly channel: string,
    private readonly now = Date.now
  ) {
    if (!/^@[a-zA-Z][a-zA-Z0-9_]{4,31}$/.test(channel)) {
      throw new Error('Montanium requires a public Telegram channel username');
    }
    this.url = 'https://t.me/' + channel.slice(1);
  }

  private async admin(): Promise<boolean> {
    if (this.cached && this.now() < this.cached.expiresAt) return this.cached.admin;
    if (!this.check) {
      this.check = (async () => {
        try {
          const self = await this.bot.getMe();
          const member = await this.bot.getChatMember(this.channel, self.id);
          return (
            member.user?.id === self.id && ['administrator', 'creator'].includes(member.status)
          );
        } catch {
          return false;
        }
      })()
        .then((admin) => {
          this.cached = { admin, expiresAt: this.now() + (admin ? 60_000 : 5_000) };
          return admin;
        })
        .finally(() => {
          this.check = null;
        });
    }
    return this.check;
  }

  async allow(uid: number, retry: string, item: 'PDF' | 'первый урок' | 'урок' | 'урок 1' | 'PDF мини-курса'): Promise<boolean> {
    let status: Membership = 'unknown';
    if (await this.admin()) {
      try {
        status = membershipStatus(await this.bot.getChatMember(this.channel, uid), uid);
      } catch {
        // A transport error can't establish channel membership.
      }
    }
    if (status === 'inside') return true;
    const button = item === 'PDF мини-курса' ? 'Я подписался, открыть PDF'
      : item === 'урок' || item === 'урок 1' ? `Я подписался, открыть ${item}`
      : 'Я подписался, открыть материал';
    const text =
      status === 'outside'
        ? 'Финальный клик перед выдачей: подпишись на мой основной Telegram-канал про разработку и ИИ, после этого жми кнопку проверки ниже.'
        : 'Пока не получилось проверить подписку. Попробуй ещё раз через минуту.';
    await this.bot.sendMessage(uid, text, {
      reply_markup: {
        inline_keyboard: [
          [{ text: 'Подписаться на канал', url: this.url }],
          [{ text: button, callback_data: retry }],
        ],
      },
    });
    return false;
  }
}
