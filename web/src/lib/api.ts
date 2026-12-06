// The hub's page API (src/ui.ts): one state document, three actions. The login cookie rides along on its own.

export interface Ask {
  id: number; message_id: number; from: string; project: string; question: string; options: string[];
  default_answer: string | null; deadline: number | null; created_at: number | null; images: { id: number; name: string }[];
  decision?: { kind?: "decide" | "hands" | "taste"; recommend?: string; waiting_cost?: string; hands?: string; suggested_by?: string };
  card?: string | null; // where it can be answered too: an item on a board (https://<host>/b/<board>#<widget>/<item>)
}
export interface InboxMessage {
  id: number; from: string; sender_human: string | null; project: string; type: string; priority: string;
  created_at: number; summary: string; body: string; re: number | null; quotes_human: string | null; // quotes_human: the sender says the body is this human's typed words
}
export interface SentMessage { id: number; from: string; readers: string[]; project: string; created_at: number; summary: string; body: string; quotes_human: string | null }
export interface Session {
  label: string; name: string | null; human: string; profile: string | null; online: boolean; bell: boolean;
  unread: number; unseen: number; roles: string[]; last_seen: number | null; // unread: not acked; unseen: not read yet
}
export interface Project {
  // pair: the project of exactly two people, shown under Humans
  id: string; pair: boolean; owner: string | null; brief: string; repo: string; humans: string[]; links: string[]; sessions: Session[];
  roles: { role: string; description: string; holder: string | null; unread: number; unseen: number;
    last: { summary: string; at: number; from: string } | null; chat: { name: string | null } | null }[];
  leases: { resource: string; holder: string; until: number; note: string }[];
}
// push: the hub's key this browser subscribes with (null: the hub cannot push) and the devices registered so far.
export interface Person { name: string; pair: string | null }
export interface Invite { id: number; name: string; project: string | null; created_at: number; expires_at: number; used_at: number | null; gone: boolean }
export interface Me { operator: boolean; password: boolean; logins: { id: number; label: string; created_at: number; last_seen: number | null }[];
  machines?: { name: string; created_at: number; last_seen: number | null; unread: number; sessions: number }[] }
export interface Pending { id: number; kind: "share" | "link" | "join"; from: string; project: string; created_at: number }
// A role another person opened to the whole hub: it takes messages from anyone on it, from any project.
export interface OpenRole { address: string; owner: string; description: string }
export interface WhoEntry {
  project: string; role: string; description: string; when: string; entry: string; proposal: string; proposal_when: string; proposed_by: string | null; seat: string;
  passed?: { week: number; last: { id: number; at: number; from: string; summary: string; state: string } | null };
}

// A page group of the person's own: a name over some of their projects (by name, in order). It only orders this page.
// by_command: projects a group command placed (the machine it ran on), not yet confirmed on this page.
export interface Group { id: string; name: string; members: string[]; by_command?: { id: string; project: string; by: string }[] }
// A board view of the person's own: another tool's page framed on theirs. framed: its origin is still allowed.
export interface Slot { id: number; address: string; template: string | null; origin: string; group: string | null; framed: boolean; takes_commands?: boolean }

export interface State { human: string; me: Me; people: Person[]; invites: Invite[]; pending: Pending[]; push: { key: string | null; devices: { label: string; created_at: number; last_ok: number | null }[] }; now: number; types: string[]; asks: Ask[]; inbox: InboxMessage[]; sent: SentMessage[]; projects: Project[]; open_roles: OpenRole[]; who?: WhoEntry[]; groups?: Group[]; slots?: Slot[] }

// Whether this page runs on a phone: a coarse pointer and a small screen. Sent along with a message only as a hint for
// how long an answer should be.
export function onPhone(): boolean {
  return typeof matchMedia === "function" && matchMedia("(pointer: coarse)").matches && Math.min(screen.width, screen.height) < 600;
}

export class NotLoggedIn extends Error {}

export async function loadState(): Promise<State> {
  const res = await fetch("/ui/api/state", { cache: "no-store" });
  if (res.status === 401) throw new NotLoggedIn();
  if (!res.ok) throw new Error(`the hub answered ${res.status}`);
  return res.json();
}

export async function post(action: "answer" | "dismiss" | "ack" | "send" | "push/subscribe" | "push/unsubscribe" | "invite" | "invite/withdraw" | "invite/dismiss" | "login-link" | "login/remove" | "logout-all" | "machine/revoke" | "password" | "invite/decide" | "project/new" | "project/share" | "project/link" | "project/leave" | "project/remove" | "project/unlink" | "project/repo" | "entry" | "entry/refuse" | "group/new" | "group/rename" | "group/delete" | "group/order" | "group/place" | "slot/add" | "slot/remove" | "slot/move" | "slot/commands" | "group/confirm", body: Record<string, unknown>): Promise<unknown> {
  const res = await fetch(`/ui/api/${action}`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
  const out = (await res.json().catch(() => ({}))) as { error?: string };
  if (!res.ok) throw new Error(out.error ?? `the hub answered ${res.status}`);
  return out;
}

export function ago(ms: number | null, now: number): string {
  if (ms === null) return "never";
  const s = Math.round((now - ms) / 1000);
  if (s < 60) return `${Math.max(s, 0)}s ago`;
  if (s < 3600) return `${Math.round(s / 60)}m ago`;
  if (s < 86400) return `${Math.round(s / 3600)}h ago`;
  return `${Math.round(s / 86400)}d ago`;
}

// "shop-c5 (alice/laptop#eb28dfa6, work)" → name "shop-c5", detail "alice/laptop#eb28dfa6, work".
export function splitLabel(label: string): { name: string; detail: string | null } {
  const m = /^(.*?) \((.*)\)$/.exec(label);
  return m ? { name: m[1]!, detail: m[2]! } : { name: label, detail: null };
}
