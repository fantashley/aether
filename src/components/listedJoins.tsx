// Joining rooms that a directory lists: what exploring a space and exploring
// public rooms share.
import { useEffect, useState } from "react";
import { ClientEvent, KnownMembership, RoomEvent, type MatrixClient, type Room } from "matrix-js-sdk";
import { useClientTick } from "../matrix/hooks";
import { joinListedRoom, type Joinable } from "../matrix/directory";

/** What's next for you with a listed room: you're in, you've asked and wait, or you can ask or join. */
type Step = "in" | "waiting" | "ask" | "join";

export interface ListedJoins {
  step(room: Joinable): Step;
  busy(roomId: string): boolean;
  /** Why joining (or asking to) failed, if it did. */
  failed(roomId: string): string | undefined;
  join(room: Joinable): Promise<void>;
  forgetFailures(): void;
}

function without<T>(set: Set<T>, value: T): Set<T> {
  if (!set.has(value)) return set;
  const next = new Set(set);
  next.delete(value);
  return next;
}

export function useListedJoins(client: MatrixClient): ListedJoins {
  const [joining, setJoining] = useState<Set<string>>(new Set());
  // Asked from here: sync may take a while to say so.
  const [asked, setAsked] = useState<Set<string>>(new Set());
  const [failures, setFailures] = useState<Map<string, string>>(new Map());
  useClientTick(client, [RoomEvent.MyMembership, ClientEvent.Room]);

  // Let in, invited, or turned down: you're not waiting any more.
  useEffect(() => {
    const onMembership = (room: Room, membership: string) => {
      if (membership !== KnownMembership.Knock) setAsked((s) => without(s, room.roomId));
    };
    client.on(RoomEvent.MyMembership, onMembership);
    return () => void client.off(RoomEvent.MyMembership, onMembership);
  }, [client]);

  const step = (room: Joinable): Step => {
    const m = client.getRoom(room.roomId)?.getMyMembership();
    if (m === KnownMembership.Join) return "in";
    // An invitation lets you in, and asking isn't allowed then.
    if (m === KnownMembership.Invite || !room.askToJoin) return "join";
    return m === KnownMembership.Knock || asked.has(room.roomId) ? "waiting" : "ask";
  };

  async function join(room: Joinable) {
    const id = room.roomId;
    const asking = step(room) === "ask";
    const setFailure = (why?: string) =>
      setFailures((had) => {
        const next = new Map(had);
        if (why) next.set(id, why);
        else next.delete(id);
        return next;
      });
    setJoining((s) => new Set(s).add(id));
    setFailure();
    try {
      const inNow = await joinListedRoom(client, { ...room, askToJoin: asking });
      if (!inNow) setAsked((s) => new Set(s).add(id));
    } catch (err) {
      const refused = (err as { errcode?: string }).errcode === "M_FORBIDDEN";
      setFailure(!refused ? "Couldn't join. Try again." : asking ? "This room didn't let you ask to join." : "This room didn't let you join.");
    } finally {
      setJoining((s) => without(s, id));
    }
  }

  return { step, join, busy: (id) => joining.has(id), failed: (id) => failures.get(id), forgetFailures: () => setFailures(new Map()) };
}

/** The button to join a listed room or ask to, or that you've asked. Nothing once you're in. */
export function JoinListed({ room, joins }: { room: Joinable & { name: string }; joins: ListedJoins }) {
  const step = joins.step(room);
  if (step === "in") return null;
  if (step === "waiting")
    return (
      <span className="muted" role="status">
        Asked to join
      </span>
    );
  const busy = joins.busy(room.roomId);
  const label = step === "ask" ? "Ask to join" : "Join";
  return (
    <button className="btn btn-sm btn-primary" onClick={() => void joins.join(room)} disabled={busy} aria-label={`${label} ${room.name}`}>
      {busy ? (step === "ask" ? "Asking…" : "Joining…") : label}
    </button>
  );
}
