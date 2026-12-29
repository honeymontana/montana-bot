import type * as BotApi from 'node-telegram-bot-api';

type Buttons = BotApi.InlineKeyboardButton[][];
type Features = {
  discord: boolean;
  minecraft: boolean;
  materials: boolean;
};
export const portalUrl = 'https://python.xmontana.com/';

export const ask = { text: 'Задать вопрос', callback_data: 'menu_question' };
export const recheck = { text: 'Проверить ещё раз', callback_data: 'menu_club' };
export const cabinet = { text: 'Открыть кабинет Montanium', web_app: { url: portalUrl } };
const course = { text: 'Курс Python', web_app: { url: `${portalUrl}?open=python` } };
const chats = { text: 'Статус и чаты', callback_data: 'menu_status' };

export function memberButtons(options: Features): Buttons {
  const buttons: Buttons = [[cabinet], [course, chats]];
  const services = [];
  if (options.discord) services.push({ text: 'Discord', callback_data: 'discord_link' });
  if (options.materials) services.push({ text: 'Задачи · PDF', callback_data: 'menu_materials' });
  if (services.length) buttons.push(services);
  if (options.minecraft) buttons.push([{ text: 'Minecraft', callback_data: 'mc_menu' }]);
  buttons.push([ask]);
  return buttons;
}

export function visibleCommands(discord: boolean, admin = false): BotApi.BotCommand[] {
  return [
    { command: 'start', description: 'Главное меню' },
    { command: 'app', description: 'Кабинет Montanium и курс Python' },
    { command: 'status', description: 'Проверить доступ и чаты' },
    ...(discord ? [{ command: 'discord', description: 'Подключить Discord' }] : []),
    { command: 'help', description: 'Помощь и поддержка' },
    ...(admin ? [{ command: 'admin', description: 'Управление клубом' }] : []),
  ];
}

export const adminHelp = [
  'Управление клубом',
  '',
  'Синхронизация',
  '/checkremoval — предварительная проверка',
  '/sync — сверить участников',
  '/syncgroup — обновить администраторов',
  '/fullsync — обновить весь список',
  '',
  'Группы',
  '/listgroups — список групп',
  '/addgroup — добавить группу',
  '/addpermanentgroup — добавить постоянную группу',
  '/updategroup — изменить настройки',
  '/removegroup — деактивировать группу',
];
