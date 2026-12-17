import * as THREE from 'three';
import { getFrameFitScale } from './output';

/**
 * Camera for a final image: same view as the viewport, output aspect, and exactly the area inside
 * the viewport's render frame. The frame is the output aspect fitted inside the viewport; when the
 * viewport is narrower than the output it is width-limited, so the render must show less vertically.
 */
export function createRenderCamera(
  camera: THREE.PerspectiveCamera | THREE.OrthographicCamera,
  aspect: number,
): THREE.PerspectiveCamera | THREE.OrthographicCamera {
  const cam = camera.clone() as THREE.PerspectiveCamera | THREE.OrthographicCamera;
  const viewAspect = cam instanceof THREE.PerspectiveCamera
    ? cam.aspect
    : (cam.right - cam.left) / Math.max(1e-6, cam.top - cam.bottom);
  const fit = getFrameFitScale(viewAspect, aspect);
  if (cam instanceof THREE.PerspectiveCamera) {
    cam.aspect = aspect;
    cam.zoom /= fit;
  } else {
    const halfH = ((cam.top - cam.bottom) / 2) * fit;
    const cy = (cam.top + cam.bottom) / 2;
    const cx = (cam.left + cam.right) / 2;
    cam.top = cy + halfH;
    cam.bottom = cy - halfH;
    cam.left = cx - halfH * aspect;
    cam.right = cx + halfH * aspect;
  }
  cam.updateProjectionMatrix();
  return cam;
}
