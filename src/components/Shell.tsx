import { useCallback, useEffect, useRef, useState } from "react";
import type { MatrixClient } from "matrix-js-sdk";
import { Tooltips } from "./Tooltips";
import { KnownMembership, SyncState } from "matrix-js-sdk";
import { railSpaceFor, savedSpace, saveSpace } from "../matrix/spaces";
import { useClient, useRoomList, useSyncState } from "../matrix/hooks";
import { Splash } from "../App";
import { Sidebar } from "./Sidebar";
import { watchBadge } from "../matrix/badge";
import { RoomView } from "./RoomView";
import { ReportHost } from "./ReportDialog";
import { guardDrops } from "./FileDrop";
import { NavigateContext, type Target } from "./navigate";
import { AppearancePanel } from "./AppearancePanel";
import { NotificationsPanel } from "./NotificationsPanel";
import { ProfilePanel } from "./ProfilePanel";
import { SecurityBanner } from "./Security";
import { ConnectionNotice } from "./ConnectionNotice";
import { HeldNotice } from "./HeldNotice";
import { useSyncsHeld } from "../matrix/syncHold";
import { useLive, useOpened } from "../matrix/freshness";
import { SidebarResizer, useSidebarWidth } from "./SidebarResizer";
import { watchNotifications } from "../matrix/notify";
import { NARROW, useMedia, useSwipeBack } from "./useSwipeBack";
import { CallStrip, CallWindow, CallsProvider, useCallWindow } from "./CallWindow";
import { QuickSwitcher, useSwitcherShortcut } from "./QuickSwitcher";

const LAST_ROOM_KEY = "aether.lastRoom";

export function Shell({ onSignOut, oauth }: { onSignOut(): void; oauth?: { accountUrl?: string } }) {
  const client = useClient();
  const sync = useSyncState(client);
  const opened = useOpened(client);
  const live = useLive(client);
  const held = useSyncsHeld(client) !== null;
  const rooms = useRoomList(client);
  const { roomId, setRoomId, room, space, chooseSpace } = useSelection(client);
  // The drawer open over the app, if any.
  const [drawer, setDrawer] = useState<"appearance" | "notifications" | "profile" | null>(null);
  // The same function every render, so a drawer's effects don't rerun as the app updates around it.
  const closeDrawer = useCallback(() => setDrawer(null), []);
  const [switching, setSwitching] = useSwitcherShortcut();
  const [sidebarWidth, setSidebarWidth, sidebarMax] = useSidebarWidth();
  // On a narrow screen, swiping a room right brings back the room list.
  const narrow = useMedia(NARROW);
  const swipe = useSwipeBack(
    useCallback(() => setRoomId(null), [setRoomId]),
    narrow && !!room,
  );
  // A message to jump to in a room being opened (from a link, say); each
  // request is new, even for the same message.
  const [target, setTarget] = useState<{ roomId: string; eventId: string; n: number } | null>(null);
  const navigate = useCallback(
    (t: Target) => {
      setRoomId(t.roomId);
      setTarget(t.eventId ? { roomId: t.roomId, eventId: t.eventId, n: Date.now() } : null);
    },
    [setRoomId],
  );

  const call = useCallWindow(room?.roomId ?? null, useCallback((id: string) => navigate({ roomId: id }), [navigate]));

  useEffect(() => guardDrops(), []);

  // Notifications skip the room on screen; clicking one opens its room.
  const viewing = useRef(roomId);
  viewing.current = roomId;
  const go = useRef(navigate);
  go.current = navigate;
  useEffect(
    () => watchNotifications(client, { isViewing: (id) => viewing.current === id, onOpen: (t) => go.current(t) }),
    [client],
  );

  useEffect(() => watchBadge(client), [client]);

  // Once there are rooms to show (the saved ones, or a first sync), they stay,
  // however the connection goes: the notice below says if it's lost.
  if (!opened) {
    // Sign-out stays reachable here: the sidebar's button isn't shown until the first sync.
    const signOut = (
      <button className="btn btn-sm" onClick={onSignOut}>
        Sign out
      </button>
    );
    if (sync === SyncState.Error) return <Splash text="Can't reach your homeserver. Retrying…">{signOut}</Splash>;
    return <Splash patient text="Syncing your rooms">{signOut}</Splash>;
  }


  return (
    <ReportHost>
    <CallsProvider calls={call.calls}>
    <div className="frame">
      {/* Above both panes, so it shows on narrow screens whichever pane is open. */}
      <HeldNotice client={client} />
      <SecurityBanner client={client} />
      <CallStrip state={call} />
      <Tooltips />
    <div
      className={`shell ${room ? "has-room" : ""} ${drawer ? "drawer-open" : ""} ${swipe.offset !== null ? "swiping" : ""}`}
      style={{ ["--sidebar-width" as string]: `${sidebarWidth}px` }}
    >
      <Sidebar
        rooms={rooms}
        selectedId={room?.roomId ?? null}
        onSelect={setRoomId}
        space={space}
        onChooseSpace={chooseSpace}
        onOpenAppearance={() => setDrawer("appearance")}
        onOpenNotifications={() => setDrawer("notifications")}
        onOpenProfile={() => setDrawer("profile")}
        onSignOut={onSignOut}
        accountUrl={oauth?.accountUrl}
      />
      <SidebarResizer width={sidebarWidth} max={sidebarMax} onResize={setSidebarWidth} />
      <main className="stage" {...swipe.handlers} style={swipe.style} inert={call.shown}>
        {!held && <ConnectionNotice sync={sync} live={live} />}
        {room ? (
          <NavigateContext.Provider value={navigate}>
            <RoomView
              key={room.roomId}
              room={room}
              onBack={() => setRoomId(null)}
              target={target?.roomId === room.roomId ? target : null}
              onTargetTaken={() => setTarget(null)}
            />
          </NavigateContext.Provider>
        ) : (
          <div className="empty-stage">
            <p>Pick a conversation from the list to start reading.</p>
          </div>
        )}
      </main>
      <CallWindow state={call} />
      {drawer === "appearance" && <AppearancePanel onClose={closeDrawer} />}
      {drawer === "notifications" && <NotificationsPanel onClose={closeDrawer} />}
      {drawer === "profile" && <ProfilePanel onClose={closeDrawer} oauth={oauth} />}
      {switching && <QuickSwitcher onOpen={(id) => navigate({ roomId: id })} onClose={() => setSwitching(false)} />}
    </div>
    </div>
    </CallsProvider>
    </ReportHost>
  );
}

/**
 * The conversation on screen and the space chosen in the rail, both
 * remembered. A space is never shown as a conversation: once it's joined
 * (from its invitation, or a saved last room), the rail switches to it
 * and no conversation is open.
 */
export function useSelection(client: MatrixClient) {
  const [roomId, setRoomId] = useState<string | null>(() => localStorage.getItem(LAST_ROOM_KEY));
  useEffect(() => {
    if (roomId) localStorage.setItem(LAST_ROOM_KEY, roomId);
    else localStorage.removeItem(LAST_ROOM_KEY);
  }, [roomId]);

  const [space, setSpace] = useState(savedSpace);
  const chooseSpace = useCallback((id: string | null) => {
    setSpace(id);
    saveSpace(id);
  }, []);

  const selected = roomId ? client.getRoom(roomId) : null;
  const joinedSpace = !!selected?.isSpaceRoom() && selected.getMyMembership() === KnownMembership.Join;
  useEffect(() => {
    if (!joinedSpace || !roomId) return;
    // A nested space shows under the rail's space that holds it, or Home.
    chooseSpace(railSpaceFor(client, roomId));
    setRoomId(null);
  }, [client, joinedSpace, roomId, chooseSpace]);

  return { roomId, setRoomId, room: joinedSpace ? null : selected, space, chooseSpace };
}
