import { describe, expect, it } from 'vitest';
import { NS_PER_MS, Scheduler } from '../sim/clock.js';
import { PageTimers } from './page-timers.js';

/** A page's global object with a browser's timers and date, on a real clock moved by hand. */
function page() {
  let realMs = 1_000_000;
  let nextId = 1;
  const waiting = new Map<number, { atMs: number; periodMs: number | null; run: () => void }>();
  const reported: unknown[] = [];
  class BrowserDate extends Date {
    static override now(): number {
      return realMs;
    }
  }
  const start =
    (repeats: boolean) =>
    (handler: (...args: unknown[]) => void, ms = 0, ...args: unknown[]) => {
      const id = nextId++;
      waiting.set(id, {
        atMs: realMs + ms,
        periodMs: repeats ? ms : null,
        run: () => handler(...args),
      });
      return id;
    };
  const stop = (id: number) => void waiting.delete(id);
  const scope = {
    setTimeout: start(false),
    setInterval: start(true),
    clearTimeout: stop,
    clearInterval: stop,
    Date: BrowserDate as unknown as DateConstructor,
    reportError: (error: unknown) => void reported.push(error),
  };
  return {
    scope,
    reported,
    /** How many timers the browser itself is holding. */
    get held() {
      return waiting.size;
    },
    /** Let real time pass, running the browser's timers that fall due. */
    pass(ms: number) {
      const until = realMs + ms;
      for (;;) {
        let next: [number, { atMs: number; periodMs: number | null; run: () => void }] | null =
          null;
        for (const entry of waiting) {
          if (entry[1].atMs <= until && (!next || entry[1].atMs < next[1].atMs)) next = entry;
        }
        if (!next) break;
        realMs = next[1].atMs;
        if (next[1].periodMs === null) waiting.delete(next[0]);
        else next[1].atMs += Math.max(next[1].periodMs, 1);
        next[1].run();
      }
      realMs = until;
    },
  };
}

function setup() {
  const browser = page();
  const scheduler = new Scheduler();
  const timers = new PageTimers(
    {
      nowNs: () => scheduler.nowNs,
      at: (tNs, fn) => scheduler.at('page timer', tNs, fn, 1000),
      runDue: () => scheduler.advanceBy(0),
    },
    browser.scope,
  );
  const advance = (ms: number) => scheduler.advanceBy(ms * NS_PER_MS);
  const nowMs = () => scheduler.nowNs / NS_PER_MS;
  return { browser, scope: browser.scope, scheduler, timers, advance, nowMs };
}

describe("the page's timers and date", () => {
  it("are the browser's own until a session starts", () => {
    const { browser, scope, timers, advance } = setup();
    const before = { ...scope };
    timers.install();
    expect(scope.setTimeout).not.toBe(before.setTimeout);
    const ran: string[] = [];
    scope.setTimeout((word: unknown) => ran.push(String(word)), 100, 'timeout');
    const interval = scope.setInterval(() => ran.push('interval'), 40);
    expect(browser.held).toBe(2);
    // Simulated time means nothing to them; real time does.
    advance(1000);
    expect(ran).toEqual([]);
    browser.pass(100);
    expect(ran).toEqual(['interval', 'interval', 'timeout']);
    scope.clearInterval(interval);
    expect(browser.held).toBe(0);
    expect(scope.Date.now()).toBe(1_000_100);
    expect(new scope.Date().getTime()).toBe(1_000_100);

    timers.uninstall();
    expect(scope.setTimeout).toBe(before.setTimeout);
    expect(scope.clearInterval).toBe(before.clearInterval);
    expect(scope.Date).toBe(before.Date);
    expect(scope.Date.prototype.constructor).toBe(before.Date);
  });

  it('fire at their simulated instant, in order, while a session runs', () => {
    const { browser, scope, timers, advance, nowMs } = setup();
    timers.install();
    timers.enter();
    expect(timers.active).toBe(true);
    const ran: [string, number][] = [];
    scope.setTimeout(() => ran.push(['late', nowMs()]), 250);
    scope.setTimeout((a: unknown, b: unknown) => ran.push([`${a}${b}`, nowMs()]), 100, 'ear', 'ly');
    const never = scope.setTimeout(() => ran.push(['never', nowMs()]), 150);
    const every = scope.setInterval(() => {
      ran.push(['tick', nowMs()]);
      if (nowMs() >= 180) scope.clearInterval(every);
    }, 60);
    // The browser was asked for nothing, and real time changes nothing.
    expect(browser.held).toBe(0);
    expect(timers.waiting).toBe(4);
    browser.pass(10_000);
    expect(ran).toEqual([]);

    scope.clearTimeout(never);
    advance(99);
    expect(ran).toEqual([['tick', 60]]);
    advance(1);
    expect(ran).toEqual([
      ['tick', 60],
      ['early', 100],
    ]);
    advance(1000);
    expect(ran).toEqual([
      ['tick', 60],
      ['early', 100],
      ['tick', 120],
      ['tick', 180],
      ['late', 250],
    ]);
    expect(timers.waiting).toBe(0);
  });

  it('give a date that follows the simulated clock in a session and never jumps', () => {
    const { browser, scope, timers, advance } = setup();
    timers.install();
    const PageDate = scope.Date;
    browser.pass(500);
    expect(PageDate.now()).toBe(1_000_500);

    timers.enter();
    // Real time passes while a slow machine simulates: the page's date does not move.
    browser.pass(3000);
    expect(PageDate.now()).toBe(1_000_500);
    advance(250.75);
    expect(PageDate.now()).toBe(1_000_750);
    expect(new PageDate().getTime()).toBe(1_000_750);
    expect(typeof (PageDate as unknown as () => string)()).toBe('string');

    // After the session it runs on from where it was, at the pace of real time.
    timers.leave();
    expect(PageDate.now()).toBe(1_000_750);
    browser.pass(40);
    advance(5000);
    expect(PageDate.now()).toBe(1_000_790);

    // A second session goes on from there.
    timers.enter();
    advance(10);
    expect(PageDate.now()).toBe(1_000_800);
  });

  it('leave the Date of the page a Date in every other way', () => {
    const { scope, timers } = setup();
    const BrowserDate = scope.Date;
    timers.install();
    timers.enter();
    const PageDate = scope.Date;
    expect(PageDate).not.toBe(BrowserDate);
    const now = new PageDate();
    expect(now instanceof PageDate).toBe(true);
    expect(now instanceof Date).toBe(true);
    expect(now.constructor).toBe(PageDate);
    expect(Object.prototype.toString.call(now)).toBe('[object Date]');
    expect(PageDate.name).toBe('Date');
    // With arguments it is the Date it always was.
    expect(new PageDate(2020, 0, 2, 3, 4, 5).getFullYear()).toBe(2020);
    expect(new PageDate('2021-03-04T05:06:07Z').toISOString()).toBe('2021-03-04T05:06:07.000Z');
    expect(new PageDate(86_400_000).getTime()).toBe(86_400_000);
    expect(PageDate.UTC(2000, 0, 1)).toBe(946_684_800_000);
    expect(PageDate.parse('2000-01-01T00:00:00Z')).toBe(946_684_800_000);
    // A class of the page that extends Date still makes objects of its own kind.
    class Stamp extends PageDate {
      label() {
        return `at ${this.getTime()}`;
      }
    }
    const stamp = new Stamp(5);
    expect(stamp instanceof Stamp).toBe(true);
    expect(stamp.label()).toBe('at 5');
    timers.uninstall();
    expect(now.constructor).toBe(BrowserDate);
  });

  it('run a timer with no delay before time moves on, and in the next task between steps', () => {
    const { browser, scope, scheduler, timers, advance, nowMs } = setup();
    timers.install();
    timers.enter();
    const ran: [string, number][] = [];
    // Set from inside a step (as from a frame's callback): it runs at that same instant.
    scheduler.at('frame', 20 * NS_PER_MS, () => {
      ran.push(['frame', nowMs()]);
      scope.setTimeout(() => ran.push(['after the frame', nowMs()]), 0);
    });
    scheduler.at('next frame', 31 * NS_PER_MS, () => ran.push(['next frame', nowMs()]));
    advance(40);
    expect(ran).toEqual([
      ['frame', 20],
      ['after the frame', 20],
      ['next frame', 31],
    ]);

    // Set between steps (as from a promise): nothing moves simulated time, so the browser's
    // next task runs it.
    ran.length = 0;
    scope.setTimeout(() => ran.push(['between', nowMs()]), 0);
    scope.setTimeout(() => ran.push(['between too', nowMs()]));
    expect(ran).toEqual([]);
    expect(browser.held).toBe(1);
    browser.pass(0);
    expect(ran).toEqual([
      ['between', 40],
      ['between too', 40],
    ]);
    expect(browser.held).toBe(0);
    // Or whoever steps the simulation asks for it first.
    scope.setTimeout(() => ran.push(['asked', nowMs()]), 0);
    timers.runDue();
    expect(ran[2]).toEqual(['asked', 40]);
    browser.pass(0);
    expect(ran).toHaveLength(3);
  });

  it('cannot hold simulated time still with a chain of timers that have no delay', () => {
    const { scope, timers, advance, nowMs } = setup();
    timers.install();
    timers.enter();
    const at: number[] = [];
    const again = () => {
      at.push(nowMs());
      if (at.length < 9) scope.setTimeout(again, 0);
    };
    scope.setTimeout(again, 0);
    advance(100);
    // Five deep run at once; from then on each waits 4 ms, as in a browser.
    expect(at).toEqual([0, 0, 0, 0, 0, 4, 8, 12, 16]);

    const ticks: number[] = [];
    const id = scope.setInterval(() => ticks.push(nowMs()), 0);
    advance(20);
    scope.clearInterval(id);
    expect(ticks.slice(0, 7)).toEqual([100, 100, 100, 100, 100, 104, 108]);
  });

  it('go on in real time, for what was left of their delay, when the session ends', () => {
    const { browser, scope, timers, advance, nowMs } = setup();
    timers.install();
    timers.enter();
    const ran: string[] = [];
    const kept = scope.setTimeout(() => ran.push('timeout'), 300);
    const dropped = scope.setTimeout(() => ran.push('dropped'), 300);
    const every = scope.setInterval(() => ran.push(`tick ${timers.active ? 'sim' : 'real'}`), 100);
    advance(250);
    expect(ran).toEqual(['tick sim', 'tick sim']);

    timers.leave();
    expect(timers.active).toBe(false);
    expect(timers.waiting).toBe(0);
    expect(browser.held).toBe(3);
    // The ids the page holds still stop them.
    scope.clearTimeout(dropped);
    expect(browser.held).toBe(2);
    advance(10_000);
    expect(ran).toHaveLength(2);
    browser.pass(49);
    expect(ran).toHaveLength(2);
    browser.pass(1);
    expect(ran).toEqual(['tick sim', 'tick sim', 'timeout', 'tick real']);
    browser.pass(100);
    expect(ran[4]).toBe('tick real');
    scope.clearInterval(every);
    scope.clearTimeout(kept);
    expect(browser.held).toBe(0);

    // A timer of the browser's own that was waiting when a session starts stays on real time.
    const real: string[] = [];
    scope.setTimeout(() => real.push(`real at ${nowMs()}`), 30);
    timers.enter();
    advance(1000);
    expect(real).toEqual([]);
    browser.pass(30);
    expect(real).toEqual(['real at 11250']);
  });

  it("report an error thrown by a timer as the page's, and go on", () => {
    const { browser, scope, timers, advance, nowMs } = setup();
    timers.install();
    timers.enter();
    const ran: number[] = [];
    scope.setTimeout(() => {
      throw new Error('the door is stuck');
    }, 10);
    scope.setTimeout(() => ran.push(nowMs()), 20);
    expect(() => advance(50)).not.toThrow();
    expect(ran).toEqual([20]);
    expect(browser.reported.map((error) => (error as Error).message)).toEqual([
      'the door is stuck',
    ]);
  });

  it('hand a string of code to the browser, as the oldest pages give it', () => {
    const { browser, scope, timers } = setup();
    timers.install();
    timers.enter();
    (scope.setTimeout as unknown as (code: string, ms: number) => number)('window.x = 1', 10);
    expect(timers.waiting).toBe(0);
    expect(browser.held).toBe(1);
  });
});
