// Opus recorded by a browser in WebM, put in an Ogg file: the one kind of
// voice message every Matrix app plays. The sound itself isn't touched.

const MASTERS = new Set([0x18538067 /* Segment */, 0x1f43b675 /* Cluster */, 0x1654ae6b /* Tracks */, 0xae /* TrackEntry */, 0xa0 /* BlockGroup */]);
const CODEC_PRIVATE = 0x63a2;
const DISCARD_PADDING = 0x75a2;
const BLOCKS = new Set([0xa3 /* SimpleBlock */, 0xa1 /* Block */]);

/** The Opus header and packets of a WebM recording of one track, and how much of the last packet isn't part of it (in samples). Throws if it's anything else. */
function readWebm(bytes: Uint8Array): { head: Uint8Array; packets: Uint8Array[]; trim: number } {
  let at = 0;
  const number = (keepMarker: boolean): number => {
    const first = bytes[at];
    const length = first ? Math.clz32(first) - 23 : 9;
    if (length > 8 || at + length > bytes.length) throw new Error("not WebM");
    let value = keepMarker ? first : first & (0xff >> length);
    let unknown = value === 0xff >> length;
    for (let i = 1; i < length; i++) {
      value = value * 256 + bytes[at + i];
      unknown &&= bytes[at + i] === 0xff;
    }
    at += length;
    return !keepMarker && unknown ? Infinity : value;
  };
  let head: Uint8Array | null = null;
  const packets: Uint8Array[] = [];
  let trim = 0;
  while (at < bytes.length) {
    const id = number(true);
    const size = number(false);
    // Gone into, not over: a recording made as it goes doesn't know how long these are.
    if (MASTERS.has(id)) continue;
    const end = at + size;
    if (end > bytes.length) throw new Error("cut short");
    if (id === CODEC_PRIVATE) {
      if (head) throw new Error("more than one track");
      head = bytes.subarray(at, end);
    } else if (BLOCKS.has(id)) {
      number(false); // The track.
      at += 2; // When, within its cluster.
      if (bytes[at++] & 0x06) throw new Error("laced");
      packets.push(bytes.subarray(at, end));
      trim = 0;
    } else if (id === DISCARD_PADDING) {
      // In nanoseconds, after the block it's about; signed, but one from the start isn't at the end.
      if (bytes[at] < 0x80) trim = Math.round((bytes.subarray(at, end).reduce((n, b) => n * 256 + b, 0) * 48) / 1e6);
    }
    at = end;
  }
  if (!head || String.fromCharCode(...head.subarray(0, 8)) !== "OpusHead" || !packets.length) throw new Error("not Opus");
  return { head, packets, trim };
}

/** How long an Opus packet is, in samples at 48 kHz (RFC 6716, 3.1). */
export function packetSamples(packet: Uint8Array): number {
  const config = packet[0] >> 3;
  const frame = config < 12 ? [480, 960, 1920, 2880][config & 3] : config < 16 ? [480, 960][config & 1] : [120, 240, 480, 960][config & 3];
  const code = packet[0] & 3;
  return frame * (code === 0 ? 1 : code === 3 ? packet[1] & 0x3f : 2);
}

const CRC = Uint32Array.from({ length: 256 }, (_, n) => {
  let r = n << 24;
  for (let i = 0; i < 8; i++) r = r & 0x80000000 ? (r << 1) ^ 0x04c11db7 : r << 1;
  return r >>> 0;
});
export function oggChecksum(page: Uint8Array): number {
  let crc = 0;
  for (const b of page) crc = ((crc << 8) ^ CRC[(crc >>> 24) ^ b]) >>> 0;
  return crc;
}

/** Packets to a page: about a second. */
const PER_PAGE = 50;

/** A WebM recording of Opus as an Ogg file. Throws if it can't be. */
export function webmToOgg(webm: Uint8Array): Uint8Array<ArrayBuffer>[] {
  const { head, packets, trim } = readWebm(webm);
  const pages: Uint8Array<ArrayBuffer>[] = [];
  const serial = Math.floor(Math.random() * 2 ** 32);
  const addPage = (content: Uint8Array[], samples: number, flags: number) => {
    const segments = content.flatMap((p) => [...Array<number>(Math.floor(p.length / 255)).fill(255), p.length % 255]);
    if (segments.length > 255) throw new Error("packets too large");
    const page = new Uint8Array(27 + segments.length + content.reduce((n, p) => n + p.length, 0));
    const view = new DataView(page.buffer);
    page.set([0x4f, 0x67, 0x67, 0x53, 0, flags]); // "OggS"
    view.setBigUint64(6, BigInt(samples), true);
    view.setUint32(14, serial, true);
    view.setUint32(18, pages.length, true);
    page[26] = segments.length;
    page.set(segments, 27);
    let at = 27 + segments.length;
    for (const p of content) {
      page.set(p, at);
      at += p.length;
    }
    view.setUint32(22, oggChecksum(page), true);
    pages.push(page);
  };
  addPage([head], 0, 2); // The first.
  const vendor = new TextEncoder().encode("Aether");
  addPage([Uint8Array.from([...new TextEncoder().encode("OpusTags"), vendor.length, 0, 0, 0, ...vendor, 0, 0, 0, 0])], 0, 0);
  let samples = 0;
  let page: Uint8Array[] = [];
  let segments = 0;
  packets.forEach((p, i) => {
    const needs = Math.floor(p.length / 255) + 1;
    if (page.length && segments + needs > 255) {
      addPage(page, samples, 0);
      page = [];
      segments = 0;
    }
    page.push(p);
    segments += needs;
    samples += packetSamples(p);
    const last = i === packets.length - 1;
    if (last || page.length === PER_PAGE) {
      addPage(page, last ? Math.max(0, samples - trim) : samples, last ? 4 : 0);
      page = [];
      segments = 0;
    }
  });
  return pages;
}
