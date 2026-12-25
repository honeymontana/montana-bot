import { randomBytes } from 'node:crypto';
import { config } from '../config';

export const helper = 'https://t.me/montana_helper_bot?start=discord';
export const club = 'https://xmontana.com/';
export const invite = () => config.discord.inviteUrl || 'https://discord.gg/sjWNCKJJ36';
export function chatUrl() {
  const { guildId, chatChannelId } = config.discord;
  return 'https://discord.com/channels/' + guildId + (chatChannelId ? '/' + chatChannelId : '');
}

export type LinkResult = { ok: boolean; message: string; roleAdded?: boolean };
export const expired: LinkResult = {
  ok: false,
  message: 'Ссылка устарела. Открой подключение заново в Telegram.',
};
export const retry: LinkResult = {
  ok: false,
  message: 'Не удалось проверить доступ. Попробуй ещё раз через минуту. Повторно платить не нужно.',
};

// All entry points run in the same polling process. Never persist OAuth credentials.
export class Tickets<T> {
  private entries = new Map<string, { until: number; value: T }>();

  issue(value: T, ttl = 10 * 60_000): string {
    for (const [k, item] of this.entries) {
      if (item.until <= Date.now()) this.entries.delete(k);
    }
    if (this.entries.size >= 5000) this.entries.delete(this.entries.keys().next().value!);
    const key = randomBytes(24).toString('base64url');
    this.entries.set(key, { value, until: Date.now() + ttl });
    return key;
  }

  get(key: string) {
    const item = this.entries.get(key);
    if (!item || item.until <= Date.now()) {
      this.entries.delete(key);
      return;
    }
    return item.value;
  }

  take(key: string) {
    const item = this.get(key);
    this.entries.delete(key);
    return item;
  }

  revoke(match: (item: T) => boolean) {
    for (const [k, item] of this.entries) if (match(item.value)) this.entries.delete(k);
  }
}
