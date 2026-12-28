/**
 * Moves the wearer when nobody else does: looks around the room, shakes and
 * nods, and walks around the table, so that there is always head motion for
 * the display path to cope with.
 */

import type { Wearer, WearerAction } from '../src/sim/wearer.js';

type Point = [number, number, number];

export interface Landmarks {
  /** The virtual object above the table. */
  object: Point;
  wallPanel: Point;
  floorMarker: Point;
}

const WINDOW: Point = [2.5, 1.5, 0.15];
const MAP: Point = [-2.5, 1.45, 0.45];

export const shake: WearerAction = {
  type: 'shake',
  axis: 'yaw',
  amplitude: 0.28,
  hz: 1.7,
  cycles: 3,
};
export const nod: WearerAction = {
  type: 'shake',
  axis: 'pitch',
  amplitude: 0.2,
  hz: 1.5,
  cycles: 3,
};

/** Half-way round the table, and back again, keeping clear of the furniture. */
const WALK_OUT: WearerAction[] = [
  { type: 'walkTo', x: 1.15, z: 0.45 },
  { type: 'walkTo', x: 1.2, z: -1.35 },
];
const WALK_BACK: WearerAction[] = [
  { type: 'walkTo', x: -1.1, z: -1.35 },
  { type: 'walkTo', x: -1.15, z: 0.5 },
  { type: 'walkTo', x: 0.15, z: 1.35 },
];

export class Autopilot {
  enabled = true;
  private step = 0;
  private readonly tour: WearerAction[][];

  constructor(
    private readonly wearer: Wearer,
    private readonly at: Landmarks,
  ) {
    const look = (point: Point, seconds: number): WearerAction => ({
      type: 'fixate',
      point,
      seconds,
    });
    this.tour = [
      [look(at.object, 2.2)],
      [look(at.wallPanel, 1.5), look(WINDOW, 1.6), look(at.object, 1.3)],
      [shake],
      [look(at.object, 4.6), ...WALK_OUT],
      [look(MAP, 1.7), look(at.object, 1.3)],
      [nod],
      [look(at.object, 7), ...WALK_BACK],
      [look(at.floorMarker, 1.6), look(at.object, 1.3)],
    ];
  }

  /** Call once a frame: starts the next part of the tour when the wearer is idle. */
  update(): void {
    if (!this.enabled || this.wearer.busy) return;
    this.wearer.enqueue(...this.tour[this.step]);
    this.step = (this.step + 1) % this.tour.length;
  }

  /**
   * Walk to a spot on the near side of the table from wherever the wearer is: round the table
   * by the nearer side, along the paths of the tour, which keep clear of the furniture.
   */
  returnTo(x: number, z: number): void {
    const from = this.wearer.stance;
    if (Math.hypot(from.x - x, from.z - z) < 0.25) return;
    const left = from.x < 0;
    const behind = Math.abs(from.x) < 1 && from.z < -0.9;
    const beside = Math.abs(from.x) >= 1 && from.z < 0.3;
    // From behind the table, out to its far corner first; then along its side to the front.
    if (behind) this.wearer.enqueue(left ? WALK_BACK[0] : WALK_OUT[1]);
    if (behind || beside) this.wearer.enqueue(left ? WALK_BACK[1] : WALK_OUT[0]);
    this.wearer.enqueue({ type: 'walkTo', x, z });
    this.step = 0;
  }

  /** Walk round the table now, watching the virtual object: to the far side, or back from it. */
  walk(): void {
    this.wearer.clearActions();
    const behindTable = this.wearer.stance.z < -0.6;
    const path = behindTable ? WALK_BACK : WALK_OUT;
    this.wearer.enqueue({ type: 'fixate', point: this.at.object, seconds: 6 }, ...path);
    // Carry on with the tour from a part that starts where this walk ends.
    this.step = behindTable ? 7 : 4;
  }
}
