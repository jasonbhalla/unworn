import { describe, expect, it } from 'vitest';
import {
  XRCPUDepthInformation,
  XRDepthInformation,
  readDepthStateInit,
  resolveDepthConfiguration,
} from './depth.js';
import type { DepthRequest } from './depth.js';
import type { XRFrame } from './frame.js';
import { XRRigidTransform } from './geometry.js';
import type { XRView } from './pose.js';
import type {
  RuntimeDepthImage,
  RuntimeDepthSensor,
  RuntimeDepthSupport,
  XRDepthDataFormat,
  XRDepthUsage,
} from './runtime.js';
import type { XRSession } from './session.js';
import type { XRReferenceSpace } from './space.js';
import { createXRSystem } from './system.js';
import type { XRSessionInit } from './system.js';
import {
  FakeRuntime,
  depthRuntime,
  fakeController,
  fakeDepthImage,
} from './testing/fake-runtime.js';
import { inFrame, startSession } from './testing/harness.js';
import { apply, axisAngle, maxDifference, project } from './testing/matrix.js';

function errorName(call: () => unknown): string {
  try {
    call();
  } catch (error) {
    return error instanceof DOMException ? error.name : (error as Error).constructor.name;
  }
  return 'no error';
}

async function rejection(promise: Promise<unknown>): Promise<string> {
  try {
    await promise;
  } catch (error) {
    return error instanceof DOMException ? error.name : (error as Error).constructor.name;
  }
  return 'resolved';
}

function request(
  usagePreference: XRDepthUsage[],
  dataFormatPreference: XRDepthDataFormat[],
  rest: Partial<DepthRequest> = {},
): DepthRequest {
  return {
    usagePreference,
    dataFormatPreference,
    depthTypeRequest: [],
    matchDepthView: true,
    ...rest,
  };
}

const EVERYTHING: RuntimeDepthSupport = {
  usages: ['cpu-optimized', 'gpu-optimized'],
  dataFormats: ['luminance-alpha', 'float32', 'unsigned-short'],
};

/** What a configuration search came to, in a few words. */
function chosen(wanted: DepthRequest, support: RuntimeDepthSupport | null): string {
  const result = resolveDepthConfiguration(wanted, support);
  return result === null ? 'none' : `${result.usage} ${result.dataFormat} ${result.type}`;
}

/** A 4×3 image of millimetres that tells every cell apart: 1000 + 100·row + column. */
function gradient(): RuntimeDepthImage {
  return fakeDepthImage(4, 3, (column, row) => 1000 + 100 * row + column);
}

interface DepthSession {
  runtime: FakeRuntime;
  session: XRSession;
  space: XRReferenceSpace;
}

/** Start an AR session that was granted depth sensing for reading in script. */
async function startDepth(
  depthSensing: XRSessionInit['depthSensing'] = {
    usagePreference: ['cpu-optimized'],
    dataFormatPreference: ['luminance-alpha'],
  },
  runtime = depthRuntime(),
): Promise<DepthSession> {
  const { session } = await startSession(runtime, 'immersive-ar', {
    requiredFeatures: ['depth-sensing'],
    depthSensing,
  });
  const space = await session.requestReferenceSpace('local');
  return { runtime, session, space };
}

/** Run page code in a frame with the frame's views at hand. */
function withViews<T>(
  { runtime, session, space }: DepthSession,
  draw: (views: readonly XRView[], frame: XRFrame) => T,
): T {
  return inFrame(runtime, session, (frame) => {
    const pose = frame.getViewerPose(space);
    if (pose === null) throw new Error('No viewer pose.');
    return draw(pose.views, frame);
  });
}

describe('XRDepthStateInit', () => {
  it('needs both preference lists, and fills in the rest', () => {
    expect(readDepthStateInit({ usagePreference: [], dataFormatPreference: [] })).toEqual({
      usagePreference: [],
      dataFormatPreference: [],
      depthTypeRequest: [],
      matchDepthView: true,
    });
    expect(() => readDepthStateInit({ usagePreference: [] })).toThrow(TypeError);
    expect(() => readDepthStateInit({ dataFormatPreference: [] })).toThrow(TypeError);
    expect(() => readDepthStateInit(null)).toThrow(TypeError);
    expect(() => readDepthStateInit('gpu-optimized')).toThrow(TypeError);
  });

  it('accepts any iterable of the enumeration values and nothing else', () => {
    const parsed = readDepthStateInit({
      usagePreference: new Set(['gpu-optimized', 'cpu-optimized']),
      dataFormatPreference: ['float32'],
      depthTypeRequest: ['smooth', 'raw'],
      matchDepthView: 0,
    });
    expect(parsed).toEqual({
      usagePreference: ['gpu-optimized', 'cpu-optimized'],
      dataFormatPreference: ['float32'],
      depthTypeRequest: ['smooth', 'raw'],
      matchDepthView: false,
    });
    const bad = (init: object) => () => readDepthStateInit(init);
    expect(bad({ usagePreference: ['gpu'], dataFormatPreference: [] })).toThrow(TypeError);
    expect(bad({ usagePreference: [], dataFormatPreference: ['rgba'] })).toThrow(TypeError);
    expect(bad({ usagePreference: 'cpu-optimized', dataFormatPreference: [] })).toThrow(TypeError);
    expect(bad({ usagePreference: [], dataFormatPreference: 7 })).toThrow(TypeError);
    expect(
      bad({ usagePreference: [], dataFormatPreference: [], depthTypeRequest: ['rough'] }),
    ).toThrow(TypeError);
  });
});

describe('finding a depth configuration', () => {
  it('takes a list with one entry as it stands', () => {
    expect(chosen(request(['gpu-optimized'], ['unsigned-short']), EVERYTHING)).toBe(
      'gpu-optimized unsigned-short null',
    );
    // ...even when the device cannot do it: the search then fails as a whole.
    const cpuOnly: RuntimeDepthSupport = { usages: ['cpu-optimized'], dataFormats: ['float32'] };
    expect(chosen(request(['gpu-optimized'], ['float32']), cpuOnly)).toBe('none');
    expect(chosen(request(['cpu-optimized'], ['luminance-alpha']), cpuOnly)).toBe('none');
    expect(chosen(request(['cpu-optimized'], ['float32']), cpuOnly)).toBe(
      'cpu-optimized float32 null',
    );
  });

  it('takes the first entry of a longer list that the device supports', () => {
    const support: RuntimeDepthSupport = {
      usages: ['cpu-optimized'],
      dataFormats: ['float32', 'luminance-alpha'],
    };
    expect(
      chosen(
        request(
          ['gpu-optimized', 'cpu-optimized'],
          ['unsigned-short', 'luminance-alpha', 'float32'],
        ),
        support,
      ),
    ).toBe('cpu-optimized luminance-alpha null');
    // No entry of the list is supported, so the device chooses, and its choice is what counts.
    expect(chosen(request(['cpu-optimized'], ['unsigned-short', 'unsigned-short']), support)).toBe(
      'cpu-optimized float32 null',
    );
  });

  it("leaves an empty list to the device's preference", () => {
    expect(chosen(request([], []), EVERYTHING)).toBe('cpu-optimized luminance-alpha null');
    expect(
      chosen(request([], []), {
        usages: ['gpu-optimized', 'cpu-optimized'],
        dataFormats: ['float32'],
      }),
    ).toBe('gpu-optimized float32 null');
    expect(chosen(request(['gpu-optimized'], []), EVERYTHING)).toBe(
      'gpu-optimized luminance-alpha null',
    );
    expect(chosen(request([], ['unsigned-short']), EVERYTHING)).toBe(
      'cpu-optimized unsigned-short null',
    );
  });

  it('finds nothing on a device that offers nothing', () => {
    expect(chosen(request([], []), null)).toBe('none');
    expect(chosen(request([], []), { usages: [], dataFormats: ['float32'] })).toBe('none');
    expect(chosen(request([], []), { usages: ['cpu-optimized'], dataFormats: [] })).toBe('none');
    // Names the layer does not know are not offers.
    const odd = {
      usages: ['telepathy'],
      dataFormats: ['float32'],
    } as unknown as RuntimeDepthSupport;
    expect(chosen(request([], []), odd)).toBe('none');
  });

  it('honours a depth type request on a device that names its types', () => {
    const both: RuntimeDepthSupport = { ...EVERYTHING, types: ['smooth', 'raw'] };
    expect(chosen(request([], []), both)).toBe('cpu-optimized luminance-alpha smooth');
    expect(chosen(request([], [], { depthTypeRequest: ['raw'] }), both)).toBe(
      'cpu-optimized luminance-alpha raw',
    );
    expect(chosen(request([], [], { depthTypeRequest: ['raw', 'smooth'] }), both)).toBe(
      'cpu-optimized luminance-alpha raw',
    );
  });

  it('drops a depth type request the device cannot meet, as the device may ignore it', () => {
    const smoothOnly: RuntimeDepthSupport = { ...EVERYTHING, types: ['smooth'] };
    expect(chosen(request(['gpu-optimized'], [], { depthTypeRequest: ['raw'] }), smoothOnly)).toBe(
      'gpu-optimized luminance-alpha smooth',
    );
    // A device that names no types ignores the request and reports no type.
    expect(chosen(request([], [], { depthTypeRequest: ['raw'] }), EVERYTHING)).toBe(
      'cpu-optimized luminance-alpha null',
    );
  });

  it("calls a depth-buffer texture 'float32' unless the page insists on another format", () => {
    const support: RuntimeDepthSupport = { ...EVERYTHING, textureEncoding: 'depth-buffer' };
    expect(chosen(request(['gpu-optimized'], []), support)).toBe('gpu-optimized float32 null');
    expect(chosen(request(['gpu-optimized'], ['float32', 'luminance-alpha']), support)).toBe(
      'gpu-optimized float32 null',
    );
    // A page that names another format still gets depth; the name is all it changes.
    expect(chosen(request(['gpu-optimized'], ['unsigned-short']), support)).toBe(
      'gpu-optimized unsigned-short null',
    );
    expect(chosen(request(['gpu-optimized'], ['luminance-alpha', 'float32']), support)).toBe(
      'gpu-optimized luminance-alpha null',
    );
    const lean: RuntimeDepthSupport = {
      usages: ['gpu-optimized'],
      dataFormats: ['luminance-alpha'],
      textureEncoding: 'depth-buffer',
    };
    // 'float32' even when the device left it out of its list...
    expect(chosen(request(['gpu-optimized'], []), lean)).toBe('gpu-optimized float32 null');
    expect(chosen(request([], ['float32']), lean)).toBe('gpu-optimized float32 null');
    // ...but no other format that it left out.
    expect(chosen(request(['gpu-optimized'], ['unsigned-short']), lean)).toBe('none');
    // Reading in script is not affected.
    expect(chosen(request(['cpu-optimized'], []), support)).toBe(
      'cpu-optimized luminance-alpha null',
    );
    expect(chosen(request([], ['unsigned-short']), support)).toBe(
      'cpu-optimized unsigned-short null',
    );
    expect(resolveDepthConfiguration(request([], []), support)?.textureEncoding).toBe(
      'depth-buffer',
    );
    expect(resolveDepthConfiguration(request([], []), EVERYTHING)?.textureEncoding).toBe('raw');
  });

  it('carries matchDepthView through and starts active', () => {
    expect(resolveDepthConfiguration(request([], []), EVERYTHING)).toMatchObject({
      matchDepthView: true,
      active: true,
    });
    expect(
      resolveDepthConfiguration(request([], [], { matchDepthView: false }), EVERYTHING),
    ).toMatchObject({ matchDepthView: false });
  });
});

describe("requesting 'depth-sensing'", () => {
  const init = { usagePreference: ['cpu-optimized' as const], dataFormatPreference: [] };

  it('grants it with the configuration found, and tells the device', async () => {
    const runtime = depthRuntime();
    const xr = createXRSystem(runtime);
    const session = await xr.requestSession('immersive-ar', {
      requiredFeatures: ['depth-sensing'],
      depthSensing: { usagePreference: ['gpu-optimized'], dataFormatPreference: ['float32'] },
    });
    expect([...session.enabledFeatures]).toEqual(['viewer', 'local', 'depth-sensing']);
    expect(session.depthUsage).toBe('gpu-optimized');
    expect(session.depthDataFormat).toBe('float32');
    expect(session.depthType).toBeNull();
    expect(session.depthActive).toBe(true);
    expect(runtime.startedInfo?.depth).toEqual({
      usage: 'gpu-optimized',
      dataFormat: 'float32',
      type: null,
      matchDepthView: true,
    });
  });

  it('reports the depth type of a device that names its types', async () => {
    const runtime = depthRuntime({ types: ['raw', 'smooth'] });
    const session = await createXRSystem(runtime).requestSession('immersive-ar', {
      requiredFeatures: ['depth-sensing'],
      depthSensing: { ...init, depthTypeRequest: ['smooth'], matchDepthView: false },
    });
    expect(session.depthType).toBe('smooth');
    expect(runtime.startedInfo?.depth).toMatchObject({ type: 'smooth', matchDepthView: false });
  });

  it('rejects a request that requires it without a depthSensing dictionary', async () => {
    const xr = createXRSystem(depthRuntime());
    expect(
      await rejection(xr.requestSession('immersive-ar', { requiredFeatures: ['depth-sensing'] })),
    ).toBe('NotSupportedError');
  });

  it('rejects a request that requires it when the preferences cannot be met', async () => {
    const xr = createXRSystem(depthRuntime({ usages: ['cpu-optimized'] }));
    expect(
      await rejection(
        xr.requestSession('immersive-ar', {
          requiredFeatures: ['depth-sensing'],
          depthSensing: { usagePreference: ['gpu-optimized'], dataFormatPreference: [] },
        }),
      ),
    ).toBe('NotSupportedError');
  });

  it('drops it when optional and the dictionary is missing or cannot be met', async () => {
    const runtime = depthRuntime({ usages: ['cpu-optimized'] });
    const xr = createXRSystem(runtime);
    const plain = await xr.requestSession('immersive-ar', { optionalFeatures: ['depth-sensing'] });
    expect([...plain.enabledFeatures]).toEqual(['viewer', 'local']);
    expect(runtime.startedInfo?.depth).toBeNull();
    await plain.end();
    const unmet = await xr.requestSession('immersive-ar', {
      optionalFeatures: ['depth-sensing', 'local-floor'],
      depthSensing: { usagePreference: ['gpu-optimized'], dataFormatPreference: [] },
    });
    expect([...unmet.enabledFeatures]).toEqual(['viewer', 'local', 'local-floor']);
  });

  it('does not enable depth for a dictionary given without the feature', async () => {
    const runtime = depthRuntime();
    const session = await createXRSystem(runtime).requestSession('immersive-ar', {
      depthSensing: init,
    });
    expect([...session.enabledFeatures]).toEqual(['viewer', 'local']);
    expect(runtime.startedInfo?.depth).toBeNull();
    expect(errorName(() => session.depthUsage)).toBe('InvalidStateError');
  });

  it('needs a device that offers the feature and says what it supports', async () => {
    const silent = new FakeRuntime();
    silent.features['immersive-ar'].add('depth-sensing');
    expect(
      await rejection(
        createXRSystem(silent).requestSession('immersive-ar', {
          requiredFeatures: ['depth-sensing'],
          depthSensing: init,
        }),
      ),
    ).toBe('NotSupportedError');
    const unlisted = new FakeRuntime();
    unlisted.depth = EVERYTHING;
    expect(
      await rejection(
        createXRSystem(unlisted).requestSession('immersive-ar', {
          requiredFeatures: ['depth-sensing'],
          depthSensing: init,
        }),
      ),
    ).toBe('NotSupportedError');
  });

  it('never grants it to an inline session', async () => {
    const runtime = depthRuntime();
    runtime.features.inline.add('depth-sensing');
    const xr = createXRSystem(runtime);
    expect(
      await rejection(
        xr.requestSession('inline', { requiredFeatures: ['depth-sensing'], depthSensing: init }),
      ),
    ).toBe('NotSupportedError');
    const session = await xr.requestSession('inline', {
      optionalFeatures: ['depth-sensing'],
      depthSensing: init,
    });
    expect([...session.enabledFeatures]).toEqual(['viewer']);
  });

  it('rejects a malformed dictionary with a TypeError before anything starts', async () => {
    const runtime = depthRuntime();
    const xr = createXRSystem(runtime);
    const bad = { usagePreference: ['fast'], dataFormatPreference: [] } as unknown as typeof init;
    expect(await rejection(xr.requestSession('immersive-ar', { depthSensing: bad }))).toBe(
      'TypeError',
    );
    expect(
      await rejection(
        xr.requestSession('immersive-ar', {
          depthSensing: null as unknown as typeof init,
        }),
      ),
    ).toBe('TypeError');
    expect(runtime.startCount).toBe(0);
    // The failed requests left no immersive session pending.
    await xr.requestSession('immersive-ar');
  });
});

describe('the depth attributes of XRSession', () => {
  it('throw InvalidStateError on a session without depth sensing', async () => {
    const { session } = await startSession(new FakeRuntime());
    expect(errorName(() => session.depthUsage)).toBe('InvalidStateError');
    expect(errorName(() => session.depthDataFormat)).toBe('InvalidStateError');
    expect(errorName(() => session.depthType)).toBe('InvalidStateError');
    expect(errorName(() => session.depthActive)).toBe('InvalidStateError');
  });

  it('pause and resume only inside an animation frame of a session with depth sensing', async () => {
    const depth = await startDepth();
    const { runtime, session } = depth;
    expect(errorName(() => session.pauseDepthSensing())).toBe('InvalidStateError');
    expect(errorName(() => session.resumeDepthSensing())).toBe('InvalidStateError');
    inFrame(runtime, session, () => {
      session.pauseDepthSensing();
      expect(session.depthActive).toBe(false);
      session.pauseDepthSensing();
      expect(session.depthActive).toBe(false);
      session.resumeDepthSensing();
      expect(session.depthActive).toBe(true);
    });
    // An input event's frame is active, but it is not the session's animation frame.
    runtime.inputs = [fakeController('R', 'right')];
    runtime.frame();
    let during = 'not fired';
    session.addEventListener('selectstart', () => {
      during = errorName(() => session.pauseDepthSensing());
    });
    runtime.inputs = [fakeController('R', 'right', { selecting: true })];
    runtime.frame();
    expect(during).toBe('InvalidStateError');
  });

  it('report NotSupportedError for pausing a session that has no depth sensing', async () => {
    const runtime = new FakeRuntime();
    const { session } = await startSession(runtime);
    const names = inFrame(runtime, session, () => [
      errorName(() => session.pauseDepthSensing()),
      errorName(() => session.resumeDepthSensing()),
    ]);
    expect(names).toEqual(['NotSupportedError', 'NotSupportedError']);
  });

  it('report InvalidStateError for pausing a session that has ended', async () => {
    const depth = await startDepth();
    const { runtime, session } = depth;
    const name = inFrame(runtime, session, () => {
      void session.end();
      return errorName(() => session.pauseDepthSensing());
    });
    expect(name).toBe('InvalidStateError');
  });
});

describe('XRFrame.getDepthInformation', () => {
  it('returns the depth of a view as XRCPUDepthInformation', async () => {
    const depth = await startDepth();
    depth.runtime.depthImages = [gradient(), gradient()];
    withViews(depth, (views, frame) => {
      const info = frame.getDepthInformation(views[0]);
      expect(info).toBeInstanceOf(XRCPUDepthInformation);
      expect(info).toBeInstanceOf(XRDepthInformation);
      expect(Object.prototype.toString.call(info)).toBe('[object XRCPUDepthInformation]');
      expect(info?.width).toBe(4);
      expect(info?.height).toBe(3);
      expect(info?.rawValueToMeters).toBe(0.001);
      expect(info?.data).toBeInstanceOf(ArrayBuffer);
      expect(info?.data.byteLength).toBe(4 * 3 * 2);
      expect(info?.data).toBe(info?.data);
      expect(info?.normDepthBufferFromNormView).toBe(info?.normDepthBufferFromNormView);
    });
  });

  it('hands over the buffer with the top row of the image first', async () => {
    const depth = await startDepth();
    depth.runtime.depthImages = [gradient(), gradient()];
    withViews(depth, (views, frame) => {
      const info = frame.getDepthInformation(views[0]);
      // The device's row 2 is the top of the image.
      expect([...new Uint16Array(info!.data)]).toEqual([
        1200, 1201, 1202, 1203, 1100, 1101, 1102, 1103, 1000, 1001, 1002, 1003,
      ]);
      // Normalised view coordinates, origin top left, are buffer coordinates as they are.
      const matrix = info!.normDepthBufferFromNormView.matrix;
      expect(maxDifference(apply(matrix, [0.25, 0.75, 0, 1]), [0.25, 0.75, 0, 1])).toBeLessThan(
        1e-9,
      );
    });
  });

  it('copies: the page cannot write into the device through the buffer', async () => {
    const depth = await startDepth();
    const image = gradient();
    depth.runtime.depthImages = [image, image];
    withViews(depth, (views, frame) => {
      new Uint16Array(frame.getDepthInformation(views[0])!.data).fill(7);
    });
    expect(image.data[0]).toBe(1000);
  });

  it('reads depth in metres at a point of the view', async () => {
    const depth = await startDepth();
    depth.runtime.depthImages = [gradient(), gradient()];
    withViews(depth, (views, frame) => {
      const info = frame.getDepthInformation(views[0])!;
      expect(info.getDepthInMeters(0, 0)).toBeCloseTo(1.2, 9);
      expect(info.getDepthInMeters(0.99, 0)).toBeCloseTo(1.203, 9);
      expect(info.getDepthInMeters(0.5, 0.5)).toBeCloseTo(1.102, 9);
      expect(info.getDepthInMeters(0.3, 0.99)).toBeCloseTo(1.001, 9);
      // The far edges fall in the last column and row.
      expect(info.getDepthInMeters(1, 1)).toBeCloseTo(1.003, 9);
      expect(() => info.getDepthInMeters(1.01, 0.5)).toThrow(RangeError);
      expect(() => info.getDepthInMeters(-0.01, 0.5)).toThrow(RangeError);
      expect(() => info.getDepthInMeters(0.5, 1.5)).toThrow(RangeError);
      expect(() => info.getDepthInMeters(0.5, -1)).toThrow(RangeError);
      expect(() => info.getDepthInMeters(NaN, 0.5)).toThrow(TypeError);
      expect(() => (info.getDepthInMeters as (x: number) => number)(0.5)).toThrow(TypeError);
    });
  });

  it('gives each view its own image', async () => {
    const depth = await startDepth();
    depth.runtime.depthImages = [
      fakeDepthImage(2, 2, () => 1500),
      fakeDepthImage(2, 2, () => 2500),
    ];
    withViews(depth, (views, frame) => {
      expect(frame.getDepthInformation(views[0])!.getDepthInMeters(0.5, 0.5)).toBeCloseTo(1.5, 9);
      expect(frame.getDepthInformation(views[1])!.getDepthInMeters(0.5, 0.5)).toBeCloseTo(2.5, 9);
    });
    expect(depth.runtime.depthCalls).toEqual([0, 1]);
  });

  it("stores 16-bit values for 'unsigned-short' and floats for 'float32'", async () => {
    const short = await startDepth({
      usagePreference: ['cpu-optimized'],
      dataFormatPreference: ['unsigned-short'],
    });
    short.runtime.depthImages = [gradient()];
    withViews(short, (views, frame) => {
      const info = frame.getDepthInformation(views[0])!;
      expect(new Uint16Array(info.data)[0]).toBe(1200);
      expect(info.rawValueToMeters).toBe(0.001);
    });

    const float = await startDepth({
      usagePreference: ['cpu-optimized'],
      dataFormatPreference: ['float32'],
    });
    float.runtime.depthImages = [gradient()];
    withViews(float, (views, frame) => {
      const info = frame.getDepthInformation(views[0])!;
      expect(info.data.byteLength).toBe(4 * 3 * 4);
      // The device's own unit is kept: the same numbers, as floats.
      expect([...new Float32Array(info.data)].slice(0, 5)).toEqual([1200, 1201, 1202, 1203, 1100]);
      expect(info.rawValueToMeters).toBe(0.001);
      expect(info.getDepthInMeters(0.5, 0.5)).toBeCloseTo(1.102, 6);
    });
  });

  it('converts a device that reports floats to whole millimetres for the 16-bit formats', async () => {
    const depth = await startDepth();
    // Metres as floats, with every kind of non-reading: zero, negative, NaN, infinity.
    const data = new Float32Array([1.25, 0, -3, NaN, Infinity, 0.0001, 80, 2.0004]);
    depth.runtime.depthImages = [{ width: 4, height: 2, data, rawValueToMeters: 1 }];
    withViews(depth, (views, frame) => {
      const info = frame.getDepthInformation(views[0])!;
      expect(info.rawValueToMeters).toBe(0.001);
      // Top row first: the device's second row, then its first. A tenth of a millimetre is still
      // a reading (1), and 80 m is as far as 16 bits of millimetres go.
      expect([...new Uint16Array(info.data)]).toEqual([0, 1, 65535, 2000, 1250, 0, 0, 0]);
    });
  });

  it('keeps floats as floats, dropping what is not a reading', async () => {
    const depth = await startDepth({
      usagePreference: ['cpu-optimized'],
      dataFormatPreference: ['float32'],
    });
    const data = new Float32Array([1.25, 0, -3, NaN, Infinity, 0.5, 80, 2]);
    depth.runtime.depthImages = [{ width: 4, height: 2, data, rawValueToMeters: 0.5 }];
    withViews(depth, (views, frame) => {
      const info = frame.getDepthInformation(views[0])!;
      expect(info.rawValueToMeters).toBe(0.5);
      expect([...new Float32Array(info.data)]).toEqual([0, 0.5, 80, 2, 1.25, 0, 0, 0]);
      expect(info.getDepthInMeters(0.3, 0.2)).toBeCloseTo(0.25, 9);
    });
  });

  it('asks the device once per view and frame, however often the page asks', async () => {
    const depth = await startDepth();
    depth.runtime.depthImages = [gradient(), gradient()];
    withViews(depth, (views, frame) => {
      const first = frame.getDepthInformation(views[0])!;
      const again = frame.getDepthInformation(views[0])!;
      expect(again.data).toBe(first.data);
      // A second set of views of the same frame, in another reference space.
      const other = frame.getViewerPose(depth.space)!.views[0];
      expect(frame.getDepthInformation(other)!.data).toBe(first.data);
    });
    expect(depth.runtime.depthCalls).toEqual([0]);
    withViews(depth, (views, frame) => void frame.getDepthInformation(views[0]));
    expect(depth.runtime.depthCalls).toEqual([0, 0]);
  });

  it('does not ask the device at all while the page does not', async () => {
    const depth = await startDepth();
    depth.runtime.depthImages = [gradient(), gradient()];
    withViews(depth, () => undefined);
    expect(depth.runtime.depthCalls).toEqual([]);
  });

  it('returns null when the device has no depth for the frame', async () => {
    const depth = await startDepth();
    depth.runtime.depthImages = [null, gradient()];
    withViews(depth, (views, frame) => {
      expect(frame.getDepthInformation(views[0])).toBeNull();
      expect(frame.getDepthInformation(views[0])).toBeNull();
      expect(frame.getDepthInformation(views[1])).not.toBeNull();
    });
    expect(depth.runtime.depthCalls).toEqual([0, 1]);
  });

  it('returns null while depth sensing is paused, without asking the device', async () => {
    const depth = await startDepth();
    depth.runtime.depthImages = [gradient(), gradient()];
    withViews(depth, (views, frame) => {
      depth.session.pauseDepthSensing();
      expect(frame.getDepthInformation(views[0])).toBeNull();
    });
    withViews(depth, (views, frame) => {
      expect(frame.getDepthInformation(views[0])).toBeNull();
      depth.session.resumeDepthSensing();
      expect(frame.getDepthInformation(views[0])).not.toBeNull();
    });
    expect(depth.runtime.depthCalls).toEqual([0]);
  });

  it('has the geometry of the view it is lined up with', async () => {
    const depth = await startDepth();
    depth.runtime.depthImages = [gradient(), gradient()];
    withViews(depth, (views, frame) => {
      const info = frame.getDepthInformation(views[1])!;
      expect(info.projectionMatrix).toBe(views[1].projectionMatrix);
      expect(info.transform).toBe(views[1].transform);
    });
  });

  it('throws the errors the specification gives', async () => {
    const depth = await startDepth();
    const { runtime, session } = depth;
    runtime.depthImages = [gradient(), gradient()];
    let kept: { frame: XRFrame; view: XRView } | undefined;
    withViews(depth, (views, frame) => {
      kept = { frame, view: views[0] };
      expect(errorName(() => frame.getDepthInformation({} as XRView))).toBe('TypeError');
      expect(errorName(() => (frame.getDepthInformation as () => unknown)())).toBe('TypeError');
    });
    // Outside the callback the frame is no longer active.
    expect(errorName(() => kept!.frame.getDepthInformation(kept!.view))).toBe('InvalidStateError');
    // A view of an earlier frame.
    withViews(depth, (_views, frame) => {
      expect(errorName(() => frame.getDepthInformation(kept!.view))).toBe('InvalidStateError');
    });
    // The frame of an input event is not an animation frame.
    runtime.inputs = [fakeController('R', 'right')];
    runtime.frame();
    let during = 'not fired';
    session.addEventListener('selectstart', (event) => {
      const frame = (event as unknown as { frame: XRFrame }).frame;
      during = errorName(() => frame.getDepthInformation(kept!.view));
    });
    runtime.inputs = [fakeController('R', 'right', { selecting: true })];
    runtime.frame();
    expect(during).toBe('InvalidStateError');
  });

  it('throws NotSupportedError on a session without depth sensing', async () => {
    const runtime = new FakeRuntime();
    const { session } = await startSession(runtime);
    const space = await session.requestReferenceSpace('local');
    const name = inFrame(runtime, session, (frame) => {
      const view = frame.getViewerPose(space)!.views[0];
      return errorName(() => frame.getDepthInformation(view));
    });
    expect(name).toBe('NotSupportedError');
  });

  it("throws InvalidStateError when the session's usage is 'gpu-optimized'", async () => {
    const depth = await startDepth({
      usagePreference: ['gpu-optimized'],
      dataFormatPreference: [],
    });
    depth.runtime.depthImages = [gradient(), gradient()];
    withViews(depth, (views, frame) => {
      expect(errorName(() => frame.getDepthInformation(views[0]))).toBe('InvalidStateError');
    });
    expect(depth.runtime.depthCalls).toEqual([]);
  });

  it('keeps its depth values to the frame it was made in', async () => {
    const depth = await startDepth();
    depth.runtime.depthImages = [gradient(), gradient()];
    const made = withViews(depth, (views, frame) => {
      const info = frame.getDepthInformation(views[0])!;
      return { info, width: info.width, height: info.height, factor: info.rawValueToMeters };
    });
    const info = made.info;
    // "Access the depth buffer": the values are out of reach once the callback has returned...
    expect(errorName(() => info.data)).toBe('InvalidStateError');
    expect(errorName(() => info.getDepthInMeters(0.5, 0.5))).toBe('InvalidStateError');
    // ...and in a later frame, and in an input event's frame.
    withViews(depth, () => {
      expect(errorName(() => info.data)).toBe('InvalidStateError');
    });
    // The description of the buffer is not the buffer, and stays readable.
    expect([info.width, info.height, info.rawValueToMeters]).toEqual([
      made.width,
      made.height,
      made.factor,
    ]);
    expect(info.normDepthBufferFromNormView).toBeInstanceOf(XRRigidTransform);
    expect(info.projectionMatrix).toBeInstanceOf(Float32Array);
    expect(info.transform).toBeInstanceOf(XRRigidTransform);
  });

  it('says so when the device hands over an image that is not well formed', async () => {
    const depth = await startDepth();
    const broken: RuntimeDepthImage[] = [
      { width: 4, height: 3, data: new Uint16Array(11), rawValueToMeters: 0.001 },
      { width: 0, height: 3, data: new Uint16Array(12), rawValueToMeters: 0.001 },
      { width: 4, height: 2.5, data: new Uint16Array(12), rawValueToMeters: 0.001 },
      { width: 4, height: 3, data: new Uint16Array(12), rawValueToMeters: 0 },
      {
        width: 4,
        height: 3,
        data: new Uint8Array(12) as unknown as Uint16Array,
        rawValueToMeters: 0.001,
      },
    ];
    for (const image of broken) {
      depth.runtime.depthImages = [image];
      withViews(depth, (views, frame) => {
        expect(() => frame.getDepthInformation(views[0])).toThrow(/XRRuntime\.depthImage/);
      });
    }
  });
});

describe('depth from a sensor that is not at the eye', () => {
  /** A sensor image of a wall 2 m ahead of the sensor, which looks the way the head does. */
  function wall(sensor: RuntimeDepthSensor): RuntimeDepthImage {
    return { ...fakeDepthImage(40, 40, () => 2000), sensor };
  }

  it('is reprojected into the view when the page wants depth that matches the view', async () => {
    const depth = await startDepth();
    const { runtime } = depth;
    runtime.head = { p: [0.5, 1.6, -1], q: [0, 0, 0, 1] };
    // The sensor sits 10 cm in front of the head, between the eyes, with a wide field of view.
    const sensor = {
      fov: { left: 1.5, right: 1.5, up: 1.5, down: 1.5 },
      originFromSensor: { p: [0.5, 1.6, -1.1] as const, q: [0, 0, 0, 1] as const },
    };
    runtime.depthImages = [wall(sensor), wall(sensor)];
    withViews(depth, (views, frame) => {
      for (const view of views) {
        const info = frame.getDepthInformation(view)!;
        expect(info.width).toBe(40);
        expect(info.height).toBe(40);
        // Lined up: the geometry is the view's own.
        expect(info.projectionMatrix).toBe(view.projectionMatrix);
        expect(info.transform).toBe(view.transform);
        // The wall is 2 m from the sensor, so 2.1 m from the eyes, everywhere.
        for (const [x, y] of [
          [0.5, 0.5],
          [0.1, 0.2],
          [0.9, 0.8],
          [0.3, 0.95],
        ]) {
          expect(info.getDepthInMeters(x, y)).toBeCloseTo(2.1, 3);
        }
      }
    });
  });

  it('shows an object where the eye sees it, not where the sensor did', async () => {
    // One eye, looking straight ahead with a symmetric 90° field of view.
    const runtime = depthRuntime();
    runtime.eyeViews = [
      {
        eye: 'none',
        fov: { left: 1, right: 1, up: 1, down: 1 },
        viewport: { x: 0, y: 0, width: 1000, height: 1000 },
        viewerFromEye: { p: [0, 0, 0], q: [0, 0, 0, 1] },
      },
    ];
    const depth = await startDepth(
      { usagePreference: ['cpu-optimized'], dataFormatPreference: ['float32'] },
      runtime,
    );
    // A sensor 20 cm to the right of the eye, looking the same way, sees a post 1 m straight
    // ahead of itself, four cells wide, in front of a wall at 5 m.
    const size = 100;
    const data = new Float32Array(size * size).fill(5);
    for (let row = 0; row < size; row++) {
      for (let column = 48; column < 52; column++) data[row * size + column] = 1;
    }
    runtime.depthImages = [
      {
        width: size,
        height: size,
        data,
        rawValueToMeters: 1,
        sensor: {
          fov: { left: 1, right: 1, up: 1, down: 1 },
          originFromSensor: { p: [0.2, 0, 0], q: [0, 0, 0, 1] },
        },
      },
    ];
    withViews(depth, (views, frame) => {
      const info = frame.getDepthInformation(views[0])!;
      // From the eye the post is 0.2 m to the right at 1 m: tan 0.2, which is 60% across.
      expect(info.getDepthInMeters(0.6, 0.5)).toBeCloseTo(1, 5);
      expect(info.getDepthInMeters(0.585, 0.1)).toBeCloseTo(1, 5);
      expect(info.getDepthInMeters(0.615, 0.9)).toBeCloseTo(1, 5);
      // The wall has moved over by 0.2 m / 5 m = tan 0.04, two cells.
      expect(info.getDepthInMeters(0.705, 0.5)).toBeCloseTo(5, 5);
      expect(info.getDepthInMeters(0.3, 0.5)).toBeCloseTo(5, 5);
      // The strip of wall the post hid from the sensor is in plain view of the eye, straight
      // ahead; nothing was measured there.
      expect(info.getDepthInMeters(0.505, 0.5)).toBe(0);
      expect(info.getDepthInMeters(0.535, 0.5)).toBe(0);
      // Nor at the left edge, which is outside what the sensor saw.
      expect(info.getDepthInMeters(0.015, 0.5)).toBe(0);
      expect(info.getDepthInMeters(0.025, 0.5)).toBeCloseTo(5, 5);
    });
  });

  it('is handed over as the sensor saw it when the page does not need it to match', async () => {
    const depth = await startDepth({
      usagePreference: ['cpu-optimized'],
      dataFormatPreference: ['luminance-alpha'],
      matchDepthView: false,
    });
    const { runtime, session } = depth;
    runtime.head = { p: [1, 1.5, 2], q: axisAngle([0, 1, 0], Math.PI / 2) };
    const sensorPose = { p: [1, 1.7, 2] as const, q: axisAngle([0, 1, 0], Math.PI / 2) };
    const fov = { left: 0.5, right: 0.7, up: 0.4, down: 0.6 };
    runtime.depthImages = [
      { ...gradient(), sensor: { fov, originFromSensor: sensorPose } },
      { ...gradient(), sensor: { fov, originFromSensor: sensorPose } },
    ];
    // A reference space that is not the tracking origin, to see the transform expressed in it.
    const moved = depth.space.getOffsetReferenceSpace(new XRRigidTransform({ x: 10, y: 0, z: 0 }));
    inFrame(runtime, session, (frame) => {
      const views = frame.getViewerPose(moved)!.views;
      const info = frame.getDepthInformation(views[0])!;
      // The device's readings, untouched but for the row order.
      expect([...new Uint16Array(info.data)].slice(0, 4)).toEqual([1200, 1201, 1202, 1203]);
      // The projection is the sensor's, with the session's clip distances...
      expect(info.projectionMatrix).not.toBe(views[0].projectionMatrix);
      const near = session.renderState.depthNear;
      const far = session.renderState.depthFar;
      expect(project(info.projectionMatrix, [-0.5 * 2, 0, -2]).x).toBeCloseTo(-1, 6);
      expect(project(info.projectionMatrix, [0.7 * 2, 0, -2]).x).toBeCloseTo(1, 6);
      expect(project(info.projectionMatrix, [0, 0.4 * 2, -2]).y).toBeCloseTo(1, 6);
      expect(project(info.projectionMatrix, [0, -0.6 * 2, -2]).y).toBeCloseTo(-1, 6);
      expect(project(info.projectionMatrix, [0, 0, -near]).z).toBeCloseTo(-1, 6);
      expect(project(info.projectionMatrix, [0, 0, -far]).z).toBeCloseTo(1, 4);
      // ...and the transform is the sensor's pose in the space the views were asked in: the
      // offset space's origin is 10 m along x, so the sensor is at x = 1 − 10 there.
      const position = info.transform.position;
      expect(position.x).toBeCloseTo(-9, 6);
      expect(position.y).toBeCloseTo(1.7, 6);
      expect(position.z).toBeCloseTo(2, 6);
      // It looks along the world's −X: its −Z axis mapped by the transform.
      const forward = apply(info.transform.matrix, [0, 0, -1, 0]);
      expect(maxDifference(forward, [-1, 0, 0, 0])).toBeLessThan(1e-6);
      // The second view's depth has the same sensor geometry in the same space.
      const second = frame.getDepthInformation(views[1])!;
      expect(second.transform.position.x).toBeCloseTo(-9, 6);
    });
  });
});
