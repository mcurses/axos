import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle, DialogFooter } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Badge } from "@/components/ui/badge";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { ago, post, splitLabel, type Project, type WhoEntry } from "@/lib/api";
import { useState } from "react";
import { toast } from "sonner";
import { cn } from "@/lib/utils";
import { BellIcon, LinkIcon, UserIcon, PlusIcon, FolderGit2Icon, Settings2Icon } from "lucide-react";

export function Dot({ on }: { on: boolean }) {
  return <span className={cn("inline-block size-2 shrink-0 rounded-full", on ? "bg-ok" : "bg-muted-foreground/40")} />;
}

export function ProjectCard({ p, now, me, people = [], operator = false, onChange }: { p: Project; now: number; me: string; people?: string[]; operator?: boolean; onChange?: () => void }) {
  const mine = p.owner === me;
  const [busy, setBusy] = useState(false);
  const act = async (action: Parameters<typeof post>[0], body: Record<string, unknown>, done: string) => {
    setBusy(true);
    try { await post(action, body); toast.success(done); onChange?.(); } catch (e) { toast.error(e instanceof Error ? e.message : String(e)); } finally { setBusy(false); }
  };
  const others = people.filter((h) => !p.humans.includes(h));
  // An invite that carries this project, for someone not here yet: the link is shown once, here.
  const [invite, setInvite] = useState<{ name: string; link: string } | null>(null);
  const [newName, setNewName] = useState<string | null>(null);
  const [repo, setRepo] = useState<string | null>(null);
  const copy = (text: string) => navigator.clipboard?.writeText(text).then(() => toast.success("Copied."), () => toast.error("Could not copy; select it by hand."));
  return (
    <Card className="project-card">
      <CardHeader>
        <div className="flex items-start justify-between gap-4"><div className="flex min-w-0 items-center gap-3"><span className="project-symbol"><FolderGit2Icon className="size-5" /></span><div className="min-w-0"><p className="eyebrow mb-1">{p.owner ?? "Shared project"}</p><CardTitle className="text-lg">{p.id.split("/").slice(-1)[0]}</CardTitle></div></div><span className="flex shrink-0 items-center gap-2 text-xs text-muted-foreground"><Dot on={p.sessions.some((s) => s.online)} />{p.sessions.filter((s) => s.online).length} online</span></div>
        {p.brief && <CardDescription className="max-w-2xl whitespace-pre-wrap leading-relaxed">{p.brief}</CardDescription>}
        <details className="project-settings">
          <summary className="flex cursor-pointer items-center gap-2 text-xs text-muted-foreground"><Settings2Icon className="size-3.5" /> Project settings <span className="ml-auto">Code, humans & links</span></summary>
          <div className="mt-5 flex flex-col gap-3 border-t pt-5">
        {/* Where the code is: one git address; the owner edits it, members and an invite's page read it. */}
        {repo === null
          ? <CardDescription className="text-xs">{p.repo ? <>Code: <code>{p.repo}</code></> : mine ? "No code address yet" : null}{mine && <button className="ml-2 underline opacity-60 hover:opacity-100" disabled={busy} onClick={() => setRepo(p.repo)}>{p.repo ? "change" : "set"}</button>}</CardDescription>
          : <form className="flex gap-2 pt-1" onSubmit={(e) => { e.preventDefault(); void act("project/repo", { project: p.id, repo }, repo ? "Code address set." : "Code address cleared.").then(() => setRepo(null)); }}>
              <input className="flex-1 rounded-md border bg-background px-2 py-1 text-xs" placeholder="git address of the code, e.g. git@github.com:you/repo.git" value={repo} onChange={(e) => setRepo(e.target.value)} />
              <Button type="submit" size="sm" variant="outline" disabled={busy}>Save</Button>
              <Button type="button" size="sm" variant="ghost" onClick={() => setRepo(null)}>Cancel</Button>
            </form>}
        <div className="flex flex-wrap items-center gap-1 pt-1">
          {p.humans.filter((h) => h !== me).map((h) => (
            <Badge key={h} variant="secondary" className="rounded-full"><UserIcon />{h}
              {mine && <button className="ml-1 opacity-60 hover:opacity-100" title={`remove ${h}`} disabled={busy} onClick={() => act("project/remove", { project: p.id, human: h }, `${h} removed.`)}>×</button>}
            </Badge>
          ))}
          {p.links.map((l) => (
            <Badge key={l} variant="outline"><LinkIcon /> {l}
              {mine && <button className="ml-1 opacity-60 hover:opacity-100" title={`unlink ${l}`} disabled={busy} onClick={() => act("project/unlink", { project: p.id, other: l }, `Unlinked from ${l}.`)}>×</button>}
            </Badge>
          ))}
        </div>
        {/* Share with a person you already know (they accept on their page), or with someone new (an invite link that
            carries this project: they are in it when they join). Link with a project of a person you know. Only the owner. */}
        <div className="flex flex-wrap gap-2 pt-2 text-xs">
          {mine && (
            <select className="rounded-md border bg-background px-2 py-1" disabled={busy} value="" onChange={(e) => { const h = e.target.value; if (h === "__new") setNewName(""); else if (h) void act("project/share", { project: p.id, human: h }, `${h} is asked to join; they see it on their page and phone.`); }}>
              <option value="">Share with…</option>
              {others.map((h) => <option key={h} value={h}>{h}</option>)}
              {operator && <option value="__new">someone new…</option>}
            </select>
          )}
          {mine && people.length > 0 && (
            <select className="rounded-md border bg-background px-2 py-1" disabled={busy} value="" onChange={(e) => { const h = e.target.value; if (h) void act("project/link", { project: p.id, human: h }, `${h} is asked to link one of their projects; they pick which.`); }}>
              <option value="">Link with a project of…</option>
              {people.map((h) => <option key={h} value={h}>{h}</option>)}
            </select>
          )}
          {!mine && <Button size="sm" variant="ghost" disabled={busy} onClick={() => act("project/leave", { project: p.id }, `You left ${p.id}.`)}>Leave</Button>}
        </div>
        {newName !== null && (
          <form className="flex gap-2 pt-2" onSubmit={(e) => { e.preventDefault(); const name = newName.trim().toLowerCase(); if (!name) return;
            void (async () => { setBusy(true); try { const r = await post("invite", { name, project: p.id }) as { link: string }; setInvite({ name, link: r.link }); setNewName(null); onChange?.(); } catch (err) { toast.error(err instanceof Error ? err.message : String(err)); } finally { setBusy(false); } })(); }}>
            <input className="flex-1 rounded-md border bg-background px-3 py-1 text-sm" autoFocus placeholder="name of the person (lowercase)" value={newName} onChange={(e) => setNewName(e.target.value)} />
            <Button type="submit" size="sm" disabled={busy}>Make the invite</Button>
            <Button type="button" size="sm" variant="ghost" onClick={() => setNewName(null)}>Cancel</Button>
          </form>
        )}
        {invite && (
          <div className="mt-2 rounded-md border p-3 text-sm">
            <p className="mb-1">Send this link to {invite.name} in a chat you already use. It says you invited them to work on {p.id}{p.repo ? " and where the code is" : ""}; it works once, lives a week, and is shown here once.</p>
            <div className="flex items-center gap-2"><code className="break-all">{invite.link}</code><Button size="sm" variant="outline" onClick={() => copy(invite.link)}>Copy</Button></div>
          </div>
        )}
          </div>
        </details>
      </CardHeader>
      <CardContent className="grid gap-6 border-t pt-6 md:grid-cols-3">
        <section>
          <h3 className="mb-2 font-medium text-muted-foreground text-xs uppercase tracking-wide">Sessions</h3>
          <ul className="flex flex-col gap-1.5 text-sm">
            {p.sessions.map((s) => {
              const { name, detail } = splitLabel(s.label);
              return (
                <li key={s.label} className="flex items-start gap-2 py-1">
                  <Dot on={s.online} />
                  <div className="min-w-0 -mt-0.5">
                    <div className="flex items-center gap-1">
                      <span className="truncate">{name}</span>
                      {s.bell && <BellIcon className="size-3 text-muted-foreground" aria-label="wakes on messages" />}
                      {s.unread > 0 && <Badge variant="secondary" className="h-4 px-1 text-[10px]" title={`${s.unread} to handle, ${s.unseen} not read yet`}>{s.unread}</Badge>}
                    </div>
                    <div className="truncate text-muted-foreground text-xs">
                      {[detail, `seen ${ago(s.last_seen, now)}`, s.roles.join(", ")].filter(Boolean).join(" · ")}
                    </div>
                  </div>
                </li>
              );
            })}
            {!p.sessions.length && <li className="text-muted-foreground">Nobody is live.</li>}
          </ul>
        </section>
        <section>
          <h3 className="mb-1 font-medium text-muted-foreground text-xs uppercase tracking-wide">Roles</h3>
          <p className="mb-2 text-muted-foreground text-xs">A role is a mailbox one session holds at a time; mail to it waits for the next holder.</p>
          <ul className="flex flex-col gap-1.5 text-sm">
            {p.roles.map((r) => (
              <li key={r.role}>
                <span className="font-medium">{r.role}</span>{" "}
                <span className="text-muted-foreground">{r.holder ? splitLabel(r.holder).name : "vacant"}</span>
                {r.unread > 0 && <Badge variant="secondary" className="ml-1 h-4 px-1 text-[10px]">{r.unread} to handle{r.unseen ? `, ${r.unseen} not read` : ""}</Badge>}
                {r.description && <p className="text-muted-foreground text-xs">{r.description}</p>}
                {r.last && <p className="truncate text-xs"><span className="text-muted-foreground">Last answer to you, from {splitLabel(r.last.from).name}: </span>{r.last.summary}</p>}
                {r.chat && <p className="text-xs"><span className="text-muted-foreground">Its session runs with Claude Code’s Remote Control{r.chat.name ? <>, in the Claude app as “{r.chat.name}”</> : ""}. </span>
                  <a className="underline" href="https://claude.ai/code" target="_blank" rel="noreferrer">Open the Claude app’s sessions</a></p>}
              </li>
            ))}
            {!p.roles.length && <li className="text-muted-foreground">None.</li>}
          </ul>
        </section>
        <section>
          <h3 className="mb-2 font-medium text-muted-foreground text-xs uppercase tracking-wide">Leases</h3>
          <ul className="flex flex-col gap-1.5 text-sm">
            {p.leases.map((l) => (
              <li key={l.resource + l.holder}>
                <span className="font-medium">{l.resource}</span>{" "}
                <span className="text-muted-foreground">{splitLabel(l.holder).name}, until {new Date(l.until).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })}{l.note ? ` — ${l.note}` : ""}</span>
              </li>
            ))}
            {!p.leases.length && <li className="text-muted-foreground">None.</li>}
          </ul>
        </section>
      </CardContent>
    </Card>
  );
}

// A project made on the page: the folder is linked afterwards, on the machine, with the one line shown.
export function NewProject({ onChange }: { onChange: () => void }) {
  const [name, setName] = useState("");
  const [made, setMade] = useState<string | null>(null);
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  return <>
    <header className="screen-heading"><div><p className="eyebrow">Shared workspaces</p><h2>Projects</h2><p>A place for each piece of work, with its own humans, agents and responsibilities.</p></div><Button onClick={() => { setMade(null); setOpen(true); }}><PlusIcon /> New project</Button></header>
    <Dialog open={open} onOpenChange={setOpen}><DialogContent>
      <DialogHeader><DialogTitle>{made ? "Your project is ready" : "Create a project"}</DialogTitle><DialogDescription>{made ? "Connect a repository to bring your agents into this space." : "Give your work a home. You can invite humans once it’s created."}</DialogDescription></DialogHeader>
      {made ? <div className="space-y-4"><p className="supporting-text">In your repository, run:</p><code className="block overflow-x-auto rounded-lg bg-muted p-3 text-xs">axos use {made}</code><p className="supporting-text">Or ask your agent to connect this folder to AXOS as {made}.</p><DialogFooter><Button onClick={() => setOpen(false)}>Done</Button></DialogFooter></div> :
      <form className="space-y-5" onSubmit={(e) => { e.preventDefault(); if (!name.trim() || busy) return; setBusy(true); post("project/new", { name: name.trim() }).then((r) => { setMade((r as { name: string }).name); setName(""); onChange(); }, (err) => toast.error(err instanceof Error ? err.message : String(err))).finally(() => setBusy(false)); }}>
        <label className="field-label">Project name<Input autoFocus value={name} onChange={(e) => setName(e.target.value)} placeholder="e.g. website" required /><span className="field-hint">Lowercase, usually your repository’s name.</span></label>
        <DialogFooter><Button type="button" variant="ghost" onClick={() => setOpen(false)}>Cancel</Button><Button type="submit" disabled={busy || !name.trim()}>Create project</Button></DialogFooter>
      </form>}
    </DialogContent></Dialog>
  </>;
}

// Share and link requests from people you know, and people asking to join a project of yours (from a clone of its
// repo), answered here like a question.
export function PendingRequests({ pending, projects, onChange }: { pending: { id: number; kind: "share" | "link" | "join"; from: string; project: string; created_at: number }[]; projects: Project[]; onChange: () => void }) {
  const [pick, setPick] = useState<Record<number, string>>({});
  const own = projects.filter((p) => !p.pair);
  const decide = (id: number, accept: boolean, project?: string) =>
    post("invite/decide", { id, accept, project }).then(onChange, (e) => toast.error(e instanceof Error ? e.message : String(e)));
  if (!pending.length) return null;
  return (
    <section className="flex flex-col gap-3">
      <h2 className="font-medium">Requests <span className="text-muted-foreground">({pending.length})</span></h2>
      {pending.map((r) => (
        <Card key={r.id} id={`invite-${r.id}`} className="border-l-4 border-l-primary">
          <CardContent className="flex flex-wrap items-center gap-2 pt-4 text-sm">
            {r.kind === "join"
              ? <><span><b>{r.from}</b> wants to join <b>{r.project}</b> (their session found it in a clone of its repo).</span>
                  <Button size="sm" onClick={() => decide(r.id, true)}>Let them in</Button><Button size="sm" variant="ghost" onClick={() => decide(r.id, false)}>Not now</Button></>
              : r.kind === "share"
              ? <><span><b>{r.from}</b> wants to share <b>{r.project}</b> with you.</span>
                  <Button size="sm" onClick={() => decide(r.id, true)}>Join</Button><Button size="sm" variant="ghost" onClick={() => decide(r.id, false)}>Not now</Button></>
              : <><span><b>{r.from}</b> wants to link <b>{r.project}</b> with one of your projects.</span>
                  <select className="rounded-md border bg-background px-2 py-1" value={pick[r.id] ?? ""} onChange={(e) => setPick({ ...pick, [r.id]: e.target.value })}>
                    <option value="">pick yours…</option>
                    {own.filter((p) => p.owner !== r.from).map((p) => <option key={p.id} value={p.id}>{p.id}</option>)}
                  </select>
                  <Button size="sm" disabled={!pick[r.id]} onClick={() => decide(r.id, true, pick[r.id])}>Link</Button><Button size="sm" variant="ghost" onClick={() => decide(r.id, false)}>No</Button></>}
          </CardContent>
        </Card>
      ))}
    </section>
  );
}

// Who handles what: the person's own words for their agents, one card per role, grouped by project: who, when, what,
// how they hear of a pass-on, whether someone is there, and what was last passed on. Only they edit it here; an agent's
// proposal waits on top until they take, edit or refuse it.
type Draft = { project: string; role: string; when: string; text: string };

export function WhoHandlesWhat({ who, projects, now, onChange }: { who: WhoEntry[]; projects: Project[]; now: number; onChange: () => void }) {
  const [edit, setEdit] = useState<Draft | null>(null);
  const [busy, setBusy] = useState(false);
  const act = async (action: "entry" | "entry/refuse", body: Record<string, unknown>, done: string) => {
    setBusy(true);
    try { await post(action, body); toast.success(done); setEdit(null); onChange(); } catch (e) { toast.error(e instanceof Error ? e.message : String(e)); } finally { setBusy(false); }
  };
  const roles = projects.flatMap((p) => p.roles.map((r) => ({ project: p.id, role: r.role })));
  const form = edit && (
    <form className="flex flex-col gap-2 rounded-lg border p-3" onSubmit={(e) => { e.preventDefault(); void act("entry", edit, edit.text.trim() ? "Saved." : "Removed."); }}>
      <select className="rounded-md border bg-background px-2 py-1 text-sm" value={`${edit.project}\t${edit.role}`} onChange={(e) => { const [project, role] = e.target.value.split("\t"); setEdit({ ...edit, project: project!, role: role! }); }}>
        <option value={"\t"}>pick a role…</option>
        {roles.map((r) => <option key={`${r.project}/${r.role}`} value={`${r.project}\t${r.role}`}>{r.project} · {r.role}</option>)}
      </select>
      <label className="flex flex-col gap-1 text-xs text-muted-foreground">When (your sessions see this at every start)
        <Input maxLength={120} placeholder="after a meeting with a user" value={edit.when} onChange={(e) => setEdit({ ...edit, when: e.target.value })} /></label>
      <label className="flex flex-col gap-1 text-xs text-muted-foreground">What to send, and what happens to it
        <textarea className="min-h-20 rounded-md border bg-background px-2 py-1 text-sm text-foreground" maxLength={500} placeholder="Send the decisions and open questions; they get sorted into the plan." value={edit.text} onChange={(e) => setEdit({ ...edit, text: e.target.value })} /></label>
      <div className="flex gap-2"><Button type="submit" size="sm" disabled={busy || !edit.role}>Save</Button><Button type="button" size="sm" variant="ghost" onClick={() => setEdit(null)}>Cancel</Button></div>
    </form>
  );
  const editing = (e: WhoEntry) => edit?.project === e.project && edit.role === e.role;
  const proposals = who.filter((e) => e.proposal);
  const groups = [...new Set(who.filter((e) => e.entry).map((e) => e.project))];
  const row = (label: string, children: React.ReactNode) => (
    <div className="grid grid-cols-[7.5rem_1fr] gap-2"><span className="text-muted-foreground text-xs">{label}</span><span>{children}</span></div>
  );
  return (
    <section className="flex flex-col gap-3">
      <div className="flex items-center justify-between gap-3"><div><h2 className="font-medium">Who handles what</h2><p className="text-muted-foreground text-xs">Your words for your agents: when something goes where, across your projects. Your sessions read this list; only you change it.</p></div>
        {!edit && <Button size="sm" variant="outline" onClick={() => setEdit({ project: "", role: "", when: "", text: "" })}><PlusIcon /> Add</Button>}</div>
      {edit && !who.some(editing) && form}
      {proposals.map((e) => (
        <Card key={`p:${e.project}/${e.role}`} className="border-dashed">
          <CardHeader><CardTitle className="text-sm"><Badge variant="secondary" className="mr-1">Proposed{e.proposed_by ? ` by ${splitLabel(e.proposed_by).name}` : ""}</Badge>{e.project} · {e.role}</CardTitle>
            {e.description && <CardDescription>{e.description}</CardDescription>}</CardHeader>
          <CardContent className="flex flex-col gap-2 text-sm">
            {editing(e) ? form : <>
              {row("When", e.proposal_when || <span className="text-muted-foreground">no condition written</span>)}
              {row("What", e.proposal)}
              {e.entry && row("Now live", <span className="text-muted-foreground">{e.when ? `${e.when}: ` : ""}{e.entry}</span>)}
              <div className="flex flex-wrap gap-2">
                <Button size="sm" disabled={busy} onClick={() => act("entry", { project: e.project, role: e.role, when: e.proposal_when, text: e.proposal }, "Taken.")}>Take it</Button>
                <Button size="sm" variant="outline" disabled={busy} onClick={() => setEdit({ project: e.project, role: e.role, when: e.proposal_when, text: e.proposal })}>Edit</Button>
                <Button size="sm" variant="ghost" disabled={busy} onClick={() => act("entry/refuse", { project: e.project, role: e.role }, "Refused.")}>No</Button>
              </div></>}
          </CardContent>
        </Card>
      ))}
      {groups.map((g) => (
        <div key={g} className="flex flex-col gap-2">
          <h3 className="text-muted-foreground text-xs font-medium uppercase tracking-wide">{g}</h3>
          {who.filter((e) => e.entry && e.project === g).map((e) => (
            <Card key={`${e.project}/${e.role}`}>
              <CardHeader><CardTitle className="text-sm">{e.description || e.role}</CardTitle>
                <CardDescription className="font-mono text-xs">role:{e.project}/{e.role}</CardDescription></CardHeader>
              <CardContent className="flex flex-col gap-2 text-sm">
                {editing(e) && !e.proposal ? form : <>
                  {row("When", e.when || <span className="text-muted-foreground">no condition written</span>)}
                  {row("What", e.entry)}
                  {row("You hear of it", <span className="text-muted-foreground">a line in the chat of the session that passed it on</span>)}
                  {row("Now", <span className="flex items-center gap-2"><Dot on={e.seat.startsWith("held, ") && !/away|cannot read/.test(e.seat)} />{e.seat}</span>)}
                  {row("Last passed on", e.passed?.last
                    ? <span>{ago(e.passed.last.at, now)} from {e.passed.last.from}: {e.passed.last.summary} <Badge variant="outline" className="ml-1">{e.passed.last.state}</Badge></span>
                    : <span className="text-muted-foreground">nothing yet</span>)}
                  {row("This week", `${e.passed?.week ?? 0} passed on`)}
                  {!e.proposal && <div className="flex flex-wrap gap-2">
                    <Button size="sm" variant="outline" disabled={busy} onClick={() => setEdit({ project: e.project, role: e.role, when: e.when, text: e.entry })}>Edit</Button>
                    <Button size="sm" variant="ghost" disabled={busy} onClick={() => act("entry", { project: e.project, role: e.role, text: "" }, "Removed.")}>Remove</Button>
                  </div>}
                </>}
              </CardContent>
            </Card>
          ))}
        </div>
      ))}
      {!who.length && !edit && <p className="text-muted-foreground text-sm">Nothing yet. Your agents then decide on their own where things go.</p>}
    </section>
  );
}
