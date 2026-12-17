/** Shared GLSL for graph nodes. All patterns are periodic over 0–1 so baked maps tile without seams. */
export const GLSL_LIB = /* glsl */ `
uint hashu(uvec3 v) {
  v = v * 1664525u + 1013904223u;
  v.x += v.y * v.z; v.y += v.z * v.x; v.z += v.x * v.y;
  v ^= v >> 16u;
  v.x += v.y * v.z;
  return v.x;
}
float hash1(vec2 cell, float seed) { return float(hashu(uvec3(ivec3(vec3(cell, seed))))) / 4294967295.0; }
vec2 hash2(vec2 cell, float seed) { return vec2(hash1(cell, seed), hash1(cell, seed + 17.0)); }

vec2 uvXform(vec2 uv, vec2 tile, vec2 off, float deg) {
  float a = radians(deg); float s = sin(a), c = cos(a);
  return mat2(c, -s, s, c) * (uv * tile) + off;
}
float gnoise(vec2 p, vec2 period, float seed) {
  vec2 i = floor(p), f = fract(p);
  vec2 u = f * f * f * (f * (f * 6.0 - 15.0) + 10.0);
  float v[4];
  for (int k = 0; k < 4; k++) {
    vec2 o = vec2(float(k & 1), float(k >> 1));
    float a = hash1(mod(i + o, period), seed) * 6.2831853;
    v[k] = dot(vec2(cos(a), sin(a)), f - o);
  }
  return mix(mix(v[0], v[1], u.x), mix(v[2], v[3], u.x), u.y);
}
float fbm(vec2 uv, float scale, float detail, float rough, float distortion, float seed) {
  scale = floor(scale + 0.5);
  if (distortion > 0.0) {
    uv += distortion * 0.15 * vec2(gnoise(uv * scale, vec2(scale), seed + 31.0), gnoise(uv * scale, vec2(scale), seed + 57.0));
  }
  float sum = 0.0, amp = 1.0, total = 0.0, s = scale;
  for (int i = 0; i < 8; i++) {
    if (float(i) >= detail) break;
    sum += amp * gnoise(uv * s, vec2(s), seed + float(i) * 7.0);
    total += amp; amp *= mix(0.2, 0.9, rough); s *= 2.0;
  }
  return clamp(0.5 + 0.9 * sum / max(total, 1e-4), 0.0, 1.0);
}
vec3 voronoi(vec2 uv, float scale, float rnd, float seed) {
  scale = floor(scale + 0.5);
  vec2 p = uv * scale, i = floor(p), f = fract(p);
  float d1 = 8.0, d2 = 8.0, id = 0.0;
  for (int y = -1; y <= 1; y++) for (int x = -1; x <= 1; x++) {
    vec2 o = vec2(float(x), float(y));
    vec2 cell = mod(i + o, scale);
    float d = length(o + mix(vec2(0.5), hash2(cell, seed), rnd) - f);
    if (d < d1) { d2 = d1; d1 = d; id = hash1(cell, seed + 91.0); } else if (d < d2) d2 = d;
  }
  return vec3(clamp(d1, 0.0, 1.0), clamp(d2 - d1, 0.0, 1.0), id);
}
float checker(vec2 uv, float scale) { vec2 c = floor(uv * scale); return mod(c.x + c.y, 2.0); }
vec2 brick(vec2 uv, vec2 n, float mortar, float bevel, float offset) {
  vec2 p = uv * n;
  float row = floor(p.y);
  p.x += offset * mod(row, 2.0);
  vec2 cell = vec2(mod(floor(p.x), n.x), mod(row, n.y));
  vec2 f = fract(p);
  vec2 d = min(f, 1.0 - f) * vec2(n.y / n.x, 1.0);
  return vec2(smoothstep(mortar, mortar + bevel, min(d.x, d.y)), hash1(cell, 3.0));
}
float stripes(vec2 uv, float scale, float nscale, float distortion, float seed) {
  float n = fbm(uv, nscale, 5.0, 0.5, 0.0, seed) - 0.5;
  return 0.5 + 0.5 * sin(6.2831853 * (uv.x * floor(scale + 0.5) + n * distortion * 4.0));
}
float brushed(vec2 uv, float scale, float stretch, float seed) {
  float sx = max(1.0, floor(scale / stretch + 0.5)), sy = floor(scale + 0.5);
  float a = gnoise(uv * vec2(sx, sy * 2.0), vec2(sx, sy * 2.0), seed);
  float b = gnoise(uv * vec2(sx * 2.0, sy * 4.0), vec2(sx * 2.0, sy * 4.0), seed + 5.0);
  return clamp(0.5 + a * 0.7 + b * 0.4, 0.0, 1.0);
}
float remap(float v, float a, float b, float c, float d) {
  float r = b - a;
  return mix(c, d, clamp((v - a) / (abs(r) < 1e-5 ? 1e-5 : r), 0.0, 1.0));
}
vec3 ramp3(float t, vec3 a, vec3 b, vec3 c, float mid) {
  t = clamp(t, 0.0, 1.0);
  return t < mid ? mix(a, b, t / mid) : mix(b, c, (t - mid) / (1.0 - mid));
}
vec3 hsvAdjust(vec3 c, float h, float s, float v) {
  vec4 K = vec4(0.0, -1.0 / 3.0, 2.0 / 3.0, -1.0);
  vec4 p = mix(vec4(c.bg, K.wz), vec4(c.gb, K.xy), step(c.b, c.g));
  vec4 q = mix(vec4(p.xyw, c.r), vec4(c.r, p.yzx), step(p.x, c.r));
  float d = q.x - min(q.w, q.y);
  vec3 hsv = vec3(abs(q.z + (q.w - q.y) / (6.0 * d + 1e-10)), d / (q.x + 1e-10), q.x);
  hsv = vec3(fract(hsv.x + h), clamp(hsv.y * s, 0.0, 1.0), hsv.z * v);
  vec3 k = abs(fract(hsv.xxx + vec3(1.0, 2.0 / 3.0, 1.0 / 3.0)) * 6.0 - 3.0);
  return hsv.z * mix(vec3(1.0), clamp(k - 1.0, 0.0, 1.0), hsv.y);
}
vec3 decodeNormal(vec3 c, float strength, float flip) {
  vec3 n = c * 2.0 - 1.0;
  return normalize(vec3(n.xy * vec2(strength, strength * flip), max(n.z, 1e-3)));
}
vec3 blendNormals(vec3 a, vec3 b) { return normalize(vec3(a.xy + b.xy, a.z * b.z)); }
`;
