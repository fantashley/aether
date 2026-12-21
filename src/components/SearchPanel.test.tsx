import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import type { MatrixClient, Room } from "matrix-js-sdk";
import { ClientContext } from "../matrix/hooks";
import { SearchPanel, TYPING_PAUSE_MS } from "./SearchPanel";

afterEach(cleanup);

const hit = (id: string, body: string) => ({
  rank: 1,
  result: { event_id: id, room_id: "!r", sender: "@bob:hs", origin_server_ts: 1000, type: "m.room.message", content: { msgtype: "m.text", body } },
});

function setup(search: MatrixClient["search"], onJump?: (id: string) => void) {
  const room = {
    roomId: "!r",
    name: "Lounge",
    hasEncryptionStateEvent: () => false,
    getMember: () => null,
    getJoinedMemberCount: () => 2,
    getInvitedMemberCount: () => 0,
  } as unknown as Room;
  const client = { search: vi.fn(search), mxcUrlToHttp: () => null, getUserId: () => "@me:hs" } as unknown as MatrixClient;
  render(
    <ClientContext.Provider value={client}>
      <SearchPanel room={room} onClose={() => {}} onJump={onJump} />
    </ClientContext.Provider>,
  );
  const searchFor = (term: string) => {
    fireEvent.change(screen.getByRole("searchbox"), { target: { value: term } });
    fireEvent.submit(screen.getByRole("searchbox").closest("form")!);
  };
  return { client, searchFor };
}

describe("search drawer", () => {
  it("shows only the latest search's results, canceling the one before", async () => {
    let releaseFirst!: (v: unknown) => void;
    const signals: AbortSignal[] = [];
    const { searchFor } = setup(((req: { body: { search_categories: { room_events: { search_term: string } } } }, signal: AbortSignal) => {
      signals.push(signal);
      if (req.body.search_categories.room_events.search_term === "slow") return new Promise((r) => (releaseFirst = r));
      return Promise.resolve({ search_categories: { room_events: { results: [hit("$new", "fresh result")] } } });
    }) as never);
    searchFor("slow");
    await waitFor(() => expect(signals).toHaveLength(1));
    // The first is still running when the second starts.
    searchFor("fast");
    await waitFor(() => expect(screen.getByText("fresh result")).toBeTruthy());
    expect(signals[0].aborted).toBe(true);
    releaseFirst({ search_categories: { room_events: { results: [hit("$old", "stale result")] } } });
    await new Promise((r) => setTimeout(r, 5));
    expect(screen.queryByText("stale result")).toBeNull();
  });

  it("shows the whole message, so a match on a later line is visible", async () => {
    const { searchFor } = setup((async () => ({ search_categories: { room_events: { results: [hit("$m", "first line\nsecond has the needle")] } } })) as never);
    searchFor("needle");
    await waitFor(() => expect(screen.getByText(/second has the needle/)).toBeTruthy());
  });

  it("jumps to a match's message when it's clicked", async () => {
    const onJump = vi.fn();
    const { searchFor } = setup((async () => ({ search_categories: { room_events: { results: [hit("$m", "the needle")] } } })) as never, onJump);
    searchFor("needle");
    await waitFor(() => expect(screen.getByText("the needle")).toBeTruthy());
    fireEvent.click(screen.getByRole("button", { name: /Jump to this message/ }));
    expect(onJump).toHaveBeenCalledWith("$m");
  });

  it("loads older matches onto the end", async () => {
    const { client, searchFor } = setup((async (req: unknown) => {
      const nb = (req as { next_batch?: string }).next_batch;
      return nb
        ? { search_categories: { room_events: { results: [hit("$2", "second")] } } }
        : { search_categories: { room_events: { results: [hit("$1", "first")], next_batch: "more", count: 2 } } };
    }) as never);
    searchFor("x");
    await waitFor(() => expect(screen.getByText("first")).toBeTruthy());
    fireEvent.click(screen.getByRole("button", { name: "Older matches" }));
    await waitFor(() => expect(screen.getByText("second")).toBeTruthy());
    expect(screen.getByText("first")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Older matches" })).toBeNull();
    expect(vi.mocked(client.search).mock.calls[1][0]).toMatchObject({ next_batch: "more" });
  });

  it("searches as you type, once typing pauses, and clears with the box", async () => {
    const { client } = setup((async (req: { body: { search_categories: { room_events: { search_term: string } } } }) => ({
      search_categories: { room_events: { results: [hit("$1", `about ${req.body.search_categories.room_events.search_term}`)] } },
    })) as never);
    const box = screen.getByRole("searchbox");
    fireEvent.change(box, { target: { value: "c" } });
    fireEvent.change(box, { target: { value: "ca" } });
    fireEvent.change(box, { target: { value: "cat" } });
    await new Promise((r) => setTimeout(r, TYPING_PAUSE_MS / 2));
    expect(client.search).not.toHaveBeenCalled();
    await waitFor(() => expect(screen.getByText("about cat")).toBeTruthy());
    // One search, for what was typed last.
    expect(client.search).toHaveBeenCalledTimes(1);
    fireEvent.change(box, { target: { value: "" } });
    expect(screen.queryByText("about cat")).toBeNull();
    // A single character doesn't search by itself.
    fireEvent.change(box, { target: { value: "d" } });
    await new Promise((r) => setTimeout(r, TYPING_PAUSE_MS * 2));
    expect(client.search).toHaveBeenCalledTimes(1);
  });

  it("drops results and late answers for a term no longer in the box", async () => {
    const pending: Record<string, (v: unknown) => void> = {};
    const { client } = setup(((req: { body: { search_categories: { room_events: { search_term: string } } } }) => {
      const t = req.body.search_categories.room_events.search_term;
      if (t === "cat") return Promise.resolve({ search_categories: { room_events: { results: [hit("$c", "about cat")], next_batch: "more" } } });
      return new Promise((r) => (pending[t] = r));
    }) as never);
    const box = screen.getByRole("searchbox");
    fireEvent.change(box, { target: { value: "cat" } });
    await waitFor(() => expect(screen.getByText("about cat")).toBeTruthy());
    // Editing it hides the old matches at once, while the new search waits.
    fireEvent.change(box, { target: { value: "dog" } });
    expect(screen.queryByText("about cat")).toBeNull();
    expect(screen.queryByRole("button", { name: "Older matches" })).toBeNull();
    await waitFor(() => expect(pending.dog).toBeTruthy());
    // Backspacing to one character: no search, and dog's late answer isn't shown.
    fireEvent.change(box, { target: { value: "d" } });
    pending.dog({ search_categories: { room_events: { results: [hit("$d", "about dog")] } } });
    await new Promise((r) => setTimeout(r, TYPING_PAUSE_MS * 2));
    expect(screen.queryByText("about dog")).toBeNull();
    expect(client.search).toHaveBeenCalledTimes(2);
  });
});
