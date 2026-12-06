// Gitleaks-style patterns, one list for refusing at send and masking on the phone. A match rejects the whole message;
// the error names the pattern and where it matched, never the value. Commit shas, message ids, session uuids and plain
// hashes match none of them (test/hub.test.ts, "false positives").
// The right side of an assignment or a link parameter counts as a value only when it is not a reference (2026-12-06,
// the suite owner's must-pass set; a reply of its own made of placeholders was refused): not a shell or template
// variable ($X, ${X}, $(cmd), backticks, {{x}}, %(x)s), not a placeholder (<x>, YOUR_KEY, xxxx, ****), not a lookup
// (os.environ[…], os.getenv(…), process.env.X, settings.x: a dotted name), not a call (get_token()).
import { dropInvisible } from "./text.ts";

// Case-sensitive on purpose: built into a pattern with the "i" flag, the ALL_CAPS and CamelCase rules would take any
// word for a placeholder (security re-read 2026-12-06).
const END = String.raw`(?=[\s"'\`,;)}\]]|$)`;
const NOT_A_REFERENCE = String.raw`(?![$\`<{%/]|[A-Z_]{3,}(?![\w])|x{4,}|\*{4,}|(?:[A-Z][a-z]+){2,3}${END}|[A-Za-z_][\w.]*[(\[]|[A-Za-z_]\w*(?:\.\w+)+(?![^\s"'\`,;)}\]])|(?:os|ENV|env)\b)`;
// Only the value's start decides whether it is a reference; past it, $ ( ) [ ] { } < > are part of a password.
const VALUE = String.raw`${NOT_A_REFERENCE}[^\s"'<>()\[\]{}$\`;,][^\s"'\`;,]{7,}?${END}`;
// A link parameter counts with a digit in it: "?key=my-search-term" is a search, not a key.
const LINK_VALUE = String.raw`${NOT_A_REFERENCE}(?=[^&#\s"'<>{}$\`]{0,200}[0-9])[^&#\s"'<>{}$\`]{8,}`;

// The keyword in any case, while the value's placeholder test stays case-sensitive (an "i" flag would make every
// password read as an all-caps placeholder).
function anyCase(src: string): string {
  return src.replace(/[a-z]/g, (c) => `[${c}${c.toUpperCase()}]`);
}

const PATTERNS: Array<[string, RegExp]> = [
  ["private key block", /-----BEGIN [A-Z ]*PRIVATE KEY-----/],
  ["Anthropic API key", /\bsk-ant-[A-Za-z0-9_-]{20,}/],
  ["OpenAI API key", /\bsk-(?:proj-)?[A-Za-z0-9_-]{32,}/],
  ["GitHub token", /\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{30,}|\bgithub_pat_[A-Za-z0-9_]{40,}/],
  ["GitLab token", /\bglpat-[A-Za-z0-9_-]{20,}/],
  ["Slack token", /\bxox[abposr]-[A-Za-z0-9-]{10,}/],
  ["AWS access key", /\b(?:AKIA|ASIA)[A-Z0-9]{16}\b/],
  ["AXOS token", /\baxos_[A-Za-z0-9_-]{30,}/],
  ["Stripe key", /\b[rs]k_(?:live|test)_[A-Za-z0-9]{16,}/],
  ["Google API key", /\bAIza[0-9A-Za-z_-]{35}/],
  ["npm token", /\bnpm_[A-Za-z0-9]{36}/],
  ["Hugging Face token", /\bhf_[A-Za-z0-9]{30,}/],
  // Not \b before "eyJ": on a run of "eyJ-" a word boundary is everywhere, and the scan turned quadratic (647 ms on
  // 64k; security read 2026-12-06).
  ["JSON web token", /(?<![A-Za-z0-9_-])eyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}/],
  // A value with a digit: "Bearer authentication-header-value" in prose is not a token.
  ["bearer token", /\bBearer\s+(?![a-z0-9_.-]{0,60}\/)(?=[A-Za-z._~+/-]{0,200}[0-9])[A-Za-z0-9._~+/-]{20,}=*/],
  // Base64 has both cases; "Basic understanding/knowledge" and a path after "Basic" or "Bearer" are prose.
  ["basic credentials", /\bBasic\s+(?![a-z0-9_.-]{0,60}\/)(?=[A-Za-z0-9+/]{0,200}[A-Z])(?=[A-Za-z0-9+/]{0,200}[a-z])[A-Za-z0-9+/]{16,}={0,2}/],
  ["password in a link", new RegExp(`\\b[A-Za-z][A-Za-z0-9+.-]{0,30}://[^\\s/?#@:]+:${NOT_A_REFERENCE}[^\\s/?#@]{3,}@`)],
  ["secret in a link", new RegExp(`[?&#]${anyCase("(?:key|token|access_token|password|secret|sig|signature|x-amz-signature|x-amz-credential)")}=${LINK_VALUE}`)],
  // The keyword may end a longer name (DB_PASSWORD, GITHUB_TOKEN) and may be a quoted JSON key.
  // After a bare colon a value of letters only is prose ("Token: refreshed successfully"); after "=" or in quotes it counts.
  ["password assignment", new RegExp(`(?<![A-Za-z0-9])${anyCase("(?:password|passwd|pwd|pass|secret|api[_-]?key|access[_-]?key|private[_-]?key|credentials?|token)")}["']?\\s*` +
    `(?:=\\s*["'\`]?|:\\s*["'\`]|:\\s*(?!\\d{4}-\\d\\d-\\d\\d(?:[T ]\\d\\d:\\d\\d(?::\\d\\d)?)?${END})(?=[^\\s"'\`;,]{0,200}[^A-Za-z\\s"'\`;,]))${VALUE}`)],
];

export function locateSecret(text: string): { name: string; index: number } | null {
  for (const [name, re] of PATTERNS) {
    const m = re.exec(text);
    if (m) return { name, index: m.index };
  }
  // The same text as a phone would show it: a fullwidth token, or one split by invisible characters, is refused too.
  const shown = dropInvisible(text).normalize("NFKC");
  if (shown === text) return null;
  for (const [name, re] of PATTERNS) {
    const m = re.exec(shown);
    if (m) {
      // Normalising keeps line breaks, so the line is the same: report the start of that line in the original.
      let at = 0;
      for (let n = shown.slice(0, m.index).split("\n").length - 1; n > 0; n--) at = text.indexOf("\n", at) + 1;
      return { name, index: at };
    }
  }
  return null;
}

export function findSecret(text: string): string | null {
  return locateSecret(text)?.name ?? null;
}

// Every match replaced, for what a lock screen shows.
export function maskSecrets(text: string): string {
  let s = text;
  for (const [, re] of PATTERNS) s = s.replace(new RegExp(re.source, re.flags.includes("g") ? re.flags : `${re.flags}g`), "«token hidden»");
  return s;
}
