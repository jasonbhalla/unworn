/**
 * The page's timers and its date, on the headset's clock while a session runs.
 *
 * With the manual clock, simulated time moves only while a command runs, and
 * it moves as fast as the machine can simulate it. A page that waits with
 * `setTimeout` ("close the door three seconds after the click") would then be
 * out of step with the frames it is given: three simulated seconds can pass in
 * a tenth of a real one. So for as long as an immersive session runs, the
 * page's `setTimeout` and `setInterval` are events of the simulation, and
 * `Date.now()` and `new Date()` read its clock. They fire at their exact
 * simulated instant, in order, between the frames that fall around them.
 *
 * Outside a session the page is an ordinary web page: timers and the date are
 * the browser's own, so a page loads as it always does. At the two ends:
 *
 * - a timer that was waiting when the session started stays on real time;
 * - a timer that is still waiting when the session ends goes on in real time
 *   for what is left of its delay;
 * - the date never jumps: it runs on from wherever it was, at the pace of
 *   whichever clock is in charge.
 *
 * A timer with no delay is due at once. Inside a step of the simulation it
 * runs before time moves on; between commands it runs in the next task, as in
 * a browser. A timer set by a timer that was itself set by a timer, five deep,
 * waits at least 4 ms, as the HTML Standard has it: a chain of zero-delay
 * timers therefore cannot hold simulated time still.
 *
 * Not put on the simulated clock: `requestAnimationFrame` of the window (the
 * session has its own), `requestIdleCallback`, `MessageChannel`, promises,
 * `Temporal.Now`, CSS animations and the Web Animations API, network and
 * media, and timers in workers and in frames inside the page.
 */

import { NS_PER_MS } from '../sim/clock.js';

/** One-shot events on the simulated clock: what `PageTimers` needs of a scheduler. */
export interface TimerClock {
  /** Simulated time now, ns. */
  nowNs(): number;
  /** Run `fn` once at simulated time `tNs` (or now, if that has passed). */
  at(tNs: number, fn: () => void): { cancel(): void };
  /** Run what is due now, with time standing still. Called outside any step. */
  runDue(): void;
}

type Handler = (...args: unknown[]) => void;
type RealId = ReturnType<typeof globalThis.setTimeout>;

interface Timer {
  id: number;
  handler: Handler;
  args: unknown[];
  /** Whole milliseconds between runs of an interval; null for a timeout. */
  periodMs: number | null;
  /** How many timers deep this one was set: the HTML Standard's nesting level. */
  nesting: number;
  /** When it is next due, simulated ns: while the simulation carries it. */
  dueNs: number;
  sim: { cancel(): void } | null;
  real: RealId | null;
}

/** The functions as the browser has them, for waiting in real time whatever the page's clock is. */
export interface RealTimers {
  setTimeout(handler: () => void, ms?: number): RealId;
  clearTimeout(id: RealId | undefined): void;
  /** `Date.now()` of the browser. */
  dateNow(): number;
}

interface Scope {
  setTimeout: unknown;
  clearTimeout: unknown;
  setInterval: unknown;
  clearInterval: unknown;
  Date: DateConstructor;
  reportError?: (error: unknown) => void;
}

/** The first id given to a timer of the simulation: far above any the browser hands out soon. */
const FIRST_ID = 0x40000000;
/** Deepest nesting whose delay is taken as asked, and the least delay beyond it, ms. */
const FREE_NESTING = 5;
const NESTED_DELAY_MS = 4;

function delayMs(value: unknown): number {
  const ms = Math.trunc(Number(value));
  return ms > 0 ? ms : 0;
}

export class PageTimers {
  readonly real: RealTimers;
  private readonly scope: Scope;
  private readonly timers = new Map<number, Timer>();
  private nextId = FIRST_ID;
  private simulated = false;
  /** The nesting level of the timer whose handler is running now; 0 outside any. */
  private nesting = 0;
  /** The page's date is the real one plus this, ms, outside a session. */
  private dateOffset = 0;
  /** In a session: the page's date when it began, and the simulated time then. */
  private dateAtEnter = 0;
  private nsAtEnter = 0;
  private flush: RealId | null = null;
  private restore: (() => void) | null = null;

  constructor(
    private readonly clock: TimerClock,
    scope: object = globalThis,
  ) {
    this.scope = scope as Scope;
    const s = this.scope as unknown as {
      setTimeout: (handler: () => void, ms?: number) => RealId;
      clearTimeout: (id: RealId | undefined) => void;
      Date: DateConstructor;
    };
    const setTimeout = s.setTimeout,
      clearTimeout = s.clearTimeout,
      RealDate = s.Date,
      dateNow = RealDate.now;
    this.real = {
      setTimeout: (handler, ms) => setTimeout.call(scope, handler, ms),
      clearTimeout: (id) => clearTimeout.call(scope, id),
      dateNow: () => dateNow.call(RealDate),
    };
  }

  /** True while the page's timers and date follow the simulated clock. */
  get active(): boolean {
    return this.simulated;
  }

  /** How many timers of the page the simulation is carrying. */
  get waiting(): number {
    let count = 0;
    for (const timer of this.timers.values()) if (timer.sim) count++;
    return count;
  }

  /**
   * Put the replacements in the page. Until `enter()` they hand everything
   * straight to the browser's own.
   */
  install(): void {
    if (this.restore) return;
    const scope = this.scope;
    const own = {
      setTimeout: Object.getOwnPropertyDescriptor(scope, 'setTimeout'),
      clearTimeout: Object.getOwnPropertyDescriptor(scope, 'clearTimeout'),
      setInterval: Object.getOwnPropertyDescriptor(scope, 'setInterval'),
      clearInterval: Object.getOwnPropertyDescriptor(scope, 'clearInterval'),
      Date: Object.getOwnPropertyDescriptor(scope, 'Date'),
    };
    type Start = (handler: unknown, ms?: unknown, ...args: unknown[]) => unknown;
    type Stop = (id?: unknown) => void;
    const realStart = { timeout: scope.setTimeout as Start, interval: scope.setInterval as Start };
    const realStop = { timeout: scope.clearTimeout as Stop, interval: scope.clearInterval as Stop };

    const start =
      (kind: 'timeout' | 'interval'): Start =>
      (handler, ms, ...args) => {
        // A string of code to run, as the oldest pages have it, stays with the browser.
        if (!this.simulated || typeof handler !== 'function') {
          return realStart[kind].call(scope, handler, ms, ...args);
        }
        return this.add(handler as Handler, args, delayMs(ms), kind === 'interval');
      };
    const stop =
      (kind: 'timeout' | 'interval'): Stop =>
      (id) => {
        const timer = typeof id === 'number' ? this.timers.get(id) : undefined;
        if (timer) this.drop(timer);
        else realStop[kind].call(scope, id);
      };

    const RealDate = scope.Date;
    const prototype = RealDate.prototype as { constructor: unknown };
    const constructorWas = Object.getOwnPropertyDescriptor(prototype, 'constructor');
    const now = () => this.dateNow();
    // `new Date()` and `Date()` read the page's clock; with arguments it is the browser's Date.
    const PageDate = function (this: unknown, ...args: unknown[]) {
      if (!new.target) return new RealDate(now()).toString();
      const date =
        args.length === 0
          ? new RealDate(now())
          : new (RealDate as unknown as new (...a: unknown[]) => Date)(...args);
      // A class of the page that extends Date gets an object of its own kind.
      if (new.target !== PageDate) Object.setPrototypeOf(date, new.target.prototype as object);
      return date;
    } as unknown as DateConstructor;
    Object.setPrototypeOf(PageDate, RealDate);
    Object.defineProperty(PageDate, 'prototype', { value: RealDate.prototype, writable: false });
    Object.defineProperty(PageDate, 'name', { value: 'Date', configurable: true });
    Object.defineProperty(PageDate, 'now', { value: now, writable: true, configurable: true });

    const define = (name: keyof typeof own, value: unknown) =>
      Object.defineProperty(scope, name, { value, writable: true, configurable: true });
    define('setTimeout', start('timeout'));
    define('setInterval', start('interval'));
    define('clearTimeout', stop('timeout'));
    define('clearInterval', stop('interval'));
    define('Date', PageDate);
    // So that `date.constructor === Date` stays true in the page.
    Object.defineProperty(prototype, 'constructor', {
      value: PageDate,
      writable: true,
      configurable: true,
    });

    this.restore = () => {
      for (const name of Object.keys(own) as (keyof typeof own)[]) {
        const was = own[name];
        if (was) Object.defineProperty(scope, name, was);
        else delete (scope as unknown as Record<string, unknown>)[name];
      }
      if (constructorWas) Object.defineProperty(prototype, 'constructor', constructorWas);
    };
  }

  /** Take the replacements out again. Timers still waiting go on in real time. */
  uninstall(): void {
    this.leave();
    this.restore?.();
    this.restore = null;
  }

  /** A session has started: from now on new timers and the date follow the simulated clock. */
  enter(): void {
    if (this.simulated) return;
    this.dateAtEnter = this.real.dateNow() + this.dateOffset;
    this.nsAtEnter = this.clock.nowNs();
    this.simulated = true;
  }

  /**
   * The session has ended: the date runs on in real time from where it is, and
   * each timer the simulation carries goes on in real time for what is left of
   * its delay.
   */
  leave(): void {
    if (!this.simulated) return;
    this.dateOffset = this.dateNow() - this.real.dateNow();
    this.simulated = false;
    if (this.flush !== null) this.real.clearTimeout(this.flush);
    this.flush = null;
    const nowNs = this.clock.nowNs();
    for (const timer of this.timers.values()) {
      if (!timer.sim) continue;
      timer.sim.cancel();
      timer.sim = null;
      this.carryOn(timer, Math.max(0, (timer.dueNs - nowNs) / NS_PER_MS));
    }
  }

  /** What `Date.now()` gives the page. */
  dateNow(): number {
    if (!this.simulated) return this.real.dateNow() + this.dateOffset;
    return this.dateAtEnter + Math.floor((this.clock.nowNs() - this.nsAtEnter) / NS_PER_MS);
  }

  /** Run the timers that are due now, if there are any. For a moment outside every step. */
  runDue(): void {
    if (!this.simulated) return;
    const nowNs = this.clock.nowNs();
    for (const timer of this.timers.values()) {
      if (timer.sim && timer.dueNs <= nowNs) {
        this.clock.runDue();
        return;
      }
    }
  }

  private add(handler: Handler, args: unknown[], ms: number, repeats: boolean): number {
    const nesting = this.nesting + 1;
    const timer: Timer = {
      id: this.nextId++,
      handler,
      args,
      periodMs: repeats ? ms : null,
      nesting,
      dueNs: 0,
      sim: null,
      real: null,
    };
    this.timers.set(timer.id, timer);
    this.schedule(timer, ms);
    return timer.id;
  }

  /** Hand a timer to the simulation, to run `ms` from now. */
  private schedule(timer: Timer, ms: number): void {
    const wait = timer.nesting > FREE_NESTING ? Math.max(ms, NESTED_DELAY_MS) : ms;
    timer.dueNs = this.clock.nowNs() + wait * NS_PER_MS;
    timer.sim = this.clock.at(timer.dueNs, () => this.fire(timer));
    // Due at once: if no step of the simulation is running, nothing would run it until one does.
    if (wait === 0 && this.flush === null) {
      this.flush = this.real.setTimeout(() => {
        this.flush = null;
        this.runDue();
      }, 0);
    }
  }

  /** Let a timer go on in real time, to run `ms` from now. */
  private carryOn(timer: Timer, ms: number): void {
    timer.real = this.real.setTimeout(() => {
      timer.real = null;
      this.fire(timer);
    }, ms);
  }

  private fire(timer: Timer): void {
    timer.sim = null;
    if (this.timers.get(timer.id) !== timer) return;
    if (timer.periodMs === null) this.timers.delete(timer.id);
    const outer = this.nesting;
    this.nesting = timer.nesting;
    try {
      timer.handler.apply(this.scope, timer.args);
    } catch (error) {
      this.report(error);
    } finally {
      this.nesting = outer;
    }
    // An interval runs again, unless its handler stopped it; on whichever clock is in charge now.
    if (timer.periodMs === null || this.timers.get(timer.id) !== timer) return;
    if (timer.sim || timer.real !== null) return;
    timer.nesting++;
    if (this.simulated) this.schedule(timer, timer.periodMs);
    else this.carryOn(timer, Math.max(timer.periodMs, timer.nesting > FREE_NESTING ? 4 : 0));
  }

  private drop(timer: Timer): void {
    this.timers.delete(timer.id);
    timer.sim?.cancel();
    timer.sim = null;
    if (timer.real !== null) this.real.clearTimeout(timer.real);
    timer.real = null;
  }

  /** An error thrown by a timer's handler is the page's: it is reported as the browser would. */
  private report(error: unknown): void {
    const report = this.scope.reportError;
    if (typeof report === 'function') {
      report.call(this.scope, error);
      return;
    }
    this.real.setTimeout(() => {
      throw error;
    }, 0);
  }
}
