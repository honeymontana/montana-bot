import { query } from '../database/connection';
import { MinecraftLink } from '../types';

export class MinecraftRepository {
  /**
   * Find Minecraft link by Telegram ID
   */
  async findByTelegramId(telegramId: number): Promise<MinecraftLink | null> {
    const result = await query('SELECT * FROM minecraft_links WHERE telegram_id = $1', [
      telegramId,
    ]);
    return result.rows[0] || null;
  }

  /**
   * Find Minecraft link by nickname (case-insensitive)
   */
  async findByNickname(nickname: string): Promise<MinecraftLink | null> {
    const result = await query(
      'SELECT * FROM minecraft_links WHERE LOWER(minecraft_nickname) = LOWER($1)',
      [nickname]
    );
    return result.rows[0] || null;
  }

  /**
   * Find Minecraft link by Mojang UUID
   */
  async findByUuid(uuid: string): Promise<MinecraftLink | null> {
    const result = await query('SELECT * FROM minecraft_links WHERE minecraft_uuid = $1', [uuid]);
    return result.rows[0] || null;
  }

  /**
   * Create or update a link. One Telegram account owns exactly one Minecraft account.
   */
  async upsert(telegramId: number, uuid: string, nickname: string): Promise<MinecraftLink> {
    const result = await query(
      `INSERT INTO minecraft_links (telegram_id, minecraft_uuid, minecraft_nickname, is_whitelisted)
       VALUES ($1, $2, $3, TRUE)
       ON CONFLICT (telegram_id) DO UPDATE
         SET minecraft_uuid = EXCLUDED.minecraft_uuid,
             minecraft_nickname = EXCLUDED.minecraft_nickname,
             is_whitelisted = TRUE,
             removed_at = NULL,
             updated_at = CURRENT_TIMESTAMP
       RETURNING *`,
      [telegramId, uuid, nickname]
    );
    return result.rows[0];
  }

  /**
   * Mark a link as revoked (nickname removed from the whitelist)
   */
  async markRevoked(telegramId: number): Promise<void> {
    await query(
      `UPDATE minecraft_links
         SET is_whitelisted = FALSE, removed_at = CURRENT_TIMESTAMP, updated_at = CURRENT_TIMESTAMP
       WHERE telegram_id = $1`,
      [telegramId]
    );
  }

  /**
   * All currently whitelisted links
   */
  async findAllWhitelisted(): Promise<MinecraftLink[]> {
    const result = await query(
      'SELECT * FROM minecraft_links WHERE is_whitelisted = TRUE ORDER BY linked_at'
    );
    return result.rows;
  }
}
