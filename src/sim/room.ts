/**
 * The default world: a living room, 5 m wide, 4.2 m deep and 2.6 m high.
 *
 * The origin is on the floor at the centre of the room. A window in the right
 * wall lets the sun fall across a table in the middle; there is a sofa on the
 * left, a bookshelf and prints on the far wall, a desk under the window and a
 * door behind the wearer's starting position. It is furnished so that the
 * tracking cameras see texture in every direction, as they would in a home.
 */

import { MeshBuilder, type Material, type World, type WorldPlane } from './world.js';
import { generateTextures, hex, type TextureSet } from './textures.js';

const W = 5.0; // x
const D = 4.2; // z
const H = 2.6; // y

type V3 = [number, number, number];

export function createLivingRoom(seed = 1): World {
  const m = new MeshBuilder();
  const hw = W / 2,
    hd = D / 2;

  const plaster: Material = { texture: 'plaster', repeat: 2.5 };
  const planks: Material = { texture: 'planks', repeat: 1.6 };
  const walnut: Material = { texture: 'walnut', repeat: 0.9 };
  const oak: Material = { texture: 'oak', repeat: 0.9 };
  const metal: Material = { texture: 'metal', repeat: 0.5 };
  const fabric: Material = { texture: 'fabric', repeat: 0.45 };
  const ceramic: Material = { texture: 'ceramic', repeat: 0.4 };
  const white: Material = { texture: 'ceramic', repeat: 0.6, tint: [1.05, 1.05, 1.02] };

  // ---- shell: one-sided surfaces facing into the room
  m.quad([0, 0, 0], [hw, 0, 0], [0, 0, -hd], planks); // floor, facing up
  m.quad([0, H, 0], [hw, 0, 0], [0, 0, hd], { texture: 'ceiling', repeat: 2.5 }); // ceiling
  m.quad([0, H / 2, -hd], [hw, 0, 0], [0, H / 2, 0], plaster); // far wall (−Z)
  m.quad([0, H / 2, hd], [-hw, 0, 0], [0, H / 2, 0], plaster); // near wall (+Z)
  m.quad([-hw, H / 2, 0], [0, 0, -hd], [0, H / 2, 0], plaster); // left wall (−X)

  // Right wall (+X) with a window opening: z from −0.7 to 1.0, y from 0.9 to 2.15.
  const wz0 = -0.7,
    wz1 = 1.0,
    wy0 = 0.9,
    wy1 = 2.15;
  const rightWall = (z0: number, z1: number, y0: number, y1: number) =>
    m.quad(
      [hw, (y0 + y1) / 2, (z0 + z1) / 2],
      [0, 0, (z1 - z0) / 2],
      [0, (y1 - y0) / 2, 0],
      plaster,
    );
  rightWall(-hd, wz0, 0, H);
  rightWall(wz1, hd, 0, H);
  rightWall(wz0, wz1, 0, wy0);
  rightWall(wz0, wz1, wy1, H);
  // The reveal of the opening, the view outside, and the frame.
  const reveal = 0.18;
  const wzc = (wz0 + wz1) / 2,
    wyc = (wy0 + wy1) / 2;
  m.quad([hw + reveal / 2, wy0, wzc], [reveal / 2, 0, 0], [0, 0, -(wz1 - wz0) / 2], white); // sill
  m.quad([hw + reveal / 2, wy1, wzc], [reveal / 2, 0, 0], [0, 0, (wz1 - wz0) / 2], white); // head
  m.quad([hw + reveal / 2, wyc, wz0], [reveal / 2, 0, 0], [0, (wy1 - wy0) / 2, 0], white);
  m.quad([hw + reveal / 2, wyc, wz1], [-reveal / 2, 0, 0], [0, (wy1 - wy0) / 2, 0], white);
  m.quad([hw + reveal, wyc, wzc], [0, 0, (wz1 - wz0) / 2], [0, (wy1 - wy0) / 2, 0], {
    texture: 'windowView',
    emissive: 1.6,
  });
  // Glazing bars.
  m.box([hw + reveal * 0.6, wyc, wzc], [0.03, wy1 - wy0, 0.035], white);
  m.box([hw + reveal * 0.6, wyc, wzc], [0.03, 0.035, wz1 - wz0], white);

  // Skirting boards.
  const skirt = 0.09;
  m.box([0, skirt / 2, -hd + 0.008], [W, skirt, 0.016], white);
  m.box([0, skirt / 2, hd - 0.008], [W, skirt, 0.016], white);
  m.box([-hw + 0.008, skirt / 2, 0], [0.016, skirt, D], white);
  m.box([hw - 0.008, skirt / 2, 0], [0.016, skirt, D], white);

  // ---- rug and table in the middle of the room
  m.box([0, 0.006, -0.35], [2.5, 0.012, 1.8], { texture: 'rug' }, { skip: ['ny'] });
  const tableTop: V3 = [0, 0.74, -0.6];
  m.box([0, 0.72, -0.6], [1.3, 0.04, 0.75], walnut);
  for (const [sx, sz] of [
    [-1, -1],
    [1, -1],
    [1, 1],
    [-1, 1],
  ]) {
    m.box([sx * 0.59, 0.35, -0.6 + sz * 0.315], [0.045, 0.7, 0.045], metal);
  }
  m.obstacles.push({ minX: -0.65, maxX: 0.65, minZ: -0.975, maxZ: -0.225, name: 'the table' });
  // Things on the table, kept to its ends so that the middle is free.
  m.box([0.47, 0.74 + 0.0475, -0.42], [0.08, 0.095, 0.08], ceramic, { yaw: 0.3 });
  m.box([0.52, 0.74 + 0.05, -0.42], [0.012, 0.05, 0.03], ceramic, { yaw: 0.3 }); // mug handle
  m.box(
    [-0.44, 0.74 + 0.016, -0.74],
    [0.24, 0.032, 0.17],
    { texture: 'ceramic', tint: hex('#c8553d') },
    { yaw: 0.2 },
  );
  m.box(
    [-0.45, 0.74 + 0.046, -0.735],
    [0.21, 0.028, 0.15],
    { texture: 'ceramic', tint: hex('#28536b') },
    { yaw: -0.15 },
  );
  m.box(
    [-0.43, 0.74 + 0.071, -0.74],
    [0.18, 0.022, 0.13],
    { texture: 'ceramic', tint: hex('#f2d0a4') },
    { yaw: 0.35 },
  );

  // ---- sofa against the left wall
  const sofaZ = 0.45;
  m.box([-2.02, 0.21, sofaZ], [0.92, 0.42, 1.9], fabric, { solid: true, name: 'the sofa' });
  m.box([-2.37, 0.66, sofaZ], [0.22, 0.48, 1.9], fabric);
  m.box([-2.02, 0.54, sofaZ - 0.86], [0.92, 0.24, 0.18], fabric);
  m.box([-2.02, 0.54, sofaZ + 0.86], [0.92, 0.24, 0.18], fabric);
  m.box([-1.95, 0.47, sofaZ - 0.4], [0.72, 0.1, 0.76], { ...fabric, tint: [1.08, 1.08, 1.08] });
  m.box([-1.95, 0.47, sofaZ + 0.4], [0.72, 0.1, 0.76], { ...fabric, tint: [1.08, 1.08, 1.08] });
  m.box(
    [-2.2, 0.66, sofaZ + 0.55],
    [0.14, 0.34, 0.4],
    { texture: 'fabric', repeat: 0.3, tint: hex('#3d5a80') },
    { yaw: 0.12 },
  );
  // Map above the sofa.
  framed(
    m,
    [-hw + 0.02, 1.62, sofaZ],
    [0, 0, -0.62],
    [0, 0.42, 0],
    [1, 0, 0],
    { texture: 'posterMap' },
    walnut,
  );

  // ---- far wall: prints, a calibration target, and a bookshelf on the right
  framed(
    m,
    [-1.45, 1.52, -hd + 0.02],
    [0.36, 0, 0],
    [0, 0.46, 0],
    [0, 0, 1],
    { texture: 'posterShapes' },
    walnut,
  );
  framed(
    m,
    [-0.55, 1.6, -hd + 0.02],
    [0.24, 0, 0],
    [0, 0.24, 0],
    [0, 0, 1],
    { texture: 'checkerboard' },
    metal,
  );

  const shelfX = 1.75,
    shelfW = 1.2,
    shelfD = 0.3,
    shelfH = 1.9;
  const shelfZ = -hd + shelfD / 2;
  m.box([shelfX - shelfW / 2, shelfH / 2, shelfZ], [0.03, shelfH, shelfD], oak);
  m.box([shelfX + shelfW / 2, shelfH / 2, shelfZ], [0.03, shelfH, shelfD], oak);
  m.box([shelfX, shelfH / 2, -hd + 0.012], [shelfW, shelfH, 0.012], {
    ...oak,
    tint: [0.75, 0.75, 0.75],
  });
  for (let i = 0; i <= 5; i++) {
    const y = 0.06 + (i * (shelfH - 0.09)) / 5;
    m.box([shelfX, y, shelfZ], [shelfW, 0.03, shelfD], oak);
    if (i === 5) break;
    // A block of books on each shelf, of varying length, with the spines on its front.
    const length = [1.0, 0.72, 1.08, 0.55, 0.9][i];
    const left = [0, 0.2, 0, 0.5, 0.1][i];
    const bh = [0.27, 0.24, 0.29, 0.22, 0.26][i];
    const cx = shelfX - shelfW / 2 + 0.04 + left + length / 2;
    m.box(
      [cx, y + 0.015 + bh / 2, shelfZ + 0.02],
      [length, bh, 0.2],
      { texture: 'books', repeat: 1.1, tint: [0.5, 0.45, 0.4] },
      {
        faces: { pz: { texture: 'books', repeat: 1.1 } },
      },
    );
  }
  m.obstacles.push({
    minX: shelfX - shelfW / 2,
    maxX: shelfX + shelfW / 2,
    minZ: -hd,
    maxZ: -hd + shelfD,
    name: 'the bookshelf',
  });

  // ---- plant in the far-left corner
  m.box(
    [-2.08, 0.17, -1.7],
    [0.34, 0.34, 0.34],
    { texture: 'ceramic', tint: hex('#d9cbb5') },
    { solid: true, yaw: 0.2, name: 'the plant' },
  );
  m.box([-2.08, 0.62, -1.7], [0.025, 0.6, 0.025], {
    texture: 'leaves',
    repeat: 0.3,
    tint: [0.5, 0.4, 0.3],
  });
  const leaf: Material = { texture: 'leaves', repeat: 0.35 };
  for (let i = 0; i < 9; i++) {
    const a = i * 2.399; // golden angle
    const r = 0.16 + 0.03 * (i % 3);
    const y = 0.62 + i * 0.07;
    m.box(
      [-2.08 + Math.cos(a) * r, y, -1.7 - Math.sin(a) * r],
      [0.42 - i * 0.018, 0.012, 0.15],
      leaf,
      { yaw: a },
    );
  }

  // ---- floor lamp beside the sofa
  m.box([-2.15, 0.012, -0.85], [0.28, 0.024, 0.28], metal);
  m.box([-2.15, 0.75, -0.85], [0.025, 1.5, 0.025], metal);
  m.box([-2.15, 1.58, -0.85], [0.3, 0.26, 0.3], {
    texture: 'ceramic',
    tint: hex('#ffd9a0'),
    emissive: 2.2,
  });
  m.obstacles.push({ minX: -2.3, maxX: -2.0, minZ: -1.0, maxZ: -0.7, name: 'the floor lamp' });

  // ---- desk under the window, with a laptop
  const deskX = 2.12,
    deskZ = 0.15;
  m.box([deskX, 0.73, deskZ], [0.7, 0.035, 1.35], oak);
  m.box([deskX - 0.3, 0.36, deskZ - 0.62], [0.04, 0.72, 0.04], metal);
  m.box([deskX - 0.3, 0.36, deskZ + 0.62], [0.04, 0.72, 0.04], metal);
  m.box([deskX + 0.3, 0.36, deskZ - 0.62], [0.04, 0.72, 0.04], metal);
  m.box([deskX + 0.3, 0.36, deskZ + 0.62], [0.04, 0.72, 0.04], metal);
  m.obstacles.push({
    minX: deskX - 0.35,
    maxX: hw,
    minZ: deskZ - 0.68,
    maxZ: deskZ + 0.68,
    name: 'the desk',
  });
  m.box([deskX + 0.02, 0.757, deskZ - 0.1], [0.23, 0.014, 0.33], metal); // laptop base
  m.box([deskX + 0.14, 0.87, deskZ - 0.1], [0.012, 0.215, 0.33], metal, {
    faces: { nx: { texture: 'screen', emissive: 1.3 } },
  });
  m.box(
    [deskX - 0.05, 0.795, deskZ + 0.42],
    [0.16, 0.09, 0.22],
    { texture: 'ceramic', tint: hex('#588157') },
    { yaw: 0.4 },
  );

  // ---- near wall, behind the wearer: a door, a sideboard and a print
  // (No faces against the wall: from outside the room the wall is not drawn, and
  // the back of the door would hang in the air.)
  const onNearWall = { skip: ['pz' as const] };
  m.box([-1.3, 1.02, hd - 0.02], [0.9, 2.04, 0.04], oak, onNearWall);
  m.box([-0.95, 1.0, hd - 0.06], [0.03, 0.12, 0.05], metal, onNearWall); // handle
  m.box([-1.3, 2.08, hd - 0.015], [1.02, 0.07, 0.03], white, onNearWall);
  m.box([-1.78, 1.02, hd - 0.015], [0.06, 2.04, 0.03], white, onNearWall);
  m.box([-0.82, 1.02, hd - 0.015], [0.06, 2.04, 0.03], white, onNearWall);
  m.box([1.1, 0.4, hd - 0.22], [1.5, 0.8, 0.42], walnut, { solid: true, name: 'the sideboard' });
  m.box([0.7, 0.86, hd - 0.22], [0.2, 0.12, 0.2], { texture: 'ceramic', tint: hex('#e07a5f') });
  m.box([1.45, 0.83, hd - 0.2], [0.32, 0.06, 0.24], { texture: 'books', repeat: 0.6 });
  framed(
    m,
    [1.1, 1.62, hd - 0.02],
    [-0.5, 0, 0],
    [0, 0.36, 0],
    [0, 0, -1],
    { texture: 'posterShapes' },
    metal,
  );

  // ---- ceiling light
  m.box([0, H - 0.03, 0], [0.5, 0.05, 0.5], {
    texture: 'ceramic',
    tint: hex('#fff4e0'),
    emissive: 2.5,
  });

  const planes: WorldPlane[] = [
    { name: 'floor', center: [0, 0, 0], normal: [0, 1, 0], right: [hw, 0, 0], up: [0, 0, -hd] },
    { name: 'ceiling', center: [0, H, 0], normal: [0, -1, 0], right: [hw, 0, 0], up: [0, 0, hd] },
    {
      name: 'far wall',
      center: [0, H / 2, -hd],
      normal: [0, 0, 1],
      right: [hw, 0, 0],
      up: [0, H / 2, 0],
    },
    {
      name: 'near wall',
      center: [0, H / 2, hd],
      normal: [0, 0, -1],
      right: [-hw, 0, 0],
      up: [0, H / 2, 0],
    },
    {
      name: 'left wall',
      center: [-hw, H / 2, 0],
      normal: [1, 0, 0],
      right: [0, 0, -hd],
      up: [0, H / 2, 0],
    },
    {
      name: 'right wall',
      center: [hw, H / 2, 0],
      normal: [-1, 0, 0],
      right: [0, 0, hd],
      up: [0, H / 2, 0],
    },
    { name: 'table', center: tableTop, normal: [0, 1, 0], right: [0.65, 0, 0], up: [0, 0, -0.375] },
    {
      name: 'desk',
      center: [deskX, 0.7475, deskZ],
      normal: [0, 1, 0],
      right: [0.35, 0, 0],
      up: [0, 0, -0.675],
    },
  ];

  // Painting the textures is the slow part of making a room, and only drawing needs
  // them, so it waits until something asks.
  let textures: TextureSet | null = null;
  return {
    name: 'living room',
    mesh: m.build(),
    get textures() {
      return (textures ??= generateTextures(seed));
    },
    sun: { direction: normalize([-1, -0.78, -0.22]), color: [5.2, 4.7, 4.0] },
    ambient: { sky: [0.5, 0.56, 0.66], ground: [0.3, 0.25, 0.2] },
    lamps: [
      { position: [0, H - 0.25, 0], color: [1.5, 1.38, 1.15] },
      { position: [-2.15, 1.5, -0.85], color: [0.9, 0.62, 0.32] },
    ],
    bounds: { minX: -hw, maxX: hw, minZ: -hd, maxZ: hd },
    obstacles: m.obstacles,
    height: H,
    anchors: {
      tableTop,
      wallPanel: [0.42, 1.5, -hd],
      floor: [-0.9, 0, 0.75],
    },
    planes,
    start: { position: [0.15, 1.35], yaw: 0 },
  };
}

function normalize(v: V3): V3 {
  const n = Math.hypot(v[0], v[1], v[2]);
  return [v[0] / n, v[1] / n, v[2] / n];
}

/** A picture hung on a wall: a frame a little larger than the print, and the print on its face. */
function framed(
  m: MeshBuilder,
  center: V3,
  right: V3,
  up: V3,
  normal: V3,
  print: Material,
  frame: Material,
): void {
  const depth = 0.018;
  const border = 0.025;
  const grow = (v: V3): V3 => {
    const l = Math.hypot(v[0], v[1], v[2]);
    const k = (l + border) / l;
    return [v[0] * k, v[1] * k, v[2] * k];
  };
  const fr = grow(right),
    fu = grow(up);
  // Frame: a slab whose front face sits `depth` proud of the wall.
  const front: V3 = [
    center[0] + normal[0] * depth,
    center[1] + normal[1] * depth,
    center[2] + normal[2] * depth,
  ];
  m.quad(front, fr, fu, frame);
  // Its four edges.
  const half: V3 = [
    center[0] + (normal[0] * depth) / 2,
    center[1] + (normal[1] * depth) / 2,
    center[2] + (normal[2] * depth) / 2,
  ];
  const hn: V3 = [(normal[0] * depth) / 2, (normal[1] * depth) / 2, (normal[2] * depth) / 2];
  const plus = (a: V3, b: V3): V3 => [a[0] + b[0], a[1] + b[1], a[2] + b[2]];
  const neg = (a: V3): V3 => [-a[0], -a[1], -a[2]];
  m.quad(plus(half, fu), fr, neg(hn), frame);
  m.quad(plus(half, neg(fu)), fr, hn, frame);
  m.quad(plus(half, fr), fu, hn, frame);
  m.quad(plus(half, neg(fr)), hn, fu, frame);
  // The print, a hair in front of the frame's face.
  const face: V3 = [
    front[0] + normal[0] * 0.002,
    front[1] + normal[1] * 0.002,
    front[2] + normal[2] * 0.002,
  ];
  m.quad(face, right, up, print);
}
