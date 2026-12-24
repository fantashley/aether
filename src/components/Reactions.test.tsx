import { EventEmitter } from "events";
import { afterEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { MatrixEvent, type MatrixClient, type Room } from "matrix-js-sdk";
import { ClientContext } from "../matrix/hooks";
import { Message, Reactions } from "./Message";

vi.mock("./Avatar", () => ({ Avatar: () => null, RoomAvatar: () => null }));

afterEach(cleanup);

const reaction = (sender: string) => ({ getSender: () => sender, isRedacted: () => false }) as unknown as MatrixEvent;
const names: Record<string, string> = { "@me:hs": "Me", "@ana:hs": "Ana", "@bo:hs": "Bo" };
const room = {
  roomId: "!r",
  getAccountData: () => undefined,
  currentState: { getStateEvents: () => null },
  getMember: (id: string) => (names[id] ? { name: names[id], rawDisplayName: names[id] } : null),
  relations: {
    getChildEventsForEvent: () => ({
      getSortedAnnotationsByKey: () => [["🎉", new Set([reaction("@ana:hs"), reaction("@me:hs"), reaction("@bo:hs")])]],
    }),
  },
} as unknown as Room;
const client = { getUserId: () => "@me:hs", getAccountData: () => undefined, on: () => {}, off: () => {} } as unknown as MatrixClient;

describe("Reactions", () => {
  it("names who reacted in the quick tooltip and for screen readers", () => {
    render(
      <ClientContext.Provider value={client}>
        <Reactions room={room} eventId="$e" onToggle={() => {}} />
      </ClientContext.Provider>,
    );
    const chip = screen.getByRole("button", { pressed: true });
    expect(chip.getAttribute("data-tip")).toBe("Ana, You, Bo reacted with 🎉");
    expect(chip.getAttribute("aria-label")).toBe("🎉, 3: Ana, You, Bo");
    expect(chip.hasAttribute("title")).toBe(false);
  });
});

describe("taking a reaction back (#239)", () => {
  function setup() {
    const requests: { resolve(): void; reject(): void }[] = [];
    const mine = new MatrixEvent({ type: "m.reaction", sender: "@me:hs", event_id: "$mine", content: {} });
    const base = Object.assign(new EventEmitter(), {
      getUserId: () => "@me:hs",
      getIgnoredUsers: () => [],
      makeTxnId: vi.fn(() => "txn"),
      sendEvent: vi.fn(async () => ({ event_id: "$again" })),
      redactEvent: vi.fn(() => new Promise<void>((resolve, reject) => requests.push({ resolve, reject: () => reject(new Error("offline")) }))),
    });
    // Anything a fake doesn't define returns nothing.
    const lenient = <T extends object>(o: T): T => new Proxy(o, { get: (t, k) => (k in t ? (t as Record<string | symbol, unknown>)[k] : () => undefined) });
    const r = lenient({ ...room, getMember: () => null, getJoinedMembers: () => [], relations: { getChildEventsForEvent: (_: string, rel: string) => (rel === "m.annotation" ? { getSortedAnnotationsByKey: () => [["🎉", new Set([mine])]] } : undefined) } });
    const event = new MatrixEvent({ type: "m.room.message", content: { msgtype: "m.text", body: "hi" }, sender: "@ana:hs", event_id: "$e", room_id: "!r", origin_server_ts: 1 });
    render(
      <ClientContext.Provider value={lenient(base) as unknown as MatrixClient}>
        <Message room={r as unknown as Room} event={event} continuation={false} onReply={() => {}} onEdit={() => {}} />
      </ClientContext.Provider>,
    );
    return { client: base, requests, mine, chip: () => screen.queryByRole("button", { name: /^🎉, 1/ }) };
  }

  it("goes at once, without waiting for the server, and doesn't come back once it's done", async () => {
    const t = setup();
    fireEvent.click(t.chip()!);
    expect(t.client.redactEvent).toHaveBeenCalledWith("!r", null, "$mine", "txn");
    expect(t.chip()).toBeNull();
    await act(async () => t.requests[0].resolve());
    expect(t.chip()).toBeNull();
  });

  it("comes back if the server refuses, with an offer to try again", async () => {
    const t = setup();
    fireEvent.click(t.chip()!);
    await act(async () => t.requests[0].reject());
    expect(t.chip()).toBeTruthy();
    expect(screen.getByText(/Couldn't remove your 🎉 reaction/)).toBeTruthy();
  });

  // The chip while it's there; once it's gone, a quick reaction is the way to tap it again.
  const tap = (t: ReturnType<typeof setup>) => {
    if (t.chip()) return fireEvent.click(t.chip()!);
    fireEvent.click(screen.getByRole("button", { name: "React" }));
    fireEvent.click(document.querySelector<HTMLElement>('.emoji-quick button[aria-label*="🎉"], .emoji-quick button[title*="🎉"]') ?? [...document.querySelectorAll<HTMLElement>(".emoji-quick button")].find((b) => b.textContent?.includes("🎉"))!);
  };

  it("sends one reaction, after the removal, however often it's tapped meanwhile", async () => {
    const t = setup();
    tap(t);
    tap(t);
    // Wanted after all: it shows at once.
    expect(t.chip()).toBeTruthy();
    tap(t);
    expect(t.chip()).toBeNull();
    tap(t);
    expect(t.client.sendEvent).not.toHaveBeenCalled();
    await act(async () => t.requests[0].resolve());
    expect(t.client.redactEvent).toHaveBeenCalledTimes(1);
    expect(t.client.sendEvent).toHaveBeenCalledTimes(1);
  });

  // What a sync does with the removal; `txn` is the request it came from.
  const synced = (mine: MatrixEvent, txn = "txn") =>
    act(async () => mine.makeRedacted(new MatrixEvent({ type: "m.room.redaction", sender: "@me:hs", event_id: "$x", content: {}, unsigned: { transaction_id: txn } }), room));

  it("settles as soon as a sync shows it gone, and a late answer changes nothing", async () => {
    const t = setup();
    tap(t);
    tap(t);
    await synced(t.mine);
    expect(t.client.sendEvent).toHaveBeenCalledTimes(1);
    await act(async () => t.requests[0].resolve());
    expect(t.client.sendEvent).toHaveBeenCalledTimes(1);
  });

  it.each(["before", "after"])("puts it back if the answer is lost %s a sync shows it gone", async (when) => {
    const t = setup();
    fireEvent.click(t.chip()!);
    tap(t);
    if (when === "before") await act(async () => t.requests[0].reject());
    await synced(t.mine);
    if (when === "after") await act(async () => t.requests[0].reject());
    expect(t.client.sendEvent).toHaveBeenCalledTimes(1);
    expect(screen.queryByText(/Couldn't/)).toBeNull();
  });

  it("puts it back whichever of two unanswered removals a sync shows", async () => {
    const t = setup();
    t.client.makeTxnId.mockReturnValueOnce("first").mockReturnValueOnce("second");
    for (const n of [0, 1]) {
      tap(t);
      tap(t);
      await act(async () => t.requests[n].reject());
    }
    await synced(t.mine, "first");
    expect(t.client.sendEvent).toHaveBeenCalledTimes(1);
  });

  it("isn't put back by someone else's removal after a failed one, or once it's taken back again", async () => {
    const t = setup();
    fireEvent.click(t.chip()!);
    tap(t);
    await act(async () => t.requests[0].reject());
    fireEvent.click(t.chip()!);
    await act(async () => t.requests[1].reject());
    await synced(t.mine);
    expect(t.client.sendEvent).not.toHaveBeenCalled();
    cleanup();
    const u = setup();
    tap(u);
    tap(u);
    await act(async () => u.requests[0].reject());
    await synced(u.mine, "other");
    expect(u.client.sendEvent).not.toHaveBeenCalled();
  });

  it("keeps it, with no error and nothing sent, if the removal is refused but it's wanted again", async () => {
    const t = setup();
    tap(t);
    tap(t);
    await act(async () => t.requests[0].reject());
    expect(t.chip()).toBeTruthy();
    expect(screen.queryByText(/Couldn't/)).toBeNull();
    expect(t.client.sendEvent).not.toHaveBeenCalled();
  });
});
