// Text that crosses to another reader: what a peer cannot see must not change what it reads, and what reaches a
// lock screen is short and carries no token.
import { maskSecrets } from "./secrets.ts";

// Characters a reader cannot see that can still change what text means or how it reads (bidi overrides, zero-width
// and tag characters, blank fillers, variation selectors); the emoji selector stays only after an emoji, the joiner
// only between two (security reads 2026-12-06). Used by oneLine and cleanLine, so every summary and option a peer reads passes it.
export function dropInvisible(s: string): string {
  return s.replace(/(?![\u200d\ufe0f])\p{Cf}|[\u034f\u115f\u1160\u3164\uffa0\u2800\ufe00-\ufe0e\u{e0100}-\u{e01ef}]/gu, "")
    .replace(/([0-9#*]\ufe0f(?=\u20e3)|\p{Extended_Pictographic}\ufe0f?(?:\u200d(?=\p{Extended_Pictographic}))?)|[\u200d\ufe0f]+/gu, (_m, keep?: string) => keep ?? "");
}
// Cut to at most max UTF-16 units without leaving half an emoji.
export function cut(s: string, max: number): string {
  return s.length <= max ? s : s.slice(0, max).replace(/[\ud800-\udbff]$/, "").replace(/[\u200d\ufe0f]+$/, "");
}
// What a phone's lock screen shows of peer text (design "three borrowings", 2026-12-06): tokens masked, invisible
// characters gone, normalised, at most two combining marks on a letter, long unbroken values shortened without
// hiding what they point at, and at most max characters. Line breaks stay where the hub put them.
export function forPhone(text: string, max: number): string {
  let s = maskSecrets(text);
  s = dropInvisible(s.replace(/\r\n?/g, "\n").replace(/[\u0000-\u0009\u000b-\u001f\u007f-\u009f\u2028\u2029]+/g, " "));
  // Masked again after normalising: a fullwidth or split-by-invisibles token only takes its usual shape here.
  // "…" stays itself, so text cleaned once (an ask's summary, fitted around its tail) reads the same cleaned again.
  s = maskSecrets(s.split("…").map((x) => x.normalize("NFKC")).join("…")).replace(/(\p{M}{2})\p{M}+/gu, "$1");
  // A link's user:password@ never reaches a phone, short link or long; it also unmasks "bank.example@evil.example".
  s = s.replace(/\b([a-z][a-z0-9+.-]{0,30}:\/\/)[^\s/?#@]*@/gi, "$1");
  s = s.replace(/\S{41,}/g, shortRun).replace(/[ \t]{2,}/g, " ").replace(/\n{3,}/g, "\n\n").trim();
  if (s.length <= max) return s;
  const tail = max >= 80 ? "… more on the page" : "…";
  return cut(s, max - tail.length).trimEnd() + tail;
}

// A phone button's label: the one place it is made, so the check for look-alike buttons tests what the phone shows.
export function phoneButton(option: string): string {
  return forPhone(option, 40);
}

// One unbroken run over 40 characters. A URL keeps its whole host; a path keeps every ".." and its last part; anything
// else (a hash, an id) keeps its first 16 and last 8 characters.
function shortRun(run: string): string {
  const mid = (x: string) => (x.length > 40 ? `${cut(x, 16)}…${x.slice(-8)}` : x);
  // A link anywhere in the run is shortened as a link, so a prefix cannot make its host read as a path.
  const at = run.search(/[a-z][a-z0-9+.-]{0,30}:\/\//i);
  if (at > 0) return `${mid(run.slice(0, at))}${shortRun(run.slice(at))}`;
  const url = /^([a-z][a-z0-9+.-]{0,30}:\/\/)(?:[^/?#\s@]*@)?([^/?#\s]+)([/?#].*)?$/i.exec(run);
  if (url) {
    // The host's end names the site; a long host keeps its last 40 characters. Any user:password@ is dropped.
    const host = url[2]!.length > 40 ? `…${url[2]!.slice(-40)}` : url[2]!;
    const rest = url[3] ?? "";
    if (!rest) return url[1] + host;
    const last = rest.split(/[/?#]/).filter(Boolean).pop() ?? "";
    const dots = rest.split("/").filter((p) => p === "..");
    return [url[1] + host, ...dots, "…", mid(last)].join("/");
  }
  if (run.includes("/")) {
    // A path keeps its first part, every "..", and as many of its last parts as fit in 40 characters.
    const abs = run.startsWith("/");
    const parts = run.split("/").filter((p, i) => !(abs && i === 0));
    const dots = parts.filter((p) => p === "..");
    const named = parts.filter((p) => p !== "..");
    const head = named[0] !== undefined && parts[0] !== ".." ? named.shift()! : null;
    const tail: string[] = [];
    let len = 0;
    while (named.length && (!tail.length || len + named.at(-1)!.length + 1 <= 40)) {
      const p = named.pop()!;
      tail.unshift(tail.length ? p : mid(p));
      len += p.length + 1;
    }
    const front = [...(abs ? [""] : []), ...(head !== null ? [head] : []), ...dots];
    return [...front, ...(named.length ? ["…"] : []), ...tail].join("/");
  }
  return mid(run);
}

// What a reader takes a short label for: Cyrillic and Greek letters that look Latin read as Latin, case and the digits
// that pass for letters (0, 1) are ignored. Two labels with one skeleton look alike on a lock screen (security re-read
// 2026-12-06: "Approve" and "Аpprove" with a Cyrillic А both passed). A small fold, not UTS #39.
const LOOKS_LATIN: Record<string, string> = Object.fromEntries([
  ..."аa вb еe ѐe ёe кk мm нh оo рp сc тt уy хx іi їi јj ѕs ԁd ԛq ԝw ӏl ɡg ʏy".split(" "),
  ..."αa βb εe ηn ιi κk νv οo ρp τt υu χx ωw ϲc ϳj".split(" "),
  ..."0o 1l |l".split(" "),
].map((p) => [p[0]!, p[1]!]));
export function skeleton(label: string): string {
  return [...label.normalize("NFKC").toLowerCase()].map((c) => LOOKS_LATIN[c] ?? (c === "i" ? "l" : c)).join("").replace(/\s+/g, " ").trim();
}
