import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import type { Room } from "matrix-js-sdk";
import { callServerKnown, hostCall, isDoneCalling, mayCall, type CallHost, type CallKind } from "../matrix/callHost";
import { useFresh } from "../matrix/freshness";
import { useClient } from "../matrix/hooks";
import { roomDisplayName, useRoomNames } from "../matrix/roomName";
import { useAppearance } from "../theme/appearance";

/** How long before asking again about a call server, when there was no telling. */
const ASK_AGAIN_MS = 30_000;

interface OpenCall {
  room: Room;
  kind: CallKind;
  /** Whether it was going on already. */
  ongoing: boolean;
  /** Each call opened is a new one, even in the same room. */
  n: number;
}

interface Calls {
  /** The room of the call open here, if any. */
  roomId: string | null;
  open(room: Room, kind: CallKind, ongoing: boolean): void;
  /** Go back to the call from the rest of the app. */
  show(): void;
}

const CallsContext = createContext<Calls | null>(null);

/** Calls in Aether; null where there's nowhere to show one. */
export const useCalls = () => useContext(CallsContext);

/**
 * Whether you can make and join calls in this room from Aether; null while
 * that isn't known, or the connection is down.
 */
export function useCanCall(room: Room): boolean | null {
  const client = useClient();
  const calls = useCalls();
  const fresh = useFresh(client, room.roomId);
  const [server, setServer] = useState<boolean | null>(null);
  const here = !!calls;
  useEffect(() => {
    if (!here || !fresh) return;
    let gone = false;
    let timer: number | undefined;
    const ask = () =>
      void callServerKnown(client).then((known) => {
        if (gone) return;
        if (known === null) timer = window.setTimeout(ask, ASK_AGAIN_MS);
        else setServer(known);
      });
    ask();
    return () => {
      gone = true;
      window.clearTimeout(timer);
    };
  }, [client, here, room, fresh]);
  if (!here || server === false || !mayCall(client, room)) return false;
  return server && fresh ? true : null;
}

/** The one call open in Aether, if any, for the whole app: it goes on as you move between rooms. */
export function useCallWindow(viewing: string | null, goTo: (roomId: string) => void) {
  const [call, setCall] = useState<OpenCall | null>(null);
  const [wanted, setWanted] = useState(false);
  const host = useRef<CallHost | null>(null);
  const current = useRef(call);
  current.current = call;
  const roomId = call?.room.roomId ?? null;
  // In another room, the call steps aside, and stays there until you return to it.
  const shown = wanted && viewing === roomId;
  useEffect(() => {
    if (viewing !== roomId) setWanted(false);
  }, [viewing, roomId]);

  // Only ever the call it's about: another may be open by the time it's over.
  const close = useCallback((over: OpenCall) => setCall((c) => (c === over ? null : c)), []);
  const leave = useCallback(async () => {
    const over = current.current;
    await host.current?.leave();
    if (over) close(over);
  }, [close]);
  const go = useRef(goTo);
  go.current = goTo;
  const show = useCallback(() => {
    if (!current.current) return;
    go.current(current.current.room.roomId);
    setWanted(true);
  }, []);
  const count = useRef(0);
  const opening = useRef(false);
  const open = useCallback(
    async (room: Room, kind: CallKind, ongoing: boolean) => {
      if (current.current?.room.roomId === room.roomId) return show();
      if (opening.current) return;
      opening.current = true;
      try {
        // One call at a time: the other is hung up first.
        if (current.current) await leave();
        if (isDoneCalling(room.client)) return;
        go.current(room.roomId);
        setCall({ room, kind, ongoing, n: ++count.current });
        setWanted(true);
      } finally {
        opening.current = false;
      }
    },
    [leave, show],
  );
  const calls = useMemo<Calls>(() => ({ roomId, open: (...a) => void open(...a), show }), [roomId, open, show]);
  return { calls, call, shown, host, leave, close, hide: useCallback(() => setWanted(false), []) };
}

type CallWindowState = ReturnType<typeof useCallWindow>;

export function CallsProvider({ calls, children }: { calls: Calls; children: ReactNode }) {
  return <CallsContext.Provider value={calls}>{children}</CallsContext.Provider>;
}

/** While you're elsewhere in the app: which call you're on, the way back to it, and out of it. */
export function CallStrip({ state }: { state: CallWindowState }) {
  const client = useClient();
  useRoomNames();
  const [leaving, setLeaving] = useState(false);
  useEffect(() => setLeaving(false), [state.call]);
  if (!state.call || state.shown) return null;
  return (
    <div className="call-strip" role="region" aria-label="Your call">
      <span className="call-strip-name">
        Call in <strong>{roomDisplayName(client, state.call.room)}</strong>
      </span>
      <button className="btn btn-sm" onClick={state.calls.show}>
        Return
      </button>
      <button
        className="btn btn-sm btn-danger"
        disabled={leaving}
        onClick={() => {
          setLeaving(true);
          void state.leave();
        }}
      >
        {leaving ? "Leaving…" : "Leave"}
      </button>
    </div>
  );
}

/** The call itself, over its room. It stays loaded, unseen, while you're elsewhere in the app. */
export function CallWindow({ state }: { state: CallWindowState }) {
  return state.call && <CallFrame key={state.call.n} call={state.call} state={state} />;
}

function CallFrame({ call, state }: { call: OpenCall; state: CallWindowState }) {
  const client = useClient();
  const { theme } = useAppearance();
  useRoomNames();
  const frame = useRef<HTMLIFrameElement>(null);
  const back = useRef<HTMLButtonElement>(null);
  const [joined, setJoined] = useState(false);
  const { host, close, shown, hide } = state;
  const scheme = useRef(theme.scheme);
  scheme.current = theme.scheme;

  useEffect(() => {
    const mine = hostCall({
      client,
      room: call.room,
      iframe: frame.current!,
      kind: call.kind,
      ongoing: call.ongoing,
      scheme: scheme.current,
      onJoined: () => setJoined(true),
      onClosed: () => close(call),
    });
    host.current = mine;
    return () => {
      mine.stop();
      if (host.current === mine) host.current = null;
    };
  }, [client, call, host, close]);

  useEffect(() => host.current?.setScheme(theme.scheme), [host, theme.scheme]);

  useEffect(() => {
    if (shown) back.current?.focus();
  }, [shown]);

  // Closing the page would drop the call.
  useEffect(() => {
    if (!joined) return;
    const ask = (e: BeforeUnloadEvent) => e.preventDefault();
    window.addEventListener("beforeunload", ask);
    return () => window.removeEventListener("beforeunload", ask);
  }, [joined]);

  const name = roomDisplayName(client, call.room);
  return (
    <section className="call-window" aria-label={`Call in ${name}`} data-shown={shown}>
      <header className="call-head">
        <button ref={back} className="btn btn-sm" onClick={hide}>
          Back to chat
        </button>
        <span className="call-head-name">{name}</span>
        {!joined && (
          <button className="btn btn-sm" onClick={() => close(call)}>
            Cancel
          </button>
        )}
      </header>
      <iframe
        ref={frame}
        title={`Call in ${name}`}
        allow="camera; microphone; display-capture; autoplay; fullscreen; screen-wake-lock; speaker-selection"
        sandbox="allow-scripts allow-same-origin allow-forms allow-popups allow-downloads"
      />
    </section>
  );
}
