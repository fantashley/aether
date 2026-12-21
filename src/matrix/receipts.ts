// Read receipts: who has seen what, and when.
import { KnownMembership, ReceiptType, RoomEvent, RoomMemberEvent, type MatrixClient, type MatrixEvent, type Room } from "matrix-js-sdk";
import { useEffect, useState } from "react";

export interface Reader {
  userId: string;
  /** When they read it, if their receipt says (a receipt the SDK inferred from their own message has the message's time). */
  ts: number | null;
}

/**
 * Where each other person's read position sits among the messages shown:
 * for each shown event, the people whose latest read event is it, or the
 * nearest shown event before theirs (a receipt often lands on a reaction,
 * an edit or something else that isn't shown). Newest first.
 *
 * Who: anyone with a public receipt on a loaded event, or who sent one,
 * found from the events rather than the member list, since members
 * load lazily. Where: the SDK's latest position for them, which also counts
 * sending a message as reading up to it. A position outside the loaded
 * events (newer than a window back in history, say) places no one. Only
 * when the SDK knows none does a receipt seen here stand. A position on
 * someone's own state event (their join, say) places them nowhere. Private receipts
 * never reach other people. You, and people known to have left or been
 * banned, aren't placed.
 */
export function placeReceipts(room: Room, events: MatrixEvent[], me: string, shown: (event: MatrixEvent) => boolean): Map<string, Reader[]> {
  const index = new Map<string, number>();
  events.forEach((e, i) => {
    const id = e.getId();
    if (id) index.set(id, i);
  });
  // Each public receipt seen on a loaded event (the newest per person), and everyone who sent one.
  const seenReceipt = new Map<string, { at: number; ts: number | null }>();
  // Each public receipt's time, by event index and person: read once, looked up once per person.
  const receiptTs = new Map<number, Map<string, number | null>>();
  const people = new Set<string>();
  for (let i = events.length - 1; i >= 0; i--) {
    for (const r of room.getReceiptsForEvent(events[i])) {
      if (r.type !== ReceiptType.Read) continue;
      people.add(r.userId);
      const ts = r.data.ts > 0 ? r.data.ts : null;
      let here = receiptTs.get(i);
      if (!here) receiptTs.set(i, (here = new Map()));
      here.set(r.userId, ts);
      if (!seenReceipt.has(r.userId)) seenReceipt.set(r.userId, { at: i, ts });
    }
    // Anyone who sent something: the SDK says where they've read up to.
    const sender = events[i].getSender();
    if (sender) people.add(sender);
  }
  people.delete(me);

  const placed = new Map<string, Reader[]>();
  for (const userId of people) {
    const membership = room.getMember(userId)?.membership;
    if (membership === KnownMembership.Leave || membership === KnownMembership.Ban) continue;
    const latest = room.getEventReadUpTo(userId);
    let at: number;
    let ts: number | null;
    if (latest) {
      const i = index.get(latest);
      if (i === undefined) continue;
      // The SDK counts every event someone sends as read by them, joining
      // included: that says nothing of the messages before it.
      if (events[i].isState() && events[i].getSender() === userId) continue;
      at = i;
      const receipt = receiptTs.get(i)?.get(userId);
      ts = receipt ?? (events[i].getSender() === userId ? events[i].getTs() : null);
    } else {
      const seen = seenReceipt.get(userId);
      if (!seen) continue;
      ({ at, ts } = seen);
    }
    while (at >= 0 && !shown(events[at])) at--;
    if (at < 0) continue;
    const id = events[at].getId()!;
    const list = placed.get(id) ?? [];
    list.push({ userId, ts });
    placed.set(id, list);
  }
  for (const list of placed.values()) list.sort((a, b) => (b.ts ?? 0) - (a.ts ?? 0) || a.userId.localeCompare(b.userId));
  return placed;
}

/** A number that changes whenever a receipt or the membership in the room changes, to recompute the placement. */
export function useReceiptsVersion(client: MatrixClient, room: Room): number {
  const [version, setVersion] = useState(0);
  useEffect(() => {
    const bump = () => setVersion((v) => v + 1);
    const onMember = (_e: unknown, member: { roomId: string }) => member.roomId === room.roomId && bump();
    room.on(RoomEvent.Receipt, bump);
    client.on(RoomMemberEvent.Membership, onMember);
    return () => {
      room.off(RoomEvent.Receipt, bump);
      client.off(RoomMemberEvent.Membership, onMember);
    };
  }, [client, room]);
  return version;
}
