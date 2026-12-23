import { describe, expect, it, vi } from "vitest";
import { MatrixEvent, MsgType, PendingEventOrdering, Room, createClient } from "matrix-js-sdk";
import { formatLength, isVoice, resample, sendOrTakeBack, voiceContent, voiceDetails, waveformOf } from "./voice";

const clip = { file: new File(["abc"], "Voice message.ogg", { type: "audio/ogg" }), duration: 2500, waveform: [0, 0.5, 1] };

describe("a voice message's content", () => {
  it("is audio, marked as a voice message, with its length and waveform", () => {
    const content = voiceContent(clip, { url: "mxc://hs/a" }) as unknown as Record<string, unknown>;
    expect(content).toEqual({
      msgtype: "m.audio",
      body: "Voice message.ogg",
      url: "mxc://hs/a",
      info: { mimetype: "audio/ogg", size: 3, duration: 2500 },
      "org.matrix.msc1767.text": "Voice message",
      "org.matrix.msc1767.audio": { duration: 2500, waveform: [0, 512, 1024] },
      "org.matrix.msc3245.voice": {},
    });
    expect(isVoice(content)).toBe(true);
    expect(voiceDetails(content)).toEqual({ duration: 2500, waveform: [0, 0.5, 1] });
  });

  it("is plain audio when it isn't Ogg, which some apps play no voice message without", () => {
    const content = voiceContent({ ...clip, file: new File(["abc"], "Voice message.m4a", { type: "audio/mp4" }) }, { url: "mxc://hs/a" }) as unknown as Record<string, unknown>;
    expect(content).toEqual({ msgtype: "m.audio", body: "Voice message.m4a", url: "mxc://hs/a", info: { mimetype: "audio/mp4", size: 3, duration: 2500 } });
    expect(isVoice(content)).toBe(false);
  });

  it("is only one with the marker, and takes nothing senseless from it", () => {
    expect(isVoice({ msgtype: "m.audio" })).toBe(false);
    expect(isVoice({ msgtype: "m.text", "org.matrix.msc3245.voice": {} })).toBe(false);
    const of = (duration: unknown, waveform: unknown) => voiceDetails({ "org.matrix.msc1767.audio": { duration, waveform } });
    expect(of(-5, [1, "x"])).toEqual({ duration: null, waveform: [] });
    expect(of(Infinity, "loud")).toEqual({ duration: null, waveform: [] });
    expect(of(1, [-9, 99999])).toEqual({ duration: 1, waveform: [0, 1] });
    expect(of(1, Array(1e5).fill(1)).waveform).toHaveLength(1000);
    expect(voiceDetails({ "org.matrix.msc1767.audio": null, info: { duration: 7 } })).toEqual({ duration: 7, waveform: [] });
  });
});

describe("waveforms", () => {
  it("keeps the loudest of each part, whatever the length", () => {
    expect(resample([0, 1, 0, 0.5], 2)).toEqual([1, 0.5]);
    expect(resample([0.2, 0.8], 4)).toEqual([0.2, 0.2, 0.8, 0.8]);
    expect(resample([], 4)).toEqual([]);
  });
  it("fills the height, but doesn't blow silence up into speech", () => {
    expect(Math.max(...waveformOf([0.1, 0.2]))).toBe(1);
    expect(Math.max(...waveformOf([0.001]))).toBeLessThan(0.05);
    expect(waveformOf([0, 0])).toEqual([]);
  });
  it("writes lengths", () => expect([0, 999, 75_000, 3_725_000].map(formatLength)).toEqual(["0:00", "0:00", "1:15", "1:02:05"]));
});

describe("sending one that may fail", () => {
  it.each(["the server refuses", "the network drops"])("leaves nothing behind when %s, and takes the same id again", async (how) => {
    let up = false;
    const puts: string[] = [];
    const client = createClient({
      baseUrl: "https://hs",
      userId: "@me:hs",
      deviceId: "D",
      accessToken: "t",
      fetchFn: async (url, init) => {
        if (init?.method !== "PUT") return new Response("{}");
        puts.push(String(url).split("/").pop()!);
        if (up) return new Response(JSON.stringify({ event_id: "$v" }), { headers: { "Content-Type": "application/json" } });
        if (how === "the network drops") throw new TypeError("offline");
        return new Response(JSON.stringify({ errcode: "AETHER_NOT_FRESH", error: "no" }), { status: 409, headers: { "Content-Type": "application/json" } });
      },
    });
    const room = new Room("!r:hs", client, "@me:hs", { pendingEventOrdering: PendingEventOrdering.Chronological });
    client.store.storeRoom(room);
    const shown = () => room.getLiveTimeline().getEvents().map((e) => e.getId());
    const send = () => sendOrTakeBack(client, room, undefined, { msgtype: MsgType.Audio, body: "Voice message.ogg", url: "mxc://hs/a" }, "voice-1");
    // The SDK tries again itself for a while if the network drops.
    vi.useFakeTimers();
    try {
      const first = send();
      await vi.advanceTimersByTimeAsync(120_000);
      expect(await first).toBe(false);
    } finally {
      vi.useRealTimers();
    }
    expect(shown()).toEqual([]);
    up = true;
    expect(await send()).toBe(true);
    expect(shown()).toEqual(["$v"]);
    expect(puts.length).toBeGreaterThan(1);
    expect(new Set(puts)).toEqual(new Set(["voice-1"]));
  });

  it.each(["between tries", "before a gap in sync", "while it's being sent"])("shows one that did arrive once, when that's found out %s", async (when) => {
    let puts = 0;
    const client = createClient({
      baseUrl: "https://hs",
      userId: "@me:hs",
      deviceId: "D",
      accessToken: "t",
      fetchFn: async (_url, init) => {
        if (init?.method !== "PUT") return new Response("{}");
        puts++;
        if (when === "while it's being sent") await arrive();
        return new Response(JSON.stringify({ errcode: "M_UNKNOWN", error: "lost" }), { status: 400, headers: { "Content-Type": "application/json" } });
      },
    });
    const room = new Room("!r:hs", client, "@me:hs", { pendingEventOrdering: PendingEventOrdering.Chronological, timelineSupport: true });
    client.store.storeRoom(room);
    const content = { msgtype: MsgType.Audio as const, body: "Voice message.ogg", url: "mxc://hs/a" };
    const arrive = () =>
      room.addLiveEvents([new MatrixEvent({ type: "m.room.message", room_id: "!r:hs", sender: "@me:hs", event_id: "$v", origin_server_ts: 1, content, unsigned: { transaction_id: "voice-1" } })], { addToState: false });
    const send = () => sendOrTakeBack(client, room, undefined, content, "voice-1");
    if (when !== "while it's being sent") {
      expect(await send()).toBe(false);
      await arrive();
      if (when === "before a gap in sync") room.resetLiveTimeline("t1", "t2");
    }
    expect(await send()).toBe(true);
    expect(puts).toBe(1);
    expect(room.getUnfilteredTimelineSet().getTimelines().flatMap((t) => t.getEvents()).map((e) => [e.getId(), e.status])).toEqual([["$v", null]]);
  });
});
