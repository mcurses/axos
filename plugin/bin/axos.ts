#!/usr/bin/env bun
// The AXOS plugin's one local program, no dependencies.
//   axos.ts mcp          stdio MCP server for Claude Code: forwards to the hub with this session's identity, and pushes new
//                        messages into the session as channel events (when the session was started with channels on)
//   axos.ts hook <event> Claude Code hooks: start (SessionStart), prompt (UserPromptSubmit), tool (PostToolUse),
//                        stop (Stop), end (SessionEnd). Prints nothing when nothing is waiting, so a session pays nothing.
//   axos join <link>     for a person: set this machine up with an invite link (writes the config and the token)
//   axos use [<project>] [--move]  the project this folder belongs to, on this machine only (matched by its git remote,
//                        so every clone and worktree of it); nothing is written into the repo. Bare: says where it is.
//                        A folder that already belongs to another project moves only with a yes (or --move).
//   axos use --new [<name>]   make a project for this folder (named after it by default) and connect the folder to it
//   axos use --none      disconnect this folder
//   axos link, unlink    do nothing: "link" also means two projects that reach each other; they say which is which
//   axos trust           for a person at a terminal: accept the .axos.json of this folder, once per machine
//   axos whoami          what this folder and this machine look like to AXOS
//   axos landed <remote>/<branch> [<commit>] [--since <old head>]
//                        for a landing script, after a successful push: tells AXOS what is now on the branch, so every
//                        session subscribed to one of those commits (or to the branch) gets a message
//   axos send --name <script> --to <address> --summary <s> [--body <text>|-] [--as <role>]
//   axos send --check --name <script> --to <address>   sends nothing: exit 0 when the address resolves from here
//   axos inbox --name <script> [--as <role>] [--json] [--ack]
//                        for a script (timer, sensor, CI step): send and read as a named script of this machine, or
//                        for a role a session here holds
//   axos group get|set   the person's page groups for another tool's sidebar (JSON on stdin and stdout)
//   axos codex [<codex arguments>]
//                        start Codex with the AXOS tools under a session of its own, woken when a message arrives
//   axos codex-bell --thread <codex session> [--session <id>]
//                        keep running beside an interactive Codex: when an AXOS message arrives, `codex queue` wakes it
//   axos opencode-bell --thread <OpenCode session> [--session <id>] [--server <url>]
//                        keep running beside `opencode serve`: when an AXOS message arrives, an idle OpenCode session is woken
//
// Configuration: ~/.config/axos/config.json (see plugin README). A folder belongs to a project through a "folders" entry
// in the config (a folder path, or a git remote that `axos use` wrote), or through a committed .axos.json ({"hub": "<url>", "project": "<owner>/<name>", "id": "prj_…"}) at or
// above it, once the person on this machine has trusted that file: a cloned repo must not steer sessions into a project.

import { createHash } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, readdirSync, realpathSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { homedir, hostname, tmpdir } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";

interface FolderRule {
  path?: string; // this folder and everything below it
  remote?: string; // or: every checkout whose git remotes include this one (as remoteKey() writes it)
  project: string; // an id (prj_…) or a name
  name?: string; // the project's name when project is an id, for people reading the file
  // The folder's identity when it was connected (device, inode, birth time): a folder moved or renamed with mv keeps
  // it, so its rule follows it to the new path instead of leaving it unconnected (2026-11-03: a renamed folder lost its project).
  born?: string;
  // A local role system to mirror into AXOS: a directory of JSON claim files {"role", "session_id"} (for example a repo's roles/claims).
  roles_dir?: string;
  roles_ignore?: string[]; // roles not mirrored (e.g. adhoc, which many sessions hold at once)
  quiet_roles?: string[]; // sessions holding one of these get no AXOS at all (e.g. elevated, which runs without permission checks)
}

interface Config {
  url: string;
  token_file?: string;
  profiles?: Record<string, string>; // profile name -> token file
  folders?: FolderRule[];
  check_every_s?: number; // how often PostToolUse looks for new messages during a long turn
  admin_ssh?: string; // the ssh host of the hub's server: `axos admin …` runs `axos …` there (the hub's admin command)
  outlet?: string; // a command run with {event, session, project, labels} on stdin when a session's roles change
  dialog_window_min?: number; // a question dialog opens only this long after the person typed here (0: always; default 10)
}

const HOME = homedir();
const CONFIG_PATH = process.env.AXOS_CONFIG ?? join(HOME, ".config", "axos", "config.json");
const TRUST_PATH = join(dirname(CONFIG_PATH), "trusted.json"); // { "<folder of an .axos.json>": "<its id or project>" }
const TIMEOUT_MS = 4000;
const PLUGIN_VERSION = readJson<{ version?: string }>(join(dirname(import.meta.dir), ".claude-plugin", "plugin.json"))?.version ?? "unknown";

function readJson<T>(path: string): T | null {
  try {
    return JSON.parse(readFileSync(path, "utf8")) as T;
  } catch {
    return null;
  }
}

function config(): Config | null {
  const c = readJson<Config>(CONFIG_PATH);
  return c?.url ? c : null;
}

const expand = (p: string) => p.replace(/^~(?=\/|$)/, HOME);

function configDir(): string {
  return process.env.CLAUDE_CONFIG_DIR ?? join(HOME, ".claude");
}

// ~/.claude -> main, ~/.claude-work -> work
function profile(): string {
  const b = basename(configDir());
  return b === ".claude" ? "main" : b.replace(/^\.claude-?/, "") || "main";
}

// The one place that decides which file holds this profile's token: reading it and `axos join` writing it.
function tokenPath(c: Partial<Config>): string {
  return expand(process.env.AXOS_TOKEN_FILE ?? c.profiles?.[profile()] ?? c.token_file ?? join(HOME, ".config", "axos", "token"));
}

function token(c: Config): string | null {
  const file = tokenPath(c);
  try {
    return readFileSync(expand(file), "utf8").trim() || null;
  } catch {
    return null;
  }
}

// The harness's own record of a running session: name ("shop-e9"), current session id, cwd.
interface SessionFile { pid: number; sessionId: string; cwd?: string; name?: string }

function sessionFiles(): SessionFile[] {
  const dir = join(configDir(), "sessions");
  try {
    return readdirSync(dir).filter((f) => f.endsWith(".json")).map((f) => readJson<SessionFile>(join(dir, f))).filter((x): x is SessionFile => !!x?.sessionId);
  } catch {
    return [];
  }
}

function sessionById(id: string): SessionFile | null {
  return sessionFiles().find((s) => s.sessionId === id) ?? null;
}

// The MCP server is a child of the Claude Code process; its session file follows /clear and resume.
function sessionOfParent(): SessionFile | null {
  return readJson<SessionFile>(join(configDir(), "sessions", `${process.ppid}.json`));
}

// A path rule wins (the longest); otherwise a remote rule naming one of the checkout's remotes.
function folderRule(c: Config, cwd: string): FolderRule | null {
  const byPath = (c.folders ?? []).filter((r) => r.path).map((r) => ({ ...r, path: resolve(expand(r.path!)) }))
    .filter((r) => cwd === r.path || cwd.startsWith(`${r.path}/`))
    .sort((a, b) => b.path.length - a.path.length);
  if (byPath[0]) return byPath[0];
  const moved = movedRule(c, cwd);
  if (moved) return moved;
  const byRemote = (c.folders ?? []).filter((r) => r.remote);
  if (!byRemote.length) return null;
  const keys = new Set(gitRemotes(cwd)?.remotes.map((r) => r.key));
  return byRemote.find((r) => keys.has(r.remote!)) ?? null;
}

export function folderBorn(dir: string): string | null {
  try {
    const st = statSync(dir, { bigint: true });
    return st.isDirectory() ? `${st.dev}:${st.ino}:${st.birthtimeMs}` : null;
  } catch { return null; }
}

// A path rule whose folder is gone, and a folder here (cwd or above) with the identity that folder had: the folder was
// moved or renamed. The rule follows it: its path is rewritten in the config, once, and it applies from now on.
function movedRule(c: Config, cwd: string): FolderRule | null {
  const lost = (c.folders ?? []).filter((r) => r.path && r.born && !existsSync(resolve(expand(r.path))));
  if (!lost.length) return null;
  for (let d = resolve(cwd); ; d = dirname(d)) {
    const born = folderBorn(d);
    const r = born ? lost.find((x) => x.born === born) : undefined;
    if (r) {
      const from = r.path!;
      r.path = d;
      try { writeConfig(c); } catch { /* read-only: it still applies for this call */ }
      try { console.error(`AXOS: ${from} moved to ${d}; it still belongs to ${r.name ?? r.project}.`); } catch { /* no stderr */ }
      return { ...r, path: d };
    }
    if (dirname(d) === d) return null;
  }
}

// ---------------------------------------------------------------- git, read from files (hooks run on every prompt)

// The checkout around cwd: its top folder and its remotes. A worktree's .git is a file pointing into the main
// repository, whose config holds the remotes.
function gitRemotes(cwd: string): { root: string; remotes: { name: string; url: string; key: string }[] } | null {
  for (let d = resolve(cwd); ; d = dirname(d)) {
    const dotgit = join(d, ".git");
    let gitdir: string | null = null;
    try {
      const text = readFileSync(dotgit, "utf8");
      const m = /^gitdir:\s*(.+)$/m.exec(text);
      if (m) gitdir = resolve(d, m[1]!.trim());
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === "EISDIR") gitdir = dotgit;
    }
    if (gitdir) {
      let common = gitdir;
      try { common = resolve(gitdir, readFileSync(join(gitdir, "commondir"), "utf8").trim()); } catch { /* not a worktree */ }
      let config = "";
      try { config = readFileSync(join(common, "config"), "utf8"); } catch { /* no config */ }
      const remotes: { name: string; url: string; key: string }[] = [];
      let section: string | null = null;
      for (const line of config.split("\n")) {
        const head = /^\s*\[remote\s+"([^"]+)"\]/.exec(line);
        if (head) { section = head[1]!; continue; }
        if (/^\s*\[/.test(line)) { section = null; continue; }
        const url = section ? /^\s*url\s*=\s*(.+?)\s*$/.exec(line) : null;
        if (url && section) remotes.push({ name: section, url: url[1]!, key: remoteKey(url[1]!, d) });
      }
      return { root: d, remotes };
    }
    if (d === dirname(d)) return null;
  }
}

// One spelling per repository: 'git@github.com:a/b.git', 'https://user@github.com/a/b' and 'ssh://git@github.com:22/a/b'
// all become 'github.com/a/b'. No user, password or port is kept, so a token in a URL never reaches the config.
function remoteKey(url: string, base: string): string {
  let host = "", path = "";
  const scp = /^(?:[^@/]+@)?([^:/]+):(?!\/)(.+)$/.exec(url);
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(url)) {
    try {
      const u = new URL(url);
      if (u.protocol === "file:") return `file:${resolve(decodeURIComponent(u.pathname)).replace(/\.git$/, "")}`;
      host = u.hostname; path = decodeURIComponent(u.pathname);
    } catch { return url; }
  } else if (scp && !url.startsWith("/") && !url.startsWith(".")) {
    host = scp[1]!; path = scp[2]!;
  } else {
    return `file:${resolve(base, url).replace(/\/+$/, "").replace(/\.git$/, "")}`;
  }
  path = path.replace(/^\/+|\/+$/g, "").replace(/\.git$/, "");
  return `${host}/${path}`.toLowerCase();
}

interface RepoFile { hub?: string; project?: string; id?: string }

const hostOf = (url: string) => { try { return new URL(url).host; } catch { return url.replace(/^https?:\/\//, "").replace(/\/.*$/, ""); } };

// The repo's file is someone else's text: only a well-formed id and name are taken from it, and only they are ever
// quoted to a model or a person.
const PROJECT_ID_RE = /^prj_[0-9a-z]{10}$/;
const PROJECT_NAME_RE = /^([a-z0-9][a-z0-9._-]{0,47}\/)?[a-z0-9][a-z0-9._-]{0,47}$/;

// The nearest .axos.json at or above the folder, if it is meant for this machine's hub and well formed.
function repoFile(c: Config, cwd: string): { dir: string; file: RepoFile; ref: string } | null {
  for (let d = resolve(cwd); ; d = dirname(d)) {
    const raw = readJson<RepoFile>(join(d, ".axos.json"));
    if (raw) {
      const file: RepoFile = {
        hub: typeof raw.hub === "string" ? raw.hub : undefined,
        project: typeof raw.project === "string" && PROJECT_NAME_RE.test(raw.project) ? raw.project : undefined,
        id: typeof raw.id === "string" && PROJECT_ID_RE.test(raw.id) ? raw.id : undefined,
      };
      if (!file.project && !file.id) return null; // nothing usable in it
      if (file.hub && hostOf(file.hub) !== hostOf(c.url)) return null; // another hub's project
      return { dir: d, file, ref: file.id ?? file.project! };
    }
    if (d === dirname(d) || d === HOME) return null;
  }
}

function trusted(dir: string, ref: string): boolean {
  return readJson<Record<string, string>>(TRUST_PATH)?.[dir] === ref;
}

// A committed .axos.json the person on this machine trusted wins over the personal config, so a repo shared with
// teammates names its project once. One nobody trusted yet gives no project, and says so (untrusted).
function projectOf(c: Config, cwd: string): { project: string | null; rule: FolderRule | null; untrusted?: { dir: string; file: RepoFile } } {
  const rule = folderRule(c, cwd);
  const repo = repoFile(c, cwd);
  if (repo && trusted(repo.dir, repo.ref)) return { project: repo.ref, rule };
  return { project: rule?.project ?? null, rule, ...(repo ? { untrusted: { dir: repo.dir, file: repo.file } } : {}) };
}

// Roles a local role system gives this session. null = no local role system for this folder.
function localRoles(rule: FolderRule | null, sessionId: string): string[] | null {
  if (!rule?.roles_dir) return null;
  const dir = expand(rule.roles_dir);
  const roles: string[] = [];
  try {
    for (const f of readdirSync(dir)) {
      if (!f.endsWith(".json")) continue;
      const claim = readJson<{ role?: string; session_id?: string }>(join(dir, f));
      if (claim?.role && claim.session_id === sessionId) roles.push(claim.role);
    }
  } catch {
    return null;
  }
  return roles;
}

interface Identity {
  c: Config;
  token: string;
  sessionId: string;
  name: string | null;
  cwd: string;
  project: string | null;
  untrusted?: { dir: string; file: RepoFile };
  rule: FolderRule | null;
  quiet: boolean;
  roles: string[] | null; // mirrored from the local role system
}

// A host's placeholder title is not a name: every new window of the desktop app's Code tab is called "New session",
// and taking that would give all of them one name that says nothing; the hub then names the session itself.
const PLACEHOLDER_TITLE = /^(new session|untitled|new chat)$/i;

function identity(sessionId: string | undefined, cwd: string | undefined, title?: string | null): Identity | null {
  const name = title && !PLACEHOLDER_TITLE.test(title.trim()) ? title : null;
  const c = config();
  if (!c || !sessionId) return null;
  const t = token(c);
  if (!t) return null;
  const sf = sessionById(sessionId);
  const dir = cwd ?? sf?.cwd ?? process.env.CLAUDE_PROJECT_DIR ?? process.cwd();
  const { project, rule, untrusted } = projectOf(c, dir);
  const roles = localRoles(rule, sessionId);
  const quiet = !!roles?.some((r) => rule?.quiet_roles?.includes(r));
  const mirrored = roles?.filter((r) => !rule?.roles_ignore?.includes(r) && !rule?.quiet_roles?.includes(r)) ?? null;
  return { c, token: t, sessionId, name: name ?? sf?.name ?? null, cwd: dir, project, untrusted, rule, quiet, roles: mirrored };
}

function headers(id: Identity): Record<string, string> {
  const h: Record<string, string> = {
    Authorization: `Bearer ${id.token}`,
    "x-axos-session": id.sessionId,
    "x-axos-profile": encodeURIComponent(profile()),
    "x-axos-client": `plugin/${PLUGIN_VERSION}`,
  };
  if (id.project) h["x-axos-project"] = encodeURIComponent(id.project);
  if (id.name) h["x-axos-name"] = encodeURIComponent(id.name);
  // The folder's name and a fingerprint of its checkout, never the path: presence names a session's folder to its own
  // person and says when two sessions share one working tree.
  if (id.cwd) {
    const root = gitRemotes(id.cwd)?.root ?? id.cwd;
    h["x-axos-folder"] = encodeURIComponent(basename(root));
    h["x-axos-tree"] = createHash("sha256").update(`axos-tree:${hostname()}:${root}`).digest("hex").slice(0, 16);
  }
  return h;
}

async function hookCall(id: Identity, event: string, stop = false, extra: Record<string, unknown> = {}): Promise<{ context?: string; error?: string; labels?: string[]; main?: string; person?: string }> {
  const res = await fetch(`${id.c.url.replace(/\/$/, "")}/api/hook`, {
    method: "POST",
    headers: { ...headers(id), "Content-Type": "application/json" },
    body: JSON.stringify({ event, stop: stop || undefined, roles: id.roles ?? undefined, roles_managed: id.roles !== null, ...extra }),
    signal: AbortSignal.timeout(TIMEOUT_MS),
  });
  if (res.status === 401) return { error: "token" };
  return (await res.json()) as { context?: string; error?: string; labels?: string[]; main?: string; person?: string };
}

// ---------------------------------------------------------------- hooks

const HOOK_EVENT: Record<string, string> = { start: "SessionStart", prompt: "UserPromptSubmit", tool: "PostToolUse" };

// A session in a folder outside every project that has sent through AXOS: its hooks read its mailbox from then on,
// so a reply reaches it. Kept in the session's state file.
function usedAxos(sessionId: string): boolean {
  return !!readJson<{ used?: boolean }>(stateFile(sessionId))?.used;
}

function markUsed(sessionId: string): void {
  const f = stateFile(sessionId);
  const state = readJson<Record<string, unknown>>(f) ?? {};
  if (state.used) return;
  mkdirSync(dirname(f), { recursive: true });
  writeFileSync(f, JSON.stringify({ ...state, used: true }));
}

function stateFile(sessionId: string): string {
  const dir = join(process.env.CLAUDE_PLUGIN_DATA ?? join(tmpdir(), "axos-plugin"), "state");
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  // A folder made by an older plugin keeps its old mode unless set here (re-read 2026-12-06, L1).
  try { chmodSync(dir, 0o700); } catch { /* not ours: the name check still holds */ }
  return join(dir, `${sessionId}.json`);
}

// Quoting the human. A session may pass on what its human typed (send with quotes_human: true); the hub marks the
// message quotes-human=<name>, and it stays the session's message with the session's trust. The check that the words
// are really the human's happens here, on their machine: the prompt hook keeps the session's last prompts (6 hours, at
// most 20, next to the config, readable by the user only; never sent to the hub), and such a send is forwarded only
// when the body is a run of whole lines of one prompt and the summary, if given, one of its lines. This is an honesty
// check against paraphrase, not proof: the session runs as the user and could write this file; that is why the hub
// never gives a quote the human's own sender (security review of 2026-10-30).
const PROMPTS_KEEP = 20;
const PROMPTS_MS = 6 * 3_600_000;
// Claude Code also delivers what the harness injects as a "prompt": channel wake-ups (which carry peer messages), task
// notifications, teammate messages, system reminders. None of it was typed by the person: a prompt that is such a block
// is not recorded, and such blocks inside a typed prompt are cut out before it is. (Security re-check of 2026-10-30.)
// A message another Claude Code session sends to this one also arrives as a prompt (hooks docs, UserPromptSubmit):
// its wrappers are on the list too (2026-12-06).
const HARNESS_TAGS = "channel|task-notification|teammate-message|cross-session-message|agent-message|system-reminder|command-[a-z-]+|local-command-[a-z-]+|axos-message|axos-digest|wake|bash-[a-z]+|user-memory-input|event|thread|message|system-note|webhook-payload|untrusted-uploads";
// What the person pastes into a prompt (Claude Code wraps it as a pasted block; dictation tools paste too) is their
// own act and stays, without the wrapper: the tags would otherwise glue themselves to the first and last pasted line and
// no whole-line quote of them could match (fabric session, 2026-11-01).
// Also not typed: a prompt that is one whole element of a hyphenated, harness-style tag the list does not know yet
// (Claude Code adds new ones), and the harness's bracketed notices. When in doubt, not typed (security read 2026-12-06).
// A short "@name" or "[tag]" may stand before a wrapper (Claude Code's own wake-up shape): it is not typed text either.
const PREFIX = String.raw`(?:[@[][^\n<]{0,80})?`;
const HARNESS_NOTICE = new RegExp(String.raw`^\s*${PREFIX}\s*\[(SYSTEM NOTIFICATION|Subagent hand-back)\b`);
// A prompt the session scheduled for itself (a /loop tick) is the session's own text.
const LOOP_TICK = /^\s*# \/loop tick\b/;
const ELEMENT = /<([a-z]+(?:-[a-z]+)*)\b[^>]*>[\s\S]*?<\/\1>/g;
const SHORT_TOKEN = /(^|\s)(@\S{1,40}|\[[^\]\n]{0,40}\])(?=\s|$)/g;
export function cleanPrompt(text: string): string {
  if (new RegExp(String.raw`^\s*${PREFIX}\s*<(${HARNESS_TAGS})\b`).test(text) || HARNESS_NOTICE.test(text) || LOOP_TICK.test(text)) return "";
  let out = text.replace(new RegExp(`<(${HARNESS_TAGS})\\b[^>]*>[\\s\\S]*?</\\1>`, "g"), "").replace(new RegExp(`<(${HARNESS_TAGS})\\b[^>]*/>`, "g"), "");
  // An opening listed tag left without its close runs to the end; a stray close means a nested block: not typed.
  if (new RegExp(`</(${HARNESS_TAGS})\\s*>`).test(out)) return "";
  const open = new RegExp(`<(${HARNESS_TAGS})\\b[^>]*>`).exec(out);
  if (open) out = out.slice(0, open.index);
  out = out.replace(/<\/?pasted_content\b[^>]*>/g, "\n");
  // What is left only elements (of any tag, listed or not), whitespace and short tokens: injected, not typed.
  if (!/[\p{L}\p{N}]/u.test(out.replace(ELEMENT, " ").replace(SHORT_TOKEN, " "))) return "";
  return out;
}
// Prompts the session scheduled for itself (CronCreate, ScheduleWakeup), squeezed, kept by the tool hook: when one fires
// it arrives as a prompt and must not count as typed (security re-read 2026-12-06, finding 2).
function scheduledFile(sessionId: string): string {
  return join(promptsDir(), `${encodeURIComponent(sessionId)}.scheduled.json`);
}
export function rememberScheduled(sessionId: string, prompt: string, now = Date.now()): void {
  const text = prompt.replace(/\s+/g, " ").trim();
  if (!text) return;
  const kept = [...(readJson<{ t: number; text: string }[]>(scheduledFile(sessionId)) ?? []).filter((x) => now - x.t < 30 * 86_400_000 && x.text !== text), { t: now, text }].slice(-50);
  writeFileSync(scheduledFile(sessionId), JSON.stringify(kept), { mode: 0o600 });
}
function scheduled(sessionId: string, prompt: string): boolean {
  const text = prompt.replace(/\s+/g, " ").trim();
  return (readJson<{ t: number; text: string }[]>(scheduledFile(sessionId)) ?? []).some((x) => typeof x.text === "string" && x.text && (text === x.text || text.endsWith(x.text)));
}
function promptsDir(): string {
  const dir = join(dirname(CONFIG_PATH), "prompts");
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  return dir;
}
function promptsFile(sessionId: string): string {
  return join(promptsDir(), `${encodeURIComponent(sessionId)}.jsonl`);
}
export function readPrompts(sessionId: string, now = Date.now()): { t: number; text: string }[] {
  const f = promptsFile(sessionId);
  if (!existsSync(f)) return [];
  const since = now - PROMPTS_MS;
  return readFileSync(f, "utf8").split("\n").filter(Boolean).flatMap((l) => {
    try {
      const p = JSON.parse(l) as { t: number; text: string };
      // A line dated in the future would never expire: it is not one the hook wrote.
      if (!(typeof p.t === "number" && p.t >= since && p.t <= now + 60_000 && typeof p.text === "string")) return [];
      // Cleaned again on reading: a line written by an older plugin, before a wrapper was on the list, counts by
      // today's list (security read 2026-12-06).
      const text = cleanPrompt(p.text);
      return text.trim() ? [{ t: p.t, text }] : [];
    } catch { return []; }
  });
}
// Records a prompt the person typed; says whether it was one (false: injected by the harness, nothing kept).
export function recordPrompt(sessionId: string, raw: string, now = Date.now()): boolean {
  const text = cleanPrompt(raw);
  if (!text.trim() || scheduled(sessionId, raw)) return false;
  const kept = [...readPrompts(sessionId, now), { t: now, text }].slice(-PROMPTS_KEEP);
  writeFileSync(promptsFile(sessionId), `${kept.map((p) => JSON.stringify(p)).join("\n")}\n`, { mode: 0o600 });
  // Other sessions' files older than a day hold nothing the check may use: drop them.
  for (const f of readdirSync(promptsDir())) {
    const path = join(promptsDir(), f);
    try { if (now - statSync(path).mtimeMs > PROMPTS_MS) unlinkSync(path); } catch { /* gone already */ }
  }
  return true;
}
const squeeze = (s: string) => s.replace(/\s+/g, " ").trim();
const lines = (s: string) => s.split("\n").map(squeeze).filter(Boolean);
// The body is a run of whole lines of one prompt the human typed in this session (whitespace aside; no fragment of a
// line, nothing stitched from two prompts), and the summary, when given, is one of the body's own lines. A line longer
// than a summary may be (300 characters) is summarised by quoteCut, so a long dictated line can still be quoted
// (2026-12-06). The summary must already be in squeezed form, since it is sent as given.
// The cut is fixed, not chosen by the session: the line's longest start that fits the 300-character cap, cut at the last
// space, plus "…". A session cannot end the summary on a clause of its choosing (security read, 2026-12-06).
export function quoteCut(line: string): string {
  return line.slice(0, line.lastIndexOf(" ", 299)) + "…";
}

function cutStart(want: string[], summary: string): boolean {
  return want.some((l) => l.length > 300 && l.lastIndexOf(" ", 299) > 0 && quoteCut(l) === summary);
}

export function quotesHuman(prompts: string[], body: string, summary?: string): boolean {
  const want = lines(body);
  if (!want.length) return false;
  if (summary !== undefined && (summary !== squeeze(summary) || (!want.includes(summary) && !cutStart(want, summary)))) return false;
  return prompts.some((p) => {
    const have = lines(p);
    return have.some((_, i) => want.every((l, k) => have[i + k] === l));
  });
}
const NOT_HUMAN_WORDS = "Not sent: quotes_human means the body is what your human typed to this session, as whole lines of one of their recent " +
  "prompts (pasted or dictated text counts, without its wrapper), and the summary (if given) one of the body's lines, or for a line over 300 characters exactly its start up to the last space within 299 characters, plus \"…\". Quote them exactly, or send in your own words without quotes_human.";

// Whether the Claude Code process this hook runs under was started without the AXOS channel, so an idle session is
// not woken by a message. null: no Claude Code process found among the ancestors (another client, or ps failed).
// The command line of the claude process this plugin runs under, found by walking up the parents; null when not found.
function claudeArgs(argsOf = (pid: number) => Bun.spawnSync(["ps", "-ww", "-o", "ppid=,args=", "-p", String(pid)], { stderr: "ignore" }).stdout.toString()): string | null {
  let pid = process.ppid;
  for (let i = 0; i < 6 && pid > 1; i++) {
    const m = /^\s*(\d+)\s+(.*)$/s.exec(argsOf(pid).trim());
    if (!m) return null;
    const args = m[2]!;
    // The executable is claude, or an interpreter running it (node, a wrapper script).
    const [a0 = "", a1 = ""] = args.split(/\s+/);
    if (basename(a0) === "claude" || (/^(node|bun|bash|sh|zsh)$/.test(basename(a0)) && (basename(a1) === "claude" || a1.includes("@anthropic-ai/claude-code")))) return args;
    pid = Number(m[1]);
  }
  return null;
}
function wakeupOff(argsOf?: (pid: number) => string): boolean | null {
  const args = claudeArgs(argsOf);
  return args === null ? null : !/--(dangerously-load-development-channels|channels)[ =]\S*plugin:axos@/.test(args);
}
// A headless run (claude -p / --print) is fed its prompt by a program, not typed by a person.
export function headless(args: string | null): boolean {
  return args !== null && /(^|\s)(-p|--print)(\s|$)/.test(args);
}
// A prompt given on the command line that started the session (a background job's `claude --bg … <prompt>`, the wake-up's
// resume with its nudge) was written by a program, not typed: the session's command line ends with it (security
// re-read of 2026-12-06). Prompts typed later into the same session still count.
export function launchPrompt(args: string | null, prompt: string): boolean {
  const p = squeeze(prompt);
  return args !== null && p.length > 0 && squeeze(args).replace(/^['"]|['"]$/g, "").endsWith(p);
}

// The person's outlet (config `outlet`): a command run with one JSON object on stdin when the roles the session holds
// change, so that, say, a terminal can label the session's tab. Best effort: a one-second budget, never failing the
// hook. Returns what the outlet now has (the old list when it failed). At session start it runs even when unchanged:
// the receiver may have lost them, and the cache is stale after a resume or compaction.
async function toOutlet(cmd: string | undefined, labels: string[], last: string[] | undefined, start: boolean, session: string, project: string | null): Promise<string[] | undefined> {
  if (!cmd) return last;
  const want = labels.filter((l) => typeof l === "string" && l).slice(0, 4).map((l) => l.slice(0, 24));
  if (!start && last && last.length === want.length && last.every((l, i) => l === want[i])) return last;
  if (!start && !last && !want.length) return last; // nothing sent yet, nothing to clear
  try {
    const p = Bun.spawn(["/bin/sh", "-c", cmd], { stdin: new Blob([JSON.stringify({ event: start ? "start" : "check", session, project, labels: want })]), stdout: "ignore", stderr: "ignore" });
    const timer = setTimeout(() => p.kill(), 1000);
    const code = await p.exited;
    clearTimeout(timer);
    return code === 0 ? want : last;
  } catch { return last; }
}

const CHANNEL_FLAG = "--dangerously-load-development-channels plugin:axos@axos";
// The line that starts every interactive Claude Code with the AXOS channel, for the person's shell, and the file it goes
// in. Only interactive shells read these files, so scripts and scheduled runs keep their own command lines.
export function wakeAlias(shell = process.env.SHELL ?? ""): { file: string; line: string } {
  const sh = basename(shell);
  if (sh === "fish") return { file: "~/.config/fish/config.fish", line: `alias claude 'claude ${CHANNEL_FLAG}'` };
  return { file: sh === "bash" ? "~/.bashrc" : sh === "zsh" ? "~/.zshrc" : "your shell's startup file", line: `alias claude='claude ${CHANNEL_FLAG}'` };
}
// Whether the person's shell file already names the channel flag (then nothing is suggested).
function shellHasChannel(file: string): boolean {
  if (!file.startsWith("~/")) return false;
  try { return readFileSync(join(HOME, file.slice(2)), "utf8").includes("plugin:axos@axos"); } catch { return false; }
}
function wakeupOffText(): string {
  const a = wakeAlias();
  return `Idle wake-up is off for this session: Claude Code was started without \`${CHANNEL_FLAG}\`, so a message reaches it only ` +
    `with the next prompt or tool call. Tell your user if they expect messages while you are idle. The usual fix is one line in ${a.file}: ` +
    `\`${a.line}\` (sessions started after it wake on messages); offer it, and add it only on their yes.`;
}

// No dialog nobody sees (design 2026-12-06). A question dialog in a terminal waits until someone answers it there; in a
// session the person is not watching, it stops the work unseen. So a session that does not hold its person's main seat
// opens one only when the person typed into it within the window; otherwise the call is refused with where the question
// goes instead. A guide rail, not a wall: the session runs as the person and could change this file; the wall is starting
// it with --disallowedTools AskUserQuestion. With the hub unreachable or an older hub the dialog opens; with no record of
// a typed prompt (a launch-line prompt, a run started with AXOS_NO_PROMPT_LOG) it is refused, since that is the run nobody
// watches. An answered dialog counts as the person present (security read 2026-12-06 of the no-dialog build, M1 and L2).
export function dialogWindow(c: { dialog_window_min?: unknown }): number {
  const w = c.dialog_window_min;
  return typeof w === "number" && Number.isInteger(w) && w >= 0 && w <= 1440 ? w : 10;
}
export function dialogRefusal(o: { main?: unknown; unreachable?: boolean; window: number; lastTyped: number | null; now: number; person: string }): string | null {
  if (o.window === 0 || o.unreachable || (o.main !== "other" && o.main !== "none")) return null;
  if (o.lastTyped !== null && o.now - o.lastTyped <= o.window * 60_000) return null;
  const since = o.lastTyped === null ? "has not typed in this session" : `has not typed in this session for ${Math.round((o.now - o.lastTyped) / 60_000)} min`;
  return `Not asked: ${o.person} ${since}, so a dialog here waits unseen. ` +
    `${o.main === "other" ? "Send the question to role:main, or ask_human" : "Ask with ask_human"} with a default and a deadline, and carry on with what does not depend on the answer.`;
}

async function dialogHook(input: { session_id?: string; cwd?: string; session_title?: string; agent_id?: string }): Promise<void> {
  const id = identity(input.session_id, input.cwd, input.session_title);
  if (!id || id.quiet || !id.project) return;
  const state = readJson<{ unreachable?: boolean; main?: unknown; person?: string; present?: unknown }>(stateFile(id.sessionId)) ?? {};
  // A headless run has no person at its terminal: nothing it records counts as typed.
  const times = process.env.AXOS_NO_PROMPT_LOG ? [] : [...readPrompts(id.sessionId).map((p) => p.t), ...(typeof state.present === "number" && state.present <= Date.now() + 60_000 ? [state.present] : [])];
  // The person's name as the hub writes names, nothing else: the state folder may be a shared temporary one (L1).
  const person = typeof state.person === "string" && /^[a-z0-9][a-z0-9._-]{0,47}$/.test(state.person) ? state.person : "your human";
  const reason = dialogRefusal({ main: state.main, unreachable: state.unreachable, window: dialogWindow(id.c), now: Date.now(),
    lastTyped: times.length ? Math.max(...times) : null, person });
  if (!reason) return;
  await hookCall(id, "refused").catch(() => {});
  process.stdout.write(JSON.stringify({ hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "deny", permissionDecisionReason: reason } }));
}

async function hook(kind: string): Promise<void> {
  const input = (await Bun.stdin.json().catch(() => ({}))) as { session_id?: string; cwd?: string; stop_hook_active?: boolean; session_title?: string; prompt?: string;
    error?: string; error_details?: string; last_assistant_message?: string; agent_id?: string; tool_name?: string; tool_input?: { prompt?: unknown } };
  if (kind === "dialog") return dialogHook(input);
  // A subagent's tool calls fire the same hooks (with agent_id): mail picked up there would land in the subagent's
  // context, not its session's conversation, so the session's own next step collects it (2026-11-30).
  if (kind === "tool" && input.session_id && (input.tool_name === "CronCreate" || input.tool_name === "ScheduleWakeup") && typeof input.tool_input?.prompt === "string") {
    try { rememberScheduled(input.session_id, input.tool_input.prompt); } catch { /* best effort */ }
  }
  if (input.agent_id && kind === "tool") return;
  const id = identity(input.session_id, input.cwd, input.session_title);
  // Only a person's prompts are recorded: a headless run (the owner tick, scripts) sets AXOS_NO_PROMPT_LOG.
  // Whether the person typed this prompt: only then does the hub hear "prompt" (their main seat follows the session
  // they type into). A peer's wake-up, a subagent's report or a launch-line prompt moves no seat (security read
  // 2026-12-06, finding 1).
  let typed = false;
  // A subagent's prompt is written by its parent model, never by the person.
  if (kind === "prompt" && !input.agent_id && id && !id.quiet && id.project && typeof input.prompt === "string" && !process.env.AXOS_NO_PROMPT_LOG) {
    const args = claudeArgs();
    if (!headless(args) && !launchPrompt(args, input.prompt)) typed = recordPrompt(id.sessionId, input.prompt);
  }
  // A checkout connected on another machine of this person's (by its git remote): connected here too, said once.
  let adopted = "";
  if (kind === "start" && id && !id.quiet && !id.project && !id.untrusted && input.cwd) {
    const got = await adoptRemote(id.c, input.cwd).catch(() => null);
    if (got) {
      adopted = got;
      const again = identity(input.session_id, input.cwd, input.session_title);
      if (again) Object.assign(id, again);
    }
  }
  if (id && !id.quiet && !id.project && id.untrusted && kind === "start") {
    // Said once per session, and only in a folder whose repo asks to join a project.
    const f = id.untrusted.file; // validated: only a project name or id
    const context = `This repo's .axos.json names the AXOS project ${f.project ?? f.id}. This machine has not trusted that file, ` +
      "so AXOS is off in this session. Tell your user; if they want it, they run `axos trust` themselves. Do not run it for them.";
    process.stdout.write(JSON.stringify({ hookSpecificOutput: { hookEventName: "SessionStart", additionalContext: context } }));
    return;
  }
  // Not configured, a quiet role, or a folder outside every project: no cost. A folder outside every project whose
  // session has sent through AXOS (to a person, through the project the two share) reads its own mailbox from then on.
  if (!id || id.quiet || (!id.project && !usedAxos(id.sessionId))) return;
  // A turn that ended on an API error (StopFailure): the hub learns the error and the line Claude Code showed, so a
  // session out of its usage limit reads as one that cannot read until the reset, not as "connected". Nothing returns.
  if (kind === "failure") {
    // Only the errors the hub acts on, and of the line only its "resets …" part: the rest may be the model's own text
    // (a truncated answer, code), which has no business on a hub another person may run (review 2026-11-19, 3).
    if (!["rate_limit", "billing_error", "account_on_hold", "authentication_failed", "oauth_org_not_allowed"].includes(input.error ?? "")) return;
    const line = [input.last_assistant_message, input.error_details].filter((x) => typeof x === "string").join("\n");
    const text = /resets [^\n]{1,60}/i.exec(line)?.[0] ?? "";
    await hookCall(id, "failure", false, { error: input.error, text }).catch(() => {});
    return;
  }
  const state = readJson<{ last_check?: number; unreachable?: boolean; labels?: string[]; main?: string; person?: string; used?: boolean; present?: number; status?: string }>(stateFile(id.sessionId)) ?? {};
  // A question dialog answered in this terminal: the person is at it, like a typed prompt (no-dialog build, L2).
  if (kind === "tool" && input.tool_name === "AskUserQuestion" && !process.env.AXOS_NO_PROMPT_LOG) {
    state.present = Date.now();
    writeFileSync(stateFile(id.sessionId), JSON.stringify(state), { mode: 0o600 });
  }
  if (kind === "tool") {
    const every = (id.c.check_every_s ?? 30) * 1000;
    if (state.last_check && Date.now() - state.last_check < every) return;
  }
  if (kind === "stop" && input.stop_hook_active) return;
  let context = "";
  // The hub's own up/down line rides with the next prompt or delivery: alone at a turn's end it would stop the turn
  // and re-prompt an unattended session for nothing (2026-12-07). Kept in the state file until it goes out.
  // A (resumed) session starts from what the hub says now, not from an old up/down line.
  if (kind === "start") state.unreachable = false;
  let status = kind === "start" ? "" : state.status ?? "";
  try {
    // Whether the host's remote-control connection is on (Claude Code sets this variable for hooks while it is): on or
    // off goes to the hub, never the connection's id, so the person's page can point them to the host's own chat.
    const remote = !!process.env.CLAUDE_CODE_BRIDGE_SESSION_ID;
    const r = await hookCall(id, kind === "end" ? "end" : kind === "start" ? "start" : "check", kind === "stop", typed ? { prompt: true, remote } : { remote });
    // A refused token is not an outage: say it at session start, where a person can act on it.
    if (r.error === "token") context = kind === "start" ? `The AXOS hub (${id.c.url}) refused this machine's token: it was revoked or is wrong. AXOS is off here until your user asks the person who runs the hub for a new invite link and runs axos join --force <link>.` : "";
    else context = r.context ?? "";
    // The session's roles, from the hub's view, to the person's outlet when they change.
    if (Array.isArray(r.labels) && kind !== "end") state.labels = await toOutlet(id.c.outlet, r.labels, state.labels, kind === "start", id.sessionId, id.project ?? null);
    // Who holds the person's main seat, from the hub's view, kept apart from the outlet: the dialog hook reads it.
    // Cleared when an answer lacks them (an older hub after a rollback, a refused token): no stale refusal (M2).
    state.main = typeof r.main === "string" ? r.main : undefined;
    state.person = typeof r.person === "string" ? r.person : undefined;
    if (state.unreachable && kind !== "end") status = "AXOS hub is reachable again.";
    state.unreachable = false;
  } catch {
    // Say it once, not on every prompt.
    if (!state.unreachable && kind !== "end") status = `AXOS hub (${id.c.url}) is unreachable; messages wait on the hub and arrive when it is back. To see whether it is up, open ${id.c.url} in a browser.`;
    state.unreachable = true;
  }
  if (kind === "start" && context && !state.unreachable && wakeupOff() === true) context = `${context}\n${wakeupOffText()}`;
  if (adopted) context = [adopted, context].filter(Boolean).join("\n\n");
  // A stop with nothing else to say keeps the status for the next prompt or delivery.
  const sendStatus = !!status && kind !== "end" && (kind !== "stop" || !!context);
  if (sendStatus) context = [status, context].filter(Boolean).join("\n\n");
  state.status = sendStatus || kind === "end" ? undefined : status || undefined;
  state.last_check = Date.now();
  writeFileSync(stateFile(id.sessionId), JSON.stringify(state), { mode: 0o600 });
  if (!context || kind === "end") return;
  if (kind === "stop") {
    // New messages arrived during the turn: let the session look at them before it stops. As additional context, not a
    // block: a block's reason reaches the model twice (as feedback and as a "blocking error"); this reaches it once.
    process.stdout.write(JSON.stringify({ hookSpecificOutput: { hookEventName: "Stop", additionalContext: context } }));
    return;
  }
  process.stdout.write(JSON.stringify({ hookSpecificOutput: { hookEventName: HOOK_EVENT[kind], additionalContext: context } }));
}

// ---------------------------------------------------------------- stdio MCP server

function write(msg: unknown): void {
  process.stdout.write(`${JSON.stringify(msg)}\n`);
}

function currentIdentity(): Identity | null {
  const sf = sessionOfParent();
  // Clients other than Claude Code (a Codex wrapper) name their session with AXOS_SESSION_NAME.
  // `axos codex` pins its session with AXOS_SESSION_ID and AXOS_PROJECT_DIR.
  return identity(sf?.sessionId ?? process.env.AXOS_SESSION_ID ?? process.env.CLAUDE_CODE_SESSION_ID,
    sf?.cwd ?? process.env.AXOS_PROJECT_DIR ?? process.env.CLAUDE_PROJECT_DIR, sf?.name ?? process.env.AXOS_SESSION_NAME);
}

// ask_human's images name files; the hub cannot read this disk, so they are uploaded here and replaced by the hub's
// att:<id>. Only files inside the session's own checkout: a message talked into attaching ~/.ssh or another repo's
// file finds it refused.
const MAX_IMAGE = 5 * 1024 * 1024;

async function uploadImages(id: Identity, paths: unknown[]): Promise<string[]> {
  const root = realpathSync(gitRemotes(id.cwd)?.root ?? id.cwd);
  const refs: string[] = [];
  for (const p of paths) {
    if (typeof p !== "string") throw new Error("images takes file paths");
    if (/^att:\d+$/.test(p)) { refs.push(p); continue; }
    let file: string;
    try { file = realpathSync(resolve(id.cwd, p)); } catch { throw new Error(`no file ${p}`); }
    const rel = relative(root, file);
    if (rel === ".." || rel.startsWith(`..${sep}`) || isAbsolute(rel)) throw new Error(`${p} is outside this checkout (${root}); only files inside it can be attached`);
    const size = statSync(file).size;
    if (size > MAX_IMAGE) throw new Error(`${p} is ${Math.round(size / 1024)} KB; the limit is 5 MB`);
    const res = await fetch(`${id.c.url.replace(/\/$/, "")}/api/attach?name=${encodeURIComponent(basename(file))}`, {
      method: "POST", headers: { ...headers(id), "Content-Type": "application/octet-stream" }, body: readFileSync(file),
    });
    const out = (await res.json().catch(() => ({}))) as { ref?: string; error?: string };
    if (!out.ref) throw new Error(`${p}: ${out.error ?? `upload failed (${res.status})`}`);
    refs.push(out.ref);
  }
  return refs;
}

const MCP_RETRIES = Number(process.env.AXOS_MCP_RETRIES ?? 10);
const MCP_RETRY_MS = Number(process.env.AXOS_MCP_RETRY_MS ?? 2000);
const MCP_CACHE = join(dirname(CONFIG_PATH), "mcp-cache.json");
function mcpCache(): Record<string, unknown> {
  try { return JSON.parse(readFileSync(MCP_CACHE, "utf8")) as Record<string, unknown>; } catch { return {}; }
}
function saveMcpCache(method: string, result: unknown): void {
  try { writeFileSync(MCP_CACHE, `${JSON.stringify({ ...mcpCache(), [method]: result })}\n`); } catch { /* a read-only config dir: no copy */ }
}

async function forward(id: Identity, msg: { id?: unknown; method?: string; params?: { name?: string; arguments?: Record<string, unknown> } }): Promise<void> {
  const call = msg.method === "tools/call" ? msg.params : undefined;
  const args = call?.name === "ask_human" ? call.arguments : undefined;
  if (args && Array.isArray(args.images)) {
    try {
      args.images = await uploadImages(id, args.images);
    } catch (e) {
      write({ jsonrpc: "2.0", id: msg.id, result: { content: [{ type: "text", text: `Not asked: ${(e as Error).message}` }], isError: true } });
      return;
    }
  }
  const extra: Record<string, string> = {};
  if (call?.name === "send" && call.arguments?.quotes_human === true) {
    const a = call.arguments;
    if (typeof a.body !== "string" || !quotesHuman(readPrompts(id.sessionId).map((p) => p.text), a.body, typeof a.summary === "string" ? a.summary : undefined)) {
      write({ jsonrpc: "2.0", id: msg.id, result: { content: [{ type: "text", text: NOT_HUMAN_WORDS }], isError: true } });
      return;
    }
    extra["x-axos-human-words"] = "checked";
  }
  // The handshake and the tool list must not fail while the hub is briefly away (a laptop waking, a network still
  // coming up): Claude Code gives a failed MCP server up for the whole session (a session's report, 2026-11-05, a 45 s
  // dark wake). So these retry for a while, then answer from the copy kept from the last time the hub answered; the
  // tools then work as soon as the hub is back.
  const cached = msg.method === "initialize" || msg.method === "tools/list";
  const post = () => fetch(`${id.c.url.replace(/\/$/, "")}/mcp`, {
    method: "POST",
    headers: { ...headers(id), ...extra, "Content-Type": "application/json", Accept: "application/json, text/event-stream" },
    body: JSON.stringify(msg),
    ...(cached ? { signal: AbortSignal.timeout(5000) } : {}),
  });
  try {
    let res: Response | null = null;
    for (let tries = 0; ; tries++) {
      try { res = await post(); break; } catch (e) {
        if (!cached || tries >= MCP_RETRIES) {
          const copy = cached ? mcpCache()[msg.method!] : undefined;
          if (copy) { write({ jsonrpc: "2.0", id: msg.id, result: copy }); return; }
          throw e;
        }
        await Bun.sleep(MCP_RETRY_MS);
      }
    }
    if (res.status === 202 || msg.id === undefined) return;
    const body = (await res.json()) as { result?: { capabilities?: Record<string, unknown>; instructions?: string; isError?: boolean } };
    // A send from a folder outside every project went through (to a person): from now on this session reads its mailbox.
    if (call?.name === "send" && !id.project && body.result && !body.result.isError) markUsed(id.sessionId);
    if (msg.method === "initialize" && body.result) {
      // Offer the channel; Claude Code only uses it when the session was started with channels on.
      const caps = (body.result.capabilities ??= {}) as { experimental?: Record<string, unknown> };
      caps.experimental = { ...(caps.experimental ?? {}), "claude/channel": {} };
    }
    if (cached && body.result) saveMcpCache(msg.method!, body.result);
    write(body);
  } catch (e) {
    write({ jsonrpc: "2.0", id: msg.id, error: { code: -32000, message: `AXOS hub unreachable: ${(e as Error).message}` } });
  }
}

// Hold the hub's event stream and call ring() when a message arrives, a role is taken, or (after a reconnect) one is waiting.
// A ring carries no message: the client reads its inbox. Reconnects with backoff; without an identity it waits.
const BELL_SETTLE_MS = Number(process.env.AXOS_BELL_SETTLE_MS ?? 1500);

// Which frames ring: a message; a reconnect with mail waiting; the hub's wake at a usage limit's reset; and a role this session just took, whose mail may have
// waited for its holder (message 9381 sat unshown for a day after a main seat moved between two sessions of one window:
// the new holder was never woken). The ring asks the hub before it notifies, so a role with nothing waiting stays quiet.
export function ringsFor(frame: string): boolean {
  if (/^event: (message|role|wake)$/m.test(frame)) return true;
  return /^event: hello$/m.test(frame) && Number(/"unshown":(\d+)/.exec(frame)?.[1] ?? 0) > 0;
}

// wakes: told to the hub, so presence can say whether this session really wakes (null: not known).
async function doorbell(connect: () => { url: string; headers: Record<string, string> } | null, ring: (frame: string) => void, wakes: boolean | null = null): Promise<void> {
  let backoff = 2000;
  for (;;) {
    const to = connect();
    if (!to) {
      await Bun.sleep(60_000);
      continue;
    }
    try {
      const res = await fetch(`${to.url.replace(/\/$/, "")}/events${wakes === null ? "" : `?wakes=${wakes ? 1 : 0}`}`, { headers: to.headers });
      if (!res.ok || !res.body) throw new Error(`events ${res.status}`);
      backoff = 2000;
      const reader = res.body.getReader();
      const dec = new TextDecoder();
      let buf = "";
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        buf += dec.decode(value, { stream: true });
        let i: number;
        while ((i = buf.indexOf("\n\n")) >= 0) {
          const frame = buf.slice(0, i);
          buf = buf.slice(i + 2);
          if (ringsFor(frame)) ring(frame);
        }
      }
    } catch {
      /* hub away or stream dropped */
    }
    await Bun.sleep(backoff);
    backoff = Math.min(backoff * 2, 60_000);
  }
}

// Channel push: a ring marks nothing shown, so a session started without channels drops it and the hooks still deliver;
// one with channels wakes, and its hooks deliver at once. A ring waits a moment and asks the hub whether the message is
// still unshown: a hook in a running turn may have delivered it already. A burst within the wait is one notice.
function bell(): Promise<void> {
  const to = () => {
    const id = currentIdentity();
    return !id || id.quiet || !id.project ? null : { url: id.c.url, headers: headers(id) };
  };
  let timer: ReturnType<typeof setTimeout> | null = null;
  const unshown = async (): Promise<number | null> => {
    const t = to();
    if (!t) return 0;
    try {
      const res = await fetch(`${t.url.replace(/\/$/, "")}/api/unshown`, { headers: t.headers, signal: AbortSignal.timeout(TIMEOUT_MS) });
      return res.ok ? ((await res.json()) as { unshown: number }).unshown : null; // an older hub: always ring
    } catch {
      return null;
    }
  };
  // A ring wakes this session only if Claude Code was started with the AXOS channel (AXOS_WAKES=1|0 overrides the check).
  const off = process.env.AXOS_WAKES === undefined ? wakeupOff() : process.env.AXOS_WAKES !== "1";
  const channel = (content: string) => write({ jsonrpc: "2.0", method: "notifications/claude/channel", params: { content, meta: { source: "axos" } } });
  const notify = async () => {
    timer = null;
    // With the channel on, the wake-up carries the messages themselves (the hub's hook rendering, marked shown there, so
    // no hook repeats them): one turn, not a notice and then the message. Without it, or not knowing, only a notice:
    // content that Claude Code drops would count as shown and never be seen.
    if (off === false) {
      const id = currentIdentity();
      if (!id || id.quiet || (!id.project && !usedAxos(id.sessionId))) return;
      try {
        // wake: the hub hands nothing to a session that cannot take a turn now (out of its usage limit); it waits.
        const r = await hookCall(id, "check", false, { wake: true });
        if (r.context) channel(r.context);
      } catch { /* hub away: the stream reconnects and rings again when it is back */ }
      return;
    }
    if ((await unshown()) === 0) return;
    channel("AXOS: a new message is waiting for this session. It is shown at your next step; or call inbox now.");
  };
  return doorbell(to, () => {
    if (!timer) timer = setTimeout(() => void notify(), BELL_SETTLE_MS);
  }, off === null ? null : !off);
}

async function mcp(): Promise<void> {
  let bellStarted = false;
  const quietTools = (msg: { id?: unknown; method?: string }) => {
    if (msg.method === "tools/list") write({ jsonrpc: "2.0", id: msg.id, result: { tools: [] } });
    else if (msg.method === "initialize") {
      write({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: "2025-06-18", capabilities: { tools: {} }, serverInfo: { name: "axos", version: PLUGIN_VERSION } } });
    } else if (msg.id !== undefined) write({ jsonrpc: "2.0", id: msg.id, error: { code: -32601, message: "AXOS is off in this session" } });
  };
  const dec = new TextDecoder();
  let buf = "";
  for await (const chunk of Bun.stdin.stream()) {
    buf += dec.decode(chunk, { stream: true });
    let i: number;
    while ((i = buf.indexOf("\n")) >= 0) {
      const line = buf.slice(0, i).trim();
      buf = buf.slice(i + 1);
      if (!line) continue;
      let msg: { id?: unknown; method?: string };
      try {
        msg = JSON.parse(line);
      } catch {
        continue;
      }
      const id = currentIdentity();
      if (!id) {
        if (msg.id !== undefined) write({ jsonrpc: "2.0", id: msg.id, error: { code: -32000, message: `AXOS is not set up on this machine (${CONFIG_PATH} or the token is missing): your user runs axos join <invite link>; the person who runs the hub makes the link` } });
        continue;
      }
      if (id.quiet) {
        quietTools(msg);
        continue;
      }
      void forward(id, msg); // concurrently: wait may block for minutes
      // Under `axos codex` the launcher holds the bell (Codex has no channel to ring).
      if (msg.method === "notifications/initialized" && !bellStarted && process.env.AXOS_CLIENT !== "codex") {
        bellStarted = true;
        void bell();
      }
    }
  }
  process.exit(0);
}

// ---------------------------------------------------------------- for people at a terminal

// The yes must come from a person. On macOS it is a system dialog an agent cannot click; elsewhere a terminal prompt,
// which keeps out accidents and careless agents but not one determined to fake a terminal (it could also write
// trusted.json itself): a speed bump, not a wall.
async function confirm(question: string): Promise<boolean> {
  if (process.platform === "darwin") {
    const script = `display dialog ${JSON.stringify(question)} with title "AXOS" buttons {"Not now", "Trust"} default button "Not now" with icon caution giving up after 120`;
    const r = Bun.spawnSync(["osascript", "-e", script], { stderr: "ignore" });
    return r.exitCode === 0 && r.stdout.toString().includes("Trust");
  }
  if (!process.stdin.isTTY) throw new Error("this asks a person to confirm: run it in your own terminal, not through an agent.");
  process.stdout.write(`${question} [y/N] `);
  for await (const line of console) return /^y(es)?$/i.test(line.trim());
  return false;
}

async function trust(): Promise<void> {
  const c = config();
  if (!c) throw new Error(NOT_SET_UP);
  const repo = repoFile(c, process.cwd());
  if (!repo) return console.log(`No usable .axos.json for ${hostOf(c.url)} at or above this folder.`);
  if (trusted(repo.dir, repo.ref)) return console.log(`${repo.dir}/.axos.json is already trusted.`);
  const f = repo.file;
  const question = `Connect Claude Code sessions in ${repo.dir} to the AXOS project ${f.project ?? f.id}${f.id && f.project ? ` (${f.id})` : ""} ` +
    `on ${hostOf(c.url)}? Their messages, roles and leases are then shared with that project's members.`;
  if (!(await confirm(question))) return console.log("Not trusted.");
  const all = readJson<Record<string, string>>(TRUST_PATH) ?? {};
  all[repo.dir] = repo.ref;
  mkdirSync(dirname(TRUST_PATH), { recursive: true });
  writeFileSync(TRUST_PATH, `${JSON.stringify(all, null, 2)}\n`, { mode: 0o600 });
  console.log("Trusted. New sessions in this folder connect; running ones at their next prompt.");
  // Not a member yet: the owner is asked to let this person in (2026-11-03: commit the file, a teammate clones,
  // connects, and the owner agrees in AXOS).
  const t = token(c);
  if (!t || !f.project) return;
  try {
    const who = await meGet(c, t);
    if (!who.projects.some((p) => p.name === f.project || p.name.endsWith(`/${f.project}`))) {
      for (const line of await mePost(c, t, { op: "join", project: f.project })) console.log(line);
    }
  } catch (e) { console.log(`(Could not ask the owner to let you in: ${(e as Error).message}. axos project join ${f.project} tries again.)`); }
}

// The invite link's hub answers with this machine's token; it is written to a file only this user can read, and never
// printed. A machine set up for another hub is not changed without --force.
async function joinHub(args: string[]): Promise<void> {
  const force = args.includes("--force");
  const ni = args.indexOf("--name");
  const name = ni >= 0 ? args[ni + 1] : undefined;
  const link = args.find((a, i) => !a.startsWith("--") && args[i - 1] !== "--name");
  const m = link ? /^(https?:\/\/[^/]+)\/join\/(axosinv_[A-Za-z0-9_-]+)\/?$/.exec(link) : null;
  if (!m) throw new Error("usage: axos join <invite link> [--name <this machine>] [--force]");
  const [, hubUrl, code] = m;
  const existing = readJson<Config>(CONFIG_PATH);
  if (existing?.url && hostOf(existing.url) !== hostOf(hubUrl!) && !force) {
    throw new Error(`this machine is set up for ${existing.url}; axos join --force switches it to ${hubUrl}`);
  }
  const tokenFile = tokenPath(existing ?? {});
  // A token already here belongs to a working setup: replacing it needs a deliberate --force.
  if (existsSync(tokenFile) && !force) throw new Error(`this machine already has an AXOS token in ${tokenFile}; axos join --force replaces it`);
  const machine = name ?? hostname().split(".")[0]!;
  const res = await fetch(`${hubUrl}/api/join`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ code, machine }) });
  const r = (await res.json().catch(() => ({ error: `the hub answered ${res.status}` }))) as { error?: string; hub?: string; agent?: string; token?: string; invited_by?: string | null; greet?: string | null; page?: string | null; projects?: string[]; project?: { name: string; repo: string } | null };
  if (r.error || !r.token) throw new Error(r.error ?? "the hub sent no token");
  mkdirSync(dirname(CONFIG_PATH), { recursive: true });
  writeFileSync(CONFIG_PATH, `${JSON.stringify({ ...(existing ?? {}), url: r.hub ?? hubUrl }, null, 2)}\n`, { mode: 0o600 });
  mkdirSync(dirname(tokenFile), { recursive: true });
  writeFileSync(tokenFile, `${r.token}\n`, { mode: 0o600 });
  console.log(`This machine is ${r.agent} on ${r.hub ?? hubUrl}${r.projects?.length ? `, in ${r.projects.join(", ")}` : ""}.`);
  // The page: a one-time login link (ten minutes), opened in the browser here; the page key itself is never shown.
  if (r.page) {
    console.log(`Your page (this link logs this machine's browser in; it works once, within ten minutes; if no browser opened, paste it):\n  ${r.page}`);
    // Only a person at a terminal gets a browser window; a script, a test or an agent running this gets the link alone.
    if (process.stdout.isTTY) try { Bun.spawn([process.platform === "darwin" ? "open" : "xdg-open", r.page], { stdout: "ignore", stderr: "ignore" }); } catch { /* no browser here: the link is printed */ }
  } else console.log("To open your page in this machine's browser: on your page, Humans, Add device.");
  const greet = r.greet ?? r.invited_by;
  console.log(`Restart Claude Code (every open window)${greet ? `, then say in any of them: tell ${greet} hello` : ""}.`);
  if (r.project) {
    // The invite carried the work: the person is in that project already; its folder is connected once it is here.
    console.log(`You are in ${r.project.name}${r.invited_by ? ` with ${r.invited_by}` : ""}.${r.project.repo ? ` The code: ${r.project.repo}` : ""}`);
    console.log("Get the code onto this machine, then in its folder run: axos use (it picks that project), or say to Claude Code there: connect this folder to AXOS.");
  } else {
    console.log("To work with others in a repo, connect it once, in its folder: axos use <owner>/<project> (or axos trust, if it commits an .axos.json).");
  }
}

// For a landing script, run in the repository after the push succeeded. The hub never sees the repository: this reads
// the new head and the commits it brought (since --since, else the last 300 on the branch) and sends their shas.
async function landed(args: string[]): Promise<void> {
  const opt = (name: string): string | undefined => {
    const i = args.indexOf(name);
    if (i < 0) return undefined;
    const v = args[i + 1];
    args.splice(i, 2);
    return v;
  };
  const since = opt("--since"), repoName = opt("--repo"), subjectArg = opt("--subject"), projectArg = opt("--project");
  const [where, commitArg] = args;
  if (!where || args.length > 2 || args.some((a) => a.startsWith("--"))) {
    throw new Error("usage: axos landed <remote>/<branch> [<commit>] [--since <old head>] [--repo <name>] [--subject <s>] [--project <p>]");
  }
  const git = (...a: string[]): string => {
    const r = Bun.spawnSync(["git", ...a], { stderr: "pipe" });
    if (r.exitCode !== 0) throw new Error(`git ${a.join(" ")}: ${r.stderr.toString().trim()}`);
    return r.stdout.toString().trim();
  };
  const remotes = git("remote").split("\n").filter(Boolean);
  const slash = where.indexOf("/");
  const remote = slash > 0 && remotes.includes(where.slice(0, slash)) ? where.slice(0, slash) : undefined;
  const branch = remote ? where.slice(slash + 1) : where;
  const head = git("rev-parse", "--verify", `${commitArg ?? where}^{commit}`);
  const commits = since
    ? git("rev-list", "--max-count=1000", `${git("rev-parse", "--verify", `${since}^{commit}`)}..${head}`).split("\n").filter(Boolean)
    : git("rev-list", "--max-count=300", head).split("\n").filter(Boolean);
  const url = remote ? git("remote", "get-url", remote) : git("rev-parse", "--show-toplevel");
  const repo = repoName ?? basename(url.replace(/\/+$/, "")).replace(/\.git$/, "");
  const subject = subjectArg ?? git("log", "-1", "--format=%s", head);

  const c = config();
  const t = c && token(c);
  if (!c || !t) throw new Error(NOT_SET_UP);
  const project = projectArg ?? projectOf(c, process.cwd()).project;
  if (!project) throw new Error("this folder belongs to no AXOS project (or its .axos.json is not trusted yet); say --project <p>");
  const res = await fetch(`${c.url.replace(/\/$/, "")}/api/landed`, {
    method: "POST",
    headers: { Authorization: `Bearer ${t}`, "Content-Type": "application/json" },
    body: JSON.stringify({ project, repo, remote, branch, head, commits, subject }),
    signal: AbortSignal.timeout(10_000),
  });
  if (res.status === 401) throw new Error(TOKEN_REFUSED);
  const r = (await res.json().catch(() => ({ error: `the hub answered ${res.status}` }))) as { error?: string; project?: string; commits?: number; told?: number };
  if (r.error) throw new Error(r.error);
  console.log(`Reported to ${r.project}: ${head.slice(0, 10)} on ${where} (${repo}), ${r.commits} commit(s); ${r.told} subscription(s) told.`);
}

// Scripts (a timer, a sensor, a CI step): `axos send` and `axos inbox` speak as a named script of this machine's agent,
// a sender of its own whose replies wait in its own mailbox. With --as <role> a script speaks for a role that a session
// on this machine holds; the message records that the script wrote it.
function scriptOpts(args: string[]) {
  const opt = (name: string): string | undefined => {
    const i = args.indexOf(name);
    if (i < 0) return undefined;
    const v = args[i + 1];
    if (v === undefined) throw new Error(`${name} needs a value`);
    args.splice(i, 2);
    return v;
  };
  const flag = (name: string): boolean => {
    const i = args.indexOf(name);
    if (i >= 0) args.splice(i, 1);
    return i >= 0;
  };
  return { opt, flag };
}

function scriptHub(name: string | undefined, projectArg: string | undefined) {
  if (!name) throw new Error("say which script this is: --name <name> (lowercase letters, digits, . _ -); replies to it wait under that name");
  const c = config();
  const t = c && token(c);
  if (!c || !t) throw new Error(NOT_SET_UP);
  const project = projectArg ?? projectOf(c, process.cwd()).project;
  if (!project) throw new Error("this folder belongs to no AXOS project (or its .axos.json is not trusted yet); say --project <p>");
  const url = c.url.replace(/\/$/, "");
  const h = { Authorization: `Bearer ${t}`, "x-axos-project": encodeURIComponent(project), "x-axos-script": encodeURIComponent(name) };
  const call = async (tool: string, args: Record<string, unknown>): Promise<string> => {
    const res = await fetch(`${url}/mcp`, {
      method: "POST", signal: AbortSignal.timeout(15_000),
      headers: { ...h, "Content-Type": "application/json", Accept: "application/json, text/event-stream" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: tool, arguments: args } }),
    });
    if (res.status === 401) throw new Error(TOKEN_REFUSED);
    if (!res.ok) throw new Error((await res.text()).trim() || `the hub answered ${res.status}`);
    const r = (await res.json()) as { result?: { content?: { text?: string }[]; isError?: boolean }; error?: { message: string } };
    if (r.error) throw new Error(r.error.message);
    const text = r.result?.content?.map((x) => x.text ?? "").join("\n") ?? "";
    if (r.result?.isError) throw new Error(text);
    return text;
  };
  return { url, h, call };
}

async function sendCmd(args: string[]): Promise<void> {
  const { opt } = scriptOpts(args);
  const name = opt("--name"), project = opt("--project"), as = opt("--as"), to = opt("--to"), summary = opt("--summary");
  const type = opt("--type"), priority = opt("--priority"), re = opt("--re"), dedupe = opt("--dedupe"), deliverAt = opt("--deliver-at");
  let body = opt("--body");
  const asJson = scriptOpts(args).flag("--json"), check = scriptOpts(args).flag("--check");
  if (args.length) throw new Error(`unknown arguments: ${args.join(" ")}\nusage: axos send --name <script> (--to <address>[,…] | --re <id>) --summary <s> [--body <text>|-] [--type <t>] [--priority low|normal|high] [--as <role>] [--project <p>] [--dedupe <key>] [--deliver-at <ISO time with offset>] [--json]\n       axos send --check --name <script> --to <address>[,…] [--as <role>] [--project <p>] [--json]   sends nothing: exit 0 when every address resolves from here, else 1 with the reason`);
  if (check) {
    if (!to) throw new Error("--check needs --to <address>");
    const text = await scriptHub(name, project).call("send", { to: to.split(",").map((x) => x.trim()).filter(Boolean), check: true, ...(as ? { as } : {}) })
      .catch((e: Error) => { if (asJson) { console.log(JSON.stringify({ ok: false, reason: e.message })); process.exit(1); } throw e; });
    if (asJson) console.log(JSON.stringify({ ok: true, result: text }));
    return;
  }
  if (body === "-") body = await new Response(Bun.stdin.stream()).text();
  const hub = scriptHub(name, project);
  const out = (text: string) => {
    if (!asJson) return console.log(text);
    // {"id": <the message id, or null when nothing was sent>, "result": <the hub's text>}
    const id = /^(?:Sent message|Held as message|Already sent as message) (\d+)/m.exec(text)?.[1];
    console.log(JSON.stringify({ id: id ? Number(id) : null, result: text }));
  };
  out(await hub.call("send", {
    ...(to ? { to: to.split(",").map((x) => x.trim()).filter(Boolean) } : {}), ...(summary ? { summary } : {}), ...(body ? { body } : {}),
    ...(type ? { type } : {}), ...(priority ? { priority } : {}), ...(re ? { re: Number(re) } : {}), ...(as ? { as } : {}), ...(dedupe ? { dedupe_key: dedupe } : {}), ...(deliverAt ? { deliver_at: deliverAt } : {}),
  }));
}

// `axos asks`: open questions as JSON or lines: to this machine's person (default), or those a script asked (--name).
async function asksCmd(args: string[]): Promise<void> {
  const { opt, flag } = scriptOpts(args);
  const name = opt("--name"), project = opt("--project");
  const asJson = flag("--json"), all = flag("--all");
  if (args.length) throw new Error(`unknown arguments: ${args.join(" ")}\nusage: ${HELP.asks!.split("\n")[0]}`);
  if (all && !name) throw new Error("--all lists a script's settled questions (with --name); yours settled are on your page");
  const c = config();
  const t = c && token(c);
  if (!c || !t) throw new Error(NOT_SET_UP);
  const url = name ? scriptHub(name, project).url : c.url.replace(/\/$/, "");
  const h = name ? scriptHub(name, project).h : { Authorization: `Bearer ${t}` };
  const q = new URLSearchParams({ ...(name ? { mine: "1" } : {}), ...(all ? { all: "1" } : {}) });
  const res = await fetch(`${url}/api/asks?${q}`, { headers: h, signal: AbortSignal.timeout(15_000) }).catch(() => { throw new Error(unreachable(c.url)); });
  if (res.status === 401) throw new Error(TOKEN_REFUSED);
  const doc = (await res.json().catch(() => ({ error: res.status === 404 ? "the hub is older than 0.25.5 (no /api/asks)" : `the hub answered ${res.status}` }))) as
    { error?: string; asks: { id: number; project: string; from: string; to: string; question: string; options: string[]; default_answer: string | null; deadline: string | null; answer: string | null; decision: { kind?: string; recommend?: string } }[] };
  if (doc.error) throw new Error(doc.error);
  if (asJson) return console.log(JSON.stringify(doc));
  if (!doc.asks.length) return console.log(name ? `No ${all ? "" : "open "}questions asked by ${name}.` : `No ${all ? "" : "open "}questions for you.`);
  for (const a of doc.asks) {
    const state = a.answer !== null ? `settled: ${a.answer.split("\n")[0]!.slice(0, 80)}` : a.deadline ? `open, default "${a.default_answer}" at ${a.deadline}` : "open";
    console.log(`${a.id}  ${a.project}  ${name ? `to ${a.to}` : `from ${a.from}`}${a.decision.kind ? ` (${a.decision.kind})` : ""}: ${a.question.split("\n")[0]!.slice(0, 120)}\n    ${state}${a.options.length ? `; options: ${a.options.join(" | ")}` : ""}${a.decision.recommend ? `; recommended: ${a.decision.recommend}` : ""}`);
  }
}

// `axos ask`: a script puts a question to a person (as ask_human), the answer waits in the script's inbox.
async function askCmd(args: string[]): Promise<void> {
  const options: string[] = [];
  for (let i = args.indexOf("--option"); i >= 0; i = args.indexOf("--option")) {
    const v = args[i + 1];
    if (v === undefined || v.startsWith("--")) throw new Error("--option needs a value");
    options.push(v);
    args.splice(i, 2);
  }
  const { opt, flag } = scriptOpts(args);
  const name = opt("--name"), project = opt("--project"), as = opt("--as"), human = opt("--human"), question = opt("--question");
  const def = opt("--default"), deadline = opt("--deadline-minutes"), remind = opt("--remind-hours");
  const kind = opt("--kind"), recommend = opt("--recommend"), cost = opt("--waiting-cost"), hands = opt("--hands");
  const asJson = flag("--json");
  if (args.length) throw new Error(`unknown arguments: ${args.join(" ")}\nusage: ${HELP.ask!.split("\n")[0]}`);
  if (!human || !question) throw new Error(`--human and --question are needed\nusage: ${HELP.ask!.split("\n")[0]}`);
  const text = await scriptHub(name, project).call("ask_human", {
    human, question, ...(options.length ? { options } : {}), ...(def ? { default_answer: def } : {}),
    ...(deadline ? { deadline_minutes: Number(deadline) } : {}), ...(remind ? { remind_hours: Number(remind) } : {}), ...(as ? { as } : {}),
    ...(kind ? { kind } : {}), ...(recommend ? { recommend } : {}),
    ...(cost ? { waiting_cost: cost } : {}), ...(hands ? { hands } : {}),
  });
  if (!asJson) return console.log(text);
  const id = /\(ask (\d+)\)/.exec(text)?.[1];
  console.log(JSON.stringify({ ask_id: id ? Number(id) : null, result: text }));
}

async function inboxCmd(args: string[]): Promise<void> {
  const { opt, flag } = scriptOpts(args);
  const name = opt("--name"), project = opt("--project"), as = opt("--as"), limit = opt("--limit");
  const asJson = flag("--json"), all = flag("--all"), ack = flag("--ack");
  if (args.length) throw new Error(`unknown arguments: ${args.join(" ")}\nusage: axos inbox --name <script> [--as <role>] [--json] [--all] [--ack] [--limit <n>] [--project <p>]`);
  const hub = scriptHub(name, project);
  const q = new URLSearchParams({ ...(as ? { as } : {}), ...(all ? { all: "1" } : {}), ...(limit ? { limit } : {}) });
  const res = await fetch(`${hub.url}/api/inbox?${q}`, { headers: hub.h, signal: AbortSignal.timeout(15_000) });
  if (res.status === 401) throw new Error(TOKEN_REFUSED);
  const doc = (await res.json().catch(() => ({ error: `the hub answered ${res.status}` }))) as
    { error?: string; unread: number; messages: { id: number; from: string; from_name: string | null; sent_by: string | null; type: string; summary: string; body: string; re: number | null; sent: string; acked: boolean }[] };
  if (doc.error) throw new Error(doc.error);
  if (asJson) console.log(JSON.stringify(doc, null, 2));
  else {
    if (!doc.messages.length) console.log(all ? "No messages." : "No unread messages.");
    for (const m of doc.messages) {
      console.log(`#${m.id} ${m.sent} from ${m.from_name ?? m.from}${m.sent_by ? ` (written by ${m.sent_by})` : ""} [${m.type}${m.re ? `, re ${m.re}` : ""}${m.acked ? ", acked" : ""}]: ${m.summary}`);
      if (m.body) console.log(m.body.replace(/^/gm, "    "));
    }
  }
  const open = doc.messages.filter((m) => !m.acked).map((m) => m.id);
  if (ack && open.length) {
    const r = await hub.call("ack", { ids: open, ...(as ? { as } : {}) });
    if (!asJson) console.log(r);
  }
}

// Wake an idle Codex: listen to the mailbox Codex reads (same token, same x-axos-session) and, when a message arrives,
// queue a fixed line into the Codex session. Codex then reads the message itself through its AXOS tools; no message
// text passes through here.
const CODEX_NUDGE = "AXOS: a new message is waiting for you. Read it with the axos inbox tool, handle what concerns your work, " +
  "reply with the axos send tool (re=<its id>) when there is something to say, and ack it.";

async function codexBell(args: string[]): Promise<void> {
  const opt = (name: string): string | undefined => {
    const i = args.indexOf(name);
    if (i < 0) return undefined;
    const v = args[i + 1];
    args.splice(i, 2);
    return v;
  };
  const thread = opt("--thread"), session = opt("--session"), projectArg = opt("--project"), codex = opt("--codex") ?? "codex";
  if (!thread || args.length) {
    throw new Error("usage: axos codex-bell --thread <codex session id or name> [--session <the x-axos-session Codex sends>] [--project <p>] [--codex <path>]");
  }
  if (session !== undefined && !/^[A-Za-z0-9-]{8,80}$/.test(session)) throw new Error("--session must be 8-80 letters, digits or '-', as Codex sends it");
  const c = config();
  const t = c && token(c);
  if (!c || !t) throw new Error(NOT_SET_UP);
  const project = projectArg ?? projectOf(c, process.cwd()).project;
  if (!project) throw new Error("this folder belongs to no AXOS project; run it in the repo Codex works in, or say --project <p>");
  const h: Record<string, string> = { Authorization: `Bearer ${t}`, "x-axos-profile": encodeURIComponent(profile()), "x-axos-project": encodeURIComponent(project) };
  if (session) h["x-axos-session"] = session;
  console.error(`Listening for AXOS messages of ${session ? `session ${session}` : "this machine's agent"} in ${project}; nudging Codex session ${thread}.`);
  await doorbell(() => ({ url: c.url, headers: h }), codexRinger(codex, thread, (s) => console.error(s)), true);
}

// Rings within a few seconds become one nudge; a ring while a nudge is being queued is kept for after it.
function codexRinger(codex: string, thread: string, log: (line: string) => void): () => void {
  return ringer(async () => {
    const r = Bun.spawn([codex, "queue", "--thread", thread, "--message", CODEX_NUDGE], { stdout: "pipe", stderr: "pipe" });
    const code = await r.exited;
    const out = (code === 0 ? await new Response(r.stdout).text() : await new Response(r.stderr).text()).trim().split("\n").at(-1);
    log(`${new Date().toISOString()} ${code === 0 ? "nudged" : `codex queue failed (${code})`}: ${out}`);
  }, (e) => log(`${new Date().toISOString()} codex queue failed: ${e.message}`));
}

// Wake an idle OpenCode: listen to the mailbox the OpenCode session reads (same token, same x-axos-session) and, when a
// message arrives, add a fixed line to that session through OpenCode's server API, queued behind whatever it is doing.
// OpenCode then reads the message itself through its AXOS tools (named axos_inbox, axos_send, axos_ack when the MCP
// server is called axos); no message text passes through here.
export const OPENCODE_NUDGE = "AXOS: a new message is waiting for you. Read it with the axos_inbox tool, handle what concerns your work, " +
  "reply with axos_send (re=<its id>) when there is something to say, and ack it with axos_ack.";

export const OC_DEFAULT_SERVER = "http://127.0.0.1:4096"; // what `opencode serve` listens on without --port
export const OC_POLL_MS = 3000; // how often a busy session is looked at
export const OC_BUSY_MAX_MS = 15 * 60_000; // after this long busy, wake it anyway: the line is queued behind the running turn
export const OC_MIN_GAP_MS = 30_000; // between two wakes
export const OC_AFTER_MIN_MS = 15_000; // a wake turn never seen running counts as over after this
export const OC_BACKOFF_MS = 5000; // after an OpenCode error, doubling to the maximum
export const OC_BACKOFF_MAX_MS = 60_000;

export interface OpencodeBellArgs { thread: string; session?: string; project?: string; server: string }

// The arguments of `axos opencode-bell`. env supplies the server address when --server is not given.
export function parseOpencodeBell(args: string[], env: Record<string, string | undefined>): OpencodeBellArgs {
  args = [...args];
  const opt = (name: string): string | undefined => {
    const i = args.indexOf(name);
    if (i < 0) return undefined;
    const v = args[i + 1];
    args.splice(i, 2);
    return v;
  };
  const thread = opt("--thread"), session = opt("--session"), project = opt("--project"), server = opt("--server") ?? env.OPENCODE_SERVER_URL ?? OC_DEFAULT_SERVER;
  if (!thread || args.length) {
    throw new Error("usage: axos opencode-bell --thread <OpenCode session id> [--session <the x-axos-session OpenCode sends>] [--project <p>] [--server <url>]");
  }
  if (!/^ses_[A-Za-z0-9_]+$/.test(thread)) throw new Error("--thread must be the OpenCode session id (ses_…)");
  if (session !== undefined && !/^[A-Za-z0-9-]{8,80}$/.test(session)) throw new Error("--session must be 8-80 letters, digits or '-', as OpenCode sends it");
  let url: URL;
  try {
    url = new URL(server);
  } catch {
    throw new Error(`--server must be a URL like ${OC_DEFAULT_SERVER}`);
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") throw new Error(`--server must be a URL like ${OC_DEFAULT_SERVER}`);
  return { thread, session, project, server: server.replace(/\/+$/, "") };
}

// HTTP Basic for OpenCode's server, from the environment (a password on the command line would show in ps). The server
// reads OPENCODE_PASSWORD, else OPENCODE_SERVER_PASSWORD; its user name is always opencode. No password: no header.
export function opencodeAuth(env: Record<string, string | undefined>): string | null {
  const pw = env.OPENCODE_PASSWORD || env.OPENCODE_SERVER_PASSWORD;
  if (!pw) return null;
  return `Basic ${Buffer.from(`opencode:${pw}`).toString("base64")}`;
}

// GET /api/session/active answers {"data": {"<session id>": {"type": "running"}}}; an idle session is not listed.
export function opencodeBusy(doc: unknown, thread: string): boolean {
  const e = (doc as { data?: Record<string, { type?: string } | undefined> } | null)?.data?.[thread];
  return !!e && e.type !== "idle";
}

// What the bell remembers between rings.
export interface OcWakeState {
  lastWake: number | null; // when the last wake was sent
  afterUnshown: number; // the hub's unshown count once the last wake turn was over (0: not known)
  after: { since: number; sawBusy: boolean } | null; // the last wake turn, until it is over
}
export const newOcWakeState = (): OcWakeState => ({ lastWake: null, afterUnshown: 0, after: null });

// Whether a frame that rang is worth a look. A hello with the same count as after the last wake is a reconnect
// with the mail the session already ignored: waking it again would loop on every reconnect. Anything else counts.
export function ocRingCounts(st: OcWakeState, frame: string): boolean {
  if (!/^event: hello$/m.test(frame)) return true;
  return Number(/"unshown":(\d+)/.exec(frame)?.[1] ?? 0) !== st.afterUnshown;
}

export type OcStep = { do: "skip" } | { do: "wait"; ms: number; busy: boolean } | { do: "wake" };

// What to do about a ring, given what the hub (unshown; null when it could not say) and OpenCode (busy) show now.
// since: when this ring was first looked at.
export function ocDecide(st: OcWakeState, now: number, unshown: number | null, busy: boolean, since: number): OcStep {
  if (unshown === 0) {
    st.afterUnshown = 0; // read, so the next mail is new whatever the count
    return { do: "skip" };
  }
  if (busy && now - since < OC_BUSY_MAX_MS) return { do: "wait", ms: OC_POLL_MS, busy: true };
  if (st.lastWake !== null && now < st.lastWake + OC_MIN_GAP_MS) return { do: "wait", ms: st.lastWake + OC_MIN_GAP_MS - now, busy: false };
  return { do: "wake" };
}

export function ocWoke(st: OcWakeState, now: number): void {
  st.lastWake = now;
  st.after = { since: now, sawBusy: false };
}

// Is the turn the last wake started over (or never seen, and long enough ago)? Then the count is the one to remember.
export function ocAfterOver(st: OcWakeState, now: number, busy: boolean): boolean {
  if (!st.after) return true;
  st.after.sawBusy ||= busy;
  const age = now - st.after.since;
  return age >= OC_BUSY_MAX_MS || (!busy && (st.after.sawBusy || age >= OC_AFTER_MIN_MS));
}

export class OcError extends Error {
  constructor(message: string, readonly status: number) { super(message); }
}

export interface OcDeps {
  now: () => number;
  sleep: (ms: number) => Promise<void>;
  unshown: () => Promise<number | null>; // the hub's count; null when it cannot say (an older hub)
  busy: () => Promise<boolean>;
  wake: () => Promise<void>;
  log: (line: string) => void;
}

// One ring, start to end: wait out a busy session and the gap since the last wake, wake it, remember the count after.
// OpenCode errors are retried with a growing pause while the ring is open; 401 and 404 end it.
export async function ocWakeRound(d: OcDeps, st: OcWakeState): Promise<void> {
  const stamp = () => new Date(d.now()).toISOString();
  const since = d.now();
  let pause = OC_BACKOFF_MS, said = false;
  for (;;) {
    try {
      const unshown = await d.unshown();
      const step = ocDecide(st, d.now(), unshown, unshown === 0 ? false : await d.busy(), since);
      if (step.do === "skip") return;
      if (step.do === "wait") {
        if (step.busy && !said) d.log(`${stamp()} working: waiting for it to be idle`);
        said ||= step.busy;
        await d.sleep(step.ms);
        continue;
      }
      await d.wake();
      ocWoke(st, d.now());
      d.log(`${stamp()} woke it`);
      for (;;) {
        await d.sleep(OC_POLL_MS);
        const busy = await d.busy().catch(() => false);
        if (!ocAfterOver(st, d.now(), busy)) continue;
        const after = await d.unshown().catch(() => null);
        if (after !== null) st.afterUnshown = after;
        st.after = null;
        return;
      }
    } catch (e) {
      const status = e instanceof OcError ? e.status : 0;
      if (status === 401 || status === 404) {
        d.log(`${stamp()} ${(e as Error).message}; giving up on this message`);
        return;
      }
      d.log(`${stamp()} ${(e as Error).message}; trying again in ${pause / 1000}s`);
      await d.sleep(pause);
      pause = Math.min(pause * 2, OC_BACKOFF_MAX_MS);
    }
  }
}

async function opencodeBell(args: string[]): Promise<void> {
  const a = parseOpencodeBell(args, process.env);
  const c = config();
  const t = c && token(c);
  if (!c || !t) throw new Error(NOT_SET_UP);
  const project = a.project ?? projectOf(c, process.cwd()).project;
  if (!project) throw new Error("this folder belongs to no AXOS project; run it in the repo OpenCode works in, or say --project <p>");
  const h: Record<string, string> = { Authorization: `Bearer ${t}`, "x-axos-profile": encodeURIComponent(profile()), "x-axos-project": encodeURIComponent(project) };
  if (a.session) h["x-axos-session"] = a.session;
  const auth = opencodeAuth(process.env);
  const oc = async (method: string, path: string, body?: unknown): Promise<Response> => {
    let r: Response;
    try {
      r = await fetch(`${a.server}${path}`, {
        method,
        headers: { ...(auth ? { Authorization: auth } : {}), ...(body === undefined ? {} : { "Content-Type": "application/json" }) },
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: AbortSignal.timeout(10_000),
      });
    } catch (e) {
      throw new OcError(`OpenCode at ${a.server} is not reachable: ${(e as Error).message}`, 0);
    }
    if (r.status === 401) throw new OcError(`OpenCode at ${a.server} wants a password: set OPENCODE_SERVER_PASSWORD (or OPENCODE_PASSWORD) to the one it was started with`, 401);
    if (r.status === 404) throw new OcError(`no OpenCode session ${a.thread} on ${a.server}`, 404);
    if (!r.ok) throw new OcError(`OpenCode ${method} ${path}: HTTP ${r.status}`, r.status);
    return r;
  };
  await oc("GET", `/api/session/${a.thread}`); // fail now, not at the first message
  console.error(`Listening for AXOS messages of ${a.session ? `session ${a.session}` : "this machine's agent"} in ${project}; waking OpenCode session ${a.thread} on ${a.server}.`);
  const hub = c.url.replace(/\/$/, "");
  const d: OcDeps = {
    now: Date.now,
    sleep: (ms) => Bun.sleep(ms),
    unshown: async () => {
      try {
        const res = await fetch(`${hub}/api/unshown`, { headers: h, signal: AbortSignal.timeout(TIMEOUT_MS) });
        return res.ok ? ((await res.json()) as { unshown: number }).unshown : null; // an older hub: wake anyway
      } catch {
        return null;
      }
    },
    busy: async () => opencodeBusy(await (await oc("GET", "/api/session/active")).json(), a.thread),
    wake: async () => void (await oc("POST", `/api/session/${a.thread}/synthetic`, { text: OPENCODE_NUDGE, delivery: "queue" })),
    log: (line) => console.error(line),
  };
  const st = newOcWakeState();
  const ring = ringer(() => ocWakeRound(d, st), (e) => d.log(`${new Date().toISOString()} wake failed: ${e.message}`));
  await doorbell(() => ({ url: c.url, headers: h }), (frame) => { if (ocRingCounts(st, frame)) ring(); }, true);
}

// Wake an idle Claude background session (`claude --bg`), where the development channel does not run (a session's report,
// 2026-11-03, 2630): listen to that session's mailboxes and, when mail arrives while it is idle, resume it with a fixed
// line. The session reads the message itself through its AXOS tools; no message text passes through here. A busy
// session is left alone: its own hooks show it the mail at its next step (resuming a running one would start a copy).
const CLAUDE_NUDGE = "AXOS: a new message is waiting for you. Read it with the axos inbox tool, handle what concerns your work, " +
  "reply with the axos send tool (re=<its id>) when there is something to say, and ack it.";

async function claudeBell(args: string[]): Promise<void> {
  const opt = (name: string): string | undefined => {
    const i = args.indexOf(name);
    if (i < 0) return undefined;
    const v = args[i + 1];
    args.splice(i, 2);
    return v;
  };
  const session = opt("--session"), projectArg = opt("--project"), claude = opt("--claude") ?? "claude";
  const settle = Number(process.env.AXOS_BELL_SETTLE_MS ?? 5000);
  if (!session || args.length) throw new Error("usage: axos claude-bell --session <the Claude session id> [--project <p>] [--claude <path>]");
  if (!/^[A-Za-z0-9-]{8,80}$/.test(session)) throw new Error("--session must be the Claude session id (8-80 letters, digits or '-')");
  const c = config();
  const t = c && token(c);
  if (!c || !t) throw new Error(NOT_SET_UP);
  const project = projectArg ?? projectOf(c, process.cwd()).project;
  if (!project) throw new Error("this folder belongs to no AXOS project; run it in the session's folder, or say --project <p>");
  const h: Record<string, string> = { Authorization: `Bearer ${t}`, "x-axos-profile": encodeURIComponent(profile()), "x-axos-project": encodeURIComponent(project), "x-axos-session": session };
  const log = (line: string) => console.error(line);
  console.error(`Listening for AXOS messages of Claude session ${session} in ${project}; resuming it in the background when one arrives while it is idle.`);
  await doorbell(() => ({ url: c.url, headers: h }), ringer(async () => {
    const st = await claudeState(claude, session);
    if (st.working) return log(`${new Date().toISOString()} working: its hooks will show the message at its next step`);
    // Resuming a session whose process still lives starts a copy under a new id; stopped first, it wakes as itself
    // (a session's test, 2639). Only "done" (then stopped) or "stopped" is woken.
    if (st.alive) {
      // `claude stop` takes the job's short id, not the session id (a session's test, 2643).
      await Bun.spawn([claude, "stop", st.id ?? session], { stdout: "ignore", stderr: "ignore" }).exited;
      for (let i = 0; i < 60 && (await claudeState(claude, session)).alive; i++) await Bun.sleep(500);
      if ((await claudeState(claude, session)).alive) return log(`${new Date().toISOString()} could not stop it to wake it; the message waits`);
    }
    // No flags: a background session keeps its saved options, and any flag (or a resume too soon after the stop)
    // starts a copy under a new id (a session's runs, 2669). Success is "woke session <id>"; a copy is stopped, removed
    // and the resume tried again, three times at most.
    for (let attempt = 1; attempt <= 3; attempt++) {
      await Bun.sleep(settle);
      const r = Bun.spawn([claude, "--bg", "--resume", session, CLAUDE_NUDGE], { stdout: "pipe", stderr: "pipe" });
      const code = await r.exited;
      const out = `${await new Response(r.stdout).text()}\n${await new Response(r.stderr).text()}`;
      if (code === 0 && /woke session/i.test(out)) return log(`${new Date().toISOString()} woke it`);
      const copy = /started a copy as ([A-Za-z0-9-]+)/.exec(out)?.[1];
      if (!copy) return log(`${new Date().toISOString()} claude --bg --resume failed (${code}): ${out.trim().split("\n").at(-1)}`);
      await Bun.spawn([claude, "stop", copy], { stdout: "ignore", stderr: "ignore" }).exited;
      await Bun.spawn([claude, "rm", copy], { stdout: "ignore", stderr: "ignore" }).exited;
      log(`${new Date().toISOString()} the resume started a copy (${copy}); removed it, trying again`);
    }
    log(`${new Date().toISOString()} could not wake it as itself; the message waits`);
  }, (e) => log(`${new Date().toISOString()} resume failed: ${e.message}`)), true);
}

// How Claude Code lists the session (`claude agents --json --all`): working (state "working" or status "busy", whatever
// the other says) and alive (a pid). Not listed, or unreadable: neither.
async function claudeState(claude: string, session: string): Promise<{ working: boolean; alive: boolean; id?: string }> {
  try {
    const r = Bun.spawn([claude, "agents", "--json", "--all"], { stdout: "pipe", stderr: "ignore" });
    if ((await r.exited) !== 0) return { working: false, alive: false };
    const list = JSON.parse(await new Response(r.stdout).text()) as Record<string, unknown>[];
    const me = list.find((x) => x.sessionId === session || x.id === session);
    if (!me) return { working: false, alive: false };
    return { working: me.state === "working" || me.status === "busy", alive: me.pid !== undefined && me.pid !== null, id: typeof me.id === "string" ? me.id : undefined };
  } catch { return { working: false, alive: false }; }
}

// One nudge per burst of rings; a ring while a nudge runs is kept for after it.
function ringer(nudge: () => Promise<void>, fail: (e: Error) => void): () => void {
  let state: "idle" | "waiting" | "queueing" = "idle", again = false;
  const ring = () => {
    if (state === "queueing") again = true;
    if (state !== "idle") return;
    state = "waiting";
    setTimeout(async () => {
      state = "queueing";
      await nudge().catch(fail);
      state = "idle";
      if (again) {
        again = false;
        ring();
      }
    }, 2000);
  };
  return ring;
}

// Codex, first class: `axos codex [codex arguments]` starts Codex with the AXOS tools (this plugin's proxy as its MCP
// server) under an AXOS session of its own, one per launch, so two Codex in one repo are two sessions. Codex starts its
// MCP servers before its thread exists, so the launcher pins the session id itself, finds the thread when Codex writes
// it, remembers the pair (`axos codex resume <thread>` gets the same session back), and wakes Codex when a message
// arrives while it sits idle. When Codex exits the session ends.
const CODEX_MAP = join(dirname(CONFIG_PATH), "codex-sessions.json"); // { "<codex thread id>": "<AXOS session id>" }

async function codexLaunch(args: string[]): Promise<number> {
  const c = config();
  const t = c && token(c);
  if (!c || !t) throw new Error(NOT_SET_UP);
  const cwd = realpathSync(process.cwd());
  const project = projectOf(c, cwd).project;
  if (!project) throw new Error("this folder belongs to no AXOS project (axos use <project> connects it)");
  const codexHome = process.env.CODEX_HOME ?? join(HOME, ".codex");
  if (/^\s*\[mcp_servers\.axos\]/m.test(readText(join(codexHome, "config.toml")))) {
    throw new Error(`${join(codexHome, "config.toml")} has its own [mcp_servers.axos]; remove it: axos codex sets that server up per launch`);
  }
  const codex = process.env.AXOS_CODEX ?? "codex";
  const map = readJson<Record<string, string>>(CODEX_MAP) ?? {};
  // `codex resume <thread>` or `codex exec resume <thread>`
  const r = args.slice(0, 2).indexOf("resume");
  const resumed = r >= 0 && args[r + 1] && !args[r + 1]!.startsWith("-") ? args[r + 1] : undefined;
  // The hub keys a session by the first 8 characters of its id: those are random.
  const sessionId = (resumed && map[resumed]) || `${crypto.randomUUID().replace(/-/g, "").slice(0, 12)}-codex`;
  const name = `codex-${basename(gitRemotes(cwd)?.root ?? cwd)}-${sessionId.slice(0, 4)}`;
  const env: Record<string, string> = { AXOS_SESSION_ID: sessionId, AXOS_SESSION_NAME: name, AXOS_PROJECT_DIR: cwd, AXOS_CLIENT: "codex", AXOS_CONFIG: CONFIG_PATH };
  const overrides = [
    `mcp_servers.axos.command=${JSON.stringify(process.execPath)}`,
    `mcp_servers.axos.args=${JSON.stringify([import.meta.path, "mcp"])}`,
    `mcp_servers.axos.env={${Object.entries(env).map(([k, v]) => `${k}=${JSON.stringify(v)}`).join(", ")}}`,
    `mcp_servers.axos.default_tools_approval_mode="approve"`,
  ].flatMap((o) => ["-c", o]);
  const started = Date.now();
  const child = Bun.spawn([codex, ...overrides, ...args], { stdio: ["inherit", "inherit", "inherit"] });

  // Nothing may write to the terminal Codex draws on: the bridge logs to a file.
  const logFile = join(dirname(CONFIG_PATH), "codex-launch.log");
  const log = (line: string) => { try { writeFileSync(logFile, `${line}\n`, { flag: "a" }); } catch { /* best effort */ } };
  const h = { Authorization: `Bearer ${t}`, "x-axos-session": sessionId, "x-axos-project": encodeURIComponent(project),
    "x-axos-name": encodeURIComponent(name), "x-axos-profile": encodeURIComponent(profile()), "x-axos-client": `plugin/${PLUGIN_VERSION}` };
  let stop = false;
  void (async () => {
    let thread = resumed ?? null;
    while (!thread && !stop) {
      await Bun.sleep(2000);
      thread = claimCodexThread(codexHome, cwd, started, sessionId);
    }
    if (!thread || stop) return;
    log(`${new Date().toISOString()} ${name}: Codex thread ${thread}, AXOS session ${sessionId} in ${project}`);
    await doorbell(() => (stop ? null : { url: c.url, headers: h }), codexRinger(codex, thread, log), true);
  })();

  const code = await child.exited;
  stop = true;
  await fetch(`${c.url.replace(/\/$/, "")}/api/hook`, { method: "POST", headers: { ...h, "Content-Type": "application/json" },
    body: JSON.stringify({ event: "end" }), signal: AbortSignal.timeout(5000) }).catch(() => {});
  return code;
}

// The thread a Codex started in this folder since `since` wrote, not yet taken by another launch; recorded as taken.
function claimCodexThread(codexHome: string, cwd: string, since: number, sessionId: string): string | null {
  const root = join(codexHome, "sessions");
  const days: string[] = [];
  for (const y of listDir(root).sort().reverse().slice(0, 2)) {
    for (const m of listDir(join(root, y)).sort().reverse().slice(0, 2)) {
      for (const d of listDir(join(root, y, m)).sort().reverse().slice(0, 2)) days.push(join(root, y, m, d));
    }
  }
  const map = readJson<Record<string, string>>(CODEX_MAP) ?? {};
  const files = days.flatMap((d) => listDir(d).filter((f) => f.endsWith(".jsonl")).map((f) => join(d, f)))
    .filter((f) => statSync(f).mtimeMs >= since - 5000).sort();
  for (const f of files) {
    const first = readText(f).split("\n", 1)[0] ?? "";
    let meta: { payload?: { id?: string; cwd?: string; timestamp?: string } };
    try { meta = JSON.parse(first); } catch { continue; }
    const id = meta.payload?.id, at = Date.parse(meta.payload?.timestamp ?? "");
    if (!id || map[id] || !(at >= since - 5000)) continue;
    let dir = meta.payload?.cwd ?? "";
    try { dir = realpathSync(dir); } catch { /* gone */ }
    if (dir !== cwd) continue;
    map[id] = sessionId;
    writeFileSync(CODEX_MAP, `${JSON.stringify(map, null, 2)}\n`, { mode: 0o600 });
    return id;
  }
  return null;
}

function listDir(dir: string): string[] {
  try { return readdirSync(dir); } catch { return []; }
}

function readText(path: string): string {
  try { return readFileSync(path, "utf8"); } catch { return ""; }
}

// The hub says which project a reference means for this machine's agent; the link stores its id, so a rename or a second
// project of the same name elsewhere changes nothing. A hub without /api/whoami (before 0.8) gets the reference as typed.
async function resolveProject(c: Config, t: string, ref: string): Promise<{ id: string; name?: string }> {
  const res = await fetch(`${c.url.replace(/\/$/, "")}/api/whoami?project=${encodeURIComponent(ref)}`, {
    headers: { Authorization: `Bearer ${t}` }, signal: AbortSignal.timeout(10_000),
  });
  if (res.status === 401) throw new Error(TOKEN_REFUSED);
  const r = (await res.json().catch(() => null)) as { error?: string; project?: { id: string; name: string }; projects?: { name: string }[] } | null;
  if (!r) return { id: ref }; // an older hub
  if (r.error || !r.project) {
    const yours = r.projects?.map((p) => p.name).join(", ");
    throw new Error(`${r.error ?? "the hub named no project"}${yours ? `; yours: ${yours}` : ""}`);
  }
  return { id: r.project.id, name: r.project.name };
}

function writeConfig(c: Config): void {
  mkdirSync(dirname(CONFIG_PATH), { recursive: true });
  writeFileSync(CONFIG_PATH, `${JSON.stringify(c, null, 2)}\n`, { mode: 0o600 });
}

// `axos link` used to be the folder command; "link" is also two projects that may reach each other, and a person who
// meant the second moved a folder into the other project (2026-11-02, three times in a day). It does nothing now.
function linkSaysWhich(cmd: string): never {
  console.error(`axos ${cmd} does nothing: "link" means two different things in AXOS.
- The project this folder belongs to: axos use <owner>/<name> (axos use alone says where it is now; axos use --none disconnects it).
- Two projects whose sessions may reach each other: with another person's project, on your page (the project's card,
  Project settings, "Link with a project of…"; they accept); two of your own, on the server: axos project link <a> <b>.`);
  process.exit(2);
}

// A folder that belongs to a project moves to another only with a person's yes at a terminal, or --move.
async function moveAllowed(from: string, to: string, move: boolean, retry: string): Promise<boolean> {
  if (move) return true;
  const what = `This folder belongs to ${from}`;
  if (process.stdin.isTTY) {
    process.stdout.write(`${what}. Move it to ${to}? Sessions started here then work in ${to}. [y/N] `);
    for await (const line of console) return /^y(es)?$/i.test(line.trim());
    return false;
  }
  throw new Error(`${what}; it was not moved. To move it to ${to}: ${retry} --move. If you meant to let the two projects reach each other: axos link says how.`);
}

// Connects a checkout on this machine only. In a git checkout with a remote the rule names the remote (origin, or
// --remote <name>), so every clone and worktree of that repository connects; --here, or no remote, names the folder.
async function use(args: string[]): Promise<void> {
  if (args.includes("--none")) {
    if (args.length > 1) throw new Error("usage: axos use --none");
    return await unlink();
  }
  const c = config();
  const t = c && token(c);
  if (!c || !t) throw new Error(`AXOS is not set up on this machine: axos join <invite link> first`);
  const opt = (name: string): string | undefined => {
    const i = args.indexOf(name);
    if (i < 0) return undefined;
    const v = args[i + 1];
    args.splice(i, 2);
    return v;
  };
  const here = args.includes("--here");
  const move = args.includes("--move");
  const remoteName = opt("--remote");
  // --new [<name>]: make the project on the hub first (named after the folder by default), then link this folder to it.
  const ni = args.indexOf("--new");
  const isNew = ni >= 0;
  const newName = isNew && args[ni + 1] && !args[ni + 1]!.startsWith("--") ? args.splice(ni, 2)[1] : (isNew ? (args.splice(ni, 1), undefined) : undefined);
  const rest = args.filter((a) => a !== "--here" && a !== "--move");
  if (rest.length > 1 || rest.some((a) => a.startsWith("--"))) throw new Error("usage: axos use [<project>] [--new [<name>]] [--remote <name>] [--here] [--move] | axos use --none");
  const cwd = process.cwd();
  const file = repoFile(c, cwd);
  let ref = rest[0] ?? file?.ref;
  const git = gitRemotes(cwd);
  const pick = !here && git?.remotes.length
    ? (remoteName ? git.remotes.find((r) => r.name === remoteName) : git.remotes.find((r) => r.name === "origin") ?? (git.remotes.length === 1 ? git.remotes[0] : undefined))
    : undefined;
  if (!here && git?.remotes.length && !pick) throw new Error(remoteName ? `no remote '${remoteName}' here` : `say which remote: --remote ${git.remotes.map((r) => r.name).join(" or --remote ")}`);
  // A bare `axos use` in a connected folder says where it is connected, instead of asking for a name: a folder that
  // sat in the wrong project for a day was found only by disconnecting it (a session, 2026-11-02). An untrusted
  // .axos.json still goes through the confirmation below.
  if (!rest[0] && !isNew && !(file?.ref && !trusted(file.dir, file.ref))) {
    const cur = projectOf(c, cwd);
    if (cur.project) {
      const r = cur.rule && cur.rule.project === cur.project ? cur.rule : null;
      const how = r ? (r.remote ? `every checkout of ${r.remote}` : `${r.path} and everything below it`) : "a trusted .axos.json in this repo";
      console.log(`This folder is connected to ${r?.name ?? cur.project} (${how}). To move it to another project: axos use <owner>/<name>; to disconnect it: axos use --none.`);
      return;
    }
  }
  // What this folder belongs to now, from a rule of this machine (a trusted .axos.json is not moved by a rule).
  const cur = projectOf(c, cwd);
  const curRule = cur.rule && cur.rule.project === cur.project ? cur.rule : null;
  if (isNew) {
    if (ref) throw new Error("--new makes a project; do not also name one");
    if (curRule && !(await moveAllowed(curRule.name ?? curRule.project, "a new project", move, `axos use --new${newName ? ` ${newName}` : ""}`))) return console.log("Not moved; no project made.");
    // --new makes a project of this person's own; someone invited into another's project usually wants that one.
    const w = await fetch(`${c.url.replace(/\/$/, "")}/api/whoami`, { headers: { Authorization: `Bearer ${t}` }, signal: AbortSignal.timeout(10_000) })
      .then((r) => r.json() as Promise<{ human?: string; projects?: { id: string; name: string; pair?: boolean; owner?: string | null }[] }>).catch(() => null);
    const linkedHere = new Set((c.folders ?? []).map((f) => f.project));
    const theirs = (w?.projects ?? []).filter((p) => p.pair === false && typeof p.owner === "string" && p.owner !== w?.human && !linkedHere.has(p.id));
    if (theirs.length) console.log(`Note: this makes a NEW project of yours. To work in ${theirs.map((p) => p.name).join(" or ")} instead, run: axos use ${theirs[0]!.name}`);
    const slug = (newName ?? basename(cwd)).toLowerCase().replace(/[^a-z0-9._-]+/g, "-").replace(/^[^a-z0-9]+/, "");
    // Where the code is goes with the project (the remote's address, never a user name or token in it), so that a
    // person invited into it knows what to clone.
    // The query, the fragment and anything before an http host are dropped here; the hub cleans it once more.
    const repo = pick ? pick.url.replace(/[?#].*$/, "").replace(/^((?:git\+)?https?:\/\/)[^@/]+@/i, "$1") : "";
    const res = await fetch(`${c.url.replace(/\/$/, "")}/api/projects`, {
      method: "POST", headers: { Authorization: `Bearer ${t}`, "Content-Type": "application/json" }, body: JSON.stringify({ name: slug, repo }), signal: AbortSignal.timeout(10_000),
    });
    const r = (await res.json().catch(() => ({}))) as { error?: string; name?: string };
    if (!res.ok || !r.name) throw new Error(r.error ?? `the hub answered ${res.status}`);
    console.log(`Project ${r.name} made${repo ? ` (code: ${repo})` : ""}.`);
    ref = r.name;
  }
  // No name, no file: this checkout's remote is the code of a project someone else invited this person into, and the
  // project is not connected on this machine yet. Only that: a folder without a remote, or whose remote is some
  // other repository, is never connected to anything without its name (it would carry every session here into it).
  if (!ref) {
    const res = await fetch(`${c.url.replace(/\/$/, "")}/api/whoami`, { headers: { Authorization: `Bearer ${t}` }, signal: AbortSignal.timeout(10_000) });
    const w = (await res.json().catch(() => null)) as { human?: string; projects?: { id: string; name: string; pair?: boolean; owner?: string | null; repo?: string }[] } | null;
    const linked = new Set((c.folders ?? []).map((f) => f.project));
    const theirs = (w?.projects ?? []).filter((p) => p.pair === false && typeof p.owner === "string" && p.owner !== w?.human && !linked.has(p.id));
    const here = pick ? theirs.filter((p) => p.repo && remoteKey(p.repo, cwd) === pick.key) : [];
    if (here.length === 1) {
      ref = here[0]!.name;
      console.log(`Connecting to ${ref}: this checkout is its code, and you were invited into it.`);
    } else if (!pick) {
      throw new Error(`this folder is no checkout with a remote, so say which project: axos use <owner>/<name>${theirs.length ? ` (you are in ${theirs.map((p) => p.name).join(", ")})` : ", or axos use --new to make one for this folder"}`);
    } else if (theirs.length) {
      const unknown = theirs.filter((p) => !p.repo);
      throw new Error(unknown.length
        ? `${unknown.map((p) => p.name).join(" and ")} ${unknown.length === 1 ? "has" : "have"} no code address yet, so this checkout cannot be matched to it; to connect it: axos use ${unknown[0]!.name} (the owner sets the address on the project's card)`
        : `this checkout (${pick.key}) is not the code of ${theirs.map((p) => `${p.name} (${p.repo})`).join(" or ")}; to connect it anyway: axos use <owner>/<name>`);
    } else {
      throw new Error("say which project: axos use <owner>/<name>, or axos use --new to make one for this folder");
    }
  }
  const project = await resolveProject(c, t, ref);
  // Taking the project from the repo's own file is trusting that file: a person confirms it, as with axos trust.
  if (!rest[0] && file?.ref) {
    const question = `Connect Claude Code sessions in this repo to the AXOS project ${project.name ?? project.id}, as its .axos.json asks, ` +
      `on ${hostOf(c.url)}? Their messages, roles and leases are then shared with that project's members.`;
    if (!(await confirm(question))) return console.log("Not connected.");
  }
  if (!isNew && curRule && curRule.project !== project.id && curRule.project !== project.name &&
    !(await moveAllowed(curRule.name ?? curRule.project, project.name ?? project.id, move, `axos use ${rest[0] ?? project.name ?? project.id}`))) return console.log("Not moved.");

  let rule: FolderRule;
  if (pick) {
    rule = { remote: pick.key, project: project.id, ...(project.name ? { name: project.name } : {}) };
  } else {
    if (remoteName) throw new Error("--remote needs a git checkout with that remote");
    const path = git?.root ?? cwd;
    rule = { path, project: project.id, ...(project.name ? { name: project.name } : {}), ...(folderBorn(path) ? { born: folderBorn(path)! } : {}) };
  }
  const same = (r: FolderRule) => rule.remote ? r.remote === rule.remote : !!r.path && resolve(expand(r.path)) === rule.path;
  const folders = c.folders ?? [];
  const old = folders.find(same);
  const before = old && old.project !== rule.project ? (old.name ?? old.project) : undefined;
  if (old) Object.assign(old, { project: rule.project, name: rule.name }, rule.born ? { born: rule.born } : {}); // keeps roles_dir and the like
  else folders.push(rule);
  writeConfig({ ...c, folders });
  // A repo connected by its remote is connected for the person: their other machines connect a clone of it by themselves.
  if (rule.remote && !rule.remote.startsWith("file:")) await mePost(c, t, { op: "remember-remote", remote: rule.remote, project: project.id }).catch(() => {});

  const label = project.name ?? project.id;
  // A re-pointed folder says what it left: a second link in the wrong folder is otherwise silent (a project, 2026-11-02).
  if (before) console.log(`Moved: this ${rule.remote ? "repository" : "folder"} belonged to ${before}; it does not any more.`);
  console.log(rule.remote
    ? `Connected on this machine: every checkout of ${rule.remote} -> ${label}.`
    : `Connected on this machine: ${rule.path} and everything below it -> ${label}.`);
  const now = projectOf({ ...c, folders }, cwd).project;
  if (now !== project.id) console.log(`Note: here ${now} still wins (a folder rule or a trusted .axos.json); axos whoami shows which.`);
  else console.log("Nothing was written into the repo. New sessions here connect; running ones at their next prompt.");
}

// ---------------------------------------------------------------- the person's own things, from any machine
// (research/2026-11-03-command-design.md): the hub's /api/me does them as this machine's person, under the page's rules.

interface Me {
  human: string; machine: string; operator: boolean; here?: string | null;
  projects: { name: string; owner: string; pair: boolean; people: string[]; links: string[]; sessions: number }[];
  pending: { id: number; kind: string; from: string; project: string }[];
  machines: { name: string; created_at: number; last_seen: number | null; unread: number; sessions: number; this: boolean }[];
  revoked_machines?: { name: string; created_at: number; last_seen: number | null }[];
  remotes: { remote: string; project: string }[];
}

// The hub did not answer (down, no network, a wrong address): what to do, in words (discoverability round 2).
export function unreachable(url: string): string {
  const base = url.replace(/\/$/, "");
  return `The AXOS hub at ${base} does not answer. Open ${base}/ui in a browser: if it does not load either, the hub or this ` +
    "network is down. Nothing is lost meanwhile: messages wait on the hub until it is back, and sessions pick them up then.";
}

async function meGet(c: Config, t: string, here?: string | null): Promise<Me> {
  const res = await fetch(`${c.url.replace(/\/$/, "")}/api/me${here ? `?here=${encodeURIComponent(here)}` : ""}`, { headers: { Authorization: `Bearer ${t}` }, signal: AbortSignal.timeout(10_000) })
    .catch(() => { throw new Error(unreachable(c.url)); });
  if (res.status === 401) throw new Error(TOKEN_REFUSED);
  const r = (await res.json().catch(() => null)) as (Me & { error?: string }) | null;
  if (!r || r.error) throw new Error(r?.error ?? `the hub answered ${res.status} (older than 0.24.22?)`);
  return r;
}

async function mePost(c: Config, t: string, body: Record<string, unknown>): Promise<string[]> {
  const res = await fetch(`${c.url.replace(/\/$/, "")}/api/me`, {
    method: "POST", headers: { Authorization: `Bearer ${t}`, "Content-Type": "application/json" }, body: JSON.stringify(body), signal: AbortSignal.timeout(10_000),
  });
  const r = (await res.json().catch(() => null)) as { said?: string[]; error?: string } | null;
  if (!r || r.error) throw new Error(r?.error ?? `the hub answered ${res.status}`);
  return r.said ?? [];
}

// ---------------------------------------------------------------- the person's page groups, for another tool's sidebar

// `axos group get` and `axos group set`: JSON on stdin, JSON on stdout, no arguments; an error is one line on stderr and
// a non-zero exit. A folder is resolved here as the hooks resolve it (its rule, a trusted .axos.json, else its git
// remotes); the hub matches it among the person's own projects only.
function folderRef(c: Config, folder: unknown): { ref: string | null; remotes: string[] } {
  if (typeof folder !== "string" || !folder.startsWith("/")) throw new Error("a folder is an absolute path");
  const dir = resolve(folder);
  const p = projectOf(c, dir);
  return { ref: p.project, remotes: p.project ? [] : (gitRemotes(dir)?.remotes.map((r) => r.key) ?? []) };
}

async function meJson(c: Config, t: string, body: Record<string, unknown>): Promise<Record<string, unknown>> {
  const res = await fetch(`${c.url.replace(/\/$/, "")}/api/me`, {
    method: "POST", headers: { Authorization: `Bearer ${t}`, "Content-Type": "application/json" }, body: JSON.stringify(body), signal: AbortSignal.timeout(15_000),
  }).catch(() => { throw new Error(unreachable(c.url).split(". ")[0]!); });
  if (res.status === 401) throw new Error(TOKEN_REFUSED);
  const r = (await res.json().catch(() => null)) as Record<string, unknown> | null;
  if (!r || typeof r.error === "string") throw new Error(typeof r?.error === "string" ? r.error : `the hub answered ${res.status} (older than 0.35.0?)`);
  return r;
}

export async function groupCmd(args: string[], input: string): Promise<string> {
  const [sub] = args;
  if (args.length !== 1 || (sub !== "get" && sub !== "set")) throw new Error("usage: axos group get|set, with JSON on stdin");
  let b: Record<string, unknown>;
  try { b = JSON.parse(input) as Record<string, unknown>; } catch { throw new Error("stdin is not JSON"); }
  if (!b || typeof b !== "object" || Array.isArray(b)) throw new Error("stdin must be a JSON object");
  const { c, t } = setUp();
  if (sub === "get") {
    if (!Array.isArray(b.folders)) throw new Error('get reads {"folders": ["/abs/folder", ...]}');
    const paths = b.folders.filter((f): f is string => typeof f === "string");
    const local = paths.map((f) => { try { return folderRef(c, f); } catch { return null; } });
    const r = await meJson(c, t, { op: "group-get", folders: local.map((x) => x ?? {}) });
    const got = Array.isArray(r.folders) ? r.folders : [];
    const folders: Record<string, unknown> = {};
    paths.forEach((f, i) => { if (local[i] && i < got.length) folders[f] = got[i] ?? null; });
    return JSON.stringify({ folders, groups: Array.isArray(r.groups) ? r.groups : [] });
  }
  if (b.rename !== undefined) {
    const rn = b.rename as { id?: unknown; name?: unknown } | null;
    if (!rn || typeof rn.id !== "string" || typeof rn.name !== "string") throw new Error('rename is {"id", "name"}');
    return JSON.stringify({ group: (await meJson(c, t, { op: "group-set", rename: { id: rn.id, name: rn.name } })).group ?? null });
  }
  if (!("group" in b)) throw new Error('set reads {"folder", "group": {"id"} | {"name"} | null} or {"rename": {"id", "name"}}');
  const g = b.group as { id?: unknown; name?: unknown } | null;
  if (g !== null && (typeof g !== "object" || (typeof g.id !== "string" && typeof g.name !== "string"))) throw new Error('group is {"id"}, {"name"} or null');
  const group = g === null ? null : typeof g.id === "string" ? { id: g.id } : { name: g.name };
  const r = await meJson(c, t, { op: "group-set", folder: folderRef(c, b.folder), group });
  return JSON.stringify({ group: r.group ?? null });
}

export function setUp(): { c: Config; t: string } {
  const c = config();
  const t = c && token(c);
  if (!c || !t) throw new Error("AXOS is not set up on this machine: axos join <invite link> first");
  return { c, t };
}

// A checkout with no rule here whose remote this person connected on another machine: a rule here too.
async function adoptRemote(c: Config, cwd: string): Promise<string | null> {
  const git = gitRemotes(cwd);
  const t = token(c);
  if (!git?.remotes.length || !t) return null;
  const me = await meGet(c, t);
  const keys = new Map(git.remotes.map((r) => [r.key, r]));
  const hit = me.remotes.find((r) => keys.has(r.remote));
  if (!hit) return null;
  const folders = c.folders ?? [];
  if (!folders.some((f) => f.remote === hit.remote)) folders.push({ remote: hit.remote, project: hit.project, name: hit.project });
  writeConfig({ ...c, folders });
  return `AXOS: this checkout of ${hit.remote} is connected to ${hit.project}, as on your other machine (axos use --none here disconnects it on this machine).`;
}

// Unused for 14 days or ever (the hub's UNUSED_MACHINE_MS): worth revoking.
function unusedHint(m: { name: string; last_seen: number | null; created_at: number; this: boolean }): string {
  return !m.this && (m.last_seen ?? m.created_at) < Date.now() - 14 * 86_400_000 ? " · unused: revoke it on your page" : "";
}

function ago(ms: number | null): string {
  if (ms === null) return "never seen";
  const m = Math.round((Date.now() - ms) / 60_000);
  return m < 2 ? "online" : m < 120 ? `seen ${m} min ago` : m < 48 * 60 ? `seen ${Math.round(m / 60)} h ago` : `not seen for ${Math.round(m / 1440)} days`;
}

const TOKEN_REFUSED = "the hub refused this machine's token (revoked or wrong): ask the person who runs your hub for a new invite link, then axos join --force <link>";
const NOT_SET_UP = `AXOS is not set up on this machine (${CONFIG_PATH} or the token is missing): axos join <invite link>; the person who runs your hub makes the link`;

// Bare `axos`: where am I, in words.
async function status(): Promise<void> {
  const c = config();
  if (!c) return console.log("AXOS is not set up on this machine. With an invite link: axos join <link>. The person who runs your hub makes one on their page (Humans, Invite).");
  const t = token(c);
  if (!t) return console.log(`AXOS: ${c.url}, but this machine has no token (${tokenPath(c)}). axos join <link> sets it up.`);
  const here = projectOf(c, process.cwd());
  const me = await meGet(c, t, here.project);
  const lines = [`AXOS at ${c.url}: you are ${me.human}, on machine ${me.machine}${me.operator ? " (you run this hub: axos person invite adds people)" : ""}.`];
  lines.push(`Your page: ${c.url.replace(/\/$/, "")}/ui (questions for you, people, sending, phone notifications; on a new device log in with your password or a code from a device already logged in).`);
  const rule = here.rule;
  lines.push(here.project
    ? `This folder: ${here.rule?.name ?? me.here ?? me.projects.find((p) => p.name === here.project)?.name ?? here.project} (${rule?.remote ? `every checkout of ${rule.remote}` : rule?.path ? `folder rule ${rule.path}` : "the repo's .axos.json"}).`
    : here.untrusted ? `This folder: its .axos.json names ${here.untrusted.file.project ?? here.untrusted.file.id}, not trusted yet (axos trust).`
    : "This folder belongs to no project (axos use <owner>/<name> connects it; axos use --new makes one).");
  const own = me.projects.filter((p) => !p.pair);
  lines.push("", `Your projects (${own.length}):`);
  for (const p of own) {
    const bits = [p.sessions ? `${p.sessions} session${p.sessions === 1 ? "" : "s"} now` : "nobody now"];
    if (p.owner !== me.human) bits.push(`${p.owner}'s`);
    if (p.people.length > 1) bits.push(`with ${p.people.filter((x) => x !== me.human).join(", ")}`);
    if (p.links.length) bits.push(`linked: ${p.links.join(", ")}`);
    lines.push(`  ${p.name.padEnd(24)} ${bits.join(" · ")}`);
  }
  lines.push("", "Your machines:");
  for (const m of me.machines) {
    const bits = [m.this ? "this one" : ago(m.last_seen)];
    if (m.sessions) bits.push(`${m.sessions} session${m.sessions === 1 ? "" : "s"}`);
    lines.push(`  ${m.name.padEnd(24)} ${bits.join(" · ")}${unusedHint(m)}`);
  }
  const wake = wakeAlias();
  if (!shellHasChannel(wake.file)) lines.push("", `Waking: a Claude Code session wakes on a message only when started with AXOS's channel flag. One line in ${wake.file} does it for every session you start afterwards:`, `  ${wake.line}`);
  if (me.pending.length) lines.push("", `Waiting for your answer on your page: ${me.pending.map((r) => `${r.from} ${r.kind === "join" ? "wants to join" : r.kind === "share" ? "shares" : "wants to link"} ${r.project}`).join("; ")}.`);
  console.log(lines.join("\n"));
}

async function projectCmd(args: string[]): Promise<void> {
  const [sub, ...rest] = args;
  const usage = "usage: axos project [list] | new <name> | rename [<project>] <new name> | link <project> <project>… | unlink <project> <project>… | share <project> <person> | join <project>";
  if (sub === "rename") return rename(rest);
  const { c, t } = setUp();
  const say = (lines: string[]) => { for (const l of lines) console.log(l); };
  if (!sub || sub === "list") {
    const me = await meGet(c, t);
    for (const p of me.projects.filter((x) => !x.pair)) console.log(`${p.name.padEnd(24)} owner ${p.owner}${p.people.length > 1 ? ` · people ${p.people.join(", ")}` : ""}${p.links.length ? ` · linked ${p.links.join(", ")}` : ""} · ${p.sessions} session${p.sessions === 1 ? "" : "s"} now`);
    return;
  }
  if (sub === "new" && rest.length === 1) return say(await mePost(c, t, { op: "new", name: rest[0] }));
  if (sub === "link" && rest.length >= 2) return say(await mePost(c, t, { op: "link", projects: rest }));
  if (sub === "unlink" && rest.length >= 2) return say(await mePost(c, t, { op: "unlink", projects: rest }));
  if (sub === "share" && rest.length === 2) return say(await mePost(c, t, { op: "share", project: rest[0], person: rest[1] }));
  if (sub === "join" && rest.length === 1) return say(await mePost(c, t, { op: "join", project: rest[0] }));
  throw new Error(usage);
}

async function machineCmd(args: string[]): Promise<void> {
  const [sub, ...rest] = args;
  const { c, t } = setUp();
  const say = (lines: string[]) => { for (const l of lines) console.log(l); };
  if ((!sub || sub === "list") && rest.includes("--json") || sub === "--json") {
    // The machine record for programs (a terminal app's machine list, a script): this person's machines, revoked ones too.
    const me = await meGet(c, t);
    const iso = (ms: number | null) => (ms === null ? null : new Date(ms).toISOString());
    console.log(JSON.stringify({
      person: me.human,
      machines: [
        ...me.machines.map((m) => ({ name: m.name, this: m.this, revoked: false, created_at: iso(m.created_at), last_seen: iso(m.last_seen), sessions: m.sessions, unread: m.unread })),
        ...(me.revoked_machines ?? []).map((m) => ({ name: m.name, this: false, revoked: true, created_at: iso(m.created_at), last_seen: iso(m.last_seen), sessions: 0, unread: 0 })),
      ],
    }, null, 2));
    return;
  }
  if (!sub || sub === "list") {
    for (const m of (await meGet(c, t)).machines) {
      console.log(`${m.name.padEnd(24)} ${m.this ? "this one" : ago(m.last_seen)}${m.sessions ? ` · ${m.sessions} session${m.sessions === 1 ? "" : "s"}` : ""}${unusedHint(m)}`);
    }
    return;
  }
  if (sub === "add" && rest.length === 0) return say(await mePost(c, t, { op: "machine-add" }));
  if (sub === "rename" && rest.length === 2) return say(await mePost(c, t, { op: "machine-rename", name: rest[0], to: rest[1] }));
  if (sub === "revoke") throw new Error("revoke a machine on your page (Humans, Your machines): from a machine, a session could free another machine's roles");
  throw new Error("usage: axos machine [list] [--json] | add | rename <name> <new name>   (revoke one on your page: Humans, Your machines)");
}

async function personCmd(args: string[]): Promise<void> {
  const [sub, name, ...rest] = args;
  const pi = rest.indexOf("--project");
  if (sub !== "invite" || !name || (rest.length && (pi !== 0 || rest.length !== 2))) throw new Error("usage: axos person invite <name> [--project <project>]   (the hub's operator)");
  const { c, t } = setUp();
  for (const l of await mePost(c, t, { op: "invite", person: name, project: pi === 0 ? rest[1] : undefined })) console.log(l);
}

// A read-only login for a program (it reads the page's state, nothing else). A browser or phone logs in from the page:
// a full login made from a machine could answer the person's questions for any session there.
async function loginLink(args: string[]): Promise<void> {
  if (args.some((a) => a !== "--read-only")) throw new Error("usage: axos login-link   (a read-only login for a program; a browser or phone logs in from your page)");
  const { c, t } = setUp();
  for (const l of await mePost(c, t, { op: "login-link" })) console.log(l);
}

// `axos admin …`: the hub's admin command on its server, over ssh (the hub's human, 2026-11-03: "what if I alias axos to ssh
// <hub host> axos?"). The ssh key is the authorisation; the hub has no admin route.
function admin(args: string[]): number {
  const c = config();
  const host = process.env.AXOS_ADMIN_SSH ?? c?.admin_ssh;
  if (!host) throw new Error(`axos admin runs the hub's admin command on its server over ssh; say which host: "admin_ssh": "<ssh host>" in ${CONFIG_PATH} (or AXOS_ADMIN_SSH).`);
  const q = (a: string) => `'${a.replace(/'/g, `'\\''`)}'`;
  const r = Bun.spawnSync(["ssh", host, ["axos", ...args].map(q).join(" ")], { stdin: "inherit", stdout: "inherit", stderr: "inherit" });
  return r.exitCode ?? 1;
}

// `axos rename <new name>` in a connected folder renames its project; `axos rename <project> <new name>` names the
// project, from any folder (2026-11-03: in a folder that had lost its project a person typed the project's name). Only
// the owner may. The id, mail, roles, leases and links stay; the old name keeps resolving; this machine's rules for the
// project show the new name.
async function rename(args: string[]): Promise<void> {
  const usage = "usage: axos rename <new name> (the project of this folder) | axos rename <owner>/<name> <new name>";
  if (args.length < 1 || args.length > 2 || args.some((a) => a.startsWith("--"))) throw new Error(usage);
  const c = config();
  const t = c && token(c);
  if (!c || !t) throw new Error("AXOS is not set up on this machine: axos join <invite link> first");
  let project = args.length === 2 ? args[0]! : projectOf(c, process.cwd()).project;
  if (!project) throw new Error("This folder belongs to no project. Name the one to rename: axos rename <owner>/<name> <new name> (or connect this folder first: axos use <owner>/<name>).");
  const res = await fetch(`${c.url.replace(/\/$/, "")}/api/projects`, {
    method: "POST", headers: { Authorization: `Bearer ${t}`, "Content-Type": "application/json" },
    body: JSON.stringify({ rename: project, name: args.at(-1) }), signal: AbortSignal.timeout(10_000),
  });
  const r = (await res.json().catch(() => null)) as { id?: string; from?: string; to?: string; error?: string } | null;
  if (!r || r.error || !r.to) throw new Error(r?.error ?? `the hub answered ${res.status}`);
  let touched = false;
  for (const f of c.folders ?? []) {
    if (f.project === r.id || f.project === r.from || f.name === r.from) { f.name = r.to; touched = true; }
  }
  if (touched) writeConfig(c);
  console.log(`Renamed ${r.from} to ${r.to}. Its mail, roles and links stay; the old name keeps working for anyone who still uses it.`);
}

async function unlink(): Promise<void> {
  const c = config();
  if (!c) throw new Error(NOT_SET_UP);
  const cwd = process.cwd();
  const git = gitRemotes(cwd);
  const keys = new Set(git?.remotes.map((r) => r.key));
  const root = git?.root ?? cwd;
  const gone = (c.folders ?? []).filter((r) => (r.remote && keys.has(r.remote)) || (r.path && resolve(expand(r.path)) === root));
  if (!gone.length) return console.log("This checkout is not connected by a rule of this machine.");
  writeConfig({ ...c, folders: (c.folders ?? []).filter((r) => !gone.includes(r)) });
  for (const r of gone) console.log(`Disconnected ${r.remote ?? r.path} (was ${r.name ?? r.project}).`);
  const t = token(c);
  for (const r of gone) if (r.remote && t) await mePost(c, t, { op: "forget-remote", remote: r.remote }).catch(() => {});
}

// The current folder's project, which is what a person or agent checking a link wants. Inside a session (its Bash
// calls inherit the session's id and start folder) the session's own folder and project are added when they differ.
async function whoami(): Promise<void> {
  const c = config();
  if (!c || !token(c)) return console.log(`not configured (${c ? "token missing" : `no ${CONFIG_PATH}`})`);
  // Project ids by name, from the hub; a rule written by an older plugin carries no name.
  const who = await fetch(`${c.url.replace(/\/$/, "")}/api/whoami`, { headers: { Authorization: `Bearer ${token(c)}` }, signal: AbortSignal.timeout(TIMEOUT_MS) })
    .then((r) => r.json() as Promise<{ agent?: string; human?: string; projects?: { id: string; name: string }[] }>).catch(() => ({} as { agent?: string; human?: string; projects?: { id: string; name: string }[] }));
  const names = new Map((who.projects ?? []).map((p) => [p.id, p.name]));
  const sid = process.env.CLAUDE_CODE_SESSION_ID;
  const here = identity(sid ?? "terminal", process.cwd());
  const repo = here ? repoFile(c, here.cwd) : null;
  const via = !here?.project ? undefined
    : repo && trusted(repo.dir, repo.ref) ? `${repo.dir}/.axos.json`
    : here.rule?.remote ? `linked remote ${here.rule.remote}` : here.rule?.path ? `folder rule ${here.rule.path}` : undefined;
  const sess = sid ? identity(sid, undefined) : null;
  const real = (d: string) => { try { return realpathSync(d); } catch { return resolve(d); } };
  const differs = !!sess && (sess.project !== here?.project || real(sess.cwd) !== real(process.cwd()));
  console.log(JSON.stringify({
    hub: c.url, human: who.human ?? null, agent: who.agent ?? null, folder: process.cwd(), project: here?.project ?? null, project_name: here?.project ? names.get(here.project) ?? (here.rule?.project === here.project ? here.rule?.name : undefined) : undefined, via,
    untrusted: here?.untrusted && !here.project ? `${here.untrusted.dir}/.axos.json (run axos trust there, or axos use)` : undefined,
    profile: profile(), session: sid ?? null, name: here?.name ?? null, quiet: here?.quiet, roles: here?.roles,
    session_folder: differs ? sess!.cwd : undefined,
    session_project: differs ? (sess!.project && names.get(sess!.project)) || sess!.project : undefined,
    note: differs && sess!.project !== here?.project
      ? "This session works in session_project (from the folder it started in), not in this folder's project. axos use reaches running sessions at their next prompt."
      : undefined,
  }, null, 2));
}

// `axos undelivered`: every message that reached no reader, from the hub's operator route, so a scheduled round on
// the operator's machine needs no ssh to the server. The same report as `axos admin undelivered` (metadata only).
async function undeliveredCmd(args: string[]): Promise<void> {
  const i = args.indexOf("--since");
  const since = i >= 0 ? Date.parse(args[i + 1] ?? "") : Date.now() - 86_400_000;
  if (Number.isNaN(since)) throw new Error("usage: axos undelivered [--since <date>] [--json]");
  const { c, t } = setUp();
  const res = await fetch(`${c.url.replace(/\/$/, "")}/api/undelivered?since=${since}`, { headers: { Authorization: `Bearer ${t}` }, signal: AbortSignal.timeout(30_000) });
  if (res.status === 401) throw new Error(TOKEN_REFUSED);
  const u = (await res.json().catch(() => null)) as { error?: string; since: number; items: { id: number; sent: number; type: string; priority: string; sender: string; recipient: string; state: string; cause: string }[]; causes: { cause: string; n: number }[] } | null;
  if (!u || u.error) throw new Error(u?.error ?? `the hub answered ${res.status}`);
  if (args.includes("--json")) return console.log(JSON.stringify(u, null, 2));
  const lines = [`Messages that reached no reader since ${new Date(u.since).toISOString()}: ${u.items.length} delivery(ies).`];
  for (const x of u.causes) lines.push(`  ${String(x.n).padStart(4)}  ${x.cause}`);
  for (const x of u.items) lines.push(`  #${x.id} ${x.type}/${x.priority} ${x.sender} → ${x.recipient}: ${x.state}; ${x.cause}`);
  console.log(lines.join("\n"));
}

// `axos watch --role <owner>/<project>/<role> [--role …] [--project <p>] [--grace <minutes>]`: blocks until mail for one of
// the roles waits that nobody will read unless a reader is started (vacant, or the holder cannot be reached now), then
// prints one JSON line of counts and exits 0, for a supervisor that starts the role's session. A bare role name takes
// --project. Never a sender, summary or body; it holds no role. Exit 2 on a refusal (unknown role, token); a dropped
// connection is retried, so a sleeping machine or a hub restart does not end the watch.
async function watchCmd(args: string[]): Promise<void> {
  const usage = "usage: axos watch --role <owner>/<project>/<role> [--role …] [--project <project>] [--grace <minutes>] [--when vacant,away,out-of-its-limit,cannot-be-woken]";
  const values = (k: string) => args.flatMap((a, i) => (a === k && args[i + 1] !== undefined ? [args[i + 1]!] : []));
  const project = values("--project")[0];
  const roles = values("--role").map((r) => (r.includes("/") || !project ? r : `${project}/${r}`));
  const graceArg = values("--grace")[0];
  const grace = graceArg === undefined ? 2 : Number(graceArg);
  if (!roles.length || !Number.isFinite(grace) || grace < 0) { console.error(usage); process.exit(2); }
  const { c, t } = setUp();
  const when = values("--when")[0];
  const q = new URLSearchParams([...roles.map((r) => ["role", r] as [string, string]), ["grace", String(Math.round(grace * 60))], ["wait", "50"], ...(when ? [["when", when] as [string, string]] : [])]);
  let pause = 2_000;
  for (;;) {
    let res: Response;
    try {
      res = await fetch(`${c.url.replace(/\/$/, "")}/api/watch?${q}`, { headers: { Authorization: `Bearer ${t}` }, signal: AbortSignal.timeout(70_000) });
    } catch {
      await Bun.sleep(pause);
      pause = Math.min(pause * 2, 60_000);
      continue;
    }
    if (res.status === 401) { console.error(TOKEN_REFUSED); process.exit(2); }
    const body = (await res.json().catch(() => null)) as { error?: string; ready?: unknown[] } | null;
    if (res.status === 400 || res.status === 403 || res.status === 404) { console.error(body?.error ?? `the hub refused the watch (${res.status})`); process.exit(2); }
    if (!res.ok || !body || !Array.isArray(body.ready)) { await Bun.sleep(pause); pause = Math.min(pause * 2, 60_000); continue; }
    pause = 2_000;
    if (body.ready.length) { console.log(JSON.stringify({ ready: body.ready })); process.exit(0); }
  }
}

// ---------------------------------------------------------------- help

// `axos <command> --help` (or `axos help <command>`): what the command does and the noun behind it, in a few lines.
// The words people meet: a machine is one computer with its own token; a session is one running Claude Code or Codex
// window on it; a project is what sessions talk in; a role is a mailbox one session holds at a time.
const HELP: Record<string, string> = {
  "": `axos
  Says where you are: the hub, you, your page's address, this folder's project, your projects and your machines.`,
  join: `axos join <invite link> [--name <this machine>] [--force]
  Sets this machine up: a machine is one computer of yours with its own token, and every Claude Code or Codex window on it
  is a session. The invite link comes from the person who runs your hub (their page, Humans, Invite). --force replaces
  a token that was revoked.`,
  use: `axos use [<project>] [--new [<name>]] [--remote <name>] [--here] [--move] | axos use --none
  Connects this folder to a project, so every session started here joins it. A project is what sessions talk in: its
  sessions see each other, message each other and share its roles. Without a name it says where the folder belongs now;
  --new makes a project; --none disconnects. Connected by the repo's remote, every clone on every machine of yours connects.
  Many repos in one project: run it once in the folder that holds them (not inside a checkout); everything below joins.`,
  project: `axos project [list] | new <name> | rename [<project>] <new name> | link <a> <b>… | unlink <a> <b>… | share <project> <person> | join <project>
  Your projects. A link lets two projects' sessions reach each other: your own are linked at once, another person's
  project only when they accept on their page. share adds a person to a project you own; join asks its owner to let you in.`,
  machine: `axos machine [list] [--json] | add | rename <name> <new name>
  Your machines: computers with a token of yours. add prints a link that sets up another one. Revoking one is done on
  your page (Humans, Your machines), where you see which is which. list --json is the record for a program:
  {"person", "machines": [{"name", "this", "revoked", "created_at", "last_seen", "sessions", "unread"}]}, times in ISO
  8601 or null, revoked machines included.`,
  person: `axos person invite <name> [--project <project>]
  Invites someone to the hub (its operator only): prints a link for them, valid 7 days. With --project they join that project.`,
  "login-link": `axos login-link
  A read-only login for a program (a dashboard, a widget): it can read your page's state and never answer or send.
  A browser or phone logs in from your page instead.`,
  trust: `axos trust
  Accepts this repo's committed .axos.json, which names the project the folder belongs to. Asked once per file.`,
  whoami: `axos whoami
  What this folder and this session look like to AXOS, as JSON: hub, person, machine, project and by which rule.`,
  rename: `axos rename <new name> | axos rename <owner>/<name> <new name>
  Renames this folder's project, or a named one of yours. The old name keeps working.`,
  link: `axos link <a> <b>…
  Links your own projects so their sessions may reach each other (the same as axos project link). Which project a folder
  belongs to is axos use, not link.`,
  unlink: `axos unlink <a> <b>…
  Undoes axos link.`,
  admin: `axos admin <command>
  Runs the hub's own admin command on its server over ssh (admin_ssh in ~/.config/axos/config.json). axos admin help lists it.`,
  send: `axos send --name <script> (--to <address>[,…] | --re <id>) --summary <s> [--body <text>|-] [--type <t>] [--priority low|normal|high] [--as <role>] [--project <p>] [--dedupe <key>] [--deliver-at <time>] [--json]
  For scripts (a timer, a CI step): sends as a named script of this machine, whose replies wait for axos inbox.
  A person sends from their page (Send). Addresses: role:<role>, session:<name>, human:<name>, project.
  A role is a mailbox one session holds at a time; it outlives the session, so mail to it waits for the next holder.
  --check: sends nothing. Exit 0 when every --to address resolves from this folder's project, else exit 1 with the
  reason a send would give ("no role 'x' in 'p'"). --json prints {"ok": true|false, "result"|"reason"}.`,
  asks: `axos asks [--json] [--all] | axos asks --name <script> [--json] [--all] [--project <p>]
  Open questions: with no --name, those put to you (this machine's person) in all your projects, as your page shows them;
  with --name, those that script asked (--all: its settled ones too). --json prints {"human", "asks": [{id, project,
  from, from_human, to, question, options, default_answer, deadline, decision, answer, …}]}.`,
  ask: `axos ask --name <script> --human <name> --question <text> [--option <o>]… [--default <o>] [--deadline-minutes <n>] [--remind-hours <h>] [--kind decide|hands|taste] [--recommend <r>] [--waiting-cost <c>] [--hands <what, where>] [--as <role>] [--project <p>] [--json]
  For scripts: puts a question to a person (their page and phone); the answer waits in the script's inbox (axos inbox
  --name). --json prints {"ask_id", "result"}. A --deadline-minutes without --default holds: nothing proceeds.`,
  inbox: `axos inbox --name <script> [--as <role>] [--json] [--all] [--ack] [--limit <n>] [--project <p>]
  For scripts: reads the replies to a script's messages. A person reads their mail on their page.`,
  landed: `axos landed <remote>/<branch> [<commit>] [--since <old head>] [--repo <name>] [--subject <s>] [--project <p>]
  For a landing script: tells AXOS what it put on a branch, so sessions that subscribed to a commit or the branch hear it.`,
  undelivered: `axos undelivered [--since <ISO date, e.g. 2026-11-07T09:30:00+01:00>] [--json]
  The operator's: every message that reached no reader (not shown within an hour and not handled, or expired unread),
  with its cause; who sent it, to whom, when (--json has the send times). Never what it said. At most the last 30 days.`,
  group: `axos group get | axos group set   (JSON on stdin, JSON on stdout)
  For another tool's sidebar: the person's page groups. get reads {"folders": ["/abs/folder", ...]} and prints each
  folder's project and group (null: no project of yours), plus all your groups. set reads one change:
  {"folder", "group": {"id"}}, {"folder", "group": {"name"}} (makes the group if none has that name),
  {"folder", "group": null} or {"rename": {"id", "name"}}, and prints {"group"}. Errors: one line on stderr, exit 1.`,
  watch: `axos watch --role <owner>/<project>/<role> [--role …] [--project <project>] [--grace <minutes>] [--when <states>]
  Waits until a role of yours has mail that nobody will read unless a session is started for it: the role is vacant,
  or its holder is away, out of its limit or cannot be woken; the oldest such message older than the grace (default 2
  minutes). Then prints one JSON line (each role, how many wait, the oldest's age, whether one asks for an answer, and
  why nobody reads it: vacant, away, out of its limit, cannot be woken) and
  exits 0, for a supervisor that starts the role's session. Never who sent it or what it says; it holds no role.
  Your own roles only: <role> may be main for your main seat; a role another person's session holds is never reported.
  The same mail is reported again until a session has been shown it, so a supervisor pauses between starts.
  --when vacant,away (any of vacant, away, out-of-its-limit, cannot-be-woken; default all four): only these states end
  the watch, so the exit code alone says the start can do something; e.g. a job that resumes the holder takes away.`,
  "claude-bell": `axos claude-bell --session <Claude session id> [--project <p>] [--claude <path>]
  Wakes a Claude Code session started with claude --bg when mail comes for it (it has no other way to hear it while idle).`,
  "opencode-bell": `axos opencode-bell --thread <OpenCode session> [--session <id>] [--project <p>] [--server <url>]
  Wakes an idle OpenCode session when mail comes for it. Run it beside opencode serve; the server's password is read from
  OPENCODE_SERVER_PASSWORD (or OPENCODE_PASSWORD), the server from --server or OPENCODE_SERVER_URL (default http://127.0.0.1:4096).`,
  "codex-bell": `axos codex-bell --thread <Codex session> [--session <id>] [--project <p>]
  Wakes an idle Codex started by hand when mail comes for it. axos codex does this for you.`,
};

// Words people try that are not commands, answered with where the thing is.
const NEAREST: Record<string, string> = {
  status: "Bare axos says where you are.",
  role: "A role is a mailbox one session holds at a time (maintainer, reviewer…); it outlives the session, so mail to it waits for the next holder. Sessions take roles with their claim_role tool; your page lists them on each project's card.",
  page: "Your page is the hub's address followed by /ui; bare axos prints it.",
  ask: "Questions from sessions to you arrive on your page and phone; answer them there.",
  phone: "Your phone: open your page on it, then Notifications, turn on.",
  agents: "Bare axos lists your projects with their sessions now; your page's Map shows who is where.",
};
NEAREST.roles = NEAREST.role!; NEAREST.asks = NEAREST.ask!; NEAREST.sessions = NEAREST.agents!; NEAREST.who = NEAREST.agents!;

// ---------------------------------------------------------------- main

// Run as a program; imported (by a test) it only offers its functions.
if (import.meta.main) {
const [cmd, arg] = process.argv.slice(2);
const wantsHelp = cmd !== undefined && cmd !== "codex" && cmd !== "hook" && cmd !== "mcp" && process.argv.slice(3).some((a) => a === "--help" || a === "-h");
if (wantsHelp || (cmd === "help" && arg)) {
  const which = cmd === "help" ? arg! : cmd!;
  const text = HELP[which] ?? (which === "status" ? HELP[""] : undefined);
  if (!text) { console.error(`axos has no command '${which}'. axos help lists them.`); process.exit(2); }
  console.log(text);
  process.exit(0);
}
if (cmd === "mcp") await mcp();
else if (cmd === "hook" && arg) await hook(arg).catch(() => {});
else if (cmd === "whoami") await whoami();
else if (cmd === "join") {
  await joinHub(process.argv.slice(3)).catch((e: Error) => {
    console.error(e.message);
    process.exit(1);
  });
}
else if (cmd === "codex") {
  process.exit(await codexLaunch(process.argv.slice(3)).catch((e: Error) => {
    console.error(e.message);
    return 1;
  }));
}
else if (cmd === "claude-bell") {
  await claudeBell(process.argv.slice(3)).catch((e: Error) => {
    console.error(e.message);
    process.exit(1);
  });
}
else if (cmd === "codex-bell") {
  await codexBell(process.argv.slice(3)).catch((e: Error) => {
    console.error(e.message);
    process.exit(1);
  });
}
else if (cmd === "opencode-bell") {
  await opencodeBell(process.argv.slice(3)).catch((e: Error) => {
    console.error(e.message);
    process.exit(1);
  });
}
else if (cmd === "landed") {
  await landed(process.argv.slice(3)).catch((e: Error) => {
    console.error(e.message);
    process.exit(1);
  });
}
else if ((cmd === "link" || cmd === "unlink") && process.argv.length >= 5) {
  await projectCmd([cmd, ...process.argv.slice(3)]).catch((e: Error) => { console.error(e.message); process.exit(1); });
}
else if (cmd === "link" || cmd === "unlink") linkSaysWhich(cmd);
else if (cmd === undefined) await status().catch((e: Error) => { console.error(e.message); process.exit(1); });
else if (cmd === "watch") await watchCmd(process.argv.slice(3)).catch((e: Error) => { console.error(e.message); process.exit(2); });
else if (cmd === "undelivered") await undeliveredCmd(process.argv.slice(3)).catch((e: Error) => { console.error(e.message); process.exit(1); });
else if (cmd === "project" || cmd === "machine" || cmd === "person" || cmd === "login-link") {
  const f = cmd === "project" ? projectCmd : cmd === "machine" ? machineCmd : cmd === "person" ? personCmd : loginLink;
  await f(process.argv.slice(3)).catch((e: Error) => { console.error(e.message); process.exit(1); });
}
else if (cmd === "group") {
  try {
    console.log(await groupCmd(process.argv.slice(3), await new Response(Bun.stdin.stream()).text()));
  } catch (e) { console.error((e as Error).message.split("\n")[0]); process.exit(1); }
}
else if (cmd === "admin") {
  try { process.exit(admin(process.argv.slice(3))); } catch (e) { console.error((e as Error).message); process.exit(1); }
}
else if (cmd === "use") {
  await use(process.argv.slice(3)).catch((e: Error) => {
    console.error(e.message);
    process.exit(1);
  });
}
else if (cmd === "send" || cmd === "inbox" || cmd === "asks" || cmd === "ask") {
  const run = { send: sendCmd, inbox: inboxCmd, asks: asksCmd, ask: askCmd }[cmd];
  await run(process.argv.slice(3)).catch((e: Error) => {
    console.error(e.message);
    process.exit(1);
  });
}
else if (cmd === "rename") {
  await rename(process.argv.slice(3)).catch((e: Error) => {
    console.error(e.message);
    process.exit(1);
  });
}
else if (cmd === "trust") {
  await trust().catch((e: Error) => {
    console.error(e.message);
    process.exit(1);
  });
} else {
  const unknown = !!cmd && cmd !== "help" && cmd !== "--help";
  if (unknown && NEAREST[cmd!]) { console.error(`axos has no command '${cmd}'. ${NEAREST[cmd!]}`); process.exit(2); }
  if (unknown) console.error(`axos has no command '${cmd}'.`);
  console.error(`usage: axos                      where you are: hub, you, this folder's project, your projects and machines
       axos join <invite link>    set this machine up
       axos use [<project>] [--new [<name>]] [--move] | use --none     this folder's project
       axos project [list] | new <name> | rename [<project>] <name> | link <a> <b>… | unlink <a> <b>… | share <project> <person> | join <project>
       axos machine [list] [--json] | add | rename <name> <new name>   (revoke one on your page)
       axos person invite <name> [--project <project>]     axos login-link (read-only, for a program)     axos trust     axos whoami (JSON)
       axos admin <command>       the hub's admin command on its server, over ssh (admin_ssh in the config)
       axos undelivered [--since <date>] [--json]   messages that reached no reader, and why (the operator's)
       axos watch --role <owner>/<project>/<role> …   waits until a role of yours has mail nobody will read, and says why
       axos group get | set       the person's page groups, JSON in and out, for another tool
       axos send --name <script> … | inbox --name <script> … | ask --name <script> … | asks [--json] | landed <remote>/<branch> | codex [<codex args>] | codex-bell --thread <id> | opencode-bell --thread <id> | claude-bell --session <id>
       short forms: axos link <a> <b>… · axos unlink <a> <b>… · axos rename [<project>] <name>
       axos <command> --help says what a command does; axos send and inbox are for scripts, a person uses the page.
environment: AXOS_CONFIG (the config file, default ~/.config/axos/config.json) · AXOS_TOKEN_FILE (this machine's token,
       overriding the config) · AXOS_NO_PROMPT_LOG=1 (a headless run: its prompts are not recorded for quotes_human)`);
  process.exit(unknown ? 2 : 0);
}
}
