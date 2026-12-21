import { describe, expect, it, vi } from "vitest";
import type { MatrixClient, Room } from "matrix-js-sdk";
import { canEnd, endPoll, pollOf, tally, vote } from "./polls";
import { previewText, timelineKind } from "./events";
import { pollStart, response } from "./pollFixtures.test-util";

describe("reading a poll", () => {
  it("reads the question, answers, kind and selections, stable or unstable", () => {
    const p = pollOf(pollStart())!;
    expect(p.question).toBe("Lunch?");
    expect(p.answers).toEqual([{ id: "a", text: "Tacos" }, { id: "b", text: "Pho" }, { id: "c", text: "Salad" }]);
    expect(p.disclosed).toBe(true);
    expect(p.maxSelections).toBe(1);
    const u = pollOf(pollStart({ type: "org.matrix.msc3381.poll.start", kind: "org.matrix.msc3381.poll.undisclosed", max: 9 }))!;
    expect(u.disclosed).toBe(false);
    // No more selections than answers.
    expect(u.maxSelections).toBe(3);
  });

  it("refuses a malformed poll, and the timeline hides it", () => {
    for (const bad of [
      pollStart({ question: { "m.message": [{ body: {} }] } }),
      pollStart({ answers: [{ id: "a", "m.message": [{ body: { x: 1 } }] }, { id: "b", "org.matrix.msc1767.text": "Pho" }] }),
      pollStart({ answers: [{ id: 5, "org.matrix.msc1767.text": "x" }] }),
      pollStart({ answers: [] }), pollStart({ answers: "no" }), pollStart({ answers: [{ id: "a", "org.matrix.msc1767.text": "x" }, { id: "a", "org.matrix.msc1767.text": "y" }] })]) {
      expect(pollOf(bad)).toBeNull();
      expect(timelineKind(bad)).toBe("hidden");
      expect(previewText(bad)).toBe("Poll");
    }
    expect(timelineKind(pollStart())).toBe("message");
  });

  it("previews as the question", () => {
    expect(previewText(pollStart())).toBe("Poll: Lunch?");
  });
});

describe("counting votes", () => {
  const poll = pollOf(pollStart())!;
  it("counts each person's latest valid vote, and finds mine", () => {
    const t = tally(poll, [response("@x:hs", ["a"], 10), response("@x:hs", ["b"], 20), response("@me:hs", ["a"], 15), response("@y:hs", ["a"], 30)], "@me:hs");
    expect(Object.fromEntries(t.counts)).toEqual({ a: 2, b: 1, c: 0 });
    expect(t.voters).toBe(3);
    expect(t.mine).toEqual(["a"]);
  });

  it("drops spoiled votes, and a later spoiled vote withdraws an earlier one", () => {
    const t = tally(poll, [response("@x:hs", ["a"], 10), response("@x:hs", ["zzz"], 20), response("@y:hs", [], 5), response("@z:hs", "a", 5)], null);
    expect(Object.fromEntries(t.counts)).toEqual({ a: 0, b: 0, c: 0 });
    expect(t.voters).toBe(0);
  });

  it("keeps only as many choices as the poll allows, each once", () => {
    const t = tally(pollOf(pollStart({ max: 2 }))!, [response("@x:hs", ["a", "a", "b", "c"], 10)], "@x:hs");
    expect(Object.fromEntries(t.counts)).toEqual({ a: 1, b: 0, c: 0 });
    const two = tally(pollOf(pollStart({ max: 2 }))!, [response("@x:hs", ["a", "b", "c"], 10)], "@x:hs");
    expect(Object.fromEntries(two.counts)).toEqual({ a: 1, b: 1, c: 0 });
    expect(two.mine).toEqual(["a", "b"]);
  });
});

describe("voting and ending", () => {
  const room = { roomId: "!r", currentState: { maySendRedactionForEvent: (_e: unknown, u: string) => u === "@mod:hs" } } as unknown as Room;

  it("sends a response referring to the poll", async () => {
    const sendEvent = vi.fn(async () => ({ event_id: "$v" }));
    const id = await vote({ sendEvent } as unknown as MatrixClient, room, "$poll", ["b"]);
    expect(id).toBe("$v");
    // The unstable names, as Element sends.
    expect(sendEvent).toHaveBeenCalledWith("!r", "org.matrix.msc3381.poll.response", {
      "m.relates_to": { rel_type: "m.reference", event_id: "$poll" },
      "org.matrix.msc3381.poll.response": { answers: ["b"] },
    });
  });

  it("ends a poll naming the top answers, or saying none were cast", async () => {
    const sendEvent = vi.fn(async () => ({ event_id: "$e" }));
    const poll = pollOf(pollStart())!;
    await endPoll({ sendEvent } as unknown as MatrixClient, room, "$poll", poll, new Map([["a", 2], ["b", 2], ["c", 0]]));
    expect(sendEvent).toHaveBeenLastCalledWith("!r", "org.matrix.msc3381.poll.end", expect.objectContaining({
      "m.relates_to": { rel_type: "m.reference", event_id: "$poll" },
      "org.matrix.msc3381.poll.end": {},
      "org.matrix.msc1767.text": "The poll has ended. Top answer: Tacos, Pho",
    }));
    await endPoll({ sendEvent } as unknown as MatrixClient, room, "$poll", poll, new Map([["a", 0]]));
    expect(sendEvent).toHaveBeenLastCalledWith("!r", "org.matrix.msc3381.poll.end", expect.objectContaining({ "org.matrix.msc1767.text": "The poll has ended. No votes were cast." }));
  });

  it("lets the author, or someone who could delete it, end a poll", () => {
    const start = pollStart();
    expect(canEnd(room, start, "@author:hs")).toBe(true);
    expect(canEnd(room, start, "@mod:hs")).toBe(true);
    expect(canEnd(room, start, "@x:hs")).toBe(false);
    expect(canEnd(room, start, null)).toBe(false);
  });
});
