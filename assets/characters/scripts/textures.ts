/**
 * Brand textures for the 3D characters: the KISHTARA K and the wall logo, set in the brand
 * fonts (Playfair Display, Inter) by the same Chrome renderer the Visual Studio uses, then given
 * a real alpha channel with FFmpeg. Run: node assets/characters/scripts/textures.ts
 */
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { runOk, ffmpeg } from "../../../src/media-tools.ts";
import { openRenderer } from "../../../src/render.ts";

const root = fileURLToPath(new URL("../../../", import.meta.url));
const out = join(root, "assets/characters/textures");
mkdirSync(out, { recursive: true });
const font = (file: string) => `data:font/woff2;base64,${readFileSync(join(root, "brand/fonts", file)).toString("base64")}`;
const css = `@font-face{font-family:P;src:url(${font("playfair-display-latin-600-normal.woff2")})}@font-face{font-family:I;src:url(${font("inter-latin-600-normal.woff2")})}
*{margin:0}html,body{background:#000;color:#fff;overflow:hidden}`;
const page = (w: number, h: number, body: string) => `<!doctype html><meta charset="utf-8"><style>${css}</style><body style="width:${w}px;height:${h}px;display:flex;flex-direction:column;align-items:center;justify-content:center">${body}</body>`;

// White-on-black masks; the colour is added afterwards, so one mask serves several materials.
const masks = {
  "k-mark": { w: 512, h: 512, html: `<div style="font:600 400px/1 P">K</div>` },
  "wall-logo": { w: 1600, h: 900, html: `<div style="font:600 470px/0.9 P">K</div><div style="font:600 150px/1.2 P;letter-spacing:.06em;margin-top:30px">KISHTARA</div><div style="font:600 50px/1.4 I;letter-spacing:.32em;margin-top:18px">PROMOTE . CONNECT . GROW</div>` },
};
const colours: Record<string, { mask: keyof typeof masks; hex: string }> = {
  "k-ivory": { mask: "k-mark", hex: "FFF7F5" },
  "k-silver": { mask: "k-mark", hex: "D8D4D2" },
  "wall-logo-ivory": { mask: "wall-logo", hex: "FFF7F5" },
};

const r = await openRenderer();
try {
  for (const [name, m] of Object.entries(masks)) {
    const shot = await r.render<null>(page(m.w, m.h, m.html), { width: m.w, height: m.h }, "() => null");
    writeFileSync(join(out, `${name}-mask.png`), shot.png);
  }
} finally {
  r.close();
}
for (const [name, c] of Object.entries(colours)) {
  const m = masks[c.mask];
  await runOk(ffmpeg(), ["-v", "error", "-y", "-i", join(out, `${c.mask}-mask.png`), "-f", "lavfi", "-i", `color=c=0x${c.hex}:s=${m.w}x${m.h}`,
    "-filter_complex", "[0]format=gray[a];[1][a]alphamerge,format=rgba", "-frames:v", "1", join(out, `${name}.png`)]);
}
for (const name of Object.keys(masks)) rmSync(join(out, `${name}-mask.png`));
console.log("Textures written to assets/characters/textures");
