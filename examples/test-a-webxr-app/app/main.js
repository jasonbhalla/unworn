// A small WebXR app with no library: three cubes around the place the session starts. Point a
// controller at a cube and pull the trigger, and it lights up; pull again, and it goes back.
//
// Nothing here knows about Unworn. It is the app under test.

const HALF = 0.2; // half the side of a cube, metres
const cubes = [
  { name: 'red', at: [0, 1.4, -1.5], color: [0.9, 0.12, 0.1], lit: false },
  { name: 'green', at: [-1.5, 1.4, 0], color: [0.1, 0.75, 0.2], lit: false },
  { name: 'blue', at: [1.5, 1.4, 0], color: [0.12, 0.3, 0.95], lit: false },
];

// What the app knows, where a test (or a curious person at the console) can read it.
window.app = { cubes, presenting: false, frames: 0 };

const canvas = document.getElementById('canvas');
const button = document.getElementById('enter');
const message = document.getElementById('message');
const gl = canvas.getContext('webgl2', { xrCompatible: true });

function compile(type, source) {
  const shader = gl.createShader(type);
  gl.shaderSource(shader, source);
  gl.compileShader(shader);
  if (!gl.getShaderParameter(shader, gl.COMPILE_STATUS))
    throw new Error(gl.getShaderInfoLog(shader));
  return shader;
}

const program = gl.createProgram();
gl.attachShader(
  program,
  compile(
    gl.VERTEX_SHADER,
    `#version 300 es
     in vec3 position;
     uniform mat4 projection, view;
     uniform vec3 at;
     uniform float half_side;
     out float shade;
     void main() {
       // Six vertices a face; each pair of opposite faces gets its own brightness.
       shade = 0.7 + 0.15 * float(gl_VertexID / 12);
       gl_Position = projection * view * vec4(position * half_side + at, 1.0);
     }`,
  ),
);
gl.attachShader(
  program,
  compile(
    gl.FRAGMENT_SHADER,
    `#version 300 es
     precision mediump float;
     uniform vec3 color;
     in float shade;
     out vec4 result;
     void main() { result = vec4(color * shade, 1.0); }`,
  ),
);
gl.linkProgram(program);
if (!gl.getProgramParameter(program, gl.LINK_STATUS))
  throw new Error(gl.getProgramInfoLog(program));
const uniform = (name) => gl.getUniformLocation(program, name);

// A cube of side 2 about the origin: two triangles a face.
const corners = [];
for (const [a, b, c] of [
  [0, 1, 2],
  [1, 2, 0],
  [2, 0, 1],
]) {
  for (const side of [-1, 1]) {
    for (const [u, v] of [
      [-1, -1],
      [1, -1],
      [1, 1],
      [-1, -1],
      [1, 1],
      [-1, 1],
    ]) {
      const corner = [0, 0, 0];
      corner[a] = side;
      corner[b] = u;
      corner[c] = v;
      corners.push(...corner);
    }
  }
}
const vertices = gl.createVertexArray();
gl.bindVertexArray(vertices);
gl.bindBuffer(gl.ARRAY_BUFFER, gl.createBuffer());
gl.bufferData(gl.ARRAY_BUFFER, new Float32Array(corners), gl.STATIC_DRAW);
const position = gl.getAttribLocation(program, 'position');
gl.enableVertexAttribArray(position);
gl.vertexAttribPointer(position, 3, gl.FLOAT, false, 0, 0);

/** How far along a ray it enters a cube, or null if it misses. */
function hit(origin, direction, cube) {
  let near = 0;
  let far = Infinity;
  for (let axis = 0; axis < 3; axis++) {
    const low = (cube.at[axis] - HALF - origin[axis]) / direction[axis];
    const high = (cube.at[axis] + HALF - origin[axis]) / direction[axis];
    near = Math.max(near, Math.min(low, high));
    far = Math.min(far, Math.max(low, high));
  }
  return near <= far ? near : null;
}

async function start() {
  const session = await navigator.xr.requestSession('immersive-vr', {
    optionalFeatures: ['local-floor'],
  });
  await gl.makeXRCompatible();
  session.updateRenderState({ baseLayer: new XRWebGLLayer(session, gl) });
  const space = await session.requestReferenceSpace('local-floor');
  window.app.presenting = true;
  button.hidden = true;

  // The trigger: light the nearest cube the controller points at.
  session.addEventListener('select', (event) => {
    const pose = event.frame.getPose(event.inputSource.targetRaySpace, space);
    if (!pose) return;
    const m = pose.transform.matrix;
    const origin = [m[12], m[13], m[14]];
    const direction = [-m[8], -m[9], -m[10]];
    let nearest = null;
    let distance = Infinity;
    for (const cube of cubes) {
      const d = hit(origin, direction, cube);
      if (d !== null && d < distance) {
        nearest = cube;
        distance = d;
      }
    }
    if (nearest) nearest.lit = !nearest.lit;
  });

  session.addEventListener('end', () => {
    window.app.presenting = false;
    button.hidden = false;
  });

  session.requestAnimationFrame(function draw(_time, frame) {
    session.requestAnimationFrame(draw);
    const pose = frame.getViewerPose(space);
    if (!pose) return;
    window.app.frames++;
    const layer = session.renderState.baseLayer;
    gl.bindFramebuffer(gl.FRAMEBUFFER, layer.framebuffer);
    gl.clearColor(0.02, 0.03, 0.06, 1);
    gl.clear(gl.COLOR_BUFFER_BIT | gl.DEPTH_BUFFER_BIT);
    gl.enable(gl.DEPTH_TEST);
    gl.useProgram(program);
    gl.bindVertexArray(vertices);
    for (const view of pose.views) {
      const port = layer.getViewport(view);
      gl.viewport(port.x, port.y, port.width, port.height);
      gl.uniformMatrix4fv(uniform('projection'), false, view.projectionMatrix);
      gl.uniformMatrix4fv(uniform('view'), false, view.transform.inverse.matrix);
      gl.uniform1f(uniform('half_side'), HALF);
      for (const cube of cubes) {
        gl.uniform3fv(uniform('at'), cube.at);
        gl.uniform3fv(uniform('color'), cube.lit ? [1, 1, 1] : cube.color);
        gl.drawArrays(gl.TRIANGLES, 0, 36);
      }
    }
  });
}

if (navigator.xr && (await navigator.xr.isSessionSupported('immersive-vr'))) {
  button.hidden = false;
  button.addEventListener('click', () => start());
} else {
  message.textContent = 'This browser has no WebXR device for virtual reality.';
}
