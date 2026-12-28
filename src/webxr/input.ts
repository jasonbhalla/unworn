/**
 * Input: `XRInputSource` (a controller, a hand, a tap on a screen, a gaze), the live
 * `XRInputSourceArray` a session lists them in, and the Gamepad-shaped object that carries a
 * controller's buttons and axes (WebXR Gamepads Module).
 */

import { pose } from '../math/index.js';
import type { PoseLike } from '../math/index.js';
import { XRHand } from './hand.js';
import { CONSTRUCT, STATE, defineInterface, guardConstructor } from './internal.js';
import type { ConstructKey } from './internal.js';
import type { RuntimeGamepad, RuntimeInput, XRHandedness, XRTargetRayMode } from './runtime.js';
import { XRSpace } from './space.js';
import type { SessionState } from './state.js';

/** One button of an input source's gamepad. Its values change in place from frame to frame. */
export class XRGamepadButton {
  /** @internal */
  readonly [STATE] = { pressed: false, touched: false, value: 0 };

  /** True while the button is pressed far enough to count. */
  get pressed(): boolean {
    return this[STATE].pressed;
  }

  /** True while a finger rests on the button. */
  get touched(): boolean {
    return this[STATE].touched;
  }

  /** How far the button is pressed, 0 to 1. */
  get value(): number {
    return this[STATE].value;
  }
}
defineInterface(XRGamepadButton, 'GamepadButton');

/** A controller's vibration motor, as pages reach it through `gamepad.hapticActuators[0]`. */
export class XRGamepadHapticActuator {
  /** @internal */
  readonly [STATE]: { gamepad: XRGamepad };

  /** @internal */
  constructor(key: ConstructKey, gamepad: XRGamepad) {
    guardConstructor(key);
    this[STATE] = { gamepad };
  }

  /** The kind of actuator: always `'vibration'`. */
  get type(): string {
    return 'vibration';
  }

  /**
   * Vibrate at `value` (0 to 1) for `duration` milliseconds. Resolves to whether the device played
   * the pulse.
   */
  pulse(value: number, duration: number): Promise<boolean> {
    const gamepad = this[STATE].gamepad[STATE];
    const intensity = Math.max(0, Math.min(1, Number(value)));
    const ms = Math.max(0, Number(duration));
    if (!gamepad.connected || !Number.isFinite(intensity) || !Number.isFinite(ms)) {
      return Promise.resolve(false);
    }
    const played = gamepad.session.runtime.hapticPulse?.(gamepad.inputId, intensity, ms) ?? false;
    return Promise.resolve(played);
  }
}
defineInterface(XRGamepadHapticActuator, 'GamepadHapticActuator');

interface GamepadState {
  session: SessionState;
  inputId: string;
  connected: boolean;
  timestamp: number;
  mapping: 'xr-standard' | '';
  buttons: readonly XRGamepadButton[];
  axes: readonly number[];
  hapticActuators: readonly XRGamepadHapticActuator[];
}

/**
 * The object behind `XRInputSource.gamepad`. It has the attributes of the Gamepad API's `Gamepad`
 * with the values the WebXR Gamepads Module fixes: an empty `id`, an `index` of −1 (it is not in
 * `navigator.getGamepads()`), and `connected` until the input source goes away. It is live: the
 * same object is updated every frame.
 */
export class XRGamepad {
  /** @internal */
  readonly [STATE]: GamepadState;

  /** @internal */
  constructor(
    key: ConstructKey,
    session: SessionState,
    input: RuntimeInput,
    gamepad: RuntimeGamepad,
  ) {
    guardConstructor(key);
    const hasGrip = inputHasGrip(input);
    this[STATE] = {
      session,
      inputId: input.id,
      connected: true,
      timestamp: 0,
      mapping:
        gamepad.mapping ??
        (input.targetRayMode === 'tracked-pointer' && hasGrip ? 'xr-standard' : ''),
      buttons: Object.freeze(gamepad.buttons.map(() => new XRGamepadButton())),
      axes: Object.freeze(gamepad.axes.map(() => 0)),
      hapticActuators: Object.freeze([]),
    };
    if (gamepad.haptics) {
      this[STATE].hapticActuators = Object.freeze([new XRGamepadHapticActuator(key, this)]);
    }
  }

  /** Always the empty string for an XR gamepad. */
  get id(): string {
    return '';
  }

  /** Always −1: the gamepad is not listed by `navigator.getGamepads()`. */
  get index(): number {
    return -1;
  }

  /** True until the input source is removed or the session ends. */
  get connected(): boolean {
    return this[STATE].connected;
  }

  /** The frame time, in milliseconds, at which a button or axis last changed. */
  get timestamp(): number {
    return this[STATE].timestamp;
  }

  /** `'xr-standard'` for a tracked controller with a grip, else the empty string. */
  get mapping(): string {
    return this[STATE].mapping;
  }

  /** The axes, each −1 to 1: touchpad x and y, then thumbstick x and y. */
  get axes(): readonly number[] {
    return this[STATE].axes;
  }

  /** The buttons: trigger, squeeze, touchpad, thumbstick, then any others. */
  get buttons(): readonly XRGamepadButton[] {
    return this[STATE].buttons;
  }

  /** The vibration motors: one when the controller has haptics, else none. */
  get hapticActuators(): readonly XRGamepadHapticActuator[] {
    return this[STATE].hapticActuators;
  }

  /** The Gamepad API's newer haptics object. Not provided. */
  get vibrationActuator(): null {
    return null;
  }
}
defineInterface(XRGamepad, 'Gamepad');

function updateGamepad(gamepad: XRGamepad, values: RuntimeGamepad, time: number): void {
  const state = gamepad[STATE];
  let changed = false;
  state.buttons.forEach((button, i) => {
    const next = values.buttons[i];
    const now = button[STATE];
    if (!next) return;
    if (now.pressed !== next.pressed || now.touched !== next.touched || now.value !== next.value) {
      now.pressed = next.pressed;
      now.touched = next.touched;
      now.value = next.value;
      changed = true;
    }
  });
  if (state.axes.some((value, i) => value !== values.axes[i])) {
    state.axes = Object.freeze(state.axes.map((_, i) => values.axes[i] ?? 0));
    changed = true;
  }
  if (changed) state.timestamp = time;
}

function inputHasGrip(input: RuntimeInput): boolean {
  return (
    input.hasGrip ??
    (input.targetRayMode === 'tracked-pointer' || input.targetRayMode === 'transient-pointer')
  );
}

interface InputSourceState {
  session: SessionState;
  id: string;
  handedness: XRHandedness;
  targetRayMode: XRTargetRayMode;
  profiles: readonly string[];
  targetRaySpace: XRSpace;
  gripSpace: XRSpace | null;
  gamepad: XRGamepad | null;
  hand: XRHand | null;
  skipRendering: boolean;
  /** Whether it is listed in `trackedSources` instead of `inputSources`. */
  tracked: boolean;
  /** Everything that, when it changes, makes this a different input source. */
  signature: string;
  /** The actions in progress, to turn changes into events. */
  selecting: boolean;
  squeezing: boolean;
  /** A copy of the source's last frame, for the events fired as it goes away. */
  lastInput: RuntimeInput;
}

/**
 * One way the user acts on the scene: a controller, a tracked hand, a tap on a screen, or their
 * gaze. The object stays the same for as long as the source and its fixed properties do.
 */
export class XRInputSource {
  /** @internal */
  readonly [STATE]: InputSourceState;

  /** @internal Not constructible by pages. */
  constructor(key: ConstructKey, session: SessionState, input: RuntimeInput, signature: string) {
    guardConstructor(key);
    const handGranted = session.features.includes('hand-tracking');
    this[STATE] = {
      session,
      id: input.id,
      handedness: input.handedness,
      targetRayMode: input.targetRayMode,
      // Inline sessions report no profiles (WebXR Device API, "profiles").
      profiles: Object.freeze(session.immersive ? [...input.profiles] : []),
      targetRaySpace: new XRSpace(key, session, { kind: 'target-ray', inputId: input.id }),
      gripSpace: inputHasGrip(input)
        ? new XRSpace(key, session, { kind: 'grip', inputId: input.id })
        : null,
      gamepad: input.gamepad ? new XRGamepad(key, session, input, input.gamepad) : null,
      hand: input.hand && handGranted ? new XRHand(key, session, input.id) : null,
      skipRendering: input.skipRendering === true,
      tracked: input.trackedOnly === true,
      signature,
      selecting: false,
      squeezing: false,
      lastInput: input,
    };
  }

  /** Which hand the source belongs to, or `'none'`. */
  get handedness(): XRHandedness {
    return this[STATE].handedness;
  }

  /** How the pointing ray is produced. */
  get targetRayMode(): XRTargetRayMode {
    return this[STATE].targetRayMode;
  }

  /** The space of the pointing ray: its −Z is where the source points. */
  get targetRaySpace(): XRSpace {
    return this[STATE].targetRaySpace;
  }

  /** The space to draw a held object in, or null for sources that cannot be held. */
  get gripSpace(): XRSpace | null {
    return this[STATE].gripSpace;
  }

  /** Input profile names, most specific first. */
  get profiles(): readonly string[] {
    return this[STATE].profiles;
  }

  /** Buttons and axes (WebXR Gamepads Module), or null for a source without any. */
  get gamepad(): XRGamepad | null {
    return this[STATE].gamepad;
  }

  /** The hand's joints (WebXR Hand Input Module): set for a tracked hand when `'hand-tracking'` was granted. */
  get hand(): XRHand | null {
    return this[STATE].hand;
  }

  /** True when the user already sees the source, so the page need not draw it. */
  get skipRendering(): boolean {
    return this[STATE].skipRendering;
  }
}
defineInterface(XRInputSource, 'XRInputSource');

/**
 * The properties that are fixed for the life of an `XRInputSource`. When any of them changes the
 * page must be given a new object (WebXR Device API, "inputsourceschange").
 */
export function inputSignature(input: RuntimeInput): string {
  const gamepad = input.gamepad;
  return JSON.stringify([
    input.handedness,
    input.targetRayMode,
    input.profiles,
    inputHasGrip(input),
    gamepad
      ? [gamepad.buttons.length, gamepad.axes.length, gamepad.mapping ?? null, !!gamepad.haptics]
      : null,
    input.hand !== null,
    input.trackedOnly === true,
  ]);
}

/** Make the page-visible object for a runtime input. */
export function createInputSource(session: SessionState, input: RuntimeInput): XRInputSource {
  return new XRInputSource(CONSTRUCT, session, input, inputSignature(input));
}

function clonePose(value: PoseLike | null): PoseLike | null {
  return value ? pose.clone(value) : null;
}

/** Bring an input source's live parts (its gamepad) up to date with the runtime's frame. */
export function updateInputSource(source: XRInputSource, input: RuntimeInput, time: number): void {
  const state = source[STATE];
  if (state.gamepad && input.gamepad) updateGamepad(state.gamepad, input.gamepad, time);
  state.skipRendering = input.skipRendering === true;
  // Keep our own copy: the runtime may reuse its objects, and a source that disappears needs its
  // last pose for the events that end its action.
  state.lastInput = {
    ...input,
    originFromTargetRay: clonePose(input.originFromTargetRay),
    originFromGrip: clonePose(input.originFromGrip),
    hand: null,
  };
}

/** Mark an input source as gone: its gamepad stops being connected. */
export function disconnectInputSource(source: XRInputSource): void {
  const gamepad = source[STATE].gamepad;
  if (gamepad) gamepad[STATE].connected = false;
}

/**
 * The list of a session's input sources. It is live (the same object changes as sources come and
 * go), can be indexed and iterated, and has a `length`.
 */
export class XRInputSourceArray {
  /** @internal */
  readonly [STATE]: { list: readonly XRInputSource[] };

  readonly [index: number]: XRInputSource;

  /** @internal Not constructible by pages. */
  constructor(key: ConstructKey) {
    guardConstructor(key);
    this[STATE] = { list: [] };
  }

  /** The number of input sources. */
  get length(): number {
    return this[STATE].list.length;
  }

  /** Pairs of index and input source. */
  entries(): IterableIterator<[number, XRInputSource]> {
    return this[STATE].list.entries();
  }

  /** The indices. */
  keys(): IterableIterator<number> {
    return this[STATE].list.keys();
  }

  /** The input sources. */
  values(): IterableIterator<XRInputSource> {
    return this[STATE].list.values();
  }

  /** Call `callback(source, index, array)` for every input source. */
  forEach(
    callback: (value: XRInputSource, index: number, array: XRInputSourceArray) => void,
    thisArg?: unknown,
  ): void {
    if (typeof callback !== 'function') {
      throw new TypeError(
        "Failed to execute 'forEach' on 'XRInputSourceArray': callback is not a function.",
      );
    }
    this[STATE].list.forEach((source, index) => callback.call(thisArg, source, index, this));
  }

  /** Same as `values()`. */
  [Symbol.iterator](): IterableIterator<XRInputSource> {
    return this.values();
  }
}
defineInterface(XRInputSourceArray, 'XRInputSourceArray');

/** Replace the contents of a live input source array, keeping its indexed properties in step. */
export function setInputSources(array: XRInputSourceArray, list: readonly XRInputSource[]): void {
  const state = array[STATE] as { list: readonly XRInputSource[] };
  const before = state.list.length;
  state.list = [...list];
  for (let i = 0; i < Math.max(before, list.length); i++) {
    if (i < list.length) {
      Object.defineProperty(array, i, { value: list[i], enumerable: true, configurable: true });
    } else {
      delete (array as unknown as Record<number, unknown>)[i];
    }
  }
}

/** The current contents of an input source array. */
export function listInputSources(array: XRInputSourceArray): readonly XRInputSource[] {
  return array[STATE].list;
}
