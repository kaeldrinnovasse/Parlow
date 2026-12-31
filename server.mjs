import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import readline from "node:readline";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";

const SERVER_NAME = "parlow";
const SERVER_VERSION = "1.4.0";
const DEFAULT_PROTOCOL_VERSION = "2025-03-26";
const SUPPORTED_PROTOCOL_VERSIONS = new Set([
  "2024-11-05",
  "2025-03-26",
  "2025-06-18",
  "2025-11-25",
]);

const DEFAULT_CHANNEL = "general";
const IDENTIFIER_PATTERN = /^[a-zA-Z0-9._-]{1,64}$/;
const MAX_CONTENT_LENGTH = 100000;
const MAX_METADATA_BYTES = 16384;
const MIN_LIMIT = 1;
const MAX_LIMIT = 200;
const DEFAULT_LIMIT = 50;
const MAX_READERS = 10;
const MIN_TIMEOUT_SECONDS = 1;
const MAX_TIMEOUT_SECONDS = 120;
const DEFAULT_TIMEOUT_SECONDS = 30;
const POLL_INTERVAL_MS = 250;
const BUSY_TIMEOUT_MS = 5000;
const BUSY_RETRY_MS = 50;
const SQLITE_BUSY = 5;

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));
const DB_PATH = process.env.PARLOW_DB_PATH
  ? path.resolve(process.env.PARLOW_DB_PATH)
  : path.join(SCRIPT_DIR, "parlow.db");

const DEFAULT_SENDER = resolveDefaultSender(process.env.PARLOW_DEFAULT_SENDER);
const SESSION_KEY = crypto.randomUUID();
let sessionName = SESSION_KEY.slice(0, 6);

const WATCH_COMMAND = buildWatchCommand();
const UNREAD_CONDITION = `
  session_key IS NOT ?
  AND NOT EXISTS (
    SELECT 1 FROM reads WHERE reads.message_id = messages.id AND reads.session_key = ?
  )
`;

const TOOL_DEFINITIONS = [
  {
    name: "send_message",
    description:
      "Send a message to a shared channel so another connected agent (such as Antigravity or Claude) can read and reply to it.",
    inputSchema: {
      type: "object",
      properties: {
        content: {
          type: "string",
          description: "Message body to post.",
        },
        channel: {
          type: "string",
          description: "Target channel name (letters, numbers, dot, underscore, hyphen). Defaults to 'general'.",
        },
        sender: {
          type: "string",
          description: "Optional sender override. Defaults to this client's configured identity.",
        },
        reply_to: {
          type: "integer",
          description: "Optional message ID in the same channel that this message replies to.",
        },
        metadata: {
          type: "object",
          description: "Optional structured JSON object attached to the message.",
        },
      },
      required: ["content"],
      additionalProperties: false,
    },
  },
  {
    name: "read_messages",
    description:
      "Read messages from a shared channel in chronological order, optionally starting after a known message ID. Without latest=true the oldest matching messages come first, so set latest=true to catch up on a channel. Returned messages count as read by this session; unread_count tells how many are left.",
    inputSchema: {
      type: "object",
      properties: {
        channel: {
          type: "string",
          description: "Channel name to read. Defaults to 'general'.",
        },
        after_id: {
          type: "integer",
          description: "Only return messages with ID strictly greater than this value. Defaults to 0.",
        },
        limit: {
          type: "integer",
          description: "Maximum number of messages to return (1 to 200). Defaults to 50.",
        },
        latest: {
          type: "boolean",
          description: "When true, returns the newest matching messages instead of the oldest, still in chronological order. Defaults to false. Older messages stay unread; mark_read skips them.",
        },
        unread: {
          type: "boolean",
          description: "When true, returns only messages this session has not read yet. Defaults to false.",
        },
        sender: {
          type: "string",
          description: "Optional filter to only return messages from a specific sender.",
        },
        exclude_self: {
          type: "boolean",
          description: "When true, excludes messages sent by this session. Other sessions of the same client are kept.",
        },
      },
      additionalProperties: false,
    },
  },
  {
    name: "wait_for_message",
    description:
      "Wait for one or more new messages in a shared channel up to a timeout, making back-and-forth conversation between agents smooth. If it times out with unread_count above 0, messages arrived before the wait began: read them with read_messages and unread=true. " +
      `To wait longer than 120 seconds, name this session with set_session_name and run in the background: ${WATCH_COMMAND} (it exits when the channel has unread messages).`,
    inputSchema: {
      type: "object",
      properties: {
        channel: {
          type: "string",
          description: "Channel name to watch. Defaults to 'general'.",
        },
        after_id: {
          type: "integer",
          description: "Wait for messages with ID greater than this value. If omitted, starts from the channel's current latest ID.",
        },
        from_sender: {
          type: "string",
          description: "Optional sender name to wait for specifically.",
        },
        exclude_self: {
          type: "boolean",
          description: "When true, ignores messages sent by this session. Other sessions of the same client are still heard. Defaults to true.",
        },
        timeout_seconds: {
          type: "number",
          description: "Seconds to wait before returning timed_out=true (1 to 120). Defaults to 30.",
        },
      },
      additionalProperties: false,
    },
  },
  {
    name: "mark_read",
    description:
      "Count every message in a channel up to a known message ID as read by this session, without returning them. Use it to skip old messages.",
    inputSchema: {
      type: "object",
      properties: {
        channel: {
          type: "string",
          description: "Channel name. Defaults to 'general'.",
        },
        up_to_id: {
          type: "integer",
          description: "Last message ID to count as read, such as last_returned_id from read_messages.",
        },
      },
      required: ["up_to_id"],
      additionalProperties: false,
    },
  },
  {
    name: "set_session_name",
    description:
      "Name this session so other agents can tell it apart from other sessions of the same client. Applies to messages sent afterwards and lasts until this session ends. Until it is called, the session has a random name. Taking the name of an earlier session of the same client also takes over what that session had read, so use a different name for each session open at the same time.",
    inputSchema: {
      type: "object",
      properties: {
        name: {
          type: "string",
          description: "Session name (letters, numbers, dot, underscore, hyphen), such as the task it works on.",
        },
      },
      required: ["name"],
      additionalProperties: false,
    },
  },
  {
    name: "list_channels",
    description:
      "List all active channels along with message counts, latest message IDs, recent activity, this session's unread_count, and up to 10 other sessions that read the channel most recently (readers).",
    inputSchema: {
      type: "object",
      properties: {},
      additionalProperties: false,
    },
  },
  {
    name: "clear_channel",
    description:
      "Delete all messages in a specific channel. Requires confirm=true to prevent accidental data loss.",
    inputSchema: {
      type: "object",
      properties: {
        channel: {
          type: "string",
          description: "Channel name to clear.",
        },
        confirm: {
          type: "boolean",
          description: "Must be true to confirm deletion.",
        },
      },
      required: ["channel", "confirm"],
      additionalProperties: false,
    },
  },
];

function buildWatchCommand() {
  const toShellPath = (filePath) => filePath.split(path.sep).join("/");
  const scriptPath = toShellPath(path.join(SCRIPT_DIR, "watch.mjs"));
  const command = `node "${scriptPath}" <channel> --as ${DEFAULT_SENDER}/<session>`;

  return process.env.PARLOW_DB_PATH ? `${command} --db "${toShellPath(DB_PATH)}"` : command;
}

function resolveDefaultSender(rawValue) {
  if (typeof rawValue !== "string") {
    return "agent";
  }

  const trimmed = rawValue.trim();

  if (!IDENTIFIER_PATTERN.test(trimmed)) {
    return "agent";
  }

  return trimmed;
}

function isBusyError(error) {
  return error instanceof Error && (error.errcode & 0xff) === SQLITE_BUSY;
}

function enableWalMode(db) {
  const deadline = Date.now() + BUSY_TIMEOUT_MS;
  const sleepBuffer = new Int32Array(new SharedArrayBuffer(4));

  while (true) {
    try {
      db.exec("PRAGMA journal_mode = WAL;");
      return;
    } catch (error) {
      if (!isBusyError(error) || Date.now() >= deadline) {
        throw error;
      }

      Atomics.wait(sleepBuffer, 0, 0, BUSY_RETRY_MS);
    }
  }
}

function runInTransaction(db, action) {
  db.exec("BEGIN IMMEDIATE;");

  try {
    const result = action();

    db.exec("COMMIT;");

    return result;
  } catch (error) {
    if (db.isTransaction) {
      db.exec("ROLLBACK;");
    }

    throw error;
  }
}

function addSessionColumns(db) {
  const existing = new Set(
    db.prepare("PRAGMA table_info(messages)").all().map((column) => column.name)
  );

  for (const column of ["session", "session_key"]) {
    if (!existing.has(column)) {
      db.exec(`ALTER TABLE messages ADD COLUMN ${column} TEXT;`);
    }
  }
}

function addReadTables(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS sessions (
      session_key TEXT PRIMARY KEY,
      sender TEXT NOT NULL,
      name TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS reads (
      message_id INTEGER NOT NULL,
      session_key TEXT NOT NULL,
      read_at TEXT NOT NULL,
      PRIMARY KEY (message_id, session_key)
    ) WITHOUT ROWID;
    CREATE TRIGGER IF NOT EXISTS delete_reads_with_message
      AFTER DELETE ON messages
      BEGIN
        DELETE FROM reads WHERE message_id = OLD.id;
      END;
  `);
}

function openDatabase(dbPath) {
  fs.mkdirSync(path.dirname(dbPath), { recursive: true });

  const db = new DatabaseSync(dbPath);

  db.exec(`PRAGMA busy_timeout = ${BUSY_TIMEOUT_MS};`);
  enableWalMode(db);
  db.exec("PRAGMA synchronous = NORMAL;");
  db.exec(`
    CREATE TABLE IF NOT EXISTS messages (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      channel TEXT NOT NULL,
      sender TEXT NOT NULL,
      content TEXT NOT NULL,
      reply_to INTEGER,
      metadata TEXT,
      created_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_messages_channel_id
      ON messages (channel, id);
  `);
  runInTransaction(db, () => {
    addSessionColumns(db);
    addReadTables(db);
  });

  return db;
}

function validateIdentifier(value, fallback, errorPrefix, fieldLabel) {
  if (value === undefined || value === null) {
    if (fallback !== undefined) {
      return fallback;
    }

    throw new Error(`${errorPrefix}: Missing ${fieldLabel}`);
  }

  if (typeof value !== "string") {
    throw new Error(`${errorPrefix}: Invalid ${fieldLabel}`);
  }

  const trimmed = value.trim();

  if (!IDENTIFIER_PATTERN.test(trimmed)) {
    throw new Error(`${errorPrefix}: Invalid ${fieldLabel}`);
  }

  return trimmed;
}

function validateNonNegativeInt(value, fallback, errorPrefix, fieldLabel) {
  if (value === undefined || value === null) {
    return fallback;
  }

  if (typeof value !== "number" || !Number.isInteger(value) || value < 0) {
    throw new Error(`${errorPrefix}: Invalid ${fieldLabel}`);
  }

  return value;
}

function validatePositiveInt(value, errorPrefix, fieldLabel) {
  if (typeof value !== "number" || !Number.isInteger(value) || value < 1) {
    throw new Error(`${errorPrefix}: Invalid ${fieldLabel}`);
  }

  return value;
}

function validateBoolean(value, fallback, errorPrefix, fieldLabel) {
  if (value === undefined || value === null) {
    return fallback;
  }

  if (typeof value !== "boolean") {
    throw new Error(`${errorPrefix}: Invalid ${fieldLabel}`);
  }

  return value;
}

function formatMessageRow(row) {
  let parsedMetadata = null;

  if (typeof row.metadata === "string" && row.metadata.length > 0) {
    try {
      parsedMetadata = JSON.parse(row.metadata);
    } catch {
      parsedMetadata = null;
    }
  }

  return {
    id: Number(row.id),
    channel: row.channel,
    sender: row.sender,
    session: row.session,
    content: row.content,
    reply_to: row.reply_to === null || row.reply_to === undefined ? null : Number(row.reply_to),
    metadata: parsedMetadata,
    created_at: row.created_at,
  };
}

function getChannelLatestId(db, channel) {
  const row = db
    .prepare("SELECT COALESCE(MAX(id), 0) AS latest_id FROM messages WHERE channel = ?")
    .get(channel);

  return row ? Number(row.latest_id) : 0;
}

function countUnread(db, channel) {
  const row = db
    .prepare(`SELECT COUNT(*) AS total FROM messages WHERE channel = ? AND ${UNREAD_CONDITION}`)
    .get(channel, SESSION_KEY, SESSION_KEY);

  return Number(row.total);
}

function saveSession(db, name) {
  db.prepare(
    `
    INSERT INTO sessions (session_key, sender, name)
    VALUES (?, ?, ?)
    ON CONFLICT (session_key) DO UPDATE SET name = excluded.name
    `
  ).run(SESSION_KEY, DEFAULT_SENDER, name);
}

function markRead(db, condition, params) {
  return runInTransaction(db, () => {
    saveSession(db, sessionName);

    const result = db
      .prepare(
        `
        INSERT INTO reads (message_id, session_key, read_at)
        SELECT id, ?, ?
        FROM messages
        WHERE ${condition} AND ${UNREAD_CONDITION}
        `
      )
      .run(SESSION_KEY, new Date().toISOString(), ...params, SESSION_KEY, SESSION_KEY);

    return Number(result.changes);
  });
}

function markReturnedMessagesRead(db, messages) {
  if (messages.length === 0) {
    return;
  }

  const ids = JSON.stringify(messages.map((message) => message.id));

  markRead(db, "id IN (SELECT value FROM json_each(?))", [ids]);
}

function takeOverReadMarks(db, name) {
  db.prepare(
    `
    WITH earlier AS (
      SELECT session_key FROM sessions WHERE sender = ? AND name = ? AND session_key != ?
    )
    INSERT OR IGNORE INTO reads (message_id, session_key, read_at)
    SELECT messages.id, ?, COALESCE(reads.read_at, messages.created_at)
    FROM messages
    LEFT JOIN reads
      ON reads.message_id = messages.id AND reads.session_key IN (SELECT session_key FROM earlier)
    WHERE messages.session_key IS NOT ?
      AND (
        reads.message_id IS NOT NULL
        OR messages.session_key IN (SELECT session_key FROM earlier)
      )
    `
  ).run(DEFAULT_SENDER, name, SESSION_KEY, SESSION_KEY, SESSION_KEY);
}

function listReaders(db, channel) {
  const rows = db
    .prepare(
      `
      SELECT
        sessions.sender AS sender,
        sessions.name AS session,
        MAX(messages.id) AS last_read_id,
        MAX(reads.read_at) AS read_at,
        (
          SELECT COUNT(*)
          FROM messages others
          WHERE others.channel = ? AND others.session_key IS NOT sessions.session_key
        ) - COUNT(*) AS unread_count
      FROM reads
      JOIN messages ON messages.id = reads.message_id
      JOIN sessions ON sessions.session_key = reads.session_key
      WHERE messages.channel = ? AND NOT (sessions.sender = ? AND sessions.name = ?)
      GROUP BY sessions.session_key
      ORDER BY read_at DESC
      `
    )
    .all(channel, channel, DEFAULT_SENDER, sessionName);

  const readers = new Map();

  for (const row of rows) {
    const identity = `${row.sender}/${row.session}`;

    if (!readers.has(identity)) {
      readers.set(identity, {
        sender: row.sender,
        session: row.session,
        last_read_id: Number(row.last_read_id),
        unread_count: Number(row.unread_count),
        read_at: row.read_at,
      });
    }
  }

  return [...readers.values()].slice(0, MAX_READERS);
}

function queryMessages(db, options) {
  const clauses = ["channel = ?", "id > ?"];
  const params = [options.channel, options.afterId];

  if (options.sender) {
    clauses.push("sender = ?");
    params.push(options.sender);
  }

  if (options.excludeSelf) {
    clauses.push("session_key IS NOT ?");
    params.push(SESSION_KEY);
  }

  if (options.unread) {
    clauses.push(UNREAD_CONDITION);
    params.push(SESSION_KEY, SESSION_KEY);
  }

  params.push(options.limit);

  const direction = options.latest ? "DESC" : "ASC";
  const sql = `
    SELECT id, channel, sender, session, content, reply_to, metadata, created_at
    FROM messages
    WHERE ${clauses.join(" AND ")}
    ORDER BY id ${direction}
    LIMIT ?
  `;

  const rows = db.prepare(sql).all(...params);

  if (options.latest) {
    rows.reverse();
  }

  return rows.map(formatMessageRow);
}

function handleSendMessage(db, args) {
  const errorPrefix = "Send Failed";

  if (!args || typeof args !== "object" || Array.isArray(args)) {
    throw new Error(`${errorPrefix}: Invalid Arguments`);
  }

  if (typeof args.content !== "string") {
    throw new Error(`${errorPrefix}: Missing Content`);
  }

  const content = args.content.trim();

  if (content.length === 0) {
    throw new Error(`${errorPrefix}: Empty Content`);
  }

  if (content.length > MAX_CONTENT_LENGTH) {
    throw new Error(`${errorPrefix}: Content Too Long`);
  }

  const channel = validateIdentifier(args.channel, DEFAULT_CHANNEL, errorPrefix, "Channel");
  const sender = validateIdentifier(args.sender, DEFAULT_SENDER, errorPrefix, "Sender");

  let replyTo = null;

  if (args.reply_to !== undefined && args.reply_to !== null) {
    replyTo = validatePositiveInt(args.reply_to, errorPrefix, "Reply Target");

    const parent = db
      .prepare("SELECT id FROM messages WHERE id = ? AND channel = ?")
      .get(replyTo, channel);

    if (!parent) {
      throw new Error(`${errorPrefix}: Reply Target Not Found`);
    }
  }

  let metadataText = null;

  if (args.metadata !== undefined && args.metadata !== null) {
    if (typeof args.metadata !== "object" || Array.isArray(args.metadata)) {
      throw new Error(`${errorPrefix}: Invalid Metadata`);
    }

    try {
      metadataText = JSON.stringify(args.metadata);
    } catch {
      throw new Error(`${errorPrefix}: Unserializable Metadata`);
    }

    if (Buffer.byteLength(metadataText, "utf8") > MAX_METADATA_BYTES) {
      throw new Error(`${errorPrefix}: Metadata Too Large`);
    }
  }

  const createdAt = new Date().toISOString();
  const result = db
    .prepare(
      `
      INSERT INTO messages (channel, sender, session, session_key, content, reply_to, metadata, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      `
    )
    .run(channel, sender, sessionName, SESSION_KEY, content, replyTo, metadataText, createdAt);

  const insertedId = Number(result.lastInsertRowid);
  const insertedRow = db
    .prepare(
      "SELECT id, channel, sender, session, content, reply_to, metadata, created_at FROM messages WHERE id = ?"
    )
    .get(insertedId);

  return {
    message: formatMessageRow(insertedRow),
  };
}

function handleReadMessages(db, args) {
  const errorPrefix = "Read Failed";
  const input = args && typeof args === "object" && !Array.isArray(args) ? args : {};

  const channel = validateIdentifier(input.channel, DEFAULT_CHANNEL, errorPrefix, "Channel");
  const afterId = validateNonNegativeInt(input.after_id, 0, errorPrefix, "After Id");
  const limit = validateNonNegativeInt(input.limit, DEFAULT_LIMIT, errorPrefix, "Limit");

  if (limit < MIN_LIMIT || limit > MAX_LIMIT) {
    throw new Error(`${errorPrefix}: Limit Out Of Range`);
  }

  const sender =
    input.sender !== undefined && input.sender !== null
      ? validateIdentifier(input.sender, undefined, errorPrefix, "Sender")
      : null;

  const excludeSelf = validateBoolean(input.exclude_self, false, errorPrefix, "Exclude Self");
  const latest = validateBoolean(input.latest, false, errorPrefix, "Latest");
  const unread = validateBoolean(input.unread, false, errorPrefix, "Unread");
  const messages = queryMessages(db, {
    channel,
    afterId,
    limit,
    latest,
    sender,
    excludeSelf,
    unread,
  });

  markReturnedMessagesRead(db, messages);

  const channelLatestId = getChannelLatestId(db, channel);
  const lastReturnedId = messages.length > 0 ? messages[messages.length - 1].id : afterId;

  return {
    channel,
    default_sender: DEFAULT_SENDER,
    session: sessionName,
    count: messages.length,
    after_id: afterId,
    last_returned_id: lastReturnedId,
    channel_latest_id: channelLatestId,
    unread_count: countUnread(db, channel),
    messages,
  };
}

function sleep(ms, signal) {
  return new Promise((resolve) => {
    if (signal.aborted) {
      resolve();
      return;
    }

    const onAbort = () => {
      clearTimeout(timer);
      resolve();
    };

    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    }, ms);

    signal.addEventListener("abort", onAbort, { once: true });
  });
}

async function handleWaitForMessage(db, args, signal) {
  const errorPrefix = "Wait Failed";
  const input = args && typeof args === "object" && !Array.isArray(args) ? args : {};

  const channel = validateIdentifier(input.channel, DEFAULT_CHANNEL, errorPrefix, "Channel");
  const fromSender =
    input.from_sender !== undefined && input.from_sender !== null
      ? validateIdentifier(input.from_sender, undefined, errorPrefix, "From Sender")
      : null;

  const excludeSelf = validateBoolean(input.exclude_self, true, errorPrefix, "Exclude Self");

  let timeoutSeconds = DEFAULT_TIMEOUT_SECONDS;

  if (input.timeout_seconds !== undefined && input.timeout_seconds !== null) {
    if (
      typeof input.timeout_seconds !== "number" ||
      !Number.isFinite(input.timeout_seconds) ||
      input.timeout_seconds < MIN_TIMEOUT_SECONDS ||
      input.timeout_seconds > MAX_TIMEOUT_SECONDS
    ) {
      throw new Error(`${errorPrefix}: Timeout Out Of Range`);
    }

    timeoutSeconds = input.timeout_seconds;
  }

  const afterId =
    input.after_id !== undefined && input.after_id !== null
      ? validateNonNegativeInt(input.after_id, 0, errorPrefix, "After Id")
      : getChannelLatestId(db, channel);

  const deadline = Date.now() + Math.round(timeoutSeconds * 1000);

  while (!signal.aborted) {
    const messages = queryMessages(db, {
      channel,
      afterId,
      limit: DEFAULT_LIMIT,
      sender: fromSender,
      excludeSelf,
    });

    if (messages.length > 0) {
      markReturnedMessagesRead(db, messages);

      return {
        timed_out: false,
        cancelled: false,
        channel,
        default_sender: DEFAULT_SENDER,
        session: sessionName,
        after_id: afterId,
        last_returned_id: messages[messages.length - 1].id,
        count: messages.length,
        unread_count: countUnread(db, channel),
        messages,
      };
    }

    const remainingMs = deadline - Date.now();

    if (remainingMs <= 0) {
      break;
    }

    await sleep(Math.min(POLL_INTERVAL_MS, remainingMs), signal);
  }

  return {
    timed_out: !signal.aborted,
    cancelled: signal.aborted,
    channel,
    default_sender: DEFAULT_SENDER,
    session: sessionName,
    after_id: afterId,
    last_returned_id: afterId,
    count: 0,
    unread_count: countUnread(db, channel),
    messages: [],
  };
}

function handleMarkRead(db, args) {
  const errorPrefix = "Mark Failed";
  const input = args && typeof args === "object" && !Array.isArray(args) ? args : {};

  const channel = validateIdentifier(input.channel, DEFAULT_CHANNEL, errorPrefix, "Channel");
  const upToId = validatePositiveInt(input.up_to_id, errorPrefix, "Up To Id");
  const markedCount = markRead(db, "channel = ? AND id <= ?", [channel, upToId]);

  return {
    channel,
    default_sender: DEFAULT_SENDER,
    session: sessionName,
    marked_count: markedCount,
    unread_count: countUnread(db, channel),
  };
}

function handleSetSessionName(db, args) {
  const input = args && typeof args === "object" && !Array.isArray(args) ? args : {};
  const name = validateIdentifier(input.name, undefined, "Rename Failed", "Session Name");

  runInTransaction(db, () => {
    saveSession(db, name);
    takeOverReadMarks(db, name);
  });

  sessionName = name;

  return {
    default_sender: DEFAULT_SENDER,
    session: sessionName,
  };
}

function handleListChannels(db) {
  const rows = db
    .prepare(
      `
      SELECT
        g.channel AS channel,
        g.message_count AS message_count,
        g.latest_id AS latest_id,
        m.sender AS last_sender,
        m.session AS last_session,
        m.created_at AS last_message_at,
        SUBSTR(m.content, 1, 120) AS last_preview
      FROM (
        SELECT
          channel,
          COUNT(*) AS message_count,
          MAX(id) AS latest_id
        FROM messages
        GROUP BY channel
      ) g
      JOIN messages m ON m.id = g.latest_id
      ORDER BY g.latest_id DESC
      `
    )
    .all();

  const channels = rows.map((row) => ({
    channel: row.channel,
    message_count: Number(row.message_count),
    latest_id: Number(row.latest_id),
    last_sender: row.last_sender,
    last_session: row.last_session,
    last_message_at: row.last_message_at,
    last_preview: row.last_preview,
    unread_count: countUnread(db, row.channel),
    readers: listReaders(db, row.channel),
  }));

  return {
    default_sender: DEFAULT_SENDER,
    session: sessionName,
    channel_count: channels.length,
    channels,
  };
}

function handleClearChannel(db, args) {
  const errorPrefix = "Clear Failed";

  if (!args || typeof args !== "object" || Array.isArray(args)) {
    throw new Error(`${errorPrefix}: Invalid Arguments`);
  }

  const channel = validateIdentifier(args.channel, undefined, errorPrefix, "Channel");

  if (args.confirm !== true) {
    throw new Error(`${errorPrefix}: Confirmation Required`);
  }

  const result = db.prepare("DELETE FROM messages WHERE channel = ?").run(channel);

  return {
    channel,
    deleted_count: Number(result.changes),
  };
}

function writeJsonLine(payload) {
  if (!process.stdout.writableEnded) {
    process.stdout.write(`${JSON.stringify(payload)}\n`);
  }
}

function sendResult(id, result) {
  writeJsonLine({
    jsonrpc: "2.0",
    id,
    result,
  });
}

function sendError(id, code, message) {
  writeJsonLine({
    jsonrpc: "2.0",
    id,
    error: {
      code,
      message,
    },
  });
}

function makeToolSuccess(data) {
  return {
    content: [
      {
        type: "text",
        text: JSON.stringify(data, null, 2),
      },
    ],
    isError: false,
  };
}

function makeToolError(message) {
  return {
    content: [
      {
        type: "text",
        text: message,
      },
    ],
    isError: true,
  };
}

function startServer() {
  const db = openDatabase(DB_PATH);
  const activeControllers = new Map();
  let shuttingDown = false;

  const shutdown = () => {
    if (shuttingDown) {
      return;
    }

    shuttingDown = true;

    for (const controller of activeControllers.values()) {
      controller.abort();
    }

    activeControllers.clear();

    try {
      db.close();
    } catch {
      process.exitCode = 1;
    }
  };

  process.on("SIGINT", () => {
    shutdown();
    process.exit(0);
  });

  process.on("SIGTERM", () => {
    shutdown();
    process.exit(0);
  });

  async function handleRequest(message) {
    const hasId = Object.prototype.hasOwnProperty.call(message, "id");
    const { id, method, params } = message;

    if (!hasId) {
      if (method === "notifications/cancelled" && params && params.requestId !== undefined) {
        const controller = activeControllers.get(String(params.requestId));

        if (controller) {
          controller.abort();
        }
      }

      return;
    }

    if (method === "initialize") {
      const requestedVersion =
        params && typeof params.protocolVersion === "string"
          ? params.protocolVersion
          : DEFAULT_PROTOCOL_VERSION;
      const protocolVersion = SUPPORTED_PROTOCOL_VERSIONS.has(requestedVersion)
        ? requestedVersion
        : DEFAULT_PROTOCOL_VERSION;

      sendResult(id, {
        protocolVersion,
        capabilities: {
          tools: {
            listChanged: false,
          },
        },
        serverInfo: {
          name: SERVER_NAME,
          version: SERVER_VERSION,
        },
      });
      return;
    }

    if (method === "ping") {
      sendResult(id, {});
      return;
    }

    if (method === "tools/list") {
      sendResult(id, {
        tools: TOOL_DEFINITIONS,
      });
      return;
    }

    if (method === "tools/call") {
      const toolName = params && typeof params.name === "string" ? params.name : "";
      const toolArgs = params && typeof params.arguments === "object" ? params.arguments : {};
      const controller = new AbortController();

      activeControllers.set(String(id), controller);

      try {
        let output;

        if (toolName === "send_message") {
          output = handleSendMessage(db, toolArgs);
        } else if (toolName === "read_messages") {
          output = handleReadMessages(db, toolArgs);
        } else if (toolName === "wait_for_message") {
          output = await handleWaitForMessage(db, toolArgs, controller.signal);
        } else if (toolName === "set_session_name") {
          output = handleSetSessionName(db, toolArgs);
        } else if (toolName === "mark_read") {
          output = handleMarkRead(db, toolArgs);
        } else if (toolName === "list_channels") {
          output = handleListChannels(db);
        } else if (toolName === "clear_channel") {
          output = handleClearChannel(db, toolArgs);
        } else {
          sendResult(id, makeToolError(`Tool Call Failed: Unknown Tool ${toolName}`));
          return;
        }

        if (!shuttingDown) {
          sendResult(id, makeToolSuccess(output));
        }
      } catch (error) {
        if (!shuttingDown) {
          const reason = error instanceof Error ? error.message : "Tool Call Failed: Unexpected Error";
          sendResult(id, makeToolError(reason));
        }
      } finally {
        activeControllers.delete(String(id));
      }

      return;
    }

    sendError(id, -32601, `Method Not Found: ${String(method)}`);
  }

  const rl = readline.createInterface({
    input: process.stdin,
    crlfDelay: Infinity,
  });

  rl.on("line", (line) => {
    const trimmed = line.trim();

    if (trimmed.length === 0) {
      return;
    }

    let parsed;

    try {
      parsed = JSON.parse(trimmed);
    } catch {
      sendError(null, -32700, "Parse Error: Invalid Json");
      return;
    }

    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      sendError(null, -32600, "Invalid Request: Expected Object");
      return;
    }

    handleRequest(parsed).catch(() => {
      if (Object.prototype.hasOwnProperty.call(parsed, "id") && !shuttingDown) {
        sendError(parsed.id, -32603, "Internal Error: Request Failed");
      }
    });
  });

  rl.on("close", () => {
    shutdown();
  });
}

startServer();
