/**
 * Writing a WebM file: the container that holds a video's compressed frames, with the time of
 * each. A WebM file is a tree of elements in EBML, the binary form that Matroska defined: each
 * element is an identifier, the length of its content, and the content.
 *
 * This writes the least a player needs, for one video track: a header, the track's description,
 * an index of the key frames (so that a player can jump), and the frames in clusters.
 *
 * References: the WebM Container Guidelines (webmproject.org) and RFC 9559 (Matroska), RFC 8794
 * (EBML).
 */

/** One compressed frame, as a video encoder delivers it. */
export interface WebmFrame {
  data: Uint8Array;
  /** When the frame is shown, microseconds from the start of the video. */
  timestampUs: number;
  /** True for a frame that can be decoded without the ones before it. */
  key: boolean;
}

export interface WebmOptions {
  /** How the frames are compressed. */
  codec: 'V_VP8' | 'V_VP9';
  width: number;
  height: number;
  /** In order of time; the first must be a key frame. */
  frames: readonly WebmFrame[];
  /** How long the whole video lasts, microseconds: the last frame's time plus how long it shows. */
  durationUs: number;
  /** Written into the file as the program that made it. */
  app?: string;
}

/** A cluster's frames give their time as a 16-bit offset from the cluster's own, in ms. */
const CLUSTER_SPAN_MS = 30_000;

const ID = {
  ebml: [0x1a, 0x45, 0xdf, 0xa3],
  ebmlVersion: [0x42, 0x86],
  ebmlReadVersion: [0x42, 0xf7],
  ebmlMaxIdLength: [0x42, 0xf2],
  ebmlMaxSizeLength: [0x42, 0xf3],
  docType: [0x42, 0x82],
  docTypeVersion: [0x42, 0x87],
  docTypeReadVersion: [0x42, 0x85],
  segment: [0x18, 0x53, 0x80, 0x67],
  info: [0x15, 0x49, 0xa9, 0x66],
  timestampScale: [0x2a, 0xd7, 0xb1],
  duration: [0x44, 0x89],
  muxingApp: [0x4d, 0x80],
  writingApp: [0x57, 0x41],
  tracks: [0x16, 0x54, 0xae, 0x6b],
  trackEntry: [0xae],
  trackNumber: [0xd7],
  trackUid: [0x73, 0xc5],
  trackType: [0x83],
  flagLacing: [0x9c],
  codecId: [0x86],
  video: [0xe0],
  pixelWidth: [0xb0],
  pixelHeight: [0xba],
  cues: [0x1c, 0x53, 0xbb, 0x6b],
  cuePoint: [0xbb],
  cueTime: [0xb3],
  cueTrackPositions: [0xb7],
  cueTrack: [0xf7],
  cueClusterPosition: [0xf1],
  cluster: [0x1f, 0x43, 0xb6, 0x75],
  timestamp: [0xe7],
  simpleBlock: [0xa3],
} as const;

type Bytes = Uint8Array | readonly number[];

function concat(parts: readonly Bytes[]): Uint8Array {
  let length = 0;
  for (const part of parts) length += part.length;
  const out = new Uint8Array(length);
  let at = 0;
  for (const part of parts) {
    out.set(part, at);
    at += part.length;
  }
  return out;
}

/** A length as EBML writes it: the count of bytes is given by the leading zeros of the first. */
function size(length: number): number[] {
  for (let bytes = 1; bytes <= 8; bytes++) {
    // All ones is reserved for "unknown": a length must be less than that.
    if (length < 2 ** (7 * bytes) - 1) {
      const out: number[] = [];
      let rest = length;
      for (let i = 0; i < bytes; i++) {
        out.unshift(rest % 256);
        rest = Math.floor(rest / 256);
      }
      out[0] |= 0x80 >> (bytes - 1);
      return out;
    }
  }
  throw new RangeError('Too long for an EBML element');
}

function element(id: readonly number[], ...content: Bytes[]): Uint8Array {
  const body = concat(content);
  return concat([id, size(body.length), body]);
}

/** A whole number in as few bytes as hold it, or in exactly `bytes`. */
function uint(value: number, bytes?: number): number[] {
  const out: number[] = [];
  let rest = Math.round(value);
  do {
    out.unshift(rest % 256);
    rest = Math.floor(rest / 256);
  } while (rest > 0);
  while (bytes !== undefined && out.length < bytes) out.unshift(0);
  return out;
}

function float64(value: number): Uint8Array {
  const out = new Uint8Array(8);
  new DataView(out.buffer).setFloat64(0, value);
  return out;
}

const ascii = (text: string): number[] => [...text].map((c) => c.charCodeAt(0) & 0x7f);

/** The bytes of a WebM file holding these frames. */
export function writeWebm(options: WebmOptions): Uint8Array {
  const { frames } = options;
  if (frames.length === 0) throw new Error('A video needs at least one frame.');
  if (!frames[0].key) throw new Error('The first frame of a video must be a key frame.');
  const app = options.app ?? 'unworn';
  const ms = (us: number) => Math.round(us / 1000);

  const header = element(
    ID.ebml,
    element(ID.ebmlVersion, uint(1)),
    element(ID.ebmlReadVersion, uint(1)),
    element(ID.ebmlMaxIdLength, uint(4)),
    element(ID.ebmlMaxSizeLength, uint(8)),
    element(ID.docType, ascii('webm')),
    element(ID.docTypeVersion, uint(4)),
    element(ID.docTypeReadVersion, uint(2)),
  );
  const info = element(
    ID.info,
    // Times in the file count milliseconds.
    element(ID.timestampScale, uint(1_000_000)),
    element(ID.duration, float64(Math.max(1, ms(options.durationUs)))),
    element(ID.muxingApp, ascii(app)),
    element(ID.writingApp, ascii(app)),
  );
  const tracks = element(
    ID.tracks,
    element(
      ID.trackEntry,
      element(ID.trackNumber, uint(1)),
      element(ID.trackUid, uint(1)),
      element(ID.trackType, uint(1)), // video
      element(ID.flagLacing, uint(0)),
      element(ID.codecId, ascii(options.codec)),
      element(
        ID.video,
        element(ID.pixelWidth, uint(options.width)),
        element(ID.pixelHeight, uint(options.height)),
      ),
    ),
  );

  // A new cluster at each key frame, so that the index can point at it, and before a frame's
  // time no longer fits the 16 bits it has.
  const clusters: { timeMs: number; frames: WebmFrame[] }[] = [];
  for (const frame of frames) {
    const timeMs = ms(frame.timestampUs);
    const open = clusters[clusters.length - 1];
    if (!open || frame.key || timeMs - open.timeMs > CLUSTER_SPAN_MS)
      clusters.push({ timeMs, frames: [frame] });
    else open.frames.push(frame);
  }
  const clusterBytes = clusters.map((cluster) =>
    element(
      ID.cluster,
      element(ID.timestamp, uint(cluster.timeMs)),
      ...cluster.frames.map((frame) => {
        const offset = ms(frame.timestampUs) - cluster.timeMs;
        return element(
          ID.simpleBlock,
          [0x81], // track 1
          [(offset >> 8) & 0xff, offset & 0xff],
          [frame.key ? 0x80 : 0x00],
          frame.data,
        );
      }),
    ),
  );

  // The index gives each cluster's place counted from the start of the segment's content. It
  // stands before the clusters, so its own length must be known first: every entry is written
  // with numbers of fixed width.
  const cue = (timeMs: number, position: number) =>
    element(
      ID.cuePoint,
      element(ID.cueTime, uint(timeMs, 8)),
      element(
        ID.cueTrackPositions,
        element(ID.cueTrack, uint(1)),
        element(ID.cueClusterPosition, uint(position, 8)),
      ),
    );
  const indexed = clusters
    .map((cluster, i) => ({ cluster, i }))
    .filter((c) => c.cluster.frames[0].key);
  const cuesLength = element(ID.cues, ...indexed.map(() => cue(0, 0))).length;
  const first = info.length + tracks.length + cuesLength;
  const positions: number[] = [];
  let at = first;
  for (const bytes of clusterBytes) {
    positions.push(at);
    at += bytes.length;
  }
  const cues = element(ID.cues, ...indexed.map((c) => cue(c.cluster.timeMs, positions[c.i])));

  return concat([header, element(ID.segment, info, tracks, cues, ...clusterBytes)]);
}
