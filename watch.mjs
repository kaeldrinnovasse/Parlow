import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";

const USAGE =
  "Usage: node watch.mjs <channel> --as <sender>/<session> [--settle <seconds>] [--db <path>]";
const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));
const IDENTIFIER_PATTERN = /^[a-zA-Z0-9._-]{1,64}$/;
const POLL_INTERVAL_MS = 1000;
const BUSY_TIMEOUT_MS = 5000;
const MAX_CONSECUTIVE_FAILURES = 30;
const DEFAULT_SETTLE_SECONDS = "10";
const MAX_SETTLE_SECONDS = 60;
const MAX_PREVIEWS = 20;
const PREVIEW_LENGTH = 160;

class WatchError extends Error {}

function parseCommandLine() {
  try {
    return parseArgs({
      allowPositionals: true,
      options: {
        as: { type: "string", default: "" },
        settle: { type: "string", default: DEFAULT_SETTLE_SECONDS },
        db: { type: "string", default: path.join(SCRIPT_DIR, "parlow.db") },
      },
    });
  } catch {
    throw new WatchError(`Invalid Arguments\n${USAGE}`);
  }
}

function readOptions() {
  const { positionals, values } = parseCommandLine();

  if (positionals.length === 0) {
    throw new WatchError(`Missing Channel\n${USAGE}`);
  }

  if (positionals.length > 1) {
    throw new WatchError(`Too Many Channels\n${USAGE}`);
  }

  const [channel] = positionals;

  if (!IDENTIFIER_PATTERN.test(channel)) {
    throw new WatchError(`Invalid Channel\n${USAGE}`);
  }

  const identity = values.as.split("/");

  if (identity.length !== 2 || !identity.every((part) => IDENTIFIER_PATTERN.test(part))) {
    throw new WatchError(`Invalid Session\n${USAGE}`);
  }

  const settleSeconds = Number(values.settle);

  if (!(settleSeconds >= 0 && settleSeconds <= MAX_SETTLE_SECONDS)) {
    throw new WatchError(`Invalid Settle Time\n${USAGE}`);
  }

  if (!fs.existsSync(values.db)) {
    throw new WatchError("Database Not Found");
  }

  return {
    channel,
    sender: identity[0],
    session: identity[1],
    settleMs: settleSeconds * 1000,
    dbPath: values.db,
  };
}

function readUnread({ channel, sender, session, dbPath }) {
  const db = new DatabaseSync(dbPath, { readOnly: true, timeout: BUSY_TIMEOUT_MS });

  try {
    const keys = db
      .prepare("SELECT session_key FROM sessions WHERE sender = ? AND name = ?")
      .all(sender, session)
      .map((row) => row.session_key);

    if (keys.length === 0) {
      throw new WatchError(
        `Unknown Session ${sender}/${session}\nName the session with set_session_name, then start the watch with that name.`
      );
    }

    return db
      .prepare(
        `
        WITH own AS (SELECT value AS session_key FROM json_each(?))
        SELECT id, sender, session, content
        FROM messages
        WHERE channel = ?
          AND NOT EXISTS (SELECT 1 FROM own WHERE own.session_key = messages.session_key)
          AND NOT EXISTS (
            SELECT 1
            FROM reads
            JOIN own ON own.session_key = reads.session_key
            WHERE reads.message_id = messages.id
          )
        ORDER BY id
        `
      )
      .all(JSON.stringify(keys), channel);
  } finally {
    db.close();
  }
}

function formatPreview(message) {
  const author = message.session ? `${message.sender}/${message.session}` : message.sender;
  const text = message.content.replace(/[\s\p{Cc}]+/gu, " ");
  const preview = [...text].slice(0, PREVIEW_LENGTH).join("");

  return `${message.id} ${author}: ${preview}`;
}

function isParentRunning() {
  try {
    process.kill(process.ppid, 0);
    return true;
  } catch (error) {
    return error.code === "EPERM";
  }
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function watch(options) {
  let failures = 0;

  while (isParentRunning()) {
    try {
      let unread = readUnread(options);

      if (unread.length > 0) {
        await sleep(options.settleMs);
        unread = readUnread(options);
      }

      failures = 0;

      if (unread.length > 0) {
        return unread;
      }
    } catch (error) {
      failures += 1;

      if (error instanceof WatchError || failures >= MAX_CONSECUTIVE_FAILURES) {
        throw error;
      }
    }

    await sleep(POLL_INTERVAL_MS);
  }

  throw new WatchError("Parent Process Closed");
}

try {
  const options = readOptions();
  const unread = await watch(options);

  console.log(
    [
      `${unread.length} unread in ${options.channel} for ${options.sender}/${options.session}`,
      ...unread.slice(-MAX_PREVIEWS).map(formatPreview),
      `Read them with read_messages: channel ${options.channel}, unread true`,
    ].join("\n")
  );
} catch (error) {
  console.error(`Watch Failed: ${error.message}`);
  process.exitCode = 1;
}
