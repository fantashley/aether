import { describe, expect, it } from "vitest";
import { cleanPhoto } from "./cleanPhoto";

const text = (s: string) => Array.from(s, (c) => c.charCodeAt(0));
const u32 = (n: number) => [n >>> 24, (n >> 16) & 255, (n >> 8) & 255, n & 255];
const le32 = (n: number) => u32(n).reverse();
/** Exif as a camera writes it: which way up, and a maker's name. */
const tiff = (turn: number) => [...text("II*\0"), 8, 0, 0, 0, 2, 0, 0x0f, 1, 2, 0, 6, 0, 0, 0, 38, 0, 0, 0, 0x12, 1, 3, 0, 1, 0, 0, 0, turn, 0, 0, 0, 0, 0, 0, 0, ...text("SECRET")];
const onlyTurn = (turn: number) => [...text("II*\0"), 8, 0, 0, 0, 1, 0, 0x12, 1, 3, 0, 1, 0, 0, 0, turn, 0, 0, 0, 0, 0, 0, 0];

/**
 * A color profile: who made it (as a text, inside a list of profiles, as
 * numbers in a part of an app's own, and after and between the parts), and a
 * curve.
 */
const profile = (named: boolean) => {
  const by = (n: number) => (named ? [...text("SECRET"), ...Array(n - 6).fill(9)] : Array(n).fill(0));
  const parts: [string, number[]][] = [
    ["cprt", [...text("text"), ...(named ? [0, 0, 0, 0] : []), ...by(named ? 6 : 10)]],
    ["desc", [...text("mluc\0\0\0\0"), 0, 0, 0, named ? 1 : 0, 0, 0, 0, 12, ...by(12)]],
    ["psid", [...text(named ? "psid" : "text"), ...by(20)]],
    ["GPS ", [...text(named ? "sf32" : "text"), ...by(12)]],
    ["rXYZ", [...text("XYZ \0\0\0\0"), ...Array(12).fill(7), ...by(8)]],
    ["rTRC", [...text("curv\0\0\0\0"), 0, 0, 0, 1, 2, 3, ...by(6)]],
  ];
  const head = [...Array(4).fill(1), ...Array(4).fill(named ? 9 : 0), ...Array(4).fill(1), ...text("mntrRGB XYZ "), ...by(12), ...text("acsp"), ...Array(8).fill(2), ...by(8), ...Array(24).fill(3), ...by(48)];
  let at = 132 + parts.length * 12;
  const table: number[] = [];
  const all: number[] = [];
  for (const [name, data] of parts) {
    table.push(...text(name), ...u32(at), ...u32(data.length));
    all.push(...data, ...by(6));
    at += data.length + 6;
  }
  return [...head, ...u32(parts.length), ...table, ...all];
};
const named = profile(true);
const plain = profile(false);

const clean = async (bytes: number[], type = "", name = "p") => {
  const file = new File([new Uint8Array(bytes)], name, { type, lastModified: 5 });
  const { file: out, mayTell, lostHdr } = await cleanPhoto(file);
  return { bytes: [...new Uint8Array(await out.arrayBuffer())], same: out === file, mayTell, lostHdr, out };
};
const untouched = { same: true, mayTell: true };

describe("a JPEG", () => {
  const segment = (kind: number, data: number[]) => [0xff, kind, (data.length + 2) >> 8, (data.length + 2) & 255, ...data];
  const start = [0xff, 0xd8];
  const jfif = segment(0xe0, [...text("JFIF\0"), 1, 1, 0, 0, 1, 0, 1, 0, 0]);
  const color = (p: number[]) => [2, 1].flatMap((n) => segment(0xe2, [...text("ICC_PROFILE\0"), n, 2, ...(n === 1 ? p.slice(0, 180) : p.slice(180))]));
  const exif = (t: number[]) => segment(0xe1, [...text("Exif\0\0"), ...t]);
  // Picture data with an escaped FF and a restart marker, then another scan.
  const scans = [...segment(0xdb, [1, 2]), ...segment(0xc0, [8]), ...segment(0xda, [3]), 9, 0xff, 0, 0xff, 0xd0, 8, ...segment(0xc4, [4]), ...segment(0xda, [5]), 7];
  const end = [0xff, 0xd9];
  const details = [...exif(tiff(6)), ...segment(0xe1, text("http://ns.adobe.com/xap/1.0/\0SECRET")), ...segment(0xed, text("SECRET")), ...segment(0xfe, text("SECRET"))];

  it("loses its details, keeping the picture, its colors and which way up it goes", async () => {
    const second = [...start, ...details, ...scans, ...end];
    const got = await clean([...start, ...jfif, ...details, ...color(named), ...scans, ...end, ...second], "image/jpeg");
    expect(got.bytes).toEqual([...start, ...jfif, ...exif(onlyTurn(6)), ...color(plain), ...scans, ...end]);
    expect(got).toMatchObject({ mayTell: false, lostHdr: false, same: false });
    expect([got.out.name, got.out.type, got.out.lastModified]).toEqual(["p", "image/jpeg", 5]);
  });

  it("is left alone with nothing to take out", async () => {
    expect(await clean([...start, ...jfif, ...color(plain), ...scans, ...end])).toMatchObject({ same: true, mayTell: false });
  });

  it("goes the way up that its first Exif says", async () => {
    const got = await clean([...start, ...exif(tiff(1)), ...exif(tiff(6)), ...scans, ...end]);
    expect(got.bytes).toEqual([...start, ...scans, ...end]);
  });

  it("drops the small copy a header can hold", async () => {
    const got = await clean([...start, ...segment(0xe0, [...text("JFIF\0"), 1, 1, 0, 0, 1, 0, 1, 1, 1, 50, 50, 50]), ...scans, ...end]);
    expect(got.bytes).toEqual([...start, ...jfif, ...scans, ...end]);
  });

  it("says when it was HDR", async () => {
    const gain = segment(0xe1, text('http://ns.adobe.com/xap/1.0/\0<x hdrgm:Version="1.0"/>'));
    expect(await clean([...start, ...gain, ...scans, ...end])).toMatchObject({ mayTell: false, lostHdr: true });
    expect(await clean([...start, ...scans, ...end, ...start, ...gain, ...scans, ...end])).toMatchObject({ mayTell: false, lostHdr: true });
  });

  it("is left as it is when it isn't put together right", async () => {
    const bad = [
      [...start, 0xff, 0xe1, 0xff, 0xff, 1],
      [...start, ...details, ...scans], // No end.
      [...start, ...details, ...end], // No picture.
      [...start, ...exif([...text("II?\0"), ...tiff(6).slice(4)]), ...scans, ...end],
      [...start, ...exif(tiff(6).map((x, i) => (i === 24 ? 4 : x))), ...scans, ...end], // Not a short number.
      [...start, ...exif(tiff(6).slice(0, 32)), ...scans, ...end], // Part of an entry.
      [...start, ...segment(0xda, [3]), 9, ...end], // No size.
      [...start, ...segment(0xe2, [...text("ICC_PROFILE\0"), 1, 1, 9]), ...scans, ...end],
    ];
    for (const b of bad) expect(await clean(b)).toMatchObject(untouched);
  });
});

describe("a PNG", () => {
  const crc = (b: number[]) => {
    let c = ~0;
    for (const x of b) {
      c ^= x;
      for (let i = 0; i < 8; i++) c = (c >>> 1) ^ (c & 1 ? 0xedb88320 : 0);
    }
    return u32(~c >>> 0);
  };
  const chunk = (kind: string, data: number[]) => [...u32(data.length), ...text(kind), ...data, ...crc([...text(kind), ...data])];
  const pack = async (b: number[], stream: CompressionStream | DecompressionStream) => {
    const w = stream.writable.getWriter();
    void w.write(new Uint8Array(b));
    void w.close();
    return [...new Uint8Array(await new Response(stream.readable as ReadableStream<Uint8Array<ArrayBuffer>>).arrayBuffer())];
  };
  const head = [0x89, ...text("PNG\r\n\x1a\n"), ...chunk("IHDR", [0, 0, 0, 1, 0, 0, 0, 1, 8, 2, 0, 0, 0])];
  const rest = [...chunk("IDAT", [1, 2, 3]), ...chunk("IEND", [])];

  it("loses text, time and Exif", async () => {
    const got = await clean([...head, ...chunk("tEXt", text("SECRET")), ...chunk("eXIf", tiff(1)), ...chunk("tIME", [1]), ...rest, 1, 2]);
    expect(got.bytes).toEqual([...head, ...rest]);
    expect((await clean([...head, ...chunk("eXIf", tiff(8)), ...rest])).bytes).toEqual([...head, ...chunk("eXIf", onlyTurn(8)), ...rest]);
    // As Python's zlib.crc32 has it.
    expect(chunk("eXIf", onlyTurn(8)).slice(-4)).toEqual([162, 194, 3, 27]);
    expect((await clean([...head, ...rest])).same).toBe(true);
  });

  it("keeps its color profile, without the names in it", async () => {
    const packed = await pack(named, new CompressionStream("deflate"));
    const got = await clean([...head, ...chunk("iCCP", [...text("SECRET\0\0"), ...packed]), ...rest]);
    const size = got.bytes.length - head.length - rest.length;
    const iccp = got.bytes.slice(head.length, head.length + size);
    expect(iccp.slice(4, 13)).toEqual(text("iCCPICC\0\0"));
    expect(iccp).toEqual(chunk("iCCP", iccp.slice(8, -4)));
    expect(await pack(iccp.slice(13, -4), new DecompressionStream("deflate"))).toEqual(plain);
    expect(await clean(got.bytes)).toMatchObject({ same: true, mayTell: false });
  });

  it("is left as it is when it isn't put together right", async () => {
    const wrongSum = chunk("eXIf", tiff(8)).map((x, i, all) => (i === all.length - 1 ? x ^ 1 : x));
    const picture = chunk("IDAT", [1, 2, 3]);
    const end = chunk("IEND", []);
    const byNumber = [...head.slice(0, 8), ...chunk("IHDR", [0, 0, 0, 1, 0, 0, 0, 1, 8, 3, 0, 0, 0])];
    for (const b of [[...head, ...end], [...head, ...picture.map((x, i) => (i === 9 ? 7 : x)), ...end], [...head.slice(0, 8), ...rest], [...byNumber, ...rest], head, [...head, ...chunk("NEWP", [1]), ...rest], [...head, ...wrongSum, ...rest], [...head, ...chunk("iCCP", [...text("p\0\0"), 1, 2]), ...rest]])
      expect(await clean(b)).toMatchObject(untouched);
  });
});

describe("a WebP", () => {
  const chunk = (kind: string, data: number[]) => [...text(kind), ...le32(data.length), ...data, ...(data.length % 2 ? [0] : [])];
  const riff = (chunks: number[]) => [...text("RIFF"), ...le32(4 + chunks.length), ...text("WEBP"), ...chunks];
  const header = (flags: number) => chunk("VP8X", [flags, 0, 0, 0, 1, 0, 0, 1, 0, 0]);
  const picture = chunk("VP8 ", [1, 2, 3]);

  it("loses Exif and XMP, and its header says so", async () => {
    const got = (turn: number) => clean(riff([...header(0x2c), ...chunk("ICCP", [...named, 9]), ...picture, ...chunk("EXIF", tiff(turn)), ...chunk("XMP ", text("SECRET"))]));
    expect((await got(1)).bytes).toEqual(riff([...header(0x20), ...chunk("ICCP", [...plain, 0]), ...picture]));
    expect((await got(3)).bytes).toEqual(riff([...header(0x28), ...chunk("ICCP", [...plain, 0]), ...picture, ...chunk("EXIF", onlyTurn(3))]));
    expect((await clean(riff(picture))).same).toBe(true);
  });

  it("loses what an app put in an animation's frames", async () => {
    const place = Array(16).fill(5);
    const movie = (extra: number[]) => riff([...header(0x02), ...chunk("ANIM", [0, 0, 0, 0, 0, 0]), ...chunk("ANMF", [...place, ...chunk("ALPH", [1]), ...picture, ...extra])]);
    expect((await clean(movie(chunk("GPS ", text("SECRET"))))).bytes).toEqual(movie([]));
  });

  it("is left as it is when it isn't put together right", async () => {
    const empty = [...text("RIFF"), 0, 0, 0, 0, ...text("WEBP")];
    for (const b of [empty, riff([]), riff(header(0)), riff([...chunk("EXIF", tiff(3)), ...picture]), riff(picture).slice(0, -2)]) expect(await clean(b)).toMatchObject(untouched);
  });
});

it("a GIF loses comments and what apps put in it, but not its timing and looping", async () => {
  const head = [...text("GIF89a"), 1, 0, 1, 0, 0x80, 0, 0, 1, 2, 3, 4, 5, 6];
  const app = (name: string, data: number[]) => [0x21, 0xff, 11, ...text(name), data.length, ...data, 0];
  const loop = app("NETSCAPE2.0", [1, 0, 0]);
  const frame = [0x21, 0xf9, 4, 0, 1, 0, 0, 0, 0x2c, 0, 0, 0, 0, 1, 0, 1, 0, 0, 2, 2, 0x4c, 1, 0];
  const color = (p: number[]) => [0x21, 0xff, 11, ...text("ICCRGBG1012"), 250, ...p.slice(0, 250), p.length - 250, ...p.slice(250), 0];
  const got = await clean([...head, ...loop, ...color(named), 0x21, 0xfe, 6, ...text("SECRET"), 0, ...app("XMP DataXMP", text("SECRET")), ...frame, 0x3b, 9]);
  expect(got.bytes).toEqual([...head, ...loop, ...color(plain), ...frame, 0x3b]);
  expect(await clean([...head, ...frame, 0x3b])).toMatchObject({ same: true, mayTell: false });
  expect(await clean([...head, ...frame])).toMatchObject(untouched);
});

it("says which other files may tell", async () => {
  const mayTell = async (bytes: number[], type = "", name = "p") => (await clean(bytes, type, name)).mayTell;
  expect(await mayTell([0, 0, 0, 24, ...text("ftypheic")])).toBe(true);
  expect(await mayTell(text("II*\0"))).toBe(true);
  expect(await mayTell(text("FUJIFILMCCD-RAW "), "application/octet-stream")).toBe(true);
  expect(await mayTell([1], "", "IMG_1.NEF")).toBe(true);
  expect(await mayTell([1], "image/jpeg")).toBe(true);
  expect(await mayTell([1], "video/webm")).toBe(true);
  expect(await mayTell([0, 0, 0, 24, ...text("ftypM4A ")], "audio/mp4")).toBe(false);
  expect(await mayTell(text("BM12"))).toBe(true);
  expect(await mayTell([], "text/plain")).toBe(false);
});

it("says that a file it can't read may tell", async () => {
  const file = new File(["x"], "notes.txt");
  file.slice = () => {
    throw new Error("gone");
  };
  expect(await cleanPhoto(file)).toEqual({ file, mayTell: true, lostHdr: false });
});
