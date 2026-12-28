import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { EventEmitter } from "events";
import { MatrixEvent, type MatrixClient, type Room } from "matrix-js-sdk";
import { ClientContext } from "../matrix/hooks";
import { chooseMedia } from "../matrix/mediaPreviews";

vi.mock("../matrix/media", async (actual) => ({
  ...(await actual<typeof import("../matrix/media")>()),
  useMxcMedia: (_: unknown, mxc: unknown) =>
    media.failing ? { status: "failed", url: null, reason: "error", retry: () => {} } : { status: "ready", url: `blob:${String(mxc)}`, broken: () => {} },
}));
const media = vi.hoisted(() => ({ failing: false }));
const { ImageBody } = await import("./Message");
const { ImageViewing } = await import("./ImageViewing");

beforeEach(() => {
  localStorage.clear();
  media.failing = false;
});
afterEach(cleanup);

const event = (id: string, content: object, type = "m.room.message") => new MatrixEvent({ type, content, sender: "@a:hs", event_id: id, room_id: "!r", origin_server_ts: 1 });
const image = (n: string) => event(`$${n}`, { msgtype: "m.image", body: `${n}.jpg`, url: `mxc://hs/${n}` });
/** An encrypted image, at an address that may not be one. */
const sealed = (url: string) =>
  event(`$${url}`, { msgtype: "m.image", body: "sealed.jpg", file: { url, v: "v2", iv: "iv", hashes: { sha256: "hash" }, key: { kty: "oct", alg: "A256CTR", k: "key", key_ops: ["encrypt", "decrypt"], ext: true } }, info: { mimetype: "image/jpeg" } });

function setup(events: MatrixEvent[], open: string) {
  const client = Object.assign(new EventEmitter(), { getUserId: () => "@me:hs", getAccountData: () => undefined }) as unknown as MatrixClient;
  const room = { roomId: "!r", getAccountData: () => undefined, currentState: { getStateEvents: () => null } } as unknown as Room;
  const tree = (shown: MatrixEvent[]) => (
    <ClientContext.Provider value={client}>
      <ImageViewing room={room} events={shown}>
        {shown.map((e) => !e.isRedacted() && e.getContent().url && <ImageBody key={e.getId()} room={room} event={e} content={e.getContent()} />)}
      </ImageViewing>
    </ClientContext.Provider>
  );
  const { rerender } = render(tree(events));
  const opener = screen.getByRole("button", { name: `View ${events.find((e) => e.getId() === open)!.getContent().body} full size` });
  opener.focus();
  fireEvent.click(opener);
  return { client, opener, update: (shown: MatrixEvent[]) => rerender(tree(shown)) };
}
const viewed = () => screen.queryByRole("dialog")?.getAttribute("aria-label");
const button = (name: string) => screen.queryByRole("button", { name });
const ends = () => ["Previous image", "Next image"].map((n) => button(n)?.getAttribute("aria-disabled"));
const press = (key: string, more = {}) => fireEvent.keyDown(window, { key, ...more });

describe("going through a conversation's images", () => {
  it("goes to the one before or after, by button or arrow key, and no further than the ends", () => {
    const { opener } = setup([image("a"), event("$text", { msgtype: "m.text", body: "hi" }), image("b"), image("c")], "$b");
    expect(viewed()).toBe("b.jpg");
    fireEvent.click(button("Next image")!);
    expect(viewed()).toBe("c.jpg");
    expect(ends()).toEqual(["false", "true"]);
    // The keyboard stays on the button, at the end too.
    expect(document.activeElement).toBe(button("Next image"));
    fireEvent.click(button("Next image")!);
    press("ArrowRight");
    expect(viewed()).toBe("c.jpg");
    fireEvent.click(button("Previous image")!);
    press("ArrowLeft");
    expect(viewed()).toBe("a.jpg");
    expect(ends()).toEqual(["true", "false"]);
    press("ArrowRight", { altKey: true }); // The browser's.
    expect(viewed()).toBe("a.jpg");
    press("Escape");
    expect(viewed()).toBeUndefined();
    expect(document.activeElement).toBe(opener);
  });

  it("keeps the keyboard on its button when the image there can't load", () => {
    const { update } = setup([image("a"), image("b"), image("c")], "$a");
    fireEvent.click(button("Next image")!);
    media.failing = true; // It was loading until now.
    update([image("a"), image("b"), image("c")]);
    expect(button("Try again")).toBeTruthy();
    expect(document.activeElement).toBe(button("Next image"));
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
    const events = [image("a"), deleted, event("$bad", { msgtype: "m.image", body: "bad.jpg" }), event("$junk", { msgtype: "m.image", body: "junk.jpg", url: "https://elsewhere/x.jpg" }), sealed("mxc://hs/"), sealed("mxc://hs/a/b"), image("hidden"), event("$s", { msgtype: "m.image", body: "s", url: "mxc://hs/s" }, "m.sticker"), image("z")];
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

  it("stays when the image it was opened from goes, and closes when the one you look at does", () => {
    const [a, b, c] = ["a", "b", "c"].map(image);
    const { client, opener, update } = setup([a, b, c], "$c");
    press("ArrowLeft");
    fireEvent.click(button("Previous image")!);
    expect(viewed()).toBe("a.jpg");
    press("ArrowRight");
    update([b, c]);
    expect(viewed()).toBe("b.jpg");
    act(() => chooseMedia(client, "$b", false)); // In another tab, say.
    expect(viewed()).toBeUndefined();
    expect(document.activeElement).toBe(opener);
  });

  it("closes when the one you look at is from someone ignored since, or comes again deleted", () => {
    const [a, b] = ["a", "b"].map(image);
    const { update } = setup([a, b], "$a");
    press("ArrowRight");
    update([a]); // The conversation leaves ignored people out.
    expect(viewed()).toBeUndefined();
    update([a, b]);
    fireEvent.click(screen.getByRole("button", { name: "View b.jpg full size" }));
    expect(viewed()).toBe("b.jpg");
    const again = image("b");
    vi.spyOn(again, "isRedacted").mockReturnValue(true);
    update([a, again]);
    expect(viewed()).toBeUndefined();
  });

  it("stays on your own image once it's sent", () => {
    const sending = image("~1");
    vi.spyOn(sending, "getTxnId").mockReturnValue("t1");
    const sent = image("sent");
    vi.spyOn(sent, "getTxnId").mockReturnValue("t1");
    const { update } = setup([image("a"), sending], "$~1");
    update([image("a"), sent, image("b")]);
    expect(viewed()).toBe("sent.jpg");
    press("ArrowRight");
    expect(viewed()).toBe("b.jpg");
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
