/**
 * An ordinary three.js WebXR app, run on the simulated headset.
 *
 * Everything below the first two lines is plain three.js, written as it would
 * be for a real device: a session button, controllers, `select` events, a
 * render loop. The first two lines put the simulated headset in place of a
 * real one. `?device=virtual-reality` or `?device=glasses` changes the device.
 */

import { install } from '../../../src/browser/unworn.js';
import type { DeviceProfileName } from '../../../src/display/profile.js';

const device = new URLSearchParams(location.search).get('device') as DeviceProfileName | null;
install({ device: device ?? 'mixed-reality' });

// ------------------------------------------------------------ the app starts here

import * as THREE from 'three';
import { XRButton } from 'three/addons/webxr/XRButton.js';

const scene = new THREE.Scene();
const camera = new THREE.PerspectiveCamera(60, innerWidth / innerHeight, 0.05, 50);
camera.position.set(0, 1.6, 0);

const renderer = new THREE.WebGLRenderer({ antialias: true, alpha: true });
renderer.setPixelRatio(devicePixelRatio);
renderer.setSize(innerWidth, innerHeight);
renderer.xr.enabled = true;
renderer.xr.setReferenceSpaceType('local-floor');
document.body.append(renderer.domElement);
document.body.append(
  XRButton.createButton(renderer, {
    // With depth sensing, three.js hides what is behind the real room.
    optionalFeatures: ['local-floor', 'depth-sensing'],
    depthSensing: { usagePreference: ['gpu-optimized'], dataFormatPreference: [] },
  }),
);

scene.add(new THREE.HemisphereLight(0xffffff, 0x8899aa, 2.4));
const sun = new THREE.DirectionalLight(0xffffff, 2);
sun.position.set(1, 3, 2);
scene.add(sun);

// A ring of blocks around the wearer at chest height, turning slowly.
const blocks = new THREE.Group();
const box = new THREE.BoxGeometry(0.16, 0.16, 0.16);
for (let i = 0; i < 9; i++) {
  const angle = (i / 9) * Math.PI * 2;
  const block = new THREE.Mesh(
    box,
    new THREE.MeshStandardMaterial({
      color: new THREE.Color().setHSL(i / 9, 0.75, 0.55),
      roughness: 0.4,
    }),
  );
  block.position.set(
    Math.sin(angle) * 1.1,
    1.25 + 0.15 * Math.sin(angle * 3),
    -Math.cos(angle) * 1.1,
  );
  blocks.add(block);
}
scene.add(blocks);

// Three larger blocks farther out, turning the other way and rising and sinking through table
// height: far enough out to meet the furniture of a room. With depth sensing, the parts of them
// that are behind or inside something real are hidden.
const outer = new THREE.Group();
const bigBox = new THREE.BoxGeometry(0.24, 0.24, 0.24);
for (let i = 0; i < 3; i++) {
  const angle = (i / 3) * Math.PI * 2;
  const block = new THREE.Mesh(
    bigBox,
    new THREE.MeshStandardMaterial({
      color: new THREE.Color().setHSL(0.08 + i / 3, 0.85, 0.6),
      roughness: 0.4,
    }),
  );
  block.position.set(Math.sin(angle) * 1.95, 0.7, -Math.cos(angle) * 1.95);
  outer.add(block);
}
scene.add(outer);

// Each controller: a line along its ray, and a cone placed where it points on `select`.
const cone = new THREE.ConeGeometry(0.05, 0.14, 24).rotateX(Math.PI / 2);
const line = new THREE.BufferGeometry().setFromPoints([
  new THREE.Vector3(0, 0, 0),
  new THREE.Vector3(0, 0, -1),
]);
let placed = 0;
for (const index of [0, 1]) {
  const controller = renderer.xr.getController(index);
  controller.add(new THREE.Line(line, new THREE.LineBasicMaterial({ color: 0xffffff })));
  controller.addEventListener('select', () => {
    const mesh = new THREE.Mesh(
      cone,
      new THREE.MeshStandardMaterial({
        color: new THREE.Color().setHSL(placed++ * 0.13, 0.9, 0.6),
      }),
    );
    // Half a metre along the ray, pointing the way the controller points.
    mesh.position.set(0, 0, -0.5).applyMatrix4(controller.matrixWorld);
    mesh.quaternion.setFromRotationMatrix(controller.matrixWorld);
    scene.add(mesh);
    document.title = `three.js in Unworn: ${placed} placed`;
  });
  scene.add(controller);
}

addEventListener('resize', () => {
  camera.aspect = innerWidth / innerHeight;
  camera.updateProjectionMatrix();
  renderer.setSize(innerWidth, innerHeight);
});

renderer.setAnimationLoop((time) => {
  blocks.rotation.y = time / 4000;
  for (const block of blocks.children) block.rotation.x = block.rotation.z = time / 1500;
  outer.rotation.y = -time / 9000;
  outer.children.forEach(
    (block, i) => (block.position.y = 0.7 + 0.22 * Math.sin(time / 1800 + i * 2.1)),
  );
  // three.js draws the room's depth with a mesh that writes no colour. Chrome refuses that draw
  // unless colour writes are off for it.
  const occluder = renderer.xr.getDepthSensingMesh();
  if (occluder) (occluder.material as THREE.Material).colorWrite = false;
  renderer.render(scene, camera);
});
