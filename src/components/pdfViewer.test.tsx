import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import type { MatrixClient } from "matrix-js-sdk";
import { ClientContext } from "../matrix/hooks";
import { fromFrame } from "../pdf/protocol";
import { PdfViewer } from "./PdfViewer";
import index from "../../index.html?raw";

let served: () => Response;
const asked: string[] = [];

beforeEach(() => {
  asked.length = 0;
  served = () => new Response(new Uint8Array([1, 2, 3]));
  const blobs = new Map<string, Blob>();
  vi.spyOn(URL, "createObjectURL").mockImplementation((b) => {
    const url = `blob:${blobs.size}`;
    blobs.set(url, b as Blob);
    return url;
  });
  vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => {});
  vi.spyOn(globalThis, "fetch").mockImplementation(async (to) => (String(to).startsWith("blob:") ? new Response(new Uint8Array([1, 2, 3])) : new Response("worker code")));
});
afterEach(cleanup);

function open() {
  const client = {
    mxcUrlToHttp: (mxc: string) => `https://hs/${mxc.slice(6)}`,
    http: { authedFetch: async (url: string) => (asked.push(url), served()) },
  } as unknown as MatrixClient;
  const onClose = vi.fn();
  render(
    <ClientContext.Provider value={client}>
      <PdfViewer source="mxc://hs/doc" name="report.pdf" onClose={onClose} />
    </ClientContext.Provider>,
  );
  const frame = () => document.querySelector("iframe")!;
  const sent = vi.spyOn(frame().contentWindow!, "postMessage").mockImplementation(() => {});
  const say = (data: unknown, source: unknown = frame().contentWindow) => act(() => void window.dispatchEvent(new MessageEvent("message", { data, source: source as Window })));
  return { onClose, frame, sent, say };
}

describe("PdfViewer", () => {
  it("keeps the PDF in a frame without an origin or a network", () => {
    const { frame } = open();
    expect(frame().getAttribute("sandbox")).toBe("allow-scripts");
    const page = frame().getAttribute("srcdoc")!;
    expect(page).toContain("default-src 'none'");
    expect(page).not.toContain("connect-src");
    expect(page).toMatch(/script-src https?:\/\/[^ ]+\/pdf\/frame\.js 'wasm-unsafe-eval';/);
    expect(page).not.toContain("report");
  });

  it("hands over the PDF once the frame is ready, and shows where you are", async () => {
    const { sent, say } = open();
    await waitFor(() => expect(asked).toEqual(["https://hs/hs/doc"]));
    expect(sent).not.toHaveBeenCalled();
    say({ type: "ready" });
    await waitFor(() => expect(sent).toHaveBeenCalled());
    const [message] = sent.mock.calls[0] as unknown as [{ type: string; pdf: ArrayBuffer; worker: string }];
    expect(message).toMatchObject({ type: "open", worker: "worker code" });
    expect(message.pdf.byteLength).toBe(3);
    say({ type: "opened", pages: 12 });
    say({ type: "page", page: 5 });
    expect(screen.getByText("5 / 12")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Zoom in" }));
    expect(sent.mock.lastCall![0]).toEqual({ type: "zoom", zoom: 1.25 });
  });

  it("listens to its own frame only", () => {
    const { onClose, say } = open();
    say({ type: "opened", pages: 3 }, window);
    say({ type: "close" }, window);
    expect(screen.queryByText("1 / 3")).toBeNull();
    expect(onClose).not.toHaveBeenCalled();
    say({ type: "close" });
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("can't go elsewhere with what it reads", () => {
    expect(index).toMatch(/http-equiv="Content-Security-Policy" content="frame-src 'self'"/);
  });

  it("closes with Escape", () => {
    const { onClose } = open();
    fireEvent.keyDown(document.body, { key: "Escape" });
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("says why it can't show one, and still offers the download", () => {
    const { say } = open();
    say({ type: "failed", why: "password" });
    expect(screen.getByRole("alert").textContent).toContain("password");
    expect(screen.getByRole("button", { name: "Download" })).toBeTruthy();
  });

  it("doesn't load one that's too large, encrypted or not", async () => {
    served = () => new Response(new Uint8Array(1), { headers: { "Content-Length": String(200 * 1024 * 1024) } });
    open();
    await waitFor(() => expect(screen.getByRole("alert").textContent).toContain("too large"));
  });

  it("asks for the same files whatever the PDF, and does without the extras if it must", async () => {
    vi.mocked(fetch).mockImplementation(async (to) => {
      if (String(to).endsWith("extras.bin")) return { ok: true, arrayBuffer: () => Promise.reject(new Error("cut off")) } as unknown as Response;
      return String(to).startsWith("blob:") ? new Response(new Uint8Array([1, 2, 3])) : new Response("worker code");
    });
    const { sent, say } = open();
    say({ type: "ready" });
    await waitFor(() => expect(sent).toHaveBeenCalledTimes(2));
    expect(sent.mock.calls.map(([m]) => (m as { type: string }).type)).toEqual(["open", "extras"]);
    expect(sent.mock.lastCall![0]).toEqual({ type: "extras", data: null });
    const before = vi.mocked(fetch).mock.calls.length;
    say({ type: "need", file: "cmaps/UniGB-UCS2-H.bcmap" });
    expect(vi.mocked(fetch).mock.calls).toHaveLength(before);
  });

  it("doesn't wait for the extras forever", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      vi.mocked(fetch).mockImplementation(async (to, init) => {
        if (!String(to).endsWith("extras.bin")) return String(to).startsWith("blob:") ? new Response(new Uint8Array([1, 2, 3])) : new Response("worker code");
        // Its headers come, and the rest never does.
        const body = new Promise<ArrayBuffer>((_, reject) => init!.signal!.addEventListener("abort", () => reject(new Error("aborted"))));
        return { ok: true, arrayBuffer: () => body } as unknown as Response;
      });
      const { sent, say } = open();
      say({ type: "ready" });
      await act(async () => void (await vi.advanceTimersByTimeAsync(29_000)));
      expect(sent.mock.calls.map(([m]) => (m as { type: string }).type)).toEqual(["open"]);
      await act(async () => void (await vi.advanceTimersByTimeAsync(2000)));
      expect(sent.mock.lastCall![0]).toEqual({ type: "extras", data: null });
    } finally {
      vi.useRealTimers();
    }
  });

  it("gives up on a frame that doesn't start", () => {
    vi.useFakeTimers();
    try {
      const { frame } = open();
      fireEvent.load(frame());
      act(() => void vi.advanceTimersByTime(5000));
      expect(screen.getByRole("button", { name: "Try again" })).toBeTruthy();
      expect(screen.getByRole("button", { name: "Download" })).toBeTruthy();
    } finally {
      vi.useRealTimers();
    }
  });

  it("hears a frame that's ready as soon as it's there", () => {
    vi.useFakeTimers();
    try {
      const heard = vi.spyOn(window, "addEventListener");
      const { frame, say } = open();
      expect(heard.mock.calls.some(([type]) => type === "message")).toBe(true);
      say({ type: "ready" });
      fireEvent.load(frame());
      act(() => void vi.advanceTimersByTime(5000));
      expect(screen.queryByRole("alert")).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });

  it("keeps saying a PDF is too large when the frame doesn't start either", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      served = () => new Response(new Uint8Array(1), { headers: { "Content-Length": String(200 * 1024 * 1024) } });
      const { frame } = open();
      fireEvent.load(frame());
      await act(async () => void (await vi.advanceTimersByTimeAsync(5000)));
      expect(screen.getByRole("alert").textContent).toContain("too large");
    } finally {
      vi.useRealTimers();
    }
  });

  it("tries again after a failed load", async () => {
    served = () => new Response("", { status: 500 });
    open();
    const again = await screen.findByRole("button", { name: "Try again" });
    fireEvent.click(again);
    await waitFor(() => expect(asked).toHaveLength(2));
  });
});

describe("fromFrame", () => {
  it("takes only what makes sense", () => {
    for (const junk of [null, "ready", {}, { type: "opened" }, { type: "opened", pages: 0 }, { type: "page", page: "1" }, { type: "page", page: 1.5 }, { type: "other" }]) expect(fromFrame(junk)).toBeNull();
    expect(fromFrame({ type: "failed", why: "<b>" })).toEqual({ type: "failed", why: "damaged" });
  });
});
