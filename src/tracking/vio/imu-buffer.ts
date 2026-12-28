/**
 * A ring buffer of inertial samples.
 *
 * IMU samples arrive in real time; camera frames arrive later and refer to an
 * earlier instant. The tracker therefore keeps every sample newer than its
 * filter state, so that it can integrate from the filter's time to a frame's
 * time when the frame turns up, and from there to the present.
 */

import type { Vec3, Vec3Like } from '../../math/index.js';

export class ImuBuffer {
  readonly capacity: number;
  private readonly times: Float64Array;
  /** Six numbers per sample: gyro x, y, z, accel x, y, z. */
  private readonly data: Float64Array;
  private start = 0;
  private size = 0;

  constructor(capacity: number) {
    this.capacity = capacity;
    this.times = new Float64Array(capacity);
    this.data = new Float64Array(6 * capacity);
  }

  get count(): number {
    return this.size;
  }

  clear(): void {
    this.start = 0;
    this.size = 0;
  }

  /** Append a sample; if the buffer is full the oldest is overwritten. */
  push(tNs: number, gyro: Vec3Like, accel: Vec3Like): void {
    let slot: number;
    if (this.size < this.capacity) {
      slot = (this.start + this.size) % this.capacity;
      this.size++;
    } else {
      slot = this.start;
      this.start = (this.start + 1) % this.capacity;
    }
    this.times[slot] = tNs;
    const o = 6 * slot;
    const d = this.data;
    d[o] = gyro[0];
    d[o + 1] = gyro[1];
    d[o + 2] = gyro[2];
    d[o + 3] = accel[0];
    d[o + 4] = accel[1];
    d[o + 5] = accel[2];
  }

  /** Time of sample i (0 is the oldest held). */
  time(i: number): number {
    return this.times[(this.start + i) % this.capacity];
  }

  get newestNs(): number {
    return this.size > 0 ? this.time(this.size - 1) : -Infinity;
  }

  get oldestNs(): number {
    return this.size > 0 ? this.time(0) : Infinity;
  }

  /** Copy sample i's readings. */
  read(i: number, gyro: Vec3, accel: Vec3): void {
    const o = 6 * ((this.start + i) % this.capacity);
    const d = this.data;
    gyro[0] = d[o];
    gyro[1] = d[o + 1];
    gyro[2] = d[o + 2];
    accel[0] = d[o + 3];
    accel[1] = d[o + 4];
    accel[2] = d[o + 5];
  }

  /** Index of the first sample later than `tNs`; `count` if there is none. */
  firstAfter(tNs: number): number {
    // Frames trail the newest sample by tens of milliseconds, so search from the new end.
    let i = this.size;
    while (i > 0 && this.time(i - 1) > tNs) i--;
    return i;
  }

  /**
   * The readings at time `tNs`, which lies between samples i − 1 and i:
   * linear interpolation between the two. Outside the buffer the nearest
   * sample is held.
   */
  interpolate(i: number, tNs: number, gyro: Vec3, accel: Vec3): void {
    if (this.size === 0) {
      gyro.fill(0);
      accel.fill(0);
      return;
    }
    if (i <= 0) return this.read(0, gyro, accel);
    if (i >= this.size) return this.read(this.size - 1, gyro, accel);
    const t0 = this.time(i - 1);
    const t1 = this.time(i);
    const a = (this.start + i - 1) % this.capacity;
    const b = (this.start + i) % this.capacity;
    const d = this.data;
    const u = t1 > t0 ? Math.min(1, Math.max(0, (tNs - t0) / (t1 - t0))) : 1;
    const oa = 6 * a,
      ob = 6 * b;
    gyro[0] = d[oa] + u * (d[ob] - d[oa]);
    gyro[1] = d[oa + 1] + u * (d[ob + 1] - d[oa + 1]);
    gyro[2] = d[oa + 2] + u * (d[ob + 2] - d[oa + 2]);
    accel[0] = d[oa + 3] + u * (d[ob + 3] - d[oa + 3]);
    accel[1] = d[oa + 4] + u * (d[ob + 4] - d[oa + 4]);
    accel[2] = d[oa + 5] + u * (d[ob + 5] - d[oa + 5]);
  }

  /** Forget samples that are no longer needed to integrate forward from `tNs`. */
  dropBefore(tNs: number): void {
    // Keep the last sample at or before tNs: it brackets tNs with the one after.
    const first = this.firstAfter(tNs);
    const drop = Math.max(0, first - 1);
    this.start = (this.start + drop) % this.capacity;
    this.size -= drop;
  }
}
