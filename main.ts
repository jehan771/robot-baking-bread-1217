// Proud Little Baker — a tiny flour-dusted kitchen robot hoisting a
// hilariously lopsided sourdough loaf overhead like a trophy.
// Fully programmatic rasterizer: no dependencies, no embedded image,
// no network. Supersampled vector-style shapes are painted into a
// pixel buffer, downscaled, and encoded as a 1024x1024 PNG written
// to /output/entry.png. Deterministic: same bytes on every run.
import { deflateSync } from "node:zlib";
import { mkdirSync, writeFileSync } from "node:fs";

const W = 1024;
const SS = 2; // supersampling factor for antialiased edges
const S = W * SS;
const buf = new Uint8ClampedArray(S * S * 4);

// ---------- colour helpers ----------
function rgb(hex) {
  const n = parseInt(hex.slice(1), 16);
  return [(n >> 16) & 255, (n >> 8) & 255, n & 255];
}
function mix(a, b, t) {
  return [
    a[0] + (b[0] - a[0]) * t,
    a[1] + (b[1] - a[1]) * t,
    a[2] + (b[2] - a[2]) * t,
  ];
}
// A fill is a hex string, [topHex, bottomHex, y0, y1] for a vertical
// gradient, or a function (x, y) -> [r, g, b, alpha].
function asFill(fill) {
  if (typeof fill === "function") return fill;
  if (Array.isArray(fill)) {
    const top = rgb(fill[0]);
    const bot = rgb(fill[1]);
    const y0 = fill[2];
    const y1 = fill[3];
    return (x, y) => {
      const t = Math.min(1, Math.max(0, (y - y0) / (y1 - y0)));
      const c = mix(top, bot, t);
      return [c[0], c[1], c[2], 1];
    };
  }
  const c = rgb(fill);
  return () => [c[0], c[1], c[2], 1];
}
function blend(px, py, r, g, b, a) {
  if (a <= 0) return;
  if (a > 1) a = 1;
  const i = (py * S + px) * 4;
  const ia = 1 - a;
  buf[i] = r * a + buf[i] * ia;
  buf[i + 1] = g * a + buf[i + 1] * ia;
  buf[i + 2] = b * a + buf[i + 2] * ia;
  buf[i + 3] = 255;
}

// ---------- generic SDF painter ----------
// sdf(x, y) < 0 inside the shape, in 1024-space units. The outline
// band is centred on the edge: fill inside -ow/2, outline to +ow/2.
function paint(x0, y0, x1, y1, sdf, fill, ow, ocolor) {
  const f = asFill(fill);
  const oc = ocolor ? rgb(ocolor) : null;
  const half = ow / 2;
  const px0 = Math.max(0, Math.floor(x0 * SS));
  const py0 = Math.max(0, Math.floor(y0 * SS));
  const px1 = Math.min(S - 1, Math.ceil(x1 * SS));
  const py1 = Math.min(S - 1, Math.ceil(y1 * SS));
  for (let py = py0; py <= py1; py++) {
    const y = (py + 0.5) / SS;
    for (let px = px0; px <= px1; px++) {
      const x = (px + 0.5) / SS;
      const d = sdf(x, y);
      if (d > half + 1) continue;
      if (oc && ow > 0) {
        const cov = Math.min(1, Math.max(0, 0.5 - (d - half) * SS));
        if (cov > 0) blend(px, py, oc[0], oc[1], oc[2], cov);
      }
      const covIn = Math.min(1, Math.max(0, 0.5 - (d + half) * SS));
      if (covIn > 0) {
        const c = f(x, y);
        blend(px, py, c[0], c[1], c[2], covIn * c[3]);
      }
    }
  }
}
function bboxOf(pts, pad) {
  let x0 = 1e9, y0 = 1e9, x1 = -1e9, y1 = -1e9;
  for (const p of pts) {
    x0 = Math.min(x0, p[0]); y0 = Math.min(y0, p[1]);
    x1 = Math.max(x1, p[0]); y1 = Math.max(y1, p[1]);
  }
  return [x0 - pad, y0 - pad, x1 + pad, y1 + pad];
}
function rot(x, y, cx, cy, deg) {
  const a = (-deg * Math.PI) / 180;
  const dx = x - cx;
  const dy = y - cy;
  return [dx * Math.cos(a) - dy * Math.sin(a), dx * Math.sin(a) + dy * Math.cos(a)];
}

// ---------- shape primitives (each returns its SDF) ----------
function ellipse(cx, cy, rx, ry, fill, ow = 0, ocolor = null, deg = 0) {
  const sdf = (x, y) => {
    const p = deg ? rot(x, y, cx, cy, deg) : [x - cx, y - cy];
    const k = Math.hypot(p[0] / rx, p[1] / ry);
    return (k - 1) * Math.min(rx, ry);
  };
  const r = Math.max(rx, ry) + ow + 2;
  paint(cx - r, cy - r, cx + r, cy + r, sdf, fill, ow, ocolor);
  return sdf;
}
function rrect(cx, cy, w, h, rad, fill, ow = 0, ocolor = null, deg = 0) {
  const sdf = (x, y) => {
    const p = deg ? rot(x, y, cx, cy, deg) : [x - cx, y - cy];
    const qx = Math.abs(p[0]) - (w / 2 - rad);
    const qy = Math.abs(p[1]) - (h / 2 - rad);
    const ax = Math.max(qx, 0);
    const ay = Math.max(qy, 0);
    return Math.hypot(ax, ay) + Math.min(Math.max(qx, qy), 0) - rad;
  };
  const r = Math.hypot(w, h) / 2 + ow + 2;
  paint(cx - r, cy - r, cx + r, cy + r, sdf, fill, ow, ocolor);
  return sdf;
}
function segDist(x, y, a, b) {
  const vx = b[0] - a[0];
  const vy = b[1] - a[1];
  const len2 = vx * vx + vy * vy || 1;
  let t = ((x - a[0]) * vx + (y - a[1]) * vy) / len2;
  t = Math.min(1, Math.max(0, t));
  return Math.hypot(x - (a[0] + vx * t), y - (a[1] + vy * t));
}
function capsule(a, b, rad, fill, ow = 0, ocolor = null) {
  const sdf = (x, y) => segDist(x, y, a, b) - rad;
  const bb = bboxOf([a, b], rad + ow + 2);
  paint(bb[0], bb[1], bb[2], bb[3], sdf, fill, ow, ocolor);
  return sdf;
}
function polySdf(pts) {
  return (x, y) => {
    let inside = false;
    let dmin = 1e9;
    for (let i = 0, j = pts.length - 1; i < pts.length; j = i++) {
      const a = pts[j];
      const b = pts[i];
      if ((a[1] > y) !== (b[1] > y)) {
        const xi = a[0] + ((y - a[1]) / (b[1] - a[1])) * (b[0] - a[0]);
        if (x < xi) inside = !inside;
      }
      const d = segDist(x, y, a, b);
      if (d < dmin) dmin = d;
    }
    return inside ? -dmin : dmin;
  };
}
function polygon(pts, fill, ow = 0, ocolor = null) {
  const sdf = polySdf(pts);
  const bb = bboxOf(pts, ow + 2);
  paint(bb[0], bb[1], bb[2], bb[3], sdf, fill, ow, ocolor);
  return sdf;
}
// Closed Catmull-Rom spline through the control points, sampled into
// a smooth polygon — the workhorse for organic blobs (loaf, hat…).
function smooth(pts, fill, ow = 0, ocolor = null, per = 14) {
  const out = [];
  const n = pts.length;
  for (let i = 0; i < n; i++) {
    const p0 = pts[(i - 1 + n) % n];
    const p1 = pts[i];
    const p2 = pts[(i + 1) % n];
    const p3 = pts[(i + 2) % n];
    for (let s = 0; s < per; s++) {
      const t = s / per;
      const t2 = t * t;
      const t3 = t2 * t;
      out.push([
        0.5 * (2 * p1[0] + (-p0[0] + p2[0]) * t +
          (2 * p0[0] - 5 * p1[0] + 4 * p2[0] - p3[0]) * t2 +
          (-p0[0] + 3 * p1[0] - 3 * p2[0] + p3[0]) * t3),
        0.5 * (2 * p1[1] + (-p0[1] + p2[1]) * t +
          (2 * p0[1] - 5 * p1[1] + 4 * p2[1] - p3[1]) * t2 +
          (-p0[1] + 3 * p1[1] - 3 * p2[1] + p3[1]) * t3),
      ]);
    }
  }
  return polygon(out, fill, ow, ocolor);
}
// Open polyline stroke with round caps and joins.
function stroke(pts, width, color, alpha = 1) {
  const sdf = (x, y) => {
    let d = 1e9;
    for (let i = 0; i < pts.length - 1; i++) {
      d = Math.min(d, segDist(x, y, pts[i], pts[i + 1]));
    }
    return d - width / 2;
  };
  const c = rgb(color);
  const bb = bboxOf(pts, width / 2 + 2);
  paint(bb[0], bb[1], bb[2], bb[3], sdf,
    () => [c[0], c[1], c[2], alpha], 0, null);
  return sdf;
}
function arcPts(cx, cy, rx, ry, a0, a1, n = 24) {
  const pts = [];
  for (let i = 0; i <= n; i++) {
    const a = ((a0 + ((a1 - a0) * i) / n) * Math.PI) / 180;
    pts.push([cx + rx * Math.cos(a), cy + ry * Math.sin(a)]);
  }
  return pts;
}
// Soft radial glow / shadow blob with quadratic falloff.
function softBlob(cx, cy, rx, ry, color, maxA) {
  const c = rgb(color);
  const px0 = Math.max(0, Math.floor((cx - rx) * SS));
  const py0 = Math.max(0, Math.floor((cy - ry) * SS));
  const px1 = Math.min(S - 1, Math.ceil((cx + rx) * SS));
  const py1 = Math.min(S - 1, Math.ceil((cy + ry) * SS));
  for (let py = py0; py <= py1; py++) {
    const y = (py + 0.5) / SS;
    for (let px = px0; px <= px1; px++) {
      const x = (px + 0.5) / SS;
      const k2 = ((x - cx) / rx) ** 2 + ((y - cy) / ry) ** 2;
      if (k2 >= 1) continue;
      const fall = 1 - k2;
      blend(px, py, c[0], c[1], c[2], maxA * fall * fall);
    }
  }
}
// Deterministic PRNG so speckles and flour dust never move.
let seed = 20261217;
function rand() {
  seed = (seed * 1664525 + 1013904223) >>> 0;
  return seed / 4294967296;
}
function scatter(sdf, bb, count, color, rMin, rMax, alpha) {
  const c = rgb(color);
  let placed = 0;
  let guard = count * 40;
  while (placed < count && guard-- > 0) {
    const x = bb[0] + rand() * (bb[2] - bb[0]);
    const y = bb[1] + rand() * (bb[3] - bb[1]);
    if (sdf && sdf(x, y) > -6) continue;
    const r = rMin + rand() * (rMax - rMin);
    ellipse(x, y, r, r * (0.7 + rand() * 0.5),
      () => [c[0], c[1], c[2], alpha * (0.5 + rand() * 0.5)]);
    placed++;
  }
}
function sparkle(cx, cy, r, color) {
  const pts = [];
  for (let i = 0; i < 8; i++) {
    const a = (i * Math.PI) / 4 - Math.PI / 2;
    const rad = i % 2 === 0 ? r : r * 0.32;
    pts.push([cx + rad * Math.cos(a), cy + rad * Math.sin(a)]);
  }
  polygon(pts, color);
}

// ---------- palette ----------
const INK = "#17323b";      // deep teal-navy outline
const CREAM = "#fff6e8";
const ORANGE = "#f5823c";
const CORAL = "#e4573d";

// ---------- background: teal tiled kitchen wall ----------
{
  const top = rgb("#0c3a42");
  const bot = rgb("#1a6a72");
  for (let py = 0; py < S; py++) {
    const t = py / S;
    const c = mix(top, bot, t);
    // gentle vignette darkening toward the corners
    for (let px = 0; px < S; px++) {
      const dx = px / S - 0.5;
      const dy = py / S - 0.42;
      const v = 1 - 0.34 * Math.min(1, (dx * dx + dy * dy) * 2.4);
      const i = (py * S + px) * 4;
      buf[i] = c[0] * v;
      buf[i + 1] = c[1] * v;
      buf[i + 2] = c[2] * v;
      buf[i + 3] = 255;
    }
  }
  // faint wall tiles
  for (let gx = 128; gx < W; gx += 128) {
    stroke([[gx, 0], [gx, 824]], 2, "#ffffff", 0.07);
  }
  for (let gy = 128; gy < 824; gy += 128) {
    stroke([[0, gy], [W, gy]], 2, "#ffffff", 0.07);
  }
  // warm halo behind the hero so the silhouette pops
  softBlob(512, 520, 430, 470, "#ffd9a0", 0.30);
  softBlob(512, 470, 300, 340, "#ffe9c4", 0.22);
}

// ---------- pendant lamps ----------
function lamp(cx) {
  softBlob(cx, 150, 150, 150, "#ffb066", 0.35);
  stroke([[cx, 0], [cx, 78]], 5, INK);
  // dome shade
  smooth(
    [[cx - 66, 150], [cx - 58, 104], [cx - 26, 80], [cx, 76],
     [cx + 30, 82], [cx + 58, 106], [cx + 66, 150],
     [cx + 30, 158], [cx - 30, 158]],
    ["#f0764a", "#d84f30", 76, 158], 5, INK);
  ellipse(cx, 158, 24, 24, "#ffd98c", 4, INK);
  ellipse(cx - 7, 150, 8, 8, "#fff3d0");
}
lamp(128);
lamp(896);

// ---------- shelves with jars ----------
function jar(cx, baseY, w, h, body) {
  rrect(cx, baseY - h / 2, w, h, 9, body, 4, INK);
  rrect(cx, baseY - h - 5, w * 0.72, 13, 5, "#8a5a3b", 4, INK);
  rrect(cx - w * 0.22, baseY - h / 2, w * 0.2, h * 0.62, 6,
    () => [255, 255, 255, 0.35]);
}
function shelf(x0, x1, y) {
  rrect((x0 + x1) / 2, y + 8, x1 - x0, 17, 7, "#7c4a2d", 4, INK);
}
jar(70, 332, 42, 66, "#e8dcc8");
jar(120, 332, 34, 50, "#c97e5a");
jar(172, 332, 40, 74, "#a8c8bd");
shelf(34, 214, 332);
jar(858, 332, 40, 62, "#e8dcc8");
jar(906, 332, 32, 48, "#c97e5a");
jar(958, 332, 42, 76, "#a8c8bd");
shelf(822, 994, 332);

// hanging pan (left) and whisk (right), kept quiet at the edges
stroke([[104, 388], [104, 438]], 9, INK);
ellipse(104, 482, 48, 48, "#2c4a52", 6, INK);
ellipse(104, 482, 33, 33, "#46626a");
ellipse(92, 468, 12, 9, () => [255, 255, 255, 0.18], 0, null, -30);
capsule([922, 390], [922, 446], 7, "#8a5a3b", 3, INK);
stroke([[922, 446], [894, 524]], 5, "#cfd8d4");
stroke([[922, 446], [922, 528]], 5, "#cfd8d4");
stroke([[922, 446], [950, 524]], 5, "#cfd8d4");

// ---------- wooden counter ----------
{
  const top = rgb("#b06a38");
  const bot = rgb("#7e4522");
  for (let py = Math.floor(820 * SS); py < S; py++) {
    const t = (py / SS - 820) / 204;
    const c = mix(top, bot, Math.min(1, t));
    for (let px = 0; px < S; px++) {
      const i = (py * S + px) * 4;
      buf[i] = c[0]; buf[i + 1] = c[1]; buf[i + 2] = c[2]; buf[i + 3] = 255;
    }
  }
  stroke([[0, 822], [W, 822]], 5, "#5e3319");
  stroke([[0, 832], [W, 832]], 10, "#ffffff", 0.10);
  for (const gy of [892, 958]) {
    stroke([[0, gy], [W, gy]], 3, "#5e3319", 0.45);
  }
  for (const gx of [150, 420, 700, 940]) {
    stroke([[gx, 824], [gx - 26, 1024]], 3, "#5e3319", 0.35);
  }
  // soft contact shadow where the robot stands
  softBlob(512, 892, 210, 34, "#3d1e0c", 0.42);
}

// ---------- steam curls above the loaf ----------
function steam(cx, cy, scale) {
  const pts = [];
  for (let i = 0; i <= 28; i++) {
    const t = i / 28;
    pts.push([
      cx + Math.sin(t * Math.PI * 2.1) * 17 * scale,
      cy - t * 96 * scale,
    ]);
  }
  stroke(pts, 15 * scale, "#eaf6f2", 0.16);
  stroke(pts, 7 * scale, "#ffffff", 0.16);
}
steam(288, 118, 1);
steam(664, 104, 0.9);

// ---------- the hilariously lopsided sourdough loaf ----------
// Ballooned dome on the left, sagging droopy point on the right —
// one clean comic silhouette, hoisted like a trophy.
const loafSdf = smooth(
  [[214, 348], [196, 268], [238, 186], [330, 122], [452, 94],
   [572, 104], [678, 148], [776, 222], [858, 312], [886, 384],
   [838, 440], [754, 446], [664, 424], [548, 438], [428, 430],
   [316, 420], [244, 396]],
  (x, y) => {
    // golden crust: pale gold on top, deep amber underneath,
    // with a warm blush toward the droopy right end
    const t = Math.min(1, Math.max(0, (y - 92) / 352));
    let c = mix(rgb("#eda855"), rgb("#a85a24"), t * t * 0.9 + t * 0.1);
    const blush = Math.min(1, Math.max(0, (x - 600) / 300));
    c = mix(c, rgb("#93481c"), blush * 0.35 * t);
    return [c[0], c[1], c[2], 1];
  },
  7, "#5b2f16", 16);
// baked-on flour dusting and crust speckles
scatter(loafSdf, [220, 110, 870, 430], 130, "#7c3f16", 1.6, 4.2, 0.5);
scatter(loafSdf, [230, 110, 760, 330], 46, "#ffe3b0", 1.4, 3.4, 0.55);
// glossy highlight sweeping over the dome
ellipse(392, 176, 168, 52, () => [255, 240, 210, 0.20], 0, null, -13);
ellipse(340, 158, 92, 30, () => [255, 248, 226, 0.22], 0, null, -13);
// leaf scoring slashes: dark cut shadow, then pale opened crumb
function slash(cx, cy, len, deg) {
  ellipse(cx + 3, cy + 9, len / 2, 15, "#7c3f16", 0, null, deg);
  ellipse(cx, cy, len / 2, 14, ["#fff3da", "#f3d9ae", cy - 14, cy + 14],
    0, null, deg);
  ellipse(cx - len * 0.16, cy - 3, len / 4.4, 6,
    () => [255, 252, 240, 0.8], 0, null, deg);
}
slash(330, 252, 138, -24);
slash(486, 214, 156, -17);
slash(618, 244, 128, -9);
slash(730, 308, 102, 4);

// ---------- the tiny earnest robot ----------
// Arms first, bent at orange elbows outside the head, straining up.
const armFill = ["#ffffff", "#d9e6e2", 470, 720];
capsule([404, 716], [300, 634], 34, armFill, 7, INK);
capsule([300, 634], [318, 472], 34, armFill, 7, INK);
capsule([620, 716], [724, 634], 34, armFill, 7, INK);
capsule([724, 634], [706, 472], 34, armFill, 7, INK);
for (const ex of [300, 724]) {
  ellipse(ex, 634, 32, 32, ["#ffa04f", "#ef6c2a", 602, 666], 6, INK);
  ellipse(ex, 634, 14, 14, "#ffd9a8", 4, INK);
}
// stubby body
rrect(512, 782, 262, 198, 60, ["#ffffff", "#dce8e4", 683, 881], 7, INK);
// apron: cream bib melting into coral, with pinstripes and a pocket
rrect(512, 790, 204, 152, 36, (x, y) => {
  const c = y < 752
    ? mix(rgb("#fff3da"), rgb("#ffd9ae"), (y - 714) / 38)
    : mix(rgb("#f0764a"), rgb("#d84f30"), (y - 752) / 114);
  return [c[0], c[1], c[2], 1];
}, 6, INK);
for (const sx of [458, 512, 566]) {
  stroke([[sx, 758], [sx, 852]], 7, "#ffffff", 0.32);
}
rrect(512, 816, 74, 54, 13, CREAM, 5, INK);
ellipse(512, 822, 24, 15, "#ffffff"); // flour heaped in the pocket
// teal neckerchief
polygon([[466, 692], [558, 692], [512, 738]], "#15919b", 5, INK);
ellipse(512, 700, 13, 11, "#0f6a72", 4, INK);
// ear caps peeking out beside the head
ellipse(346, 594, 27, 42, ["#ffa04f", "#ef6c2a", 552, 636], 6, INK);
ellipse(678, 594, 27, 42, ["#ffa04f", "#ef6c2a", 552, 636], 6, INK);
ellipse(346, 594, 12, 22, "#ffd9a8");
ellipse(678, 594, 12, 22, "#ffd9a8");
// big rounded head
rrect(512, 580, 324, 248, 74, ["#ffffff", "#dde9e5", 456, 704], 7, INK);
softBlob(430, 510, 130, 60, "#ffffff", 0.5); // sheen on the shell
// dark face screen
rrect(512, 584, 240, 170, 60, ["#14384a", "#081e2a", 499, 669], 5, "#0a2530");
// starry eyes gazing up at the loaf in wonder
for (const ex of [460, 564]) {
  ellipse(ex, 568, 35, 43, ["#8ff4e8", "#17b3c2", 525, 611]);
  ellipse(ex, 556, 18, 25, "#0b2b3a");       // pupil, looking up
  ellipse(ex - 6, 544, 7, 7, "#ffffff");     // catchlight
  sparkle(ex + 9, 560, 11, "#ffffff");       // star sparkle
  stroke(arcPts(ex, 544, 40, 28, 195, 338), 10, "#2fd4cf"); // brow
}
// rosy cheeks
ellipse(422, 620, 27, 16, () => [232, 122, 84, 0.85]);
ellipse(602, 620, 27, 16, () => [232, 122, 84, 0.85]);
// huge proud open grin with teeth and tongue
smooth([[456, 600], [568, 600], [556, 642], [512, 664], [468, 642]],
  ["#8a3524", "#6e2718", 600, 664], 5, INK);
ellipse(512, 646, 34, 16, CORAL);
smooth([[470, 602], [554, 602], [546, 620], [512, 626], [478, 620]],
  "#ffffff");

// chef hat, knocked askew by the effort, flopped over one side
const hatFill = ["#ffffff", "#e3edea", 372, 500];
ellipse(364, 442, 54, 46, hatFill, 5, "#7fa3a0");
ellipse(414, 416, 60, 54, hatFill, 5, "#7fa3a0");
ellipse(462, 446, 48, 40, hatFill, 5, "#7fa3a0");
ellipse(412, 458, 68, 40, hatFill, 5, "#7fa3a0");
stroke(arcPts(414, 430, 30, 34, 250, 330), 5, "#b9cfca");
stroke(arcPts(368, 452, 24, 26, 240, 320), 5, "#b9cfca");
rrect(406, 490, 154, 46, 21, ["#ffffff", "#e8f0ee", 467, 513],
  6, "#7fa3a0", -7);

// orange mitten hands gripping the loaf from underneath
for (const hx of [318, 702]) {
  ellipse(hx, 464, 43, 43, ["#ffa04f", "#ef6c2a", 421, 507], 7, INK);
  for (const fx of [-20, 0, 20]) {
    stroke([[hx + fx, 428], [hx + fx, 452]], 5, "#b44a1e", 0.65);
  }
  ellipse(hx - 14, 448, 13, 9, () => [255, 255, 255, 0.55], 0, null, -20);
}

// little red shoes planted wide under the weight
for (const fx of [450, 578]) {
  ellipse(fx, 888, 60, 31, ["#f0764a", "#d8402a", 857, 919], 6, INK);
  ellipse(fx + 26, 882, 20, 15, "#ffffff", 4, INK);
  ellipse(fx - 18, 872, 18, 9, () => [255, 255, 255, 0.75], 0, null, -12);
}

// ---------- counter props ----------
// flour bowl with a wooden spoon, bottom left
capsule([240, 810], [294, 722], 11, "#c98a4e", 4, INK);
ellipse(302, 702, 30, 39, ["#e0aa6e", "#c98a4e", 663, 741], 5, INK, 28);
ellipse(302, 702, 18, 26, "#b57a3e", 0, null, 28);
smooth([[82, 838], [264, 838], [244, 904], [198, 930], [142, 930], [100, 902]],
  ["#1b9aa4", "#0f6a72", 838, 930], 6, INK);
ellipse(173, 838, 93, 25, "#0d5a62", 5, INK);
ellipse(148, 816, 54, 28, "#f3ead8");
ellipse(208, 822, 48, 23, "#fff8ec");
ellipse(178, 800, 44, 26, "#ffffff");
ellipse(164, 790, 22, 12, "#ffffff");
// rolling pin resting in a dusting of flour, bottom right
capsule([714, 930], [748, 922], 12, "#8a5a3b", 4, INK);
capsule([912, 888], [946, 880], 12, "#8a5a3b", 4, INK);
capsule([744, 922], [916, 886], 27, ["#eec088", "#d99e5c", 859, 949], 5, INK);
stroke([[770, 908], [892, 880]], 6, "#ffffff", 0.35);

// ---------- flour everywhere: spills, dusting, airborne motes ----------
function spill(cx, cy, rx) {
  smooth(
    [[cx - rx, cy], [cx - rx * 0.4, cy - 13], [cx + rx * 0.35, cy - 11],
     [cx + rx, cy], [cx + rx * 0.4, cy + 10], [cx - rx * 0.45, cy + 11]],
    () => [255, 248, 236, 0.95]);
}
spill(276, 942, 86);
spill(512, 932, 104);
spill(822, 952, 72);
// dusted over hat, face, apron and arms
for (const [fx, fy, fr] of [
  [398, 420, 20], [452, 470, 14], [632, 528, 15], [388, 656, 13],
  [448, 748, 24], [580, 790, 17], [330, 548, 16], [694, 556, 15],
  [512, 690, 12], [610, 664, 12],
]) {
  ellipse(fx, fy, fr, fr * 0.62, () => [255, 252, 244, 0.8], 0, null, -14);
}
scatter(null, [290, 420, 740, 900], 80, "#ffffff", 1.6, 4.4, 0.85);
scatter(null, [120, 300, 920, 820], 36, "#ffffff", 1.2, 2.8, 0.4);
// celebratory sparkles
sparkle(210, 472, 19, "#ffc46b");
sparkle(856, 646, 17, "#ffc46b");
sparkle(158, 652, 14, "#ffc46b");
sparkle(820, 470, 12, "#ffe3a8");

// ---------- downscale + PNG encode ----------
function downscale() {
  const out = new Uint8Array(W * W * 4);
  for (let y = 0; y < W; y++) {
    for (let x = 0; x < W; x++) {
      let r = 0, g = 0, b = 0;
      for (let dy = 0; dy < SS; dy++) {
        for (let dx = 0; dx < SS; dx++) {
          const i = ((y * SS + dy) * S + x * SS + dx) * 4;
          r += buf[i]; g += buf[i + 1]; b += buf[i + 2];
        }
      }
      const o = (y * W + x) * 4;
      const n = SS * SS;
      // gentle 2-bit-per-channel posterise: invisible at this size,
      // but flat areas compress far better
      const q = (v) => Math.min(255, Math.round(v / n / 4) * 4);
      out[o] = q(r);
      out[o + 1] = q(g);
      out[o + 2] = q(b);
      out[o + 3] = 255;
    }
  }
  return out;
}
const crcTable = new Int32Array(256);
for (let n = 0; n < 256; n++) {
  let c = n;
  for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  crcTable[n] = c;
}
function crc32(bytes) {
  let c = -1;
  for (let i = 0; i < bytes.length; i++) {
    c = (c >>> 8) ^ crcTable[(c ^ bytes[i]) & 255];
  }
  return (c ^ -1) >>> 0;
}
function chunk(type, data) {
  const out = new Uint8Array(12 + data.length);
  const view = new DataView(out.buffer);
  view.setUint32(0, data.length);
  for (let i = 0; i < 4; i++) out[4 + i] = type.charCodeAt(i);
  out.set(data, 8);
  view.setUint32(8 + data.length, crc32(out.subarray(4, 8 + data.length)));
  return out;
}
function paeth(a, b, c) {
  const p = a + b - c;
  const pa = Math.abs(p - a);
  const pb = Math.abs(p - b);
  const pc = Math.abs(p - c);
  return pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
}
// Per-row adaptive filtering (the five PNG filters, scored by the
// sum of absolute signed residuals) keeps the file small.
function filterRows(px) {
  const stride = W * 4;
  const out = new Uint8Array((stride + 1) * W);
  const cand = new Uint8Array(stride);
  for (let y = 0; y < W; y++) {
    let bestType = 0;
    let bestScore = Infinity;
    let bestRow = null;
    for (let type = 0; type < 5; type++) {
      let score = 0;
      for (let i = 0; i < stride; i++) {
        const cur = px[y * stride + i];
        const left = i >= 4 ? px[y * stride + i - 4] : 0;
        const up = y > 0 ? px[(y - 1) * stride + i] : 0;
        const upLeft = y > 0 && i >= 4 ? px[(y - 1) * stride + i - 4] : 0;
        let pred = 0;
        if (type === 1) pred = left;
        else if (type === 2) pred = up;
        else if (type === 3) pred = (left + up) >> 1;
        else if (type === 4) pred = paeth(left, up, upLeft);
        const v = (cur - pred) & 255;
        cand[i] = v;
        score += v < 128 ? v : 256 - v;
      }
      if (score < bestScore) {
        bestScore = score;
        bestType = type;
        bestRow = Uint8Array.from(cand);
      }
    }
    out[y * (stride + 1)] = bestType;
    out.set(bestRow, y * (stride + 1) + 1);
  }
  return out;
}
function encodePng(px) {
  const ihdr = new Uint8Array(13);
  const view = new DataView(ihdr.buffer);
  view.setUint32(0, W);
  view.setUint32(4, W);
  ihdr[8] = 8;  // bit depth
  ihdr[9] = 6;  // colour type RGBA
  const idat = deflateSync(filterRows(px), { level: 9 });
  const parts = [
    new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]),
    chunk("IHDR", ihdr),
    chunk("IDAT", idat),
    chunk("IEND", new Uint8Array(0)),
  ];
  const total = parts.reduce((n, p) => n + p.length, 0);
  const png = new Uint8Array(total);
  let off = 0;
  for (const p of parts) {
    png.set(p, off);
    off += p.length;
  }
  return png;
}

mkdirSync("/output", { recursive: true });
writeFileSync("/output/entry.png", encodePng(downscale()));
