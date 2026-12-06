// What a board view may tell the page (web/src/features/slots.tsx), checked here with no imports so the hub's tests
// can run it. Only {type: "waiting", count, height} with integers; count 0 to 999, height 80 to 1200 px; other keys dropped.

export const MIN_H = 80, MAX_H = 1200;
export const clamp = (n: number, lo: number, hi: number) => Math.max(lo, Math.min(hi, n));

export function readWaiting(data: unknown): { count: number | null; height: number | null } | null {
  if (!data || typeof data !== "object" || (data as { type?: unknown }).type !== "waiting") return null;
  const d = data as { count?: unknown; height?: unknown };
  const int = (x: unknown) => (typeof x === "number" && Number.isInteger(x) ? x : null);
  const count = int(d.count), height = int(d.height);
  if (count === null && height === null) return null;
  return { count: count === null ? null : clamp(count, 0, 999), height: height === null ? null : clamp(height, MIN_H, MAX_H) };
}
