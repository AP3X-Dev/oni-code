import { promises as fs } from "node:fs";
import { dirname, join } from "node:path";
import properLockfile from "proper-lockfile";

export type AuthRecord =
  | { type: "api_key"; key: string }
  | { type: "oauth"; accessToken: string; refreshToken: string; expiresAt: number };

export type AuthFile = Record<string, AuthRecord>;

export type OAuthRefresher = (record: Extract<AuthRecord, { type: "oauth" }>) => Promise<
  Extract<AuthRecord, { type: "oauth" }>
>;

const IS_WINDOWS = process.platform === "win32";

async function ensureAuthFile(path: string): Promise<void> {
  const dir = dirname(path);
  // 0o700 on POSIX; ignored on Windows (uses NTFS ACLs).
  await fs.mkdir(dir, { recursive: true, mode: IS_WINDOWS ? undefined : 0o700 });
  try {
    await fs.access(path);
  } catch {
    await fs.writeFile(path, "{}\n", { encoding: "utf8", mode: IS_WINDOWS ? undefined : 0o600 });
  }
}

async function readAllUnlocked(path: string): Promise<AuthFile> {
  try {
    const raw = await fs.readFile(path, "utf8");
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
    return parsed as AuthFile;
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return {};
    return {};
  }
}

async function writeAllUnlocked(path: string, data: AuthFile): Promise<void> {
  const serialized = JSON.stringify(data, null, 2) + "\n";
  await fs.writeFile(path, serialized, "utf8");
  if (!IS_WINDOWS) {
    try {
      await fs.chmod(path, 0o600);
    } catch {
      /* best effort */
    }
  }
}

export class AuthStorage {
  constructor(private readonly path: string) {}

  async read(): Promise<AuthFile> {
    return readAllUnlocked(this.path);
  }

  async get(provider: string): Promise<AuthRecord | undefined> {
    const all = await this.read();
    return all[provider];
  }

  /**
   * Atomically set a single provider's record, preserving all other entries.
   * Uses proper-lockfile so concurrent writers serialize.
   */
  async set(provider: string, record: AuthRecord): Promise<void> {
    await ensureAuthFile(this.path);
    const release = await properLockfile.lock(this.path, { retries: { retries: 5, minTimeout: 20 } });
    try {
      const all = await readAllUnlocked(this.path);
      all[provider] = record;
      await writeAllUnlocked(this.path, all);
    } finally {
      await release();
    }
  }

  async delete(provider: string): Promise<void> {
    await ensureAuthFile(this.path);
    const release = await properLockfile.lock(this.path, { retries: { retries: 5, minTimeout: 20 } });
    try {
      const all = await readAllUnlocked(this.path);
      delete all[provider];
      await writeAllUnlocked(this.path, all);
    } finally {
      await release();
    }
  }

  /**
   * Return a live access token for `provider`, refreshing via `refresher` if
   * the stored OAuth record has expired. Uses distributed-refresh semantics:
   * after acquiring the write lock, reload the file — another process may
   * have refreshed while we were queued.
   */
  async getValidAccessToken(
    provider: string,
    refresher: OAuthRefresher,
    now: number = Date.now(),
  ): Promise<string | undefined> {
    const record = await this.get(provider);
    if (!record) return undefined;
    if (record.type === "api_key") return record.key;
    if (record.expiresAt > now + 60_000) return record.accessToken;

    // Expired or expiring within 60s — refresh under lock.
    await ensureAuthFile(this.path);
    const release = await properLockfile.lock(this.path, { retries: { retries: 5, minTimeout: 20 } });
    try {
      const reloaded = (await readAllUnlocked(this.path))[provider];
      if (reloaded && reloaded.type === "oauth" && reloaded.expiresAt > now + 60_000) {
        // Another process already refreshed.
        return reloaded.accessToken;
      }
      const fresh = await refresher(record);
      const current = await readAllUnlocked(this.path);
      current[provider] = fresh;
      await writeAllUnlocked(this.path, current);
      return fresh.accessToken;
    } finally {
      await release();
    }
  }
}

export function defaultAuthPath(configRoot: string): string {
  return join(configRoot, "auth.json");
}
