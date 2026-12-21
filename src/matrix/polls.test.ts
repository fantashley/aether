import { describe, expect, it, vi } from "vitest";
import { EventStatus, M_POLL_KIND_DISCLOSED, M_POLL_KIND_UNDISCLOSED, M_POLL_START, type MatrixClient, type Room } from "matrix-js-sdk";
import { MAX_ANSWERS, PollError, canEnd, createPoll, endPoll, pollOf, pollProblem, tally, vote } from "./polls";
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

describe("creating a poll", () => {
  const room = { roomId: "!r", getEventForTxnId: () => undefined } as unknown as Room;
  const sender = () => {
    const sendEvent = vi.fn(async (..._a: unknown[]) => ({ event_id: "$poll" }));
    let n = 0;
    return { client: { sendEvent, makeTxnId: () => `txn${++n}`, cancelPendingEvent: vi.fn() } as unknown as MatrixClient, sendEvent };
  };

  it("says what's missing: a question, two answers, different answers, at most twenty", () => {
    expect(pollProblem("  ", ["a", "b"])).toBe("Enter a question.");
    expect(pollProblem("Q?", ["a", "  "])).toBe("Give at least two answers.");
    expect(pollProblem("Q?", ["Tea", " tea "])).toBe("Each answer must be different.");
    expect(pollProblem("Q?", Array.from({ length: MAX_ANSWERS + 1 }, (_, i) => `a${i}`))).toBe(`Give at most ${MAX_ANSWERS} answers.`);
    expect(pollProblem("Q?", ["a", "", "b"])).toBeNull();
  });

  it("sends m.poll.start with the trimmed question and answers, blank ones left out, one choice each", async () => {
    const { client, sendEvent } = sender();
    expect(await createPoll(client, room, " Lunch? ", [" Tacos ", "", "Ramen"], true)).toBe("$poll");
    const [roomId, threadId, type, content] = sendEvent.mock.calls[0] as [string, string | null, string, Record<string, unknown>];
    expect([roomId, threadId]).toEqual(["!r", null]);
    expect(M_POLL_START.matches(type)).toBe(true);
    const start = (content[M_POLL_START.name] ?? content[M_POLL_START.altName!]) as {
      question: Record<string, string>;
      kind: string;
      max_selections: number;
      answers: Record<string, string>[];
    };
    expect(Object.values(start.question)).toContain("Lunch?");
    expect(start.answers.map((a) => Object.entries(a).find(([k]) => k !== "id")![1])).toEqual(["Tacos", "Ramen"]);
    expect(new Set(start.answers.map((a) => a.id)).size).toBe(2);
    expect(M_POLL_KIND_DISCLOSED.matches(start.kind)).toBe(true);
    expect(start.max_selections).toBe(1);
  });

  it("makes a closed poll, and sends it in a thread when asked", async () => {
    const { client, sendEvent } = sender();
    await createPoll(client, room, "Q?", ["a", "b"], false, "$root");
    const [, threadId, , content] = sendEvent.mock.calls[0] as [string, string | null, string, Record<string, unknown>];
    expect(threadId).toBe("$root");
    const start = (content[M_POLL_START.name] ?? content[M_POLL_START.altName!]) as { kind: string };
    expect(M_POLL_KIND_UNDISCLOSED.matches(start.kind)).toBe(true);
  });

  it("takes back a failed send's echo, so trying again leaves one poll", async () => {
    const echo = { status: EventStatus.NOT_SENT };
    const { client, sendEvent } = sender();
    sendEvent.mockRejectedValueOnce(Object.assign(new Error("offline"), { event: echo }));
    await expect(createPoll(client, room, "Q?", ["a", "b"], true)).rejects.toThrow("offline");
    expect(client.cancelPendingEvent).toHaveBeenCalledWith(echo);
    expect(await createPoll(client, room, "Q?", ["a", "b"], true)).toBe("$poll");
    // Each attempt is its own transaction.
    expect(sendEvent.mock.calls.map((c) => c[4])).toEqual(["txn1", "txn2"]);
  });

  it("finds the echo by its transaction when the error doesn't carry it", async () => {
    const echo = { status: EventStatus.NOT_SENT };
    const { client, sendEvent } = sender();
    sendEvent.mockRejectedValueOnce(new Error("offline"));
    const withEcho = { ...room, getEventForTxnId: (t: string) => (t === "txn1" ? echo : undefined) } as unknown as Room;
    await expect(createPoll(client, withEcho, "Q?", ["a", "b"], true)).rejects.toThrow("offline");
    expect(client.cancelPendingEvent).toHaveBeenCalledWith(echo);
  });

  it("refuses a poll with something missing, sending nothing", async () => {
    const { client, sendEvent } = sender();
    await expect(createPoll(client, room, "Q?", ["only one"], true)).rejects.toThrow(PollError);
    expect(sendEvent).not.toHaveBeenCalled();
  });
});
