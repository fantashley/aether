import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createClient } from "matrix-js-sdk";
import { OPEN_SAVED_MS, rebuildSavedRooms, savedRooms, type SavedRooms } from "./savedRooms";

/** The SDK's own database class, under what guards it. */
const database = (saved: SavedRooms) => Object.getPrototypeOf(saved.store.backend) as SavedRooms["store"]["backend"];

describe("the saved rooms' database", () => {
  const deleteDatabase = vi.fn();
  beforeEach(() => {
    vi.useFakeTimers();
    deleteDatabase.mockClear();
    // An open that's blocked: it never answers.
    vi.stubGlobal("indexedDB", { open: vi.fn(() => ({})), deleteDatabase });
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it("carries on in memory if it won't open, without touching the database again", async () => {
    const saved = savedRooms("s1")!;
    const client = createClient({ baseUrl: "https://hs.example", store: saved.store });
    const open = saved.open();
    await vi.advanceTimersByTimeAsync(OPEN_SAVED_MS);
    await open;
    await client.store.storeClientOptions({ lazyLoadMembers: true } as never);
    expect(await client.store.getSavedSync()).toBeNull();
    expect(await client.store.getOldestToDeviceBatch()).toBeNull();
    await client.store.setSyncData({ next_batch: "s", rooms: {} } as never);
    await client.store.save(true);
    expect(deleteDatabase).not.toHaveBeenCalled();
  });

  it("writes and deletes nothing once closed, whatever the SDK still asks", async () => {
    const saved = savedRooms("s1")!;
    const write = vi.spyOn(database(saved), "setSyncData").mockResolvedValue(undefined);
    const flush = vi.spyOn(database(saved), "syncToDatabase").mockResolvedValue(undefined);
    await saved.store.setSyncData({ next_batch: "a" } as never);
    expect(write).toHaveBeenCalledTimes(1);
    await saved.close();
    await saved.store.setSyncData({ next_batch: "b" } as never);
    await saved.store.save(true);
    expect(write).toHaveBeenCalledTimes(1);
    expect(flush).not.toHaveBeenCalled();
    expect(deleteDatabase).not.toHaveBeenCalled();
    write.mockRestore();
    flush.mockRestore();
  });

  it("closes only once a write under way is done", async () => {
    const saved = savedRooms("s1")!;
    let done!: () => void;
    const flush = vi.spyOn(database(saved), "syncToDatabase").mockImplementation(() => new Promise<void>((r) => (done = r)));
    void saved.store.save(true);
    let closed = false;
    void saved.close().then(() => (closed = true));
    await vi.advanceTimersByTimeAsync(10);
    expect(closed).toBe(false);
    done();
    await vi.advanceTimersByTimeAsync(10);
    expect(closed).toBe(true);
    flush.mockRestore();
  });

  it("closes a connection that opens too late, and lets the SDK's own recovery do nothing", async () => {
    const handlers: Record<string, () => void> = {};
    const db = { close: vi.fn() };
    vi.stubGlobal("indexedDB", { open: () => ({ result: db, addEventListener: (e: string, f: () => void) => (handlers[e] = f) }), deleteDatabase });
    const saved = savedRooms("s1")!;
    createClient({ baseUrl: "https://hs.example", store: saved.store });
    const open = saved.open();
    await vi.advanceTimersByTimeAsync(OPEN_SAVED_MS);
    await open;
    handlers.success();
    expect(db.close).toHaveBeenCalled();
    // Past the guard, as the SDK's database class calls itself.
    const own = saved.store.backend as unknown as { indexedDB: IDBFactory };
    expect(() => own.indexedDB.deleteDatabase("x")).toThrow();
    expect(() => own.indexedDB.open("x")).toThrow();
    expect(deleteDatabase).not.toHaveBeenCalled();
  });

  it("starts the copy afresh when asked to", async () => {
    vi.stubGlobal("localStorage", window.localStorage);
    deleteDatabase.mockImplementation(() => {
      const req: { onsuccess?: () => void } = {};
      setTimeout(() => req.onsuccess?.(), 0);
      return req;
    });
    rebuildSavedRooms("s1");
    const saved = savedRooms("s1")!;
    createClient({ baseUrl: "https://hs.example", store: saved.store });
    const open = saved.open();
    await vi.advanceTimersByTimeAsync(OPEN_SAVED_MS + 10);
    await open;
    expect(deleteDatabase).toHaveBeenCalledWith("matrix-js-sdk:aether-sync-s1");
    expect(localStorage.getItem("aether.rooms.rebuild.s1")).toBeNull();
  });
});
