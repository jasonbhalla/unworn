import { describe, expect, it } from 'vitest';
import { XRDepthInformation } from './depth.js';
import type { XRFrame } from './frame.js';
import { XRRigidTransform } from './geometry.js';
import type { XRView } from './pose.js';
import type { RuntimeDepthImage, RuntimeDepthSupport } from './runtime.js';
import type { XRSession } from './session.js';
import type { XRReferenceSpace } from './space.js';
import { createXRSystem } from './system.js';
import type { XRSessionInit } from './system.js';
import { GL, createFakeTextureGL, textureState } from './testing/fake-gl.js';
import type { FakeTexture, FakeTextureGL } from './testing/fake-gl.js';
import {
  FakeRuntime,
  depthRuntime,
  fakeController,
  fakeDepthImage,
} from './testing/fake-runtime.js';
import { inFrame, startSession } from './testing/harness.js';
import { apply, project } from './testing/matrix.js';
import { XRWebGLBinding, XRWebGLDepthInformation } from './webgl-binding.js';

function errorName(call: () => unknown): string {
  try {
    call();
  } catch (error) {
    return error instanceof DOMException ? error.name : (error as Error).constructor.name;
  }
  return 'no error';
}

/** A 4×3 image of millimetres that tells every cell apart: 1000 + 100·row + column. */
function gradient(): RuntimeDepthImage {
  return fakeDepthImage(4, 3, (column, row) => 1000 + 100 * row + column);
}

interface GPUSession {
  runtime: FakeRuntime;
  session: XRSession;
  space: XRReferenceSpace;
  gl: FakeTextureGL;
  binding: XRWebGLBinding;
}

/** Start an AR session granted depth for shaders, with a binding on a fake context. */
async function startGPU(
  options: {
    support?: Partial<RuntimeDepthSupport>;
    depthSensing?: Partial<NonNullable<XRSessionInit['depthSensing']>>;
    webgl?: 1 | 2;
  } = {},
): Promise<GPUSession> {
  const runtime = depthRuntime(options.support);
  const { session } = await startSession(runtime, 'immersive-ar', {
    requiredFeatures: ['depth-sensing'],
    depthSensing: {
      usagePreference: ['gpu-optimized'],
      dataFormatPreference: [],
      ...options.depthSensing,
    },
  });
  const space = await session.requestReferenceSpace('local');
  const gl = createFakeTextureGL(options.webgl ?? 2);
  const binding = new XRWebGLBinding(session, gl);
  return { runtime, session, space, gl, binding };
}

/** Run page code in a frame with the frame's views at hand. */
function withViews<T>(
  { runtime, session, space }: GPUSession,
  draw: (views: readonly XRView[], frame: XRFrame) => T,
): T {
  return inFrame(runtime, session, (frame) => {
    const pose = frame.getViewerPose(space);
    if (pose === null) throw new Error('No viewer pose.');
    return draw(pose.views, frame);
  });
}

/** The fake texture behind a depth information object. */
function textureOf(info: XRWebGLDepthInformation | null): FakeTexture {
  if (info === null) throw new Error('No depth information.');
  return info.texture as unknown as FakeTexture;
}

/** Put a context into a state that an upload must work around and then put back. */
function disturb(gl: FakeTextureGL): void {
  const page2D = gl.createTexture()!;
  gl.activeTexture(GL.TEXTURE0 + 3);
  gl.bindTexture(GL.TEXTURE_2D, page2D);
  gl.pixelStorei(GL.UNPACK_ALIGNMENT, 8);
  gl.pixelStorei(GL.UNPACK_FLIP_Y_WEBGL, true);
  gl.pixelStorei(GL.UNPACK_PREMULTIPLY_ALPHA_WEBGL, true);
  if (gl.version === 2) {
    const pageArray = gl.createTexture()!;
    gl.bindTexture(GL.TEXTURE_2D_ARRAY, pageArray);
    gl.pixelStorei(GL.UNPACK_ROW_LENGTH, 7);
    gl.pixelStorei(GL.UNPACK_SKIP_ROWS, 1);
    gl.pixelStorei(GL.UNPACK_SKIP_PIXELS, 2);
    gl.pixelStorei(GL.UNPACK_IMAGE_HEIGHT, 5);
    gl.pixelStorei(GL.UNPACK_SKIP_IMAGES, 1);
    gl.bindBuffer(GL.PIXEL_UNPACK_BUFFER, { page: 'buffer' });
  }
  gl.calls.length = 0;
}

describe('new XRWebGLBinding()', () => {
  it('takes an immersive session and a WebGL context', async () => {
    const { session } = await startSession(new FakeRuntime());
    const binding = new XRWebGLBinding(session, createFakeTextureGL());
    expect(Object.prototype.toString.call(binding)).toBe('[object XRWebGLBinding]');
    // Libraries take createProjectionLayer as the sign that the Layers API can be used.
    expect('createProjectionLayer' in XRWebGLBinding.prototype).toBe(false);
    expect('getDepthInformation' in XRWebGLBinding.prototype).toBe(true);
  });

  it('checks its arguments', async () => {
    const { session } = await startSession(new FakeRuntime());
    const gl = createFakeTextureGL();
    type Loose = new (...values: unknown[]) => XRWebGLBinding;
    const Binding = XRWebGLBinding as unknown as Loose;
    expect(errorName(() => new Binding(session))).toBe('TypeError');
    expect(errorName(() => new Binding({}, gl))).toBe('TypeError');
    expect(errorName(() => new Binding(session, {}))).toBe('TypeError');
    expect(errorName(() => new Binding(session, null))).toBe('TypeError');
  });

  it('throws InvalidStateError for an ended session, a lost context or an inline session', async () => {
    const runtime = new FakeRuntime();
    const { xr, session } = await startSession(runtime);
    const lost = createFakeTextureGL();
    lost.lost = true;
    expect(errorName(() => new XRWebGLBinding(session, lost))).toBe('InvalidStateError');
    const inline = await xr.requestSession('inline');
    expect(errorName(() => new XRWebGLBinding(inline, createFakeTextureGL()))).toBe(
      'InvalidStateError',
    );
    await session.end();
    expect(errorName(() => new XRWebGLBinding(session, createFakeTextureGL()))).toBe(
      'InvalidStateError',
    );
  });

  it('wants an XR compatible context when the embedder asks for that check', async () => {
    const xr = createXRSystem(new FakeRuntime(), { requireXRCompatible: true });
    const session = await xr.requestSession('immersive-vr');
    const gl = createFakeTextureGL();
    expect(errorName(() => new XRWebGLBinding(session, gl))).toBe('InvalidStateError');
    gl.attributes = { xrCompatible: true };
    expect(errorName(() => new XRWebGLBinding(session, gl))).toBe('no error');
  });
});

describe('XRWebGLBinding.getDepthInformation', () => {
  it('throws NotSupportedError on a session without depth sensing', async () => {
    const runtime = new FakeRuntime();
    const { session } = await startSession(runtime);
    const space = await session.requestReferenceSpace('local');
    const binding = new XRWebGLBinding(session, createFakeTextureGL());
    const name = inFrame(runtime, session, (frame) => {
      const view = frame.getViewerPose(space)!.views[0];
      return errorName(() => binding.getDepthInformation(view));
    });
    expect(name).toBe('NotSupportedError');
  });

  it("throws InvalidStateError when the session's usage is 'cpu-optimized'", async () => {
    const gpu = await startGPU({ depthSensing: { usagePreference: ['cpu-optimized'] } });
    gpu.runtime.depthImages = [gradient(), gradient()];
    withViews(gpu, (views) => {
      expect(errorName(() => gpu.binding.getDepthInformation(views[0]))).toBe('InvalidStateError');
    });
    expect(gpu.gl.calls).toEqual([]);
  });

  it('throws InvalidStateError outside the animation frame the view came from', async () => {
    const gpu = await startGPU();
    const { runtime, session, binding } = gpu;
    runtime.depthImages = [gradient(), gradient()];
    const kept = withViews(gpu, (views) => {
      expect(errorName(() => binding.getDepthInformation({} as XRView))).toBe('TypeError');
      expect(errorName(() => (binding.getDepthInformation as () => unknown)())).toBe('TypeError');
      return views[0];
    });
    // After the callback.
    expect(errorName(() => binding.getDepthInformation(kept))).toBe('InvalidStateError');
    // In a later frame, with the earlier frame's view.
    withViews(gpu, () => {
      expect(errorName(() => binding.getDepthInformation(kept))).toBe('InvalidStateError');
    });
    // In an input event, whose frame is not an animation frame.
    runtime.inputs = [fakeController('R', 'right')];
    runtime.frame();
    let during = 'not fired';
    session.addEventListener('selectstart', () => {
      during = errorName(() => binding.getDepthInformation(kept));
    });
    runtime.inputs = [fakeController('R', 'right', { selecting: true })];
    runtime.frame();
    expect(during).toBe('InvalidStateError');
    expect(gpu.gl.calls).toEqual([]);
  });

  it("throws InvalidStateError for a view of another session's frame", async () => {
    const first = await startGPU();
    first.runtime.depthImages = [gradient(), gradient()];
    const view = withViews(first, (views) => views[0]);
    await first.session.end();
    const second = await startGPU();
    second.runtime.depthImages = [gradient(), gradient()];
    withViews(second, () => {
      expect(errorName(() => second.binding.getDepthInformation(view))).toBe('InvalidStateError');
    });
  });

  it('returns null when the device has no depth, depth is paused or the context is lost', async () => {
    const gpu = await startGPU();
    const { runtime, session, binding, gl } = gpu;
    withViews(gpu, (views) => {
      expect(binding.getDepthInformation(views[0])).toBeNull();
    });
    runtime.depthImages = [gradient(), gradient()];
    withViews(gpu, (views) => {
      session.pauseDepthSensing();
      expect(binding.getDepthInformation(views[0])).toBeNull();
    });
    expect(runtime.depthCalls).toEqual([0]);
    withViews(gpu, (views) => {
      session.resumeDepthSensing();
      gl.lost = true;
      expect(binding.getDepthInformation(views[0])).toBeNull();
      gl.lost = false;
      expect(binding.getDepthInformation(views[0])).not.toBeNull();
    });
    expect(gl.errors).toEqual([]);
  });
});

describe('a raw depth texture', () => {
  it("is a LUMINANCE_ALPHA texture for 'luminance-alpha': low byte, then high byte", async () => {
    const gpu = await startGPU({ depthSensing: { dataFormatPreference: ['luminance-alpha'] } });
    gpu.runtime.depthImages = [gradient(), gradient()];
    withViews(gpu, (views) => {
      const info = gpu.binding.getDepthInformation(views[0]);
      expect(info).toBeInstanceOf(XRWebGLDepthInformation);
      expect(info).toBeInstanceOf(XRDepthInformation);
      expect(Object.prototype.toString.call(info)).toBe('[object XRWebGLDepthInformation]');
      expect(info?.width).toBe(4);
      expect(info?.height).toBe(3);
      expect(info?.rawValueToMeters).toBe(0.001);
      expect(info?.textureType).toBe('texture');
      expect(info?.imageIndex).toBeNull();
      expect(info?.texture).toBe(info?.texture);
      const texture = textureOf(info);
      expect(texture.target).toBe(GL.TEXTURE_2D);
      expect(texture.internalFormat).toBe(GL.LUMINANCE_ALPHA);
      expect(texture.format).toBe(GL.LUMINANCE_ALPHA);
      expect(texture.type).toBe(GL.UNSIGNED_BYTE);
      expect([texture.width, texture.height, texture.layers]).toEqual([4, 3, 1]);
      // The device's rows, bottom row first, each value as two bytes.
      const bytes = texture.pixels as Uint8Array;
      expect(bytes).toBeInstanceOf(Uint8Array);
      expect(bytes.length).toBe(4 * 3 * 2);
      const value = (index: number) => bytes[2 * index] + 256 * bytes[2 * index + 1];
      expect([0, 1, 2, 3, 4, 11].map(value)).toEqual([1000, 1001, 1002, 1003, 1100, 1203]);
      expect([bytes[0], bytes[1]]).toEqual([1000 & 0xff, 1000 >> 8]);
    });
    expect(gpu.gl.errors).toEqual([]);
  });

  it('is sampled without filtering and without wrapping', async () => {
    const gpu = await startGPU();
    gpu.runtime.depthImages = [gradient(), gradient()];
    withViews(gpu, (views) => {
      const texture = textureOf(gpu.binding.getDepthInformation(views[0]));
      expect(texture.parameters.get(GL.TEXTURE_MIN_FILTER)).toBe(GL.NEAREST);
      expect(texture.parameters.get(GL.TEXTURE_MAG_FILTER)).toBe(GL.NEAREST);
      expect(texture.parameters.get(GL.TEXTURE_WRAP_S)).toBe(GL.CLAMP_TO_EDGE);
      expect(texture.parameters.get(GL.TEXTURE_WRAP_T)).toBe(GL.CLAMP_TO_EDGE);
    });
  });

  it('maps view coordinates into the texture, whose first row is the bottom of the image', async () => {
    const gpu = await startGPU();
    gpu.runtime.depthImages = [gradient(), gradient()];
    withViews(gpu, (views) => {
      const info = gpu.binding.getDepthInformation(views[0])!;
      const bytes = textureOf(info).pixels as Uint8Array;
      /** What a shader reads at a normalised view coordinate (origin top left, y down). */
      const sample = (x: number, y: number): number => {
        const [u, v, , w] = apply(info.normDepthBufferFromNormView.matrix, [x, y, 0, 1]);
        expect(w).toBe(1);
        const column = Math.min(3, Math.floor(u * 4));
        const row = Math.min(2, Math.floor(v * 3));
        const index = row * 4 + column;
        return bytes[2 * index] + 256 * bytes[2 * index + 1];
      };
      // The top left of the view is the left end of the device's top row, which is row 2.
      expect(sample(0.01, 0.01)).toBe(1200);
      expect(sample(0.99, 0.01)).toBe(1203);
      expect(sample(0.01, 0.99)).toBe(1000);
      expect(sample(0.6, 0.5)).toBe(1102);
      // Still a rigid transform: half a turn, so its matrix has determinant +1.
      const m = info.normDepthBufferFromNormView.matrix;
      expect([m[0], m[5], m[10], m[13]]).toEqual([1, -1, -1, 1]);
    });
  });

  it("is an R32F texture for 'float32', in the device's own unit", async () => {
    const gpu = await startGPU({ depthSensing: { dataFormatPreference: ['float32'] } });
    gpu.runtime.depthImages = [gradient(), gradient()];
    withViews(gpu, (views) => {
      const info = gpu.binding.getDepthInformation(views[1])!;
      const texture = textureOf(info);
      expect(texture.internalFormat).toBe(GL.R32F);
      expect(texture.format).toBe(GL.RED);
      expect(texture.type).toBe(GL.FLOAT);
      expect(texture.pixels).toBeInstanceOf(Float32Array);
      expect([...(texture.pixels as Float32Array)].slice(0, 5)).toEqual([
        1000, 1001, 1002, 1003, 1100,
      ]);
      expect(info.rawValueToMeters).toBe(0.001);
    });
    expect(gpu.gl.errors).toEqual([]);
  });

  it("is an R16UI texture for 'unsigned-short'", async () => {
    const gpu = await startGPU({ depthSensing: { dataFormatPreference: ['unsigned-short'] } });
    gpu.runtime.depthImages = [gradient(), gradient()];
    withViews(gpu, (views) => {
      const info = gpu.binding.getDepthInformation(views[0])!;
      const texture = textureOf(info);
      expect(texture.internalFormat).toBe(GL.R16UI);
      expect(texture.format).toBe(GL.RED_INTEGER);
      expect(texture.type).toBe(GL.UNSIGNED_SHORT);
      expect(texture.pixels).toBeInstanceOf(Uint16Array);
      expect([...(texture.pixels as Uint16Array)]).toEqual([
        1000, 1001, 1002, 1003, 1100, 1101, 1102, 1103, 1200, 1201, 1202, 1203,
      ]);
      expect(info.rawValueToMeters).toBe(0.001);
    });
    expect(gpu.gl.errors).toEqual([]);
  });

  it('converts a device that reports floats to millimetres for the 16-bit formats', async () => {
    const gpu = await startGPU({ depthSensing: { dataFormatPreference: ['unsigned-short'] } });
    const data = new Float32Array([1.25, 0, NaN, 70]);
    gpu.runtime.depthImages = [{ width: 2, height: 2, data, rawValueToMeters: 1 }];
    withViews(gpu, (views) => {
      const info = gpu.binding.getDepthInformation(views[0])!;
      expect([...(textureOf(info).pixels as Uint16Array)]).toEqual([1250, 0, 0, 65535]);
      expect(info.rawValueToMeters).toBe(0.001);
    });
  });

  it('gives each view its own texture, filled once per frame', async () => {
    const gpu = await startGPU();
    const { runtime, binding, gl } = gpu;
    runtime.depthImages = [gradient(), fakeDepthImage(2, 2, () => 700)];
    const first = withViews(gpu, (views) => {
      const left = binding.getDepthInformation(views[0])!;
      const right = binding.getDepthInformation(views[1])!;
      expect(left.texture).not.toBe(right.texture);
      expect([right.width, right.height]).toEqual([2, 2]);
      // Asking again in the same frame gives the same texture without another upload.
      expect(binding.getDepthInformation(views[0])!.texture).toBe(left.texture);
      return [left.texture, right.texture];
    });
    expect(gl.calls).toEqual(['createTexture', 'texImage2D', 'createTexture', 'texImage2D']);
    expect(runtime.depthCalls).toEqual([0, 1]);

    // The next frame refills the same textures in place.
    gl.calls.length = 0;
    runtime.depthImages = [fakeDepthImage(4, 3, () => 2222), fakeDepthImage(2, 2, () => 900)];
    withViews(gpu, (views) => {
      const left = binding.getDepthInformation(views[0])!;
      expect(left.texture).toBe(first[0]);
      const bytes = textureOf(left).pixels as Uint8Array;
      expect(bytes[0] + 256 * bytes[1]).toBe(2222);
    });
    expect(gl.calls).toEqual(['texSubImage2D']);

    // An image of another size gets the same texture a new image.
    gl.calls.length = 0;
    runtime.depthImages = [fakeDepthImage(8, 6, () => 3000)];
    withViews(gpu, (views) => {
      const left = binding.getDepthInformation(views[0])!;
      expect(left.texture).toBe(first[0]);
      expect([left.width, left.height]).toEqual([8, 6]);
      expect(textureOf(left).width).toBe(8);
    });
    expect(gl.calls).toEqual(['texImage2D']);
    expect(gl.errors).toEqual([]);
  });

  it('makes a new texture when the page deleted the old one', async () => {
    const gpu = await startGPU();
    const { runtime, binding, gl } = gpu;
    runtime.depthImages = [gradient(), gradient()];
    const before = withViews(gpu, (views) => binding.getDepthInformation(views[0])!.texture);
    gl.deleteTexture(before as unknown as FakeTexture);
    withViews(gpu, (views) => {
      const info = binding.getDepthInformation(views[0])!;
      expect(info.texture).not.toBe(before);
      expect(textureOf(info).pixels).not.toBeNull();
    });
    expect(gl.errors).toEqual([]);
  });

  it("needs WebGL 2 for all but 'luminance-alpha'", async () => {
    const plain = await startGPU({ webgl: 1 });
    plain.runtime.depthImages = [gradient(), gradient()];
    withViews(plain, (views) => {
      const info = plain.binding.getDepthInformation(views[0])!;
      expect(textureOf(info).internalFormat).toBe(GL.LUMINANCE_ALPHA);
    });
    expect(plain.gl.errors).toEqual([]);
    await plain.session.end();

    const float = await startGPU({ webgl: 1, depthSensing: { dataFormatPreference: ['float32'] } });
    float.runtime.depthImages = [gradient(), gradient()];
    withViews(float, (views) => {
      expect(float.binding.getDepthInformation(views[0])).toBeNull();
    });
    expect(float.gl.calls).toEqual([]);
    expect(float.gl.errors).toEqual([]);
  });

  it('keeps its texture to the frame it was made in', async () => {
    const gpu = await startGPU();
    gpu.runtime.depthImages = [gradient(), gradient()];
    const info = withViews(gpu, (views) => {
      const made = gpu.binding.getDepthInformation(views[0])!;
      expect(made.isValid).toBe(true);
      return made;
    });
    expect(info.isValid).toBe(false);
    // "Access the depth buffer": the texture is out of reach once the callback has returned.
    expect(errorName(() => info.texture)).toBe('InvalidStateError');
    withViews(gpu, () => {
      expect(errorName(() => info.texture)).toBe('InvalidStateError');
    });
    // The description of the texture is not the texture, and stays readable.
    expect(info.textureType).toBe('texture');
    expect(info.imageIndex).toBeNull();
    expect([info.width, info.height, info.rawValueToMeters]).toEqual([4, 3, 0.001]);
    expect(info.normDepthBufferFromNormView).toBeInstanceOf(XRRigidTransform);
  });

  it("has the view's geometry, or the sensor's when depth need not match the view", async () => {
    const lined = await startGPU();
    lined.runtime.depthImages = [gradient(), gradient()];
    withViews(lined, (views) => {
      const info = lined.binding.getDepthInformation(views[1])!;
      expect(info.projectionMatrix).toBe(views[1].projectionMatrix);
      expect(info.transform).toBe(views[1].transform);
      expect(info.depthNear).toBe(lined.session.renderState.depthNear);
      expect(info.depthFar).toBe(lined.session.renderState.depthFar);
    });
    await lined.session.end();

    const loose = await startGPU({ depthSensing: { matchDepthView: false } });
    const sensor = {
      fov: { left: 0.5, right: 0.5, up: 0.5, down: 0.5 },
      originFromSensor: { p: [0, 0.1, 0] as const, q: [0, 0, 0, 1] as const },
    };
    loose.runtime.depthImages = [
      { ...gradient(), sensor },
      { ...gradient(), sensor },
    ];
    withViews(loose, (views) => {
      const info = loose.binding.getDepthInformation(views[0])!;
      // As the sensor saw it: the device's values, not reprojected.
      const bytes = textureOf(info).pixels as Uint8Array;
      expect(bytes[0] + 256 * bytes[1]).toBe(1000);
      expect(info.projectionMatrix).not.toBe(views[0].projectionMatrix);
      expect(project(info.projectionMatrix, [1, 0, -2]).x).toBeCloseTo(1, 6);
      expect(info.transform.position.y).toBeCloseTo(0.1, 6);
      expect(info.transform.position.x).toBeCloseTo(0, 6);
    });
    expect(loose.gl.errors).toEqual([]);
  });

  it('is reprojected into the view from a sensor elsewhere when depth must match the view', async () => {
    const gpu = await startGPU({ depthSensing: { dataFormatPreference: ['float32'] } });
    // The sensor is 10 cm in front of the head; the wall it sees at 2 m is 2.1 m from the eyes.
    const sensor = {
      fov: { left: 1.5, right: 1.5, up: 1.5, down: 1.5 },
      originFromSensor: { p: [0, 0, -0.1] as const, q: [0, 0, 0, 1] as const },
    };
    const wall = { ...fakeDepthImage(30, 30, () => 2000), sensor };
    gpu.runtime.depthImages = [wall, wall];
    withViews(gpu, (views) => {
      const info = gpu.binding.getDepthInformation(views[0])!;
      expect(info.projectionMatrix).toBe(views[0].projectionMatrix);
      const values = textureOf(info).pixels as Float32Array;
      expect(values.length).toBe(900);
      for (const value of values) expect(value).toBe(2100);
    });
  });

  it('leaves the WebGL state of the page as it found it', async () => {
    for (const webgl of [1, 2] as const) {
      const gpu = await startGPU({ webgl });
      const { runtime, binding, gl } = gpu;
      runtime.depthImages = [gradient(), gradient()];
      disturb(gl);
      const before = textureState(gl);
      withViews(gpu, (views) => {
        const info = binding.getDepthInformation(views[0])!;
        // Read as written, in spite of the alignment, flipping and premultiplying the page set.
        const bytes = textureOf(info).pixels as Uint8Array;
        expect(bytes[0] + 256 * bytes[1]).toBe(1000);
        expect(bytes[22] + 256 * bytes[23]).toBe(1203);
        binding.getDepthInformation(views[1]);
      });
      expect(gl.calls).toEqual(['createTexture', 'texImage2D', 'createTexture', 'texImage2D']);
      expect(textureState(gl)).toEqual(before);
      // And again for the refill in place.
      withViews(gpu, (views) => void binding.getDepthInformation(views[0]));
      expect(textureState(gl)).toEqual(before);
      expect(gl.errors).toEqual([]);
      await gpu.session.end();
    }
  });
});

describe('a depth-buffer texture', () => {
  const support: Partial<RuntimeDepthSupport> = { textureEncoding: 'depth-buffer' };

  /** The value a depth buffer holds for a point `metres` ahead, under a view's projection. */
  function bufferValue(view: XRView, metres: number): number {
    return project(view.projectionMatrix, [0, 0, -metres]).z * 0.5 + 0.5;
  }

  it('is one R32F array texture with a layer per view', async () => {
    const gpu = await startGPU({ support });
    expect(gpu.session.depthDataFormat).toBe('float32');
    gpu.runtime.depthImages = [gradient(), fakeDepthImage(4, 3, () => 2500)];
    withViews(gpu, (views) => {
      const info = gpu.binding.getDepthInformation(views[0])!;
      expect(info.textureType).toBe('texture-array');
      expect(info.imageIndex).toBe(0);
      expect([info.width, info.height]).toEqual([4, 3]);
      const texture = textureOf(info);
      expect(texture.target).toBe(GL.TEXTURE_2D_ARRAY);
      expect(texture.internalFormat).toBe(GL.R32F);
      expect(texture.format).toBe(GL.RED);
      expect(texture.type).toBe(GL.FLOAT);
      expect([texture.width, texture.height, texture.layers]).toEqual([4, 3, 2]);
      expect(texture.parameters.get(GL.TEXTURE_MIN_FILTER)).toBe(GL.NEAREST);
      expect(texture.parameters.get(GL.TEXTURE_MAG_FILTER)).toBe(GL.NEAREST);
      // The other view's information names the same texture and its own layer.
      const right = gpu.binding.getDepthInformation(views[1])!;
      expect(right.texture).toBe(info.texture);
      expect(right.imageIndex).toBe(1);
    });
    expect(gpu.gl.calls).toEqual(['createTexture', 'texImage3D']);
    expect(gpu.gl.errors).toEqual([]);
  });

  it('is the same texture whatever data format the page insisted on', async () => {
    const gpu = await startGPU({
      support,
      depthSensing: { dataFormatPreference: ['unsigned-short'] },
    });
    expect(gpu.session.depthDataFormat).toBe('unsigned-short');
    gpu.runtime.depthImages = [gradient(), gradient()];
    withViews(gpu, (views) => {
      const info = gpu.binding.getDepthInformation(views[0])!;
      expect(info.textureType).toBe('texture-array');
      const texture = textureOf(info);
      expect(texture.internalFormat).toBe(GL.R32F);
      expect(texture.pixels).toBeInstanceOf(Float32Array);
      expect(info.rawValueToMeters).toBe(1);
    });
    expect(gpu.gl.errors).toEqual([]);
  });

  it('holds what a depth buffer would hold for the real world under the view projection', async () => {
    const gpu = await startGPU({ support });
    const image = gradient();
    image.data[5] = 0; // no reading
    image.data[6] = 50; // 5 cm: nearer than the near plane
    image.data[7] = 65535; // 65.5 m
    gpu.runtime.depthImages = [image, fakeDepthImage(4, 3, () => 2500)];
    withViews(gpu, (views) => {
      const info = gpu.binding.getDepthInformation(views[0])!;
      const values = textureOf(info).pixels as Float32Array;
      expect(values.length).toBe(4 * 3 * 2);
      // Layer 0, the device's rows from the bottom.
      expect(values[0]).toBeCloseTo(bufferValue(views[0], 1.0), 6);
      expect(values[3]).toBeCloseTo(bufferValue(views[0], 1.003), 6);
      expect(values[4]).toBeCloseTo(bufferValue(views[0], 1.1), 6);
      expect(values[11]).toBeCloseTo(bufferValue(views[0], 1.203), 6);
      expect(values[7]).toBeCloseTo(bufferValue(views[0], 65.535), 6);
      // Where there is no reading nothing may be hidden: the far end of the range.
      expect(values[5]).toBe(1);
      // Nearer than the near plane is the near end.
      expect(values[6]).toBe(0);
      // Layer 1 is the second view, filled although the page asked only for the first.
      for (let i = 12; i < 24; i++) expect(values[i]).toBeCloseTo(bufferValue(views[1], 2.5), 6);
      // The values are in order of distance and inside the range.
      expect(values[0]).toBeGreaterThan(0.8);
      expect(values[0]).toBeLessThan(values[4]);
      expect(values[11]).toBeLessThan(values[12]);
      expect(values[12]).toBeLessThan(1);
    });
    expect(gpu.runtime.depthCalls).toEqual([0, 1]);
  });

  it('says how to read it as renderers do: no transform, the clip distances, a factor of 1', async () => {
    const gpu = await startGPU({ support });
    gpu.runtime.depthImages = [gradient(), gradient()];
    withViews(gpu, (views) => {
      const info = gpu.binding.getDepthInformation(views[0])!;
      expect(info.isValid).toBe(true);
      expect(info.depthNear).toBe(0.1);
      expect(info.depthFar).toBe(1000);
      // A texel times the factor is still the depth-buffer value: a shader that applies the
      // factor and then compares with gl_FragCoord.z compares like with like.
      expect(info.rawValueToMeters).toBe(1);
      expect(info.projectionMatrix).toBe(views[0].projectionMatrix);
      // The rows are bottom-up, and the transform is the identity all the same: a renderer
      // gives it the fragment's position counted from the bottom of the view, which is already
      // where to sample.
      const [u, v] = apply(info.normDepthBufferFromNormView.matrix, [0.25, 0.1, 0, 1]);
      expect(u).toBeCloseTo(0.25, 9);
      expect(v).toBeCloseTo(0.1, 9);
      // Undoing the projection gives the distance back.
      const values = textureOf(info).pixels as Float32Array;
      const { depthNear: near, depthFar: far } = info;
      const ndc = 2 * values[4] - 1;
      expect((2 * near * far) / (far + near - ndc * (far - near))).toBeCloseTo(1.1, 3);
    });
  });

  it('follows the clip distances the page sets', async () => {
    const gpu = await startGPU({ support });
    const { runtime, session, binding } = gpu;
    runtime.depthImages = [gradient(), gradient()];
    session.updateRenderState({ depthNear: 0.5, depthFar: 20 });
    // The new render state applies from the frame after the one it was set before.
    runtime.frame();
    withViews(gpu, (views) => {
      const info = binding.getDepthInformation(views[0])!;
      expect(info.depthNear).toBe(0.5);
      expect(info.depthFar).toBe(20);
      const values = textureOf(info).pixels as Float32Array;
      expect(values[0]).toBeCloseTo(bufferValue(views[0], 1.0), 6);
      // 1 m is not far past a near plane at 0.5 m: about half way through the range.
      expect(values[0]).toBeGreaterThan(0.4);
      expect(values[0]).toBeLessThan(0.6);
    });
    session.updateRenderState({ depthNear: 0.1, depthFar: 1e9 });
    runtime.frame();
    withViews(gpu, (views) => {
      const info = binding.getDepthInformation(views[0])!;
      expect(info.depthFar).toBe(1e9);
      const values = textureOf(info).pixels as Float32Array;
      // With the far plane very far off the value comes to 1 − near / distance.
      expect(values[0]).toBeCloseTo(0.9, 6);
      expect(values[0]).toBeCloseTo(bufferValue(views[0], 1.0), 6);
    });
  });

  it('stays the same texture for the whole session and is refilled in place', async () => {
    const gpu = await startGPU({ support });
    const { runtime, binding, gl } = gpu;
    runtime.depthImages = [gradient(), gradient()];
    const first = withViews(gpu, (views) => binding.getDepthInformation(views[0])!.texture);
    gl.calls.length = 0;
    runtime.depthImages = [fakeDepthImage(4, 3, () => 3000), fakeDepthImage(4, 3, () => 4000)];
    withViews(gpu, (views) => {
      // A renderer that asks for the first view only still gets every layer refreshed.
      const info = binding.getDepthInformation(views[0])!;
      expect(info.texture).toBe(first);
      const values = textureOf(info).pixels as Float32Array;
      expect(values[0]).toBeCloseTo(bufferValue(views[0], 3), 6);
      expect(values[12]).toBeCloseTo(bufferValue(views[1], 4), 6);
      binding.getDepthInformation(views[0]);
      binding.getDepthInformation(views[1]);
    });
    expect(gl.calls).toEqual(['texSubImage3D']);
    // A change of size keeps the object too.
    gl.calls.length = 0;
    runtime.depthImages = [fakeDepthImage(2, 2, () => 3000), fakeDepthImage(2, 2, () => 4000)];
    withViews(gpu, (views) => {
      const info = binding.getDepthInformation(views[1])!;
      expect(info.texture).toBe(first);
      expect([info.width, info.height]).toEqual([2, 2]);
      expect((textureOf(info).pixels as Float32Array).length).toBe(8);
    });
    expect(gl.calls).toEqual(['texImage3D']);
    expect(gl.errors).toEqual([]);
  });

  it('shows nothing in the layer of a view that has no depth, and returns null for it', async () => {
    const gpu = await startGPU({ support });
    const { runtime, binding } = gpu;
    runtime.depthImages = [gradient(), null];
    withViews(gpu, (views) => {
      expect(binding.getDepthInformation(views[1])).toBeNull();
      const info = binding.getDepthInformation(views[0])!;
      const values = textureOf(info).pixels as Float32Array;
      expect(values[0]).toBeCloseTo(bufferValue(views[0], 1), 6);
      for (let i = 12; i < 24; i++) expect(values[i]).toBe(1);
    });
    expect(gpu.gl.calls).toEqual(['createTexture', 'texImage3D']);
  });

  it('is wiped when depth stops, for a renderer that kept it', async () => {
    const gpu = await startGPU({ support });
    const { runtime, session, binding, gl } = gpu;
    runtime.depthImages = [gradient(), gradient()];
    const texture = withViews(gpu, (views) => textureOf(binding.getDepthInformation(views[0])));
    expect((texture.pixels as Float32Array)[0]).toBeLessThan(1);
    gl.calls.length = 0;
    // The device has nothing this frame.
    runtime.depthImages = [];
    withViews(gpu, (views) => {
      expect(binding.getDepthInformation(views[0])).toBeNull();
      expect(binding.getDepthInformation(views[1])).toBeNull();
    });
    expect(gl.calls).toEqual(['texSubImage3D']);
    expect([...(texture.pixels as Float32Array)].every((value) => value === 1)).toBe(true);
    // Nothing more to wipe in the frames that follow.
    withViews(gpu, (views) => void binding.getDepthInformation(views[0]));
    expect(gl.calls).toEqual(['texSubImage3D']);

    // Depth comes back, then the page pauses it.
    runtime.depthImages = [gradient(), gradient()];
    withViews(gpu, (views) => void binding.getDepthInformation(views[0]));
    expect((texture.pixels as Float32Array)[0]).toBeLessThan(1);
    withViews(gpu, (views) => {
      session.pauseDepthSensing();
      expect(binding.getDepthInformation(views[0])).toBeNull();
    });
    expect([...(texture.pixels as Float32Array)].every((value) => value === 1)).toBe(true);
    expect(gl.errors).toEqual([]);
  });

  it('brings views of different sizes to one size', async () => {
    const gpu = await startGPU({ support });
    // The second view's image has half the columns and rows: each of its cells covers four.
    gpu.runtime.depthImages = [
      fakeDepthImage(4, 2, () => 1000),
      fakeDepthImage(2, 1, (column) => (column === 0 ? 2000 : 3000)),
    ];
    withViews(gpu, (views) => {
      const info = gpu.binding.getDepthInformation(views[1])!;
      expect([info.width, info.height]).toEqual([4, 2]);
      const values = textureOf(info).pixels as Float32Array;
      const near = bufferValue(views[1], 2);
      const far = bufferValue(views[1], 3);
      const layer = [...values.slice(8, 16)];
      [near, near, far, far, near, near, far, far].forEach((expected, i) => {
        expect(layer[i]).toBeCloseTo(expected, 6);
      });
    });
  });

  it('needs WebGL 2', async () => {
    const gpu = await startGPU({ support, webgl: 1 });
    gpu.runtime.depthImages = [gradient(), gradient()];
    withViews(gpu, (views) => {
      expect(gpu.binding.getDepthInformation(views[0])).toBeNull();
    });
    expect(gpu.gl.calls).toEqual([]);
    expect(gpu.gl.errors).toEqual([]);
  });

  it('leaves the WebGL state of the page as it found it', async () => {
    const gpu = await startGPU({ support });
    const { runtime, binding, gl } = gpu;
    runtime.depthImages = [gradient(), gradient()];
    disturb(gl);
    const before = textureState(gl);
    withViews(gpu, (views) => {
      const info = binding.getDepthInformation(views[0])!;
      expect((textureOf(info).pixels as Float32Array)[0]).toBeCloseTo(bufferValue(views[0], 1), 6);
    });
    expect(textureState(gl)).toEqual(before);
    // The refill, and the wipe when depth stops.
    withViews(gpu, (views) => void binding.getDepthInformation(views[0]));
    runtime.depthImages = [];
    withViews(gpu, (views) => void binding.getDepthInformation(views[0]));
    expect(gl.calls).toEqual(['createTexture', 'texImage3D', 'texSubImage3D', 'texSubImage3D']);
    expect(textureState(gl)).toEqual(before);
    expect(gl.errors).toEqual([]);
  });

  it('gives a renderer written like three.js r188 what it reads', async () => {
    const gpu = await startGPU({ support });
    const { runtime, session, gl } = gpu;
    runtime.depthImages = [gradient(), gradient()];
    // What the renderer decides before the first frame.
    const supportsLayers = 'createProjectionLayer' in XRWebGLBinding.prototype;
    expect(supportsLayers).toBe(false);
    const enabled = session.enabledFeatures;
    expect(enabled.includes('depth-sensing') && session.depthUsage == 'gpu-optimized').toBe(true);
    const binding = new XRWebGLBinding(session, gl);
    let kept: unknown = null;
    for (let frames = 0; frames < 3; frames++) {
      withViews(gpu, (views) => {
        const depthData = binding.getDepthInformation(views[0]);
        // The condition under which the renderer takes the texture, once, and keeps it.
        expect(Boolean(depthData && depthData.isValid && depthData.texture)).toBe(true);
        kept ??= depthData!.texture;
        expect(depthData!.texture).toBe(kept);
        // Equal clip distances mean the renderer keeps the page's own near and far.
        expect(depthData!.depthNear).toBe(session.renderState.depthNear);
        expect(depthData!.depthFar).toBe(session.renderState.depthFar);
      });
    }
    // A sampler2DArray reads floats from layers 0 and 1.
    const texture = kept as unknown as FakeTexture;
    expect(texture.target).toBe(GL.TEXTURE_2D_ARRAY);
    expect(texture.layers).toBe(2);
    expect(texture.pixels).toBeInstanceOf(Float32Array);
  });
});
