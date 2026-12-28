import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { EventEmitter } from "events";
import { MatrixEvent, type MatrixClient, type Room } from "matrix-js-sdk";
import { ClientContext } from "../matrix/hooks";
import { chooseMedia } from "../matrix/mediaPreviews";
import { ShownMessages } from "./shownMessages";

vi.mock("../matrix/media", async (actual) => ({
  ...(await actual<typeof import("../matrix/media")>()),
  useMxcMedia: (_: unknown, mxc: unknown) => ({ status: "ready", url: `blob:${String(mxc)}`, broken: () => {} }),
}));
const { ImageBody } = await import("./Message");

beforeEach(() => localStorage.clear());
afterEach(cleanup);

const event = (id: string, content: object, type = "m.room.message") => new MatrixEvent({ type, content, sender: "@a:hs", event_id: id, room_id: "!r", origin_server_ts: 1 });
const image = (n: string) => event(`$${n}`, { msgtype: "m.image", body: `${n}.jpg`, url: `mxc://hs/${n}` });

function setup(events: MatrixEvent[], open: string) {
  const client = Object.assign(new EventEmitter(), { getUserId: () => "@me:hs", getAccountData: () => undefined }) as unknown as MatrixClient;
  const room = { roomId: "!r", getAccountData: () => undefined, currentState: { getStateEvents: () => null } } as unknown as Room;
  const opened = events.find((e) => e.getId() === open)!;
  const tree = (shown: MatrixEvent[]) => (
    <ClientContext.Provider value={client}>
      <ShownMessages.Provider value={shown}>
        <ImageBody room={room} event={opened} content={opened.getContent()} />
      </ShownMessages.Provider>
    </ClientContext.Provider>
  );
  const { rerender } = render(tree(events));
  fireEvent.click(screen.getByRole("button", { name: /^View / }));
  return { client, update: (shown: MatrixEvent[]) => rerender(tree(shown)) };
}
const viewed = () => screen.queryByRole("dialog")?.getAttribute("aria-label");
const button = (name: string) => screen.queryByRole("button", { name });
const ends = () => ["Previous image", "Next image"].map((n) => button(n)?.getAttribute("aria-disabled"));
const press = (key: string, more = {}) => fireEvent.keyDown(window, { key, ...more });

describe("going through a conversation's images", () => {
  it("goes to the one before or after, by button or arrow key, and no further than the ends", () => {
    setup([image("a"), event("$text", { msgtype: "m.text", body: "hi" }), image("b"), image("c")], "$b");
    expect(viewed()).toBe("b.jpg");
    fireEvent.click(button("Next image")!);
    expect(viewed()).toBe("c.jpg");
    expect(ends()).toEqual(["false", "true"]);
    // The keyboard stays on the button, at the end too.
    expect(document.activeElement).toBe(button("Next image"));
    fireEvent.click(button("Next image")!);
    press("ArrowRight");
    expect(viewed()).toBe("c.jpg");
    press("ArrowLeft");
    press("ArrowLeft");
    expect(viewed()).toBe("a.jpg");
    expect(ends()).toEqual(["true", "false"]);
    press("ArrowRight", { altKey: true }); // The browser's.
    expect(viewed()).toBe("a.jpg");
    press("Escape");
    expect(viewed()).toBeUndefined();
  });

  it("offers neither for the only image", () => {
    setup([image("a"), event("$text", { msgtype: "m.text", body: "hi" })], "$a");
    expect(viewed()).toBe("a.jpg");
    expect(button("Previous image")).toBeNull();
    expect(button("Next image")).toBeNull();
  });

  it("passes over deleted and damaged images, ones you've hidden, and stickers", () => {
    const deleted = image("deleted");
    vi.spyOn(deleted, "isRedacted").mockReturnValue(true);
    const events = [image("a"), deleted, event("$bad", { msgtype: "m.image", body: "bad.jpg" }), image("hidden"), event("$s", { body: "s", url: "mxc://hs/s" }, "m.sticker"), image("z")];
    const { client } = setup(events, "$a");
    act(() => chooseMedia(client, "$hidden", false));
    press("ArrowRight");
    expect(viewed()).toBe("z.jpg");
    act(() => chooseMedia(client, "$hidden", true));
    press("ArrowLeft");
    expect(viewed()).toBe("hidden.jpg");
  });

  it("takes in new images, and closes when the one you look at is deleted", () => {
    const a = image("a");
    const b = image("b");
    const { update } = setup([a], "$a");
    update([a, b]);
    press("ArrowRight");
    expect(viewed()).toBe("b.jpg");
    vi.spyOn(b, "isRedacted").mockReturnValue(true);
    update([a, b]);
    expect(viewed()).toBeUndefined();
  });

  it("goes from a sticker to the images around it", () => {
    setup([image("a"), event("$s", { body: "wave", url: "mxc://hs/s" }, "m.sticker"), image("b")], "$s");
    expect(viewed()).toBe("wave");
    press("ArrowLeft");
    expect(viewed()).toBe("a.jpg");
    press("ArrowRight");
    expect(viewed()).toBe("b.jpg");
  });
});
