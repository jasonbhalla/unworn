/**
 * Synthetic images with known geometry, for testing feature detection,
 * tracking and stereo matching. Not part of the tracker itself.
 */

export { ProceduralTexture, type TextureOptions } from './texture.js';
export { PinholeCamera, EquidistantCamera } from './camera.js';
export {
  renderPlane,
  mapPixel,
  planePointForPixel,
  projectWorldPoint,
  type TexturedPlane,
  type RenderOptions,
} from './scene.js';
export {
  blankImage,
  cloneImage,
  cropImage,
  fillDisc,
  fillPolygon,
  fillRect,
  noiseImage,
  squareCorners,
  withNoise,
} from './shapes.js';
export { insideImage, mappingJacobian, median, percentile } from './measure.js';
