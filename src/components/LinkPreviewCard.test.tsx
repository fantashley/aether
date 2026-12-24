import { afterEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { EventStatus, MatrixEvent, type MatrixClient, type Room } from "matrix-js-sdk";
import { ClientContext } from "../matrix/hooks";
import { AppearanceProvider } from "../theme/appearance";
import { LinkPreviewCard } from "./LinkPreviewCard";

vi.mock("../matrix/media", () => ({ useMxcUrl: (_c: unknown, mxc: unknown) => (typeof mxc === "string" ? `blob:${mxc}` : null) }));

afterEach(() => {
  cleanup();
  localStorage.clear();
});

const OG = { "og:title": "Example", "og:description": "An example page", "og:image": "mxc://hs/i" };

function show({
  body = "look https://example.org/page",
  encrypted = false,
  id = "$e",
  answer = async () => OG as Record<string, unknown>,
  provider = false,
  msgtype = "m.text" as unknown,
  edit,
}: {
  body?: string;
  encrypted?: boolean;
  id?: string;
  answer?: () => Promise<Record<string, unknown>>;
  provider?: boolean;
  msgtype?: unknown;
  edit?: (e: MatrixEvent) => void;
} = {}) {
  const getUrlPreview = vi.fn(answer);
  const client = { getUrlPreview, getUserId: () => "@me:hs", getAccountData: () => undefined, on: () => {}, off: () => {} } as unknown as MatrixClient;
  const room = { hasEncryptionStateEvent: () => encrypted, getAccountData: () => undefined } as unknown as Room;
  const event = new MatrixEvent({ type: "m.room.message", event_id: id, sender: "@a:hs", origin_server_ts: 1_000_000, content: { msgtype: msgtype as string, body } });
  edit?.(event);
  const card = <LinkPreviewCard room={room} event={event} />;
  render(<ClientContext.Provider value={client}>{provider ? <AppearanceProvider>{card}</AppearanceProvider> : card}</ClientContext.Provider>);
  return { getUrlPreview };
}
const settle = () => act(async () => {});

describe("a link preview", () => {
  it("shows the page's title, description, site and image under the message, linking to it", async () => {
    const { getUrlPreview } = show();
    await settle();
    expect(getUrlPreview).toHaveBeenCalledWith("https://example.org/page", 1_000_000);
    const link = screen.getByRole("link");
    expect(link.getAttribute("href")).toBe("https://example.org/page");
    expect(link.getAttribute("target")).toBe("_blank");
    expect(link.getAttribute("rel")).toContain("noopener");
    expect(link.textContent).toContain("example.org");
    expect(link.textContent).toContain("Example");
    expect(link.textContent).toContain("An example page");
    expect(link.querySelector("img")!.getAttribute("src")).toBe("blob:mxc://hs/i");
  });

  it("never asks the server in an encrypted room", async () => {
    const { getUrlPreview } = show({ encrypted: true });
    await settle();
    expect(getUrlPreview).not.toHaveBeenCalled();
    expect(screen.queryByRole("link")).toBeNull();
  });

  it("isn't asked for a message not yet sent, or one with no link", async () => {
    const local = show({ id: "~local" });
    await settle();
    expect(local.getUrlPreview).not.toHaveBeenCalled();
    cleanup();
    const plain = show({ body: "no link" });
    await settle();
    expect(plain.getUrlPreview).not.toHaveBeenCalled();
  });

  it("shows nothing when the server can't preview it", async () => {
    show({ answer: async () => Promise.reject(new Error("no")) });
    await settle();
    expect(screen.queryByRole("link")).toBeNull();
  });

  it("can go without its picture, which can be shown again", async () => {
    show();
    await settle();
    fireEvent.click(screen.getByRole("button", { name: "Hide picture" }));
    expect(screen.getByRole("link").querySelector("img")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Show picture" }));
    expect(screen.getByRole("link").querySelector("img")).toBeTruthy();
  });

  it("hides for good when you hide it", async () => {
    show();
    await settle();
    fireEvent.click(screen.getByRole("button", { name: "Hide link preview" }));
    expect(screen.queryByRole("link")).toBeNull();
    cleanup();
    const { getUrlPreview } = show();
    await settle();
    expect(getUrlPreview).not.toHaveBeenCalled();
  });

  describe("an edited message", () => {
    const editOf = (opts: { id?: string; status?: EventStatus; encrypted?: boolean; redacted?: boolean } = {}) => (original: MatrixEvent) => {
      const e = new MatrixEvent({
        type: "m.room.message",
        event_id: opts.id ?? "$edit",
        sender: "@a:hs",
        origin_server_ts: 2_000_000,
        content: {
          msgtype: "m.text",
          body: "* https://secret.example",
          "m.new_content": { msgtype: "m.text", body: "https://secret.example" },
          "m.relates_to": { rel_type: "m.replace", event_id: "$e" },
        },
      });
      if (opts.status) e.setStatus(opts.status);
      if (opts.encrypted) vi.spyOn(e, "isEncrypted").mockReturnValue(true);
      if (opts.redacted) vi.spyOn(e, "isRedacted").mockReturnValue(true);
      original.makeReplaced(e);
    };

    it("previews the edit's link once the edit is sent", async () => {
      const { getUrlPreview } = show({ body: "no link yet", edit: editOf() });
      await settle();
      expect(getUrlPreview).toHaveBeenCalledWith("https://secret.example/", 1_000_000);
    });

    it("never asks when an edit of the edit is encrypted, however deep", async () => {
      const chained = (original: MatrixEvent) => {
        editOf()(original);
        const first = original.replacingEvent()!;
        const second = new MatrixEvent({
          type: "m.room.message",
          event_id: "$edit2",
          sender: "@a:hs",
          origin_server_ts: 3_000_000,
          content: {
            msgtype: "m.text",
            body: "* x",
            "m.new_content": { msgtype: "m.text", body: "x", "m.new_content": { msgtype: "m.text", body: "https://deeper.example" } },
            "m.relates_to": { rel_type: "m.replace", event_id: "$edit" },
          },
        });
        vi.spyOn(second, "isEncrypted").mockReturnValue(true);
        first.makeReplaced(second);
      };
      const { getUrlPreview } = show({ body: "no link", edit: chained });
      await settle();
      expect(getUrlPreview).not.toHaveBeenCalled();
    });

    it("never asks about an edit chain that loops", async () => {
      const looped = (original: MatrixEvent) => {
        editOf()(original);
        const first = original.replacingEvent()!;
        vi.spyOn(first, "replacingEvent").mockReturnValue(first);
      };
      const { getUrlPreview } = show({ body: "https://plain.example", edit: looped });
      await settle();
      expect(getUrlPreview).not.toHaveBeenCalled();
    });

    it("never asks about an encrypted, unsent, local or deleted edit", async () => {
      for (const opts of [{ encrypted: true }, { status: EventStatus.SENDING }, { status: EventStatus.NOT_SENT }, { id: "~local" }, { redacted: true }]) {
        const { getUrlPreview } = show({ body: "no link", edit: editOf(opts) });
        await settle();
        expect(getUrlPreview, JSON.stringify(opts)).not.toHaveBeenCalled();
        cleanup();
      }
    });
  });

  it("copes with a message whose type isn't text, or isn't even a string", async () => {
    for (const msgtype of [{ toString: null }, 7, "m.image"]) {
      const { getUrlPreview } = show({ msgtype });
      await settle();
      expect(getUrlPreview).not.toHaveBeenCalled();
      cleanup();
    }
  });

  it("isn't asked for when previews are turned off", async () => {
    localStorage.setItem("aether.appearance", JSON.stringify({ linkPreviews: false }));
    const { getUrlPreview } = show({ provider: true });
    await settle();
    expect(getUrlPreview).not.toHaveBeenCalled();
  });
});
