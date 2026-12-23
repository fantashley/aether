import { describe, expect, it } from "vitest";
import { oggChecksum, packetSamples, webmToOgg } from "./ogg";

const text = (s: string) => [...new TextEncoder().encode(s)];
const size = (n: number) => [0x10 | (n >> 24), (n >> 16) & 255, (n >> 8) & 255, n & 255];
const element = (id: number[], body: number[]) => [...id, ...size(body.length), ...body];
const UNKNOWN = [0x01, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff];
const HEAD = [...text("OpusHead"), 1, 1, 0, 0, 0x80, 0xbb, 0, 0, 0, 0, 0];
const block = (packet: number[], flags = 0x80) => element([0xa3], [0x81, 0, 0, flags, ...packet]);
/** As browsers write it: the lengths of the segment and clusters unknown. */
const webm = (blocks: number[][], head = HEAD) =>
  Uint8Array.from([
    ...element([0x1a, 0x45, 0xdf, 0xa3], [1, 2, 3]),
    ...[0x18, 0x53, 0x80, 0x67],
    ...UNKNOWN,
    ...element([0x16, 0x54, 0xae, 0x6b], element([0xae], [...element([0x86], text("A_OPUS")), ...element([0x63, 0xa2], head)])),
    ...blocks.flatMap((b) => [...[0x1f, 0x43, 0xb6, 0x75], ...UNKNOWN, ...element([0xe7], [0]), ...b]),
  ]);

function readPages(pages: Uint8Array[]) {
  return pages.map((page) => {
    const view = new DataView(page.buffer);
    const blank = page.slice();
    blank.fill(0, 22, 26);
    expect(view.getUint32(22, true)).toBe(oggChecksum(blank));
    const packets: number[][] = [];
    let at = 27 + page[26];
    let packet: number[] = [];
    for (const n of page.subarray(27, at)) {
      packet.push(...page.subarray(at, (at += n)));
      if (n < 255) packets.push(packet.splice(0));
    }
    expect(at).toBe(page.length);
    return { flags: page[5], samples: Number(view.getBigUint64(6, true)), number: view.getUint32(18, true), packets };
  });
}

describe("webmToOgg", () => {
  it("puts the same packets in an Ogg file, with how far each page gets", () => {
    // 20 ms each; one exactly 255 bytes, one longer.
    const packets = [[0x78, 1, 2], [0x78, ...Array<number>(254).fill(7)], [0x78, ...Array<number>(599).fill(9)]];
    const pages = readPages(webmToOgg(webm(packets.map((p) => block(p)))));
    expect(pages.map((p) => [p.flags, p.samples, p.number])).toEqual([[2, 0, 0], [0, 0, 1], [4, 2880, 2]]);
    expect(pages[0].packets).toEqual([HEAD]);
    expect(pages[1].packets[0].slice(0, 8)).toEqual(text("OpusTags"));
    expect(pages[2].packets).toEqual(packets);
  });

  it("leaves out what the last packet has past the end", () => {
    // 12.5 ms of it, in a block group.
    const ns = 12_500_000;
    const last = element([0xa0], [...element([0xa1], [0x81, 0, 0, 0, 0x78, 2]), ...element([0x75, 0xa2], [ns >> 24, (ns >> 16) & 255, (ns >> 8) & 255, ns & 255])]);
    const pages = readPages(webmToOgg(webm([block([0x78, 1]), last])));
    expect(pages[2]).toMatchObject({ samples: 1920 - 600, packets: [[0x78, 1], [0x78, 2]] });
  });

  it("splits a longer one into pages", () => {
    const pages = readPages(webmToOgg(webm(Array.from({ length: 120 }, (_, i) => block([0x78, i])))));
    expect(pages.slice(2).map((p) => [p.flags, p.samples, p.packets.length])).toEqual([[0, 48_000, 50], [0, 96_000, 50], [4, 115_200, 20]]);
  });

  it("refuses what it can't read whole", () => {
    expect(() => webmToOgg(webm([]))).toThrow();
    expect(() => webmToOgg(webm([block([0x78, 1])], text("Vorbis..")))).toThrow();
    expect(() => webmToOgg(webm([block([0x78, 1], 0x82)]))).toThrow("laced");
    expect(() => webmToOgg(webm([block([0x78, 1, 2])]).slice(0, -1))).toThrow();
    expect(() => webmToOgg(Uint8Array.from([0]))).toThrow();
  });

  it("knows how long packets are", () => {
    expect([[0x78], [0x79, 0], [0x7b, 3], [0x18], [0xe0]].map((p) => packetSamples(Uint8Array.from(p)))).toEqual([960, 1920, 2880, 2880, 120]);
  });
});
