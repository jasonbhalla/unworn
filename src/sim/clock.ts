/**
 * Simulated time.
 *
 * The headset is a discrete-event simulation: sensors sample, the compositor
 * wakes and the display refreshes at exact instants on one shared clock that
 * counts integer nanoseconds. Nothing reads the wall clock. Whoever owns the
 * scheduler decides how fast simulated time passes: in step with real time for
 * a person watching, slowed down to see a single display refresh, or as fast
 * as possible for a test.
 */

export const NS_PER_US = 1_000;
export const NS_PER_MS = 1_000_000;
export const NS_PER_S = 1_000_000_000;

export function secondsToNs(seconds: number): number {
  return Math.round(seconds * NS_PER_S);
}

export function nsToSeconds(ns: number): number {
  return ns / NS_PER_S;
}

export function nsToMs(ns: number): number {
  return ns / NS_PER_MS;
}

/** Period in nanoseconds of a rate in hertz, rounded to an integer. */
export function periodNs(hz: number): number {
  return Math.round(NS_PER_S / hz);
}

export type TaskFn = (tNs: number) => void;

export interface TaskHandle {
  /** Stop the task; it will not run again. */
  cancel(): void;
  /** Change the period of a repeating task; takes effect after its next run. */
  setPeriodNs(periodNs: number): void;
}

interface Task {
  name: string;
  fn: TaskFn;
  nextNs: number;
  /** 0 for a one-shot task. */
  periodNs: number;
  priority: number;
  order: number;
  cancelled: boolean;
}

export interface EveryOptions {
  /** Time of the first run. Defaults to the current time. */
  startNs?: number;
  /**
   * Tasks due at the same instant run in ascending priority, then in the order
   * they were added. Defaults to 0.
   */
  priority?: number;
}

export class Scheduler {
  private now = 0;
  private tasks: Task[] = [];
  private counter = 0;
  private running = false;

  /** Current simulated time in nanoseconds. */
  get nowNs(): number {
    return this.now;
  }

  /** Run `fn` every `periodNs` nanoseconds. */
  every(name: string, periodNs: number, fn: TaskFn, options: EveryOptions = {}): TaskHandle {
    if (!(periodNs > 0) || !Number.isInteger(periodNs)) {
      throw new Error(`Scheduler.every(${name}): period must be a positive integer of nanoseconds`);
    }
    return this.addTask(name, fn, options.startNs ?? this.now, periodNs, options.priority ?? 0);
  }

  /** Run `fn` once at time `tNs` (or now, if that time has passed). */
  at(name: string, tNs: number, fn: TaskFn, priority = 0): TaskHandle {
    return this.addTask(name, fn, Math.max(tNs, this.now), 0, priority);
  }

  /** Run `fn` once, `delayNs` from now. */
  after(name: string, delayNs: number, fn: TaskFn, priority = 0): TaskHandle {
    return this.at(name, this.now + Math.max(0, Math.round(delayNs)), fn, priority);
  }

  private addTask(
    name: string,
    fn: TaskFn,
    nextNs: number,
    periodNs: number,
    priority: number,
  ): TaskHandle {
    const task: Task = {
      name,
      fn,
      nextNs: Math.round(nextNs),
      periodNs,
      priority,
      order: this.counter++,
      cancelled: false,
    };
    this.tasks.push(task);
    return {
      cancel: () => {
        task.cancelled = true;
      },
      setPeriodNs: (p: number) => {
        if (!(p > 0) || !Number.isInteger(p)) throw new Error('period must be a positive integer');
        if (task.periodNs > 0) task.periodNs = p;
      },
    };
  }

  /** The time of the next due task, or Infinity if there is none. */
  nextEventNs(): number {
    let best = Infinity;
    for (const t of this.tasks) if (!t.cancelled && t.nextNs < best) best = t.nextNs;
    return best;
  }

  /**
   * Advance simulated time to `tNs`, running every task that falls due on the
   * way, in order of time, then priority, then insertion. Tasks may schedule
   * further tasks, including ones that fall due within this same call.
   */
  advanceTo(tNs: number): void {
    if (this.running) throw new Error('Scheduler.advanceTo called from inside a task');
    if (tNs < this.now) throw new Error('Scheduler cannot move backwards');
    this.running = true;
    try {
      for (;;) {
        let next: Task | null = null;
        for (const t of this.tasks) {
          if (t.cancelled || t.nextNs > tNs) continue;
          if (
            next === null ||
            t.nextNs < next.nextNs ||
            (t.nextNs === next.nextNs &&
              (t.priority < next.priority ||
                (t.priority === next.priority && t.order < next.order)))
          ) {
            next = t;
          }
        }
        if (next === null) break;
        this.now = next.nextNs;
        if (next.periodNs > 0) next.nextNs += next.periodNs;
        else next.cancelled = true;
        next.fn(this.now);
        if (this.tasks.length > 64) this.tasks = this.tasks.filter((t) => !t.cancelled);
      }
      this.now = tNs;
      this.tasks = this.tasks.filter((t) => !t.cancelled);
    } finally {
      this.running = false;
    }
  }

  /** Advance by a duration. */
  advanceBy(durationNs: number): void {
    this.advanceTo(this.now + Math.round(durationNs));
  }
}
