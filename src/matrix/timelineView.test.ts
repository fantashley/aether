import { describe, expect, it, vi } from "vitest";
import { EventEmitter } from "events";
import { Direction, type MatrixClient, type MatrixEvent, type Room } from "matrix-js-sdk";

// A TimelineWindow over a list of known events, holding at most `limit` of
// them as the SDK's does: extending one way drops the far end. Server pages
// beyond the known list come from `older`/`newer`; `token` is the forward
// pagination token of the stretch it ends in.
const { Fake, made } = vi.hoisted(() => {
  const made: unknown[] = [];
  class Fake {
    all: MatrixEvent[] = [];
    start = 0;
    end = 0;
    limit = 4;
    older: MatrixEvent[][] = [];
    // null: the SDK stops asking (requests bring nothing, the token moves);
    // "caught-up": the server says nothing follows (the token stays).
    newer: MatrixEvent[][] | null | "caught-up" = [];
    token = 1;
    // Backward requests wait until this is called, when set.
    gate: Promise<void> | null = null;
    constructor(_c: unknown, set: { room: EventEmitter }) {
      set.room.on("Room.timeline", () => {});
      made.push(this);
    }
    getEvents() {
      return this.all.slice(this.start, this.end);
    }
    extend(dir: string, n: number) {
      if (dir === "f") {
        if (this.end >= this.all.length) return false;
        this.end = Math.min(this.all.length, this.end + n);
        if (this.end - this.start > this.limit) this.start = this.end - this.limit;
      } else {
        if (this.start <= 0) return false;
        this.start = Math.max(0, this.start - n);
        if (this.end - this.start > this.limit) this.end = this.start + this.limit;
      }
      return true;
    }
    canPaginate(dir: string) {
      return dir === "f"
        ? this.end < this.all.length || this.newer === null || this.newer === "caught-up" || this.newer.length > 0
        : this.start > 0 || this.older.length > 0;
    }
    async paginate(dir: string, n: number) {
      if (this.extend(dir, n)) return true;
      if (dir === "b") {
        if (this.gate) await this.gate;
        const page = this.older.shift();
        if (!page) return false;
        this.all = [...page, ...this.all];
        this.start += page.length;
        this.end += page.length;
        return this.extend("b", n);
      }
      if (this.newer === null) {
        this.token += 1;
        return false;
      }
      if (this.newer === "caught-up") return false;
      const page = this.newer.shift();
      if (!page) return false;
      this.all = [...this.all, ...page];
      return this.extend("f", n);
    }
  }
  return { Fake, made };
});
vi.mock("matrix-js-sdk", async (actual) => ({ ...(await actual<typeof import("matrix-js-sdk")>()), TimelineWindow: Fake }));

const { catchUp, newView, pageView } = await import("./timelineView");

const ev = (id: string) => ({ getId: () => id }) as MatrixEvent;
const ids = (evs: MatrixEvent[]) => evs.map((e) => e.getId());

function setup() {
  made.length = 0;
  const room = new EventEmitter() as EventEmitter & Room;
  const set = {
    room,
    getTimelineForEvent: () => ({ getPaginationToken: () => `t${(made[made.length - 1] as InstanceType<typeof Fake>).token}` }),
  };
  Object.assign(room, { getUnfilteredTimelineSet: () => set });
  const view = newView({} as MatrixClient, room);
  const w = view.window as unknown as InstanceType<typeof Fake>;
  return { room, view, w };
}

describe("timeline views", () => {
  it("takes its room listener off when disposed", () => {
    const { room, view } = setup();
    room.on("Room.timeline", () => {}); // someone else's
    expect(room.listenerCount("Room.timeline")).toBe(2);
    view.dispose();
    view.dispose();
    expect(room.listenerCount("Room.timeline")).toBe(1);
  });

  it("a full window paging back stays back: new events don't pull it forward again", async () => {
    const { view, w } = setup();
    w.all = ["a", "b", "c", "d"].map(ev);
    w.start = 0;
    w.end = 4;
    w.older = [[ev("y"), ev("z")]];
    view.following = true;
    expect(await pageView({ getUnfilteredTimelineSet: () => ({ getTimelineForEvent: () => null }) } as unknown as Room, view, Direction.Backward, 2)).toBe("moved");
    // The limit dropped its newest two: no longer at the live end.
    expect(ids(w.getEvents())).toEqual(["y", "z", "a", "b"]);
    expect(view.following).toBe(false);
    // A new message arrives; re-reading doesn't move it forward.
    w.all.push(ev("e"));
    catchUp(view);
    expect(ids(w.getEvents())).toEqual(["y", "z", "a", "b"]);
  });

  it("keeps following when a new message arrives while an older page loads", async () => {
    const { room, view, w } = setup();
    w.limit = 10;
    w.all = ["a", "b"].map(ev);
    w.end = 2;
    w.older = [[ev("z")]];
    view.following = true;
    let open!: () => void;
    w.gate = new Promise((r) => (open = r));
    const paging = pageView(room, view, Direction.Backward);
    // Meanwhile a message arrives and is taken in.
    w.all.push(ev("c"));
    catchUp(view);
    open();
    expect(await paging).toBe("moved");
    expect(ids(w.getEvents())).toEqual(["z", "a", "b", "c"]);
    expect(view.following).toBe(true);
  });

  it("keeps following when the first page fills an empty window", async () => {
    const { room, view, w } = setup();
    w.older = [[ev("a"), ev("b")]];
    view.following = true;
    expect(await pageView(room, view, Direction.Backward)).toBe("moved");
    expect(view.following).toBe(true);
  });

  it("a view that finds nothing newer is at the live end", async () => {
    const { room, view, w } = setup();
    w.all = [ev("a")];
    w.end = 1;
    expect(await pageView(room, view, Direction.Forward)).toBe("end");
    expect(view.following).toBe(true);
  });

  it("a view following the live end takes in new messages", () => {
    const { view, w } = setup();
    w.all = ["a", "b"].map(ev);
    w.end = 2;
    view.following = true;
    w.all.push(ev("c"));
    catchUp(view);
    expect(ids(w.getEvents())).toEqual(["a", "b", "c"]);
  });

  it("paging forward up to the live end follows it from then on", async () => {
    const { room, view, w } = setup();
    w.all = ["a"].map(ev);
    w.end = 1;
    w.newer = [[ev("b")]];
    expect(await pageView(room, view, Direction.Forward)).toBe("moved");
    expect(view.following).toBe(true);
  });

  it("tells the server's 'nothing follows' from the SDK giving up", async () => {
    const a = setup();
    a.w.all = [ev("a")];
    a.w.end = 1;
    a.w.newer = "caught-up";
    expect(await pageView(a.room, a.view, Direction.Forward)).toBe("caught-up");

    const b = setup();
    b.w.all = [ev("a")];
    b.w.end = 1;
    b.w.newer = null;
    expect(await pageView(b.room, b.view, Direction.Forward)).toBe("stalled");
    expect(b.view.following).toBe(false);
  });

  it("says when there's nothing more that way", async () => {
    const { room, view, w } = setup();
    w.all = [ev("a")];
    w.end = 1;
    expect(await pageView(room, view, Direction.Backward)).toBe("end");
  });
});
