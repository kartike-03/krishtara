import { readFileSync } from "node:fs";
import { z } from "zod";
import type { Draft } from "./domain.ts";
import { esc, rich, TEMPLATES, type Palette, type TemplateId } from "./visual.ts";

/**
 * The slide template engine. A slide is a small structured spec (written by the Visual Planner
 * or derived from the draft by code); this file turns it into a finished, branded HTML page that
 * render.ts photographs. Colours come from the Brand Brain, fonts and the logo from brand/.
 */
export const LAYOUTS = ["cover", "explanation", "comparison", "steps", "framework", "checklist", "quote", "statistic", "cta"] as const;
export type Layout = (typeof LAYOUTS)[number];
export const BACKGROUNDS = ["burgundy", "ivory", "charcoal"] as const;
export const ICONS = ["none", "check", "arrow", "chat", "person", "people", "layers", "search", "pen", "shield", "chart", "bolt", "target", "clock", "cross", "flow"] as const;

export const FORMATS = {
  portrait: { width: 1080, height: 1350, label: "1080 × 1350 (4:5 portrait)" },
  square: { width: 1080, height: 1080, label: "1080 × 1080 (square)" },
  story: { width: 1080, height: 1920, label: "1080 × 1920 (Reel)" },
} as const;
export type FormatId = keyof typeof FORMATS;

export const SlideSpec = z.object({
  layout: z.enum(LAYOUTS),
  background: z.enum(BACKGROUNDS),
  eyebrow: z.string().describe("A short label above the headline, at most 3 words, or empty."),
  headline: z.string().describe("The one idea of this slide. For statistic, only the figure, copied exactly from the draft."),
  body: z.string().describe("Supporting text, or empty. Separate paragraphs with a blank line. A prompt to copy goes in double quotes as its own paragraph."),
  items: z.array(z.object({ title: z.string(), text: z.string() })).describe("Steps, checklist points, framework parts or comparison rows (title is the left column, text the right). Empty if the layout has none."),
  columns: z.array(z.string()).describe("For comparison only: the two column headings. Otherwise empty."),
  highlight: z.array(z.string()).describe("0 to 3 words or short phrases to emphasise, copied exactly from this slide's text."),
  icon: z.enum(ICONS).describe("A simple line icon that supports the idea, or none."),
  source: z.number().int().describe("The number of the draft slide or Reel scene this comes from, starting at 1."),
});
export type SlideSpec = z.infer<typeof SlideSpec>;

/** Readable on a phone. Counted by code, so the limits hold whatever the model writes. */
export const DENSITY = {
  portrait: { words: 60, headline: 14, body: 40, items: 5, item: 16 },
  square: { words: 45, headline: 12, body: 30, items: 4, item: 14 },
  story: { words: 30, headline: 14, body: 22, items: 4, item: 10 },
} as const;
const NEEDS_ITEMS: Layout[] = ["comparison", "steps", "framework", "checklist"];

export const words = (text: string) => text.split(/\s+/).filter((w) => /[\p{L}\p{N}]/u.test(w)).length;
export const slideText = (s: SlideSpec) => [s.eyebrow, s.headline, s.body, ...s.columns, ...s.items.flatMap((i) => [i.title, i.text])].join("\n");
const contentWords = (s: SlideSpec) => words([s.headline, s.body, ...s.columns, ...s.items.flatMap((i) => [i.title, i.text])].join(" "));

/** Problems that can be seen without rendering: empty slides and too much text. */
export function densityProblems(s: SlideSpec, format: FormatId): string[] {
  const limit = DENSITY[format];
  const problems: string[] = [];
  if (!s.headline.trim()) problems.push("The slide has no headline, so it is empty.");
  if (NEEDS_ITEMS.includes(s.layout) && s.items.length < 2) problems.push(`A ${s.layout} slide needs at least 2 items.`);
  if (s.layout === "comparison" && s.columns.length !== 2) problems.push("A comparison needs exactly 2 column headings.");
  const total = contentWords(s);
  if (total > limit.words) problems.push(`Too much text: ${total} words, the limit for this format is ${limit.words}.`);
  const headlineMax = s.layout === "statistic" ? 4 : limit.headline;
  if (words(s.headline) > headlineMax) problems.push(`The headline has ${words(s.headline)} words, the limit is ${headlineMax}.`);
  if (words(s.body) > limit.body) problems.push(`The body has ${words(s.body)} words, the limit is ${limit.body}.`);
  if (s.items.length > limit.items) problems.push(`${s.items.length} items, the limit is ${limit.items}.`);
  const long = s.items.findIndex((i) => words(`${i.title} ${i.text}`) > limit.item);
  if (long >= 0) problems.push(`Item ${long + 1} has more than ${limit.item} words.`);
  return problems;
}

/** The characters the brand's Latin font files contain (their unicode-range). */
const COVERED = /^[\u0000-ÿıŒœʻʼˆ˚˜̩̄̈ -⁯€™↑↓−∕﻿�]$/u;
export const uncovered = (text: string) => [...new Set([...text].filter((c) => !COVERED.test(c)))];
/** Swaps symbols the fonts lack for ones they have. Checkboxes are drawn by the checklist layout. */
export function fixGlyphs(text: string) {
  return text.replace(/[☐☑☒✓✔✅□■]\s*/gu, "").replace(/\s*[→⟶➜➔⇒]\s*/gu, " – ").replace(/[•●◦]\s*/gu, "· ");
}

// Simple line icons on a 24-unit grid, drawn in the slide's own colour.
const ICON_PATHS: Record<Exclude<(typeof ICONS)[number], "none">, string> = {
  check: "M5 12.5l4.5 4.5L19 7.5",
  arrow: "M4 12h15M13 6l6 6-6 6",
  chat: "M4 5h16v11H9l-5 4z",
  person: "M12 12a4 4 0 100-8 4 4 0 000 8zM4.5 20.5c1-4 4-6 7.5-6s6.5 2 7.5 6",
  people: "M9 11a3.5 3.5 0 100-7 3.5 3.5 0 000 7zM2.5 20c.8-3.5 3.4-5.5 6.5-5.5s5.7 2 6.5 5.5M16 4.3a3.5 3.5 0 010 6.4M18 14.8c1.8.8 3 2.6 3.5 5.2",
  layers: "M12 3l9 5-9 5-9-5zM3 13l9 5 9-5M3 17.5l9 5 9-5",
  search: "M10.5 17a6.5 6.5 0 100-13 6.5 6.5 0 000 13zM15.5 15.5L21 21",
  pen: "M4 20l4-1L19.5 7.5a2.1 2.1 0 00-3-3L5 16zM14.5 6.5l3 3",
  shield: "M12 3l8 3v6c0 4.5-3.4 8-8 9-4.6-1-8-4.5-8-9V6z",
  chart: "M4 20V4M4 20h16M8 16v-4M12 16V8M16 16v-6",
  bolt: "M13 2L4 14h7l-1 8 9-12h-7z",
  target: "M12 21a9 9 0 100-18 9 9 0 000 18zM12 16a4 4 0 100-8 4 4 0 000 8zM12 12h.01",
  clock: "M12 21a9 9 0 100-18 9 9 0 000 18zM12 7v5l3.5 2",
  cross: "M6 6l12 12M18 6L6 18",
  flow: "M5 4h6v6H5zM13 14h6v6h-6zM8 10v4a3 3 0 003 3h2",
};
const icon = (name: SlideSpec["icon"], cls = "icon") =>
  name === "none" ? "" : `<svg class="${cls}" viewBox="0 0 24 24" aria-hidden="true"><path d="${ICON_PATHS[name]}"/></svg>`;

const brandFile = (path: string) => readFileSync(new URL(`../brand/${path}`, import.meta.url));
let assets: { fonts: string; logo: string } | undefined;
/** Fonts and the logo are embedded, so a slide renders with no network and no server. */
export function brandAssets() {
  if (assets) return assets;
  const face = (family: string, file: string, weight: number, style = "normal") =>
    `@font-face{font-family:"${family}";src:url(data:font/woff2;base64,${brandFile(`fonts/${file}`).toString("base64")}) format("woff2");font-weight:${weight};font-style:${style};font-display:block}`;
  assets = {
    fonts: face("Playfair Display", "playfair-display-latin-600-normal.woff2", 600) + face("Playfair Display", "playfair-display-latin-600-italic.woff2", 600, "italic")
      + face("Inter", "inter-latin-400-normal.woff2", 400) + face("Inter", "inter-latin-600-normal.woff2", 600),
    // The original mark, unchanged. It is always drawn square, so it is never stretched.
    logo: `data:image/png;base64,${brandFile("logo-mark.png").toString("base64")}`,
  };
  return assets;
}

export interface SlideContext {
  palette: Palette;
  format: FormatId;
  index: number;
  total: number;
  /** The draft's template, for the cover style and the default label. */
  template: TemplateId;
  /** 1 is the design size. QA steps it down a little when text does not fit. */
  scale?: number;
  logo?: "bottom_left" | "top_left";
  tagline?: string;
}

const MARGIN = 96;
const REEL_SAFE = { top: 250, bottom: 400 };

function colours(p: Palette, bg: SlideSpec["background"]) {
  const v = {
    ivory: { bg: p.ivory, fg: p.charcoal, head: p.burgundy, em: p.accent, line: p.burgundy, mark: p.accent, panel: p.burgundy, onpanel: p.ivory },
    burgundy: { bg: p.burgundy, fg: p.ivory, head: p.ivory, em: p.ivory, line: p.ivory, mark: p.ivory, panel: p.ivory, onpanel: p.burgundy },
    charcoal: { bg: p.charcoal, fg: p.ivory, head: p.ivory, em: p.ivory, line: p.ivory, mark: p.ivory, panel: p.ivory, onpanel: p.charcoal },
  }[bg];
  return Object.entries(v).map(([k, c]) => `--${k}:${c}`).join(";");
}

const CSS = `*{box-sizing:border-box;margin:0;padding:0}
html,body{overflow:hidden;background:var(--bg)}
.slide{position:relative;display:flex;flex-direction:column;background:var(--bg);color:var(--fg);font-family:Inter,sans-serif;font-weight:400;-webkit-font-smoothing:antialiased;text-rendering:geometricPrecision}
.top{display:flex;justify-content:space-between;align-items:center;gap:24px;min-height:34px;font:600 calc(26px*var(--s))/1.2 Inter,sans-serif;letter-spacing:.16em;text-transform:uppercase}
.top .count{letter-spacing:.08em;font-variant-numeric:tabular-nums}
.safe{flex:1;min-height:0;display:flex;flex-direction:column;justify-content:center;gap:calc(40px*var(--s));overflow:hidden;padding:calc(32px*var(--s)) 0}
.bottom{display:flex;align-items:center;gap:20px;min-height:72px;font:600 calc(24px*var(--s))/1 Inter,sans-serif;letter-spacing:.22em}
.bottom .swipe{margin-left:auto;display:flex;align-items:center;gap:12px;letter-spacing:.12em;font-weight:400}
.bottom .swipe svg{width:34px;height:34px}
.logo{display:block;flex:none;width:72px;height:72px}
h1{font:600 calc(72px*var(--s))/1.1 "Playfair Display",Georgia,serif;color:var(--head);letter-spacing:-.01em;text-wrap:balance;overflow-wrap:break-word}
h1 em{font-style:italic;color:var(--em)}
.body{display:flex;flex-direction:column;gap:calc(26px*var(--s));font-size:calc(40px*var(--s));line-height:1.42;overflow-wrap:break-word}
.body em,.items em{font-style:normal;font-weight:600;color:var(--em)}
.prompt{border:3px solid var(--line);padding:calc(34px*var(--s)) calc(38px*var(--s));font-size:calc(36px*var(--s))}
.rule{width:120px;height:4px;background:var(--line);flex:none}
svg{fill:none;stroke:var(--mark);stroke-width:1.5;stroke-linecap:round;stroke-linejoin:round}
.icon{width:calc(104px*var(--s));height:calc(104px*var(--s));flex:none}
.cover h1{font-size:calc(104px*var(--s));line-height:1.04}
.cover .body{font-size:calc(40px*var(--s))}
.cover.bg-ivory{border-left:24px solid var(--line)}
.cover .safe{justify-content:flex-end;padding-bottom:calc(56px*var(--s))}
.items{display:flex;flex-direction:column;gap:calc(26px*var(--s));font-size:calc(36px*var(--s));line-height:1.36;overflow-wrap:break-word}
.item b{font-weight:600}
.steps .item{display:grid;grid-template-columns:calc(84px*var(--s)) 1fr;column-gap:calc(32px*var(--s));align-items:start;position:relative}
.steps .n{width:calc(84px*var(--s));height:calc(84px*var(--s));border:3px solid var(--line);border-radius:50%;display:flex;align-items:center;justify-content:center;font:600 calc(40px*var(--s))/1 "Playfair Display",Georgia,serif;color:var(--mark)}
.steps .item:not(:last-child)::after{content:"";position:absolute;left:calc(42px*var(--s) - 1.5px);top:calc(84px*var(--s));bottom:calc(-26px*var(--s));border-left:3px solid var(--line)}
.steps .item>div{padding-top:calc(16px*var(--s))}
.checklist .item{display:grid;grid-template-columns:calc(46px*var(--s)) 1fr;column-gap:calc(30px*var(--s));align-items:start}
.box{width:calc(46px*var(--s));height:calc(46px*var(--s));border:3px solid var(--line);margin-top:calc(4px*var(--s));display:flex;align-items:center;justify-content:center}
.box svg{width:80%;height:80%;stroke-width:2.4}
.framework .grid{display:grid;grid-template-columns:1fr;gap:calc(22px*var(--s))}
.framework .grid.two{grid-template-columns:1fr 1fr}.framework .grid.three{grid-template-columns:1fr 1fr 1fr}
.framework .part{border:3px solid var(--line);padding:calc(26px*var(--s)) calc(30px*var(--s));display:flex;flex-direction:column;gap:calc(8px*var(--s));font-size:calc(34px*var(--s));line-height:1.3;overflow-wrap:break-word}
.framework .part:first-child{background:var(--panel);color:var(--onpanel);border-color:var(--panel)}
.framework .part:first-child em{color:var(--onpanel)}
.framework .part b{font:600 calc(36px*var(--s))/1.2 Inter,sans-serif}
.framework .grid:not(.two) .part:not(:last-child){position:relative}
.compare{width:100%;border-collapse:collapse;table-layout:fixed;font-size:calc(34px*var(--s));line-height:1.3}
.compare th{background:var(--panel);color:var(--onpanel);text-align:left;font:600 calc(28px*var(--s))/1.2 Inter,sans-serif;letter-spacing:.06em;text-transform:uppercase;padding:calc(20px*var(--s)) calc(24px*var(--s))}
.compare th+th{border-left:3px solid var(--bg)}
.compare td{vertical-align:top;padding:calc(22px*var(--s)) calc(24px*var(--s));border-bottom:3px solid var(--line);overflow-wrap:break-word}
.compare td+td{border-left:3px solid var(--line)}
.numeral{font:600 calc(150px*var(--s))/.8 "Playfair Display",Georgia,serif;color:var(--mark);letter-spacing:-.02em}
.quote .mark{font:600 italic calc(200px*var(--s))/.6 "Playfair Display",Georgia,serif;color:var(--mark);height:calc(90px*var(--s))}
.quote h1{font-size:calc(70px*var(--s));font-style:italic;line-height:1.16}
.quote h1 em{font-style:normal}
.quote .body{font:600 calc(28px*var(--s))/1.3 Inter,sans-serif;letter-spacing:.12em;text-transform:uppercase}
.statistic h1{font-size:calc(230px*var(--s));line-height:.95;color:var(--mark);letter-spacing:-.03em}
.statistic h1 em{color:inherit;font-style:normal}
.cta h1{font-size:calc(84px*var(--s))}
.cta .tagline{font:400 calc(26px*var(--s))/1 Inter,sans-serif;letter-spacing:.32em;text-transform:uppercase}
.story .bottom{order:-1;margin-bottom:24px}
.story.cover .safe{justify-content:center;padding-bottom:0}
.story h1{font-size:calc(84px*var(--s))}.story.cover h1{font-size:calc(116px*var(--s))}
.story .body{font-size:calc(48px*var(--s))}.story .items{font-size:calc(44px*var(--s))}
.logo-top .bottom{order:-1;margin-bottom:24px}`;

function paragraphs(text: string, keywords: string[], role = "body") {
  return text.split(/\n\s*\n/).map((p) => p.trim()).filter(Boolean).map((p) => {
    const prompt = /^[“"]/.test(p) && /[”"]$/.test(p);
    return `<p data-qa="text" data-role="${role}"${prompt ? ' class="prompt"' : ""}>${p.split("\n").map((l) => rich(l, keywords)).join("<br>")}</p>`;
  }).join("");
}

function itemsHtml(s: SlideSpec, kw: string[], format: FormatId) {
  const line = (i: SlideSpec["items"][number]) => [i.title && `<b>${rich(i.title, kw)}</b>`, i.text && rich(i.text, kw)].filter(Boolean).join(i.title && i.text ? (s.layout === "framework" ? "<br>" : " ") : "");
  switch (s.layout) {
    case "steps":
      return `<div class="items">${s.items.map((i, n) => `<div class="item"><span class="n">${n + 1}</span><div data-qa="text" data-role="body">${line(i)}</div></div>`).join("")}</div>`;
    case "checklist":
    case "cta":
      return s.items.length ? `<div class="items checklist">${s.items.map((i) => `<div class="item"><span class="box"></span><div data-qa="text" data-role="body">${line(i)}</div></div>`).join("")}</div>` : "";
    case "framework":
      return `<div class="grid${s.items.length === 4 ? " two" : s.items.length === 3 && format === "square" ? " three" : ""}">${s.items.map((i) => `<div class="part" data-qa="text" data-role="body">${i.title ? `<b>${rich(i.title, kw)}</b>` : ""}${i.text ? `<span>${rich(i.text, kw)}</span>` : ""}</div>`).join("")}</div>`;
    case "comparison":
      return `<table class="compare"><tr>${s.columns.slice(0, 2).map((c) => `<th data-qa="text" data-role="label">${esc(c)}</th>`).join("")}</tr>${s.items.map((i) => `<tr><td data-qa="text" data-role="body">${rich(i.title, kw)}</td><td data-qa="text" data-role="body">${rich(i.text, kw)}</td></tr>`).join("")}</table>`;
    default:
      return s.items.length ? `<div class="items">${s.items.map((i) => `<div class="item" data-qa="text" data-role="body">${line(i)}</div>`).join("")}</div>` : "";
  }
}

/** One finished slide as a self-contained HTML page. All text is escaped before keywords are marked. */
export function slideHtml(s: SlideSpec, ctx: SlideContext): string {
  const { width, height } = FORMATS[ctx.format];
  const story = ctx.format === "story";
  const base = ctx.format === "square" ? 0.9 : 1;
  const scale = base * (ctx.scale ?? 1);
  const kw = s.highlight.filter((k) => k.trim());
  const pad = story ? `${REEL_SAFE.top}px ${MARGIN}px ${REEL_SAFE.bottom}px` : `${MARGIN}px`;
  // A number as the eyebrow becomes a large editorial numeral instead of a small label.
  const numeral = /^\d{1,2}$/.test(s.eyebrow.trim()) && ["explanation", "quote", "framework", "comparison", "checklist", "steps"].includes(s.layout) ? s.eyebrow.trim().padStart(2, "0") : "";
  const label = numeral ? "" : s.eyebrow.trim() || (s.layout === "cover" ? TEMPLATES[ctx.template].label : "");
  const count = !story && ctx.total > 1 ? `${String(ctx.index + 1).padStart(2, "0")} / ${String(ctx.total).padStart(2, "0")}` : "";
  const last = ctx.index === ctx.total - 1;
  const showIcon = s.icon !== "none" && !["statistic", "quote", "comparison"].includes(s.layout);

  const content = [
    numeral && `<div class="numeral" data-qa="text" data-role="headline">${numeral}</div>`,
    showIcon && icon(s.icon),
    s.layout === "quote" && `<div class="mark" aria-hidden="true">“</div>`,
    (s.layout === "cover" || s.layout === "cta") && !showIcon && `<i class="rule"></i>`,
    `<h1 data-qa="text" data-role="headline">${rich(s.headline, kw)}</h1>`,
    // On the closing slide the call to action comes last, after any checklist.
    s.layout !== "cta" && s.body.trim() && `<div class="body">${paragraphs(s.body, kw, s.layout === "quote" ? "label" : "body")}</div>`,
    itemsHtml(s, kw, ctx.format),
    s.layout === "cta" && s.body.trim() && `<div class="body">${paragraphs(s.body, kw)}</div>`,
    s.layout === "cta" && ctx.tagline && `<p class="tagline" data-qa="text" data-role="label">${esc(ctx.tagline)}</p>`,
  ].filter(Boolean).join("");

  const { fonts, logo } = brandAssets();
  const classes = ["slide", s.layout, `bg-${s.background}`, story && "story", ctx.logo === "top_left" && "logo-top"].filter(Boolean).join(" ");
  return `<!doctype html><html lang="en"><head><meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src data:; font-src data:; style-src 'unsafe-inline'">
<style>${fonts}${CSS}</style></head>
<body><div class="${classes}" data-background="${s.background}" style="width:${width}px;height:${height}px;padding:${pad};--s:${scale.toFixed(3)};${colours(ctx.palette, s.background)}">
<div class="top">${label ? `<span data-qa="text" data-role="label">${esc(label)}</span>` : "<span></span>"}${count ? `<span class="count" data-qa="text" data-role="label">${count}</span>` : ""}</div>
<main class="safe">${content}</main>
<div class="bottom"><img class="logo" data-qa="logo" src="${logo}" alt="KISHTARA" width="72" height="72"><span data-qa="text" data-role="label">KISHTARA</span>${!story && !last && ctx.total > 1 ? `<span class="swipe" data-qa="text" data-role="label">${ctx.index === 0 ? "Swipe" : ""}${icon("arrow", "")}</span>` : ""}</div>
</div></body></html>`;
}

/**
 * A layout plan made by code from the draft, with no model call. Used for "Quick layout", and
 * to replace any planned slide that adds facts the draft does not have.
 */
export function planFromDraft(d: Draft): SlideSpec[] {
  const reel = d.format === "reel";
  const texts = reel ? [d.hook, ...d.script.map((s) => s.on_screen_text)] : d.script.map((s) => s.on_screen_text);
  return texts.map((raw, n) => {
    const source = reel ? Math.max(1, n) : n + 1;
    const last = n === texts.length - 1 && texts.length > 1;
    const [first = "", ...rest] = raw.trim().split("\n");
    const blocks = rest.join("\n").split(/\n\s*\n/).map((b) => b.trim()).filter(Boolean);
    let layout: Layout = n === 0 ? "cover" : last ? "cta" : "explanation";
    const items: SlideSpec["items"] = [];
    let columns: string[] = [];
    const body: string[] = [];
    for (const block of blocks) {
      const lines = block.split("\n").map((l) => fixGlyphs(l.trim()));
      const raws = block.split("\n").map((l) => l.trim());
      if (items.length || lines.length < 2) body.push(lines.join("\n"));
      else if (lines.every((l) => l.includes(" | "))) {
        const [head, ...rows] = lines.map((l) => l.split(" | ").map((c) => c.trim()));
        columns = head!.slice(0, 2);
        for (const r of rows) items.push({ title: r[0] ?? "", text: r.slice(1).join(" · ") });
        if (layout === "explanation") layout = "comparison";
      } else if (raws.every((l) => /^[☐☑☒✓✔✅□]/u.test(l))) {
        for (const l of lines) items.push({ title: "", text: l });
        if (layout === "explanation") layout = "checklist";
      } else if (lines.every((l) => /^[^:"“]{2,40}:\s+\S/.test(l))) {
        for (const l of lines) { const at = l.indexOf(":"); items.push({ title: l.slice(0, at).trim(), text: l.slice(at + 1).trim() }); }
        if (layout === "explanation") layout = "framework";
      } else body.push(lines.join("\n"));
    }
    const numbered = fixGlyphs(first).match(/^(\d+)[.)]\s+(.+)$/);
    const title = fixGlyphs(first);
    const headline = numbered ? numbered[2]! : title;
    const text = [headline, ...body, ...items.flatMap((i) => [i.title, i.text])].join(" ").toLowerCase();
    const background = layout === "cover" ? (d.template === "build_in_public" ? "ivory" : "burgundy") : layout === "cta" ? "burgundy" : "ivory";
    return {
      layout,
      background,
      eyebrow: numbered ? numbered[1]!.padStart(2, "0") : "",
      headline,
      body: body.join("\n\n"),
      items,
      columns,
      highlight: d.keywords.filter((k) => k.trim() && text.includes(k.toLowerCase())).slice(0, 3),
      icon: "none",
      source,
    } satisfies SlideSpec;
  });
}
