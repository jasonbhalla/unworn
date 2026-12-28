import { describe, expect, it } from 'vitest';
import { XRRay, XRRigidTransform } from './geometry.js';
import { IDENTITY_MATRIX, apply, axisAngle, maxDifference, multiply } from './testing/matrix.js';

const QUARTER_TURN_ABOUT_Y = axisAngle([0, 1, 0], Math.PI / 2);

function point(p: DOMPointReadOnly): number[] {
  return [p.x, p.y, p.z, p.w];
}

describe('XRRigidTransform', () => {
  it('defaults to the identity', () => {
    const t = new XRRigidTransform();
    expect(point(t.position)).toEqual([0, 0, 0, 1]);
    expect(point(t.orientation)).toEqual([0, 0, 0, 1]);
    expect(t.matrix).toBeInstanceOf(Float32Array);
    expect(Array.from(t.matrix)).toEqual(IDENTITY_MATRIX);
  });

  it('keeps the position and normalises the orientation', () => {
    const t = new XRRigidTransform({ x: 1, y: -2, z: 3.5 }, { x: 0, y: 2, z: 0, w: 0 });
    expect(point(t.position)).toEqual([1, -2, 3.5, 1]);
    expect(point(t.orientation)).toEqual([0, 1, 0, 0]);
    const u = new XRRigidTransform({}, { x: 1, y: 1, z: 1, w: 1 });
    expect(point(u.orientation)).toEqual([0.5, 0.5, 0.5, 0.5]);
  });

  it('builds the column-major matrix of rotation then translation', () => {
    const [x, y, z, w] = QUARTER_TURN_ABOUT_Y;
    const t = new XRRigidTransform({ x: 1, y: 2, z: 3 }, { x, y, z, w });
    // A quarter turn to the left about +Y sends +X to −Z and +Z to +X.
    const expected = [0, 0, -1, 0, 0, 1, 0, 0, 1, 0, 0, 0, 1, 2, 3, 1];
    expect(maxDifference(t.matrix, expected)).toBeLessThan(1e-6);
    // The matrix maps a point of the described space into the base space: rotate, then translate.
    const mapped = apply(t.matrix, [1, 0, 0, 1]);
    expect(maxDifference(mapped, [1, 2, 2, 1])).toBeLessThan(1e-6);
  });

  it('has an inverse that undoes it, whose own inverse is the original object', () => {
    const [x, y, z, w] = QUARTER_TURN_ABOUT_Y;
    const t = new XRRigidTransform({ x: 1, y: 2, z: 3 }, { x, y, z, w });
    const inverse = t.inverse;
    expect(inverse).toBeInstanceOf(XRRigidTransform);
    expect(inverse.inverse).toBe(t);
    expect(t.inverse).toBe(inverse);
    expect(maxDifference(multiply(t.matrix, inverse.matrix), IDENTITY_MATRIX)).toBeLessThan(1e-6);
    expect(maxDifference(multiply(inverse.matrix, t.matrix), IDENTITY_MATRIX)).toBeLessThan(1e-6);
    // −Rᵀt for this rotation and t = (1, 2, 3).
    expect(maxDifference(point(inverse.position), [3, -2, -1, 1])).toBeLessThan(1e-12);
    expect(maxDifference(point(inverse.orientation), [-x, -y, -z, w])).toBeLessThan(1e-12);
  });

  it('returns the same objects for its attributes every time', () => {
    const t = new XRRigidTransform({ x: 1 });
    expect(t.matrix).toBe(t.matrix);
    expect(t.position).toBe(t.position);
    expect(t.orientation).toBe(t.orientation);
  });

  it('accepts point-like objects such as DOMPointReadOnly', () => {
    class PointLike {
      get x() {
        return 4;
      }
      get y() {
        return 5;
      }
      get z() {
        return 6;
      }
      get w() {
        return 1;
      }
    }
    const t = new XRRigidTransform(new PointLike());
    expect(point(t.position)).toEqual([4, 5, 6, 1]);
  });

  it('rejects a position whose w is not 1', () => {
    expect(() => new XRRigidTransform({ x: 0, y: 0, z: 0, w: 0 })).toThrow(TypeError);
    expect(() => new XRRigidTransform({ w: 2 })).toThrow(TypeError);
  });

  it('rejects components that are not finite', () => {
    expect(() => new XRRigidTransform({ x: NaN })).toThrow(TypeError);
    expect(() => new XRRigidTransform({ y: Infinity })).toThrow(TypeError);
    expect(() => new XRRigidTransform({}, { w: NaN })).toThrow(TypeError);
    expect(() => new XRRigidTransform({}, { x: -Infinity })).toThrow(TypeError);
  });

  it('rejects an orientation of zero length with InvalidStateError', () => {
    let error: unknown;
    try {
      new XRRigidTransform({}, { x: 0, y: 0, z: 0, w: 0 });
    } catch (e) {
      error = e;
    }
    expect(error).toBeInstanceOf(DOMException);
    expect((error as DOMException).name).toBe('InvalidStateError');
  });

  it('rejects arguments that are not dictionaries', () => {
    expect(() => new XRRigidTransform(5 as never)).toThrow(TypeError);
    expect(() => new XRRigidTransform({}, 'up' as never)).toThrow(TypeError);
    // null means "use the defaults", as for any Web IDL dictionary.
    expect(point(new XRRigidTransform(null as never, null as never).position)).toEqual([
      0, 0, 0, 1,
    ]);
  });

  it('describes itself as a platform object would', () => {
    expect(Object.prototype.toString.call(new XRRigidTransform())).toBe(
      '[object XRRigidTransform]',
    );
    expect(XRRigidTransform.name).toBe('XRRigidTransform');
    const descriptor = Object.getOwnPropertyDescriptor(XRRigidTransform.prototype, 'matrix');
    expect(typeof descriptor?.get).toBe('function');
    expect(descriptor?.enumerable).toBe(true);
  });
});

describe('XRRay', () => {
  it('defaults to the origin, looking down −Z', () => {
    const ray = new XRRay();
    expect(point(ray.origin)).toEqual([0, 0, 0, 1]);
    expect(point(ray.direction)).toEqual([0, 0, -1, 0]);
    expect(maxDifference(ray.matrix, IDENTITY_MATRIX)).toBe(0);
  });

  it('takes an origin and normalises the direction', () => {
    const ray = new XRRay({ x: 1, y: 2, z: 3 }, { x: 0, y: 3, z: 4 });
    expect(point(ray.origin)).toEqual([1, 2, 3, 1]);
    expect(maxDifference(point(ray.direction), [0, 0.6, 0.8, 0])).toBeLessThan(1e-12);
  });

  it('fills in the defaults of a partial direction', () => {
    // The dictionary's z defaults to −1, so giving only y tilts the default ray.
    const ray = new XRRay({}, { y: -1 });
    const s = Math.SQRT1_2;
    expect(maxDifference(point(ray.direction), [0, -s, -s, 0])).toBeLessThan(1e-12);
  });

  it('rejects a zero direction, a direction with w ≠ 0 and an origin with w ≠ 1', () => {
    expect(() => new XRRay({}, { x: 0, y: 0, z: 0 })).toThrow(TypeError);
    expect(() => new XRRay({}, { x: 0, y: 0, z: -1, w: 1 })).toThrow(TypeError);
    expect(() => new XRRay({ x: 0, y: 0, z: 0, w: 0 })).toThrow(TypeError);
    expect(() => new XRRay({}, { x: NaN })).toThrow(TypeError);
  });

  it('can be made from a transform: its position, along its −Z', () => {
    const [x, y, z, w] = QUARTER_TURN_ABOUT_Y;
    const ray = new XRRay(new XRRigidTransform({ x: 1, y: 2, z: 3 }, { x, y, z, w }));
    expect(point(ray.origin)).toEqual([1, 2, 3, 1]);
    // Turned a quarter to the left, forward (−Z) becomes −X.
    expect(maxDifference(point(ray.direction), [-1, 0, 0, 0])).toBeLessThan(1e-12);
  });

  it('has a matrix that carries the default ray onto it', () => {
    const cases: [number, number, number][] = [
      [1, 0, 0],
      [-1, 0, 0],
      [0, 1, 0],
      [0, -1, 0],
      [0, 0, -1],
      [0, 0, 1],
      [1, 2, -3],
      [-0.3, 0.2, 0.9],
      [1e-9, 0, 1],
    ];
    for (const [dx, dy, dz] of cases) {
      const ray = new XRRay({ x: 4, y: 5, z: 6 }, { x: dx, y: dy, z: dz });
      const m = ray.matrix;
      const n = Math.hypot(dx, dy, dz);
      expect(maxDifference(apply(m, [0, 0, 0, 1]), [4, 5, 6, 1])).toBeLessThan(1e-6);
      expect(maxDifference(apply(m, [0, 0, -1, 0]), [dx / n, dy / n, dz / n, 0])).toBeLessThan(
        1e-6,
      );
      // The matrix is a rigid transform: its rotation part is orthonormal and right-handed.
      const cx = apply(m, [1, 0, 0, 0]);
      const cy = apply(m, [0, 1, 0, 0]);
      const cz = apply(m, [0, 0, 1, 0]);
      const dot = (a: number[], b: number[]) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
      expect(dot(cx, cx)).toBeCloseTo(1, 5);
      expect(dot(cy, cy)).toBeCloseTo(1, 5);
      expect(dot(cx, cy)).toBeCloseTo(0, 5);
      expect(dot(cx, cz)).toBeCloseTo(0, 5);
      const cross = [
        cx[1] * cy[2] - cx[2] * cy[1],
        cx[2] * cy[0] - cx[0] * cy[2],
        cx[0] * cy[1] - cx[1] * cy[0],
      ];
      expect(maxDifference(cross, cz.slice(0, 3))).toBeLessThan(1e-5);
    }
  });

  it('turns the ray about the X axis when it points straight back', () => {
    // The specification singles this case out: a half turn about (1, 0, 0).
    const ray = new XRRay({}, { x: 0, y: 0, z: 1 });
    expect(
      maxDifference(ray.matrix, [1, 0, 0, 0, 0, -1, 0, 0, 0, 0, -1, 0, 0, 0, 0, 1]),
    ).toBeLessThan(1e-6);
  });

  it('returns the same objects for its attributes every time', () => {
    const ray = new XRRay({ x: 1 }, { x: 1, y: 0, z: 0 });
    expect(ray.matrix).toBe(ray.matrix);
    expect(ray.origin).toBe(ray.origin);
    expect(ray.direction).toBe(ray.direction);
  });
});
