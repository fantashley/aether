import { useCallback, useEffect, useRef, useState } from "react";
import type { Room } from "matrix-js-sdk";
import { RoomAvatar } from "./Avatar";
import { ContextMenu } from "./ContextMenu";
import { LeaveDialog } from "./LeaveDialog";
import { hapticTap } from "./haptics";
import { useLongPress } from "./useLongPress";
import { useClient } from "../matrix/hooks";
import { canAddToSpace, leaveSpace, moveSpace, spaceLeavePlan } from "../matrix/spaces";
import { AddRooms } from "./AddRooms";
import { RoomSettingsPanel } from "./RoomSettingsPanel";
import { InviteForm } from "./MembersPanel";
import { createPortal } from "react-dom";

export interface SpaceItem {
  space: Room;
  name: string;
  unread: number;
  highlight: number;
}

interface Props {
  spaces: SpaceItem[];
  /** The chosen space, or null for Home. */
  current: string | null;
  homeUnread: number;
  homeHighlight: number;
  onChoose(id: string | null): void;
  onCreateSpace(): void;
}

function Badge({ unread, highlight }: { unread: number; highlight: number }) {
  if (!unread) return null;
  return <span className={`space-badge ${highlight ? "highlight" : ""}`}>{unread > 99 ? "99+" : unread}</span>;
}

/** Home, then one button per top-level space: choosing one narrows the room list to it. */
export function SpaceRail({ spaces, current, homeUnread, homeHighlight, onChoose, onCreateSpace }: Props) {
  const client = useClient();
  // The spaces as shown, for moving one among them.
  const rail = spaces.map((s) => s.space);
  return (
    <div className="space-rail" role="toolbar" aria-label="Spaces" aria-orientation="vertical">
      <button
        className={`space-btn home ${current === null ? "active" : ""}`}
        onClick={() => onChoose(null)}
        aria-pressed={current === null}
        aria-label="Home: all rooms"
        data-tip="Home"
      >
        <svg viewBox="0 0 24 24" width="20" height="20" aria-hidden><path d="M4.5 11L12 4.5l7.5 6.5M6.5 9.5V19h11V9.5" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round"/></svg>
        <Badge unread={homeUnread} highlight={homeHighlight} />
      </button>
      <span className="space-rail-rule" aria-hidden />
      {spaces.map((s, i) => (
        <SpaceButton
          key={s.space.roomId}
          item={s}
          active={current === s.space.roomId}
          onChoose={onChoose}
          move={{
            up: i > 0 ? () => moveSpace(client, rail, i, i - 1) : undefined,
            down: i < spaces.length - 1 ? () => moveSpace(client, rail, i, i + 1) : undefined,
          }}
        />
      ))}
      <button className="space-btn add" onClick={onCreateSpace} aria-label="Create a space" data-tip="Create a space">
        <svg viewBox="0 0 24 24" width="18" height="18" aria-hidden><path d="M12 5v14M5 12h14" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round"/></svg>
      </button>
    </div>
  );
}

/** A space on the rail: choose it, or right-click (press and hold) for its menu. */
function SpaceButton({
  item,
  active,
  onChoose,
  move,
}: {
  item: SpaceItem;
  active: boolean;
  onChoose(id: string | null): void;
  /** Moving it up or down the rail, where it can go. */
  move: { up?(): Promise<void>; down?(): Promise<void> };
}) {
  const client = useClient();
  const { space, name } = item;
  const button = useRef<HTMLButtonElement>(null);
  const [menu, setMenu] = useState<{ x: number; y: number; touch?: boolean } | null>(null);
  const closeMenu = useCallback(() => setMenu(null), []);
  const [adding, setAdding] = useState(false);
  const [inviting, setInviting] = useState(false);
  const [settings, setSettings] = useState(false);
  const closeSettings = useCallback(() => setSettings(false), []);
  const longPress = useLongPress(
    useCallback((at: { x: number; y: number }) => {
      hapticTap();
      setMenu({ ...at, touch: true });
    }, []),
  );
  // Leaving: the dialog, what it could also leave, and how it's going.
  // `rooms`: the rooms and subspaces the dialog offers to leave too, as shown.
  const [leaving, setLeaving] = useState<{ rooms: string[]; alsoRooms: boolean; busy: boolean; error: string | null } | null>(null);
  const offer = () => {
    const { rooms, subspaces } = spaceLeavePlan(client, space.roomId);
    return [...rooms, ...subspaces].map((r) => r.roomId);
  };
  const count = (n: number) => (n === 1 ? "1 of its rooms" : `${n} of its rooms`);

  async function leave() {
    if (!leaving) return;
    setLeaving({ ...leaving, busy: true, error: null });
    // Only what was shown and agreed to.
    const { left, failed, spaceLeft } = await leaveSpace(client, space.roomId, leaving.alsoRooms ? leaving.rooms : []);
    if (spaceLeft) {
      setLeaving(null);
      if (active) onChoose(null);
      if (failed.length) window.alert(`Left ${name}, but couldn't leave ${count(failed.length)}. You can leave ${failed.length === 1 ? "it" : "them"} from the room list.`);
      return;
    }
    // Still in the space: say what did happen, and offer only what's left of
    // what was agreed (never those just left, whether or not sync has caught up).
    const remaining = offer().filter((id) => leaving.rooms.includes(id) && !left.includes(id));
    const done = left.length ? ` You've left ${count(left.length)}.` : "";
    const notDone = failed.length ? ` Couldn't leave ${count(failed.length)}.` : "";
    setLeaving({ rooms: remaining, alsoRooms: leaving.alsoRooms && remaining.length > 0, busy: false, error: `Couldn't leave the space.${done}${notDone} Try again.` });
  }

  // What you may do in the space, for its menu.
  const me = client.getUserId();
  const managing = menu
    ? [
        ...(me && space.canInvite(me) ? [{ label: "Invite people…", onSelect: () => setInviting(true) }] : []),
        ...(canAddToSpace(client, space) ? [{ label: "Add existing rooms…", onSelect: () => setAdding(true) }] : []),
      ]
    : [];
  const moved = (work: () => Promise<void>) => () =>
    void work().catch(() => window.alert(`Couldn't move ${name}. Try again.`));
  const moving = [
    ...(move.up ? [{ label: "Move up", separator: managing.length > 0, onSelect: moved(move.up) }] : []),
    ...(move.down ? [{ label: "Move down", separator: managing.length > 0 && !move.up, onSelect: moved(move.down) }] : []),
  ];

  return (
    <>
      <button
        ref={button}
        className={`space-btn ${active ? "active" : ""}`}
        onClick={() => onChoose(space.roomId)}
        onContextMenu={(e) => {
          e.preventDefault();
          if (e.clientX === 0 && e.clientY === 0) {
            // From the keyboard (the menu key, Shift+F10): beside the button.
            const r = e.currentTarget.getBoundingClientRect();
            setMenu({ x: r.right + 4, y: r.top });
          } else setMenu({ x: e.clientX, y: e.clientY });
        }}
        {...longPress}
        aria-pressed={active}
        aria-haspopup="menu"
        aria-label={item.unread ? `${name}, ${item.unread} unread` : name}
        data-tip={name}
      >
        <RoomAvatar room={space} size={36} />
        <Badge unread={item.unread} highlight={item.highlight} />
      </button>
      {menu && (
        <ContextMenu
          x={menu.x}
          y={menu.y}
          touch={menu.touch}
          label={`${name} options`}
          onClose={closeMenu}
          returnFocus={button.current}
          items={[
            ...managing,
            ...moving,
            // A line between what you can do in the space and the space itself, where there's both.
            { label: "Space settings", separator: managing.length + moving.length > 0, onSelect: () => setSettings(true) },
            {
              label: "Leave space…",
              danger: true,
              onSelect: () => {
                setLeaving({ rooms: offer(), alsoRooms: false, busy: false, error: null });
              },
            },
          ]}
        />
      )}
      {adding && <AddRooms space={space} onClose={() => setAdding(false)} />}
      {settings && <RoomSettingsPanel room={space} space onClose={closeSettings} returnFocus={button.current} />}
      {inviting && <InviteToSpace space={space} onClose={() => setInviting(false)} />}
      {leaving && (
        <LeaveDialog
          name={name}
          text="You'll leave the space. Unless you leave them too, you stay in its rooms, and they show under Home."
          busy={leaving.busy}
          error={leaving.error}
          onCancel={() => setLeaving(null)}
          onLeave={() => void leave()}
        >
          {leaving.rooms.length > 0 && (
            <label className="dialog-check">
              <input
                type="checkbox"
                checked={leaving.alsoRooms}
                disabled={leaving.busy}
                onChange={(e) => setLeaving({ ...leaving, alsoRooms: e.target.checked })}
              />
              Also leave its {leaving.rooms.length === 1 ? "room" : `${leaving.rooms.length} rooms`} you're in (rooms another of your spaces holds stay)
            </label>
          )}
        </LeaveDialog>
      )}
    </>
  );
}

/** Invite someone to a space: they can then join its rooms that let space members in. */
function InviteToSpace({ space, onClose }: { space: Room; onClose(): void }) {
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => e.key === "Escape" && onClose();
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose]);
  return createPortal(
    <div className="dialog-backdrop" role="dialog" aria-modal="true" aria-label={`Invite to ${space.name}`} onClick={onClose}>
      <div className="dialog" onClick={(e) => e.stopPropagation()}>
        <h2>Invite to {space.name}</h2>
        <p className="muted">They'll be invited to the space. Rooms in it that let space members in, they can join from there.</p>
        <InviteForm room={space} autoFocus />
        <div className="dialog-actions">
          <button className="btn btn-sm" onClick={onClose}>
            Done
          </button>
        </div>
      </div>
    </div>,
    document.body,
  );
}

