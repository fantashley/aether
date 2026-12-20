import type { Room } from "matrix-js-sdk";
import { useClient } from "../matrix/hooks";
import { useMxcUrl } from "../matrix/media";
import { colourSlot } from "../matrix/events";

interface Props {
  id: string;
  name: string;
  mxc?: string | null;
  size?: number;
  shape?: "circle" | "squircle";
}

export function Avatar({ id, name, mxc, size = 36, shape = "circle" }: Props) {
  const client = useClient();
  const px = Math.round(size * (window.devicePixelRatio || 1));
  const url = useMxcUrl(client, mxc, "image", { width: px, height: px, method: "crop" });
  const initial = name.replace(/^[@#!+]/, "").trim().charAt(0).toUpperCase() || "?";
  return (
    <span
      className={`avatar avatar-${shape}`}
      style={{ width: size, height: size, fontSize: size * 0.44, ["--avatar-c" as string]: `var(--avatar-${colourSlot(id)})` }}
      aria-hidden
    >
      {url ? <img src={url} alt="" /> : initial}
    </span>
  );
}

export function RoomAvatar({ room, size = 36 }: { room: Room; size?: number }) {
  const mxc = room.getMxcAvatarUrl() ?? room.getAvatarFallbackMember()?.getMxcAvatarUrl();
  return <Avatar id={room.roomId} name={room.name} mxc={mxc} size={size} shape="squircle" />;
}
