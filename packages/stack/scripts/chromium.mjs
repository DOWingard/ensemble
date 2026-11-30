// Chromium options shared by the render scripts. WebGL scenes (@remotion/three) need a real GL
// backend; headless Chrome's default falls back to slow software rendering or no WebGL at all.
// On Linux with Mesa drivers 'vulkan' is the backend that reaches the GPU ('angle' and 'egl' fail
// to create a context there); on macOS and Windows 'angle' maps to Metal or Direct3D.
// REMOTION_GL overrides it, e.g. 'swiftshader' on a machine without a GPU.
const GL_BACKENDS = ['angle', 'egl', 'swiftshader', 'swangle', 'vulkan', 'angle-egl'];

export const resolveGl = (log) => {
  const gl = process.env.REMOTION_GL ?? (process.platform === 'linux' ? 'vulkan' : 'angle');
  if (!GL_BACKENDS.includes(gl)) {
    log?.('error', 'invalid REMOTION_GL', {gl, allowed: GL_BACKENDS});
    throw new Error(`invalid REMOTION_GL: ${gl}`);
  }
  return gl;
};
