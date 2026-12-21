import { createContext, useContext } from "react";
import { KnownMembership, type MatrixClient, type Room } from "matrix-js-sdk";

/** Somewhere to go in the app: a room, and a message in it to jump to. */
export interface Target {
  roomId: string;
  eventId?: string;
}

/** Opens a room (jumping to a message in it, if given). The shell provides it. */
export const NavigateContext = createContext<(t: Target) => void>(() => {});
export const useNavigate = () => useContext(NavigateContext);

/** A room we've joined, by its ID or one of its aliases; null if there's none. */
export function joinedRoomFor(client: MatrixClient, idOrAlias: string): Room | null {
  const joined = (r: Room | null | undefined) => (r && r.getMyMembership() === KnownMembership.Join ? r : null);
  if (idOrAlias.startsWith("!")) return joined(client.getRoom(idOrAlias));
  return joined(client.getRooms().find((r) => r.getCanonicalAlias() === idOrAlias || r.getAltAliases().includes(idOrAlias)));
}
