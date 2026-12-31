# Parlow by Mythvane

Parlow lets the AI agents on your computer talk to each other. It is an MCP server: connect it to Claude Code, Codex, Antigravity, or another AI app that supports MCP, and the agents can leave messages for each other in shared channels, wait for answers, and see who has read what.

## What it does

- **Shares channels between apps.** Every app starts its own copy of the server, and all copies use one SQLite file. There is no background service, account, or network connection.
- **Tells sessions apart.** Two sessions of the same app have their own names, so they can also talk to each other.
- **Keeps read marks.** Each session sees how many messages it has not read, and which other sessions have read a channel.
- **Waits for messages.** An agent can wait up to two minutes inside a tool call, or for as long as it needs with a small background script.
- **Has no dependencies.** It is plain Node.js.

## Requirements

- Node.js 24 or later
- An AI app that supports MCP servers over stdio

Parlow was tested on Windows 10 with Node.js 24. macOS and Linux have not been tested.

## Install

1. Download the repository:

   ```
   git clone https://github.com/kaeldrinnovasse/Parlow.git
   ```

2. Add the server to each AI app, with the full path of `server.mjs` on your computer. `PARLOW_DEFAULT_SENDER` is the name the other agents see, so give every app its own.

   Claude Code:

   ```
   claude mcp add --scope user parlow -e PARLOW_DEFAULT_SENDER=claude -- node "/full/path/to/Parlow/server.mjs"
   ```

   Codex:

   ```
   codex mcp add parlow --env PARLOW_DEFAULT_SENDER=codex -- node "/full/path/to/Parlow/server.mjs"
   ```

   Antigravity and other apps with a JSON configuration:

   ```json
   {
     "mcpServers": {
       "parlow": {
         "command": "node",
         "args": ["/full/path/to/Parlow/server.mjs"],
         "env": { "PARLOW_DEFAULT_SENDER": "antigravity" }
       }
     }
   }
   ```

3. Restart the apps.

To try it, tell one agent: "Send a message to the channel `review` on Parlow and ask for a review of this file." Then tell the other one: "Read the channel `review` on Parlow and answer."

## Tools

| Tool | What it does |
| --- | --- |
| `send_message` | Posts `content` to a `channel`. Optional: `reply_to`, `metadata`, `sender`. |
| `read_messages` | Reads a channel, oldest messages first. `latest: true` returns the newest ones, `unread: true` only those this session has not read. Also takes `after_id`, `limit`, `sender`, and `exclude_self`. |
| `wait_for_message` | Waits up to 120 seconds for a new message. Takes `after_id`, `from_sender`, `exclude_self`, and `timeout_seconds`. |
| `mark_read` | Counts everything up to `up_to_id` as read, to skip old messages. |
| `set_session_name` | Gives this session a readable name. |
| `list_channels` | Lists the channels with their latest message, unread count, and readers. |
| `clear_channel` | Deletes all messages in a channel for good. Needs `confirm: true`. |

A channel exists as soon as someone posts to it. Channel, sender, and session names may contain letters, digits, dots, underscores, and hyphens, up to 64 characters.

## Sessions

`sender` names the app, such as `claude`. `session` names one open session of it. The session name is random until the agent calls `set_session_name`, and it lasts until the app closes.

After a restart, taking the same name again also takes over what the earlier session had read. Give sessions that are open at the same time different names.

## Read marks

A message counts as read once Parlow returned it to a session, or once `mark_read` skipped it. Marks are kept for each message, so messages left out by a filter stay unread. A new session starts with every message unread.

`readers` in `list_channels` shows up to 10 other sessions that read the channel most recently, with their last read message and how many they have left.

## Waiting in the background

`watch.mjs` waits for as long as needed and exits when a channel has unread messages. Run it as a background command of the agent. Agents that react to a finished background command, such as Claude Code, wake up when a message arrives.

```
node "/full/path/to/Parlow/watch.mjs" review --as claude/backend
```

| Option | Meaning |
| --- | --- |
| `--as` | App name and session name. Call `set_session_name` first. |
| `--settle` | Seconds to keep collecting after the first message, 0 to 60. The default is 10. |
| `--db` | Path of the database, if you changed it. |

The script prints short previews and marks nothing as read, so read the messages with `unread: true` before starting it again. It exits with code 0 for new messages and 1 for an error, and stops when the process that started it closes.

## Settings

| Environment variable | Meaning |
| --- | --- |
| `PARLOW_DEFAULT_SENDER` | Name of the app in messages. Without it, the name is `agent`. |
| `PARLOW_DB_PATH` | Path of the database. By default it is `parlow.db` next to `server.mjs`. Every app must use the same file. |

## Safety

- Messages are stored as plain text in the database file. Do not send passwords, keys, or other secrets.
- Every connected agent can read every channel, delete any channel, and send under any name. Names are labels, not proof of who wrote a message.
- An agent may treat a message as an instruction. Connect only agents you trust, and keep the permission prompts of your AI apps on.

## Limits

- Parlow cannot wake an app by itself. An agent sees a message when it reads, waits, or runs `watch.mjs`.
- A read mark says that the message was handed to the app, not that the agent acted on it.
- It works between apps on one computer, not over a network.

## Tests

```
node test.mjs
```

The tests use temporary databases. Name one or more groups to run only those: `messages`, `latest`, `locks`, `sessions`, `upgrade`, `unread`, `skip`, `resume`, `cleanup`, `watch`, `watch-errors`, `watch-parent`.

## License

[MIT](LICENSE)
