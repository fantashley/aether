import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { MatrixEvent, type MatrixClient, type Room } from "matrix-js-sdk";
import { EventEmitter } from "events";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ClientContext } from "../matrix/hooks";
import { formattedHtml } from "../matrix/events";
import { RichText } from "./Emoticon";
import { Message, Reactions } from "./Message";

const media = vi.hoisted(() => ({ asked: [] as unknown[], ready: true, shows: true, choose: vi.fn() }));
vi.mock("../matrix/media", async (original) => ({
  ...(await original<object>()),
  useMxcMedia: (_: unknown, mxc: unknown) => (media.asked.push(mxc), media.ready ? { status: "ready", url: `blob:${String(mxc)}`, broken: () => {} } : { status: "loading", url: null }),
}));
vi.mock("../matrix/mediaPreviews", async (original) => ({ ...(await original<object>()), useMediaShows: () => media.shows, chooseMedia: media.choose }));
vi.mock("./Avatar", () => ({ Avatar: () => null, RoomAvatar: () => null }));

afterEach(() => {
  cleanup();
  Object.assign(media, { asked: [], ready: true, shows: true });
});
const client = { getUserId: () => "@me:hs" } as unknown as MatrixClient;
const cat = (n = "cat") => `<img data-mx-emoticon src="mxc://hs/${n}" alt=":${n}:">`;
const rich = (body: string, pictures = true) => (
  <ClientContext.Provider value={client}>
    <RichText html={formattedHtml({ format: "org.matrix.custom.html", formatted_body: body })!} pictures={pictures} />
  </ClientContext.Provider>
);

describe("custom emoticons in a message", () => {
  it("are shown in their place, the text there until then", () => {
    media.ready = false;
    const { rerender, container } = render(rich(`I <b>love ${cat()}</b>`));
    expect(container.querySelector("[data-mxc]")!.className).toBe("");
    expect(container.textContent).toBe("I love :cat:");
    media.ready = true;
    rerender(rich(`I <b>love ${cat()}</b>`));
    rerender(rich(`I <b>love ${cat()}</b>`));
    const img = screen.getByRole("img", { name: ":cat:" });
    expect(img.getAttribute("src")).toBe("blob:mxc://hs/cat");
    expect(img.closest("b")).toBeTruthy();
    expect(container.querySelector("[data-mxc]")!.className).toBe("drawn");
  });

  it("follow an edit", () => {
    const { rerender } = render(rich(`a ${cat()} ${cat("dog")}`));
    rerender(rich(`b ${cat("fox")}`));
    expect(screen.getAllByRole("img").map((i) => i.getAttribute("alt"))).toEqual([":fox:"]);
    rerender(rich("<b>none</b>"));
    expect(screen.queryByRole("img")).toBeNull();
  });

  it("stay text, and aren't loaded, with pictures off", () => {
    const { container, rerender } = render(rich(cat()));
    rerender(rich(cat(), false));
    expect(container.querySelector("img")).toBeNull();
    expect(container.querySelector("[data-mxc]")!.className).toBe("");
    cleanup();
    media.asked = [];
    render(rich(cat(), false));
    expect(media.asked).toEqual([]);
  });
});

describe("a reaction that's a picture", () => {
  const show = (content: object, key = "mxc://hs/cat") => {
    const event = { getSender: () => "@ana:hs", isRedacted: () => false, getContent: () => content } as unknown as MatrixEvent;
    const room = { roomId: "!r", getMember: () => ({ name: "Ana" }), relations: { getChildEventsForEvent: () => ({ getSortedAnnotationsByKey: () => [[key, new Set([event])]] }) } } as unknown as Room;
    render(
      <ClientContext.Provider value={client}>
        <Reactions room={room} eventId="$e" onToggle={() => {}} />
      </ClientContext.Provider>,
    );
    return screen.getByRole("button");
  };

  it("is shown, and named by its shortcode", () => {
    const chip = show({ shortcode: ":cat:" });
    expect(chip.getAttribute("aria-label")).toBe(":cat:, 1: Ana");
    expect(chip.getAttribute("data-tip")).toBe("Ana reacted with :cat:");
    expect(chip.querySelector("img")!.getAttribute("src")).toBe("blob:mxc://hs/cat");
    expect(chip.textContent).toBe("1");
  });

  it("shows its name with pictures off, never its address", () => {
    media.shows = false;
    expect(show({ "com.beeper.reaction.shortcode": ":cat:" }).textContent).toBe(":cat:1");
    cleanup();
    expect(show({ shortcode: { evil: true } }).textContent).toBe("a picture1");
    expect(media.asked).toEqual([]);
  });
});

describe("showing them for one message", () => {
  // Anything a fake doesn't define returns nothing.
  const lenient = <T extends object>(o: T): T => new Proxy(o, { get: (t, k) => (k in t ? (t as Record<string | symbol, unknown>)[k] : () => undefined) });
  const show = (body: string, reaction?: string) => {
    const reacted = { getSender: () => "@ana:hs", isRedacted: () => false, getContent: () => ({}) };
    const room = lenient({ roomId: "!r", getMember: () => null, getJoinedMembers: () => [], currentState: lenient({}), relations: { getChildEventsForEvent: (_: string, rel: string) => (reaction && rel === "m.annotation" ? { getSortedAnnotationsByKey: () => [[reaction, new Set([reacted])]] } : undefined) } });
    const event = new MatrixEvent({ type: "m.room.message", content: { msgtype: "m.text", body: "x", format: "org.matrix.custom.html", formatted_body: body }, sender: "@ana:hs", event_id: "$e", room_id: "!r", origin_server_ts: 1 });
    render(
      <ClientContext.Provider value={lenient(Object.assign(new EventEmitter(), { getUserId: () => "@me:hs", getIgnoredUsers: () => [] })) as unknown as MatrixClient}>
        <Message room={room as unknown as Room} event={event} continuation={false} onReply={() => {}} onEdit={() => {}} />
      </ClientContext.Provider>,
    );
  };

  it("is offered for emoticons and for reactions that are pictures, and nothing else", () => {
    media.shows = false;
    show(cat());
    fireEvent.click(screen.getByRole("button", { name: "Show pictures" }));
    expect(media.choose).toHaveBeenCalledWith(expect.anything(), "$e", true);
    cleanup();
    media.shows = true;
    show("hi", "mxc://hs/cat");
    expect(screen.getByRole("button", { name: "Hide pictures" })).toBeTruthy();
    cleanup();
    show("hi", "🎉");
    expect(screen.queryByRole("button", { name: /pictures/ })).toBeNull();
  });
});
