/**
 * The wearer as seen from outside: a plain figure wearing a headset.
 *
 * Two meshes, each in its own frame so that they can be placed from the
 * wearer's pose: the head (with the headset) in the head frame, whose origin
 * is midway between the eyes looking down −Z, and the body in a frame standing
 * on the floor under the head. The figure is deliberately a mannequin: it
 * shows where the head is and which way it faces, nothing more.
 */

import { MeshBuilder, type Material, type WorldMesh } from './world.js';

export interface AvatarMeshes {
  /** In the head frame. */
  head: WorldMesh;
  /** In a frame on the floor under the head, +Y up, −Z the way the body faces. */
  body: WorldMesh;
  /** Eye height the body was built for, m. */
  eyeHeight: number;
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

  // Body: legs, a torso with shoulders and a neck, and arms at the sides. Heights are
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
    body.revolve(
      [side * 0.225, 0, back],
      [
        [0, y(0.5)],
        [0.03, y(0.505)],
        [0.03, y(0.55)],
        [0.036, y(0.68)],
        [0.033, y(0.71)],
        [0.046, y(0.83)],
        [0.044, y(0.865)],
        [0, y(0.875)],
      ],
      top,
      { segments: 12 },
    );
    body.ellipsoid([side * 0.225, y(0.475), back], [0.034, 0.05, 0.026], skin, 12);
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
  return { head: head.build(), body: body.build(), eyeHeight };
}
