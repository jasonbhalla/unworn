/**
 * Inertial propagation: integrating gyroscope and accelerometer samples into
 * orientation, velocity and position, and carrying the uncertainty along.
 *
 * State (the "IMU state"), with `local` the tracker's gravity-aligned frame:
 *
 *     q   orientation, localFromImu          bg  gyroscope bias
 *     p   position of the IMU in local       ba  accelerometer bias
 *     v   velocity of the IMU in local
 *
 * Continuous-time model, with ω_m and a_m the measured rate and specific force
 * and g = (0, −g, 0):
 *
 *     R' = R [ω_m − bg − n_g]×        v' = R (a_m − ba − n_a) + g        p' = v
 *     bg' = n_wg                      ba' = n_wa
 *
 * Error state, in this order: δθ, δp, δv, δbg, δba (15 numbers). Additive for
 * everything but orientation, whose error is a small rotation applied on the
 * left, in the local frame:  R_true = exp(δθ) R_estimate.  With that choice
 * the error dynamics are
 *
 *     δθ' = −R δbg − R n_g
 *     δv' = −[R â]× δθ − R δba − R n_a          (â = a_m − ba)
 *     δp' = δv
 *
 * and the part of the transition matrix that multiplies δθ depends on the
 * estimates only through velocity and position differences,
 *
 *     Φ_vθ = −[v₁ − v₀ − g Δt]×       Φ_pθ = −[p₁ − p₀ − v₀ Δt − ½ g Δt²]×
 *
 * which is what makes first-estimate Jacobians simple to apply (Li and
 * Mourikis 2013; see docs/visual-inertial-odometry.md).
 *
 * The mean is integrated with the classical fourth-order Runge–Kutta method,
 * taking the measurements to vary linearly between two samples. The discrete
 * process noise is the integral of the continuous noise through the
 * transition matrix over one step, in closed form, with the rotation and the
 * specific force held constant across the step.
 *
 * References:
 *   A. I. Mourikis and S. I. Roumeliotis, "A multi-state constraint Kalman
 *   filter for vision-aided inertial navigation", ICRA 2007.
 *   M. Li and A. I. Mourikis, "High-precision, consistent EKF-based
 *   visual-inertial odometry", IJRR 32(6), 2013.
 *   N. Trawny and S. I. Roumeliotis, "Indirect Kalman filter for 3D attitude
 *   estimation", University of Minnesota TR 2005-002.
 */

import { m3, quat, v3 } from '../../math/index.js';
import type { Mat3, Quat, Vec3, Vec3Like } from '../../math/index.js';
import type { ImuNoiseModel } from '../types.js';

/** Size of the IMU error state and the offsets of its parts. */
export const IMU_DIM = 15;
export const THETA = 0;
export const POS = 3;
export const VEL = 6;
export const BG = 9;
export const BA = 12;

/** Orientation, position, velocity and sensor biases of the IMU. */
export class ImuState {
  /** localFromImu. */
  readonly q: Quat = quat.quat();
  /** Position of the IMU in local, metres. */
  readonly p: Vec3 = v3.vec3();
  /** Velocity of the IMU in local, m/s. */
  readonly v: Vec3 = v3.vec3();
  /** Gyroscope bias, rad/s. */
  readonly bg: Vec3 = v3.vec3();
  /** Accelerometer bias, m/s². */
  readonly ba: Vec3 = v3.vec3();

  copyFrom(other: ImuState): this {
    quat.copy(other.q, this.q);
    v3.copy(other.p, this.p);
    v3.copy(other.v, this.v);
    v3.copy(other.bg, this.bg);
    v3.copy(other.ba, this.ba);
    return this;
  }
}

// Scratch for the Runge–Kutta stages: [dq (4), dv (3)] for each of four stages.
const K = new Float64Array(28);

/** Stage derivative: q' = ½ q ⊗ (ω, 0) and v' = R(q) a + g, written at K[o..o+6]. */
function derivative(
  o: number,
  qx: number,
  qy: number,
  qz: number,
  qw: number,
  wx: number,
  wy: number,
  wz: number,
  ax: number,
  ay: number,
  az: number,
  gravity: number,
): void {
  K[o] = 0.5 * (qw * wx + qy * wz - qz * wy);
  K[o + 1] = 0.5 * (qw * wy + qz * wx - qx * wz);
  K[o + 2] = 0.5 * (qw * wz + qx * wy - qy * wx);
  K[o + 3] = -0.5 * (qx * wx + qy * wy + qz * wz);
  // Rotate a by q / |q|: a stage quaternion is not exactly of unit length.
  const n2 = qx * qx + qy * qy + qz * qz + qw * qw;
  const s = 2 / n2;
  const tx = s * (qy * az - qz * ay);
  const ty = s * (qz * ax - qx * az);
  const tz = s * (qx * ay - qy * ax);
  K[o + 4] = ax + qw * tx + (qy * tz - qz * ty);
  K[o + 5] = ay + qw * ty + (qz * tx - qx * tz) - gravity;
  K[o + 6] = az + qw * tz + (qx * ty - qy * tx);
}

/**
 * Advance orientation, velocity and position across one interval of length
 * `dt` seconds, given the measurements at its start (w0, a0) and end (w1, a1).
 * The biases in `state` are subtracted; they do not change. No allocation.
 */
export function integrateImu(
  state: ImuState,
  w0: Vec3Like,
  a0: Vec3Like,
  w1: Vec3Like,
  a1: Vec3Like,
  dt: number,
  gravity: number,
): void {
  const { q, p, v, bg, ba } = state;
  const w0x = w0[0] - bg[0],
    w0y = w0[1] - bg[1],
    w0z = w0[2] - bg[2];
  const w1x = w1[0] - bg[0],
    w1y = w1[1] - bg[1],
    w1z = w1[2] - bg[2];
  const a0x = a0[0] - ba[0],
    a0y = a0[1] - ba[1],
    a0z = a0[2] - ba[2];
  const a1x = a1[0] - ba[0],
    a1y = a1[1] - ba[1],
    a1z = a1[2] - ba[2];
  const wmx = 0.5 * (w0x + w1x),
    wmy = 0.5 * (w0y + w1y),
    wmz = 0.5 * (w0z + w1z);
  const amx = 0.5 * (a0x + a1x),
    amy = 0.5 * (a0y + a1y),
    amz = 0.5 * (a0z + a1z);
  const qx = q[0],
    qy = q[1],
    qz = q[2],
    qw = q[3];
  const h = 0.5 * dt;

  derivative(0, qx, qy, qz, qw, w0x, w0y, w0z, a0x, a0y, a0z, gravity);
  derivative(
    7,
    qx + h * K[0],
    qy + h * K[1],
    qz + h * K[2],
    qw + h * K[3],
    wmx,
    wmy,
    wmz,
    amx,
    amy,
    amz,
    gravity,
  );
  derivative(
    14,
    qx + h * K[7],
    qy + h * K[8],
    qz + h * K[9],
    qw + h * K[10],
    wmx,
    wmy,
    wmz,
    amx,
    amy,
    amz,
    gravity,
  );
  derivative(
    21,
    qx + dt * K[14],
    qy + dt * K[15],
    qz + dt * K[16],
    qw + dt * K[17],
    w1x,
    w1y,
    w1z,
    a1x,
    a1y,
    a1z,
    gravity,
  );

  const sixth = dt / 6;
  let nx = qx + sixth * (K[0] + 2 * K[7] + 2 * K[14] + K[21]);
  let ny = qy + sixth * (K[1] + 2 * K[8] + 2 * K[15] + K[22]);
  let nz = qz + sixth * (K[2] + 2 * K[9] + 2 * K[16] + K[23]);
  let nw = qw + sixth * (K[3] + 2 * K[10] + 2 * K[17] + K[24]);
  const norm = 1 / Math.sqrt(nx * nx + ny * ny + nz * nz + nw * nw);
  nx *= norm;
  ny *= norm;
  nz *= norm;
  nw *= norm;
  q[0] = nx;
  q[1] = ny;
  q[2] = nz;
  q[3] = nw;

  // p' = v: the Runge–Kutta sum for position uses the first three velocity slopes.
  const dd = (dt * dt) / 6;
  p[0] += dt * v[0] + dd * (K[4] + K[11] + K[18]);
  p[1] += dt * v[1] + dd * (K[5] + K[12] + K[19]);
  p[2] += dt * v[2] + dd * (K[6] + K[13] + K[20]);
  v[0] += sixth * (K[4] + 2 * K[11] + 2 * K[18] + K[25]);
  v[1] += sixth * (K[5] + 2 * K[12] + 2 * K[19] + K[26]);
  v[2] += sixth * (K[6] + 2 * K[13] + 2 * K[20] + K[27]);
}

/**
 * Integrates the IMU state and accumulates, over any number of steps, the
 * transition matrix Φ and process noise Q of the 15-dimensional error state:
 *
 *     P ← Φ P Φᵀ + Q
 *
 * One instance is reused for every step; nothing is allocated after
 * construction.
 */
export class ImuPropagator {
  /** Accumulated transition matrix, 15×15 row-major. */
  readonly phi = new Float64Array(IMU_DIM * IMU_DIM);
  /** Accumulated process noise, 15×15 row-major. */
  readonly noise = new Float64Array(IMU_DIM * IMU_DIM);
  /** Total time accumulated, seconds. */
  elapsed = 0;

  private readonly gravity: number;
  private readonly gyroVar: number;
  private readonly gyroWalkVar: number;
  private readonly accelVar: number;
  private readonly accelWalkVar: number;

  // The blocks of one step's transition matrix that are not identity or zero.
  private readonly thetaBg: Mat3 = m3.mat3();
  private readonly pTheta: Mat3 = m3.mat3();
  private readonly pBg: Mat3 = m3.mat3();
  private readonly pBa: Mat3 = m3.mat3();
  private readonly vTheta: Mat3 = m3.mat3();
  private readonly vBg: Mat3 = m3.mat3();
  private readonly vBa: Mat3 = m3.mat3();
  private stepDt = 0;
  /** One step's process noise. */
  private readonly stepNoise = new Float64Array(IMU_DIM * IMU_DIM);

  private readonly r0: Mat3 = m3.mat3();
  private readonly r1: Mat3 = m3.mat3();
  private readonly rMean: Mat3 = m3.mat3();
  private readonly g: Mat3 = m3.mat3();
  private readonly gg: Mat3 = m3.mat3();
  private readonly gr: Mat3 = m3.mat3();
  private readonly p0: Vec3 = v3.vec3();
  private readonly v0: Vec3 = v3.vec3();

  constructor(noise: ImuNoiseModel, gravity: number) {
    this.gravity = gravity;
    this.gyroVar = noise.gyroNoiseDensity ** 2;
    this.gyroWalkVar = noise.gyroBiasRandomWalk ** 2;
    this.accelVar = noise.accelNoiseDensity ** 2;
    this.accelWalkVar = noise.accelBiasRandomWalk ** 2;
    this.reset();
  }

  /** Start a new accumulation: Φ = I, Q = 0. */
  reset(): void {
    this.phi.fill(0);
    for (let i = 0; i < IMU_DIM; i++) this.phi[i * IMU_DIM + i] = 1;
    this.noise.fill(0);
    this.elapsed = 0;
  }

  /**
   * Integrate `state` across one interval and fold the step into Φ and Q.
   *
   * `startPosition` and `startVelocity`, when given, replace the state's own
   * position and velocity at the start of the step inside Φ: the filter
   * passes the values it held before its last update (first estimates) for
   * the first step after that update.
   */
  step(
    state: ImuState,
    w0: Vec3Like,
    a0: Vec3Like,
    w1: Vec3Like,
    a1: Vec3Like,
    dt: number,
    startPosition?: Vec3Like,
    startVelocity?: Vec3Like,
  ): void {
    if (!(dt > 0)) return;
    const { r0, r1, rMean, g, gg, gr } = this;
    m3.fromQuat(state.q, r0);
    v3.copy(startPosition ?? state.p, this.p0);
    v3.copy(startVelocity ?? state.v, this.v0);
    integrateImu(state, w0, a0, w1, a1, dt, this.gravity);
    m3.fromQuat(state.q, r1);
    for (let i = 0; i < 9; i++) rMean[i] = 0.5 * (r0[i] + r1[i]);

    // ∫ R â dτ = v₁ − v₀ − g Δt, and its integral, with g = (0, −gravity, 0).
    const p0 = this.p0,
      v0 = this.v0;
    const dvx = state.v[0] - v0[0];
    const dvy = state.v[1] - v0[1] + this.gravity * dt;
    const dvz = state.v[2] - v0[2];
    const dpx = state.p[0] - p0[0] - v0[0] * dt;
    const dpy = state.p[1] - p0[1] - v0[1] * dt + 0.5 * this.gravity * dt * dt;
    const dpz = state.p[2] - p0[2] - v0[2] * dt;

    const dt2 = dt * dt;
    setSkew(this.vTheta, -dvx, -dvy, -dvz);
    setSkew(this.pTheta, -dpx, -dpy, -dpz);
    setSkew(g, dvx, dvy, dvz);
    for (let i = 0; i < 9; i++) {
      this.thetaBg[i] = -dt * rMean[i];
      this.vBa[i] = -dt * rMean[i];
      // ∫∫ R for R linear in time is Δt² (2 R₀ + R₁) / 6.
      this.pBa[i] = (-dt2 / 6) * (2 * r0[i] + r1[i]);
    }
    // Gyroscope bias tilts the frame in which acceleration is integrated:
    // Φ_v,bg = ∫ [R â]× (∫ R) ≈ [Δv]× R(Δt/3) Δt / 2,   Φ_p,bg ≈ [Δv]× R Δt² / 6.
    for (let i = 0; i < 9; i++) gr[i] = (2 * r0[i] + r1[i]) / 3;
    m3.mul(g, gr, this.vBg);
    for (let i = 0; i < 9; i++) this.vBg[i] *= 0.5 * dt;
    m3.mul(g, rMean, gr);
    for (let i = 0; i < 9; i++) this.pBg[i] = (dt2 / 6) * gr[i];
    this.stepDt = dt;

    // Process noise of the step: ∫ Φ(Δt, τ) G Q_c Gᵀ Φ(Δt, τ)ᵀ dτ.
    // G below is [Δv]× (the specific force times Δt), GGᵀ its square, GR = [Δv]× R.
    const sg = this.gyroVar,
      swg = this.gyroWalkVar,
      sa = this.accelVar,
      swa = this.accelWalkVar;
    const dt3 = dt2 * dt,
      dt4 = dt3 * dt,
      dt5 = dt4 * dt;
    m3.mul(g, m3.transpose(g, gg), gg);
    const q = this.stepNoise;
    const thetaTheta = sg * dt + (swg * dt3) / 3;
    const thetaV = (sg * dt) / 2 + (swg * dt3) / 8;
    const thetaP = (sg * dt2) / 6 + (swg * dt4) / 30;
    const vvI = sa * dt + (swa * dt3) / 3;
    const vvG = (sg * dt) / 3 + (swg * dt3) / 20;
    const vpI = (sa * dt2) / 2 + (swa * dt4) / 8;
    const vpG = (sg * dt2) / 8 + (swg * dt4) / 72;
    const ppI = (sa * dt3) / 3 + (swa * dt5) / 20;
    const ppG = (sg * dt3) / 20 + (swg * dt5) / 252;
    for (let i = 0; i < 3; i++) {
      for (let j = 0; j < 3; j++) {
        const k = 3 * i + j;
        const id = i === j ? 1 : 0;
        const thetaVij = thetaV * g[k];
        const thetaPij = thetaP * g[k];
        const thetaBgij = (-swg * dt2 * rMean[k]) / 2;
        const vBgij = (swg * dt2 * gr[k]) / 6;
        const vBaij = (-swa * dt2 * rMean[k]) / 2;
        const pBgij = (swg * dt3 * gr[k]) / 24;
        const pBaij = (-swa * dt3 * rMean[k]) / 6;
        const vp = vpI * id + vpG * gg[k];
        q[(THETA + i) * IMU_DIM + THETA + j] = thetaTheta * id;
        q[(THETA + i) * IMU_DIM + VEL + j] = thetaVij;
        q[(VEL + j) * IMU_DIM + THETA + i] = thetaVij;
        q[(THETA + i) * IMU_DIM + POS + j] = thetaPij;
        q[(POS + j) * IMU_DIM + THETA + i] = thetaPij;
        q[(THETA + i) * IMU_DIM + BG + j] = thetaBgij;
        q[(BG + j) * IMU_DIM + THETA + i] = thetaBgij;
        q[(VEL + i) * IMU_DIM + VEL + j] = vvI * id + vvG * gg[k];
        q[(VEL + i) * IMU_DIM + POS + j] = vp;
        q[(POS + j) * IMU_DIM + VEL + i] = vp;
        q[(POS + i) * IMU_DIM + POS + j] = ppI * id + ppG * gg[k];
        q[(VEL + i) * IMU_DIM + BG + j] = vBgij;
        q[(BG + j) * IMU_DIM + VEL + i] = vBgij;
        q[(VEL + i) * IMU_DIM + BA + j] = vBaij;
        q[(BA + j) * IMU_DIM + VEL + i] = vBaij;
        q[(POS + i) * IMU_DIM + BG + j] = pBgij;
        q[(BG + j) * IMU_DIM + POS + i] = pBgij;
        q[(POS + i) * IMU_DIM + BA + j] = pBaij;
        q[(BA + j) * IMU_DIM + POS + i] = pBaij;
        q[(BG + i) * IMU_DIM + BG + j] = swg * dt * id;
        q[(BA + i) * IMU_DIM + BA + j] = swa * dt * id;
      }
    }

    // Φ ← Φ_step Φ;  Q ← Φ_step Q Φ_stepᵀ + Q_step.
    this.applyStep(this.phi);
    this.applyStep(this.noise);
    transposeInPlace(this.noise);
    this.applyStep(this.noise);
    const total = this.noise;
    for (let i = 0; i < IMU_DIM * IMU_DIM; i++) total[i] += q[i];
    this.elapsed += dt;
  }

  /**
   * M ← Φ_step M for a 15×15 matrix, using the block structure of one step:
   *
   *     θ' = θ + Φ_θbg bg
   *     p' = Φ_pθ θ + p + Δt v + Φ_pbg bg + Φ_pba ba
   *     v' = Φ_vθ θ + v + Φ_vbg bg + Φ_vba ba
   */
  private applyStep(m: Float64Array): void {
    const { thetaBg, pTheta, pBg, pBa, vTheta, vBg, vBa } = this;
    const dt = this.stepDt;
    const n = IMU_DIM;
    for (let j = 0; j < n; j++) {
      const t0 = m[j],
        t1 = m[n + j],
        t2 = m[2 * n + j];
      const v0 = m[6 * n + j],
        v1 = m[7 * n + j],
        v2 = m[8 * n + j];
      const g0 = m[9 * n + j],
        g1 = m[10 * n + j],
        g2 = m[11 * n + j];
      const a0 = m[12 * n + j],
        a1 = m[13 * n + j],
        a2 = m[14 * n + j];
      for (let i = 0; i < 3; i++) {
        const r = 3 * i;
        m[(POS + i) * n + j] +=
          pTheta[r] * t0 +
          pTheta[r + 1] * t1 +
          pTheta[r + 2] * t2 +
          dt * (i === 0 ? v0 : i === 1 ? v1 : v2) +
          pBg[r] * g0 +
          pBg[r + 1] * g1 +
          pBg[r + 2] * g2 +
          pBa[r] * a0 +
          pBa[r + 1] * a1 +
          pBa[r + 2] * a2;
        m[(VEL + i) * n + j] +=
          vTheta[r] * t0 +
          vTheta[r + 1] * t1 +
          vTheta[r + 2] * t2 +
          vBg[r] * g0 +
          vBg[r + 1] * g1 +
          vBg[r + 2] * g2 +
          vBa[r] * a0 +
          vBa[r + 1] * a1 +
          vBa[r + 2] * a2;
        m[(THETA + i) * n + j] += thetaBg[r] * g0 + thetaBg[r + 1] * g1 + thetaBg[r + 2] * g2;
      }
    }
  }
}

function setSkew(out: Mat3, x: number, y: number, z: number): void {
  out[0] = 0;
  out[1] = -z;
  out[2] = y;
  out[3] = z;
  out[4] = 0;
  out[5] = -x;
  out[6] = -y;
  out[7] = x;
  out[8] = 0;
}

function transposeInPlace(m: Float64Array): void {
  const n = IMU_DIM;
  for (let i = 0; i < n; i++) {
    for (let j = i + 1; j < n; j++) {
      const t = m[i * n + j];
      m[i * n + j] = m[j * n + i];
      m[j * n + i] = t;
    }
  }
}
