import { describe, expect, it } from 'vitest';
import { DEG, Matrix, Rng, linalg, m3, m4, pose, quat, v3 } from './index.js';

const close = (a: ArrayLike<number>, b: ArrayLike<number>, tol = 1e-12) => {
  expect(a.length).toBe(b.length);
  for (let i = 0; i < a.length; i++) expect(Math.abs(a[i] - b[i])).toBeLessThanOrEqual(tol);
};

function randomQuat(rng: Rng) {
  return quat.normalize([rng.normal(), rng.normal(), rng.normal(), rng.normal()]);
}

function randomVec(rng: Rng, s = 1) {
  return v3.vec3(rng.normal(0, s), rng.normal(0, s), rng.normal(0, s));
}

describe('quat', () => {
  it('follows the right-hand rule about +Y with −Z forward', () => {
    // A quarter turn to the left (positive yaw) takes "forward" (−Z) to "left" (−X).
    const q = quat.fromYawPitchRoll(90 * DEG, 0, 0);
    close(quat.rotate(q, [0, 0, -1]), [-1, 0, 0], 1e-15);
    // Positive pitch looks up.
    const up = quat.fromYawPitchRoll(0, 90 * DEG, 0);
    close(quat.rotate(up, [0, 0, -1]), [0, 1, 0], 1e-15);
  });

  it('composes like rotation matrices', () => {
    const rng = new Rng(1);
    for (let i = 0; i < 50; i++) {
      const a = randomQuat(rng),
        b = randomQuat(rng),
        v = randomVec(rng);
      close(quat.rotate(quat.mul(a, b), v), quat.rotate(a, quat.rotate(b, v)), 1e-12);
      close(m3.mulVec(m3.mul(m3.fromQuat(a), m3.fromQuat(b)), v), quat.rotate(quat.mul(a, b), v));
      close(quat.rotateInverse(a, quat.rotate(a, v)), v, 1e-12);
    }
  });

  it('exp and log are inverse, including at small angles', () => {
    const rng = new Rng(2);
    for (const s of [1e-9, 1e-5, 0.1, 1, 3]) {
      for (let i = 0; i < 20; i++) {
        const w = v3.scale(v3.normalize(randomVec(rng)), s * rng.float());
        close(quat.toRotVec(quat.fromRotVec(w)), w, 1e-12);
        close(m3.fromRotVec(w), m3.fromQuat(quat.fromRotVec(w)), 1e-12);
      }
    }
  });

  it('round-trips yaw, pitch and roll', () => {
    const rng = new Rng(3);
    for (let i = 0; i < 50; i++) {
      const ypr: [number, number, number] = [
        rng.range(-3, 3),
        rng.range(-1.4, 1.4),
        rng.range(-3, 3),
      ];
      close(quat.toYawPitchRoll(quat.fromYawPitchRoll(...ypr)), ypr, 1e-12);
    }
  });

  it('converts to and from rotation matrices', () => {
    const rng = new Rng(4);
    for (let i = 0; i < 100; i++) {
      const q = randomQuat(rng);
      const back = m3.toQuat(m3.fromQuat(q));
      expect(quat.angleBetween(q, back)).toBeLessThan(1e-7);
    }
  });

  it('slerp moves at constant angular rate', () => {
    const a = quat.fromAxisAngle([0, 1, 0], 0);
    const b = quat.fromAxisAngle([0, 1, 0], 1.2);
    expect(quat.angleBetween(a, quat.slerp(a, b, 0.25))).toBeCloseTo(0.3, 12);
  });

  it('fromTo maps one unit vector onto another', () => {
    const rng = new Rng(5);
    for (let i = 0; i < 50; i++) {
      const a = v3.normalize(randomVec(rng)),
        b = v3.normalize(randomVec(rng));
      close(quat.rotate(quat.fromTo(a, b), a), b, 1e-12);
    }
    close(quat.rotate(quat.fromTo([0, 0, 1], [0, 0, -1]), [0, 0, 1]), [0, 0, -1], 1e-12);
  });
});

describe('mat3', () => {
  it('right Jacobian matches a finite difference of the exponential', () => {
    const rng = new Rng(6);
    const eps = 1e-6;
    for (let n = 0; n < 10; n++) {
      const w = randomVec(rng, 0.7);
      const J = m3.rightJacobian(w);
      const Rt = m3.transpose(m3.fromRotVec(w));
      for (let k = 0; k < 3; k++) {
        const d = v3.vec3();
        d[k] = eps;
        // exp(w)ᵀ exp(w + d) ≈ exp(J d)
        const rel = m3.mul(Rt, m3.fromRotVec(v3.add(w, d)));
        const got = v3.scale(quat.toRotVec(m3.toQuat(rel)), 1 / eps);
        close(got, [J[k], J[3 + k], J[6 + k]], 1e-5);
      }
    }
  });

  it('inverts', () => {
    const rng = new Rng(7);
    const m = Float64Array.from({ length: 9 }, () => rng.normal());
    close(m3.mul(m, m3.invert(m)!), m3.identity(), 1e-10);
  });
});

describe('mat4 and pose', () => {
  it('pose composition agrees with matrix multiplication', () => {
    const rng = new Rng(8);
    for (let i = 0; i < 30; i++) {
      const a = pose.pose(randomVec(rng), randomQuat(rng));
      const b = pose.pose(randomVec(rng), randomQuat(rng));
      const p = randomVec(rng);
      const viaPose = pose.transformPoint(pose.compose(a, b), p);
      const viaMat = m4.transformPoint(m4.mul(pose.toMat4(a), pose.toMat4(b)), p);
      close(viaPose, viaMat, 1e-11);
      close(pose.transformPoint(a, pose.inverseTransformPoint(a, p)), p, 1e-12);
      close(pose.transformPoint(pose.inverse(a), pose.transformPoint(a, p)), p, 1e-12);
      close(m4.mul(pose.toMat4(a), pose.toInverseMat4(a)), m4.identity(), 1e-12);
    }
  });

  it('general inverse', () => {
    const rng = new Rng(9);
    const m = Float64Array.from({ length: 16 }, () => rng.normal());
    close(m4.mul(m, m4.invert(m)!), m4.identity(), 1e-10);
  });

  it('projects the frustum corners to the clip cube', () => {
    const P = m4.perspectiveFromTangents(1.2, 0.8, 1.0, 1.1, 0.1, 50);
    close(m4.transformPoint(P, [-1.2 * 0.1, 1.0 * 0.1, -0.1]), [-1, 1, -1], 1e-12);
    close(m4.transformPoint(P, [0.8 * 50, -1.1 * 50, -50]), [1, -1, 1], 1e-12);
  });

  it('lookAt puts the target on the −Z axis', () => {
    const V = m4.lookAt([1, 2, 3], [4, 2, -1], [0, 1, 0]);
    close(m4.transformPoint(V, [4, 2, -1]), [0, 0, -5], 1e-12);
    close(m4.transformPoint(V, [1, 2, 3]), [0, 0, 0], 1e-12);
  });
});

describe('linalg', () => {
  const randomMatrix = (rng: Rng, r: number, c: number) =>
    new Matrix(
      r,
      c,
      Float64Array.from({ length: r * c }, () => rng.normal()),
    );

  it('products agree with each other', () => {
    const rng = new Rng(10);
    const A = randomMatrix(rng, 5, 7),
      B = randomMatrix(rng, 4, 7),
      C = randomMatrix(rng, 5, 3);
    close(linalg.mulT(A, B).data, linalg.mul(A, linalg.transpose(B)).data, 1e-12);
    close(linalg.tMul(A, C).data, linalg.mul(linalg.transpose(A), C).data, 1e-12);
  });

  it('Cholesky solves symmetric positive-definite systems', () => {
    const rng = new Rng(11);
    const G = randomMatrix(rng, 12, 8);
    const A = linalg.tMul(G, G);
    const B = randomMatrix(rng, 8, 3);
    const X = linalg.solveSPD(A, B)!;
    close(linalg.mul(A, X).data, B.data, 1e-9);
    close(linalg.mul(A, linalg.invertSPD(A)!).data, Matrix.identity(8).data, 1e-9);
    expect(
      linalg.cholesky(
        Matrix.fromRows([
          [1, 2],
          [2, 1],
        ]),
      ),
    ).toBeNull();
  });

  it('LU solves general systems', () => {
    const rng = new Rng(12);
    const A = randomMatrix(rng, 9, 9),
      B = randomMatrix(rng, 9, 2);
    close(linalg.mul(A, linalg.solve(A, B)!).data, B.data, 1e-9);
    expect(linalg.solve(Matrix.zeros(3, 3), Matrix.zeros(3, 1))).toBeNull();
  });

  it('Householder QR gives least squares and preserves norms', () => {
    const rng = new Rng(13);
    const A = randomMatrix(rng, 20, 6),
      b = randomMatrix(rng, 20, 1);
    const x = linalg.leastSquares(A, b)!;
    // Normal equations: Aᵀ(Ax − b) = 0
    const residual = linalg.sub(linalg.mul(A, x), b);
    for (const v of linalg.tMul(A, residual).data) expect(Math.abs(v)).toBeLessThan(1e-10);

    const R = A.clone(),
      Qtb = b.clone();
    linalg.householderQR(R, [Qtb]);
    for (let i = 1; i < 20; i++)
      for (let j = 0; j < Math.min(i, 6); j++) expect(R.get(i, j)).toBe(0);
    close(linalg.tMul(R, R).data, linalg.tMul(A, A).data, 1e-10);
    const norm = (m: Matrix) => Math.sqrt(m.data.reduce((s, v) => s + v * v, 0));
    expect(norm(Qtb)).toBeCloseTo(norm(b), 10);
  });

  it('QR projects onto the left null space', () => {
    // Rows of Qᵀ below the rank of Hf annihilate Hf: the MSCKF trick.
    const rng = new Rng(14);
    const Hf = randomMatrix(rng, 10, 3),
      Hx = randomMatrix(rng, 10, 21);
    const f = randomMatrix(rng, 3, 1),
      x = randomMatrix(rng, 21, 1);
    const r = linalg.add(linalg.mul(Hf, f), linalg.mul(Hx, x));
    const Hf2 = Hf.clone(),
      Hx2 = Hx.clone(),
      r2 = r.clone();
    linalg.householderQR(Hf2, [Hx2, r2]);
    const H0 = linalg.getBlock(Hx2, 3, 0, 7, 21);
    const r0 = linalg.getBlock(r2, 3, 0, 7, 1);
    // The projected residual depends on x only, whatever f was.
    close(r0.data, linalg.mul(H0, x).data, 1e-10);
  });

  it('Jacobi eigen-decomposition reconstructs the matrix', () => {
    const rng = new Rng(15);
    const G = randomMatrix(rng, 6, 6);
    const A = linalg.add(G, linalg.transpose(G));
    const { values, vectors } = linalg.eigenSymmetric(A);
    for (let i = 1; i < 6; i++) expect(values[i]).toBeGreaterThanOrEqual(values[i - 1]);
    const back = linalg.mulT(linalg.mul(vectors, Matrix.diagonal(values)), vectors);
    close(back.data, A.data, 1e-9);
    close(linalg.tMul(vectors, vectors).data, Matrix.identity(6).data, 1e-10);
  });
});

describe('Rng', () => {
  it('is reproducible and forks are independent of each other', () => {
    const a = new Rng(42),
      b = new Rng(42);
    for (let i = 0; i < 100; i++) expect(a.uint32()).toBe(b.uint32());
    const f1 = new Rng(42).fork('gyro'),
      f2 = new Rng(42).fork('gyro'),
      f3 = new Rng(42).fork('accel');
    const x = f1.uint32();
    expect(f2.uint32()).toBe(x);
    expect(f3.uint32()).not.toBe(x);
    expect(new Rng('room').uint32()).toBe(new Rng('room').uint32());
  });

  it('produces the reference xoshiro128** sequence', () => {
    // State (1, 2, 3, 4) is the customary check for this generator.
    const r = new Rng(0) as unknown as { s0: number; s1: number; s2: number; s3: number };
    r.s0 = 1;
    r.s1 = 2;
    r.s2 = 3;
    r.s3 = 4;
    const out = [0, 0, 0, 0].map(() => (r as unknown as Rng).uint32());
    expect(out).toEqual([11520, 0, 5927040, 70819200]);
  });

  it('has the right moments', () => {
    const rng = new Rng(7);
    const n = 200_000;
    let su = 0,
      sn = 0,
      sn2 = 0;
    for (let i = 0; i < n; i++) {
      const u = rng.float();
      expect(u).toBeGreaterThanOrEqual(0);
      expect(u).toBeLessThan(1);
      su += u;
      const z = rng.normal();
      sn += z;
      sn2 += z * z;
    }
    expect(su / n).toBeCloseTo(0.5, 2);
    expect(sn / n).toBeCloseTo(0, 2);
    expect(sn2 / n).toBeCloseTo(1, 2);
  });
});
