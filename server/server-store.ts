import { randomUUID } from "node:crypto";
import path from "node:path";
import { DatabaseSync, type StatementSync } from "node:sqlite";

import { backUpBeforeUpgrade, IntactDatabaseError } from "../backend/sqlite-backup.js";

const SCHEMA_VERSION = 3;

const SCHEMA = `
  CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL) STRICT;
  CREATE TABLE IF NOT EXISTS devices (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    created_at TEXT NOT NULL,
    last_seen_at TEXT,
    refresh_hash TEXT NOT NULL UNIQUE,
    refresh_expires_at INTEGER NOT NULL,
    previous_refresh_hash TEXT,
    rotated_at INTEGER,
    local INTEGER NOT NULL DEFAULT 0,
    transport TEXT NOT NULL DEFAULT 'bearer'
  ) STRICT;
  CREATE INDEX IF NOT EXISTS devices_previous_refresh_hash
    ON devices (previous_refresh_hash) WHERE previous_refresh_hash IS NOT NULL;
  CREATE TABLE IF NOT EXISTS pairing_codes (
    hash TEXT PRIMARY KEY,
    expires_at INTEGER NOT NULL,
    local INTEGER NOT NULL DEFAULT 0
  ) STRICT;
`;

// Version 2 marks the desktop app that started this server as a local device.
// Version 3 binds each device's tokens to its transport (bearer vs web cookie)
// and indexes previous_refresh_hash for rotation retries.
// Beta releases share this database with stable ones, so once a beta ships a
// migration it is never edited: a fix is a new migration with a new version.
const MIGRATIONS: Record<number, string> = {
  2: `
    ALTER TABLE devices ADD COLUMN local INTEGER NOT NULL DEFAULT 0;
    ALTER TABLE pairing_codes ADD COLUMN local INTEGER NOT NULL DEFAULT 0;
  `,
  3: `
    ALTER TABLE devices ADD COLUMN transport TEXT NOT NULL DEFAULT 'bearer';
    CREATE INDEX IF NOT EXISTS devices_previous_refresh_hash
      ON devices (previous_refresh_hash) WHERE previous_refresh_hash IS NOT NULL;
  `,
};

/**
 * Server-only state that the shared backend does not own: the server identity,
 * paired devices, and pending pairing codes. Conversations stay in the
 * backend's own store, laid out exactly like the desktop's.
 */
export class ServerStore {
  readonly database: DatabaseSync;
  readonly serverId: string;
  private readonly statements = new Map<string, StatementSync>();

  constructor(dataDirectory: string) {
    const filePath = path.join(dataDirectory, "server.sqlite");
    this.database = new DatabaseSync(filePath);
    try {
      this.database.exec(`
        PRAGMA journal_mode = WAL;
        PRAGMA synchronous = FULL;
        PRAGMA busy_timeout = 5000;
      `);
      this.database.exec("CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL) STRICT");
      const stored = this.getMeta("schemaVersion");
      const version = stored === undefined ? SCHEMA_VERSION : Number(stored);
      if (version > SCHEMA_VERSION) {
        throw new IntactDatabaseError(
          "too_new",
          filePath,
          `This data directory was written by a newer Wisp server. Install it again, or replace server.sqlite with a server.sqlite.v<N>.backup beside it, N at most ${SCHEMA_VERSION}.`,
        );
      }
      if (stored !== undefined && version < SCHEMA_VERSION) backUpBeforeUpgrade(this.database, filePath, version);
      this.transaction(() => {
        if (stored === undefined) this.database.exec(SCHEMA);
        for (let next = version + 1; next <= SCHEMA_VERSION; next++) this.database.exec(MIGRATIONS[next] ?? "");
        this.setMeta("schemaVersion", String(SCHEMA_VERSION));
      });
      let serverId = this.getMeta("serverId");
      if (!serverId) {
        serverId = randomUUID();
        this.setMeta("serverId", serverId);
      }
      this.serverId = serverId;
    } catch (error) {
      this.database.close();
      throw error;
    }
  }

  /** `sql` prepared once and reused: device checks run on many requests. */
  statement(sql: string): StatementSync {
    let statement = this.statements.get(sql);
    if (!statement) {
      statement = this.database.prepare(sql);
      this.statements.set(sql, statement);
    }
    return statement;
  }

  getMeta(key: string): string | undefined {
    const row = this.statement("SELECT value FROM meta WHERE key = ?").get(key) as { value: string } | undefined;
    return row?.value;
  }

  setMeta(key: string, value: string): void {
    this.statement(
      "INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value",
    ).run(key, value);
  }

  transaction<T>(operation: () => T): T {
    this.database.exec("BEGIN IMMEDIATE");
    try {
      const result = operation();
      this.database.exec("COMMIT");
      return result;
    } catch (error) {
      this.database.exec("ROLLBACK");
      throw error;
    }
  }

  close(): void {
    this.database.close();
  }
}
