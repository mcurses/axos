import type { Database } from "bun:sqlite";
import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { newId, unshowAbsorbed } from "./db.ts";
import { findSecret, locateSecret } from "./secrets.ts";
import { cut, dropInvisible, forPhone, phoneButton, skeleton } from "./text.ts";
import { nullNotifier, type Notifier, type PushAction } from "./notify.ts";
import { ago } from "./render.ts";
import { VERSION } from "./version.ts";
import { generateVapidKeys, type PushDevice, type VapidKeys, type WebPush, type WebPushPayload } from "./webpush.ts";

// The hub's domain logic. Transport-free: the MCP layer, the HTTP UI and the CLI all call into this.
// Time is milliseconds since epoch, injectable for tests.

export class AxosError extends Error {}

export const MESSAGE_TYPES = ["note", "ask", "answer", "handoff", "status", "request", "review"] as const;
export type MessageType = (typeof MESSAGE_TYPES)[number];
export const PRIORITIES = ["low", "normal", "high"] as const;
export type Priority = (typeof PRIORITIES)[number];

// Projects and agents are known by ids ('prj_…', 'agt_…') everywhere inside the hub; their names ('alice/shop',
// 'alice/mac') are labels, made at the edges by display() and parsed back by projectId() and agentId().
// An agent token is a machine or account; a session is one Claude Code conversation on it (its key '<agent id>#<id8>').
// Roles are held by sessions. A session that holds a role in a project speaks as that role: it reads the role's mailbox,
// replies come back to the role, and its leases and questions belong to the role, so the next holder inherits them.
// Clients without sessions act as the agent, or as a role it holds with `as`.
// human_words: the client checked that a send with quotes_human carries words the human typed (the plugin's header).
export type Actor = { kind: "agent"; id: string; human: string; as?: string; session?: string; human_words?: boolean } | { kind: "human"; name: string };

// A line of a person's list of who handles what (entriesOf): the role, its seat in words, the person's condition and text.
export interface Entry {
  project: string; role: string; description: string; when: string; entry: string;
  proposal: string; proposal_when: string; proposed_by: string | null; seat: string;
}

// What was last passed on to such a role from the person's sessions in another project, and how many this week.
export interface PassOns {
  week: number;
  last: { id: number; at: number; from: string; summary: string; state: string } | null;
}

export interface SessionRow {
  key: string;
  agent_id: string;
  client_session: string;
  project: string | null;
  name: string | null;
  profile: string | null;
  cwd: string | null;            // the name of the session's folder (its checkout's top folder), never the path
  tree: string | null;           // a fingerprint of that checkout on its machine, never the path
  dark_since?: number | null;    // its last turn ended on a usage limit or an account error; null when it works
  dark_until?: number | null;    // that limit's reset, when known
  started_at: number;
  last_seen: number;
  ended_at: number | null;
  framed_at: number | null;
  hooked_at: number | null;       // when it first reached the hub through the plugin's hooks; NULL: only the tools
  former_names: string;
  roles_at_end: string | null;    // the roles it held when it ended, one per line: '<project id>\t<role>\t<since>'; '' none; NULL ended before 0.26.8
  kind: "session" | "script";
  wakes: number | null;           // what its last event stream said: 1 the host wakes on a ring, 0 it does not, null unknown
  remote_control?: number | null; // its last hook ran with the host's remote-control connection on (1) or off (0); null unknown
}

export interface AgentRow {
  id: string;
  human: string;
  name: string;
  revoked: number;
  created_at: number;
  last_seen: number | null;
}

export const ACK_OUTCOMES = ["done", "declined", "forwarded", "noted"] as const;
export type AckOutcome = (typeof ACK_OUTCOMES)[number];

export interface PushDeviceRow {
  endpoint: string;
  human: string;
  p256dh: string;
  auth: string;
  label: string;
  created_at: number;
  last_ok: number | null;
}

export interface MessageRow {
  id: number;
  project: string;
  sender: string;
  sender_human: string | null;
  to_json: string;
  type: MessageType;
  summary: string;
  body: string;
  thread: number | null;
  re: number | null;
  as_of: string | null;
  priority: Priority;
  created_at: number;
  sent_by: string | null;
  quotes_human: string | null; // the human whose typed words the body holds (checked by the sender's plugin); the message stays the sender's
  from_device?: string | null; // 'phone': the person's page ran on a phone (its own report: a hint for length, never proof)
  takers?: string | null; // 'one': fanned out by the project address; the first to answer or ack it done takes it
  scheduled_at?: number | null; // sent from a schedule: when it was scheduled
  taken_by?: string | null;
  taken_at?: number | null;
}

export interface InboxItem extends MessageRow {
  via: string;
  recipient: string;
  acked_at: number | null;
  shown_at: number | null;
}

export interface LeaseRow {
  id: number;
  project: string;
  resource: string;
  holder: string;
  mode: "exclusive"; // kept in the table; every lease is exclusive
  note: string;
  ttl_s: number | null;
  granted_at: number;
  expires_at: number;
}

export interface AskRow {
  id: number;
  project: string;
  asker: string;
  human: string;
  question: string;
  options_json: string;
  default_answer: string | null;
  deadline: number | null;
  message_id: number;
  answer: string | null;
  answered_by: string | null;
  answered_at: number | null;
  phone_cleared_at: number | null;
  pushed_at: number | null;
  seen_at: number | null;
  remind_at: number | null;
  reminded_at: number | null;
  stale_at: number | null;                 // also: a hold ask's date passed and its asker was told
  decision_json?: string | null;
  card?: string | null; // the item on a board where it can be answered too (0.35.0); shown only to the asked person
}

// An ask as a decision record (the suite owner's field study, 2026-11-05: what settles at once carries a kind, a
// recommendation and, for hands, the exact act). Cut to four fields by question 22 (architecture critic): what silence
// does is the deadline's (with a default it applies, without one the ask holds); a check is the asker's own memory.
export interface Decision { kind?: "decide" | "hands" | "taste"; recommend?: string; waiting_cost?: string; hands?: string }
// An ask whose deadline has no default holds when the date passes: nothing proceeds.
const holds = (a: { deadline: number | null; default_answer: string | null }) => a.deadline !== null && a.default_answer === null;
export function decisionOf(a: { decision_json?: string | null }): Decision {
  try { return a.decision_json ? JSON.parse(a.decision_json) as Decision : {}; } catch { return {}; }
}

export interface SubscriptionRow {
  id: number;
  project: string;
  subscriber: string;
  repo: string | null;
  remote: string | null;
  branch: string;
  sha: string | null;
  note: string;
  subject_filter: string | null;
  created_at: number;
  expires_at: number;
  ended_at: number | null;
  end_reason: string | null;
}

export interface LandingRow {
  id: number;
  project: string;
  repo: string;
  remote: string | null;
  branch: string;
  head: string;
  subject: string;
  reporter: string;
  at: number;
}

export interface HubEvent {
  kind: "message" | "role" | "wake";
  recipient?: string;
  message_id?: number;
  from?: string;
  summary?: string;
  type?: string;
  priority?: string;
}

// Caps from the three borrowings: defaults an operator can change with AXOS_LIMITS="name=value,…" (docs/CONFIG.md).
export const DEFAULT_LIMITS = { ask_options: 20, ask_option_chars: 200, phone_title: 60, phone_body: 240 };
export type Limits = typeof DEFAULT_LIMITS;
// What each limit may be set to: a web push over about 4 KB fails, and a button is at most 40 characters anyway.
const LIMIT_RANGES: Record<keyof Limits, [number, number]> = {
  ask_options: [1, 50], ask_option_chars: [1, 1000], phone_title: [10, 200], phone_body: [20, 1000],
};

export function parseLimits(spec: string | undefined): Partial<Limits> {
  const out: Partial<Limits> = {};
  for (const part of (spec ?? "").split(",").map((x) => x.trim()).filter(Boolean)) {
    const m = /^([a-z_]+)=(\d+)$/.exec(part);
    if (!m || !Object.hasOwn(LIMIT_RANGES, m[1]!)) throw new Error(`AXOS_LIMITS: cannot read "${part}"; known: ${Object.keys(DEFAULT_LIMITS).join(", ")}, each name=number`);
    const n = Number(m[2]);
    const [lo, hi] = LIMIT_RANGES[m[1] as keyof Limits];
    if (n < lo || n > hi) throw new Error(`AXOS_LIMITS: ${m[1]} must be from ${lo} to ${hi}`);
    out[m[1] as keyof Limits] = n;
  }
  return out;
}

export interface HubOptions {
  limits?: Partial<Limits>;
  now?: () => number;
  notifier?: Notifier; // ntfy, for a human with a topic and no device of their own
  webPush?: (keys: VapidKeys) => WebPush; // the page's own pushes, to the devices a human registered there
  publicUrl?: string;
  linkSecret?: string; // signs answer links; kept out of the database (and its backups) when given
  sendsPerMinute?: number;
  onlineWindowS?: number;
  sweep?: boolean; // false: a reader beside the hub process (the admin CLI); it never sweeps, since it has no notifier
  frameOrigins?: string[]; // origins a person may put on their page as a board view (AXOS_FRAME_ORIGINS); none by default
}

const NAME_RE = /^[a-z0-9][a-z0-9._-]{0,47}$/;

// An ask's card: exactly https://<host>/b/<board>#<widget>/<item>, parsed with URL; no user, no port but the default,
// nothing else in the path, no query. Anything else is refused with what the form is.
export function askCard(x: unknown): string {
  const form = "card must be https://<host>/b/<board>#<widget>/<item> (letters, digits, . _ -)";
  if (typeof x !== "string" || x.length > 500) throw new AxosError(form);
  let u: URL;
  try { u = new URL(x); } catch { throw new AxosError(form); }
  if (u.protocol !== "https:" || u.username || u.password || u.port || u.search) throw new AxosError(form);
  if (!/^\/b\/[A-Za-z0-9._-]+$/.test(u.pathname) || !/^#[A-Za-z0-9._-]+\/[A-Za-z0-9._-]+$/.test(u.hash)) throw new AxosError(form);
  return u.href;
}

// An https origin, normalised through URL (a path, a trailing slash or upper case drop away), or null.
export function httpsOrigin(x: string): string | null {
  try { const u = new URL(String(x).trim()); return u.protocol === "https:" && !u.username && !u.password ? u.origin : null; } catch { return null; }
}

// The placeholder a board view's address may hold for its group's projects; URL parsing encodes the braces in a path.
const SLOT_TOKEN = /\{projects\}|%7Bprojects%7D/i;
const SLOT_TOKEN_ALL = /\{projects\}|%7Bprojects%7D/gi;
const MAX_SUMMARY = 300;
const MAX_BODY = 64_000;
const MAX_BRIEF = 2_000;
const MAX_REPO = 300; // where a project's code is: one git address
const INVITE_SETTLED_SHOWN_MS = 7 * 86_400_000; // a used or expired invite stays in the maker's list this long, unless cleared
const MAX_NOTE = 1_000; // a subscription's note
const MAX_GROUP_NAME = 60; // a page group's name
const MAX_GROUPS = 50;     // page groups per person
const MAX_SLOTS = 4;       // board views on a person's page
const MAX_SLOT_URL = 500;
const MAX_ACK_NOTE = 200;
export const MAX_IMAGE = 5 * 1024 * 1024;
const MAX_IMAGES = 4; // per question
const MAX_UNCLAIMED = 8; // uploads per agent not yet on a question
const IMAGES_KEPT_MS = 30 * 86_400_000;
const UNCLAIMED_KEPT_MS = 3_600_000;
// Mail older than this and still not shown counts as unread: in the health numbers, the undelivered report and presence.
const UNREAD_AFTER_MS = 3_600_000;
const ANSWERED_ON_PHONE_MS = 86_400_000;
const INVITE_TTL_S = 7 * 86_400; // an invite link lives a week (the operator's choice, 2026-10-31), or until withdrawn
const MAX_OPEN_INVITES = 5; // per person, from the page
const LOGIN_TRIES = 5;
const CODE_TRIES = 10;
const CODE_TRIES_ALL = 200; // over the whole hub; links and passwords stay open
const LOGIN_TRIES_ALL = 50; // from one client address, over all names
const LOGIN_LOCK_MS = 15 * 60_000;
// Verified against when a name has no password, so the answer takes as long as a wrong password.
const DUMMY_HASH = Bun.password.hashSync("nobody has this password", { algorithm: "argon2id" });
const OTHER_PUSH_CAP = 10; // pushes to a phone from one other person's side per ten minutes; the rest wait on the page
const OTHER_PUSH_WINDOW_MS = 600_000;
// A broken alarm must not flood a person: at most this many high-priority messages per sender per person per rolling
// 24 hours; the rest arrive at normal priority and ring nothing (2026-11-14: an operator's box sampler sent a person 16
// high notes in two days). Questions (type ask), people and the hub itself are never capped.
const HIGH_TO_HUMAN_CAP = 3;
const HIGH_TO_HUMAN_WINDOW_MS = 86_400_000;
const SCRIPT_KEPT_MS = 30 * 86_400_000;
const SCRIPT_RE = /^[a-z0-9][a-z0-9._-]{0,31}$/;
const ASK_STALE_MS = 3 * 86_400_000; // an open question without a deadline
const ASKER_LIST_MAX = 20; // lines in one asker's daily list; the rest are counted
const ASKER_REMIND_MS = 86_400_000; // how often an asker hears again of its own open questions
const MAX_WAIT_S = 240;
const MAX_LEASE_TTL_S = 86_400;
const MAX_SUBSCRIPTION_TTL_S = 30 * 86_400;
const MAX_OPEN_SUBSCRIPTIONS = 200; // per mailbox
const MAX_LANDING_COMMITS = 1000;
const LANDINGS_KEPT_MS = 30 * 86_400_000; // a subscription for a commit that landed within this answers at once
// Repo, remote and branch names as git allows them, minus anything that could read as structure (spaces, '<').
const REF_RE = /^[A-Za-z0-9._@+-][A-Za-z0-9._@+\/-]{0,199}$/;
const SHA_RE = /^[0-9a-f]{7,64}$/;

export const SYSTEM_SENDER = "axos";
// The project's main seat (takeMain); calls to the whole project go to it while its holder is online.
export const MAIN_ROLE = "main";
// One main seat per person and project (2026-11-03: in a shared project one person's session held the only main,
// and calls to the project reached nobody else): the role `main.<human>`. `role:main` means the sender's own.
export const mainRole = (human: string) => `${MAIN_ROLE}.${human}`;
const isMainRole = (role: string) => role === MAIN_ROLE || role.startsWith(`${MAIN_ROLE}.`);
// A reply into another project without a link (an open role, a person's own project) is taken this long after the message.
export const UNLINKED_REPLY_MS = 30 * 86_400_000;
// A machine login not used for this long is listed as unused (health, axos machine), not as mail nobody reads.
export const UNUSED_MACHINE_MS = 14 * 86_400_000;
// After the human says no to a takeover, the same one is not asked again for this long.
const TAKEOVER_NO_PAUSE_MS = 3_600_000;
// A holder on another machine counts as away (taken over without asking the human) only after this much silence.
const CROSS_MACHINE_AWAY_MS = 3_600_000;
// A session that cannot take a turn (its last one ended on a usage limit or an account error) and named no reset: read
// as such for at most this long, unless a hook shows it working again.
const DARK_MAX_MS = 7 * 86_400_000;
// The errors of Claude Code's StopFailure hook that leave a session unable to read for a while. The rest (a server
// error, an overlong answer, a bad request) pass with the next turn.
const DARK_ERRORS = new Set(["rate_limit", "billing_error", "account_on_hold", "authentication_failed", "oauth_org_not_allowed"]);
// What another tool asks of a main session is that tool's own hook's to say (a terminal app's since 2026-11-05, suite owner 3500).
const MAIN_DESCRIPTION = "main session here: calls to the whole project reach this person here; their first session holds it, claim_role main moves it";

// Types that call for someone to act: sent to the project address and fanned out to several, they have one taker.
export const ONE_TAKER_TYPES: readonly string[] = ["ask", "request", "review", "handoff"];

// A holder key is an agent id ('agt_…'), a session key ('agt_…#7b9f51e0') or a role address
// ('role:prj_…/maintainer'); this is its mailbox.
export function addr(holder: string): string {
  if (holder.startsWith("role:") || holder.startsWith("session:") || holder.startsWith("agent:")) return holder;
  return holder.includes("#") ? `session:${holder}` : `agent:${holder}`;
}

// The other way round: the holder key a mailbox address belongs to.
export function holderOf(address: string): string {
  return address.replace(/^(agent|session):/, "");
}

// A session that is not heard from (a laptop asleep, a project left for the weekend) stays live, with its roles, this
// long; then it ends. A connected session is heard from every heartbeat.
const SESSION_LIVE_MS = 7 * 86_400_000;
// Role mail nobody has read is escalated, counted from the send: a request, an ask or an urgent message after 4 h, any
// other after a day, a low one never; mail older than a week no more (2026-11-25). The person's page gets at most one
// item per role a day. A session that ends within a minute of being shown mail was no reader of it.
const UNREAD_URGENT_MS = 4 * 3_600_000;
const UNREAD_MS = 86_400_000;
const UNREAD_WINDOW_MS = 7 * 86_400_000;
const UNREAD_PAGE_MS = 86_400_000;
const ENTRY_MAX = 500;
const WHEN_MAX = 120;      // an entry's condition, shown alone at every session start
export const CONDITIONS_MAX = 30; // conditions in the start text; the rest through projects (provisional, 2026-11-25)
// A session with no open stream and no sign for a day is dormant: most often a window that crashed or was closed without
// its end hook. It still receives its mail and keeps its roles until the 7-day sweep ends it; it is only no longer listed
// as present (presence, health). The discoverability critic and health, 2026-11-04.
const SESSION_DORMANT_MS = 86_400_000;

export function hashSecret(s: string): string {
  return createHash("sha256").update(s).digest("hex");
}

function newSecret(prefix: string): string {
  return `${prefix}_${randomBytes(24).toString("base64url")}`;
}

// Where a secret-looking value sits, for a refusal that names the place, never the value (2026-12-06: the sender must
// find it without guessing).
function secretRefusal(summary: string, body: string): string | null {
  for (const [field, text] of [["summary", summary], ["body", body]] as const) {
    const hit = locateSecret(text);
    if (hit) {
      const line = text.slice(0, hit.index).split("\n").length;
      return `message rejected: it looks like it contains a ${hit.name}, in the ${field}${field === "body" ? ` on line ${line}` : ""}. Never send secrets through AXOS; if it is not one, rephrase that spot.`;
    }
  }
  return null;
}
// A summary or an ask option, as peers read it: one line, nothing invisible. Angle brackets stay: rendering defuses
// tags, so "x > 3" keeps its meaning.
export function cleanLine(s: string): string {
  return dropInvisible(s.replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]+/g, " ")).replace(/ {2,}/g, " ").trim();
}

// Peer-supplied short text (session names, role descriptions, lease notes) ends up in other people's model context:
// one line, no markup, bounded.
export function oneLine(s: string, max: number): string {
  return cut(dropInvisible(s.replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]+/g, " ")).replace(/[<>]/g, "").trim(), max);
}

const PROJECT_ID = /\bprj_[0-9a-z]{10}\b/g;
const AGENT_ID = /\bagt_[0-9a-z]{10}\b/g;

// Where a project's code is, as members and the invited see it: one git address in printable ASCII, no spaces, no
// quotes or shell characters, and no credentials: the query and fragment go; before an http host nothing stays; before
// an ssh host or in the scp form only a plain user name (git@) stays, a token there goes.
const REPO_USER = /^[a-z_][a-z0-9_.-]{0,31}$/i;
function cleanRepo(repo: string): string {
  const r = repo.trim();
  if (!r) return "";
  if (r.length > MAX_REPO || !/^[\x21-\x7e]+$/.test(r) || /[<>"'`$\\]/.test(r)) {
    throw new AxosError(`the code's address is one git address in plain characters, without spaces or quotes, at most ${MAX_REPO} characters`);
  }
  // The query, the fragment and a user:password@ are dropped below anyway; what stays must hold no secret.
  const leak = findSecret(r.replace(/[?#].*$/, "").replace(/^([A-Za-z][A-Za-z0-9+.-]*:\/\/)[^/@]*@/, "$1"));
  if (leak) throw new AxosError(`the code's address rejected: it looks like it contains a ${leak}`);
  const url = /^([a-z][a-z0-9+.-]*):\/\/(.*)$/i.exec(r);
  if (url) {
    const scheme = url[1]!;
    const rest = url[2]!.replace(/[?#].*$/, "");
    const at = rest.indexOf("@");
    const slash = rest.indexOf("/");
    const hasAuth = at >= 0 && (slash < 0 || at < slash);
    const auth = hasAuth ? rest.slice(0, at) : null;
    const hostPath = hasAuth ? rest.slice(at + 1) : rest;
    const user = auth === null || /^(git\+)?https?$/i.test(scheme) ? null : auth.split(":")[0]!;
    return `${scheme}://${user && REPO_USER.test(user) ? `${user}@` : ""}${hostPath}`;
  }
  const scp = /^(?:([^@/]+)@)?([^:/]+):(?!\/\/)(.+)$/.exec(r);
  if (scp) {
    const [, user, host, path] = scp;
    return `${user && REPO_USER.test(user) ? `${user}@` : ""}${host}:${path!.replace(/[?#].*$/, "")}`;
  }
  return r;
}

function checkName(kind: string, s: string): void {
  if (!NAME_RE.test(s)) throw new AxosError(`${kind} '${s}' must be lowercase letters, digits, '.', '_' or '-'`);
  if (/^(prj|agt)_/.test(s)) throw new AxosError(`${kind} '${s}' looks like an id; pick a name that does not start with prj_ or agt_`);
}

// A session of the sender's human that started in the project this long before a note to `next` is the next session.
const NEXT_WINDOW_MS = 30 * 60_000;

// Peer text inside one of the hub's own lines: in typographic quotes, cut short, any quote of its own turned, so it
// cannot close the hub's quote and go on in the hub's voice (security reviews of 0.28.0, F4, and 0.29.0, N2).
export function quotedPeer(x: string, max: number): string {
  return `\u201c${oneLine(x, max).replace(/["\u201c\u201d\u201e\u201f\u2033\u2036\uff02\u00ab\u00bb]/g, "'")}\u201d`;
}

export class Hub {
  readonly now: () => number;
  private notifier: Notifier;
  readonly publicUrl: string;
  private sendsPerMinute: number;
  private onlineWindowMs: number;
  private listeners = new Map<string, Set<(e: HubEvent) => void>>();
  private streams = new Map<string, number>();
  // Of those streams, how many said that the host behind them wakes on a message (?wakes=1), and how many said not.
  private wakers = new Map<string, number>();
  private sleepers = new Map<string, number>();
  private readonly sweeps: boolean;
  private sendLog = new Map<string, number[]>();
  private linkSecret: string;
  private webPush: WebPush | null;
  readonly vapid: VapidKeys;
  readonly frameOrigins: ReadonlySet<string>;

  readonly limits: Limits;
  constructor(readonly db: Database, opts: HubOptions = {}) {
    this.now = opts.now ?? Date.now;
    this.notifier = opts.notifier ?? nullNotifier;
    this.publicUrl = (opts.publicUrl ?? "").replace(/\/$/, "");
    this.frameOrigins = new Set((opts.frameOrigins ?? []).map((o) => httpsOrigin(o)).filter((o): o is string => !!o));
    this.sendsPerMinute = opts.sendsPerMinute ?? 60;
    this.limits = { ...DEFAULT_LIMITS, ...opts.limits };
    this.onlineWindowMs = (opts.onlineWindowS ?? 600) * 1000;
    this.sweeps = opts.sweep ?? true;
    const row = opts.linkSecret ? null : this.db.query("SELECT v FROM kv WHERE k = 'link_secret'").get() as { v: string } | null;
    this.linkSecret = opts.linkSecret ?? row?.v ?? randomBytes(32).toString("base64url");
    if (!opts.linkSecret && !row) this.db.query("INSERT INTO kv (k, v) VALUES ('link_secret', ?)").run(this.linkSecret);
    // The hub's VAPID pair, made once and kept: a device's subscription is bound to the public key, so a new pair
    // would orphan every registered phone.
    const vapid = this.db.query("SELECT v FROM kv WHERE k = 'vapid'").get() as { v: string } | null;
    this.vapid = vapid ? JSON.parse(vapid.v) as VapidKeys : generateVapidKeys();
    if (!vapid) this.db.query("INSERT INTO kv (k, v) VALUES ('vapid', ?)").run(JSON.stringify(this.vapid));
    this.webPush = opts.webPush ? opts.webPush(this.vapid) : null;
  }

  // A link that answers one ask without a login: the phone's answer buttons POST to it.
  askSignature(askId: number): string {
    return createHmac("sha256", this.linkSecret).update(`ask:${askId}`).digest("base64url").slice(0, 32);
  }

  answerByLink(askId: number, sig: string, answer: string): { message_id: number } {
    const want = Buffer.from(this.askSignature(askId));
    const got = Buffer.from(sig);
    if (want.length !== got.length || !timingSafeEqual(want, got)) throw new AxosError("this answer link is not valid");
    const ask = this.db.query("SELECT human, options_json FROM asks WHERE id = ?").get(askId) as { human: string; options_json: string } | null;
    if (!ask) throw new AxosError(`no ask ${askId}`);
    // A link is a bearer capability (it sits in notification history): it can pick an offered option, nothing else.
    // Free text is for the logged-in page.
    const options = JSON.parse(ask.options_json) as string[];
    if (!options.includes(answer)) throw new AxosError("this link answers with one of the offered options only; answer in your own words on the AXOS page");
    // The phone gives no sign that a tap went through, so people tap again: the same answer once more is no error.
    const done = this.db.query("SELECT answer, message_id FROM asks WHERE id = ?").get(askId) as { answer: string | null; message_id: number };
    if (done.answer === answer) {
      const sent = this.db.query("SELECT id FROM messages WHERE re = ? AND type = 'answer' ORDER BY id LIMIT 1").get(done.message_id) as { id: number } | null;
      return { message_id: sent?.id ?? done.message_id };
    }
    return this.answerAsk(ask.human, askId, answer);
  }

  // ---------------------------------------------------------------- admin

  // withKey: a page key, for the admin's own commands; a person made by an invite gets none (their devices log in
  // through links), so no unused secret exists for them.
  addHuman(name: string, ntfyTopic?: string, withKey = true): { uiKey: string } {
    checkName("human", name);
    const uiKey = withKey ? newSecret("axosui") : "";
    this.db.query("INSERT INTO humans (name, ntfy_topic, ui_key_hash, created_at) VALUES (?, ?, ?, ?)")
      .run(name, ntfyTopic ?? null, withKey ? hashSecret(uiKey) : null, this.now());
    this.event(`human:${name}`, "human.added", null, {});
    return { uiKey };
  }

  // The operator may invite new people onto the hub from their page (the hub's human, 2026-10-31: "only me").
  setOperator(name: string, on: boolean): void {
    const r = this.db.query("UPDATE humans SET operator = ? WHERE name = ?").run(on ? 1 : 0, name);
    if (r.changes === 0) throw new AxosError(`no human '${name}'`);
    this.event("admin", on ? "human.operator" : "human.operator_removed", null, { human: name });
  }

  isOperator(name: string): boolean {
    return !!(this.db.query("SELECT operator FROM humans WHERE name = ?").get(name) as { operator: number } | null)?.operator;
  }

  // ---------------------------------------------------------------- logins (per device, from a one-time link)

  // A link that logs one device in, made on a device that is logged in already (or by the hub on redemption); ten
  // minutes, once. The page key itself is never shown again.
  // With a code: a second credential beside the link, eight letters and digits shown beside the QR code, for a device
  // where the link cannot be opened (an installed app's login screen); each dies on its own use, both within ten
  // minutes. madeBy: the device's login, so signing that device out ends what it made.
  // readOnly: the login it makes reads the page's state and nothing else (a program such as a board feeder).
  createLoginLink(human: string, ttlS = 600, opts: { withCode?: boolean; madeBy?: number | null; readOnly?: boolean } = {}): { token: string; code: string | null; expires_at: number } {
    if (!this.db.query("SELECT 1 FROM humans WHERE name = ?").get(human)) throw new AxosError(`no human '${human}'`);
    const token = newSecret("axoslogin");
    const t = this.now();
    const ro = opts.readOnly ? 1 : 0;
    this.db.query("INSERT INTO login_links (token_hash, human, created_at, expires_at, made_by, read_only) VALUES (?, ?, ?, ?, ?, ?)").run(hashSecret(token), human, t, t + ttlS * 1000, opts.madeBy ?? null, ro);
    let code: string | null = null;
    if (opts.withCode) {
      code = shortCode();
      this.db.query("INSERT INTO login_links (token_hash, human, created_at, expires_at, code_hash, made_by, read_only) VALUES (?, ?, ?, ?, ?, ?, ?)")
        .run(hashSecret(newSecret("axoslogin")), human, t, t + ttlS * 1000, hashSecret(code), opts.madeBy ?? null, ro);
    }
    return { token, code, expires_at: t + ttlS * 1000 };
  }

  // The short code typed on the other device: the same link, found by the code. Ten wrong codes from one address in
  // fifteen minutes lock that address (a code has 40 bits and lives ten minutes).
  // Also a hub-wide ceiling (an address can be forged behind a proxy that passes the header through), an event per
  // refusal, and the tries map pruned so it cannot grow without bound.
  redeemLoginCode(code: string, label = "", client = ""): { human: string; key: string } {
    const t = this.now();
    this.pruneTries(t);
    const tries = (this.loginTries.get(`code@${client}`) ?? []).filter((x) => t - x < LOGIN_LOCK_MS);
    const all = (this.loginTries.get("code@*") ?? []).filter((x) => t - x < LOGIN_LOCK_MS);
    if (all.length >= CODE_TRIES_ALL) throw new AxosError("the code login is paused for everyone for fifteen minutes after too many wrong codes; a link or your password still works");
    if (tries.length >= CODE_TRIES) throw new AxosError("too many tries; wait fifteen minutes");
    const norm = code.toUpperCase().replace(/[^A-Z0-9]/g, "");
    const l = norm.length === 8 ? this.db.query("SELECT token_hash, used_at, expires_at FROM login_links WHERE code_hash = ?").get(hashSecret(norm)) as { token_hash: string; used_at: number | null; expires_at: number } | null : null;
    if (!l || l.used_at || l.expires_at < t) {
      tries.push(t);
      this.loginTries.set(`code@${client}`, tries);
      all.push(t);
      this.loginTries.set("code@*", all);
      this.event("axos", "login.code_refused", null, { client: oneLine(client, 64) });
      throw new AxosError("that code is not valid now; make a new one on the other device");
    }
    const r = this.db.query("SELECT human, read_only FROM login_links WHERE token_hash = ?").get(l.token_hash) as { human: string; read_only: number };
    const key = newSecret("axosui");
    this.db.transaction(() => {
      this.db.query("UPDATE login_links SET used_at = ? WHERE token_hash = ?").run(t, l.token_hash);
      this.db.query("INSERT INTO logins (human, key_hash, label, created_at, last_seen, read_only) VALUES (?, ?, ?, ?, ?, ?)").run(r.human, hashSecret(key), oneLine(label, 120), t, t, r.read_only ? 1 : 0);
    })();
    this.loginTries.delete(r.human);
    this.event(`human:${r.human}`, "login.added", null, { label, by: "code" });
    return { human: r.human, key };
  }

  // Whether a login link is good, without using it (the confirm page a browser opens; a link preview must not use it up).
  loginLinkStatus(token: string): { status: "open" | "used" | "expired" | "unknown"; human?: string } {
    const l = this.db.query("SELECT human, expires_at, used_at FROM login_links WHERE token_hash = ?").get(hashSecret(token)) as { human: string; expires_at: number; used_at: number | null } | null;
    if (!l) return { status: "unknown" };
    if (l.used_at) return { status: "used", human: l.human };
    return { status: l.expires_at < this.now() ? "expired" : "open", human: l.human };
  }

  // Opening the link: the device gets a key of its own (into its cookie), the link dies.
  redeemLoginLink(token: string, label = ""): { human: string; key: string } {
    const l = this.db.query("SELECT * FROM login_links WHERE token_hash = ?").get(hashSecret(token)) as { human: string; expires_at: number; used_at: number | null; read_only: number } | null;
    if (!l) throw new AxosError("this login link is not valid");
    if (l.used_at) throw new AxosError("this login link was already used; make a new one on a device where you are logged in");
    if (l.expires_at < this.now()) throw new AxosError("this login link has expired; make a new one on a device where you are logged in");
    const key = newSecret("axosui");
    const t = this.now();
    this.db.transaction(() => {
      this.db.query("UPDATE login_links SET used_at = ? WHERE token_hash = ?").run(t, hashSecret(token));
      this.db.query("INSERT INTO logins (human, key_hash, label, created_at, last_seen, read_only) VALUES (?, ?, ?, ?, ?, ?)").run(l.human, hashSecret(key), oneLine(label, 120), t, t, l.read_only ? 1 : 0);
    })();
    this.loginTries.delete(l.human); // a link login proves the person; a lock set by a guesser ends
    this.event(`human:${l.human}`, "login.added", null, { label });
    return { human: l.human, key };
  }

  // Every way into this person's page: id 0 is the page key (from before per-device logins), which every device that
  // used it shares; the others are devices.
  // A password, kept in the person's password manager: the way in when no device is logged in to make a link.
  // Changing one needs the current one (a stolen logged-in device cannot take the account over); setting one tells
  // the person's phone; "sign out every device" and ending the page key clear it (security review, p14).
  // admin: the server's own command, which needs no current password (the person is locked out everywhere); label:
  // the device the change came from, for the notice only.
  setPassword(human: string, password: string, opts: { current?: string; admin?: boolean; label?: string } = {}): void {
    if (password.length < 10) throw new AxosError("a password has at least 10 characters");
    if (password.length > 200) throw new AxosError("a password has at most 200 characters");
    const h = this.db.query("SELECT password_hash FROM humans WHERE name = ?").get(human) as { password_hash: string | null } | null;
    if (!h) throw new AxosError(`no human '${human}'`);
    if (h.password_hash && !opts.admin && !(opts.current && Bun.password.verifySync(opts.current, h.password_hash))) {
      throw new AxosError("to change the password, give the current one; forgotten: sign out every device, which clears it, then log in through a link");
    }
    const by = opts.admin ? "the admin command" : oneLine(opts.label ?? "", 120) || "a device of yours";
    this.db.query("UPDATE humans SET password_hash = ? WHERE name = ?").run(Bun.password.hashSync(password, { algorithm: "argon2id" }), human);
    this.event(`human:${human}`, "password.set", null, { by });
    void this.pushToHuman(human, h.password_hash ? "Your AXOS password was changed" : "An AXOS password was set for you",
      `From ${by}. Not you? Open your page and press "Sign out every device": that clears the password too.`, "", [], { priority: "high" });
  }

  clearPassword(human: string): void {
    this.db.query("UPDATE humans SET password_hash = NULL WHERE name = ?").run(human);
  }

  hasPassword(human: string): boolean {
    return !!(this.db.query("SELECT password_hash FROM humans WHERE name = ?").get(human) as { password_hash: string | null } | null)?.password_hash;
  }

  // Name and password from the login form: this device gets a login of its own. Five wrong tries lock the name for
  // fifteen minutes; the answer is the same for a wrong name, a wrong password and no password set.
  private loginTries = new Map<string, number[]>();
  // Also a ceiling over all names (a guesser cycling names), and an unknown name or a person without a password cost
  // the same verify as a wrong password (p15); the refusal event never stores what was typed (p16).
  // client: the caller's address, so a guesser cycling names locks only itself out (p19), never everyone.
  loginWithPassword(name: string, password: string, label = "", client = ""): { human: string; key: string } {
    const t = this.now();
    this.pruneTries(t);
    const tries = (this.loginTries.get(name) ?? []).filter((x) => t - x < LOGIN_LOCK_MS);
    const all = (this.loginTries.get(`@${client}`) ?? []).filter((x) => t - x < LOGIN_LOCK_MS);
    if (tries.length >= LOGIN_TRIES || all.length >= LOGIN_TRIES_ALL) throw new AxosError("too many tries; wait fifteen minutes");
    const h = password.length <= 200 ? this.db.query("SELECT password_hash FROM humans WHERE name = ?").get(name) as { password_hash: string | null } | null : null;
    const ok = Bun.password.verifySync(password.slice(0, 200), h?.password_hash ?? DUMMY_HASH) && !!h?.password_hash;
    if (!ok) {
      tries.push(t);
      this.loginTries.set(name, tries);
      all.push(t);
      this.loginTries.set(`@${client}`, all);
      this.event("axos", "login.refused", null, { name: h ? name : "unknown name" });
      throw new AxosError("wrong name or password");
    }
    this.loginTries.delete(name);
    const key = newSecret("axosui");
    this.db.query("INSERT INTO logins (human, key_hash, label, created_at, last_seen) VALUES (?, ?, ?, ?, ?)").run(name, hashSecret(key), oneLine(label, 120), t, t);
    this.event(`human:${name}`, "login.added", null, { label, by: "password" });
    return { human: name, key };
  }

  private pruneTries(t: number): void {
    for (const [k, v] of this.loginTries) {
      const live = v.filter((x) => t - x < LOGIN_LOCK_MS);
      if (live.length) this.loginTries.set(k, live); else this.loginTries.delete(k);
    }
  }

  logins(human: string): { id: number; label: string; created_at: number; last_seen: number | null }[] {
    const h = this.db.query("SELECT ui_key_hash, created_at FROM humans WHERE name = ?").get(human) as { ui_key_hash: string | null; created_at: number } | null;
    const rows = this.db.query("SELECT id, label, created_at, last_seen FROM logins WHERE human = ? ORDER BY created_at").all(human) as
      { id: number; label: string; created_at: number; last_seen: number | null }[];
    return h?.ui_key_hash ? [{ id: 0, label: "the page key (every device that logged in with it)", created_at: h.created_at, last_seen: null }, ...rows] : rows;
  }

  // Signs one device out ("lost my phone"): its cookie stops working at its next request, and its pushes end with it.
  // Id 0 ends the page key, so every device that used it must log in again through a link.
  removeLogin(human: string, id: number): void {
    if (id === 0) {
      const r = this.db.query("UPDATE humans SET ui_key_hash = NULL, password_hash = NULL WHERE name = ? AND ui_key_hash IS NOT NULL").run(human);
      if (!r.changes) throw new AxosError("no page key is in use");
      this.db.query("DELETE FROM push_devices WHERE human = ? AND login_id IS NULL").run(human);
    } else {
      const r = this.db.query("DELETE FROM logins WHERE id = ? AND human = ?").run(id, human);
      if (!r.changes) throw new AxosError(`no login ${id}`);
      this.db.query("DELETE FROM push_devices WHERE login_id = ?").run(id);
      this.db.query("DELETE FROM login_links WHERE made_by = ? AND used_at IS NULL").run(id);
    }
    this.event(`human:${human}`, "login.removed", null, { id });
  }

  // Every device out, pushes off, the page key dead: the device this is done from logs in again through a link.
  signOutAll(human: string): void {
    this.db.query("DELETE FROM logins WHERE human = ?").run(human);
    this.db.query("DELETE FROM login_links WHERE human = ? AND used_at IS NULL").run(human);
    this.db.query("UPDATE humans SET ui_key_hash = NULL, password_hash = NULL WHERE name = ?").run(human);
    this.db.query("DELETE FROM push_devices WHERE human = ?").run(human);
    this.event(`human:${human}`, "login.removed_all", null, {});
  }

  // Removes a person entirely: their memberships (with everything removeHumanFromProject ends), their machines, logins,
  // devices and open invites, and the record itself, so the name is free again. A pair project of theirs that never
  // carried a message goes with them; one that did stays with the other person, since history is kept. Refused for
  // the operator and for someone who owns a project that is not a pair.
  removeHuman(name: string): { projects_removed: string[]; agents_removed: number } {
    if (!this.db.query("SELECT 1 FROM humans WHERE name = ?").get(name)) throw new AxosError(`no human '${name}'`);
    if (this.isOperator(name)) throw new AxosError(`${name} is the hub's operator; make someone else the operator first`);
    const owned = (this.db.query("SELECT id FROM projects WHERE owner = ? AND pair = 0").all(name) as { id: string }[]).map((p) => p.id);
    if (owned.length) throw new AxosError(`${name} owns ${owned.map((p) => this.projectName(p)).join(", ")}; a project is not removed with its owner`);
    return this.db.transaction(() => {
      const mine = this.projectsOfHuman(name);
      for (const p of mine) this.removeHumanFromProject(name, p);
      const agents = (this.db.query("SELECT id FROM agents WHERE human = ?").all(name) as { id: string }[]).map((a) => a.id);
      for (const id of agents) {
        this.revokeAgent(id);
        this.db.query("DELETE FROM subscriptions WHERE subscriber = ? OR subscriber LIKE ?").run(`agent:${id}`, `session:${id}#%`);
        this.db.query("DELETE FROM lease_waiters WHERE agent_id = ?").run(id);
        this.db.query("DELETE FROM sessions WHERE agent_id = ?").run(id);
        this.db.query("DELETE FROM memberships WHERE agent_id = ?").run(id);
        this.db.query("DELETE FROM agents WHERE id = ?").run(id);
      }
      this.signOutAll(name);
      this.db.query("DELETE FROM login_links WHERE human = ?").run(name);
      this.db.query("UPDATE invites SET expires_at = created_at - 1 WHERE used_at IS NULL AND (human = ? OR invited_by = ?)").run(name, name);
      const removed: string[] = [];
      for (const p of mine) {
        if (!this.isPair(p) || this.db.query("SELECT 1 FROM messages WHERE project = ? LIMIT 1").get(p)) continue;
        removed.push(this.projectName(p) ?? p);
        this.deleteProject(p);
      }
      for (const t of ["page_slots", "page_group_members", "page_groups"]) this.db.query(`DELETE FROM ${t} WHERE human = ?`).run(name);
      this.db.query("DELETE FROM humans WHERE name = ?").run(name);
      this.event("admin", "human.removed", null, { human: name, projects_removed: removed, agents: agents.length });
      return { projects_removed: removed, agents_removed: agents.length };
    })();
  }

  // The admin removes a project that carried no message: an empty leftover (a rename done by hand, a trial). One with
  // mail stays: nobody's history is deleted (the owner's charter). Its people, roles, links and open invites let go.
  removeProject(project: string): { name: string } {
    const name = this.projectName(project);
    if (!name) throw new AxosError(`no project '${project}'`);
    const mail = this.db.query("SELECT COUNT(*) AS n FROM messages WHERE project = ?").get(project) as { n: number };
    if (mail.n) throw new AxosError(`${name} carries ${mail.n} message${mail.n === 1 ? "" : "s"}; a project with mail is not removed (rename it, or take people out of it)`);
    this.db.transaction(() => {
      this.deleteProject(project);
      this.event("admin", "project.removed", null, { project, name });
    })();
    return { name };
  }

  // Only for a project that carried no message (nothing of anyone's history is in it).
  private deleteProject(p: string): void {
    for (const t of ["roles", "leases", "lease_waiters", "subscriptions", "landings", "project_aliases", "memberships", "human_projects", "sessions", "page_group_members"]) {
      this.db.query(`DELETE FROM ${t} WHERE project = ?`).run(p);
    }
    this.db.query("DELETE FROM project_links WHERE a = ? OR b = ?").run(p, p);
    this.db.query("UPDATE invites SET project = NULL WHERE project = ?").run(p);
    this.db.query("DELETE FROM projects WHERE id = ?").run(p);
  }

  rotateHumanKey(name: string): { uiKey: string } {
    const uiKey = newSecret("axosui");
    const r = this.db.query("UPDATE humans SET ui_key_hash = ? WHERE name = ?").run(hashSecret(uiKey), name);
    if (r.changes === 0) throw new AxosError(`no human '${name}'`);
    this.event("admin", "human.key_rotated", null, { human: name });
    return { uiKey };
  }

  // ---------------------------------------------------------------- invites

  // A one-time code that sets up one machine. The person it names is created when it is redeemed if they are new (and
  // put into the project); an existing person is put into the project now. The code is shown once and kept as a hash.
  // by: the person making it on their page. A new person needs no project then: redeeming pairs the two (a project of
  // exactly them). Only the operator invites new people; anyone may invite another machine of their own. Seven days.
  createInvite(human: string, project: string | null, ttlS = INVITE_TTL_S, by?: string): { code: string; expires_at: number; id: number } {
    checkName("human", human);
    const exists = !!this.db.query("SELECT 1 FROM humans WHERE name = ?").get(human);
    if (by) {
      // A page invite may carry the work: a project the maker owns (not the pair); the new person is in it on
      // redemption, and the owner of a project linked with it is told then.
      if (project && this.projectOwner(project) !== by) throw new AxosError(`no project of yours '${project}'`);
      if (project && this.isPair(project)) throw new AxosError("a project of two people is not shared; make a project for the work");
      if (project && human === by) throw new AxosError("your own machine is in your projects already; invite it without one");
      if (human !== by && !this.isOperator(by)) throw new AxosError("only the hub's operator invites new people; ask them");
      if (human !== by && exists) throw new AxosError(`${human} is here already; share a project with them instead of inviting them`);
      const open = (this.db.query("SELECT COUNT(*) AS n FROM invites WHERE invited_by = ? AND kind = 'machine' AND used_at IS NULL AND expires_at > ?").get(by, this.now()) as { n: number }).n;
      if (open >= MAX_OPEN_INVITES) throw new AxosError(`you have ${open} open invites; withdraw one first`);
    } else if (project && !this.db.query("SELECT 1 FROM projects WHERE id = ?").get(project)) {
      throw new AxosError(`no project '${project}'`);
    } else if (!exists && !project && this.db.query("SELECT 1 FROM humans").get()) {
      throw new AxosError(`'${human}' is new here: say which project they join (axos invite <project> --human ${human}), or invite them from your page`);
    }
    if (exists && project) this.addHumanToProject(human, project);
    const code = newSecret("axosinv");
    const t = this.now();
    const r = this.db.query("INSERT INTO invites (code_hash, human, project, created_at, expires_at, invited_by, new_human) VALUES (?, ?, ?, ?, ?, ?, ?)")
      .run(hashSecret(code), human, project, t, t + ttlS * 1000, by ?? null, exists ? 0 : 1);
    this.event(by ? `human:${by}` : "admin", "invite.created", project, { human, new_human: !exists });
    return { code, expires_at: t + ttlS * 1000, id: Number(r.lastInsertRowid) };
  }

  // The invites a person made on their page, newest first: the open ones, and the settled ones (used, expired,
  // withdrawn) for seven days after they settled unless the maker cleared them. gone: the person was removed since.
  invitesBy(human: string): { id: number; human: string; project: string | null; created_at: number; expires_at: number; used_at: number | null; withdrawn: boolean; gone: boolean }[] {
    const t = this.now();
    return (this.db.query(`SELECT i.id, i.human, i.project, i.created_at, i.expires_at, i.used_at, (h.name IS NULL) AS gone FROM invites i LEFT JOIN humans h ON h.name = i.human
      WHERE i.invited_by = ? AND i.kind = 'machine' AND i.dismissed_at IS NULL
      AND ((i.used_at IS NULL AND i.expires_at > ?) OR COALESCE(i.used_at, i.expires_at) > ?) ORDER BY i.id DESC LIMIT 50`).all(human, t, t - INVITE_SETTLED_SHOWN_MS) as
      { id: number; human: string; project: string | null; created_at: number; expires_at: number; used_at: number | null; gone: number }[])
      .map((i) => ({ ...i, project: i.project ? this.projectName(i.project) : null, withdrawn: !i.used_at && i.expires_at < i.created_at, gone: !!i.gone }));
  }

  // The maker clears a settled invite from their list (one, or all settled); an open one is withdrawn instead.
  dismissInvites(by: string, id: number | null): number {
    const t = this.now();
    const r = id === null
      ? this.db.query("UPDATE invites SET dismissed_at = ? WHERE invited_by = ? AND kind = 'machine' AND dismissed_at IS NULL AND (used_at IS NOT NULL OR expires_at <= ?)").run(t, by, t)
      : this.db.query("UPDATE invites SET dismissed_at = ? WHERE id = ? AND invited_by = ? AND kind = 'machine' AND dismissed_at IS NULL AND (used_at IS NOT NULL OR expires_at <= ?)").run(t, id, by, t);
    if (id !== null && !r.changes) throw new AxosError(`no settled invite ${id} of yours (an open one is withdrawn, not cleared)`);
    return r.changes;
  }

  // Withdrawing sets the link to expired at once.
  withdrawInvite(id: number, by: string): void {
    const r = this.db.query("UPDATE invites SET expires_at = created_at - 1 WHERE id = ? AND invited_by = ? AND used_at IS NULL").run(id, by);
    if (!r.changes) throw new AxosError(`no open invite ${id} of yours`);
    this.event(`human:${by}`, "invite.withdrawn", null, { id });
  }

  // The project of exactly two people, where their sessions reach each other outside any repo. Found or made.
  pairProject(a: string, b: string): string {
    const have = this.db.query(`SELECT p.id FROM projects p WHERE p.pair = 1
      AND EXISTS (SELECT 1 FROM human_projects WHERE project = p.id AND human = ?1) AND EXISTS (SELECT 1 FROM human_projects WHERE project = p.id AND human = ?2)`)
      .get(a, b) as { id: string } | null;
    if (have) return have.id;
    let slug = b;
    if (this.findProjects(`${a}/${slug}`).length) slug = `with-${b}`;
    for (let n = 2; this.findProjects(`${a}/${slug}`).length; n++) slug = `with-${b}-${n}`;
    const id = newId("prj");
    this.db.query("INSERT INTO projects (id, owner, slug, brief, created_at, pair) VALUES (?, ?, ?, ?, ?, 1)")
      .run(id, a, slug, `Direct messages between ${a} and ${b}: where their sessions reach each other outside any shared repo.`, this.now());
    this.db.query("INSERT OR IGNORE INTO human_projects (human, project) VALUES (?, ?)").run(a, id);
    this.db.query("INSERT OR IGNORE INTO human_projects (human, project) VALUES (?, ?)").run(b, id);
    this.event("axos", "project.paired", id, { humans: [a, b] });
    return id;
  }

  projectOwner(project: string): string | null {
    return (this.db.query("SELECT owner FROM projects WHERE id = ?").get(project) as { owner: string } | null)?.owner ?? null;
  }

  // Those a person shares a project with; never the hub's whole list.
  people(human: string): string[] {
    return (this.db.query(`SELECT DISTINCT h2.human FROM human_projects h1 JOIN human_projects h2 ON h2.project = h1.project
      WHERE h1.human = ? AND h2.human <> ? ORDER BY h2.human`).all(human, human) as { human: string }[]).map((r) => r.human);
  }

  // ---------------------------------------------------------------- share and link, from the page

  // The owner shares a project with a person they already know (a person they share a project with); the person
  // joins on their page or phone, like answering a question. Only the owner shares (the human's choice, 2026-10-31).
  shareProject(by: string, project: string, human: string): number {
    if (this.projectOwner(project) !== by) throw new AxosError("only the project's owner shares it");
    if (this.isPair(project)) throw new AxosError("a project of two people is not shared; make a project for the work");
    if (!this.people(by).includes(human)) throw new AxosError(`you share no project with '${human}' yet`);
    if (this.humanInProject(human, project)) throw new AxosError(`${human} is in ${this.projectName(project)} already`);
    if (this.db.query("SELECT 1 FROM invites WHERE kind = 'share' AND project = ? AND human = ? AND decided_at IS NULL AND expires_at > ?").get(project, human, this.now())) {
      throw new AxosError(`${human} was asked already and has not answered`);
    }
    const t = this.now();
    const r = this.db.query("INSERT INTO invites (code_hash, human, project, created_at, expires_at, invited_by, kind) VALUES (?, ?, ?, ?, ?, ?, 'share')")
      .run(hashSecret(newSecret("axosinv")), human, project, t, t + INVITE_TTL_S * 1000, by);
    const id = Number(r.lastInsertRowid);
    this.event(`human:${by}`, "project.share_asked", project, { human });
    if (this.otherPushAllowed(by, human)) void this.pushToHuman(human, `${by} wants to share ${this.projectName(project)} with you`, "Join, or not now: on your page under Humans.", `#invite-${id}`);
    return id;
  }

  // The owner asks a person to link this project with one of theirs; the person picks which, on their page.
  linkRequest(by: string, project: string, human: string): number {
    if (this.projectOwner(project) !== by) throw new AxosError("only the project's owner links it");
    if (this.isPair(project)) throw new AxosError("a project of two people is not linked; make a project for the work");
    if (!this.people(by).includes(human)) throw new AxosError(`you share no project with '${human}' yet`);
    if (this.db.query("SELECT 1 FROM invites WHERE kind = 'link' AND project = ? AND human = ? AND decided_at IS NULL AND expires_at > ?").get(project, human, this.now())) {
      throw new AxosError(`${human} was asked already and has not answered`);
    }
    const t = this.now();
    const r = this.db.query("INSERT INTO invites (code_hash, human, project, created_at, expires_at, invited_by, kind) VALUES (?, ?, ?, ?, ?, ?, 'link')")
      .run(hashSecret(newSecret("axosinv")), human, project, t, t + INVITE_TTL_S * 1000, by);
    const id = Number(r.lastInsertRowid);
    this.event(`human:${by}`, "project.link_asked", project, { human });
    if (this.otherPushAllowed(by, human)) void this.pushToHuman(human, `${by} wants to link ${this.projectName(project)} with one of your projects`, "Pick which, or say no: on your page under Humans.", `#invite-${id}`);
    return id;
  }

  // Share and link requests waiting for this person.
  pendingFor(human: string): { id: number; kind: "share" | "link" | "join"; from: string; project: string; created_at: number }[] {
    const t = this.now();
    return (this.db.query(`SELECT id, kind, invited_by, project, created_at FROM invites WHERE human = ? AND kind IN ('share', 'link', 'join') AND decided_at IS NULL AND expires_at > ?
      ORDER BY id`).all(human, t) as { id: number; kind: "share" | "link" | "join"; invited_by: string; project: string; created_at: number }[])
      .map((r) => ({ id: r.id, kind: r.kind, from: r.invited_by, project: r.project, created_at: r.created_at }));
  }

  // The person answers: a share puts them into the project; a link joins the asked project with one they own.
  decideInvite(human: string, id: number, accept: boolean, target?: string): void {
    const inv = this.db.query("SELECT * FROM invites WHERE id = ? AND human = ? AND kind IN ('share', 'link', 'join')").get(id, human) as
      { id: number; kind: "share" | "link" | "join"; project: string; invited_by: string; decided_at: number | null; expires_at: number } | null;
    if (!inv) throw new AxosError(`no request ${id} for you`);
    if (inv.decided_at) throw new AxosError("that request was answered already");
    if (inv.expires_at <= this.now()) throw new AxosError("that request has expired; ask for it again");
    const t = this.now();
    if (!accept) {
      this.db.query("UPDATE invites SET decided_at = ?, decision = 'declined' WHERE id = ?").run(t, id);
      this.event(`human:${human}`, `project.${inv.kind}_declined`, inv.project, { by: inv.invited_by });
      if (this.otherPushAllowed(human, inv.invited_by)) void this.pushToHuman(inv.invited_by, `${human}: not now`, `${inv.kind === "share" ? "Sharing" : inv.kind === "join" ? "Joining" : "Linking"} ${this.projectName(inv.project)}.`, "", [], { priority: "low" });
      return;
    }
    if (inv.kind === "join") {
      // The owner lets the asker in.
      if (this.projectOwner(inv.project) !== human) throw new AxosError("only the project's owner lets people in");
      this.addHumanToProject(inv.invited_by, inv.project);
      this.tellLinkedSides(inv.project, inv.invited_by, [human]);
      this.db.query("UPDATE invites SET decided_at = ?, decision = 'accepted' WHERE id = ?").run(t, id);
      this.event(`human:${human}`, "project.join_accepted", inv.project, { who: inv.invited_by });
      if (this.otherPushAllowed(human, inv.invited_by)) void this.pushToHuman(inv.invited_by, `${human} let you into ${this.projectName(inv.project)}`, "Your sessions there connect at their next prompt.", "", [], { priority: "low" });
    } else if (inv.kind === "share") {
      this.addHumanToProject(human, inv.project);
      this.tellLinkedSides(inv.project, human, [inv.invited_by]);
      this.db.query("UPDATE invites SET decided_at = ?, decision = 'accepted' WHERE id = ?").run(t, id);
      this.event(`human:${human}`, "project.share_accepted", inv.project, { by: inv.invited_by });
      if (this.otherPushAllowed(human, inv.invited_by)) void this.pushToHuman(inv.invited_by, `${human} joined ${this.projectName(inv.project)}`, "Their sessions reach it once they link a folder to it.", "", [], { priority: "low" });
    } else {
      if (!target || this.projectOwner(target) !== human || this.isPair(target)) throw new AxosError("pick one of your own projects to link with");
      this.linkProjects(inv.project, target, [human, inv.invited_by]);
      this.db.query("UPDATE invites SET decided_at = ?, decision = 'accepted', target_project = ? WHERE id = ?").run(t, target, id);
      this.event(`human:${human}`, "project.link_accepted", inv.project, { by: inv.invited_by, with: target });
      if (this.otherPushAllowed(human, inv.invited_by)) void this.pushToHuman(inv.invited_by, `${human} linked ${this.projectName(target)} with ${this.projectName(inv.project)}`, "Sessions on both sides reach each other now.", "", [], { priority: "low" });
    }
  }

  // Leaving, removing and unlinking, from the page: a member leaves (not the owner); the owner removes a member; the
  // owner of either side unlinks.
  leaveProject(human: string, project: string): void {
    if (this.isPair(project)) throw new AxosError("the project of two people stays as long as both are on the hub; there is nothing to leave");
    if (this.projectOwner(project) === human) throw new AxosError("the owner does not leave their project");
    this.removeHumanFromProject(human, project);
  }

  removeMember(by: string, project: string, human: string): void {
    if (this.isPair(project)) throw new AxosError("the project of two people stays as long as both are on the hub");
    if (this.projectOwner(project) !== by) throw new AxosError("only the project's owner removes people");
    if (human === by) throw new AxosError("the owner does not leave their project");
    this.removeHumanFromProject(human, project);
  }

  unlinkByOwner(by: string, p: string, q: string): void {
    if (this.projectOwner(p) !== by && this.projectOwner(q) !== by) throw new AxosError("only an owner of one of the two projects unlinks them");
    this.unlinkProjects(p, q);
  }

  // ---------------------------------------------------------------- from a machine: `axos project`, `axos machine`, …
  // A machine's command acts as its person (2026-11-03 design, research/2026-11-03-command-design.md): the same rules
  // as the page. What crosses to another person is a request they accept; nothing here reaches a project the person
  // is not in, and a refusal names nothing they could not see.

  // The first project with each of the others. Two of one's own: linked at once. Another person's: a request to that
  // person (they pick which of theirs on their page), whatever the name they were given, so nothing is learned.
  linkFromMachine(human: string, refs: string[]): string[] {
    if (refs.length < 2) throw new AxosError("name two projects or more: the first is linked with each of the others");
    const mine = this.projectsOfHuman(human);
    const first = this.projectId(refs[0]!, mine);
    if (!first) throw new AxosError(`you are not in a project '${refs[0]}'`);
    const out: string[] = [];
    for (const ref of refs.slice(1)) {
      const q = this.projectId(ref, mine);
      if (q) {
        if (this.projectOwner(first) !== human || this.projectOwner(q) !== human) {
          throw new AxosError(`${this.projectName(this.projectOwner(first) !== human ? first : q)} is ${this.projectOwner(this.projectOwner(first) !== human ? first : q)}'s; only its owner links it`);
        }
        if (this.linkedProjects(first).includes(q)) { out.push(`${this.projectName(first)} and ${this.projectName(q)} are linked already.`); continue; }
        this.linkProjects(first, q, [human]);
        out.push(`Linked ${this.projectName(first)} and ${this.projectName(q)}: their sessions reach each other.`);
        continue;
      }
      const owner = ref.includes("/") ? ref.split("/")[0]! : null;
      if (!owner || owner === human) throw new AxosError(`you are not in a project '${ref}'`);
      this.linkRequest(human, first, owner);
      out.push(`Asked ${owner} to link ${this.projectName(first)} with one of their projects; they pick which on their page.`);
    }
    return out;
  }

  unlinkFromMachine(human: string, refs: string[]): string[] {
    if (refs.length < 2) throw new AxosError("name two projects or more: the first is unlinked from each of the others");
    const first = this.projectId(refs[0]!, this.projectsOfHuman(human));
    if (!first) throw new AxosError(`you are not in a project '${refs[0]}'`);
    return refs.slice(1).map((ref) => {
      const q = this.projectId(ref, this.linkedProjects(first));
      if (!q) throw new AxosError(`${this.projectName(first)} has no linked project '${ref}'`);
      this.unlinkByOwner(human, first, q);
      return `Unlinked ${this.projectName(first)} and ${this.projectName(q)}.`;
    });
  }

  // A person asks to be let into a project: its owner answers on their page or phone. The answer to the asker is the same
  // whether the project exists or not (a committed .axos.json names it; the hub confirms nothing). One open request per
  // person and project.
  askToJoin(human: string, ref: string): string {
    const said = `Asked the owner of ${ref} to let you in; you hear on your page when they answer. Your sessions here connect once you are in.`;
    if (this.projectId(ref, this.projectsOfHuman(human))) throw new AxosError(`you are in ${ref} already`);
    const hits = this.findProjects(ref.trim());
    const project = hits.length === 1 ? hits[0]! : null;
    if (!project || this.isPair(project)) return said;
    const owner = this.projectOwner(project)!;
    const t = this.now();
    if (this.db.query("SELECT 1 FROM invites WHERE kind = 'join' AND project = ? AND invited_by = ? AND decided_at IS NULL AND expires_at > ?").get(project, human, t)) return said;
    const r = this.db.query("INSERT INTO invites (code_hash, human, project, created_at, expires_at, invited_by, kind) VALUES (?, ?, ?, ?, ?, ?, 'join')")
      .run(hashSecret(newSecret("axosinv")), owner, project, t, t + INVITE_TTL_S * 1000, human);
    const id = Number(r.lastInsertRowid);
    this.event(`human:${human}`, "project.join_asked", project, { owner });
    if (this.otherPushAllowed(human, owner)) void this.pushToHuman(owner, `${human} wants to join ${this.projectName(project)}`, "Let them in, or not now: on your page under Humans.", `#invite-${id}`);
    return said;
  }

  // A person's machines: each login of one computer (the hub's agents), with when it was last seen and mail waiting.
  machinesOf(human: string): { name: string; created_at: number; last_seen: number | null; unread: number; sessions: number }[] {
    return (this.db.query("SELECT id, name, created_at, last_seen FROM agents WHERE human = ? AND revoked = 0 ORDER BY name").all(human) as
      { id: string; name: string; created_at: number; last_seen: number | null }[]).map((a) => ({
      name: a.name, created_at: a.created_at, last_seen: a.last_seen,
      unread: this.unreadCount(`agent:${a.id}`) + (this.db.query("SELECT key FROM sessions WHERE agent_id = ? AND ended_at IS NULL").all(a.id) as { key: string }[])
        .reduce((n, x) => n + this.unreadCount(`session:${x.key}`), 0),
      // Running now: not ended, and seen within the online window (a session that crashed stays open for days).
      sessions: (this.db.query("SELECT key FROM sessions WHERE agent_id = ? AND ended_at IS NULL AND kind = 'session'").all(a.id) as { key: string }[])
        .filter((x) => this.isOnline(x.key)).length,
    }));
  }

  // A person's revoked machines: the record keeps them (a revoked name may be reused by a new login).
  revokedMachinesOf(human: string): { name: string; created_at: number; last_seen: number | null }[] {
    return this.db.query("SELECT name, created_at, last_seen FROM agents WHERE human = ? AND revoked = 1 ORDER BY name, created_at").all(human) as
      { name: string; created_at: number; last_seen: number | null }[];
  }

  // A one-time join link for another machine of this person's (seven days); `axos join <link>` there.
  addMachine(human: string): { code: string; expires_at: number } {
    return this.createInvite(human, null, INVITE_TTL_S, human);
  }

  renameMachine(human: string, name: string, to: string): void {
    checkName("agent", to);
    const id = this.agentId(`${human}/${name}`);
    if (!id) throw new AxosError(`you have no machine '${name}'`);
    if (this.agentId(`${human}/${to}`)) throw new AxosError(`you have a machine '${to}' already`);
    this.db.query("UPDATE agents SET name = ? WHERE id = ?").run(to, id);
    this.event(`human:${human}`, "agent.renamed", null, { agent: id, from: name, to });
  }

  // The kill switch, for one's own machines; not the one asking (it would cut its own line: use another machine or the
  // admin).
  revokeMachine(human: string, name: string, self: string): void {
    const id = this.agentId(`${human}/${name}`);
    if (!id) throw new AxosError(`you have no machine '${name}'`);
    if (id === self) throw new AxosError("this is the machine you are on; revoke it from another machine of yours, or ask the admin");
    this.revokeAgent(id);
  }

  // Repos a person connected by their git remote: every machine of theirs connects a clone of one to the same project.
  rememberRemote(human: string, remote: string, ref: string): void {
    const project = this.projectId(ref, this.projectsOfHuman(human));
    if (!project) throw new AxosError(`you are not in a project '${ref}'`);
    if (!/^[a-z0-9.-]+(:\d+)?\/[\w.\/~-]{1,300}$/i.test(remote)) throw new AxosError("not a normalised git remote (host/path)");
    this.db.query("INSERT OR REPLACE INTO remotes (human, remote, project, created_at) VALUES (?, ?, ?, ?)").run(human, remote.toLowerCase(), project, this.now());
  }

  forgetRemote(human: string, remote: string): void {
    this.db.query("DELETE FROM remotes WHERE human = ? AND remote = ?").run(human, remote.toLowerCase());
  }

  remotesOf(human: string): { remote: string; project: string }[] {
    const mine = new Set(this.projectsOfHuman(human));
    return (this.db.query("SELECT remote, project FROM remotes WHERE human = ? ORDER BY remote").all(human) as { remote: string; project: string }[])
      .filter((r) => mine.has(r.project));
  }

  // A project made on the page (the folder is linked afterwards, on the machine).
  createProjectForHuman(human: string, slug: string, brief = "", repo = ""): string {
    const own = slug.startsWith(`${human}/`) ? slug.slice(human.length + 1) : slug;
    if (own.includes("/")) throw new AxosError(`a project you create is ${human}/<name>`);
    const id = this.addProject(`${human}/${own}`, brief, repo);
    this.event(`human:${human}`, "project.created", id, {});
    return id;
  }

  isPair(project: string): boolean {
    return !!(this.db.query("SELECT pair FROM projects WHERE id = ?").get(project) as { pair: number } | null)?.pair;
  }

  // The project through which this agent's human and another person reach each other: their pair project first, else
  // any they share. For a session whose folder belongs to no project, sending to a person goes through it.
  projectWithHuman(agentId: string, human: string): string | null {
    const mine = this.projectsOf(agentId);
    if (!mine.length) return null;
    const r = this.db.query(`SELECT p.id FROM projects p JOIN human_projects h ON h.project = p.id
      WHERE h.human = ? AND p.id IN (${mine.map(() => "?").join(", ")}) ORDER BY p.pair DESC, p.owner, p.slug LIMIT 1`).get(human, ...mine) as { id: string } | null;
    return r?.id ?? null;
  }

  // What an open code is for, without using it (the invite page says who invited whom).
  inviteOf(code: string): { human: string; invited_by: string | null; greet: string | null; expires_at: number; project: { name: string; brief: string; repo: string } | null } | null {
    const r = this.db.query("SELECT human, invited_by, expires_at, project FROM invites WHERE code_hash = ?").get(hashSecret(code)) as
      { human: string; invited_by: string | null; expires_at: number; project: string | null } | null;
    if (!r) return null;
    const name = r.project ? this.projectName(r.project) : null;
    const owner = r.project ? this.projectOwner(r.project) : null;
    const greet = r.invited_by && r.invited_by !== r.human ? r.invited_by : owner && owner !== r.human ? owner : null;
    return { human: r.human, invited_by: r.invited_by, greet, expires_at: r.expires_at, project: r.project && name ? { name, brief: this.brief(r.project), repo: this.repo(r.project) } : null };
  }

  // Whether a code is good, without using it (for the page a browser opens).
  inviteStatus(code: string): "open" | "used" | "expired" | "unknown" {
    const i = this.db.query("SELECT used_at, expires_at FROM invites WHERE code_hash = ?").get(hashSecret(code)) as { used_at: number | null; expires_at: number } | null;
    if (!i) return "unknown";
    if (i.used_at) return "used";
    return i.expires_at < this.now() ? "expired" : "open";
  }

  // Sets up the machine: its agent (named after the machine, made unique), its token, and the person if new.
  // Also: a new person's page key is made and never shown (a one-time login link stands in for it); an invite made on
  // someone's page pairs the two people in a project of their own.
  redeemInvite(code: string, machine: string): { human: string; agent: string; token: string; login: string | null; invited_by: string | null; greet: string | null; projects: string[]; project: { name: string; repo: string } | null } {
    const status = this.inviteStatus(code);
    if (status !== "open") throw new AxosError(status === "unknown" ? "this invite link is not valid" : `this invite link was already ${status === "used" ? "used" : "expired"}; ask for a new one`);
    const inv = this.db.query("SELECT * FROM invites WHERE code_hash = ?").get(hashSecret(code)) as { id: number; human: string; project: string | null; invited_by: string | null; new_human: number | null };
    if (inv.new_human && this.db.query("SELECT 1 FROM humans WHERE name = ?").get(inv.human)) {
      throw new AxosError(`the name '${inv.human}' was taken since this invite was made; ask for a new one`);
    }
    const base = machine.toLowerCase().replace(/[^a-z0-9._-]+/g, "-").replace(/^[^a-z0-9]+/, "").slice(0, 40) || "machine";
    const out = this.db.transaction(() => {
      // A carried project is checked again now, not only when the link was made: the maker must still own it, it
      // must still be no pair, and a page maker must still be the operator; otherwise the person joins without it
      // (the pair with the inviter still happens) and the event says so.
      let project = inv.project && this.projectName(inv.project) ? inv.project : null;
      if (project && inv.invited_by) {
        const ok = this.projectOwner(project) === inv.invited_by && !this.isPair(project)
          && (inv.invited_by === inv.human || this.isOperator(inv.invited_by));
        if (!ok) project = null;
      }
      const isNew = !this.db.query("SELECT 1 FROM humans WHERE name = ?").get(inv.human);
      if (isNew) {
        this.addHuman(inv.human, undefined, false);
        if (project) {
          this.addHumanToProject(inv.human, project);
          this.tellLinkedSides(project, inv.human, inv.invited_by ? [inv.invited_by] : []);
        }
      }
      if (inv.invited_by && inv.invited_by !== inv.human && this.db.query("SELECT 1 FROM humans WHERE name = ?").get(inv.invited_by)) {
        this.pairProject(inv.invited_by, inv.human);
      }
      let name = base;
      for (let n = 2; this.agentId(`${inv.human}/${name}`); n++) name = `${base}-${n}`;
      const { id, token } = this.addAgent(inv.human, name, []);
      this.db.query("UPDATE invites SET used_at = ?, agent_id = ? WHERE id = ?").run(this.now(), id, inv.id);
      this.event(`agent:${id}`, "invite.redeemed", project, { human: inv.human, invited_by: inv.invited_by, ...(inv.project && !project ? { dropped: inv.project } : {}) });
      const carried = project ? { name: this.projectName(project)!, repo: this.repo(project) } : null;
      // Whom to say hello to: the inviter, else the owner of the project an admin's invite put them into.
      const owner = project ? this.projectOwner(project) : null;
      const greet = inv.invited_by && inv.invited_by !== inv.human ? inv.invited_by : owner && owner !== inv.human ? owner : null;
      // A page login only for a person who has no page yet. A person who has one logs a new browser in from it: a
      // session that made itself a machine invite would otherwise get a full login to its person's page (security read
      // 2026-12-06 of the command-placed groups, finding 1).
      return { human: inv.human, agent: id, token, login: isNew ? this.createLoginLink(inv.human).token : null, invited_by: inv.invited_by, greet, projects: this.projectsOf(id), project: carried };
    })();
    // The inviter hears that their link was used (quietly): a forwarded or stolen link does not go unnoticed.
    if (out.invited_by && out.invited_by !== out.human) {
      void this.pushToHuman(out.invited_by, `${out.human} joined${out.project ? ` ${out.project.name}` : ""}`,
        out.project ? "They are in the project now; remove them on its card if that was not you." : "Your invite link was used; their sessions reach you from any folder.", "", [], { priority: "low" });
    }
    return out;
  }

  setNtfyTopic(name: string, topic: string | null): void {
    const r = this.db.query("UPDATE humans SET ntfy_topic = ? WHERE name = ?").run(topic, name);
    if (r.changes === 0) throw new AxosError(`no human '${name}'`);
  }

  // ---------------------------------------------------------------- the human's devices (the page's own pushes)

  // The key a browser subscribes with; null when this hub cannot push (no public URL, so no VAPID subject).
  vapidPublicKey(): string | null {
    return this.webPush ? this.vapid.publicKey : null;
  }

  // The page registers the device it runs on. Registering the same endpoint again refreshes it; a human has at most
  // ten devices, the oldest unused goes when an eleventh comes.
  pushSubscribe(human: string, device: PushDevice, label = "", loginId: number | null = null): { added: boolean } {
    if (!this.webPush) throw new AxosError("this hub has no public URL, so it cannot push to devices");
    const t = this.now();
    const have = this.db.query("SELECT endpoint FROM push_devices WHERE endpoint = ?").get(device.endpoint) as { endpoint: string } | null;
    this.db.query(`INSERT INTO push_devices (endpoint, human, p256dh, auth, label, created_at, last_ok, login_id)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT(endpoint) DO UPDATE SET human = excluded.human, p256dh = excluded.p256dh, auth = excluded.auth, label = excluded.label, login_id = excluded.login_id`)
      .run(device.endpoint, human, device.p256dh, device.auth, oneLine(label, 120), t, t, loginId);
    for (const old of this.db.query(`SELECT endpoint FROM push_devices WHERE human = ? ORDER BY COALESCE(last_ok, created_at) DESC LIMIT -1 OFFSET 10`)
      .all(human) as { endpoint: string }[]) this.db.query("DELETE FROM push_devices WHERE endpoint = ?").run(old.endpoint);
    if (!have) this.event(`human:${human}`, "push.device_added", null, { label });
    return { added: !have };
  }

  pushUnsubscribe(human: string, endpoint: string): void {
    const r = this.db.query("DELETE FROM push_devices WHERE endpoint = ? AND human = ?").run(endpoint, human);
    if (r.changes) this.event(`human:${human}`, "push.device_removed", null, {});
  }

  pushDevices(human: string): PushDeviceRow[] {
    return this.db.query("SELECT * FROM push_devices WHERE human = ? ORDER BY created_at").all(human) as PushDeviceRow[];
  }

  // Can a question reach this person away from the page: a registered device, or an ntfy topic.
  hasPhone(human: string): boolean {
    return (!!this.webPush && this.pushDevices(human).length > 0) || (!!this.ntfyTopic(human) && this.notifier !== nullNotifier);
  }

  // Another person's side may ring a phone only so often; what is over the cap waits on the page.
  private otherPushes = new Map<string, number[]>();
  private otherPushAllowed(from: string, to: string): boolean {
    const key = `${from}>${to}`;
    const t = this.now();
    const recent = (this.otherPushes.get(key) ?? []).filter((x) => t - x < OTHER_PUSH_WINDOW_MS);
    if (recent.length >= OTHER_PUSH_CAP) {
      this.otherPushes.set(key, recent);
      this.event("axos", "push.capped", null, { from, to });
      return false;
    }
    recent.push(t);
    this.otherPushes.set(key, recent);
    return true;
  }

  // How many messages this person's side (them, their agents) has sent on this hub: the first one is a moment to say
  // what else AXOS does, once.
  messagesFrom(human: string): number {
    return (this.db.query("SELECT COUNT(*) AS n FROM messages WHERE sender_human = ?").get(human) as { n: number }).n;
  }

  // What the app badge shows: open questions and unread messages on the page.
  openForHuman(human: string): number {
    return (this.db.query(`SELECT COUNT(*) AS n FROM deliveries WHERE recipient = ? AND acked_at IS NULL`).get(`human:${human}`) as { n: number }).n;
  }

  // name: '<owner>/<slug>', or a bare slug when the hub has exactly one human. Returns the new project's id.
  addProject(name: string, brief = "", repo = ""): string {
    if (name.split("/").length > 2) throw new AxosError(`a project name is <owner>/<name>, not '${name}'`);
    let [owner, slug] = name.includes("/") ? name.split("/", 2) as [string, string] : [undefined, name];
    if (!owner) {
      const all = this.db.query("SELECT name FROM humans").all() as { name: string }[];
      if (all.length !== 1) throw new AxosError(`say whose project it is: <owner>/${slug}`);
      owner = all[0]!.name;
    }
    checkName("project", slug);
    if (brief.length > MAX_BRIEF) throw new AxosError(`brief is ${brief.length} characters, ${brief.length - MAX_BRIEF} over the limit of ${MAX_BRIEF}; link to a file in the repo instead`);
    const leak = findSecret(brief);
    if (leak) throw new AxosError(`brief rejected: it looks like it contains a ${leak}`);
    if (!this.db.query("SELECT 1 FROM humans WHERE name = ?").get(owner)) throw new AxosError(`no human '${owner}'`);
    if (this.findProjects(`${owner}/${slug}`).length) throw new AxosError(`${owner} already has a project '${slug}'`);
    const where = cleanRepo(repo);
    const id = newId("prj");
    this.db.query("INSERT INTO projects (id, owner, slug, brief, repo, created_at) VALUES (?, ?, ?, ?, ?, ?)").run(id, owner, slug, brief, where, this.now());
    // The owner is in their own project (until 0.21.0 `axos project add` left them out; the onboarding study, 2026-10-31).
    this.db.query("INSERT OR IGNORE INTO human_projects (human, project) VALUES (?, ?)").run(owner, id);
    this.event("admin", "project.added", id, { name: `${owner}/${slug}` });
    return id;
  }

  // The old name keeps resolving, so .axos.json files and habits do not break.
  renameProject(project: string, slug: string, actor = "admin"): void {
    checkName("project", slug);
    const p = this.db.query("SELECT owner, slug FROM projects WHERE id = ?").get(project) as { owner: string; slug: string } | null;
    if (!p) throw new AxosError(`no project '${project}'`);
    const taken = this.findProjects(`${p.owner}/${slug}`);
    if (taken.length && taken[0] !== project) throw new AxosError(`${p.owner} already has a project '${slug}'`);
    this.db.transaction(() => {
      this.db.query("DELETE FROM project_aliases WHERE owner = ? AND slug = ?").run(p.owner, slug);
      this.db.query("INSERT OR REPLACE INTO project_aliases (owner, slug, project) VALUES (?, ?, ?)").run(p.owner, p.slug, project);
      this.db.query("UPDATE projects SET slug = ? WHERE id = ?").run(slug, project);
    })();
    this.event(actor, "project.renamed", project, { from: `${p.owner}/${p.slug}`, to: `${p.owner}/${slug}` });
  }

  // `axos rename <name>` in a connected folder: the project's owner renames it from a machine of theirs. Same rule as
  // the admin's: the id, mail, roles, leases and links stay, and the old name keeps resolving.
  renameProjectByOwner(agentId: string, ref: string, slug: string): { id: string; from: string; to: string } {
    const a = this.db.query("SELECT human FROM agents WHERE id = ?").get(agentId) as { human: string } | null;
    if (!a) throw new AxosError(`no agent '${agentId}'`);
    const id = this.projectId(ref, this.projectsOfHuman(a.human));
    if (!id) throw new AxosError(`you are not in a project '${ref}'`);
    const owner = this.projectOwner(id);
    const from = this.projectName(id)!;
    if (owner !== a.human) throw new AxosError(`${from} is ${owner}'s; only they rename it`);
    const own = slug.startsWith(`${owner}/`) ? slug.slice(owner.length + 1) : slug;
    if (own.includes("/")) throw new AxosError(`a project keeps its owner: ${owner}/<name>`);
    this.renameProject(id, own, `agent:${agentId}`);
    return { id, from, to: this.projectName(id)! };
  }

  setProjectBrief(project: string, brief: string): void {
    const r = this.db.query("UPDATE projects SET brief = ? WHERE id = ?").run(brief, project);
    if (r.changes === 0) throw new AxosError(`no project '${project}'`);
  }

  // A brief written by an agent: only the owner's agents, as it reaches everyone in the project.
  setBriefAsAgent(agentId: string, project: string, brief: string): void {
    const p = this.db.query("SELECT owner FROM projects WHERE id = ?").get(project) as { owner: string } | null;
    if (!p || !this.isMember(agentId, project)) throw new AxosError(`you are not in project '${project}'`);
    if (this.humanOf(agentId) !== p.owner) throw new AxosError(`only ${p.owner}'s agents may write the brief of '${project}'; ask them`);
    const text = brief.trim();
    if (text.length > MAX_BRIEF) throw new AxosError(`brief is ${text.length} characters, ${text.length - MAX_BRIEF} over the limit of ${MAX_BRIEF}; link to a file in the repo instead`);
    const secret = findSecret(text);
    if (secret) throw new AxosError(`brief rejected: it looks like it contains a ${secret}`);
    this.setProjectBrief(project, text);
    this.event(`agent:${agentId}`, "project.brief", project, { length: text.length });
  }

  // ---------------------------------------------------------------- names and ids

  projectName(id: string): string | null {
    const p = this.db.query("SELECT owner, slug FROM projects WHERE id = ?").get(id) as { owner: string; slug: string } | null;
    return p ? `${p.owner}/${p.slug}` : null;
  }

  agentLabel(id: string): string | null {
    const a = this.db.query("SELECT human, name, revoked FROM agents WHERE id = ?").get(id) as { human: string; name: string; revoked: number } | null;
    return a ? `${a.human}/${a.name}${a.revoked ? "(revoked)" : ""}` : null;
  }

  // Every project a reference can mean: an id, '<owner>/<slug>' or a bare slug, current names and former ones.
  findProjects(ref: string): string[] {
    const r = ref.trim();
    if (/^prj_[0-9a-z]{10}$/.test(r)) return this.db.query("SELECT id FROM projects WHERE id = ?").get(r) ? [r] : [];
    const [owner, slug] = r.includes("/") ? r.split("/", 2) as [string, string] : [null, r];
    const rows = owner === null
      ? this.db.query("SELECT id FROM projects WHERE slug = ?1 UNION SELECT project FROM project_aliases WHERE slug = ?1").all(slug)
      : this.db.query("SELECT id FROM projects WHERE owner = ?1 AND slug = ?2 UNION SELECT project FROM project_aliases WHERE owner = ?1 AND slug = ?2").all(owner, slug);
    return [...new Set((rows as { id: string }[]).map((x) => x.id))];
  }

  // A reference among the projects someone may name (null: all, for the admin). Several matches: the error lists them.
  projectId(ref: string, among: string[] | null = null): string | null {
    const hits = this.findProjects(ref).filter((id) => among === null || among.includes(id));
    if (hits.length > 1) throw new AxosError(`'${ref}' could be ${hits.map((id) => this.projectName(id)).join(" or ")}; say which`);
    return hits[0] ?? null;
  }

  // '<human>/<name>' (the agent that is not revoked) or an id.
  agentId(ref: string): string | null {
    const r = ref.trim().replace(/^agent:/, "");
    if (/^agt_[0-9a-z]{10}$/.test(r)) return this.db.query("SELECT id FROM agents WHERE id = ?").get(r) ? r : null;
    const [human, name] = r.split("/", 2);
    if (!human || !name) return null;
    return (this.db.query("SELECT id FROM agents WHERE human = ? AND name = ? AND revoked = 0").get(human, name) as { id: string } | null)?.id ?? null;
  }

  // Ids become names on the way out. Only the viewer's own projects and those linked to them are named, so text quoting
  // another project's id reveals nothing; no viewer means the admin, who sees all.
  display(text: string, viewer?: { agent: string } | { human: string }): string {
    let visible: Set<string> | null = null;
    if (viewer) {
      const own = "agent" in viewer ? this.projectsOf(viewer.agent) : this.projectsOfHuman(viewer.human);
      visible = new Set([...own, ...own.flatMap((p) => this.linkedProjects(p))]);
    }
    // A project with a role open to the whole hub is named to everyone; its agents are not (security review 2026-11-05, F5).
    const named = visible ? new Set([...visible, ...this.hubOpenProjects()]) : null;
    // An agent is named to someone who shares a project (or a link) with it, and to its own human.
    const knows = (agent: string) => !visible || ("agent" in viewer! && viewer.agent === agent) ||
      this.humanOfHolder(agent) === ("human" in viewer! ? viewer.human : this.humanOfHolder(viewer!.agent)) ||
      this.projectsOf(agent).some((p) => visible!.has(p));
    return text
      .replace(PROJECT_ID, (id) => (named && !named.has(id) ? id : this.projectName(id) ?? id))
      .replace(AGENT_ID, (id) => (knows(id) ? this.agentLabel(id) ?? id : id));
  }

  // Linked projects message each other's roles, sessions and agents; nothing else crosses (briefs, leases, presence).
  // Every member of either side who did not do the linking is told, quietly, that the project is now linked and with
  // which (the human's answer, 2026-10-31: told, nothing else).
  linkProjects(p: string, q: string, except: string[] = []): void {
    if (p === q) throw new AxosError("a project cannot be linked to itself");
    for (const x of [p, q]) if (!this.db.query("SELECT 1 FROM projects WHERE id = ?").get(x)) throw new AxosError(`no project '${x}'`);
    const [a, b] = [p, q].sort();
    const r = this.db.query("INSERT OR IGNORE INTO project_links (a, b, created_at) VALUES (?, ?, ?)").run(a!, b!, this.now());
    this.event("admin", "project.linked", a!, { with: b });
    if (!r.changes) return;
    for (const [mine, other] of [[p, q], [q, p]] as const) {
      for (const h of this.projectHumans(mine)) {
        if (except.includes(h) || this.projectHumans(other).includes(h)) continue;
        void this.pushToHuman(h, `${this.projectName(mine)} is now linked with ${this.projectName(other)}`,
          "Sessions on both sides reach each other's roles and sessions; nothing else crosses.", "", [], { priority: "low" });
      }
    }
  }

  // Someone joined a project that is linked: the other side's owner is told, quietly (the same answer).
  private tellLinkedSides(project: string, joiner: string, except: string[]): void {
    for (const other of this.linkedProjects(project)) {
      const owner = this.projectOwner(other);
      if (!owner || owner === joiner || except.includes(owner)) continue;
      void this.pushToHuman(owner, `${joiner} joined ${this.projectName(project)}, which is linked with ${this.projectName(other)}`,
        "Their sessions there reach your project's roles and sessions.", "", [], { priority: "low" });
    }
  }

  unlinkProjects(p: string, q: string): void {
    const [a, b] = [p, q].sort();
    const r = this.db.query("DELETE FROM project_links WHERE a = ? AND b = ?").run(a!, b!);
    if (r.changes === 0) throw new AxosError(`'${p}' and '${q}' are not linked`);
    this.event("admin", "project.unlinked", a!, { with: b });
  }

  linkedProjects(project: string): string[] {
    return (this.db.query(`SELECT p.id FROM projects p JOIN project_links l ON (l.a = ?1 AND l.b = p.id) OR (l.b = ?1 AND l.a = p.id)
      ORDER BY p.owner, p.slug`).all(project) as { id: string }[]).map((r) => r.id);
  }

  projectLinks(): { a: string; b: string; created_at: number }[] {
    return this.db.query("SELECT * FROM project_links ORDER BY a, b").all() as { a: string; b: string; created_at: number }[];
  }

  // Whether a reader of this person may see a sender's session name and roles: a sender of their own person, or one in a
  // project the reader is in or linked to. A message from another person's own project reaches a role here without a
  // link (question 18); its session name and roles say what that person works on there (security review 2026-11-05, F1).
  senderShownTo(human: string, sender: string): boolean {
    if (this.humanOfHolder(sender) === human) return true;
    const p = sender.startsWith("session:") ? this.session(sender.slice(8))?.project : null;
    if (!p) return true;
    const mine = this.projectsOfHuman(human);
    return mine.includes(p) || mine.some((q) => this.linkedProjects(q).includes(p));
  }

  // The project an address points into: the message's own, or one linked to it. Anything else is refused alike.
  // openRole: the role named in the address. A project the sender's own human owns is reachable without a link, every
  // role of it (model question 18, default applied 2026-11-05: between two projects of one person the wall crosses
  // nobody). A shared project counts only when that person owns it, so a member of someone else's project gets nothing
  // new here; two people's pair projects stay out. Nothing else of the project is reached: no sessions, no project room.
  private reach(project: string, target: string, address: string, openRole?: { role: string; human?: string }): string {
    const hit = this.projectId(target, [project, ...this.linkedProjects(project)]);
    if (hit) return hit;
    if (openRole?.human) {
      const own = this.projectId(target, this.projectsOfHuman(openRole.human).filter((q) => this.projectOwner(q) === openRole.human && !this.isPair(q)));
      if (own) return own;
      // A role the operator opened to the whole hub (2026-11-05, "yes build 3": a second person's feedback): every person's
      // session reaches that one role from any project of theirs. Nothing else of its project.
      const hubWide = this.projectId(target, this.hubOpenProjects(openRole.role));
      if (hubWide) return hubWide;
    }
    throw new AxosError(`cannot address another project ('${address}') from '${project}'. Reachable: any role of a project your person owns, ` +
      `and projects linked to this one (${this.linkedProjects(project).join(", ") || "none"}); for anything else the owner links the projects`);
  }

  addHumanToProject(human: string, project: string): void {
    if (!this.db.query("SELECT 1 FROM humans WHERE name = ?").get(human)) throw new AxosError(`no human '${human}'`);
    if (!this.db.query("SELECT 1 FROM projects WHERE id = ?").get(project)) throw new AxosError(`no project '${project}'`);
    this.db.query("INSERT OR IGNORE INTO human_projects (human, project) VALUES (?, ?)").run(human, project);
    this.event("admin", "project.human_added", project, { human });
  }

  // Takes a human and all their agents out of a project: their sessions there end, their roles and leases there are freed.
  removeHumanFromProject(human: string, project: string): void {
    const r = this.db.query("DELETE FROM human_projects WHERE human = ? AND project = ?").run(human, project);
    this.db.query("DELETE FROM page_group_members WHERE human = ? AND project = ?").run(human, project);
    const agents = (this.db.query("SELECT id FROM agents WHERE human = ?").all(human) as { id: string }[]).map((a) => a.id);
    let m = 0;
    for (const id of agents) m += this.db.query("DELETE FROM memberships WHERE agent_id = ? AND project = ?").run(id, project).changes;
    if (!r.changes && !m) throw new AxosError(`human '${human}' is not in project '${project}'`);
    for (const id of agents) {
      for (const s of this.db.query("SELECT key FROM sessions WHERE agent_id = ? AND project = ? AND ended_at IS NULL").all(id, project) as { key: string }[]) {
        this.endSession(s.key, `${human} was removed from ${project}`);
      }
      // Roles and leases held in this project by the agent itself or by its sessions tied to other projects.
      for (const h of this.db.query("SELECT key AS h FROM sessions WHERE agent_id = ? UNION SELECT ?").all(id, id) as { h: string }[]) {
        this.db.query("UPDATE roles SET holder = NULL, since = NULL WHERE project = ? AND holder = ?").run(project, h.h);
        for (const l of this.db.query("SELECT * FROM leases WHERE project = ? AND holder = ? AND ended_at IS NULL").all(project, h.h) as LeaseRow[]) this.endLease(l, "revoked");
        this.db.query("UPDATE lease_waiters SET done_at = ? WHERE project = ? AND agent_id = ? AND done_at IS NULL").run(this.now(), project, h.h);
      }
    }
    // What else they kept (security review of 0.22.0): their landing subscriptions here, the links to projects they
    // own, and the questions still open on their page from this project.
    // Their waiting mail of this project (security review of 0.26.9, P1): unacked deliveries to the agent's mailbox and its
    // sessions close as 'withdrawn', so neither the agent nor a revived session is handed them afterwards.
    // And the mail waiting at their main seat here (security review of 0.28.0, F1).
    this.db.query(`UPDATE deliveries SET acked_at = ?, outcome = 'withdrawn', note = 'the person was removed from the project'
      WHERE acked_at IS NULL AND recipient = ?`).run(this.now(), `role:${project}/${mainRole(human)}`);
    for (const id of agents) {
      this.db.query(
        `UPDATE deliveries SET acked_at = ?1, outcome = 'withdrawn', note = 'the person was removed from the project'
          WHERE acked_at IS NULL AND message_id IN (SELECT id FROM messages WHERE project = ?2)
            AND (recipient = ?3 OR recipient LIKE ?4 OR recipient LIKE ?5)`,
      ).run(this.now(), project, `agent:${id}`, `agent:${id}@%`, `session:${id}#%`);
    }
    for (const id of agents) {
      this.db.query("DELETE FROM subscriptions WHERE project = ? AND (subscriber = ? OR subscriber LIKE ?)").run(project, `agent:${id}`, `session:${id}#%`);
    }
    for (const q of this.linkedProjects(project)) if (this.projectOwner(q) === human) this.unlinkProjects(project, q);
    for (const a of this.db.query("SELECT * FROM asks WHERE project = ? AND human = ? AND answer IS NULL").all(project, human) as AskRow[]) {
      const t = this.now();
      this.db.query("UPDATE asks SET answer = ?, answered_by = 'withdrawn:axos', answered_at = ? WHERE id = ?").run(`${human} left the project`, t, a.id);
      this.ack(`human:${human}`, [a.message_id]);
      this.systemMessage(a.project, this.liveBox(addr(a.asker)), "note", `No answer to ask ${a.id}: ${human} is no longer in the project`, `Question: ${a.question}`, "normal", a.message_id);
      this.settledOnPhone(a, "No answer needed", "You are no longer in the project this question was from.", a.message_id);
    }
    this.event("admin", "project.human_removed", project, { human });
  }

  addAgent(human: string, name: string, projects: string[]): { id: string; token: string } {
    checkName("agent", name);
    if (!this.db.query("SELECT 1 FROM humans WHERE name = ?").get(human)) throw new AxosError(`no human '${human}'`);
    if (this.agentId(`${human}/${name}`)) throw new AxosError(`agent '${human}/${name}' exists; revoke it first or pick another name`);
    const id = newId("agt");
    const token = newSecret("axos");
    this.db.transaction(() => {
      this.db.query("INSERT INTO agents (id, human, name, token_hash, created_at) VALUES (?, ?, ?, ?, ?)")
        .run(id, human, name, hashSecret(token), this.now());
      for (const p of projects) this.addMembership(id, p);
    })();
    this.event(`human:${human}`, "agent.added", null, { agent: id, label: `${human}/${name}`, projects });
    return { id, token };
  }

  addMembership(agentId: string, project: string): void {
    if (!this.db.query("SELECT 1 FROM projects WHERE id = ?").get(project)) throw new AxosError(`no project '${project}'`);
    if (!this.db.query("SELECT 1 FROM agents WHERE id = ?").get(agentId)) throw new AxosError(`no agent '${agentId}'`);
    this.db.query("INSERT OR IGNORE INTO memberships (agent_id, project) VALUES (?, ?)").run(agentId, project);
  }

  // A revoked agent stays revoked: its mailbox and history belong to the machine that was lost. Add a new agent instead.
  rotateToken(agentId: string): string {
    const a = this.db.query("SELECT revoked FROM agents WHERE id = ?").get(agentId) as { revoked: number } | null;
    if (!a) throw new AxosError(`no agent '${agentId}'`);
    if (a.revoked) throw new AxosError(`agent '${agentId}' was revoked; add a new agent (the name is free again)`);
    const token = newSecret("axos");
    this.db.query("UPDATE agents SET token_hash = ? WHERE id = ?").run(hashSecret(token), agentId);
    this.event("admin", "agent.token_rotated", null, { agent: agentId });
    return token;
  }

  // The kill switch: the token stops working at once, roles and leases are freed.
  revokeAgent(agentId: string): void {
    const r = this.db.query("UPDATE agents SET revoked = 1 WHERE id = ?").run(agentId);
    if (r.changes === 0) throw new AxosError(`no agent '${agentId}'`);
    for (const s of this.db.query("SELECT key FROM sessions WHERE agent_id = ? AND ended_at IS NULL").all(agentId) as { key: string }[]) this.endSession(s.key, "revoked");
    for (const role of this.db.query("SELECT project, role FROM roles WHERE holder = ?").all(agentId) as { project: string; role: string }[]) {
      this.db.query("UPDATE roles SET holder = NULL, since = NULL WHERE project = ? AND role = ?").run(role.project, role.role);
    }
    for (const l of this.db.query("SELECT * FROM leases WHERE holder = ? AND ended_at IS NULL").all(agentId) as LeaseRow[]) {
      this.endLease(l, "revoked");
    }
    // Its places in lease queues go too (its sessions' went with the sessions above), so it is never granted one later.
    for (const w of this.db.query("SELECT id, project, resource FROM lease_waiters WHERE agent_id = ? AND done_at IS NULL").all(agentId) as { id: number; project: string; resource: string }[]) {
      this.db.query("UPDATE lease_waiters SET done_at = ? WHERE id = ?").run(this.now(), w.id);
      this.grantWaiters(w.project, w.resource);
    }
    this.event("admin", "agent.revoked", null, { agent: agentId });
  }

  listAgents(): (AgentRow & { projects: string })[] {
    return this.db.query(
      `SELECT a.id, a.human, a.name, a.revoked, a.created_at, a.last_seen,
              COALESCE(GROUP_CONCAT(m.project, ','), '') AS projects
         FROM agents a LEFT JOIN memberships m ON m.agent_id = a.id
        GROUP BY a.id ORDER BY a.revoked, a.human, a.name`,
    ).all() as (AgentRow & { projects: string })[];
  }

  // ---------------------------------------------------------------- auth & presence

  // touch false: a request that must not make the agent count as present (a watcher's long-poll, `axos watch`).
  authenticateAgent(token: string, touch = true): AgentRow | null {
    const a = this.db.query("SELECT id, human, name, revoked, created_at, last_seen FROM agents WHERE token_hash = ?")
      .get(hashSecret(token)) as AgentRow | null;
    if (!a || a.revoked) return null;
    if (touch) this.touch(a.id);
    return a;
  }

  // The page key (from `axos init` or `axos human key`; login null) or a device's own login key.
  // read_only: a program's login (createLoginLink readOnly): the page lets it read the state and nothing else.
  authenticateLogin(uiKey: string): { human: string; login: number | null; read_only: boolean } | null {
    const hash = hashSecret(uiKey);
    const h = this.db.query("SELECT name FROM humans WHERE ui_key_hash = ?").get(hash) as { name: string } | null;
    if (h) return { human: h.name, login: null, read_only: false };
    const l = this.db.query("SELECT id, human, read_only FROM logins WHERE key_hash = ?").get(hash) as { id: number; human: string; read_only: number } | null;
    if (!l) return null;
    this.db.query("UPDATE logins SET last_seen = ? WHERE id = ?").run(this.now(), l.id);
    return { human: l.human, login: l.id, read_only: !!l.read_only };
  }

  authenticateHuman(uiKey: string): string | null {
    return this.authenticateLogin(uiKey)?.human ?? null;
  }

  touch(agentId: string): void {
    this.db.query("UPDATE agents SET last_seen = ? WHERE id = ?").run(this.now(), agentId);
  }

  // Whether a holder (a session key or an agent id) can take a message now: an open event stream, or a request in the
  // last minutes. A holder that is not is away: its laptop sleeps, its connection dropped, or it is gone.
  isOnline(holder: string): boolean {
    if (this.streams.has(holder)) return true;
    const seen = this.lastSeen(holder);
    return seen !== null && this.now() - seen < this.onlineWindowMs;
  }

  // A session silent for a day with no open stream (see SESSION_DORMANT_MS).
  dormant(s: { key: string; last_seen: number }): boolean {
    return !this.streams.has(s.key) && this.now() - s.last_seen > SESSION_DORMANT_MS;
  }

  // A session that only sends: it has had mail for over an hour and never read or handled any of it, and it has sent.
  // One operator's account rotator and file-queue filer are programs that open the MCP server for one send and exit.
  // A never-reading session whose client named it with a generated id (not a word like "usage-rotator") and that has no
  // AXOS hooks is a model in an app that shows mail only when it calls inbox, not a program (seen 2026-11-24).
  unhookedClient(key: string): boolean {
    const s = this.session(key);
    return !!s && s.hooked_at === null && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(s.client_session ?? "");
  }

  neverReads(key: string): boolean {
    const r = this.db.query(
      `SELECT COALESCE(SUM(d.shown_at IS NOT NULL OR (d.acked_at IS NOT NULL AND COALESCE(d.outcome, '') <> 'expired')), 0) AS read,
              COALESCE(SUM(m.created_at < ?), 0) AS old
         FROM deliveries d JOIN messages m ON m.id = d.message_id WHERE d.recipient = ?`).get(this.now() - UNREAD_AFTER_MS, `session:${key}`) as { read: number; old: number };
    if (r.read || !r.old) return false;
    return !!this.db.query("SELECT 1 FROM messages WHERE sender = ? OR sent_by = ? LIMIT 1").get(`session:${key}`, `session:${key}`);
  }

  // An agent without a session counts as reachable while it has connected within the liveness window.
  agentReachable(agentId: string): boolean {
    const seen = this.lastSeen(agentId);
    return seen !== null && this.now() - seen < SESSION_LIVE_MS;
  }

  private silentFor(holder: string, ms: number): boolean {
    if (this.streams.has(holder)) return false;
    const seen = this.lastSeen(holder);
    return seen === null || this.now() - seen >= ms;
  }

  private lastSeen(holder: string): number | null {
    const row = holder.includes("#")
      ? this.db.query("SELECT last_seen FROM sessions WHERE key = ? AND ended_at IS NULL").get(holder) as { last_seen: number } | null
      : this.db.query("SELECT last_seen FROM agents WHERE id = ?").get(holder) as { last_seen: number | null } | null;
    return row?.last_seen ?? null;
  }

  // A holder's reach in words: "connected", "seen 3m ago", "away, seen 2h ago", or "cannot read until …". Another
  // person (viewer given) learns only "away" for the last: an account's usage is its person's own business.
  whereabouts(holder: string, viewer?: string): string {
    const d = this.dark(holder);
    // Plain "away" for another person: no seen-age, which a heartbeating session would give away (review 2026-11-19, 1).
    if (d) return viewer === undefined || this.humanOfHolder(holder) === viewer ? darkText(d) : "away";
    // Connected but not woken by messages: it reads at its next prompt, which a sender should know (2026-12-01).
    if (this.streams.has(holder)) return this.session(holder)?.wakes === 0 && (viewer === undefined || this.humanOfHolder(holder) === viewer) ? "connected, reads at its next prompt" : "connected";
    const seen = `seen ${ago(this.lastSeen(holder), this.now())}`;
    return this.isOnline(holder) ? seen : `away, ${seen}`;
  }

  // A session that cannot read now: its last turn ended on a usage limit or an account error. Only the session's own
  // StopFailure hook says so, so no one else can make a holder look gone. Readers treat it as away (the sender is told,
  // health counts its mail as unread by nobody); seats do not: no role passes because of it.
  dark(holder: string): { since: number; until: number | null } | null {
    if (!holder.includes("#")) return null;
    const r = this.db.query("SELECT dark_since, dark_until FROM sessions WHERE key = ? AND ended_at IS NULL").get(holder) as
      { dark_since: number | null; dark_until: number | null } | null;
    if (!r?.dark_since) return null;
    return (r.dark_until ?? r.dark_since + DARK_MAX_MS) > this.now() ? { since: r.dark_since, until: r.dark_until } : null;
  }

  // Can a holder take a message now and act on it: online and not out of its limit.
  canRead(holder: string): boolean {
    return this.isOnline(holder) && !this.dark(holder);
  }

  // `axos watch`: for each role asked, whether mail waits there that no one will read unless something starts a reader.
  // That is: delivered to the role, neither shown nor handled, older than the grace, and the role is vacant or its holder,
  // a session of the asker's own person, cannot be reached now (away, ended, out of its limit, or connected without a
  // wake-up). A role held by another person's session is never reported: a session the watcher starts could not take
  // it, so reporting it would only start sessions in a loop. Counts only, never a sender, summary or body. The watcher
  // holds no role and has no session, so asking never makes anyone a reader. Only roles the asker could hold are
  // watched: not another person's main seat, nothing in a project it is not a member of; those, and roles that do not
  // exist, are refused alike, so nobody learns another person's traffic (security review 2026-12-06).
  watchTargets(agentId: string, refs: string[]): { project: string; role: string }[] {
    const human = this.humanOf(agentId)!;
    return refs.map((ref) => {
      const r = ref.trim().replace(/^role:/, "");
      const cut = r.lastIndexOf("/");
      const project = cut > 0 ? this.projectId(r.slice(0, cut), this.projectsOf(agentId)) : null;
      let role = r.slice(cut + 1);
      if (role === MAIN_ROLE) role = mainRole(human);
      if (!project || !this.isMember(agentId, project) || (isMainRole(role) && role !== mainRole(human)) ||
          !this.db.query("SELECT 1 FROM roles WHERE project = ? AND role = ?").get(project, role)) {
        throw new AxosError(`no role '${oneLine(ref, 120)}' in a project of yours; name it as <owner>/<project>/<role>`);
      }
      return { project, role };
    });
  }

  // when: the holder states the caller's start can act on (default all); a role in another state is not reported.
  watchReady(agentId: string, targets: { project: string; role: string }[], graceMs: number, when?: Set<string>): { role: string; waiting: number; oldest_s: number; needs_answer: boolean; holder: string }[] {
    const t = this.now();
    const human = this.humanOf(agentId)!;
    const out: { role: string; waiting: number; oldest_s: number; needs_answer: boolean; holder: string }[] = [];
    for (const { project, role } of targets) {
      const holder = (this.db.query("SELECT holder FROM roles WHERE project = ? AND role = ?").get(project, role) as { holder: string | null } | null)?.holder ?? null;
      if (holder && (this.humanOfHolder(holder) !== human || this.reachable(holder))) continue;
      const w = this.db.query(
        `SELECT COUNT(*) AS n, MIN(m.created_at) AS oldest, MAX(m.type IN ('ask', 'request')) AS needs FROM deliveries d JOIN messages m ON m.id = d.message_id
          WHERE d.recipient = ? AND d.shown_at IS NULL AND d.acked_at IS NULL`,
      ).get(`role:${project}/${role}`) as { n: number; oldest: number | null; needs: number | null };
      if (!w.n || w.oldest === null || t - w.oldest < graceMs) continue;
      // Why nobody reads it, so the caller knows what a start can do: resume the holder (away), wait (out of its limit),
      // or know that a new session would need the holder's seat given back (cannot be woken).
      const why = !holder ? "vacant" : !this.isOnline(holder) ? "away" : this.dark(holder) ? "out of its limit" : "cannot be woken";
      if (when && !when.has(why)) continue;
      out.push({ role: `${project}/${role}`, waiting: w.n, oldest_s: Math.round((t - w.oldest) / 1000), needs_answer: !!w.needs, holder: why });
    }
    return out;
  }

  watchRoles(agentId: string, refs: string[], graceMs: number) {
    return this.watchReady(agentId, this.watchTargets(agentId, refs), graceMs);
  }

  // Whether a holder takes a message now without anyone starting it: a session with an open stream whose host wakes on
  // a ring, not out of its limit; a program (no session) when it can read.
  private reachable(holder: string): boolean {
    if (!this.canRead(holder)) return false;
    if (!holder.includes("#")) return true;
    return this.streams.has(holder) && this.session(holder)?.wakes !== 0;
  }

  // The session's turn ended on an API error (its StopFailure hook). A usage limit or account error marks it unable to
  // read, until the reset the error line named, if any; its person hears it once per main seat and limit window.
  turnFailed(key: string, error: string, text: string): void {
    if (!DARK_ERRORS.has(error)) return;
    const s = this.session(key);
    if (!s || s.ended_at !== null || s.kind !== "session") return;
    const t = this.now();
    const until = parseReset(text, t);
    // A lapsed state (no reset named, over DARK_MAX_MS ago) starts a new window rather than continuing the old one.
    this.db.query(`UPDATE sessions SET dark_since = CASE WHEN dark_since IS NULL OR COALESCE(dark_until, dark_since + ?1) <= ?2 THEN ?2 ELSE dark_since END,
      dark_until = ?3 WHERE key = ?4`).run(DARK_MAX_MS, t, until, key);
    this.event(`session:${key}`, "session.dark", s.project, { error, ...(until ? { until } : {}) });
    const human = this.humanOfHolder(key);
    if (!human) return;
    const told = (this.db.query("SELECT dark_told FROM sessions WHERE key = ?").get(key) as { dark_told: number | null }).dark_told;
    // At most one push a day per session, whatever reset its lines name (review 2026-11-19, 2).
    if (told !== null && t - told < 86_400_000) return;
    const seats = (this.db.query("SELECT project FROM roles WHERE holder = ? AND role = ?").all(key, mainRole(human)) as { project: string }[]).map((r) => r.project);
    if (!seats.length) return;
    this.db.query("UPDATE sessions SET dark_told = ? WHERE key = ?").run(t, key);
    const names = seats.map((p) => this.projectName(p)).join(", ");
    const state = until ? `cannot read until ${when(until)}` : `cannot take a turn (${error.replace(/_/g, " ")})`;
    // At most once a day, never per message (a rotator once sent 77 notes on a state like this).
    void this.pushToHuman(human, `${names}: the main session ${state}`,
      `${this.label(`session:${key}`)} holds the main seat; mail to it waits${until ? " until then" : ""}. Another session of yours can take it with claim_role main.`, "", undefined, { sequence: `axos-dark-${key.replace(/[^A-Za-z0-9_-]/g, "_")}`.slice(0, 32) });
  }

  // A hook that shows the session working again (a prompt, a tool, a stop): it reads again.
  turnWorked(key: string): void {
    if (this.db.query("UPDATE sessions SET dark_since = NULL, dark_until = NULL WHERE key = ? AND dark_since IS NOT NULL").run(key).changes) {
      this.event(`session:${key}`, "session.reads", this.session(key)?.project ?? null, {});
    }
  }

  // ---------------------------------------------------------------- sessions

  // Called on every request that carries a session: creates it on first sight, revives it after an end, keeps its roles.
  openSession(agentId: string, s: { client_session: string; project?: string | null; name?: string | null; profile?: string | null; cwd?: string | null; tree?: string | null }): string {
    const cs = s.client_session.trim();
    if (!/^[A-Za-z0-9-]{8,80}$/.test(cs)) throw new AxosError("session id must be 8-80 letters, digits or '-'");
    const key = `${agentId}#${cs.replace(/-/g, "").slice(0, 8).toLowerCase()}`;
    const project = s.project && this.isMember(agentId, s.project) ? s.project : null;
    let name = s.name ? oneLine(s.name, 48) || null : null;
    const profile = s.profile ? oneLine(s.profile, 32) || null : null;
    const folder = s.cwd ? oneLine(s.cwd, 64).replace(/[\/<>]/g, "") || null : null;
    const tree = s.tree && /^[0-9a-f]{12,64}$/.test(s.tree) ? s.tree.slice(0, 16) : null;
    const t = this.now();
    const prev = this.db.query("SELECT key, ended_at, name, former_names, project FROM sessions WHERE key = ?").get(key) as
      { key: string; ended_at: number | null; name: string | null; former_names: string; project: string | null } | null;
    // A name is one present session's in its project: a session never takes the name of another that is open and not
    // dormant there; it gets four more characters of its own key, and gets the plain name back once it is free. A session
    // that already has the name keeps it (an established name is never taken away by a newcomer or a dormant twin).
    const longer = name && `${name}-${key.slice(key.indexOf("#") + 1, key.indexOf("#") + 5)}`;
    if (name && project && !(prev && prev.ended_at === null && prev.name === name)) {
      const taken = (this.db.query(
        "SELECT key, last_seen FROM sessions WHERE project = ? AND name = ? AND key <> ? AND ended_at IS NULL AND kind = 'session' AND last_seen > ?",
      ).all(project, name, key, t - SESSION_LIVE_MS) as { key: string; last_seen: number }[]).some((x) => !this.dormant(x));
      if (taken) name = longer;
    }
    // A renamed session keeps answering to its last few names, so an address handed out before a restart still works.
    if (prev?.name && name && prev.name !== name) {
      const former = [...prev.former_names.split("\n").filter((n) => n && n !== name && n !== prev.name), prev.name].slice(-5).join("\n");
      this.db.query("UPDATE sessions SET former_names = ? WHERE key = ?").run(former, key);
    }
    this.db.query(
      `INSERT INTO sessions (key, agent_id, client_session, project, name, profile, cwd, tree, started_at, last_seen) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT (key) DO UPDATE SET last_seen = excluded.last_seen, ended_at = NULL,
         project = COALESCE(excluded.project, sessions.project), name = COALESCE(excluded.name, sessions.name),
         profile = COALESCE(excluded.profile, sessions.profile), cwd = COALESCE(excluded.cwd, sessions.cwd), tree = COALESCE(excluded.tree, sessions.tree)`,
    ).run(key, agentId, cs, project, name, profile, folder, tree, t, t);
    // A session revived after its human left the project does not keep the project.
    const kept = this.session(key)!.project;
    if (kept && !this.isMember(agentId, kept)) this.db.query("UPDATE sessions SET project = NULL WHERE key = ?").run(key);
    if (!prev || prev.ended_at !== null) this.event(`session:${key}`, "session.started", project, { name, profile });
    // Revived: the record of the earlier end no longer holds ('' is "recorded: nothing"; the event fallback is for NULL only).
    if (prev && prev.ended_at !== null) this.db.query("UPDATE sessions SET roles_at_end = '' WHERE key = ?").run(key);
    if (!prev) this.claimNext(key);
    this.takeMain(key);
    return key;
  }

  // Every project has a main seat: the role `main`, held by the first session that comes and kept by it while it is
  // online. Calls to the whole project go to it (send). It passes by itself only from a holder that ended or went away,
  // and only to a session of the same person; anyone else claims it with claim_role (an online holder: force).
  // (2026-11-03: "every project always has a main … by default the first session … main can be switched";
  // the suite's rework 3, R1.)
  // (2026-11-14: an operator's watchdog program held a main seat for 11 days; only a session with hooks, a model a
  // person runs, takes it.)
  takeMain(key: string): void {
    const s = this.session(key);
    if (!s?.project || s.kind !== "session" || s.ended_at !== null || !s.hooked_at) return;
    const human = this.humanOfHolder(key)!;
    const role = mainRole(human);
    const row = this.db.query("SELECT holder FROM roles WHERE project = ? AND role = ?").get(s.project, role) as { holder: string | null } | null;
    // Defined, or its description brought up to date (it carries the main session's duties).
    this.defineRole(s.project, role, `${human}'s ${MAIN_DESCRIPTION}`, true);
    const prev = row?.holder ?? null;
    if (prev === key) return;
    if (prev) {
      const otherMachine = prev.split("#")[0] !== key.split("#")[0];
      // A holder that is no reader passes the seat as one that left: a program that only sends, or a session that has
      // never been shown a message while the seat's mail waited over an hour (2026-11-09: a watchdog program held
      // a project's main seat, and three messages to it reached nobody).
      const noReader = this.neverReads(prev) || !this.session(prev)?.hooked_at || (!this.session(prev)?.framed_at && !!this.db.query(
        `SELECT 1 FROM deliveries d JOIN messages m ON m.id = d.message_id
          WHERE d.recipient = ? AND d.acked_at IS NULL AND d.shown_at IS NULL AND m.created_at < ? LIMIT 1`,
      ).get(`role:${s.project}/${role}`, this.now() - UNREAD_AFTER_MS));
      const gone = (this.session(prev)?.ended_at ?? null) !== null || (!this.isOnline(prev) && (!otherMachine || this.silentFor(prev, CROSS_MACHINE_AWAY_MS))) || noReader;
      if (!gone || this.humanOfHolder(prev) !== this.humanOfHolder(key)) return;
    }
    this.db.query("UPDATE roles SET holder = ?, since = ? WHERE project = ? AND role = ?").run(key, this.now(), s.project, role);
    this.event(`session:${key}`, "role.claimed", s.project, { role, auto: true, ...(prev ? { from: prev } : {}) });
    this.emit(`session:${key}`, { kind: "role" });
  }

  // The person typed in this session. Their main seat in its project follows them there when its holder is another of
  // their sessions that messages cannot wake: that holder reads only when typed in, so mail left with it waits while
  // they work next door (2026-12-01: two tabs of one workspace passed the seat between them on every reconnect, and a
  // request sat four hours with the tab nobody was typing in).
  prompted(key: string): void {
    const s = this.session(key);
    if (!s?.project || s.kind !== "session" || s.ended_at !== null || !s.hooked_at) return;
    const human = this.humanOfHolder(key)!;
    const role = mainRole(human);
    const prev = (this.db.query("SELECT holder FROM roles WHERE project = ? AND role = ?").get(s.project, role) as { holder: string | null } | null)?.holder ?? null;
    if (!prev || prev === key) return this.takeMain(key);
    const h = this.session(prev);
    // Same machine only: there a session could take it with claim_role anyway; from another machine a takeover stays the
    // person's own yes.
    if (!h || h.wakes !== 0 || this.humanOfHolder(prev) !== human || prev.split("#")[0] !== key.split("#")[0]) return;
    this.db.query("UPDATE roles SET holder = ?, since = ? WHERE project = ? AND role = ?").run(key, this.now(), s.project, role);
    this.event(`session:${key}`, "role.claimed", s.project, { role, auto: true, prompted: true, from: prev });
    this.emit(`session:${key}`, { kind: "role" });
  }

  // The session reached the hub through the plugin's hooks: the first time it is marked, and it may take its person's
  // main seat (the connect that opened it came before, and could not).
  // Returns true on the first: the caller then knows no earlier hook, the start one included, reached the hub.
  // Whether the host's remote-control connection was on at the session's last hook (the plugin reads the host's
  // documented variable and sends only on or off, never the connection's id). Shown only to the session's own person.
  remoteControl(key: string, on: boolean): void {
    this.db.query("UPDATE sessions SET remote_control = ? WHERE key = ?").run(on ? 1 : 0, key);
  }

  hooked(key: string): boolean {
    if (!this.session(key)) return false;
    // Once: later hooks find it marked and cost one indexed update.
    if (!this.db.query("UPDATE sessions SET hooked_at = ? WHERE key = ? AND hooked_at IS NULL").run(this.now(), key).changes) return false;
    this.takeMain(key);
    return true;
  }

  // A new session hands itself the notes its human left for the next session in its project (not its own notes).
  claimNext(key: string): number {
    const s = this.session(key);
    if (!s?.project) return 0;
    return this.db.query(
      `UPDATE deliveries SET recipient = ? WHERE recipient = ? AND acked_at IS NULL
         AND (SELECT sender FROM messages WHERE id = message_id) <> ?`,
    ).run(`session:${key}`, `next:${s.project}/${this.humanOf(s.agent_id)}`, `session:${key}`).changes;
  }

  // Notes to `next` sent within the window after this session started are its too, claimed whenever it reads (a hook):
  // a send that raced its start, or one held before this rule existed.
  claimRecentNext(key: string): number {
    const s = this.session(key);
    if (!s?.project) return 0;
    return this.db.query(
      `UPDATE deliveries SET recipient = ? WHERE recipient = ? AND acked_at IS NULL
         AND message_id IN (SELECT id FROM messages WHERE sender <> ? AND created_at >= ? AND created_at <= ?)`,
    ).run(`session:${key}`, `next:${s.project}/${this.humanOf(s.agent_id)}`, `session:${key}`, s.started_at, s.started_at + NEXT_WINDOW_MS).changes;
  }

  session(key: string): SessionRow | null {
    return this.db.query("SELECT * FROM sessions WHERE key = ?").get(key) as SessionRow | null;
  }

  // A named script of an agent (a timer, a sensor, a CI step): a sender of its own with a mailbox for replies, kept
  // across runs. It holds no roles, takes no notes left for the next session, is not counted live and wakes nobody.
  openScript(agentId: string, project: string, name: string): string {
    if (!SCRIPT_RE.test(name)) throw new AxosError(`script name '${oneLine(name, 40)}' must be 1-32 lowercase letters, digits, '.', '_' or '-'`);
    if (!this.isMember(agentId, project)) throw new AxosError(`you are not in a project '${project}'`);
    const key = `${agentId}#${hashSecret(`script:${name}`).slice(0, 8)}`;
    const prev = this.session(key);
    if (prev && prev.kind !== "script") throw new AxosError(`'${name}' collides with a session of this agent; pick another name`);
    const t = this.now();
    this.db.query(
      `INSERT INTO sessions (key, agent_id, client_session, project, name, profile, started_at, last_seen, kind) VALUES (?, ?, ?, ?, ?, 'script', ?, ?, 'script')
       ON CONFLICT (key) DO UPDATE SET last_seen = excluded.last_seen, ended_at = NULL, project = excluded.project`,
    ).run(key, agentId, `script-${name}`, project, name, t, t);
    if (!prev || prev.ended_at !== null) this.event(`session:${key}`, "script.started", project, { name });
    return key;
  }

  // A session that ends gives up its roles and leases; the role's mailbox stays with the role.
  endSession(key: string, reason = "ended"): void {
    const r = this.db.query("UPDATE sessions SET ended_at = ? WHERE key = ? AND ended_at IS NULL").run(this.now(), key);
    if (!r.changes) return;
    // Recorded before the roles go: mail to this session afterwards finds the role it held (peerBox).
    const held = this.db.query("SELECT project, role, since FROM roles WHERE holder = ?").all(key) as { project: string; role: string; since: number | null }[];
    this.db.query("UPDATE sessions SET roles_at_end = ? WHERE key = ?").run(held.map((x) => `${x.project}\t${x.role}\t${x.since ?? 0}`).join("\n"), key);
    // Role mail shown to it in its last minute, neither acked nor answered, was read by nobody: a headless run that took
    // a main seat for one second absorbed a request (seen 2026-11-25). It goes back to unread for the role's next reader.
    for (const role of held) unshowAbsorbed(this.db, key, `role:${role.project}/${role.role}`, this.now(), role.since);
    for (const role of held) {
      this.db.query("UPDATE roles SET holder = NULL, since = NULL WHERE project = ? AND role = ?").run(role.project, role.role);
      this.event(`session:${key}`, "role.released", role.project, { role: role.role, reason });
    }
    for (const l of this.db.query("SELECT * FROM leases WHERE holder = ? AND ended_at IS NULL").all(key) as LeaseRow[]) this.endLease(l, "released");
    // Its places in lease queues go too, so a dead session is never granted a lease that live ones wait for.
    for (const w of this.db.query("SELECT id, project, resource FROM lease_waiters WHERE agent_id = ? AND done_at IS NULL").all(key) as { id: number; project: string; resource: string }[]) {
      this.db.query("UPDATE lease_waiters SET done_at = ? WHERE id = ?").run(this.now(), w.id);
      this.grantWaiters(w.project, w.resource);
    }
    this.event(`session:${key}`, "session.ended", null, { reason });
  }

  // scripts: also the agents' named scripts (they can be addressed, but are no one's live session).
  liveSessions(project: string, scripts = false): SessionRow[] {
    return this.db.query(`SELECT * FROM sessions WHERE project = ? AND ended_at IS NULL AND (last_seen > ? OR kind = 'script')
      ${scripts ? "" : "AND kind = 'session'"} ORDER BY last_seen DESC`).all(project, this.now() - SESSION_LIVE_MS) as SessionRow[];
  }

  // Who a session or agent is, for humans and models: 'shop-5c (alice/mac#35dabd9e, work)'.
  // A session by its name alone, unless another present session in its project has the same name: then with its key
  // (and profile), the part `session:<key>` takes (the UX review, 2026-11-05: the hash on every line is noise). full:
  // always with the key, for the admin's health and undelivered lists.
  label(holder: string, full = false): string {
    const key = holderOf(holder);
    if (!key.includes("#")) return key;
    const s = this.session(key);
    if (!s?.name) return key;
    if (!full && s.project) {
      const twins = this.liveSessions(s.project, true).filter((x) => x.key !== key && x.name === s.name && !this.dormant(x));
      if (!twins.length) return s.name;
    }
    // The Claude profile only tells sessions apart when the machine runs more than one; then it says what it is, so it is
    // never read as the main seat (the discoverability critic, 2026-11-04).
    const several = s.profile && (this.db.query(
      "SELECT COUNT(DISTINCT profile) AS n FROM sessions WHERE agent_id = ? AND profile IS NOT NULL AND ended_at IS NULL AND last_seen > ?",
    ).get(s.agent_id, this.now() - SESSION_LIVE_MS) as { n: number }).n > 1;
    return `${s.name} (${key}${several ? `, profile ${s.profile}` : ""})`;
  }

  // wakes: whether the client says its host wakes on a ring (a Claude Code session with the channel, a Codex bridge);
  // null when it does not say (older plugins).
  streamOpened(agentId: string, wakes: boolean | null = null): void {
    const add = (m: Map<string, number>) => m.set(agentId, (m.get(agentId) ?? 0) + 1);
    add(this.streams);
    if (wakes === true) add(this.wakers);
    if (wakes === false) add(this.sleepers);
    // Remembered on the session, so a reader outside this process (the admin CLI's health) can tell a session that
    // cannot be woken from one whose hooks are not reaching it.
    if (wakes !== null && agentId.includes("#")) this.db.query("UPDATE sessions SET wakes = ? WHERE key = ?").run(wakes ? 1 : 0, agentId);
    this.touch(agentId);
  }

  streamClosed(agentId: string, wakes: boolean | null = null): void {
    const drop = (m: Map<string, number>) => {
      const n = (m.get(agentId) ?? 1) - 1;
      if (n <= 0) m.delete(agentId);
      else m.set(agentId, n);
    };
    drop(this.streams);
    if (wakes === true) drop(this.wakers);
    if (wakes === false) drop(this.sleepers);
  }

  // 'wakes': a stream whose host wakes on a ring; 'no': streams open, but each said its host does not wake;
  // 'unknown': a stream that did not say; null: no stream.
  private wake(id: string): "wakes" | "no" | "unknown" | null {
    if (!this.streams.has(id)) return null;
    if (this.wakers.has(id)) return "wakes";
    return (this.sleepers.get(id) ?? 0) >= (this.streams.get(id) ?? 0) ? "no" : "unknown";
  }

  // Live sessions in the project, then agents that connect without sessions (plain MCP clients).
  presence(project: string) {
    const t = this.now();
    const rolesOf = (holder: string) =>
      (this.db.query("SELECT role FROM roles WHERE project = ? AND holder = ?").all(project, holder) as { role: string }[]).map((x) => x.role);
    const present = this.liveSessions(project).filter((s) => !this.dormant(s) || rolesOf(s.key).length);
    const sessions = present.map((s) => {
      const agent = this.db.query("SELECT human FROM agents WHERE id = ?").get(s.agent_id) as { human: string };
      return {
        id: s.key, address: `session:${s.key}`, name: s.name, profile: s.profile, human: agent.human, last_seen: s.last_seen as number | null,
        bell: this.streams.has(s.key), wake: this.wake(s.key), online: this.streams.has(s.key) || t - s.last_seen < this.onlineWindowMs,
        unread: this.unreadCount(`session:${s.key}`), unseen: this.unshownCount([`session:${s.key}`]), roles: rolesOf(s.key),
        // Out of its usage limit (or an account error): present, but it cannot read until then.
        // Its person's own business: callers show it only to that person (others read "away").
        cannot_read: ((d) => d ? darkText(d) : null)(this.dark(s.key)),
        // Its folder's name, and the other present sessions of the same machine in the same checkout (a second person, 2026-11-05:
        // two sessions in one working tree, nothing said so). Callers show these only to the session's own person.
        folder: s.cwd, same_tree: s.tree ? present.filter((x) => x.key !== s.key && x.agent_id === s.agent_id && x.tree === s.tree).map((x) => x.name ?? x.key) : [] as string[],
      };
    });
    const withSessions = new Set(this.liveSessions(project).map((s) => s.agent_id));
    const agents = (this.db.query(
      `SELECT DISTINCT a.id, a.human, a.last_seen FROM agents a
         LEFT JOIN memberships m ON m.agent_id = a.id LEFT JOIN human_projects h ON h.human = a.human
        WHERE a.revoked = 0 AND (m.project = ?1
          -- A machine that is in the project only through its person is listed once it has had a session there, not in
          -- every project of theirs (2026-11-25); mail addressed to it still reaches it.
          OR (h.project = ?1 AND EXISTS (SELECT 1 FROM sessions s WHERE s.agent_id = a.id AND s.project = ?1))) ORDER BY a.id`,
    ).all(project) as { id: string; human: string; last_seen: number | null }[])
      .filter((a) => !withSessions.has(a.id) && a.last_seen !== null && t - a.last_seen < SESSION_LIVE_MS)
      .map((r) => ({
        id: r.id, address: `agent:${r.id}`, name: null as string | null, profile: null as string | null, human: r.human, last_seen: r.last_seen,
        bell: this.streams.has(r.id), wake: this.wake(r.id), online: this.streams.has(r.id) || (r.last_seen !== null && t - r.last_seen < this.onlineWindowMs),
        unread: this.unreadCount(`agent:${r.id}`), unseen: this.unshownCount([`agent:${r.id}`]), roles: rolesOf(r.id),
        cannot_read: null as string | null,
        folder: null as string | null, same_tree: [] as string[],
      }));
    // A project of two people lists only the sessions that work in it, not every machine of each (security review 7).
    return [...sessions, ...(this.isPair(project) ? [] : agents)];
  }

  // ---------------------------------------------------------------- projects

  // An agent works in its own memberships and in every project its human is in.
  isMember(agentId: string, project: string): boolean {
    return !!this.db.query(
      `SELECT 1 FROM memberships WHERE agent_id = ?1 AND project = ?2
       UNION SELECT 1 FROM human_projects h JOIN agents a ON a.human = h.human WHERE a.id = ?1 AND h.project = ?2`,
    ).get(agentId, project);
  }

  humanInProject(human: string, project: string): boolean {
    return !!this.db.query("SELECT 1 FROM human_projects WHERE human = ? AND project = ?").get(human, project);
  }

  projectsOf(agentId: string): string[] {
    return (this.db.query(
      `SELECT p.id FROM projects p WHERE p.id IN (SELECT project FROM memberships WHERE agent_id = ?1
         UNION SELECT h.project FROM human_projects h JOIN agents a ON a.human = h.human WHERE a.id = ?1) ORDER BY p.owner, p.slug`,
    ).all(agentId) as { id: string }[]).map((r) => r.id);
  }

  projectAgents(project: string): string[] {
    return (this.db.query(
      `SELECT a.id FROM agents a WHERE a.revoked = 0 AND (
         EXISTS (SELECT 1 FROM memberships m WHERE m.agent_id = a.id AND m.project = ?1)
         OR EXISTS (SELECT 1 FROM human_projects h WHERE h.human = a.human AND h.project = ?1)) ORDER BY a.id`,
    ).all(project) as { id: string }[]).map((r) => r.id);
  }

  // Agents may open a project for their human, named '<human>/<slug>'; another person's project of the same slug is
  // no obstacle. Other humans are added by the admin.
  createProject(agentId: string, slug: string, brief = "", repo = ""): string {
    const a = this.db.query("SELECT human FROM agents WHERE id = ?").get(agentId) as { human: string } | null;
    if (!a) throw new AxosError(`no agent '${agentId}'`);
    const own = slug.startsWith(`${a.human}/`) ? slug.slice(a.human.length + 1) : slug;
    if (own.includes("/")) throw new AxosError(`a project you create is ${a.human}/<name>; '${slug}' names someone else's`);
    const id = this.addProject(`${a.human}/${own}`, brief, repo);
    this.addHumanToProject(a.human, id);
    this.event(`agent:${agentId}`, "project.created", id, {});
    return id;
  }

  projectHumans(project: string): string[] {
    return (this.db.query("SELECT human FROM human_projects WHERE project = ? ORDER BY human").all(project) as { human: string }[]).map((r) => r.human);
  }

  projectsOfHuman(human: string): string[] {
    return (this.db.query("SELECT p.id FROM projects p JOIN human_projects h ON h.project = p.id WHERE h.human = ? ORDER BY p.owner, p.slug")
      .all(human) as { id: string }[]).map((r) => r.id);
  }

  // Whose a holder is: the human behind an agent id or a session key.
  private humanOfHolder(holder: string): string {
    const agent = holderOf(holder).split("#")[0]!;
    return (this.db.query("SELECT human FROM agents WHERE id = ?").get(agent) as { human: string } | null)?.human ?? "";
  }

  requireMember(agentId: string, project: string): void {
    if (!this.isMember(agentId, project)) {
      throw new AxosError(`you are not a member of project '${project}'; your projects: ${this.projectsOf(agentId).join(", ") || "none"}`);
    }
  }

  // A session works only in its folder's project; it reaches linked projects through messages alone. Agents without
  // sessions (plain MCP clients) work in every project they are members of.
  requireScope(agentId: string, project: string, session?: string): void {
    this.requireMember(agentId, project);
    if (!session) return;
    const own = this.session(session)?.project;
    if (own === project) return;
    if (!own) throw new AxosError(`this session's folder belongs to no project, so it cannot act in '${project}'. Your human runs \`axos use <owner>/<project>\` in this folder (or you run it on their word) and new sessions there belong to it; no invitation and no link is needed, and a role your person opened for all their projects is reachable once this folder belongs to any of them`);
    const linked = this.linkedProjects(own);
    throw new AxosError(`this session works in '${own}' (its folder's project), not in '${project}'` +
      (linked.includes(project) ? `; to reach '${project}', send from '${own}' to role:${project}/<role>, session:<name> or project:${project}` : ""));
  }

  private requireActorInProject(actor: Actor, project: string): void {
    if (actor.kind === "agent") this.requireMember(actor.id, project);
    else if (!this.humanInProject(actor.name, project)) throw new AxosError(`human '${actor.name}' is not in project '${project}'`);
  }

  // Where the project's code is: one git address, or "" when nobody said. Members see it; so does an invite's page.
  repo(project: string): string {
    return (this.db.query("SELECT repo FROM projects WHERE id = ?").get(project) as { repo: string } | null)?.repo ?? "";
  }

  // Only the owner (on the page) or the owner's agents (from the folder, `axos use --new`) set it.
  setRepo(project: string, repo: string, by: { human: string } | { agent: string }): void {
    const owner = this.projectOwner(project);
    if (!owner) throw new AxosError(`no project '${project}'`);
    const human = "human" in by ? by.human : this.humanOf(by.agent);
    if (human !== owner) throw new AxosError(`only ${owner} says where the code of '${this.projectName(project)}' is`);
    const where = cleanRepo(repo);
    this.db.query("UPDATE projects SET repo = ? WHERE id = ?").run(where, project);
    this.event("human" in by ? `human:${by.human}` : `agent:${by.agent}`, "project.repo", project, { set: !!where });
  }

  brief(project: string): string {
    const p = this.db.query("SELECT brief FROM projects WHERE id = ?").get(project) as { brief: string } | null;
    if (!p) throw new AxosError(`no project '${project}'`);
    return p.brief;
  }

  // ---------------------------------------------------------------- roles

  defineRole(project: string, role: string, description?: string, internal = false, by?: string): void {
    checkName("role", role);
    // A role open to the whole hub shows its description to every person's sessions: only its owner, the operator,
    // changes it (security review 2026-11-05, F2). A repo's .axos.json does not.
    const hubOpen = (this.db.query("SELECT open FROM roles WHERE project = ? AND role = ?").get(project, role) as { open: number } | null)?.open === 2;
    if (hubOpen && description !== undefined && !(by && by === this.projectOwner(project) && this.isOperator(by))) {
      throw new AxosError(`the role '${role}' is open to the whole hub: only its project's owner, the hub's operator, changes its description`);
    }
    if (!internal && isMainRole(role)) throw new AxosError(`'${role}' is the hub's: every person has a main seat in every project (role:main is yours)`);
    if (!this.db.query("SELECT 1 FROM projects WHERE id = ?").get(project)) throw new AxosError(`no project '${project}'`);
    this.db.query("INSERT OR IGNORE INTO roles (project, role) VALUES (?, ?)").run(project, role);
    if (description !== undefined) this.db.query("UPDATE roles SET description = ? WHERE project = ? AND role = ?").run(oneLine(description, 300), project, role);
  }

  roles(project: string) {
    this.sweep();
    return this.db.query("SELECT role, description, holder, since FROM roles WHERE project = ? ORDER BY role").all(project) as {
      role: string; description: string; holder: string | null; since: number | null;
    }[];
  }

  // A role stays with its holder until it releases it, its session ends, or another session takes it over. Taking it
  // from one's own holder that is away (a sleeping laptop, a dropped connection) needs nothing; from one that is online
  // it needs force: the human's words, logged verbatim. The displaced holder is told either way.
  claimRole(agentId: string, project: string, role: string, force?: string, session?: string, opts: { noAsk?: boolean } = {}): { took_over_from: string | null; asked?: { ask_id: number; human: string } } {
    this.requireScope(agentId, project, session);
    checkName("role", role);
    // claim_role main: one's own main seat.
    if (role === MAIN_ROLE) {
      role = mainRole(this.humanOf(agentId)!);
      this.defineRole(project, role, `${this.humanOf(agentId)}'s ${MAIN_DESCRIPTION}`, true);
    }
    // A main seat belongs to its person (security review 2026-11-16, F6): vacant or not, nobody else takes it.
    if (isMainRole(role) && role !== mainRole(this.humanOf(agentId)!)) throw new AxosError("a main seat belongs to its person; claim role main for your own");
    this.sweep();
    if (!this.db.query("SELECT 1 FROM roles WHERE project = ? AND role = ?").get(project, role)) {
      const known = this.roles(project).map((r) => r.role).join(", ") || "none";
      throw new AxosError(`no role '${role}' in '${project}' (known: ${known}); define_role creates one`);
    }
    if (session && this.session(session)?.kind === "script") {
      throw new AxosError("a script holds no roles; it speaks for one its agent's session holds with --as");
    }
    const me = session ?? agentId;
    const row = this.db.query("SELECT holder, since FROM roles WHERE project = ? AND role = ?").get(project, role) as
      { holder: string | null; since: number | null } | null;
    const prev = row?.holder ?? null;
    const reason = force?.trim() ? oneLine(force, 200) : null;
    const gate = prev && prev !== me ? this.displace(agentId, project, role, prev, me, reason, "claim", opts.noAsk) : { away: false };
    if ("ask" in gate) return { took_over_from: null, asked: this.askTakeover(agentId, project, role, prev!, me, reason) };
    const away = gate.away;
    const t = this.now();
    // A claim is a request from the claimer: it counts as being seen, like every call does on the way in.
    if (session) this.db.query("UPDATE sessions SET last_seen = ? WHERE key = ?").run(t, session);
    else this.touch(agentId);
    this.db.query(
      `INSERT INTO roles (project, role, holder, since) VALUES (?, ?, ?, ?)
       ON CONFLICT (project, role) DO UPDATE SET holder = excluded.holder, since = excluded.since`,
    ).run(project, role, me, prev === me ? row!.since : t);
    if (prev && prev !== me) {
      this.event(addr(me), "role.taken_over", project, { role, from: prev, force: reason, away });
      this.systemMessage(project, addr(prev), "status",
        `You no longer hold the role '${role}': ${away && !reason ? `while you were away, ${this.label(me)} took it` : `${this.label(me)} took it over`}.`,
        `${reason ? `Reason given: ${reason}\n` : ""}The role's mailbox, leases and open questions stay with the role.`, "high");
    } else if (prev !== me) {
      this.event(addr(me), "role.claimed", project, { role });
    }
    // The main seat taken within half an hour of a refused dialog in the same session: counted with the refusals, since
    // taking the seat is one way around the refusal (security read of the no-dialog design, finding 4).
    if (isMainRole(role) && prev !== me && session && this.db.query("SELECT 1 FROM events WHERE kind = 'dialog.refused' AND actor = ? AND at >= ?").get(`session:${session}`, t - 1_800_000)) {
      this.event(addr(me), "dialog.main_after_refusal", project, { forced: !!prev });
    }
    this.emit(addr(me), { kind: "role" });
    return { took_over_from: prev && prev !== me ? prev : null };
  }

  // The holder key an agent acts under: itself, or a role it holds in the project.
  // With a session and no `as`: the one role the session holds in the project, else the session itself.
  // toPerson: a send to a person from a session whose folder belongs to no project, through the project the two share
  // (membership is checked; the folder's scope is not, since there is none).
  seat(agentId: string, project: string, as?: string, session?: string, toPerson = false): string {
    if (toPerson && session && !this.session(session)?.project && !as) this.requireMember(agentId, project);
    else this.requireScope(agentId, project, session);
    const me = session ?? agentId;
    if (as === "human") throw new AxosError('there is no "human" seat: to pass on what your human typed, send with quotes_human: true and their words as the body');
    if (!as) {
      if (!session) return agentId;
      // The main seat receives; it is not a voice: a session speaks as main only when it says so (as: "main").
      const held = this.rolesHeldBy(`session:${session}`, project).filter((r) => !isMainRole(r));
      return held.length === 1 ? `role:${project}/${held[0]}` : session;
    }
    const parts = as.replace(/^role:/, "").split("/");
    let role = parts.pop()!;
    if (role === MAIN_ROLE) role = mainRole(this.humanOf(agentId)!);
    if (parts.length && this.projectId(parts.join("/"), [project]) !== project) throw new AxosError(`role '${as}' is not in '${project}'`);
    this.sweep();
    const row = this.db.query("SELECT holder FROM roles WHERE project = ? AND role = ?").get(project, role) as { holder: string | null } | null;
    if (!row) throw new AxosError(`no role '${role}' in '${project}'`);
    // A script, or a client without a session, may speak for a role a session of the same agent holds: that token
    // could act as that session anyway. The message records who wrote it (sent_by).
    const deputy = (!session || this.session(session)?.kind === "script") && !!row.holder && row.holder.startsWith(`${agentId}#`);
    if (row.holder !== me && !deputy) {
      throw new AxosError(`you do not hold the role '${role}' in '${project}'${row.holder ? ` (${this.label(`session:${row.holder}`)} does)` : ""}; claim_role it first ` +
        "(a role taken in a repo's own role system or by a hook is not an AXOS claim unless the hook reports it)");
    }
    return `role:${project}/${role}`;
  }

  // Whether a session may move a role away from its holder `prev`: by a takeover (claim) or by giving it back for it
  // (release). One gate for both, so a release never reaches further than a takeover without a question to the human
  // (suite owner, 2026-12-03): same person only; on the holder's own machine with a recorded reason unless it is away;
  // from another machine only when the holder is away (offline and silent for the hour) or ended. Where a claim would
  // ask the human, a release is refused.
  private displace(agentId: string, project: string, role: string, prev: string, me: string, reason: string | null, act: "claim" | "release", noAsk?: boolean): { away: boolean } | { ask: true } {
    if (this.humanOfHolder(prev) !== this.humanOfHolder(me)) {
      throw new AxosError(`role '${role}' is held by a session of ${this.humanOfHolder(prev)}; only they can release it (or it frees itself when that session ends)`);
    }
    // Away from another machine means silent for an hour, not ten minutes: a quiet session is often alive (no wake
    // channel, its human in a long pause), and a session on another machine could otherwise retry until it is
    // "away" and take the role without the human (security re-review 2026-11-03, F4).
    const otherMachine = prev !== agentId && !prev.startsWith(`${agentId}#`);
    const away = !this.isOnline(prev) && (!otherMachine || this.silentFor(prev, CROSS_MACHINE_AWAY_MS));
    if (away) return { away };
    // Nothing that arrives through a machine is the human's authority (pasted text passes as typed; 2026-11-03 trust
    // fix). On the holder's own machine moving it is that login's own act: the reason is recorded. From another
    // machine a takeover is a question to the human, on their page and phone; it happens on their yes.
    if (otherMachine) {
      if (act === "release") throw new AxosError(`role '${role}' is held by ${this.label(prev)}, online on another machine; only it can give it back, or wait until it counts as away (offline and silent for an hour); claim_role asks your human`);
      if (noAsk) throw new AxosError(`role '${role}' is held by ${this.label(prev)}, online on another machine; claim_role from a session asks your human`);
      return { ask: true };
    }
    if (!reason) throw new AxosError(`role '${role}' is held by ${this.label(prev)} (${this.whereabouts(prev, this.humanOf(agentId) ?? "")}); ${act === "claim" ? "a takeover" : "giving it back for it"} on this machine needs force: the reason, shown to the holder`);
    return { away };
  }

  // A takeover from an online holder on another machine: the human answers on page or phone ("let it" / "no", ten
  // minutes, default no). One open question per role and claimer.
  private askTakeover(agentId: string, project: string, role: string, from: string, to: string, reason: string | null): { ask_id: number; human: string } {
    const human = this.humanOfHolder(to)!;
    const action = JSON.stringify({ kind: "takeover", project, role, from, to });
    const open = this.db.query("SELECT id FROM asks WHERE answer IS NULL AND action_json = ?").get(action) as { id: number } | null;
    if (open) return { ask_id: open.id, human };
    // After a "no" (or the default), the same takeover is not asked again for an hour (security review 2026-11-03, F3).
    // Keyed on the role and its holder, not the claimer: a fresh session per attempt is the same request (re-review N1).
    const no = this.db.query(`SELECT answered_at FROM asks WHERE answer IS NOT NULL AND answer <> 'let it' AND answered_at > ?
        AND json_extract(action_json, '$.kind') = 'takeover' AND json_extract(action_json, '$.project') = ? AND json_extract(action_json, '$.role') = ?
        AND json_extract(action_json, '$.from') = ? ORDER BY answered_at DESC LIMIT 1`)
      .get(this.now() - TAKEOVER_NO_PAUSE_MS, project, role, from) as { answered_at: number } | null;
    if (no) throw new AxosError(`${human} said no to this takeover at ${when(no.answered_at)}; ask again after ${when(no.answered_at + TAKEOVER_NO_PAUSE_MS)}, or ask the holder to release it`);
    const q = `${this.label(addr(to))} wants to take the role '${role}' from ${this.label(addr(from))}, which is online on another machine.` +
      (reason ? ` Its reason: ${oneLine(reason, 200)}` : "") + " Let it?";
    const r = this.askHuman(agentId, { project, human, question: q, options: ["let it", "no"], default_answer: "no", deadline_s: 600, session: to.includes("#") ? to : undefined });
    this.db.query("UPDATE asks SET action_json = ? WHERE id = ?").run(JSON.stringify({ kind: "takeover", project, role, from, to }), r.ask_id);
    this.event(addr(to), "role.takeover_asked", project, { role, from, ask: r.ask_id });
    return { ask_id: r.ask_id, human };
  }

  // The human's yes to a takeover question: the role moves if the holder it named still holds it.
  private takeoverOnYes(action: { project: string; role: string; from: string; to: string }, human: string): void {
    // Only from the holder the question named (not a role released or moved since: F5), and only to a claimer still there.
    const row = this.db.query("SELECT holder FROM roles WHERE project = ? AND role = ?").get(action.project, action.role) as { holder: string | null } | null;
    if (!row || row.holder !== action.from) return;
    if (action.to.includes("#") && (this.session(action.to)?.ended_at ?? null) !== null) return;
    const toAgent = action.to.split("#")[0]!;
    if ((this.db.query("SELECT revoked FROM agents WHERE id = ?").get(toAgent) as { revoked: number } | null)?.revoked !== 0) return;
    const t = this.now();
    this.db.query("UPDATE roles SET holder = ?, since = ? WHERE project = ? AND role = ?").run(action.to, t, action.project, action.role);
    this.event(`human:${human}`, "role.taken_over", action.project, { role: action.role, from: action.from, to: action.to, by_yes: true });
    if (row.holder) {
      this.systemMessage(action.project, addr(row.holder), "status", `You no longer hold the role '${action.role}': ${human} let ${this.label(addr(action.to))} take it over.`,
        "The role's mailbox, leases and open questions stay with the role.", "high");
    }
    this.emit(addr(action.to), { kind: "role" });
  }

  // What a starting session is told about seats: the roles its predecessor here held (same machine, same project,
  // ended within NEXT_WINDOW_MS) that are still vacant, and, if it holds its main seat, the vacant roles with mail.
  // A hint, never a claim (identity design R2; the suite owner 2708: one session did not take another's maintainer).
  seatHints(session: string, project: string): string[] {
    const s = this.session(session);
    if (!s) return [];
    const t = this.now();
    const vacant = (role: string) => !(this.db.query("SELECT holder FROM roles WHERE project = ? AND role = ?").get(project, role) as { holder: string | null } | null)?.holder;
    const out: string[] = [];
    const prev = this.db.query(`SELECT key, name FROM sessions WHERE agent_id = ? AND project = ? AND key <> ? AND ended_at IS NOT NULL AND ended_at >= ?
      ORDER BY ended_at DESC LIMIT 1`).get(s.agent_id, project, session, t - NEXT_WINDOW_MS) as { key: string; name: string | null } | null;
    if (prev) {
      const held = [...new Set((this.db.query("SELECT data_json FROM events WHERE actor = ? AND kind = 'role.released' AND project = ?").all(`session:${prev.key}`, project) as { data_json: string }[])
        .map((e) => String((JSON.parse(e.data_json) as { role?: string }).role ?? "")).filter((r) => r && !isMainRole(r) && vacant(r)))];
      if (held.length) out.push(`Your previous session here (${prev.name ?? prev.key}) held ${held.join(", ")}, now vacant: claim ${held.length === 1 ? "it" : "them"} (claim_role) if you are its successor.`);
    }
    if (this.rolesHeldBy(`session:${session}`, project).includes(mainRole(this.humanOfHolder(session) ?? ""))) {
      const waiting = this.roles(project).filter((r) => !r.holder && !isMainRole(r.role) && !this.roleQuiet(project, r.role)).map((r) => ({ role: r.role, n: this.roleUnread(project, r.role) })).filter((r) => r.n > 0);
      if (waiting.length) out.push(`As main here: ${waiting.map((r) => `${r.role} is vacant with ${r.n} message${r.n === 1 ? "" : "s"} waiting`).join("; ")}. Claim a role if it is yours, or tell your human which session should.`);
    }
    return out;
  }

  // Who holds the person's main seat in this project, from this session's view: itself, another session that is online,
  // or nobody reachable. The plugin keeps it to decide whether a question dialog in this terminal may open (no-dialog
  // design 2026-12-06): the main seat's holder is the session its person talks to.
  mainSeat(session: string, project: string): "self" | "other" | "none" {
    const holder = (this.db.query("SELECT holder FROM roles WHERE project = ? AND role = ?").get(project, mainRole(this.humanOfHolder(session) ?? "")) as { holder: string | null } | null)?.holder;
    if (holder === session) return "self";
    return holder && this.isOnline(holder) ? "other" : "none";
  }

  // The start line for a session that does not hold the main seat: where a decision only its person can make goes.
  noDialogLine(session: string, project: string): string {
    const seat = this.mainSeat(session, project);
    if (seat === "self") return "";
    const who = this.humanOfHolder(session) ?? "your human";
    return `A decision only ${who} can make goes ${seat === "other" ? `to role:main (the session ${who} talks to), or ` : ""}onto their page as an ask with a default and a deadline (ask_human). ` +
      `It never goes into a question dialog in this terminal, unless ${who} typed into this session in the last few minutes.`;
  }

  // A question dialog the plugin turned away in this session: counted per project, at most one a minute per session, no
  // text. A high count says the start line is not working. The project is the connection's, never the caller's word.
  dialogRefused(session: string, project: string): boolean {
    const last = this.db.query("SELECT at FROM events WHERE kind = 'dialog.refused' AND actor = ? ORDER BY at DESC LIMIT 1").get(`session:${session}`) as { at: number } | null;
    if (last && this.now() - last.at < 60_000) return false;
    this.event(`session:${session}`, "dialog.refused", project, {});
    return true;
  }

  // The labels a session's terminal tab shows (a terminal app's tab labels, written by the plugin): the roles it holds here, its
  // own main seat as "main" and first, at most four, each at most 24 characters.
  tabLabels(session: string, project: string): string[] {
    const own = mainRole(this.humanOfHolder(session) ?? "");
    const roles = this.rolesHeldBy(`session:${session}`, project).map((r) => (r === own ? MAIN_ROLE : r));
    return [...roles.filter((r) => r === MAIN_ROLE), ...roles.filter((r) => r !== MAIN_ROLE)].slice(0, 4).map((r) => r.slice(0, 24));
  }

  // The project's owner opens (or closes) a role to every session of their own: it is then addressed from any of their
  // projects without a link. "hub" opens it to every person on the hub (a feedback address for people without a link);
  // only the operator may, for a project they own. Other people's agents reach nothing else of the project.
  setRoleOpen(human: string, project: string, role: string, open: boolean | "hub"): void {
    if (this.projectOwner(project) !== human) throw new AxosError("only the project's owner opens a role to all their sessions");
    if (open === "hub" && !this.isOperator(human)) throw new AxosError("only the hub's operator opens a role to every person on the hub");
    if (isMainRole(role)) throw new AxosError("a main seat is not opened; open a role of the project's own");
    const r = this.db.query("UPDATE roles SET open = ? WHERE project = ? AND role = ?").run(open === "hub" ? 2 : open ? 1 : 0, project, role);
    if (!r.changes) throw new AxosError(`no role '${role}' in '${project}'`);
    this.event(`human:${human}`, open ? (open === "hub" ? "role.opened_hub" : "role.opened") : "role.closed", project, { role });
  }

  // The projects that have this role open to every person on the hub (or any role, without a name).
  hubOpenProjects(role?: string): string[] {
    return (role === undefined
      ? this.db.query("SELECT DISTINCT r.project FROM roles r JOIN projects p ON p.id = r.project JOIN humans h ON h.name = p.owner WHERE r.open = 2 AND h.operator = 1").all()
      : this.db.query("SELECT r.project FROM roles r JOIN projects p ON p.id = r.project JOIN humans h ON h.name = p.owner WHERE r.role = ? AND r.open = 2 AND h.operator = 1").all(role))
      .map((r) => (r as { project: string }).project);
  }

  roleQuiet(project: string, role: string): boolean {
    return !!(this.db.query("SELECT quiet FROM roles WHERE project = ? AND role = ?").get(project, role) as { quiet: number | null } | null)?.quiet;
  }

  // A quiet role's vacant mail is never shown to a main session (a seat that works from a file queue: a chat session
  // reading its mail would be tempted to run the commands itself).
  setRoleQuiet(project: string, role: string, quiet: boolean): void {
    const r = this.db.query("UPDATE roles SET quiet = ? WHERE project = ? AND role = ?").run(quiet ? 1 : 0, project, role);
    if (!r.changes) throw new AxosError(`no role '${role}' in '${project}'`);
    this.event("axos", quiet ? "role.quieted" : "role.unquieted", project, { role });
  }

  // A human's open roles, for the start line of every session of theirs: where feedback and the like go.
  openRolesOf(human: string): { project: string; role: string; description: string }[] {
    return this.db.query(`SELECT r.project, r.role, r.description FROM roles r JOIN projects p ON p.id = r.project
        WHERE (r.open >= 1 AND p.owner = ?) OR (r.open = 2 AND EXISTS (SELECT 1 FROM humans h WHERE h.name = p.owner AND h.operator = 1)) ORDER BY r.project, r.role`)
      .all(human) as { project: string; role: string; description: string }[];
  }

  // ---------------------------------------------------------------- who handles what
  // A project owner's own words for senders on a role of theirs: when to send something there, what, and what happens
  // to it. Only the owner writes one, on their page; their agents may propose one, which stays on the page until the
  // owner takes it. The list reaches the owner's own sessions only (2026-11-25: other people's agents see none until
  // the owner decides they may), so it says nothing about a project to anyone outside it.

  setEntry(human: string, project: string, role: string, text: string, when = ""): void {
    if (this.projectOwner(project) !== human) throw new AxosError("only the project's owner writes who handles what there");
    if (!this.db.query("SELECT 1 FROM roles WHERE project = ? AND role = ?").get(project, role)) throw new AxosError(`no role '${role}' in that project`);
    const entry = oneLine(text, ENTRY_MAX);
    this.db.query("UPDATE roles SET entry = ?, entry_when = ?, proposal = '', proposal_when = '', proposed_by = NULL WHERE project = ? AND role = ?")
      .run(entry, entry ? oneLine(when, WHEN_MAX) : "", project, role);
    this.event(`human:${human}`, entry ? "role.entry_set" : "role.entry_removed", project, { role });
  }

  // An agent proposes an entry; the owner takes, edits or refuses it on their page. Only the owner's own agents: another
  // person's text must not become words the owner's sessions read as the owner's.
  proposeEntry(agentId: string, project: string, role: string, text: string, by: string, when = ""): void {
    const owner = this.projectOwner(project);
    if (this.humanOf(agentId) !== owner) throw new AxosError("only the project owner's own agents propose who handles what there");
    if (!this.db.query("SELECT 1 FROM roles WHERE project = ? AND role = ?").get(project, role)) throw new AxosError(`no role '${role}' in '${project}'`);
    const proposal = oneLine(text, ENTRY_MAX);
    if (!proposal) throw new AxosError("the proposal is empty");
    const cond = oneLine(when, WHEN_MAX);
    this.db.query("UPDATE roles SET proposal = ?, proposal_when = ?, proposed_by = ? WHERE project = ? AND role = ?").run(proposal, cond, by, project, role);
    this.event(by, "role.entry_proposed", project, { role });
    this.systemMessage(project, `human:${owner}`, "note", `${this.label(by)} proposes a line for who handles what at role:${project}/${role}: ` +
      `${cond ? `when ${quotedPeer(cond, 80)}, ` : ""}${quotedPeer(proposal, 160)}`,
      "Nothing changes until you take it. Under Projects, Who handles what, take it, edit it or refuse it.", "low");
  }

  refuseProposal(human: string, project: string, role: string): void {
    if (this.projectOwner(project) !== human) throw new AxosError("only the project's owner decides who handles what there");
    this.db.query("UPDATE roles SET proposal = '', proposal_when = '', proposed_by = NULL WHERE project = ? AND role = ?").run(project, role);
    this.event(`human:${human}`, "role.proposal_refused", project, { role });
  }

  // The owner's list, in their projects: every role with an entry or a proposal, and its seat in words.
  entriesOf(human: string): Entry[] {
    const rows = this.db.query(`SELECT r.project, r.role, r.description, r.entry, r.entry_when AS "when", r.proposal, r.proposal_when, r.proposed_by, r.holder
        FROM roles r JOIN projects p ON p.id = r.project
        WHERE p.owner = ? AND (r.entry <> '' OR r.proposal <> '') ORDER BY r.project, r.role`).all(human) as
      (Omit<Entry, "seat"> & { holder: string | null })[];
    return rows.map(({ holder, ...r }) => ({ ...r, seat: !holder ? "nobody holds it"
      // Another person's session holding the role reads what is sent there: say so (security review of 0.29.0, N1).
      : this.humanOfHolder(holder) !== human ? `held by a session of ${this.humanOfHolder(holder) ?? "someone else"}, not yours` : `held, ${this.whereabouts(holder, human)}` }));
  }

  // What a session of this human reads: the live entries only.
  liveEntriesOf(human: string) {
    return this.entriesOf(human).filter((e) => e.entry);
  }

  // A pass-on: a message from one of the person's sessions in another project to a role on their list. Read for the
  // person's own overview only, so it says nothing about anyone else's mail.
  passOnsTo(human: string, project: string, role: string): PassOns {
    const at = `role:${project}/${role}`, since = this.now() - 7 * 86_400_000;
    const where = "FROM deliveries d JOIN messages m ON m.id = d.message_id WHERE d.recipient = ? AND m.sender_human = ? AND m.project <> ?";
    const week = (this.db.query(`SELECT count(*) AS n ${where} AND m.created_at >= ?`).get(at, human, project, since) as { n: number }).n;
    const row = this.db.query(`SELECT m.id, m.created_at, m.project, m.summary, d.acked_at, d.shown_at, d.outcome ${where} ORDER BY m.id DESC LIMIT 1`)
      .get(at, human, project) as { id: number; created_at: number; project: string; summary: string; acked_at: number | null; shown_at: number | null; outcome: string | null } | null;
    if (!row) return { week, last: null };
    const hours = Math.floor((this.now() - row.created_at) / 3_600_000);
    const state = row.acked_at ? (row.outcome ?? "read") : row.shown_at ? "seen, not yet handled" : hours ? `unread for ${hours} h` : "unread";
    return { week, last: { id: row.id, at: row.created_at, from: row.project, summary: oneLine(row.summary, 200), state } };
  }

  // The roles on the person's list that a message of theirs just reached from another project: the sender then tells
  // its person in one line (how the person hears of a pass-on until the levels are settled).
  passedOn(messageId: number, human: string, sentIn: string): string[] {
    const reached = new Set((this.db.query("SELECT recipient FROM deliveries WHERE message_id = ?").all(messageId) as { recipient: string }[]).map((d) => d.recipient));
    return this.liveEntriesOf(human).filter((e) => e.project !== sentIn && reached.has(`role:${e.project}/${e.role}`)).map((e) => `role:${e.project}/${e.role}`);
  }

  roleUnread(project: string, role: string): number {
    return this.unreadCount(`role:${project}/${role}`);
  }

  // Every seat a caller may be known by in a project: the seat it speaks as now, its own key, and every role it holds.
  // A lease (or a place in a queue) taken under any of them is its own, whatever roles it holds since.
  seatsOf(agentId: string, project: string, as?: string, session?: string): string[] {
    const me = session ?? agentId;
    const seats = new Set([this.seat(agentId, project, as, session), me]);
    if (session) for (const r of this.rolesHeldBy(`session:${session}`, project)) seats.add(`role:${project}/${r}`);
    return [...seats];
  }

  rolesHeldBy(sender: string, project: string): string[] {
    if (!sender.startsWith("agent:") && !sender.startsWith("session:")) return [];
    return (this.db.query("SELECT role FROM roles WHERE project = ? AND holder = ? ORDER BY role").all(project, holderOf(sender)) as { role: string }[]).map((r) => r.role);
  }

  // Every mailbox an actor reads: its session, the roles the session holds (in projects it is still in), and the agent's shared one.
  // A session reads the agent's shared mailbox only for its own project and the projects linked to it: an agent that is in
  // several projects must not carry one project's messages into a session working in another. The scope rides on the
  // address (agent:<id>@<project>+<project>); boxSql(), boxKey() and boxSees() read it.
  mailboxes(actor: { id: string; session?: string }, project?: string, as?: string): string[] {
    const boxes: string[] = [];
    if (actor.session) {
      boxes.push(`session:${actor.session}`);
      for (const r of this.db.query("SELECT project, role FROM roles WHERE holder = ? ORDER BY project, role").all(actor.session) as { project: string; role: string }[]) {
        if (this.isMember(actor.id, r.project)) boxes.push(`role:${r.project}/${r.role}`);
      }
    }
    if (as && project) {
      const box = addr(this.seat(actor.id, project, as, actor.session));
      if (!boxes.includes(box)) boxes.push(box);
    }
    if (actor.session) {
      const s = this.session(actor.session);
      // A script reads its own mail (and a role's it speaks for), not what waits for its agent's sessions.
      if (s?.kind === "script") return boxes;
      boxes.push(`agent:${actor.id}@${s?.project ? [s.project, ...this.linkedProjects(s.project)].join("+") : ""}`);
    } else boxes.push(`agent:${actor.id}`);
    return boxes;
  }

  // A mailbox's address without its project scope, as deliveries and events name it.
  boxKey(box: string): string {
    const at = box.indexOf("@");
    return at < 0 ? box : box.slice(0, at);
  }

  // SQL matching deliveries to these mailboxes; a scoped one only for messages of its projects.
  private boxSql(boxes: string[], recipient = "d.recipient", project = "m.project"): { sql: string; args: string[] } {
    const plain = boxes.filter((b) => !b.includes("@"));
    const parts = plain.length ? [`${recipient} IN (${plain.map(() => "?").join(", ")})`] : [];
    const args = [...plain];
    for (const b of boxes.filter((x) => x.includes("@"))) {
      const scope = b.slice(b.indexOf("@") + 1).split("+").filter(Boolean);
      if (!scope.length) continue;
      parts.push(`(${recipient} = ? AND ${project} IN (${scope.map(() => "?").join(", ")}))`);
      args.push(this.boxKey(b), ...scope);
    }
    return { sql: parts.length ? `(${parts.join(" OR ")})` : "0", args };
  }

  // Whether an event belongs to one of these mailboxes (a message to a scoped one only if it is of its projects).
  boxSees(boxes: string[], e: HubEvent): boolean {
    return boxes.some((b) => {
      if (!e.recipient || this.boxKey(b) !== e.recipient) return false;
      if (!b.includes("@") || e.message_id === undefined) return true;
      const m = this.db.query("SELECT project FROM messages WHERE id = ?").get(e.message_id) as { project: string } | null;
      return !!m && b.slice(b.indexOf("@") + 1).split("+").includes(m.project);
    });
  }

  // A session gives back its own role, or one of its person's roles whose holder cannot act (the takeover's gate,
  // displace): the role's mailbox, leases and open questions stay with the role.
  releaseRole(agentId: string, project: string, role: string, session?: string, force?: string): void {
    const me = session ?? agentId;
    if (role === MAIN_ROLE) role = mainRole(this.humanOf(agentId)!);
    if (this.db.query("UPDATE roles SET holder = NULL, since = NULL WHERE project = ? AND role = ? AND holder = ?").run(project, role, me).changes) {
      this.event(addr(me), "role.released", project, { role });
      return;
    }
    this.requireScope(agentId, project, session);
    if (session && this.session(session)?.kind === "script") throw new AxosError("a script holds no roles; it speaks for one its agent's session holds with --as");
    // Only a session that works through the plugin's hooks gives back another's role: not a program that only sends, not
    // a client without a session (security review 2026-12-03, L1).
    const s = session ? this.session(session) : null;
    if (!s || s.kind !== "session" || !s.hooked_at) throw new AxosError(`you do not hold role '${role}' in '${project}'; only a session working through AXOS's hooks may give back another session's role`);
    this.sweep();
    const prev = (this.db.query("SELECT holder FROM roles WHERE project = ? AND role = ?").get(project, role) as { holder: string | null } | null)?.holder;
    if (!prev) throw new AxosError(`you do not hold role '${role}' in '${project}'`);
    const reason = force?.trim() ? oneLine(force, 200) : null;
    const gate = this.displace(agentId, project, role, prev, me, reason, "release");
    if (!this.db.query("UPDATE roles SET holder = NULL, since = NULL WHERE project = ? AND role = ? AND holder = ?").run(project, role, prev).changes) {
      throw new AxosError(`role '${role}' changed hands meanwhile; look again`);
    }
    const away = "away" in gate && gate.away;
    // Role mail shown to it after it stopped being able to read (out of its limit, or away since its last sign),
    // neither acked nor answered, goes back to unread for the next holder (security review 2026-12-03, L3).
    const old = prev.includes("#") ? this.session(prev) : null;
    if (old && (old.dark_since || away)) unshowAbsorbed(this.db, prev, `role:${project}/${role}`, this.now(), old.dark_since ?? old.last_seen, true);
    this.event(addr(me), "role.released_for", project, { role, for: prev, force: reason, away });
    this.systemMessage(project, addr(prev), "status", `You no longer hold the role '${role}': ${this.label(me)} released it for you.`,
      `${reason ? `Reason given: ${reason}\n` : ""}The role's mailbox, leases and open questions stay with the role.`, "high");
    this.emit(addr(me), { kind: "role" });
  }

  // ---------------------------------------------------------------- addressing

  // Addresses: 'agent:<human>/<name>' (or bare '<human>/<name>'), 'human:<name>', 'role:<role>', 'role:<project>/<role>'
  // (the project as '<slug>' or '<owner>/<slug>'), 'session:<name or key>', 'project' or 'project:<project>' (every live
  // session and member agent except the sender). Roles, sessions, agents and 'project:<p>' of a linked project resolve
  // too; humans only in the message's own project.
  resolve(project: string, address: string, sender: string, senderHuman?: string): { recipient: string; via: string }[] {
    const a = address.trim();
    // Every live session, and every member agent that has none but has connected within the liveness window (it reads
    // its own mailbox when it next connects). A mailbox nobody has read for a week, or ever, is not in the room.
    if (a === "project" || a.startsWith("project:")) {
      const p = a === "project" ? project : this.reach(project, a.slice(8), a);
      if (this.isPair(p)) throw new AxosError("a project of two people has no room to address; send to the person (human:<name>) or their session");
      const live = this.liveSessions(p);
      const withSessions = new Set(live.map((x) => x.agent_id));
      return [
        ...live.map((x) => `session:${x.key}`),
        ...this.projectAgents(p).filter((id) => !withSessions.has(id) && this.agentReachable(id)).map((id) => `agent:${id}`),
      ].map((recipient) => ({ recipient, via: `project:${p}` })).filter((r) => r.recipient !== sender);
    }
    if (a.startsWith("session:")) {
      // A key as people see it ('alice/mac#1e03fd48') or as stored ('agt_…#1e03fd48'); otherwise a session's name.
      let ref = a.slice(8);
      const k = /^(.+)#([0-9a-z]{8})$/.exec(ref);
      if (k) ref = `${this.agentId(k[1]!) ?? k[1]}#${k[2]}`;
      // The message's own project first; a linked project's session only when none here matches.
      // A name is stored cleaned (oneLine); a typed one matches with or without invisible characters.
      const typed = ref;
      const clean = oneLine(ref, 200);
      const named = (x: { key: string; name: string | null }) => x.key === typed || x.name === typed || x.name === clean;
      let live = this.liveSessions(project, true);
      if (!live.some(named)) {
        const there = this.linkedProjects(project).flatMap((p) => this.liveSessions(p, true)).filter(named);
        if (there.length) live = there;
      }
      let hit = live.filter(named);
      if (!hit.length) {
        // A name it had before a restart renamed it.
        const before = [project, ...this.linkedProjects(project)].flatMap((p) => this.liveSessions(p))
          .filter((x) => x.former_names.split("\n").includes(ref));
        if (before.length) hit = live = before;
      }
      if (senderHuman && !hit.some((x) => x.key === ref)) {
        const own = hit.filter((x) => this.humanOfHolder(x.key) === senderHuman);
        const ownEver = this.db.query("SELECT 1 FROM sessions s JOIN agents g ON g.id = s.agent_id WHERE s.project = ? AND s.name = ? AND g.human = ?")
          .get(project, ref, senderHuman);
        if (own.length) hit = own;
        else if (ownEver) throw new AxosError(`your session '${ref}' is not live in '${project}'`);
      }
      // A name shared with dormant sessions means the present one (names are unique among present sessions).
      if (hit.length > 1 && !hit.some((x) => x.key === ref)) {
        const present = hit.filter((x) => !this.dormant(x));
        if (present.length) hit = present;
      }
      if (hit.length === 1) return [{ recipient: `session:${hit[0]!.key}`, via: `session:${hit[0]!.key}` }];
      if (hit.length > 1) throw new AxosError(`'${ref}' names ${hit.length} sessions; use the key: ${hit.map((x) => x.key).join(", ")}`);
      const any = this.session(ref);
      if (any?.project && (any.project === project || this.linkedProjects(project).includes(any.project))) {
        return [{ recipient: `session:${any.key}`, via: `session:${any.key}` }];
      }
      throw new AxosError(`no live session '${ref}' in '${project}'; live: ${live.map((x) => x.name ?? x.key).join(", ") || "none"}`);
    }
    if (a === "next") {
      // A note for whoever picks the work up: held for the next session of the sender's human that starts in this project.
      if (!senderHuman) throw new AxosError("only a session or agent of a person can leave a note for their next session");
      const box = `next:${project}/${senderHuman}`;
      // The human often starts the new session while the old one still writes the handoff (one session started five seconds
      // before the first of three notes it never got, 2026-11-02): a session of theirs in this project that started
      // within the window, and is not the sender, is the next session and gets it at once; the youngest if several.
      const me = sender.replace(/^session:/, "");
      const t = this.now();
      const young = this.liveSessions(project)
        .filter((x) => x.key !== me && this.humanOfHolder(x.key) === senderHuman && t - x.started_at <= NEXT_WINDOW_MS)
        .sort((x, y) => y.started_at - x.started_at)[0];
      if (young) return [{ recipient: `session:${young.key}`, via: box }];
      return [{ recipient: box, via: box }];
    }
    if (a.startsWith("human:")) {
      const h = a.slice(6);
      if (!this.humanInProject(h, project)) throw new AxosError(`human '${h}' is not in project '${project}'`);
      return [{ recipient: a, via: a }];
    }
    if (a.startsWith("role:")) {
      // role:<role>, role:<slug>/<role> or role:<owner>/<slug>/<role>; role names hold no '/'.
      const parts = a.slice(5).split("/");
      let rest = parts.pop()!;
      const p = parts.length ? this.reach(project, parts.join("/"), a, { role: rest, human: senderHuman }) : project;
      // role:main is the sender's own main seat; another person's is role:main.<name>.
      if (rest === MAIN_ROLE) {
        if (!senderHuman) throw new AxosError("role:main is a person's own main seat; name whose: role:main.<name>");
        rest = mainRole(senderHuman);
      }
      const row = this.db.query("SELECT holder FROM roles WHERE project = ? AND role = ?").get(p, rest) as { holder: string | null } | null;
      if (!row) {
        const known = this.roles(p).map((r) => r.role).join(", ") || "none";
        throw new AxosError(`no role '${rest}' in '${p}'; known roles: ${known}`);
      }
      // A main seat of a person no longer in the project takes no mail (security review of 0.28.0, F1).
      if (isMainRole(rest) && !this.humanInProject(rest.slice(MAIN_ROLE.length + 1), p)) throw new AxosError(`${rest.slice(MAIN_ROLE.length + 1)} is not in '${p}'`);
      const via = `role:${p}/${rest}`;
      return [{ recipient: via, via }];
    }
    const ref = a.startsWith("agent:") ? a.slice(6) : a;
    if (!/^[^/]+\/[^/#]+$/.test(ref) && !/^agt_[0-9a-z]{10}$/.test(ref)) {
      throw new AxosError(`cannot read address '${a}'; use role:<role>, session:<name or key>, human:<name>, agent:<human>/<name> or project`);
    }
    const id = this.agentId(ref);
    const live = id && !(this.db.query("SELECT revoked FROM agents WHERE id = ?").get(id) as { revoked: number }).revoked;
    if (!live || ![project, ...this.linkedProjects(project)].some((p) => this.isMember(id, p))) throw new AxosError(`agent '${ref}' is not in project '${project}'`);
    return [{ recipient: `agent:${id}`, via: `agent:${id}` }];
  }

  // ---------------------------------------------------------------- messages

  send(actor: Actor, input: {
    project: string;
    to?: string[]; // may be left out with re: the reply goes to whoever sent that message
    type: MessageType;
    summary: string;
    body?: string;
    thread?: number;
    re?: number;
    as_of?: string;
    priority?: Priority;
    dedupe_key?: string;
    no_push?: boolean;
    quotes_human?: boolean; to_person?: boolean; // the body is what the sender's human typed, as the plugin checked (actor.human_words)
    queue?: boolean; // accepted and ignored since 0.18.0: mail to a role always waits
    deliver_at?: number; // a scheduled send: held until then, then sent as a new message to the addresses as they resolve then
    scheduled_at?: number; // internal: the send that comes from a schedule
    check?: boolean; // only resolve the addresses: nothing is stored, delivered or recorded as a message
    from_device?: string; // the person's page: 'phone' when it ran on one; ignored from anyone else
  }): { id: number; duplicate: boolean; delivered_to: string[]; waiting_for_role: string[]; not_sent: { to: string; reason: string }[]; unattended: string[] } {
    this.requireActorInProject(actor, input.project);
    if (input.deliver_at !== undefined && !input.check) return this.schedule(actor, input);
    if (input.to_person && !(input.to?.length === 1 && input.to[0]!.startsWith("human:") && !(actor.kind === "agent" && actor.as))) {
      throw new AxosError("from a folder outside every project only one person can be addressed (human:<name>)");
    }
    const sender = actor.kind === "agent" ? addr(this.seat(actor.id, input.project, actor.as, actor.session, input.to_person)) : `human:${actor.name}`;
    // A session may quote its human: the body is what the human typed, checked by the plugin on the human's machine.
    // The message stays the session's (its trust, its walls, its caps); quotes_human only says whose words the body
    // holds. Only the human's own page speaks as human:<name>. (Security review of 2026-10-30.)
    let quotes: string | null = null;
    if (input.quotes_human) {
      if (actor.kind !== "agent" || !actor.session || !actor.human_words) {
        throw new AxosError("quotes_human needs the plugin's check of the words against what your human typed to this session; " +
          "this client has no such check (a script, Codex, or an older plugin): send their words as a quote in your own message instead");
      }
      quotes = this.humanOf(actor.id);
    }
    if (!MESSAGE_TYPES.includes(input.type)) throw new AxosError(`type must be one of ${MESSAGE_TYPES.join(", ")}`);
    const summary = cleanLine(input.summary);
    const body = input.body ?? "";
    if (!summary) throw new AxosError("summary is required: one sentence saying what this means, readable without knowing any ids");
    if (summary.length > MAX_SUMMARY) throw new AxosError(`summary is ${summary.length} characters, ${summary.length - MAX_SUMMARY} over the limit of ${MAX_SUMMARY}; shorten it and put detail in body`);
    if (body.length > MAX_BODY) throw new AxosError(`body is ${body.length} characters; the limit is ${MAX_BODY}, link to a git file instead`);
    const secret = secretRefusal(summary, body);
    if (secret) {
      // A refused send counts against the sender's rate too: the content check is the costly part (security re-read 2026-12-06).
      if (actor.kind === "agent") this.rateLimit(actor.id);
      throw new AxosError(secret);
    }

    if (input.dedupe_key) {
      const dup = this.db.query("SELECT id FROM messages WHERE sender = ? AND dedupe_key = ?").get(sender, input.dedupe_key) as { id: number } | null;
      if (dup) return { id: dup.id, duplicate: true, delivered_to: [], waiting_for_role: [], not_sent: [], unattended: [] };
    }
    if (actor.kind === "agent") this.rateLimit(actor.id);

    const notSent: { to: string; reason: string }[] = [];
    const viewer = actor.kind === "agent" ? this.humanOf(actor.id) : actor.name;
    const redirected: string[] = [];
    const endedNoMail: string[] = [];
    // Redirect targets the reader may not see (the ended session is hidden from them): named nowhere in what they read.
    const masked = new Map<string, { who: string; was: string }>();
    // A conversation may run across a link: a reply goes into the parent's thread, if the sender saw the parent.
    const inScope = (id: number): boolean => {
      const m = this.db.query("SELECT project, created_at FROM messages WHERE id = ?").get(id) as { project: string; created_at: number } | null;
      if (!m) return false;
      if (m.project === input.project) return true;
      // A message that reached one of the replier's mailboxes through an open role, or a role of a project the sender's
      // person owns (question 18), is answered from where it arrived.
      const received = (): boolean => {
        const boxes = actor.kind === "agent" ? [sender, ...this.mailboxes(actor)] : [sender];
        const box = this.boxSql(boxes);
        return !!this.db.query(`SELECT 1 FROM deliveries d JOIN messages m ON m.id = d.message_id WHERE d.message_id = ? AND ${box.sql} LIMIT 1`).get(id, ...box.args);
      };
      // Without a link the door back stays open for a month: an old message is no standing way into another project,
      // whoever holds its sender's role by then (security review of question 18, F2).
      if (!this.linkedProjects(input.project).includes(m.project)) return received() && this.now() - m.created_at <= UNLINKED_REPLY_MS;
      const boxes = actor.kind === "agent" ? [sender, ...this.mailboxes(actor)] : [sender];
      const senders = boxes.map((b) => this.boxKey(b));
      const inList = senders.map(() => "?").join(", ");
      const box = this.boxSql(boxes);
      return !!this.db.query(
        `SELECT 1 FROM messages m WHERE (m.id = ? OR m.thread = ?) AND (m.sender IN (${inList})
           OR EXISTS (SELECT 1 FROM deliveries d WHERE d.message_id = m.id AND ${box.sql})) LIMIT 1`,
      ).get(id, id, ...senders, ...box.args);
    };
    let thread = input.thread ?? null;
    // A thread named without re or to continues that conversation: a reply to its first message.
    const re = input.re ?? (thread !== null && !input.to?.length ? thread : undefined);
    const recipients = new Map<string, string>();
    if (re !== undefined) {
      if (!inScope(re)) throw new AxosError(`no message ${re} in '${input.project}'`);
      const parent = this.db.query("SELECT id, thread, sender FROM messages WHERE id = ?").get(re) as { id: number; thread: number | null; sender: string };
      thread ??= parent.thread ?? parent.id;
      // A reply always finds its way back: to the sender's mailbox, even in another project, and to the agent's shared
      // mailbox when the sending session has ended since.
      if (!input.to?.length) {
        if (parent.sender === SYSTEM_SENDER) throw new AxosError("messages from the hub take no reply; say who it is for with to");
        // Only someone still in the thread's project gets the reply (a removed person's old message is no door back in).
        const threadProject = (this.db.query("SELECT project FROM messages WHERE id = ?").get(parent.id) as { project: string }).project;
        // A box a redirect produced must lie in the thread's project or its links; peerBox's allowed set guards that,
        // so the check applies to redirected boxes only (mailboxes the sender addressed keep their old behaviour).
        const stillIn = (box: string, viaRedirect = false): boolean => {
          if (box.startsWith("human:")) return this.humanInProject(box.slice(6), threadProject);
          if (box.startsWith("agent:") || box.startsWith("session:")) return this.isMember(holderOf(box).split("#")[0]!, threadProject);
          if (box.startsWith("role:")) { if (!viaRedirect) return true; const p = box.slice(5, box.lastIndexOf("/")); return p === threadProject || this.linkedProjects(threadProject).includes(p); }
          return true; // a project box belongs to the project itself
        };
        const peer = this.peerBox(parent.sender, [threadProject, ...this.linkedProjects(threadProject)], viewer, threadProject);
        const back = peer.box ?? parent.sender;
        if (peer.box === undefined) { notSent.push({ to: parent.sender, reason: peer.refused! }); endedNoMail.push(peer.refused!); }
        else if (back !== sender) {
          if (stillIn(back, back !== parent.sender)) { recipients.set(back, back); if (peer.line) redirected.push(peer.line); if (peer.masked) masked.set(back, { who: peer.masked, was: parent.sender }); }
          else notSent.push({ to: back, reason: "no longer in the project this conversation belongs to" });
        }
        // A follow-up to one's own message goes to whoever that message went to.
        else for (const d of this.db.query("SELECT recipient, via FROM deliveries WHERE message_id = ?").all(parent.id) as { recipient: string; via: string }[]) {
          const peer = this.peerBox(d.recipient, [threadProject, ...this.linkedProjects(threadProject)], viewer, threadProject);
          if (peer.box === undefined) { notSent.push({ to: d.recipient, reason: peer.refused! }); endedNoMail.push(peer.refused!); continue; }
          const box = peer.box;
          if (box !== sender && !recipients.has(box) && stillIn(box, box !== d.recipient)) {
            recipients.set(box, d.via);
            if (peer.line) redirected.push(peer.line);
            if (peer.masked) masked.set(box, { who: peer.masked, was: d.recipient });
          }
        }
      }
    }
    // Only a thread the caller named is checked: one taken from an in-scope re may have a root the caller never received.
    if (input.thread != null && !inScope(input.thread)) throw new AxosError(`no thread ${input.thread} in '${input.project}'`);
    if (!input.to?.length && !recipients.size) {
      if (re !== undefined && endedNoMail.length) throw new AxosError([...new Set(endedNoMail)].join("\n"));
      throw new AxosError(re === undefined ? "to is empty" : notSent.length ? `nobody to reply to: ${notSent[0]!.to} is ${notSent[0]!.reason}` : "nobody to reply to (that message was yours)");
    }

    // Each address on its own: the ones that resolve get the message, the others come back with their reason.
    const human = actor.kind === "agent" ? this.humanOf(actor.id) : actor.name;
    for (const a of input.to ?? []) {
      let found: { recipient: string; via: string }[];
      try {
        found = this.resolve(input.project, a, sender, human);
      } catch (e) {
        if (!(e instanceof AxosError)) throw e;
        notSent.push({ to: a, reason: e.message });
        continue;
      }
      for (const r of found) {
        let redirectLine: string | undefined; let redirectMask: { who: string; was: string } | undefined;
        // Mail to a session that has ended goes to the role it held, or is not sent (peerBox).
        if (r.recipient.startsWith("session:")) {
          const peer = this.peerBox(r.recipient, [input.project, ...this.linkedProjects(input.project)], human, input.project);
          if (peer.box === undefined) { notSent.push({ to: a, reason: peer.refused! }); continue; }
          if (peer.box !== r.recipient) { redirectLine = peer.line; if (peer.masked) redirectMask = { who: peer.masked, was: r.recipient }; r.recipient = peer.box; r.via = peer.box; }
        }
        // One's own role is a mailbox the next holder reads too, so mail to it is kept (a note for a successor); oneself
        // as a session or agent is dropped.
        const self = (r.recipient === sender && !r.recipient.startsWith("role:")) || (actor.kind === "agent" && r.via.startsWith("project:") &&
          (r.recipient === `agent:${actor.id}` || r.recipient === `session:${actor.session}`));
        if (!self && !recipients.has(r.recipient)) {
          recipients.set(r.recipient, r.via);
          if (redirectLine) redirected.push(redirectLine);
          if (redirectMask) masked.set(r.recipient, redirectMask);
        }
      }
    }
    if (!recipients.size) {
      if (notSent.length === 1) throw new AxosError(notSent[0]!.reason);
      throw new AxosError(notSent.length ? notSent.map((x) => `${x.to}: ${x.reason}`).join("\n") : "nobody to deliver to (the only recipient was yourself)");
    }
    if (input.check) return { id: 0, duplicate: false, delivered_to: [], waiting_for_role: [], not_sent: notSent, unattended: [] };

    // A note or status to a whole project is news, not a call: it waits for each session's next step.
    // Written by someone other than the sender: a script, or a client without a session, speaking for a role.
    const holder = sender.startsWith("role:") ? (this.db.query("SELECT holder FROM roles WHERE project || '/' || role = ?").get(sender.slice(5)) as { holder: string | null } | null)?.holder : null;
    const sentBy = actor.kind === "agent" && sender.startsWith("role:") && holder !== (actor.session ?? actor.id) ? addr(actor.session ?? actor.id) : null;
    // A call to a whole project goes to its main seat while that seat's holder is online (and is not the sender):
    // one receiver, the role's mailbox. Otherwise it fans out with one taker, below.
    // A call to a whole project reaches each person there through their main seat, while that is online (and is not
    // the sender): instead of all their sessions. A person without an online main gets it in every session, as before.
    const toMain: string[] = [];
    if (ONE_TAKER_TYPES.includes(input.type)) {
      const vias = new Set([...recipients.values()].filter((v) => v.startsWith("project:")));
      const me = actor.kind === "agent" ? actor.session ?? actor.id : null;
      for (const via of vias) {
        const p = via.slice(8);
        const reached: string[] = [];
        for (const h of this.projectHumans(p)) {
          const box = `role:${p}/${mainRole(h)}`;
          const holder = this.roleHolder(box);
          if (!holder || holder === me || !this.isOnline(holder)) continue;
          for (const [r, v] of [...recipients]) {
            if (v === via && (r.startsWith("session:") || r.startsWith("agent:")) && this.humanOfHolder(holderOf(r)) === h) recipients.delete(r);
          }
          recipients.set(box, via);
          reached.push(`${h === human ? "your" : `${h}'s`} main session, ${this.labelFor(holder, human ?? "", p !== input.project)}`);
        }
        if (reached.length) toMain.push(`Through the project address this ${input.type} reached ${reached.join(" and ")} instead of all of that person's sessions.`);
      }
    }
    // A call to a whole project (an ask, request, review or handoff that the project address fanned out to several) has
    // one taker: the first to answer it or ack it done (2026-11-03: sessions of two projects each answered
    // one review request; "footgun").
    const fanned = [...recipients.values()].filter((v) => v.startsWith("project:")).length;
    const oneTaker = fanned > 1 && ONE_TAKER_TYPES.includes(input.type);
    let priority = input.priority ?? ((input.type === "note" || input.type === "status") && (input.to ?? []).some((a) => a === "project" || a.startsWith("project:")) ? "low" : "normal");
    // A role open to the whole hub takes messages only: from someone outside its project nothing reaches a phone
    // (the suite owner's condition on "yes build 3", 2026-11-05, 3369).
    const outside = [...recipients.keys()].some((r) => {
      const p = r.slice(5, r.lastIndexOf("/"));
      return r.startsWith("role:") && this.hubOpenProjects().includes(p) && !(human && this.humanInProject(human, p)) && !this.linkedProjects(input.project).includes(p);
    });
    if (outside && priority === "high") priority = "normal";
    // The high-priority cap per sender and person, counted from the database so a restart does not reset it. A person
    // over the cap gets the message at normal priority and no push; the message itself is stored normal only when every
    // recipient is such a person (priority is per message, so a mixed one stays high for the others).
    const capped = new Set<string>();
    const cappedLines: string[] = [];
    if (priority === "high" && input.type !== "ask" && !sender.startsWith("human:") && sender !== SYSTEM_SENDER) {
      const who = sentBy ?? sender;
      for (const r of recipients.keys()) {
        if (!r.startsWith("human:")) continue;
        const n = (this.db.query(`SELECT COUNT(DISTINCT m.id) AS n FROM messages m JOIN deliveries d ON d.message_id = m.id
          WHERE d.recipient = ? AND m.priority = 'high' AND m.type != 'ask' AND COALESCE(m.sent_by, m.sender) = ? AND m.created_at > ?`)
          .get(r, who, this.now() - HIGH_TO_HUMAN_WINDOW_MS) as { n: number }).n;
        if (n < HIGH_TO_HUMAN_CAP) continue;
        capped.add(r);
        this.event(sender, "message.high_capped", input.project, { human: r.slice(6) });
        cappedLines.push(`${r.slice(6)} has had ${HIGH_TO_HUMAN_CAP} high-priority messages from this sender in the last 24 h; this one arrives at normal priority and does not ring their phone (a cap against broken alarms).`);
      }
      if (capped.size && capped.size === recipients.size) priority = "normal";
    }
    const id = this.db.transaction(() => {
      const res = this.db.query(
        `INSERT INTO messages (project, sender, sender_human, to_json, type, summary, body, thread, re, as_of, priority, dedupe_key, created_at, sent_by, quotes_human, takers, scheduled_at, from_device)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ).run(input.project, sender, human, JSON.stringify(input.to?.filter((a) => !notSent.some((x) => x.to === a)) ?? [...recipients.keys()].map((r) => masked.get(r)?.was ?? r)), input.type, summary, body, thread, re ?? null,
        input.as_of ?? null, priority, input.dedupe_key ?? null, this.now(), sentBy, quotes, oneTaker ? "one" : null, input.scheduled_at ?? null,
        actor.kind === "human" && input.from_device === "phone" ? "phone" : null);
      const mid = Number(res.lastInsertRowid);
      for (const [recipient, via] of recipients) {
        this.db.query("INSERT INTO deliveries (message_id, recipient, via) VALUES (?, ?, ?)").run(mid, recipient, via);
      }
      return mid;
    })();
    this.event(actor.kind === "agent" ? (actor.session ? `session:${actor.session}` : `agent:${actor.id}`) : sender, "message.sent", input.project,
      { id, type: input.type, to: [...recipients.keys()].map((r) => masked.get(r)?.was ?? r), ...(sender.startsWith("role:") ? { as: sender } : {}) });

    // A reply to a one-taker message by one of its receivers takes it, or says who took it first.
    const takenNote: string[] = [];
    if (re !== undefined) {
      const boxes = actor.kind === "agent" ? [sender, ...this.mailboxes(actor)] : [sender];
      const t = this.take(re, boxes);
      if (t && !t.now) takenNote.push(`Message ${re} was already taken by ${this.label(t.by)} (${when(t.at)}); your reply was sent anyway.`);
    }
    const ev: HubEvent = { kind: "message", message_id: id, from: sender, summary, type: input.type, priority };
    for (const recipient of recipients.keys()) {
      if (capped.has(recipient)) { this.emit(recipient, { ...ev, priority: "normal" }); continue; }
      this.emit(recipient, ev);
      // What reaches a phone: a question, an urgent message, and (the hub's human, 2026-10-31: "I trust the people I invite")
      // anything from another person or their agents; one's own agents' ordinary notes wait on the page.
      if (recipient.startsWith("human:") && !input.no_push) {
        const to = recipient.slice(6);
        const other = !!human && human !== to;
        const wants = priority === "high" || input.type === "ask" || (other && priority !== "low");
        // Everything from another person's side, asks and urgent ones included, counts against their cap.
        if (wants && (!other || this.otherPushAllowed(human!, to))) {
          void this.pushToHuman(to, this.phoneTitle("", this.senderTitle(sender), input.project), summary, `#m${id}`, [],
            { priority: priority === "high" ? "high" : "default" });
        }
      }
    }
    const vacant = (r: string) => (r.startsWith("role:") && !this.roleHolder(r)) || r.startsWith("next:");
    // Mail to a vacant role reaches each person's main session online in that project as a notice of its own: who sent
    // it, its summary and the start of its body, marked as the role's. The message stays in the role's mailbox for
    // whoever claims the role; main cannot ack it away or answer as the role (it does not hold it). Quiet roles are
    // skipped. (The suite owner 2708; a coordinator's answer 2716: "as long as it is marked as the role's".)
    for (const r of recipients.keys()) {
      if (!r.startsWith("role:") || this.roleHolder(r)) continue;
      const [rp, rrole] = r.slice(5).split("/", 2) as [string, string];
      if (isMainRole(rrole) || this.roleQuiet(rp, rrole)) continue;
      // From outside the project (a role open to the whole hub): it waits for the role, no notice to the members (F3).
      if (rp !== input.project && !this.linkedProjects(input.project).includes(rp) && !(human && this.humanInProject(human, rp))) continue;
      for (const h of this.projectHumans(rp)) {
        const mainHolder = this.roleHolder(`role:${rp}/${mainRole(h)}`);
        if (!mainHolder || !this.isOnline(mainHolder) || addr(mainHolder) === sender) continue;
        const excerpt = body ? `\n\n${body.length > 1200 ? `${body.slice(0, 1200)}…` : body}` : "";
        // Another person in the role's project does not learn the session's name in a project of the sender's own (F3).
        const title = h === human || this.senderShownTo(h, sender) ? this.senderTitle(sender) : `a session of ${human}`;
        this.systemMessage(rp, addr(mainHolder), "status",
          oneLine(`For the vacant role '${rrole}', from ${title}: ${summary}`, 300),
          `This message waits in the mailbox of the role '${rrole}', which nobody holds. You see it as this project's main session. ` +
          `It is the role's, not yours: do not answer it as the role. Claim it (claim_role ${rrole}) if the work is yours, or tell your human which session should.${excerpt}`, "low");
      }
    }
    const outsideRole = (r: string) => { const p = r.slice(5, r.lastIndexOf("/")); return p !== input.project && !this.linkedProjects(input.project).includes(p); };
    const holderText = (r: string) => {
      const h = this.roleHolder(r)!;
      if (masked.has(r) || outsideRole(r)) return this.canRead(h) ? (this.session(h)?.wakes === 0 && this.humanOfHolder(h) === human ? "connected, reads at its next prompt" : "connected") : "away";
      return `${this.labelFor(h, human, r.slice(5).split("/")[0] !== input.project)}, ${this.whereabouts(h, human)}`;
    };
    // A role nobody is reading right now (vacant, or its holder away): the mail waits, and the sender is told so, with
    // who else is in the room, so it can also turn to someone who is there.
    const unattended = [...recipients.keys()].filter((r) => r.startsWith("role:") && !masked.has(r) && !(this.roleHolder(r) && this.canRead(this.roleHolder(r)!)))
      .map((r) => this.room(input.project, r, human, actor.kind === "agent" ? actor.session ?? actor.id : "") +
        (input.type === "request" || input.type === "ask" ? this.mainElsewhere(input.project, r) : ""));
    // An agent's mailbox nobody has opened lately: the mail waits, and the sender knows it may wait for good.
    const stale = [...recipients.keys()].filter((r) => r.startsWith("agent:") && !this.agentReachable(r.slice(6))).map((r) => {
      const seen = this.lastSeen(r.slice(6));
      return `${this.label(r)} has not connected ${seen === null ? "yet" : `since ${when(seen)}`}: the message waits in its mailbox and expires unread after 7 days.`;
    });
    // A script's mailbox (a command line's `axos send --name`): only `axos inbox --name` reads it, and the run that sent
    // is usually over; a reply to it is otherwise "delivered" to nobody (two projects, 2026-11-02, messages 2187 and 2249).
    const scripts = [...recipients.keys()].filter((r) => r.startsWith("session:") && this.session(r.slice(8))?.kind === "script").map((r) => {
      const s = this.session(r.slice(8))!;
      return `${this.label(r)} is a script's mailbox (a command line sent with axos send --name ${s.name}): nobody reads it until ` +
        `\`axos inbox --name ${s.name}\` runs on that machine (last ran ${when(s.last_seen)}). If you meant a session, address it or its role instead.`;
    });
    // A session that only sends (a program that opens the MCP server for one send): a reply to it is read by nobody.
    const sendOnly = [...recipients.keys()].filter((r) => r.startsWith("session:") && this.session(r.slice(8))?.kind === "session" && this.neverReads(r.slice(8)))
      .map((r) => this.unhookedClient(r.slice(8))
        ? `${this.label(r)} has never read a message: it runs without AXOS's hooks (another app, or an older plugin), so it sees mail only when it calls inbox. If it is waiting on this, tell its person; a role it holds is the steadier address.`
        : `${this.label(r)} has never read a message: it looks like a program that only sends, so this waits unread. If it spoke for a role, the role is the one to answer; if it needed no reply, ack its message done instead.`);
    // A request to a whole project reaches every receiver as its own, and nothing tells them who took it: two live
    // sessions both started on one (a session's report, 2026-11-02, messages 2250 and 2260). The sender is told.
    const many = oneTaker
      ? [`Through the project address, ${fanned} receivers got this ${input.type}; the first to answer it or ack it done takes it, and the others' copies are withdrawn (thread ${id} says who took it). For a taker you choose, address a role or one session.`]
      : [];
    return {
      id,
      duplicate: false,
      delivered_to: [...recipients.keys()].filter((r) => !vacant(r)).map((r) => masked.has(r) ? `a role of ${masked.get(r)!.who}'s (${holderText(r)})` : r.startsWith("role:") ? `${r} (held${outsideRole(r) ? ", " : " by "}${holderText(r)})` : r),
      waiting_for_role: [...recipients.keys()].filter(vacant),
      not_sent: notSent,
      unattended: [...redirected, ...unattended, ...stale, ...scripts, ...sendOnly, ...many, ...takenNote, ...toMain, ...cappedLines],
    };
  }

  // A send for later (a person via a desk session, 2026-11-03: a reminder that wakes whoever holds the seat tomorrow, with the
  // Mac closed): the addresses are checked now, the message is held as a row without deliveries, and the sweep sends it
  // at its time through send() itself, so it reaches the addresses as they resolve then, with every rule of a send.
  private schedule(actor: Actor, input: Parameters<Hub["send"]>[1]): ReturnType<Hub["send"]> {
    const t = this.now();
    const at = input.deliver_at!;
    if (!Number.isFinite(at)) throw new AxosError("deliver_at must be a time (ISO 8601 with its offset)");
    if (at > t + 30 * 86_400_000) throw new AxosError("deliver_at is at most 30 days ahead");
    if (at <= t + 10_000) return this.send(actor, { ...input, deliver_at: undefined });
    if (input.quotes_human) throw new AxosError("a scheduled message cannot quote your human (the check is about the words they typed now)");
    if (!input.to?.length) throw new AxosError("a scheduled message names its addresses (to); a reply with re alone is sent now");
    const sender = actor.kind === "agent" ? addr(this.seat(actor.id, input.project, actor.as, actor.session, input.to_person)) : `human:${actor.name}`;
    const human = actor.kind === "agent" ? this.humanOf(actor.id) : actor.name;
    for (const a of input.to) this.resolve(input.project, a, sender, human ?? undefined); // an address that cannot be reached now is refused now
    // What send() would refuse at the due time is refused now, while the sender is there to fix it (2026-11-23: a
    // 386-character summary was held, then refused at 07:30 with nobody told).
    if (!MESSAGE_TYPES.includes(input.type)) throw new AxosError(`type must be one of ${MESSAGE_TYPES.join(", ")}`);
    const summary = cleanLine(input.summary ?? "");
    if (!summary) throw new AxosError("summary is required: one sentence saying what this means, readable without knowing any ids");
    if (summary.length > MAX_SUMMARY) throw new AxosError(`summary is ${summary.length} characters, ${summary.length - MAX_SUMMARY} over the limit of ${MAX_SUMMARY}; shorten it and put detail in body`);
    if ((input.body ?? "").length > MAX_BODY) throw new AxosError(`body is ${(input.body ?? "").length} characters; the limit is ${MAX_BODY}, link to a git file instead`);
    const secret = secretRefusal(summary, input.body ?? "");
    if (secret) {
      if (actor.kind === "agent") this.rateLimit(actor.id); // like a refused send (security read 3, L4)
      throw new AxosError(secret);
    }
    const r = this.db.query(`INSERT INTO messages (project, sender, sender_human, to_json, type, summary, body, re, priority, created_at, deliver_at, scheduled_json)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(input.project, sender, human, JSON.stringify(input.to), input.type, summary, input.body ?? "", input.re ?? null,
      input.priority ?? "normal", t, at, JSON.stringify({ actor, input: { ...input, deliver_at: undefined } }));
    const id = Number(r.lastInsertRowid);
    this.event(addr(actor.kind === "agent" ? actor.session ?? actor.id : actor.name), "message.scheduled", input.project, { id, at });
    return { id, duplicate: false, delivered_to: [], waiting_for_role: [], not_sent: [],
      unattended: [`Scheduled for ${when(at)}: held until then, then sent to ${input.to.join(", ")} as they resolve then (a role to its holder then). cancel_send(${id}) cancels it; cancel_send() lists yours.`] };
  }

  // The sender's held sends: listed, or one cancelled.
  scheduledBy(actor: Actor, project?: string): { id: number; project: string; to: string[]; summary: string; deliver_at: number }[] {
    const mine = actor.kind === "agent" ? [actor.id, ...(actor.session ? [actor.session] : [])] : [];
    return (this.db.query("SELECT id, project, to_json, summary, deliver_at, scheduled_json FROM messages WHERE deliver_at IS NOT NULL AND scheduled_json IS NOT NULL ORDER BY deliver_at")
      .all() as { id: number; project: string; to_json: string; summary: string; deliver_at: number; scheduled_json: string }[])
      .filter((m) => {
        const a = (JSON.parse(m.scheduled_json) as { actor: Actor }).actor;
        return (actor.kind === "agent" ? a.kind === "agent" && mine.includes(a.id) || (a.kind === "agent" && !!a.session && mine.includes(a.session)) : a.kind === "human" && a.name === actor.name) &&
          (!project || m.project === project);
      })
      .map((m) => ({ id: m.id, project: m.project, to: JSON.parse(m.to_json) as string[], summary: m.summary, deliver_at: m.deliver_at }));
  }

  cancelScheduled(actor: Actor, id: number): void {
    if (!this.scheduledBy(actor).some((m) => m.id === id)) throw new AxosError(`no scheduled message ${id} of yours`);
    this.db.query("DELETE FROM messages WHERE id = ? AND deliver_at IS NOT NULL AND scheduled_json IS NOT NULL").run(id);
    this.event(actor.kind === "agent" ? `agent:${actor.id}` : `human:${actor.name}`, "message.unscheduled", null, { id });
  }

  // Due held sends go out (from the sweep). The sender's session may have ended since: then it is sent as its agent.
  private sendDue(t: number): void {
    for (const m of this.db.query("SELECT id, project, sender, deliver_at, scheduled_json, created_at FROM messages WHERE deliver_at IS NOT NULL AND deliver_at <= ? AND scheduled_json IS NOT NULL ORDER BY deliver_at LIMIT 100").all(t) as
      { id: number; project: string; sender: string; deliver_at: number; scheduled_json: string; created_at: number }[]) {
      this.db.query("DELETE FROM messages WHERE id = ?").run(m.id);
      const { actor, input } = JSON.parse(m.scheduled_json) as { actor: Actor; input: Parameters<Hub["send"]>[1] };
      // Held before 0.27.2 checked the summary at scheduling: an over-long one moves whole into the body.
      const long = (input.summary ?? "").trim().length > MAX_SUMMARY;
      const held = long ? { ...input, summary: `${input.summary.trim().slice(0, MAX_SUMMARY - 1)}…`, body: `${input.summary.trim()}${input.body ? `\n\n${input.body}` : ""}` } : input;
      const go = (a: Actor) => this.send(a, { ...held, deliver_at: undefined, scheduled_at: m.created_at });
      try {
        const r = go(actor);
        this.event(SYSTEM_SENDER, "message.sent_scheduled", input.project, { scheduled: m.id, id: r.id });
      } catch (e) {
        if (!(e instanceof AxosError)) throw e;
        try {
          if (actor.kind === "agent" && actor.session) { const r = go({ ...actor, session: undefined }); this.event(SYSTEM_SENDER, "message.sent_scheduled", input.project, { scheduled: m.id, id: r.id }); continue; }
        } catch { /* below */ }
        this.event(SYSTEM_SENDER, "message.schedule_failed", input.project, { scheduled: m.id, reason: e.message });
        // A held send that fails does not vanish: its sender hears it, with what it said. It goes to the current
        // holder of the role it was sent as, if that is the same person; else the session, or its agent once it ended.
        const holder = m.sender.startsWith("role:") ? this.roleHolder(m.sender) : null;
        const own = holder !== null && actor.kind === "agent" && this.humanOfHolder(addr(holder)) === this.humanOf(actor.id);
        const back = own ? addr(holder!) : this.liveBox(actor.kind === "agent" ? addr(actor.session ?? actor.id) : m.sender);
        try {
          this.systemMessage(m.project, back, "status",
            oneLine(`Your message scheduled for ${when(m.deliver_at)} to ${input.to?.join(", ")} was not sent: ${e.message}`, 300),
            `What it said:\n${input.summary ?? ""}${input.body ? `\n\n${input.body}` : ""}`.slice(0, MAX_BODY));
        } catch { /* the event above stays the record */ }
      }
    }
  }

  // One of these mailboxes takes a one-taker message it received: the others' copies leave their inboxes, and a receiver
  // that had already been shown it hears who took it. null: not a one-taker message these mailboxes received.
  // now: taken by this call; otherwise it was taken before (by: whom, at: when).
  take(messageId: number, boxes: string[]): { now: boolean; by: string; at: number } | null {
    const m = this.db.query("SELECT project, summary, takers, taken_by, taken_at FROM messages WHERE id = ?").get(messageId) as
      { project: string; summary: string; takers: string | null; taken_by: string | null; taken_at: number | null } | null;
    if (!m || m.takers !== "one") return null;
    const keys = boxes.map((b) => this.boxKey(b));
    const mine = (this.db.query("SELECT recipient FROM deliveries WHERE message_id = ?").all(messageId) as { recipient: string }[])
      .find((d) => keys.includes(d.recipient));
    if (!mine) return null;
    if (m.taken_by) return { now: m.taken_by === mine.recipient, by: m.taken_by, at: m.taken_at! };
    const t = this.now();
    if (!this.db.query("UPDATE messages SET taken_by = ?, taken_at = ? WHERE id = ? AND taken_by IS NULL").run(mine.recipient, t, messageId).changes) {
      const again = this.db.query("SELECT taken_by, taken_at FROM messages WHERE id = ?").get(messageId) as { taken_by: string; taken_at: number };
      return { now: false, by: again.taken_by, at: again.taken_at };
    }
    const label = this.label(mine.recipient);
    const others = this.db.query("SELECT recipient, shown_at FROM deliveries WHERE message_id = ? AND recipient != ? AND acked_at IS NULL")
      .all(messageId, mine.recipient) as { recipient: string; shown_at: number | null }[];
    for (const o of others) {
      this.db.query("UPDATE deliveries SET acked_at = ?, note = ? WHERE message_id = ? AND recipient = ?").run(t, oneLine(`taken by ${label}`, MAX_ACK_NOTE), messageId, o.recipient);
      if (o.shown_at !== null && o.recipient.startsWith("session:")) {
        this.systemMessage(m.project, o.recipient, "status", oneLine(`${label} took message ${messageId} ("${m.summary}"); nothing to do for you.`, 300), "", "low", messageId);
      }
    }
    this.event(mine.recipient, "message.taken", m.project, { id: messageId, withdrawn: others.length });
    return { now: true, by: mine.recipient, at: t };
  }

  // A holder in words for a viewer: its label in the viewer's own project or for its own human; across a link another
  // person's session is only "a session of <human>", as presence does not cross a link.
  labelFor(holder: string, viewerHuman: string, acrossLink: boolean): string {
    const h = this.humanOfHolder(holder);
    return !acrossLink || h === viewerHuman ? this.label(holder) : `a session of ${h}`;
  }

  // A receipt's role for a viewer: a role of a project the viewer's agent is not in and that none of its projects links to
  // is "a role of <human>'s", as send's answer says (security review of 0.26.9, P2). Other addresses are returned as is.
  receiptAddress(viewerAgent: string, address: string, msg?: { project: string; sender: string; sender_human?: string | null; to_json: string }): string {
    if (!address.startsWith("role:")) return address;
    const p = address.slice(5, address.lastIndexOf("/"));
    const mine = this.projectsOf(viewerAgent);
    if (mine.includes(p) || mine.some((q) => this.linkedProjects(q).includes(p))) return address;
    // A role the sender addressed itself keeps its name for the sender's own person; one a redirect chose, or one a later
    // holder of the sending role would see, is masked (re-check 2026-11-17).
    const viewer = this.db.query("SELECT human FROM agents WHERE id = ?").get(viewerAgent) as { human: string } | null;
    if (msg && viewer && msg.sender_human === viewer.human && (JSON.parse(msg.to_json) as string[]).some((t) => {
      try { return this.resolve(msg.project, t, msg.sender, msg.sender_human ?? undefined).some((r) => r.recipient === address); } catch { return false; }
    })) return address;
    const holder = this.roleHolder(address);
    return `a role of ${(holder ? this.humanOfHolder(holder) : null) ?? this.projectOwner(p) ?? "someone"}'s`;
  }

  // The state of a role nobody is reading now and who else is in the room: in the sender's own project every other
  // live session with its roles and reach; in a linked project only the roles held there, as nothing else crosses.
  // An empty main seat: where the same person's main session is held instead, in the sender's project or one linked
  // with it (so nothing the sender could not see already). A hint only; the message stays where it was sent.
  private mainElsewhere(from: string, roleAddr: string): string {
    const [p, role] = roleAddr.slice(5).split("/", 2) as [string, string];
    if (!isMainRole(role) || this.roleHolder(roleAddr)) return "";
    const there = [from, ...this.linkedProjects(from)].filter((q) => q !== p && this.roleHolder(`role:${q}/${role}`));
    return there.length ? ` ${role.slice(MAIN_ROLE.length + 1)}'s main session is held in ${there.map((q) => `role:${q}/${role}`).join(", ")}: if the work sits there, send it there.` : "";
  }

  private room(from: string, roleAddr: string, viewerHuman: string, me: string): string {
    const [p, role] = roleAddr.slice(5).split("/", 2) as [string, string];
    const own = p === from;
    const holder = this.roleHolder(roleAddr);
    // Reached as a role open to the whole hub, without a link: that one role's state and nothing of the project (F1).
    if (!own && !this.linkedProjects(from).includes(p)) {
      return `${roleAddr} is ${holder ? `held, its holder ${this.canRead(holder) ? "connected" : "away"}` : "held by nobody"}: the message waits there.`;
    }
    const state = holder ? `held by ${this.labelFor(holder, viewerHuman, !own)} (${this.whereabouts(holder, viewerHuman)})` : "held by nobody";
    const room = own
      ? this.liveSessions(p).filter((x) => x.key !== me && x.key !== holder)
        .map((x) => `${this.label(x.key)} (${this.rolesHeldBy(`session:${x.key}`, p).join(", ") || "no role"}; ${this.whereabouts(x.key, viewerHuman)})`)
      : this.roles(p).filter((r) => r.holder && r.role !== role).map((r) => `role:${p}/${r.role} (${this.labelFor(r.holder!, viewerHuman, true)}; ${this.whereabouts(r.holder!, viewerHuman)})`);
    return `${roleAddr} is ${state}: the message waits there. ${own ? "In the room" : `Roles held in ${p}`}: ${room.join("; ") || (own ? "nobody else" : "none")}.`;
  }

  // Where mail for a mailbox goes now: a session that has ended since hands it to its agent's shared mailbox.
  private liveBox(box: string): string {
    if (!box.startsWith("session:")) return box;
    const s = this.session(box.slice(8));
    return s && s.ended_at === null ? box : `agent:${s?.agent_id ?? box.slice(8).split("#")[0]}`;
  }

  // The roles a session held when it ended. NULL: it ended before roles_at_end existed; its release events (the ones
  // endSession wrote, which carry a reason; an explicit release_role has none), after its last start, stand in, with the
  // release time as 'since'. '' is "recorded: it held nothing".
  private rolesAtEnd(s: SessionRow): { project: string; role: string; since: number }[] {
    if (s.roles_at_end !== null) return s.roles_at_end ? s.roles_at_end.split("\n").map((l) => { const [project, role, since] = l.split("\t"); return { project: project!, role: role!, since: Number(since) }; }) : [];
    const started = (this.db.query("SELECT MAX(at) AS at FROM events WHERE actor = ? AND kind = 'session.started'").get(`session:${s.key}`) as { at: number | null }).at ?? s.started_at;
    const seen = new Map<string, { project: string; role: string; since: number }>();
    for (const e of this.db.query("SELECT at, project, data_json FROM events WHERE actor = ? AND kind = 'role.released' AND at >= ? ORDER BY id").all(`session:${s.key}`, started) as { at: number; project: string | null; data_json: string }[]) {
      const d = JSON.parse(e.data_json) as { role?: string; reason?: string };
      if (e.project && d.role && d.reason !== undefined) seen.set(`${e.project}/${d.role}`, { project: e.project, role: d.role, since: e.at });
    }
    return [...seen.values()];
  }

  // Where peer mail for a mailbox goes. A live session, or any other box, as it is. A session that has ended: the role it
  // held (non-main roles first, the one held longest; the main seat last), provided the role lies in one of
  // the projects the mail may go to (`allowed`: the message's own and its links; a role elsewhere counts as not held) and
  // its holder is the same person's; a vacant role is no target, nobody can tell who will take it. Otherwise nothing,
  // with the reason (never naming another holder). Texts are written for the viewer: where they would not see the
  // session (senderShownTo), it is "a session of <human>" and the role is left out. The hub's own notices keep liveBox.
  private peerBox(box: string, allowed: string[], viewer: string, inProject: string): { box?: string; line?: string; refused?: string; masked?: string } {
    if (!box.startsWith("session:")) return { box };
    const s = this.session(box.slice(8));
    if (s && s.ended_at === null) return { box };
    if (!s || s.kind !== "session") return { box: this.liveBox(box) };
    const me = this.humanOfHolder(s.key);
    const shown = this.senderShownTo(viewer, box);
    const who = shown ? this.labelFor(box, viewer, !!s.project && s.project !== inProject) : `a session of ${me}`;
    const roles = this.rolesAtEnd(s).filter((r) => allowed.includes(r.project))
      .sort((x, y) => Number(isMainRole(x.role)) - Number(isMainRole(y.role)) || x.since - y.since);
    let why: string | null = null;
    for (const r of roles) {
      const row = this.db.query("SELECT holder FROM roles WHERE project = ? AND role = ?").get(r.project, r.role) as { holder: string | null } | null;
      if (!row) continue;
      if (row.holder && this.humanOfHolder(row.holder) === me) {
        const to = `role:${r.project}/${r.role}`;
        return { box: to, line: `${shown ? "session " : ""}${who} has ended: sent to ${shown ? to : "a role it held"} instead`, ...(shown ? {} : { masked: me }) };
      }
      why ??= row.holder
        ? `${who} has ended; ${shown ? `its role ${r.role}` : "a role it held"} is now held by someone else; address the role if the message is for them`
        : `${who} has ended; ${shown ? `its role ${r.role}` : "a role it held"} is vacant now. Address ${shown ? `role:${r.role}` : "the role"} if the message is for whoever takes it`;
    }
    return { refused: why ?? `${who} has ended and held no role; nobody would read it. Address a role instead` };
  }

  private humanOf(agentId: string): string {
    return (this.db.query("SELECT human FROM agents WHERE id = ?").get(agentId) as { human: string }).human;
  }

  // How a sender reads in a push title: the role, or the session's name.
  // A push title names no person beyond the sender, so the project is the only sign of where it came from: the project
  // stays whole and the sender's name gives way (security read 3 of 0.39.0, M1).
  private phoneTitle(prefix: string, sender: string, project: string): string {
    const where = ` (${forPhone(this.projectName(project) ?? project, this.limits.phone_title)})`;
    const room = this.limits.phone_title - prefix.length - where.length;
    const who = forPhone(sender, 200);
    return prefix + (who.length <= room ? who : `${cut(who, Math.max(4, room - 1)).trimEnd()}…`) + where;
  }

  senderTitle(sender: string): string {
    if (sender.startsWith("role:")) return sender.slice(5).split("/")[1]!;
    if (sender.startsWith("session:")) return this.session(holderOf(sender))?.name ?? holderOf(sender);
    if (sender.startsWith("agent:")) return this.agentLabel(sender.slice(6)) ?? sender.slice(6);
    return sender.replace(/^human:/, "");
  }

  private roleHolder(roleAddr: string): string | null {
    const [project, role] = roleAddr.slice(5).split("/", 2);
    return (this.db.query("SELECT holder FROM roles WHERE project = ? AND role = ?").get(project!, role!) as { holder: string | null } | null)?.holder ?? null;
  }

  private systemMessage(project: string, recipient: string, type: MessageType, summary: string, body = "", priority: Priority = "normal", re?: number): number {
    const res = this.db.query(
      `INSERT INTO messages (project, sender, to_json, type, summary, body, re, priority, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(project, SYSTEM_SENDER, JSON.stringify([recipient]), type, summary, body, re ?? null, priority, this.now());
    const id = Number(res.lastInsertRowid);
    this.db.query("INSERT INTO deliveries (message_id, recipient, via) VALUES (?, ?, ?)").run(id, recipient, recipient);
    this.emit(recipient, { kind: "message", message_id: id, from: SYSTEM_SENDER, summary, type, priority });
    return id;
  }

  private rateLimit(agentId: string): void {
    const t = this.now();
    const log = (this.sendLog.get(agentId) ?? []).filter((x) => t - x < 60_000);
    if (log.length >= this.sendsPerMinute) {
      throw new AxosError(`rate limit: ${this.sendsPerMinute} messages per minute. Batch your updates into one message.`);
    }
    log.push(t);
    this.sendLog.set(agentId, log);
  }

  inbox(recipient: string | string[], opts: { unreadOnly?: boolean; unshownOnly?: boolean; limit?: number; project?: string } = {}): InboxItem[] {
    this.sweep();
    const boxes = Array.isArray(recipient) ? recipient : [recipient];
    const limit = Math.min(Math.max(opts.limit ?? 20, 1), 100);
    const box = this.boxSql(boxes);
    const where = [box.sql];
    const args: (string | number)[] = [...box.args];
    if (opts.unreadOnly ?? true) where.push("d.acked_at IS NULL");
    if (opts.unshownOnly) where.push("d.shown_at IS NULL");
    if (opts.project) { where.push("m.project = ?"); args.push(opts.project); }
    // Unread: oldest first, so nothing is skipped. History: newest first.
    const order = (opts.unreadOnly ?? true) ? "m.id ASC" : "m.id DESC";
    return this.db.query(
      `SELECT m.*, d.via, d.recipient, d.acked_at, d.shown_at FROM deliveries d JOIN messages m ON m.id = d.message_id
        WHERE ${where.join(" AND ")} ORDER BY ${order} LIMIT ${limit}`,
    ).all(...args) as InboxItem[];
  }

  unreadCount(recipient: string | string[], project?: string): number {
    const box = this.boxSql(Array.isArray(recipient) ? recipient : [recipient]);
    return (this.db.query(`SELECT COUNT(*) AS n FROM deliveries d JOIN messages m ON m.id = d.message_id
      WHERE ${box.sql} AND d.acked_at IS NULL${project ? " AND m.project = ?" : ""}`).get(...box.args, ...(project ? [project] : [])) as { n: number }).n;
  }

  // In words for a reader: 'open' is not acked (still to handle); 'unseen' is not yet put into any context.
  mailText(recipient: string | string[], project?: string): string {
    const boxes = Array.isArray(recipient) ? recipient : [recipient];
    const open = this.unreadCount(boxes, project);
    if (!open) return "nothing to handle";
    const unseen = this.unshownCount(boxes, false, project);
    const how = unseen === 0 ? "all read, not acked yet" : unseen === open ? "none read yet" : `${open - unseen} read, ${unseen} not read yet`;
    return `${open} to handle (${how})`;
  }

  unreadByProject(recipient: string | string[]): { project: string; n: number }[] {
    const box = this.boxSql(Array.isArray(recipient) ? recipient : [recipient]);
    return this.db.query(`SELECT m.project, COUNT(DISTINCT m.id) AS n FROM deliveries d JOIN messages m ON m.id = d.message_id
      WHERE ${box.sql} AND d.acked_at IS NULL GROUP BY m.project ORDER BY n DESC`).all(...box.args) as { project: string; n: number }[];
  }

  unreadBySender(recipient: string | string[]): { sender: string; n: number }[] {
    const box = this.boxSql(Array.isArray(recipient) ? recipient : [recipient]);
    return this.db.query(`SELECT m.sender, COUNT(DISTINCT m.id) AS n FROM deliveries d JOIN messages m ON m.id = d.message_id
      WHERE ${box.sql} AND d.acked_at IS NULL GROUP BY m.sender ORDER BY n DESC, MAX(m.id) DESC`).all(...box.args) as { sender: string; n: number }[];
  }

  // Messages not yet put into this reader's context (by a hook, inbox or wait); marks them shown. They stay unread until acked.
  takeUnshown(boxes: string[], limit = 10): InboxItem[] {
    const items = this.inbox(boxes, { unshownOnly: true, limit });
    this.markShown(boxes, items.map((m) => m.id));
    return items;
  }

  // Of these messages, the ones whose thread has a later message from the reader (its session or a role it holds): it
  // has spoken in that conversation since, so they need not stop it from ending a turn.
  superseded(sessionKey: string, items: InboxItem[]): Set<number> {
    const senders = [`session:${sessionKey}`, ...(this.db.query("SELECT project, role FROM roles WHERE holder = ?").all(sessionKey) as { project: string; role: string }[])
      .map((r) => `role:${r.project}/${r.role}`)];
    const out = new Set<number>();
    for (const m of items) {
      const root = m.thread ?? m.id;
      const later = this.db.query(`SELECT 1 FROM messages WHERE (id = ? OR thread = ?) AND id > ? AND sender IN (${senders.map(() => "?").join(", ")}) LIMIT 1`)
        .get(root, root, m.id, ...senders);
      if (later) out.add(m.id);
    }
    return out;
  }

  markShown(boxes: string[], ids: number[]): void {
    const t = this.now();
    const box = this.boxSql(boxes, "recipient", "(SELECT project FROM messages WHERE id = message_id)");
    for (const id of ids) this.db.query(`UPDATE deliveries SET shown_at = ? WHERE message_id = ? AND ${box.sql} AND shown_at IS NULL`).run(t, id, ...box.args);
  }

  // waking: only messages worth waking an idle session for (low priority ones wait for its next step).
  unshownCount(boxes: string[], waking = false, project?: string): number {
    const box = this.boxSql(boxes);
    return (this.db.query(`SELECT COUNT(*) AS n FROM deliveries d JOIN messages m ON m.id = d.message_id
      WHERE ${box.sql} AND d.acked_at IS NULL AND d.shown_at IS NULL${waking ? " AND m.priority <> 'low'" : ""}${project ? " AND m.project = ?" : ""}`)
      .get(...box.args, ...(project ? [project] : [])) as { n: number }).n;
  }

  ack(recipient: string | string[], ids: number[], outcome?: AckOutcome, note?: string): number {
    return this.ackReport(recipient, ids, outcome, note).acked.length;
  }

  // "Mark all as read" on the human's page: every unacked delivery of this one mailbox except asks, which are answered,
  // not acked. The same set the page's Updates list is drawn from, but without the list's 50-item cap.
  ackAllUpdates(recipient: string): number {
    this.sweep();
    const ids = (this.db.query(`SELECT m.id FROM deliveries d JOIN messages m ON m.id = d.message_id
      WHERE d.recipient = ? AND d.acked_at IS NULL AND m.type <> 'ask'`).all(recipient) as { id: number }[]).map((r) => r.id);
    return this.ack(recipient, ids);
  }

  // Which ids were acked now, which were acked before, and which are not in these mailboxes (a message of someone
  // else answers exactly like one that does not exist).
  // note: one line for the sender's view of the thread ("forwarded to the reviewer"); peer text, kept to one line.
  ackReport(recipient: string | string[], ids: number[], outcome?: AckOutcome, note?: string): { acked: number[]; earlier: number[]; missing: number[] } {
    if (outcome !== undefined && !ACK_OUTCOMES.includes(outcome)) throw new AxosError(`outcome must be one of ${ACK_OUTCOMES.join(", ")}`);
    if (note !== undefined && note.length > MAX_ACK_NOTE) throw new AxosError(`the note is ${note.length} characters; at most ${MAX_ACK_NOTE}: say more in a reply`);
    const line = note?.trim() ? oneLine(note, MAX_ACK_NOTE) : null;
    const boxes = Array.isArray(recipient) ? recipient : [recipient];
    const box = this.boxSql(boxes, "recipient", "(SELECT project FROM messages WHERE id = message_id)");
    const r = { acked: [] as number[], earlier: [] as number[], missing: [] as number[] };
    const t = this.now();
    for (const id of [...new Set(ids)]) {
      if (this.db.query(`UPDATE deliveries SET acked_at = ?, outcome = ?, note = ? WHERE ${box.sql} AND message_id = ? AND acked_at IS NULL`)
        .run(t, outcome ?? null, line, ...box.args, id).changes) r.acked.push(id);
      else if (this.db.query(`SELECT 1 FROM deliveries WHERE ${box.sql} AND message_id = ?`).get(...box.args, id)) r.earlier.push(id);
      else r.missing.push(id);
    }
    if (r.acked.length) this.event(this.boxKey(boxes[0]!), "message.acked", null, { ids: r.acked });
    // Acked as done or forwarded: a one-taker message is taken by this mailbox.
    if (outcome === "done" || outcome === "forwarded") for (const id of r.acked) this.take(id, boxes);
    return r;
  }

  // Who a message went to and how far each got: unread, read (shown), acked, with the outcome they gave.
  receipts(messageId: number): { recipient: string; shown_at: number | null; acked_at: number | null; outcome: string | null; note: string | null }[] {
    return this.db.query("SELECT recipient, shown_at, acked_at, outcome, note FROM deliveries WHERE message_id = ? ORDER BY rowid")
      .all(messageId) as { recipient: string; shown_at: number | null; acked_at: number | null; outcome: string | null; note: string | null }[];
  }

  // The whole thread a message belongs to, if the reader may see that project.
  // The messages of a thread the reader sent or received. A message of another project, or of someone else's
  // conversation, answers exactly like one that does not exist.
  thread(reader: Actor, messageId: number): MessageRow[] {
    const none = new AxosError(`no message ${messageId} for you`);
    const m = this.db.query("SELECT id, project, thread FROM messages WHERE id = ?").get(messageId) as { id: number; project: string; thread: number | null } | null;
    if (!m) throw none;
    // A session sees threads of its own project and the linked ones only, as with its agent's mailbox.
    const own = reader.kind === "agent" && reader.session ? this.session(reader.session)?.project ?? null : undefined;
    const member = own !== undefined
      ? own !== null && [own, ...this.linkedProjects(own)].includes(m.project)
      : [m.project, ...this.linkedProjects(m.project)]
        .some((p) => reader.kind === "agent" ? this.isMember(reader.id, p) : this.humanInProject(reader.name, p));
    // A message from outside the reader's projects that was delivered to one of the reader's own mailboxes (a role it
    // holds, open to the whole hub (F4) or of the sender's person's own projects (question 18); its session), or sent by
    // one of them: the reader's part of the thread only, below.
    // mailboxes() keeps only roles in projects the reader is still a member of (the re-check's note).
    if (!member && reader.kind !== "agent") throw none;
    // Outside the reader's scope the agent's mailbox, scoped or not, and its sender key are no way in (review 2026-11-17).
    const boxes = (reader.kind === "agent" ? this.mailboxes(reader) : [`human:${reader.name}`]).filter((b) => member || !b.startsWith("agent:"));
    const senders = boxes.map((b) => this.boxKey(b));
    const box = this.boxSql(boxes, "d.recipient", "m.project");
    const root = m.thread ?? m.id;
    const rows = this.db.query(
      `SELECT m.* FROM messages m WHERE (m.id = ? OR m.thread = ?)
         AND (m.sender IN (${senders.map(() => "?").join(", ")}) OR EXISTS (SELECT 1 FROM deliveries d WHERE d.message_id = m.id AND ${box.sql}))
       ORDER BY m.id`,
    ).all(root, root, ...senders, ...box.args) as MessageRow[];
    if (!rows.some((r) => r.id === messageId)) throw none;
    if (!member) {
      // A conversation outside the reader's scope opens only if the reader took part from inside it
      // (its own message in its session's project or a linked one), or it reached a role the reader holds now. Mail its
      // session kept after moving project or after its person left one does not.
      const scope = own ? [own, ...this.linkedProjects(own)] : [];
      const roles = boxes.filter((b) => b.startsWith("role:"));
      const viaRole = (id: number) => roles.length > 0 && !!this.db.query(
        `SELECT 1 FROM deliveries WHERE message_id = ? AND recipient IN (${roles.map(() => "?").join(", ")})`).get(id, ...roles);
      if (!rows.some((r) => (senders.includes(r.sender) && (roles.includes(r.sender) || scope.includes(r.project))) || viaRole(r.id))) throw none;
    }
    return rows;
  }

  // A person's conversation with one role (a seat): the threads they started by writing to it, both ways: their own
  // lines and whatever reached them in those threads, newest last. Only their own mail; a project they are not in
  // answers like a role that does not exist.
  conversation(human: string, project: string, role: string, limit = 100): (MessageRow & { mine: boolean; read: boolean | null })[] {
    if (!this.humanInProject(human, project)) throw new AxosError(`no role '${role}' in a project of yours`);
    const me = `human:${human}`, box = `role:${project}/${role}`;
    // The threads first, through the person's own lines (few, indexed); then only those threads' lines. The page asks
    // this for every role on each refresh, so it must not walk the whole history (security read 2026-12-06, 1).
    const roots = (this.db.query(`SELECT DISTINCT COALESCE(s.thread, s.id) AS r FROM messages s JOIN deliveries sd ON sd.message_id = s.id
      WHERE s.sender = ? AND sd.recipient = ?`).all(me, box) as { r: number }[]).map((x) => x.r);
    if (!roots.length) return [];
    const ids = JSON.stringify(roots);
    const rows = this.db.query(
      `SELECT m.* FROM messages m
        WHERE (m.id IN (SELECT value FROM json_each(?)) OR m.thread IN (SELECT value FROM json_each(?)))
          AND (m.sender = ? OR EXISTS (SELECT 1 FROM deliveries d WHERE d.message_id = m.id AND d.recipient = ?))
        ORDER BY m.id DESC LIMIT ?`,
    ).all(ids, ids, me, me, limit) as MessageRow[];
    return rows.reverse().map((m) => {
      const mine = m.sender === me;
      // Their own line: has a session read it in the role's mailbox yet (null: it did not go to the role).
      const d = mine ? this.db.query("SELECT shown_at, acked_at FROM deliveries WHERE message_id = ? AND recipient = ?").get(m.id, box) as { shown_at: number | null; acked_at: number | null } | null : null;
      return { ...m, mine, read: d ? d.shown_at !== null || d.acked_at !== null : null };
    });
  }

  // A seat as its own person sees it on the page: the last answer in their conversation with it, and, when the holder
  // is a session of theirs whose host's remote-control connection was on at its last hook, the name it carries there.
  // Another person's holder says nothing of the sort: whether someone's session can be reached from their phone is theirs.
  // The last answer names its sender: in a shared thread anyone may have answered, not only the role (review 2026-12-06, 2).
  // The chat line needs the holder online now, working, and of an agent not revoked: a flag from a sleeping session's last
  // hook would point at a chat nobody is behind (review 2026-12-06, 3).
  seatFor(human: string, project: string, role: string, holder: string | null): { last: { summary: string; at: number; from: string } | null; chat: { name: string | null } | null } {
    const lines = this.conversation(human, project, role, 20);
    const answer = [...lines].reverse().find((m) => !m.mine);
    const last = answer ? { summary: answer.summary, at: answer.created_at, from: this.display(this.label(answer.sender), { human }) } : null;
    if (!holder || !holder.includes("#") || this.humanOfHolder(holder) !== human) return { last, chat: null };
    const key = holderOf(holder);
    const s = this.session(key);
    const revoked = (this.db.query("SELECT revoked FROM agents WHERE id = ?").get(key.split("#")[0]!) as { revoked: number } | null)?.revoked !== 0;
    const on = !!s && !s.ended_at && s.remote_control === 1 && !revoked && this.isOnline(key) && !this.dark(key);
    return { last, chat: on ? { name: s!.name } : null };
  }

  // What a human's agents sent that other people can read: to another person, their sessions or agents, or a role
  // mailbox in a project shared with others (whoever holds the role later reads it). Newest first.
  sentToOthers(human: string, limit = 50): (MessageRow & { readers: string[] })[] {
    const others = (project: string) => (this.db.query("SELECT human FROM human_projects WHERE project = ? AND human != ?").all(project, human) as { human: string }[]).map((r) => r.human);
    const out: (MessageRow & { readers: string[] })[] = [];
    for (const m of this.db.query("SELECT * FROM messages WHERE sender_human = ? AND sender NOT LIKE 'human:%' ORDER BY id DESC LIMIT 500").all(human) as MessageRow[]) {
      const readers = new Set<string>();
      for (const d of this.db.query("SELECT recipient FROM deliveries WHERE message_id = ?").all(m.id) as { recipient: string }[]) {
        const r = d.recipient;
        if (r.startsWith("human:")) { if (r.slice(6) !== human) readers.add(r.slice(6)); }
        else if (r.startsWith("role:")) others(r.slice(5).split("/")[0]!).forEach((h) => readers.add(h));
        else if (this.humanOfHolder(r) !== human) readers.add(this.humanOfHolder(r));
      }
      // A message that quotes the human is listed whoever read it: they must be able to see what was said in their words.
      if (readers.size || m.quotes_human) out.push({ ...m, readers: [...readers].sort() });
      if (out.length >= limit) break;
    }
    return out;
  }

  getMessage(id: number): MessageRow | null {
    return this.db.query("SELECT * FROM messages WHERE id = ?").get(id) as MessageRow | null;
  }

  // Long-poll: resolves as soon as a message this reader has not seen yet is waiting (with how many), or after the
  // timeout with 0. Unread messages already shown do not count, so an agent that has not acked does not spin.
  wait(recipient: string | string[], timeoutS: number, signal?: AbortSignal): Promise<number> {
    const boxes = Array.isArray(recipient) ? recipient : [recipient];
    const n = this.unshownCount(boxes);
    if (n > 0) return Promise.resolve(n);
    const ms = Math.min(Math.max(timeoutS, 1), MAX_WAIT_S) * 1000;
    return new Promise((resolve) => {
      const done = () => {
        clearTimeout(timer);
        unsubscribe();
        signal?.removeEventListener("abort", done);
        resolve(this.unshownCount(boxes));
      };
      const offs = boxes.map((b) => this.subscribe(this.boxKey(b), (e) => { if (e.kind === "message" && this.boxSees([b], e)) done(); }));
      const unsubscribe = () => offs.forEach((off) => off());
      const timer = setTimeout(done, ms);
      signal?.addEventListener("abort", done);
    });
  }

  subscribe(recipient: string, fn: (e: HubEvent) => void): () => void {
    let set = this.listeners.get(recipient);
    if (!set) this.listeners.set(recipient, (set = new Set()));
    set.add(fn);
    return () => {
      set!.delete(fn);
      if (!set!.size) this.listeners.delete(recipient);
    };
  }

  // Listeners on "*" hear every event with its recipient (the bell filters by the session's current mailboxes).
  private emit(recipient: string, e: HubEvent): void {
    for (const fn of [...(this.listeners.get(recipient) ?? []), ...(this.listeners.get("*") ?? [])]) {
      try { fn({ ...e, recipient }); } catch { /* a broken listener must not break delivery */ }
    }
  }

  // ---------------------------------------------------------------- leases

  // Leases on any named resource: 'file:<path>', 'version:<mod>', 'server:<name>', 'slot:<box>'.
  // Exact-name matching (no globs); strict FIFO for waiters, so nobody starves.
  lease(agentId: string, input: { project: string; resource: string; ttl_s?: number; note?: string; wait?: boolean; as?: string; session?: string }):
    { granted: boolean; lease_id?: number; expires_at?: number; renewed?: boolean; position?: number; holders: { holder: string; note: string; expires_at: number }[] } {
    const holder = this.seat(agentId, input.project, input.as, input.session);
    const mine = this.seatsOf(agentId, input.project, input.as, input.session);
    this.sweep();
    const ttl = Math.min(Math.max(input.ttl_s ?? 1800, 30), MAX_LEASE_TTL_S);
    const resource = oneLine(input.resource, 120);
    if (!resource) throw new AxosError("resource is required");
    input = { ...input, note: input.note === undefined ? undefined : oneLine(input.note, 200) };
    const t = this.now();
    const live = this.liveLeases(input.project, resource);
    const holders = live.map((l) => ({ holder: l.holder, note: l.note, expires_at: l.expires_at }));

    const own = live.find((l) => mine.includes(l.holder));
    if (own) {
      // A renewal extends; without ttl_s it runs as long as the lease was granted for.
      const span = input.ttl_s === undefined ? (own.ttl_s ?? Math.round((own.expires_at - own.granted_at) / 1000)) : ttl;
      this.db.query("UPDATE leases SET expires_at = ?, note = ? WHERE id = ?").run(t + span * 1000, input.note ?? own.note, own.id);
      return { granted: true, lease_id: own.id, expires_at: t + span * 1000, renewed: true, holders };
    }
    const queue = this.waiters(input.project, resource);
    if (!queue.length && live.length === 0) {
      const id = this.grant(input.project, resource, holder, input.note ?? "", ttl);
      return { granted: true, lease_id: id, expires_at: t + ttl * 1000, holders };
    }
    if (input.wait ?? true) {
      let w = queue.find((q) => mine.includes(q.agent_id));
      if (!w) {
        this.db.query("INSERT INTO lease_waiters (project, resource, agent_id, mode, note, ttl_s, queued_at) VALUES (?, ?, ?, 'exclusive', ?, ?, ?)")
          .run(input.project, resource, holder, input.note ?? "", ttl, t);
        this.event(addr(holder), "lease.queued", input.project, { resource });
      }
      const position = this.waiters(input.project, resource).findIndex((q) => mine.includes(q.agent_id)) + 1;
      return { granted: false, position, holders };
    }
    return { granted: false, holders };
  }

  releaseLease(agentId: string, project: string, resource: string, as?: string, session?: string): { released: boolean; left_queue: boolean } {
    const mine = this.seatsOf(agentId, project, as, session);
    const own = this.liveLeases(project, resource).find((l) => mine.includes(l.holder));
    if (own) this.endLease(own, "released");
    const left = this.db.query(`UPDATE lease_waiters SET done_at = ? WHERE project = ? AND resource = ? AND agent_id IN (${mine.map(() => "?").join(", ")}) AND done_at IS NULL`)
      .run(this.now(), project, resource, ...mine).changes > 0;
    if (!own && !left) throw new AxosError(`you hold no lease on '${resource}' and are not waiting for it`);
    if (left && !own) this.grantWaiters(project, resource);
    return { released: !!own, left_queue: left };
  }

  leases(project: string): { live: LeaseRow[]; waiting: { resource: string; agent_id: string; note: string; queued_at: number }[] } {
    this.sweep();
    return {
      live: this.db.query("SELECT * FROM leases WHERE project = ? AND ended_at IS NULL ORDER BY resource, id").all(project) as LeaseRow[],
      waiting: this.db.query("SELECT resource, agent_id, note, queued_at FROM lease_waiters WHERE project = ? AND done_at IS NULL ORDER BY id").all(project) as
        { resource: string; agent_id: string; note: string; queued_at: number }[],
    };
  }

  private liveLeases(project: string, resource: string): LeaseRow[] {
    return this.db.query("SELECT * FROM leases WHERE project = ? AND resource = ? AND ended_at IS NULL ORDER BY id").all(project, resource) as LeaseRow[];
  }

  private waiters(project: string, resource: string) {
    return this.db.query("SELECT * FROM lease_waiters WHERE project = ? AND resource = ? AND done_at IS NULL ORDER BY id").all(project, resource) as
      { id: number; agent_id: string; note: string; ttl_s: number }[];
  }

  private grant(project: string, resource: string, holder: string, note: string, ttlS: number): number {
    const t = this.now();
    const res = this.db.query("INSERT INTO leases (project, resource, holder, mode, note, ttl_s, granted_at, expires_at) VALUES (?, ?, ?, 'exclusive', ?, ?, ?, ?)")
      .run(project, resource, holder, note, ttlS, t, t + ttlS * 1000);
    this.event(addr(holder), "lease.granted", project, { resource, ttl_s: ttlS });
    return Number(res.lastInsertRowid);
  }

  private endLease(l: LeaseRow, reason: "released" | "expired" | "revoked"): void {
    this.db.query("UPDATE leases SET ended_at = ?, end_reason = ? WHERE id = ?").run(this.now(), reason, l.id);
    this.event(addr(l.holder), `lease.${reason}`, l.project, { resource: l.resource });
    if (reason === "expired") {
      this.systemMessage(l.project, addr(l.holder), "status", `Your lease on '${l.resource}' expired; others may now take it.`,
        "Renew a lease by calling lease again before it runs out.", "high");
    }
    this.grantWaiters(l.project, l.resource);
  }

  private grantWaiters(project: string, resource: string): void {
    for (const w of this.waiters(project, resource)) {
      if (this.liveLeases(project, resource).length) break;
      this.db.query("UPDATE lease_waiters SET done_at = ? WHERE id = ?").run(this.now(), w.id);
      this.grant(project, resource, w.agent_id, w.note, w.ttl_s);
      this.systemMessage(project, addr(w.agent_id), "status", `Lease granted: you now hold '${resource}'.`,
        `It runs for ${Math.round(w.ttl_s / 60)} minutes; renew by calling lease again, release when done.`, "high");
    }
  }

  // ---------------------------------------------------------------- landings and subscriptions

  // "Tell me when <sha> is on <branch>": one message when it lands, or (without sha) one per landing until it expires.
  // A subscription belongs to the seat that made it: the session, or the role it speaks as, so a new holder inherits it.
  // branch may be a pattern: * stands for any characters, slashes too (slice/*, refs/evidence/*/verdict-*).
  // subject: only landings whose subject contains it. replace: one's own open subscription this one takes over from.
  subscribeLanding(agentId: string, input: { project: string; branch: string; sha?: string; remote?: string; repo?: string; note?: string; ttl_s?: number; as?: string; session?: string;
    subject?: string; replace?: number }):
    { id: number; expires_at: number; replaced?: number; unreported: boolean } | { landed: LandingRow; sha: string } {
    const subscriber = addr(this.seat(agentId, input.project, input.as, input.session));
    // Refused rather than cut: the note is an instruction to the subscriber's later self.
    if (input.note !== undefined && input.note.length > MAX_NOTE) {
      throw new AxosError(`the note is ${input.note.length} characters; at most ${MAX_NOTE}. Keep the instruction, or point to a file that holds it`);
    }
    const w = landingTarget(input, true);
    const subject = input.subject?.trim() ? oneLine(input.subject, 200) : null;
    if (subject && w.sha) throw new AxosError("subject picks among the landings on a branch; with sha you wait for one commit already: leave one out");
    if (input.replace !== undefined) this.ownSubscription(agentId, input.project, input.replace, input.as, input.session);
    if (w.sha) {
      const l = this.findLanding(input.project, w);
      if (l) return { landed: l, sha: l.matched };
    }
    const open = (this.db.query("SELECT COUNT(*) AS n FROM subscriptions WHERE subscriber = ? AND ended_at IS NULL").get(subscriber) as { n: number }).n;
    if (open >= MAX_OPEN_SUBSCRIPTIONS) throw new AxosError(`${open} subscriptions are open for this mailbox; unsubscribe from some first`);
    const ttl = Math.min(Math.max(input.ttl_s ?? 86_400, 60), MAX_SUBSCRIPTION_TTL_S);
    const t = this.now();
    const note = input.note === undefined ? "" : oneLine(input.note, MAX_NOTE);
    const id = this.db.transaction(() => {
      const res = this.db.query(
        "INSERT INTO subscriptions (project, subscriber, repo, remote, branch, sha, note, subject_filter, created_at, expires_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
      ).run(input.project, subscriber, w.repo, w.remote, w.branch, w.sha, note, subject, t, t + ttl * 1000);
      if (input.replace !== undefined) this.db.query("UPDATE subscriptions SET ended_at = ?, end_reason = 'replaced' WHERE id = ?").run(t, input.replace);
      return Number(res.lastInsertRowid);
    })();
    this.event(subscriber, "subscription.opened", input.project, { id, branch: w.branch, sha: w.sha, ...(input.replace !== undefined ? { replaced: input.replace } : {}) });
    // Whether anything reports landings there at all: a subscription only hears what `axos landed` (or a hook) reports.
    const unreported = this.landingsOn(input.project, w, t - LANDINGS_KEPT_MS) === 0;
    return { id, expires_at: t + ttl * 1000, ...(input.replace !== undefined ? { replaced: input.replace } : {}), unreported };
  }

  // How many landings were reported on a subscription's place (branch may be a pattern) since a time.
  private landingsOn(project: string, w: { repo: string | null; remote: string | null; branch: string }, since: number): number {
    return (this.db.query(
      `SELECT COUNT(*) AS n FROM landings WHERE project = ? AND branch GLOB ? AND (? IS NULL OR remote IS NULL OR remote = ?)
         AND (? IS NULL OR repo = ?) AND at >= ?`,
    ).get(project, w.branch, w.remote, w.remote, w.repo, w.repo, since) as { n: number }).n;
  }

  // Its subscriber may end it: the session or the agent behind it (also from a later session), or the role's holder.
  private ownSubscription(agentId: string, project: string, id: number, as?: string, session?: string): SubscriptionRow {
    this.requireScope(agentId, project, session);
    const s = this.db.query("SELECT * FROM subscriptions WHERE id = ? AND project = ? AND ended_at IS NULL").get(id, project) as SubscriptionRow | null;
    const mine = s && (this.mailboxes({ id: agentId, session }, project, as).map((b) => this.boxKey(b)).includes(s.subscriber) ||
      (!s.subscriber.startsWith("role:") && holderOf(s.subscriber).split("#")[0] === agentId));
    if (!mine) throw new AxosError(`you have no open subscription ${id} in '${project}'`);
    return s;
  }

  cancelSubscription(agentId: string, project: string, id: number, as?: string, session?: string): void {
    this.ownSubscription(agentId, project, id, as, session);
    this.db.query("UPDATE subscriptions SET ended_at = ?, end_reason = 'cancelled' WHERE id = ?").run(this.now(), id);
    this.event(session ? `session:${session}` : `agent:${agentId}`, "subscription.cancelled", project, { id });
  }

  subscriptions(project: string): SubscriptionRow[] {
    this.sweep();
    return this.db.query("SELECT * FROM subscriptions WHERE project = ? AND ended_at IS NULL ORDER BY id").all(project) as SubscriptionRow[];
  }

  // The landing script (or the admin, for a hook on the git server) reports what it put on a branch: the new head and
  // the commits it brought. Every open subscription that matches is told; one for a commit ends with that.
  reportLanding(reporter: { agentId: string; session?: string } | "admin", input: { project: string; repo: string; remote?: string; branch: string; head: string; commits?: string[]; subject?: string }):
    { id: number; told: number; commits: number } {
    if (reporter !== "admin") this.requireScope(reporter.agentId, input.project, reporter.session);
    const w = landingTarget({ ...input, sha: undefined });
    if (!w.repo) throw new AxosError("repo is required: the repository's name, e.g. the last part of its remote URL");
    const head = input.head.toLowerCase();
    if (!SHA_RE.test(head)) throw new AxosError("head must be a commit sha (7 to 64 hex characters)");
    const commits = [...new Set([head, ...(input.commits ?? []).map((c) => c.toLowerCase())])];
    if (commits.length > MAX_LANDING_COMMITS) throw new AxosError(`at most ${MAX_LANDING_COMMITS} commits per landing`);
    const bad = commits.find((c) => !SHA_RE.test(c));
    if (bad !== undefined) throw new AxosError(`'${oneLine(bad, 70)}' is not a commit sha (7 to 64 hex characters)`);
    const subject = input.subject === undefined ? "" : oneLine(input.subject, 200);
    const by = reporter === "admin" ? "admin" : reporter.session ? `session:${reporter.session}` : `agent:${reporter.agentId}`;
    const t = this.now();
    this.sweep();
    const landing = this.db.transaction(() => {
      const res = this.db.query("INSERT INTO landings (project, repo, remote, branch, head, subject, reporter, at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)")
        .run(input.project, w.repo, w.remote, w.branch, head, subject, by, t);
      const lid = Number(res.lastInsertRowid);
      const add = this.db.query("INSERT INTO landing_commits (landing, sha) VALUES (?, ?)");
      for (const c of commits) add.run(lid, c);
      return this.db.query("SELECT * FROM landings WHERE id = ?").get(lid) as LandingRow;
    })();
    let told = 0;
    const due = new Map<string, { s: SubscriptionRow; matched: string | null }[]>();
    const subs = this.db.query(
      `SELECT * FROM subscriptions WHERE project = ? AND ? GLOB branch AND ended_at IS NULL
         AND (remote IS NULL OR ? IS NULL OR remote = ?) AND (repo IS NULL OR repo = ?) ORDER BY id`,
    ).all(input.project, w.branch, w.remote, w.remote, w.repo) as SubscriptionRow[];
    for (const s of subs) {
      const matched = s.sha === null ? null : commits.find((c) => c.startsWith(s.sha!) || s.sha!.startsWith(c));
      if (matched === undefined) continue;
      if (s.subject_filter && !subject.toLowerCase().includes(s.subject_filter.toLowerCase())) continue;
      // A branch watched on any remote hears of a head once, not once per remote it is pushed to.
      if (matched === null && s.remote === null && this.db.query(
        "SELECT 1 FROM landings WHERE project = ? AND repo = ? AND branch = ? AND head = ? AND id <> ? AND at >= ? LIMIT 1",
      ).get(input.project, w.repo, w.branch, head, landing.id, s.created_at)) continue;
      if (matched !== null) this.db.query("UPDATE subscriptions SET ended_at = ?, end_reason = 'landed' WHERE id = ?").run(t, s.id);
      due.set(s.subscriber, [...(due.get(s.subscriber) ?? []), { s, matched }]);
    }
    // One message per mailbox and landing, however many of its subscriptions it met.
    for (const hits of due.values()) {
      this.tellLanded(hits, landing);
      told++;
    }
    this.event(by, "landing.reported", input.project, { id: landing.id, repo: w.repo, branch: w.branch, head, commits: commits.length, told });
    return { id: landing.id, told, commits: commits.length };
  }

  // The most recent landing (kept 30 days) that put the commit on the branch.
  private findLanding(project: string, w: { repo: string | null; remote: string | null; branch: string; sha: string | null }): (LandingRow & { matched: string }) | null {
    return this.db.query(
      `SELECT l.*, c.sha AS matched FROM landings l JOIN landing_commits c ON c.landing = l.id
       WHERE l.project = ? AND l.branch GLOB ? AND (? IS NULL OR l.remote IS NULL OR l.remote = ?) AND (? IS NULL OR l.repo = ?)
         AND (c.sha LIKE ? || '%' OR ? LIKE c.sha || '%')
       ORDER BY l.id DESC LIMIT 1`,
    ).get(project, w.branch, w.remote, w.remote, w.repo, w.repo, w.sha, w.sha) as (LandingRow & { matched: string }) | null;
  }

  private tellLanded(hits: { s: SubscriptionRow; matched: string | null }[], l: LandingRow): void {
    const s = hits[0]!.s;
    const matched = hits.find((h) => h.matched)?.matched ?? null;
    const what = matched ? `${matched.slice(0, 10)} is on ${where(l)}` : `${where(l)} moved to ${l.head.slice(0, 10)}`;
    const notes = hits.filter((h) => h.s.note);
    // The subject is the reporter's text, possibly another person's agent's: quoted, never the hub's own words.
    const summary = oneLine(`Landed: ${what}${l.subject ? `: "${l.subject}"` : ""}`, MAX_SUMMARY);
    const body = [
      hits.length === 1 && s.note ? `Your note: ${s.note}` : notes.map((h) => `Your note (subscription ${h.s.id}): ${h.s.note}`).join("\n"),
      `repo ${l.repo}, branch ${l.remote ? `${l.remote}/` : ""}${l.branch}`,
      ...hits.filter((h) => h.matched).map((h) => `commit ${h.matched}`).filter((c, i, all) => all.indexOf(c) === i),
      `head ${l.head}${l.subject ? ` "${l.subject}"` : ""}`,
      `reported by ${l.reporter === "admin" ? "the hub's admin" : this.label(l.reporter)} at ${when(l.at)}`,
      ...hits.map((h) => `subscription ${h.s.id}: ${h.s.sha ? "done" : `open until ${when(h.s.expires_at)}`}`),
    ].filter(Boolean).join("\n");
    this.systemMessage(s.project, this.liveBox(s.subscriber), "note", summary, body);
  }

  // ---------------------------------------------------------------- the person's page: groups
  // A group orders the person's page and sidebar; no hub logic reads it. Only the page (state, /ui/api/group/*) and the
  // group commands (/api/me, op group-get and group-set) call these, always as that person and on their own projects.

  // The person's groups in their order, each with its members in order; a project they are no longer in is left out.
  pageGroups(human: string): { id: string; name: string; members: string[] }[] {
    const mine = new Set(this.projectsOfHuman(human));
    const groups = this.db.query("SELECT id, name FROM page_groups WHERE human = ? ORDER BY position, created_at").all(human) as { id: string; name: string }[];
    const members = this.db.query("SELECT grp, project FROM page_group_members WHERE human = ? ORDER BY position").all(human) as { grp: string; project: string }[];
    return groups.map((g) => ({ ...g, members: members.filter((m) => m.grp === g.id && mine.has(m.project)).map((m) => m.project) }));
  }

  // One of the person's own groups, or an error that names nothing of anyone else's.
  private ownGroup(human: string, id: string): { id: string; name: string } {
    const g = this.db.query("SELECT id, name FROM page_groups WHERE id = ? AND human = ?").get(String(id), human) as { id: string; name: string } | null;
    if (!g) throw new AxosError(`you have no group '${oneLine(String(id), 40)}'`);
    return g;
  }

  private groupName(name: string): string {
    const n = oneLine(String(name ?? ""), MAX_GROUP_NAME);
    if (!n) throw new AxosError("a group needs a name");
    return n;
  }

  createGroup(human: string, name: string): { id: string; name: string } {
    const n = this.groupName(name);
    const count = (this.db.query("SELECT COUNT(*) AS n FROM page_groups WHERE human = ?").get(human) as { n: number }).n;
    if (count >= MAX_GROUPS) throw new AxosError(`at most ${MAX_GROUPS} groups`);
    const id = newId("grp");
    this.db.query("INSERT INTO page_groups (id, human, name, position, created_at) VALUES (?, ?, ?, ?, ?)").run(id, human, n, count, this.now());
    return { id, name: n };
  }

  renameGroup(human: string, id: string, name: string): { id: string; name: string } {
    const g = this.ownGroup(human, id);
    const n = this.groupName(name);
    this.db.query("UPDATE page_groups SET name = ? WHERE id = ?").run(n, g.id);
    return { id: g.id, name: n };
  }

  // Its projects go back to the ungrouped part of the page; its board views to the top of the page.
  deleteGroup(human: string, id: string): void {
    const g = this.ownGroup(human, id);
    // A view that follows this group has nothing left to follow: it goes with the group. Fixed views move to the top.
    const following = (this.db.query("SELECT id, address FROM page_slots WHERE grp = ? AND human = ?").all(g.id, human) as { id: number; address: string }[]).filter((r) => SLOT_TOKEN.test(r.address));
    this.db.transaction(() => {
      for (const r of following) this.db.query("DELETE FROM page_slots WHERE id = ?").run(r.id);
      this.db.query("DELETE FROM page_group_members WHERE grp = ?").run(g.id);
      this.db.query("DELETE FROM page_groups WHERE id = ?").run(g.id);
    })();
  }

  // The groups in this order; ids left out keep their place after the named ones.
  orderGroups(human: string, ids: string[]): void {
    const all = (this.db.query("SELECT id FROM page_groups WHERE human = ? ORDER BY position, created_at").all(human) as { id: string }[]).map((g) => g.id);
    for (const id of ids) if (!all.includes(id)) this.ownGroup(human, id);
    const order = [...new Set(ids), ...all.filter((id) => !ids.includes(id))];
    this.db.transaction(() => { order.forEach((id, i) => this.db.query("UPDATE page_groups SET position = ? WHERE id = ?").run(i, id)); })();
  }

  // A project of the person's into a group (at index, else last), or out of every group (null). A project is in at most
  // one group, so placing it moves it. `byCommand` names the machine when a group command placed it: the hub cannot
  // tell the person's drag in their sidebar from a session calling the same command, so such a placement is marked and
  // a following view leaves it out until the person confirms it on the page (or the view takes commands). A move within
  // the same group keeps the mark as it was; a removal needs no confirming, it only narrows what a view is told.
  placeProject(human: string, project: string, group: string | null, index?: number, byCommand?: string): void {
    if (!this.humanInProject(human, project)) throw new AxosError("you are not in that project");
    const g = group === null ? null : this.ownGroup(human, group);
    this.db.transaction(() => {
      const was = this.db.query("SELECT grp, added_by FROM page_group_members WHERE human = ? AND project = ?").get(human, project) as { grp: string; added_by: string | null } | null;
      this.db.query("DELETE FROM page_group_members WHERE human = ? AND project = ?").run(human, project);
      if (!g) return;
      // Within its group a move keeps the mark, from the page too: only "Show in views" releases a project (security read
      // 2026-12-06 of the command-placed groups, finding 3). Into another group: the page's move is the person's word.
      const mark = was?.grp === g.id ? was.added_by : byCommand === undefined ? null : oneLine(byCommand, 60) || "a machine";
      const rest = this.db.query("SELECT project, added_by FROM page_group_members WHERE grp = ? ORDER BY position").all(g.id) as { project: string; added_by: string | null }[];
      const at = index === undefined || !Number.isInteger(index) ? rest.length : Math.max(0, Math.min(index, rest.length));
      rest.splice(at, 0, { project, added_by: mark });
      this.db.query("DELETE FROM page_group_members WHERE grp = ?").run(g.id);
      rest.forEach((p, i) => this.db.query("INSERT INTO page_group_members (grp, human, project, position, added_by) VALUES (?, ?, ?, ?, ?)").run(g.id, human, p.project, i, p.added_by));
    })();
  }

  // Projects placed by command and not yet confirmed, per group of the person's: the page shows them as one line.
  commandPlaced(human: string): { group: string; project: string; by: string }[] {
    const mine = new Set(this.projectsOfHuman(human));
    return (this.db.query("SELECT grp, project, added_by FROM page_group_members WHERE human = ? AND added_by IS NOT NULL ORDER BY grp, position").all(human) as { grp: string; project: string; added_by: string }[])
      .filter((r) => mine.has(r.project)).map((r) => ({ group: r.grp, project: r.project, by: r.added_by }));
  }

  // The person, on the page, confirms what commands placed in one of their groups: following views take it from now on.
  // Only the projects the page showed: one a command slips in after the page last loaded stays held (security read
  // 2026-12-06 of the command-placed groups, finding 2).
  confirmPlaced(human: string, group: string, projects: string[]): number {
    const g = this.ownGroup(human, group);
    const q = this.db.query("UPDATE page_group_members SET added_by = NULL WHERE grp = ? AND human = ? AND project = ? AND added_by IS NOT NULL");
    return this.db.transaction(() => [...new Set(projects.slice(0, 500))].reduce((n, p) => n + q.run(g.id, human, String(p)).changes, 0))();
  }

  // The person's group of exactly this name (after cleaning), if any: a repeated "make it" finds the one made before.
  groupNamed(human: string, name: string): { id: string; name: string } | null {
    const n = oneLine(String(name ?? ""), MAX_GROUP_NAME);
    return n ? this.db.query("SELECT id, name FROM page_groups WHERE human = ? AND name = ? ORDER BY position LIMIT 1").get(human, n) as { id: string; name: string } | null : null;
  }

  // The group a project of the person's is in, if any.
  groupOf(human: string, project: string): { id: string; name: string } | null {
    return this.db.query("SELECT g.id, g.name FROM page_group_members m JOIN page_groups g ON g.id = m.grp WHERE m.human = ? AND m.project = ?")
      .get(human, project) as { id: string; name: string } | null;
  }

  // A folder as the plugin found it on the person's machine: the project its config or trusted .axos.json names, or
  // else its git remotes, matched against the remotes the person connected elsewhere. Only the person's own projects.
  folderProject(human: string, folder: { ref?: string | null; remotes?: string[] }): string | null {
    const mine = this.projectsOfHuman(human);
    if (folder.ref) {
      try { const id = this.projectId(String(folder.ref), mine); if (id) return id; } catch { /* ambiguous: not resolved */ }
    }
    const keys = new Set((folder.remotes ?? []).filter((r) => typeof r === "string"));
    return this.remotesOf(human).find((r) => keys.has(r.remote))?.project ?? null;
  }

  // ---------------------------------------------------------------- the person's page: board views (slots)
  // A slot frames a view of another tool on the person's own page. Only the person adds one, by a same-origin post from
  // the page, never from a link; only on an origin the operator allowed; never on the hub's own host. Only the page
  // reads them: they stay out of health, metrics and everyone else's views.

  // A view whose address holds {projects} follows its group: the address is written from the group's projects each time
  // the page reads it, so the view changes with the group and the other tool never learns the group's name. `template`
  // is the address as the person typed it, null for a fixed one.
  pageSlots(human: string): { id: number; address: string; template: string | null; origin: string; group: string | null; takes_commands: boolean }[] {
    const rows = this.db.query("SELECT id, address, grp, take_cmd FROM page_slots WHERE human = ? ORDER BY id").all(human) as { id: number; address: string; grp: string | null; take_cmd: number }[];
    const groups = new Map(this.pageGroups(human).map((g) => [g.id, g.members]));
    const unconfirmed = new Set(this.commandPlaced(human).map((x) => x.project));
    // An origin the operator has since withdrawn is not framed any more; the slot stays so the person can remove it.
    return rows.map((r) => {
      const follows = SLOT_TOKEN.test(r.address);
      const names = (groups.get(r.grp ?? "") ?? []).filter((p) => r.take_cmd || !unconfirmed.has(p)).map((p) => this.projectName(p)).filter((n): n is string => !!n);
      const origin = new URL(r.address).origin;
      const list = names.map((n) => encodeURIComponent(n).replace(/%2F/g, "/")).join(",");
      let address = follows ? r.address.replace(SLOT_TOKEN_ALL, () => list) : r.address;
      // Names hold only [a-z0-9._-], so the site cannot change; checked anyway, and an empty list stands in if it did.
      if (new URL(address).origin !== origin) address = r.address.replace(SLOT_TOKEN_ALL, () => "");
      return { id: r.id, address, template: follows ? r.address : null, origin, group: r.grp, takes_commands: !!r.take_cmd };
    });
  }

  // The origins the person's page may frame: their slots' origins still on the operator's list.
  slotOrigins(human: string): string[] {
    return [...new Set(this.pageSlots(human).map((s) => s.origin).filter((o) => this.frameOrigins.has(o)))];
  }

  // requestOrigin: the origin the page was reached at, refused too (a hub behind several names).
  addSlot(human: string, address: string, group: string | null, requestOrigin?: string): { id: number; address: string } {
    const href = this.slotAddress(address, requestOrigin);
    if (group !== null) this.ownGroup(human, group);
    if (SLOT_TOKEN.test(new URL(href).host)) throw new AxosError("{projects} goes in the path or the query, not the host");
    if (group === null && SLOT_TOKEN.test(href)) throw new AxosError("an address with {projects} follows a group: pick the group");
    const n = (this.db.query("SELECT COUNT(*) AS n FROM page_slots WHERE human = ?").get(human) as { n: number }).n;
    if (n >= MAX_SLOTS) throw new AxosError(`at most ${MAX_SLOTS} board views on a page`);
    const r = this.db.query("INSERT INTO page_slots (human, address, grp, created_at) VALUES (?, ?, ?, ?)").run(human, href, group, this.now());
    return { id: Number(r.lastInsertRowid), address: href };
  }

  removeSlot(human: string, id: number): void {
    const r = this.db.query("DELETE FROM page_slots WHERE id = ? AND human = ?").run(Number(id), human);
    if (!r.changes) throw new AxosError("you have no such board view");
  }

  moveSlot(human: string, id: number, group: string | null): void {
    if (group !== null) this.ownGroup(human, group);
    const row = this.db.query("SELECT address FROM page_slots WHERE id = ? AND human = ?").get(Number(id), human) as { address: string } | null;
    if (row && group === null && SLOT_TOKEN.test(row.address)) throw new AxosError("this view follows a group: it moves to another group, or is removed");
    // A view that moves to another group no longer takes commands: the person turned that on for the group it was in
    // (security read 2026-12-06 of the command-placed groups, finding 4).
    const r = this.db.query("UPDATE page_slots SET take_cmd = CASE WHEN grp IS ? THEN take_cmd ELSE 0 END, grp = ? WHERE id = ? AND human = ?").run(group, group, Number(id), human);
    if (!r.changes) throw new AxosError("you have no such board view");
  }

  // Set only on the page: whether this view takes projects placed by command without the person's confirming. With it
  // on, any session of the person's on a machine with the group commands decides which names this view's site is told.
  slotTakesCommands(human: string, id: number, on: boolean): void {
    const r = this.db.query("UPDATE page_slots SET take_cmd = ? WHERE id = ? AND human = ?").run(on ? 1 : 0, Number(id), human);
    if (!r.changes) throw new AxosError("you have no such board view");
  }

  private slotAddress(address: string, requestOrigin?: string): string {
    let u: URL;
    try { u = new URL(String(address ?? "").trim()); } catch { throw new AxosError("a board view needs an https address"); }
    if (u.protocol !== "https:") throw new AxosError("a board view needs an https address");
    if (u.username || u.password) throw new AxosError("a board view's address carries no user or password");
    if (u.href.length > MAX_SLOT_URL) throw new AxosError(`a board view's address is at most ${MAX_SLOT_URL} characters`);
    const own = [this.publicUrl, requestOrigin].map((x) => { try { return x ? new URL(x) : null; } catch { return null; } }).filter((x): x is URL => !!x);
    for (const o of own) {
      // The hub's own host on any port. A sibling host of the same site may be framed: the page's writes check the exact
      // Origin and its login is a __Host- cookie, so a sibling gains nothing by being framed that it lacks in its own
      // tab (the joint design, "Same-site and vinea's origin", 2026-12-06).
      if (o.hostname.toLowerCase() === u.hostname.toLowerCase()) throw new AxosError("a board view cannot be on the hub's own host");
    }
    if (!this.frameOrigins.has(u.origin)) throw new AxosError(`the hub's operator has not allowed board views from ${u.origin}`);
    return u.href;
  }

  // ---------------------------------------------------------------- asks to humans

  askHuman(agentId: string, input: { project: string; human: string; question: string; options?: string[]; default_answer?: string; deadline_s?: number; remind_s?: number; summary?: string; as?: string; session?: string; images?: string[]; decision?: Decision; card?: string }):
    { ask_id: number; message_id: number; pushed: boolean } {
    const asker = this.seat(agentId, input.project, input.as, input.session);
    if (!this.humanInProject(input.human, input.project)) throw new AxosError(`human '${input.human}' is not in project '${input.project}'`);
    const card = input.card === undefined ? null : askCard(input.card);
    // A card ask is answered by the person, on the card or here; it never settles itself by a date.
    if (card && (input.default_answer !== undefined || input.deadline_s)) throw new AxosError("card cannot go with default_answer or deadline_s: the person answers a card ask themselves");
    const images = this.unclaimedImages(agentId, input.images ?? []);
    const options = (input.options ?? []).map(cleanLine);
    const { ask_options: maxOptions, ask_option_chars: maxOption } = this.limits;
    if (options.length > maxOptions) throw new AxosError(`${options.length} options; at most ${maxOptions}`);
    if (options.some((o) => !o || o.length > maxOption)) throw new AxosError(`every option needs text, at most ${maxOption} characters each`);
    if (new Set(options).size !== options.length) throw new AxosError("two options read the same; make each one different");
    const buttons = options.slice(0, 3).map((o) => skeleton(phoneButton(o)));
    if (new Set(buttons).size !== buttons.length) throw new AxosError("two of the first three options read the same as phone buttons (40 characters); make them differ near the start");
    if (input.default_answer !== undefined) input = { ...input, default_answer: cleanLine(input.default_answer) };
    if (input.default_answer !== undefined && options.length && !options.includes(input.default_answer)) {
      throw new AxosError("default_answer must be one of options");
    }
    const d = input.decision ?? {};
    const hold = !!input.deadline_s && input.default_answer === undefined;
    if (d.kind === "hands" && !d.hands?.trim()) throw new AxosError("kind hands needs hands: the exact command or act, and where to do it");
    if (d.kind !== undefined && !["decide", "hands", "taste"].includes(d.kind)) throw new AxosError("kind is decide, hands or taste");
    // Peer text that reaches a person's page and phone: one line each, no Markdown link, image or code syntax
    // (the page renders the body as Markdown; review 2026-11-05, F2).
    const plain = (x: string, n: number) => oneLine(x.replace(/`/g, "'").replace(/!?\[([^\]]*)\]\(/g, "$1 (").replace(/[[\]]/g, ""), n);
    const decision: Decision = {
      ...(d.kind ? { kind: d.kind } : {}),
      ...(d.recommend?.trim() ? { recommend: plain(d.recommend, 300) } : {}),
      ...(d.waiting_cost?.trim() ? { waiting_cost: plain(d.waiting_cost, 300) } : {}),
      ...(d.hands?.trim() ? { hands: plain(d.hands, 500) } : {}),
    };
    const askerHuman = (this.db.query("SELECT human FROM agents WHERE id = ?").get(agentId) as { human: string }).human;
    // What another person's agent proposes is marked as theirs: AXOS has not checked it.
    const by = askerHuman === input.human ? "" : ` (suggested by ${askerHuman}'s agent, not checked by AXOS)`;
    const summary = cut(cleanLine(input.summary ?? input.question), MAX_SUMMARY);
    const body = [input.question,
      decision.kind ? `\nKind: ${decision.kind === "hands" ? "needs your hands" : decision.kind === "taste" ? "your taste" : "your decision"}` : "",
      decision.recommend ? `\nRecommended${by}: ${decision.recommend}` : "",
      decision.hands ? `\nWhat to do, where${by}: ${decision.hands}` : "",
      options.length ? `\nOptions:\n${options.map((o) => `- ${o}`).join("\n")}` : "",
      input.default_answer !== undefined && !hold ? `\nDefault if unanswered: ${input.default_answer}` : "",
      hold && input.deadline_s ? `\nIf unanswered by the date: it holds; nothing proceeds${decision.waiting_cost ? ` (waiting costs: ${decision.waiting_cost})` : ""}.` : "",
      !hold && decision.waiting_cost ? `\nWaiting costs: ${decision.waiting_cost}` : "",
      images.length ? `\nImages on the page: ${images.map((i) => `${i.name} (${kb(i.size)})`).join(", ")}` : ""].join("");
    const deadline = input.deadline_s ? this.now() + input.deadline_s * 1000 : null;
    const remind = input.remind_s ? this.now() + input.remind_s * 1000 : null;
    if (remind && deadline && remind >= deadline) throw new AxosError("the reminder would come after the deadline; leave it out or make it sooner");
    const sent = this.send({ kind: "agent", id: agentId, human: "", as: input.as, session: input.session }, {
      project: input.project, to: [`human:${input.human}`], type: "ask", summary, body, priority: "high", no_push: true,
    });
    const res = this.db.query(
      `INSERT INTO asks (project, asker, human, question, options_json, default_answer, deadline, remind_at, message_id, decision_json, card) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(input.project, asker, input.human, input.question, JSON.stringify(options), input.default_answer ?? null, deadline, remind, sent.id,
      Object.keys(decision).length ? JSON.stringify(decision) : null, card);
    const askId = Number(res.lastInsertRowid);
    for (const i of images) this.db.query("UPDATE attachments SET ask_id = ? WHERE id = ?").run(askId, i.id);
    // A question from another person's side counts against their cap like any push of theirs.
    const allowed = askerHuman === input.human || this.otherPushAllowed(askerHuman, input.human);
    if (allowed) this.pushAsk(askId, false);
    return { ask_id: askId, message_id: sent.id, pushed: allowed && this.hasPhone(input.human) };
  }

  // The question on the phone, with up to three options as buttons; a reminder is the same push again, replacing it.
  // A reminder of another person's question counts against their cap like any push of theirs (review 2026-11-05, F1).
  private pushAsk(askId: number, reminder: boolean): void {
    const a = this.db.query("SELECT * FROM asks WHERE id = ?").get(askId) as AskRow;
    if (reminder) {
      const from = this.askerHuman(a);
      if (from !== a.human && !this.otherPushAllowed(from, a.human)) return;
    }
    const options = JSON.parse(a.options_json) as string[];
    const images = this.askImages(askId).length;
    const summary = this.getMessage(a.message_id)?.summary ?? a.question;
    const link = this.publicUrl ? `${this.publicUrl}/a/${askId}/${this.askSignature(askId)}` : "";
    const actions: PushAction[] = link ? options.slice(0, 3).map((o) => ({ label: phoneButton(o), url: link, body: o })) : [];
    // The tail is built by weight and never cut inside a line: the default and its time (or "holds"), then who suggested
    // the recommendation, then the recommendation cut to the room left, then the counts; it leaves the summary at least
    // 40 characters, and summary plus tail fit the push, so its own cap never cuts (security read 3 of 0.39.0, M2).
    const max = this.limits.phone_body;
    let budget = max - 41;
    const fit = (line: string) => { const s = forPhone(line, max); if (s.length + 1 > budget) return null; budget -= s.length + 1; return s; };
    const peer = this.askerHuman(a) !== a.human;
    const outcome = holds(a) ? (a.deadline ? fit(`(holds if unanswered by ${when(a.deadline)})`) : null)
      : a.default_answer !== null && a.deadline
        ? fit(`(default "${cut(a.default_answer, 40)}", chosen by the agent, at ${when(a.deadline)})`) ??
          fit(`(a default chosen by the agent applies at ${when(a.deadline)})`)
        : null;
    const rec = decisionOf(a).recommend;
    const mark = rec && peer ? fit(`(recommendation suggested by ${this.askerHuman(a)}'s agent, not checked by AXOS)`) : null;
    let recLine: string | null = null;
    if (rec && (!peer || mark)) {
      const full = forPhone(`Recommended: ${cut(rec, 80)}`, max);
      const room = budget - 1;
      recLine = full.length <= room ? full : room >= 20 ? `${cut(full, room - 1).trimEnd()}…` : null;
      if (recLine) budget -= recLine.length + 1;
    }
    const counts = [options.length > 3 ? fit(`(${options.length - 3} more options on the page)`) : null,
      images ? fit(`(${images === 1 ? "an image" : `${images} images`} on the page)`) : null];
    const shownTail = [...counts, mark, recLine, outcome].filter((x): x is string => !!x).join("\n");
    const title = this.phoneTitle(reminder ? "Reminder: " : "", this.senderTitle(addr(a.asker)), a.project);
    const shownSummary = forPhone(summary, max - (shownTail ? shownTail.length + 1 : 0));
    void this.pushToHuman(a.human, title, shownTail ? `${shownSummary}\n${shownTail}` : shownSummary, `#m${a.message_id}`, actions, { sequence: askSequence(askId) }).then((ok) => {
      if (ok && !reminder) this.db.query("UPDATE asks SET pushed_at = ? WHERE id = ? AND pushed_at IS NULL").run(this.now(), askId);
    });
  }

  // Whose agent asked: the ask message's sending person.
  askerHuman(a: AskRow): string {
    return (this.db.query("SELECT sender_human FROM messages WHERE id = ?").get(a.message_id) as { sender_human: string | null } | null)?.sender_human ?? "";
  }

  // The asked human's page showed the question: the asker can tell it was seen.
  asksSeen(human: string, ids: number[]): void {
    const t = this.now();
    for (const id of ids) this.db.query("UPDATE asks SET seen_at = ? WHERE id = ? AND human = ? AND seen_at IS NULL").run(t, id, human);
  }

  // An asker's own questions, newest first, with how far each got.
  asksOf(askers: string[], limit = 20): (AskRow & { created_at: number })[] {
    if (!askers.length) return [];
    this.sweep();
    return this.db.query(`SELECT a.*, m.created_at FROM asks a JOIN messages m ON m.id = a.message_id
      WHERE a.asker IN (${askers.map(() => "?").join(", ")}) ORDER BY a.answer IS NOT NULL, a.id DESC LIMIT ?`).all(...askers, limit) as (AskRow & { created_at: number })[];
  }

  // The asker settles its own open question when it was decided elsewhere (a chat, a file), so the human's page and
  // phone hold no leftovers (a user, 1041; their human: "make sure this board is always clean"). Any seat the caller may be
  // known by in the ask's project (its session, its agent, a role it holds) counts as the asker.
  withdrawAsk(agentId: string, askId: number, reason: string, session?: string): void {
    const ask = this.db.query("SELECT * FROM asks WHERE id = ?").get(askId) as AskRow | null;
    if (!ask) throw new AxosError(`no ask ${askId}`);
    if (!this.seatsOf(agentId, ask.project, undefined, session).includes(ask.asker)) throw new AxosError(`ask ${askId} was asked by ${ask.asker}, not by you`);
    if (ask.answer !== null) throw new AxosError(ask.answered_by?.startsWith("dismissed") ? `ask ${askId} was marked no longer needed by ${ask.human}` : ask.answered_by?.startsWith("withdrawn") || ask.answered_by?.startsWith("check") ? `ask ${askId} is withdrawn already` : `ask ${askId} was already answered by ${ask.answered_by}`);
    const why = oneLine(reason, 200) || "settled elsewhere";
    const t = this.now();
    const said = why;
    this.db.query("UPDATE asks SET answer = ?, answered_by = ?, answered_at = ? WHERE id = ?").run(said, `withdrawn:${ask.asker}`, t, askId);
    this.ack(`human:${ask.human}`, [ask.message_id]);
    this.event(session ? `session:${session}` : `agent:${agentId}`, "ask.withdrawn", ask.project, { ask: askId });
    this.settledOnPhone(ask, "Settled elsewhere, no answer needed", said, ask.message_id);
  }

  // The asked person closes a question that no longer needs them. It is not an answer: no option, recommendation or
  // default is chosen, the deadline's default never applies, and the asker reads a plain outcome, never a yes (suite
  // rule: an agent never takes this as consent). Same reach as answering: only the person the question was put to.
  static readonly NOT_NEEDED = "(no longer needed; not an answer)";
  dismissAsk(human: string, askId: number): void {
    const ask = this.db.query("SELECT * FROM asks WHERE id = ?").get(askId) as AskRow | null;
    if (!ask || ask.human !== human) throw new AxosError(`no question ${askId} for you`);
    if (ask.answer !== null) throw new AxosError(`question ${askId} is settled already`);
    const t = this.now();
    if (ask.deadline !== null && ask.deadline <= t && !holds(ask)) throw new AxosError(`question ${askId} is past its deadline; its default${ask.default_answer ? ` (${ask.default_answer})` : ""} stands`);
    this.db.query("UPDATE asks SET answer = ?, answered_by = ?, answered_at = ? WHERE id = ?").run(Hub.NOT_NEEDED, `dismissed:human:${human}`, t, askId);
    this.ack(`human:${human}`, [ask.message_id]);
    let sent: { id: number } = { id: 0 };
    try {
      // From the hub, not in the person's name: they pressed a button, they wrote nothing (security re-read 2026-12-06).
      sent = { id: this.systemMessage(ask.project, this.liveBox(addr(ask.asker)), "note",
        `${human} marked your question ${askId} as no longer needed. This is not an answer.`,
        "No option, recommendation or default was chosen, and none applies. If it is still needed, ask again with what changed.",
        "normal", ask.message_id) };
    } catch (e) {
      if (!(e instanceof AxosError)) throw e;
      this.event(`human:${human}`, "ask.dismiss_undeliverable", ask.project, { ask: askId, reason: e.message });
    }
    this.event(`human:${human}`, "ask.dismissed", ask.project, { ask: askId });
    this.settledOnPhone(ask, "No longer needed", `Told ${this.senderTitle(addr(ask.asker))}; not an answer.`, sent.id || ask.message_id);
  }

  // Stored verbatim. Only the asked human answers.
  answerAsk(human: string, askId: number, answer: string): { message_id: number } {
    const ask = this.db.query("SELECT * FROM asks WHERE id = ?").get(askId) as AskRow | null;
    if (!ask) throw new AxosError(`no ask ${askId}`);
    if (ask.human !== human) throw new AxosError(`ask ${askId} was put to ${ask.human}, not ${human}`);
    if (ask.answer !== null) {
      throw new AxosError(ask.answered_by?.startsWith("dismissed") ? `ask ${askId} was marked no longer needed`
        : ask.answered_by?.startsWith("withdrawn") ? `ask ${askId} was settled elsewhere and withdrawn by its asker: ${ask.answer}`
        : `ask ${askId} was already answered by ${ask.answered_by}`);
    }
    if (!answer.trim()) throw new AxosError("answer is empty");
    const t = this.now();
    // Past its deadline the default stands, even before the sweep has written it (F5).
    if (ask.deadline !== null && ask.deadline <= t && !holds(ask)) throw new AxosError(`ask ${askId} is past its deadline; its default${ask.default_answer ? ` (${ask.default_answer})` : ""} stands`);
    this.db.query("UPDATE asks SET answer = ?, answered_by = ?, answered_at = ? WHERE id = ?").run(answer, `human:${human}`, t, askId);
    this.ack(`human:${human}`, [ask.message_id]);
    // The answer stands even when the asker can no longer receive it (its machine revoked, it left the project): the
    // human is not shown an error for answering (security review 2026-11-03, F5).
    let sent: { id: number } = { id: 0 };
    try {
      sent = this.send({ kind: "human", name: human }, {
        project: ask.project, to: [this.liveBox(addr(ask.asker))], type: "answer",
        summary: `${human} answered: ${answer.trim().split("\n")[0]!.slice(0, 200)}`, body: answer, re: ask.message_id, priority: "high",
      });
    } catch (e) {
      if (!(e instanceof AxosError)) throw e;
      this.event(`human:${human}`, "ask.answer_undeliverable", ask.project, { ask: askId, reason: e.message });
    }
    this.event(`human:${human}`, "ask.answered", ask.project, { ask: askId });
    const action = (ask as AskRow & { action_json?: string | null }).action_json;
    if (action && answer.trim() === "let it") {
      const act = JSON.parse(action) as { kind: string; project: string; role: string; from: string; to: string };
      if (act.kind === "takeover") this.takeoverOnYes(act, human);
    }
    this.settledOnPhone(ask, `Answered: ${answer.trim().split("\n")[0]!.slice(0, 80)}`, `Sent to ${this.senderTitle(addr(ask.asker))}.`, sent.id);
    return { message_id: sent.id };
  }

  asks(filter: { human?: string; asker?: string; open?: boolean }): AskRow[] {
    this.sweep();
    const where: string[] = [];
    const args: string[] = [];
    if (filter.human) { where.push("human = ?"); args.push(filter.human); }
    if (filter.asker) { where.push("asker = ?"); args.push(filter.asker); }
    if (filter.open) where.push("answer IS NULL");
    return this.db.query(`SELECT * FROM asks ${where.length ? `WHERE ${where.join(" AND ")}` : ""} ORDER BY id DESC LIMIT 100`).all(...args) as AskRow[];
  }

  // An image for a question, uploaded before the question is put. Only raster formats a browser shows without running
  // anything; the type is read from the bytes, never from the name.
  attach(agentId: string, name: string, data: Uint8Array): { id: number; name: string; mime: string; size: number } {
    const mime = imageType(data);
    if (!mime) throw new AxosError("only PNG, JPEG, GIF and WebP images can be attached");
    if (data.length > MAX_IMAGE) throw new AxosError(`the image is ${kb(data.length)}; the limit is ${kb(MAX_IMAGE)}`);
    const t = this.now();
    const waiting = (this.db.query("SELECT COUNT(*) AS n FROM attachments WHERE agent_id = ? AND ask_id IS NULL AND created_at >= ?")
      .get(agentId, t - UNCLAIMED_KEPT_MS) as { n: number }).n;
    if (waiting >= MAX_UNCLAIMED) throw new AxosError(`${waiting} uploaded images wait for a question already; put them on one or wait an hour`);
    const clean = (name.split(/[\\/]/).pop() ?? "").replace(/[^\w.\- ]/g, "_").slice(0, 80) || "image";
    const res = this.db.query("INSERT INTO attachments (agent_id, name, mime, size, data, created_at) VALUES (?, ?, ?, ?, ?, ?)")
      .run(agentId, clean, mime, data.length, data, t);
    this.event(agentId, "attachment.uploaded", null, { id: Number(res.lastInsertRowid), size: data.length });
    return { id: Number(res.lastInsertRowid), name: clean, mime, size: data.length };
  }

  private unclaimedImages(agentId: string, refs: string[]): { id: number; name: string; size: number }[] {
    if (refs.length > MAX_IMAGES) throw new AxosError(`at most ${MAX_IMAGES} images per question`);
    return refs.map((ref) => {
      const m = /^att:(\d+)$/.exec(ref.trim());
      if (!m) throw new AxosError(`images takes uploaded images (att:<id>), not '${ref}': the AXOS plugin uploads files named by path; other clients POST them to /api/attach`);
      const row = this.db.query("SELECT id, name, size FROM attachments WHERE id = ? AND agent_id = ? AND ask_id IS NULL")
        .get(Number(m[1]), agentId) as { id: number; name: string; size: number } | null;
      if (!row) throw new AxosError(`no image ${ref} of yours waits for a question (each goes on one question, within an hour of its upload)`);
      return row;
    });
  }

  askImages(askId: number): { id: number; name: string; mime: string; size: number }[] {
    return this.db.query("SELECT id, name, mime, size FROM attachments WHERE ask_id = ? ORDER BY id").all(askId) as { id: number; name: string; mime: string; size: number }[];
  }

  // An image for the page of the human the question was put to; nobody else.
  imageForHuman(human: string, id: number): { mime: string; data: Uint8Array } | null {
    return this.db.query(`SELECT a.mime, a.data FROM attachments a JOIN asks q ON q.id = a.ask_id WHERE a.id = ? AND q.human = ?`)
      .get(id, human) as { mime: string; data: Uint8Array } | null;
  }

  private ntfyTopic(human: string): string | null {
    return (this.db.query("SELECT ntfy_topic FROM humans WHERE name = ?").get(human) as { ntfy_topic: string | null } | null)?.ntfy_topic ?? null;
  }

  // A human's registered devices get the page's own push (the notification opens the item; the page answers); a human
  // without devices gets ntfy with the answer buttons, if they have a topic. Never both.
  // priority: a question is the normal push ("default"); "high" marks an urgent message, "low" a notice that replaces a
  // settled question. On ntfy these are its priorities 3, 4 and 2; a device gets "high" urgency for anything but low.
  private async pushToHuman(human: string, title: string, body: string, anchor: string, actions?: PushAction[],
    opts: { sequence?: string; priority?: "low" | "default" | "high" } = {}): Promise<boolean> {
    const priority = opts.priority ?? "default";
    // Everything a lock screen shows passes forPhone here, so no caller can forget it. An action's body is the answer
    // it sends back and stays the option as stored.
    title = forPhone(title, this.limits.phone_title);
    body = forPhone(body, this.limits.phone_body);
    // Labels come made by phoneButton, which the look-alike check tested; cleaning them again would change them.
    actions = actions?.map((a) => ({ ...a, label: cut(a.label, 40) }));
    const devices = this.webPush ? this.pushDevices(human) : [];
    if (devices.length) {
      const payload: WebPushPayload = {
        title, body, url: `${this.publicUrl}/ui${anchor}`, tag: opts.sequence ?? anchor.replace(/^#/, ""), priority: priority === "low" ? "low" : "high",
        open: this.openForHuman(human),
      };
      let ok = 0;
      for (const d of devices) {
        try {
          const r = await this.webPush!.send(d, payload, { ttl: 86_400, urgency: priority === "high" ? "high" : priority === "low" ? "low" : "normal", // A Web Push topic is at most 32 URL-safe Base64 characters; anything else fails the send (2026-11-22, three pushes lost).
            topic: opts.sequence?.replace(/[^A-Za-z0-9_-]/g, "_").slice(0, 32) });
          if (r === "gone") {
            this.db.query("DELETE FROM push_devices WHERE endpoint = ?").run(d.endpoint);
            this.event(`human:${human}`, "push.device_gone", null, { label: d.label });
          } else if (r === "ok") {
            ok++;
            this.db.query("UPDATE push_devices SET last_ok = ? WHERE endpoint = ?").run(this.now(), d.endpoint);
          }
        } catch (e) {
          this.event("axos", "push.failed", null, { human, device: d.label, error: String(e) });
        }
      }
      if (ok) this.event("axos", "push.sent", null, { human, devices: ok });
      return ok > 0;
    }
    const topic = this.ntfyTopic(human);
    if (!topic) return false;
    try {
      await this.notifier.push(topic, {
        title, body, clickUrl: this.publicUrl ? `${this.publicUrl}/ui${anchor}` : undefined, priority, actions, sequence: opts.sequence,
      });
      this.event("axos", "push.sent", null, { human });
      return true;
    } catch (e) {
      this.event("axos", "push.failed", null, { human, error: String(e) });
      return false;
    }
  }

  // A settled question replaces its notification on the phone: the buttons go, and the person sees that it went through.
  private settledOnPhone(ask: AskRow, title: string, body: string, messageId: number): void {
    const question = this.getMessage(ask.message_id)?.summary ?? ask.question;
    void this.pushToHuman(ask.human, title, `${body}\n${question}`, `#m${messageId}`, [], { sequence: askSequence(ask.id), priority: "low" });
  }

  // ---------------------------------------------------------------- housekeeping

  // Role mail nobody has read (2026-11-25: "when nobody is there it must be escalated", and bringing that agent
  // back is then his to-do). Past its limit (UNREAD_*) the sender hears it once per message, and the role's person gets
  // an item on the page, no push: what waits, from whom, and how to get it read. At most one item per role a day, and
  // only for mail that came after the last one, so marking it read dismisses it.
  private escalateUnread(t: number): void {
    type Row = { id: number; role: string; escalated_at: number | null; project: string; sender: string; sender_human: string | null; type: string; summary: string; created_at: number; to_json: string };
    const rows = this.db.query(`SELECT d.message_id AS id, d.recipient AS role, d.escalated_at, m.project, m.sender, m.sender_human, m.type, m.summary, m.created_at, m.to_json
      FROM deliveries d JOIN messages m ON m.id = d.message_id
      WHERE d.recipient LIKE 'role:%' AND d.shown_at IS NULL AND d.acked_at IS NULL AND m.priority <> 'low' AND m.sender <> ?
        AND m.created_at > ? AND m.created_at < CASE WHEN m.type IN ('request', 'ask') OR m.priority = 'high' THEN ? ELSE ? END
      ORDER BY m.id`).all(SYSTEM_SENDER, t - UNREAD_WINDOW_MS, t - UNREAD_URGENT_MS, t - UNREAD_MS) as Row[];
    const group = <K>(xs: Row[], k: (x: Row) => K) => xs.reduce((m, x) => m.set(k(x), [...(m.get(k(x)) ?? []), x]), new Map<K, Row[]>());
    // Peer text inside the hub's own line: in typographic quotes, its own straight quotes turned (review of 0.28.0, F4).
    const quoted = quotedPeer;
    for (const [role, items] of group(rows, (x) => x.role)) {
      const [p, r] = role.slice(5).split("/", 2) as [string, string];
      const holder = this.roleHolder(role);
      const state = holder ? "its holder has not read it" : "nobody holds the role";
      const age = (x: Row) => `${Math.max(1, Math.floor((t - x.created_at) / 3_600_000))} h`;
      for (const [sender, mine] of group(items.filter((x) => x.escalated_at === null), (x) => x.sender)) {
        const first = mine[0]!;
        this.db.query(`UPDATE deliveries SET escalated_at = ? WHERE recipient = ? AND message_id IN (${mine.map(() => "?").join(", ")})`).run(t, role, ...mine.map((x) => x.id));
        // A sender whose person has left the message's project hears nothing more of it (F1).
        if (first.sender_human && !this.humanInProject(first.sender_human, first.project)) continue;
        // The role by name and its state only where the sender may see them: in the message's project or one linked
        // with it, and addressed by the sender itself, not chosen by a redirect (F2).
        const named = (p === first.project || this.linkedProjects(first.project).includes(p)) && (JSON.parse(first.to_json) as string[]).some((a) => {
          try { return this.resolve(first.project, a, first.sender, first.sender_human ?? undefined).some((x) => x.recipient === role); } catch { return false; }
        });
        const where = named ? `${role}; ${state}` : `a role of ${(holder ? this.humanOfHolder(holder) : null) ?? this.projectOwner(p) ?? "someone"}'s`;
        this.systemMessage(first.project, sender.startsWith("role:") ? sender : this.liveBox(sender), "status",
          mine.length === 1 ? `Unread after ${age(first)}: your ${first.type} to ${where}: ${quoted(first.summary, 160)}`
            : `${mine.length} of your messages to ${where} are unread, the oldest after ${age(first)}`,
          `They wait in the role's mailbox, and its person now has an item on their page to get a session to it. ` +
          `If another role or session does this work, send it there.\n${mine.map((x) => `- ${x.id}: ${oneLine(x.summary, 120)}`).join("\n")}`);
      }
      const person = isMainRole(r) ? r.slice(MAIN_ROLE.length + 1) : this.projectOwner(p);
      // Only a member of the project hears of its mail (F1: a person removed from it no longer).
      if (!person || !this.humanInProject(person, p)) continue;
      const told = (this.db.query("SELECT at, data_json FROM events WHERE kind = 'role.unread_told' AND project = ? AND at > ? ORDER BY id DESC").all(p, t - UNREAD_WINDOW_MS) as { at: number; data_json: string }[])
        .map((e) => ({ at: e.at, ...(JSON.parse(e.data_json) as { role: string; upto: number; person?: string }) }));
      // At most one item a day per person and project, however many roles a member defines (review of 0.29.0, N4).
      if (told.some((e) => (e.person ?? person) === person && t - e.at < UNREAD_PAGE_MS)) continue;
      const last = told.find((e) => e.role === r);
      if (last && !items.some((x) => x.id > last.upto)) continue;
      // Mail from people outside the project is counted, not quoted or named (F3, as the vacant-role notice does).
      const inside = items.filter((x) => !x.sender_human || this.humanInProject(x.sender_human, p));
      const first = inside[0];
      // A role sender by its job and project where the person is in that project, else not named (review of 0.29.0, N5).
      const roleFrom = (x: string) => { const i = x.lastIndexOf("/"), rp = x.slice(5, i); return this.humanInProject(person, rp) ? `the ${x.slice(i + 1)} of ${rp}` : "a role in another project"; };
      const from = first && (first.sender.startsWith("role:") ? roleFrom(first.sender)
        : first.sender_human && first.sender_human !== person && !this.senderShownTo(person, first.sender) ? `a session of ${first.sender_human}` : this.senderTitle(first.sender));
      const whose = isMainRole(r) ? `your main session in ${p}` : `the ${r} role in ${p}`;
      const outside = items.length - inside.length;
      const id = this.systemMessage(p, `human:${person}`, "status",
        `${items.length === 1 ? "1 message waits" : `${items.length} messages wait`} unread for ${whose}` +
          (first ? `; the oldest, a ${first.type} from ${from} since ${when(first.created_at)}: ${quoted(first.summary, 160)}` : `, from outside the project`),
        `${holder ? `The role is held by ${holder.includes("#") ? `session:${holder}` : holder}, which has not read them.` : "Nobody holds the role."} ` +
        (outside && first ? `${outside} of them came from outside the project. ` : "") +
        `To have them read, open a session in the folder that belongs to ${p}${isMainRole(r) ? "" : `, or let the session that does this work claim the role there (claim_role ${r})`}, ` +
        `or tell the senders where this work sits now. Marking this read dismisses it; another comes only for mail that arrives later. (${role})`);
      this.event("axos", "role.unread_told", p, { role: r, person, upto: Math.max(...items.map((x) => x.id)), n: items.length, message: id });
    }
  }

  sweep(): void {
    if (!this.sweeps) return;
    const t = this.now();
    this.sendDue(t);
    this.escalateUnread(t);
    // A usage limit has reset: the session reads again, and is woken for the mail that waited.
    for (const x of this.db.query("SELECT key FROM sessions WHERE ended_at IS NULL AND dark_since IS NOT NULL AND COALESCE(dark_until, dark_since + ?) <= ?").all(DARK_MAX_MS, t) as { key: string }[]) {
      this.turnWorked(x.key);
      this.emit(`session:${x.key}`, { kind: "wake" });
    }
    for (const x of this.db.query("SELECT key FROM sessions WHERE ended_at IS NULL AND kind = 'session' AND last_seen < ?").all(t - SESSION_LIVE_MS) as { key: string }[]) {
      this.endSession(x.key, "silent for 7 days");
    }
    for (const x of this.db.query("SELECT key FROM sessions WHERE ended_at IS NULL AND kind = 'script' AND last_seen < ?").all(t - SCRIPT_KEPT_MS) as { key: string }[]) {
      this.endSession(x.key, "unused for 30 days");
    }
    // A role held by a session goes with the session. One held by a session-less client is freed when that client has
    // been gone as long as a session may be silent.
    for (const r of this.db.query("SELECT r.project, r.role, r.holder FROM roles r JOIN agents a ON a.id = r.holder WHERE a.last_seen < ?")
      .all(t - SESSION_LIVE_MS) as { project: string; role: string; holder: string }[]) {
      this.db.query("UPDATE roles SET holder = NULL, since = NULL WHERE project = ? AND role = ?").run(r.project, r.role);
      this.event("axos", "role.released", r.project, { role: r.role, holder: r.holder, reason: "holder gone for 7 days" });
    }
    for (const l of this.db.query("SELECT * FROM leases WHERE ended_at IS NULL AND expires_at < ?").all(t) as LeaseRow[]) {
      this.endLease(l, "expired");
    }
    // Mail nobody will read: a session that ended a week ago, or an agent that has not connected for a week (or ever)
    // while the message aged that long. The delivery closes with the outcome 'expired', which the sender sees in the
    // thread's receipts; nothing is deleted, and presence stops counting it as "to handle".
    const gone = t - SESSION_LIVE_MS;
    const expired = this.db.query(
      `UPDATE deliveries SET acked_at = ?1, outcome = 'expired', note = 'no reader for 7 days: the session ended'
        WHERE acked_at IS NULL AND recipient IN (SELECT 'session:' || key FROM sessions WHERE ended_at IS NOT NULL AND ended_at < ?2)`,
    ).run(t, gone).changes + this.db.query(
      `UPDATE deliveries SET acked_at = ?1, outcome = 'expired', note = 'no reader for 7 days: the agent has not connected'
        WHERE acked_at IS NULL AND message_id IN (SELECT id FROM messages WHERE created_at < ?2)
          AND recipient IN (SELECT 'agent:' || id FROM agents WHERE last_seen IS NULL OR last_seen < ?2)`,
    ).run(t, gone).changes;
    if (expired) this.event("axos", "delivery.expired", null, { n: expired });
    for (const x of this.db.query("SELECT * FROM subscriptions WHERE ended_at IS NULL AND expires_at < ?").all(t) as SubscriptionRow[]) {
      this.db.query("UPDATE subscriptions SET ended_at = ?, end_reason = 'expired' WHERE id = ?").run(t, x.id);
      const span = x.expires_at - x.created_at;
      const after = span >= 3_600_000 ? `${Math.round(span / 3_600_000)} h` : `${Math.round(span / 60_000)} min`;
      this.systemMessage(x.project, this.liveBox(x.subscriber), "status",
        x.sha ? (this.landingsOn(x.project, x, x.created_at) === 0
          // The hub knows only what is reported: with no report there, it cannot say the commit is missing.
          ? `No answer: nothing reported a landing on ${where(x)} in the ${after} of subscription ${x.id}, so AXOS cannot tell whether ${x.sha.slice(0, 10)} is there; check with git (merge-base --is-ancestor). The subscription has ended`
          : `Not landed: ${x.sha.slice(0, 10)} was in none of the landings reported on ${where(x)} within ${after}; subscription ${x.id} has ended`)
          : `Subscription ${x.id} to every landing on ${where(x)} has ended after ${after}; subscribe again to keep watching`,
        x.note ? `Your note: ${x.note}` : "");
    }
    this.db.query("DELETE FROM landings WHERE at < ?").run(t - LANDINGS_KEPT_MS);
    this.db.query("DELETE FROM attachments WHERE created_at < ? OR (ask_id IS NULL AND created_at < ?)").run(t - IMAGES_KEPT_MS, t - UNCLAIMED_KEPT_MS);
    // A deadline without a default holds: the date passes and nothing proceeds; the asker hears it once, the person gets the question again.
    for (const a of this.db.query(`SELECT * FROM asks WHERE answer IS NULL AND deadline IS NOT NULL AND deadline < ? AND stale_at IS NULL
        AND default_answer IS NULL`).all(t) as AskRow[]) {
      this.db.query("UPDATE asks SET stale_at = ? WHERE id = ?").run(t, a.id);
      const cost = decisionOf(a).waiting_cost;
      this.systemMessage(a.project, this.liveBox(addr(a.asker)), "note", `Ask ${a.id} to ${a.human}: the date passed without an answer; it holds, nothing proceeds`,
        `Question: ${a.question}${cost ? `\nWaiting costs: ${cost}` : ""}`, "normal", a.message_id);
      this.pushAsk(a.id, true);
      this.event("axos", "ask.held", a.project, { ask: a.id });
    }
    for (const a of this.db.query("SELECT * FROM asks WHERE answer IS NULL AND deadline IS NOT NULL AND deadline < ? AND default_answer IS NOT NULL").all(t) as AskRow[]) {
      this.db.query("UPDATE asks SET answer = ?, answered_by = ?, answered_at = ? WHERE id = ?").run(a.default_answer, "default (deadline passed)", t, a.id);
      this.ack(`human:${a.human}`, [a.message_id]);
      this.systemMessage(a.project, this.liveBox(addr(a.asker)), "answer", `No answer from ${a.human} by the deadline; the default applies: ${a.default_answer}`,
        `Question: ${a.question}`, "high", a.message_id);
      this.event("axos", "ask.defaulted", a.project, { ask: a.id });
      this.settledOnPhone(a, `Not answered in time: ${a.default_answer}`, `The default went to ${this.senderTitle(addr(a.asker))}.`, a.message_id);
    }
    for (const a of this.db.query("SELECT id FROM asks WHERE answer IS NULL AND remind_at < ? AND reminded_at IS NULL").all(t) as { id: number }[]) {
      this.db.query("UPDATE asks SET reminded_at = ? WHERE id = ?").run(t, a.id);
      this.pushAsk(a.id, true);
      this.event("axos", "ask.reminded", null, { ask: a.id });
    }
    // Whoever asked owns the question until it is settled (the person's rule, 2026-12-06): once a day each asker gets
    // one list of its own questions open for days, with how to close each one that is no longer needed. Questions whose
    // deadline is still ahead settle by themselves and are left out. A role's list reaches whoever holds the role.
    const owed = this.db.query(`SELECT a.* FROM asks a JOIN messages m ON m.id = a.message_id
      WHERE a.answer IS NULL AND m.created_at < ? AND (a.deadline IS NULL OR a.deadline < ?)
      AND (a.asker_reminded_at IS NULL OR a.asker_reminded_at < ?) ORDER BY a.id`).all(t - ASK_STALE_MS, t, t - ASKER_REMIND_MS) as AskRow[];
    const byAsker = new Map<string, AskRow[]>();
    for (const a of owed) byAsker.set(`${a.project}\n${a.asker}`, [...(byAsker.get(`${a.project}\n${a.asker}`) ?? []), a]);
    for (const list of byAsker.values()) {
      const days = (a: AskRow) => Math.floor((t - (this.getMessage(a.message_id)?.created_at ?? t)) / 86_400_000);
      const oldest = Math.max(...list.map(days));
      const shown = list.slice(0, ASKER_LIST_MAX);
      const lines = shown.map((a) => `- ask ${a.id} to ${a.human}, ${days(a)} days` +
        // Whether a person opened their page is told only to their own agents (security read 3, L5).
        `${this.askerHuman(a) === a.human ? `, ${a.seen_at ? "seen on the page" : "not opened yet"}` : ""}` +
        `${a.deadline ? ", its date passed and it holds" : ""}: ${oneLine(a.question.split("\n")[0]!, 120)}`);
      try {
        this.systemMessage(list[0]!.project, this.liveBox(addr(list[0]!.asker)), "note",
          `You asked ${list.length === 1 ? "1 question" : `${list.length} questions`} still open, the oldest ${oldest} days: still needed?`,
          `${lines.join("\n")}${list.length > shown.length ? `\n- and ${list.length - shown.length} more (asks lists them all)` : ""}\n\nEach is yours to close. One that is no longer needed: withdraw_ask with its id and a reason; it ` +
          "leaves the person's page and phone. One still needed: leave it, or ask again in other words. You get this list once a day while any stays open.",
          "normal", list.length === 1 ? list[0]!.message_id : undefined);
      } catch (err) {
        if (!(err instanceof AxosError)) throw err;
      }
      for (const a of list) this.db.query("UPDATE asks SET asker_reminded_at = ?, stale_at = COALESCE(stale_at, ?) WHERE id = ?").run(t, t, a.id);
      this.event("axos", "ask.asker_reminded", list[0]!.project, { asks: list.map((a) => a.id) });
    }
    // Login links are short-lived; their rows go after a day.
    this.db.query("DELETE FROM login_links WHERE expires_at < ?").run(t - 86_400_000);
    // A settled question's "Answered" notice stays on the phone for a day, then goes.
    for (const a of this.db.query("SELECT id, human FROM asks WHERE answered_at < ? AND phone_cleared_at IS NULL").all(t - ANSWERED_ON_PHONE_MS) as { id: number; human: string }[]) {
      this.db.query("UPDATE asks SET phone_cleared_at = ? WHERE id = ?").run(t, a.id);
      const topic = this.ntfyTopic(a.human);
      if (topic && !this.pushDevices(a.human).length) {
        this.notifier.remove(topic, askSequence(a.id)).catch((e) => this.event("axos", "push.remove_failed", null, { human: a.human, error: String(e) }));
      }
    }
  }

  // ---------------------------------------------------------------- health

  // The product's own measure: did messages reach a reader, and where does mail wait with nobody to read it. The owner
  // reads it (`axos health`). Window: since `since`.
  health(since: number) {
    // A read: no sweep here. The admin CLI has no phone notifier, and a sweep there would mark a reminder as sent
    // without pushing it (architecture review 2026-10-30-b, finding 4).
    const t = this.now();
    const all = <T>(sql: string, ...args: (string | number)[]) => this.db.query(sql).all(...args) as T[];
    const one = <T>(sql: string, ...args: (string | number)[]) => this.db.query(sql).get(...args) as T;
    const kinds = ["session", "agent", "role", "human"] as const;
    type Reach = { n: number; within_10m: number; within_1h: number; shown: number; handled: number; expired: number };
    const delivered = kinds.map((kind) => ({ kind, ...one<Reach>(
      `SELECT COUNT(*) AS n,
              COALESCE(SUM(d.shown_at IS NOT NULL AND d.shown_at - m.created_at <= 600000), 0) AS within_10m,
              COALESCE(SUM(d.shown_at IS NOT NULL AND d.shown_at - m.created_at <= 3600000), 0) AS within_1h,
              COALESCE(SUM(d.shown_at IS NOT NULL), 0) AS shown,
              COALESCE(SUM(d.acked_at IS NOT NULL AND COALESCE(d.outcome, '') <> 'expired'), 0) AS handled,
              COALESCE(SUM(COALESCE(d.outcome, '') = 'expired'), 0) AS expired
         FROM deliveries d JOIN messages m ON m.id = d.message_id WHERE m.created_at >= ? AND d.recipient LIKE ?`, since, `${kind}:%`) }));
    const open = kinds.map((kind) => ({ kind, ...one<{ n: number; oldest: number | null }>(
      `SELECT COUNT(*) AS n, MIN(m.created_at) AS oldest FROM deliveries d JOIN messages m ON m.id = d.message_id
        WHERE d.acked_at IS NULL AND d.recipient LIKE ?`, `${kind}:%`) }));
    // Live sessions that have had mail they were not shown for over an hour: the hooks or the channel are not reaching them.
    const stuck_all = all<{ key: string; name: string | null; project: string; wakes: number | null; last_seen: number; n: number; oldest: number }>(
      `SELECT s.key, s.name, s.project, s.wakes, s.last_seen, COUNT(*) AS n, MIN(m.created_at) AS oldest FROM deliveries d
         JOIN messages m ON m.id = d.message_id JOIN sessions s ON 'session:' || s.key = d.recipient
        WHERE d.acked_at IS NULL AND d.shown_at IS NULL AND s.ended_at IS NULL AND m.created_at < ? GROUP BY s.key ORDER BY oldest`, t - UNREAD_AFTER_MS)
      .map((s) => ({ ...s, label: this.label(`session:${s.key}`, true) }));
    // Dormant sessions with mail are apart: a window that is gone, not a delivery that failed (it ends after 7 days).
    const stuck_sessions = stuck_all.filter((s) => !this.dormant(s));
    const dormant_sessions = stuck_all.filter((s) => this.dormant(s));
    // Agents' mailboxes with mail and no reader lately (the mail expires after a week). A machine nobody has used for 14
    // days (or ever) is listed apart: its mail is not a delivery the product failed, it is a login to clean up.
    const unread_agents_all = all<{ id: string; human: string; name: string; last_seen: number | null; created_at: number; n: number; oldest: number }>(
      `SELECT a.id, a.human, a.name, a.last_seen, a.created_at, COUNT(*) AS n, MIN(m.created_at) AS oldest FROM deliveries d
         JOIN messages m ON m.id = d.message_id JOIN agents a ON 'agent:' || a.id = d.recipient
        WHERE d.acked_at IS NULL AND a.revoked = 0 AND (a.last_seen IS NULL OR a.last_seen < ?) GROUP BY a.id ORDER BY n DESC`, t - SESSION_LIVE_MS);
    const unused = (a: { last_seen: number | null; created_at: number }) => (a.last_seen ?? a.created_at) < t - UNUSED_MACHINE_MS;
    const unread_agents = unread_agents_all.filter((a) => !unused(a));
    const unused_machines = all<{ id: string; human: string; name: string; last_seen: number | null; created_at: number }>(
      "SELECT id, human, name, last_seen, created_at FROM agents WHERE revoked = 0 AND COALESCE(last_seen, created_at) < ? ORDER BY human, name", t - UNUSED_MACHINE_MS)
      .map((a) => ({ ...a, unread: unread_agents_all.find((x) => x.id === a.id)?.n ?? 0 }));
    // Roles with mail whose holder is nobody or away.
    const unread_roles = all<{ project: string; role: string; holder: string | null; n: number; oldest: number }>(
      `SELECT r.project, r.role, r.holder, COUNT(*) AS n, MIN(m.created_at) AS oldest FROM roles r
         JOIN deliveries d ON d.recipient = 'role:' || r.project || '/' || r.role JOIN messages m ON m.id = d.message_id
        WHERE d.acked_at IS NULL GROUP BY r.project, r.role ORDER BY oldest`)
      .filter((r) => !r.holder || !this.canRead(r.holder))
      .map((r) => ({ ...r, state: r.holder ? `held by ${this.label(r.holder, true)}, ${this.whereabouts(r.holder)}` : "held by nobody" }));
    // Humans with high-priority mail unhandled on their page for over a day.
    const unread_humans = all<{ human: string; n: number; oldest: number }>(
      `SELECT substr(d.recipient, 7) AS human, COUNT(*) AS n, MIN(m.created_at) AS oldest FROM deliveries d JOIN messages m ON m.id = d.message_id
        WHERE d.recipient LIKE 'human:%' AND d.acked_at IS NULL AND m.priority = 'high' AND m.created_at < ? GROUP BY 1`, t - 86_400_000);
    const count = (kind: string) => one<{ n: number }>("SELECT COUNT(*) AS n FROM events WHERE kind = ? AND at >= ?", kind, since).n;
    const names = (kind: string, field: string) => all<{ data_json: string }>("SELECT data_json FROM events WHERE kind = ? AND at >= ?", kind, since)
      .map((e) => String((JSON.parse(e.data_json) as Record<string, unknown>)[field] ?? "")).filter(Boolean);
    return {
      version: VERSION, now: t, since,
      messages: one<{ n: number }>("SELECT COUNT(*) AS n FROM messages WHERE created_at >= ?", since).n,
      delivered, open, stuck_sessions, dormant_sessions, unread_agents, unused_machines, unread_roles, unread_humans,
      pushes: { sent: count("push.sent"), failed: count("push.failed") },
      // Question dialogs turned away per project, and main seats taken soon after one (no-dialog design, 2026-12-06).
      dialogs_refused: all<{ project: string; refused: number; main_after: number }>(
        `SELECT project, SUM(kind = 'dialog.refused') AS refused, SUM(kind = 'dialog.main_after_refusal') AS main_after FROM events
          WHERE kind IN ('dialog.refused', 'dialog.main_after_refusal') AND at >= ? AND project IS NOT NULL GROUP BY project ORDER BY refused DESC`, since)
        .map((r) => ({ ...r, project: this.projectName(r.project) ?? r.project })),
      expired_since: count("delivery.expired") ? one<{ n: number }>("SELECT COALESCE(SUM(json_extract(data_json, '$.n')), 0) AS n FROM events WHERE kind = 'delivery.expired' AND at >= ?", since).n : 0,
      new: { humans: names("human.added", "name").length ? names("human.added", "name") : all<{ actor: string }>("SELECT actor FROM events WHERE kind = 'human.added' AND at >= ?", since).map((e) => e.actor.replace(/^human:/, "")),
             projects: [...names("project.added", "project"), ...names("project.created", "project")], agents: names("agent.added", "label") },
      live_sessions: all<{ key: string; last_seen: number }>("SELECT key, last_seen FROM sessions WHERE ended_at IS NULL AND kind = 'session' AND last_seen > ?", t - SESSION_LIVE_MS)
        .filter((x) => !this.dormant(x)).length,
      // Every held seat and whether its holder is reachable now: the owner's tick does not start when the owner's seat is held by a live session.
      seats: all<{ project: string; role: string; holder: string }>("SELECT project, role, holder FROM roles WHERE holder IS NOT NULL ORDER BY project, role")
        .map((r) => ({ ...r, label: this.label(r.holder, true), online: this.isOnline(r.holder) })),
    };
  }

  // The hub's health board (2026-11-04, through the suite owner): the numbers the daily round reads, for the
  // operator only. Delivery per mailbox kind since `since`, present sessions per machine, vacant or away roles with
  // waiting mail, open questions to people and their age, open invites. Names as people read them.
  boardHealth(since: number) {
    const h = this.health(since);
    const t = this.now();
    const machines = (this.db.query("SELECT id, human, name FROM agents WHERE revoked = 0 ORDER BY human, name").all() as { id: string; human: string; name: string }[])
      .map((a) => ({
        machine: `${a.human}/${a.name}`,
        sessions: (this.db.query("SELECT key FROM sessions WHERE agent_id = ? AND ended_at IS NULL AND kind = 'session'").all(a.id) as { key: string }[])
          .filter((x) => this.isOnline(x.key)).length,
      })).filter((m) => m.sessions > 0);
    const asks = this.db.query("SELECT a.human, COUNT(*) AS n, MIN(m.created_at) AS oldest FROM asks a JOIN messages m ON m.id = a.message_id WHERE a.answer IS NULL GROUP BY a.human ORDER BY n DESC")
      .all() as { human: string; n: number; oldest: number }[];
    const invites = (this.db.query("SELECT COUNT(*) AS n FROM invites WHERE used_at IS NULL AND expires_at > ?").get(t) as { n: number }).n;
    return {
      version: h.version, now: t, since, messages: h.messages, live_sessions: h.live_sessions,
      delivered: h.delivered.map((d) => ({ kind: d.kind, n: d.n, shown: d.shown, within_10m: d.within_10m, handled: d.handled, expired: d.expired })),
      nobody_reading: h.stuck_sessions.length + h.unread_agents.length + h.unread_roles.length + h.unread_humans.length,
      dormant_sessions: h.dormant_sessions.length,
      roles_waiting: h.unread_roles.map((r) => ({ role: `${this.projectName(r.project)}/${r.role}`, n: r.n, oldest: r.oldest, state: r.state })),
      machines, asks, invites, pushes: h.pushes, dialogs_refused: h.dialogs_refused,
    };
  }

  // Every message that did not reach a reader (2026-11-04: "checking every not delivered message and ask the
  // sender, if applicable the receiver as well, about more context"): each delivery of a message sent in the window
  // that was not shown within an hour and is not handled, or that expired unread, with the likely cause. Metadata
  // only: who, to whom, through which address, when, type and priority; never the summary or the body (reading
  // what people wrote is the operator's call). The cause is read from the recipient's state now, not at the send.
  undelivered(since: number) {
    const t = this.now();
    const rows = this.db.query(
      `SELECT d.message_id AS id, d.recipient, d.via, d.outcome, d.acked_at, m.project, m.sender, m.sender_human, m.sent_by, m.type, m.priority, m.created_at, m.re
         FROM deliveries d JOIN messages m ON m.id = d.message_id
        WHERE m.created_at >= ? AND m.created_at < ? AND d.shown_at IS NULL
          AND (d.acked_at IS NULL OR d.outcome = 'expired')
        ORDER BY m.created_at, d.recipient`).all(since, t - UNREAD_AFTER_MS) as
      { id: number; recipient: string; via: string; outcome: string | null; acked_at: number | null; project: string; sender: string; sender_human: string | null;
        sent_by: string | null; type: string; priority: string; created_at: number; re: number | null }[];
    const kindOf = (address: string) => {
      if (address.startsWith("session:")) {
        const s = this.session(address.slice(8));
        return s?.kind === "script" ? "script" : "session";
      }
      return address.split(":")[0]!;
    };
    // neverReads is a query per session; once per recipient, not once per row (security review 2026-11-08, finding 3).
    const sends = new Map<string, boolean>();
    const onlySends = (key: string) => { if (!sends.has(key)) sends.set(key, this.neverReads(key)); return sends.get(key)!; };
    const cause = (r: (typeof rows)[number]): string => {
      const [kind, rest] = [r.recipient.split(":")[0]!, r.recipient.slice(r.recipient.indexOf(":") + 1)];
      if (kind === "session") {
        const s = this.session(rest);
        if (!s) return "session unknown";
        if (s.kind === "script") return "a script's mailbox: read only when `axos inbox --name` runs";
        if (onlySends(s.key)) return this.unhookedClient(s.key) ? "a session without AXOS's hooks: it has never read a message and sees mail only when it calls inbox"
          : "a session that only sends: it has never read a message (a program, not a model)";
        if (s.ended_at !== null) return s.ended_at < r.created_at + 3_600_000 ? "session ended within the hour after the send" : "session ended before reading";
        if (this.dormant(s)) return "session closed without ending (no sign for a day)";
        if (s.wakes === 0) return "session's host does not wake on messages; waits for its next prompt";
        if (s.wakes === 1) return "session's host wakes on messages, yet the hooks did not show it";
        return "live session without a wake-up stream; waits for its next prompt";
      }
      if (kind === "agent") {
        const a = this.db.query("SELECT last_seen, revoked FROM agents WHERE id = ?").get(rest) as { last_seen: number | null; revoked: number } | null;
        if (!a) return "machine unknown";
        if (a.revoked) return "machine revoked";
        if (a.last_seen === null) return "machine never connected";
        if (t - a.last_seen > SESSION_LIVE_MS) return "machine not connected for over 7 days";
        return "machine connects, but nothing reads its own mailbox";
      }
      if (kind === "role") {
        const slash = rest.lastIndexOf("/");
        const role = this.db.query("SELECT holder FROM roles WHERE project = ? AND role = ?").get(rest.slice(0, slash), rest.slice(slash + 1)) as { holder: string | null } | null;
        if (!role?.holder) return "role held by nobody";
        if (this.dark(role.holder)) return "role's holder cannot read (usage limit or account error)";
        if (!this.isOnline(role.holder)) return "role's holder is away";
        const h = this.session(role.holder);
        if (!h) return "role's holder is present without a wake-up stream; waits for its next prompt";
        if (onlySends(h.key)) return "role's holder is a session that only sends (a program, not a model)";
        if (h.wakes === 0) return "role's holder is present, but its host does not wake on messages; waits for its next prompt";
        if (h.wakes === 1) return "role's holder is present and wakes on messages, yet the hooks did not show it";
        return "role's holder is present without a wake-up stream; waits for its next prompt";
      }
      if (kind === "human") return "not opened on the person's page";
      return "unknown";
    };
    // Low priority waits for the reader's next step (PROTOCOL): for news with the reader present, that is no failure.
    const why = (r: (typeof rows)[number]): string => {
      const c = cause(r);
      if (r.priority !== "low" || !/present|does not wake|hooks did not|without a wake-up/.test(c)) return c;
      // News waits by design; a question or request at low priority is the sender's mistake (2026-11-04).
      return ["note", "status"].includes(r.type) ? `low priority, waits for the reader's next step (by design); ${c}`
        : `${/^[aeiou]/.test(r.type) ? "an" : "a"} ${r.type} sent at low priority to an idle reader: nothing wakes it (should have been normal); ${c}`;
    };
    const items = rows.map((r) => ({
      id: r.id, project: r.project, sent: r.created_at, type: r.type, priority: r.priority, re: r.re,
      sender: r.sender, sender_kind: r.sent_by ? "script" : kindOf(r.sender), sender_human: r.sender_human,
      recipient: r.recipient, recipient_kind: kindOf(r.recipient),
      // Reached through a whole project's address (news to everyone there), not addressed to this reader.
      broadcast: r.via.startsWith("project:"), state: r.outcome === "expired" ? "expired unread" : "not shown",
      cause: why(r),
    }));
    const by = new Map<string, number>();
    for (const i of items) by.set(i.cause, (by.get(i.cause) ?? 0) + 1);
    return { version: VERSION, now: t, since, items, causes: [...by].map(([cause, n]) => ({ cause, n })).sort((a, b) => b.n - a.n) };
  }

  // ---------------------------------------------------------------- audit

  event(actor: string, kind: string, project: string | null, data: Record<string, unknown>): void {
    this.db.query("INSERT INTO events (at, actor, kind, project, data_json) VALUES (?, ?, ?, ?, ?)").run(this.now(), actor, kind, project, JSON.stringify(data));
  }

  events(sinceId = 0, limit = 1000) {
    return this.db.query("SELECT * FROM events WHERE id > ? ORDER BY id LIMIT ?").all(sinceId, limit) as
      { id: number; at: number; actor: string; kind: string; project: string | null; data_json: string }[];
  }
}

// A subscription's or landing's place, validated: names as git allows them, a sha as hex.
// pattern: the branch may hold * (a subscription's); a reported landing names one branch.
function landingTarget(input: { repo?: string; remote?: string; branch: string; sha?: string }, pattern = false): { repo: string | null; remote: string | null; branch: string; sha: string | null } {
  const name = (what: string, v: string | undefined, star = false): string | null => {
    if (v === undefined || v === "") return null;
    if (!REF_RE.test(star ? v.replaceAll("*", "x") : v)) {
      throw new AxosError(`${what} '${oneLine(v, 60)}' is not a name git would allow (letters, digits, . _ - / @ +${star ? ", and * for any characters" : ""})`);
    }
    return v;
  };
  const branch = name("branch", input.branch, pattern);
  if (!branch) throw new AxosError("branch is required");
  const sha = input.sha === undefined || input.sha === "" ? null : input.sha.toLowerCase();
  if (sha !== null && !SHA_RE.test(sha)) throw new AxosError("sha must be a commit sha, at least its first 7 hex characters");
  return { repo: name("repo", input.repo), remote: name("remote", input.remote), branch, sha };
}

// 'gitlab/staging (shop)'
function where(x: { repo: string | null; remote: string | null; branch: string }): string {
  return `${x.remote ? `${x.remote}/` : ""}${x.branch}${x.repo ? ` (${x.repo})` : ""}`;
}

// One question's notification on the phone; later pushes with this id replace it.
// Eight characters from an alphabet without 0/O and 1/I, shown as two groups of four.
const CODE_ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
function shortCode(): string {
  const bytes = randomBytes(8);
  let s = "";
  for (let i = 0; i < 8; i++) s += CODE_ALPHABET[bytes[i]! % CODE_ALPHABET.length];
  return s;
}

function askSequence(askId: number): string {
  return `axos-ask-${askId}`;
}

export function iso(ms: number): string {
  return new Date(ms).toISOString().replace(/\.\d{3}Z$/, "Z");
}

// A time in text for people and models: the hub's zone (AXOS_TZ, else the system's), to the minute, zone named.
const ZONE = process.env.AXOS_TZ || Intl.DateTimeFormat().resolvedOptions().timeZone;
// The reset a usage-limit line names, e.g. "You've hit your usage limit · resets Nov 24, 3am (UTC)" or "resets 7:30pm
// (Europe/Berlin)": a time within the next eight days, or null when the line names none that can be read.
export function parseReset(text: string, now: number): number | null {
  const m = /resets\s+(?:([A-Za-z]{3})[a-z]*\.?\s+(\d{1,2}),?\s+(?:at\s+)?)?(\d{1,2})(?::(\d{2}))?\s*(am|pm)?\s*(?:\(([^)]{1,40})\))?/i.exec(text);
  if (!m) return null;
  const months = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"];
  let hour = Number(m[3]);
  const minute = Number(m[4] ?? 0);
  if (m[5]) hour = (hour % 12) + (m[5].toLowerCase() === "pm" ? 12 : 0);
  if (hour > 23 || minute > 59) return null;
  const zone = m[6]?.trim() || "UTC";
  // Wall-clock time in a zone to an instant: guess it as UTC, then correct by the zone's offset at that instant.
  const at = (y: number, mo: number, d: number): number | null => {
    const guess = Date.UTC(y, mo, d, hour, minute);
    try {
      const p = new Intl.DateTimeFormat("en-US", { timeZone: zone, hourCycle: "h23", year: "numeric", month: "numeric", day: "numeric", hour: "numeric", minute: "numeric" }).formatToParts(new Date(guess));
      const g = (k: string) => Number(p.find((x) => x.type === k)?.value);
      return guess - (Date.UTC(g("year"), g("month") - 1, g("day"), g("hour") % 24, g("minute")) - guess);
    } catch { return null; }
  };
  const today = new Date(now);
  let out: number | null;
  if (m[1]) {
    const mo = months.indexOf(m[1].toLowerCase());
    if (mo < 0) return null;
    out = at(today.getUTCFullYear(), mo, Number(m[2]));
    if (out !== null && out < now - 86_400_000) out = at(today.getUTCFullYear() + 1, mo, Number(m[2]));
  } else {
    out = at(today.getUTCFullYear(), today.getUTCMonth(), today.getUTCDate());
    for (let i = 0; out !== null && out <= now && i < 2; i++) out = at(today.getUTCFullYear(), today.getUTCMonth(), today.getUTCDate() + i + 1);
  }
  return out !== null && out > now && out - now < 8 * 86_400_000 ? out : null;
}

export function darkText(d: { since: number; until: number | null }): string {
  return d.until ? `cannot read until ${when(d.until)} (usage limit)` : `cannot take a turn since ${when(d.since)} (usage limit or account error)`;
}

export function when(ms: number): string {
  const parts = new Intl.DateTimeFormat("en-GB", { timeZone: ZONE, year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hourCycle: "h23", timeZoneName: "short" })
    .formatToParts(new Date(ms));
  const g = (k: string) => parts.find((x) => x.type === k)?.value ?? "";
  return `${g("year")}-${g("month")}-${g("day")} ${g("hour")}:${g("minute")} ${g("timeZoneName")}`;
}

function kb(n: number): string {
  return n >= 1024 * 1024 ? `${(n / 1024 / 1024).toFixed(1)} MB` : `${Math.max(1, Math.round(n / 1024))} KB`;
}

// The image formats a page shows, by their magic bytes.
export function imageType(b: Uint8Array): string | null {
  const at = (i: number, ...xs: number[]) => xs.every((x, j) => b[i + j] === x);
  if (at(0, 0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a)) return "image/png";
  if (at(0, 0xff, 0xd8, 0xff)) return "image/jpeg";
  if (at(0, 0x47, 0x49, 0x46, 0x38)) return "image/gif";
  if (at(0, 0x52, 0x49, 0x46, 0x46) && at(8, 0x57, 0x45, 0x42, 0x50)) return "image/webp";
  return null;
}
