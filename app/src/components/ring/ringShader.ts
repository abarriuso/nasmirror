/**
 * The ring of the copy screen, drawn by raymarching a signed distance field
 * in one fragment shader (WebGL 1, no libraries): a brushed aluminium plinth
 * carrying a crown of thin machined bars, one bar per slice of time. Each
 * bar's height is the speed over its slice, from the slot at twelve (the
 * start of the window) clockwise back to the slot (now). A line of light on
 * the plinth's inner wall is how much is copied; the slot glows with the
 * current speed; a hairline round the bars marks the average.
 *
 * Inputs:
 *   uData  BARS×1 texture, each bar's speed from 0 (empty) to 1 (the scale's top)
 *   uProg  how far the copy has got, 0 to 1
 *   uNow   the current speed on the same scale as uData
 *   uAvg   the window's average speed on the same scale
 *   uTicks the engraved ticks round the rim: major and minor counts
 *   uCam   yaw and pitch added to the resting camera (sway and dragging)
 *   uRes   the drawing buffer's size in pixels
 *   uTime  seconds, for the grain
 *   uHover where the pointer is around the ring, 0 to 1; below 0 when it is not on it
 *   uRays  the most rays a pixel may cast where the bars crowd (the quality setting)
 */

/** Bars round the ring: keep in step with the renderer. */
export const BARS = 144
/**
 * The bar count the ring's proportions were drawn for: the bars, their
 * bevel, the slot at twelve and the warm glow of the newest seconds all
 * scale from it, so more bars stand thinner with the same gaps between.
 */
const DESIGN_BARS = 144

export const VERTEX_SHADER = 'attribute vec2 p;void main(){gl_Position=vec4(p,0.0,1.0);}'

/**
 * Most rays per pixel the shader can cast where the bars crowd (the far side, the grazing rim):
 * one ray each would land on a bar or the gap beside it by chance, and the
 * crown would shimmer in moiré. Kept low: only those pixels pay for it.
 */
export const MAX_RAYS = 4

/**
 * The ring's fragment shader. With screen-space derivatives (WebGL 1's
 * OES_standard_derivatives, the caller enables it) each pixel measures how
 * many bars it spans and casts more rays across them, spread along the
 * direction they crowd in: anisotropic supersampling. Without, one ray.
 */
export function ringShader(derivatives: boolean): string {
  return (derivatives ? '#extension GL_OES_standard_derivatives : enable\n#define AA 1\n' : '') + RING_BODY
}

const RING_BODY = /* glsl */ `
precision highp float;
uniform vec2 uRes;
uniform sampler2D uData;
uniform vec2 uCam;
uniform float uProg;
uniform float uNow;
uniform float uAvg;
uniform vec2 uTicks;
uniform float uHover;
uniform float uTime;
uniform float uRays;

// The page's background (#0C0C0B) in linear light before encode(): the canvas
// has no edge against the page.
const vec3 BG = vec3(0.0012, 0.0012, 0.00099);
const vec3 ORANGE = vec3(1.0, 0.36, 0.11);
const float TAU = 6.2831853;
const float NB = ${BARS}.0;
// How much finer than the design each bar is: 1 at ${DESIGN_BARS} bars.
const float DENS = ${DESIGN_BARS}.0 / NB;

// The plinth: radius, half width, height and bevel.
const float RM = 1.0, RW = 0.2, PH = 0.042, RB = 0.008;
// The bars: from just inside the inner edge to the engraved rim, a constant width.
const float BR0 = 0.818, BR1 = 1.118, BHW = 0.0092 * DENS, BB = 0.0042 * DENS;
// The slot at twelve, where bar 0 would stand: as wide as a bar's gap.
const float SLOT = 0.016 * DENS;
// A bar's least height (an empty slice still shows) and its full rise.
const float BMIN = 0.012, BRISE = 0.3;

float spdBar(float c){ return texture2D(uData, vec2((c + 0.5) / NB, 0.5)).r; }
float barH(float c){ return BMIN + BRISE * spdBar(c); }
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

void camera(vec2 px, vec3 target, float dist, float yaw, float pitch, float fl, out vec3 ro, out vec3 rd){
  ro = target + dist * vec3(cos(pitch) * sin(yaw), sin(pitch), cos(pitch) * cos(yaw));
  vec3 f = normalize(target - ro), r = normalize(cross(f, vec3(0.0, 1.0, 0.0))), u = cross(r, f);
  vec2 uv = (px - 0.5 * uRes) / uRes.y;
  rd = normalize(f * fl + r * uv.x + u * uv.y);
}

vec2 iBox(vec3 ro, vec3 rd, vec3 c, vec3 h){
  vec3 m = 1.0 / rd, n = m * (ro - c), k = abs(m) * h;
  vec3 t1 = -n - k, t2 = -n + k;
  return vec2(max(max(t1.x, t1.y), t1.z), min(min(t2.x, t2.y), t2.z));
}

// Around the ring from the slot at twelve, clockwise seen from above: 0 to 1.
float uOf(vec3 p){ return fract(atan(p.x, -p.z) / TAU + 1.0); }
// The bar nearest a point: bar c stands at u = c / NB, bar 0 is the slot.
float cellOf(float u){ return mod(floor(u * NB + 0.5), NB); }

float sdBox(vec3 p, vec3 b, float rr){ vec3 q = abs(p) - b + rr; return length(max(q, 0.0)) + min(max(q.x, max(q.y, q.z)), 0.0) - rr; }

float plinth(vec3 p){
  vec2 q = vec2(abs(length(p.xz) - RM) - RW + RB, abs(p.y - PH * 0.5) - PH * 0.5 + RB);
  return length(max(q, 0.0)) + min(max(q.x, q.y), 0.0) - RB;
}

float bar(vec3 p, float c){
  if (c < 0.5) return 1e3;
  float a = c / NB * TAU;
  vec2 dir = vec2(sin(a), -cos(a));
  vec2 side = vec2(cos(a), sin(a));
  float h = barH(c);
  // From a little inside the plinth up: no seam where they meet.
  vec3 q = vec3(dot(p.xz, dir) - 0.5 * (BR0 + BR1), p.y - PH - (h - 0.01) * 0.5, dot(p.xz, side));
  return sdBox(q, vec3(0.5 * (BR1 - BR0), 0.5 * (h + 0.01), BHW), BB);
}

float bars(vec3 p){
  float c = cellOf(uOf(p));
  return min(bar(p, c), min(bar(p, mod(c + 1.0, NB)), bar(p, mod(c + NB - 1.0, NB))));
}

float map(vec3 p){
  float d = min(plinth(p), bars(p));
  float slot = max(abs(p.x) - SLOT, p.z);
  return max(d, -slot);
}

vec3 nrm(vec3 p){
  vec2 e = vec2(0.0008, 0.0);
  return normalize(vec3(map(p + e.xyy) - map(p - e.xyy), map(p + e.yxy) - map(p - e.yxy), map(p + e.yyx) - map(p - e.yyx)));
}

float march(vec3 ro, vec3 rd){
  vec2 b = iBox(ro, rd, vec3(0.0, 0.18, 0.0), vec3(RM + RW + 0.02, 0.2, RM + RW + 0.02));
  if (b.x > b.y || b.y < 0.0) return -1.0;
  float t = max(b.x, 0.0);
  for (int i = 0; i < 160; i++){
    float d = map(ro + rd * t);
    if (d < 0.0004 * (1.0 + t * 0.15)) return t;
    t += d * 0.9;
    if (t > b.y) break;
  }
  return -1.0;
}

// How shut in a point is (between bars, the foot of a wall): darker there.
float occlusion(vec3 p, vec3 n){
  float o = 0.0, w = 1.0;
  for (int i = 1; i <= 5; i++) {
    float h = 0.004 + 0.012 * float(i * i) * 0.5;
    o += (h - map(p + n * h)) * w;
    w *= 0.6;
  }
  return clamp(1.0 - 4.0 * o, 0.0, 1.0);
}

// The softbox overhead, seen from the floor: a soft shadow round the ring.
float softShadow(vec3 ro, vec3 rd){
  float res = 1.0, t = 0.02;
  for (int i = 0; i < 24; i++) {
    float h = map(ro + rd * t);
    res = min(res, 10.0 * h / t);
    t += clamp(h, 0.02, 0.14);
    if (res < 0.002 || t > 1.6) break;
  }
  return clamp(res, 0.0, 1.0);
}

// The head of the line of light: where the copy has got to.
vec3 headPos(){ float a = uProg * TAU; float r = RM - RW - 0.003; return vec3(sin(a) * r, 0.021, -cos(a) * r); }

// How much of the way along rd is open: bars hide the studio from each
// other, so the gaps between them fall dark as they do in a photograph.
float openness(vec3 ro, vec3 rd){
  float res = 1.0, t = 0.006;
  for (int i = 0; i < 20; i++) {
    float h = map(ro + rd * t);
    res = min(res, 8.0 * h / t);
    t += clamp(h, 0.006, 0.08);
    if (res < 0.01 || t > 0.9) break;
  }
  return clamp(res, 0.0, 1.0);
}

// Light from a small glowing source near the ring (the slot, the head of the
// copied line): diffuse on the matte part, a highlight on the metal.
vec3 glow(vec3 p, vec3 n, vec3 rd, vec3 L, vec3 colour, float rough){
  vec3 l = L - p;
  float d2 = dot(l, l);
  l *= inversesqrt(d2);
  float ndl = max(dot(n, l), 0.0);
  vec3 h = normalize(l - rd);
  float a = rough * rough;
  float nh = max(dot(n, h), 0.0);
  float D = a * a / (3.14159 * pow(nh * nh * (a * a - 1.0) + 1.0, 2.0));
  return colour * ndl * (0.15 + D * 0.08) / (1.0 + d2 * 60.0);
}

// 0 while shading what the floor reflects: faint enough to skip the costly parts.
float gDetail = 1.0;

float hash12(vec2 p){ vec3 q = fract(vec3(p.xyx) * 0.1031); q += dot(q, q.yzx + 33.33); return fract((q.x + q.y) * q.z); }


vec3 shade(vec3 p, vec3 n, vec3 rd){
  float r = length(p.xz);
  vec3 tg = normalize(vec3(-p.z, 0.0, p.x) + 0.0001);
  vec3 rad = normalize(vec3(p.x, 0.0, p.z) + 0.0001);
  float u = uOf(p);
  bool onBar = p.y > PH + 0.0015 && r > BR0 - 0.004 && r < BR1 + 0.004;
  bool top = n.y > 0.75;
  float c = cellOf(u);
  float v = spdBar(c);
  // Turned on a lathe: fine circular grooves on the plinth's top face.
  if (top && !onBar) n = normalize(n + rad * 0.01 * sin(r * 700.0));
  // Each bar cut on its own: a hair of tilt and tint, as no two are the same.
  float seed = hash12(vec2(c, 7.31));
  if (onBar) n = normalize(n + tg * (seed - 0.5) * 0.012 + vec3(0.0, 1.0, 0.0) * (hash12(vec2(c, 2.9)) - 0.5) * 0.008);
  vec3 rf = reflect(rd, n);
  vec3 bt = normalize(cross(n, tg) + 0.0001);
  // Brushed satin: the reflection smeared along the grooves, a little across.
  vec3 e = vec3(0.0);
  float wsum = 0.0;
  for (int k = -2; k <= 2; k++) {
    float w = exp(-float(k * k) / 3.0);
    e += env(normalize(rf + tg * 0.06 * float(k))) * w;
    wsum += w;
  }
  e += env(normalize(rf + bt * 0.03)) * 0.5 + env(normalize(rf - bt * 0.03)) * 0.5;
  e /= wsum + 1.0;
  float fr = pow(1.0 - max(dot(n, -rd), 0.0), 5.0);
  // Aluminium: bright and a touch cool, nearly white at grazing angles. The
  // bars a shade darker than the plinth, so the crown reads against it.
  vec3 F0 = onBar ? vec3(0.86, 0.865, 0.87) * (0.96 + 0.06 * seed) : vec3(0.913, 0.921, 0.925);
  float ao = occlusion(p, n);
  // What the reflection sees past the other bars: dark where they stand.
  float open = gDetail > 0.5 && rf.y > -0.2 ? mix(0.12, 1.0, openness(p + n * 0.003, rf)) : 1.0;
  vec3 col = e * (F0 + (1.0 - F0) * fr) * (0.3 + 0.7 * ao) * open + vec3(0.003) * ao;
  // The slot and the head of the line light the metal round them, orange.
  float rough = onBar ? 0.32 : 0.22;
  col += glow(p, n, rd, vec3(0.0, 0.03, -RM), ORANGE * (0.6 + 2.6 * uNow), rough) * F0;
  if (uProg > 0.0005) col += glow(p, n, rd, headPos(), ORANGE * 1.4, rough) * F0;
  // Bead-blasted bars: besides the mirror, a soft sheen from the softbox
  // overhead, so a wall that faces the dark still reads as metal.
  if (onBar) col += vec3(0.05, 0.049, 0.047) * (0.35 + 0.65 * max(n.y, 0.0)) * (0.4 + 0.6 * ao) * (0.6 + 0.4 * max(dot(n, -rd), 0.0));

  if (onBar) {
    float h = barH(c);
    // The newest seconds still warm: a glow that cools back round the ring.
    float age = (1.0 - c / NB) * NB * DENS;
    float warm = exp(-age / 6.0);
    // The cap: lit on top of each new bar, the faster the brighter.
    if (top) col += ORANGE * warm * (0.08 + 0.5 * v) * (0.4 + 0.6 * fr + 0.6 * ao);
    else col += ORANGE * 0.05 * warm * smoothstep(PH, PH + h, p.y);
    // The average: a hairline round every bar that reaches it.
    float ya = PH + BMIN + BRISE * uAvg;
    if (!top && uAvg > 0.0) col = mix(col, vec3(1.0, 0.97, 0.92) * 1.3, (1.0 - smoothstep(0.0012, 0.0026, abs(p.y - ya))) * 0.8);
    // The bar under the pointer, lit whole.
    if (uHover >= 0.0 && abs(c - mod(floor(uHover * NB + 0.5), NB)) < 0.5) {
      col = mix(col, vec3(1.0, 0.97, 0.92) * (top ? 2.6 : 1.3), 0.75);
    }
  } else if (top) {
    // Engraved rim: a long tick at each major step, a short one at each minor.
    float outer = RM + RW - r;
    float aM = abs(fract(u * uTicks.x + 0.5) - 0.5) / uTicks.x * TAU * r;
    float am = abs(fract(u * uTicks.y + 0.5) - 0.5) / uTicks.y * TAU * r;
    float bandM = smoothstep(0.012, 0.016, outer) * (1.0 - smoothstep(0.064, 0.068, outer));
    float bandm = smoothstep(0.012, 0.016, outer) * (1.0 - smoothstep(0.034, 0.038, outer));
    float gM = (1.0 - smoothstep(0.0028, 0.0052, aM)) * bandM;
    float gm = (1.0 - smoothstep(0.0012, 0.0026, am)) * bandm;
    col *= 1.0 - 0.8 * max(gM, gm * 0.6);
    // The moment under the pointer, marked on the rim too.
    if (uHover >= 0.0) {
      float du = abs(fract(u - uHover + 0.5) - 0.5) * TAU * r;
      col = mix(col, vec3(1.0, 0.97, 0.92) * 2.0, (1.0 - smoothstep(0.003, 0.007, du)) * 0.85 * step(BR1, r));
    }
  }
  // The slot at twelve glows with the speed: that is now.
  if (p.z < 0.0 && abs(abs(p.x) - SLOT) < 0.003 * DENS && p.y < PH + 0.002) col = ORANGE * (1.4 + 3.2 * uNow);
  // A line of light inside: how much is copied, brightest at its head.
  if (r < RM - RW + 0.008 && n.y < 0.5 && dot(n, rad) < 0.0 && p.y < PH) {
    // Soft at both ends, so the light fades in at twelve and out at its head.
    float lit = smoothstep(uProg + 0.004, uProg - 0.004, u) * smoothstep(0.0, 0.006, u);
    float tail = 0.3 + 0.7 * smoothstep(0.0, uProg, u);
    float band = smoothstep(0.013, 0.018, p.y) * (1.0 - smoothstep(0.025, 0.03, p.y));
    col += ORANGE * lit * tail * (3.6 * band + 0.5 * exp(-max(p.y - 0.025, 0.0) / 0.02));
    float hd = length(p - headPos());
    col += vec3(1.0, 0.75, 0.55) * 3.0 * step(0.0005, uProg) * exp(-hd * hd / 0.0003);
  }
  return col;
}

// One ray through the point px of the buffer: its colour, encoded, and in
// cell where it lands round the ring, in bars; below 0 off the ring.
vec3 render(vec2 px, out float cell){
  vec3 ro, rd;
  camera(px, vec3(0.0, 0.08, 0.0), 6.0, uCam.x, 0.62 + uCam.y, 2.3, ro, rd);
  vec3 col = BG;
  cell = -1.0;
  float t = march(ro, rd);
  float tf = rd.y < 0.0 ? -ro.y / rd.y : -1.0;
  if (t > 0.0 && (tf < 0.0 || t < tf)) {
    vec3 p = ro + rd * t;
    cell = uOf(p) * NB;
    col = shade(p, nrm(p), rd);
  } else if (tf > 0.0) {
    // The floor: contact shadow, a faint reflection, and the ring's own light.
    vec3 p = ro + rd * tf;
    float r = length(p.xz);
    float ao = clamp(plinth(p + vec3(0.0, 0.04, 0.0)) / 0.16, 0.0, 1.0);
    // A faint pool of light under the softbox, and the ring's shadow in it.
    float sh = softShadow(p + vec3(0.0, 0.001, 0.0), normalize(vec3(-0.12, 1.0, 0.22)));
    float pool = exp(-dot(p.xz, p.xz) * 0.6);
    col = BG * (0.3 + 0.7 * ao) + vec3(0.0062, 0.006, 0.0056) * pool * (0.15 + 0.85 * sh) * ao;
    vec3 rr = reflect(rd, vec3(0.0, 1.0, 0.0));
    float t2 = march(p + rr * 0.002, rr);
    if (t2 > 0.0) {
      vec3 q = p + rr * t2;
      // The bars seen in the floor crowd as well.
      cell = uOf(q) * NB;
      float fl = 0.04 + 0.96 * pow(1.0 - max(-rd.y, 0.0), 5.0);
      gDetail = 0.0;
      col += shade(q, nrm(q), rr) * (0.05 + 0.5 * fl) * exp(-t2 * 2.2);
      gDetail = 1.0;
    }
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
    vec2 fc = min(px, uRes - px) / uRes.y;
    col = mix(BG, col, smoothstep(0.0, 0.2, min(fc.x, fc.y)));
  }
  // Soft bloom round the two lights.
  vec3 L1 = vec3(0.0, 0.03, -RM), L2 = headPos();
  float tl = max(dot(L1 - ro, rd), 0.0);
  float d1 = length(ro + rd * tl - L1);
  if (t < 0.0 || tl < t + 0.05) col += ORANGE * 0.05 * (0.4 + uNow) / (1.0 + d1 * d1 * 500.0);
  tl = max(dot(L2 - ro, rd), 0.0);
  float d2 = length(ro + rd * tl - L2);
  if (uProg > 0.0005 && (t < 0.0 || tl < t + 0.02)) col += ORANGE * 0.03 / (1.0 + d2 * d2 * 2500.0);
  // Averaged after the roll-off: a glint in one ray cannot outshine the rest.
  return encode(col);
}

// A change of cell across a pixel, the short way round the slot at twelve.
float wrapCells(float d){ return mod(d + 0.5 * NB, NB) - 0.5 * NB; }

void main(){
  float cell;
  vec3 c = render(gl_FragCoord.xy, cell);
#ifdef AA
  // How many bars this pixel spans, and the way they run across the screen.
  vec2 g = vec2(wrapCells(dFdx(cell)), wrapCells(dFdy(cell)));
  float span = length(g);
  // Where a pixel spans a third of a bar or more, two rays a bar; below
  // that one ray is enough. Beside a ray off the ring the change means
  // nothing: two rays there, which smooths the ring's edge.
  bool edge = span > 8.0;
  float rays = cell < 0.0 ? 1.0 : edge ? 2.0 : span < 0.34 ? 1.0 : clamp(ceil(span * 2.0), 2.0, float(${MAX_RAYS}));
  rays = min(rays, uRays);
  if (rays > 1.0) {
    // Spread across the pixel along the way the bars crowd, and only that
    // way (anisotropic): 0, +1/n, -1/n, +2/n... round the pixel's centre.
    vec2 dir = edge || span == 0.0 ? normalize(vec2(1.0, 1.0)) : g / span;
    vec3 sum = c;
    float ignored;
    for (int i = 1; i < ${MAX_RAYS}; i++) {
      if (float(i) >= rays) break;
      float k = floor(float(i + 1) / 2.0);
      float off = (mod(float(i), 2.0) == 1.0 ? k : -k) / rays;
      sum += render(gl_FragCoord.xy + dir * off, ignored);
    }
    c = sum / rays;
  }
#endif
  // Film grain, a third of a step: no banding in the dark gradients.
  c += (hash12(gl_FragCoord.xy + fract(uTime * 7.3) * 193.0) - 0.5) / 255.0;
  gl_FragColor = vec4(c, 1.0);
}
`
