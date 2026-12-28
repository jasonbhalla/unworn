/**
 * The wearer as seen from outside: a plain figure wearing a headset.
 *
 * Several meshes, each in its own frame so that they can be placed from the
 * wearer's pose: the head (with the headset) in the head frame, whose origin
 * is midway between the eyes looking down −Z; the body in the torso frame,
 * standing on the floor under the head; and the pieces of the arms, the hands
 * and the controllers, placed from where the hands are. The figure is
 * deliberately a mannequin: it shows where the head and hands are and which
 * way they point, nothing more.
 */

import { MeshBuilder, type Material, type WorldMesh } from './world.js';

export interface AvatarMeshes {
  /** In the head frame. */
  head: WorldMesh;
  /** In the torso frame: on the floor under the head, +Y up, −Z the way the body faces. No arms. */
  body: WorldMesh;
  /**
   * One segment of an arm: a rod of radius 1 from the origin to one unit up
   * the Y axis, to be stretched between two joints.
   */
  limb: WorldMesh;
  /** A hand, centred on the palm, in the grip frame. */
  hand: WorldMesh;
  /** A controller's handle, in the grip frame. */
  controllerHandle: WorldMesh;
  /** A controller's front, in the ray frame: the ray leaves from its origin. */
  controllerFront: WorldMesh;
  /**
   * The pieces of an empty hand, drawn from its joints: a bone (a rod like `limb`), a ball of
   * radius 1 for a joint, and the palm in the frame of the wrist joint.
   */
  bone: WorldMesh;
  joint: WorldMesh;
  palm: WorldMesh;
  /** Eye height the body was built for, m. */
  eyeHeight: number;
}

/** Lengths of the two segments of an arm, m: shoulder to elbow, elbow to palm. */
export const UPPER_ARM = 0.3;
export const FOREARM = 0.33;

/**
 * Where the elbow is, given the shoulder and the palm: the two segments of the
 * arm and the line from shoulder to palm make a triangle, and the elbow goes to
 * the side of it that `pole` points to (down and out, for a relaxed arm). If
 * the palm is further than the arm is long, the arm is straight toward it.
 */
export function solveElbow(
  shoulder: ArrayLike<number>,
  palm: ArrayLike<number>,
  pole: ArrayLike<number>,
  upper = UPPER_ARM,
  fore = FOREARM,
): [number, number, number] {
  const d = [palm[0] - shoulder[0], palm[1] - shoulder[1], palm[2] - shoulder[2]];
  const far = Math.hypot(d[0], d[1], d[2]) || 1e-9;
  const dir = [d[0] / far, d[1] / far, d[2] / far];
  const reach = Math.min(Math.max(far, Math.abs(upper - fore) + 1e-6), upper + fore - 1e-6);
  // Distance along the line to the foot of the elbow, and the elbow's distance from the line.
  const along = (upper * upper - fore * fore + reach * reach) / (2 * reach);
  const out = Math.sqrt(Math.max(0, upper * upper - along * along));
  // The pole, with its part along the line removed.
  const dot = pole[0] * dir[0] + pole[1] * dir[1] + pole[2] * dir[2];
  let side = [pole[0] - dot * dir[0], pole[1] - dot * dir[1], pole[2] - dot * dir[2]];
  let sl = Math.hypot(side[0], side[1], side[2]);
  if (sl < 1e-6) {
    // The pole lies along the arm: any perpendicular will do.
    side = Math.abs(dir[1]) < 0.9 ? [-dir[2], 0, dir[0]] : [1, 0, 0];
    sl = Math.hypot(side[0], side[1], side[2]);
  }
  return [
    shoulder[0] + dir[0] * along + (side[0] / sl) * out,
    shoulder[1] + dir[1] * along + (side[1] / sl) * out,
    shoulder[2] + dir[2] * along + (side[2] / sl) * out,
  ];
}

export function createAvatar(eyeHeight = 1.62): AvatarMeshes {
  const skin: Material = { texture: 'ceramic', tint: [0.86, 0.72, 0.62] };
  const top: Material = { texture: 'ceramic', tint: [0.3, 0.44, 0.7] };
  const legs: Material = { texture: 'ceramic', tint: [0.2, 0.22, 0.28] };
  const shoes: Material = { texture: 'ceramic', tint: [0.9, 0.9, 0.88] };
  const shell: Material = { texture: 'ceramic', tint: [0.96, 0.96, 0.97] };
  const visor: Material = { texture: 'metal', tint: [0.4, 0.42, 0.48] };
  const strap: Material = { texture: 'ceramic', tint: [0.2, 0.2, 0.22] };
  const glow: Material = { texture: 'ceramic', tint: [0.2, 0.9, 0.85], emissive: 1.6 };

  // The eyes sit about 9 cm in front of the middle of the head and a little above it.
  const head = new MeshBuilder();
  head.ellipsoid([0, -0.025, 0.09], [0.078, 0.108, 0.095], skin, 24);
  // Headset: a shell across the eyes, a darker front plate, a strap and a status light.
  head.box([0, 0, -0.012], [0.172, 0.088, 0.062], shell);
  head.box([0, 0, -0.046], [0.158, 0.074, 0.008], visor);
  head.box([0, 0.004, 0.09], [0.168, 0.03, 0.2], strap);
  head.box([0.062, 0.026, -0.051], [0.012, 0.005, 0.004], glow);

  // Body: legs and a torso with shoulders and a neck. The arms are separate pieces,
  // placed from where the hands are. Heights are
  // fractions of the height of the eyes so that the figure fits any wearer.
  const body = new MeshBuilder();
  const y = (fraction: number) => fraction * eyeHeight;
  const back = 0.09; // the body's axis is under the middle of the head
  for (const side of [-1, 1]) {
    body.revolve(
      [side * 0.085, 0, back],
      [
        [0, y(0.03)],
        [0.05, y(0.035)],
        [0.046, y(0.07)],
        [0.06, y(0.3)],
        [0.055, y(0.33)],
        [0.08, y(0.54)],
        [0.07, y(0.58)],
        [0, y(0.58)],
      ],
      legs,
      { segments: 14 },
    );
    body.box([side * 0.085, y(0.02), back - 0.045], [0.09, y(0.04), 0.25], shoes);
  }
  body.revolve(
    [0, 0, back],
    [
      [0, y(0.54)],
      [0.15, y(0.55)],
      [0.158, y(0.6)],
      [0.135, y(0.68)],
      [0.165, y(0.8)],
      [0.185, y(0.855)],
      [0.15, y(0.882)],
      [0.058, y(0.895)],
      [0.048, y(0.94)],
      [0, y(0.94)],
    ],
    top,
    { segments: 24, squash: 0.6 },
  );
  // The neck, in skin, showing above the collar.
  body.revolve(
    [0, 0, back],
    [
      [0.046, y(0.89)],
      [0.044, y(0.955)],
      [0, y(0.955)],
    ],
    skin,
    { segments: 12 },
  );
  const limb = new MeshBuilder().revolve(
    [0, 0, 0],
    [
      [0, 0],
      [1, 0],
      [1, 1],
      [0, 1],
    ],
    top,
    { segments: 12 },
  );
  const hand = new MeshBuilder().ellipsoid([0, 0, 0], [0.026, 0.04, 0.05], skin, 12);
  const bone = new MeshBuilder().revolve(
    [0, 0, 0],
    [
      [0, 0],
      [1, 0],
      [1, 1],
      [0, 1],
    ],
    skin,
    { segments: 8 },
  );
  const joint = new MeshBuilder().ellipsoid([0, 0, 0], [1, 1, 1], skin, 8);
  // From the wrist to the knuckles, as thick as the hand.
  const palm = new MeshBuilder().ellipsoid([0.002, -0.002, -0.056], [0.04, 0.013, 0.05], skin, 12);

  const dark: Material = { texture: 'ceramic', tint: [0.16, 0.17, 0.19] };
  const controllerHandle = new MeshBuilder().box([0, 0, 0.005], [0.034, 0.036, 0.12], dark);
  const controllerFront = new MeshBuilder()
    .box([0, -0.012, 0.03], [0.05, 0.034, 0.075], shell)
    .box([0, 0.006, 0.0], [0.016, 0.006, 0.004], glow);
  return {
    head: head.build(),
    body: body.build(),
    limb: limb.build(),
    hand: hand.build(),
    controllerHandle: controllerHandle.build(),
    controllerFront: controllerFront.build(),
    bone: bone.build(),
    joint: joint.build(),
    palm: palm.build(),
    eyeHeight,
  };
}
