import type { Room } from "matrix-js-sdk";
import { useCall } from "../matrix/calls";
import { senderName } from "../matrix/events";
import { useClient } from "../matrix/hooks";
import { useIgnoredUsers } from "../matrix/ignore";
import { useCalls, useCanCall } from "./CallWindow";

const MOST_NAMES = 3;

/** That there's a call in the room, and who's in it, in a bar under its header. */
export function CallBar({ room }: { room: Room }) {
  const client = useClient();
  const ignored = useIgnoredUsers(client);
  const me = client.getUserId();
  const calls = useCalls();
  const canCall = useCanCall(room);
  const here = calls?.roomId === room.roomId;
  const people = useCall(client, room).filter((id) => !ignored.has(id));
  if (!people.length) return null;
  const names = people.map((id) => (id === me ? "You" : senderName(room, id)));
  const more = names.length - MOST_NAMES;
  return (
    <div className="call-bar" role="status">
      <svg viewBox="0 0 24 24" width="18" height="18" aria-hidden><path d="M6.5 3.5l3 .7 1 4-2 1.6a12 12 0 005.7 5.7l1.6-2 4 1 .7 3c-.4 1.7-1.8 3-3.6 3C9.5 20.5 3.5 14.5 3.5 7.1c0-1.8 1.3-3.2 3-3.6z" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinejoin="round"/></svg>
      <span className="call-text">
        <strong>Call in progress</strong>
        <span className="call-people">
          {names.slice(0, MOST_NAMES).join(", ")}
          {more > 0 && ` and ${more} more`}
        </span>
      </span>
      {/* On this call already: the strip above has the way back to it. */}
      {here ? null : canCall ? (
        <button className="btn btn-sm btn-primary" onClick={() => calls?.open(room, "video", true)}>
          Join
        </button>
      ) : (
        canCall === false && !people.includes(me ?? "") && <span className="muted call-how">Join from Element</span>
      )}
    </div>
  );
}
