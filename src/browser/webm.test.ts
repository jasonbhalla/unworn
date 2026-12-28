import { describe, expect, it } from 'vitest';
import { writeWebm, type WebmFrame } from './webm.js';

/** Just enough of an EBML reader to check what was written. */
interface Node {
  id: number;
  start: number;
  /** Where the content begins, and how long it is. */
  at: number;
  length: number;
  children?: Node[];
}

const CONTAINERS = new Set([
  0x1a45dfa3, 0x18538067, 0x1549a966, 0x1654ae6b, 0xae, 0xe0, 0x1c53bb6b, 0xbb, 0xb7, 0x1f43b675,
]);

function read(bytes: Uint8Array, from: number, to: number): Node[] {
  const nodes: Node[] = [];
  let at = from;
  while (at < to) {
    const start = at;
    // The identifier keeps its length marker; the length drops it.
    let idLength = 1;
    while (!(bytes[at] & (0x80 >> (idLength - 1)))) idLength++;
    let id = 0;
    for (let i = 0; i < idLength; i++) id = id * 256 + bytes[at + i];
    at += idLength;
    let sizeLength = 1;
    while (!(bytes[at] & (0x80 >> (sizeLength - 1)))) sizeLength++;
    let length = bytes[at] & (0xff >> sizeLength);
    for (let i = 1; i < sizeLength; i++) length = length * 256 + bytes[at + i];
    at += sizeLength;
    const node: Node = { id, start, at, length };
    if (CONTAINERS.has(id)) node.children = read(bytes, at, at + length);
    nodes.push(node);
    at += length;
  }
  expect(at).toBe(to); // every length adds up
  return nodes;
}

const number = (bytes: Uint8Array, node: Node) => {
  let value = 0;
  for (let i = 0; i < node.length; i++) value = value * 256 + bytes[node.at + i];
  return value;
};
const text = (bytes: Uint8Array, node: Node) =>
  String.fromCharCode(...bytes.subarray(node.at, node.at + node.length));
const child = (node: Node, id: number) => node.children!.find((c) => c.id === id)!;

function frames(count: number, everyMs: number, keyEvery: number): WebmFrame[] {
  return Array.from({ length: count }, (_, i) => ({
    // Each frame's content names it, so that it can be recognised again.
    data: new Uint8Array(3 + (i % 5)).fill(i % 251),
    timestampUs: i * everyMs * 1000,
    key: i % keyEvery === 0,
  }));
}

describe('the WebM writer', () => {
  it('writes a file whose every element has the length it says, with the track described', () => {
    const video = frames(10, 33, 4);
    const bytes = writeWebm({
      codec: 'V_VP9',
      width: 640,
      height: 700,
      frames: video,
      durationUs: 330_000,
    });
    const [header, segment, ...rest] = read(bytes, 0, bytes.length);
    expect(rest).toEqual([]);
    expect(header.id).toBe(0x1a45dfa3);
    expect(text(bytes, child(header, 0x4282))).toBe('webm');
    expect(segment.id).toBe(0x18538067);

    const info = child(segment, 0x1549a966);
    expect(number(bytes, child(info, 0x2ad7b1))).toBe(1_000_000);
    const duration = child(info, 0x4489);
    expect(new DataView(bytes.buffer, duration.at, 8).getFloat64(0)).toBe(330);

    const track = child(child(segment, 0x1654ae6b), 0xae);
    expect(text(bytes, child(track, 0x86))).toBe('V_VP9');
    expect(number(bytes, child(track, 0x83))).toBe(1);
    const size = child(track, 0xe0);
    expect(number(bytes, child(size, 0xb0))).toBe(640);
    expect(number(bytes, child(size, 0xba))).toBe(700);
  });

  it('keeps every frame, in order, with its time and whether it is a key frame', () => {
    const video = frames(10, 33, 4);
    const bytes = writeWebm({
      codec: 'V_VP8',
      width: 64,
      height: 64,
      frames: video,
      durationUs: 1,
    });
    const segment = read(bytes, 0, bytes.length)[1];
    const clusters = segment.children!.filter((c) => c.id === 0x1f43b675);
    // One cluster for each key frame: frames 0, 4 and 8.
    expect(clusters.map((c) => number(bytes, child(c, 0xe7)))).toEqual([0, 132, 264]);
    const found: { timeMs: number; key: boolean; data: number[] }[] = [];
    for (const cluster of clusters) {
      const base = number(bytes, child(cluster, 0xe7));
      for (const block of cluster.children!.filter((c) => c.id === 0xa3)) {
        expect(bytes[block.at]).toBe(0x81);
        const offset = (bytes[block.at + 1] << 8) | bytes[block.at + 2];
        found.push({
          timeMs: base + offset,
          key: bytes[block.at + 3] === 0x80,
          data: [...bytes.subarray(block.at + 4, block.at + block.length)],
        });
      }
    }
    expect(found).toEqual(
      video.map((frame) => ({
        timeMs: frame.timestampUs / 1000,
        key: frame.key,
        data: [...frame.data],
      })),
    );
  });

  it('indexes the key frames: each entry points at the cluster that begins with one', () => {
    const video = frames(30, 40, 10);
    const bytes = writeWebm({
      codec: 'V_VP9',
      width: 64,
      height: 64,
      frames: video,
      durationUs: 1,
    });
    const segment = read(bytes, 0, bytes.length)[1];
    const cues = child(segment, 0x1c53bb6b).children!;
    expect(cues).toHaveLength(3);
    for (const cue of cues) {
      const time = number(bytes, child(cue, 0xb3));
      const position = number(bytes, child(child(cue, 0xb7), 0xf1));
      // Positions count from the start of the segment's content.
      const cluster = segment.children!.find((c) => c.start === segment.at + position)!;
      expect(cluster.id).toBe(0x1f43b675);
      expect(number(bytes, child(cluster, 0xe7))).toBe(time);
    }
    // The index stands before the first cluster, where a player finds it without seeking.
    const order = segment.children!.map((c) => c.id);
    expect(order.indexOf(0x1c53bb6b)).toBeLessThan(order.indexOf(0x1f43b675));
  });

  it('starts a new cluster before a time no longer fits, and takes a long video', () => {
    // One key frame, then a frame every second for a minute and a half.
    const video = frames(90, 1000, 1000);
    const bytes = writeWebm({
      codec: 'V_VP9',
      width: 64,
      height: 64,
      frames: video,
      durationUs: 9e7,
    });
    const segment = read(bytes, 0, bytes.length)[1];
    const clusters = segment.children!.filter((c) => c.id === 0x1f43b675);
    expect(clusters.length).toBe(3);
    for (const cluster of clusters) {
      for (const block of cluster.children!.filter((c) => c.id === 0xa3)) {
        const offset = (bytes[block.at + 1] << 8) | bytes[block.at + 2];
        expect(offset).toBeLessThanOrEqual(30_000);
      }
    }
    // Only the first begins with a key frame, so only it is in the index.
    expect(child(segment, 0x1c53bb6b).children).toHaveLength(1);
  });

  it('refuses a video that no player could begin', () => {
    expect(() =>
      writeWebm({ codec: 'V_VP9', width: 2, height: 2, frames: [], durationUs: 0 }),
    ).toThrow('at least one frame');
    const late = [{ data: new Uint8Array(1), timestampUs: 0, key: false }];
    expect(() =>
      writeWebm({ codec: 'V_VP9', width: 2, height: 2, frames: late, durationUs: 0 }),
    ).toThrow('key frame');
  });
});
