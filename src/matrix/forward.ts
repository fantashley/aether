import { EventStatus, EventType, type IContent, type MatrixClient, type MatrixEvent, type Room } from "matrix-js-sdk";
import { stripReplyFallback } from "./events";

/** Whether a message can be forwarded: a message (not a state event, reaction or redaction) that's still there. */
export function canForward(event: MatrixEvent): boolean {
  if (event.isRedacted() || event.isState() || event.isDecryptionFailure()) return false;
  if (event.getType() === EventType.Sticker) return true;
  return event.getType() === EventType.RoomMessage && typeof event.getContent().msgtype === "string";
}

/** Whether the message is a reply: then its body may carry a fallback quoting the message it answers. */
function isReply(event: MatrixEvent): boolean {
  const rel = (event.getWireContent?.() ?? event.getContent())["m.relates_to"] as { "m.in_reply_to"?: unknown } | undefined;
  return !!rel?.["m.in_reply_to"];
}

/**
 * What a forwarded copy of a message sends: its content as it reads now
 * (edits applied), without what ties it to its room: no reply, thread or
 * edit relation, and no reply fallback quoting the message it answered
 * (which its room hides, and may be private to it). Attachments are reused
 * as they are, their keys included when encrypted, as Element does.
 */
export function forwardContent(event: MatrixEvent): IContent {
  const { "m.relates_to": _relation, "m.new_content": _replacement, ...content } = event.getContent();
  if (isReply(event)) {
    if (typeof content.body === "string") content.body = stripReplyFallback(content.body, true);
    if (typeof content.formatted_body === "string")
      content.formatted_body = content.formatted_body.replace(/<mx-reply>[\s\S]*?<\/mx-reply>/gi, "");
  }
  return content;
}

/** Rooms you're in that a message can be forwarded to, most recently active first. */
export function forwardTargets(client: MatrixClient): Room[] {
  return client
    .getVisibleRooms()
    .filter((r) => r.getMyMembership() === "join" && !r.isSpaceRoom())
    .sort((a, b) => b.getLastActiveTimestamp() - a.getLastActiveTimestamp());
}

/**
 * Send a forwarded copy of a message to a room. Checked again first: it may
 * have been deleted since the picker opened. A failed copy's local echo is
 * taken back, so trying again leaves one copy, not a failed one beside it.
 */
export async function forwardTo(client: MatrixClient, roomId: string, event: MatrixEvent): Promise<void> {
  if (!canForward(event)) throw new Error("This message can't be forwarded any more.");
  const txnId = client.makeTxnId();
  try {
    await client.sendEvent(roomId, event.getType() as EventType.RoomMessage, forwardContent(event) as never, txnId);
  } catch (err) {
    const echo = (err as { event?: MatrixEvent }).event ?? client.getRoom(roomId)?.getEventForTxnId(txnId);
    if (echo?.status === EventStatus.NOT_SENT) {
      try {
        client.cancelPendingEvent(echo);
      } catch {
        // Already gone.
      }
    }
    throw err;
  }
}
