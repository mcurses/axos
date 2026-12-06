import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { post, type Group, type Project } from "@/lib/api";
import { ArrowDownIcon, ArrowUpIcon, FolderIcon, PencilIcon, PlusIcon, Trash2Icon } from "lucide-react";
import { useState, type ReactNode } from "react";
import { toast } from "sonner";

// The person's page groups: a name over some of their projects. They only order and fold this page (and the person's
// sidebar, through their own group commands); nothing else reads them. Only the person moves things, here.

const FOLD_KEY = "axos.groups.folded";
function folded(): Set<string> {
  try { return new Set(JSON.parse(localStorage.getItem(FOLD_KEY) ?? "[]") as string[]); } catch { return new Set(); }
}
function setFolded(id: string, closed: boolean) {
  const f = folded();
  if (closed) f.add(id); else f.delete(id);
  try { localStorage.setItem(FOLD_KEY, JSON.stringify([...f])); } catch { /* private mode: folding is not kept */ }
}

async function act(action: Parameters<typeof post>[0], body: Record<string, unknown>, onChange: () => void, done?: string) {
  try { await post(action, body); if (done) toast.success(done); onChange(); } catch (e) { toast.error(e instanceof Error ? e.message : String(e)); }
}

// One folding section per group, then the projects in no group. `card` draws a project; `extra` adds a group's other
// content (its board views) under its name.
export function GroupedProjects({ groups, projects, card, extra, onChange }: {
  groups: Group[]; projects: Project[]; card: (p: Project) => ReactNode; extra?: (g: Group) => ReactNode; onChange: () => void;
}) {
  const byId = new Map(projects.map((p) => [p.id, p]));
  const grouped = new Set(groups.flatMap((g) => g.members));
  const loose = projects.filter((p) => !grouped.has(p.id));
  const [name, setName] = useState<string | null>(null);
  const place = (p: Project, group: string | null, index?: number) => void act("group/place", { project: p.id, group, ...(index === undefined ? {} : { index }) }, onChange);
  const tools = (p: Project, g: Group | null) => {
    const i = g ? g.members.indexOf(p.id) : -1;
    return (
      <div className="flex flex-wrap items-center justify-end gap-1 text-xs text-muted-foreground">
        {g && <Button size="icon" variant="ghost" className="size-7" title="Move up" disabled={i <= 0} onClick={() => place(p, g.id, i - 1)}><ArrowUpIcon /></Button>}
        {g && <Button size="icon" variant="ghost" className="size-7" title="Move down" disabled={i >= g.members.length - 1} onClick={() => place(p, g.id, i + 1)}><ArrowDownIcon /></Button>}
        {groups.length > 0 && (
          <select aria-label={`Group of ${p.id}`} className="rounded-md border bg-background px-2 py-1" value={g?.id ?? ""} onChange={(e) => place(p, e.target.value || null)}>
            <option value="">No group</option>
            {groups.map((x) => <option key={x.id} value={x.id}>{x.name}</option>)}
          </select>
        )}
      </div>
    );
  };
  return (
    <>
      {groups.map((g, gi) => (
        <GroupSection key={g.id} g={g} first={gi === 0} last={gi === groups.length - 1} groups={groups} onChange={onChange}>
          {extra?.(g)}
          {g.members.map((id) => byId.get(id)).filter((p): p is Project => !!p).map((p) => <div key={p.id} className="flex flex-col gap-1">{tools(p, g)}{card(p)}</div>)}
          {!g.members.length && <p className="text-muted-foreground text-sm">No projects in this group yet: pick it under a project.</p>}
        </GroupSection>
      ))}
      {loose.length > 0 && groups.length > 0 && <h3 className="eyebrow mt-2">Not in a group</h3>}
      {loose.map((p) => <div key={p.id} className="flex flex-col gap-1">{tools(p, null)}{card(p)}</div>)}
      {name === null
        ? <div><Button size="sm" variant="outline" onClick={() => setName("")}><PlusIcon /> New group</Button></div>
        : <form className="flex gap-2" onSubmit={(e) => { e.preventDefault(); if (!name.trim()) return; void act("group/new", { name }, onChange, "Group made.").then(() => setName(null)); }}>
            <Input autoFocus className="max-w-xs" maxLength={60} placeholder="Group name" value={name} onChange={(e) => setName(e.target.value)} />
            <Button size="sm" type="submit" disabled={!name.trim()}>Make</Button>
            <Button size="sm" type="button" variant="ghost" onClick={() => setName(null)}>Cancel</Button>
          </form>}
    </>
  );
}

function GroupSection({ g, first, last, groups, onChange, children }: { g: Group; first: boolean; last: boolean; groups: Group[]; onChange: () => void; children: ReactNode }) {
  const [open, setOpen] = useState(() => !folded().has(g.id));
  const [rename, setRename] = useState<string | null>(null);
  const ids = groups.map((x) => x.id);
  const move = (d: -1 | 1) => {
    const i = ids.indexOf(g.id);
    const next = [...ids];
    next.splice(i, 1);
    next.splice(i + d, 0, g.id);
    void act("group/order", { ids: next }, onChange);
  };
  return (
    <details className="panel flex flex-col gap-3" open={open} onToggle={(e) => { const o = (e.currentTarget as HTMLDetailsElement).open; setOpen(o); setFolded(g.id, !o); }}>
      <summary className="flex cursor-pointer list-none items-center gap-2 select-none">
        <FolderIcon className="size-4 text-muted-foreground" />
        {rename === null ? <span className="font-semibold">{g.name}</span> : (
          <form className="flex gap-2" onClick={(e) => e.stopPropagation()} onSubmit={(e) => { e.preventDefault(); void act("group/rename", { id: g.id, name: rename }, onChange).then(() => setRename(null)); }}>
            <Input autoFocus className="h-7 max-w-xs" maxLength={60} value={rename} onChange={(e) => setRename(e.target.value)} onKeyDown={(e) => { if (e.key === " ") e.stopPropagation(); }} />
            <Button size="sm" type="submit">Save</Button>
            <Button size="sm" type="button" variant="ghost" onClick={() => setRename(null)}>Cancel</Button>
          </form>
        )}
        <span className="text-xs text-muted-foreground">{g.members.length} project{g.members.length === 1 ? "" : "s"}</span>
        <span className="ml-auto flex items-center gap-1" onClick={(e) => e.preventDefault()}>
          <Button size="icon" variant="ghost" className="size-7" title="Move group up" disabled={first} onClick={() => move(-1)}><ArrowUpIcon /></Button>
          <Button size="icon" variant="ghost" className="size-7" title="Move group down" disabled={last} onClick={() => move(1)}><ArrowDownIcon /></Button>
          <Button size="icon" variant="ghost" className="size-7" title="Rename group" onClick={() => setRename(g.name)}><PencilIcon /></Button>
          <Button size="icon" variant="ghost" className="size-7" title="Delete group (its projects stay)" onClick={() => { if (confirm(`Delete the group "${g.name}"? Its projects stay, outside any group.`)) void act("group/delete", { id: g.id }, onChange, "Group deleted."); }}><Trash2Icon /></Button>
        </span>
      </summary>
      <div className="mt-3 flex flex-col gap-4">{children}</div>
    </details>
  );
}
