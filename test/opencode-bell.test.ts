import { afterAll, describe, expect, test } from "bun:test";
import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";

// The plugin reads its config path at load: point it at an empty folder before importing.
const dir = mkdtempSync(join(tmpdir(), "axos-ocbell-test-"));
process.env.AXOS_CONFIG = join(dir, "config.json");
const bell = await import("../plugin/bin/axos.ts");
const { OC_BUSY_MAX_MS, OC_MIN_GAP_MS, OC_POLL_MS, OC_AFTER_MIN_MS } = bell;

const hello = (n: number) => `event: hello\ndata: {"protocol":1,"unread":${n},"unshown":${n}}`;
const message = `event: message\ndata: {"kind":"message","priority":"normal","unread":1}`;

describe("opencode-bell arguments", () => {
  const env = {};
  test("--thread is required and nothing else is accepted", () => {
    expect(() => bell.parseOpencodeBell([], env)).toThrow("usage: axos opencode-bell --thread");
    expect(() => bell.parseOpencodeBell(["--thread", "ses_abc", "extra"], env)).toThrow("usage: axos opencode-bell");
    expect(() => bell.parseOpencodeBell(["--thread", "not-a-session"], env)).toThrow("--thread must be the OpenCode session id");
  });
  test("--session follows the rule of codex-bell", () => {
    expect(() => bell.parseOpencodeBell(["--thread", "ses_abc", "--session", "short"], env)).toThrow("--session must be 8-80");
    expect(() => bell.parseOpencodeBell(["--thread", "ses_abc", "--session", "bad session!!"], env)).toThrow("--session must be 8-80");
    expect(bell.parseOpencodeBell(["--thread", "ses_abc", "--session", "oc-local-1234"], env).session).toBe("oc-local-1234");
  });
  test("the server is --server, else OPENCODE_SERVER_URL, else OpenCode's own default; a trailing slash goes", () => {
    expect(bell.parseOpencodeBell(["--thread", "ses_abc"], env).server).toBe("http://127.0.0.1:4096");
    expect(bell.parseOpencodeBell(["--thread", "ses_abc"], { OPENCODE_SERVER_URL: "http://127.0.0.1:5000/" }).server).toBe("http://127.0.0.1:5000");
    expect(bell.parseOpencodeBell(["--thread", "ses_abc", "--server", "http://localhost:6000"], { OPENCODE_SERVER_URL: "http://127.0.0.1:5000" }).server).toBe("http://localhost:6000");
    expect(() => bell.parseOpencodeBell(["--thread", "ses_abc", "--server", "nonsense"], env)).toThrow("--server must be a URL");
    expect(() => bell.parseOpencodeBell(["--thread", "ses_abc", "--server", "ftp://x"], env)).toThrow("--server must be a URL");
  });
  test("--project is passed through", () => {
    expect(bell.parseOpencodeBell(["--thread", "ses_abc", "--project", "alice/demo"], env).project).toBe("alice/demo");
  });
});

describe("opencode-bell password", () => {
  test("no password, no header", () => {
    expect(bell.opencodeAuth({})).toBeNull();
  });
  test("HTTP Basic, user opencode", () => {
    expect(bell.opencodeAuth({ OPENCODE_SERVER_PASSWORD: "pw" })).toBe(`Basic ${btoa("opencode:pw")}`);
    expect(bell.opencodeAuth({ OPENCODE_PASSWORD: "pw2" })).toBe(`Basic ${btoa("opencode:pw2")}`);
    expect(bell.opencodeAuth({ OPENCODE_PASSWORD: "a", OPENCODE_SERVER_PASSWORD: "b" })).toBe(`Basic ${btoa("opencode:a")}`);
    expect(bell.opencodeAuth({ OPENCODE_SERVER_PASSWORD: "pw", OPENCODE_SERVER_USERNAME: "bob" })).toBe(`Basic ${btoa("opencode:pw")}`); // the server knows no other user
  });
});

describe("opencode-bell: is the session busy", () => {
  test("only a listed session that is not idle", () => {
    expect(bell.opencodeBusy({ data: {} }, "ses_a")).toBe(false);
    expect(bell.opencodeBusy({ data: { ses_a: { type: "running" } } }, "ses_a")).toBe(true);
    expect(bell.opencodeBusy({ data: { ses_a: { type: "idle" } } }, "ses_a")).toBe(false);
    expect(bell.opencodeBusy({ data: { ses_b: { type: "running" } } }, "ses_a")).toBe(false);
    expect(bell.opencodeBusy(null, "ses_a")).toBe(false);
    expect(bell.opencodeBusy("junk", "ses_a")).toBe(false);
  });
});

describe("opencode-bell decisions", () => {
  test("hello with the count it had after the last wake does not ring; another count, a message, a role or a wake does", () => {
    const st = bell.newOcWakeState();
    expect(bell.ocRingCounts(st, hello(2))).toBe(true); // nothing woken yet
    st.afterUnshown = 2;
    expect(bell.ocRingCounts(st, hello(2))).toBe(false);
    expect(bell.ocRingCounts(st, hello(3))).toBe(true);
    expect(bell.ocRingCounts(st, hello(1))).toBe(true);
    expect(bell.ocRingCounts(st, message)).toBe(true);
    expect(bell.ocRingCounts(st, "event: role\ndata: {}")).toBe(true);
    expect(bell.ocRingCounts(st, "event: wake\ndata: {}")).toBe(true);
  });

  test("nothing unshown: skip, and the count after the last wake is forgotten", () => {
    const st = bell.newOcWakeState();
    st.afterUnshown = 2;
    expect(bell.ocDecide(st, 1000, 0, false, 0)).toEqual({ do: "skip" });
    expect(st.afterUnshown).toBe(0);
  });

  test("an unknown count (older hub) goes on", () => {
    expect(bell.ocDecide(bell.newOcWakeState(), 1000, null, false, 0)).toEqual({ do: "wake" });
  });

  test("a busy session is waited for every 3 s, for 15 minutes, then woken anyway", () => {
    const st = bell.newOcWakeState();
    expect(bell.ocDecide(st, 5000, 1, true, 0)).toEqual({ do: "wait", ms: OC_POLL_MS, busy: true });
    expect(bell.ocDecide(st, OC_BUSY_MAX_MS - 1, 1, true, 0)).toEqual({ do: "wait", ms: OC_POLL_MS, busy: true });
    expect(bell.ocDecide(st, OC_BUSY_MAX_MS, 1, true, 0)).toEqual({ do: "wake" });
    // what the running turn read meanwhile: nothing left, nothing to do
    expect(bell.ocDecide(st, OC_BUSY_MAX_MS, 0, true, 0)).toEqual({ do: "skip" });
  });

  test("two wakes are at least 30 s apart: the remainder is waited, not dropped", () => {
    const st = bell.newOcWakeState();
    bell.ocWoke(st, 100_000);
    expect(bell.ocDecide(st, 110_000, 1, false, 110_000)).toEqual({ do: "wait", ms: OC_MIN_GAP_MS - 10_000, busy: false });
    expect(bell.ocDecide(st, 100_000 + OC_MIN_GAP_MS, 1, false, 110_000)).toEqual({ do: "wake" });
  });

  test("a wake turn is over when idle after being seen busy, or idle 15 s after a wake never seen busy, or after 15 minutes", () => {
    const st = bell.newOcWakeState();
    bell.ocWoke(st, 0);
    expect(bell.ocAfterOver(st, 3000, false)).toBe(false); // too early to say it ran
    expect(bell.ocAfterOver(st, 6000, true)).toBe(false); // running
    expect(bell.ocAfterOver(st, 9000, false)).toBe(true); // seen busy, idle again
    bell.ocWoke(st, 0);
    expect(bell.ocAfterOver(st, OC_AFTER_MIN_MS - 1, false)).toBe(false);
    expect(bell.ocAfterOver(st, OC_AFTER_MIN_MS, false)).toBe(true);
    bell.ocWoke(st, 0);
    expect(bell.ocAfterOver(st, OC_BUSY_MAX_MS, true)).toBe(true);
  });
});

// The loop around the decisions, with a clock that only moves when it sleeps.
function rig(over: Partial<{ unshown: () => number | null; busy: () => boolean; wake: () => void }> = {}) {
  let t = Date.parse("2026-12-01T10:00:00Z");
  const log: string[] = [], woke: number[] = [];
  const d: import("../plugin/bin/axos.ts").OcDeps = {
    now: () => t,
    sleep: async (ms) => void (t += ms),
    unshown: async () => (over.unshown ? over.unshown() : 1),
    busy: async () => (over.busy ? over.busy() : false),
    wake: async () => {
      over.wake?.();
      woke.push(t);
    },
    log: (l) => log.push(l),
  };
  return { d, log, woke, clock: () => t };
}

describe("opencode-bell wake round", () => {
  test("an idle session is woken and the count after the turn is remembered", async () => {
    const r = rig({ unshown: () => 2 });
    const st = bell.newOcWakeState();
    await bell.ocWakeRound(r.d, st);
    expect(r.woke.length).toBe(1);
    expect(st.afterUnshown).toBe(2);
    expect(st.after).toBeNull();
    expect(r.log.some((l) => l.includes("woke it"))).toBe(true);
    // a reconnect with the same count is not worth a ring; a message is
    expect(bell.ocRingCounts(st, hello(2))).toBe(false);
    expect(bell.ocRingCounts(st, message)).toBe(true);
  });

  test("nothing unshown: no wake", async () => {
    const r = rig({ unshown: () => 0 });
    await bell.ocWakeRound(r.d, bell.newOcWakeState());
    expect(r.woke).toEqual([]);
  });

  test("a busy session is waited for; the turn reading the mail meanwhile ends it without a wake", async () => {
    let polls = 0;
    const r = rig({ busy: () => true, unshown: () => (++polls > 4 ? 0 : 1) });
    await bell.ocWakeRound(r.d, bell.newOcWakeState());
    expect(r.woke).toEqual([]);
    expect(r.log.filter((l) => l.includes("working")).length).toBe(1);
  });

  test("busy for 15 minutes: woken anyway", async () => {
    const r = rig({ busy: () => true });
    const start = r.clock();
    await bell.ocWakeRound(r.d, bell.newOcWakeState());
    expect(r.woke.length).toBe(1);
    expect(r.woke[0]! - start).toBeGreaterThanOrEqual(OC_BUSY_MAX_MS);
    expect(r.woke[0]! - start).toBeLessThan(OC_BUSY_MAX_MS + OC_POLL_MS);
  });

  test("a second ring right after a wake waits out the 30 s", async () => {
    const r = rig();
    const st = bell.newOcWakeState();
    await bell.ocWakeRound(r.d, st);
    await bell.ocWakeRound(r.d, st);
    expect(r.woke.length).toBe(2);
    expect(r.woke[1]! - r.woke[0]!).toBeGreaterThanOrEqual(OC_MIN_GAP_MS);
  });

  test("OpenCode errors are retried with 5 s, 10 s, 20 s … up to 60 s", async () => {
    let fails = 0;
    const r = rig({
      wake: () => {
        if (fails++ < 6) throw new bell.OcError("OpenCode POST /x: HTTP 503", 503);
      },
    });
    await bell.ocWakeRound(r.d, bell.newOcWakeState());
    expect(r.woke.length).toBe(1);
    const pauses = r.log.map((l) => /trying again in (\d+)s/.exec(l)?.[1]).filter(Boolean);
    expect(pauses).toEqual(["5", "10", "20", "40", "60", "60"]);
  });

  test("401 and 404 give up on that ring", async () => {
    for (const status of [401, 404]) {
      const r = rig({
        wake: () => {
          throw new bell.OcError(`gone ${status}`, status);
        },
      });
      await bell.ocWakeRound(r.d, bell.newOcWakeState());
      expect(r.woke).toEqual([]);
      expect(r.log.length).toBe(1);
      expect(r.log[0]).toContain("giving up");
    }
  });
});

// ---- against a real `opencode serve`, when there is one (AXOS_TEST_OPENCODE, else opencode on PATH)
function findOpencode(): string | null {
  const given = process.env.AXOS_TEST_OPENCODE;
  if (given) return existsSync(given) ? given : null;
  for (const d of (process.env.PATH ?? "").split(delimiter)) if (d && existsSync(join(d, "opencode"))) return join(d, "opencode");
  return null;
}
const opencode = findOpencode();
const live = opencode ? test : test.skip;

const cleanups: (() => void)[] = [];
afterAll(() => {
  for (const f of cleanups.reverse()) {
    try {
      f();
    } catch { /* already gone */ }
  }
  rmSync(dir, { recursive: true, force: true });
});

live("a message frame wakes the idle OpenCode session; an empty inbox does not", async () => {
  const password = randomBytes(18).toString("base64url");
  const home = join(dir, "oc");
  const sub = (p: string) => join(home, p);
  for (const p of ["home", "config", "data", "state", "cache", "work"]) mkdirSync(sub(p), { recursive: true });
  const ocEnv: Record<string, string> = {
    PATH: process.env.PATH ?? "",
    HOME: sub("home"),
    XDG_CONFIG_HOME: sub("config"),
    XDG_DATA_HOME: sub("data"),
    XDG_STATE_HOME: sub("state"),
    XDG_CACHE_HOME: sub("cache"),
    OPENCODE_SERVER_PASSWORD: password,
    OPENCODE_DISABLE_FREE_MODELS: "1",
    OPENCODE_DISABLE_MODELS_FETCH: "1",
    OPENCODE_DISABLE_AUTOUPDATE: "1",
  };
  const server = Bun.spawn([opencode!, "serve", "--hostname", "127.0.0.1", "--port", "0"], { cwd: sub("work"), env: ocEnv, stdout: "pipe", stderr: "ignore" });
  cleanups.push(() => server.kill());
  // "server listening on http://127.0.0.1:<port>"
  const reader = server.stdout.getReader();
  let seen = "";
  const deadline = Date.now() + 30_000;
  let base = "";
  while (!base && Date.now() < deadline) {
    const { value, done } = await reader.read();
    if (done) break;
    seen += new TextDecoder().decode(value);
    base = /listening on (http:\/\/127\.0\.0\.1:\d+)/.exec(seen)?.[1] ?? "";
  }
  expect(base).not.toBe("");
  const basic = `Basic ${btoa(`opencode:${password}`)}`;
  const api = (path: string, init: RequestInit = {}) => fetch(`${base}${path}`, { ...init, headers: { Authorization: basic, "Content-Type": "application/json" } });
  const history = async (id: string) => await (await api(`/api/session/${id}/message`)).text();
  for (const id of ["ses_bell_one", "ses_bell_two"]) expect((await api("/api/session", { method: "POST", body: JSON.stringify({ id }) })).status).toBe(200);

  // A hub that says hello, then (when asked to) a message, and what unshown says is up to the test.
  let unshown = 0;
  const seenHeaders: Record<string, string>[] = [];
  let send: ((frame: string) => void) | null = null;
  const hub = Bun.serve({
    port: 0,
    idleTimeout: 0,
    fetch(req) {
      const url = new URL(req.url);
      seenHeaders.push(Object.fromEntries(req.headers));
      if (url.pathname === "/api/unshown") return Response.json({ unshown, unread: unshown });
      if (url.pathname !== "/events") return new Response("no", { status: 404 });
      const enc = new TextEncoder();
      let ctl!: ReadableStreamDefaultController<Uint8Array>;
      const beat = setInterval(() => { try { ctl.enqueue(enc.encode(": beat\n\n")); } catch { /* closed */ } }, 500);
      return new Response(new ReadableStream<Uint8Array>({
        start(c) {
          ctl = c;
          c.enqueue(enc.encode(`event: hello\ndata: {"protocol":1,"unread":0,"unshown":0}\n\n`));
          send = (f) => c.enqueue(enc.encode(`${f}\n\n`));
        },
        cancel() { clearInterval(beat); },
      }), { headers: { "Content-Type": "text/event-stream" } });
    },
  });
  cleanups.push(() => hub.stop(true));

  writeFileSync(join(dir, "token"), "axos_testtoken\n");
  const cfg = join(dir, "bell-config.json");
  writeFileSync(cfg, JSON.stringify({ url: `http://127.0.0.1:${hub.port}`, token_file: join(dir, "token") }));
  const run = (thread: string, session: string) => {
    const p = Bun.spawn(["bun", join(import.meta.dir, "..", "plugin", "bin", "axos.ts"), "opencode-bell", "--thread", thread, "--session", session, "--project", "alice/demo", "--server", base], {
      env: { ...ocEnv, AXOS_CONFIG: cfg, HOME: dir }, stdout: "ignore", stderr: "pipe",
    });
    cleanups.push(() => p.kill());
    return p;
  };
  const waitFor = async (f: () => Promise<boolean>, ms: number) => {
    for (const end = Date.now() + ms; Date.now() < end; await Bun.sleep(250)) if (await f()) return true;
    return false;
  };

  // The bell refuses an unknown session and a wrong password at start, with a message that says why.
  const missing = Bun.spawn(["bun", join(import.meta.dir, "..", "plugin", "bin", "axos.ts"), "opencode-bell", "--thread", "ses_nope", "--project", "alice/demo", "--server", base],
    { env: { ...ocEnv, AXOS_CONFIG: cfg }, stdout: "ignore", stderr: "pipe" });
  cleanups.push(() => missing.kill());
  expect(await missing.exited).toBe(1);
  expect(await new Response(missing.stderr).text()).toContain("no OpenCode session ses_nope");
  const wrongPw = Bun.spawn(["bun", join(import.meta.dir, "..", "plugin", "bin", "axos.ts"), "opencode-bell", "--thread", "ses_bell_one", "--project", "alice/demo", "--server", base],
    { env: { ...ocEnv, OPENCODE_SERVER_PASSWORD: "wrong", AXOS_CONFIG: cfg }, stdout: "ignore", stderr: "pipe" });
  cleanups.push(() => wrongPw.kill());
  expect(await wrongPw.exited).toBe(1);
  expect(await new Response(wrongPw.stderr).text()).toContain("OPENCODE_SERVER_PASSWORD");

  const one = run("ses_bell_one", "oc-local-0001");
  expect(await waitFor(async () => send !== null, 15_000)).toBe(true);

  // Nothing unshown: a message frame wakes nobody.
  unshown = 0;
  send!(`event: message\ndata: {"kind":"message","priority":"normal","unread":0}`);
  await Bun.sleep(6000);
  expect(await history("ses_bell_one")).not.toContain("axos_inbox");

  // Something unshown: the session gets the fixed line, the other session does not.
  unshown = 1;
  send!(`event: message\ndata: {"kind":"message","priority":"normal","unread":1}`);
  expect(await waitFor(async () => (await history("ses_bell_one")).includes(bell.OPENCODE_NUDGE), 20_000)).toBe(true);
  expect(await history("ses_bell_two")).not.toContain("axos_inbox");

  const ev = seenHeaders.find((h) => h["x-axos-session"]);
  expect(ev?.authorization).toBe("Bearer axos_testtoken");
  expect(ev?.["x-axos-session"]).toBe("oc-local-0001");
  expect(ev?.["x-axos-project"]).toBe("alice%2Fdemo");
  one.kill();
}, 90_000);
