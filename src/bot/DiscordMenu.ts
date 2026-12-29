import TelegramBot, * as BotApi from 'node-telegram-bot-api';
import { config } from '../config';
import { DiscordRepository } from '../repositories/DiscordRepository';
import { DiscordService } from '../services/DiscordService';
import { chatUrl, club, invite, retry } from '../services/DiscordAccess';
import { log } from '../utils/logger';

const check = { text: 'Проверить доступ', callback_data: 'discord_link' };
const help = { text: 'Написать Никите', url: 'https://t.me/hhoneymontana' };
const enter = { text: 'Открыть сервер Montanium', url: invite() };
const byCode = { text: 'Войти по коду', callback_data: 'discord_code' };
const manage = { text: 'Сменить или отвязать аккаунт', callback_data: 'discord_unlink' };

export async function discordMenu(
  bot: TelegramBot,
  service: DiscordService | null,
  repo: DiscordRepository,
  uid: number,
  action = 'link',
  nickname?: string
) {
  async function send(text: string, buttons: BotApi.InlineKeyboardButton[], html = false) {
    await bot.sendMessage(uid, text, {
      ...(html ? { parse_mode: 'HTML' as const } : {}),
      protect_content: true,
      link_preview_options: { is_disabled: true },
      reply_markup: { inline_keyboard: buttons.map((b) => [b]) },
    });
  }
  try {
    log.info('Discord access requested', { telegramId: uid, action: action.split(':')[0] });
    if (!config.discord.enabled || !service?.isReady()) {
      return await send('Discord временно недоступен. Попробуй ещё раз через минуту.', [
        check,
        help,
      ]);
    }
    const existing = await repo.findByTelegramId(uid);
    if (action.startsWith('unlink:')) {
      const id = action.slice(7);
      if (existing?.discord_id !== id || !(await service.unlink(uid, id)))
        return await send(retry.message, [check, help]);
      return await send('Аккаунт отвязан. Подписка на Montanium сохранилась.', [
        { text: 'Подключить Discord', callback_data: 'discord_link' },
      ]);
    }
    if (action === 'unlink' && existing) {
      return await send(
        'Отвязать ' +
          (existing.discord_username ? '@' + existing.discord_username : 'аккаунт Discord') +
          '? У этого аккаунта пропадёт доступ к закрытым каналам Discord. Потом можно подключить другой аккаунт.',
        [
          { text: 'Да, отвязать', callback_data: 'discord_unlink:' + existing.discord_id },
          { text: 'Оставить как есть', callback_data: 'discord_link' },
        ]
      );
    }
    if (action.startsWith('confirm:')) {
      const result = await service.confirm(uid, action.slice(8));
      if (!result.ok) await send(result.message, [check, help]);
      return;
    }
    const recheck = /^from:[A-Za-z0-9_-]{32}$/.test(action)
      ? { ...check, callback_data: 'discord_' + action }
      : check;
    const member = await service.membership(uid);
    log.info('Discord membership checked', { telegramId: uid, member });
    if (member === null) return await send(retry.message, [recheck, help]);
    if (!member) {
      return await send(
        'Пока не вижу тебя в закрытом Telegram-канале Montanium. Если уже оплатил клуб, открой приглашение от Tribute в том же аккаунте Telegram, вступи в канал и проверь доступ ещё раз.',
        [recheck, { text: 'О клубе и подписке', url: club }, help]
      );
    }
    if (action.startsWith('from:')) {
      const proposal = service.prepareConfirmation(uid, action.slice(5));
      if (!proposal)
        return await send('Ссылка устарела. Нажми «Подключить Discord» ещё раз.', [
          { text: 'Подключить Discord', callback_data: 'discord_link' },
        ]);
      return await send(
        'Подключить Discord @' +
          proposal.username +
          ' к твоему доступу в Montanium? Подтверждай, только если это твой аккаунт.',
        [
          { text: 'Да, это мой Discord', callback_data: 'discord_confirm:' + proposal.key },
          { text: 'Другой аккаунт', callback_data: 'discord_link' },
        ]
      );
    }
    if (existing) {
      const state = await service.accessState(existing.discord_id);
      log.info('Discord role checked', { telegramId: uid, state });
      const name = existing.discord_username ? 'Discord @' + existing.discord_username : 'Discord';
      if (state === 'unknown') return await send(retry.message, [check, help]);
      if (state === 'absent') {
        const url = service.oauthLink(uid);
        return await send(
          name +
            ' привязан, но его нет на сервере. ' +
            (url
              ? 'Подтверди вход с этим же аккаунтом. Ссылка личная, действует 10 минут.'
              : 'Войди с этим аккаунтом, затем нажми «Проверить доступ».'),
          [...(url ? [{ text: 'Вернуться через Discord', url }] : []), enter, check, manage, help]
        );
      }
      if (state === 'missing' && !(await service.restore(uid, existing.discord_id))) {
        return await send(
          name +
            ' привязан. Пока не получилось открыть закрытые каналы. Попробуй ещё раз через минуту.',
          [check, help, manage]
        );
      }
      log.info('Discord access ready', { telegramId: uid, restored: state === 'missing' });
      return await send(name + ' подключён. Доступ открыт! Начни с #гигачат.', [
        { text: 'Открыть #гигачат', url: chatUrl() },
        manage,
        help,
      ]);
    }

    if (nickname && (nickname.length < 2 || nickname.length > 32))
      return await send('Ник вводить не нужно. Нажми «Подключить Discord».', [
        { text: 'Подключить Discord', callback_data: 'discord_link' },
      ]);
    if (action === 'code' || action === 'renew' || nickname) {
      const { code, expiresInMinutes, reused } = service.issueVerificationCode(
        uid,
        uid,
        nickname,
        action === 'renew'
      );
      await send(
        (reused ? 'Твой код всё ещё действует' : 'Твой код для Discord') +
          '\n\n<code>' +
          code +
          '</code>\n\n1. Скопируй код и открой сервер Montanium.\n2. В #welcome выбери команду /verify из подсказок Discord. Вставь код в поле code и нажми Enter.\n\nЕсли команда не появляется, отправь только код в личные сообщения боту Montana helper. Не публикуй его в чате.\n\nОсталось около ' +
          expiresInMinutes +
          ' мин. Новый код отменит этот.',
        [
          { text: 'Скопировать код', copy_text: { text: code } },
          enter,
          check,
          { text: 'Заменить код', callback_data: 'discord_renew' },
          help,
        ],
        true
      );
      log.info('Discord code instructions sent', { telegramId: uid, reused });
      return;
    }
    const url = service.oauthLink(uid);
    if (url) {
      await send(
        'Подписка на Montanium активна. Выбери свой аккаунт в Discord и нажми «Авторизовать». Я добавлю тебя на сервер и открою закрытые каналы.\n\nСсылка личная, действует 10 минут. Не пересылай её.',
        [{ text: 'Подключить через Discord', url }, byCode, help]
      );
    } else {
      await send(
        'Подписка активна. На сервере Montanium открой #welcome, нажми «Получить доступ» и подтверди аккаунт в Telegram. Если кнопки нет, выбери команду /verify без кода.',
        [enter, byCode, help]
      );
    }
    log.info('Discord entry shown', { telegramId: uid, method: url ? 'oauth' : 'server' });
  } catch {
    log.warn('Discord access menu failed', { telegramId: uid });
    await send(retry.message, [check, help]).catch(() => undefined);
  }
}
