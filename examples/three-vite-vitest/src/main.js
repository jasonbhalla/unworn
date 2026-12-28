// A small VR scene: four lamps stand around the viewer. A controller's trigger lights the lamp it
// points at, and a lit lamp goes out by itself three seconds later.

import * as THREE from 'three';
import { VRButton } from 'three/addons/webxr/VRButton.js';

const LIT_FOR_MS = 3000;
const LIT_COLOR = 0xffffff;

const scene = new THREE.Scene();
scene.background = new THREE.Color(0x101820);
scene.add(new THREE.GridHelper(12, 24, 0x446677, 0x223344));

const camera = new THREE.PerspectiveCamera(70, innerWidth / innerHeight, 0.05, 50);
camera.position.set(0, 1.6, 0);

const renderer = new THREE.WebGLRenderer({ antialias: true });
renderer.setPixelRatio(devicePixelRatio);
renderer.setSize(innerWidth, innerHeight);
renderer.xr.enabled = true;
document.body.append(renderer.domElement, VRButton.createButton(renderer));

// Two lamps in front of the viewer, one to the left and one behind.
const lamps = [
  makeLamp('red', 0xe02020, new THREE.BoxGeometry(0.4, 0.4, 0.4), [-0.4, 1.4, -1.5]),
  makeLamp('green', 0x20c040, new THREE.SphereGeometry(0.3, 32, 16), [0.8, 1.5, -2.5]),
  makeLamp('blue', 0x2050f0, new THREE.ConeGeometry(0.3, 0.6, 32), [-3, 1.3, 0.3]),
  makeLamp('yellow', 0xe0c010, new THREE.OctahedronGeometry(0.4), [0.6, 1.5, 4]),
];

function makeLamp(name, color, geometry, position) {
  const lamp = new THREE.Mesh(geometry, new THREE.MeshBasicMaterial({ color }));
  lamp.name = name;
  lamp.position.set(...position);
  lamp.userData = { color, lit: false, timer: 0 };
  scene.add(lamp);
  return lamp;
}

function setLit(lamp, lit) {
  lamp.userData.lit = lit;
  lamp.material.color.set(lit ? LIT_COLOR : lamp.userData.color);
  clearTimeout(lamp.userData.timer);
  if (lit) lamp.userData.timer = setTimeout(() => setLit(lamp, false), LIT_FOR_MS);
}

const raycaster = new THREE.Raycaster();

function pointedAt(controller) {
  raycaster.setFromXRController(controller);
  return raycaster.intersectObjects(lamps, false)[0];
}

// Each controller shows the ray it points along, as far as the lamp it reaches.
const RAY_LENGTH = 6;
const rayGeometry = new THREE.BufferGeometry().setFromPoints([
  new THREE.Vector3(),
  new THREE.Vector3(0, 0, -1),
]);
const controllers = [0, 1].map((index) => {
  const controller = renderer.xr.getController(index);
  const ray = new THREE.Line(rayGeometry, new THREE.LineBasicMaterial({ color: 0xff80ff }));
  ray.scale.z = RAY_LENGTH;
  controller.add(ray);
  controller.addEventListener('select', () => {
    const hit = pointedAt(controller);
    if (hit) setLit(hit.object, !hit.object.userData.lit);
  });
  scene.add(controller);
  return { controller, ray };
});

// The app's state, for the console and for tests.
window.app = {
  frames: 0,
  get lit() {
    return Object.fromEntries(lamps.map((lamp) => [lamp.name, lamp.userData.lit]));
  },
  get positions() {
    return Object.fromEntries(lamps.map((lamp) => [lamp.name, lamp.position.toArray()]));
  },
};

addEventListener('resize', () => {
  if (renderer.xr.isPresenting) return;
  camera.aspect = innerWidth / innerHeight;
  camera.updateProjectionMatrix();
  renderer.setSize(innerWidth, innerHeight);
});

renderer.setAnimationLoop(() => {
  for (const { controller, ray } of controllers) {
    ray.scale.z = pointedAt(controller)?.distance ?? RAY_LENGTH;
  }
  renderer.render(scene, camera);
  if (renderer.xr.isPresenting) window.app.frames++;
});
