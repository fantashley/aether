import { afterEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { EventStatus, MatrixEvent, type MatrixClient, type Room } from "matrix-js-sdk";
import { ClientContext } from "../matrix/hooks";
import { AppearanceProvider } from "../theme/appearance";
import { LinkPreviewCard } from "./LinkPreviewCard";

vi.mock("../matrix/media", async (original) => ({
  ...(await original<object>()),
  useMxcMedia: (_c: unknown, mxc: unknown) => ({ url: typeof mxc === "string" ? `blob:${mxc}` : mxc ? `blob:decrypted ${(mxc as { file: { url: string } }).file.url}` : null }),
}));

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
  previews,
}: {
  body?: string;
  encrypted?: boolean;
  id?: string;
  answer?: () => Promise<Record<string, unknown>>;
  provider?: boolean;
  msgtype?: unknown;
  edit?: (e: MatrixEvent) => void;
  previews?: unknown;
} = {}) {
  const getUrlPreview = vi.fn(answer);
  const client = { getUrlPreview, getUserId: () => "@me:hs", getAccountData: () => undefined, on: () => {}, off: () => {} } as unknown as MatrixClient;
  const room = { hasEncryptionStateEvent: () => encrypted, getAccountData: () => undefined } as unknown as Room;
  const event = new MatrixEvent({ type: "m.room.message", event_id: id, sender: "@a:hs", origin_server_ts: 1_000_000, content: { msgtype: msgtype as string, body, ...(previews !== undefined && { "m.url_previews": previews }) } });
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

  describe("that comes with the message", () => {
    const file = { url: "mxc://hs/secret", v: "v2", iv: "i", hashes: { sha256: "h" }, key: { kty: "oct", alg: "A256CTR", k: "k", key_ops: ["encrypt", "decrypt"], ext: true } };
    const sent = { "matrix:matched_url": "https://example.org/page", "og:title": "Sent along", "og:site_name": "Your Bank", "matrix:image:encrypted": file, "og:image:type": "image/png" };

    it("is shown in an encrypted room, without asking anyone, under the link's real site", async () => {
      const { getUrlPreview } = show({ encrypted: true, previews: [sent] });
      await settle();
      const link = screen.getByRole("link");
      expect(link.textContent).toBe("example.orgSent along");
      expect(link.getAttribute("href")).toBe("https://example.org/page");
      expect(link.querySelector("img")!.getAttribute("src")).toBe("blob:decrypted mxc://hs/secret");
      expect(getUrlPreview).not.toHaveBeenCalled();
    });

    it("isn't asked for in an encrypted room when only the link came", async () => {
      const { getUrlPreview } = show({ encrypted: true, previews: [{ "matrix:matched_url": "https://example.org/page" }] });
      await settle();
      expect(getUrlPreview).not.toHaveBeenCalled();
      expect(screen.queryByRole("link")).toBeNull();
    });

    it("isn't believed in an unencrypted room: the server is asked, about links the sender listed", async () => {
      const { getUrlPreview } = show({ previews: [sent] });
      await settle();
      expect(getUrlPreview).toHaveBeenCalledWith("https://example.org/page", 1_000_000);
      expect(screen.getByRole("link").textContent).not.toContain("Sent along");
      cleanup();
      const none = show({ previews: [] });
      await settle();
      expect(none.getUrlPreview).not.toHaveBeenCalled();
    });

    it("is only taken from what was encrypted, never from around it", async () => {
      const content = { msgtype: "m.text", body: "https://example.org/page", "m.url_previews": [sent] };
      const encrypted = (id: string, more: object = {}) => new MatrixEvent({ type: "m.room.encrypted", event_id: id, sender: "@a:hs", origin_server_ts: 1, content: { algorithm: "m.megolm.v1.aes-sha2", ciphertext: "x", ...content, ...more } });
      const decrypt = (e: MatrixEvent, clear: object) => e.attemptDecryption({ decryptEvent: async () => ({ clearEvent: { type: "m.room.message", content: clear } }) } as never);
      const card = (event: MatrixEvent) => {
        const client = { getUserId: () => "@me:hs", getAccountData: () => undefined, on: () => {}, off: () => {} } as unknown as MatrixClient;
        const room = { hasEncryptionStateEvent: () => true, getAccountData: () => undefined } as unknown as Room;
        render(<ClientContext.Provider value={client}>{<LinkPreviewCard room={room} event={event} />}</ClientContext.Provider>);
        const shown = !!screen.queryByRole("link");
        cleanup();
        return shown;
      };
      const event = encrypted("$enc");
      expect(card(event)).toBe(false);
      await decrypt(event, { msgtype: "m.text", body: "https://example.org/page" });
      expect(card(event)).toBe(false);
      const real = encrypted("$real");
      await decrypt(real, content);
      expect(card(real)).toBe(true);
      const failed = encrypted("$failed");
      await failed.attemptDecryption({ decryptEvent: async () => Promise.reject(new Error("no key")) } as never);
      expect(card(failed)).toBe(false);
      // An edit not decrypted yet.
      real.makeReplaced(encrypted("$edit", { "m.new_content": content, "m.relates_to": { rel_type: "m.replace", event_id: "$real" } }));
      expect(card(real)).toBe(false);
    });

    it("goes when you turn previews off", async () => {
      localStorage.setItem("aether.appearance", JSON.stringify({ linkPreviews: false }));
      show({ encrypted: true, previews: [sent], provider: true });
      await settle();
      expect(screen.queryByRole("link")).toBeNull();
    });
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
