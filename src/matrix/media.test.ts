import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { MatrixClient } from "matrix-js-sdk";
import { decryptAttachment, encryptAttachment } from "matrix-encrypt-attachment";
import { disposeMedia, downloadMxc, encryptedFileOf, uploadEncryptedFile, type EncryptedFile } from "./media";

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
