/**
 * Plumbing shared by the WebXR classes. Nothing here is visible to a page.
 *
 * Web IDL interfaces behave in ways plain classes do not: most cannot be constructed by a page,
 * their attributes are enumerable accessors on the prototype, `Object.prototype.toString` names
 * them, and event targets have `on<event>` attributes. The helpers below give our classes those
 * behaviours so that feature detection in libraries sees what it would see in a browser.
 */

/**
 * The key under which every WebXR object keeps its internal state. Pages cannot reach the symbol,
 * so the state is private in practice while staying readable from the other files of this folder.
 */
export const STATE: unique symbol = Symbol('unworn.webxr.state');

/**
 * The token our own code passes to constructors that a page must not call. `new XRSession()` from
 * a page throws "Illegal constructor", as it does in a browser.
 */
export const CONSTRUCT: unique symbol = Symbol('unworn.webxr.construct');

/** The type of `CONSTRUCT`, for constructor signatures. */
export type ConstructKey = typeof CONSTRUCT;

/** Throw the browser's error when a page calls a constructor that is not exposed. */
export function guardConstructor(key: unknown): void {
  if (key !== CONSTRUCT) throw new TypeError('Illegal constructor');
}

/** A `DOMException` with the given name, as the specifications ask for. */
export function domError(name: string, message: string): DOMException {
  return new DOMException(message, name);
}

/** Throw the `TypeError` Web IDL throws when a method is called with too few arguments. */
export function requireArguments(given: number, required: number, method: string): void {
  if (given < required) {
    throw new TypeError(
      `Failed to execute '${method}': ${required} argument${required === 1 ? '' : 's'} required, ` +
        `but only ${given} present.`,
    );
  }
}

/** Convert to a Web IDL `double`: a finite number, or a `TypeError`. */
export function toFiniteNumber(value: unknown, what: string): number {
  const n = Number(value);
  if (!Number.isFinite(n)) throw new TypeError(`${what} must be a finite number.`);
  return n;
}

/**
 * Read a Web IDL dictionary argument: `undefined` and `null` mean "all defaults", anything else
 * must be an object.
 */
export function toDictionary(value: unknown, what: string): Record<string, unknown> {
  if (value === undefined || value === null) return {};
  if (typeof value !== 'object' && typeof value !== 'function') {
    throw new TypeError(`${what} must be an object.`);
  }
  return value as Record<string, unknown>;
}

/**
 * Make a class look like a Web IDL interface: fix its name (so that minified builds still report
 * `XRSession`), name it in `Object.prototype.toString`, and make its attributes and methods
 * enumerable as Web IDL's are.
 */
export function defineInterface(ctor: { prototype: object }, name: string): void {
  Object.defineProperty(ctor, 'name', { value: name, configurable: true });
  const proto = ctor.prototype;
  Object.defineProperty(proto, Symbol.toStringTag, { value: name, configurable: true });
  for (const key of Object.getOwnPropertyNames(proto)) {
    if (key === 'constructor') continue;
    const descriptor = Object.getOwnPropertyDescriptor(proto, key);
    if (descriptor && !descriptor.enumerable) {
      descriptor.enumerable = true;
      Object.defineProperty(proto, key, descriptor);
    }
  }
}

interface HandlerSlot {
  value: unknown;
  listener: ((event: Event) => void) | null;
}

const handlerSlots = new WeakMap<EventTarget, Map<string, HandlerSlot>>();

/**
 * Give an event target class `on<event>` attributes that behave like HTML's event handler IDL
 * attributes: the handler takes the place in the listener order it had when it was first set,
 * setting `null` removes it, a value that is not an object is treated as `null`, and returning
 * `false` cancels the event.
 */
export function defineEventHandlers(ctor: { prototype: EventTarget }, types: readonly string[]) {
  for (const type of types) {
    Object.defineProperty(ctor.prototype, `on${type}`, {
      configurable: true,
      enumerable: true,
      get(this: EventTarget): unknown {
        return handlerSlots.get(this)?.get(type)?.value ?? null;
      },
      set(this: EventTarget, value: unknown) {
        let slots = handlerSlots.get(this);
        if (!slots) handlerSlots.set(this, (slots = new Map()));
        let slot = slots.get(type);
        if (!slot) slots.set(type, (slot = { value: null, listener: null }));
        const isObject =
          typeof value === 'function' || (typeof value === 'object' && value !== null);
        if (!isObject) {
          slot.value = null;
          if (slot.listener) {
            this.removeEventListener(type, slot.listener);
            slot.listener = null;
          }
          return;
        }
        slot.value = value;
        if (!slot.listener) {
          const owner = slot;
          slot.listener = (event: Event) => {
            const handler = owner.value;
            if (typeof handler !== 'function') return;
            if (handler.call(this, event) === false) event.preventDefault();
          };
          this.addEventListener(type, slot.listener);
        }
      },
    });
  }
}

/** Stands in for `DOMPointReadOnly` where the platform has none (Node). */
class PointFallback {
  readonly x: number;
  readonly y: number;
  readonly z: number;
  readonly w: number;

  constructor(x: number, y: number, z: number, w: number) {
    this.x = x;
    this.y = y;
    this.z = z;
    this.w = w;
  }

  toJSON(): { x: number; y: number; z: number; w: number } {
    return { x: this.x, y: this.y, z: this.z, w: this.w };
  }
}
Object.defineProperty(PointFallback.prototype, Symbol.toStringTag, {
  value: 'DOMPointReadOnly',
  configurable: true,
});

/**
 * A read-only point. It is the platform's `DOMPointReadOnly` where there is one, so that
 * `instanceof DOMPointReadOnly` holds in a browser, and a frozen object with the same four
 * attributes elsewhere.
 */
export function makePoint(x: number, y: number, z: number, w: number): DOMPointReadOnly {
  const Native = (globalThis as { DOMPointReadOnly?: typeof DOMPointReadOnly }).DOMPointReadOnly;
  if (typeof Native === 'function') return new Native(x, y, z, w);
  return Object.freeze(new PointFallback(x, y, z, w)) as unknown as DOMPointReadOnly;
}

/**
 * Report an exception thrown by a page's callback without letting it stop our own work, the way a
 * browser reports an uncaught error: through `onError` when the embedder gave one, else through
 * the platform's `reportError`, else by rethrowing it from a fresh task.
 */
export function reportException(error: unknown, onError?: (error: unknown) => void): void {
  if (onError) {
    onError(error);
    return;
  }
  const report = (globalThis as { reportError?: (error: unknown) => void }).reportError;
  if (typeof report === 'function') {
    report.call(globalThis, error);
    return;
  }
  setTimeout(() => {
    throw error;
  }, 0);
}
