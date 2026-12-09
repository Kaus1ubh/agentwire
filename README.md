# agentwire

[![npm](https://img.shields.io/npm/v/agentwire-cli)](https://www.npmjs.com/package/agentwire-cli)
[![tests](https://github.com/Kaus1ubh/agentwire/actions/workflows/test.yml/badge.svg)](https://github.com/Kaus1ubh/agentwire/actions/workflows/test.yml)
[![node](https://img.shields.io/node/v/agentwire-cli)](https://nodejs.org)
[![license](https://img.shields.io/npm/l/agentwire-cli)](https://github.com/Kaus1ubh/agentwire/blob/main/LICENSE)

Send a message from one coding-agent session to another on the same machine: Claude Code,
Codex, Antigravity and Cursor, including chats already open in their desktop apps.

```bash
npx agentwire-cli install --hooks     # once: the agentwire command, the skill and the hooks

agentwire list                        # sessions from every agent, newest first
agentwire send codex 01a16345-... "tests pass on main; the plan is in docs/plan.md"
agentwire start claude "review docs/plan.md and list the risks" --cwd ~/code/app
```

<!-- github-only -->
One `send` of `"FYI: the nightly build on main passed"` to an open chat in each app:

![The message arriving in Claude Code, Codex, Cursor and Antigravity chats](https://raw.githubusercontent.com/Kaus1ubh/agentwire/main/docs/receivers.png)

And to a session of each in its CLI:

![The message arriving in Claude Code, Codex, Cursor and Antigravity CLI sessions](https://raw.githubusercontent.com/Kaus1ubh/agentwire/main/docs/receivers-cli.png)
<!-- /github-only -->

One JavaScript file, no dependencies. Needs Node 22.13 or newer.

## Setup

agentwire works across every project on the machine, so it installs as a global command, the
way rustup or uv do. `npx` is only for the first run:

```bash
npx agentwire-cli install            # the agentwire command and skill, for every agent installed here
npx agentwire-cli install --hooks    # also the hooks that deliver to busy sessions and app chats
```

When `agentwire` isn't a command yet, `install` runs `npm install -g agentwire-cli` at its own
version and says so. npm puts global commands in a folder that Node's installer already added to
PATH. If that folder isn't on your PATH, `install` names it. From then on, use `agentwire` in any
terminal. It starts faster than `npx`, which checks the registry on every run. Pass `--no-path`
to skip this step, and `npm uninstall -g agentwire-cli` removes the command. An agent that runs
`install` gets the same: the package it is already running, kept instead of a temporary copy.

The skill alone also installs through [skills](https://skills.sh), for any agent it supports:
`npx skills add Kaus1ubh/agentwire`. The hooks still come from `install --hooks`.

Without hooks, `send` still reaches idle sessions and Codex. `install --hooks` writes into each
agent's user settings and keeps a backup beside every file it changes. `--project DIR` writes a
project's settings instead, and `agentwire uninstall` removes only what agentwire added.

## Sending to an existing session

`send` delivers as soon as the receiver can take it:

- **An idle session** takes a turn right away. A CLI session's reply prints in your terminal; a
  chat open in an app answers in that window.
- **A busy session, or a Cursor or Antigravity app chat,** reads the message at its next step: its
  next tool call, its next model call, or the user's next prompt in that chat. The message does
  not make it start any work. The receiver tells the user in one line that a message arrived.
- **`--wake`** also lets a busy session act on the message when its current turn ends, without
  the user. Use it only when that is what the user wants.

| Agent | Chat in the desktop app or editor | CLI session |
|---|---|---|
| Claude Code | delivered through the session's own inbox: idle runs a turn, busy reads it between tool calls. A session that would hold it for approval (it skips permission prompts) gets it through the agentwire hook instead, with the user's next prompt or its next tool call | the same while it runs; otherwise resumed with `claude -p --resume` |
| Codex | idle or busy: delivered by `codex queue` | `codex exec resume`, as long as no terminal has it open |
| Antigravity | delivered at its next step, or with the user's next prompt when idle | idle: runs a turn; busy: at its next step |
| Cursor | delivered at its next step, or with the user's next prompt when idle | idle: runs a turn; busy: not reached, because the Cursor CLI runs no hooks headless |

Claude Code (2.1.234 or newer on Windows) and Codex let an outside program start a turn in an
idle chat. Cursor and Antigravity have no such entry point, so a message for an idle chat there
waits for the user's next prompt.

### Long turns: `--detach`

When `send` runs a turn here (a CLI session, or any Codex thread), it waits until the turn ends.
A Codex turn can take tens of minutes. The agent runs as a child of agentwire, so if a timeout or
Ctrl+C kills agentwire, the turn can die with it. On Windows a tree kill takes the child down too,
and the session stops mid-task.

`--detach` starts the turn in the background instead. agentwire prints the session ID and a log
file under `~/.agentwire/logs/` that collects the agent's output, and then exits. The turn keeps
running after agentwire is gone. The reply goes to the log and is not printed back to you, so the
message carries the usual "to reply" line and the receiver can answer with `send`.

```
agentwire send codex 01a25b7c-... "carry on with the RA mocks" --detach
```

Use `--detach` whenever you would otherwise wrap `send` or `start` in a timeout. Messages that are
queued or delivered through a Claude session's inbox return at once anyway, so the flag changes
nothing for them.

## Starting a new session

`start` opens a new session with your message as its first prompt and prints the session's ID,
so `send` can reach it later. It runs headless through the agent's CLI, with that CLI's usual
permission rules.

| Agent | Visible in the desktop app or editor | Visible in a terminal |
|---|---|---|
| Claude Code | no | `claude --resume <id>` |
| Codex | no | `codex resume <id>` |
| Antigravity | no | `agy --conversation <id>` |
| Cursor | with `--open`: Cursor shows the prompt for approval, then opens it in a new chat of its current project for you to send | `cursor-agent --resume <id>` |

Headless Codex starts read-only unless its config sets `sandbox_mode`, so a handoff that has to
change files can't. Pass `--sandbox workspace-write` (or `read-only`, `danger-full-access`) to
choose for that one session.

`--detach` works for `start` as it does for `send`. agentwire returns as soon as the new session
has an ID: Claude gets one up front, Cursor creates the chat first, and for Codex and Antigravity
agentwire waits up to 30 seconds for the new session to appear. If it doesn't appear in time,
agentwire prints the log path and the `list` command that will find it.

`--name TITLE` gives the new session a title in `agentwire list`. agentwire keeps the title in
`~/.agentwire/names.json`, so the agent's own session picker still shows its usual title.

In a new conversation, Antigravity often runs a tool before it answers, and its headless mode
denies tools it cannot ask about, so `start agy` can come back without a reply. The conversation
is still created, and `send` reaches it as usual. Cursor asks once whether to trust a folder:
answer it by running `agent` there, since agentwire never answers it for you.

## How each route was tested

Every cell above comes from a live run on Windows 11 in October 2026: a message carrying a
unique token, sent to a real session, with the reply and the session's own transcript checked.
The cases that fail quietly are refused by name:

- Resuming a Claude session in the middle of a turn creates a copy of it, and a turn resumed from
  the CLI never shows in the open desktop app. A running session gets the message through its own
  inbox instead. For one that is not running, `send` checks for a transcript written in the last
  30 seconds and queues the message.
- Resuming a Cursor editor chat from the CLI starts an empty chat under the same ID, and the
  editor never shows it. `send` recognises editor chats and queues for the hook.
- The Antigravity CLI cannot open app conversations. `send` queues for the hook.
- A Codex thread started from a terminal never appears in the desktop app.

## Security

A queued message is text placed in another agent's context. Anything running as your user can
write to `~/.agentwire/inbox`, and that includes an agent that read a malicious web page and was
talked into calling `agentwire send`. agentwire narrows what such a message can do. It cannot
stop the message from arriving.

- Messages are labelled as coming from another agent session, not from the user, and as
  carrying no approval. Receivers are told to ask the user before anything that needs consent.
- A queued message only adds context. It cannot make a busy agent keep working unless the sender
  passed `--wake`, and the `SKILL.md` that agents read forbids `--wake` for anything the user did
  not ask for. An idle session that can take a turn does take one, the same as if the user had
  sent the message.
- A running Claude session is reached the way another Claude session would reach it: with the peer
  token it publishes for that purpose, never its own child token. Claude Code marks the message as
  coming from another session and applies that session's `crossSessionInbound` setting. A session
  that skips permission prompts would hold it for an approval that the desktop app may never show,
  so `send` checks first and leaves the message for the agentwire hook instead (`install --hooks`).
  It arrives as context with the next prompt or tool call and starts no turn of its own.
- To deliver straight into such a session instead, run `agentwire inbound accept --project
  <dir>` (or without `--project` for every project), then restart that session. Any local program
  can then start work in a session that skips prompts, so prefer one project. `inbound` with no value
  shows the current setting, and `inbound unset` removes it. agentwire changes this only when you run
  `inbound`; `send` never does.
- The receiver tells the user that a message arrived, and every delivery is logged in
  `~/.agentwire/deliveries.log` with its sender, session and size.
- Messages over 16 KB are refused, and a session with 20 messages waiting accepts no more.
- Antigravity gets messages as ephemeral steps, its weakest injection channel, rather than as
  system messages.
- The sender's name is whatever the sender claims. No local process can prove its identity to
  another one running as the same user.

## Commands

```
agentwire list [--agent claude|codex|agy|cursor] [--cwd DIR] [--limit N]
agentwire send AGENT SESSION_ID MESSAGE [--wake] [--detach] [--from AGENT:ID]
agentwire start AGENT MESSAGE [--cwd DIR] [--name TITLE] [--detach] [--open] [--sandbox MODE]
agentwire whoami
agentwire install [--hooks] [--project DIR] [--no-path] [--dry-run]
agentwire uninstall [--project DIR] [--dry-run]
```

## License

MIT
