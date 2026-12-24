import { KnownMembership, type Room } from "matrix-js-sdk";
import { useClient } from "../matrix/hooks";
import { useMxcUrl } from "../matrix/media";
import { useInviteAvatars } from "../matrix/mediaPreviews";
import { colorSlot } from "../matrix/events";
import { roomDisplayName, useRoomNames } from "../matrix/roomName";

interface Props {
  id: string;
  name: string;
  mxc?: string | null;
  size?: number;
  shape?: "circle" | "squircle";
  /** Color slot (1–6), when the room decides it (memberColorSlot); else from the id. */
  slot?: number;
}

export function Avatar({ id, name, mxc, size = 36, shape = "circle", slot }: Props) {
  const client = useClient();
  const px = Math.round(size * (window.devicePixelRatio || 1));
  const url = useMxcUrl(client, mxc, "image", { width: px, height: px, method: "crop" });
  const initial = name.replace(/^[@#!+]/, "").trim().charAt(0).toUpperCase() || "?";
  return (
    <span
      className={`avatar avatar-${shape}`}
      style={{ width: size, height: size, fontSize: size * 0.44, ["--avatar-c" as string]: `var(--avatar-${slot ?? colorSlot(id)})` }}
      aria-hidden
    >
      {url ? <img src={url} alt="" /> : initial}
    </span>
  );
}

export function RoomAvatar({ room, size = 36 }: { room: Room; size?: number }) {
  const client = useClient();
  useRoomNames();
  // An invite's picture, the room's or the inviter's, is one a stranger can put before you: only if you let them.
  const hidden = !useInviteAvatars(client) && room.getMyMembership() === KnownMembership.Invite;
  const mxc = hidden ? null : (room.getMxcAvatarUrl() ?? room.getAvatarFallbackMember()?.getMxcAvatarUrl());
  return <Avatar id={room.roomId} name={roomDisplayName(client, room)} mxc={mxc} size={size} shape="squircle" />;
}
