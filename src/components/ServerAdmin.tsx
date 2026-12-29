import { useCallback, useEffect, useRef, useState, useSyncExternalStore, type ReactNode } from "react";
import {
  AdminAccess,
  AdminError,
  adminReachable,
  adminState,
  beginAdminAccess,
  endAdminAccess,
  onAdminState,
} from "../matrix/adminAccess";
import { Avatar } from "./Avatar";

const PAGE_SIZE = 50;
const SEARCH_WAIT_MS = 300;
/** Still here this long after leaving for the sign-in page: it was called off, or this is the page again, by Back. */
export const LEAVING_MS = 5_000;
const why = (err: unknown) => (err instanceof AdminError ? err.message : `Something went wrong: ${(err as Error)?.message || "unknown error"}`);
const count = (n: number, one: string, many = `${one}s`) => `${n.toLocaleString()} ${n === 1 ? one : many}`;

export const useAdminState = () => useSyncExternalStore(onAdminState, adminState);

/** Leaving for the sign-in server, which decides who is an admin. */
function AskButton({ children }: { children: ReactNode }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // Closed before leaving: then don't.
  const asking = useRef<AbortController | null>(null);
  const leaving = useRef(0);
  useEffect(
    () => () => {
      asking.current?.abort();
      window.clearTimeout(leaving.current);
    },
    [],
  );
  async function ask() {
    const mine = (asking.current = new AbortController());
    setBusy(true);
    setError(null);
    try {
      await beginAdminAccess(mine.signal);
      // The page is on its way out, unless you say to stay (in a call, the browser asks).
      if (!mine.signal.aborted) leaving.current = window.setTimeout(() => setBusy(false), LEAVING_MS);
    } catch (err) {
      if (mine.signal.aborted) return;
      setError(why(err));
      setBusy(false);
    }
  }
  return (
    <>
      <button type="button" className="btn btn-sm admin-ask" disabled={busy} onClick={() => void ask()}>
        {busy ? "Opening…" : children}
      </button>
      {error && (
        <p className="form-error" role="alert">
          {error}
        </p>
      )}
    </>
  );
}

/** The way in, in your profile: only where the homeserver's admin pages can be reached. */
export function ServerAdmin() {
  const [reachable, setReachable] = useState(false);
  useEffect(() => {
    const abort = new AbortController();
    void adminReachable(abort.signal).then((yes) => !abort.signal.aborted && setReachable(yes));
    return () => abort.abort();
  }, []);
  if (!reachable) return null;
  return (
    <fieldset className="setting">
      <legend>Server admin</legend>
      <p className="muted">
        If you're an admin of your homeserver, see its users and rooms. You approve it on your sign-in page each time, for a few minutes. That takes this tab away from Aether for a moment, and ends any call in it.
      </p>
      <AskButton>Open server admin</AskButton>
    </fieldset>
  );
}

/** The homeserver's users and rooms, to look at only. Open for as long as there's admin access, or word of why there isn't. */
export function AdminPanel() {
  const state = useAdminState();
  const panel = useRef<HTMLElement>(null);
  const open = state.kind !== "none";
  useEffect(() => {
    if (!open) return;
    panel.current?.focus();
    const onKey = (e: KeyboardEvent) => e.key === "Escape" && !e.defaultPrevented && !document.querySelector('[aria-modal="true"]') && endAdminAccess();
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [open]);
  if (state.kind === "none") return null;
  return (
    <>
      <div className="drawer-scrim" onClick={endAdminAccess} />
      <aside className="drawer" ref={panel} tabIndex={-1} aria-label="Server admin" role="dialog">
        <header className="drawer-head">
          <h2>Server admin</h2>
          <button className="icon-btn" onClick={endAdminAccess} aria-label="Close server admin">
            <svg viewBox="0 0 24 24" width="18" height="18" aria-hidden><path d="M6 6l12 12M18 6L6 18" stroke="currentColor" strokeWidth="2" strokeLinecap="round"/></svg>
          </button>
        </header>
        {state.kind === "finishing" && (
          <p className="muted" role="status">
            Getting admin access…
          </p>
        )}
        {state.kind === "failed" && (
          <div className="setting">
            <p className="form-error" role="alert">
              {state.message}
            </p>
            <AskButton>Ask again</AskButton>
          </div>
        )}
        {state.kind === "ready" && <Lists access={state.access} />}
      </aside>
    </>
  );
}

// What Aether shows of what Synapse answers. Anything may be missing.
interface User {
  name: string;
  displayname?: string | null;
  admin?: boolean;
  deactivated?: boolean;
  locked?: boolean;
  shadow_banned?: boolean;
  creation_ts?: number;
}
interface RoomInfo {
  room_id: string;
  name?: string | null;
  canonical_alias?: string | null;
  joined_members?: number;
  encryption?: string | null;
  public?: boolean;
  room_type?: string | null;
}
interface Found<T> {
  items: T[];
  total: number;
  next: string | null;
}

const token = (v: unknown) => (typeof v === "string" || typeof v === "number" ? String(v) : null);

async function readUsers(access: AdminAccess, search: string, from: string, signal: AbortSignal): Promise<Found<User>> {
  const r = await access.read<{ users?: User[]; total?: number; next_token?: unknown }>("users", { from, limit: `${PAGE_SIZE}`, guests: "false", deactivated: "true", locked: "true", ...(search && { name: search }) }, signal);
  const items = (r.users ?? []).filter((u) => typeof u?.name === "string");
  return { items, total: r.total ?? items.length, next: token(r.next_token) };
}

async function readRooms(access: AdminAccess, search: string, from: string, signal: AbortSignal): Promise<Found<RoomInfo>> {
  const r = await access.read<{ rooms?: RoomInfo[]; total_rooms?: number; next_batch?: unknown }>("rooms", { from, limit: `${PAGE_SIZE}`, ...(search && { search_term: search }) }, signal);
  const items = (r.rooms ?? []).filter((x) => typeof x?.room_id === "string");
  return { items, total: r.total_rooms ?? items.length, next: token(r.next_batch) };
}

function Lists({ access }: { access: AdminAccess }) {
  const [tab, setTab] = useState<"users" | "rooms">("users");
  const [version, setVersion] = useState<string | null>(null);
  useEffect(() => {
    const abort = new AbortController();
    access.read<{ server_version?: unknown }>("version", undefined, abort.signal).then(
      (r) => !abort.signal.aborted && setVersion(token(r.server_version)),
      () => {}, // Nice to know, no more: the lists say what's wrong.
    );
    return () => abort.abort();
  }, [access]);
  return (
    <>
      <p className="muted">
        To look at only: nothing here can be changed. Admin access ends when you close this, or after a few minutes.
        {version && <> Your homeserver runs Synapse {version}.</>}
      </p>
      <div className="admin-tabs" role="group" aria-label="Show">
        {(["users", "rooms"] as const).map((t) => (
          <button key={t} type="button" className={`btn btn-sm ${tab === t ? "btn-primary" : ""}`} aria-pressed={tab === t} onClick={() => setTab(t)}>
            {t === "users" ? "Users" : "Rooms"}
          </button>
        ))}
      </div>
      {tab === "users" ? (
        <List key="users" access={access} read={readUsers} one="user" find="Find a user" id={userId} row={userRow} />
      ) : (
        <List key="rooms" access={access} read={readRooms} one="room" find="Find a room" id={roomId} row={roomRow} />
      )}
    </>
  );
}

const userId = (u: User) => u.name;
const roomId = (r: RoomInfo) => r.room_id;

// No pictures: loading them would leave a trace of the list in the browser.
const userRow = (u: User) => (
  <>
    <Avatar id={u.name} name={u.displayname || u.name} size={32} />
    <span className="member-text">
      <span className="member-name">{u.displayname || u.name}</span>
      {u.displayname && <span className="member-id">{u.name}</span>}
      {!!u.creation_ts && <span className="member-id">Since {new Date(u.creation_ts).toLocaleDateString()}</span>}
    </span>
    {u.admin && <span className="pill">Admin</span>}
    {u.deactivated && <span className="pill">Deactivated</span>}
    {u.locked && <span className="pill">Locked</span>}
    {u.shadow_banned && <span className="pill">Shadow-banned</span>}
  </>
);

const roomRow = (r: RoomInfo) => (
  <>
    <Avatar id={r.room_id} name={r.name || r.canonical_alias || r.room_id} size={32} shape="squircle" />
    <span className="member-text">
      <span className="member-name">{r.name || r.canonical_alias || "Unnamed"}</span>
      <span className="member-id">{(r.name && r.canonical_alias) || r.room_id}</span>
      <span className="member-id">
        {count(r.joined_members ?? 0, "person", "people")}
        {!r.encryption && ", not encrypted"}
      </span>
    </span>
    {r.room_type === "m.space" && <span className="pill">Space</span>}
    {r.public && <span className="pill">Public</span>}
  </>
);

function List<T>({ access, read, one, find, id, row }: {
  access: AdminAccess;
  read(access: AdminAccess, search: string, from: string, signal: AbortSignal): Promise<Found<T>>;
  one: string;
  find: string;
  id(item: T): string;
  row(item: T): ReactNode;
}) {
  const [typed, setTyped] = useState("");
  const [search, setSearch] = useState("");
  const [found, setFound] = useState<Found<T> | null>(null);
  const [busy, setBusy] = useState(true);
  const [error, setError] = useState<{ text: string; from: string } | null>(null);
  // One read at a time: a new one takes the place of one still under way.
  const reading = useRef<AbortController | null>(null);

  const load = useCallback(
    async (from: string) => {
      reading.current?.abort();
      const mine = (reading.current = new AbortController());
      setBusy(true);
      setError(null);
      try {
        const page = await read(access, search, from, mine.signal);
        if (mine.signal.aborted) return;
        // Someone new may have moved the pages along: no one is listed twice.
        setFound((before) => {
          if (from === "0" || !before) return page;
          const known = new Set(before.items.map(id));
          return { ...page, items: [...before.items, ...page.items.filter((x) => !known.has(id(x)))] };
        });
      } catch (err) {
        if (mine.signal.aborted) return;
        setError({ text: why(err), from });
      }
      setBusy(false);
    },
    [access, read, search, id],
  );

  useEffect(() => {
    setFound(null);
    void load("0");
    return () => reading.current?.abort();
  }, [load]);

  useEffect(() => {
    const timer = window.setTimeout(() => setSearch(typed.trim()), SEARCH_WAIT_MS);
    return () => window.clearTimeout(timer);
  }, [typed]);

  return (
    <section className="setting">
      <input className="admin-find" type="search" aria-label={find} placeholder={find} value={typed} onChange={(e) => setTyped(e.target.value)} autoComplete="off" spellCheck={false} />
      {found && (
        <h3 className="member-heading" role="status">
          {count(found.total, one)}
          {search && " found"}
        </h3>
      )}
      {found && (
        <ul className="member-list admin-list">
          {found.items.map((x) => (
            <li key={id(x)} className="member">
              {row(x)}
            </li>
          ))}
        </ul>
      )}
      {error ? (
        <p className="form-error" role="alert">
          {error.text}{" "}
          <button type="button" className="btn-link" onClick={() => void load(error.from)}>
            Try again
          </button>
        </p>
      ) : busy ? (
        <p className="muted">Loading…</p>
      ) : (
        found?.next && (
          <button type="button" className="btn btn-sm" onClick={() => void load(found.next!)}>
            Show more
          </button>
        )
      )}
    </section>
  );
}
