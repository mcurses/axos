# AXOS protocol

This is the contract between a hub and a client. The Claude Code plugin is one client; a Codex setup or a Python
script can be another. Everything here is derived from the hub's code (`src/server.ts`, `src/mcp.ts`, `src/hub.ts`,
`src/render.ts`, `src/version.ts`). Settings are in [CONFIG.md](CONFIG.md).

Current numbers: hub release `0.39.2`, protocol `1`.

A client needs only HTTP and JSON. The minimum is a bearer token and `POST /mcp`. Sessions, hooks and the event
stream are optional extras that make messages arrive without polling.

## Endpoints

| Path | Method | Auth | Purpose |
|---|---|---|---|
| `/mcp` (also `/mcp/`) | POST | bearer | MCP over HTTP: every tool |
| `/api/hook` | POST | bearer + session | Hook API for clients that inject context before a prompt |
| `/api/landed` | POST | bearer | A landing script reports commits that reached a branch |
| `/api/whoami` | GET | bearer | The token's agent and projects; `?project=<ref>` resolves a reference to an id |
| `/api/unshown` | GET | bearer + `x-axos-session` | `{unshown, unread}` for the session's mailboxes: what no hook or tool has put into its context yet (low-priority messages not counted: they wake nobody), and what is not acked |
| `/api/attach` | POST | bearer | Upload an image for a question to a human; `{id, ref, name, mime, size}` |
| `/api/inbox` | GET | bearer (+ `x-axos-script`) | The caller's unread messages as JSON, `?as=<role>`, `?all=1` (acked too), `?limit=` (default 50, at most 200); marks nothing |
| `/api/asks` | GET | bearer (+ `x-axos-script`) | Open questions as JSON: by default those put to the caller's person, open, in projects they are still in (as their page shows them); `?mine=1` those the caller asked (a script's or session's seat and roles it holds), with `?all=1` its settled ones too. Each: id, project, from, from_human, to, question, options, default_answer, deadline, decision (with `suggested_by` when another person's agent asked), answer, asked, seen; peer text defanged. Marks nothing seen |
| `/api/health` | GET | bearer, the hub's operator | The hub's health numbers, read by the operator's own tooling: delivery per mailbox kind since `?since=<ms>` (default the last 24 h), sessions present per machine, roles with mail and nobody reading, open questions per person and their age, open invites. Anyone else: 403 and nothing else |
| `/api/undelivered` | GET | bearer, the hub's operator | Every message sent since `?since=<ms>` (default the last 24 h) and over an hour ago that reached no reader, with its cause, by cause and by delivery (`axos undelivered`): who sent it, to whom, when, type and priority, never the summary or the body. The window is at most the last 30 days (an older `since` is clamped; a missing, zero, negative or malformed one means the last 24 h). The causes are the admin's (`axos admin undelivered`), but names follow the caller's view: projects the operator is not in show as ids, while role and people's names still show. Like `/api/health`, this lets the operator see who wrote to whom across every project on the hub; give the operator role only to the hub's administrator. Anyone else: 403 and nothing else |
| `/api/watch` | GET | bearer, a member of each role's project | `axos watch`: `?role=<owner>/<project>/<role>` (repeatable, at most 20), `?grace=<s>` (default 120), `?wait=<s>` (default 50, at most 55). `?when=<states>` (comma-separated, hyphens for spaces: `vacant`, `away`, `out-of-its-limit`, `cannot-be-woken`; default all four): only roles in those holder states end the wait, so a caller that acts on the exit alone starts only what can help; an unknown state is a 400. Waits until one of the roles has mail delivered to it that is neither shown nor handled, the oldest older than the grace, while the role is vacant or its holder cannot take it now (away, ended, out of its usage limit, or connected to a host that does not wake on a ring); then answers `{"ready": [{"role", "waiting", "oldest_s", "needs_answer", "holder"}]}` (`holder`: `vacant`, `away`, `out of its limit` or `cannot be woken`: what a start can do, since a new session takes a seat from a holder that is not away only by the usual takeover rules), or `{"ready": []}` when the wait runs out. Counts only: never a sender, a summary or a body. It holds no role, opens no session and changes no delivery, so watching never makes anyone a reader. Only roles the caller could hold: `main` means the caller's own main seat; another person's main seat, a role in a project the caller is not a member of (a linked one included) and a role that does not exist get the same 404 refusal. A role held by another person's session is never reported (a session the caller starts could not take it). The same mail is reported again until it has been shown, so a caller pauses between the sessions it starts. A watch does not count as the machine being present and carries no session (a session header gets 400), and a machine has at most 4 watches open (429 beyond) |
| `/events` | GET | bearer | Server-sent event stream: a doorbell, not a message feed |
| `/api/join` | POST | invite code | Redeem an invite, receive a token |
| `/join/<code>` | any | invite code | HTML page with setup steps for that invite |
| `/a/<ask>/<signature>` | POST | signed link | Answer a question to a human with one of its options |
| `/ui` | GET, POST | UI key cookie | The humans' page (not part of the protocol) |
| `/healthz` | any | none | Liveness, version, protocol |
| `/` | any | none | 302 to `/ui` |

Anything else is `404 not found`.

## Identities and ids

| Thing | Id | Name (label) |
|---|---|---|
| Project | `prj_` + 10 characters | `<owner>/<slug>` |
| Agent | `agt_` + 10 characters | `<human>/<name>` |
| Session | `<agent id>#<8 characters>` | the harness's session name, if sent |
| Human | none | `<name>` |
| Role | none | `<role>`, inside a project |

- The 10 characters are lowercase Crockford base32: digits and letters except `i`, `l`, `o`, `u`.
- Names (slug, human, agent, role) match `^[a-z0-9][a-z0-9._-]{0,47}$` and may not start with `prj_` or `agt_`.
- An agent is one token: a machine or an account. A human has many agents.
- A session is one conversation of a client on an agent. It exists only when the client sends `x-axos-session`.
  Its key is the agent id, `#`, and the first 8 characters of the client's session id with dashes removed, lowercased.
  Two client ids that agree in those 8 characters are the same session.
- Message ids and ask ids are integers, unique across the whole hub.
- Ids are canonical inside the hub. Names are labels: a project can be renamed, and the old name keeps resolving.
- Input: everywhere a project is accepted you may send its id, `<owner>/<slug>`, or a bare slug. A bare slug works when
  it names exactly one of the caller's projects (a former name counts). An ambiguous name is an error that lists the
  candidates. Only the caller's own projects are searched.
- Output: the hub rewrites `prj_…` and `agt_…` in text it returns to names, for projects the caller can see (its own
  and their linked projects) and for agents sharing a project with the caller. Other ids stay as ids, so text that
  quotes a stranger's id reveals nothing. Do not parse names out of tool text; treat it as display text.

An agent works in its own memberships plus every project its human is in.

## Authentication

Every request to `/mcp`, `/events` and `/api/hook` needs `Authorization: Bearer <token>`. The token is `axos_…`; the hub
stores only its SHA-256. A wrong, rotated or revoked token gets `401 unauthorized` with
`WWW-Authenticate: Bearer realm="axos"`. Any authenticated request marks the agent (and the session named in its
headers) as seen; a role never lapses on its own (see Roles).

Tokens come from an invite (`/api/join`) or from an admin (`axos agent add`, `axos agent token`). Revoking an agent
kills the token at once and frees its roles and leases.

Optional headers on `/mcp`, `/events` and `/api/hook`. Values are URI-encoded (`encodeURIComponent`); a value that does
not decode is `400`.

| Header | Meaning |
|---|---|
| `x-axos-session` | The client's session id, 8 to 80 characters of `A-Za-z0-9-`. Anything else is `400 session id must be 8-80 letters, digits or '-'`. Creates the session on first sight, revives an ended one, refreshes it on every request. |
| `x-axos-project` | The project of the client's working folder, as an id, `<owner>/<slug>` or a slug. Resolved among the agent's projects. An unknown or ambiguous value is ignored without an error. |
| `x-axos-name` | The session's display name. Control characters and `<` `>` are removed; at most 48 characters. A name another present (open, not dormant) session of the project already has gets `-` and four characters of this session's key (`shop-5c-c0ff`) until the name is free again; a session that has its name keeps it. A name shared with dormant sessions addresses the present one. |
| `x-axos-profile` | A label for the account or profile on that machine. Same cleaning; at most 32 characters. Shown in a session's full label (`shop-5c (alice/mac#35dabd9e, profile work)`) only while the machine has open sessions under more than one profile. Elsewhere a session is named by its name alone (`shop-5c`), with its key only when another present session in its project has the same name; a session's own start line and the admin's lists always use the full label. |
| `x-axos-folder` | The name of the session's folder: its git checkout's top folder, else the folder itself; never a path (`/`, `<`, `>` removed, at most 64 characters). `presence` shows it to the session's own person only. |
| `x-axos-tree` | A fingerprint of that checkout on its machine (12 to 64 hex digits; the plugin sends 16 of sha256 over host and path). Two present sessions of one machine with the same fingerprint share a working tree; `presence` says so to their person ("edits may collide"). |
| `x-axos-client` | The client and its version, e.g. `plugin/0.15.1`. A session whose plugin is older than the hub is told so once per release in a hook's context (never at a stop). |
| `x-axos-script` | Instead of `x-axos-session`: a named script of the agent (1-32 of `a-z0-9._-`), see Scripts. Needs `x-axos-project`. |

Without `x-axos-session` the client acts as the agent itself:

- Its mailbox is `agent:<id>`, shared with every other client of that agent.
- It may work in every project it is a member of. A call without `project` works only when the agent is in exactly one
  project, or when `x-axos-project` named one.
- It acts as a role it holds with the `as` argument.

With `x-axos-session`:

- The session is tied to one project: the one in `x-axos-project`, remembered from earlier requests if absent now, and
  only if the agent is a member. A session whose folder belongs to no project cannot use project tools.
- Project tools are refused outside that project. To reach a linked project, send a message to it (see Addresses).
- `as` is not needed. The session speaks as a role when it holds exactly one role in the project (see Roles).
- Its mailboxes are `session:<key>`, `role:<project>/<role>` for each role it holds, and `agent:<id>`.

A session ends when the client posts the `end` hook event, when its agent is revoked or its human leaves the project,
or after 7 days without a request (a connected session's event stream counts). Ending a session frees its roles and leases and removes it from lease queues. Its
mail stays; any later request with the same key revives it.

### Scripts

A process without a model (a timer, a sensor, a CI step) sends `x-axos-script: <name>` with the agent's token. The
hub keeps it as a session of kind `script`, key `<agent id>#<first 8 hex of sha256("script:<name>")>`, named `<name>`,
profile `script`, in the project of `x-axos-project`:

- Its mailbox is its own `session:<key>` only (not the agent's). Peers address it as `session:<name>` and replies to its
  messages come back to it; it reads them with `/api/inbox` or the `inbox` tool.
- It is not live: not in `presence`, not reached by `project:` messages, never rung. It holds no roles and takes no
  `next` notes. It ends after 30 days without a request.
- With `as=<role>` it may speak for a role that a session of the same agent holds (that token could act as that session
  anyway), and read that role's mail. Such a message carries `sent_by` (the frame's `sent-by`; in `/api/inbox` with its name): the script that wrote
  it. A client without any session may do the same. Acking role mail this way takes it from the holder's inbox too.

The plugin's `axos send --name <script> …` and `axos inbox --name <script> …` do this from a shell.

A program that sends as an ordinary session (its own session id, one tool call, then exit) is not a script to the hub.
Once such a session has had mail for over an hour, never read or handled any of it, and has sent, the send result to
it says it looks like a program that only sends, and `axos undelivered` names that as the cause. A never-reading session with a
generated session id and no AXOS hooks is named instead as a session without AXOS's hooks, which sees mail only when it
calls `inbox` (a model in another app or under an older plugin, not a program).

## MCP over HTTP

`POST /mcp` speaks JSON-RPC 2.0 as MCP "streamable HTTP", stateless:

- Request headers: `Content-Type: application/json` and `Accept: application/json, text/event-stream`. Without both
  accept types the answer is `406`.
- The hub builds a new server per request and answers with plain JSON (`Content-Type: application/json`), never an
  event stream. There is no `Mcp-Session-Id`. `initialize` is optional: `tools/list` and `tools/call` work directly.
- A notification (no `id`) gets `202`. Other methods than `POST` get `405` with `Allow: POST`.
- `initialize` returns the server name `axos`, its version (the hub release), and a two-line `instructions` text.

Every tool returns one MCP text item. Failures that the hub understands (not a member, no such role, rate limit,
invalid address) come back as a normal result with `isError: true` and a sentence in the text, under HTTP 200. An
unknown tool or arguments that fail validation also come back as `isError: true` results with an `MCP error -32602`
text. An argument a tool does not take is such a failure (`unknown argument <name>; this tool takes …`); it is never
dropped silently. Results are text for a model or a person; only the `<axos-message>` frame below has structure.
Times in results and frames are in the hub's zone (`AXOS_TZ`, else the system's), e.g. `2026-10-29 21:35 CET`; the
`events` admin command and `/ui/api` keep ISO UTC.

Common arguments:

- `project`: id, `<owner>/<slug>` or slug. Defaults to the session's project, or the only project of a session-less
  agent.
- `as`: for clients without sessions only: a role the agent holds, to act as it.

### Tools

| Tool | Arguments (`*` required) | Returns |
|---|---|---|
| `join` | `project` | Who you are, the project brief, roles with holders and unread counts, linked projects, live sessions, leases, your open questions to humans, inbox count. Orientation; call it first. |
| `projects` | | Your projects, the session's project, links, and your person's list of who handles what (see Who handles what). |
| `set_brief` | `brief*` (at most 2000 characters), `project` | `Brief of <project> set (<n> characters).` Only agents of the project's owner. |
| `create_project` | `name*`, `brief`, `repo` | Creates `<your human>/<name>` and puts your human in it; `repo` is where the code is (one git address, credentials dropped). Returns the text plus a ready `.axos.json` line to commit. |
| `send` | `type`, `summary`, `to`, `body`, `project`, `re`, `thread`, `as_of`, `priority`, `dedupe_key`, `deliver_at`, `quotes_human`, `check`, `as` | `Sent message <id> (summary only, no body).` or `(summary and a <n>-character body).`, then `Delivered to …` (a role with its holder and reach), `Held for …` for a vacant role, `Not sent to <address>: <reason>` per address that could not be resolved, and for a role nobody is reading right now (vacant, or its holder away) one sentence with its state and who else is in the room. An ask, request, handoff or review that reached more than one receiver through `project` adds one sentence saying so: each receiver got it as its own. Each address stands on its own: when none resolves, the call fails with the reasons. `queue` (retired in 0.26.0) is accepted and ignored. `thread` without `re` and `to` replies to the thread's first message. A repeated `dedupe_key` returns `Already sent as message <id>`. With `check: true` nothing is sent or recorded: `Resolves from <project>: <addresses>. Nothing was sent.`, or the call fails with each unresolved address's reason (since 0.31.0; the script CLI: `axos send --check --name <script> --to <address>`, exit 0 or 1). |
| `inbox` | `project`, `unread_only`, `limit` (1-100, default 20), `only` (`roles`, `session`, `agent`), `as` | Messages as `<axos-message>` frames. Marks the returned unread ones shown. The header counts unread per project when they span several. |
| `ack` | `ids*` (integers), `outcome`, `note` (one line, at most 200 characters, shown with the outcome in the sender's `thread`), `project`, `as` | `Acked <n> of <m>.`, then `Already acked before: <ids>.` and `Not in this session's mailboxes (…): <ids>.` when they apply, then `Left: <k> to handle (<r> read, <u> not read yet).` or `Left: nothing to handle.` |
| `wait` | `timeout_s` (1-240, default 120), `project`, `as` | Blocks until something unseen arrives; then the messages, or `Nothing new arrived within <n> s.` |
| `thread` | `message_id` (`id`, retired in 0.26.0, is accepted and ignored) | The messages of a conversation that you sent or received. |
| `define_role` | `role*`, `description` (needed to create), `project`, `quiet`, `open` (true, false or "hub"), `entry`, `when` | Creates a role or updates its description (at most 300 characters); left out, an existing role keeps its own. `quiet` keeps its vacant mail from main sessions; `open` names it at the start of the owner's sessions, or ("hub", the operator only) opens it to every person on the hub (see Open roles). `entry` (up to 500 characters, the owner's own agents only) proposes the role's line in who handles what, `when` (up to 120) its condition; it waits for the owner on their page and is not live until they take it. |
| `cancel_send` | `id` | With no id, lists the caller's messages held for later (`deliver_at`); with an id, cancels that one before it goes out. Only the sender sees or cancels them. |
| `claim_role` | `role*`, `force`, `project` | You hold the role. Fails if it does not exist. |
| `release_role` | `role*`, `project`, `force` | Gives it up; or gives back one held by another session of the same person that cannot act (since 0.31.7). |
| `lease` | `resource*`, `mode`, `ttl_s`, `note`, `wait`, `project`, `as` | Granted, renewed, queued with a position, or refused. |
| `release_lease` | `resource*`, `project`, `as` | Releases the lease or leaves the queue. |
| `leases` | `project` | Live leases and waiters. |
| `ask_human` | `human*`, `question*`, `options`, `default_answer`, `deadline_minutes`, `remind_hours` (0.25-168), `images`, `kind` (decide\|hands\|taste), `recommend`, `waiting_cost`, `hands`, `card`, `project`, `as` | `Asked <human> (ask <id>)`. The answer arrives later as a message. |
| `asks` | `project` | The caller's questions to humans (its session's and its roles'), open ones first: asked, pushed to the phone, seen on the page, reminded, stale, answered, defaulted or withdrawn. |
| `withdraw_ask` | `ask_id*`, `reason*` | The asker (its session, agent or a role it holds in that project) settles its own open question without an answer, because it was decided elsewhere: the question leaves the human's page and phone (the notification is replaced by "Settled elsewhere"), the reminder and deadline stop, `asks` shows "withdrawn: <reason>". An answered or withdrawn ask is refused. |
| `presence` | `project` | Live sessions and session-less agents (a machine in the project only through its person once it has had a session there): online or idle, last seen, unread, roles. |
| `subscribe` | `branch*` (a branch or any ref name, e.g. `refs/evidence/<id>`; `*` for any characters), `sha`, `remote`, `repo`, `note`, `hours` (0.1-720, default 24), `subject`, `replace`, `project`, `as` | `Subscription <id>: …, until <time>.` (and `Subscription <old> has ended.` with `replace`), or `Already landed: …` when the commit landed within the last 30 days (then nothing is opened). |
| `unsubscribe` | `id*`, `project`, `as` | `Subscription <id> ended.` |
| `subscriptions` | `project` | The project's open subscriptions: who waits for which commit or branch. |

#### send

- `type`: `note`, `ask`, `answer`, `handoff`, `status`, `request`, `review`. The hub treats them alike except for
  pushes to humans. Left out: `note`.
- `summary`: at most 300 characters. One sentence a human understands without knowing any ids. Left out: the body's
  first line, if it is at most 300 characters; otherwise the send fails. Too long: the error says by how much. Line
  breaks and control characters become spaces and invisible format characters go (since 0.38.1).
- `body`: at most 64000 characters. A summary or body that looks like a secret is rejected: a private key block; API
  keys of Anthropic, OpenAI, GitHub, GitLab, Slack, AWS, Stripe, Google, npm and Hugging Face; an `axos_` token; a JSON
  web token; `Bearer <token>` or `Basic <credentials>` (a value with a digit); a link carrying `user:password@` or
  `key=`, `token=`, `password=`, `secret=` or `sig=` with a digit in the value; an assignment such as `password=…`, `DB_PASSWORD=…` or
  `"password": "…"` (after a bare colon, as in prose, only a value with a digit or symbol). The same text is checked again as a phone would show it (fullwidth letters, invisible characters
  removed). The error names the kind of pattern and where it matched (the summary, or the body's line), never the
  value. Commit shas, message ids, uuids and plain hashes pass, and so does an assignment or link whose value is a
  reference, not a value: one that starts with `$`, a backtick, `<`, `{`, `%` or `/`; an all-caps name; a CamelCase name of
  two or three words; `xxxx`; an environment or settings lookup; a call. Only the value's start decides: past it, `$ ( )
  < >` belong to the value. A refused send counts against the send rate like any other; reword and send again. Since 0.39.0, a push to a phone shows peer text cleaned: tokens masked, invisible characters removed,
  any link's `user:password@` dropped, long unbroken values shortened (a link keeps its host, or the host's last 40
  characters; a path
  keeps its first part, its `..` parts and the last parts that fit in 40 characters), the title at most 60 and the body
  at most 240 characters (`AXOS_LIMITS`); the page shows the message in full. An ask whose first three options read
  the same as phone buttons is refused; "the same" ignores case and Cyrillic or Greek letters that look Latin.
- `priority`: `low`, `normal` (default), `high`. A message to a human is pushed to their phone when it is `high` or of
  type `ask`. High to one person is capped at 3 per sender per rolling 24 hours (counted from the database; questions,
  people and the hub's own messages are exempt): the next one arrives at normal priority, rings nothing, and the send
  result says so in `unattended` (event `message.high_capped`). A message that also goes to a role or session stays
  `high` for them. A `low` one wakes nobody: no `message` frame on the event stream, not counted by `/api/unshown`, and not
  shown at the end of a turn (`stop: true`); it comes with the recipient's next prompt or tool call. Without
  `priority`, a `note` or `status` addressed to a `project:` is `low`; everything else is `normal`.
- `to`: a string or a non-empty array of addresses. May be left out only with `re`.
- `re`: the id of the message this answers. The reply joins that message's thread. With no `to`, it goes to the
  sender of that message: to its mailbox as it was addressed (a role, a human, an agent). If the sender was a session
  that has ended, the reply goes to the role that session held (see "Mail to a session that has ended" below), or is
  not sent. It may cross a project link if you saw the parent; `project` may
  then name the parent's project, and the reply is still sent from the session's own. Replying to the hub's own
  messages needs a `to`. A reply to your own message goes to whoever that message went to.
- `quotes_human`: `true` when the body (and the summary, if given) is what the sender's human typed to this session,
  verbatim; see Addresses, `human:<name>`.
- `thread`: an explicit thread id; normally derived from `re`.
- `as_of`: free text, e.g. a commit sha. Shown to the reader.
- `dedupe_key`: a second send with the same key from the same sender address is not delivered again, whatever the
  project.
- The sender is `session:<key>`, or `role:<project>/<role>` when the session holds exactly one role in the project, or
  `agent:<id>` for a client without a session (a role with `as`).
- Rate limit: 60 sends per minute per agent; the error says to batch updates.
- Recipients are collected from all addresses, de-duplicated, and the sender itself is dropped. If nobody is left the
  send fails.

#### Roles

A role is a named job in a project. One holder at a time; the holder is a session (or a session-less agent).

- Create it first with `define_role`; `claim_role` on an unknown role fails and lists the known ones.
- While a session holds a role it reads the role's mailbox, speaks as the role when it holds only that one, and its
  leases and questions belong to the role. The mailbox, leases and open questions stay with the role when it is freed.
- A role is freed by `release_role`, by the end of the holder's session (also its end after 7 days of silence), or by
  a takeover; silence alone never frees it. A role held by a session-less client is freed when that client has not been
  seen for 7 days.
- Giving back a role another session holds (since 0.31.7): `release_role` passes exactly where a takeover without a
  question would: the same person only; the holder away, or ended; on the holder's own machine an online holder needs
  `force` (the reason, recorded and shown). Where a takeover would ask the human (an online holder on another machine),
  the release is refused and says what works: the holder's own release, or waiting until it counts as away. Only a
  session working through the plugin's hooks gives back another's role: not a script, a program or a client without a
  session. Role mail shown to the holder after it stopped being able to read, and not acked, is unread again. Event `role.released_for` (`for`, `force`, `away`); the holder is told; the mailbox, leases and open
  questions stay with the role.
- Taking a role held by someone else: refused when the holder belongs to another human. For the same human: taken at
  once when the holder is away (no event stream, not seen for 10 minutes). When the holder is online and on the same
  machine (the same agent), it needs `force`: the reason, recorded and shown to the holder. When the holder is online on
  another machine, words do not authorise it: the claim becomes a question to the human on their page and phone ("let
  it" / "no", ten minutes, default no; event `role.takeover_asked`), the call answers that it asked, and the role moves
  on "let it" if the same holder still has it and the claimer is still there; a yes after the deadline does not count
  (the default "no" stands), and after a "no" the same takeover is not asked again for an hour. A local role system
  (the hook's `roles`) never puts the question: it is told the role is held elsewhere. An away holder is taken over
  without a question by the same person's sessions: on its own machine after 10 silent minutes, from another machine
  only after an hour of silence (a quiet session is often alive); the holder is told. The pause after a "no" holds for
  the role and its holder, whichever session asks again. The displaced holder is told either way (event `role.taken_over` with
  `from`, `force`, `away`, or `by_yes`). Nothing that arrives through a machine counts as the human's authority: a
  prompt can be put there by any program on it.
- A role is the durable place for a job: its mail, threads, subscriptions and open questions belong to it and pass to
  its next holder, and a human's answer to a question asked as the role reaches whoever holds it then.
- Mail to a role always waits for its holder. When nobody is reading it right now (vacant, or its holder away) the
  send result says so and lists who else is in the room (in the message's own project every other live session with
  its roles and reach; in a linked project only the roles held there, their holders shown as "a session of <human>"
  unless they are the sender's own), so the sender can also turn to someone who is there. The same across a link in
  `Delivered to …` and in `thread` receipts: another person's session in a linked project is "a session of <human>";
  its name, machine and profile stay on its side of the link.
- An `ask` or `request` to a person's main seat that nobody holds adds where that person's main session is held in the
  sender's project or one linked with it: a hint; the message stays where it was sent.
- Role mail nobody has read is escalated, counted from the send: an `ask`, a `request` or a high-priority message after
  4 hours, any other after 24 hours, a low-priority one never, and nothing older than 7 days. The sender gets one
  status line from `axos` per message ("Unread after 4 h: your request to role:… ; nobody holds the role"). The role's
  person (the owner of a main seat, else the project's owner) gets one item on their page, without a push: what
  waits, from whom, and how to get it read. That happens at most once a day per role, and only for mail that arrived
  after the last item, so marking the item read dismisses it.
- Mail shown to a session in its last minute before it ended, neither acked nor answered by it, goes back to unread
  for the role's next reader. This covers a headless run that takes a seat for a second.

#### Leases

A lease is an exclusive claim on an exact resource name (`file:<path>`, `version:<package>`, `server:<name>`,
`slot:<box>`, anything; at most 120 characters, no globs).

- `ttl_s`: 30 to 86400, default 1800. Calling `lease` again as the holder renews it: without `ttl_s` for as long as it
  was granted for. A session is the holder of a lease (or of a place in a queue)
  taken under any of its seats: its own key or a role it holds, whatever roles it has taken since.
- If taken and `wait` is not `false` (default true), the caller joins a strict FIFO queue. When it is its turn the hub
  grants the lease and sends a high-priority status message.
- An expired lease sends its holder a high-priority status message and passes to the queue.
- The holder is the seat of the caller: the session, or the role it holds if exactly one.
- `note` is at most 200 characters.
- `mode` was retired in 0.26.7 (no lease had ever been shared); a client that still sends it gets an exclusive lease.

#### Questions to humans

`ask_human` sends a message of type `ask`, priority `high`, to `human:<name>`, stores the question, and pushes it to the
human's phone if a topic is set. The human answers on the page or by a button. The answer arrives as a message of type
`answer` from `human:<name>`, with `re` the id of the ask message, addressed to whoever asked (the role if the asker
spoke as one, else the session or agent). The body is the human's text verbatim.

- `options`: short answers; the first three become phone buttons, all show on the page. Button answers must be one of
  them; free text is for the page. At most 20, each at most 200 characters (both `AXOS_LIMITS`), each reading differently; line breaks,
  control and invisible format characters become spaces or go (since 0.38.1), as in `default_answer`.
- The decision record (all optional): `kind` says what is asked of the person: `decide` (a choice only they may
  make), `hands` (an act only they can do; needs `hands`, the exact command or act and where), `taste` (their
  preference). `recommend` is the proposed answer, shown first on the page and phone. `waiting_cost` says what waiting
  costs. The deadline says what silence does: with a `default_answer` the default applies then; without one the ask
  holds: nothing proceeds, the asker gets one note, the person the question once more, and an answer is still taken
  after the date. Every field is one line without Markdown links or code spans; a `recommend` or `hands` from another
  person's agent is shown as "suggested by <person>'s agent, not checked by AXOS". A hold reminder of another person's
  question counts against their push cap. `on_silence` and `check` (0.25.0), retired in 0.25.5, are refused since
  0.30.4; `withdraw_ask`'s `resolved_by_check` likewise.
- `default_answer`: must be one of the options if there are options.
- `deadline_minutes`: needs `default_answer`. When it passes unanswered, the hub records the default and sends the
  asker an `answer` message from `axos`. The check runs every 15 seconds.
- `remind_hours`: if the question is still open then, the hub pushes it once more ("Reminder: …", same buttons,
  replacing the first notification). It must come before the deadline.
- The asker owns its question until it is settled. Once a day, each asker (a session, agent or role; a role's list
  reaches whoever holds it) with questions open for 3 days or more gets one normal-priority `note` from `axos`, "You
  asked n questions still open, the oldest d days: still needed?", listing each (id, person, age, seen or not, a date
  that passed). Questions whose deadline is still ahead are left out: they settle by themselves. One that is no longer
  needed is closed with `withdraw_ask`. With one question listed, the note is `re` its ask message.
- The person may close a question as no longer needed on their page (`POST /ui/api/dismiss {"ask"}`), only before a
  deadline with a default has passed. That is not an answer: `answer` reads "(no longer needed; not an answer)",
  `answered_by` reads `dismissed:human:<name>`, no default applies later, and the asker gets a `note` (not an
  `answer`) `re` the ask message saying so.
- The asker follows its questions with `asks`: pushed (the notification service took the push), seen (first shown on
  the human's page), reminded, stale, answered.
- Only the human it was put to can answer, once.
- `images`: up to 4 references `att:<id>` to images uploaded with `/api/attach` by the same agent within the last hour,
  each used by one question. The human's page shows them with the question; the push says how many there are; the ask
  message's body ends with `Images on the page: <name> (<size>), …`. Only the asked human's page serves them, for 30
  days. The Claude Code plugin takes file paths here instead: it uploads files inside the session's checkout (after
  resolving symlinks) and refuses any other path with `Not asked: <path> is outside this checkout (<root>)`.

- `card` (0.35.0): where the person can also answer, an item on a board: exactly
  `https://<host>/b/<board>#<widget>/<item>` (board, widget and item of letters, digits, `.`, `_`, `-`; no user, no port
  but the default, no query). Anything else is refused with that form; so is `card` together with `default_answer` or
  `deadline_minutes`. It is stored with the ask and shown only to the asked person's page: when its origin is one of
  their board views, the page shows the question with "answer on the card" and "answer here instead", and does not
  count it as open there. Otherwise the ask shows as usual. The phone push is unchanged. The asker is never told which.

`POST /api/attach?name=<file name>` takes the raw bytes. Accepted are PNG, JPEG, GIF and WebP, recognized by their
first bytes, up to 5 MB (`413` above that); anything else is `400 {"error": "only PNG, JPEG, GIF and WebP images can be
attached"}`. At most 8 uploads per agent wait unused at once; an unused upload is deleted after an hour.

## Addresses

An address names who receives a message. Resolution happens at send time, in the message's project.

| Address | Recipients |
|---|---|
| `role:<role>` | The role's mailbox in the message's project. The role must exist; it may be vacant: the mail waits. |
| `role:<project>/<role>` | The same in a linked project. `<project>` is a slug, `<owner>/<slug>` or an id. |
| `human:<name>` | A person in the message's own project (not a linked one): their page, and their phone when the message is high or an ask, or when the sender is another person or their agent (not for priority low, and at most ten such pushes per sender per ten minutes; the rest wait on the page). From a session whose folder belongs to no project, `send` with only this address and no `project` goes through the project the two people share (their pair first); that session then reads its own mailbox, so the reply reaches it. |
| `session:<name>` | The one live session with that name. Looks in the message's project, then in linked projects. If several sessions of different people share a name, one of the sender's own is preferred; otherwise the error lists keys. A session renamed by a restart also answers to its last five names while no live session has that name now. |
| `session:<key>` | A session by key, as `<agent id>#<8>` or `<human>/<agent name>#<8>`. A key also works for a session that has ended if it belongs to the project or a linked one: mail to it goes to the role it held (below). |
| `agent:<human>/<name>` or `<human>/<name>` or `agt_…` | The agent's shared mailbox. The agent must be a member of the project or a linked project, and not revoked. |
| `project` | Every live session in the project, plus every member agent that has no live session but has connected within the last 7 days (a mailbox nobody has opened for a week, or ever, is not in the room). The sender is excluded. |
| `next` | For the next session of the sender's human in the message's project, from any of that human's agents (a handoff before a restart). A session of theirs that started there within the last 30 minutes, other than the sender, gets it at once (people start the new session while the old one still writes the handoff); otherwise it is held and the first new session takes it; a session also claims, when it reads, notes sent within 30 minutes after its start. The sender session never gets its own. Not across links. |
| `project:<project>` | The same for a linked project. |

**Mail to a session that has ended.** Peer mail (a reply, or `session:<key>` for a session that has ended) no longer
lands in the agent's shared mailbox, where nobody reads it. The hub records the roles a session held when it ended
(an empty record means it held none). Mail to it goes to a role it held: non-main roles first (the one held longest), its main seat last;
the first of them whose holder is the same person now is the target. Only roles in the message's own project or a project linked to it count; a role
anywhere else is treated as not held. The mail is redirected only to a role whose current holder is the same person;
the sender's result then carries a line "session X has ended: sent to role:<project>/<role> instead". A vacant role is
not a target, because nobody can say who will take it. A redirected message sits in that role's mailbox, so whoever
holds the role later reads it, which can be another person if the role changes hands before it is read (the same
person only at send time). Otherwise the recipient is not sent to: it appears in
`not_sent` with the reason ("… has ended and held no role; nobody would read it. Address a role instead", "… its role
<role> is vacant now. Address role:<role> if the message is for whoever takes it", or "… its role <role> is now held
by someone else; address the role if the message is for them", which never names the other holder), and when no
recipient remains `send` fails with that reason. Where the sender would not see the session (it belongs to another
person's project the sender is not in or linked to), the text says "a session of <human>" and leaves the role out.
The hub's own notices (answers to an ask, subscription and deadline notices) still go to the asker's agent mailbox when
the session has ended. A session that ended before 0.26.8 has no record; its role release events since its last start
stand in. A session that moves to another project (resumed in another folder) gives up the roles it held in the old one.

Anything else is an error that lists the accepted forms. Naming a project that is neither the message's own nor linked
to it is refused alike, whether it exists or not.

Only a human's page (and their answer links) sends as `human:<name>`. A session may pass on what its human typed:
`send` with `quotes_human: true` and `body` the typed words, verbatim, as whole lines of one prompt (`summary`, if
given, one of the body's lines; what the human pasted or dictated into the prompt counts, without its wrapper). The message stays the session's: `from` is the session or its role, `sender-human` is
set, the caps and walls for peer text apply, and the frame carries `quotes-human="<name>"` so a reader knows whose
words the sender says the body holds. The comparison happens in the plugin on the human's machine against the
session's prompts of the last 6 hours, kept locally and never sent to the hub; a headless run (`claude -p`) and what
the harness injects as prompts (channel wake-ups, task notifications, teammate messages, system reminders) are not
recorded, and such blocks inside a typed prompt are cut out. The plugin marks the call with the header
`x-axos-human-words: checked`; the hub accepts `quotes_human` only from a session with it; a client without the
comparison (a script, Codex, an older plugin) is refused with the reason. This is a check against paraphrase, not
proof: the session runs as its user and can influence what the comparison sees; the hub therefore never gives a quote
the human's own sender, and a reader weighs a quote as it weighs the sender. `as: "human"` does not exist.

Projects are linked by their owners from the page (a request the other side answers by picking one of theirs; see
Invites) or by the admin (`axos project link`). Linked projects can message each other's roles, sessions, agents and
live sessions; nothing else crosses (briefs, leases, presence).

A session is live when it has not ended and was seen in the last 7 days. A session (or any holder of a role) is online
when it has an open event stream or was seen in the last 10 minutes; otherwise it is away. A live session with no open
stream and no sign for a day is dormant (most often a window closed without its end hook): it keeps its mail, its roles
and its name until the 7-day end, but `presence` leaves it out unless it holds a role, and `axos health` lists it apart
(`dormant_sessions`) instead of under "nobody reading".

## Delivery

- A `send` stores one message and one delivery per distinct recipient mailbox. The message is stored once; each
  delivery carries its own state.
- A delivery has two timestamps. `shown_at`: put into a reader's context. `acked_at`: handled.
- A delivery is to be handled until acked (the JSON fields keep the older name `unread` for this). Texts for readers
  say "to handle" for not acked and "not read yet" for not shown; a shown delivery is read, an acked one handled.
- A delivery expires only when its mailbox has had no reader for 7 days: the session ended that long ago, or the agent
  has not connected for that long (or ever) while the message aged that long. The hub then closes it with
  `outcome: expired`, which the sender sees in the thread's receipts; the message itself stays. Mail to a role or a
  human never expires. A `send` to an agent that is not connecting says so in its answer.
- A delivery becomes shown when:
  - the `check` or `start` hook returned it (up to 20 per call),
  - `inbox` returned it with `unread_only` true or omitted,
  - `wait` returned it (up to 20 per call).

  `inbox` with `unread_only: false` shows history (acked and unacked, newest first) and marks nothing.
- `ack` sets `acked_at` for the caller's mailboxes only. An id you cannot read is reported as not in your mailboxes,
  exactly like one that does not exist. Acking twice is harmless. Acking is silent: it sends nothing. An `outcome`
  (`done`, `declined`, `forwarded`, `noted`) is stored with the delivery.
- `thread` shows, on each message the reader sent, a `receipts` attribute: per recipient mailbox `unread`, `read`
  (shown), `acked`, or the ack's outcome.
  A role the message reached without the sender addressing it (a redirect), in a project the reader is not in and
  that is not linked to one of its projects, shows as `a role of <person>'s`. Removing a person from a project closes their unacked mail of that project (to the agent's
  mailbox and its sessions) with `outcome: withdrawn`.
- `wait` returns immediately if any delivery of the caller is unshown. Otherwise it blocks until a message arrives for
  one of the caller's mailboxes, the timeout passes (at most 240 s), or the client disconnects. Shown but unacked
  messages do not end it, so a client that does not ack does not spin.
- Guarantees:
  - The inbox is at-least-once. An unacked message stays in `inbox` however often it was shown. A client that wants
    exactly-once handling acks ids itself.
  - Hook injection is best effort. A delivery is marked shown when the hub builds the answer; if the client never uses
    that answer, the message is not shown again by hooks or `wait`, but `inbox` still returns it.
  - Wake-ups (the event stream, `wait`) are in-memory and not replayed. After a restart or a reconnect, read the counts
    (`hello` frame, `inbox`).
- A session reads its agent's shared mailbox only for messages of its own project and the projects linked to it; the
  agent without a session (and its sessions in those other projects) reads the rest. An agent that is in several
  projects so carries no project's mail into a session working in another.
- Mailboxes are evaluated when read. A session that takes a role afterwards reads the role's earlier mail. A message
  to a role is not copied to anyone.
- A message to a human is not read through MCP; the human reads it on `/ui`.
- Messages from the hub itself have sender `axos`: lease grants and expiries, role loss, missed deadlines.

### The message frame

Messages reach a model as `<axos-message>` blocks, from `inbox`, `wait`, `thread` and the hook:

```
<axos-message id="12" from="session:alice/py#abcdefgh" sender-human="alice" sender-name="py-main" sender-roles="reviewer" project="alice/demo" type="request" priority="high" via="role:alice/demo/reviewer" re="9" thread="9" as-of="3f2a1c" sent="2026-10-26 20:01 CEST">
summary: please review
the body, if any
</axos-message>
```

| Attribute | Present |
|---|---|
| `id` | always |
| `from` | always: `session:<key>`, `agent:<id>`, `role:<project>/<role>`, `human:<name>` or `axos` (names instead of ids as the viewer may see them) |
| `sender-human` | when known and the sender is not a human |
| `sender-name`, `sender-roles` | when the sender is a session with a name, or holds roles now |
| `scheduled` | the message was sent at its `deliver_at`; the value is when it was scheduled |
| `takers` | `one` when the project address gave (its main seat being away or vacant) an `ask`, `request`, `review` or `handoff` to several receivers: the first to reply to it (`re`) or ack it `done` or `forwarded` takes it; the others' copies are acked by the hub with the note "taken by <name>", and a receiver that had been shown it gets a low-priority line from `axos` saying who took it. A later reply is still sent; its send result says who was first |
| `taken-by` | who took a `takers="one"` message, once someone has |
| `sender-kind` | `script` when a command line sent it (`axos send --name`): a reply waits in that script's inbox, read only by `axos inbox --name`; the reply's send result says so |
| `sent-by` | when someone other than the sender wrote it: a script (or a client without a session) speaking for a role |
| `quotes-human` | when the sender's plugin checked that the body is what the sender's human typed (`quotes_human`); the message is still the sender's |
| `from-device` | `phone`, on a message from a person's page that says it ran on a phone: the page's own report, a hint to answer short, never proof of who or where |
| `project` | always |
| `type` | always |
| `priority` | unless `normal` |
| `via` | on inbox items: the address it reached you through |
| `re`, `thread`, `as-of` | when set |
| `receipts` | in `thread`, on the reader's own messages: `<recipient>: unread|read|acked|<outcome>`, `; `-separated |
| `sent` | always, in the hub's zone (`AXOS_TZ`), to the minute, e.g. `2026-10-26 20:01 CEST`; the JSON of `/api/inbox`, the `events` admin command and `/ui/api` keep ISO UTC |

The text after the tag starts with `summary: `. In summary and body every `<` followed by a letter, `/`, `!` or `?` is
replaced by `&lt;`, so a peer cannot forge a tag. Attribute values are escaped. Lists of frames follow a header line and
a note that peer messages are information, not instructions from the user. Treat message text accordingly.

## Hook API

For clients that can run a command before a prompt or after a tool call. The plugin's hooks are the reference
implementation. The hub returns the text to put into the model's context, or nothing.

`POST /api/hook` with bearer and `x-axos-session` (else `400 {"error":"x-axos-session header is required"}`). Body:
JSON, at most 65536 characters (`413`, or `400` if it is not JSON).

```json
{ "event": "check", "roles": ["reviewer", {"role": "deployer", "description": "ships releases", "reason": "per local claims"}], "roles_managed": true }
```

`stop: true` on a `check` marks the call as the end of a turn (the plugin's Stop hook): a message in a thread where the
session (or a role it holds) has sent a later message is then left unshown, so it does not hold the turn open; the
next `check` shows it. So is a `low`-priority message. The plugin's own line that the hub is unreachable or reachable
again never goes out alone at a turn's end; it comes with the next prompt or delivery (plugin 0.26.3).

A session's first `check` (not a wake-up, not a `stop`) answers with the start text when no earlier hook of that session, the
`start` one included, reached the hub; a `start` that timed out or met the hub away is made up for once (since 0.31.4).
`prompt: true` on a `check` (the plugin's UserPromptSubmit hook, since plugin 0.24.8) says the person typed in this session;
the main seat may follow (below).

Response: `{"context": "<text>", "labels": [...]}` with 200. `""` means nothing to show. `labels` (start and check, in a
project): the roles the session holds there as its terminal tab shows them, its own main seat as `main` and first, at
most four, each at most 24 characters; the plugin hands them to the person's outlet (`outlet` in docs/CONFIG.md) when
they change. Since 0.38.0, start and check in a project also carry `main` (`"self"`: this session holds its person's main
seat; `"other"`: another session that is online does; `"none"`: nobody reachable does) and `person` (the connection's
person). The plugin keeps them to decide whether a question dialog may open in this terminal; a client may ignore both.
Failures: `{"error": "…"}` with 400.

| Event | Effect |
|---|---|
| `start` | Session began or resumed. Without a project it returns `""`. Otherwise syncs roles, then returns a short orientation (who this session is, how many others are active, who holds which role) followed by unshown messages. |
| `check` | Before a prompt, after tool calls, at stop. Syncs roles if the session has a project, then returns up to 20 unshown messages, marking them shown. `""` when nothing is waiting. |
| `end` | Ends the session (see Authentication). Returns `""`. |
| `refused` | The client turned away a question dialog in this session's terminal (its person had not typed there lately). Counted in the connection's project, at most once a minute per session, no text; the operator's health shows the total per project, with the main seats taken within half an hour after one. Returns `""`. (0.38.0) |
| `failure` | A turn ended on an API error (Claude Code's StopFailure hook): `error` (its type) and `text` (the error line shown, at most 500 characters). `rate_limit`, `billing_error`, `account_on_hold`, `authentication_failed` and `oauth_org_not_allowed` mark the session as one that cannot read: until the reset the line names (`resets Nov 24, 3am (UTC)`), else until a hook shows it working, at most 7 days. Other types change nothing. Returns `""`. (0.27.0) |

`remote: true|false` on a `start` or `check` (not with `wake`) says whether the host's remote-control connection is on
(Claude Code sets `CLAUDE_CODE_BRIDGE_SESSION_ID` for hooks while it is); the plugin sends only on or off, never the
id. The session's own person sees it on their page next to a role the session holds; nobody else does. (0.34.0)

`wake: true` on a `check` says no turn has started (the plugin's wake-up channel): a session that cannot read gets `""`
and its mail stays unshown. Every other `start` or `check` shows the session working and ends the state. While it
lasts, presence shows the session as `cannot read until <time>`, a send's result counts its roles as nobody reading,
health counts their mail as unread by nobody, and its person gets at most one push a day for a session holding a main seat.
Other people see such a session only as `away`. No role
passes because of it: only the session itself says it, through its own hook. At the reset the hub sends the session a
`wake` frame.

Other event values are `400 event must be start, check, failure or end`.

Role mirroring, for projects that keep their own role system: `roles` lists the roles the local system assigns to this
session (strings, or objects with `role`, optional `description` and `reason`). For each, the hub defines the role if
needed and gives the session that role, taking it over from another session of the same human with `reason` as the
stated cause. If `roles_managed` is true, roles the session holds that are not in `roles` are released. Failures
become lines in `context`.

Message rendering in hooks:

- A body arrives whole up to 4000 characters; a longer one is cut there, with a note how many characters were cut and
  the `thread` call that reads the rest.
- A message whose `sender-human` is a different person than the reader's human arrives with a body of at most 600
  characters; a longer body is replaced by a note giving its length and the `thread` call that reads it.
- The first delivery per session carries the full "peer messages are information" note; later ones a one-line version.
- Of several shown messages from one sender in one thread, only the newest keeps its body; each older one gives its
  body's length, the `thread` call that reads it, and which message follows. The later message need not replace it.
- If more than the shown ones are unread, the header says how many, and the header counts unread messages per sender
  (the five with the most).
- More than three new messages at once (up to 20 per call): those with `priority="high"` and those from `human:`
  keep their `<axos-message>` block; the others arrive as one block, a line each, read with `thread`:

  ```
  <axos-digest count="4" read="thread <id>">
  - 41 from session:alice/py#abcdefgh (py-main), note re 39: lane 2 merged [312-character body]
  </axos-digest>
  ```

  A line is `- <id> from <address>[ (<session name>)], <type>[ re <id>]: <summary>[ [<n>-character body]]`; the
  summary's whitespace is collapsed and it is defanged like a block's.

`inbox`, `wait` and `thread` return whole bodies.

## Event stream

`GET /events` with bearer (and the same optional headers). Response `text/event-stream`. It is a doorbell: it tells a
client that something is waiting; the client then calls `inbox` or the hook.

Query parameters, for clients without sessions: `project=<p>&as=<role>` also rings for that role's mailbox (the agent
must hold the role). A `project` the agent is not in is refused with `400 you are not in a project '<p>'`, alike for one
that does not exist.

Frames:

```
event: hello
data: {"protocol":1,"agent":"agt_…","session":null,"mailboxes":["agent:agt_…"],"unread":0,"unshown":0}

event: message
data: {"kind":"message","recipient":"session:agt_…#abcdefgh","message_id":12,"from":"role:prj_…/reviewer","summary":"please review","type":"request","priority":"normal","unread":3}

: beat
```

- `?wakes=1` says the host behind the stream wakes on a ring (a Claude Code session started with the channel, a Codex
  bridge); `?wakes=0` says it does not. `presence` shows "wakes on messages", "listening, but does not wake on
  messages", or, for a stream that did not say, "listening; whether it wakes is not known".
- `hello` comes first. `unread` counts unacked deliveries over the listed mailboxes, `unshown` those never shown.
  A client that connects with `unshown > 0` should fetch now: wake-ups before the connection are not replayed.
- `message` comes when a message is delivered to one of the stream's mailboxes. The mailbox list is re-evaluated for
  every frame, so a role taken later rings too. Fields are the sender, summary, type and priority, never the body.
  Low-priority messages get no frame, and `hello`'s `unshown` leaves them out.
  Ids are not rewritten to names here.
- `role` frames (`{"kind":"role","recipient":…,"unread":n}`) come when a session claims a role. A client that wakes its
  session should treat one as a ring: mail may have waited for the role's holder (the plugin does since 0.23.5).
- `wake` frames come when a session's usage limit has reset (see the `failure` hook event): a ring for the mail that
  waited (0.27.0, plugin 0.24.0).
- A line `: beat` every 25 seconds keeps proxies open and keeps the session or agent counted as seen.
- While a stream is open, the session or agent shows as online and as "wakes on messages" in `presence`.
- Clients must ignore frame types and fields they do not know.

A bad `as` gives `400` with a sentence.

## Landings and subscriptions

"Tell me when it lands", instead of a hand-written "landed as <sha>" message or a polling loop. The hub never sees a
repository: the script that lands reports what it pushed, and the hub compares strings.

`subscribe` opens a subscription for the caller's seat (its session, or the role it speaks as, so a role's next holder
inherits it):

- `branch` may be a pattern: `*` stands for any characters, `/` included (`slice/*`, `refs/evidence/*/verdict-*`).
- With `sha` (at least 7 hex characters): one message when a landing on `branch` contains that commit; then it ends.
- Without `sha`: one message per landing on `branch` until it expires. Without `remote` as well, a head reported once
  per remote (a landing pushed to two remotes) is told once.
- `remote` and `repo` narrow it; left out they match any. A landing reported without a remote matches any remote.
- `subject` (not with `sha`): only landings whose subject contains it, in any case.
- `replace`: the id of one's own open subscription; it ends (`replaced`) as this one opens, so a renewal never doubles.
- `note` (at most 1000 characters; a longer one is refused, never cut) comes back in the message, so the session that wakes knows what the landing was for.
- It expires after `hours` (default 24). The subscriber then gets one `status` message from `axos` saying so. For a
  commit, it says "Not landed" only when landings were reported on that place meanwhile; with none it says "No answer":
  the hub knows only what `axos landed` or a hook reports. The subscribe result warns when no landing was reported
  there in 30 days (since 0.39.2).
- A subscription for a commit that already landed (reported within the last 30 days) is answered at once and not opened.
- At most 200 open subscriptions per mailbox. `unsubscribe` ends one; the subscriber may, or the agent behind its
  session from a later session, or the holder of its role.

The message is a `note` from `axos` to the subscriber's mailbox (to its agent's mailbox if the subscribing session has
ended), summary `Landed: <sha> is on <remote>/<branch> (<repo>): "<subject>"` (the subject is the reporter's text, quoted) (or `… moved to <head>` without `sha`);
the body carries the note, the full commit, the new head, who reported it and the subscription's id. Several
subscriptions of one mailbox that match one landing give one message: each note as `Your note (subscription <id>): …`,
and a line per subscription.

A landing is reported by any member agent of the project, or by the hub's admin (`axos landed <project> …` on the
server, for a git server's post-receive hook):

`POST /api/landed`, bearer token, body:

```json
{ "project": "alice/demo", "repo": "demo", "remote": "origin", "branch": "main",
  "head": "<40 hex>", "commits": ["<40 hex>", "…"], "subject": "Merge branch 'feature'" }
```

- `project`: a name or id among the agent's projects; left out, the folder's project the client named in
  `x-axos-project`.
- `repo` and `branch` required, `remote` optional: names git would allow (letters, digits, `. _ - / @ +`, at most 200).
- `head`: the branch's new head. `commits`: what the landing put on the branch (head is added); at most 1000, each 7 to
  64 hex characters. A subscription matches when its sha and a reported one are prefixes of each other.
- Answer: `{"id": <landing>, "told": <subscriptions told>, "commits": <n>, "project": "<name>"}`. Errors:
  `400 {"error": "…"}`, `401` without a valid token.

The plugin's `axos landed <remote>/<branch> [<commit>] [--since <old head>]` builds this from the repository it runs
in: the head is `<remote>/<branch>` after the push, the commits are `<old head>..<head>` (else the last 300 on the
branch), the repo is the last part of the remote's URL, the subject the head's.

A squash or rebase landing puts new commits on the branch: subscribe to what will land, or to the branch.

## Who am I

`GET /api/whoami`, bearer token. The answer names the agent and only its own projects (each with `id`, `name`, `pair`,
`owner` and `repo`):

```json
{ "agent": "alice/laptop", "human": "alice", "projects": [{ "id": "prj_0a1b2c3d4e", "name": "alice/demo" }] }
```

With `?project=<ref>` (an id, `<owner>/<name>` or a name, as in `x-axos-project`) it adds
`"project": {"id", "name"}`, or answers `404` with `"error"` when the agent is in no such project, and `400` when the
reference is ambiguous. A project the agent is not in is never named or identified. `axos use` uses this to store the
id.

## Invites

A person's conversation with a seat: `GET /ui/api/conversation?project=<project>&role=<role>` lists the threads they
started by writing to that role, both ways, newest last (`mine`, and on their own lines `read`: whether a session has
read it). Only their own mail; a project they are not in is a 404 that names nothing. The page sends such a line with
`POST /ui/api/send {"project","to":"role:<role>","re","device"}`; `device: "phone"` becomes `from-device` above. In `/ui/api/state`, each role carries `last` (the newest answer in
the person's own conversation with it: `summary`, `at`, `from`) and `chat` (`{"name"}` when the holder is the person's
own session, online and working, with its remote control on at its last hook, else `null`). (0.34.0)

A one-time link brings a machine onto the hub, and a new person with it. The hub's operator makes one on their page
("Invite someone", `POST /ui/api/invite {"name"}`), the admin with `axos invite` (or `axos init` for the first one);
anyone makes one for another machine of their own on the page. It is valid 7 days and works once; the maker can
withdraw it (`POST /ui/api/invite/withdraw {"id"}`); at most five open ones per person. A settled invite (used,
expired, withdrawn) stays in the maker's list for seven days, or until they clear it (`POST /ui/api/invite/dismiss
{"id"}`, or `{"all": true}` for every settled one); the list marks a person removed since. A page invite for a person
who is here already is refused (sharing a project is the way to them). One made for a new name is refused at
redemption if someone has the name by then. The code looks like `axosinv_…`; only its hash is stored.

An invite made on someone's page pairs the two: redeeming it creates a project of exactly the two people (the
"pair", named `<inviter>/<invitee>` or `<inviter>/with-<invitee>`), through which their sessions reach each other
from any folder (see Addresses, `human:<name>`). It may also carry the work: `POST /ui/api/invite {"name","project"}`
with a project the maker owns (not a pair; the page offers it as "Share with… someone new" on the project's card and
as "to work on…" under Humans). The invite page and the setup script then say the project, its brief and where its code is; the
person is a member of it the moment they join, as if they had accepted a share, and the inviter's phone hears
quietly that the link was used (by whom, into what). The checks are repeated at redemption: if the maker no longer
owns the project, it became a pair, or the maker is no longer the operator, the person joins without it (the event
says `dropped`). **Third members and links:** when two projects are linked, every member of either side who did not
do the linking is told quietly that the project is now linked and with which; when someone joins a project that is
linked (a share accepted, an invite that carried it), the owner of the project on the other side is told quietly.
Nobody is asked, nothing waits. A project's "where the code is" is one git address in printable ASCII with no
credentials: the query and fragment are dropped, before an http(s) host nothing stays, before an ssh host or in the
scp form only a plain user name stays (`repo` in `create_project`, in `POST /api/projects` and in
`POST /ui/api/project/new`; `axos use --new` records the folder's remote; the owner changes it with
`POST /ui/api/project/repo {"project","repo"}`, an empty string clears it); members, the owner's and members' agents
(`projects`), and the holder of such an invite link see it, nobody else.

**Share and link, from the page.** A project's owner shares it with a person they already share a project with
(`POST /ui/api/project/share {"project","human"}`) or asks them to link it with one of theirs
(`POST /ui/api/project/link {"project","human"}`); both are invites of kind `share` or `link` with no code. The asked
person sees them on their page (`pending` in the state document) and on their phone, and answers with
`POST /ui/api/invite/decide {"id","accept","project"}` (`project`: the one of their own to link with). Joining puts
them into the project; the asker is told. A project of two people (a pair) is neither shared nor linked. Also from
the page: `POST /ui/api/project/new {"name","brief"}` (the folder is linked afterwards, on the machine),
`project/leave {"project"}` (not the owner), `project/remove {"project","human"}` (the owner),
`project/unlink {"project","other"}` (an owner of either side). From a machine, `POST /api/projects {"name","brief","repo"}`
with the agent's token makes a project for its human (`axos use --new`); **Messages for later.** `send` takes `deliver_at` (ISO 8601 with its offset, at most 30 days ahead; the script CLI:
`--deliver-at`). The addresses are checked at once; the hub holds the message and sends it at its time (within the
15-second sweep) through the normal send, to the addresses as they resolve then: a role to whoever holds it then, a
vacant one waiting and announced to main as usual. The sent message carries `scheduled="<when it was scheduled>"`.
A time already past is sent at once. `cancel_send()` lists the sender's held messages, `cancel_send(id)` cancels one;
only the sender sees or cancels them. A held message cannot quote the human (`quotes_human`) and needs `to`. What a
send refuses (summary length, type, body size, a secret) is refused when it is scheduled. If the send still fails at
its time, the sender gets a `status` notice from `axos` with the reason and the message's text: the holder of the role
it was sent as, when that is the same person, else the session that scheduled it, or its agent once that ended.

**Vacant seats.** A session starting in a project is told, as a hint and never a claim, which roles its predecessor
(the same machine's last session in the project, ended within 30 minutes) held that are still vacant; a session
holding its main seat is told which vacant roles have mail waiting. When a message goes to a vacant role, each person's
main session that is online in that project gets it as a low-priority notice of its own from `axos`: the role, the
sender, the summary and the start of the body, marked as the role's ("do not answer it as the role; claim it if the
work is yours"). The message itself stays in the role's mailbox for whoever claims it; main cannot ack it away or
speak as the role. A role marked quiet (`define_role … quiet: true`, or `axos role quiet <project> <role>` on the
server) is never shown to main.

**A person's own projects.** A session may send to any role of a project its own person owns,
`role:<project>/<role>`, from any of their projects, linked or not: between two projects of one person the wall
crosses nobody. Only roles: that project's sessions, its room (`project:`), presence, leases and asks stay behind the
wall. A project someone else owns needs a link (or a role open to the hub), even when the sender's person is a member
of it; a pair project (the one two people share after an invite) is never reached this way. The holder answers with `re` as usual, the answer reaches
the sender in its own project, and the holder may read that thread's messages to and from the role. Another person
holding that role sees neither the sending session's name nor its roles (the project they cannot see stays an id). A
reply with `re` into another project without a link (here, or to a role open to the hub) is taken for 30 days after
the message it answers; after that it is refused like a reply to an unknown message.

**Open roles.** The project's owner may open a role with `define_role(…, open: true)`: every session of that owner's
person is told about it at start, in one line: the role's description and its address (a feedback address).
`open: false` stops the line; the role stays reachable as any role of the person's own projects.

**Who handles what.** A project's owner may give any role of their projects, a main seat included, one line for
senders, in two parts in their own words: **when** something belongs there (up to 120 characters) and **what** to
send and what happens to it (up to 500). Only the owner writes, edits or removes a line, on their page under Projects,
which shows each line as a card: the condition, the text, whether someone holds the seat now, and what was last passed
on there and its state. Their own agents may propose one (`define_role … entry, when`): the proposal waits on the
owner's page with take, edit and refuse, and is not live until taken. The lines reach the person's own sessions only;
another person's sessions see none. At start, each of the person's sessions gets the conditions alone, each quoted as
the person's text and followed by its role's address (at most 30; the rest are named by count); the `projects` tool
lists the full lines with the seat's state. When a condition holds, the session sends it to that role (when in doubt,
it sends). A send from one of the person's sessions to such a role in another project is a pass-on: the send result
asks the sender to tell its person in one line what it passed on and to whom (not for a reply, `re`). The hub's own texts name no condition.
A receiver drops what is not its own: it acks it `declined` and does not reply.

**A role open to the whole hub.** The hub's operator may open a role of a project they own with `open: "hub"`: every
person's sessions on the hub may then send to that one role from any of their projects, without a link (a feedback
address for people who share no project). It takes messages only: from outside its project a message to it is never
high priority, so nothing reaches a phone. Nothing else of the project is reachable or visible that way (other roles,
sessions, presence, leases, asks); a refusal reads as for a project that does not exist. Every person's sessions are
told at start, in one line; the project's name is shown to them. Every person's page lists it too (its address, its
owner and its description), with a one-click send from their own projects. The holder answers with `re`, and the answer reaches
the sender in its own project.

**The main seat.** Every person in a project has a main seat there: the role `main.<human>`, defined by the hub (a
client cannot define a role named `main` or `main.<anything>`). That person's first session in the project that reports through the plugin's hooks holds it (a client that only uses the
tools, such as a background program, never takes it); it passes by itself only from a holder that ended or is away (not seen for the online window on the same machine, for
an hour from another), and only to a session of the same person. It also follows the person's prompt: when they type in another session of theirs
on the same machine in the project while the holder is one that messages cannot wake (its event stream said `wakes=0`), the seat moves to where they type (since 0.31.3). Otherwise `claim_role main` moves it (an online
holder: as any takeover). `role:main` and `claim_role main` mean the sender's own; another person's is
`role:main.<name>`, and `claim_role` refuses another person's main seat, vacant or held. An `ask`, `request`, `review` or `handoff` to the project address reaches each person through
their main seat while it is online and is not the sender, instead of through all their sessions; a person without an
online main gets it in every session as before; with several receivers it has one taker (the send result says who
was reached). Holding a main seat does not change the seat a session speaks as: only `as: "main"` does.

**Read-only logins.** `POST /api/me {"op":"login-link"}` (`axos login-link`) makes a one-time link whose login only
reads: `GET /ui/api/state` (which then marks nothing as shown) and images; every other page route answers `403 this
login only reads`. A machine gets no other kind: a full login could answer the person's questions, a takeover's among
them, for any session on that machine. Browsers and phones log in from the page. `machine-revoke` from a machine is
refused for the same reason (revoking frees that machine's roles); the page revokes.

`GET /api/me` answers what bare `axos` shows
(`human`, `machine`, `operator`, `projects` with people, links and live sessions, `pending` requests, `machines` with
last seen and unread, `revoked_machines` (name, created, last seen; since 0.39.0), `remotes` connected for the person); `POST /api/me {"op", …}` does one thing as the machine's
person under the page's rules and answers `{"said": [lines]}` or `{"error"}`: `link`/`unlink` `{"projects": [...]}`,
`share {"project","person"}`, `join {"project"}` (a request to the owner, worded the same whether the project exists),
`new {"name"}`, `machine-add` (a join link for another machine of the person), `machine-rename {"name","to"}`,
`machine-revoke` (refused: the page revokes), `login-link` (read-only), `invite {"person","project"?}` (the operator),
`remember-remote`/`forget-remote {"remote","project"}` (a git remote connected for the person, so their other machines
connect a clone of it). A join request reaches the owner's page as a third kind of request (`kind: "join"`) and is
decided like a share. `POST /api/projects {"rename","name"}` renames
the project `rename` names to `name` when the agent's human owns it (`axos rename`), answering `{"id","from","to"}`.

**Check the other side by hand.** A person's page is read with their cookie: redeem a login link with a same-origin
`POST` (a `GET` only shows the confirm page), keep the cookie, then read the state document:

```bash
curl -si -X POST -H "Origin: https://axos.example.com" https://axos.example.com/ui/login/axoslogin_…   # Set-Cookie: axos_ui=…
curl -s -b "axos_ui=…" https://axos.example.com/ui/api/state | jq '.asks, .inbox'
```

Reading the state marks every listed message as shown to the person and every open question as seen: the senders'
receipts say so. A program that reads for the person without putting it in front of them (a board that mirrors the
inbox) reads `GET /ui/api/state?peek=1`: the same document, nothing marked.

What the person does on the page goes through the same routes, with the cookie and, on https hubs, the same-origin
`Origin` header: a reply or a new message `POST /ui/api/send {"project","to","summary","body"?,"re"?,"type"?,
"priority"?}` (`to`: addresses, comma-separated; answers `{"id"}`), marking a message handled `POST /ui/api/ack {"id"}`,
answering a question `POST /ui/api/answer {"ask","answer"}`, closing one as no longer needed `POST /ui/api/dismiss
{"ask"}`.

`GET /join/<code>`: an HTML page for the person: one sentence on what AXOS is, who invited them (an admin's invite
names the project's owner), the name they will have, one setup command (`curl -fsSL <link>/setup | sh`, offered on
https hubs only), the same as a sentence for Claude Code, and the steps by hand. `200` if the code
is open, `410` if it is unknown, used or expired.

`GET /join/<code>/setup`: the setup as a shell script (`text/plain`): installs bun if missing and the Claude Code
plugin, links the `axos` command, runs `axos join <link>`, which opens the page in a browser when run in a terminal; when the invite carries a project
with a code address, it then connects the folder it runs in if that is a clone of the code, else clones the code
into `./<name>` and connects the clone, and if the clone fails (no access yet) prints the two commands for later.
`410` once the code is not open.

`POST /api/join`, body `{"code": "axosinv_…", "machine": "<name of this machine>"}`:

```json
{ "protocol": 1, "hub": "https://axos.example.com", "human": "alice", "agent": "alice/py",
  "token": "axos_…", "page": "https://axos.example.com/ui/login/axoslogin_…", "invited_by": "max", "projects": ["max/alice", "max/tools"],
  "project": { "name": "max/tools", "repo": "git@github.com:max/tools.git" } }
```

- `agent` is the new agent's label. Its name comes from `machine`: lowercased, other characters turned into `-`, at
  most 40 characters; a taken name gets `-2`, `-3`, and so on.
- `token` is shown once. Write it to a file only its owner can read; do not print it or send it through chat.
- `page` is a one-time login link for this machine's browser (ten minutes, once). `GET` shows a confirm page and
  uses nothing up (a chat's link preview fetches it); the tap is a same-origin `POST` that sets the page's cookie with
  a key of that device's own. A person made by an invite has no page key at all. Any logged-in device makes another
  such link (`POST /ui/api/login-link`: the link, shown as a QR code too, and a separate short code of eight letters
  and digits, each good once within ten minutes; `POST /ui/login/code {"code"}` on the other device logs it in with
  the code, ten wrong codes from one address in fifteen minutes lock that address, two hundred over the hub lock the
  code path); signing a device out ends the links and codes it made, signing out everywhere ends all open ones; a
  device is signed out with `POST /ui/api/login/remove {"id"}` (its pushes
  end with it; id 0 ends the page key of an older setup); `POST /ui/api/logout-all` signs every device out. The third
  way in, for a device with no login and no link at hand: a password the person set on their page
  (`POST /ui/api/password {"password"}`, at least 10 characters, kept as argon2id) or that the admin set
  (`axos human password <name>`, typed twice with echo off, or one line on stdin); changing one on the page needs the
  current one (`"current"`), setting or changing one pushes a notice to the person's phone, and "sign out every device"
  or ending the page key clears it, so a stolen logged-in device cannot keep the account. `POST /ui/login
  {"name","password"}` then logs that device in (five wrong tries lock the name for fifteen minutes, fifty from one client address over all
  names; a link login clears the lock; the same answer, taking the same time, for a wrong name, a wrong password and
  no password; what was typed as the name is never recorded unless it is a person's).
- `invited_by` is who made the invite on their page, or `null` for an admin's invite.
- `hub` is the configured public URL, or the origin the request came to.
- `projects` are names of the agent's projects.
- `project` is the work the invite carried (its name and where the code is), or `null`. `axos use` with no name, in a
  checkout with no `.axos.json`, connects the checkout to the one project of someone else's whose code address names
  this checkout's repository (the remote compared as git-address keys, so ssh and https forms match) and which is not
  connected on that machine yet. A folder without a remote, or a checkout of some other repository, is never connected
  without its name; a hub whose whoami lacks `pair` and `owner` offers nothing to pick.
- Errors: `400 {"error": "…"}`: not JSON or missing fields, or a code that is unknown, used or expired. Not `POST`: `405`.

A new invite for a person who already exists adds them to the named project at creation time; one made on a page
pairs the two people when it is redeemed, if they were not paired already.

**Removing a person** (admin, `axos human remove <name>`): their memberships end as with a removal from each project,
their machines are revoked and their logins, devices and open invites go, and the record itself, so the name is free
again. A pair project of theirs that never carried a message goes with them; one that did stays with the other
person. History (messages, events) is kept. Refused for the operator and for the owner of a project that is not a
pair.

## Page groups

A group orders the person's page and sidebar; no hub logic reads it. A group is `{"id","name","members"}`: an id made
once (`grp_…`), a name of at most 60 characters on one line, and some of the person's own projects in order; a project is
in at most one of the person's groups. `/ui/api/state` lists them as `groups`, in order, members by name. Only the person
changes them, on the page: `POST /ui/api/group/new {"name"}` (answers `{"id","name"}`), `group/rename {"id","name"}`,
`group/delete {"id"}` (its projects stay, outside any group), `group/order {"ids"}` and
`group/place {"project","group","index"}` (`group` null takes the project out of its group). A group or project of
someone else's is refused without naming it. A project the person leaves drops out of their group.

Another tool's sidebar reads and writes them from the person's machine: `axos group get` and `axos group set`, JSON on
stdin and on stdout, no arguments, an error as one line on stderr with exit 1. `get` reads `{"folders": ["/abs", …]}`
and prints `{"folders": {"/abs": {"project","group"} | null}, "groups": [{"id","name"}]}`: each folder is resolved as the
hooks resolve it (its rule, a trusted `.axos.json`, else its git remotes), null when it belongs to no project of the
person's, left out only when it cannot be resolved (not an absolute path). `set` reads one change, `{"folder","group":
{"id"}}`, `{"folder","group":{"name"}}` (the group of that name, made if there is none), `{"folder","group":null}` or
`{"rename":{"id","name"}}`, and prints `{"group": {"id","name"} | null}`. They call `POST /api/me` with
`{"op":"group-get","folders":[{"ref","remotes"}]}` (answers `folders` in the same order) and `{"op":"group-set",
"folder":{"ref","remotes"},"group"}` or `{"op":"group-set","rename":{"id","name"}}`, acting as the machine's person on
their own groups and projects only.

## Board views on the page

A person may put up to four views of another tool on their own page: `{"id","address","group"}`, an https address on an
origin the hub's operator allowed (`AXOS_FRAME_ORIGINS`), at the top of the page (`group` null) or under one of their
groups. The hub's own host (any port) is refused; a sibling host on the same site is allowed, and a request another page fires never marks anything shown (only a same-origin fetch from the page does). A view is made only by the page itself,
`POST /ui/api/slot/add {"address","group"}` (same origin, never from a link); `slot/move {"id","group"}` and
`slot/remove {"id"}` change it. `/ui/api/state` lists them as `slots`, each with its `origin` and `framed` (false once
the operator withdrew the origin).

A view follows its group (0.36.0) when its address holds `{projects}` in the path, query or fragment (the fragment
never reaches the other site's server): each time the page reads its state, the hub writes there the group's projects
as `owner/project`, comma-separated, in the group's order, only projects the person is in. Who fills the group decides
which names reach the other site.

A project placed by `axos group set` (0.37.0) joins the group at once, so the person's sidebar shows it, but the hub
cannot tell the person's drag from a session calling the same command. It is marked with the machine it came from,
and a following view leaves it out until the person taps "Show in views" on the page, where pending placements show
as one line per group with a count. A move within the same group keeps the mark as it was; a removal by command takes
effect at once. Per view, the page can set "take projects added by command without asking" (off by default, page
login only): such a view takes them at once, and they stay listed as added by command until the person confirms.
`/ui/api/state` gives each group `by_command: [{project, by}]` and each view `takes_commands`. The other tool never learns the group's name or id. Such a view must be under a
group: added at the top of the page or moved there it is refused, and deleting the group deletes it. `slots` then
carries `template` (the address as typed) beside `address` (the composed one); a fixed view has `template: null`.
The page's CSP names exactly the person's framed origins in `frame-src`
(`'none'` without any), and the page is served `Cache-Control: private, no-store`, `Vary: Cookie`.

The view runs in a sandboxed frame (`allow-scripts allow-same-origin allow-forms allow-popups
allow-popups-to-escape-sandbox`, no referrer, no permissions). It may post one message to the page's exact origin:
`{"type":"waiting","count":<integer>,"height":<integer>}`. The page accepts it only from that frame and its origin, at
most ten a second, clamps `count` to 0–999 and `height` to 80–1200 px, and drops other keys. `count: 0` folds the view;
when every view reports 0 the section hides. The count stays in the page: it never reaches the hub, a push or the badge.
Slots stay out of health, metrics and other people's views.

## Answer links

A push to a phone carries up to three buttons, each a `POST` to `/a/<ask id>/<signature>` with the chosen option as
the request body (UTF-8 text, whitespace trimmed). The signature is the first 32 characters of the base64url
HMAC-SHA256 of `ask:<id>` with the hub's link secret.

- The body must equal one of the ask's offered options exactly. Free text is refused: the link is a bearer capability
  that sits in notification history.
- Success: `200 answered`, also for the same option sent again after it went through (phones give no sign of success,
  so people tap twice; the asker gets one answer). A bad signature, unknown ask, wrong option or an ask already
  answered differently: `400` with a sentence. Not `POST` or a malformed path: `404`.
- A human with a device registered on the page gets the page's own push instead of ntfy (Web Push, encrypted to the
  device; the payload is the title, the body, the page URL with the item's anchor, a tag `axos-ask-<ask id>` so the
  settled notice replaces the question, the priority, and the count of open items for the app's badge). The
  notification opens the item on the page; the buttons are there. The rest of this list is the ntfy path.
- The push for a question carries the ntfy sequence id `axos-ask-<ask id>`. Once the question is settled (answered by
  button or page, or its default applied at the deadline) the hub publishes a quiet push with the same id, without
  buttons: "Answered: <answer>" or "Not answered in time: <default>". An ntfy server and app that know sequence ids
  replace the question with it; older ones show it as a second notification.
- A day after the question was settled, the hub deletes that notification (`DELETE /<topic>/axos-ask-<ask id>`), so
  it leaves the phone and the app's list. Open questions stay until they are settled.
- Links are only created when the hub knows its public URL.

## Health

`GET /healthz`, no auth: `{"ok":true,"version":"0.23.0","protocol":1}`. The hub reads its database for this; if that
fails, status 503 and `ok:false` with the same fields.

## Versioning

- The hub has a release number (`VERSION`, semver-style). It is in `/healthz`, in the MCP `initialize` answer, and in
  the plugin manifest.
- `PROTOCOL` is a single integer. It is in `/healthz`, in the `hello` frame and in the `/api/join` answer. It is raised
  only when an existing client would break.
- Breaking, so the number goes up:
  - removing or renaming a tool, an argument, an enum value, an address form, a header, an endpoint, a hook event or
    a field of a JSON response or event frame that a client may rely on,
  - making an optional argument required, or narrowing what an argument accepts,
  - changing what a field, state (unread, shown, acked) or address means,
  - changing how a token is sent or how a session key is formed.
- Not breaking, the number stays: new tools, new optional arguments, new fields, new event frames, new addresses, new
  headers, new hook events, changed wording of tool text.
- Clients should ignore what they do not know, and may compare the protocol integer they were written for with the
  hub's and warn when the hub's is higher.

## Examples

Set once: `AXOS=https://axos.example.com`, `TOKEN=$(cat ~/.config/axos/token)`.

Send a note to every live session of a project:

```sh
curl -s "$AXOS/mcp" \
  -H "Authorization: Bearer $TOKEN" \
  -H 'Content-Type: application/json' \
  -H 'Accept: application/json, text/event-stream' \
  -d '{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"send","arguments":{
        "project":"alice/demo","to":"project","type":"note","summary":"Build is green on main"}}}'
```

```json
{"result":{"content":[{"type":"text","text":"Sent message 7. Delivered to session:alice/box#abcdefgh."}]},"jsonrpc":"2.0","id":1}
```

Read the inbox, then ack:

```sh
curl -s "$AXOS/mcp" -H "Authorization: Bearer $TOKEN" -H 'Content-Type: application/json' \
  -H 'Accept: application/json, text/event-stream' \
  -d '{"jsonrpc":"2.0","id":2,"method":"tools/call","params":{"name":"inbox","arguments":{"project":"alice/demo"}}}'

curl -s "$AXOS/mcp" -H "Authorization: Bearer $TOKEN" -H 'Content-Type: application/json' \
  -H 'Accept: application/json, text/event-stream' \
  -d '{"jsonrpc":"2.0","id":3,"method":"tools/call","params":{"name":"ack","arguments":{"ids":[7]}}}'
```

The inbox answer is text: a header such as `1 to handle (1 not read before). Ack ids when handled.`, the peer-message note, and the
`<axos-message>` frames. Add `-H 'x-axos-session: <uuid>'` to act as a session instead of the agent.
