/**
 * The ring of the copy screen, drawn by raymarching a signed distance field
 * in one fragment shader (WebGL 1, no libraries): a brushed aluminium ring
 * whose height around the circle is the last minute of speed, from the slot
 * at twelve (a minute ago) clockwise back to the slot (now). A line of light
 * on its inner wall is how much is copied; the slot glows with the current
 * speed.
 *
 * Inputs:
 *   uData  256×1 texture, the speed over the minute from 0 (empty) to 1 (the scale's top)
 *   uProg  how far the copy has got, 0 to 1
 *   uNow   the current speed on the same scale as uData
 *   uCam   yaw and pitch added to the resting camera (sway and dragging)
 *   uRes   the drawing buffer's size in pixels
 *   uTime  seconds, for the grain
 *   uHover where the pointer is around the ring, 0 to 1; below 0 when it is not on it
 */

export const VERTEX_SHADER = 'attribute vec2 p;void main(){gl_Position=vec4(p,0.0,1.0);}'

export const RING_SHADER = /* glsl */ `
precision highp float;
uniform vec2 uRes;
uniform sampler2D uData;
uniform vec2 uCam;
uniform float uProg;
uniform float uNow;
uniform float uHover;
uniform float uTime;

// The page's background (#0C0C0B) in linear light before encode(): the canvas
// has no edge against the page.
const vec3 BG = vec3(0.0012, 0.0012, 0.00099);
const vec3 ORANGE = vec3(1.0, 0.36, 0.11);

float spd(float u){ return texture2D(uData, vec2(clamp(u, 0.0, 1.0) * (255.0 / 256.0) + 0.5 / 256.0, 0.5)).r; }
float rect(vec2 p, vec2 a, vec2 b, float s){ vec2 q = smoothstep(a - s, a + s, p) * (1.0 - smoothstep(b - s, b + s, p)); return q.x * q.y; }

// A dark photo studio: a big softbox overhead, tall strip lights at the sides.
vec3 env(vec3 d){
  float az = atan(d.x, -d.z);
  float el = d.y;
  vec3 c = vec3(0.004, 0.004, 0.0037) + vec3(0.012, 0.0115, 0.011) * smoothstep(-0.1, 0.8, el);
  c += vec3(1.0, 0.98, 0.95) * 0.26 * smoothstep(2.0, 2.9, abs(az)) * smoothstep(-0.8, -0.05, el) * (1.0 - smoothstep(0.0, 0.3, el)) * (0.35 + 0.65 * smoothstep(-0.8, -0.1, el));
  c += vec3(1.0, 0.97, 0.92) * 1.6 * (0.3 + 0.7 * smoothstep(0.45, 0.85, el)) * (0.6 + 0.4 * cos(az * 2.2)) * rect(vec2(az, el), vec2(-0.7, 0.45), vec2(0.5, 0.92), 0.08);
  c += vec3(0.95, 0.97, 1.0) * 2.6 * rect(vec2(az, el), vec2(1.30, -0.15), vec2(1.42, 0.8), 0.03);
  c += vec3(1.0) * 1.4 * rect(vec2(az, el), vec2(-1.62, -0.1), vec2(-1.52, 0.7), 0.03);
  c += vec3(1.0, 0.98, 0.95) * 1.2 * rect(vec2(az, el), vec2(2.55, 0.0), vec2(2.75, 0.55), 0.04);
  c += vec3(1.0) * 0.9 * rect(vec2(az, el), vec2(-2.85, 0.05), vec2(-2.7, 0.5), 0.04);
  return c;
}

// Soft highlight roll-off, then gamma.
vec3 encode(vec3 c){ c = c / (1.0 + 0.45 * c); return pow(c, vec3(1.0 / 2.2)); }

void camera(vec3 target, float dist, float yaw, float pitch, float fl, out vec3 ro, out vec3 rd){
  ro = target + dist * vec3(cos(pitch) * sin(yaw), sin(pitch), cos(pitch) * cos(yaw));
  vec3 f = normalize(target - ro), r = normalize(cross(f, vec3(0.0, 1.0, 0.0))), u = cross(r, f);
  vec2 uv = (gl_FragCoord.xy - 0.5 * uRes) / uRes.y;
  rd = normalize(f * fl + r * uv.x + u * uv.y);
}

vec2 iBox(vec3 ro, vec3 rd, vec3 c, vec3 h){
  vec3 m = 1.0 / rd, n = m * (ro - c), k = abs(m) * h;
  vec3 t1 = -n - k, t2 = -n + k;
  return vec2(max(max(t1.x, t1.y), t1.z), min(min(t2.x, t2.y), t2.z));
}

// Radius, half width and bevel of the ring.
const float RM = 1.0, RW = 0.2, RB = 0.012;
float Hr(float u){ return 0.07 + 0.2 * spd(u); }
// Around the ring from the slot at twelve, clockwise seen from above: 0 to 1.
float uOf(vec3 p){ return fract(atan(p.x, -p.z) / 6.2831853 + 1.0); }

float map(vec3 p){
  float r = length(p.xz);
  float h = Hr(uOf(p));
  vec2 q = vec2(abs(r - RM) - RW + RB, abs(p.y - h * 0.5) - h * 0.5 + RB);
  // The height changes along the ring, so the field is not exact: step short.
  float d = (length(max(q, 0.0)) + min(max(q.x, q.y), 0.0) - RB) * 0.6;
  float slot = max(abs(p.x) - 0.016, p.z);
  return max(d, -slot);
}

vec3 nrm(vec3 p){
  vec2 e = vec2(0.0015, 0.0);
  return normalize(vec3(map(p + e.xyy) - map(p - e.xyy), map(p + e.yxy) - map(p - e.yxy), map(p + e.yyx) - map(p - e.yyx)));
}

float march(vec3 ro, vec3 rd){
  vec2 b = iBox(ro, rd, vec3(0.0, 0.16, 0.0), vec3(RM + RW + 0.02, 0.18, RM + RW + 0.02));
  if (b.x > b.y || b.y < 0.0) return -1.0;
  float t = max(b.x, 0.0);
  for (int i = 0; i < 180; i++){
    float d = map(ro + rd * t);
    if (d < 0.0006) return t;
    t += d;
    if (t > b.y) break;
  }
  return -1.0;
}

// How shut in a point is (inner corners, the foot of a wall): darker there.
float occlusion(vec3 p, vec3 n){
  float o = 0.0, w = 1.0;
  for (int i = 1; i <= 5; i++) {
    float h = 0.006 + 0.016 * float(i * i) * 0.5;
    o += (h - map(p + n * h) / 0.6) * w;
    w *= 0.62;
  }
  return clamp(1.0 - 3.2 * o, 0.0, 1.0);
}

// The softbox overhead, seen from the floor: a soft shadow round the ring.
float softShadow(vec3 ro, vec3 rd){
  float res = 1.0, t = 0.02;
  for (int i = 0; i < 28; i++) {
    float h = map(ro + rd * t) / 0.6;
    res = min(res, 10.0 * h / t);
    t += clamp(h, 0.015, 0.12);
    if (res < 0.002 || t > 1.6) break;
  }
  return clamp(res, 0.0, 1.0);
}

float hash12(vec2 p){ vec3 q = fract(vec3(p.xyx) * 0.1031); q += dot(q, q.yzx + 33.33); return fract((q.x + q.y) * q.z); }

// The head of the line of light: where the copy has got to.
vec3 headPos(){ float a = uProg * 6.2831853; float r = RM - RW - 0.004; return vec3(sin(a) * r, 0.034, -cos(a) * r); }

vec3 shade(vec3 p, vec3 n, vec3 rd){
  float r = length(p.xz);
  vec3 tg = normalize(vec3(-p.z, 0.0, p.x) + 0.0001);
  vec3 rad = normalize(vec3(p.x, 0.0, p.z) + 0.0001);
  bool top = n.y > 0.75;
  // Turned on a lathe: fine circular grooves on the top face.
  if (top) n = normalize(n + rad * 0.01 * sin(r * 700.0));
  vec3 rf = reflect(rd, n);
  vec3 bt = normalize(cross(n, tg) + 0.0001);
  // Brushed satin: the reflection smeared along the grooves, a little across.
  vec3 e = vec3(0.0);
  float wsum = 0.0;
  for (int k = -3; k <= 3; k++) {
    float w = exp(-float(k * k) / 5.0);
    e += env(normalize(rf + tg * 0.055 * float(k))) * w;
    wsum += w;
  }
  e += env(normalize(rf + bt * 0.03)) * 0.6 + env(normalize(rf - bt * 0.03)) * 0.6;
  e /= wsum + 1.2;
  float fr = pow(1.0 - max(dot(n, -rd), 0.0), 5.0);
  // Aluminium: bright and a touch cool, nearly white at grazing angles.
  vec3 F0 = vec3(0.913, 0.921, 0.925);
  float ao = occlusion(p, n);
  vec3 col = e * (F0 + (1.0 - F0) * fr) * (0.35 + 0.65 * ao) + vec3(0.003) * ao;
  float u = uOf(p);
  // Engraved bezel: a tick every 5 s, a finer one every second.
  if (top) {
    float outer = RM + RW - r;
    float a5 = abs(fract(u * 12.0 + 0.5) - 0.5) / 12.0 * 6.2831853 * r;
    float a1 = abs(fract(u * 60.0 + 0.5) - 0.5) / 60.0 * 6.2831853 * r;
    float band5 = smoothstep(0.016, 0.02, outer) * (1.0 - smoothstep(0.062, 0.066, outer));
    float band1 = smoothstep(0.016, 0.02, outer) * (1.0 - smoothstep(0.036, 0.04, outer));
    float g5 = (1.0 - smoothstep(0.0035, 0.0065, a5)) * band5;
    float g1 = (1.0 - smoothstep(0.0018, 0.0038, a1)) * band1;
    col *= 1.0 - 0.78 * max(g5, g1 * 0.55);
  }
  // The moment under the pointer: a hairline of light across the ring.
  if (uHover >= 0.0) {
    float du = abs(fract(u - uHover + 0.5) - 0.5) * 6.2831853 * r;
    float mark = 1.0 - smoothstep(0.004, 0.009, du);
    float halo = exp(-du * du / 0.004);
    col = mix(col, vec3(1.0, 0.97, 0.92) * (top ? 2.2 : 1.4), mark * 0.9);
    col += ORANGE * 0.12 * halo;
  }
  // The slot at twelve glows with the speed: that is now.
  if (p.z < 0.0 && abs(abs(p.x) - 0.016) < 0.003) col = ORANGE * (1.4 + 3.2 * uNow);
  // A line of light inside: how much is copied, brightest at its head.
  if (r < RM - RW + 0.012 && n.y < 0.5 && dot(n, rad) < 0.0) {
    // Soft at both ends, so the light fades in at twelve and out at its head.
    float lit = smoothstep(uProg + 0.004, uProg - 0.004, u) * smoothstep(0.0, 0.006, u);
    float tail = 0.3 + 0.7 * smoothstep(0.0, uProg, u);
    float band = smoothstep(0.022, 0.028, p.y) * (1.0 - smoothstep(0.04, 0.046, p.y));
    col += ORANGE * lit * tail * (3.4 * band + 0.6 * exp(-max(p.y - 0.04, 0.0) / 0.045));
    float hd = length(p - headPos());
    col += vec3(1.0, 0.75, 0.55) * 3.0 * step(0.0005, uProg) * exp(-hd * hd / 0.0004);
  }
  return col;
}

void main(){
  vec3 ro, rd;
  camera(vec3(0.0, 0.05, 0.0), 6.0, uCam.x, 0.62 + uCam.y, 2.3, ro, rd);
  vec3 col = BG;
  float t = march(ro, rd);
  float tf = rd.y < 0.0 ? -ro.y / rd.y : -1.0;
  if (t > 0.0 && (tf < 0.0 || t < tf)) {
    vec3 p = ro + rd * t;
    col = shade(p, nrm(p), rd);
  } else if (tf > 0.0) {
    // The floor: contact shadow, a faint reflection, and the ring's own light.
    vec3 p = ro + rd * tf;
    float r = length(p.xz);
    float ao = clamp(map(p + vec3(0.0, 0.04, 0.0)) / 0.16, 0.0, 1.0);
    // A faint pool of light under the softbox, and the ring's shadow in it.
    float sh = softShadow(p + vec3(0.0, 0.001, 0.0), normalize(vec3(-0.12, 1.0, 0.22)));
    float pool = exp(-dot(p.xz, p.xz) * 0.6);
    col = BG * (0.3 + 0.7 * ao) + vec3(0.0062, 0.006, 0.0056) * pool * (0.15 + 0.85 * sh) * ao;
    vec3 rr = reflect(rd, vec3(0.0, 1.0, 0.0));
    float t2 = march(p + rr * 0.002, rr);
    if (t2 > 0.0) { vec3 q = p + rr * t2; col += shade(q, nrm(q), rr) * 0.06 * exp(-t2 * 3.0); }
    float inner = RM - RW - r;
    // The light thrown on the floor inside fades over a wide angle at its ends:
    // a sharp cut there drew a dark wedge with straight edges.
    if (inner > 0.0) {
      float u = uOf(p);
      float spill = smoothstep(uProg + 0.05, uProg - 0.03, u) * smoothstep(0.0, 0.05, u);
      col += ORANGE * 0.2 * spill * (0.3 + 0.7 * smoothstep(0.0, uProg, u)) * exp(-inner * 14.0);
    }
    float dn = length(p.xz - vec2(0.0, -RM));
    col += ORANGE * 0.16 * (0.4 + uNow) * exp(-dn * dn * 12.0);
    // The floor melts into the page before the canvas ends: no edge to see.
    vec2 fc = min(gl_FragCoord.xy, uRes - gl_FragCoord.xy) / uRes.y;
    col = mix(BG, col, smoothstep(0.0, 0.2, min(fc.x, fc.y)));
  }
  // Soft bloom round the two lights.
  vec3 L1 = vec3(0.0, 0.1, -RM), L2 = headPos();
  float tl = max(dot(L1 - ro, rd), 0.0);
  float d1 = length(ro + rd * tl - L1);
  if (t < 0.0 || tl < t + 0.05) col += ORANGE * 0.05 * (0.4 + uNow) / (1.0 + d1 * d1 * 500.0);
  tl = max(dot(L2 - ro, rd), 0.0);
  float d2 = length(ro + rd * tl - L2);
  if (uProg > 0.0005 && (t < 0.0 || tl < t + 0.02)) col += ORANGE * 0.03 / (1.0 + d2 * d2 * 2500.0);
  // Film grain, a third of a step: no banding in the dark gradients.
  vec3 c = encode(col) + (hash12(gl_FragCoord.xy + fract(uTime * 7.3) * 193.0) - 0.5) / 255.0;
  gl_FragColor = vec4(c, 1.0);
}
`
