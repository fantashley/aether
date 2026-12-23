import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { ClientEvent, SyncState, TypedEventEmitter, type MatrixClient, type Room } from "matrix-js-sdk";
import { SyncApi } from "matrix-js-sdk/lib/sync";
import { ClientContext } from "../matrix/hooks";
import { Composer } from "./Composer";
import { VoiceBody } from "./Voice";
import { forgetDrafts, keepVoice, takeVoice } from "./drafts";
import { trackFreshness } from "../matrix/freshness";
import { VoiceRecording } from "../matrix/voice";

let track: { stop: ReturnType<typeof vi.fn> };
let ask: () => Promise<unknown>;
const recorders: FakeRecorder[] = [];
class FakeRecorder {
  static isTypeSupported = (t: string) => t.startsWith("audio/ogg");
  state = "inactive";
  mimeType: string;
  ondataavailable: (e: { data: Blob }) => void = () => {};
  onstop = () => {};
  onstart = () => {};
  onerror = () => {};
  data = "sound";
  constructor(_: unknown, opts: { mimeType: string }) {
    this.mimeType = opts.mimeType;
    recorders.push(this);
  }
  start() {
    this.state = "recording";
    this.onstart();
  }
  stop() {
    this.state = "inactive";
    queueMicrotask(() => {
      this.ondataavailable({ data: new Blob([this.data]) });
      this.onstop();
    });
  }
}

let play: ReturnType<typeof vi.spyOn>;
beforeEach(() => {
  track = { stop: vi.fn() };
  const stream = { getTracks: () => [track] };
  ask = async () => stream;
  vi.stubGlobal("MediaRecorder", FakeRecorder);
  Object.defineProperty(navigator, "mediaDevices", { configurable: true, value: { getUserMedia: () => ask() } });
  URL.createObjectURL = vi.fn(() => "blob:x");
  URL.revokeObjectURL = vi.fn();
  play = vi.spyOn(HTMLMediaElement.prototype, "play").mockImplementation(async () => {});
  vi.spyOn(HTMLMediaElement.prototype, "pause").mockImplementation(() => {});
});
afterEach(() => {
  cleanup();
  forgetDrafts();
  recorders.length = 0;
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  Reflect.deleteProperty(navigator, "mediaDevices");
});

function setup(opts: { upload?: () => Promise<unknown>; encrypted?: boolean; tracked?: boolean } = {}) {
  const upload = vi.fn(opts.upload ?? (async () => ({ content_uri: "mxc://hs/up" })));
  const client = Object.assign(new TypedEventEmitter(), {
    getUserId: () => "@me:hs",
    getCrypto: () => (opts.encrypted ? { isEncryptionEnabledInRoom: async () => true } : undefined),
    sendMessage: vi.fn(async () => ({ event_id: "$v" })),
    sendTyping: vi.fn(async () => ({})),
    http: { authedRequest: upload },
  }) as unknown as MatrixClient & { sendMessage: ReturnType<typeof vi.fn> };
  // As App does it, for the client it starts.
  const track = () => {
    const over = trackFreshness(client);
    client.emit(ClientEvent.Sync, SyncState.Syncing, null);
    return over;
  };
  const over = opts.tracked ? track() : () => {};
  const roomOf = (roomId: string) =>
    ({
      roomId,
      name: "Room",
      getMember: () => null,
      hasEncryptionStateEvent: () => !!opts.encrypted,
      maySendMessage: () => true,
      getEventForTxnId: () => undefined,
      getUnfilteredTimelineSet: () => ({ getTimelines: () => [] }),
      getThread: () => null,
      getLiveTimeline: () => ({ getEvents: () => [] }),
      currentState: { getStateEvents: () => null },
      getJoinedMembers: () => [],
      getMembers: () => [],
      loadMembersIfNeeded: async () => true,
    }) as unknown as Room;
  const view = (roomId = "!r", threadId?: string) => (
    <ClientContext.Provider value={client}>
      <Composer key={roomId} room={roomOf(roomId)} replyTo={null} onCancelReply={() => {}} editing={null} onEdit={() => {}} onEditLast={() => false} threadId={threadId} />
    </ClientContext.Provider>
  );
  const r = render(view());
  /** The app starts its client again. */
  const restart = () =>
    act(() => {
      over();
      track();
      client.emit(ClientEvent.Sync, SyncState.Syncing, SyncState.Syncing);
    });
  return { client, upload, over, restart, go: (roomId: string, threadId?: string) => r.rerender(view(roomId, threadId)) };
}
const settle = () => act(async () => void (await new Promise((r) => setTimeout(r, 5))));
const press = async (name: string) => {
  fireEvent.click(screen.getByRole("button", { name }));
  await settle();
};
const RECORD = "Record a voice message";

describe("recording a voice message", () => {
  it("records, lets you listen, and sends it as a voice message", async () => {
    const { client, upload } = setup();
    await press(RECORD);
    expect(screen.getByRole("img", { name: "Recording" })).toBeTruthy();
    expect(document.activeElement).toBe(screen.getByRole("button", { name: "Stop recording" }));
    await press("Stop recording");
    // The microphone is let go at once, and nothing has been sent.
    expect(track.stop).toHaveBeenCalled();
    expect(upload).not.toHaveBeenCalled();
    expect(document.activeElement).toBe(screen.getByRole("button", { name: "Send voice message" }));
    await press("Play voice message");
    expect(play).toHaveBeenCalled();
    await press("Send voice message");
    expect(client.sendMessage).toHaveBeenCalledExactlyOnceWith("!r", null, expect.objectContaining({ msgtype: "m.audio", url: "mxc://hs/up", "org.matrix.msc3245.voice": {}, info: expect.objectContaining({ mimetype: "audio/ogg" }), "m.mentions": { user_ids: [] } }), expect.stringMatching(/^voice-/));
    expect(screen.queryByRole("group", { name: "New voice message" })).toBeNull();
    expect(screen.getByRole("button", { name: RECORD })).toBeTruthy();
  });

  it("sends straight from recording", async () => {
    const { client } = setup();
    await press(RECORD);
    await press("Send voice message");
    expect(client.sendMessage).toHaveBeenCalledTimes(1);
  });

  it("encrypts it in an encrypted room", async () => {
    const { client, upload } = setup({ encrypted: true });
    await press(RECORD);
    await press("Send voice message");
    await vi.waitFor(() => expect(client.sendMessage).toHaveBeenCalled());
    const content = client.sendMessage.mock.calls[0][2];
    expect(content.url).toBeUndefined();
    expect(content.file.url).toBe("mxc://hs/up");
    const sent = (upload.mock.calls as unknown as unknown[][])[0][3] as Blob;
    expect(sent.type).toBe("application/octet-stream");
    expect(await sent.text()).not.toContain("sound");
  });

  it("discards it, letting the microphone go", async () => {
    const { upload } = setup();
    await press(RECORD);
    await press("Discard voice message");
    expect(track.stop).toHaveBeenCalled();
    expect(upload).not.toHaveBeenCalled();
    expect(screen.queryByRole("group", { name: "New voice message" })).toBeNull();
  });

  it("lets the microphone go if it's allowed only after being called off", async () => {
    let allow = (_: unknown) => {};
    ask = () => new Promise((r) => (allow = r));
    setup();
    await press(RECORD);
    await press("Cancel");
    allow({ getTracks: () => [track] });
    await settle();
    expect(track.stop).toHaveBeenCalled();
    expect(recorders).toHaveLength(0);
  });

  it("says why it can't, and when nothing was recorded", async () => {
    ask = async () => Promise.reject(Object.assign(new Error("no"), { name: "NotAllowedError" }));
    setup();
    await press(RECORD);
    expect(screen.getByRole("alert").textContent).toContain("isn't allowed to use the microphone");
    await press("Close");
    ask = async () => ({ getTracks: () => [track] });
    await press(RECORD);
    recorders[0].data = "";
    await press("Stop recording");
    expect(screen.getByRole("alert").textContent).toContain("Nothing was recorded");
  });

  it("keeps it when it couldn't be uploaded, to try again", async () => {
    let fail = true;
    const { client } = setup({ upload: async () => (fail ? Promise.reject(new Error("offline")) : { content_uri: "mxc://hs/up" }) });
    await press(RECORD);
    await press("Send voice message");
    expect(screen.getByRole("alert").textContent).toContain("offline");
    fail = false;
    await press("Send voice message");
    expect(client.sendMessage).toHaveBeenCalledTimes(1);
  });

  it("stops when you go to another room, and is there when you come back, for its own room only", async () => {
    const { go } = setup();
    await press(RECORD);
    go("!other");
    await settle();
    expect(track.stop).toHaveBeenCalled();
    expect(screen.queryByRole("group", { name: "New voice message" })).toBeNull();
    go("!r");
    await settle();
    expect(screen.getByRole("button", { name: "Play voice message" })).toBeTruthy();
  });

  it("isn't offered to send twice when you leave while it's being sent", async () => {
    let finish = (_: unknown) => {};
    const { client, go } = setup({ upload: () => new Promise((r) => (finish = r)) });
    await press(RECORD);
    await press("Send voice message");
    go("!other");
    await settle();
    go("!r");
    await settle();
    expect((screen.getByRole("button", { name: "Sending voice message" }) as HTMLButtonElement).disabled).toBe(true);
    finish({ content_uri: "mxc://hs/up" });
    await settle();
    expect(client.sendMessage).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole("group", { name: "New voice message" })).toBeNull();
  });

  it("gives the message box back when it's sent just as you return", async () => {
    let finish = (_: string | null) => {};
    const { client, go } = setup();
    go("!other");
    const recording = new VoiceRecording();
    await settle();
    await act(async () => void recording.stop());
    void recording.send(() => new Promise((r) => (finish = r)));
    await settle();
    keepVoice(client, "!r", undefined, recording);
    // Sent between the message box taking it and following it.
    const { subscribe } = recording;
    Object.assign(recording, {
      subscribe: (fn: () => void) => {
        recording.discard();
        return subscribe(fn);
      },
    });
    go("!r");
    finish(null);
    await settle();
    expect(screen.getByRole("textbox").closest<HTMLElement>(".composer")!.style.display).toBe("");
  });

  it("isn't lost when you leave again before it's back on screen", async () => {
    const { client, go } = setup();
    await press(RECORD);
    go("!other");
    await settle();
    // Back and away again in one go.
    const { flushSync } = await import("react-dom");
    act(() => {
      flushSync(() => go("!r"));
      flushSync(() => go("!other"));
    });
    await settle();
    expect(takeVoice(client, "!r")?.get().step).toBe("recorded");
  });

  it("isn't kept once it's sent out of sight", async () => {
    let finish = (_: string | null) => {};
    const { client } = setup();
    const recording = new VoiceRecording();
    await settle();
    void recording.send(() => new Promise((r) => (finish = r)));
    await settle();
    keepVoice(client, "!x", undefined, recording);
    finish(null);
    await settle();
    expect(recording.get().step).toBe("gone");
    expect(takeVoice(client, "!x")).toBeNull();
  });

  it("is kept when the app starts its client again before it's sent, and goes out as the same message", async () => {
    const { client, over, restart } = setup({ tracked: true });
    const echo = { status: "not_sent" };
    const cancelled = vi.fn();
    Object.assign(client, { cancelPendingEvent: cancelled });
    client.sendMessage.mockImplementationOnce(async () => Promise.reject(Object.assign(new Error("not fresh"), { event: echo })));
    await press(RECORD);
    await press("Send voice message");
    expect(screen.getByRole("alert").textContent).toContain("Couldn't send your voice message");
    // In one place only.
    expect(cancelled).toHaveBeenCalledExactlyOnceWith(echo);
    over();
    restart();
    await press("Send voice message");
    const ids = client.sendMessage.mock.calls.map((c) => c[3]);
    expect(ids).toHaveLength(2);
    expect(ids[0]).toBe(ids[1]);
    expect(screen.queryByRole("group", { name: "New voice message" })).toBeNull();
  });

  it("stops when something covers its controls, keeping what there is", async () => {
    setup();
    await press(RECORD);
    const over = document.createElement("div");
    let covering = false;
    const at = vi.fn(() => (covering ? over : screen.queryByRole("button", { name: "Stop recording" })));
    Object.assign(document, { elementFromPoint: at });
    try {
      await press("Stop recording");
      await press("Discard voice message");
      await press(RECORD);
      await act(async () => void (await new Promise((r) => setTimeout(r, 900))));
      expect(screen.getByRole("img", { name: "Recording" })).toBeTruthy();
      track.stop.mockClear();
      covering = true;
      await act(async () => void (await new Promise((r) => setTimeout(r, 900))));
      expect(track.stop).toHaveBeenCalled();
      expect(screen.getByRole("button", { name: "Play voice message" })).toBeTruthy();
    } finally {
      Reflect.deleteProperty(document, "elementFromPoint");
    }
  });

  it("stops when the room can't be sent to anymore", async () => {
    const { client, restart } = setup({ tracked: true });
    await press(RECORD);
    // The SDK fails to take in some of the room.
    const syncApi = { client };
    Object.assign(client, { syncApi });
    await act(async () => {
      await expect((SyncApi.prototype as unknown as { injectRoomEvents(room: object): Promise<void> }).injectRoomEvents.call(syncApi, { roomId: "!r" })).rejects.toThrow();
      client.emit(ClientEvent.Sync, SyncState.Syncing, SyncState.Syncing);
    });
    await settle();
    expect(track.stop).toHaveBeenCalled();
    expect(screen.queryByRole("group", { name: "New voice message" })).toBeNull();
    restart();
    expect(screen.getByRole("button", { name: "Play voice message" })).toBeTruthy();
  });

  it("is offered only with nothing typed, and where the browser can record", () => {
    setup();
    fireEvent.change(screen.getByRole("textbox"), { target: { value: "hi" } });
    expect(screen.queryByRole("button", { name: RECORD })).toBeNull();
    cleanup();
    vi.stubGlobal("MediaRecorder", undefined);
    setup();
    fireEvent.change(screen.getByRole("textbox"), { target: { value: "" } });
    expect(screen.queryByRole("button", { name: RECORD })).toBeNull();
  });
});

describe("a voice message in the timeline", () => {
  const body = (client: object) =>
    render(
      <ClientContext.Provider value={client as MatrixClient}>
        <VoiceBody source="mxc://hs/v" duration={65_000} waveform={[0, 1]} download={(compact) => <button>{compact ? "Download" : "Download file"}</button>} />
      </ClientContext.Provider>,
    );
  const client = () => ({ getUserId: () => "@me:hs", getAccessToken: () => "t", mxcUrlToHttp: () => "https://hs/v" });

  it("shows its length, and fetches nothing until Play is pressed", async () => {
    const fetched = vi.fn(async () => new Response("x", { headers: { "Content-Type": "audio/ogg" } }));
    const { container } = body({ ...client(), http: { authedFetch: fetched } });
    expect(screen.getByText("1:05")).toBeTruthy();
    expect(fetched).not.toHaveBeenCalled();
    expect(container.querySelector("audio")).toBeNull();
    // There whether or not it plays.
    expect(screen.getByRole("button", { name: "Download" })).toBeTruthy();
    await press("Play voice message");
    await vi.waitFor(() => expect(container.querySelector("audio")).toBeTruthy());
    expect(fetched).toHaveBeenCalledTimes(1);
    expect(screen.getByRole("button", { name: "Download" })).toBeTruthy();
  });
});
