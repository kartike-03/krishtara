/// <reference lib="dom" />
import { decodePng, hexToRgb, pngSize } from "./png.ts";
import { densityProblems, FORMATS, slideText, uncovered, type FormatId, type SlideSpec } from "./slides.ts";
import type { Palette } from "./visual.ts";

/**
 * Automated visual QA. Part runs inside the rendered page (layout, fonts, computed colours),
 * part on the PNG's real pixels (size, background, logo), part on the text itself (density,
 * glyphs, numbers). Every failure carries a code, so the studio knows how to try to fix it.
 */
export type ProblemCode = "overflow" | "clipping" | "font" | "contrast" | "colour" | "logo" | "dimensions" | "empty" | "density" | "glyph" | "invented";
export interface Problem { code: ProblemCode; message: string; }

type Rgb = { r: number; g: number; b: number; a: number };
export interface Measure {
  size: { width: number; height: number };
  inner: { left: number; top: number; right: number; bottom: number };
  safeOverflow: boolean;
  texts: { text: string; role: string; overflowX: boolean; overflowY: boolean; rect: { left: number; top: number; right: number; bottom: number }; fontSize: number; bold: boolean; color: Rgb; bg: Rgb }[];
  colours: { what: string; color: Rgb }[];
  logo: { found: boolean; loaded: boolean; naturalWidth: number; naturalHeight: number; rect: { left: number; top: number; width: number; height: number } } ;
  fonts: { family: string; weight: string; style: string; status: string }[];
  fontCheck: { headline: boolean; body: boolean; strong: boolean };
  families: { headline: string; body: string };
}

/** Runs in the page after fonts and images have loaded. Returns plain data only. */
export const INSPECT = String(() => {
  const parse = (c: string) => {
    const m = c.match(/rgba?\(([^)]+)\)/);
    if (!m) return { r: 0, g: 0, b: 0, a: 0 };
    const [r = 0, g = 0, b = 0, a = 1] = m[1]!.split(/[\s,/]+/).filter(Boolean).map(Number);
    return { r, g, b, a };
  };
  const box = (r: DOMRect) => ({ left: r.left, top: r.top, right: r.right, bottom: r.bottom });
  const slide = document.querySelector(".slide") as HTMLElement;
  const safe = document.querySelector(".safe") as HTMLElement;
  const cs = getComputedStyle(slide);
  const rect = slide.getBoundingClientRect();
  const effectiveBg = (el: Element | null) => {
    for (; el; el = el.parentElement) { const c = parse(getComputedStyle(el).backgroundColor); if (c.a > 0) return c; }
    return { r: 255, g: 255, b: 255, a: 1 };
  };
  const colours: { what: string; color: ReturnType<typeof parse> }[] = [];
  for (const el of [slide, ...slide.querySelectorAll("*")]) {
    if (el.tagName === "IMG") continue;
    const s = getComputedStyle(el);
    const name = el.tagName.toLowerCase() + (el.className && typeof el.className === "string" ? "." + el.className.split(" ")[0] : "");
    if ([...el.childNodes].some((n) => n.nodeType === 3 && n.textContent!.trim())) colours.push({ what: `text in ${name}`, color: parse(s.color) });
    const bg = parse(s.backgroundColor);
    if (bg.a > 0) colours.push({ what: `background of ${name}`, color: bg });
    for (const side of ["Top", "Right", "Bottom", "Left"]) {
      if (parseFloat((s as any)[`border${side}Width`]) > 0 && (s as any)[`border${side}Style`] !== "none") colours.push({ what: `border of ${name}`, color: parse((s as any)[`border${side}Color`]) });
    }
    if (el instanceof SVGElement && s.stroke !== "none") colours.push({ what: `icon ${name}`, color: parse(s.stroke) });
    const before = getComputedStyle(el, "::after");
    if (before.content && before.content !== "none" && parseFloat(before.borderLeftWidth) > 0) colours.push({ what: `line in ${name}`, color: parse(before.borderLeftColor) });
  }
  const texts = [...slide.querySelectorAll("[data-qa=text]")].map((el) => {
    const s = getComputedStyle(el);
    const he = el as HTMLElement;
    return {
      text: (el.textContent ?? "").trim().slice(0, 60),
      role: he.dataset.role ?? "body",
      overflowX: he.scrollWidth > he.clientWidth + 1,
      overflowY: he.scrollHeight > he.clientHeight + 1 && s.overflow !== "visible",
      rect: box(el.getBoundingClientRect()),
      fontSize: parseFloat(s.fontSize),
      bold: Number(s.fontWeight) >= 600,
      color: parse(s.color),
      bg: effectiveBg(el),
    };
  });
  const logo = document.querySelector("img[data-qa=logo]") as HTMLImageElement | null;
  const lr = logo?.getBoundingClientRect();
  const h1 = document.querySelector("h1");
  return {
    size: { width: rect.width, height: rect.height },
    inner: { left: parseFloat(cs.paddingLeft) + parseFloat(cs.borderLeftWidth), top: parseFloat(cs.paddingTop), right: rect.width - parseFloat(cs.paddingRight), bottom: rect.height - parseFloat(cs.paddingBottom) },
    safeOverflow: safe.scrollHeight > safe.clientHeight + 1 || document.documentElement.scrollWidth > rect.width + 1,
    texts,
    colours,
    logo: { found: !!logo, loaded: !!logo && logo.complete && logo.naturalWidth > 0, naturalWidth: logo?.naturalWidth ?? 0, naturalHeight: logo?.naturalHeight ?? 0, rect: { left: lr?.left ?? 0, top: lr?.top ?? 0, width: lr?.width ?? 0, height: lr?.height ?? 0 } },
    fonts: [...document.fonts].map((f) => ({ family: f.family.replaceAll('"', ""), weight: f.weight, style: f.style, status: f.status })),
    fontCheck: { headline: document.fonts.check('600 40px "Playfair Display"'), body: document.fonts.check('400 40px "Inter"'), strong: document.fonts.check('600 40px "Inter"') },
    families: { headline: h1 ? getComputedStyle(h1).fontFamily : "", body: getComputedStyle(slide).fontFamily },
  };
});

const lum = ({ r, g, b }: Rgb) => {
  const ch = (v: number) => { const c = v / 255; return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4; };
  return 0.2126 * ch(r) + 0.7152 * ch(g) + 0.0722 * ch(b);
};
export const contrast = (a: Rgb, b: Rgb) => { const [x, y] = [lum(a), lum(b)].sort((m, n) => n - m); return (x! + 0.05) / (y! + 0.05); };
const hex = ({ r, g, b }: Rgb) => "#" + [r, g, b].map((v) => Math.round(v).toString(16).padStart(2, "0")).join("").toUpperCase();
const NUMBER = /\d+(?:[.,]\d+)*\s*%?/g;
const near = (a: number[], b: number[], tolerance = 2) => a.every((v, i) => Math.abs(v - b[i]!) <= tolerance);

/** Smallest sizes that stay readable on a phone, after any automatic shrinking. */
export const MIN_FONT = { body: 29, label: 22, headline: 40 };

export function checkSlide(input: { spec: SlideSpec; format: FormatId; palette: Palette; png: Buffer; measure: Measure; sourceText: string }): Problem[] {
  const { spec, format, palette: p, png, measure: m, sourceText } = input;
  const problems: Problem[] = [];
  const add = (code: ProblemCode, message: string) => problems.push({ code, message });
  const want = FORMATS[format];

  // Text, before looking at pixels.
  for (const message of densityProblems(spec, format)) add(message.includes("empty") || message.includes("needs") ? "empty" : "density", message);
  const missing = uncovered(slideText(spec));
  if (missing.length) add("glyph", `Uses characters the brand fonts do not have: ${missing.join(" ")}`);
  const source = sourceText.replace(/\s+/g, " ");
  // "01" on a slide is the same number as "1" in the draft.
  const invented = [...slideText(spec).matchAll(NUMBER)].map((x) => x[0].trim().replace(/^0+(?=\d)/, "")).filter((n) => !source.includes(n));
  if (invented.length) add("invented", `Numbers that are not in the draft: ${[...new Set(invented)].join(", ")}`);

  // Size.
  try {
    const size = pngSize(png);
    if (size.width !== want.width || size.height !== want.height) add("dimensions", `The image is ${size.width} × ${size.height} px, it must be ${want.width} × ${want.height} px.`);
  } catch {
    add("dimensions", "The rendered file is not a PNG image.");
  }
  if (Math.round(m.size.width) !== want.width || Math.round(m.size.height) !== want.height) add("dimensions", `The slide was laid out at ${m.size.width} × ${m.size.height} px.`);

  // Layout.
  if (m.safeOverflow) add("overflow", "The text is taller than the space on the slide, so some of it would be cut off.");
  for (const t of m.texts) {
    if (t.overflowX || t.overflowY) add("overflow", `“${t.text}” does not fit its box.`);
    const r = t.rect;
    if (r.left < m.inner.left - 1 || r.right > m.inner.right + 1 || r.top < m.inner.top - 1 || r.bottom > m.inner.bottom + 1) {
      if (r.bottom > 0 && r.top < m.size.height) add("clipping", `“${t.text}” goes outside the ${format === "story" ? "Reel safe zone" : "96 px margins"}.`);
    }
    const min = t.role === "label" ? MIN_FONT.label : t.role === "headline" ? MIN_FONT.headline : MIN_FONT.body;
    if (t.fontSize < min - 0.5) add("overflow", `“${t.text}” is ${Math.round(t.fontSize)} px, below the readable minimum of ${min} px.`);
    const ratio = contrast(t.color, t.bg);
    const large = t.fontSize >= 32 || (t.bold && t.fontSize >= 24);
    if (ratio < (large ? 3 : 4.5)) add("contrast", `“${t.text}” has a contrast of ${ratio.toFixed(1)}:1, below ${large ? 3 : 4.5}:1.`);
  }

  // Fonts.
  const loaded = (family: string, weight: string, style = "normal") => m.fonts.some((f) => f.family === family && f.weight === weight && f.style === style && f.status === "loaded");
  if (!loaded("Playfair Display", "600") || !m.fontCheck.headline || !m.families.headline.startsWith('"Playfair Display"')) add("font", "Playfair Display, the headline font, did not load.");
  if (!loaded("Inter", "400") || !m.fontCheck.body || !m.families.body.startsWith("Inter")) add("font", "Inter, the body font, did not load.");
  if (m.texts.some((t) => t.bold) && !loaded("Inter", "600")) add("font", "Inter SemiBold did not load.");

  // Colours: every colour on the slide must be one of the four brand colours.
  const brand = Object.values(p).map(hexToRgb);
  const foreign = m.colours.filter(({ color }) => color.a > 0 && !brand.some((b) => near([color.r, color.g, color.b], b, 1)));
  for (const f of foreign.slice(0, 3)) add("colour", `The ${f.what} is ${hex(f.color)}, which is not a brand colour.`);

  // Logo: present, the original file, not stretched, inside the canvas.
  const L = m.logo;
  if (!L.found || !L.loaded) add("logo", "The logo is missing or did not load.");
  else {
    if (Math.abs(L.rect.width / L.rect.height - L.naturalWidth / L.naturalHeight) > 0.01) add("logo", "The logo is stretched out of its proportions.");
    if (L.rect.left < 0 || L.rect.top < 0 || L.rect.left + L.rect.width > want.width || L.rect.top + L.rect.height > want.height || L.rect.width < 40) add("logo", "The logo is cut off or too small.");
  }

  // Pixels: the real PNG has the planned background and a visible logo.
  try {
    const px = decodePng(png);
    const bg = hexToRgb(p[spec.background]);
    for (const [x, y] of [[px.width - 4, 4], [px.width - 4, px.height - 4]] as const) {
      if (!near(px.at(x, y), bg, 2)) add("colour", `The background at ${x}, ${y} is ${hex({ r: px.at(x, y)[0], g: px.at(x, y)[1], b: px.at(x, y)[2], a: 1 })}, expected ${p[spec.background]}.`);
    }
    if (L.found && L.loaded && L.rect.width >= 40) {
      let differs = 0, total = 0;
      for (let y = Math.ceil(L.rect.top); y < Math.floor(L.rect.top + L.rect.height); y += 2) {
        for (let x = Math.ceil(L.rect.left); x < Math.floor(L.rect.left + L.rect.width); x += 2) {
          total++;
          if (!near(px.at(x, y), bg, 40)) differs++;
        }
      }
      if (!total || differs / total < 0.08) add("logo", "The logo cannot be seen in the rendered image.");
    }
  } catch (error) {
    add("dimensions", `The image could not be checked: ${(error as Error).message}`);
  }
  return problems;
}
