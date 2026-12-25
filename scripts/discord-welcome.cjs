'use strict';

const button = 'montanium:connect';
const welcome = {
  content: [
    '## Добро пожаловать в Montanium!',
    'Видишь только #welcome? Остальные каналы откроются после проверки подписки.',
    '',
    '**Уже в клубе?** Нажми «Получить доступ», открой Telegram с подпиской и подтверди свой ник Discord. Бот пришлёт ссылку на **#гигачат**.',
    '',
    'Если кнопка не отвечает, отправь команду `/verify` без кода здесь или `/discord` в <https://t.me/montana_helper_bot?start=discord>.',
    'Если уже оплатил клуб, повторно платить не нужно.',
  ].join('\n'),
  allowed_mentions: { parse: [] },
  components: [
    {
      type: 1,
      components: [
        { type: 2, style: 1, label: 'Получить доступ', custom_id: button },
        { type: 2, style: 5, label: 'О клубе', url: 'https://xmontana.com/' },
        { type: 2, style: 5, label: 'Нужна помощь', url: 'https://t.me/hhoneymontana' },
      ],
    },
  ],
};

async function publish(env, request) {
  const { DISCORD_GUILD_ID: guild, DISCORD_WELCOME_CHANNEL_ID: channel } = env;
  if (![guild, channel].every((id) => /^\d{15,22}$/.test(id)))
    throw new Error('Check guild and channel IDs');
  const path = '/channels/' + channel;
  const target = await request(path);
  if (target.guild_id !== guild || target.name !== 'welcome' || target.type !== 0) {
    throw new Error('Expected the configured server’s #welcome text channel');
  }
  const bot = await request('/users/@me');
  if (!bot.bot || bot.id !== env.DISCORD_CLIENT_ID) throw new Error('Check Discord application');
  const messages = await request(path + '/messages?limit=100');
  const previous = messages.filter(
    (m) =>
      m.author.id === bot.id &&
      m.components?.some((row) => row.components?.some((b) => b.custom_id === button))
  );
  if (previous.length > 1 || (!previous.length && messages.length >= 100))
    throw new Error('Review channel history manually before publishing');
  if (previous.length) return request(path + '/messages/' + previous[0].id, 'PATCH', welcome);
  return request(path + '/messages', 'POST', {
    ...welcome,
    nonce: 'welcome-' + guild.slice(-16),
    enforce_nonce: true,
  });
}

if (require.main === module) {
  if (process.argv.length === 2) console.log(JSON.stringify(welcome, null, 2));
  else if (process.argv.length === 3 && process.argv[2] === '--publish') {
    require('dotenv').config();
    publish(process.env, async (path, method = 'GET', body) => {
      if (!process.env.DISCORD_BOT_TOKEN) throw new Error('Missing bot token');
      const response = await fetch('https://discord.com/api/v10' + path, {
        method,
        redirect: 'error',
        signal: AbortSignal.timeout(10000),
        headers: {
          Authorization: 'Bot ' + process.env.DISCORD_BOT_TOKEN,
          'Content-Type': 'application/json',
        },
        body: body ? JSON.stringify(body) : undefined,
      });
      if (!response.ok) throw new Error('Discord HTTP ' + response.status);
      return response.json();
    })
      .then((message) => console.log('Welcome message ID', message.id))
      .catch((err) => {
        console.error(err.message);
        process.exitCode = 1;
      });
  } else throw new Error('Usage: node scripts/discord-welcome.cjs [--publish]');
}
module.exports = { publish, welcome };
