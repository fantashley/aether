// For a test build only, never merged (#322): see trial.ts.
export interface Times {
  /** Begun. What neither worked nor failed is still going, or was when this was written down. */
  n: number;
  worked: number;
  failed: number;
  /** In ms, of the last 2,000 that worked. Web views round these to 1 ms or so. */
  took: number[];
}
/** Since the app was last started. */
export const times = new Map<string, Times>();
export const told = { note: (_what: string) => {} };

const TOKEN = /\b(mct|mat|mcr|mar|syt|syr)_[\w-]+/g;
/** Without any token in it. */
export const scrub = (text: string) => text.replace(TOKEN, "<token>");
/** What went wrong. Of a server's answer only its code: its text could be anything. */
export function safe(err: unknown): string {
  const e = err as { errcode?: string; httpStatus?: number; name?: string; message?: string } | null;
  if (e?.errcode || e?.httpStatus) return `the server said ${/^[A-Z][A-Z_.]{1,60}$/.test(e.errcode ?? "") ? e.errcode : "no"} (HTTP ${e.httpStatus ?? "?"})`;
  return scrub(String(e?.message ?? err)).slice(0, 300);
}

/** Time `job`, and count it and its failures. */
export async function timed<T>(what: string, job: () => Promise<T>): Promise<T> {
  const t = times.get(what) ?? { n: 0, worked: 0, failed: 0, took: [] };
  times.set(what, t);
  t.n++;
  const start = performance.now();
  try {
    const done = await job();
    t.worked++;
    t.took = [...t.took, performance.now() - start].slice(-2000);
    return done;
  } catch (err) {
    t.failed++;
    told.note(`FAILED ${what}: ${safe(err)}`);
    throw err;
  }
}
