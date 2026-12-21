import { useEffect, useRef, useState } from "react";
import { Tooltips } from "./Tooltips";
import { SyncState } from "matrix-js-sdk";
import { useClient, useRoomList, useSyncState } from "../matrix/hooks";
import { Splash } from "../App";
import { Sidebar } from "./Sidebar";
import { RoomView } from "./RoomView";
import { AppearancePanel } from "./AppearancePanel";
import { SecurityBanner } from "./Security";
import { SidebarResizer, useSidebarWidth } from "./SidebarResizer";
import { watchNotifications } from "../matrix/notify";

const LAST_ROOM_KEY = "aether.lastRoom";

export function Shell({ onSignOut, accountUrl }: { onSignOut(): void; accountUrl?: string }) {
  const client = useClient();
  const sync = useSyncState(client);
  const rooms = useRoomList(client);
  const [roomId, setRoomId] = useState<string | null>(() => localStorage.getItem(LAST_ROOM_KEY));
  const [appearanceOpen, setAppearanceOpen] = useState(false);
  const [sidebarWidth, setSidebarWidth, sidebarMax] = useSidebarWidth();

  useEffect(() => {
    if (roomId) localStorage.setItem(LAST_ROOM_KEY, roomId);
  }, [roomId]);

  // Notifications skip the room on screen; clicking one opens its room.
  const viewing = useRef(roomId);
  viewing.current = roomId;
  useEffect(
    () => watchNotifications(client, { isViewing: (id) => viewing.current === id, onOpen: setRoomId }),
    [client],
  );

  if (sync === null || (sync !== SyncState.Prepared && sync !== SyncState.Syncing && sync !== SyncState.Catchup && sync !== SyncState.Reconnecting)) {
    // Sign-out stays reachable here: the sidebar's button isn't shown until the first sync.
    const signOut = (
      <button className="btn btn-sm" onClick={onSignOut}>
        Sign out
      </button>
    );
    if (sync === SyncState.Error) return <Splash text="Can't reach your homeserver. Retrying…">{signOut}</Splash>;
    return <Splash text="Syncing your rooms">{signOut}</Splash>;
  }

  const room = roomId ? client.getRoom(roomId) : null;

  return (
    <div className="frame">
      {/* Above both panes, so it shows on narrow screens whichever pane is open. */}
      <SecurityBanner client={client} />
      <Tooltips />
    <div
      className={`shell ${room ? "has-room" : ""} ${appearanceOpen ? "drawer-open" : ""}`}
      style={{ ["--sidebar-width" as string]: `${sidebarWidth}px` }}
    >
      <Sidebar
        rooms={rooms}
        selectedId={room?.roomId ?? null}
        onSelect={setRoomId}
        onOpenAppearance={() => setAppearanceOpen(true)}
        onSignOut={onSignOut}
        accountUrl={accountUrl}
      />
      <SidebarResizer width={sidebarWidth} max={sidebarMax} onResize={setSidebarWidth} />
      <main className="stage">
        {sync === SyncState.Reconnecting && <div className="banner">Connection lost. Reconnecting…</div>}
        {room ? (
          <RoomView key={room.roomId} room={room} onBack={() => setRoomId(null)} />
        ) : (
          <div className="empty-stage">
            <p>Pick a conversation from the list to start reading.</p>
          </div>
        )}
      </main>
      {appearanceOpen && <AppearancePanel onClose={() => setAppearanceOpen(false)} />}
    </div>
    </div>
  );
}
