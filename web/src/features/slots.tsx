import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { post, type Ask, type Group, type Slot } from "@/lib/api";
import { AskCard } from "@/features/inbox";
import { ExternalLinkIcon, PlusIcon, XIcon } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { clamp, MAX_H, MIN_H, readWaiting } from "@/lib/waiting";
import { toast } from "sonner";

// Board views: another tool's page, framed on the person's own page. AXOS frames the address and knows nothing else
// about it. The view may tell the page one thing, how many items wait for the person there and how tall it wants to be;
// that count stays in this page (never sent to the hub, a push or the badge).

const START_H = 240;
// The mark the 0.37.0 migration gives projects of a followed group placed before the check existed (no machine is named so).
const EARLIER = "(earlier)";
const PER_SECOND = 10;

function SlotFrame({ slot, onCount }: { slot: Slot; onCount: (id: number, count: number) => void }) {
  const frame = useRef<HTMLIFrameElement>(null);
  const [height, setHeight] = useState(START_H);
  const [count, setCount] = useState<number | null>(null); // null: the view never reported, so it stays open
  const host = new URL(slot.address).host;
  useEffect(() => {
    const seen: number[] = [];
    const on = (e: MessageEvent) => {
      // Only this slot's own frame, from the slot's own origin.
      if (!frame.current || e.source !== frame.current.contentWindow || e.origin !== slot.origin) return;
      const now = Date.now();
      while (seen.length && now - seen[0]! > 1000) seen.shift();
      if (seen.length >= PER_SECOND) return;
      seen.push(now);
      const w = readWaiting(e.data);
      if (!w) return;
      if (w.height !== null) setHeight(w.height);
      if (w.count !== null) { setCount(w.count); onCount(slot.id, w.count); }
    };
    window.addEventListener("message", on);
    return () => window.removeEventListener("message", on);
  }, [slot.id, slot.origin, onCount]);
  const folded = count === 0;
  return (
    // The border and the host line are AXOS's own, outside the frame: the view cannot draw over them or over AXOS's items.
    <div className="overflow-hidden rounded-lg border-2 border-border bg-card" data-slot-id={slot.id}>
      <div className="flex items-center gap-2 border-b bg-muted px-3 py-1.5 text-xs text-muted-foreground">
        <span className="font-medium">View from {host}</span>
        {count !== null && <span>{count === 0 ? "nothing waiting" : `${count} waiting`}</span>}
        <a className="ml-auto inline-flex items-center gap-1 hover:text-foreground" href={slot.address} target="_blank" rel="noopener noreferrer"><ExternalLinkIcon className="size-3" /> open</a>
      </div>
      <iframe
        ref={frame}
        src={slot.address}
        title={`View from ${host}`}
        sandbox="allow-scripts allow-same-origin allow-forms allow-popups allow-popups-to-escape-sandbox"
        referrerPolicy="no-referrer"
        allow=""
        className={folded ? "hidden" : "block w-full border-0"}
        style={{ height: clamp(height, MIN_H, MAX_H) }}
      />
    </div>
  );
}

// The views on the Inbox: those at the top of the page first, then each group's under its name. When every view said
// nothing waits, the section hides (the frames stay loaded so they can say otherwise).
export function SlotsSection({ slots, groups }: { slots: Slot[]; groups: Group[] }) {
  const framed = slots.filter((s) => s.framed);
  const [counts, setCounts] = useState<Record<number, number>>({});
  const onCount = useRef((id: number, n: number) => setCounts((c) => (c[id] === n ? c : { ...c, [id]: n }))).current;
  if (!framed.length) return null;
  const quiet = framed.every((s) => counts[s.id] === 0);
  const top = framed.filter((s) => !s.group || !groups.some((g) => g.id === s.group));
  const under = groups.map((g) => ({ g, list: framed.filter((s) => s.group === g.id) })).filter((x) => x.list.length);
  return (
    <section className={quiet ? "hidden" : "flex flex-col gap-3"} aria-label="Board views">
      <h2 className="eyebrow">On your boards</h2>
      {top.map((s) => <SlotFrame key={s.id} slot={s} onCount={onCount} />)}
      {under.map(({ g, list }) => (
        <div key={g.id} className={list.every((s) => counts[s.id] === 0) ? "hidden" : "flex flex-col gap-2"}>
          <h3 className="text-sm font-semibold">{g.name}</h3>
          {list.map((s) => <SlotFrame key={s.id} slot={s} onCount={onCount} />)}
        </div>
      ))}
    </section>
  );
}

async function act(action: Parameters<typeof post>[0], body: Record<string, unknown>, onChange: () => void, done?: string) {
  try { await post(action, body); if (done) toast.success(done); onChange(); return true; } catch (e) { toast.error(e instanceof Error ? e.message : String(e)); return false; }
}

// Managing the views, on the Projects screen: add (at most four, on origins the hub's operator allowed), move, remove.
// After an add the page reloads, since the page's own security policy names the origins it may frame.
export function SlotSettings({ slots, groups, onChange }: { slots: Slot[]; groups: Group[]; onChange: () => void }) {
  const [address, setAddress] = useState("");
  const [group, setGroup] = useState("");
  const pick = (value: string, change: (v: string) => void) => (
    <select className="rounded-md border bg-background px-2 py-1 text-xs" value={value} onChange={(e) => change(e.target.value)}>
      <option value="">Top of the page</option>
      {groups.map((g) => <option key={g.id} value={g.id}>{g.name}</option>)}
    </select>
  );
  // Projects a command placed in a group that a view follows: one line per such group while any wait for the person.
  const waiting = groups.map((g) => ({ g, placed: g.by_command ?? [], views: slots.filter((s) => s.template && s.group === g.id) }))
    .filter((x) => x.placed.length && x.views.length);
  return (
    <>
    {waiting.map(({ g, placed, views }) => {
      const held = views.some((v) => !v.takes_commands);
      // The machine's name is the sessions' to choose: said as a machine's, never as the page's or the phone's own.
      const names = placed.map((x) => `${x.project} (${x.by === EARLIER ? "placed before this check" : `by command on machine \u201c${x.by}\u201d`})`).join(", ");
      return (
        <div key={g.id} className="panel flex flex-wrap items-center gap-2 text-sm" data-placed-group={g.id}>
          <span className="min-w-0 flex-1">
            {held
              ? `${placed.length} in ${g.name} not yet in its board views: ${names}.`
              : `${placed.length} in ${g.name} shown in its board views without your tap: ${names}.`}
          </span>
          <Button size="sm" variant={held ? "default" : "ghost"} onClick={() => void act("group/confirm", { group: g.id, projects: placed.map((x) => x.id) }, onChange, held ? "Shown in your board views." : "Noted.")}>{held ? "Show in views" : "OK"}</Button>
        </div>
      );
    })}
    <details className="panel">
      <summary className="eyebrow cursor-pointer list-none select-none">Board views<span className="ml-2 font-normal normal-case tracking-normal">{slots.length} of 4</span></summary>
      <div className="mt-3 flex flex-col gap-2 text-sm">
        <p className="text-muted-foreground text-xs">A page of another tool shown in your Inbox, framed by AXOS. Only addresses on sites the hub's operator allowed.</p>
        <ul className="text-muted-foreground list-disc pl-4 text-xs">
          <li>To have a view follow a group, put <code>{"{projects}"}</code> in its address and pick the group: AXOS writes the names of the group's projects there each time the page loads, so the other tool sees those names but never the group's.</li>
          <li>A project put in a group from this page shows in its views at once. One put there by command (your sidebar's <code>axos group set</code>, which any session of yours on that machine can call too) waits until you tap "Show in views" here, unless the view takes commands.</li>
          <li>Without <code>{"{projects}"}</code>, the view shows exactly the address you typed, wherever you put it.</li>
          <li>Views show on the Inbox only, and what they count is not on your phone's badge.</li>
        </ul>
        {slots.map((s) => (
          <div key={s.id} className="flex flex-wrap items-center gap-2">
            <code className="min-w-0 flex-1 truncate text-xs" title={s.address}>{s.template ?? s.address}</code>
            {s.template && <span className="text-xs text-muted-foreground">follows its group</span>}
            {s.template && (
              <label className="flex items-center gap-1 text-xs text-muted-foreground" title="With this on, any session of yours on a machine with the group commands decides which project names this view's site is told.">
                <input type="checkbox" checked={!!s.takes_commands} onChange={(e) => void act("slot/commands", { id: s.id, on: e.target.checked }, onChange)} />
                take projects added by command without asking
              </label>
            )}
            {!s.framed && <span className="text-xs text-muted-foreground">not shown: its site is no longer allowed</span>}
            {pick(s.group ?? "", (v) => void act("slot/move", { id: s.id, group: v || null }, onChange))}
            <Button size="icon" variant="ghost" className="size-7" title="Remove this view" onClick={() => void act("slot/remove", { id: s.id }, onChange, "View removed.")}><XIcon /></Button>
          </div>
        ))}
        {slots.length < 4 && (
          <form className="flex flex-wrap gap-2" onSubmit={(e) => { e.preventDefault(); if (!address.trim()) return; void act("slot/add", { address: address.trim(), group: group || null }, () => location.reload()); }}>
            <Input className="min-w-0 flex-1" type="url" placeholder="https://… address of the view" value={address} onChange={(e) => setAddress(e.target.value)} />
            {pick(group, setGroup)}
            <Button size="sm" type="submit" disabled={!address.trim()}><PlusIcon /> Add</Button>
          </form>
        )}
        {slots.some((s) => s.takes_commands) && <p className="text-muted-foreground text-xs">A view that takes projects added by command: any session of yours on a machine with the group commands can decide which project names its site is told.</p>}
      </div>
    </details>
    </>
  );
}

// Whether an ask points to a card on one of the person's own framed views: decided here, from the ask's card and the
// person's own slots only; nothing a view sends changes it, and the asker never learns it.
export function onMyCard(ask: Ask, slots: Slot[]): boolean {
  if (!ask.card) return false;
  let origin: string;
  try { origin = new URL(ask.card).origin; } catch { return false; }
  return slots.some((s) => s.framed && s.origin === origin);
}

// Where the link leads, in plain sight before the tap: the card's host (security read 2026-12-06, finding 4).
function cardHost(card: string): string {
  try { return new URL(card).host; } catch { return "?"; }
}

// Such an ask: its question, a link to answer it on the card, and the normal buttons one tap away.
export function CardPointer({ ask, now, onDone }: { ask: Ask; now: number; onDone: () => void }) {
  const [here, setHere] = useState(false);
  if (here) return <AskCard ask={ask} now={now} onDone={onDone} />;
  return (
    <div className="panel flex flex-col gap-2" id={`a${ask.id}`}>
      <p className="text-xs text-muted-foreground">{ask.from} · {ask.project}</p>
      <p className="whitespace-pre-wrap text-sm">{ask.question}</p>
      <div className="flex flex-wrap gap-2">
        <Button size="sm" asChild><a href={ask.card!} target="_blank" rel="noopener noreferrer"><ExternalLinkIcon /> Answer on the card at {cardHost(ask.card!)}</a></Button>
        <Button size="sm" variant="ghost" onClick={() => setHere(true)}>Answer here instead</Button>
      </div>
    </div>
  );
}
