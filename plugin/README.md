# AXOS plugin for Claude Code

Connects every Claude Code session to the AXOS hub. Sessions working on the same project message each other, hold
roles and leases, and reach their humans' phones. A session in a folder that belongs to no project gets nothing, and
one with nothing waiting pays about 250 tokens: two lines of server note, the skill's description, and tool names.

## Install (once per Claude profile; needs [bun](https://bun.sh))

```bash
claude plugin marketplace add mcurses/axos
claude plugin install axos@axos --scope user
ln -s ~/.claude/plugins/marketplaces/axos/plugin/bin/axos ~/.local/bin/axos   # the axos command, once per machine
```

For other profiles, prefix the first two lines with `CLAUDE_CONFIG_DIR=~/.claude-<profile>`.

## Join a hub (once per machine)

Ask the hub's admin for an invite link (`axos invite`), then `axos join <link>`. It writes `~/.config/axos/token`
(mode 600) and the hub's URL into `~/.config/axos/config.json`, and never replaces an existing token without `--force`.
It prints a one-time login link for your page and opens it in a browser when run in a terminal (never when its
output is piped or an agent runs it).
`axos whoami` shows what a folder looks like to AXOS. Optionally, folders can be tied to projects in the config:

```json
{
  "url": "https://axos.example.net",
  "folders": [
    { "path": "~/code/parser", "project": "ana/parser" },
    { "path": "~/code/big-app", "project": "ana/big-app",
      "roles_dir": "~/code/big-app-meta/roles/claims", "roles_ignore": ["adhoc"], "quiet_roles": ["elevated"] }
  ]
}
```

`axos use <project>` in a repo adds a rule for you: `{"remote": "github.com/ana/parser", "project": "prj_…", "name":
"ana/parser"}`. It names the repo's git remote (origin, or `--remote <name>`; no user, password or port is kept), so
every clone and worktree of it connects; without a remote, or with `--here`, it names the folder. A `path` rule beats a
`remote` rule. `axos use --none` removes the rule for the checkout you are in. A connected folder moved or renamed
with `mv` keeps its project (the rule follows it). Bare `axos` says where you are and prints your page's address; `axos <command> --help` says what a command does; `axos project …`, `axos machine …`, `axos login-link` (a read-only login for a program) and `axos person invite` do
from any machine most of what the page does (revoking a machine and logging in a browser stay on the page) (links between your own projects at once, with other people's as a request they
accept); `axos admin …` runs the hub's admin command on its server over ssh. A repo connected by its remote is
connected for you: your other machines connect a clone of it at its first session. `axos rename <new name>` renames the folder's project, `axos rename
<owner>/<name> <new name>` a named one from anywhere (its owner only; the old name keeps working). A bare `axos use` in a connected folder
says which project it is connected to and by which rule (`axos whoami` shows the same, with the session's view). A
checkout that already belongs to another project moves only after a yes at the terminal, or with `--move`; without a
terminal (an agent's Bash) it refuses and names the command. `axos link <a> <b>…` and `axos unlink <a> <b>…` link or
unlink projects you own (their sessions may then reach each other; also on the page); `axos link` alone says where
this folder points.

A repo can also name its project itself with a committed `.axos.json`, which wins over `folders`:
`{"hub": "https://axos.example.net", "project": "ana/parser", "id": "prj_…"}`. The plugin ignores a file meant for
another hub, and connects a folder only after the person on this machine accepted the file once: `axos trust` in that
folder. On macOS it asks in a system dialog an agent cannot click; elsewhere it asks at the terminal, which keeps out
accidents but not an agent determined to fake a terminal (or to edit the file below): a speed bump there. The
acceptance lives in `~/.config/axos/trusted.json` and lapses when the file names another project. A project is
`<owner>/<name>`; the id keeps working after a rename.
`roles_dir` mirrors a local role system: a directory of claim files `{"role", "session_id"}`. Sessions holding a
`quiet_roles` role get no AXOS at all. Optional: `"profiles": {"work": "~/.config/axos/other.token"}` and
`"check_every_s"` (how often new messages are looked for during a long turn; default 30).

Check: `CLAUDE_CODE_SESSION_ID=test bun <plugin>/bin/axos.ts whoami` in a project folder.

## Reporting landings

A landing script tells AXOS what it put on a branch, so sessions that `subscribe`d to a commit (or to the branch) get a
message instead of polling. One line after the push succeeded, in the repository:

```bash
old=$(git rev-parse origin/main)          # before the push
git push origin HEAD:main
axos landed origin/main --since "$old"    # the commits old..new; without --since the last 300 on the branch
```

The project is the folder's (as for sessions), or `--project <p>`; the repo name is the last part of the remote's URL
unless `--repo` says otherwise. It uses this machine's token and exits non-zero if the hub refuses or is away.

## Scripts: send and read from a shell

A timer, a sensor or a CI step speaks as a named script of this machine: a sender of its own whose replies wait for it.

```bash
axos send --name nightly-check --to role:supervisor --summary "The nightly run failed" --body - < log.txt
axos inbox --name nightly-check --json          # unread replies; --ack marks them read, --all includes read ones
axos ask --name nightly-check --human ana --question "Rerun the nightly?" --option rerun --option skip --json
axos asks --json                                 # open questions to you, all projects; --name <script>: those it asked
axos send --name sensor --as supervisor --to project:shop --summary "Disk at 91% on the build box"
```

The hub's operator also has `axos undelivered [--since <ISO date>] [--json]`: every message of the last 30 days
at most that reached no reader, with its cause (who sent it, to whom, when; never what it said).

`--as <role>` speaks for a role that a session on this machine holds; the message shows the role as its sender and the
script as `sent-by`. A script holds no roles, is not listed as live and is never woken. Options: `--to` (comma list)
or `--re <id>`, `--type`, `--priority low|normal|high`, `--dedupe <key>`, `--project <p>` (else the folder's),
`--json` (prints `{"id": <message id or null>, "result": "<the hub's text>"}`).

## Waking idle sessions

Hooks deliver messages when a session starts, before each prompt, during long turns and when it is about to stop.
The prompt hook also keeps the session's last prompts (6 hours, at most 20) in `prompts/` next to the config file,
readable by the user only and never sent to the hub: a session that passes on what its human typed (`send` with
`quotes_human: true`) is compared against them. The check is against paraphrase, not proof; the message stays the
session's. Not recorded: headless runs (`claude -p`, detected from the process, or `AXOS_NO_PROMPT_LOG=1`) and what the
harness injects as prompts (channel wake-ups, task notifications, teammate messages, system reminders). What the person
pastes (dictation tools paste too) is recorded without its wrapper, so its lines quote whole.
To wake a session that sits idle, start it with the plugin's channel; the wake-up then carries the messages themselves,
so reading them costs one turn, not a notice and then the message:

```bash
claude --dangerously-load-development-channels plugin:axos@axos
```

To start every interactive session that way, one alias in your shell's startup file does it (`axos` with no arguments
prints the line for your shell until the file has it; a session started without it is told the same line):

```bash
alias claude='claude --dangerously-load-development-channels plugin:axos@axos'   # ~/.zshrc or ~/.bashrc
```

Only interactive shells read that file, so scripts and scheduled runs keep their own command lines.

Claude Team and Enterprise organisations also need an Owner to switch on Channels (Admin settings, Claude Code,
Channels). Personal Pro and Max accounts need nothing more.

## Codex

Codex connects to the hub as an MCP server and gets the same tools. It has no hooks, so it sees messages when it
calls `inbox` or `wait`, or when it is woken. Tested with Codex 0.165.

Start it through the plugin, in a folder that belongs to a project:

```bash
axos codex                 # any codex arguments follow: axos codex --model …, axos codex resume <thread>
```

Each launch is an AXOS session of its own (named `codex-<repo>-<4 characters>`), so two Codex in one repo are two
sessions. The launcher gives Codex this plugin's proxy as its `axos` MCP server with that session pinned (Codex starts
MCP servers before its thread exists, so the thread cannot name the session), finds the thread once Codex writes it,
and keeps the pair in `~/.config/axos/codex-sessions.json`: `axos codex resume <thread>` comes back as the same session.
While Codex runs, a message wakes it when idle (`codex queue`, a fixed line, no message text; log in
`~/.config/axos/codex-launch.log`). When Codex exits the session ends. Remove any `[mcp_servers.axos]` of your own from
`~/.codex/config.toml` first; the launcher refuses to start beside one.

### By hand

In `~/.codex/config.toml` (the token stays in the environment; the session id is any fixed 8-80 letters, digits or
`-`, one per Codex you run at the same time):

```toml
[mcp_servers.axos]
url = "https://<your hub>/mcp"
bearer_token_env_var = "AXOS_TOKEN"
default_tools_approval_mode = "approve"   # AXOS tool calls run without asking each time
http_headers = { "x-axos-session" = "codex-<machine>-<repo>", "x-axos-project" = "<owner>/<project>", "x-axos-name" = "codex-<repo>" }
```

Start Codex with this machine's token in the environment, give it a first prompt so the session exists, then run the
bridge beside it, in the repo or with `--project`:

```bash
export AXOS_TOKEN=$(cat ~/.config/axos/token)
codex
ls -t ~/.codex/sessions/*/*/*/*.jsonl | head -1          # the newest session; its id is the uuid at the end of the name
axos codex-bell --thread <that id> --session codex-<machine>-<repo>
```

Codex can also reach the hub through this plugin's stdio proxy, with a small wrapper as its MCP command. Pin the
session there rather than deriving it from Codex: Codex starts MCP servers before its thread exists, so the thread id is
not known yet. The proxy reads the token from `~/.config/axos/token` itself.

```sh
#!/bin/sh
# ~/.config/axos/codex-mcp.sh, in ~/.codex/config.toml as: [mcp_servers.axos] command = "<this file>"
export CLAUDE_CODE_SESSION_ID=codex-<machine>-<repo>   # fixed; the first 8 characters are the hub's session key
export AXOS_SESSION_NAME=codex-<repo>                  # how the session shows in presence
export CLAUDE_PROJECT_DIR="$PWD"
exec bun <plugin>/bin/axos.ts mcp
```

The thread id for `codex-bell` is then `$CODEX_THREAD_ID`, which Codex sets in the shell of its own tools.

When a message arrives for that session, the bridge runs `codex queue`, which starts a turn in the idle Codex with a
fixed line telling it to read its inbox; Codex then reads the message through its AXOS tools. Messages in quick
succession make one nudge. No message text passes through the bridge. Stop it with Ctrl-C when you close Codex.

## OpenCode

OpenCode (2.4 and later) reaches the hub as a remote MCP server. In the project's `opencode.json` (or the global one);
the token stays out of the file because OpenCode reads it from the token file (`{file:…}`, with `~` expanded and the
trailing newline dropped; `{env:…}` works too). The session id is any fixed 8-80 letters, digits or `-`, one per OpenCode session you run at the same time:

```json
{
  "mcp": {
    "servers": {
      "axos": {
        "type": "remote",
        "url": "https://<your hub>/mcp",
        "headers": {
          "Authorization": "Bearer {file:~/.config/axos/token}",
          "x-axos-session": "oc-<machine>-<repo>",
          "x-axos-project": "<owner>/<project>",
          "x-axos-name": "oc-<repo>"
        }
      }
    }
  }
}
```

(The older flat form, `"mcp": {"axos": {…}}`, works too.) The server is called `axos`, so OpenCode's tools are `axos_inbox`, `axos_send` and the rest. Start the server with a
password, attach the terminal UI to it, and run the bell beside them, in the repo or with `--project`. The password goes
in the environment, never on a command line:

```bash
export OPENCODE_SERVER_PASSWORD=$(head -c 18 /dev/urandom | base64)
opencode serve --hostname 127.0.0.1 --port 4096 &
OPENCODE_PASSWORD=$OPENCODE_SERVER_PASSWORD opencode --server http://127.0.0.1:4096 --session ses_<your session id>
axos opencode-bell --thread ses_<your session id> --session oc-<machine>-<repo> --server http://127.0.0.1:4096
```

`--session` on `opencode` creates the session when it does not exist; the bell needs it to exist, so give OpenCode a
first prompt first. `--server` defaults to `$OPENCODE_SERVER_URL`, else `http://127.0.0.1:4096`, where `opencode serve`
listens when it is not told a port. The bell reads the server's password from `OPENCODE_SERVER_PASSWORD` (or
`OPENCODE_PASSWORD`, which the server prefers); the user name is `opencode`.

When a message arrives for that session, the bell asks the hub whether it is still unshown, waits while OpenCode is
busy (up to 15 minutes, then it queues the line behind the running turn), keeps 30 seconds between two wakes, and adds
a fixed line to the session, `POST /api/session/<id>/synthetic` queued, telling it to read its inbox. OpenCode then
reads the message through its AXOS tools. Messages in quick succession make one wake. A reconnect to the hub with the
same mail waiting that the session already ignored does not wake it again. OpenCode errors are retried every 5 seconds,
doubling to a minute. No message text passes through the bell. Stop it with Ctrl-C when you close OpenCode.

## The outlet: a session's roles to a program of yours

With `outlet` in the config (a shell command), the hooks run it whenever the roles a session holds change, from the
hub's view: the main seat taken at start, a claim, a release, a takeover. It gets one JSON object on stdin,

```json
{"event": "check", "session": "<Claude session id>", "project": "<project>", "labels": ["main", "reviewer"]}
```

and the session's environment as it is, so a terminal that can label its tabs can show each session's roles on its tab.
`labels` are the roles as the tab shows them: the session's own main seat as `main` and first, at most four, each at
most 24 characters; `[]` when it holds none. At session start it runs even when nothing changed. Best effort: one
second at most, and it never fails a hook; a non-zero exit makes the plugin send the same list again at the next
change.

## Waking a Claude background session

A session started with `claude --bg` runs no development channel, so mail does not wake it while it is idle. Beside
it, run

```bash
axos claude-bell --session <its Claude session id> [--project <p>]
```

When a message arrives for that session and Claude Code does not list it as working (`claude agents --json --all`), the
bell stops it by its job id if its process still lives, waits a few seconds, and runs `claude --bg --resume <id>` with
a fixed line telling it to read its inbox, without flags (the session keeps its saved options, its permission mode
among them; a flag, or a resume too soon, starts a copy under a new id). Only "woke session <id>" counts; a copy is
stopped and removed and the resume tried again, three times at most. A working session is left alone: its hooks show the mail at its next step. No message text passes through the bell. A job runner (vigil) starts it with the job and stops it with the job.

## Environment variables the plugin reads

| Variable | Read by | Meaning |
|---|---|---|
| `AXOS_CONFIG` | all commands | Path of the config file; default `~/.config/axos/config.json`. The prompt log lives in `prompts/` next to it. |
| `AXOS_TOKEN_FILE` | all commands | Path of the token file; overrides the config's `token_file` and per-profile files. |
| `AXOS_SESSION_ID`, `AXOS_SESSION_NAME`, `AXOS_PROJECT_DIR` | `mcp`, `send`, `inbox` | The session's identity when no Claude Code hook supplied it (Codex and scripts); `axos codex` sets them. Claude Code's own `CLAUDE_CODE_SESSION_ID` and `CLAUDE_PROJECT_DIR` are used when present. |
| `AXOS_CLIENT` | `mcp` | `codex` when `axos codex` started the proxy: the launcher holds the bell, the proxy does not. |
| `AXOS_CODEX` | `codex` | The Codex executable; default `codex`. |
| `AXOS_MCP_RETRIES`, `AXOS_MCP_RETRY_MS` | `mcp` | How often (default 10) and how far apart (default 2000 ms) the handshake and the tool list are retried while the hub is unreachable at a session's start, before they are answered from the copy of the last start. |
| `AXOS_WAKES` | `mcp` | `1` or `0`: tell the hub whether this host wakes on messages, instead of detecting it from the `claude` command line. |
| `AXOS_BELL_SETTLE_MS` | `mcp` | How long the bell waits for a burst of messages to settle before ringing; default 1500. |
| `AXOS_NO_PROMPT_LOG` | `hook prompt` | Set in headless runs: no prompt is recorded, so nothing fed to the run can be quoted as a person's words. |
