// Calls in a room, made here, in Element or in other apps (MatrixRTC): that
// one is going on and who's in it, that one was started, and that someone is
// calling you. Being in one is callHost.ts.
import { useEffect, useMemo, useReducer } from "react";
import {
  EventTimeline,
  EventType,
  KnownMembership,
  PushRuleActionName,
  RoomStateEvent,
  RoomStickyEventsEvent,
  type MatrixClient,
  type MatrixEvent,
  type Room,
} from "matrix-js-sdk";
import { getCallNotificationExpiry, MatrixRTCSessionEvent, parseCallNotificationContent } from "matrix-js-sdk/lib/matrixrtc";

const whole = (v: unknown) => Number.isInteger(v) && (v as number) >= 0;

/** Someone telling the room, or people in it, that they've started a call (one taken back has no content left). */
export function isCallNotice(event: MatrixEvent): boolean {
  if (event.getType() !== EventType.RTCNotification || event.isRedacted()) return false;
  const { sender_ts, lifetime } = event.getContent();
  return whole(sender_ts) && whole(lifetime);
}

/**
 * The room, as the SDK's rules for being called read it. They want the call's
 * slot to be open, but apps that announce calls the older way never make
 * one: in a room without any, a call's slot counts as open.
 */
function withSlots(room: Room): Parameters<typeof parseCallNotificationContent>[1]["room"] {
  const state = room.getLiveTimeline().getState(EventTimeline.FORWARDS);
  if (!state || state.getStateEvents(EventType.RTCSlot).length) return room;
  const open = { getContent: () => ({ status: "open", application: { type: "m.call" } }) };
  const slots = {
    getStateEvents: (type: string, key?: string) =>
      type === EventType.RTCSlot && key !== undefined ? open : key === undefined ? state.getStateEvents(type) : state.getStateEvents(type, key),
    mayTriggerNotifOfType: (type: string, userId: string) => state.mayTriggerNotifOfType(type, userId),
  };
  return {
    getLiveTimeline: () => ({ getState: () => slots }) as unknown as EventTimeline,
    getUnfilteredTimelineSet: () => room.getUnfilteredTimelineSet(),
    _unstable_getStickyEvents: () => room._unstable_getStickyEvents(),
    _unstable_getKeyedStickyEvent: (...args) => room._unstable_getKeyedStickyEvent(...args),
  };
}

/**
 * Whether your push rules silence the notice: notifications off for the room
 * or for everything. Of the rules that go before all others, the first that
 * fits decides, as for a message that mentions you.
 */
function silenced(client: MatrixClient, event: MatrixEvent): boolean {
  const rule = client.pushRules?.global?.override?.find((r) => r.enabled && client.pushProcessor.ruleMatchesEvent(r, event));
  return !!rule && !rule.actions.includes(PushRuleActionName.Notify);
}

/**
 * Whether this is someone calling you now, that you want to be told about:
 * for you, still ringing, not taken back, and not answered or declined on
 * another device. Ask once the sync that brought it has been taken in.
 */
export async function isCallingYou(client: MatrixClient, event: MatrixEvent, room: Room): Promise<boolean> {
  const userId = client.getUserId();
  const mayBe = () => isCallNotice(event) && Date.now() < ringsUntil(event) && room.getMyMembership() === KnownMembership.Join && !silenced(client, event);
  if (!userId || !mayBe()) return false;
  try {
    await parseCallNotificationContent(event, { room: withSlots(room), userId });
  } catch {
    return false; // Which rule it broke doesn't matter here.
  }
  return mayBe();
}

/** The longest a call rings, whatever its notice says (as the spec has it). */
const MAX_RING_MS = 2 * 60_000;

/** When a call notice stops ringing, answered or not. Ask before it's taken back: nothing in it says so after. */
export function ringsUntil(event: MatrixEvent): number {
  const { sender_ts, lifetime } = event.getContent();
  // The SDK's own limit counts from now, so it never comes: Infinity leaves it out.
  return getCallNotificationExpiry({ sender_ts, lifetime: Math.min(lifetime, MAX_RING_MS) }, event.getTs(), Infinity);
}

/** The people in the room's call, in the order they joined; none if there's no call. */
function inCall(client: MatrixClient, room: Room): string[] {
  const members = client.matrixRTC?.getRoomSession(room).memberships ?? [];
  return [...new Set(members.filter((m) => !m.isExpired()).map((m) => m.userId))];
}

/** Whether someone may be in the call whose place in the room isn't loaded yet: the SDK leaves them out. */
function hasUnknown(room: Room): boolean {
  const state = room.getLiveTimeline().getState(EventTimeline.FORWARDS);
  const joined = [
    ...(state?.getStateEvents(EventType.GroupCallMemberPrefix) ?? []),
    ...[...room._unstable_getStickyEvents()].filter((e) => e.getType() === EventType.RTCMembershipStable),
  ];
  return joined.some((e) => "application" in e.getContent() && !room.getMember(e.getSender()!));
}

/** The people in the room's call, kept current. */
export function useCall(client: MatrixClient, room: Room): string[] {
  const [tick, changed] = useReducer((n: number) => n + 1, 0);
  useEffect(() => {
    const session = client.matrixRTC?.getRoomSession(room);
    if (!session) return;
    const meet = () => {
      if (room.membersLoaded() || !hasUnknown(room)) return;
      // If it fails, the next change in the call tries again.
      room.loadMembersIfNeeded().then(() => session.ensureRecalculateSessionMembers(), () => {});
    };
    const onState = (event: MatrixEvent) => {
      if (event.getType() === EventType.GroupCallMemberPrefix) meet();
    };
    session.on(MatrixRTCSessionEvent.MembershipsChanged, changed);
    room.on(RoomStateEvent.Events, onState);
    room.on(RoomStickyEventsEvent.Update, meet);
    meet();
    changed(); // It may have changed since it was drawn.
    return () => {
      session.off(MatrixRTCSessionEvent.MembershipsChanged, changed);
      room.off(RoomStateEvent.Events, onState);
      room.off(RoomStickyEventsEvent.Update, meet);
    };
  }, [client, room]);
  // eslint-disable-next-line react-hooks/exhaustive-deps
  return useMemo(() => inCall(client, room), [client, room, tick]);
}
