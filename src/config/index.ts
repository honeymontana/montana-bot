import * as dotenv from 'dotenv';
import * as Joi from 'joi';

// Load environment variables
dotenv.config();

// Define configuration schema
const configSchema = Joi.object({
  NODE_ENV: Joi.string().valid('development', 'production', 'test').default('development'),
  BOT_TOKEN: Joi.string().required(),
  DB_HOST: Joi.string().default('localhost'),
  DB_PORT: Joi.number().default(5432),
  DB_NAME: Joi.string().default('montana_bot'),
  DB_USER: Joi.string().default('montana'),
  DB_PASSWORD: Joi.string().required(),
  MAIN_GROUP_ID: Joi.string().required(),
  CHECK_INTERVAL_MINUTES: Joi.number().min(1).default(5),
  LOG_LEVEL: Joi.string().valid('error', 'warn', 'info', 'debug').default('info'),
  ADMIN_IDS: Joi.string().default(''),
  TEST_MODE: Joi.boolean().default(false),
  TELEGRAM_API_ID: Joi.number().optional().allow(''),
  TELEGRAM_API_HASH: Joi.string().optional().allow(''),
  TELEGRAM_PHONE_NUMBER: Joi.string().optional().allow(''),
  TELEGRAM_SESSION_STRING: Joi.string().optional().allow('').default(''),
  DISCORD_OAUTH_ENABLED: Joi.boolean().default(false),
  DISCORD_OAUTH_PORT: Joi.number().port().default(8787),
  DISCORD_CLIENT_ID: Joi.string().allow('').default(''),
  DISCORD_CLIENT_SECRET: Joi.string().allow('').default(''),
  DISCORD_REDIRECT_URI: Joi.string().allow('').default(''),
  DISCORD_CHAT_CHANNEL_ID: Joi.string().pattern(/^[0-9]{15,22}$/).allow('').default(''),
  DISCORD_ENABLED: Joi.boolean().default(false),
  DISCORD_BOT_TOKEN: Joi.string().optional().default(''),
  DISCORD_GUILD_ID: Joi.string().optional().default(''),
  DISCORD_MEMBER_ROLE_ID: Joi.string().optional().default(''),
  DISCORD_INVITE_URL: Joi.string().optional().default(''),
  MINECRAFT_ENABLED: Joi.boolean().default(false),
  MINECRAFT_CONTAINER: Joi.string().default('minecraft'),
  MINECRAFT_WHITELIST_PATH: Joi.string().default('/root/minecraft/data/whitelist.json'),
  MINECRAFT_HOST: Joi.string().optional().default(''),
  MINECRAFT_PORT: Joi.number().default(25565),
  // GigaCRM funnel bridge: empty URL or secret keeps the bridge disabled
  CRM_BRIDGE_URL: Joi.string()
    .uri({ scheme: ['https'] })
    .optional()
    .allow('')
    .default(''),
  CRM_BRIDGE_SECRET: Joi.string().optional().allow('').default(''),
  CRM_BRIDGE_START_PREFIXES: Joi.string().optional().allow('').default('f_'),
  CRM_BRIDGE_CALLBACK_PREFIXES: Joi.string().optional().allow('').default('e:'),
  // Tribute page shown to people without access
  SUBSCRIPTION_URL: Joi.string()
    .uri({ scheme: ['https'] })
    .default('https://t.me/tribute/app?startapp=sWi7'),
  // Stream materials sent by the bot; empty file keeps the feature off
  MATERIALS_FILE: Joi.string().optional().allow('').default(''),
  MATERIALS_REPLY_FILE: Joi.string().optional().allow('').default(''),
  MATERIALS_FILE_NAME: Joi.string().default('Задачи и промпт для проверки.pdf'),
  MATERIALS_EVENT: Joi.string().default('materials'),
  MATERIALS_START: Joi.string().default('materials'),
  // "Вступить в Montanium" as a counted CRM button; the bot answers with the payment link
  JOIN_EVENT: Joi.string().optional().allow('').default('join'),
  JOIN_TEXT_FILE: Joi.string().optional().allow('').default(''),
  MONTANIUM_V10_ENABLED: Joi.boolean().default(false),
  MONTANIUM_V10_DELIVERY_PAUSED: Joi.boolean().default(false),
  MONTANIUM_V10_MEDIA_DIR: Joi.string().default('materials/montanium-v10'),
  MONTANIUM_PUBLIC_CHANNEL: Joi.string().pattern(/^@[a-zA-Z][a-zA-Z0-9_]{4,31}$/).allow('').default(''),
  MONTANIUM_FREE_LESSON_CHAT_ID: Joi.string().pattern(/^-[1-9]\d{0,15}$/).allow('').default(''),
  MONTANIUM_FREE_LESSON_MESSAGE_ID: Joi.number().integer().min(0).max(Number.MAX_SAFE_INTEGER).default(0),
  MONTANIUM_EG_PYTHON_VIDEO_IDS: Joi.string().pattern(/^[1-9]\d*(?:,[1-9]\d*){2,3}$/).allow('').default(''),
  MONTANIUM_V11_PAYMENT_URL: Joi.string().uri({ scheme: ['https'] }).allow('').default(''),
  MONTANIUM_V11_MODULE_URL: Joi.string().uri({ scheme: ['https'] }).allow('').default(''),
  MONTANIUM_V11_SCHOOL_URL: Joi.string().uri({ scheme: ['https'] }).allow('').default(''),
  // /old: personal "forever" prices from the Tribute history; an empty key keeps it off.
  // The offer links live only in the server .env: they are cheaper than the public page.
  TRIBUTE_API_KEY: Joi.string().optional().allow('').default(''),
  TRIBUTE_WEBHOOK_SECRET: Joi.string().optional().allow('').default(''),
  TRIBUTE_SUBSCRIBERS_URL: Joi.string()
    .uri({ scheme: ['https'] })
    .default('https://tribute.tg/api/v1/subscribers'),
  // Comma-separated Tribute links (or ids) of older Montanium subscriptions; the offer
  // links and SUBSCRIPTION_URL count as Montanium on their own
  MONTANIUM_TRIBUTE_LINKS: Joi.string().optional().allow('').default(''),
  OLD_OFFER_URL: Joi.string()
    .uri({ scheme: ['https'] })
    .optional()
    .allow('')
    .default(''),
  LOYAL_OFFER_URL: Joi.string()
    .uri({ scheme: ['https'] })
    .optional()
    .allow('')
    .default(''),
  LOYAL_RECENT_OFFER_URL: Joi.string()
    .uri({ scheme: ['https'] })
    .optional()
    .allow('')
    .default(''),
  OLD_OFFER_DEADLINE: Joi.date().iso().default('2026-12-05T23:59:59+03:00'),
  FOREVER_OFFER_DEADLINE: Joi.date().iso().default('2026-12-31T23:59:59+03:00'),
  FOREVER_REMINDER_DAYS: Joi.number().integer().min(1).default(14),
});

// Validate environment variables
const validation = configSchema.validate(process.env, {
  allowUnknown: true,
  abortEarly: false,
});

if (validation.error) {
  throw new Error(`Config validation error: ${validation.error.message}`);
}
const envVars = validation.value as Record<string, unknown>;

// Security: Never log token values or metadata
// Bot token validation happens in Joi schema above

export const config = {
  montaniumV10: {
    enabled: envVars.MONTANIUM_V10_ENABLED as boolean,
    deliveryPaused: envVars.MONTANIUM_V10_DELIVERY_PAUSED as boolean,
    media: envVars.MONTANIUM_V10_MEDIA_DIR as string,
    publicChannel: envVars.MONTANIUM_PUBLIC_CHANNEL as string,
    freeLessonChatId: envVars.MONTANIUM_FREE_LESSON_CHAT_ID as string,
    freeLessonMessageId: envVars.MONTANIUM_FREE_LESSON_MESSAGE_ID as number,
    courseVideoIds: envVars.MONTANIUM_EG_PYTHON_VIDEO_IDS as string,
    januaryPaymentUrl: envVars.MONTANIUM_V11_PAYMENT_URL as string,
    januaryModuleUrl: envVars.MONTANIUM_V11_MODULE_URL as string,
    januarySchoolUrl: envVars.MONTANIUM_V11_SCHOOL_URL as string,
  },
  env: envVars.NODE_ENV as string,
  bot: {
    token: envVars.BOT_TOKEN as string,
    polling: {
      interval: 300,
      autoStart: true,
      params: {
        timeout: 10,
      },
    },
  },
  database: {
    host: envVars.DB_HOST as string,
    port: envVars.DB_PORT as number,
    database: envVars.DB_NAME as string,
    user: envVars.DB_USER as string,
    password: envVars.DB_PASSWORD as string,
    max: 20,
    idleTimeoutMillis: 30000,
    connectionTimeoutMillis: 2000,
  },
  telegram: {
    mainGroupId: envVars.MAIN_GROUP_ID as string,
    checkIntervalMinutes: envVars.CHECK_INTERVAL_MINUTES as number,
    adminIds: envVars.ADMIN_IDS
      ? (envVars.ADMIN_IDS as string).split(',').map((id: string) => parseInt(id.trim()))
      : [],
    testMode: envVars.TEST_MODE as boolean,
    apiId: envVars.TELEGRAM_API_ID as number | undefined,
    apiHash: envVars.TELEGRAM_API_HASH as string | undefined,
    phoneNumber: envVars.TELEGRAM_PHONE_NUMBER as string | undefined,
    sessionString: envVars.TELEGRAM_SESSION_STRING as string,
    subscriptionUrl: envVars.SUBSCRIPTION_URL as string,
  },
  logging: {
    level: envVars.LOG_LEVEL as string,
    format: envVars.NODE_ENV === 'production' ? 'json' : 'pretty',
  },
  discord: {
    oauthEnabled: envVars.DISCORD_OAUTH_ENABLED as boolean,
    oauthPort: envVars.DISCORD_OAUTH_PORT as number,
    clientId: envVars.DISCORD_CLIENT_ID as string,
    clientSecret: envVars.DISCORD_CLIENT_SECRET as string,
    redirectUri: envVars.DISCORD_REDIRECT_URI as string,
    chatChannelId: envVars.DISCORD_CHAT_CHANNEL_ID as string,
    enabled: envVars.DISCORD_ENABLED as boolean,
    botToken: envVars.DISCORD_BOT_TOKEN as string,
    guildId: envVars.DISCORD_GUILD_ID as string,
    memberRoleId: envVars.DISCORD_MEMBER_ROLE_ID as string,
    inviteUrl: envVars.DISCORD_INVITE_URL as string,
  },
  minecraft: {
    enabled: envVars.MINECRAFT_ENABLED as boolean,
    container: envVars.MINECRAFT_CONTAINER as string,
    whitelistPath: envVars.MINECRAFT_WHITELIST_PATH as string,
    host: envVars.MINECRAFT_HOST as string,
    port: envVars.MINECRAFT_PORT as number,
  },
  materials: {
    file: envVars.MATERIALS_FILE as string,
    replyFile: envVars.MATERIALS_REPLY_FILE as string,
    fileName: envVars.MATERIALS_FILE_NAME as string,
    event: envVars.MATERIALS_EVENT as string,
    startPayload: envVars.MATERIALS_START as string,
    joinUrl: envVars.SUBSCRIPTION_URL as string,
    joinEvent: envVars.JOIN_EVENT as string,
  },
  join: {
    event: envVars.JOIN_EVENT as string,
    textFile: envVars.JOIN_TEXT_FILE as string,
    url: envVars.SUBSCRIPTION_URL as string,
  },
  oldOffer: {
    apiKey: envVars.TRIBUTE_API_KEY as string,
    webhookSecret: (envVars.TRIBUTE_WEBHOOK_SECRET || envVars.TRIBUTE_API_KEY) as string,
    subscribersUrl: envVars.TRIBUTE_SUBSCRIBERS_URL as string,
    montaniumLinks: envVars.MONTANIUM_TRIBUTE_LINKS as string,
    oldUrl: envVars.OLD_OFFER_URL as string,
    loyalUrl: envVars.LOYAL_OFFER_URL as string,
    loyalRecentUrl: envVars.LOYAL_RECENT_OFFER_URL as string,
    publicUrl: envVars.SUBSCRIPTION_URL as string,
    oldDeadline: new Date(envVars.OLD_OFFER_DEADLINE as string | Date),
    foreverDeadline: new Date(envVars.FOREVER_OFFER_DEADLINE as string | Date),
    mainGroupId: envVars.MAIN_GROUP_ID as string,
    reminderDays: envVars.FOREVER_REMINDER_DAYS as number,
  },
  crmBridge: {
    url: envVars.CRM_BRIDGE_URL as string,
    secret: envVars.CRM_BRIDGE_SECRET as string,
    startPrefixes: envVars.CRM_BRIDGE_START_PREFIXES as string,
    callbackPrefixes: envVars.CRM_BRIDGE_CALLBACK_PREFIXES as string,
  },
};

export default config;
