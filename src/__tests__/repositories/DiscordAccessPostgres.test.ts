import { closeDatabase, pool } from '../../database/connection';
import { DiscordRepository } from '../../repositories/DiscordRepository';
import { UserRepository } from '../../repositories/UserRepository';

const withPostgres =
  process.env.CI === 'true' || process.env.RUN_MONTANIUM_PG === '1' ? describe : describe.skip;
withPostgres('Direct Discord entry with PostgreSQL', () => {
  const users = new UserRepository();
  const links = new DiscordRepository();
  const uid = 900007591;
  const link = {
    telegram_id: uid,
    discord_id: '789123456765432101',
    discord_username: 'discord_test',
    guild_id: '99111',
  };
  afterAll(closeDatabase);
  it('creates a parent record for a new subscriber, preserves profiles and rejects silent transfers', async () => {
    if (process.env.NODE_ENV !== 'test' || !process.env.DB_NAME?.endsWith('_test'))
      throw new Error('Tests require a disposable database');
    expect(await users.findById(uid)).toBeNull();
    expect(await users.findById(uid + 1)).toBeNull();
    try {
      await users.ensureDiscordUser(uid);
      expect((await links.upsert(link)).discord_id).toBe(link.discord_id);
      await users.create({ id: uid, first_name: 'Existing' });
      await users.ensureDiscordUser(uid);
      expect((await users.findById(uid))?.first_name).toBe('Existing');
      await expect(links.upsert({ ...link, discord_id: '789123456765432102' })).rejects.toThrow(
        'Unlink'
      );
      await users.ensureDiscordUser(uid + 1);
      await expect(links.upsert({ ...link, telegram_id: uid + 1 })).rejects.toMatchObject({
        code: '23505',
      });
      expect((await links.findByTelegramId(uid))?.discord_id).toBe(link.discord_id);
      expect(await links.findByTelegramId(uid + 1)).toBeNull();
    } finally {
      await pool.query('DELETE FROM users WHERE id IN ($1,$2)', [uid, uid + 1]);
    }
  });
});
