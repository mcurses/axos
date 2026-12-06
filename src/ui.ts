import { existsSync, readFileSync, statSync } from "node:fs";
import { extname, join, resolve, sep } from "node:path";
import { AxosError, decisionOf, Hub, MESSAGE_TYPES, oneLine } from "./hub.ts";
import { parseDevice } from "./webpush.ts";

// The humans' page: a React app (web/, built into web/dist) and the JSON it reads and posts under /ui/api.
// Login: open /ui?key=<ui key> once; the key moves into a SameSite=Strict cookie.

// Over https the cookie is `__Host-axos_ui` (Path=/, no Domain): a sibling subdomain cannot plant or overwrite it, which
// SameSite does not prevent, since sibling subdomains are the same site (security reads, 2026-12-06). Plain http
// (tests, a local hub) keeps the old name. A browser's old `axos_ui` cookie is taken once and moved, for one week, and
// never when the request carries two of them (one may be planted with a longer path). A program (no Sec-Fetch-Site;
// so also Safari before 16.4, an accepted risk) may keep sending the old name.
const COOKIE = "axos_ui";
const HOST_COOKIE = "__Host-axos_ui";
const LEGACY_UNTIL = Date.parse("2026-12-13T00:00:00Z");
const MAX_AGE = 31536000;

function isHttps(req: Request, url: URL): boolean {
  return url.protocol === "https:" || req.headers.get("x-forwarded-proto") === "https";
}

export function loginCookie(key: string, https: boolean): string {
  return https
    ? `${HOST_COOKIE}=${encodeURIComponent(key)}; Path=/; HttpOnly; Secure; SameSite=Strict; Max-Age=${MAX_AGE}`
    : `${COOKIE}=${encodeURIComponent(key)}; Path=/ui; HttpOnly; SameSite=Strict; Max-Age=${MAX_AGE}`;
}

// The login key this request carries, and whether it came under the old name from a browser (then it is moved).
export function loginKey(req: Request, https: boolean, now = Date.now()): { key: string; move: boolean } | null {
  if (!https) { const k = cookie(req, COOKIE); return k ? { key: k, move: false } : null; }
  const k = cookie(req, HOST_COOKIE);
  if (k) return { key: k, move: false };
  const browser = !!req.headers.get("sec-fetch-site");
  if (browser && now >= LEGACY_UNTIL) return null;
  if (browser && cookies(req, COOKIE) > 1) return null;
  const old = cookie(req, COOKIE);
  if (!old) return null;
  return browser ? { key: old, move: true } : { key: old, move: false };
}
// AXOS_WEB_DIST points elsewhere (tests, a separately built page).
const dist = () => resolve(process.env.AXOS_WEB_DIST ?? resolve(import.meta.dir, "..", "web", "dist"));

const TYPES: Record<string, string> = {
  ".html": "text/html; charset=utf-8", ".js": "text/javascript; charset=utf-8", ".css": "text/css; charset=utf-8",
  ".svg": "image/svg+xml", ".png": "image/png", ".woff2": "font/woff2", ".woff": "font/woff", ".json": "application/json",
  ".ico": "image/x-icon", ".txt": "text/plain; charset=utf-8", ".map": "application/json", ".webmanifest": "application/manifest+json",
};

// Scripts and styles from the hub only; images from the hub and inline data (charts, icons). Peer text is rendered as
// text by React, so a message cannot bring script, a remote image or a frame along.
const CSP = "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; font-src 'self' data:; " +
  "connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'";

// "iPhone, Safari" from a user agent, for the person's own list of logins; never shown to anyone else.
function deviceLabel(ua: string): string {
  // A program that names itself (a dashboard app's bridge logs in as one of the person's devices) is listed by that name.
  if (!ua.startsWith("Mozilla/") && /^[A-Za-z][\w .\/-]{0,39}$/.test(ua)) return `program: ${ua}`;
  const os = /iPhone/.test(ua) ? "iPhone" : /iPad/.test(ua) ? "iPad" : /Android/.test(ua) ? "Android" : /Mac OS/.test(ua) ? "Mac" : /Windows/.test(ua) ? "Windows" : /Linux/.test(ua) ? "Linux" : "device";
  const app = /Firefox/.test(ua) ? "Firefox" : /Edg\//.test(ua) ? "Edge" : /Chrome/.test(ua) ? "Chrome" : /Safari/.test(ua) ? "Safari" : "browser";
  return `${os}, ${app}`;
}

function esc(s: string): string {
  return s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}

// A POST from another site is refused. The Origin header may be absent (older clients), a URL, or the word "null"
// (a page sent without a referrer); only a URL whose host is ours passes, anything else is "bad origin".
// strict (the page's writes): a request with neither Origin nor Sec-Fetch-Site is refused too. The page's own posts carry
// both; a program holding a login has no business writing as the person (security read 2026-12-06 of the
// command-placed groups, finding 1). Logins stay open to such programs: a read-only one logs in the same way.
function sameOrigin(req: Request, strict = false): boolean {
  const origin = req.headers.get("origin");
  // No Origin: a browser still says where the request came from in Sec-Fetch-Site; anything but our own origin (or, for
  // a login, a typed address) is refused. A client that sends neither is not a browser another site could drive. Strict
  // (the page's writes) keeps out other sites' pages, not programs: a program can send any header. What keeps a session
  // out of the page's writes is that it cannot get a full login (re-read 2026-12-06, N1).
  if (!origin) { const site = req.headers.get("sec-fetch-site"); return (!strict && (!site || site === "none")) || site === "same-origin"; }
  const host = req.headers.get("x-forwarded-host") ?? req.headers.get("host");
  if (!host) return true;
  try { return new URL(origin).host === host; } catch { return false; }
}

function cookie(req: Request, name: string): string | null {
  for (const part of (req.headers.get("cookie") ?? "").split(/;\s*/)) {
    const i = part.indexOf("=");
    if (i > 0 && part.slice(0, i) === name) { try { return decodeURIComponent(part.slice(i + 1)); } catch { return null; } }
  }
  return null;
}

function cookies(req: Request, name: string): number {
  return (req.headers.get("cookie") ?? "").split(/;\s*/).filter((p) => p.slice(0, p.indexOf("=")) === name).length;
}

function json(body: unknown, status = 200): Response {
  return new Response(typeof body === "string" ? body : JSON.stringify(body), {
    status, headers: { "Content-Type": "application/json", "Cache-Control": "no-store" },
  });
}

export async function handleUi(hub: Hub, req: Request, url: URL): Promise<Response> {
  const res = await page(hub, req, url);
  const carried = loginKey(req, isHttps(req, url));
  // An old-name browser cookie that still logs in moves to the __Host- name, unless this response sets a login itself.
  if (carried?.move && hub.authenticateLogin(carried.key) && !res.headers.has("set-cookie")) {
    const h = new Headers(res.headers);
    h.append("Set-Cookie", loginCookie(carried.key, true));
    h.append("Set-Cookie", `${COOKIE}=; Path=/ui; HttpOnly; Secure; SameSite=Strict; Max-Age=0`);
    return new Response(res.body, { status: res.status, statusText: res.statusText, headers: h });
  }
  return res;
}

async function page(hub: Hub, req: Request, url: URL): Promise<Response> {
  const key = url.searchParams.get("key");
  if (key && url.pathname === "/ui") {
    if (!hub.authenticateHuman(key)) return new Response("unknown key\n", { status: 401 });
    // Another site may send a browser here with its own key (login fixation): such a request gets a confirm page whose
    // POST, from our own origin, sets the cookie. A typed or pasted link (Sec-Fetch-Site none) logs in at once.
    const site = req.headers.get("sec-fetch-site");
    const direct = !site || site === "none" || site === "same-origin";
    if (req.method === "POST" ? !sameOrigin(req) : !direct) {
      if (req.method === "POST") return new Response("bad origin\n", { status: 403 });
      const html = `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><meta name="referrer" content="same-origin">
<title>Log in to AXOS</title><style>body{font:17px/1.5 -apple-system,system-ui,sans-serif;max-width:480px;margin:3em auto;padding:0 16px}button{font:inherit;padding:10px 18px;border-radius:8px;border:1px solid #888;background:#171717;color:#fff}
@media(prefers-color-scheme:dark){body{background:#000;color:#f5f5f7}button{background:#f5f5f7;color:#000}}</style></head>
<body><h1>AXOS</h1><p>A link from another site wants to log this device in to AXOS. Only continue if you opened your own page link.</p><form method="post"><button type="submit">Log in</button></form></body></html>`;
      return new Response(html, { headers: { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store", "Referrer-Policy": "same-origin", "Content-Security-Policy": "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; frame-ancestors 'none'" } });
    }
    return new Response(null, { status: 303, headers: {
      Location: "/ui", "Set-Cookie": loginCookie(key, isHttps(req, url)),
    } });
  }
  // A one-time login link (from `axos join`, or made on a device that is logged in): this device gets a key of its own.
  // GET shows a confirm page and uses nothing up (a chat's link preview fetches it); the tap is a same-origin POST.
  const login = /^\/ui\/login\/(axoslogin_[A-Za-z0-9_-]+)$/.exec(url.pathname);
  if (login && (req.method === "GET" || req.method === "POST")) {
    const plain = (text: string, status: number) => new Response(`${text}\n`, { status, headers: { "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "no-store", "Referrer-Policy": "no-referrer" } });
    const st = hub.loginLinkStatus(login[1]!);
    if (st.status !== "open") return plain(st.status === "unknown" ? "This login link is not valid." : `This login link was already ${st.status}; make a new one on a device where you are logged in.`, 410);
    if (req.method === "GET") {
      const html = `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><meta name="referrer" content="same-origin">
<title>Log in to AXOS</title><style>body{font:17px/1.5 -apple-system,system-ui,sans-serif;max-width:480px;margin:3em auto;padding:0 16px}button{font:inherit;padding:10px 18px;border-radius:8px;border:1px solid #888;background:#171717;color:#fff}
@media(prefers-color-scheme:dark){body{background:#000;color:#f5f5f7}button{background:#f5f5f7;color:#000}}</style></head>
<body><h1>AXOS</h1><p>Log in as <b>${esc(st.human!)}</b> on this device? The link works once.</p><form method="post"><button type="submit">Log in</button></form></body></html>`;
      // same-origin referrer policy: the form's POST then carries our Origin (no-referrer would send "null" and be refused).
      return new Response(html, { headers: { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store", "Referrer-Policy": "same-origin", "Content-Security-Policy": "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'" } });
    }
    if (!sameOrigin(req)) return plain("bad origin", 403);
    try {
      const r = hub.redeemLoginLink(login[1]!, deviceLabel(req.headers.get("user-agent") ?? ""));
        return new Response(null, { status: 303, headers: {
        Location: "/ui", "Set-Cookie": loginCookie(r.key, isHttps(req, url)),
      } });
    } catch (e) {
      if (e instanceof AxosError) return plain(e.message, 410);
      throw e;
    }
  }
  // The short code from a logged-in device's "Log in another device", typed here: this device gets a login of its own.
  if (url.pathname === "/ui/login/code" && req.method === "POST") {
    if (!sameOrigin(req)) return json({ error: "bad origin" }, 403);
    const b = (await req.json().catch(() => ({}))) as { code?: unknown };
    try {
      const forwarded = (req.headers.get("x-forwarded-for") ?? "").split(",").map((x) => x.trim()).filter(Boolean);
      const client = req.headers.get("x-real-ip") || forwarded.at(-1) || "direct";
      const r = hub.redeemLoginCode(String(b.code ?? ""), deviceLabel(req.headers.get("user-agent") ?? ""), client);
        return new Response(JSON.stringify({ ok: true }), { headers: {
        "Content-Type": "application/json", "Cache-Control": "no-store",
        "Set-Cookie": loginCookie(r.key, isHttps(req, url)),
      } });
    } catch (e) {
      if (e instanceof AxosError) return json({ error: e.message }, 401);
      throw e;
    }
  }
  // The login form: name and password (JSON), from the page itself; this device gets a login of its own.
  if (url.pathname === "/ui/login" && req.method === "POST") {
    if (!sameOrigin(req)) return json({ error: "bad origin" }, 403);
    const b = (await req.json().catch(() => ({}))) as { name?: unknown; password?: unknown };
    try {
      // The proxy's own view of the client: X-Real-IP, else the last X-Forwarded-For entry (nginx appends the real
      // address to whatever the client sent; the first entry is the client's to forge).
      const forwarded = (req.headers.get("x-forwarded-for") ?? "").split(",").map((x) => x.trim()).filter(Boolean);
      const client = req.headers.get("x-real-ip") || forwarded.at(-1) || "direct";
      const r = hub.loginWithPassword(String(b.name ?? "").trim().toLowerCase(), String(b.password ?? ""), deviceLabel(req.headers.get("user-agent") ?? ""), client);
        return new Response(JSON.stringify({ ok: true }), { headers: {
        "Content-Type": "application/json", "Cache-Control": "no-store",
        "Set-Cookie": loginCookie(r.key, isHttps(req, url)),
      } });
    } catch (e) {
      if (e instanceof AxosError) return json({ error: e.message }, 401);
      throw e;
    }
  }
  const auth = hub.authenticateLogin(loginKey(req, isHttps(req, url))?.key ?? "");
  const human = auth?.human ?? null;

  if (url.pathname.startsWith("/ui/api/")) {
    if (!human) return json({ error: "not logged in: open the page link with your key once (/ui?key=…, from axos human key)" }, 401);
    // A read-only login (a program's) reads the state, and never marks anything as shown; everything else is refused.
    if (auth!.read_only && !(req.method === "GET" && ["/ui/api/state", "/ui/api/conversation"].includes(url.pathname))) return json({ error: "this login only reads" }, 403);
    // peek=1: a program reading for the person (a board that mirrors the inbox) marks nothing as shown or seen; only a
    // screen the person looks at does.
    // Only the page itself marks anything shown: a request another page fires (a sibling host on the same site carries
    // the SameSite cookie too) is a peek, so it cannot fake a "shown" receipt (security read 2026-12-06, finding 2).
    const fetchSite = req.headers.get("sec-fetch-site");
    const marks = url.searchParams.get("peek") !== "1" && !auth!.read_only && (!fetchSite || fetchSite === "same-origin");
    if (req.method === "GET" && url.pathname === "/ui/api/state") return json(hub.display(JSON.stringify(state(hub, human, marks)), { human }));
    // One seat's conversation with this person: their lines to the role and what reached them in those threads.
    // Listed on a screen the person looks at is shown, as in the state above.
    if (req.method === "GET" && url.pathname === "/ui/api/conversation") {
      const ref = url.searchParams.get("project") ?? "", role = url.searchParams.get("role") ?? "";
      const project = hub.projectId(ref, hub.projectsOfHuman(human));
      if (!project) return json({ error: hub.display(`no role '${oneLine(role, 60)}' in a project of yours`, { human }) }, 404);
      try {
        const rows = hub.conversation(human, project, role);
        if (marks) hub.markShown([`human:${human}`], rows.filter((m) => !m.mine).map((m) => m.id));
        return json(hub.display(JSON.stringify({ project, role, messages: rows.map((m) => ({
          id: m.id, mine: m.mine, read: m.read, from: m.mine ? human : hub.senderTitle(m.sender), type: m.type, created_at: m.created_at,
          summary: m.summary, body: m.body, from_device: m.from_device ?? null,
        })) }), { human }));
      } catch (e) {
        if (e instanceof AxosError) return json({ error: hub.display(e.message, { human }) }, 404);
        throw e;
      }
    }
    if (req.method !== "POST") return json({ error: "not found" }, 404);
    // SameSite=Strict already keeps other sites out; JSON only and the Origin check are further locks.
    if (!sameOrigin(req, true)) return json({ error: "bad origin" }, 403);
    if (!(req.headers.get("content-type") ?? "").startsWith("application/json")) return json({ error: "send JSON" }, 415);
    const b = (await req.json().catch(() => ({}))) as Record<string, unknown>;
    const str = (k: string) => (typeof b[k] === "string" ? (b[k] as string) : "");
    // A project as the page names it, among this person's own; anything else is an error that names nothing.
    const pid = (ref: string): string => {
      const id = hub.projectId(ref, hub.projectsOfHuman(human));
      if (!id) throw new AxosError(`you are not in a project '${ref}'`);
      return id;
    };
    try {
      if (url.pathname === "/ui/api/answer") {
        return json(hub.answerAsk(human, Number(b.ask), str("answer")));
      } else if (url.pathname === "/ui/api/dismiss") {
        hub.dismissAsk(human, Number(b.ask));
        return json({ ok: true });
      } else if (url.pathname === "/ui/api/login-link") {
        // For another device of the same person: shown once on this one, ten minutes, single use.
        const l = hub.createLoginLink(human, 600, { withCode: true, madeBy: auth!.login });
        return json({ link: `${hub.publicUrl || url.origin}/ui/login/${l.token}`, code: `${l.code!.slice(0, 4)}-${l.code!.slice(4)}`, expires_at: l.expires_at });
      } else if (url.pathname === "/ui/api/login/remove") {
        hub.removeLogin(human, Number(b.id));
        return json({ ok: true });
      } else if (url.pathname === "/ui/api/password") {
        hub.setPassword(human, str("password"), { current: str("current") || undefined, label: deviceLabel(req.headers.get("user-agent") ?? "") });
        return json({ ok: true });
      } else if (url.pathname === "/ui/api/machine/revoke") {
        // The kill switch for one of the person's machines (the page is none of them).
        hub.revokeMachine(human, str("name"), "");
        return json({ ok: true });
      } else if (url.pathname === "/ui/api/logout-all") {
        hub.signOutAll(human);
        return json({ ok: true });
      } else if (url.pathname === "/ui/api/invite") {
        // Only the operator invites a new person (the hub refuses otherwise); the link is shown once. It may carry a
        // project of the maker's: the person is in it on redemption (sharing with someone not here yet).
        const inv = hub.createInvite(str("name").trim().toLowerCase(), str("project") ? pid(str("project")) : null, undefined, human);
        return json({ id: inv.id, link: `${hub.publicUrl || url.origin}/join/${inv.code}`, expires_at: inv.expires_at });
      } else if (url.pathname === "/ui/api/invite/decide") {
        hub.decideInvite(human, Number(b.id), b.accept === true, str("project") ? hub.projectId(str("project"), hub.projectsOfHuman(human)) ?? undefined : undefined);
        return json({ ok: true });
      } else if (url.pathname === "/ui/api/project/new") {
        const id = hub.createProjectForHuman(human, str("name").trim().toLowerCase(), str("brief"), str("repo"));
        return json({ id, name: hub.projectName(id) });
      } else if (url.pathname === "/ui/api/project/repo") {
        hub.setRepo(pid(str("project")), str("repo"), { human });
        return json({ ok: true });
      } else if (url.pathname === "/ui/api/entry") {
        hub.setEntry(human, pid(str("project")), str("role"), str("text"), str("when"));
        return json({ ok: true });
      } else if (url.pathname === "/ui/api/entry/refuse") {
        hub.refuseProposal(human, pid(str("project")), str("role"));
        return json({ ok: true });
      } else if (url.pathname === "/ui/api/project/share") {
        return json({ id: hub.shareProject(human, pid(str("project")), str("human").trim().toLowerCase()) });
      } else if (url.pathname === "/ui/api/project/link") {
        return json({ id: hub.linkRequest(human, pid(str("project")), str("human").trim().toLowerCase()) });
      } else if (url.pathname === "/ui/api/project/leave") {
        hub.leaveProject(human, pid(str("project")));
        return json({ ok: true });
      } else if (url.pathname === "/ui/api/project/remove") {
        hub.removeMember(human, pid(str("project")), str("human").trim().toLowerCase());
        return json({ ok: true });
      } else if (url.pathname === "/ui/api/project/unlink") {
        const p = pid(str("project"));
        const other = hub.projectId(str("other"), hub.linkedProjects(p));
        if (!other) return json({ error: `no linked project '${str("other")}'` }, 400);
        hub.unlinkByOwner(human, p, other);
        return json({ ok: true });
      } else if (url.pathname === "/ui/api/invite/dismiss") {
        return json({ cleared: hub.dismissInvites(human, b.all === true ? null : Number(b.id)) });
      } else if (url.pathname === "/ui/api/invite/withdraw") {
        hub.withdrawInvite(Number(b.id), human);
        return json({ ok: true });
      } else if (url.pathname === "/ui/api/push/subscribe") {
        // This device's Web Push subscription, as the browser serialised it; the label is for the human's own list.
        const device = parseDevice(b.subscription);
        if (!device) return json({ error: "not a push subscription" }, 400);
        return json(hub.pushSubscribe(human, device, str("label"), auth!.login));
      } else if (url.pathname === "/ui/api/push/unsubscribe") {
        hub.pushUnsubscribe(human, str("endpoint"));
        return json({ ok: true });
      } else if (url.pathname === "/ui/api/group/new") {
        // Page groups: only the person edits them, here (or through their own group commands); no session moves things.
        return json(hub.createGroup(human, str("name")));
      } else if (url.pathname === "/ui/api/group/rename") {
        return json(hub.renameGroup(human, str("id"), str("name")));
      } else if (url.pathname === "/ui/api/group/delete") {
        hub.deleteGroup(human, str("id"));
        return json({ ok: true });
      } else if (url.pathname === "/ui/api/group/order") {
        hub.orderGroups(human, Array.isArray(b.ids) ? (b.ids as unknown[]).filter((x): x is string => typeof x === "string") : []);
        return json({ ok: true });
      } else if (url.pathname === "/ui/api/group/place") {
        hub.placeProject(human, pid(str("project")), str("group") || null, typeof b.index === "number" ? b.index : undefined);
        return json({ ok: true });
      } else if (url.pathname === "/ui/api/group/confirm") {
        // Only here, as the person on the page: projects a command placed join the group's following views.
        if (!Array.isArray(b.projects)) return json({ error: "reload the page: say which projects you confirm" }, 400);
        return json({ confirmed: hub.confirmPlaced(human, str("group"), b.projects.filter((p): p is string => typeof p === "string")) });
      } else if (url.pathname === "/ui/api/slot/commands") {
        hub.slotTakesCommands(human, Number(b.id), b.on === true);
        return json({ ok: true });
      } else if (url.pathname === "/ui/api/slot/add") {
        // A board view is made only here: a same-origin post from the page (checked above), never from a link.
        return json(hub.addSlot(human, str("address"), str("group") || null, url.origin));
      } else if (url.pathname === "/ui/api/slot/remove") {
        hub.removeSlot(human, Number(b.id));
        return json({ ok: true });
      } else if (url.pathname === "/ui/api/slot/move") {
        hub.moveSlot(human, Number(b.id), str("group") || null);
        return json({ ok: true });
      } else if (url.pathname === "/ui/api/ack") {
        if (b.all === true) return json({ ok: true, acked: hub.ackAllUpdates(`human:${human}`) });
        hub.ack(`human:${human}`, [Number(b.id)]);
        return json({ ok: true });
      } else if (url.pathname === "/ui/api/send") {
        const sent = hub.send({ kind: "human", name: human }, {
          project: hub.projectId(str("project"), hub.projectsOfHuman(human)) ?? str("project"),
          to: str("to").split(",").map((s) => s.trim()).filter(Boolean),
          type: (str("type") || "note") as (typeof MESSAGE_TYPES)[number], summary: str("summary"), body: str("body"),
          re: b.re ? Number(b.re) : undefined, priority: str("priority") === "high" ? "high" : str("priority") === "low" ? "low" : "normal",
          from_device: str("device") === "phone" ? "phone" : undefined, // the page's own report: a hint for length only
        });
        return json({ id: sent.id });
      }
      return json({ error: "not found" }, 404);
    } catch (e) {
      if (e instanceof AxosError) return json({ error: hub.display(e.message, { human }) }, 400);
      throw e;
    }
  }

  const image = /^\/ui\/image\/(\d+)$/.exec(url.pathname);
  if (image && req.method === "GET") {
    if (!human) return new Response("not logged in\n", { status: 401 });
    const img = hub.imageForHuman(human, Number(image[1]));
    if (!img) return new Response("not found\n", { status: 404 });
    // Raster images only (checked on upload by their bytes); nothing on this response may run.
    return new Response(new Uint8Array(img.data), { headers: {
      "Content-Type": img.mime, "X-Content-Type-Options": "nosniff", "Content-Security-Policy": "default-src 'none'; sandbox",
      "Cache-Control": "private, max-age=86400", "Content-Disposition": "inline",
    } });
  }

  if (req.method !== "GET") return new Response("method not allowed\n", { status: 405 });
  // The page may frame exactly this person's board views: their slot origins, still on the operator's list.
  return asset(url.pathname, human ? hub.slotOrigins(human) : []);
}

// The built app. Hashed files under assets/ are cached for good; everything else is the app's index.
// The page's CSP for one person: frame-src names exactly their slot origins (each one normalised through URL.origin
// when it was stored and when the operator's list was read), or 'none'.
export function pageCsp(frames: string[]): string {
  const ok = frames.filter((o) => /^https:\/\/[A-Za-z0-9.-]+(:\d+)?$/.test(o));
  return `${CSP}; frame-src ${ok.length ? ok.join(" ") : "'none'"}`;
}

function asset(path: string, frames: string[] = []): Response {
  const DIST = dist();
  const rel = path.replace(/^\/ui\/?/, "");
  const file = resolve(DIST, rel);
  const inside = file.startsWith(DIST + sep);
  if (rel && inside && existsSync(file) && statSync(file).isFile()) {
    return new Response(readFileSync(file), { headers: {
      "Content-Type": TYPES[extname(file)] ?? "application/octet-stream", "X-Content-Type-Options": "nosniff",
      "Cache-Control": rel.startsWith("assets/") ? "public, max-age=31536000, immutable" : "no-cache",
    } });
  }
  if (rel.startsWith("assets/")) return new Response("not found\n", { status: 404 });
  const index = join(DIST, "index.html");
  if (!existsSync(index)) {
    return new Response("The page is not built: run `bun install && bun run build` in web/.\n", { status: 503, headers: { "Content-Type": "text/plain; charset=utf-8" } });
  }
  return new Response(readFileSync(index), { headers: {
    // Built per person (its frame-src), so never cached for anyone else.
    "Content-Type": TYPES[".html"]!, "Cache-Control": "private, no-store", "Vary": "Cookie", "Content-Security-Policy": pageCsp(frames),
    "X-Content-Type-Options": "nosniff", "Referrer-Policy": "same-origin",
    // A popup a framed view opens cannot reach back to this tab (opener.top.location): security read 2026-12-06, finding 1.
    "Cross-Origin-Opener-Policy": "same-origin",
  } });
}

// Everything the page shows, as one document. Ids stay ids here; the caller turns them into names the human may see.
function state(hub: Hub, human: string, mark = true) {
  // A pair whose other person was removed is kept for its history but is nothing to show.
  const mine = hub.projectsOfHuman(human).filter((p) => !hub.isPair(p) || hub.projectHumans(p).length > 1);
  const asks = hub.asks({ human, open: true }).map((a) => ({
    id: a.id, message_id: a.message_id, from: hub.label(a.asker), project: a.project, question: a.question,
    options: JSON.parse(a.options_json) as string[], default_answer: a.default_answer, deadline: a.deadline,
    decision: { ...decisionOf(a), suggested_by: hub.askerHuman(a) === human ? undefined : hub.askerHuman(a) },
    created_at: hub.getMessage(a.message_id)?.created_at ?? null, images: hub.askImages(a.id).map((i) => ({ id: i.id, name: i.name })),
    // Only the asked person sees it; the page decides whether it points to the card (its origin is one of their views).
    card: a.card ?? null,
  }));
  if (mark) hub.asksSeen(human, asks.map((a) => a.id));
  // Listed on the page is shown: the sender's receipt says so (asks have their own seen mark above).
  const items = hub.inbox(`human:${human}`, { limit: 50 });
  if (mark) hub.markShown([`human:${human}`], items.map((m) => m.id));
  const inbox = items.filter((m) => m.type !== "ask").map((m) => ({
    id: m.id, from: m.sender.startsWith("session:") ? hub.label(m.sender) : m.sender, sender_human: m.sender_human, project: m.project,
    type: m.type, priority: m.priority, created_at: m.created_at, summary: m.summary, body: m.body, re: m.re, quotes_human: m.quotes_human,
  }));
  const sent = hub.sentToOthers(human, 50).map((m) => ({
    id: m.id, from: hub.senderTitle(m.sender), readers: m.readers, project: m.project, created_at: m.created_at, summary: m.summary, body: m.body,
    quotes_human: m.quotes_human, // "said in your words by <from>": the page shows every quote, whoever read it
  }));
  // The page's own pushes: the key this browser subscribes with (null: this hub cannot push), and the devices registered.
  const push = { key: hub.vapidPublicKey(), devices: hub.pushDevices(human).map((d) => ({ label: d.label, created_at: d.created_at, last_ok: d.last_ok })) };
  // Humans: those who share a project with this person (never the hub's whole list); the invites this person made.
  const people = hub.people(human).map((h) => ({ name: h, pair: mine.find((p) => hub.isPair(p) && hub.projectHumans(p).includes(h)) ?? null }));
  // Share and link requests waiting for this person; the project names are the asker's, which the person may see.
  const pending = hub.pendingFor(human).map((r) => ({ ...r, project: hub.projectName(r.project) ?? r.project }));
  const invites = hub.invitesBy(human).map((i) => ({ id: i.id, name: i.human, project: i.project, created_at: i.created_at, expires_at: i.expires_at, used_at: i.used_at, gone: i.gone }));
  const me = { operator: hub.isOperator(human), logins: hub.logins(human), password: hub.hasPassword(human), machines: hub.machinesOf(human) };
  const projects = mine.map((p) => {
    const leases = hub.leases(p);
    return {
      id: p, pair: hub.isPair(p), owner: hub.projectOwner(p), brief: hub.brief(p), repo: hub.repo(p), humans: hub.projectHumans(p), links: hub.linkedProjects(p),
      sessions: hub.presence(p).map((x) => ({
        label: hub.label(x.address), name: x.name, human: x.human, profile: x.profile, online: x.online, bell: x.wake === "wakes",
        unread: x.unread, unseen: x.unseen, roles: x.roles, last_seen: x.last_seen,
      })),
      roles: hub.roles(p).map((r) => ({ role: r.role, description: r.description, holder: r.holder ? hub.label(r.holder) : null,
        unread: hub.roleUnread(p, r.role), unseen: hub.unshownCount([`role:${p}/${r.role}`]), ...hub.seatFor(human, p, r.role, r.holder) })),
      leases: leases.live.map((l) => ({ resource: l.resource, holder: hub.label(l.holder), until: l.expires_at, note: l.note })),
    };
  });
  // Roles the operator opened to the whole hub: each person may send to them from any project of theirs. Of such a
  // project nothing else is told: the role's address, its owner's name and its description (cleaned, short).
  const open_roles = hub.openRolesOf(human).filter((r) => hub.hubOpenProjects(r.role).includes(r.project)).map((r) => ({
    address: `role:${hub.projectName(r.project) ?? r.project}/${r.role}`, owner: hub.projectOwner(r.project),
    description: oneLine(r.description || r.role, 200),
  }));
  // Who handles what: this person's own list across their projects, with any proposal from one of their agents.
  const who = hub.entriesOf(human).map((e) => ({ ...e, proposed_by: e.proposed_by ? hub.label(e.proposed_by) : null,
    passed: ((x) => ({ week: x.week, last: x.last && { ...x.last, from: hub.projectName(x.last.from) ?? x.last.from } }))(hub.passOnsTo(human, e.project, e.role)) }));
  // The person's page groups: they order and fold this page (and their sidebar, through the group commands), nothing else.
  const placed = hub.commandPlaced(human);
  const groups = hub.pageGroups(human).map((g) => ({ ...g, members: g.members.map((m) => hub.projectName(m) ?? m),
    by_command: placed.filter((x) => x.group === g.id).map((x) => ({ id: x.project, project: hub.projectName(x.project) ?? x.project, by: x.by })) }));
  // Board views: only the ones the page may frame (their origin still allowed); the rest listed so they can be removed.
  const allowed = new Set(hub.slotOrigins(human));
  const slots = hub.pageSlots(human).map((x) => ({ ...x, framed: allowed.has(x.origin) }));
  return { human, me, people, invites, pending, push, now: hub.now(), types: MESSAGE_TYPES, asks, inbox, sent, projects, open_roles, who, groups, slots };
}
