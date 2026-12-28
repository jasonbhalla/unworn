/**
 * The optics between the display panel and the eye.
 *
 * A headset lens is a magnifier: the panel sits just inside its focal length
 * and the eye sees an enlarged virtual image far away. A simple magnifier with
 * a wide field of view distorts: the image is stretched more the further it is
 * from the centre (pincushion distortion), and by a different amount for each
 * colour (lateral chromatic aberration), because the glass bends blue light
 * more than red.
 *
 * The model is radially symmetric about the lens axis. A point on the panel is
 * described by ρ, its offset from the lens axis divided by the focal length
 * (so for an ideal lens, ρ would be the tangent of the angle it is seen at).
 * Through the real lens, colour channel c of that point is seen at the tangent
 *
 *     t_c(ρ) = ρ · (1 + k1 ρ² + k2 ρ⁴) · (1 + a_c + b_c ρ²)
 *
 * The first factor is the distortion of green light; the second is the small
 * extra magnification of red and blue relative to green (zero for green).
 * This polynomial-with-chromatic-scale form is the one used by early consumer
 * headsets' distortion correction, and is enough to reproduce what a wearer
 * sees when the correction is taken away.
 */

export interface LensModel {
  /** Radial distortion of the reference (green) channel. */
  k1: number;
  k2: number;
  /** Extra magnification of red, green and blue at the centre (green is 0). */
  chromaA: [number, number, number];
  /** Growth of that extra magnification with ρ² (green is 0). */
  chromaB: [number, number, number];
  /**
   * The lens's clear field: the tangent of the largest angle from the lens axis
   * at which anything is seen through it. Beyond it is the lens rim. 0 for no limit.
   */
  aperture: number;
}

/** Channel indices. */
export const RED = 0;
export const GREEN = 1;
export const BLUE = 2;

/** Tangent of the angle at which channel `c` of panel radius ρ is seen. */
export function lensDistort(lens: LensModel, c: number, rho: number): number {
  const r2 = rho * rho;
  return (
    rho * (1 + lens.k1 * r2 + lens.k2 * r2 * r2) * (1 + lens.chromaA[c] + lens.chromaB[c] * r2)
  );
}

/** Derivative of `lensDistort` with respect to ρ. */
export function lensDistortDerivative(lens: LensModel, c: number, rho: number): number {
  const r2 = rho * rho;
  const A = 1 + lens.k1 * r2 + lens.k2 * r2 * r2;
  const B = 1 + lens.chromaA[c] + lens.chromaB[c] * r2;
  const dA = 2 * lens.k1 * rho + 4 * lens.k2 * r2 * rho;
  const dB = 2 * lens.chromaB[c] * rho;
  return A * B + rho * (dA * B + A * dB);
}

/**
 * Inverse of `lensDistort`: the panel radius ρ whose channel `c` is seen at
 * tangent `t`. Newton's method; the function is monotonic over the range a
 * panel covers, and converges in a handful of steps.
 */
export function lensUndistort(lens: LensModel, c: number, t: number): number {
  let rho = t / (1 + 0.5 * lens.k1 * t * t);
  for (let i = 0; i < 12; i++) {
    const f = lensDistort(lens, c, rho) - t;
    if (Math.abs(f) < 1e-13) break;
    const d = lensDistortDerivative(lens, c, rho);
    if (!(d > 1e-9)) break;
    rho -= f / d;
  }
  return rho;
}

/**
 * GLSL for the same functions, shared by the compositor (which applies the
 * correction) and the eye simulation (which applies the lens). Kept next to
 * the TypeScript so that the two are changed together.
 */
export const LENS_GLSL = `
uniform vec2 uLensK;        // k1, k2
uniform vec3 uLensChromaA;
uniform vec3 uLensChromaB;
uniform float uLensAperture; // tangent of the edge of the clear field; 0 for no limit

// 1 inside the lens's clear field, falling to 0 at its rim.
float lensAperture(float t) {
  return uLensAperture > 0.0 ? 1.0 - smoothstep(uLensAperture * 0.97, uLensAperture, t) : 1.0;
}

float lensDistort(float rho, float chromaA, float chromaB) {
  float r2 = rho * rho;
  return rho * (1.0 + uLensK.x * r2 + uLensK.y * r2 * r2) * (1.0 + chromaA + chromaB * r2);
}

float lensUndistort(float t, float chromaA, float chromaB) {
  float rho = t / (1.0 + 0.5 * uLensK.x * t * t);
  for (int i = 0; i < 6; i++) {
    float r2 = rho * rho;
    float A = 1.0 + uLensK.x * r2 + uLensK.y * r2 * r2;
    float B = 1.0 + chromaA + chromaB * r2;
    float dA = 2.0 * uLensK.x * rho + 4.0 * uLensK.y * r2 * rho;
    float dB = 2.0 * chromaB * rho;
    float f = rho * A * B - t;
    rho -= f / max(A * B + rho * (dA * B + A * dB), 1e-6);
  }
  return rho;
}
`;
