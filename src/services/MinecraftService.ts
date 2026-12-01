import { execFile } from 'child_process';
import { promises as fs } from 'fs';
import * as path from 'path';
import { promisify } from 'util';
import { config } from '../config';
import { log } from '../utils/logger';
import { MinecraftProfile } from '../types';

const execFileAsync = promisify(execFile);

/** Minecraft usernames: 3-16 chars, letters/digits/underscore */
const NICKNAME_PATTERN = /^[A-Za-z0-9_]{3,16}$/;

interface WhitelistEntry {
  uuid: string;
  name: string;
}

/**
 * Manages the Minecraft server whitelist.
 *
 * The server runs in Docker on the same host. Its own `whitelist add` command
 * cannot resolve profiles on this box, so entries are written straight into
 * whitelist.json and applied with `whitelist reload` — the running server picks
 * them up live and is never restarted.
 */
export class MinecraftService {
  /** Serializes whitelist file access so concurrent requests cannot clobber it */
  private queue: Promise<unknown> = Promise.resolve();

  get enabled(): boolean {
    return config.minecraft.enabled;
  }

  get address(): string {
    const host = config.minecraft.host;
    if (!host) return '';
    return config.minecraft.port === 25565 ? host : `${host}:${config.minecraft.port}`;
  }

  isValidNickname(nickname: string): boolean {
    return NICKNAME_PATTERN.test(nickname);
  }

  /**
   * Look up a nickname in Mojang's profile API.
   *
   * A profile only exists for licensed accounts, so this doubles as the
   * licence check: no profile means the account cannot join an online-mode
   * server anyway.
   *
   * @returns the profile, or null when no such account exists
   */
  async resolveProfile(nickname: string): Promise<MinecraftProfile | null> {
    const endpoints = [
      `https://api.minecraftservices.com/minecraft/profile/lookup/name/${encodeURIComponent(nickname)}`,
      `https://api.mojang.com/users/profiles/minecraft/${encodeURIComponent(nickname)}`,
    ];

    let lastError: unknown = null;

    for (const url of endpoints) {
      try {
        const controller = new AbortController();
        const timeout = setTimeout(() => controller.abort(), 10000);
        const response = await fetch(url, { signal: controller.signal });
        clearTimeout(timeout);

        // 204/404 = no such profile: a definitive answer, no need to try the fallback
        if (response.status === 204 || response.status === 404) {
          return null;
        }

        if (!response.ok) {
          lastError = new Error(`${url} returned ${response.status}`);
          continue;
        }

        const body = (await response.json()) as { id?: string; name?: string };
        if (!body.id || !body.name) {
          return null;
        }

        return { uuid: this.formatUuid(body.id), nickname: body.name };
      } catch (error) {
        lastError = error;
      }
    }

    log.error('Mojang profile lookup failed', {
      nickname,
      error: lastError instanceof Error ? lastError.message : String(lastError),
    });
    throw new Error('Mojang API unavailable');
  }

  /**
   * Add a profile to the whitelist and reload it on the running server.
   *
   * @returns true if added, false if it was already there
   */
  async addToWhitelist(profile: MinecraftProfile): Promise<boolean> {
    return this.withLock(async () => {
      const entries = await this.readWhitelist();

      if (entries.some((entry) => entry.uuid === profile.uuid)) {
        return false;
      }

      entries.push({ uuid: profile.uuid, name: profile.nickname });
      await this.writeWhitelist(entries);
      await this.reloadWhitelist();

      log.info('Added player to Minecraft whitelist', {
        nickname: profile.nickname,
        uuid: profile.uuid,
      });
      return true;
    });
  }

  /**
   * Remove a profile from the whitelist and reload it on the running server.
   *
   * @returns true if removed, false if it was not listed
   */
  async removeFromWhitelist(uuid: string): Promise<boolean> {
    return this.withLock(async () => {
      const entries = await this.readWhitelist();
      const remaining = entries.filter((entry) => entry.uuid !== uuid);

      if (remaining.length === entries.length) {
        return false;
      }

      await this.writeWhitelist(remaining);
      await this.reloadWhitelist();

      log.info('Removed player from Minecraft whitelist', { uuid });
      return true;
    });
  }

  /**
   * Whether the server container is currently up. Used to warn the player that
   * the change will only take effect once the server is running again.
   */
  async isServerRunning(): Promise<boolean> {
    try {
      const { stdout } = await execFileAsync(
        'docker',
        ['inspect', '-f', '{{.State.Running}}', config.minecraft.container],
        { timeout: 10000 }
      );
      return stdout.trim() === 'true';
    } catch (error) {
      log.warn('Failed to check Minecraft container state', {
        error: error instanceof Error ? error.message : String(error),
      });
      return false;
    }
  }

  private async readWhitelist(): Promise<WhitelistEntry[]> {
    try {
      const raw = await fs.readFile(config.minecraft.whitelistPath, 'utf-8');
      const parsed = JSON.parse(raw);
      return Array.isArray(parsed) ? (parsed as WhitelistEntry[]) : [];
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
        return [];
      }
      throw error;
    }
  }

  /**
   * Write atomically (temp file + rename) so a crash mid-write cannot leave the
   * server with a truncated whitelist.
   */
  private async writeWhitelist(entries: WhitelistEntry[]): Promise<void> {
    const target = config.minecraft.whitelistPath;
    const tmp = path.join(path.dirname(target), `.whitelist.json.${process.pid}.tmp`);

    await fs.writeFile(tmp, `${JSON.stringify(entries, null, 2)}\n`, 'utf-8');
    // The container runs as uid/gid 1000 and must stay able to rewrite the file
    await fs.chown(tmp, 1000, 1000).catch(() => undefined);
    await fs.chmod(tmp, 0o664);
    await fs.rename(tmp, target);
  }

  /**
   * Applies whitelist.json on the live server. Never restarts the container.
   */
  private async reloadWhitelist(): Promise<void> {
    await execFileAsync(
      'docker',
      ['exec', config.minecraft.container, 'rcon-cli', 'whitelist', 'reload'],
      { timeout: 15000 }
    );
  }

  private formatUuid(raw: string): string {
    if (raw.includes('-')) return raw;
    return [
      raw.slice(0, 8),
      raw.slice(8, 12),
      raw.slice(12, 16),
      raw.slice(16, 20),
      raw.slice(20),
    ].join('-');
  }

  private withLock<T>(task: () => Promise<T>): Promise<T> {
    const result = this.queue.then(task, task);
    // Keep the chain alive even if this task rejects
    this.queue = result.catch(() => undefined);
    return result;
  }
}
