-- Migration 010: Minecraft whitelist links
-- Связь Telegram-аккаунта с лицензионным аккаунтом Minecraft.
-- Ник в вайтлист попадает только после проверки подписки (членство в основной группе).

CREATE TABLE IF NOT EXISTS minecraft_links (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    telegram_id BIGINT NOT NULL UNIQUE,
    minecraft_uuid VARCHAR(36) NOT NULL UNIQUE,
    minecraft_nickname VARCHAR(16) NOT NULL,
    is_whitelisted BOOLEAN NOT NULL DEFAULT TRUE,
    linked_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
    updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
    removed_at TIMESTAMP
);

CREATE INDEX IF NOT EXISTS idx_minecraft_links_telegram_id ON minecraft_links (telegram_id);
CREATE UNIQUE INDEX IF NOT EXISTS idx_minecraft_links_nickname_lower
    ON minecraft_links (LOWER(minecraft_nickname));

COMMENT ON TABLE minecraft_links IS 'Привязка Telegram-аккаунта к Minecraft-аккаунту для вайтлиста';
COMMENT ON COLUMN minecraft_links.minecraft_uuid IS 'UUID лицензионного аккаунта из Mojang API';
COMMENT ON COLUMN minecraft_links.is_whitelisted IS 'FALSE = ник отозван из вайтлиста';
