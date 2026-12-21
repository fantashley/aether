import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { MatrixClient } from "matrix-js-sdk";
import { decryptAttachment, encryptAttachment } from "matrix-encrypt-attachment";
import {
  MediaTooLargeError,
  cacheKey,
  canCopyImages,
  copyImageMxc,
  disposeMedia,
  downloadMxc,
  encryptedFileOf,
  readLimited,
  uploadEncryptedFile,
  type EncryptedFile,
} from "./media";

const plaintext = new TextEncoder().encode("hello, encrypted world");

async function encrypted(): Promise<{ data: ArrayBuffer; file: EncryptedFile }> {
  const { data, info } = await encryptAttachment(plaintext.buffer.slice(0));
  return { data, file: { ...info, url: "mxc://hs.example.org/abc", hashes: { sha256: info.hashes!.sha256! } } };
}

function clientServing(body: ArrayBuffer) {
  const authedRequest = vi.fn(async (..._a: unknown[]) => ({ content_uri: "mxc://hs.example.org/up" }));
  const client = {
    mxcUrlToHttp: (mxc: string) => `https://hs.example.org/media/${mxc.slice(6)}`,
    http: {
      authedFetch: vi.fn(async () => new Response(body.slice(0))),
      authedRequest,
    },
  } as unknown as MatrixClient;
  return { client, authedRequest };
}

// downloadMxc hands the blob to an <a download>: capture it instead.
let blobs: Blob[] = [];
beforeEach(() => {
  blobs = [];
  vi.spyOn(URL, "createObjectURL").mockImplementation((b) => (blobs.push(b as Blob), `blob:${blobs.length}`));
  vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => {});
  vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(() => {});
});
afterEach(() => vi.restoreAllMocks());

describe("encrypted attachment descriptors", () => {
  it("takes a complete v2 descriptor, and nothing less", async () => {
    const { file } = await encrypted();
    expect(encryptedFileOf(file)).toMatchObject({ url: file.url, iv: file.iv, hashes: file.hashes });
    expect(encryptedFileOf({ ...file, hashes: {} })).toBeNull();
    expect(encryptedFileOf({ ...file, url: "https://evil.example/x" })).toBeNull();
    expect(encryptedFileOf({ ...file, v: "v9" })).toBeNull();
    expect(encryptedFileOf({ ...file, key: { ...file.key, alg: "A128CBC" } })).toBeNull();
    expect(encryptedFileOf("nope")).toBeNull();
  });
});

describe("downloading an encrypted attachment", () => {
  it("decrypts it, as an inert download", async () => {
    const { data, file } = await encrypted();
    const { client } = clientServing(data);
    await downloadMxc(client, { file, mimetype: "text/html" }, "page.html");
    expect(blobs).toHaveLength(1);
    expect(blobs[0].type).toBe("application/octet-stream");
    expect(Array.from(new Uint8Array(await blobs[0].arrayBuffer()))).toEqual(Array.from(plaintext));
    disposeMedia(client);
  });

  it("refuses ciphertext whose hash doesn't match", async () => {
    const { data, file } = await encrypted();
    const tampered = new Uint8Array(data.slice(0));
    tampered[0] ^= 1;
    const { client } = clientServing(tampered.buffer);
    await expect(downloadMxc(client, { file }, "x")).rejects.toThrow(/SHA-256/);
    expect(blobs).toHaveLength(0);
    disposeMedia(client);
  });

  it("keeps two files at one address apart (cached by descriptor)", async () => {
    const a = await encrypted();
    const b = await encrypted();
    const { client } = clientServing(a.data);
    await downloadMxc(client, { file: a.file }, "a");
    // Same URL, different key: not served from a's cache entry (and b's hash won't match a's bytes).
    await expect(downloadMxc(client, { file: { ...b.file, url: a.file.url } }, "b")).rejects.toThrow(/SHA-256/);
    disposeMedia(client);
  });
});

describe("uploading in an encrypted room", () => {
  it("uploads only ciphertext, untyped and unnamed, that the returned descriptor decrypts", async () => {
    const { client, authedRequest } = clientServing(new ArrayBuffer(0));
    const file = new File([plaintext], "secret-plans.txt", { type: "text/plain" });
    const desc = await uploadEncryptedFile(client, file);

    const [, path, query, body, opts] = authedRequest.mock.calls[0] as [unknown, string, object, Blob, { headers: Record<string, string> }];
    expect(path).toBe("/upload");
    expect(query).toEqual({});
    expect(opts.headers["Content-Type"]).toBe("application/octet-stream");
    const sent = new Uint8Array(await body.arrayBuffer());
    expect(Array.from(sent)).not.toEqual(Array.from(plaintext));
    expect(desc.url).toBe("mxc://hs.example.org/up");
    expect(encryptedFileOf(desc)).not.toBeNull();
    expect(Array.from(new Uint8Array(await decryptAttachment(sent.buffer, desc)))).toEqual(Array.from(plaintext));
  });
});

describe("untrusted sources", () => {
  it("rejects malformed objects without reading into them", async () => {
    const { client } = clientServing(new ArrayBuffer(0));
    for (const bad of [{ file: null }, { file: {} }, { file: "mxc://a/b" }, { file: { url: 7 } }]) {
      await expect(downloadMxc(client, bad, "x")).rejects.toThrow(/can't be downloaded/);
    }
    expect(client.http.authedFetch).not.toHaveBeenCalled();
    disposeMedia(client);
  });
});

describe("cache keys", () => {
  it("can't be made to collide by moving text between fields", async () => {
    const { file } = await encrypted();
    const H = file.hashes.sha256;
    const a = cacheKey("image", "u", { file, mimetype: "image/png; charset=utf-8" }, undefined);
    const b = cacheKey("image", "u", { file: { ...file, hashes: { sha256: `${H} image/png;` } }, mimetype: "charset=utf-8" }, undefined);
    expect(a).not.toBe(b);
    expect(cacheKey("image", "u", { file: { ...file, v: "v1" } }, undefined)).not.toBe(cacheKey("image", "u", { file }, undefined));
    expect(cacheKey("image", "u", "mxc://a/b", 10)).not.toBe(cacheKey("image", "u", "mxc://a/b", undefined));
  });
});

describe("bounded reads", () => {
  const body = (n: number, headers: Record<string, string> = {}) =>
    new Response(
      new ReadableStream({
        start(c) {
          for (let i = 0; i < n; i += 1000) c.enqueue(new Uint8Array(Math.min(1000, n - i)));
          c.close();
        },
      }),
      { headers },
    );

  it("stops once the body passes the limit, whatever Content-Length says", async () => {
    await expect(readLimited(body(5000, { "content-length": "10" }), 2500)).rejects.toBeInstanceOf(MediaTooLargeError);
    await expect(readLimited(body(5000), 2500)).rejects.toBeInstanceOf(MediaTooLargeError);
  });

  it("refuses up front when Content-Length is over the limit, and stops the download", async () => {
    const res = body(10, { "content-length": "9999" });
    const cancel = vi.spyOn(res.body!, "cancel");
    await expect(readLimited(res, 100)).rejects.toBeInstanceOf(MediaTooLargeError);
    expect(cancel).toHaveBeenCalled();
  });

  it("reads a body within the limit, and anything without one", async () => {
    expect((await readLimited(body(2500), 2500)).byteLength).toBe(2500);
    expect((await readLimited(body(9000), undefined)).byteLength).toBe(9000);
  });
});

describe("copying an image", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("refuses where the browser can't put images on the clipboard", async () => {
    vi.stubGlobal("ClipboardItem", undefined);
    expect(canCopyImages()).toBe(false);
    const { client } = clientServing(new ArrayBuffer(0));
    await expect(copyImageMxc(client, "mxc://hs.example.org/img")).rejects.toThrow();
  });

  it("writes to the clipboard at once, with the PNG to follow", async () => {
    const items: Record<string, unknown>[] = [];
    vi.stubGlobal(
      "ClipboardItem",
      class {
        constructor(data: Record<string, unknown>) {
          items.push(data);
        }
      },
    );
    const write = vi.fn(async () => {});
    vi.stubGlobal("navigator", { ...navigator, clipboard: { write } });
    expect(canCopyImages()).toBe(true);
    const { client } = clientServing(new ArrayBuffer(0));
    const done = copyImageMxc(client, "mxc://hs.example.org/img");
    // Still within the tap: Safari only lets the clipboard be written then.
    expect(write).toHaveBeenCalledTimes(1);
    expect(Object.keys(items[0])).toEqual(["image/png"]);
    expect(items[0]["image/png"]).toBeInstanceOf(Promise);
    (items[0]["image/png"] as Promise<Blob>).catch(() => {}); // jsdom can't decode it
    await done;
  });
});
