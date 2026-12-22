// The mesh gradients behind the product's pictures (assets/mesh/<name>-<light|dark>.webp), one cool family each way, drawn
// the same each time. Light: points of white, ice and blue that melt into one another in OKLab, as sky does. Dark: ink with
// one arc of mist over it, teal where they meet, and the grain of film. Needs ffmpeg with libwebp.
//   node website/mesh.mjs            all of them
//   node website/mesh.mjs pool       one, light and dark
import { execFileSync } from "node:child_process";
import { mkdirSync } from "node:fs";
import { fileURLToPath } from "node:url";

const lin = (c) => (c <= .04045 ? c / 12.92 : ((c + .055) / 1.055) ** 2.4);
const gam = (c) => (c <= .0031308 ? 12.92 * c : 1.055 * c ** (1 / 2.4) - .055);
const lab = (hex) => {
  const [r, g, b] = [1, 3, 5].map((i) => lin(parseInt(hex.slice(i, i + 2), 16) / 255));
  const l = Math.cbrt(.4122214708 * r + .5363325363 * g + .0514459929 * b);
  const m = Math.cbrt(.2119034982 * r + .6806995451 * g + .1073969566 * b);
  const s = Math.cbrt(.0883024619 * r + .2817188376 * g + .6299787005 * b);
  return [.2104542553 * l + .793617785 * m - .0040720468 * s, 1.9779984951 * l - 2.428592205 * m + .4505937099 * s, .0259040371 * l + .7827717662 * m - .808675766 * s];
};
const rgb = ([L, a, b]) => {
  const l = (L + .3963377774 * a + .2158037573 * b) ** 3, m = (L - .1055613458 * a - .0638541728 * b) ** 3, s = (L - .0894841775 * a - 1.291485548 * b) ** 3;
  return [4.0767416621 * l - 3.3077115913 * m + .2309699292 * s, -1.2684380046 * l + 2.6097574011 * m - .3413193965 * s, -.0041960863 * l - .7034186147 * m + 1.707614701 * s].map((c) => gam(Math.min(1, Math.max(0, c))));
};
const rnd = (x, y) => { let h = Math.imul(x, 374761393) + Math.imul(y, 668265263) | 0; h = Math.imul(h ^ h >>> 13, 1274126177); return ((h ^ h >>> 16) >>> 0) / 4294967296; };


const clamp = (x) => Math.min(1, Math.max(0, x));
const mix = (a, b, t) => a.map((v, i) => v + (b[i] - v) * t);
const ease = (a, b, x) => { const t = clamp((x - a) / (b - a)); return t * t * (3 - 2 * t); };
/** The colour at t of [[at, colour], …], eased between stops. */
const ramp = (stops, t) => {
  for (let i = 1; i < stops.length; i++) if (t <= stops[i][0]) return mix(stops[i - 1][1], stops[i][1], ease(stops[i - 1][0], stops[i][0], t));
  return stops.at(-1)[1];
};

const WHITE = "#ffffff", ICE = "#e4f5fe", SKY = "#bde1fe", HAZE = "#a6cffe", BLUE = "#5da2f5", CORE = "#1f7be9", CYAN = "#5dcbeb";
// From the ink out: what a point is, by how far it lies from the ink's edge (in picture heights).
const ARC = [[-.5, "#0c1418"], [-.1, "#0e191d"], [-.02, "#16303b"], [.06, "#28596a"], [.15, "#769da3"], [.27, "#cbd7d6"], [.44, "#d5dcdb"], [.62, "#9ebcb7"], [.85, "#5f998e"]].map(([t, c]) => [t, lab(c)]);

// light: x, y (0-1 of the picture), reach, colour. dark: the ink's circle, x, y, radius, in picture heights.
const MESHES = {
  pool: { w: 1176, h: 912, dark: [.08, -.02, .86], light: [
    [.08, .04, .32, WHITE], [.42, .02, .2, ICE], [.74, .16, .19, BLUE], [.8, .3, .13, CORE], [1, .0, .17, SKY], [1, .5, .2, HAZE], [0, .52, .17, SKY], [.02, .88, .2, BLUE], [.5, .8, .3, SKY]] },
  phone: { w: 768, h: 1216, dark: [.06, -.06, .66], light: [
    [.2, .03, .24, WHITE], [.9, .02, .16, ICE], [.0, .36, .15, ICE], [1, .36, .14, HAZE], [.98, .6, .15, BLUE], [.02, .66, .14, SKY], [0, .95, .16, BLUE], [.55, .75, .15, CORE], [1, .96, .15, SKY]] },
  channel: { w: 1776, h: 996, dark: [.12, 1.02, 1.0], light: [
    [.0, .0, .22, WHITE], [.0, .5, .18, ICE], [.0, 1, .2, HAZE], [.26, .0, .2, WHITE], [.24, .6, .17, SKY], [.5, .02, .17, SKY], [.74, .0, .16, HAZE], [1, .06, .19, BLUE], [.98, .42, .15, CORE], [1, .8, .18, CYAN], [.6, .8, .2, HAZE]] },
  remote: { w: 1776, h: 852, dark: [1.66, .84, 1.08], light: [
    [.0, .0, .24, WHITE], [.0, .5, .2, SKY], [.0, 1, .2, BLUE], [.24, .0, .18, ICE], [.47, .02, .16, HAZE], [.62, .1, .15, CORE], [.8, .0, .17, SKY], [1, .1, .2, WHITE], [1, .6, .19, CYAN], [1, 1, .2, HAZE]] },
  fleet: { w: 1776, h: 1044, dark: [.3, .98, 1.12], light: [
    [.0, .1, .2, BLUE], [.0, .42, .17, HAZE], [.0, .85, .2, ICE], [.2, .0, .17, HAZE], [.42, .0, .18, WHITE], [.64, .0, .16, SKY], [.86, .04, .17, BLUE], [1, .3, .16, CORE], [1, .65, .18, SKY], [1, 1, .2, WHITE]] },
};

const light = ({ light: at }, asp) => {
  const points = at.map(([x, y, r, c]) => [x * asp, y, 1 / (2 * (r * Math.sqrt(asp)) ** 2), lab(c)]);
  return (u, v) => {
    const x = u + .05 * Math.sin(v * 4.1 + u * 1.3 + 1), y = v + .05 * Math.sin(u * 3.4 - v * 1.7);
    let W = 0, L = 0, a = 0, b = 0;
    for (const [X, Y, q, c] of points) { const f = Math.exp(-((x - X) ** 2 + (y - Y) ** 2) * q) + 1e-6; W += f; L += f * c[0]; a += f * c[1]; b += f * c[2]; }
    return [L / W, a / W, b / W];
  };
};
const dark = ({ dark: [X, Y, R] }) => (u, v) => {
  // The arc is a little wider at one end, so it reads as light and not as a ring.
  const d = Math.hypot(u - X, v - Y) - R, wide = 1 + .35 * Math.sin(Math.atan2(v - Y, u - X) + 1);
  return ramp(ARC, d / wide);
};

mkdirSync(new URL("assets/mesh/", import.meta.url), { recursive: true });
for (const name of process.argv.length > 2 ? process.argv.slice(2) : Object.keys(MESHES)) {
  const mesh = MESHES[name], { w, h } = mesh;
  for (const [theme, colour, grain] of [["light", light(mesh, w / h), .012], ["dark", dark(mesh), .075]]) {
    const px = Buffer.alloc(w * h * 3);
    for (let j = 0, o = 0; j < h; j++) for (let i = 0; i < w; i++) {
      const d = (rnd(i, j) + rnd(j + 7919, i) - 1) * grain;
      for (const c of rgb(colour(i / h, j / h))) px[o++] = Math.round(clamp(c + d * (theme === "dark" ? .45 + c * .55 : 1)) * 255);
    }
    execFileSync("ffmpeg", ["-v", "error", "-y", "-f", "rawvideo", "-pix_fmt", "rgb24", "-s", `${w}x${h}`, "-i", "-", "-c:v", "libwebp", "-quality", theme === "dark" ? "72" : "90", "-compression_level", "6",
      fileURLToPath(new URL(`assets/mesh/${name}-${theme}.webp`, import.meta.url))], { input: px });
  }
}
