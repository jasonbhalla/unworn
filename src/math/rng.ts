/**
 * Deterministic random numbers.
 *
 * Every source of noise in the simulated hardware draws from a generator made
 * here, so a run is reproduced exactly by its seed. Generators are forked by
 * label (`rng.fork('imu.gyro')`), which gives each consumer its own stream:
 * adding a new noise source never changes the numbers an existing one sees.
 *
 * The generator is xoshiro128**, seeded through splitmix32. Integer output is
 * bit-identical on every JavaScript engine. `normal()` goes through Math.log,
 * Math.sqrt, Math.sin and Math.cos, which engines are not required to round
 * identically, so Gaussian samples are reproducible on one engine (for example
 * V8, in Chrome and Node) and may differ in the last bits between engines.
 */

function splitmix32(state: number): () => number {
  let s = state | 0;
  return () => {
    s = (s + 0x9e3779b9) | 0;
    let z = s;
    z = Math.imul(z ^ (z >>> 16), 0x85ebca6b);
    z = Math.imul(z ^ (z >>> 13), 0xc2b2ae35);
    return (z ^ (z >>> 16)) >>> 0;
  };
}

/** FNV-1a hash of a string to 32 bits. */
function hashString(text: string): number {
  let h = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) {
    h ^= text.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return h >>> 0;
}

export class Rng {
  private s0: number;
  private s1: number;
  private s2: number;
  private s3: number;
  private spare: number | null = null;
  /** The value this generator was seeded with, for forking. */
  private readonly seedValue: number;

  constructor(seed: number | string = 0) {
    this.seedValue = typeof seed === 'string' ? hashString(seed) : seed >>> 0;
    const next = splitmix32(this.seedValue);
    this.s0 = next();
    this.s1 = next();
    this.s2 = next();
    this.s3 = next();
    if ((this.s0 | this.s1 | this.s2 | this.s3) === 0) this.s0 = 1;
  }

  /** An independent generator for a named consumer. */
  fork(label: string): Rng {
    return new Rng((Math.imul(this.seedValue ^ 0x5bd1e995, 0x01000193) ^ hashString(label)) >>> 0);
  }

  /** Uniform 32-bit unsigned integer. */
  uint32(): number {
    const result = Math.imul(rotl(Math.imul(this.s1, 5), 7), 9) >>> 0;
    const t = this.s1 << 9;
    this.s2 ^= this.s0;
    this.s3 ^= this.s1;
    this.s1 ^= this.s2;
    this.s0 ^= this.s3;
    this.s2 ^= t;
    this.s3 = rotl(this.s3, 11);
    return result;
  }

  /** Uniform in [0, 1), with 53 random bits. */
  float(): number {
    const hi = this.uint32() >>> 5; // 27 bits
    const lo = this.uint32() >>> 6; // 26 bits
    return (hi * 67108864 + lo) / 9007199254740992;
  }

  /** Uniform in [min, max). */
  range(min: number, max: number): number {
    return min + (max - min) * this.float();
  }

  /** Uniform integer in [0, n). */
  int(n: number): number {
    return Math.floor(this.float() * n);
  }

  /** Gaussian sample with the given mean and standard deviation. */
  normal(mean = 0, sigma = 1): number {
    if (this.spare !== null) {
      const z = this.spare;
      this.spare = null;
      return mean + sigma * z;
    }
    // Box–Muller. 1 − float() is in (0, 1], so the logarithm is finite.
    const u = 1 - this.float();
    const v = this.float();
    const r = Math.sqrt(-2 * Math.log(u));
    const a = 2 * Math.PI * v;
    this.spare = r * Math.sin(a);
    return mean + sigma * r * Math.cos(a);
  }
}

function rotl(x: number, k: number): number {
  return (x << k) | (x >>> (32 - k));
}
