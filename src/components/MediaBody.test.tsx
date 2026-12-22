import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import type { MatrixClient } from "matrix-js-sdk";
import { encryptAttachment } from "matrix-encrypt-attachment";
import { ClientContext } from "../matrix/hooks";
import { mediaInfo, mediaKindOf } from "../matrix/playable";
import type { EncryptedFile, MediaSource } from "../matrix/media";
import { MediaBody } from "./MediaBody";

let blobs: Blob[] = [];
beforeEach(() => {
  blobs = [];
  vi.spyOn(URL, "createObjectURL").mockImplementation((b) => (blobs.push(b as Blob), `blob:${blobs.length}`));
  vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => {});
});
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

function show(source: MediaSource, body: ArrayBuffer | string, type = "", kind: "video" | "audio" = "video", poster: MediaSource | null = null) {
  const authedFetch = vi.fn(async () => new Response(body, { headers: { "content-type": type } }));
  const client = { mxcUrlToHttp: (m: string) => `https://hs/${m.slice(6)}`, http: { authedFetch } } as unknown as MatrixClient;
  const ui = (s: MediaSource) => (
    <ClientContext.Provider value={client}>
      <MediaBody kind={kind} name="clip" source={s} poster={poster} download={<button>Download</button>} />
    </ClientContext.Provider>
  );
  const { rerender } = render(ui(source));
  return Object.assign(authedFetch, { edit: (s: MediaSource) => rerender(ui(s)) });
}
const play = () => fireEvent.click(screen.getByRole("button", { name: "Play clip" }));

describe("playing a message", () => {
  it("fetches nothing until Play is pressed, then plays it", async () => {
    const fetched = show("mxc://hs/a", "data", "video/mp4; codecs=avc1");
    expect(fetched).not.toHaveBeenCalled();
    play();
    await waitFor(() => expect(document.querySelector("video")?.getAttribute("src")).toBe("blob:1"));
    expect(blobs[0].type).toBe("video/mp4");
    expect(screen.getByText("Download")).toBeTruthy();
  });

  it("shows a still before Play, but never fetches the video itself for one", async () => {
    const { info } = await encryptAttachment(new ArrayBuffer(4));
    const file = { ...info, url: "mxc://hs/a" } as EncryptedFile;
    expect(show({ file, mimetype: "video/mp4" }, "x", "", "video", { file, mimetype: "image/png" })).not.toHaveBeenCalled();
    cleanup();
    show("mxc://hs/a", "pic", "image/png", "video", "mxc://hs/still");
    await waitFor(() => expect(document.querySelector(".msg-play img")).toBeTruthy());
  });

  it("asks for Play again when an edit changes the file, not when it changes the words", async () => {
    const fetched = show("mxc://hs/a", "data", "video/mp4");
    play();
    await waitFor(() => expect(document.querySelector("video")).toBeTruthy());
    fetched.edit("mxc://hs/a");
    expect(document.querySelector("video")).toBeTruthy();
    fetched.edit("mxc://hs/b");
    expect(document.querySelector("video")).toBeNull();
    expect(screen.getByRole("button", { name: "Play clip" })).toBeTruthy();
    expect(fetched).toHaveBeenCalledTimes(1);
    // Not even when it's changed back.
    fetched.edit("mxc://hs/a");
    expect(document.querySelector("video")).toBeNull();
  });

  it("decrypts an encrypted one", async () => {
    const plain = new TextEncoder().encode("sound");
    const { data, info } = await encryptAttachment(plain.buffer.slice(0));
    show({ file: { ...info, url: "mxc://hs/a" } as EncryptedFile, mimetype: "audio/ogg" }, data, "application/octet-stream", "audio");
    play();
    await waitFor(() => expect(document.querySelector("audio")).toBeTruthy());
    expect(blobs[0].type).toBe("audio/ogg");
    expect(blobs[0].size).toBe(plain.length);
  });

  it("never makes a page of something that only claims to be a video", async () => {
    show("mxc://hs/a", "<script>", "text/html");
    play();
    await waitFor(() => expect(screen.getByRole("alert").textContent).toMatch(/can't be played here/));
    expect(blobs).toEqual([]);
    expect(screen.getByText("Download")).toBeTruthy();
  });

  it("says so if the browser can't play it, and can try again", async () => {
    const fetched = show("mxc://hs/a", "data", "video/mp4");
    play();
    await waitFor(() => expect(document.querySelector("video")).toBeTruthy());
    fireEvent.error(document.querySelector("video")!);
    fireEvent.click(screen.getByText("Try again"));
    await waitFor(() => expect(document.querySelector("video")).toBeTruthy());
    expect(fetched).toHaveBeenCalledTimes(2);
  });
});

it("tells a .webm with only sound from a video, but not a video this browser can't decode", async () => {
  const create = document.createElement.bind(document);
  const probe = (type: string, videoWidth: number) => {
    const el = Object.assign(create("div"), { videoWidth, videoHeight: videoWidth, duration: 2 }) as unknown as HTMLVideoElement;
    vi.spyOn(document, "createElement").mockReturnValueOnce(el);
    const info = mediaInfo(new File(["x"], "clip", { type }));
    el.onloadedmetadata!(new Event("loadedmetadata"));
    return info;
  };
  expect(await probe("video/webm", 0)).toEqual({ audioOnly: true, duration: 2000 });
  expect(await probe("video/webm", 64)).toEqual({ duration: 2000, w: 64, h: 64 });
  expect(await probe("video/mp4", 0)).toEqual({ duration: 2000 });
});

it("tells videos and audio by type", () => {
  expect(["video/mp4", "Audio/OGG", "image/png", "text/video/x", undefined, 3].map(mediaKindOf)).toEqual(["video", "audio", null, null, null, null]);
});
