import { EventEmitter } from "events";
import { expect, it, vi } from "vitest";
import { ClientEvent, MatrixEventEvent, type MatrixClient } from "matrix-js-sdk";

const badgeIcon = vi.hoisted(() => vi.fn());
vi.mock("../native", () => ({ badgeIcon }));
import { watchBadge } from "./badge";

it("counts unread messages in joined rooms, without waiting for a frame, until it's stopped", async () => {
  // As while the window is hidden.
  vi.stubGlobal("requestAnimationFrame", () => 0);
  const room = (unread: number, membership = "join", space = false) => ({ isSpaceRoom: () => space, getMyMembership: () => membership, getUnreadNotificationCount: () => unread });
  let rooms = [room(2), room(3), room(5, "invite"), room(7, "leave"), room(11, "join", true)];
  const client = Object.assign(new EventEmitter(), { getVisibleRooms: () => rooms }) as unknown as MatrixClient;
  const stop = watchBadge(client);
  await Promise.resolve();
  expect(badgeIcon.mock.calls).toEqual([[5]]);
  rooms = [room(1)];
  client.emit(MatrixEventEvent.Decrypted, {} as never);
  client.emit(ClientEvent.Sync, "SYNCING" as never, null);
  await Promise.resolve();
  expect(badgeIcon.mock.calls).toEqual([[5], [1]]);
  client.emit(MatrixEventEvent.Decrypted, {} as never);
  stop();
  await Promise.resolve();
  expect(badgeIcon.mock.calls).toEqual([[5], [1], [0]]);
  client.emit(MatrixEventEvent.Decrypted, {} as never);
  await Promise.resolve();
  expect(badgeIcon).toHaveBeenCalledTimes(3);
  vi.unstubAllGlobals();
});
