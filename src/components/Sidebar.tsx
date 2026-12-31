import { ExploreSpace } from "./ExploreSpace";
import { ExploreDirectory } from "./ExploreDirectory";
import { createContext, useCallback, useContext, useMemo, useRef, useState, useSyncExternalStore, type LiHTMLAttributes } from "react";
import { KnownMembership, type Room } from "matrix-js-sdk";
import { useClient, type RoomGroup, type RoomSummary } from "../matrix/hooks";
import { previewText } from "../matrix/events";
import { latestMessage } from "../matrix/roomActivity";
import { Avatar, RoomAvatar } from "./Avatar";
import { ErrorBoundary } from "./ErrorBoundary";
import { NewChat, type Mode as NewChatMode } from "./NewChat";
import { roomDisplayName, useRoomNames } from "../matrix/roomName";
import { useOwnProfile } from "../matrix/profile";
import { ContextMenu, type MenuItem } from "./ContextMenu";
import { LeaveDialog } from "./LeaveDialog";
import { useLongPress } from "./useLongPress";
import { hapticTap } from "./haptics";
import { isIOSApp } from "../native";
import { SectionDivider, stepsPast, useSectionOrder, useSectionPrefs, type SectionPref } from "./RoomSections";
import { canAddToSpace, isDirectChild, removeFromSpace, roomsInSpace, topLevelSpaces } from "../matrix/spaces";
import { SpaceRail, type SpaceItem } from "./SpaceRail";
import { FAVORITE, LOW_PRIORITY, byFavoriteOrder, favoriteOrder, favoriteOrderVersion, hasTag, isMarkedUnread, markRead, moveFavorite, roomLink, roomNotify, setMarkedUnread, setRoomNotify, setSection, subscribeFavoriteOrder } from "../matrix/roomActions";

/** The space chosen in the rail, for the room rows' menus. */
export const CurrentSpace = createContext<Room | null>(null);

const GROUP_TITLES: Record<RoomGroup, string> = {
  invites: "Invites",
  favorites: "Favorites",
  people: "People",
  rooms: "Rooms",
  low: "Low priority",
};
const byName = new Intl.Collator(undefined, { sensitivity: "base", numeric: true });

interface Props {
  rooms: RoomSummary[];
  selectedId: string | null;
  onSelect(id: string): void;
  onOpenAppearance(): void;
  onOpenProfile(): void;
  onOpenNotifications(): void;
  onSignOut(): void;
  /** The sign-in server's account page, for OAuth sessions. */
  accountUrl?: string;
  /** The space chosen in the rail, or null for Home. */
  space: string | null;
  onChooseSpace(id: string | null): void;
}

export function Sidebar({ rooms, selectedId, onSelect, onOpenAppearance, onOpenProfile, onOpenNotifications, onSignOut, accountUrl, space: chosen, onChooseSpace }: Props) {
  const client = useClient();
  const [filter, setFilter] = useState("");
  const [exploring, setExploring] = useState(false);
  // The New conversation dialog, and which tab it opens on.
  const [starting, setStarting] = useState<NewChatMode | null>(null);
  const me = useOwnProfile(client);

  const namesVersion = useRoomNames();

  // Spaces: the rail, and the rooms of the chosen one. `rooms` changes
  // whenever the room list or a space's children may have.
  const spaces = useMemo<SpaceItem[]>(() => {
    return topLevelSpaces(client).map((space) => {
      const ids = roomsInSpace(client, space.roomId);
      const inIt = rooms.filter((r) => r.group !== "invites" && ids.has(r.room.roomId));
      return {
        space,
        name: space.name,
        unread: inIt.reduce((n, r) => n + r.unread, 0),
        highlight: inIt.reduce((n, r) => n + r.highlight, 0),
      };
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [client, rooms]);
  // A space you've left (or that isn't loaded) falls back to Home.
  const current = spaces.find((s) => s.space.roomId === chosen) ?? null;
  const inSpace = useMemo(
    () => (current ? roomsInSpace(client, current.space.roomId) : null),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [client, current?.space.roomId, rooms],
  );

  const [sectionPrefs, setSectionPref] = useSectionPrefs();
  const [sectionOrder, moveSection] = useSectionOrder();
  // Orders of favorites being saved count at once.
  const ordersVersion = useSyncExternalStore(subscribeFavoriteOrder, favoriteOrderVersion);
  // Every favorite in your order, wherever you are: moves are planned against all of them.
  const allFavorites = useMemo(
    () => byFavoriteOrder(rooms.filter((r) => r.group === "favorites").map((r) => r.room), favoriteOrder),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [rooms, ordersVersion],
  );
  const groups = useMemo(() => {
    const q = filter.trim().toLowerCase();
    // Invitations always show, whichever space is chosen.
    const here = inSpace ? rooms.filter((r) => r.group === "invites" || inSpace.has(r.room.roomId)) : rooms;
    const visible = q ? here.filter((r) => roomDisplayName(client, r.room).toLowerCase().includes(q) || r.room.name.toLowerCase().includes(q)) : here;
    return sectionOrder
      .map((g) => {
        const items = visible.filter((r) => r.group === g);
        // By activity (as they come), or A to Z by the name shown.
        const sort = sectionPrefs[g]?.sort;
        if (sort === "name") {
          const name = new Map(items.map((r) => [r, roomDisplayName(client, r.room)]));
          items.sort((a, b) => byName.compare(name.get(a)!, name.get(b)!));
        } else if (sort === "manual" && g === "favorites") {
          return { group: g, items: byFavoriteOrder(items, (r) => favoriteOrder(r.room)) };
        }
        return { group: g, items };
      })
      .filter((g) => g.items.length);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [rooms, filter, client, namesVersion, inSpace, sectionOrder, sectionPrefs, ordersVersion]);
  // Moving among the sections shown: up past the one above, down past the one below.
  const shown: RoomGroup[] = groups.map((g) => g.group).filter((g) => g !== "invites");
  const moveShown = (group: RoomGroup, by: -1 | 1) => {
    let steps = stepsPast(sectionOrder, shown, group, by);
    while (steps-- > 0) moveSection(group, by);
  };

  const homeUnread = rooms.reduce((n, r) => n + (r.group === "invites" ? 0 : r.unread), 0);
  const homeHighlight = rooms.reduce((n, r) => n + (r.group === "invites" ? 0 : r.highlight), 0);

  return (
    <nav className="sidebar" aria-label="Conversations">
      {/* The rail and the room list side by side, the account bar under both. */}
      <div className="sidebar-body">
      {spaces.length > 0 && (
        <SpaceRail spaces={spaces} current={current?.space.roomId ?? null} homeUnread={homeUnread} homeHighlight={homeHighlight} onChoose={onChooseSpace} onCreateSpace={() => setStarting("space")} />
      )}
      <div className="sidebar-main">
      <header className="sidebar-head">
        <div className="sidebar-title">
          {current ? <span className="wordmark space-title" title={current.name}>{current.name}</span> : <span className="wordmark">Aether</span>}
          {/* In a space, its rooms; at Home, your server's public rooms. */}
          <button
            className="icon-btn"
            onClick={() => setExploring(true)}
            title={current ? "Explore rooms" : "Explore public rooms"}
            aria-label={current ? "Explore rooms" : "Explore public rooms"}
          >
            {/* A compass. */}
            <svg viewBox="0 0 24 24" width="18" height="18" aria-hidden><circle cx="12" cy="12" r="8.5" fill="none" stroke="currentColor" strokeWidth="1.8"/><path d="M15.5 8.5l-2 5-5 2 2-5z" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinejoin="round"/></svg>
          </button>
          <button className="icon-btn" onClick={() => setStarting("dm")} title="New conversation" aria-label="New conversation">
            <svg viewBox="0 0 24 24" width="18" height="18" aria-hidden><path d="M12 5v14M5 12h14" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round"/></svg>
          </button>
        </div>
        <input
          className="search"
          type="search"
          placeholder="Filter conversations"
          value={filter}
          onChange={(e) => setFilter(e.target.value)}
          aria-label="Filter conversations"
        />
      </header>

      <CurrentSpace.Provider value={current?.space ?? null}>
      <div className="room-list">
        {groups.map(({ group, items }) => (
          <RoomSection
            key={group}
            group={group}
            items={items}
            pref={sectionPrefs[group] ?? {}}
            // While filtering, every match shows: no section is collapsed or held short.
            filtering={!!filter.trim()}
            onChange={(change) => setSectionPref(group, change)}
            allFavorites={group === "favorites" ? allFavorites : undefined}
            onMove={group === "invites" ? undefined : (by) => moveShown(group, by)}
            canMoveUp={group !== "invites" && shown.indexOf(group) > 0}
            canMoveDown={group !== "invites" && shown.indexOf(group) < shown.length - 1}
            selectedId={selectedId}
            onSelect={onSelect}
          />
        ))}
        {!groups.length && (
          <p className="room-list-empty">
            {filter ? "No conversations match that filter." : current ? "You haven't joined any of this space's rooms yet." : "You're not in any rooms yet."}
          </p>
        )}
        {!groups.length && !filter && (
          <button className="btn btn-sm room-list-explore" onClick={() => setExploring(true)}>
            {current ? "Explore rooms" : "Explore public rooms"}
          </button>
        )}
      </div>
      </CurrentSpace.Provider>

      {exploring && current && (
        <ExploreSpace
          // Another space chosen meanwhile gets a directory of its own.
          key={current.space.roomId}
          space={current.space}
          onClose={() => setExploring(false)}
          onOpen={(id) => {
            setExploring(false);
            onSelect(id);
          }}
        />
      )}
      {exploring && !current && (
        <ExploreDirectory
          onClose={() => setExploring(false)}
          onOpen={(id) => {
            setExploring(false);
            onSelect(id);
          }}
        />
      )}
      {starting && (
        <NewChat
          initialMode={starting}
          space={current?.space ?? null}
          onClose={() => setStarting(null)}
          onDone={(id) => {
            setStarting(null);
            onSelect(id);
          }}
          onSpace={(id) => {
            setStarting(null);
            onChooseSpace(id);
          }}
        />
      )}

      </div>
      </div>
      <footer className="sidebar-foot">
        <button type="button" className="me-button" onClick={onOpenProfile} title="Edit your profile" aria-label="Edit your profile">
          <Avatar id={client.getUserId()!} name={me.displayName ?? client.getUserId()!} mxc={me.avatarUrl ?? undefined} size={32} />
          <span className="me">
            <strong>{me.displayName ?? client.getUserId()}</strong>
            <span>{client.getUserId()}</span>
          </span>
        </button>
        <div className="me-actions">
          {accountUrl && (
            <a className="icon-btn" href={accountUrl} target="_blank" rel="noreferrer noopener" title="Manage account" aria-label="Manage account">
              <svg viewBox="0 0 24 24" width="18" height="18" aria-hidden><circle cx="12" cy="9" r="3.6" fill="none" stroke="currentColor" strokeWidth="1.8"/><path d="M5 19.5a7 7 0 0 1 14 0" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round"/></svg>
            </a>
          )}
          <button className="icon-btn" onClick={onOpenNotifications} title="Notifications" aria-label="Notifications">
            <svg viewBox="0 0 24 24" width="18" height="18" aria-hidden><path d="M6 16.5V11a6 6 0 0 1 12 0v5.5l1.5 2h-15zM10 20.5a2.2 2.2 0 0 0 4 0" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round"/></svg>
          </button>
          <button className="icon-btn" onClick={onOpenAppearance} title="Appearance" aria-label="Appearance">
            {/* A painter's palette: its thumb hole, and four dabs of paint. */}
            <svg viewBox="0 0 24 24" width="18" height="18" aria-hidden>
              <path d="M12 3.5c-4.9 0-8.5 3.6-8.5 8.2 0 4.5 3.7 8.8 8 8.8 1.4 0 2.2-.8 2.2-1.9 0-1.4-1.3-1.9-1.3-3.1 0-1.1.9-1.9 2-1.9h2.3c2.4 0 3.8-1.5 3.8-3.6 0-3.6-3.8-6.5-8.5-6.5z" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinejoin="round"/>
              <circle cx="7.6" cy="11.2" r="1.3" fill="currentColor"/><circle cx="9.8" cy="7.6" r="1.3" fill="currentColor"/><circle cx="14.2" cy="7.4" r="1.3" fill="currentColor"/><circle cx="17.2" cy="10.2" r="1.3" fill="currentColor"/>
            </svg>
          </button>
          <button className="icon-btn" onClick={onSignOut} title="Sign out" aria-label="Sign out">
            <svg viewBox="0 0 24 24" width="18" height="18" aria-hidden><path d="M14 4h4a2 2 0 0 1 2 2v12a2 2 0 0 1-2 2h-4M10 16l-4-4 4-4M6 12h10" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round"/></svg>
          </button>
        </div>
      </footer>
    </nav>
  );
}

/**
 * One section of the room list: its heading collapses it, and the handle
 * under it holds it to a height (it then scrolls).
 */
export function RoomSection({
  group,
  items,
  pref,
  filtering,
  onChange,
  allFavorites,
  onMove,
  canMoveUp = false,
  canMoveDown = false,
  selectedId,
  onSelect,
}: {
  group: RoomGroup;
  items: RoomSummary[];
  pref: SectionPref;
  filtering: boolean;
  onChange(change: SectionPref): void;
  /** Every favorite in your order, also those not shown here (Favorites only). */
  allFavorites?: Room[];
  /** Move the section up (-1) or down (1) among those shown; none for Invites. */
  onMove?(by: -1 | 1): void;
  canMoveUp?: boolean;
  canMoveDown?: boolean;
  selectedId: string | null;
  onSelect(id: string): void;
}) {
  const list = useRef<HTMLUListElement>(null);
  const collapsed = !!pref.collapsed && !filtering;
  const height = filtering ? undefined : pref.height;
  const title = GROUP_TITLES[group];
  const unread = items.reduce((n, r) => n + r.unread, 0);
  const listId = `room-group-${group}`;
  const client = useClient();
  // Favorites can be put in your own order (saved in their tags, so it syncs).
  const arrangeable = group === "favorites" && !filtering;
  const moveRoom = (id: string, to: number) => {
    if (pref.sort !== "manual") onChange({ sort: "manual" });
    const shownRooms = items.map((s) => s.room);
    return moveFavorite(client, allFavorites ?? shownRooms, shownRooms, id, to);
  };
  // Dragging: the room being dragged, and where it would land (before the item at this index).
  const [dragging, setDragging] = useState<string | null>(null);
  const [dropAt, setDropAt] = useState<number | null>(null);
  function dragProps(id: string, i: number): LiHTMLAttributes<HTMLLIElement> {
    return {
      draggable: true,
      onDragStart: (e) => {
        e.dataTransfer.effectAllowed = "move";
        e.dataTransfer.setData("text/plain", id);
        setDragging(id);
      },
      onDragEnd: () => {
        setDragging(null);
        setDropAt(null);
      },
      onDragOver: (e) => {
        if (!dragging) return;
        e.preventDefault();
        e.dataTransfer.dropEffect = "move";
        const r = e.currentTarget.getBoundingClientRect();
        setDropAt(e.clientY < r.top + r.height / 2 ? i : i + 1);
      },
      onDrop: (e) => {
        if (!dragging || dropAt === null) return;
        e.preventDefault();
        const from = items.findIndex((s) => s.room.roomId === dragging);
        const moved = dragging;
        // Its place among the others, once it's taken out.
        const to = dropAt > from ? dropAt - 1 : dropAt;
        setDragging(null);
        setDropAt(null);
        if (from < 0 || to === from) return;
        moveRoom(moved, to).catch(() => setRoomNote(moved, { text: "Couldn't move it. Try again.", error: true }));
      },
    };
  }
  // Its options: sorting, and moving the section.
  const [menu, setMenu] = useState<{ x: number; y: number } | null>(null);
  const moreButton = useRef<HTMLButtonElement>(null);
  const closeMenu = useCallback(() => setMenu(null), []);
  const menuItems: MenuItem[] = [
    { label: "Sort by activity", checked: !pref.sort, onSelect: () => onChange({ sort: undefined }) },
    { label: "Sort A to Z", checked: pref.sort === "name", onSelect: () => onChange({ sort: "name" }) },
    ...(group === "favorites" ? [{ label: "Sort in your order", checked: pref.sort === "manual", onSelect: () => onChange({ sort: "manual" }) }] : []),
    ...(canMoveUp ? [{ label: "Move section up", separator: true, onSelect: () => onMove?.(-1) }] : []),
    ...(canMoveDown ? [{ label: "Move section down", separator: !canMoveUp, onSelect: () => onMove?.(1) }] : []),
  ];
  return (
    <section className={`room-group ${collapsed ? "collapsed" : ""}`}>
      <h2
        className="room-group-title"
        onContextMenu={(e) => {
          e.preventDefault();
          setMenu({ x: e.clientX, y: e.clientY });
        }}
      >
        <button
          type="button"
          className="room-group-toggle"
          aria-expanded={!collapsed}
          aria-controls={listId}
          // While filtering, every match shows: collapsing waits until then.
          disabled={filtering}
          onClick={() => onChange({ collapsed: !pref.collapsed })}
        >
          <svg className="room-group-chevron" viewBox="0 0 24 24" width="12" height="12" aria-hidden><path d="M8 10l4 4 4-4" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round"/></svg>
          <span>{title}</span>
          {collapsed && unread > 0 && <span className="room-group-unread">{unread}</span>}
        </button>
        <button
          ref={moreButton}
          type="button"
          className="icon-btn room-group-more"
          aria-label={`${title} options`}
          aria-haspopup="menu"
          aria-expanded={!!menu}
          onClick={() => {
            const r = moreButton.current!.getBoundingClientRect();
            setMenu({ x: r.left, y: r.bottom + 4 });
          }}
        >
          <svg viewBox="0 0 24 24" width="14" height="14" aria-hidden><circle cx="6" cy="12" r="1.6" fill="currentColor"/><circle cx="12" cy="12" r="1.6" fill="currentColor"/><circle cx="18" cy="12" r="1.6" fill="currentColor"/></svg>
        </button>
      </h2>
      {menu && <ContextMenu x={menu.x} y={menu.y} label={`${title} options`} items={menuItems} onClose={closeMenu} returnFocus={moreButton.current} />}
      {!collapsed && (
        <>
          <ul id={listId} ref={list} className={height !== undefined ? "held" : undefined} style={height !== undefined ? { height } : undefined}>
            {items.map((s, i) => (
              <ErrorBoundary key={s.room.roomId} fallback={<li className="room-row">{s.room.roomId}</li>}>
                <RoomRow
                  summary={s}
                  selected={s.room.roomId === selectedId}
                  onSelect={onSelect}
                  move={
                    arrangeable
                      ? {
                          up: i > 0 ? () => moveRoom(s.room.roomId, i - 1) : undefined,
                          down: i < items.length - 1 ? () => moveRoom(s.room.roomId, i + 1) : undefined,
                        }
                      : undefined
                  }
                  drag={arrangeable ? dragProps(s.room.roomId, i) : undefined}
                  dropMark={dragging && dropAt === i ? "before" : dragging && dropAt === i + 1 && i === items.length - 1 ? "after" : undefined}
                  dragged={dragging === s.room.roomId}
                />
              </ErrorBoundary>
            ))}
          </ul>
          {!filtering && <SectionDivider label={title} list={list} height={height} onResize={(h) => onChange({ height: h })} />}
        </>
      )}
    </section>
  );
}

// A row's message (a failure, "Link copied") lives outside the row, by room:
// a section change moves the room to another list, remounting its row,
// and the message must still show there.
type Note = { text: string; error?: boolean };
const notes = new Map<string, Note>();
const noteListeners = new Set<() => void>();
const noteTimers = new Map<string, ReturnType<typeof setTimeout>>();
function setRoomNote(roomId: string, note: Note | null) {
  clearTimeout(noteTimers.get(roomId));
  noteTimers.delete(roomId);
  if (note) notes.set(roomId, note);
  else notes.delete(roomId);
  if (note && !note.error) noteTimers.set(roomId, setTimeout(() => setRoomNote(roomId, null), 2500));
  for (const l of noteListeners) l();
}
function useRoomNote(roomId: string): Note | null {
  return useSyncExternalStore(
    (l) => {
      noteListeners.add(l);
      return () => noteListeners.delete(l);
    },
    () => notes.get(roomId) ?? null,
  );
}

function RoomRow({
  summary,
  selected,
  onSelect,
  move,
  drag,
  dropMark,
  dragged,
}: {
  summary: RoomSummary;
  selected: boolean;
  onSelect(id: string): void;
  /** Moving it within your own order of favorites. */
  move?: { up?(): Promise<void>; down?(): Promise<void> };
  drag?: LiHTMLAttributes<HTMLLIElement>;
  /** Where a dragged room would land: a line above or below this one. */
  dropMark?: "before" | "after";
  dragged?: boolean;
}) {
  const client = useClient();
  const { room, unread, highlight, marked } = summary;
  useRoomNames();
  const name = roomDisplayName(client, room);
  const invite = room.getMyMembership() === KnownMembership.Invite;
  const { last, inThread } = latestMessage(room);
  const row = useRef<HTMLButtonElement>(null);
  const [menu, setMenu] = useState<{ x: number; y: number; touch?: boolean } | null>(null);
  const [leaving, setLeaving] = useState(false);
  // On a touch screen, press and hold opens the same menu as a right-click.
  const longPress = useLongPress(
    useCallback((at: { x: number; y: number }) => {
      hapticTap();
      setMenu({ ...at, touch: true });
    }, []),
  );
  const space = useContext(CurrentSpace);
  const note = useRoomNote(room.roomId);
  const setNote = (n: Note | null) => setRoomNote(room.roomId, n);
  const closeMenu = useCallback(() => setMenu(null), []);

  async function run(work: () => Promise<unknown>, failure: string, done?: string) {
    setNote(null);
    try {
      await work();
      if (done) setNote({ text: done });
    } catch {
      setNote({ text: failure, error: true });
    }
  }

  function items(): MenuItem[] {
    if (invite) {
      return [
        { label: "Join", onSelect: () => void run(() => client.joinRoom(room.roomId), "Couldn't join. Try again.") },
        { label: "Decline", danger: true, onSelect: () => void run(() => client.leave(room.roomId), "Couldn't decline. Try again.") },
      ];
    }
    const fav = hasTag(room, FAVORITE);
    const low = hasTag(room, LOW_PRIORITY);
    const notify = roomNotify(client, room);
    const notifyFor = (to: "all" | "mentions") => void run(() => setRoomNotify(client, room, to), "Couldn't change notifications. Try again.");
    const list: MenuItem[] = [
      { label: fav ? "Remove from favorites" : "Favorite", onSelect: () => void run(() => setSection(client, room, FAVORITE, !fav), "Couldn't change favorites. Try again.") },
      { label: low ? "Remove from low priority" : "Low priority", onSelect: () => void run(() => setSection(client, room, LOW_PRIORITY, !low), "Couldn't change low priority. Try again.") },
    ];
    if (move?.up) list.push({ label: "Move up", separator: true, onSelect: () => void run(move.up!, "Couldn't move it. Try again.") });
    if (move?.down) list.push({ label: "Move down", separator: !move.up, onSelect: () => void run(move.down!, "Couldn't move it. Try again.") });
    if (!unread && !marked) list.push({ label: "Mark as unread", onSelect: () => void run(() => setMarkedUnread(client, room, true), "Couldn't mark it unread. Try again.") });
    else list.push({ label: "Mark as read", onSelect: () => void run(() => markRead(client, room), "Couldn't mark it read. Try again.") });
    list.push(
      { label: "Notify for all messages", checked: notify === "all", separator: true, onSelect: () => notifyFor("all") },
      {
        label: "Notify for mentions only",
        checked: notify === "mentions",
        // The homeserver can't see mentions in encrypted messages, so it pushes none.
        hint: isIOSApp && room.hasEncryptionStateEvent() ? "Mentions reach you only while Aether is open" : undefined,
        onSelect: () => notifyFor("mentions"),
      },
      // Muted in another app: say so, as neither of the above is so.
      ...(notify === "nothing" ? [{ label: "Notify for nothing", checked: true, onSelect: () => {} }] : []),
      {
        label: "Copy link",
        separator: true,
        onSelect: () => void run(() => navigator.clipboard.writeText(roomLink(room)), "Couldn't copy the link.", "Link copied."),
      },
    );
    // Only a room the chosen space itself holds: one in a subspace is that subspace's.
    const removable = !!space && isDirectChild(space, room.roomId) && canAddToSpace(client, space);
    if (space && removable) {
      list.push({
        // Named as a space, so it's never taken for Remove from favorites.
        label: `Remove from space “${space.name}”`,
        separator: true,
        onSelect: () => void run(() => removeFromSpace(client, space.roomId, room.roomId), `Couldn't remove it from ${space.name}. Try again.`),
      });
    }
    list.push({ label: "Leave…", danger: true, separator: !removable, onSelect: () => setLeaving(true) });
    return list;
  }

  return (
    <li {...drag} className={[dropMark && `drop-${dropMark}`, dragged && "dragging"].filter(Boolean).join(" ") || undefined}>
      <button
        {...longPress}
        ref={row}
        className={`room-row ${selected ? "selected" : ""} ${unread || marked ? "unread" : ""}`}
        onClick={() => {
          // Opening it does this too, but it's open already.
          if (selected && isMarkedUnread(room)) setMarkedUnread(client, room, false).catch(() => {});
          onSelect(room.roomId);
        }}
        onKeyDown={(e) => {
          // Alt+Up / Alt+Down: move a favorite within your order.
          const go = e.altKey && !e.ctrlKey && !e.metaKey && (e.key === "ArrowUp" ? move?.up : e.key === "ArrowDown" ? move?.down : undefined);
          if (!go) return;
          e.preventDefault();
          void run(go, "Couldn't move it. Try again.");
        }}
        onContextMenu={(e) => {
          e.preventDefault();
          // From the keyboard (the menu key, Shift+F10) there's no pointer: open at the row.
          if (e.clientX === 0 && e.clientY === 0) {
            const r = e.currentTarget.getBoundingClientRect();
            setMenu({ x: r.left + 24, y: r.bottom - 4 });
          } else setMenu({ x: e.clientX, y: e.clientY });
        }}
        aria-current={selected ? "page" : undefined}
        aria-haspopup="menu"
      >
        <RoomAvatar room={room} size={38} />
        <span className="room-row-text">
          <span className="room-row-name">{name}</span>
          <span className="room-row-preview">{invite ? "Invited you" : last ? `${inThread ? "In a thread: " : ""}${previewText(last)}` : ""}</span>
        </span>
        {unread > 0 && <span className={`badge ${highlight ? "badge-hl" : ""}`}>{unread > 99 ? "99+" : unread}</span>}
        {!unread && marked && (
          <span className="badge-dot">
            <span className="visually-hidden">Marked as unread</span>
          </span>
        )}
      </button>
      {menu && <ContextMenu x={menu.x} y={menu.y} label={`${name} options`} items={items()} onClose={closeMenu} returnFocus={row.current} touch={menu.touch} />}
      {note && (
        <p className={`room-row-note ${note.error ? "error" : ""}`} role={note.error ? "alert" : "status"}>
          {note.text}
        </p>
      )}
      {leaving && (
        <LeaveDialog
          name={name}
          onCancel={() => setLeaving(false)}
          onLeave={() => {
            setLeaving(false);
            void run(() => client.leave(room.roomId), "Couldn't leave. Try again.");
          }}
        />
      )}
      {invite && selected && (
        <div className="invite-actions">
          <button className="btn btn-primary btn-sm" onClick={() => client.joinRoom(room.roomId)}>Join</button>
          <button className="btn btn-sm" onClick={() => client.leave(room.roomId)}>Decline</button>
        </div>
      )}
    </li>
  );
}

