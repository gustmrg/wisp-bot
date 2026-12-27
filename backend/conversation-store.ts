import path from "node:path";
import { DatabaseSync, type StatementSync } from "node:sqlite";

import type { Message } from "../shared/conversations.js";
import type { Job, JobRun } from "../shared/jobs.js";
import type { QueuedMessage } from "../shared/message-queue.js";
import type { ScheduledMessage } from "../shared/scheduled-messages.js";
import {
  WEBHOOK_SOURCE_ID,
  type Trigger,
  type TriggerEventRecord,
  type TriggerEventStatus,
  type TriggerRun,
} from "../shared/triggers.js";
import { backUpBeforeUpgrade, IntactDatabaseError } from "./sqlite-backup.js";
import { renamedSessionFile } from "./storage-layout.js";
import type { ConversationRecord, ParticipantSession, WispRecord, WorkspaceRecords } from "./workspace-actions.js";

// The layout this build writes, and the oldest layout reader that can still
// read and write a database it produced. Additive changes (new tables, indexes,
// or triggers that older writers keep consistent) raise only STORE_VERSION, so
// a downgrade keeps working. Record contents are validated by the repository.
// Prefer additive changes: after one that raises MIN_READER_VERSION, going back
// to an older release means restoring the backup made before the upgrade.
// Beta releases share this database with stable ones, so once a beta ships an
// upgrade it is never edited: a fix is a new upgrade with a new version, and
// no upgrade is ever removed, so a database from any earlier version opens.
// Version 4 stored Wisps apart from conversations, and version 5 stores records
// as columns instead of JSON; earlier readers understand neither. Version 6
// drops the Wisp picture column, which version 5 writers still name. Version 7
// adds unread counts; older writers keep `unread` right, and reads trust it.
// Version 8 adds pinned conversations; older writers leave the column alone.
// Version 9 adds each Wisp's thinking level; older writers leave it alone too,
// so reads ignore it when the Wisp has no model of its own.
// Version 10 adds jobs and their runs; older writers leave them alone, and
// deleting a conversation removes them through foreign keys.
// Version 11 adds each Wisp's fallback choice; older writers leave it alone,
// and a Wisp they create has none, so it follows its model.
// Version 12 follows the Wisp folders' runtime-neutral names in each job run's
// session file. Older readers look for the old folder names and would find
// none, so it raises MIN_READER_VERSION: an older build refuses this database.
// Version 13 names each reply's author in the reply itself, so a reply keeps a
// name after its Wisp is deleted. Older readers ignore the field.
// Version 14 adds whether a Wisp runs without memory; older writers leave it
// alone, and a Wisp they create has memory.
// Version 15 adds whether a job's runs read memory; older writers leave it
// alone, and a job they create runs without memory.
// Versions 16 to 18 add tables of their own: who answers in a circle, a
// conversation's project directory, and triggers with their events and runs.
// Version 19 adds a partial index for queued outgoing messages and guards the
// FTS5 update trigger so metadata-only message updates skip reindexing.
// Version 20 adds the voice each Wisp's calls speak with; older writers leave
// it alone, and a Wisp they create speaks with the environment's voice.
// Version 21 adds whether a Wisp dreams, and a table of where each Wisp's last
// dream stopped reading; older writers leave both alone, and a Wisp they
// create dreams.
// Version 22 adds indexes for what the schedulers read most: due scheduled
// messages, jobs and triggers, and a trigger's events in order. Older writers
// keep indexes up to date without knowing them.
/** Version 23 adds attended tasks without changing older readers' records. */
// Version 24 adds webhook triggers: rows in `triggers` whose plugin ID older
// builds do not know, so they skip them, and a table of secret hashes. The rows
// have no `next_poll_at`, so no build polls them.
// Version 25 adds `conversation_projects` for multiple authorized external
// project directories alongside the managed workspace, while keeping legacy
// multi-Wisp and circle tables intact so `MIN_READER_VERSION` stays at 12.
const STORE_VERSION = 25;
const MIN_READER_VERSION = 12;
/** The first layout whose job runs name their session files under the runtime-neutral folders. */
const WISP_FOLDERS_VERSION = 12;
/** The first layout whose replies carry their author's name. */
const AUTHOR_NAMES_VERSION = 13;
/** The first layout that stores records as columns rather than JSON. */
const COLUMN_RECORDS_VERSION = 5;

/** Error code of a webhook run that a restart or shutdown cut short. */
const WEBHOOK_INTERRUPTED = "interrupted";

export const MESSAGE_PAGE_SIZE = 50;
/** Messages on each side of the target in an "around" page. */
export const MESSAGE_PAGE_RADIUS = 25;

/**
 * The searchable text of a message body, derived in SQL so the index stays
 * consistent whichever build writes the row. Must match `messageSearchFragments`
 * in `shared/message-search.ts`; a test checks every message type.
 */
function searchTextOf(body: string): string {
  return `COALESCE(CASE json_extract(${body}, '$.type')
    WHEN 'incoming' THEN json_extract(${body}, '$.text')
    WHEN 'outgoing' THEN json_extract(${body}, '$.text')
    WHEN 'card' THEN (
      SELECT group_concat(json_extract(value, '$.label') || ' — ' || json_extract(value, '$.text'), ' ')
      FROM json_each(${body}, '$.items'))
    WHEN 'prompt' THEN concat_ws(' ',
      json_extract(${body}, '$.question'),
      (SELECT group_concat(json_extract(value, '$.key') || ' ' || json_extract(value, '$.label'), ' ')
        FROM json_each(${body}, '$.options')),
      json_extract(${body}, '$.answer'))
  END, '')`;
}

const MESSAGE_SEARCH_UPDATE_TRIGGER = `
  CREATE TRIGGER IF NOT EXISTS message_search_update AFTER UPDATE OF body ON messages
  WHEN (${searchTextOf("old.body")}) IS NOT (${searchTextOf("new.body")})
  BEGIN
    DELETE FROM message_search WHERE rowid = old.seq;
    INSERT INTO message_search (rowid, text) VALUES (new.seq, ${searchTextOf("new.body")});
  END;
`;

// Trigram tokens give substring matching, case- and accent-insensitively, for
// queries of 3 or more characters. The table is contentless (the text already
// lives in the message rows) and keyed by the message row's seq.
const SEARCH_SCHEMA = `
  CREATE VIRTUAL TABLE IF NOT EXISTS message_search USING fts5(
    text, content = '', contentless_delete = 1, tokenize = 'trigram remove_diacritics 1'
  );
  CREATE TRIGGER IF NOT EXISTS message_search_insert AFTER INSERT ON messages BEGIN
    INSERT INTO message_search (rowid, text) VALUES (new.seq, ${searchTextOf("new.body")});
  END;
  ${MESSAGE_SEARCH_UPDATE_TRIGGER}
  CREATE TRIGGER IF NOT EXISTS message_search_delete AFTER DELETE ON messages BEGIN
    DELETE FROM message_search WHERE rowid = old.seq;
  END;
`;

// Messages carry their fields in the JSON body, since their shape depends on
// their type. The fields queries may need are derived from it, so they can
// never disagree with the body.
const MESSAGE_COLUMNS = [
  "type TEXT GENERATED ALWAYS AS (json_extract(body, '$.type')) VIRTUAL",
  "created_at TEXT GENERATED ALWAYS AS (json_extract(body, '$.createdAt')) VIRTUAL",
  "author_id TEXT GENERATED ALWAYS AS (json_extract(body, '$.authorId')) VIRTUAL",
];

const MESSAGES_QUEUED_OUTGOING_INDEX = `
  CREATE INDEX IF NOT EXISTS messages_queued_outgoing
    ON messages (seq)
    WHERE type = 'outgoing' AND json_extract(body, '$.status') = 'queued';
`;

/**
 * What the schedulers read most: due scheduled messages, jobs and triggers,
 * soonest first, and a trigger's events newest first. Partial indexes match
 * the schedulers' own conditions, so paused records cost nothing.
 */
const SCHEDULER_INDEXES = `
  CREATE INDEX IF NOT EXISTS scheduled_messages_by_next_run ON scheduled_messages (next_run_at, seq);
  CREATE INDEX IF NOT EXISTS scheduled_messages_by_conversation_next_run
    ON scheduled_messages (conversation_id, next_run_at, seq);
  CREATE INDEX IF NOT EXISTS jobs_due ON jobs (next_run_at, seq)
    WHERE paused IS NULL AND next_run_at IS NOT NULL;
  CREATE INDEX IF NOT EXISTS triggers_due ON triggers (next_poll_at, seq)
    WHERE paused IS NULL AND next_poll_at IS NOT NULL;
  CREATE INDEX IF NOT EXISTS trigger_events_by_trigger ON trigger_events (trigger_id, seq);
  CREATE INDEX IF NOT EXISTS trigger_events_running ON trigger_events (seq) WHERE status = 'running';
`;

/** A trigger with the number of events it has waiting, as `triggerOf` reads it. */
const TRIGGER_SELECT = `SELECT t.*,
    (SELECT COUNT(*) FROM trigger_events e WHERE e.trigger_id = t.id AND e.status = 'pending') AS pending_event_count,
    (SELECT s.created_at FROM webhook_secrets s WHERE s.trigger_id = t.id) AS webhook_secret_at
  FROM triggers t`;

const MESSAGES_SCHEMA = `
  CREATE TABLE IF NOT EXISTS messages (
    seq INTEGER PRIMARY KEY,
    conversation_id TEXT NOT NULL REFERENCES conversations (id) ON DELETE CASCADE,
    id TEXT NOT NULL,
    body TEXT NOT NULL,
    ${MESSAGE_COLUMNS.join(",\n    ")},
    UNIQUE (conversation_id, id)
  ) STRICT;
  CREATE INDEX IF NOT EXISTS messages_by_conversation ON messages (conversation_id, seq);
`;

// Wisps and conversations, with what relates them as foreign keys: a Wisp's
// own conversation shares its ID and goes with it, and a deleted Wisp leaves
// every circle and session. A Wisp's appearance columns have no CHECK: their
// values are display choices that grow often, and SQLite cannot change a CHECK
// without rebuilding the table. The repository validates them on read.
const RECORD_SCHEMA = `
  CREATE TABLE IF NOT EXISTS wisps (
    seq INTEGER PRIMARY KEY,
    id TEXT NOT NULL UNIQUE,
    name TEXT NOT NULL,
    role TEXT NOT NULL,
    soul TEXT NOT NULL,
    body TEXT NOT NULL,
    trail TEXT NOT NULL,
    tone TEXT NOT NULL,
    eyes TEXT NOT NULL,
    eye_ink TEXT NOT NULL,
    finish TEXT NOT NULL,
    mark TEXT NOT NULL,
    color TEXT,
    storage_id TEXT NOT NULL,
    model_provider_id TEXT,
    model_id TEXT,
    model_max_output_tokens INTEGER,
    model_thinking_level TEXT,
    fallback_mode TEXT,
    fallback_provider_id TEXT,
    fallback_model_id TEXT,
    memory_off INTEGER NOT NULL DEFAULT 0 CHECK (memory_off IN (0, 1)),
    call_voice TEXT,
    dreaming_off INTEGER NOT NULL DEFAULT 0 CHECK (dreaming_off IN (0, 1)),
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    CHECK ((model_provider_id IS NULL) = (model_id IS NULL)),
    CHECK (model_max_output_tokens IS NULL OR model_id IS NOT NULL)
  ) STRICT;
  CREATE TABLE IF NOT EXISTS conversations (
    seq INTEGER PRIMARY KEY,
    id TEXT NOT NULL UNIQUE,
    kind TEXT NOT NULL CHECK (kind IN ('wisp', 'circle')),
    wisp_id TEXT UNIQUE REFERENCES wisps (id) ON DELETE CASCADE,
    name TEXT,
    label TEXT,
    description TEXT,
    notify_on_updates_enabled INTEGER NOT NULL CHECK (notify_on_updates_enabled IN (0, 1)),
    preview TEXT NOT NULL,
    unread INTEGER CHECK (unread IN (0, 1)),
    unread_count INTEGER CHECK (unread_count >= 0),
    pinned INTEGER NOT NULL DEFAULT 0 CHECK (pinned IN (0, 1)),
    last_activity_at TEXT,
    storage_id TEXT NOT NULL,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    CHECK (CASE kind
      WHEN 'wisp' THEN wisp_id = id AND name IS NULL AND label IS NULL AND description IS NULL
      ELSE wisp_id IS NULL AND name IS NOT NULL AND label IS NOT NULL AND description IS NOT NULL
    END)
  ) STRICT;
  CREATE TABLE IF NOT EXISTS circle_members (
    conversation_id TEXT NOT NULL REFERENCES conversations (id) ON DELETE CASCADE,
    wisp_id TEXT NOT NULL REFERENCES wisps (id) ON DELETE CASCADE,
    position INTEGER NOT NULL,
    PRIMARY KEY (conversation_id, wisp_id),
    UNIQUE (conversation_id, position)
  ) STRICT;
  CREATE INDEX IF NOT EXISTS circle_members_by_wisp ON circle_members (wisp_id);
  CREATE TABLE IF NOT EXISTS circle_responders (
    conversation_id TEXT PRIMARY KEY REFERENCES conversations (id) ON DELETE CASCADE,
    responder TEXT NOT NULL
  ) STRICT;
  CREATE TABLE IF NOT EXISTS conversation_project_directories (
    conversation_id TEXT PRIMARY KEY REFERENCES conversations (id) ON DELETE CASCADE,
    project_directory TEXT NOT NULL
  ) STRICT;
  CREATE TABLE IF NOT EXISTS participant_sessions (
    conversation_id TEXT NOT NULL REFERENCES conversations (id) ON DELETE CASCADE,
    wisp_id TEXT NOT NULL REFERENCES wisps (id) ON DELETE CASCADE,
    session_id TEXT NOT NULL,
    pi_session_id TEXT,
    pi_session_file TEXT,
    PRIMARY KEY (conversation_id, wisp_id)
  ) STRICT;
  CREATE INDEX IF NOT EXISTS participant_sessions_by_wisp ON participant_sessions (wisp_id);
`;

// Messages a Wisp is sent later, and messages waiting for their Wisp in the
// order they were queued. Deleting a conversation removes both. A schedule
// stays JSON: new kinds of schedule join it without changing the table.
const PENDING_MESSAGES_SCHEMA = `
  CREATE TABLE IF NOT EXISTS scheduled_messages (
    seq INTEGER PRIMARY KEY,
    id TEXT NOT NULL UNIQUE,
    conversation_id TEXT NOT NULL REFERENCES conversations (id) ON DELETE CASCADE,
    text TEXT NOT NULL,
    schedule TEXT NOT NULL CHECK (json_valid(schedule)),
    time_zone TEXT NOT NULL,
    next_run_at TEXT NOT NULL,
    sent_count INTEGER NOT NULL,
    last_sent_at TEXT,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  ) STRICT;
  CREATE INDEX IF NOT EXISTS scheduled_messages_by_conversation ON scheduled_messages (conversation_id);
  CREATE TABLE IF NOT EXISTS queued_messages (
    seq INTEGER PRIMARY KEY,
    id TEXT NOT NULL UNIQUE,
    conversation_id TEXT NOT NULL REFERENCES conversations (id) ON DELETE CASCADE,
    text TEXT NOT NULL,
    created_at TEXT NOT NULL,
    scheduled_message_id TEXT,
    scheduled_at TEXT,
    scheduled_time_zone TEXT,
    CHECK ((scheduled_message_id IS NULL) = (scheduled_at IS NULL)
      AND (scheduled_message_id IS NULL) = (scheduled_time_zone IS NULL))
  ) STRICT;
  CREATE INDEX IF NOT EXISTS queued_messages_by_conversation ON queued_messages (conversation_id, seq);
`;

// Jobs a Wisp runs on a schedule, and a record of each run. Like
// scheduled messages, a job belongs to its Wisp's conversation and goes with
// it. Schedules, lists and small nested records stay JSON.
const JOBS_SCHEMA = `
  CREATE TABLE IF NOT EXISTS jobs (
    seq INTEGER PRIMARY KEY,
    id TEXT NOT NULL UNIQUE,
    conversation_id TEXT NOT NULL REFERENCES conversations (id) ON DELETE CASCADE,
    title TEXT NOT NULL,
    instructions TEXT NOT NULL,
    skills TEXT NOT NULL CHECK (json_valid(skills)),
    tools TEXT NOT NULL CHECK (json_valid(tools)),
    use_memory INTEGER NOT NULL DEFAULT 0 CHECK (use_memory IN (0, 1)),
    schedule TEXT NOT NULL CHECK (json_valid(schedule)),
    time_zone TEXT NOT NULL,
    next_run_at TEXT,
    retry TEXT CHECK (retry IS NULL OR json_valid(retry)),
    paused TEXT CHECK (paused IS NULL OR json_valid(paused)),
    state TEXT NOT NULL,
    run_count INTEGER NOT NULL,
    consecutive_failures INTEGER NOT NULL,
    last_run TEXT CHECK (last_run IS NULL OR json_valid(last_run)),
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  ) STRICT;
  CREATE INDEX IF NOT EXISTS jobs_by_conversation ON jobs (conversation_id);
  CREATE TABLE IF NOT EXISTS background_tasks (
    seq INTEGER PRIMARY KEY,
    id TEXT NOT NULL UNIQUE,
    conversation_id TEXT NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
    record TEXT NOT NULL
  ) STRICT;
  CREATE INDEX IF NOT EXISTS tasks_by_chat ON background_tasks(conversation_id,seq);
  CREATE TABLE IF NOT EXISTS job_runs (
    seq INTEGER PRIMARY KEY,
    id TEXT NOT NULL UNIQUE,
    job_id TEXT NOT NULL REFERENCES jobs (id) ON DELETE CASCADE,
    conversation_id TEXT NOT NULL,
    trigger TEXT NOT NULL,
    scheduled_at TEXT NOT NULL,
    started_at TEXT NOT NULL,
    ended_at TEXT,
    status TEXT,
    error_code TEXT,
    delivery_error_code TEXT,
    skip_reason TEXT,
    usage TEXT CHECK (usage IS NULL OR json_valid(usage)),
    message_id TEXT,
    session_file TEXT
  ) STRICT;
  CREATE INDEX IF NOT EXISTS job_runs_by_job ON job_runs (job_id, seq);
`;

// Plugin polling triggers, their deduplicated event queue, and a record of each
// event run. Additive tables: older readers keep working while ignoring them.
const TRIGGERS_SCHEMA = `
  CREATE TABLE IF NOT EXISTS triggers (
    seq INTEGER PRIMARY KEY,
    id TEXT NOT NULL UNIQUE,
    conversation_id TEXT NOT NULL REFERENCES conversations (id) ON DELETE CASCADE,
    title TEXT NOT NULL,
    plugin_id TEXT NOT NULL,
    trigger_id TEXT NOT NULL,
    config TEXT NOT NULL CHECK (json_valid(config)),
    config_summary TEXT NOT NULL,
    interval_ms INTEGER NOT NULL CHECK (interval_ms >= 60000),
    instructions TEXT NOT NULL,
    skills TEXT NOT NULL CHECK (json_valid(skills)),
    tools TEXT NOT NULL CHECK (json_valid(tools)),
    use_memory INTEGER NOT NULL DEFAULT 0 CHECK (use_memory IN (0, 1)),
    bootstrapped INTEGER NOT NULL DEFAULT 0 CHECK (bootstrapped IN (0, 1)),
    cursor TEXT,
    state TEXT NOT NULL,
    next_poll_at TEXT,
    last_poll_at TEXT,
    last_poll_error TEXT,
    consecutive_poll_failures INTEGER NOT NULL DEFAULT 0,
    consecutive_run_failures INTEGER NOT NULL DEFAULT 0,
    paused TEXT CHECK (paused IS NULL OR json_valid(paused)),
    run_count INTEGER NOT NULL DEFAULT 0,
    last_run TEXT CHECK (last_run IS NULL OR json_valid(last_run)),
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  ) STRICT;
  CREATE INDEX IF NOT EXISTS triggers_by_conversation ON triggers (conversation_id);
  CREATE TABLE IF NOT EXISTS trigger_events (
    seq INTEGER PRIMARY KEY,
    id TEXT NOT NULL UNIQUE,
    trigger_id TEXT NOT NULL REFERENCES triggers (id) ON DELETE CASCADE,
    dedupe_key TEXT NOT NULL,
    title TEXT NOT NULL,
    occurred_at TEXT,
    payload TEXT NOT NULL CHECK (json_valid(payload)),
    status TEXT NOT NULL CHECK (status IN ('pending', 'running', 'done', 'failed', 'dropped')),
    created_at TEXT NOT NULL,
    UNIQUE (trigger_id, dedupe_key)
  ) STRICT;
  CREATE INDEX IF NOT EXISTS trigger_events_by_trigger_status ON trigger_events (trigger_id, status, seq);
  CREATE TABLE IF NOT EXISTS trigger_runs (
    seq INTEGER PRIMARY KEY,
    id TEXT NOT NULL UNIQUE,
    trigger_id TEXT NOT NULL REFERENCES triggers (id) ON DELETE CASCADE,
    event_id TEXT REFERENCES trigger_events (id) ON DELETE SET NULL,
    conversation_id TEXT NOT NULL,
    event_title TEXT NOT NULL,
    started_at TEXT NOT NULL,
    ended_at TEXT,
    status TEXT,
    error_code TEXT,
    delivery_error_code TEXT,
    skip_reason TEXT,
    usage TEXT CHECK (usage IS NULL OR json_valid(usage)),
    message_id TEXT,
    session_file TEXT
  ) STRICT;
  CREATE INDEX IF NOT EXISTS trigger_runs_by_trigger ON trigger_runs (trigger_id, seq);
  CREATE TABLE IF NOT EXISTS webhook_secrets (
    trigger_id TEXT PRIMARY KEY REFERENCES triggers (id) ON DELETE CASCADE,
    secret_hash TEXT NOT NULL,
    created_at TEXT NOT NULL
  ) STRICT;
`;

// Where each Wisp's last dream stopped reading its own conversation: the
// position of the last message it read. Goes with the Wisp.
const DREAMS_SCHEMA = `
  CREATE TABLE IF NOT EXISTS wisp_dreams (
    wisp_id TEXT PRIMARY KEY REFERENCES wisps (id) ON DELETE CASCADE,
    last_seq INTEGER NOT NULL,
    dreamed_at TEXT NOT NULL
  ) STRICT;
`;

// Authorized external project directories for the single Wisp alongside its
// managed workspace. Additive table: older readers ignore it.
const CONVERSATION_PROJECTS_SCHEMA = `
  CREATE TABLE IF NOT EXISTS conversation_projects (
    seq INTEGER PRIMARY KEY,
    id TEXT NOT NULL UNIQUE,
    conversation_id TEXT NOT NULL REFERENCES conversations (id) ON DELETE CASCADE,
    name TEXT NOT NULL,
    directory TEXT NOT NULL,
    created_at TEXT NOT NULL,
    UNIQUE (conversation_id, directory)
  ) STRICT;
  CREATE INDEX IF NOT EXISTS conversation_projects_by_conversation ON conversation_projects (conversation_id, seq);
`;

// Builds of layout 5 made before Wisp appearances stored a single shape. Each
// Wisp keeps the closest body and the flat look it had, with no trail; this
// matches `appearanceFromLegacyShape`.
const UPGRADE_SHAPE_TO_APPEARANCE = `
  ALTER TABLE wisps ADD COLUMN body TEXT NOT NULL DEFAULT 'round';
  ALTER TABLE wisps ADD COLUMN trail TEXT NOT NULL DEFAULT 'none';
  ALTER TABLE wisps ADD COLUMN tone TEXT NOT NULL DEFAULT 'vivid';
  ALTER TABLE wisps ADD COLUMN eyes TEXT NOT NULL DEFAULT 'oval';
  ALTER TABLE wisps ADD COLUMN eye_ink TEXT NOT NULL DEFAULT 'auto';
  ALTER TABLE wisps ADD COLUMN finish TEXT NOT NULL DEFAULT 'solid';
  ALTER TABLE wisps ADD COLUMN mark TEXT NOT NULL DEFAULT 'none';
  UPDATE wisps SET body = CASE shape
    WHEN 'pill' THEN 'pebble' WHEN 'pebble' THEN 'pebble' WHEN 'cloud' THEN 'pebble'
    WHEN 'square' THEN 'block'
    WHEN 'triangle' THEN 'crystal' WHEN 'diamond' THEN 'crystal' WHEN 'hexagon' THEN 'crystal'
    WHEN 'drop' THEN 'drop'
    ELSE 'round' END;
  ALTER TABLE wisps DROP COLUMN shape;
`;

// Version 5 stored an uploaded picture for each Wisp. Wisps are only drawn now,
// so the pictures go.
const DROP_WISP_PICTURES = "ALTER TABLE wisps DROP COLUMN avatar_image;";

// Builds before version 7 stored only whether a conversation was unread; reads
// count one unread message for those.
const ADD_UNREAD_COUNTS = "ALTER TABLE conversations ADD COLUMN unread_count INTEGER CHECK (unread_count >= 0);";

// Builds before version 8 could not pin conversations.
const ADD_PINNED_CONVERSATIONS =
  "ALTER TABLE conversations ADD COLUMN pinned INTEGER NOT NULL DEFAULT 0 CHECK (pinned IN (0, 1));";

// Builds before version 9 could not choose a Wisp's thinking level; its Wisps think "off".
const ADD_WISP_THINKING_LEVELS = "ALTER TABLE wisps ADD COLUMN model_thinking_level TEXT;";

// Builds before version 11 could not choose a Wisp's fallback; its Wisps follow their model.
const ADD_WISP_FALLBACKS = `
  ALTER TABLE wisps ADD COLUMN fallback_mode TEXT;
  ALTER TABLE wisps ADD COLUMN fallback_provider_id TEXT;
  ALTER TABLE wisps ADD COLUMN fallback_model_id TEXT;
`;

// Builds before version 14 could not turn a Wisp's memory off; its Wisps have memory.
const ADD_WISP_MEMORY_OFF =
  "ALTER TABLE wisps ADD COLUMN memory_off INTEGER NOT NULL DEFAULT 0 CHECK (memory_off IN (0, 1));";

// Builds before version 20 had one call voice for every Wisp; their Wisps keep it.
const ADD_WISP_CALL_VOICE = "ALTER TABLE wisps ADD COLUMN call_voice TEXT;";
// Builds before version 21 could not turn a Wisp's dreaming off; its Wisps dream.
const ADD_WISP_DREAMING_OFF =
  "ALTER TABLE wisps ADD COLUMN dreaming_off INTEGER NOT NULL DEFAULT 0 CHECK (dreaming_off IN (0, 1));";

// Builds before version 15 gave every job run the Wisp's memory; their jobs now run without it.
const ADD_JOB_MEMORY =
  "ALTER TABLE jobs ADD COLUMN use_memory INTEGER NOT NULL DEFAULT 0 CHECK (use_memory IN (0, 1));";

// Replies stored before version 13 name their author only by ID; those whose Wisp
// still exists take its name. Replies of Wisps already deleted stay unnamed.
const NAME_MESSAGE_AUTHORS = `
  UPDATE messages
  SET body = json_set(body, '$.authorName', (SELECT name FROM wisps WHERE wisps.id = messages.author_id))
  WHERE author_id IS NOT NULL
    AND json_extract(body, '$.authorName') IS NULL
    AND EXISTS (SELECT 1 FROM wisps WHERE wisps.id = messages.author_id);
`;

/** Tables layout 5 replaced; their rows held whole records as JSON. */
const JSON_RECORD_TABLES = ["wisps", "conversations", "scheduled_messages", "queued_messages"];

// Version 1 had no search index and no stored last activity.
const UPGRADE_FROM_VERSION_1 = `
  INSERT INTO message_search (message_search) VALUES ('delete-all');
  INSERT INTO message_search (rowid, text) SELECT seq, ${searchTextOf("body")} FROM messages;
  UPDATE conversations SET record = json_set(record, '$.chat.lastActivityAt', (
    SELECT json_extract(body, '$.createdAt') FROM messages
    WHERE conversation_id = conversations.id AND json_extract(body, '$.createdAt') IS NOT NULL
    ORDER BY seq DESC LIMIT 1))
  WHERE EXISTS (
    SELECT 1 FROM messages
    WHERE conversation_id = conversations.id AND json_extract(body, '$.createdAt') IS NOT NULL);
  UPDATE conversations SET record = json_set(record, '$.chat.lastActivityAt', json_extract(record, '$.chat.timestamp'))
  WHERE json_extract(record, '$.chat.lastActivityAt') IS NULL
    AND json_extract(record, '$.chat.timestamp') GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]T*';
`;

/** Raw persisted state, validated by the repository before use. */
export interface StoredConversationState {
  initialized: boolean;
  wisps: Record<string, unknown>;
  conversations: Record<string, unknown>;
}

export type StoredPageRequest =
  | { page: "latest" }
  | { page: "older"; before: number }
  | { page: "newer"; after: number }
  | { page: "around"; messageId: string };

/** Raw message bodies (oldest first) with row-position cursors. */
export interface StoredMessagePage {
  messages: ReadonlyArray<unknown>;
  olderCursor: number | null;
  newerCursor: number | null;
}

export interface MessageRow {
  seq: number;
  body: unknown;
}

export interface ConversationProjectRecord {
  id: string;
  conversationId: string;
  name: string;
  directory: string;
  createdAt: string;
}

type Row = Record<string, unknown>;

const optional = (value: unknown) => (value === null || value === undefined ? undefined : value);

/** A stored Wisp row as the record the repository validates. */
function wispRecordOf(row: Row): unknown {
  const color = optional(row.color);
  const maxOutputTokens = optional(row.model_max_output_tokens);
  const thinkingLevel = optional(row.model_thinking_level);
  const fallbackMode = optional(row.fallback_mode);
  const callVoice = optional(row.call_voice);
  return {
    wisp: {
      id: row.id,
      name: row.name,
      role: row.role,
      soul: row.soul,
      appearance: {
        body: row.body,
        trail: row.trail,
        tone: row.tone,
        eyes: row.eyes,
        eyeInk: row.eye_ink,
        finish: row.finish,
        mark: row.mark,
      },
      ...(color === undefined ? {} : { color }),
      ...(row.memory_off === 1 ? { memoryOff: true } : {}),
      ...(callVoice === undefined ? {} : { callVoice }),
      ...(row.dreaming_off === 1 ? { dreamingOff: true } : {}),
    },
    storageId: row.storage_id,
    modelOverride:
      row.model_id === null
        ? null
        : {
            providerId: row.model_provider_id,
            modelId: row.model_id,
            ...(maxOutputTokens === undefined ? {} : { maxOutputTokens: Number(maxOutputTokens) }),
            ...(thinkingLevel === undefined ? {} : { thinkingLevel }),
          },
    ...(fallbackMode === undefined
      ? {}
      : {
          fallback:
            fallbackMode === "model"
              ? { providerId: row.fallback_provider_id, modelId: row.fallback_model_id }
              : fallbackMode,
        }),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

/** A stored conversation row, without its members and sessions, as the record the repository validates. */
function conversationRecordOf(row: Row): { chat: Row; sessions: Row } & Row {
  const lastActivityAt = optional(row.last_activity_at);
  const base = {
    id: row.id,
    kind: row.kind,
    notifyOnUpdatesEnabled: row.notify_on_updates_enabled === 1,
    preview: row.preview,
    ...unreadOf(row),
    ...(row.pinned === 1 ? { pinned: true } : {}),
    ...(lastActivityAt === undefined ? {} : { lastActivityAt }),
  };
  const chat =
    row.kind === "wisp"
      ? { ...base, wispId: row.wisp_id }
      : { ...base, name: row.name, label: row.label, description: row.description, memberIds: [] };
  return { chat, storageId: row.storage_id, sessions: {}, createdAt: row.created_at, updatedAt: row.updated_at };
}

/** Whether a conversation has unread messages, and how many. */
function unreadOf(row: Row): { unread?: boolean; unreadCount?: number } {
  if (row.unread === null) return {};
  return { unread: row.unread === 1, unreadCount: row.unread === 1 ? Number(row.unread_count ?? 1) : 0 };
}

function scheduledMessageOf(row: Row): unknown {
  const lastSentAt = optional(row.last_sent_at);
  return {
    id: row.id,
    conversationId: row.conversation_id,
    text: row.text,
    schedule: JSON.parse(String(row.schedule)),
    timeZone: row.time_zone,
    nextRunAt: row.next_run_at,
    sentCount: Number(row.sent_count),
    ...(lastSentAt === undefined ? {} : { lastSentAt }),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

const json = (value: unknown) => (value === null || value === undefined ? undefined : JSON.parse(String(value)));

function jobOf(row: Row): unknown {
  return {
    id: row.id,
    conversationId: row.conversation_id,
    title: row.title,
    instructions: row.instructions,
    skills: json(row.skills),
    tools: json(row.tools),
    ...(row.use_memory === 1 ? { useMemory: true } : {}),
    schedule: json(row.schedule),
    timeZone: row.time_zone,
    nextRunAt: optional(row.next_run_at),
    retry: json(row.retry),
    paused: json(row.paused),
    state: row.state,
    runCount: Number(row.run_count),
    consecutiveFailures: Number(row.consecutive_failures),
    lastRun: json(row.last_run),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function jobRunOf(row: Row): unknown {
  return {
    id: row.id,
    jobId: row.job_id,
    conversationId: row.conversation_id,
    trigger: row.trigger,
    scheduledAt: row.scheduled_at,
    startedAt: row.started_at,
    endedAt: optional(row.ended_at),
    status: optional(row.status),
    errorCode: optional(row.error_code),
    deliveryErrorCode: optional(row.delivery_error_code),
    skipReason: optional(row.skip_reason),
    usage: json(row.usage),
    messageId: optional(row.message_id),
    sessionFile: optional(row.session_file),
  };
}

function triggerOf(row: Row): unknown {
  return {
    id: row.id,
    conversationId: row.conversation_id,
    title: row.title,
    pluginId: row.plugin_id,
    triggerId: row.trigger_id,
    config: json(row.config),
    configSummary: row.config_summary,
    intervalMs: Number(row.interval_ms),
    instructions: row.instructions,
    skills: json(row.skills),
    tools: json(row.tools),
    ...(row.use_memory === 1 ? { useMemory: true } : {}),
    bootstrapped: row.bootstrapped === 1,
    cursor: optional(row.cursor),
    state: row.state,
    nextPollAt: optional(row.next_poll_at),
    lastPollAt: optional(row.last_poll_at),
    lastPollError: optional(row.last_poll_error),
    consecutivePollFailures: Number(row.consecutive_poll_failures),
    consecutiveRunFailures: Number(row.consecutive_run_failures),
    paused: json(row.paused),
    runCount: Number(row.run_count),
    lastRun: json(row.last_run),
    ...(row.pending_event_count !== undefined ? { pendingEventCount: Number(row.pending_event_count) } : {}),
    webhookSecretAt: optional(row.webhook_secret_at),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function triggerEventOf(row: Row): unknown {
  return {
    id: row.id,
    triggerId: row.trigger_id,
    dedupeKey: row.dedupe_key,
    title: row.title,
    occurredAt: optional(row.occurred_at),
    payload: json(row.payload),
    status: row.status,
    createdAt: row.created_at,
  };
}

function triggerRunOf(row: Row): unknown {
  return {
    id: row.id,
    triggerId: row.trigger_id,
    eventId: optional(row.event_id),
    conversationId: row.conversation_id,
    eventTitle: row.event_title,
    startedAt: row.started_at,
    endedAt: optional(row.ended_at),
    status: optional(row.status),
    errorCode: optional(row.error_code),
    deliveryErrorCode: optional(row.delivery_error_code),
    skipReason: optional(row.skip_reason),
    usage: json(row.usage),
    messageId: optional(row.message_id),
    sessionFile: optional(row.session_file),
  };
}

function queuedMessageOf(row: Row): unknown {
  return {
    id: row.id,
    conversationId: row.conversation_id,
    text: row.text,
    createdAt: row.created_at,
    ...(row.scheduled_message_id === null
      ? {}
      : {
          scheduled: {
            scheduledMessageId: row.scheduled_message_id,
            scheduledAt: row.scheduled_at,
            timeZone: row.scheduled_time_zone,
          },
        }),
  };
}

/**
 * SQLite persistence for Wisps and conversations: a row per Wisp, conversation,
 * circle member, session, and message, so a change writes only the rows it
 * touches instead of the whole store. Records are stored as columns, and what
 * relates them as foreign keys; messages keep their body as JSON. Rowids
 * preserve insertion order, and upserts keep a row's position. A full-text
 * index over messages is kept in sync by triggers. All writes run inside
 * `transaction`.
 *
 * A store from before layout 5 held whole records as JSON. It is read as such
 * until `rebuild` rewrites it in this layout.
 */
export class ConversationStore {
  private readonly statements = new Map<string, StatementSync>();
  private versionsWritten: boolean;

  private constructor(
    private readonly db: DatabaseSync,
    private jsonRecords: boolean,
    versionsWritten = false,
  ) {
    this.versionsWritten = versionsWritten;
  }

  /**
   * Opens or creates the database. An older layout is upgraded in place as
   * far as SQL alone can take it; `hasJsonRecords` then says it still needs
   * `rebuild`. Throws `IntactDatabaseError` for a layout newer than this
   * build reads, and another error if the file is not a usable SQLite database.
   */
  static open(filePath: string): ConversationStore {
    const db = new DatabaseSync(filePath);
    try {
      // WAL with NORMAL sync survives app crashes without an fsync per commit;
      // a power loss can drop only the most recent commits, never corrupt the file.
      db.exec(`
        PRAGMA journal_mode = WAL;
        PRAGMA synchronous = NORMAL;
        PRAGMA foreign_keys = ON;
        PRAGMA busy_timeout = 5000;
        PRAGMA temp_store = MEMORY;
        PRAGMA cache_size = -16384;
        PRAGMA journal_size_limit = 67108864;
        CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL) STRICT;
      `);
      try {
        db.exec("PRAGMA mmap_size = 67108864");
      } catch {
        // Ignore when the platform or SQLite build does not support memory-mapped I/O.
      }
      const version = db.prepare("SELECT value FROM meta WHERE key = 'store_version'").get()?.value;
      const minReaderRow = db.prepare("SELECT value FROM meta WHERE key = 'min_reader_version'").get()?.value;
      const minReader = minReaderRow ?? version;
      if (Number(minReader) > STORE_VERSION) {
        throw new IntactDatabaseError(
          "too_new",
          filePath,
          `Conversations were saved by a newer version of Wisp Bot. Install it again, or replace ${path.basename(filePath)} with a ${path.basename(filePath)}.v<N>.backup beside it, N at most ${STORE_VERSION}.`,
        );
      }
      if (version !== undefined && Number(version) < STORE_VERSION) backUpBeforeUpgrade(db, filePath, Number(version));
      if (version === undefined) {
        // Nothing was ever committed here, so any tables are empty leftovers
        // of an interrupted first run, possibly in an older layout.
        db.exec(
          [...JSON_RECORD_TABLES, "circle_members", "participant_sessions", "messages"]
            .map((table) => `DROP TABLE IF EXISTS ${table};`)
            .join("\n"),
        );
      }
      const jsonRecords = version !== undefined && Number(version) < COLUMN_RECORDS_VERSION;
      if (!jsonRecords)
        db.exec(
          `${RECORD_SCHEMA}${PENDING_MESSAGES_SCHEMA}${JOBS_SCHEMA}${TRIGGERS_SCHEMA}${DREAMS_SCHEMA}${CONVERSATION_PROJECTS_SCHEMA}`,
        );
      db.exec(`${MESSAGES_SCHEMA}${SEARCH_SCHEMA}`);
      if (!jsonRecords) db.exec(`${MESSAGES_QUEUED_OUTGOING_INDEX}${SCHEDULER_INDEXES}`);
      const store = new ConversationStore(db, jsonRecords);
      if (Number(version) < 2) store.upgradeFromVersion1();
      if (!jsonRecords) {
        store.upgradeShapeToAppearance();
        store.dropWispPictures();
        store.addUnreadCounts();
        store.addPinnedConversations();
        store.addWispThinkingLevels();
        store.addWispFallbacks();
        store.addWispMemoryOff();
        store.addWispCallVoice();
        store.addJobMemory();
        store.addWispDreamingOff();
        if (version !== undefined) store.renameJobRunSessionFiles(Number(version) < WISP_FOLDERS_VERSION);
        if (version !== undefined && Number(version) < AUTHOR_NAMES_VERSION) store.nameMessageAuthors();
        if (version !== undefined && Number(version) < 19) store.upgradeSearchTriggerAndQueuedIndex();
      }
      const currentVersion = store.getMeta("store_version");
      const currentMinReader = store.getMeta("min_reader_version");
      store.versionsWritten =
        currentVersion !== undefined &&
        Number(currentVersion) >= STORE_VERSION &&
        currentMinReader !== undefined &&
        Number(currentMinReader) >= MIN_READER_VERSION;
      return store;
    } catch (error) {
      db.close();
      throw error;
    }
  }

  /** True once a transaction has committed here; until then the database holds nothing to read. */
  isEstablished(): boolean {
    return this.getMeta("store_version") !== undefined;
  }

  /** True while the store holds records in the JSON layout from before version 5. */
  hasJsonRecords(): boolean {
    return this.jsonRecords;
  }

  read(): StoredConversationState {
    // A newer app version may have changed the layout in a way this build
    // cannot read or write safely; never guess at it.
    const minReader = Number(this.getMeta("min_reader_version") ?? this.getMeta("store_version"));
    if (!Number.isInteger(minReader) || minReader > STORE_VERSION) {
      throw new Error("Unsupported conversation store version.");
    }
    // Messages stay in the database: a transcript is read a page at a time.
    const { wisps, conversations } = this.jsonRecords ? this.readJsonRecords() : this.readRecords();
    return { initialized: this.getMeta("initialized") === "1", wisps, conversations };
  }

  /** One page of a conversation's messages; see `MessagePageRequest`. */
  readPage(conversationId: string, request: StoredPageRequest): StoredMessagePage {
    switch (request.page) {
      case "latest": {
        const rows = this.rows(this.messagesSelect("ORDER BY seq DESC LIMIT ?"), conversationId, MESSAGE_PAGE_SIZE + 1);
        const page = rows.slice(0, MESSAGE_PAGE_SIZE).reverse();
        return this.page(page, rows.length > MESSAGE_PAGE_SIZE, false);
      }
      case "older": {
        const rows = this.rows(this.olderStatement(), conversationId, request.before, MESSAGE_PAGE_SIZE + 1);
        const page = rows.slice(0, MESSAGE_PAGE_SIZE).reverse();
        const newestSeq = page.at(-1)?.seq ?? request.before - 1;
        return this.page(page, rows.length > MESSAGE_PAGE_SIZE, this.hasNewer(conversationId, newestSeq), {
          emptyOlder: request.before,
          emptyNewer: newestSeq,
        });
      }
      case "newer": {
        const rows = this.rows(
          this.messagesSelect("AND seq > ? ORDER BY seq ASC LIMIT ?"),
          conversationId,
          request.after,
          MESSAGE_PAGE_SIZE + 1,
        );
        const page = rows.slice(0, MESSAGE_PAGE_SIZE);
        const oldestSeq = page[0]?.seq ?? request.after + 1;
        return this.page(page, this.hasOlder(conversationId, oldestSeq), rows.length > MESSAGE_PAGE_SIZE, {
          emptyOlder: oldestSeq,
          emptyNewer: request.after,
        });
      }
      case "around": {
        const target = this.rows(this.messageStatement(), conversationId, request.messageId)[0];
        if (!target) return { messages: [], olderCursor: null, newerCursor: null };
        const before = this.rows(this.olderStatement(), conversationId, target.seq, MESSAGE_PAGE_RADIUS + 1);
        const after = this.rows(
          this.messagesSelect("AND seq >= ? ORDER BY seq ASC LIMIT ?"),
          conversationId,
          target.seq,
          MESSAGE_PAGE_RADIUS + 2,
        );
        const page = [...before.slice(0, MESSAGE_PAGE_RADIUS).reverse(), ...after.slice(0, MESSAGE_PAGE_RADIUS + 1)];
        return this.page(page, before.length > MESSAGE_PAGE_RADIUS, after.length > MESSAGE_PAGE_RADIUS + 1);
      }
    }
  }

  /** A stored message body by ID, through the (conversation, message ID) index. */
  getMessage(conversationId: string, messageId: string): unknown {
    return this.rows(this.messageStatement(), conversationId, messageId)[0]?.body;
  }

  /**
   * The other half of a message's exchange: the reply to a message the user
   * wrote, or the message of the user's a reply answered. Undefined for other
   * messages, or when there is none.
   */
  readExchange(conversationId: string, seq: number, type: Message["type"]): MessageRow | undefined {
    if (type !== "outgoing" && type !== "incoming") return undefined;
    const reply = type === "outgoing";
    const [row] = this.rows(
      this.messagesSelect(
        `AND seq ${reply ? ">" : "<"} ? AND type IN ('incoming', 'outgoing') ORDER BY seq ${reply ? "ASC" : "DESC"} LIMIT 1`,
      ),
      conversationId,
      seq,
    );
    return row && (row.body as { type?: unknown }).type !== type ? row : undefined;
  }

  /** The text the search index holds for a message; used to keep SQL and TypeScript in agreement. */
  searchTextFor(message: Message): string {
    // Bound once and referenced by name: Node 22 cannot bind one numbered parameter used many times.
    const row = this.db
      .prepare(`SELECT ${searchTextOf("source.body")} AS text FROM (SELECT ? AS body) AS source`)
      .get(JSON.stringify(message));
    return String(row?.text ?? "");
  }

  /** Runs `write` atomically; any exception rolls back every statement in it. */
  transaction(write: () => void): void {
    this.db.exec("BEGIN IMMEDIATE");
    const wroteVersions = !this.versionsWritten;
    try {
      if (wroteVersions) this.raiseVersions();
      write();
      this.db.exec("COMMIT");
      if (wroteVersions) this.versionsWritten = true;
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }

  /**
   * Rewrites a store with JSON records in this layout, in one transaction:
   * Wisps and conversations from `records` (messages stay where they are),
   * and the pending messages given. Messages left without a conversation are
   * removed.
   */
  rebuild(
    records: Pick<WorkspaceRecords, "wisps" | "conversations">,
    pending: { scheduled: ReadonlyArray<ScheduledMessage>; queued: ReadonlyArray<QueuedMessage> },
  ): void {
    // Dropping a parent table with foreign keys on would delete every message.
    // The pragma has no effect inside a transaction, so it wraps it.
    this.db.exec("PRAGMA foreign_keys = OFF");
    try {
      this.transaction(() => {
        this.statements.clear();
        this.db.exec(JSON_RECORD_TABLES.map((table) => `DROP TABLE IF EXISTS ${table};`).join("\n"));
        this.db.exec(
          `${RECORD_SCHEMA}${PENDING_MESSAGES_SCHEMA}${JOBS_SCHEMA}${TRIGGERS_SCHEMA}${DREAMS_SCHEMA}${CONVERSATION_PROJECTS_SCHEMA}`,
        );
        for (const column of MESSAGE_COLUMNS) this.db.exec(`ALTER TABLE messages ADD COLUMN ${column}`);
        this.db.exec(`${MESSAGES_QUEUED_OUTGOING_INDEX}${SCHEDULER_INDEXES}`);
        this.db.exec(`DROP TRIGGER IF EXISTS message_search_update; ${MESSAGE_SEARCH_UPDATE_TRIGGER}`);
        for (const record of Object.values(records.wisps)) this.putWisp(record);
        for (const record of Object.values(records.conversations)) this.putConversation(record);
        this.db.exec("DELETE FROM messages WHERE conversation_id NOT IN (SELECT id FROM conversations)");
        this.db.exec(NAME_MESSAGE_AUTHORS);
        for (const message of pending.scheduled) {
          if (records.conversations[message.conversationId]) this.putScheduledMessage(message);
        }
        for (const message of pending.queued) {
          if (records.conversations[message.conversationId]) this.putQueuedMessage(message);
        }
        if (this.db.prepare("PRAGMA foreign_key_check").all().length > 0) {
          throw new Error("The rebuilt conversation store has broken references.");
        }
      });
    } catch (error) {
      this.statements.clear();
      throw error;
    } finally {
      this.db.exec("PRAGMA foreign_keys = ON");
    }
    this.jsonRecords = false;
  }

  replaceAll(state: {
    initialized: boolean;
    wisps: Readonly<Record<string, WispRecord>>;
    conversations: Readonly<Record<string, ConversationRecord>>;
  }): void {
    this.db.exec("DELETE FROM conversations");
    this.db.exec("DELETE FROM wisps");
    for (const record of Object.values(state.wisps)) this.putWisp(record);
    for (const record of Object.values(state.conversations)) this.putConversation(record);
    this.setInitialized(state.initialized);
  }

  putWisp(record: WispRecord): void {
    const { wisp, modelOverride, fallback } = record;
    const { appearance } = wisp;
    this.statement(
      `INSERT INTO wisps (id, name, role, soul, body, trail, tone, eyes, eye_ink, finish, mark, color,
        storage_id, model_provider_id, model_id, model_max_output_tokens, model_thinking_level,
        fallback_mode, fallback_provider_id, fallback_model_id, memory_off, call_voice, dreaming_off, created_at,
        updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT (id) DO UPDATE SET
        name = excluded.name, role = excluded.role, soul = excluded.soul,
        body = excluded.body, trail = excluded.trail, tone = excluded.tone, eyes = excluded.eyes,
        eye_ink = excluded.eye_ink, finish = excluded.finish, mark = excluded.mark,
        color = excluded.color, storage_id = excluded.storage_id,
        model_provider_id = excluded.model_provider_id, model_id = excluded.model_id,
        model_max_output_tokens = excluded.model_max_output_tokens,
        model_thinking_level = excluded.model_thinking_level,
        fallback_mode = excluded.fallback_mode, fallback_provider_id = excluded.fallback_provider_id,
        fallback_model_id = excluded.fallback_model_id, memory_off = excluded.memory_off,
        call_voice = excluded.call_voice, dreaming_off = excluded.dreaming_off,
        created_at = excluded.created_at, updated_at = excluded.updated_at`,
    ).run(
      wisp.id,
      wisp.name,
      wisp.role,
      wisp.soul,
      appearance.body,
      appearance.trail,
      appearance.tone,
      appearance.eyes,
      appearance.eyeInk,
      appearance.finish,
      appearance.mark,
      wisp.color ?? null,
      record.storageId,
      modelOverride?.providerId ?? null,
      modelOverride?.modelId ?? null,
      modelOverride?.maxOutputTokens ?? null,
      modelOverride?.thinkingLevel ?? null,
      fallback === undefined ? null : typeof fallback === "string" ? fallback : "model",
      typeof fallback === "object" ? fallback.providerId : null,
      typeof fallback === "object" ? fallback.modelId : null,
      wisp.memoryOff ? 1 : 0,
      wisp.callVoice ?? null,
      wisp.dreamingOff ? 1 : 0,
      record.createdAt,
      record.updatedAt,
    );
  }

  /** Deletes the Wisp and, through foreign keys, its own conversation and its places in circles. */
  deleteWisp(wispId: string): void {
    this.statement("DELETE FROM wisps WHERE id = ?").run(wispId);
  }

  /** Writes the conversation with its members and sessions; its messages are stored separately. */
  putConversation(record: ConversationRecord): void {
    const { chat } = record;
    const circle = chat.kind === "circle" ? chat : undefined;
    this.statement(
      `INSERT INTO conversations (id, kind, wisp_id, name, label, description, notify_on_updates_enabled,
        preview, unread, unread_count, pinned, last_activity_at, storage_id, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT (id) DO UPDATE SET
        kind = excluded.kind, wisp_id = excluded.wisp_id, name = excluded.name, label = excluded.label,
        description = excluded.description, notify_on_updates_enabled = excluded.notify_on_updates_enabled,
        preview = excluded.preview, unread = excluded.unread, unread_count = excluded.unread_count,
        pinned = excluded.pinned, last_activity_at = excluded.last_activity_at,
        storage_id = excluded.storage_id, created_at = excluded.created_at, updated_at = excluded.updated_at`,
    ).run(
      chat.id,
      chat.kind,
      chat.kind === "wisp" ? chat.wispId : null,
      circle?.name ?? null,
      circle?.label ?? null,
      circle?.description ?? null,
      chat.notifyOnUpdatesEnabled ? 1 : 0,
      chat.preview,
      chat.unread === undefined ? null : chat.unread ? 1 : 0,
      chat.unreadCount ?? null,
      chat.pinned ? 1 : 0,
      chat.lastActivityAt ?? null,
      record.storageId,
      record.createdAt,
      record.updatedAt,
    );
    this.statement("DELETE FROM circle_members WHERE conversation_id = ?").run(chat.id);
    const member = this.statement("INSERT INTO circle_members (conversation_id, wisp_id, position) VALUES (?, ?, ?)");
    circle?.memberIds.forEach((wispId, position) => member.run(chat.id, wispId, position));
    if (circle?.responder) {
      this.statement(
        `INSERT INTO circle_responders (conversation_id, responder) VALUES (?, ?)
        ON CONFLICT (conversation_id) DO UPDATE SET responder = excluded.responder`,
      ).run(chat.id, circle.responder);
    } else {
      this.statement("DELETE FROM circle_responders WHERE conversation_id = ?").run(chat.id);
    }
    if (record.projectDirectory) {
      this.statement(
        `INSERT INTO conversation_project_directories (conversation_id, project_directory) VALUES (?, ?)
        ON CONFLICT (conversation_id) DO UPDATE SET project_directory = excluded.project_directory`,
      ).run(chat.id, record.projectDirectory);
    } else {
      this.statement("DELETE FROM conversation_project_directories WHERE conversation_id = ?").run(chat.id);
    }
    this.statement("DELETE FROM participant_sessions WHERE conversation_id = ?").run(chat.id);
    const session = this.statement(
      "INSERT INTO participant_sessions (conversation_id, wisp_id, session_id, pi_session_id, pi_session_file) VALUES (?, ?, ?, ?, ?)",
    );
    for (const [wispId, { sessionId, piSessionId, piSessionFile }] of Object.entries(record.sessions)) {
      session.run(chat.id, wispId, sessionId, piSessionId, piSessionFile);
    }
  }

  /** Updates only the conversation row's metadata without rewriting its child relation tables. */
  updateConversationSummary(record: ConversationRecord): void {
    const { chat } = record;
    const circle = chat.kind === "circle" ? chat : undefined;
    this.statement(
      `UPDATE conversations SET
        name = ?, label = ?, description = ?, notify_on_updates_enabled = ?,
        preview = ?, unread = ?, unread_count = ?, pinned = ?,
        last_activity_at = ?, updated_at = ?
      WHERE id = ?`,
    ).run(
      circle?.name ?? null,
      circle?.label ?? null,
      circle?.description ?? null,
      chat.notifyOnUpdatesEnabled ? 1 : 0,
      chat.preview,
      chat.unread === undefined ? null : chat.unread ? 1 : 0,
      chat.unreadCount ?? null,
      chat.pinned ? 1 : 0,
      chat.lastActivityAt ?? null,
      record.updatedAt,
      chat.id,
    );
  }

  /** Updates a single participant's session and bumps the conversation's `updated_at` timestamp. */
  putParticipantSession(conversationId: string, wispId: string, session: ParticipantSession, updatedAt: string): void {
    this.statement("UPDATE conversations SET updated_at = ? WHERE id = ?").run(updatedAt, conversationId);
    this.statement(
      `INSERT INTO participant_sessions (conversation_id, wisp_id, session_id, pi_session_id, pi_session_file)
      VALUES (?, ?, ?, ?, ?)
      ON CONFLICT (conversation_id, wisp_id) DO UPDATE SET
        session_id = excluded.session_id,
        pi_session_id = excluded.pi_session_id,
        pi_session_file = excluded.pi_session_file`,
    ).run(conversationId, wispId, session.sessionId, session.piSessionId, session.piSessionFile);
  }

  /** Sets or clears a conversation's bound project directory and bumps its `updated_at` timestamp. */
  putConversationProjectDirectory(conversationId: string, projectDirectory: string | null, updatedAt: string): void {
    this.statement("UPDATE conversations SET updated_at = ? WHERE id = ?").run(updatedAt, conversationId);
    if (projectDirectory) {
      this.statement(
        `INSERT INTO conversation_project_directories (conversation_id, project_directory) VALUES (?, ?)
        ON CONFLICT (conversation_id) DO UPDATE SET project_directory = excluded.project_directory`,
      ).run(conversationId, projectDirectory);
    } else {
      this.statement("DELETE FROM conversation_project_directories WHERE conversation_id = ?").run(conversationId);
    }
  }

  /** Authorized external project directories for a conversation, oldest first. */
  readConversationProjects(conversationId: string): ConversationProjectRecord[] {
    if (this.jsonRecords) return [];
    return this.statement(
      "SELECT id, conversation_id, name, directory, created_at FROM conversation_projects WHERE conversation_id = ? ORDER BY seq",
    )
      .all(conversationId)
      .map((row) => ({
        id: String(row.id),
        conversationId: String(row.conversation_id),
        name: String(row.name),
        directory: String(row.directory),
        createdAt: String(row.created_at),
      }));
  }

  /** Inserts or updates an authorized external project directory for a conversation. */
  putConversationProject(project: ConversationProjectRecord): void {
    this.statement(
      `INSERT INTO conversation_projects (id, conversation_id, name, directory, created_at)
      VALUES (?, ?, ?, ?, ?)
      ON CONFLICT (conversation_id, directory) DO UPDATE SET
        name = excluded.name`,
    ).run(project.id, project.conversationId, project.name, project.directory, project.createdAt);
  }

  /** Removes an authorized external project directory from a conversation. */
  deleteConversationProject(conversationId: string, projectId: string): boolean {
    const result = this.statement("DELETE FROM conversation_projects WHERE conversation_id = ? AND id = ?").run(
      conversationId,
      projectId,
    );
    return Number(result.changes) > 0;
  }

  /** All legacy single-directory bindings across every conversation, for v25 migration. */
  readAllLegacyProjectDirectories(): Array<{ conversationId: string; projectDirectory: string }> {
    if (this.jsonRecords) return [];
    return this.statement("SELECT conversation_id, project_directory FROM conversation_project_directories")
      .all()
      .map((row) => ({
        conversationId: String(row.conversation_id),
        projectDirectory: String(row.project_directory),
      }));
  }

  /**
   * Reassigns all jobs (and their run history) from other conversations to `targetConversationId`,
   * pausing active jobs so migrated schedules never fire unexpectedly.
   */
  reassignJobsToConversation(
    targetConversationId: string,
    originNames: ReadonlyMap<string, string>,
    pausedAt: string,
  ): number {
    if (this.jsonRecords) return 0;
    const rows = this.statement(
      "SELECT id, conversation_id, title, next_run_at, paused FROM jobs WHERE conversation_id != ?",
    ).all(targetConversationId) as Array<{
      id: string;
      conversation_id: string;
      title: string;
      next_run_at: string | null;
      paused: string | null;
    }>;
    const updateJob = this.statement(
      "UPDATE jobs SET conversation_id = ?, title = ?, paused = ?, updated_at = ? WHERE id = ?",
    );
    const updateRuns = this.statement("UPDATE job_runs SET conversation_id = ? WHERE job_id = ?");
    let pausedCount = 0;
    for (const row of rows) {
      const origin = originNames.get(String(row.conversation_id));
      const baseTitle = String(row.title);
      const nextTitle =
        origin && !baseTitle.startsWith(`[${origin}]`) ? `[${origin}] ${baseTitle}`.slice(0, 80) : baseTitle;
      const finished = row.next_run_at === null && row.paused === null;
      const nextPaused = finished ? null : (row.paused ?? JSON.stringify({ reason: "person", at: pausedAt }));
      if (!finished) pausedCount += 1;
      updateJob.run(targetConversationId, nextTitle, nextPaused, pausedAt, String(row.id));
      updateRuns.run(targetConversationId, String(row.id));
    }
    return pausedCount;
  }

  /**
   * Reassigns all triggers (and their run history) from other conversations to `targetConversationId`,
   * pausing them so migrated automations and webhooks await review before running.
   */
  reassignTriggersToConversation(
    targetConversationId: string,
    originNames: ReadonlyMap<string, string>,
    pausedAt: string,
  ): number {
    if (this.jsonRecords) return 0;
    const rows = this.statement(
      "SELECT id, conversation_id, title, paused FROM triggers WHERE conversation_id != ?",
    ).all(targetConversationId) as Array<{
      id: string;
      conversation_id: string;
      title: string;
      paused: string | null;
    }>;
    const updateTrigger = this.statement(
      "UPDATE triggers SET conversation_id = ?, title = ?, paused = ?, updated_at = ? WHERE id = ?",
    );
    const updateRuns = this.statement("UPDATE trigger_runs SET conversation_id = ? WHERE trigger_id = ?");
    for (const row of rows) {
      const origin = originNames.get(String(row.conversation_id));
      const baseTitle = String(row.title);
      const nextTitle =
        origin && !baseTitle.startsWith(`[${origin}]`) ? `[${origin}] ${baseTitle}`.slice(0, 80) : baseTitle;
      const nextPaused = row.paused ?? JSON.stringify({ reason: "person", at: pausedAt });
      updateTrigger.run(targetConversationId, nextTitle, nextPaused, pausedAt, String(row.id));
      updateRuns.run(targetConversationId, String(row.id));
    }
    return rows.length;
  }

  /**
   * Deletes all circles and all Wisps other than `keepWispId` (cascading their
   * conversations, messages, sessions, and pending items) while keeping every
   * table schema intact.
   */
  deleteLegacyMultiWispData(keepWispId: string): void {
    if (this.jsonRecords) return;
    this.statement("DELETE FROM conversations WHERE kind = 'circle'").run();
    this.statement("DELETE FROM wisps WHERE id != ?").run(keepWispId);
    this.statement("DELETE FROM conversation_project_directories WHERE conversation_id != ?").run(keepWispId);
  }

  putMessages(conversationId: string, messages: ReadonlyArray<Message>): void {
    const put = this.statement(
      "INSERT INTO messages (conversation_id, id, body) VALUES (?, ?, ?) ON CONFLICT (conversation_id, id) DO UPDATE SET body = excluded.body",
    );
    for (const message of messages) {
      if (!message.id) throw new Error("Stored messages require an ID.");
      put.run(conversationId, message.id, JSON.stringify(message));
    }
  }

  /** The person's messages that were handed to a Wisp and never answered, oldest first. */
  readQueuedOutgoingMessages(): Array<{ conversationId: string; messageId: string }> {
    return this.statement(
      "SELECT conversation_id, id FROM messages WHERE type = 'outgoing' AND json_extract(body, '$.status') = 'queued' ORDER BY seq",
    )
      .all()
      .map((row) => ({ conversationId: String(row.conversation_id), messageId: String(row.id) }));
  }

  /** Deletes the conversation and, through foreign keys, everything in it. */
  deleteConversation(conversationId: string): void {
    this.statement("DELETE FROM conversations WHERE id = ?").run(conversationId);
  }

  /** Raw scheduled message records, soonest first; validated by the repository. */
  readScheduledMessages(): unknown[] {
    if (this.jsonRecords) return this.readJsonRows("scheduled_messages", "ORDER BY next_run_at, seq");
    return this.statement("SELECT * FROM scheduled_messages ORDER BY next_run_at, seq").all().map(scheduledMessageOf);
  }

  getScheduledMessage(id: string): unknown {
    const row = this.statement("SELECT * FROM scheduled_messages WHERE id = ?").get(id);
    return row ? scheduledMessageOf(row) : undefined;
  }

  readScheduledMessagesForConversation(conversationId: string): unknown[] {
    return this.statement("SELECT * FROM scheduled_messages WHERE conversation_id = ? ORDER BY next_run_at, seq")
      .all(conversationId)
      .map(scheduledMessageOf);
  }

  countScheduledMessagesForConversation(conversationId: string): number {
    const row = this.statement("SELECT COUNT(*) AS count FROM scheduled_messages WHERE conversation_id = ?").get(
      conversationId,
    );
    return Number(row?.count ?? 0);
  }

  readNextScheduledMessageRunAt(): string | null {
    const row = this.statement("SELECT MIN(next_run_at) AS next_run_at FROM scheduled_messages").get();
    return typeof row?.next_run_at === "string" ? row.next_run_at : null;
  }

  readDueScheduledMessages(upTo: string): unknown[] {
    return this.statement("SELECT * FROM scheduled_messages WHERE next_run_at <= ? ORDER BY next_run_at, seq")
      .all(upTo)
      .map(scheduledMessageOf);
  }

  putScheduledMessage(message: ScheduledMessage): void {
    this.statement(
      `INSERT INTO scheduled_messages (id, conversation_id, text, schedule, time_zone, next_run_at,
        sent_count, last_sent_at, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT (id) DO UPDATE SET
        text = excluded.text, schedule = excluded.schedule, time_zone = excluded.time_zone,
        next_run_at = excluded.next_run_at, sent_count = excluded.sent_count,
        last_sent_at = excluded.last_sent_at, created_at = excluded.created_at, updated_at = excluded.updated_at`,
    ).run(
      message.id,
      message.conversationId,
      message.text,
      JSON.stringify(message.schedule),
      message.timeZone,
      message.nextRunAt,
      message.sentCount,
      message.lastSentAt ?? null,
      message.createdAt,
      message.updatedAt,
    );
  }

  deleteScheduledMessage(id: string): void {
    this.statement("DELETE FROM scheduled_messages WHERE id = ?").run(id);
  }

  /** Raw queued message records, oldest first; validated by the repository. */
  readQueuedMessages(): unknown[] {
    if (this.jsonRecords) return this.readJsonRows("queued_messages", "ORDER BY seq");
    return this.statement("SELECT * FROM queued_messages ORDER BY seq").all().map(queuedMessageOf);
  }

  getQueuedMessage(id: string): unknown {
    const row = this.statement("SELECT * FROM queued_messages WHERE id = ?").get(id);
    return row ? queuedMessageOf(row) : undefined;
  }

  getQueuedMessageForConversation(conversationId: string, id?: string): unknown {
    const row =
      id === undefined
        ? this.statement("SELECT * FROM queued_messages WHERE conversation_id = ? ORDER BY seq LIMIT 1").get(
            conversationId,
          )
        : this.statement("SELECT * FROM queued_messages WHERE conversation_id = ? AND id = ?").get(conversationId, id);
    return row ? queuedMessageOf(row) : undefined;
  }

  readQueuedMessagesForConversation(conversationId: string): unknown[] {
    return this.statement("SELECT * FROM queued_messages WHERE conversation_id = ? ORDER BY seq")
      .all(conversationId)
      .map(queuedMessageOf);
  }

  countQueuedMessagesForConversation(conversationId: string): number {
    const row = this.statement("SELECT COUNT(*) AS count FROM queued_messages WHERE conversation_id = ?").get(
      conversationId,
    );
    return Number(row?.count ?? 0);
  }

  putQueuedMessage(message: QueuedMessage): void {
    // An edit keeps the message's place in line.
    this.statement(
      `INSERT INTO queued_messages (id, conversation_id, text, created_at, scheduled_message_id, scheduled_at, scheduled_time_zone)
      VALUES (?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT (id) DO UPDATE SET
        text = excluded.text, created_at = excluded.created_at, scheduled_message_id = excluded.scheduled_message_id,
        scheduled_at = excluded.scheduled_at, scheduled_time_zone = excluded.scheduled_time_zone`,
    ).run(
      message.id,
      message.conversationId,
      message.text,
      message.createdAt,
      message.scheduled?.scheduledMessageId ?? null,
      message.scheduled?.scheduledAt ?? null,
      message.scheduled?.timeZone ?? null,
    );
  }

  deleteQueuedMessage(id: string): void {
    this.statement("DELETE FROM queued_messages WHERE id = ?").run(id);
  }

  /** Raw job records, soonest next run first and ended jobs last; validated by the repository. */
  readJobs(): unknown[] {
    if (this.jsonRecords) return [];
    return this.statement("SELECT * FROM jobs ORDER BY next_run_at IS NULL, next_run_at, seq").all().map(jobOf);
  }

  getJob(id: string): unknown {
    const row = this.statement("SELECT * FROM jobs WHERE id = ?").get(id);
    return row ? jobOf(row) : undefined;
  }

  readJobsForConversation(conversationId: string): unknown[] {
    return this.statement("SELECT * FROM jobs WHERE conversation_id = ? ORDER BY next_run_at IS NULL, next_run_at, seq")
      .all(conversationId)
      .map(jobOf);
  }

  countJobsForConversation(conversationId: string): number {
    const row = this.statement("SELECT COUNT(*) AS count FROM jobs WHERE conversation_id = ?").get(conversationId);
    return Number(row?.count ?? 0);
  }

  readNextJobRunAt(): string | null {
    const row = this.statement(
      "SELECT MIN(next_run_at) AS next_run_at FROM jobs WHERE paused IS NULL AND next_run_at IS NOT NULL",
    ).get();
    return typeof row?.next_run_at === "string" ? row.next_run_at : null;
  }

  readDueJobs(upTo: string): unknown[] {
    return this.statement(
      "SELECT * FROM jobs WHERE paused IS NULL AND next_run_at IS NOT NULL AND next_run_at <= ? ORDER BY next_run_at, seq",
    )
      .all(upTo)
      .map(jobOf);
  }

  putJob(job: Job): void {
    const nullableJson = (value: unknown) => (value === undefined ? null : JSON.stringify(value));
    this.statement(
      `INSERT INTO jobs (id, conversation_id, title, instructions, skills, tools, use_memory, schedule, time_zone,
        next_run_at, retry, paused, state, run_count, consecutive_failures, last_run, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT (id) DO UPDATE SET
        title = excluded.title, instructions = excluded.instructions, skills = excluded.skills,
        tools = excluded.tools, use_memory = excluded.use_memory, schedule = excluded.schedule, time_zone = excluded.time_zone,
        next_run_at = excluded.next_run_at, retry = excluded.retry, paused = excluded.paused,
        state = excluded.state, run_count = excluded.run_count,
        consecutive_failures = excluded.consecutive_failures, last_run = excluded.last_run,
        created_at = excluded.created_at, updated_at = excluded.updated_at`,
    ).run(
      job.id,
      job.conversationId,
      job.title,
      job.instructions,
      JSON.stringify(job.skills),
      JSON.stringify(job.tools),
      job.useMemory ? 1 : 0,
      JSON.stringify(job.schedule),
      job.timeZone,
      job.nextRunAt ?? null,
      nullableJson(job.retry),
      nullableJson(job.paused),
      job.state,
      job.runCount,
      job.consecutiveFailures,
      nullableJson(job.lastRun),
      job.createdAt,
      job.updatedAt,
    );
  }

  /** Deletes the job and, through foreign keys, its runs. */
  deleteJob(id: string): void {
    this.statement("DELETE FROM jobs WHERE id = ?").run(id);
  }

  /** Raw run records of a job, newest first; validated by the repository. */
  readJobRuns(jobId: string, limit: number): unknown[] {
    if (this.jsonRecords) return [];
    return this.statement("SELECT * FROM job_runs WHERE job_id = ? ORDER BY seq DESC LIMIT ?")
      .all(jobId, limit)
      .map(jobRunOf);
  }

  /** Writes a run record, keeping only the newest `keep` of its job; returns the session files of runs removed. */
  putJobRun(run: JobRun, keep: number): string[] {
    this.statement(
      `INSERT INTO job_runs (id, job_id, conversation_id, trigger, scheduled_at, started_at, ended_at, status,
        error_code, delivery_error_code, skip_reason, usage, message_id, session_file)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT (id) DO UPDATE SET
        ended_at = excluded.ended_at, status = excluded.status, error_code = excluded.error_code,
        delivery_error_code = excluded.delivery_error_code, skip_reason = excluded.skip_reason,
        usage = excluded.usage, message_id = excluded.message_id, session_file = excluded.session_file`,
    ).run(
      run.id,
      run.jobId,
      run.conversationId,
      run.trigger,
      run.scheduledAt,
      run.startedAt,
      run.endedAt ?? null,
      run.status ?? null,
      run.errorCode ?? null,
      run.deliveryErrorCode ?? null,
      run.skipReason ?? null,
      run.usage === undefined ? null : JSON.stringify(run.usage),
      run.messageId ?? null,
      run.sessionFile ?? null,
    );
    return removedSessionFiles(
      this.statement(
        `DELETE FROM job_runs
        WHERE job_id = ? AND seq NOT IN (SELECT seq FROM job_runs WHERE job_id = ? ORDER BY seq DESC LIMIT ?)
        RETURNING session_file`,
      ).all(run.jobId, run.jobId, keep),
    );
  }

  /** Raw trigger records with pending event counts, soonest poll first; validated by the repository. */
  readTriggers(): unknown[] {
    if (this.jsonRecords) return [];
    return this.statement(`${TRIGGER_SELECT} ORDER BY t.next_poll_at IS NULL, t.next_poll_at, t.seq`)
      .all()
      .map(triggerOf);
  }

  /** One raw trigger record with its pending event count. */
  getTrigger(id: string): unknown {
    if (this.jsonRecords) return undefined;
    const row = this.statement(`${TRIGGER_SELECT} WHERE t.id = ?`).get(id);
    return row === undefined ? undefined : triggerOf(row);
  }

  countTriggersForConversation(conversationId: string): number {
    if (this.jsonRecords) return 0;
    const row = this.statement("SELECT COUNT(*) AS count FROM triggers WHERE conversation_id = ?").get(conversationId);
    return Number(row?.count ?? 0);
  }

  /** The soonest `next_poll_at` of an unpaused trigger, or null when none is scheduled. */
  readNextTriggerPollAt(): string | null {
    if (this.jsonRecords) return null;
    const row = this.statement(
      "SELECT MIN(next_poll_at) AS next_poll_at FROM triggers WHERE paused IS NULL AND next_poll_at IS NOT NULL",
    ).get();
    return typeof row?.next_poll_at === "string" ? row.next_poll_at : null;
  }

  /** Raw unpaused triggers due on or before `upTo`, soonest first. */
  readDueTriggers(upTo: string): unknown[] {
    if (this.jsonRecords) return [];
    return this.statement(
      `${TRIGGER_SELECT} WHERE t.paused IS NULL AND t.next_poll_at IS NOT NULL AND t.next_poll_at <= ?
      ORDER BY t.next_poll_at, t.seq`,
    )
      .all(upTo)
      .map(triggerOf);
  }

  putTrigger(trigger: Trigger): void {
    const nullableJson = (value: unknown) => (value === undefined ? null : JSON.stringify(value));
    this.statement(
      `INSERT INTO triggers (id, conversation_id, title, plugin_id, trigger_id, config, config_summary, interval_ms,
        instructions, skills, tools, use_memory, bootstrapped, cursor, state, next_poll_at, last_poll_at,
        last_poll_error, consecutive_poll_failures, consecutive_run_failures, paused, run_count, last_run,
        created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT (id) DO UPDATE SET
        title = excluded.title, plugin_id = excluded.plugin_id, trigger_id = excluded.trigger_id,
        config = excluded.config, config_summary = excluded.config_summary, interval_ms = excluded.interval_ms,
        instructions = excluded.instructions, skills = excluded.skills, tools = excluded.tools,
        use_memory = excluded.use_memory, bootstrapped = excluded.bootstrapped, cursor = excluded.cursor,
        state = excluded.state, next_poll_at = excluded.next_poll_at, last_poll_at = excluded.last_poll_at,
        last_poll_error = excluded.last_poll_error,
        consecutive_poll_failures = excluded.consecutive_poll_failures,
        consecutive_run_failures = excluded.consecutive_run_failures,
        paused = excluded.paused, run_count = excluded.run_count, last_run = excluded.last_run,
        created_at = excluded.created_at, updated_at = excluded.updated_at`,
    ).run(
      trigger.id,
      trigger.conversationId,
      trigger.title,
      trigger.pluginId,
      trigger.triggerId,
      JSON.stringify(trigger.config),
      trigger.configSummary,
      trigger.intervalMs,
      trigger.instructions,
      JSON.stringify(trigger.skills),
      JSON.stringify(trigger.tools),
      trigger.useMemory ? 1 : 0,
      trigger.bootstrapped ? 1 : 0,
      trigger.cursor ?? null,
      trigger.state,
      trigger.nextPollAt ?? null,
      trigger.lastPollAt ?? null,
      trigger.lastPollError ?? null,
      trigger.consecutivePollFailures,
      trigger.consecutiveRunFailures,
      nullableJson(trigger.paused),
      trigger.runCount,
      nullableJson(trigger.lastRun),
      trigger.createdAt,
      trigger.updatedAt,
    );
  }

  /** Deletes the trigger and, through foreign keys, its events and runs. */
  deleteTrigger(id: string): void {
    this.statement("DELETE FROM triggers WHERE id = ?").run(id);
  }

  /**
   * Inserts deduplicated events for a trigger while keeping total stored
   * non-pending history bounded to `keepHistory`. Returns how many new rows
   * were inserted (duplicates by `dedupeKey` are ignored).
   */
  enqueueTriggerEvents(events: ReadonlyArray<TriggerEventRecord>, keepHistory: number): number {
    if (!events.length) return 0;
    const insert = this.statement(
      `INSERT OR IGNORE INTO trigger_events (id, trigger_id, dedupe_key, title, occurred_at, payload, status, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    );
    let inserted = 0;
    for (const event of events) {
      const result = insert.run(
        event.id,
        event.triggerId,
        event.dedupeKey,
        event.title,
        event.occurredAt ?? null,
        JSON.stringify(event.payload),
        event.status,
        event.createdAt,
      );
      if (Number(result.changes) > 0) inserted += 1;
    }
    const triggerId = events[0]!.triggerId;
    this.pruneTriggerEvents(triggerId, keepHistory);
    return inserted;
  }

  /** Counts pending events currently queued for a trigger. */
  countPendingTriggerEvents(triggerId: string): number {
    const row = this.statement(
      "SELECT COUNT(*) AS count FROM trigger_events WHERE trigger_id = ? AND status = 'pending'",
    ).get(triggerId);
    return Number(row?.count ?? 0);
  }

  /** Resets any events left in `running` state after an unclean stop back to `pending`. */
  resetRunningTriggerEvents(): void {
    this.statement("UPDATE trigger_events SET status = 'pending' WHERE status = 'running'").run();
  }

  /**
   * Fails webhook events whose run started and never ended, and returns those
   * runs. A run on record is what tells them apart, not the event's status: an
   * older build may have moved the event back to `pending` in between.
   */
  failInterruptedWebhookRuns(at: string): unknown[] {
    const started = this.statement(
      `SELECT r.* FROM trigger_runs r
        JOIN trigger_events e ON e.id = r.event_id
        JOIN triggers t ON t.id = e.trigger_id
      WHERE t.plugin_id = ? AND e.status IN ('running', 'pending')`,
    ).all(WEBHOOK_SOURCE_ID);
    const interrupted: unknown[] = [];
    for (const run of started) {
      const ended = run.status !== null;
      this.updateTriggerEventStatus(String(run.event_id), ended && run.status !== "failed" ? "done" : "failed");
      if (ended) continue;
      const failure = { ended_at: at, status: "failed", error_code: WEBHOOK_INTERRUPTED };
      this.statement("UPDATE trigger_runs SET ended_at = ?, status = ?, error_code = ? WHERE id = ?").run(
        failure.ended_at,
        failure.status,
        failure.error_code,
        String(run.id),
      );
      interrupted.push(triggerRunOf({ ...run, ...failure }));
    }
    return interrupted;
  }

  putWebhookSecret(triggerId: string, secretHash: string, at: string): void {
    this.statement(
      `INSERT INTO webhook_secrets (trigger_id, secret_hash, created_at) VALUES (?, ?, ?)
      ON CONFLICT (trigger_id) DO UPDATE SET secret_hash = excluded.secret_hash, created_at = excluded.created_at`,
    ).run(triggerId, secretHash, at);
  }

  readWebhookSecretHash(triggerId: string): string | undefined {
    const row = this.statement("SELECT secret_hash FROM webhook_secrets WHERE trigger_id = ?").get(triggerId);
    return row === undefined ? undefined : String(row.secret_hash);
  }

  hasTriggerEvent(triggerId: string, dedupeKey: string): boolean {
    return (
      this.statement("SELECT 1 FROM trigger_events WHERE trigger_id = ? AND dedupe_key = ?").get(
        triggerId,
        dedupeKey,
      ) !== undefined
    );
  }

  /** When the trigger's newest events were stored, newest first. */
  readTriggerEventTimes(triggerId: string, limit: number): string[] {
    return this.statement("SELECT created_at FROM trigger_events WHERE trigger_id = ? ORDER BY seq DESC LIMIT ?")
      .all(triggerId, limit)
      .map((row) => String(row.created_at));
  }

  /** Claims the oldest pending event for a trigger by marking it `running`. */
  claimNextTriggerEvent(triggerId: string): unknown | undefined {
    const row = this.statement(
      "SELECT * FROM trigger_events WHERE trigger_id = ? AND status = 'pending' ORDER BY seq ASC LIMIT 1",
    ).get(triggerId);
    if (!row) return undefined;
    this.statement("UPDATE trigger_events SET status = 'running' WHERE id = ?").run(String(row.id));
    return triggerEventOf({ ...row, status: "running" });
  }

  updateTriggerEventStatus(eventId: string, status: TriggerEventStatus): void {
    this.statement("UPDATE trigger_events SET status = ? WHERE id = ?").run(status, eventId);
  }

  /** Removes oldest completed/failed/dropped events past `keep`, leaving pending/running untouched. */
  pruneTriggerEvents(triggerId: string, keep: number): void {
    this.statement(
      `DELETE FROM trigger_events
      WHERE trigger_id = ? AND status NOT IN ('pending', 'running')
        AND seq NOT IN (
          SELECT seq FROM trigger_events WHERE trigger_id = ? ORDER BY seq DESC LIMIT ?
        )`,
    ).run(triggerId, triggerId, keep);
  }

  /** Raw run records of a trigger, newest first; validated by the repository. */
  readTriggerRuns(triggerId: string, limit: number): unknown[] {
    return this.statement("SELECT * FROM trigger_runs WHERE trigger_id = ? ORDER BY seq DESC LIMIT ?")
      .all(triggerId, limit)
      .map(triggerRunOf);
  }

  /** Writes a trigger run record, keeping only the newest `keep`; returns removed session files. */
  putTriggerRun(run: TriggerRun, keep: number): string[] {
    this.statement(
      `INSERT INTO trigger_runs (id, trigger_id, event_id, conversation_id, event_title, started_at, ended_at,
        status, error_code, delivery_error_code, skip_reason, usage, message_id, session_file)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT (id) DO UPDATE SET
        ended_at = excluded.ended_at, status = excluded.status, error_code = excluded.error_code,
        delivery_error_code = excluded.delivery_error_code, skip_reason = excluded.skip_reason,
        usage = excluded.usage, message_id = excluded.message_id, session_file = excluded.session_file`,
    ).run(
      run.id,
      run.triggerId,
      run.eventId ?? null,
      run.conversationId,
      run.eventTitle,
      run.startedAt,
      run.endedAt ?? null,
      run.status ?? null,
      run.errorCode ?? null,
      run.deliveryErrorCode ?? null,
      run.skipReason ?? null,
      run.usage === undefined ? null : JSON.stringify(run.usage),
      run.messageId ?? null,
      run.sessionFile ?? null,
    );
    return removedSessionFiles(
      this.statement(
        `DELETE FROM trigger_runs
        WHERE trigger_id = ? AND seq NOT IN (SELECT seq FROM trigger_runs WHERE trigger_id = ? ORDER BY seq DESC LIMIT ?)
        RETURNING session_file`,
      ).all(run.triggerId, run.triggerId, keep),
    );
  }

  setInitialized(initialized: boolean): void {
    this.statement(
      "INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value",
    ).run("initialized", initialized ? "1" : "0");
  }

  /** The position of the last message a Wisp's last dream read, or undefined before its first dream. */
  getDreamMarker(wispId: string): number | undefined {
    const row = this.statement("SELECT last_seq FROM wisp_dreams WHERE wisp_id = ?").get(wispId);
    return row ? Number(row.last_seq) : undefined;
  }

  putDreamMarker(wispId: string, lastSeq: number, dreamedAt: string): void {
    this.statement(
      `INSERT INTO wisp_dreams (wisp_id, last_seq, dreamed_at) VALUES (?, ?, ?)
      ON CONFLICT (wisp_id) DO UPDATE SET last_seq = excluded.last_seq, dreamed_at = excluded.dreamed_at`,
    ).run(wispId, lastSeq, dreamedAt);
  }

  /** Where a first dream starts reading: just before the conversation's newest `count` messages. */
  dreamStartBefore(conversationId: string, count: number): number {
    const row = this.statement(
      "SELECT seq FROM messages WHERE conversation_id = ? ORDER BY seq DESC LIMIT 1 OFFSET ?",
    ).get(conversationId, count - 1);
    return row ? Number(row.seq) - 1 : 0;
  }

  /** Up to `limit` messages after the position `afterSeq`, oldest first, with their positions. */
  readMessagesAfter(conversationId: string, afterSeq: number, limit: number): ReadonlyArray<MessageRow> {
    return this.rows(this.messagesSelect("AND seq > ? ORDER BY seq ASC LIMIT ?"), conversationId, afterSeq, limit);
  }

  /** How many messages the person wrote after the position `afterSeq`. */
  countOutgoingAfter(conversationId: string, afterSeq: number): number {
    const row = this.statement(
      "SELECT count(*) AS count FROM messages WHERE conversation_id = ? AND seq > ? AND type = 'outgoing'",
    ).get(conversationId, afterSeq);
    return Number(row?.count ?? 0);
  }

  /** The open connection, for stores that keep their own tables in this file, such as memory. */
  get database(): DatabaseSync {
    return this.db;
  }

  close(): void {
    if (this.db.isOpen) this.db.close();
  }

  private readRecords() {
    const wisps: Record<string, unknown> = {};
    for (const row of this.db.prepare("SELECT * FROM wisps ORDER BY seq").iterate()) {
      wisps[String(row.id)] = wispRecordOf(row);
    }
    const conversations: Record<string, ReturnType<typeof conversationRecordOf>> = {};
    for (const row of this.db.prepare("SELECT * FROM conversations ORDER BY seq").iterate()) {
      conversations[String(row.id)] = conversationRecordOf(row);
    }
    const members = "SELECT conversation_id, wisp_id FROM circle_members ORDER BY conversation_id, position";
    for (const row of this.db.prepare(members).iterate()) {
      (conversations[String(row.conversation_id)]?.chat.memberIds as unknown[] | undefined)?.push(row.wisp_id);
    }
    for (const row of this.db.prepare("SELECT conversation_id, responder FROM circle_responders").iterate()) {
      const record = conversations[String(row.conversation_id)];
      if (record) (record.chat as { responder?: unknown }).responder = row.responder;
    }
    for (const row of this.db
      .prepare("SELECT conversation_id, project_directory FROM conversation_project_directories")
      .iterate()) {
      const record = conversations[String(row.conversation_id)];
      if (record) record.projectDirectory = row.project_directory;
    }
    for (const row of this.db.prepare("SELECT * FROM participant_sessions ORDER BY rowid").iterate()) {
      const record = conversations[String(row.conversation_id)];
      if (!record) continue;
      record.sessions[String(row.wisp_id)] = {
        sessionId: row.session_id,
        piSessionId: row.pi_session_id,
        piSessionFile: row.pi_session_file,
      };
    }
    return { wisps, conversations };
  }

  /** Records as layouts 1 to 4 stored them, for the repository to upgrade. */
  private readJsonRecords() {
    const wisps: Record<string, unknown> = {};
    if (this.hasTable("wisps")) {
      for (const row of this.db.prepare("SELECT id, record FROM wisps ORDER BY seq").iterate()) {
        wisps[String(row.id)] = JSON.parse(String(row.record));
      }
    }
    const conversations: Record<string, { chat: { messages: unknown[] } }> = {};
    for (const row of this.db.prepare("SELECT id, record FROM conversations ORDER BY seq").iterate()) {
      const record = JSON.parse(String(row.record)) as { chat: Record<string, unknown> };
      conversations[String(row.id)] = { ...record, chat: { ...record.chat, messages: [] } };
    }
    return { wisps, conversations };
  }

  private readJsonRows(table: string, order: string): unknown[] {
    if (!this.hasTable(table)) return [];
    return this.db
      .prepare(`SELECT record FROM ${table} ${order}`)
      .all()
      .map((row) => JSON.parse(String(row.record)));
  }

  private hasTable(name: string): boolean {
    return this.db.prepare("SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = ?").get(name) !== undefined;
  }

  // Version 1 had no search index and no stored last activity. Its records
  // stay JSON until the repository rebuilds the store.
  private upgradeFromVersion1(): void {
    if (!this.isEstablished()) return;
    this.db.exec("BEGIN IMMEDIATE");
    try {
      this.db.exec(UPGRADE_FROM_VERSION_1);
      this.db.prepare("UPDATE meta SET value = '2' WHERE key = 'store_version'").run();
      this.db.exec("COMMIT");
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }

  private upgradeShapeToAppearance(): void {
    const columns = this.db.prepare("SELECT name FROM pragma_table_info('wisps')").all();
    if (!columns.some((column) => column.name === "shape")) return;
    this.db.exec("BEGIN IMMEDIATE");
    try {
      this.db.exec(UPGRADE_SHAPE_TO_APPEARANCE);
      this.db.exec("COMMIT");
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }

  // Raises the version markers in the same transaction, so a version 5 build
  // never writes to the table without the column.
  private dropWispPictures(): void {
    const columns = this.db.prepare("SELECT name FROM pragma_table_info('wisps')").all();
    if (!columns.some((column) => column.name === "avatar_image")) return;
    this.db.exec("BEGIN IMMEDIATE");
    try {
      this.db.exec(DROP_WISP_PICTURES);
      this.raiseVersions();
      this.db.exec("COMMIT");
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }

  private addUnreadCounts(): void {
    const columns = this.db.prepare("SELECT name FROM pragma_table_info('conversations')").all();
    if (columns.some((column) => column.name === "unread_count")) return;
    this.db.exec("BEGIN IMMEDIATE");
    try {
      this.db.exec(ADD_UNREAD_COUNTS);
      this.raiseVersions();
      this.db.exec("COMMIT");
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }

  private addPinnedConversations(): void {
    const columns = this.db.prepare("SELECT name FROM pragma_table_info('conversations')").all();
    if (columns.some((column) => column.name === "pinned")) return;
    this.db.exec("BEGIN IMMEDIATE");
    try {
      this.db.exec(ADD_PINNED_CONVERSATIONS);
      this.raiseVersions();
      this.db.exec("COMMIT");
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }

  private addWispThinkingLevels(): void {
    const columns = this.db.prepare("SELECT name FROM pragma_table_info('wisps')").all();
    if (columns.some((column) => column.name === "model_thinking_level")) return;
    this.db.exec("BEGIN IMMEDIATE");
    try {
      this.db.exec(ADD_WISP_THINKING_LEVELS);
      this.raiseVersions();
      this.db.exec("COMMIT");
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }

  private addWispFallbacks(): void {
    const columns = this.db.prepare("SELECT name FROM pragma_table_info('wisps')").all();
    if (columns.some((column) => column.name === "fallback_mode")) return;
    this.db.exec("BEGIN IMMEDIATE");
    try {
      this.db.exec(ADD_WISP_FALLBACKS);
      this.raiseVersions();
      this.db.exec("COMMIT");
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }

  private addWispMemoryOff(): void {
    const columns = this.db.prepare("SELECT name FROM pragma_table_info('wisps')").all();
    if (columns.some((column) => column.name === "memory_off")) return;
    this.db.exec("BEGIN IMMEDIATE");
    try {
      this.db.exec(ADD_WISP_MEMORY_OFF);
      this.raiseVersions();
      this.db.exec("COMMIT");
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }

  private addWispCallVoice(): void {
    const columns = this.db.prepare("SELECT name FROM pragma_table_info('wisps')").all();
    if (columns.some((column) => column.name === "call_voice")) return;
    this.db.exec("BEGIN IMMEDIATE");
    try {
      this.db.exec(ADD_WISP_CALL_VOICE);
      this.raiseVersions();
      this.db.exec("COMMIT");
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }

  private addWispDreamingOff(): void {
    const columns = this.db.prepare("SELECT name FROM pragma_table_info('wisps')").all();
    if (columns.some((column) => column.name === "dreaming_off")) return;
    this.db.exec("BEGIN IMMEDIATE");
    try {
      this.db.exec(ADD_WISP_DREAMING_OFF);
      this.raiseVersions();
      this.db.exec("COMMIT");
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }

  private addJobMemory(): void {
    const columns = this.db.prepare("SELECT name FROM pragma_table_info('jobs')").all();
    if (columns.some((column) => column.name === "use_memory")) return;
    this.db.exec("BEGIN IMMEDIATE");
    try {
      this.db.exec(ADD_JOB_MEMORY);
      this.raiseVersions();
      this.db.exec("COMMIT");
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }

  // A run's file is only ever deleted from inside the session folders, so one
  // named under the old folder would be left on disk when its run is pruned.
  // Runs again when an interrupted upgrade (the version is raised by whichever
  // step comes first) left some behind.
  private renameJobRunSessionFiles(upgrading: boolean): void {
    const rows = this.db.prepare("SELECT DISTINCT session_file FROM job_runs WHERE session_file IS NOT NULL").all();
    const renames = rows
      .map(({ session_file: file }) => [String(file), renamedSessionFile(String(file))] as const)
      .filter(([file, renamed]) => renamed !== file);
    if (!upgrading && !renames.length) return;
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const update = this.db.prepare("UPDATE job_runs SET session_file = ? WHERE session_file = ?");
      for (const [file, renamed] of renames) update.run(renamed, file);
      this.raiseVersions();
      this.db.exec("COMMIT");
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }

  private nameMessageAuthors(): void {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      this.db.exec(NAME_MESSAGE_AUTHORS);
      this.raiseVersions();
      this.db.exec("COMMIT");
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }

  /** Upgrade 18 -> 19: ensure the partial queued-message index exists and guard FTS5 updates. */
  private upgradeSearchTriggerAndQueuedIndex(): void {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      this.db.exec(`
        ${MESSAGES_QUEUED_OUTGOING_INDEX}
        DROP TRIGGER IF EXISTS message_search_update;
        ${MESSAGE_SEARCH_UPDATE_TRIGGER}
      `);
      this.raiseVersions();
      this.db.exec("COMMIT");
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }

  // Version markers only rise: an older build writing here must not lower them.
  private raiseVersions(): void {
    const raise = this.statement(
      "INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value WHERE CAST(value AS INTEGER) < CAST(excluded.value AS INTEGER)",
    );
    raise.run("store_version", String(STORE_VERSION));
    raise.run("min_reader_version", String(MIN_READER_VERSION));
  }

  /** Prepares a statement once. */
  private statement(sql: string): StatementSync {
    let statement = this.statements.get(sql);
    if (!statement) {
      statement = this.db.prepare(sql);
      this.statements.set(sql, statement);
    }
    return statement;
  }

  private messagesSelect(clause: string): StatementSync {
    return this.statement(`SELECT seq, body FROM messages WHERE conversation_id = ? ${clause}`);
  }

  private olderStatement(): StatementSync {
    return this.messagesSelect("AND seq < ? ORDER BY seq DESC LIMIT ?");
  }

  private messageStatement(): StatementSync {
    return this.messagesSelect("AND id = ?");
  }

  private rows(statement: StatementSync, ...parameters: Array<string | number>): MessageRow[] {
    return statement.all(...parameters).map((row) => ({ seq: Number(row.seq), body: JSON.parse(String(row.body)) }));
  }

  /**
   * Builds a page with cursors. An empty page still needs cursors that point
   * past where it would have been, so `positions` supplies them.
   */
  private page(
    rows: ReadonlyArray<MessageRow>,
    hasOlder: boolean,
    hasNewer: boolean,
    positions?: { emptyOlder: number; emptyNewer: number },
  ): StoredMessagePage {
    const oldest = rows[0]?.seq ?? positions?.emptyOlder;
    const newest = rows.at(-1)?.seq ?? positions?.emptyNewer;
    return {
      messages: rows.map(({ body }) => body),
      olderCursor: hasOlder && oldest !== undefined ? oldest : null,
      newerCursor: hasNewer && newest !== undefined ? newest : null,
    };
  }

  private hasOlder(conversationId: string, seq: number): boolean {
    const found = this.statement(
      "SELECT EXISTS (SELECT 1 FROM messages WHERE conversation_id = ? AND seq < ?) AS found",
    ).get(conversationId, seq)?.found;
    return Number(found) === 1;
  }

  private hasNewer(conversationId: string, seq: number): boolean {
    const found = this.statement(
      "SELECT EXISTS (SELECT 1 FROM messages WHERE conversation_id = ? AND seq > ?) AS found",
    ).get(conversationId, seq)?.found;
    return Number(found) === 1;
  }

  getMeta(key: string): string | undefined {
    const row = this.statement("SELECT value FROM meta WHERE key = ?").get(key);
    return row ? String(row.value) : undefined;
  }

  setMeta(key: string, value: string): void {
    this.statement(
      "INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value",
    ).run(key, value);
  }

  deleteMeta(key: string): void {
    this.statement("DELETE FROM meta WHERE key = ?").run(key);
  }
}

/** The session files of run records a `DELETE … RETURNING session_file` removed. */
function removedSessionFiles(rows: ReadonlyArray<Record<string, unknown>>): string[] {
  return rows.flatMap((row) => (row.session_file === null ? [] : [String(row.session_file)]));
}
