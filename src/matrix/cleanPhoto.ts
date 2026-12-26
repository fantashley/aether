// Takes the details a camera or editor left in a picture (where and when it
// was taken, on what, by whom) out of it before it's shared. The file's own
// parts are kept or left out whole, never decoded, so the picture itself
// stays exactly as it was. What it takes to show it right is kept: its
// color profile, less any names in it, and which way up it goes. A file
// that isn't put together as it should be is left as it is, and said to be.

type Bytes = Uint8Array<ArrayBuffer>;

export interface Cleaned {
  file: File;
  /** It may still hold such details: they can't be taken out of it here, or it couldn't be read. */
  mayTell: boolean;
  /** What makes it HDR went with them: a second picture, which can have details of its own. */
  lostHdr: boolean;
  /** Data after a JPEG's end may contain a video or another picture. */
  lostExtra?: boolean;
}

/** The file without them; the very same one if there were none. Never fails. */
export async function cleanPhoto(file: File): Promise<Cleaned> {
  try {
    const head = new Uint8Array(await file.slice(0, 16).arrayBuffer());
    const clean = is(head, 0, "\xff\xd8\xff") ? cleanJpeg : is(head, 0, "\x89PNG\r\n\x1a\n") ? cleanPng : is(head, 0, "RIFF") && is(head, 8, "WEBP") ? cleanWebp : is(head, 0, "GIF8") ? cleanGif : null;
    if (!clean) return { file, mayTell: tells(head, file), lostHdr: false };
    const bytes = new Uint8Array(await file.arrayBuffer());
    const { parts, lostHdr = false, lostExtra } = await clean(bytes);
    if (parts.reduce((n, p) => n + p.length, 0) === bytes.length && same(parts, bytes)) return { file, mayTell: false, lostHdr: false };
    return { file: new File(parts, file.name, { type: file.type, lastModified: file.lastModified }), mayTell: false, lostHdr, lostExtra };
  } catch {
    return { file, mayTell: true, lostHdr: false };
  }
}

const PICTURE_NAME = /\.(jpe?g|png|webp|gif|hei[cf]|avif|jxl|bmp|tiff?|dng|raf|nef|nrw|cr[23w]|arw|sr[2fw]|orf|rw2|pef|x3f|3fr|iiq|mov|mp4|m4v|3gp|webm|mkv|avi|mts)$/i;

/** Whether it's another kind that may come with details, by its type, name or first bytes: HEIC, AVIF, camera RAW, BMP (whose color profile can name a file), video. */
function tells(head: Bytes, { type, name }: File): boolean {
  if (type.startsWith("audio/")) return false;
  return /^(image|video)\//.test(type) || PICTURE_NAME.test(name) || is(head, 4, "ftyp") || is(head, 0, "BM") || is(head, 0, "II") || is(head, 0, "MM\0*") || is(head, 0, "FUJIFILM");
}

type Result = { parts: Bytes[]; lostHdr?: boolean; lostExtra?: boolean };
/** Not put together as it should be. */
const damaged = (why: string) => new RangeError(why);

const is = (b: Bytes, at: number, text: string) => b.length >= at + text.length && [...text].every((c, i) => b[at + i] === c.charCodeAt(0));
const ascii = (text: string): Bytes => Uint8Array.from(text, (c) => c.charCodeAt(0));
const viewOf = (b: Bytes) => new DataView(b.buffer, b.byteOffset, b.byteLength);
/** b[from..to), or a RangeError if it isn't all there (a plain subarray would come up short). */
function cut(b: Bytes, from: number, to: number): Bytes {
  if (to < from || to > b.length) throw damaged("cut short");
  return b.subarray(from, to);
}
function same(parts: Bytes[], bytes: Bytes): boolean {
  let at = 0;
  return parts.every((p) => p.every((x) => x === bytes[at++]));
}

// ---------------------------------------------------------------------------
// Which way up. A phone stores a photo as its sensor saw it, and says in the
// Exif details how to turn it.

/** From Exif's TIFF data: 1 (as stored) to 8. */
function orientationOf(tiff: Bytes): number {
  const little = is(tiff, 0, "II*\0");
  if (!little && !is(tiff, 0, "MM\0*")) throw damaged("not Exif");
  const view = viewOf(tiff);
  const at = view.getUint32(4, little);
  const n = view.getUint16(at, little);
  cut(tiff, at, at + 2 + n * 12); // All of its entries are there.
  for (let i = 0; i < n; i++) {
    const entry = at + 2 + i * 12;
    if (view.getUint16(entry, little) !== 0x0112) continue;
    // One short number.
    if (view.getUint16(entry + 2, little) !== 3 || view.getUint32(entry + 4, little) !== 1) throw damaged("not an orientation");
    const turn = view.getUint16(entry + 8, little);
    return turn >= 1 && turn <= 8 ? turn : 1;
  }
  return 1;
}

/** Exif's TIFF data with nothing but that. */
const onlyOrientation = (turn: number): Bytes => Uint8Array.of(0x49, 0x49, 0x2a, 0, 8, 0, 0, 0, 1, 0, 0x12, 1, 3, 0, 1, 0, 0, 0, turn, 0, 0, 0, 0, 0, 0, 0);

// ---------------------------------------------------------------------------
// Color profiles, which can name whoever made them.

/** The parts of a profile that say how to turn its numbers into colors, and the kinds of data each can be. */
const COLOR_PARTS: [parts: string, kinds: string[]][] = [
  ["rXYZ gXYZ bXYZ wtpt bkpt", ["XYZ "]],
  ["rTRC gTRC bTRC kTRC", ["curv", "para"]],
  ["A2B0 A2B1 A2B2 B2A0 B2A1 B2A2 gamt pre0 pre1 pre2", ["mft1", "mft2", "mAB ", "mBA "]],
  ["D2B0 D2B1 D2B2 D2B3 B2D0 B2D1 B2D2 B2D3", ["mpet"]],
  ["chad", ["sf32"]],
  ["cicp", ["cicp"]],
];
const KINDS_OF = new Map(COLOR_PARTS.flatMap(([parts, kinds]) => parts.split(" ").map((part) => [part, kinds] as const)));
/** How long such data is, for those kinds where nothing may follow it. */
function colorSize(kind: string, data: Bytes): number {
  const view = viewOf(data);
  if (kind === "XYZ ") return 20;
  if (kind === "sf32") return 44; // A matrix of three by three.
  if (kind === "cicp") return 12;
  if (kind === "curv") return 12 + 2 * view.getUint32(8);
  if (kind === "para") return 12 + 4 * ([1, 3, 4, 5, 7][view.getUint16(8)] ?? 0);
  return data.length;
}

/** A text with nothing in it, of the same kind if it was one. */
function noText(kind: string, size: number): Bytes {
  const blank = new Uint8Array(size);
  const same = (kind === "mluc" && size >= 16) || (kind === "desc" && size >= 13);
  blank.set(ascii(same ? kind : "text").subarray(0, size));
  if (same && kind === "mluc") blank[15] = 12; // The size of an entry, of which there are none.
  if (same && kind === "desc") blank[11] = 1; // Its length: only the zero that ends it.
  return blank;
}

/**
 * A copy with only what the colors depend on, each part where it was: texts,
 * what apps and makers put there, whatever kind of data it's in, and anything
 * between the parts are blank.
 */
function plainProfile(profile: Bytes): Bytes {
  const view = viewOf(profile);
  if (!is(profile, 36, "acsp")) throw damaged("not a color profile");
  if (is(profile, 12, "nmcl")) throw damaged("colors by name");
  const n = view.getUint32(128);
  const p = new Uint8Array(profile.length);
  // Not when it was made, for what device, nor by what; nor a checksum of it all.
  p.set(cut(profile, 0, 4));
  p.set(cut(profile, 8, 24), 8);
  p.set(cut(profile, 36, 48), 36);
  p.set(cut(profile, 56, 80), 56);
  p.set(cut(profile, 128, 132 + n * 12), 128);
  const parts = Array.from({ length: n }, (_, i) => {
    const entry = 132 + i * 12;
    const at = view.getUint32(entry + 4);
    if (at < 132 + n * 12) throw damaged("not a color profile");
    const data = cut(profile, at, at + view.getUint32(entry + 8));
    const kind = String.fromCharCode(...data.subarray(0, 4));
    const color = KINDS_OF.get(String.fromCharCode(...profile.subarray(entry, entry + 4)))?.includes(kind);
    return { at, kind, size: data.length, color: color ? cut(data, 0, colorSize(kind, data)) : null };
  });
  // The colors last, over any that share their place.
  for (const { at, kind, size, color } of parts) if (!color) p.set(noText(kind, size), at);
  for (const { at, color } of parts) if (color) p.set(color, at);
  return p;
}

// ---------------------------------------------------------------------------

const mentions = (b: Bytes, text: string) => {
  const first = text.charCodeAt(0);
  for (let at = b.indexOf(first); at !== -1; at = b.indexOf(first, at + 1)) if (is(b, at, text)) return true;
  return false;
};
/** Signs of a second picture that makes the first HDR: Android's, Apple's, and the ISO standard's. */
const hasGainMap = (b: Bytes) => mentions(b, "hdrgm") || mentions(b, "HDRGainMap") || mentions(b, "ts:21496");

/**
 * Segments, each FF, a kind, and (for most) a length and data; picture data
 * follows each SOS. Anything after the end is left out as well: phones put
 * more there, such as a second picture with details of its own, or a clip.
 */
function cleanJpeg(b: Bytes): Result {
  const view = viewOf(b);
  const out = [cut(b, 0, 2)];
  /** The color profile's pieces, copied, and where in it each goes. */
  const profile: { at: number; data: Bytes }[] = [];
  let exifSeen = false;
  let framed = false;
  let drawn = false;
  let lostHdr = false;
  let at = 2;
  while (at < b.length) {
    if (b[at] !== 0xff) throw damaged("not a segment");
    if (b[at + 1] === 0xff) {
      at++; // Padding.
      continue;
    }
    const kind = b[at + 1];
    if (kind === 0xd9) {
      if (!drawn) break;
      cleanPieces(profile);
      return { parts: [...out, cut(b, at, at + 2)], lostHdr: lostHdr || hasGainMap(b.subarray(at + 2)), lostExtra: at + 2 < b.length };
    }
    let end = at + 2 + view.getUint16(at + 2);
    const data = cut(b, at + 4, end);
    if (kind >= 0xc0 && kind <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(kind)) framed = true;
    if (kind === 0xda) {
      if (!framed) throw damaged("no size");
      drawn = true;
      // Up to the next segment. In picture data, FF is followed by 00, or by D0 to D7.
      while (end < b.length && !(b[end] === 0xff && b[end + 1] !== 0 && !(b[end + 1] >= 0xd0 && b[end + 1] <= 0xd7))) end++;
      out.push(cut(b, at, end));
    } else if (kind === 0xe1 && is(data, 0, "Exif\0\0")) {
      const turn = orientationOf(data.subarray(6));
      // The first is the one that counts.
      if (turn !== 1 && !exifSeen) {
        const exif = onlyOrientation(turn);
        out.push(Uint8Array.of(0xff, 0xe1, 0, 8 + exif.length), ascii("Exif\0\0"), exif);
      }
      exifSeen = true;
    } else if (kind === 0xe0 && is(data, 0, "JFIF\0") && data.length >= 14) {
      // Without the small copy of the picture it may hold.
      out.push(Uint8Array.of(0xff, 0xe0, 0, 16), data.subarray(0, 12), Uint8Array.of(0, 0));
    } else if (kind === 0xe2 && is(data, 0, "ICC_PROFILE\0") && data.length > 14) {
      const copy = cut(b, at, end).slice();
      profile.push({ at: data[12], data: copy.subarray(18) });
      out.push(copy);
    } else if (!(kind >= 0xe0 && kind <= 0xef) && kind !== 0xfe) {
      out.push(cut(b, at, end)); // Part of the picture.
    } else if (kind === 0xee && is(data, 0, "Adobe")) {
      // How to read its colors, and no more.
      if (data.length !== 12) throw damaged("not Adobe's");
      out.push(cut(b, at, end));
    } else if (hasGainMap(data)) lostHdr = true;
    at = end;
  }
  throw damaged("no end");
}

/** The same for a profile in pieces, changed where they are. */
function cleanPieces(pieces: { at: number; data: Bytes }[]) {
  if (!pieces.length) return;
  pieces.sort((a, b) => a.at - b.at);
  const whole = new Uint8Array(pieces.reduce((n, p) => n + p.data.length, 0));
  let at = 0;
  for (const p of pieces) at = (whole.set(p.data, at), at + p.data.length);
  const plain = plainProfile(whole);
  at = 0;
  for (const p of pieces) p.data.set(plain.subarray(at, (at += p.data.length)));
}

// ---------------------------------------------------------------------------

/** What makes up the picture: its data, colors, size, and animation. */
const PNG_KEPT = new Set("IHDR PLTE IDAT IEND tRNS cHRM gAMA sBIT sRGB cICP mDCV cLLI mDCv cLLi bKGD hIST pHYs acTL fcTL fdAT".split(" "));

/** Chunks, each a length, a kind, data and a checksum. Anything after the last is left out. */
async function cleanPng(b: Bytes): Promise<Result> {
  const view = viewOf(b);
  const out = [cut(b, 0, 8)];
  const seen = new Set<string>();
  for (let at = 8; at < b.length; ) {
    const end = at + 12 + view.getUint32(at);
    const chunk = cut(b, at, end);
    const kind = String.fromCharCode(...chunk.subarray(4, 8));
    const data = chunk.subarray(8, -4);
    if (viewOf(chunk).getUint32(chunk.length - 4) !== crcOf(chunk.subarray(4, -4))) throw damaged("wrong checksum");
    if ((at === 8) !== (kind === "IHDR") || (kind === "IHDR" && data.length !== 13)) throw damaged("no header");
    // Colors by number need the list of them.
    if (kind === "IDAT" && b[25] === 3 && !seen.has("PLTE")) throw damaged("no colors");
    seen.add(kind);
    if (PNG_KEPT.has(kind)) out.push(chunk);
    else if (/^[A-Z]/.test(kind)) throw damaged("a part it can't be shown without");
    else if (kind === "eXIf") {
      const turn = orientationOf(data);
      if (turn !== 1) out.push(pngChunk("eXIf", onlyOrientation(turn)));
    } else if (kind === "iCCP") {
      // A name, zero, zero (how it's packed), and the profile, packed.
      const name = data.indexOf(0);
      if (name < 1 || data[name + 1] !== 0) throw damaged("not a color profile");
      const profile = await through(data.slice(name + 2), new DecompressionStream("deflate"));
      const plain = plainProfile(profile);
      const kept = is(data, 0, "ICC\0") && same([plain], profile);
      out.push(kept ? chunk : pngChunk("iCCP", Uint8Array.of(...ascii("ICC\0\0"), ...(await through(plain, new CompressionStream("deflate"))))));
    }
    if (kind === "IEND") {
      if (data.length || !seen.has("IDAT")) throw damaged("no picture");
      return { parts: out };
    }
    at = end;
  }
  throw damaged("no end");
}

async function through(b: Bytes, stream: CompressionStream | DecompressionStream): Promise<Bytes> {
  const writer = stream.writable.getWriter();
  // A failure shows when reading.
  void writer.write(b).catch(() => {});
  void writer.close().catch(() => {});
  return new Uint8Array(await new Response(stream.readable as ReadableStream<Bytes>).arrayBuffer());
}

const CRC_OF_BYTE = Uint32Array.from({ length: 256 }, (_, n) => {
  for (let i = 0; i < 8; i++) n = (n >>> 1) ^ (n & 1 ? 0xedb88320 : 0);
  return n;
});
function crcOf(b: Bytes): number {
  let crc = ~0;
  for (let i = 0; i < b.length; i++) crc = (crc >>> 8) ^ CRC_OF_BYTE[(crc ^ b[i]) & 255];
  return ~crc >>> 0;
}

function pngChunk(kind: string, data: Bytes): Bytes {
  const chunk = new Uint8Array(12 + data.length);
  const view = viewOf(chunk);
  view.setUint32(0, data.length);
  chunk.set(ascii(kind), 4);
  chunk.set(data, 8);
  view.setUint32(8 + data.length, crcOf(chunk.subarray(4, -4)));
  return chunk;
}

// ---------------------------------------------------------------------------

const WEBP_KEPT = new Set(["VP8 ", "VP8L", "ALPH", "ANIM"]);
const HAS_EXIF = 0x08;
const HAS_XMP = 0x04;

/** Chunks, each a kind, a length and data, filled up to an even length. */
function* riffChunks(b: Bytes): Generator<{ kind: string; chunk: Bytes; data: Bytes }> {
  const view = viewOf(b);
  for (let at = 0; at < b.length; ) {
    const size = view.getUint32(at + 4, true);
    const chunk = cut(b, at, at + 8 + size + (size % 2));
    yield { kind: String.fromCharCode(...chunk.subarray(0, 4)), chunk, data: chunk.subarray(8, 8 + size) };
    at += chunk.length;
  }
}
const sized = (kind: string, parts: Bytes[]): Bytes[] => {
  const length = new Uint8Array(4);
  viewOf(length).setUint32(0, parts.reduce((n, p) => n + p.length, 0), true);
  return [ascii(kind), length, ...parts];
};

/** VP8X, the first chunk if it's there, says which others there are. */
function cleanWebp(b: Bytes): Result {
  const all = cut(b, 0, 8 + viewOf(b).getUint32(4, true));
  const out: Bytes[] = [];
  let header: Bytes | null = null;
  let turn: number | null = null;
  let first = true;
  let drawn = false;
  for (const { kind, chunk, data } of riffChunks(cut(all, 12, all.length))) {
    if (first !== (kind === "VP8X") && (first ? !["VP8 ", "VP8L"].includes(kind) : kind === "VP8X")) throw damaged("no header");
    first = false;
    if (kind === "VP8X") {
      if (data.length !== 10) throw damaged("not a header");
      out.push((header = chunk.slice()));
    } else if (WEBP_KEPT.has(kind)) out.push(chunk);
    else if (kind === "ICCP") out.push(...padded(sized("ICCP", [plainProfile(data)])));
    else if (kind === "ANMF") {
      // A frame: where and how long it shows, then chunks of its own.
      const inner = [...riffChunks(cut(data, 16, data.length))].filter((c) => WEBP_KEPT.has(c.kind)).map((c) => c.chunk);
      out.push(...sized("ANMF", [data.subarray(0, 16), ...inner]));
    } else if (kind === "EXIF") turn ??= orientationOf(is(data, 0, "Exif\0\0") ? data.subarray(6) : data);
    if (["VP8 ", "VP8L", "ANMF"].includes(kind)) drawn = true;
  }
  if (!drawn) throw damaged("no picture");
  if (header) {
    header[8] &= ~(HAS_EXIF | HAS_XMP);
    if (turn !== null && turn !== 1) {
      header[8] |= HAS_EXIF;
      out.push(...sized("EXIF", [onlyOrientation(turn)]));
    }
  }
  return { parts: sized("RIFF", [ascii("WEBP"), ...out]) };
}
/** Filled up to an even length, which the length given doesn't count. */
const padded = (parts: Bytes[]): Bytes[] => (parts.reduce((n, p) => n + p.length, 0) % 2 ? [...parts, new Uint8Array(1)] : parts);

// ---------------------------------------------------------------------------

/** Blocks: pictures, and extensions, which hold timing, looping, a color profile, comments, or whatever an app put there. */
function cleanGif(b: Bytes): Result {
  const colors = (flags: number) => (flags & 0x80 ? 3 << ((flags & 7) + 1) : 0);
  /** Where a run of pieces, each a length and data, ends: after an empty one. */
  const past = (at: number): number => {
    for (;;) {
      const size = cut(b, at, at + 1)[0];
      at += 1 + size;
      if (!size) return at;
    }
  };
  let at = 13 + colors(cut(b, 0, 13)[10]);
  const out = [cut(b, 0, at)];
  let drawn = false;
  while (at < b.length) {
    const start = at;
    if (b[at] === 0x3b) {
      if (!drawn) break;
      return { parts: [...out, cut(b, at, at + 1)] };
    }
    if (b[at] === 0x2c) {
      drawn = true;
      at = past(at + 11 + colors(cut(b, at, at + 10)[9]));
      out.push(cut(b, start, at));
    } else if (b[at] === 0x21) {
      at = past(at + 2);
      const kind = b[start + 1];
      const app = kind === 0xff ? String.fromCharCode(...cut(b, start + 3, start + 14)) : "";
      if (kind === 0xf9 || kind === 0x01 || app === "NETSCAPE2.0" || app === "ANIMEXTS1.0") out.push(cut(b, start, at));
      else if (app === "ICCRGBG1012") {
        const copy = cut(b, start, at).slice();
        const profile: { at: number; data: Bytes }[] = [];
        for (let i = 14; copy[i]; i += 1 + copy[i]) profile.push({ at: i, data: copy.subarray(i + 1, i + 1 + copy[i]) });
        cleanPieces(profile);
        out.push(copy);
      }
    } else throw damaged("not a block");
  }
  throw damaged("no end");
}
