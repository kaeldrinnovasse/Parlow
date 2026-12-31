import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import readline from "node:readline";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));
const SERVER_PATH = path.join(SCRIPT_DIR, "server.mjs");
const WATCH_PATH = path.join(SCRIPT_DIR, "watch.mjs");

class McpTestClient {
  constructor(sender, dbPath) {
    this.nextId = 1;
    this.pending = new Map();
    this.stderrChunks = [];
    this.proc = spawn(process.execPath, [SERVER_PATH], {
      env: {
        ...process.env,
        PARLOW_DEFAULT_SENDER: sender,
        PARLOW_DB_PATH: dbPath,
      },
      stdio: ["pipe", "pipe", "pipe"],
    });

    this.proc.stderr.on("data", (chunk) => {
      this.stderrChunks.push(chunk.toString("utf8"));
    });

    const rl = readline.createInterface({
      input: this.proc.stdout,
      crlfDelay: Infinity,
    });

    rl.on("line", (line) => {
      const trimmed = line.trim();

      if (trimmed.length === 0) {
        return;
      }

      const payload = JSON.parse(trimmed);

      if (payload.id !== undefined && this.pending.has(payload.id)) {
        const entry = this.pending.get(payload.id);
        this.pending.delete(payload.id);
        entry.resolve(payload);
      }
    });
  }

  request(method, params = {}) {
    const id = this.nextId++;

    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`Request Timeout: ${method}`));
      }, 10000);

      this.pending.set(id, {
        resolve: (value) => {
          clearTimeout(timer);
          resolve(value);
        },
      });

      this.proc.stdin.write(
        `${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`
      );
    });
  }

  notify(method, params = {}) {
    this.proc.stdin.write(
      `${JSON.stringify({ jsonrpc: "2.0", method, params })}\n`
    );
  }

  async callTool(name, args = {}) {
    const response = await this.request("tools/call", {
      name,
      arguments: args,
    });

    assert.equal(response.error, undefined, `Unexpected RPC Error: ${JSON.stringify(response.error)}`);

    const text = response.result.content[0].text;

    return {
      isError: Boolean(response.result.isError),
      text,
      data: response.result.isError ? null : JSON.parse(text),
    };
  }

  async close() {
    this.proc.stdin.end();

    await new Promise((resolve) => {
      const timer = setTimeout(() => {
        this.proc.kill();
        resolve();
      }, 3000);

      this.proc.once("exit", () => {
        clearTimeout(timer);
        resolve();
      });
    });
  }
}

async function runTests() {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "parlow-test-"));
  const dbPath = path.join(tempDir, "parlow.db");
  const antigravity = new McpTestClient("antigravity", dbPath);
  const claude = new McpTestClient("claude", dbPath);

  try {
    const initA = await antigravity.request("initialize", {
      protocolVersion: "2025-03-26",
      capabilities: {},
      clientInfo: { name: "test-antigravity", version: "1.0.0" },
    });
    const initB = await claude.request("initialize", {
      protocolVersion: "2024-11-05",
      capabilities: {},
      clientInfo: { name: "test-claude", version: "1.0.0" },
    });

    assert.equal(initA.result.protocolVersion, "2025-03-26");
    assert.equal(initB.result.protocolVersion, "2024-11-05");
    assert.equal(initA.result.serverInfo.name, "parlow");

    antigravity.notify("notifications/initialized");
    claude.notify("notifications/initialized");

    const toolsRes = await antigravity.request("tools/list");
    const toolNames = toolsRes.result.tools.map((t) => t.name).sort();

    assert.deepEqual(toolNames, [
      "clear_channel",
      "list_channels",
      "mark_read",
      "read_messages",
      "send_message",
      "set_session_name",
      "wait_for_message",
    ]);

    const sentFromA = await antigravity.callTool("send_message", {
      channel: "design-review",
      content: "Hello Claude, can you review the API schema?",
      metadata: { priority: "high" },
    });

    assert.equal(sentFromA.isError, false);
    assert.equal(sentFromA.data.message.sender, "antigravity");
    assert.equal(sentFromA.data.message.channel, "design-review");
    assert.deepEqual(sentFromA.data.message.metadata, { priority: "high" });

    const firstId = sentFromA.data.message.id;

    const readByB = await claude.callTool("read_messages", {
      channel: "design-review",
      after_id: 0,
    });

    assert.equal(readByB.isError, false);
    assert.equal(readByB.data.count, 1);
    assert.equal(readByB.data.messages[0].id, firstId);
    assert.equal(readByB.data.messages[0].sender, "antigravity");

    const waitPromise = antigravity.callTool("wait_for_message", {
      channel: "design-review",
      after_id: firstId,
      timeout_seconds: 5,
    });

    await new Promise((resolve) => setTimeout(resolve, 350));

    const replyFromB = await claude.callTool("send_message", {
      channel: "design-review",
      content: "Looks good. Add a unique constraint on email.",
      reply_to: firstId,
    });

    assert.equal(replyFromB.isError, false);
    assert.equal(replyFromB.data.message.sender, "claude");
    assert.equal(replyFromB.data.message.reply_to, firstId);

    const waitedByA = await waitPromise;

    assert.equal(waitedByA.isError, false);
    assert.equal(waitedByA.data.timed_out, false);
    assert.equal(waitedByA.data.count, 1);
    assert.equal(waitedByA.data.messages[0].sender, "claude");
    assert.equal(waitedByA.data.messages[0].reply_to, firstId);

    const concurrentSends = [];

    for (let index = 0; index < 10; index += 1) {
      concurrentSends.push(
        antigravity.callTool("send_message", {
          channel: "stress",
          content: `A-${index}`,
        }),
        claude.callTool("send_message", {
          channel: "stress",
          content: `B-${index}`,
        })
      );
    }

    const concurrentResults = await Promise.all(concurrentSends);

    for (const res of concurrentResults) {
      assert.equal(res.isError, false);
    }

    const stressRead = await antigravity.callTool("read_messages", {
      channel: "stress",
      limit: 50,
    });

    assert.equal(stressRead.data.count, 20);

    const channels = await claude.callTool("list_channels");

    assert.equal(channels.isError, false, channels.text);

    const channelNames = channels.data.channels.map((c) => c.channel).sort();

    assert.deepEqual(channelNames, ["design-review", "stress"]);

    const invalidClear = await antigravity.callTool("clear_channel", {
      channel: "stress",
      confirm: false,
    });

    assert.equal(invalidClear.isError, true);
    assert.equal(invalidClear.text, "Clear Failed: Confirmation Required");

    const validClear = await antigravity.callTool("clear_channel", {
      channel: "stress",
      confirm: true,
    });

    assert.equal(validClear.isError, false);
    assert.equal(validClear.data.deleted_count, 20);

    const emptySend = await antigravity.callTool("send_message", {
      content: "   ",
    });

    assert.equal(emptySend.isError, true);
    assert.equal(emptySend.text, "Send Failed: Empty Content");

    const waitTimeout = await claude.callTool("wait_for_message", {
      channel: "design-review",
      timeout_seconds: 1,
    });

    assert.equal(waitTimeout.isError, false);
    assert.equal(waitTimeout.data.timed_out, true);
    assert.equal(waitTimeout.data.count, 0);

    assert.equal(antigravity.stderrChunks.join(""), "");
    assert.equal(claude.stderrChunks.join(""), "");
  } finally {
    await antigravity.close();
    await claude.close();
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
}

async function runLatestReadTests() {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "parlow-test-"));
  const dbPath = path.join(tempDir, "parlow.db");
  const codex = new McpTestClient("codex", dbPath);
  const claude = new McpTestClient("claude", dbPath);

  const readIds = async (args) => {
    const result = await claude.callTool("read_messages", { channel: "long", ...args });

    assert.equal(result.isError, false, result.text);

    return result.data.messages.map((message) => message.id);
  };

  try {
    const allIds = [];
    const codexIds = [];

    for (let index = 0; index < 60; index += 1) {
      const fromCodex = index % 2 === 0;
      const sent = await (fromCodex ? codex : claude).callTool("send_message", {
        channel: "long",
        content: `Message ${index}`,
      });

      assert.equal(sent.isError, false, sent.text);
      allIds.push(sent.data.message.id);

      if (fromCodex) {
        codexIds.push(sent.data.message.id);
      }

      await codex.callTool("send_message", { channel: "other", content: `Noise ${index}` });
    }

    const newest = await claude.callTool("read_messages", {
      channel: "long",
      latest: true,
      limit: 3,
    });

    assert.equal(newest.isError, false, newest.text);
    assert.deepEqual(
      newest.data.messages.map((message) => message.content),
      ["Message 57", "Message 58", "Message 59"]
    );
    assert.equal(newest.data.last_returned_id, allIds.at(-1));
    assert.equal(newest.data.channel_latest_id, allIds.at(-1));

    assert.deepEqual(await readIds({ latest: true }), allIds.slice(-50));
    assert.deepEqual(await readIds({ latest: true, limit: 1 }), allIds.slice(-1));
    assert.deepEqual(await readIds({ latest: true, limit: 200 }), allIds);

    assert.deepEqual(await readIds({}), allIds.slice(0, 50));
    assert.deepEqual(await readIds({ latest: false, limit: 3 }), allIds.slice(0, 3));

    assert.deepEqual(
      await readIds({ latest: true, after_id: allIds.at(-3), limit: 10 }),
      allIds.slice(-2)
    );
    assert.deepEqual(await readIds({ latest: true, after_id: allIds.at(-1) }), []);

    assert.deepEqual(
      await readIds({ latest: true, sender: "codex", limit: 4 }),
      codexIds.slice(-4)
    );
    assert.deepEqual(
      await readIds({ latest: true, exclude_self: true, limit: 4 }),
      codexIds.slice(-4)
    );

    const empty = await claude.callTool("read_messages", { channel: "nothing", latest: true });

    assert.equal(empty.isError, false, empty.text);
    assert.equal(empty.data.count, 0);
    assert.equal(empty.data.last_returned_id, 0);

    for (const invalidValue of ["true", 1, []]) {
      const invalid = await claude.callTool("read_messages", {
        channel: "long",
        latest: invalidValue,
      });

      assert.equal(invalid.isError, true);
      assert.equal(invalid.text, "Read Failed: Invalid Latest");
    }

    const waitPromise = claude.callTool("wait_for_message", {
      channel: "long",
      after_id: newest.data.last_returned_id,
      timeout_seconds: 5,
    });
    const followUp = await codex.callTool("send_message", {
      channel: "long",
      content: "Message 60",
    });
    const waited = await waitPromise;

    assert.deepEqual(
      waited.data.messages.map((message) => message.id),
      [followUp.data.message.id]
    );

    const toolsRes = await claude.request("tools/list");
    const readTool = toolsRes.result.tools.find((tool) => tool.name === "read_messages");

    assert.equal(readTool.inputSchema.properties.latest.type, "boolean");

    assert.equal(codex.stderrChunks.join(""), "");
    assert.equal(claude.stderrChunks.join(""), "");
  } finally {
    await codex.close();
    await claude.close();
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
}

async function runLockedStartTests(lockSql) {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "parlow-test-"));
  const dbPath = path.join(tempDir, "parlow.db");
  const holder = new DatabaseSync(dbPath, { timeout: 5000 });

  holder.exec("CREATE TABLE placeholder (id INTEGER);");
  holder.exec(lockSql);

  const claude = new McpTestClient("claude", dbPath);

  try {
    await new Promise((resolve) => setTimeout(resolve, 1000));

    assert.equal(claude.proc.exitCode, null, claude.stderrChunks.join(""));

    holder.exec("COMMIT;");

    const sent = await claude.callTool("send_message", { content: "Started" });

    assert.equal(sent.isError, false, sent.text);
    assert.equal(claude.stderrChunks.join(""), "");
  } finally {
    holder.close();
    await claude.close();
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
}

async function runSessionTests() {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "parlow-test-"));
  const dbPath = path.join(tempDir, "parlow.db");
  const first = new McpTestClient("claude", dbPath);
  const second = new McpTestClient("claude", dbPath);
  const codex = new McpTestClient("codex", dbPath);
  const channel = "sessions";

  const send = async (client, content, extra = {}) => {
    const sent = await client.callTool("send_message", { channel, content, ...extra });

    assert.equal(sent.isError, false, sent.text);

    return sent.data.message;
  };

  const contentsOf = (result) => result.data.messages.map((message) => message.content);

  try {
    const firstName = (await first.callTool("list_channels")).data.session;
    const secondName = (await second.callTool("list_channels")).data.session;

    assert.match(firstName, /^[a-zA-Z0-9._-]{1,64}$/);
    assert.match(secondName, /^[a-zA-Z0-9._-]{1,64}$/);
    assert.notEqual(firstName, secondName);

    const secondWaits = second.callTool("wait_for_message", { channel, after_id: 0, timeout_seconds: 5 });
    const fromFirst = await send(first, "first to second");
    const heardBySecond = await secondWaits;

    assert.equal(fromFirst.sender, "claude");
    assert.equal(fromFirst.session, firstName);
    assert.deepEqual(contentsOf(heardBySecond), ["first to second"]);
    assert.equal(heardBySecond.data.messages[0].session, firstName);
    assert.equal(heardBySecond.data.session, secondName);

    for (const extra of [{}, { from_sender: "claude" }]) {
      const ownOnly = await first.callTool("wait_for_message", {
        channel,
        after_id: 0,
        timeout_seconds: 1,
        ...extra,
      });

      assert.equal(ownOnly.data.timed_out, true);
      assert.equal(ownOnly.data.count, 0);
    }

    const firstWaits = first.callTool("wait_for_message", {
      channel,
      after_id: 0,
      from_sender: "claude",
      timeout_seconds: 5,
    });

    await send(second, "second to first");
    assert.deepEqual(contentsOf(await firstWaits), ["second to first"]);

    const includingSelf = await first.callTool("wait_for_message", {
      channel,
      after_id: 0,
      exclude_self: false,
      timeout_seconds: 1,
    });

    assert.deepEqual(contentsOf(includingSelf), ["first to second", "second to first"]);

    const renamed = await first.callTool("set_session_name", { name: " film " });

    assert.equal(renamed.isError, false, renamed.text);
    assert.deepEqual(renamed.data, { default_sender: "claude", session: "film" });
    assert.equal((await send(first, "after rename")).session, "film");
    assert.equal((await second.callTool("list_channels")).data.session, secondName);

    const sameName = await second.callTool("set_session_name", { name: "film" });

    assert.equal(sameName.isError, false, sameName.text);
    await send(second, "same name");
    await send(first, "other sender", { sender: "guest" });
    await send(codex, "from codex");

    const readByFirst = await first.callTool("read_messages", { channel, exclude_self: true });

    assert.deepEqual(contentsOf(readByFirst), ["second to first", "same name", "from codex"]);
    assert.equal(readByFirst.data.session, "film");

    const everything = await codex.callTool("read_messages", { channel });

    assert.deepEqual(
      everything.data.messages.map((message) => [message.sender, message.session]).slice(0, 5),
      [
        ["claude", firstName],
        ["claude", secondName],
        ["claude", "film"],
        ["claude", "film"],
        ["guest", "film"],
      ]
    );
    assert.equal("session_key" in everything.data.messages[0], false);

    const channels = await first.callTool("list_channels");

    assert.equal(channels.data.channels[0].last_sender, "codex");
    assert.equal(channels.data.channels[0].last_session, (await codex.callTool("list_channels")).data.session);

    for (const name of ["", "   ", "café name", "a".repeat(65), 5, {}]) {
      const invalid = await first.callTool("set_session_name", { name });

      assert.equal(invalid.isError, true);
      assert.equal(invalid.text, "Rename Failed: Invalid Session Name");
    }

    const missing = await first.callTool("set_session_name", {});

    assert.equal(missing.isError, true);
    assert.equal(missing.text, "Rename Failed: Missing Session Name");
    assert.equal((await first.callTool("list_channels")).data.session, "film");

    for (const client of [first, second, codex]) {
      assert.equal(client.stderrChunks.join(""), "");
    }
  } finally {
    await Promise.all([first.close(), second.close(), codex.close()]);
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
}

async function runUpgradeTests() {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "parlow-test-"));
  const dbPath = path.join(tempDir, "parlow.db");
  const oldBuild = new DatabaseSync(dbPath, { timeout: 5000 });
  const insertSql =
    "INSERT INTO messages (channel, sender, content, reply_to, metadata, created_at) VALUES (?, ?, ?, ?, ?, ?)";

  oldBuild.exec(`
    PRAGMA journal_mode = WAL;
    CREATE TABLE messages (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      channel TEXT NOT NULL,
      sender TEXT NOT NULL,
      content TEXT NOT NULL,
      reply_to INTEGER,
      metadata TEXT,
      created_at TEXT NOT NULL
    );
  `);

  const insertOld = oldBuild.prepare(insertSql);

  insertOld.run("history", "claude", "before upgrade", null, '{"kept":true}', "2026-12-31T00:00:00.000Z");

  const clients = Array.from({ length: 5 }, () => new McpTestClient("claude", dbPath));

  try {
    const reads = await Promise.all(
      clients.map((client) =>
        client.callTool("read_messages", { channel: "history", exclude_self: true })
      )
    );

    for (const read of reads) {
      assert.equal(read.isError, false, read.text);
      assert.deepEqual(read.data.messages, [
        {
          id: 1,
          channel: "history",
          sender: "claude",
          session: null,
          content: "before upgrade",
          reply_to: null,
          metadata: { kept: true },
          created_at: "2026-12-31T00:00:00.000Z",
        },
      ]);
    }

    const waiting = clients[0].callTool("wait_for_message", { channel: "history", timeout_seconds: 5 });

    await new Promise((resolve) => setTimeout(resolve, 350));
    insertOld.run("history", "claude", "from an old build", null, null, "2026-12-31T00:00:01.000Z");

    const heard = await waiting;

    assert.deepEqual(
      heard.data.messages.map((message) => [message.content, message.session]),
      [["from an old build", null]]
    );

    const columns = oldBuild.prepare("PRAGMA table_info(messages)").all().map((column) => column.name);

    assert.equal(new Set(columns).size, columns.length);

    for (const client of clients) {
      assert.equal(client.stderrChunks.join(""), "");
    }
  } finally {
    oldBuild.close();
    await Promise.all(clients.map((client) => client.close()));
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
}

async function withClients(senders, run) {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "parlow-test-"));
  const dbPath = path.join(tempDir, "parlow.db");
  const clients = [];

  const open = (sender) => {
    const client = new McpTestClient(sender, dbPath);

    clients.push(client);

    return client;
  };

  try {
    await run(senders.map(open), { dbPath, open });

    for (const client of clients) {
      assert.equal(client.stderrChunks.join(""), "");
    }
  } finally {
    await Promise.all(clients.map((client) => client.close()));
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
}

async function call(client, name, args) {
  const result = await client.callTool(name, args);

  assert.equal(result.isError, false, result.text);

  return result.data;
}

async function sendAll(client, channel, contents) {
  const ids = [];

  for (const content of contents) {
    ids.push((await call(client, "send_message", { channel, content })).message.id);
  }

  return ids;
}

async function channelInfo(client, channel) {
  return (await call(client, "list_channels")).channels.find((entry) => entry.channel === channel);
}

const contentsIn = (data) => data.messages.map((message) => message.content);

async function runUnreadCountTests() {
  await withClients(["claude", "codex", "antigravity"], async ([claude, codex, antigravity]) => {
    const channel = "unread";
    const ids = await sendAll(claude, channel, ["one", "two", "three"]);

    assert.equal((await channelInfo(claude, channel)).unread_count, 0);
    assert.deepEqual((await channelInfo(claude, channel)).readers, []);
    assert.equal((await channelInfo(codex, channel)).unread_count, 3);

    const firstRead = await call(codex, "read_messages", { channel, limit: 2 });

    assert.deepEqual(contentsIn(firstRead), ["one", "two"]);
    assert.equal(firstRead.unread_count, 1);

    const { readers } = await channelInfo(claude, channel);

    assert.equal(readers.length, 1);
    assert.equal(readers[0].sender, "codex");
    assert.equal(readers[0].session, firstRead.session);
    assert.equal(readers[0].last_read_id, ids[1]);
    assert.equal(readers[0].unread_count, 1);
    assert.ok(!Number.isNaN(Date.parse(readers[0].read_at)));
    assert.deepEqual((await channelInfo(codex, channel)).readers, []);

    const rest = await call(codex, "read_messages", { channel, unread: true });

    assert.deepEqual(contentsIn(rest), ["three"]);
    assert.equal(rest.unread_count, 0);
    assert.deepEqual(contentsIn(await call(codex, "read_messages", { channel, unread: true })), []);
    assert.equal((await call(codex, "read_messages", { channel })).count, 3);

    await sendAll(antigravity, channel, ["hidden by the filter"]);
    await sendAll(claude, channel, ["wanted"]);

    const filtered = await call(codex, "read_messages", { channel, unread: true, sender: "claude" });

    assert.deepEqual(contentsIn(filtered), ["wanted"]);
    assert.equal(filtered.unread_count, 1);
    assert.deepEqual(contentsIn(await call(codex, "read_messages", { channel, unread: true })), [
      "hidden by the filter",
    ]);

    await sendAll(codex, channel, ["own message"]);
    assert.equal((await channelInfo(codex, channel)).unread_count, 0);
    await call(codex, "read_messages", { channel, limit: 200 });
    assert.equal((await channelInfo(claude, channel)).readers[0].unread_count, 0);

    for (const unread of ["true", 1]) {
      const invalid = await codex.callTool("read_messages", { channel, unread });

      assert.equal(invalid.text, "Read Failed: Invalid Unread");
    }
  });
}

async function runSkipAndWaitTests() {
  await withClients(["claude", "codex"], async ([claude, codex]) => {
    const channel = "backlog";
    const ids = await sendAll(claude, channel, ["1", "2", "3", "4", "5"]);
    const newest = await call(codex, "read_messages", { channel, latest: true, limit: 1 });

    assert.deepEqual(contentsIn(newest), ["5"]);
    assert.equal(newest.unread_count, 4);

    await sendAll(claude, channel, ["6"]);

    const marked = await call(codex, "mark_read", { channel, up_to_id: newest.last_returned_id });

    assert.equal(marked.channel, channel);
    assert.equal(marked.marked_count, 4);
    assert.equal(marked.unread_count, 1);
    assert.equal(
      (await call(codex, "mark_read", { channel, up_to_id: ids.at(-1) })).marked_count,
      0
    );

    const missed = await call(codex, "wait_for_message", { channel, timeout_seconds: 1 });

    assert.equal(missed.timed_out, true);
    assert.equal(missed.unread_count, 1);
    assert.deepEqual(contentsIn(await call(codex, "read_messages", { channel, unread: true })), ["6"]);

    const waiting = call(codex, "wait_for_message", {
      channel,
      after_id: (await channelInfo(codex, channel)).latest_id,
      timeout_seconds: 5,
    });

    await sendAll(claude, channel, ["7"]);

    const heard = await waiting;

    assert.deepEqual(contentsIn(heard), ["7"]);
    assert.equal(heard.unread_count, 0);
    assert.equal((await channelInfo(claude, channel)).readers[0].last_read_id, heard.last_returned_id);

    assert.equal((await call(codex, "mark_read", { channel, up_to_id: 999999 })).marked_count, 0);
    assert.equal((await call(codex, "mark_read", { channel: "none", up_to_id: 5 })).marked_count, 0);

    for (const args of [{ channel }, { channel, up_to_id: 0 }, { channel, up_to_id: "3" }]) {
      const invalid = await codex.callTool("mark_read", args);

      assert.equal(invalid.isError, true);
      assert.equal(invalid.text, "Mark Failed: Invalid Up To Id");
    }
  });
}

async function runReadIdentityTests() {
  await withClients(["codex", "claude"], async ([codex, earlier], { open }) => {
    const channel = "resume";

    await call(earlier, "set_session_name", { name: "film" });
    await sendAll(codex, channel, ["read before restart"]);
    await sendAll(earlier, channel, ["sent before restart"]);
    await call(earlier, "read_messages", { channel });
    await sendAll(codex, channel, ["arrived later"]);
    await earlier.close();

    const later = open("claude");

    assert.equal((await channelInfo(later, channel)).unread_count, 3);
    await call(later, "set_session_name", { name: "film" });
    assert.equal((await channelInfo(later, channel)).unread_count, 1);
    assert.deepEqual((await channelInfo(later, channel)).readers, []);
    assert.deepEqual(contentsIn(await call(later, "read_messages", { channel, unread: true })), [
      "arrived later",
    ]);

    const { readers } = await channelInfo(codex, channel);

    assert.deepEqual(
      readers.map((reader) => [reader.sender, reader.session, reader.unread_count]),
      [["claude", "film", 0]]
    );

    const otherClient = open("antigravity");

    await call(otherClient, "set_session_name", { name: "film" });
    assert.equal((await channelInfo(otherClient, channel)).unread_count, 3);

    const twin = open("claude");

    await call(twin, "set_session_name", { name: "film" });
    await sendAll(codex, channel, ["for both"]);
    await call(twin, "read_messages", { channel, unread: true });
    assert.equal((await channelInfo(later, channel)).unread_count, 1);
  });
}

async function runReadCleanupTests() {
  await withClients(["claude", "codex"], async ([claude, codex], { dbPath }) => {
    await sendAll(claude, "gone", ["a", "b"]);
    await sendAll(claude, "gone-by-old-build", ["c"]);
    await sendAll(claude, "kept", ["d"]);

    for (const channel of ["gone", "gone-by-old-build", "kept"]) {
      await call(codex, "read_messages", { channel });
    }

    const db = new DatabaseSync(dbPath, { timeout: 5000 });
    const readCount = () => db.prepare("SELECT COUNT(*) AS total FROM reads").get().total;

    try {
      assert.equal(readCount(), 4);
      assert.equal(
        (await call(claude, "clear_channel", { channel: "gone", confirm: true })).deleted_count,
        2
      );
      assert.equal(readCount(), 2);
      db.prepare("DELETE FROM messages WHERE channel = ?").run("gone-by-old-build");
      assert.equal(readCount(), 1);

      const keptId = (await channelInfo(claude, "kept")).latest_id;

      for (let index = 0; index < 12; index += 1) {
        const second = String(index).padStart(2, "0");

        db.prepare("INSERT INTO sessions VALUES (?, 'guest', ?)").run(`key-${index}`, `s${index}`);
        db.prepare("INSERT INTO reads VALUES (?, ?, ?)").run(
          keptId,
          `key-${index}`,
          `2999-01-01T00:00:${second}.000Z`
        );
      }

      const { readers } = await channelInfo(claude, "kept");

      assert.deepEqual(
        readers.map((reader) => reader.session),
        ["s11", "s10", "s9", "s8", "s7", "s6", "s5", "s4", "s3", "s2"]
      );
    } finally {
      db.close();
    }
  });
}

function startWatch(args) {
  const proc = spawn(process.execPath, [WATCH_PATH, ...args], { stdio: ["ignore", "pipe", "pipe"] });
  const output = { stdout: "", stderr: "" };

  proc.stdout.on("data", (chunk) => {
    output.stdout += chunk.toString("utf8");
  });
  proc.stderr.on("data", (chunk) => {
    output.stderr += chunk.toString("utf8");
  });

  const done = new Promise((resolve) => {
    const timer = setTimeout(() => proc.kill(), 10000);

    proc.once("close", (code) => {
      clearTimeout(timer);
      resolve({ code, ...output });
    });
  });

  return { proc, done };
}

const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function runWatchTests() {
  await withClients(["claude", "claude", "codex"], async ([claude, other, codex], { dbPath }) => {
    const channel = "watched";
    const watchArgs = [channel, "--as", "claude/film", "--db", dbPath, "--settle", "1"];

    await call(claude, "set_session_name", { name: "film" });

    const watch = startWatch(watchArgs);

    await sendAll(claude, channel, ["own message"]);
    await sendAll(codex, "elsewhere", ["other channel"]);
    await pause(2500);
    assert.equal(watch.proc.exitCode, null);

    const longText = `first line\n\tsecond \u001b[31mline ${"😀".repeat(200)}`;
    const [firstId] = await sendAll(codex, channel, [longText]);
    const [secondId] = await sendAll(other, channel, ["from another claude"]);
    const { code, stdout, stderr } = await watch.done;
    const lines = stdout.trimEnd().split("\n");
    const otherName = (await call(other, "list_channels")).session;

    assert.equal(code, 0, stderr);
    assert.equal(stderr, "");
    assert.equal(lines.length, 4);
    assert.equal(lines[0], `2 unread in ${channel} for claude/film`);
    assert.match(lines[1], new RegExp(`^${firstId} codex/[0-9a-f]{6}: first line second \\[31mline 😀+$`, "u"));
    assert.equal([...lines[1].slice(lines[1].indexOf(": ") + 2)].length, 160);
    assert.equal(lines[2], `${secondId} claude/${otherName}: from another claude`);
    assert.match(lines[3], /read_messages/);
    assert.equal((await channelInfo(claude, channel)).unread_count, 2);

    const already = await startWatch(watchArgs).done;

    assert.equal(already.code, 0, already.stderr);
    assert.match(already.stdout, /^2 unread/);

    await call(claude, "read_messages", { channel, unread: true });

    const quiet = startWatch(watchArgs);

    await pause(1800);
    assert.equal(quiet.proc.exitCode, null);

    await sendAll(codex, channel, ["read before the pause ends"]);
    await call(claude, "wait_for_message", { channel, after_id: secondId, timeout_seconds: 5 });
    await pause(2500);
    assert.equal(quiet.proc.exitCode, null);

    await sendAll(codex, channel, Array.from({ length: 25 }, (_, index) => `burst ${index}`));

    const burst = await quiet.done;
    const burstLines = burst.stdout.trimEnd().split("\n");

    assert.equal(burst.code, 0, burst.stderr);
    assert.match(burstLines[0], /^\d+ unread/);
    assert.equal(burstLines.length, 22);
    assert.match(burstLines.at(-2), /: burst \d+$/);
  });
}

async function runWatchFailureTests() {
  await withClients(["claude"], async ([claude], { dbPath }) => {
    await call(claude, "set_session_name", { name: "film" });

    const identity = ["--as", "claude/film"];
    const database = ["--db", dbPath];
    const missingPath = `${dbPath}.missing`;
    const cases = [
      [[...identity, ...database], "Watch Failed: Missing Channel"],
      [["two", "channels", ...identity, ...database], "Watch Failed: Too Many Channels"],
      [["café", ...identity, ...database], "Watch Failed: Invalid Channel"],
      [["room", ...database], "Watch Failed: Invalid Session"],
      [["room", "--as", "film", ...database], "Watch Failed: Invalid Session"],
      [["room", "--as", "claude/film/x", ...database], "Watch Failed: Invalid Session"],
      [["room", ...identity, ...database, "--settle", "soon"], "Watch Failed: Invalid Settle Time"],
      [["room", ...identity, ...database, "--settle", "-1"], "Watch Failed: Invalid Arguments"],
      [["room", ...identity, ...database, "--unknown"], "Watch Failed: Invalid Arguments"],
      [["room", "--as", "claude/nobody", ...database], "Watch Failed: Unknown Session claude/nobody"],
      [["room", "--as", "codex/film", ...database], "Watch Failed: Unknown Session codex/film"],
      [["room", ...identity, "--db", missingPath], "Watch Failed: Database Not Found"],
    ];
    const results = await Promise.all(cases.map(([args]) => startWatch(args).done));

    results.forEach((result, index) => {
      assert.equal(result.code, 1, cases[index][1]);
      assert.equal(result.stderr.split("\n")[0], cases[index][1]);
      assert.equal(result.stdout, "");
    });
    assert.equal(fs.existsSync(missingPath), false);

    const renamed = startWatch(["room", ...identity, ...database]);

    await pause(1500);
    await call(claude, "set_session_name", { name: "song" });
    assert.match((await renamed.done).stderr, /^Watch Failed: Unknown Session claude\/film/);
  });
}

async function runWatchParentTests() {
  await withClients(["claude"], async ([claude], { dbPath }) => {
    await call(claude, "set_session_name", { name: "film" });

    const launcher = `
      const { spawn } = require("node:child_process");
      const child = spawn(process.execPath, ${JSON.stringify([
        WATCH_PATH,
        "room",
        "--as",
        "claude/film",
        "--db",
        dbPath,
      ])}, { stdio: "ignore", detached: true });
      child.unref();
      console.log(child.pid);
      setInterval(() => {}, 1000);
    `;
    const parent = spawn(process.execPath, ["-e", launcher], { stdio: ["ignore", "pipe", "inherit"] });
    const watchPid = await new Promise((resolve) => {
      parent.stdout.once("data", (chunk) => resolve(Number(chunk.toString("utf8"))));
    });
    const isRunning = () => {
      try {
        process.kill(watchPid, 0);
        return true;
      } catch {
        return false;
      }
    };

    await pause(1800);
    assert.equal(isRunning(), true);
    parent.kill();

    for (let attempt = 0; attempt < 25 && isRunning(); attempt += 1) {
      await pause(200);
    }

    const leftRunning = isRunning();

    if (leftRunning) {
      process.kill(watchPid);
    }

    assert.equal(leftRunning, false);

    const tools = (await claude.request("tools/list")).result.tools;
    const { description } = tools.find((tool) => tool.name === "wait_for_message");
    const scriptPath = description.match(/node "([^"]+watch\.mjs)"/)[1];

    assert.equal(path.resolve(scriptPath), WATCH_PATH);
    assert.ok(description.includes("--as claude/<session>"));
    assert.ok(description.includes(`--db "${dbPath.split(path.sep).join("/")}"`));
  });
}

const TEST_GROUPS = {
  messages: runTests,
  latest: runLatestReadTests,
  locks: async () => {
    await runLockedStartTests("BEGIN EXCLUSIVE;");
    await runLockedStartTests("BEGIN IMMEDIATE;");
  },
  sessions: runSessionTests,
  upgrade: runUpgradeTests,
  unread: runUnreadCountTests,
  skip: runSkipAndWaitTests,
  resume: runReadIdentityTests,
  cleanup: runReadCleanupTests,
  watch: runWatchTests,
  "watch-errors": runWatchFailureTests,
  "watch-parent": runWatchParentTests,
};

async function runAll() {
  const selected = process.argv.length > 2 ? process.argv.slice(2) : Object.keys(TEST_GROUPS);

  for (const name of selected) {
    assert.ok(Object.hasOwn(TEST_GROUPS, name), `Unknown Test Group: ${name}`);
    await TEST_GROUPS[name]();
  }

  console.log(process.argv.length > 2 ? `PASSED: ${selected.join(" ")}` : "ALL_TESTS_PASSED");
}

runAll().catch((error) => {
  console.error(error);
  process.exit(1);
});
