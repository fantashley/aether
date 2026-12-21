import { afterEach, describe, expect, it, vi } from "vitest";
import { EventEmitter } from "events";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import type { MatrixClient, MatrixEvent, Room } from "matrix-js-sdk";
import { ClientContext } from "../matrix/hooks";
import { PollBody } from "./PollBody";
import { pollStart, response } from "../matrix/pollFixtures.test-util";

afterEach(cleanup);

/** The SDK's poll model, as far as the poll needs it. */
class FakePoll extends EventEmitter {
  pollId = "$poll";
  isEnded = false;
  isFetchingResponses = false;
  responses: MatrixEvent[];
  fail = false;
  constructor(responses: MatrixEvent[]) {
    super();
    this.responses = responses;
  }
  getResponses = () => (this.fail ? Promise.reject(new Error("no relations")) : Promise.resolve({ getRelations: () => this.responses }));
  add(e: MatrixEvent) {
    this.responses = [...this.responses, e];
    this.emit("Poll.Responses", { getRelations: () => this.responses });
  }
  end() {
    this.isEnded = true;
    this.emit("Poll.end");
  }
}

function setup(
  opts: { kind?: string; max?: number; responses?: MatrixEvent[]; me?: string; send?: () => Promise<{ event_id: string }>; known?: boolean; fail?: boolean; fetching?: boolean } = {},
) {
  const start = pollStart({ kind: opts.kind, max: opts.max });
  let model = new FakePoll(opts.responses ?? []);
  model.fail = !!opts.fail;
  model.isFetchingResponses = !!opts.fetching;
  const polls = new Map<string, FakePoll>();
  if (opts.known !== false) polls.set("$poll", model);
  const room = Object.assign(new EventEmitter(), {
    roomId: "!r",
    polls,
    // A new model, as the SDK makes one, when there's none.
    processPollEvents: vi.fn(async () => {
      if (!polls.has("$poll")) {
        if (opts.known !== false) model = new FakePoll(model.responses);
        polls.set("$poll", model);
      }
    }),
    currentState: { maySendRedactionForEvent: () => false },
  }) as unknown as Room;
  const sendEvent = vi.fn(opts.send ?? (async () => ({ event_id: "$mine" })));
  const client = { getUserId: () => opts.me ?? "@me:hs", sendEvent } as unknown as MatrixClient;
  render(
    <ClientContext.Provider value={client}>
      <PollBody room={room} event={start} />
    </ClientContext.Provider>,
  );
  return { get model() { return model; }, sendEvent, room };
}

const settle = () => act(async () => {});

describe("a poll", () => {
  it("asks its question, and shows results of a disclosed poll only once you've voted", async () => {
    const { model } = setup({ responses: [response("@x:hs", ["a"], 10)] });
    await settle();
    expect(screen.getByRole("group", { name: "Lunch?" })).toBeTruthy();
    expect(screen.getAllByRole("radio")).toHaveLength(3);
    expect(screen.queryByText("1 vote")).toBeNull();
    expect(screen.getByText(/Vote to see the results/)).toBeTruthy();
    act(() => model.add(response("@me:hs", ["b"], 20)));
    expect(screen.getByText(/Based on 2 votes/)).toBeTruthy();
    expect(screen.getAllByText("1 vote")).toHaveLength(2);
    expect((screen.getByRole("radio", { name: /Pho/ }) as HTMLInputElement).checked).toBe(true);
  });

  it("votes when you choose, showing your choice straight away", async () => {
    let finish!: (v: { event_id: string }) => void;
    const { sendEvent, model } = setup({ send: () => new Promise((r) => (finish = r)) });
    await settle();
    fireEvent.click(screen.getByRole("radio", { name: /Tacos/ }));
    expect(sendEvent).toHaveBeenCalledWith("!r", "org.matrix.msc3381.poll.response", expect.objectContaining({ "org.matrix.msc3381.poll.response": { answers: ["a"] } }));
    expect((screen.getByRole("radio", { name: /Tacos/ }) as HTMLInputElement).checked).toBe(true);
    // One vote at a time.
    expect((screen.getByRole("radio", { name: /Pho/ }) as HTMLInputElement).disabled).toBe(true);
    await act(async () => finish({ event_id: "$mine" }));
    act(() => model.add(Object.assign(response("@me:hs", ["a"], 20), {})));
    expect((screen.getByRole("radio", { name: /Pho/ }) as HTMLInputElement).disabled).toBe(false);
  });

  it("puts your old choice back if the vote fails", async () => {
    const { sendEvent } = setup({ responses: [response("@me:hs", ["b"], 10)], send: async () => Promise.reject(new Error("offline")) });
    await settle();
    fireEvent.click(screen.getByRole("radio", { name: /Tacos/ }));
    await settle();
    expect(sendEvent).toHaveBeenCalled();
    expect(screen.getByRole("alert").textContent).toContain("offline");
    expect((screen.getByRole("radio", { name: /Pho/ }) as HTMLInputElement).checked).toBe(true);
  });

  it("keeps an undisclosed poll's results until it ends, then shows the winner", async () => {
    const { model } = setup({ kind: "org.matrix.msc3381.poll.undisclosed", responses: [response("@me:hs", ["a"], 10), response("@x:hs", ["a"], 11), response("@y:hs", ["b"], 12)] });
    await settle();
    expect(screen.getByText(/3 votes cast. Results will show when the poll ends/)).toBeTruthy();
    expect(screen.queryByText("2 votes")).toBeNull();
    act(() => model.end());
    expect(screen.getByText(/Ended. Final result based on 3 votes/)).toBeTruthy();
    expect(screen.getByText("2 votes")).toBeTruthy();
    expect(screen.getByText("Top answer:", { exact: false })).toBeTruthy();
    expect((screen.getByRole("radio", { name: /Pho/ }) as HTMLInputElement).disabled || (screen.getByRole("group") as HTMLFieldSetElement).disabled).toBe(true);
  });

  it("lets you choose several, up to the limit", async () => {
    const { sendEvent, model } = setup({ max: 2 });
    await settle();
    expect(screen.getByText("Choose up to 2.")).toBeTruthy();
    fireEvent.click(screen.getByRole("checkbox", { name: /Tacos/ }));
    await settle();
    act(() => model.add(response("@me:hs", ["a"], 10)));
    fireEvent.click(screen.getByRole("checkbox", { name: /Pho/ }));
    expect(sendEvent).toHaveBeenLastCalledWith("!r", expect.anything(), expect.objectContaining({ "org.matrix.msc3381.poll.response": { answers: ["a", "b"] } }));
    await settle();
    act(() => model.add(response("@me:hs", ["a", "b"], 20)));
    expect((screen.getByRole("checkbox", { name: /Salad/ }) as HTMLInputElement).disabled).toBe(true);
  });

  it("lets its author end it, after asking", async () => {
    const { sendEvent } = setup({ me: "@author:hs", responses: [response("@x:hs", ["c"], 10)] });
    await settle();
    fireEvent.click(screen.getByRole("button", { name: "End poll" }));
    expect(sendEvent).not.toHaveBeenCalled();
    expect(screen.getByText(/Nobody can vote after/)).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "End poll" }));
    await settle();
    expect(sendEvent).toHaveBeenCalledWith("!r", "org.matrix.msc3381.poll.end", expect.objectContaining({ "org.matrix.msc1767.text": "The poll has ended. Top answer: Salad" }));
  });

  it("doesn't offer to end someone else's poll", async () => {
    setup();
    await settle();
    expect(screen.queryByRole("button", { name: "End poll" })).toBeNull();
  });

  it("builds the poll's model when the SDK hasn't yet", async () => {
    const { room } = setup({ known: false, responses: [response("@me:hs", ["a"], 10)] });
    await settle();
    expect(room.processPollEvents).toHaveBeenCalled();
    expect((screen.getByRole("radio", { name: /Tacos/ }) as HTMLInputElement).checked).toBe(true);
  });
});

describe("a poll's votes still loading, or failing to", () => {
  it("can't be voted on or ended when its votes didn't load, and tries again with a new model", async () => {
    const t = setup({ me: "@author:hs", fail: true, responses: [response("@x:hs", ["a"], 10)] });
    await settle();
    expect(screen.getByText(/Couldn't load the votes/)).toBeTruthy();
    expect((screen.getByRole("group", { name: "Lunch?" }) as HTMLFieldSetElement).disabled).toBe(true);
    expect(screen.queryByRole("button", { name: "End poll" })).toBeNull();
    const broken = t.model;
    fireEvent.click(screen.getByRole("button", { name: "Try again" }));
    await settle();
    expect(t.model).not.toBe(broken);
    expect(screen.queryByText(/Couldn't load the votes/)).toBeNull();
    expect((screen.getByRole("group", { name: "Lunch?" }) as HTMLFieldSetElement).disabled).toBe(false);
    expect(screen.getByRole("button", { name: "End poll" })).toBeTruthy();
  });

  it("waits for a fetch already under way rather than calling it a failure", async () => {
    // As the SDK's model: a read during the first page's fetch gets nothing at once.
    let finish!: () => void;
    const t = setup({ me: "@author:hs", known: false });
    await settle();
    cleanup();
    const model = t.model;
    model.isFetchingResponses = true;
    let first = true;
    model.getResponses = (() => {
      if (!first) return Promise.resolve(null);
      first = false;
      return new Promise((r) => (finish = () => r({ getRelations: () => model.responses })));
    }) as never;
    // Two reads at once, as StrictMode's replayed effect makes.
    void model.getResponses();
    const room = Object.assign(new EventEmitter(), { roomId: "!r", polls: new Map([["$poll", model]]), processPollEvents: vi.fn(), currentState: { maySendRedactionForEvent: () => false } }) as unknown as Room;
    render(
      <ClientContext.Provider value={{ getUserId: () => "@author:hs", sendEvent: vi.fn() } as unknown as MatrixClient}>
        <PollBody room={room} event={pollStart()} />
      </ClientContext.Provider>,
    );
    await settle();
    expect(screen.queryByText(/Couldn't load the votes/)).toBeNull();
    expect(screen.getByText("Loading votes…")).toBeTruthy();
    await act(async () => {
      model.isFetchingResponses = false;
      finish();
      model.add(response("@x:hs", ["a"], 10));
    });
    expect(screen.getByRole("button", { name: "End poll" })).toBeTruthy();
    expect((screen.getByRole("group", { name: "Lunch?" }) as HTMLFieldSetElement).disabled).toBe(false);
  });

  it("recovers when votes arrive after a read that came back empty", async () => {
    const t = setup({ me: "@author:hs" });
    await settle();
    cleanup();
    const model = t.model;
    model.getResponses = (() => Promise.resolve(null)) as never;
    const room = Object.assign(new EventEmitter(), { roomId: "!r", polls: new Map([["$poll", model]]), processPollEvents: vi.fn(), currentState: { maySendRedactionForEvent: () => false } }) as unknown as Room;
    render(
      <ClientContext.Provider value={{ getUserId: () => "@author:hs", sendEvent: vi.fn() } as unknown as MatrixClient}>
        <PollBody room={room} event={pollStart()} />
      </ClientContext.Provider>,
    );
    await settle();
    expect(screen.getByText(/Couldn't load the votes/)).toBeTruthy();
    act(() => model.add(response("@x:hs", ["a"], 10)));
    expect(screen.queryByText(/Couldn't load the votes/)).toBeNull();
    expect(screen.getByRole("button", { name: "End poll" })).toBeTruthy();
  });

  it("isn't ended, or called final, until every page of votes is in", async () => {
    const t = setup({ me: "@author:hs", fetching: true, responses: [response("@x:hs", ["a"], 10)] });
    await settle();
    expect(screen.getByText("Loading votes…")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "End poll" })).toBeNull();
    act(() => {
      t.model.isFetchingResponses = false;
      t.model.add(response("@y:hs", ["b"], 11));
    });
    expect(screen.getByRole("button", { name: "End poll" })).toBeTruthy();
    cleanup();
    const e = setup({ fetching: true });
    await settle();
    act(() => e.model.end());
    expect(screen.getByText("Ended. Counting votes…")).toBeTruthy();
    expect(screen.queryByText(/Final result/)).toBeNull();
  });

  it("offers a retry if the votes take too long", async () => {
    vi.useFakeTimers();
    try {
      setup({ fetching: true });
      await act(async () => {});
      expect(screen.queryByRole("button", { name: "Try again" })).toBeNull();
      await act(async () => vi.advanceTimersByTime(15_000));
      expect(screen.getByRole("button", { name: "Try again" })).toBeTruthy();
    } finally {
      vi.useRealTimers();
    }
  });

  it("can't be ended while your own vote is on its way", async () => {
    let finish!: (v: { event_id: string }) => void;
    const t = setup({ me: "@author:hs", send: () => new Promise((r) => (finish = r)) });
    await settle();
    fireEvent.click(screen.getByRole("radio", { name: /Tacos/ }));
    expect(screen.queryByRole("button", { name: "End poll" })).toBeNull();
    await act(async () => finish({ event_id: "$mine" }));
    expect(screen.queryByRole("button", { name: "End poll" })).toBeNull();
    act(() => t.model.add(Object.assign(response("@author:hs", ["a"], 20), { getId: () => "$mine" })));
    expect(screen.getByRole("button", { name: "End poll" })).toBeTruthy();
  });
});

