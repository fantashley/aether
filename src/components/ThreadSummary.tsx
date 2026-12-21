import type { Room, Thread } from "matrix-js-sdk";
import { useClient } from "../matrix/hooks";
import { formatDay, formatTime, memberColorSlot, sameDay, senderName } from "../matrix/events";
import { summarize, threadUnread } from "../matrix/threads";
import { Avatar } from "./Avatar";

/** "3 replies", who replied, and when last: under a thread's root. Opens the thread. */
export function ThreadSummaryLine({ room, thread, onOpen }: { room: Room; thread: Thread; onOpen(): void }) {
  const client = useClient();
  const { replies, lastTs, senders } = summarize(thread);
  if (!replies) return null;
  const unread = threadUnread(room, thread.id);
  const when = lastTs === undefined ? "" : sameDay(lastTs, Date.now()) ? `today at ${formatTime(lastTs)}` : `${formatDay(lastTs)} at ${formatTime(lastTs)}`;
  const label = `${replies} ${replies === 1 ? "reply" : "replies"}`;
  return (
    <button
      type="button"
      className={`thread-summary ${unread ? `thread-${unread}` : ""}`}
      onClick={onOpen}
      aria-label={`${label}${unread ? ", unread" : ""}${when ? `, last ${when}` : ""}. Open thread`}
    >
      <span className="thread-summary-faces" aria-hidden>
        {senders.map((s) => (
          <Avatar key={s} id={s} name={senderName(room, s)} mxc={room.getMember(s)?.getMxcAvatarUrl()} size={22} slot={memberColorSlot(room, s, client.getUserId())} />
        ))}
      </span>
      <strong>{label}</strong>
      {when && <span className="thread-summary-when">Last reply {when}</span>}
      {unread && <span className="thread-summary-dot" aria-hidden />}
      <span className="thread-summary-view" aria-hidden>
        View thread
      </span>
    </button>
  );
}
