import React, { useEffect, useRef } from "react";

const SHADER_VERT = `
attribute vec2 aPos;
void main() {
  gl_Position = vec4(aPos, 0.0, 1.0);
}
`;

// Low-compute single-pass optical fluted-glass + toroidal bezel refraction + live agent shockwaves
// Evaluates optical field ONCE per pixel (3x less ALU than 3-pass RGB sampling) with analytical prism dispersion.
const SHADER_FRAG = `
#ifdef GL_FRAGMENT_PRECISION_HIGH
precision highp float;
#else
precision mediump float;
#endif

uniform vec2 uRes;
uniform float uTime;
uniform vec2 uPointer;
uniform float uDark;
uniform float uEnergy;
uniform float uSubtle;
uniform float uConnected;
uniform vec3 uDial;
uniform vec4 uPanel;
uniform float uFlutes;
uniform float uAngle;

// 3-slot shockwave ring buffer: xy = origin uv, z = normalized progress (0..1), w = active strength (0..1)
uniform vec4 uWave0;
uniform vec4 uWave1;
uniform vec4 uWave2;
uniform vec3 uWaveCol0;
uniform vec3 uWaveCol1;
uniform vec3 uWaveCol2;

float hash(vec2 p) {
  return fract(sin(dot(p, vec2(127.1, 311.7))) * 43758.5453123);
}

float noise(vec2 p) {
  vec2 i = floor(p);
  vec2 f = fract(p);
  vec2 u = f * f * (3.0 - 2.0 * f);
  return mix(
    mix(hash(i), hash(i + vec2(1.0, 0.0)), u.x),
    mix(hash(i + vec2(0.0, 1.0)), hash(i + vec2(1.0, 1.0)), u.x),
    u.y
  );
}

// 3-octave FBM (smooth optical silk needs only 3 octaves — 25% faster than 4-octave)
float fbm3(vec2 p) {
  float v = 0.0;
  float a = 0.54;
  mat2 rot = mat2(0.8, 0.6, -0.6, 0.8);
  for (int i = 0; i < 3; i++) {
    v += a * noise(p);
    p = rot * p * 2.02 + vec2(3.1, 1.7);
    a *= 0.48;
  }
  return v;
}

float beam(float d, float falloff) {
  float x = d * falloff;
  return 1.0 / (1.0 + x * x);
}

vec4 evalWave(vec2 p, float aspect, vec4 w, float startRadius, float maxRadius, float bandWidth) {
  if (w.w <= 0.001) return vec4(0.0);
  vec2 origin = vec2(w.x * aspect, w.y);
  float dist = length(p - origin);
  float z = clamp(w.z, 0.0, 1.0);
  float eased = 1.0 - pow(1.0 - z, 2.55);
  float rad = mix(startRadius, maxRadius, eased);
  float delta = dist - rad;
  float env = exp(-(delta * delta) / max(0.00025, bandWidth * bandWidth));
  float fade = smoothstep(0.0, 0.08, z) * pow(1.0 - z, 1.15);
  // Real water-wave profile: refracting slope + broad crest + sharp specular leading rim + trailing trough
  float slope = sin(clamp(delta / max(0.012, bandWidth), -3.14159, 3.14159)) * env * fade * w.w;
  float crest = exp(-(delta * delta) / max(0.00018, (bandWidth * 0.62) * (bandWidth * 0.62))) * fade * w.w;
  float dRim = delta - bandWidth * 0.14;
  float rimSpec = exp(-(dRim * dRim) / max(0.000032, (bandWidth * 0.19) * (bandWidth * 0.19))) * fade * w.w;
  float dTrough = delta + bandWidth * 0.42;
  float trough = exp(-(dTrough * dTrough) / max(0.00016, (bandWidth * 0.44) * (bandWidth * 0.44))) * fade * w.w;
  return vec4(slope, crest, rimSpec, trough);
}

vec3 opticalScene(vec2 uv, float waveLift, vec3 waveTint, float prismSplit) {
  float aspect = uRes.x / max(1.0, uRes.y);
  vec2 p = vec2(uv.x * aspect, uv.y);
  float t = uTime * mix(0.105, 0.155, uEnergy);

  vec2 dialPos = vec2(uDial.x * aspect, uDial.y);
  vec2 dVec = p - dialPos;
  float dialDist = length(dVec);

  // Living floating drift currents
  vec2 drift = vec2(sin(t * 0.72) * 0.14, cos(t * 0.54) * 0.10);
  vec2 bloomCenter = mix(dialPos + drift * 0.45, vec2(0.56 * aspect, 0.52) + drift * 0.35, mix(0.28, 0.52, uSubtle));
  vec2 c = p - bloomCenter;
  float r = length(c);
  float ang = atan(c.y, c.x) + r * 1.24 - t * 0.78;
  vec2 q = vec2(cos(ang), sin(ang)) * r;

  float fieldA = fbm3(q * 1.95 + vec2(t * 0.92, -t * 0.58));
  float fieldB = fbm3(q * 2.85 - vec2(fieldA * 1.18, t * 0.52));
  float silk = smoothstep(0.16, 0.86, mix(fieldA, fieldB, 0.52));

  // Floating molten-gold light ribbons with analytical micro-dispersion (zero extra FBM passes)
  float breathe = 0.88 + 0.12 * sin(t * 1.35);
  float fold = sin(3.4 * dVec.x + 1.7 * dVec.y - t * 1.85);
  float sweep = sin(5.0 * dVec.y - 2.2 * dVec.x + t * 2.25);
  float pathA = dVec.y - 0.35 * dVec.x - 0.15 * fold + 0.056 * sweep + 0.03 * sin(t * 0.9);
  float pathB = dVec.y + 0.27 * dVec.x + 0.12 * sin(4.1 * dVec.x + t * 1.65) - 0.27 + 0.025 * cos(t * 1.1);
  float ribbonPool = (beam(pathA, 6.0) * 0.86 + beam(pathB, 9.2) * 0.50) * breathe;
  // Analytical RGB prism fringe around the core caustic line
  vec3 pathSplit = vec3(pathA + prismSplit, pathA, pathA - prismSplit);
  vec3 ribbonCoreRgb = (1.0 / (1.0 + (pathSplit * 34.0) * (pathSplit * 34.0)) * 0.90 + beam(pathB, 44.0) * 0.46) * breathe;

  // Floating subtle golden shimmer flecks drifting slowly along the light stream
  vec2 moteUv = vec2(p.x * 2.8 + sin(t * 0.5 + p.y * 2.0) * 0.16, p.y * 2.8 - t * 0.48);
  float moteNoise = pow(noise(moteUv * 3.6), 5.8) * smoothstep(0.25, 0.95, silk);

  // Luminous golden halo anchored around the circular dial bezel
  float dialRingDist = abs(dialDist - max(0.14, uDial.z * 0.96));
  float dialBezelGlow = beam(dialRingDist, 10.5) * (0.90 + 0.10 * sin(t * 2.1));
  float dialHalo = 1.0 - smoothstep(0.02, 0.82, dialDist);

  // Pointer optical lens glow
  vec2 m = vec2(uPointer.x * aspect, uPointer.y);
  float md = length(p - m) + 0.08 * (fieldA - 0.5);
  float ptrCore = 1.0 - smoothstep(0.0, 0.48, md);
  float ptrHalo = 1.0 - smoothstep(0.0, 0.98, md);

  float heroPresence = mix(1.0, 0.24, uSubtle);
  float energyScale = mix(0.72, 1.0, uEnergy) * heroPresence;

  // ECLIPSE (Dark)
  vec3 darkBaseA = vec3(0.026, 0.025, 0.022);
  vec3 darkBaseB = vec3(0.105, 0.076, 0.038);
  vec3 darkGold = vec3(0.910, 0.655, 0.245);
  vec3 darkChampagne = vec3(0.985, 0.875, 0.620);
  vec3 darkCol = mix(darkBaseA, darkBaseB, silk * mix(0.68, 0.32, uSubtle));
  float goldMix = min(1.05, ribbonPool * 0.34 + dialBezelGlow * 0.28 + dialHalo * 0.12 + ptrHalo * 0.14);
  vec3 coreMixRgb = min(vec3(0.85), ribbonCoreRgb * 0.26 + vec3(pow(dialBezelGlow, 2.5) * 0.18 + pow(ptrCore, 2.6) * 0.16 + moteNoise * 0.32));
  darkCol += darkGold * goldMix * energyScale;
  darkCol += darkChampagne * coreMixRgb * energyScale;
  darkCol += waveTint * (0.48 * mix(1.0, 0.45, uSubtle)) + darkChampagne * (waveLift * 0.18 * heroPresence);
  darkCol = (darkCol * 1.12) / (1.0 + darkCol * 0.44);

  // ZENITH (Light): Sculpted Cool Titanium-Glass Relief with clearly legible flowing pearl-cyan light currents
  float waveL = sin((p.x * 1.24 - p.y * 0.88) * 2.40 + fieldA * 3.0 - t * 1.50);
  float causticL = pow(clamp(0.5 + 0.5 * waveL, 0.0, 1.0), 2.8) * smoothstep(1.65, 0.04, r);
  float titaniumBand = beam(pathB + 0.14, 4.4) * 0.82 + smoothstep(0.62, 0.0, uv.x) * (0.30 + 0.30 * silk);
  vec3 lightBaseA = vec3(0.805, 0.828, 0.858);
  vec3 lightBaseB = vec3(0.555, 0.598, 0.656);
  vec3 lightTitaniumShadow = vec3(0.468, 0.520, 0.590);
  vec3 lightSkySheen = vec3(0.685, 0.810, 0.945);
  vec3 lightCeramicPeak = vec3(0.965, 0.980, 0.996);
  vec3 lightWarmWhisper = vec3(0.915, 0.715, 0.300);

  vec3 lightCol = mix(lightBaseA, lightBaseB, silk * mix(0.94, 0.46, uSubtle));
  lightCol = mix(lightCol, lightTitaniumShadow, clamp(titaniumBand * 0.34 * mix(1.0, 0.40, uSubtle), 0.0, 0.44));

  // Carved cool-slate shadow halo flanking the flowing silk ribbons so the bright current stands out cleanly
  float ribbonHaloShadow = clamp((beam(pathA + 0.09, 4.6) + beam(pathA - 0.09, 4.6)) * 0.45 * energyScale, 0.0, 0.42);
  lightCol = mix(lightCol, lightTitaniumShadow, ribbonHaloShadow * 0.52);

  // Flowing pale-sky + bright pearl-white optical light currents (light-mode counterpart to dark gold ribbons)
  float skyCurrent = clamp((ribbonPool * 0.62 + causticL * 0.48) * energyScale, 0.0, 0.85);
  lightCol = mix(lightCol, lightSkySheen, clamp(skyCurrent * 0.44, 0.0, 0.42));
  float silverRibbon = clamp((ribbonPool * 0.62 + causticL * 0.48 + dialHalo * 0.18) * energyScale, 0.0, 0.88);
  float silverHot = clamp((ribbonCoreRgb.g * 0.66 + causticL * 0.32 + moteNoise * 0.28) * heroPresence, 0.0, 0.78);
  lightCol = mix(lightCol, lightCeramicPeak, clamp(silverRibbon * 0.48 + silverHot * 0.54, 0.0, 0.88));
  // Subtle warm-gold reflection strictly hugging the dial bezel ring
  lightCol = mix(
    lightCol,
    lightWarmWhisper,
    clamp((dialBezelGlow * 0.13 + pow(ptrCore, 2.4) * 0.05) * energyScale, 0.0, 0.15)
  );
  float tintLum = max(waveTint.r, max(waveTint.g, waveTint.b));
  if (tintLum > 0.001) {
    lightCol = mix(lightCol, mix(lightCol, waveTint / tintLum, 0.56), clamp(tintLum * 0.80 * mix(1.0, 0.45, uSubtle), 0.0, 0.64));
  }
  lightCol += vec3(1.0, 0.992, 0.975) * (waveLift * 0.24 * heroPresence);

  return mix(lightCol, darkCol, uDark);
}

void main() {
  vec2 uv = gl_FragCoord.xy / max(vec2(1.0), uRes);
  float aspect = uRes.x / max(1.0, uRes.y);
  vec2 p = vec2(uv.x * aspect, uv.y);
  vec2 cp = vec2((uv.x - 0.5) * aspect, uv.y - 0.5);

  vec2 dialOrigin = vec2(uDial.x * aspect, uDial.y);
  float dialDist = length(p - dialOrigin);
  float dialRimR = max(0.08, uDial.z * 0.94);
  float ambMaxR = max(uDial.z * 3.15, 1.08);
  float outsideDial = smoothstep(uDial.z * 0.91, uDial.z * 0.98, dialDist);

  // 1. Continuous liquid water ripples radiating from the dial rim across the fluted glass
  float ambPhase1 = fract(uTime / 6.8);
  float ambPhase2 = fract(uTime / 6.8 + 0.5);
  float ambStrength = uConnected * mix(0.92, 0.14, uSubtle);
  vec4 ambW1 = evalWave(p, aspect, vec4(uDial.xy, ambPhase1, ambStrength), dialRimR, ambMaxR, 0.042);
  vec4 ambW2 = evalWave(p, aspect, vec4(uDial.xy, ambPhase2, ambStrength), dialRimR, ambMaxR, 0.042);

  // 2. Live agent/MCP tool call & click liquid shockwaves (3 concurrent slots)
  float start0 = mix(dialRimR, 0.014, step(0.025, length(uWave0.xy - uDial.xy)));
  float start1 = mix(dialRimR, 0.014, step(0.025, length(uWave1.xy - uDial.xy)));
  float start2 = mix(dialRimR, 0.014, step(0.025, length(uWave2.xy - uDial.xy)));
  vec4 pW0 = evalWave(p, aspect, uWave0, start0, 1.42, 0.052);
  vec4 pW1 = evalWave(p, aspect, uWave1, start1, 1.42, 0.052);
  vec4 pW2 = evalWave(p, aspect, uWave2, start2, 1.42, 0.052);

  vec2 dialDir = normalize(p - dialOrigin + vec2(0.0001));
  vec2 dir0 = normalize(p - vec2(uWave0.x * aspect, uWave0.y) + vec2(0.0001));
  vec2 dir1 = normalize(p - vec2(uWave1.x * aspect, uWave1.y) + vec2(0.0001));
  vec2 dir2 = normalize(p - vec2(uWave2.x * aspect, uWave2.y) + vec2(0.0001));

  float ambSlope = (ambW1.x + ambW2.x) * outsideDial;
  vec2 waveRefract =
    dialDir * ambSlope * mix(0.0155, 0.0115, uDark) +
    dir0 * pW0.x * 0.024 +
    dir1 * pW1.x * 0.024 +
    dir2 * pW2.x * 0.024;
  waveRefract.x /= aspect;

  float ambCrest = clamp(ambW1.y + ambW2.y, 0.0, 1.0) * outsideDial;
  float pulseCrest = clamp(pW0.y + pW1.y + pW2.y, 0.0, 1.2);
  float totalWaveLift = clamp(ambCrest * 0.36 + pulseCrest * 1.15, 0.0, 1.45);
  vec3 waveTint = uWaveCol0 * pW0.y + uWaveCol1 * pW1.y + uWaveCol2 * pW2.y;

  // 3. Low-compute Toroidal Liquid-Glass Lens Refraction on the circular dial bezel ring
  float dialNormR = dialDist / max(0.05, uDial.z);
  float bezelMask =
    smoothstep(0.64, 0.70, dialNormR) *
    (1.0 - smoothstep(0.905, 0.962, dialNormR)) *
    (1.0 - uSubtle);
  float bezelU = clamp((dialNormR - 0.665) / (0.945 - 0.665), 0.0, 1.0) * 2.0 - 1.0;
  float bezelDome = sqrt(max(0.06, 1.0 - 0.86 * bezelU * bezelU));
  float bezelSlope = (bezelU / bezelDome) * bezelMask;
  vec2 bezelRefract = -dialDir * bezelSlope * 0.042;
  bezelRefract.x /= aspect;
  float bezelRim = pow(abs(bezelU), 2.4) * bezelMask;

  // 4. Liquid-Glass Slab Edge Refraction under .hg-connect-panel (thick chamfered optical glass rim)
  vec2 panelRefract = vec2(0.0);
  float panelRim = 0.0;
  float panelInside = 0.0;
  vec2 panelNormal = vec2(0.0, 1.0);
  if (uPanel.z > 0.01 && uPanel.w > 0.01 && uSubtle < 0.99) {
    vec2 pHalf = 0.5 * uPanel.zw;
    vec2 pCenter = uPanel.xy + pHalf;
    vec2 rel = uv - pCenter;
    vec2 qBox = abs(rel) - pHalf;
    vec2 qBoxH = vec2(qBox.x * aspect, qBox.y);
    float sdf = length(max(qBoxH, 0.0)) + min(max(qBoxH.x, qBoxH.y), 0.0);
    float inside = (1.0 - smoothstep(-0.004, 0.002, sdf)) * (1.0 - uSubtle);
    panelInside = inside;
    float bevelW = 0.032;
    float edgeT = clamp(1.0 + sdf / bevelW, 0.0, 1.0);
    vec2 edgeDist = max(vec2(0.001), (pHalf - abs(rel)) * vec2(aspect, 1.0));
    float wx = 1.0 / (edgeDist.x * edgeDist.x + 0.00016);
    float wy = 1.0 / (edgeDist.y * edgeDist.y + 0.00016);
    panelNormal = normalize(vec2(sign(rel.x) * wx, sign(rel.y) * wy) + vec2(0.0001));
    float rimBend = pow(edgeT, 1.85) * inside;
    panelRefract = -panelNormal * (rimBend * 0.026) - (rel * vec2(aspect, 1.0)) * (inside * 0.018);
    panelRefract.x /= aspect;
    panelRim = pow(edgeT, 3.0) * inside;
  }

  // Diagonal fluted glass reeds visibly flexed by water ripples + dramatically bent by bezel, panel rim & shockwaves
  float ca = cos(uAngle);
  float sa = sin(uAngle);
  float waveBendBoost = ambSlope * mix(0.135, 0.095, uDark) + (pW0.x + pW1.x + pW2.x) * 0.25 + panelRim * 0.09;
  vec2 refractedCp = cp - dialDir * bezelSlope * 0.068 - panelNormal * (panelRim * 0.022);
  float across = ca * refractedCp.x - sa * refractedCp.y + waveBendBoost * 0.085;
  float bend = fract(across * uFlutes) * 2.0 - 1.0;

  vec2 dir = vec2(ca, -sa);
  float refractAmt = mix(0.036, 0.052, uDark) + totalWaveLift * 0.014;
  vec2 off = dir * bend * refractAmt + waveRefract + bezelRefract + panelRefract;
  off.x /= aspect;

  // Single-pass optical scene evaluation (3x less GPU cost than 3-pass RGB sampling)
  float prismSplit = mix(0.004, 0.007, uDark) + pulseCrest * 0.010 + bezelRim * 0.012 + panelRim * 0.009;
  vec3 col = opticalScene(uv + off, totalWaveLift, waveTint, prismSplit);

  // Analytical prism tint at steep bezel/panel/flute edges
  float edgePrism = (bezelRim * 0.78 + pulseCrest * 0.50 + panelRim * 0.52) * sign(bezelU + bend * 0.35 + (panelNormal.x - panelNormal.y) * 0.45);
  col.r *= 1.0 + edgePrism * mix(0.055, 0.045, uDark);
  col.b *= 1.0 - edgePrism * mix(0.060, 0.045, uDark);

  // Sculpted cylindrical glass flute shading + luminous ripple-excited specular ridges
  float fluteDepth = mix(1.0, 0.46, uSubtle);
  float valley = bend * bend;
  vec3 valleyTint = mix(vec3(0.955, 0.968, 0.988), vec3(1.000, 1.000, 1.000), uDark);
  col *= mix(vec3(1.0), valleyTint * (1.0 - mix(0.165, 0.26, uDark) * fluteDepth), valley);
  float ridge = pow(max(0.0, 1.0 - abs(bend)), 6.6);
  float seamGlint = pow(max(0.0, 1.0 - abs(bend + 0.52)), 11.5);
  float ridgeShimmer = 0.84 + 0.16 * sin(across * 4.5 + p.y * 2.8 - uTime * 0.85);
  float ridgeBoost = 1.0 + ambCrest * 1.55 + pulseCrest * 1.85 + bezelMask * 0.45;
  vec3 baseRidgeCol = mix(vec3(1.00, 1.00, 1.00), vec3(1.0, 0.92, 0.74), uDark);
  vec3 ridgeColor = mix(baseRidgeCol, mix(vec3(1.0, 0.98, 0.94), waveTint + vec3(0.35), 0.55), clamp(pulseCrest, 0.0, 0.75));
  col += vec3(mix(0.128, 0.088, uDark)) * fluteDepth * ridgeShimmer * ridgeBoost * (ridge + 0.35 * seamGlint * uDark) * ridgeColor;

  // Toroidal crystal lens Fresnel rim
  if (bezelMask > 0.001) {
    float topLeftSpec = pow(max(0.0, dot(dialDir, normalize(vec2(-0.66, 0.75)))), 2.2);
    float botRightBounce = pow(max(0.0, dot(dialDir, normalize(vec2(0.68, -0.73)))), 2.6);
    float innerEdge = exp(-pow((dialNormR - 0.685) / 0.022, 2.0)) * bezelMask;
    float outerEdge = exp(-pow((dialNormR - 0.938) / 0.020, 2.0)) * bezelMask;
    col *= 1.0 - bezelMask * mix(0.105, 0.10, uDark) * (1.0 - bezelDome);
    col -= vec3(0.11, 0.12, 0.14) * (outerEdge * (1.0 - uDark) * (0.62 - 0.45 * topLeftSpec));
    vec3 specCol = mix(vec3(1.0, 1.0, 1.0), vec3(1.0, 0.93, 0.76), uDark);
    col += specCol * ((outerEdge * (0.24 + 0.42 * topLeftSpec) + innerEdge * (0.16 + 0.26 * botRightBounce)) * mix(1.0, 1.0, uDark));
    col += vec3(0.95, 0.72, 0.28) * (bezelRim * botRightBounce * mix(0.12, 0.16, uDark));
  }

  // Softly refract flutes behind frosted sidebar & titlebar
  float leftCalm = smoothstep(0.28, 0.0, uv.x) * smoothstep(0.10, 0.92, uv.y);
  vec3 calmTint = mix(vec3(0.815, 0.832, 0.855), vec3(0.028, 0.026, 0.023), uDark);
  col = mix(col, calmTint, leftCalm * mix(0.14, 0.26, uDark));

  // Subtle ~12% dark-mode exposure trim so obsidian depth and glowing ripples pop even more clearly
  col *= mix(1.0, 0.86, uDark);

  // Deep obsidian edge vignette in dark mode
  float darkEdge = smoothstep(0.44, 1.04, length((uv - vec2(0.49, 0.50)) * vec2(0.96, 1.08)));
  col = mix(col, vec3(0.024, 0.023, 0.020), darkEdge * uDark * mix(0.42, 0.58, uSubtle));

  // 3D Liquid Water-Ripple Highlight & Refraction Trough (zero artificial wireframe line)
  float ripplePresence = mix(1.0, 0.18, uSubtle);
  float ambSpec = clamp(ambW1.z + ambW2.z, 0.0, 1.0) * outsideDial * ripplePresence;
  float ambTrough = clamp(ambW1.w + ambW2.w, 0.0, 1.0) * outsideDial * ripplePresence;
  float waveLightDir = 0.64 + 0.36 * dot(dialDir, normalize(vec2(-0.55, 0.72)));
  // In light mode, carve a crisp cool-slate refractive shadow trough right behind the crest so the water wave pops clearly
  vec3 lightTroughCol = col * vec3(0.68, 0.74, 0.83);
  col = mix(col, lightTroughCol, ambTrough * (1.0 - uDark) * 0.72);
  col *= 1.0 - ambTrough * uDark * 0.18;
  // Subtle luminous caustic wash across the water wave band
  vec3 ambWashCol = mix(vec3(0.94, 0.98, 1.0), vec3(0.96, 0.76, 0.36), uDark);
  col += ambWashCol * (ambCrest * ripplePresence * mix(0.085, 0.095, uDark) * waveLightDir);
  // Crisp refined liquid specular highlight gliding along the leading water-ripple ridge
  vec3 ambSpecCol = mix(vec3(1.0, 1.0, 1.0), vec3(1.0, 0.935, 0.740), uDark);
  col += ambSpecCol * (ambSpec * mix(0.28, 0.24, uDark) * waveLightDir);
  // Extra Fresnel glint on the specular crest where it crosses diagonal glass ridges
  col += mix(vec3(0.98, 0.99, 1.0), vec3(1.0, 0.90, 0.64), uDark) * (ambSpec * ridge * mix(0.40, 0.38, uDark));

  // Semantic agent/MCP & click liquid shockwave highlights (same 3D water physics, tinted by tool kind)
  float m0 = mix(outsideDial, 1.0, step(0.025, length(uWave0.xy - uDial.xy)));
  float m1 = mix(outsideDial, 1.0, step(0.025, length(uWave1.xy - uDial.xy)));
  float m2 = mix(outsideDial, 1.0, step(0.025, length(uWave2.xy - uDial.xy)));
  float pS0 = pW0.z * m0;
  float pS1 = pW1.z * m1;
  float pS2 = pW2.z * m2;
  float pT0 = pW0.w * m0;
  float pT1 = pW1.w * m1;
  float pT2 = pW2.w * m2;
  float pulseSpecSum = pS0 + pS1 + pS2;
  float pulseTroughSum = clamp(pT0 + pT1 + pT2, 0.0, 1.0);
  if (pulseTroughSum > 0.001) {
    col *= 1.0 - pulseTroughSum * mix(1.0, 0.40, uSubtle) * mix(0.11, 0.18, uDark);
  }
  if (pulseSpecSum > 0.001) {
    float pFade = mix(1.0, 0.42, uSubtle);
    vec3 pSpecCol = (uWaveCol0 * pS0 + uWaveCol1 * pS1 + uWaveCol2 * pS2) / pulseSpecSum;
    vec3 pHighlight = mix(mix(pSpecCol, vec3(1.0), 0.36), mix(pSpecCol, vec3(1.0, 0.96, 0.88), 0.48), uDark);
    col += pHighlight * clamp(pulseSpecSum, 0.0, 1.0) * pFade * mix(0.42, 0.50, uDark);
  }

  // Fine static dither
  float grain = (hash(gl_FragCoord.xy + fract(uTime) * 19.0) - 0.5) * mix(0.015, 0.020, uDark);
  col += grain;

  gl_FragColor = vec4(clamp(col, 0.0, 1.0), 1.0);
}
`;

function hexToRgbVec(hex) {
  const clean = String(hex || "").replace("#", "").trim();
  if (clean.length === 6) {
    const n = parseInt(clean, 16);
    if (!Number.isNaN(n)) {
      return [((n >> 16) & 255) / 255, ((n >> 8) & 255) / 255, (n & 255) / 255];
    }
  }
  return [0.875, 0.69, 0.325];
}

export function StageOpticalBackdrop({ isDark, energy = 0.72, connected = false, subtle = false, dialRef, panelRef }) {
  const canvasRef = useRef(null);
  const targetDarkRef = useRef(isDark ? 1.0 : 0.0);
  const targetEnergyRef = useRef(energy);
  const targetConnectedRef = useRef(connected ? 1.0 : 0.0);
  const targetSubtleRef = useRef(subtle ? 1.0 : 0.0);
  const wakeRef = useRef(null);
  const syncDialRef = useRef(null);

  useEffect(() => {
    targetDarkRef.current = isDark ? 1.0 : 0.0;
    wakeRef.current?.();
  }, [isDark]);

  useEffect(() => {
    targetEnergyRef.current = energy;
    wakeRef.current?.();
  }, [energy]);

  useEffect(() => {
    targetConnectedRef.current = connected ? 1.0 : 0.0;
    wakeRef.current?.();
  }, [connected]);

  useEffect(() => {
    targetSubtleRef.current = subtle ? 1.0 : 0.0;
    if (!subtle) {
      requestAnimationFrame(() => syncDialRef.current?.());
    }
    wakeRef.current?.();
  }, [subtle]);

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return undefined;

    const gl = canvas.getContext("webgl", {
      antialias: false,
      alpha: false,
      powerPreference: "low-power",
      preserveDrawingBuffer: true,
    });
    if (!gl) {
      canvas.classList.add("is-fallback");
      return undefined;
    }

    const compile = (type, src) => {
      const shader = gl.createShader(type);
      if (!shader) return null;
      gl.shaderSource(shader, src);
      gl.compileShader(shader);
      if (!gl.getShaderParameter(shader, gl.COMPILE_STATUS)) {
        gl.deleteShader(shader);
        return null;
      }
      return shader;
    };

    const vs = compile(gl.VERTEX_SHADER, SHADER_VERT);
    const fs = compile(gl.FRAGMENT_SHADER, SHADER_FRAG);
    if (!vs || !fs) {
      if (vs) gl.deleteShader(vs);
      if (fs) gl.deleteShader(fs);
      canvas.classList.add("is-fallback");
      return undefined;
    }

    const prog = gl.createProgram();
    if (!prog) {
      gl.deleteShader(vs);
      gl.deleteShader(fs);
      canvas.classList.add("is-fallback");
      return undefined;
    }
    gl.attachShader(prog, vs);
    gl.attachShader(prog, fs);
    gl.linkProgram(prog);
    if (!gl.getProgramParameter(prog, gl.LINK_STATUS)) {
      gl.deleteProgram(prog);
      gl.deleteShader(vs);
      gl.deleteShader(fs);
      canvas.classList.add("is-fallback");
      return undefined;
    }

    gl.useProgram(prog);
    const buf = gl.createBuffer();
    gl.bindBuffer(gl.ARRAY_BUFFER, buf);
    gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 3, -1, -1, 3]), gl.STATIC_DRAW);

    const aPos = gl.getAttribLocation(prog, "aPos");
    gl.enableVertexAttribArray(aPos);
    gl.vertexAttribPointer(aPos, 2, gl.FLOAT, false, 0, 0);

    const uRes = gl.getUniformLocation(prog, "uRes");
    const uTime = gl.getUniformLocation(prog, "uTime");
    const uPointer = gl.getUniformLocation(prog, "uPointer");
    const uDark = gl.getUniformLocation(prog, "uDark");
    const uEnergy = gl.getUniformLocation(prog, "uEnergy");
    const uSubtle = gl.getUniformLocation(prog, "uSubtle");
    const uConnected = gl.getUniformLocation(prog, "uConnected");
    const uDial = gl.getUniformLocation(prog, "uDial");
    const uPanel = gl.getUniformLocation(prog, "uPanel");
    const uFlutes = gl.getUniformLocation(prog, "uFlutes");
    const uAngle = gl.getUniformLocation(prog, "uAngle");
    const uWaves = [
      gl.getUniformLocation(prog, "uWave0"),
      gl.getUniformLocation(prog, "uWave1"),
      gl.getUniformLocation(prog, "uWave2"),
    ];
    const uWaveCols = [
      gl.getUniformLocation(prog, "uWaveCol0"),
      gl.getUniformLocation(prog, "uWaveCol1"),
      gl.getUniformLocation(prog, "uWaveCol2"),
    ];

    const reducedMotion = window.matchMedia("(prefers-reduced-motion: reduce)");

    let currentDark = targetDarkRef.current;
    let currentEnergy = targetEnergyRef.current;
    let currentConnected = targetConnectedRef.current;
    let currentSubtle = targetSubtleRef.current;
    let dialX = 0.34;
    let dialY = 0.5;
    let px = 0.64;
    let py = 0.56;
    const dbgExt = gl.getExtension("WEBGL_debug_renderer_info");
    const rendererStr = String(
      (dbgExt && gl.getParameter(dbgExt.UNMASKED_RENDERER_WEBGL)) || gl.getParameter(gl.RENDERER) || ""
    );
    const isSoftwareGl = /swiftshader|llvmpipe|software|basic render/i.test(rendererStr);
    let pointer = null;
    let lastDrawMs = 0;
    let lastTickMs = 0;
    let paused = document.documentElement.classList.contains("perf-paused") || document.hidden;
    let unfocused = document.documentElement.classList.contains("perf-unfocused");
    let nativeFrameMs = 8.333;
    const ECO_INTERVAL_MS = 1000 / 30;
    const SOFTWARE_MIN_INTERVAL_MS = 50;
    let currentIntervalMs = isSoftwareGl ? SOFTWARE_MIN_INTERVAL_MS : unfocused ? ECO_INTERVAL_MS : 0;
    let currentSpeed = unfocused ? 0.82 : 1.0;
    const ecoSamples = new Float64Array(16);
    let ecoSampleCount = 0;
    let ecoSampleCursor = 0;
    let ecoWarmup = 2;
    let lastEcoEmitMs = 0;
    let observedDialEl = null;
    let observedPanelEl = null;
    let raf = 0;
    let lastMs = null;
    let elapsed = 0;
    let destroyed = false;

    const waves = [
      { active: false, ox: 0.34, oy: 0.5, age: 0, dur: 1.75, strength: 0, col: [0.875, 0.69, 0.325] },
      { active: false, ox: 0.34, oy: 0.5, age: 0, dur: 1.75, strength: 0, col: [0.875, 0.69, 0.325] },
      { active: false, ox: 0.34, oy: 0.5, age: 0, dur: 1.75, strength: 0, col: [0.875, 0.69, 0.325] },
    ];
    let waveCursor = 0;

    const hasActiveWaves = () => waves.some((w) => w.active);

    const spawnWave = ({ x, y, color, strength = 1.0, duration = 1.75 } = {}) => {
      if (destroyed || reducedMotion.matches || document.hidden) return;
      const slot = waves[waveCursor % waves.length];
      waveCursor = (waveCursor + 1) % waves.length;
      slot.active = true;
      slot.ox = typeof x === "number" ? x : dialX;
      slot.oy = typeof y === "number" ? y : dialY;
      slot.age = 0;
      slot.dur = duration;
      slot.strength = strength;
      slot.col = hexToRgbVec(color || "#dfb053");
      if (!raf) {
        lastMs = null;
        lastTickMs = 0;
        raf = requestAnimationFrame(tick);
      }
    };

    let ro = null;

    const resize = () => {
      const rect = canvas.getBoundingClientRect();
      if (!rect.width || !rect.height) return;
      // Low-compute resolution scale (0.85x CSS px): smooth fluted glass stays crisp with ~3x fewer fragments
      const scale = Math.min(window.devicePixelRatio || 1, 0.85);
      const width = Math.max(1, Math.round(rect.width * scale));
      const height = Math.max(1, Math.round(rect.height * scale));
      if (canvas.width !== width || canvas.height !== height) {
        canvas.width = width;
        canvas.height = height;
        gl.viewport(0, 0, width, height);
        gl.uniform2f(uRes, width, height);
        gl.uniform1f(uFlutes, rect.width < 860 ? 7.0 : 9.2);
        gl.uniform1f(uAngle, (26 * Math.PI) / 180);
      }
      const dialEl = dialRef?.current || null;
      if (ro && dialEl !== observedDialEl) {
        if (observedDialEl) {
          try { ro.unobserve(observedDialEl); } catch {}
        }
        if (dialEl) ro.observe(dialEl);
        observedDialEl = dialEl;
      }
      const dial = dialEl?.getBoundingClientRect?.();
      if (dial && dial.width > 0) {
        dialX = (dial.left + dial.width / 2 - rect.left) / rect.width;
        dialY = 1 - (dial.top + dial.height / 2 - rect.top) / rect.height;
        gl.uniform3f(uDial, dialX, dialY, dial.width / (2 * rect.height));
      } else {
        gl.uniform3f(uDial, dialX, dialY, 0.22);
      }
      const panelEl = panelRef?.current || null;
      if (ro && panelEl !== observedPanelEl) {
        if (observedPanelEl) {
          try { ro.unobserve(observedPanelEl); } catch {}
        }
        if (panelEl) ro.observe(panelEl);
        observedPanelEl = panelEl;
      }
      const panel = panelEl?.getBoundingClientRect?.();
      if (panel && panel.width > 0 && panel.height > 0) {
        const px0 = (panel.left - rect.left) / rect.width;
        const py0 = 1 - (panel.bottom - rect.top) / rect.height;
        const pw = panel.width / rect.width;
        const ph = panel.height / rect.height;
        gl.uniform4f(uPanel, px0, py0, pw, ph);
      } else {
        gl.uniform4f(uPanel, 0, 0, 0, 0);
      }
    };

    syncDialRef.current = () => {
      if (destroyed) return;
      resize();
      if (!raf) drawFrame(performance.now());
    };

    const emitEcoTelemetry = (ms, drawDtMs, ramping) => {
      if (!(drawDtMs > 1 && drawDtMs < 95)) return;
      if (ecoWarmup > 0) {
        ecoWarmup -= 1;
        return;
      }
      ecoSamples[ecoSampleCursor] = drawDtMs;
      ecoSampleCursor = (ecoSampleCursor + 1) % ecoSamples.length;
      if (ecoSampleCount < ecoSamples.length) ecoSampleCount += 1;
      const emitEvery = ramping ? 220 : 650;
      if (ecoSampleCount < 3 || ms - lastEcoEmitMs < emitEvery) return;
      lastEcoEmitMs = ms;
      let sum = 0;
      for (let i = 0; i < ecoSampleCount; i += 1) sum += ecoSamples[i];
      const avgDt = sum / ecoSampleCount;
      const fps = Math.max(1, Math.min(999, Math.round(1000 / Math.max(1, avgDt))));
      window.dispatchEvent(
        new CustomEvent("localmcp:optical-fps", {
          detail: { fps, ms: avgDt, eco: true, ramping },
        })
      );
    };

    const drawFrame = (ms, reportEco = false, ramping = false) => {
      if (destroyed) return;
      const still = reducedMotion.matches;
      const drawDtMs = lastMs === null ? 0 : Math.min(100, Math.max(0, ms - lastMs));
      const dt = drawDtMs * 0.001;
      lastMs = ms;
      lastDrawMs = ms;
      if (!still) elapsed += dt * currentSpeed;

      const tx = pointer?.x ?? 0.62 + Math.sin(elapsed * 0.26) * 0.10;
      const ty = pointer?.y ?? 0.54 + Math.cos(elapsed * 0.20) * 0.08;
      const follow = still ? 1 : 1 - Math.exp(-dt * 4.5);
      px += (tx - px) * follow;
      py += (ty - py) * follow;
      currentDark += (targetDarkRef.current - currentDark) * (still ? 1 : 1 - Math.exp(-dt * 10));
      currentEnergy += (targetEnergyRef.current - currentEnergy) * (still ? 1 : 1 - Math.exp(-dt * 5));
      currentConnected += (targetConnectedRef.current - currentConnected) * (still ? 1 : 1 - Math.exp(-dt * 4.5));
      currentSubtle += (targetSubtleRef.current - currentSubtle) * (still ? 1 : 1 - Math.exp(-dt * 7.5));

      for (let i = 0; i < waves.length; i += 1) {
        const w = waves[i];
        if (w.active) {
          w.age += dt;
          if (w.age >= w.dur) {
            w.active = false;
            w.strength = 0;
          }
        }
        const progress = w.active ? Math.min(1, w.age / w.dur) : 0;
        gl.uniform4f(uWaves[i], w.ox, w.oy, progress, w.active ? w.strength : 0);
        gl.uniform3f(uWaveCols[i], w.col[0], w.col[1], w.col[2]);
      }

      gl.uniform1f(uTime, still ? 12.0 : elapsed);
      gl.uniform2f(uPointer, px, py);
      gl.uniform1f(uDark, currentDark);
      gl.uniform1f(uEnergy, currentEnergy);
      gl.uniform1f(uConnected, currentConnected);
      gl.uniform1f(uSubtle, currentSubtle);
      gl.drawArrays(gl.TRIANGLES, 0, 3);
      if (!canvas.classList.contains("is-ready")) canvas.classList.add("is-ready");
      if (reportEco && drawDtMs > 0) emitEcoTelemetry(ms, drawDtMs, ramping);
    };

    const tick = (ms) => {
      raf = 0;
      if (destroyed) return;
      const wavesLive = hasActiveWaves() && !document.hidden;
      if (paused && !wavesLive) return;

      const rawDtMs = lastTickMs > 0 ? Math.min(100, Math.max(0, ms - lastTickMs)) : 16.667;
      lastTickMs = ms;
      if (rawDtMs >= 3.5 && rawDtMs <= 24) {
        nativeFrameMs += (rawDtMs - nativeFrameMs) * 0.12;
      }
      const rawDt = rawDtMs * 0.001;

      const settling =
        Math.abs(targetDarkRef.current - currentDark) > 0.003 ||
        Math.abs(targetEnergyRef.current - currentEnergy) > 0.005 ||
        Math.abs(targetConnectedRef.current - currentConnected) > 0.005 ||
        Math.abs(targetSubtleRef.current - currentSubtle) > 0.004;

      // Once settled on any secondary tab (subtle === 1), freeze the canvas as a crisp static frame (0% GPU!)
      const frozenOnSecondary = targetSubtleRef.current > 0.5 && !settling && !wavesLive;
      if (frozenOnSecondary) {
        drawFrame(ms);
        return;
      }

      // Smooth frame-rate ramp: focused 01 runs at native refresh; unfocused 01 glides smoothly down to 30 FPS
      const ecoActive = unfocused && !paused && targetSubtleRef.current < 0.5;
      const baseFocusedInterval = isSoftwareGl ? SOFTWARE_MIN_INTERVAL_MS : 0;
      const targetIntervalMs = ecoActive ? Math.max(ECO_INTERVAL_MS, baseFocusedInterval) : baseFocusedInterval;
      const targetSpeed = ecoActive ? 0.82 : 1.0;
      const intervalRate = targetIntervalMs > currentIntervalMs ? 2.1 : 9.0;
      const speedRate = targetSpeed < currentSpeed ? 2.1 : 8.0;
      currentIntervalMs += (targetIntervalMs - currentIntervalMs) * (1 - Math.exp(-rawDt * intervalRate));
      if (!ecoActive && currentIntervalMs < 1.0) currentIntervalMs = 0;
      currentSpeed += (targetSpeed - currentSpeed) * (1 - Math.exp(-rawDt * speedRate));
      const ramping = ecoActive && Math.abs(ECO_INTERVAL_MS - currentIntervalMs) > 1.2;

      // Phase-locked VSync threshold avoids 3:2 micro-judder on 60/120/144Hz monitors
      const effectiveInterval = currentIntervalMs > 1.0 ? Math.max(0, currentIntervalMs - nativeFrameMs * 0.45) : 0;

      if (!lastDrawMs || ms - lastDrawMs >= effectiveInterval) {
        drawFrame(ms, ecoActive, ramping);
      }
      if ((!paused && (!reducedMotion.matches || settling)) || hasActiveWaves()) {
        raf = requestAnimationFrame(tick);
      }
    };

    const wake = () => {
      if (destroyed) return;
      if (paused && !hasActiveWaves()) return;
      if (reducedMotion.matches) {
        drawFrame(performance.now());
        return;
      }
      if (!raf) {
        lastMs = null;
        lastTickMs = 0;
        raf = requestAnimationFrame(tick);
      }
    };
    wakeRef.current = wake;

    const onPointerMove = (e) => {
      if (paused || unfocused || reducedMotion.matches || targetSubtleRef.current > 0.5) return;
      const rect = canvas.getBoundingClientRect();
      if (!rect.width || !rect.height) return;
      const x = (e.clientX - rect.left) / rect.width;
      const y = 1 - (e.clientY - rect.top) / rect.height;
      pointer = x >= 0 && x <= 1 && y >= 0 && y <= 1 ? { x, y } : null;
    };

    const onPointerLeave = () => {
      pointer = null;
    };

    const onPointerDown = (e) => {
      if (paused || reducedMotion.matches || targetSubtleRef.current > 0.5) return;
      const target = e.target;
      if (target && target.closest && target.closest(".hg-panel, .hg-rail, .win-dragbar, button:not(.hg-core-disc)")) {
        return;
      }
      const rect = canvas.getBoundingClientRect();
      if (!rect.width || !rect.height) return;
      const x = (e.clientX - rect.left) / rect.width;
      const y = 1 - (e.clientY - rect.top) / rect.height;
      spawnWave({ x, y, color: "#dfb053", strength: 0.72, duration: 1.45 });
    };

    const onOpticalPulse = (e) => {
      const detail = e?.detail || {};
      const kind = String(detail.kind || "read");
      const defaultColor =
        kind === "error"
          ? "#e55353"
          : kind === "agent"
          ? "#a78bfa"
          : kind === "write"
          ? "#fba648"
          : "#3fb984";
      spawnWave({
        x: typeof detail.x === "number" ? detail.x : dialX,
        y: typeof detail.y === "number" ? detail.y : dialY,
        color: detail.color || defaultColor,
        strength: kind === "agent" ? 1.15 : kind === "error" ? 1.1 : 0.92,
        duration: kind === "agent" ? 1.95 : 1.7,
      });
    };

    const onPerfPause = (e) => {
      const nextPaused = Boolean(e?.detail?.paused);
      const nextUnfocused = Boolean(e?.detail?.unfocused);
      const enteringEco = nextUnfocused && !unfocused;
      paused = nextPaused;
      unfocused = nextUnfocused;
      if (unfocused) {
        pointer = null;
      }
      if (paused && !hasActiveWaves() && raf) {
        cancelAnimationFrame(raf);
        raf = 0;
        lastMs = null;
        lastTickMs = 0;
      } else if (!paused) {
        if (enteringEco) {
          if (currentIntervalMs < nativeFrameMs) currentIntervalMs = nativeFrameMs;
          ecoSampleCount = 0;
          ecoSampleCursor = 0;
          ecoWarmup = 2;
          lastEcoEmitMs = 0;
        }
        wake();
      }
    };

    const onResize = () => {
      resize();
      if (!raf) drawFrame(performance.now());
    };

    const onMotionChange = () => {
      if (reducedMotion.matches) {
        if (raf) {
          cancelAnimationFrame(raf);
          raf = 0;
        }
        drawFrame(performance.now());
      } else {
        wake();
      }
    };

    if (typeof ResizeObserver !== "undefined") {
      ro = new ResizeObserver(onResize);
      ro.observe(canvas);
    }
    resize();
    drawFrame(performance.now());

    window.addEventListener("resize", onResize, { passive: true });
    window.addEventListener("pointermove", onPointerMove, { passive: true });
    window.addEventListener("pointerleave", onPointerLeave, { passive: true });
    window.addEventListener("pointerdown", onPointerDown, { passive: true });
    window.addEventListener("localmcp:optical-pulse", onOpticalPulse);
    window.addEventListener("localmcp:perf-pause", onPerfPause);
    reducedMotion.addEventListener?.("change", onMotionChange);

    if (!paused && !reducedMotion.matches) {
      raf = requestAnimationFrame(tick);
    }

    return () => {
      destroyed = true;
      wakeRef.current = null;
      syncDialRef.current = null;
      if (raf) cancelAnimationFrame(raf);
      ro?.disconnect();
      window.removeEventListener("resize", onResize);
      window.removeEventListener("pointermove", onPointerMove);
      window.removeEventListener("pointerleave", onPointerLeave);
      window.removeEventListener("pointerdown", onPointerDown);
      window.removeEventListener("localmcp:optical-pulse", onOpticalPulse);
      window.removeEventListener("localmcp:perf-pause", onPerfPause);
      reducedMotion.removeEventListener?.("change", onMotionChange);
      try {
        gl.deleteBuffer(buf);
        gl.deleteProgram(prog);
        gl.deleteShader(vs);
        gl.deleteShader(fs);
      } catch {}
    };
  }, [dialRef, panelRef]);

  return <canvas ref={canvasRef} className="hg-stage-shader" aria-hidden="true" />;
}
