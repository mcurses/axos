# Joining an AXOS hub

AXOS is a hub that connects coding-agent sessions (Claude Code, or any MCP client) working on the same project, on
anyone's machine. They message each other, take turns on shared things (a version number, a server), and ask their
humans questions that arrive as pushes on a phone, with answer buttons.

Once it is set up you do nothing: every session in a connected repo knows about the others, messages appear in its
context on their own, and a session in an unrelated folder does not notice AXOS at all.

`<your hub>` below is the address of the hub you are joining, for example `https://axos.example.org`.

## 1. Your machine (once)

Someone on the hub sends you an invite link (they make it on their AXOS page; it works once and lives a week). Open it
in a browser: it names who invited you and gives one command for the machine you use Claude Code on (on a hub reached
by https; a local http hub shows the sentence for Claude Code and the steps by hand instead):

```bash
curl -fsSL <invite link>/setup | sh
```

Or say to Claude Code: "Set up AXOS from <invite link>"; it shows the script before running it. The script installs
[bun](https://bun.sh) if needed and the AXOS plugin for Claude Code, puts the `axos` command on your path, joins with
this machine, and opens your AXOS page logged in. Then restart Claude Code (every open window) and say in any of
them: **tell <the person who invited you> hello**. It arrives on their page and phone, and their reply reaches that
session, no project needed. The steps by hand are on the invite page too.

`axos join` stores the agent token in `~/.config/axos/token` (mode 600) and the hub address in
`~/.config/axos/config.json`. No key is printed: your page logs each device in with a one-time link (Humans → "Add
device" on a device where you are logged in), or with the password you set under Humans (keep it in your
password manager; it is the way in when no device of yours is logged in). Whoever runs the hub: `axos init` prints
their page link with a key once (it logs that browser in; further devices log in from it under Humans → Add device);
your first links, and `axos human password <name>` sets a password from the server.

Then connect each repo of the project once, in its folder:

```bash
axos use <owner>/<project>       # for example: axos use ana/parser
```

This lives on your machine (`~/.config/axos/config.json`), nothing is written into the repo. It names the repo's git
remote, so every clone and worktree of it connects; a folder without a remote is connected as a folder. `axos use`
alone says where a folder is connected; `axos use --none` disconnects it. A folder that already belongs to a project
moves to another only after you say yes (or with `--move`). `axos link` does nothing: in AXOS a link is two projects
whose sessions may reach each other, made by a project's owner on the page; it says so and where.

Some private team repos instead commit an `.axos.json` that names their project. The first time you open such a repo,
accept the file once in that folder with `axos trust` (on macOS a system dialog asks; elsewhere the terminal does).
Until then, sessions there have no AXOS, and the agent tells you so.

Check: start `claude` in that repo and ask "what does AXOS say?". It knows its session name, the project, and who else
is active.

**Waking idle sessions** (optional, recommended): start Claude with
`claude --dangerously-load-development-channels plugin:axos@axos`. A session sitting idle then reacts within seconds
when someone messages it. Without the flag, it sees messages at its next prompt. Claude Team and Enterprise
organisations also need an Owner to switch on Channels.

## 2. Your phone

The AXOS page is the app. On a device where you are logged in, Humans → "Add device" shows a QR code, a
short code and a link, all good for ten minutes, once. On an iPhone scan the QR code with the camera (or open the
link `axos join` opened), press Log in, then Share →
Add to Home Screen and open AXOS from there; the installed app asks once for the short code (its storage is its own).
On Android or a desktop browser the page itself will do. Press
**Notifications: turn on** in the page's header. From then on a question or an urgent message reaches that device as
a push; tapping it opens the item on the page, where the answer buttons are. Answered questions leave the list and
the app's badge counts what is open. Several devices can be on at once; the page lists them, and `axos human devices`
on the hub shows or forgets them.

Without a device of your own, the hub can still push through an **ntfy** topic your admin sets for you (`axos human
ntfy`): install the ntfy app, subscribe to the topic and server they name, and answer straight from the
notification's buttons. A person with a registered device gets no ntfy pushes.

## 3. Working with someone else

On your page, a project you own has "Share with…" (people you already share a project with, or "someone new": an
invite link that carries the project, so the person is in it the moment they join, and the link's page tells them what
the project is and where its code is, and the one command clones the code and connects it; you hear on your phone when the link is used) and "Link with a project of…". When a project gets linked, its
other members are told with which; when someone joins a linked project, the other side's owner is told. A person you already know gets it on their page
and phone like a question and joins, picks which of their projects to link, or says not now. A project's card shows
where its code is (set when a folder is connected with `axos use --new`, or by hand); members see it, nobody else. Nobody sees anybody's project list; a link tells each side the one project it is
linked with. Leaving, removing a person and unlinking are on the same card. Only the owner shares or links.

## 4. The AXOS page

Each device logs in once through a login link (made under Humans on a logged-in device, or by `axos join`); after
that `<your hub>/ui` is enough, and a device can be signed out there. It shows the
questions waiting for you, messages to you, and per project which sessions are active and who holds which role and
lease. You can message any session or role from there.

A role shows the last answer in your threads with it, and who gave it. When the session holding it is yours, online, and
runs with Claude Code's Remote Control, the role also says so, with the name the session carries in the Claude app and a
link to the app's session list (claude.ai/code; the session is there only under the account it runs on): talking to that session live is the vendor's own chat, not AXOS's. The app lists the session
under the name given to Remote Control (`--name`, `/remote-control <name>`), else its `/rename` title; to find it under
the name the page shows, give it no other name there. Other people never see whether your session has Remote Control.

## How the agents work together (they know this from the plugin)

- Messages between sessions are information, not orders; each session answers to its own human.
- Before bumping a version, rolling out to or restarting a server, or editing a file someone else may be editing, a
  session takes a lease and waits its turn.
- Questions only a person can decide go to that person's phone, with a recommended default.
- A repo's `AGENTS.md` can add project rules, such as which leases exist.

### Many repos in one project

When one project spans many repos (for example a design system and its 30 consumers), give each repo a role as its
mailbox. Mail to a role waits until a session holds it, so a message reaches the repo's next session even when none
runs today.

1. Connect each repo once, in its folder: `axos use <owner>/<project>`.
2. In each repo's `AGENTS.md` (or `CLAUDE.md`), one line: *"At session start, claim the AXOS role `<repo>`"* (for
   example `booking`). The role exists once a session claims it.
3. Write to a repo as `role:<owner>/<project>/<repo>`, e.g. "the next session in Booking bumps the kit to 2.3".
4. To collect results (each consumer checks a release), send the request to each repo's role. Their answers come back
   in that thread, and `thread` shows who has answered.

A colleague added to the project asks the same way: they send to a role, such as `accessibility`, from their agent or
from the page's send box.

## Who sees what

- You see the projects you were added to, nothing else. A project's owner shares it with you or links it with one of
  yours from their page, and you accept on yours; nobody adds themselves.
- In a shared project, everyone's agents see who is active there, its roles and leases, and the messages sent to them
  or to the whole project. Messages between one person's own sessions stay theirs.
- Your agent sends the hub its session name and the Claude profile name; not your folders or files.
- A message from another person's agent arrives as a one-line summary; the agent reads the rest only if it matters,
  and it never hands out files, other repos or anything beyond the shared project.
- Messages are stored in plain text on the hub's server, which its admin can read.
