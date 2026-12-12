import type { BrandBrain, Draft } from "./domain.ts";

/**
 * KISHTARA's Instagram templates. Colours come from the Brand Brain, so changing a HEX value
 * there changes every brief and preview. Sizes and layout live here, once.
 */
export const TEMPLATES = {
  educational_carousel: { name: "Educational carousel", label: "Explained", use: "explains one idea over several slides", cover: "burgundy" },
  ai_marketing_tips: { name: "AI marketing tips", label: "AI marketing tips", use: "a numbered list of tips, one per slide", cover: "burgundy" },
  ai_tools_comparison: { name: "AI tools comparison", label: "Compared", use: "compares options side by side", cover: "split" },
  build_in_public: { name: "Build-in-public update", label: "Build in public", use: "a true update about building KISHTARA", cover: "ivory" },
  reel_cover: { name: "Reel cover", label: "", use: "the cover and on-screen text of every Reel", cover: "burgundy" },
  quote_insight: { name: "Quote or insight", label: "", use: "one strong statement on a single image", cover: "burgundy" },
  tutorial: { name: "Tutorial", label: "Tutorial", use: "steps or a prompt the reader can follow", cover: "burgundy" },
} as const;
export type TemplateId = keyof typeof TEMPLATES;
export const TEMPLATE_IDS = Object.keys(TEMPLATES) as [TemplateId, ...TemplateId[]];

const FONTS = { headline: "Playfair Display SemiBold", body: "Inter Regular", strong: "Inter SemiBold" };
const POST = { width: 1080, height: 1350, margin: 96, cover: 104, headline: 72, body: 42, small: 28, logo: 72 };
const REEL = { width: 1080, height: 1920, margin: 96, cover: 116, headline: 84, body: 52, small: 32, logo: 88 };
/** Reels: nothing important in the top 250 px or the bottom 400 px, where Instagram puts its own buttons and text. */
const REEL_SAFE = { top: 250, bottom: 400 };
const sizes = (t: TemplateId) => (t === "reel_cover" ? REEL : POST);

const COLOURS = { burgundy: "Deep burgundy", ivory: "Warm ivory", accent: "Burgundy accent", charcoal: "Charcoal" } as const;
export type Palette = Record<keyof typeof COLOURS, string>;

/** Reads the four colours from lines like "Deep burgundy: #3A0E0F". Null when any is missing. */
export function palette(brain: BrandBrain): Palette | null {
  const found = Object.entries(COLOURS).map(([key, name]) => [key, brain.brand_guidelines?.match(new RegExp(`${name}\\s*:\\s*(#[0-9a-f]{6})\\b`, "i"))?.[1]?.toUpperCase()]);
  return found.every(([, hex]) => hex) ? (Object.fromEntries(found) as Palette) : null;
}

/** The exact part of a visual brief. It is written by code, so no agent can get a value wrong. */
export function visualSpec(t: TemplateId, hex: Palette, slides: number): string {
  const p = Object.fromEntries(Object.entries(COLOURS).map(([key, name]) => [key, `${name.toLowerCase()} ${hex[key as keyof Palette]}`])) as Palette;
  const s = sizes(t);
  const burgundy = `${p.burgundy} background, ${p.ivory} text`;
  const ivory = `${p.ivory} background, ${p.burgundy} headline, ${p.charcoal} body`;
  const cover = { burgundy, ivory: `${ivory}, with a 24 px ${p.burgundy} bar down the left edge`, split: `top 60% ${p.burgundy} with the headline in ${p.ivory}, bottom 40% ${p.ivory} with ${p.charcoal} text` }[TEMPLATES[t].cover];
  const reel = t === "reel_cover";
  return [
    `**Template:** ${TEMPLATES[t].name}`,
    `**Size:** ${s.width} × ${s.height} px${reel ? "" : `, ${slides} ${slides === 1 ? "image" : "slides"}`}`,
    `**${slides === 1 && !reel ? "Image" : "Cover"}:** ${cover}`,
    reel ? `**Scenes:** full frames use ${ivory}. Text over footage is ${p.ivory} on a solid ${p.burgundy} panel, or ${p.charcoal} on a solid ${p.ivory} panel. End card: ${burgundy}` : slides > 1 && `**Inner slides:** ${ivory}. Last slide: ${burgundy}`,
    `**Headlines:** ${FONTS.headline}, ${s.cover} px on the cover and ${s.headline} px elsewhere, left-aligned`,
    `**Body:** ${FONTS.body}, ${s.body} px, never below ${s.small + 6} px. Labels: ${FONTS.strong}, ${s.small} px`,
    `**Keywords:** ${FONTS.strong} in ${p.accent} on ivory. On burgundy they stay ${p.ivory}, in italics in a headline and SemiBold in body text, because burgundy would not be readable there`,
    reel
      ? `**Layout:** ${s.margin} px side margins. Keep text out of the top ${REEL_SAFE.top} px and bottom ${REEL_SAFE.bottom} px. Keep the cover headline in the middle 1080 × 1350 px, which the profile grid shows`
      : `**Layout:** ${s.margin} px margins on all sides, ${TEMPLATES[t].label ? `label “${TEMPLATES[t].label}” at the top` : "no label"}, logo and slide number on the bottom line`,
    `**Logo:** KISHTARA mark (brand/logo-mark.png), ${s.logo} × ${s.logo} px, ${reel ? `${s.margin} px from the left and ${REEL_SAFE.top} px from the top` : `${s.margin} px from the left and bottom edges`}. Keep its proportions and colours. On ivory it stays on its own burgundy square`,
  ].filter(Boolean).map((line) => `- ${line}`).join("\n");
}

export const esc = (text: string) => text.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
/** Escapes first, then marks the keywords, so text can never become HTML. */
export function rich(text: string, keywords: string[]) {
  const words = keywords.map((k) => esc(k.trim())).filter(Boolean).sort((a, b) => b.length - a.length).map((k) => k.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"));
  return words.length ? esc(text).replace(new RegExp(`(?<![\\w&#])(${words.join("|")})(?!\\w)`, "gi"), "<em>$1</em>") : esc(text);
}

export interface Slide { text: string; }
/** One artboard. The first line is the headline. "A | B" lines become a comparison, and quoted prompts get a panel. */
function artboard(t: TemplateId, slides: Slide[], n: number, keywords: string[]) {
  const s = sizes(t);
  const cover = n === 0;
  const last = n === slides.length - 1 && !cover;
  const look = cover ? TEMPLATES[t].cover : last ? "burgundy" : "ivory";
  const [first = "", ...rest] = slides[n]!.text.trim().split("\n").map((l) => l.trim());
  const numbered = !cover && (t === "ai_marketing_tips" || t === "tutorial") ? first.match(/^(\d+)[.)]\s+(.{1,45})$/) : null;
  const blocks = rest.join("\n").split(/\n{2,}/).filter((b) => b.trim());
  const body = blocks.map((block) => {
    const lines = block.trim().split("\n");
    if (lines.every((l) => l.includes(" | "))) return `<table>${lines.map((l, r) => `<tr>${l.split(" | ").map((c) => (r ? `<td>${rich(c, keywords)}</td>` : `<th>${esc(c)}</th>`)).join("")}</tr>`).join("")}</table>`;
    const prompt = /^[“"]/.test(lines[0]!) && /[”"]$/.test(lines.at(-1)!);
    return `<p${prompt ? ' class="prompt"' : ""}>${lines.map((l) => rich(l, keywords)).join("<br>")}</p>`;
  }).join("");
  // Long slides step down in size, but never below what is readable on a phone.
  const length = rest.join(" ").length;
  const size = length > 330 ? s.body - 8 : length > 230 ? s.body - 4 : s.body;
  return `<section class="board ${look} ${t}${cover ? " cover" : ""}" style="width:${s.width}px;height:${s.height}px;--body:${size}px">
<header>${esc(TEMPLATES[t].label)}</header>
<main>${numbered ? `<b class="number">${numbered[1]}</b>` : ""}<h1>${rich(numbered ? numbered[2]! : first, keywords)}</h1><div class="text">${body}</div></main>
<footer><i class="logo"></i><span>KISHTARA</span>${slides.length > 1 ? `<small>${n + 1}/${slides.length}</small>` : ""}</footer></section>`;
}

const face = (family: string, file: string, weight: number, style = "normal") => `@font-face{font-family:"${family}";src:url(/brand/${file}) format("woff2");font-weight:${weight};font-style:${style}}`;
function css(p: Palette) {
  const logo = (size: number) => `width:${size}px;height:${size}px;background:url(/brand/logo-mark.png) 0 0/100% 100%`;
  return `${face("Playfair Display", "playfair-display-latin-600-normal.woff2", 600)}${face("Playfair Display", "playfair-display-latin-600-italic.woff2", 600, "italic")}${face("Inter", "inter-latin-400-normal.woff2", 400)}${face("Inter", "inter-latin-600-normal.woff2", 600)}
*{box-sizing:border-box;margin:0}body{background:transparent;font-family:Inter,sans-serif}
.strip{display:flex;gap:56px;align-items:flex-start;zoom:.26;margin-bottom:56px;width:max-content}
h2{font:600 15px/1.4 Inter,sans-serif;color:${p.charcoal};background:${p.ivory};padding:8px 12px;margin-bottom:10px;position:sticky;left:0;width:max-content}
.board{flex:none;display:flex;flex-direction:column;padding:${POST.margin}px;overflow:hidden;position:relative;font-size:var(--body);line-height:1.42}
.burgundy{background:${p.burgundy};color:${p.ivory}}.ivory{background:${p.ivory};color:${p.charcoal}}.ivory h1{color:${p.burgundy}}
.split{background:linear-gradient(${p.burgundy} 60%,${p.ivory} 60%);color:${p.charcoal}}.split header,.split h1{color:${p.ivory}}
header{font-weight:600;font-size:${POST.small}px;line-height:1.3}
main{flex:1;min-height:0;display:flex;flex-direction:column;justify-content:center;gap:44px;padding:40px 0}
h1{font:600 ${POST.headline}px/1.12 "Playfair Display",Georgia,serif;letter-spacing:-.01em;text-wrap:balance;overflow-wrap:break-word}
.cover h1{font-size:${POST.cover}px;line-height:1.06}
.text{display:flex;flex-direction:column;gap:30px;overflow-wrap:break-word}
em{font-style:normal;font-weight:600;color:${p.accent}}h1 em{font-weight:inherit;font-style:italic}
.burgundy em,.split h1 em{color:${p.ivory}}
.prompt{border:2px solid currentColor;padding:36px}
.number{font:600 190px/.8 "Playfair Display",Georgia,serif;color:${p.accent}}.burgundy .number{color:${p.ivory}}
table{border-collapse:collapse;width:100%;table-layout:fixed}th,td{text-align:left;vertical-align:top;padding:24px 36px 24px 0;border-bottom:2px solid currentColor}th{font-weight:600}
footer{display:flex;align-items:center;gap:20px;font-weight:600;font-size:${POST.small}px;letter-spacing:.14em}footer small{margin-left:auto;font-size:inherit;font-weight:400;letter-spacing:0}
.logo{${logo(POST.logo)}}
.build_in_public.cover{border-left:24px solid ${p.burgundy};padding-left:${POST.margin}px}
.split main{flex:none;height:640px}.split footer{margin-top:auto}.split .text{position:absolute;top:calc(60% + 60px);left:${POST.margin}px;right:${POST.margin}px}
.reel_cover{padding:${REEL_SAFE.top}px ${REEL.margin}px ${REEL_SAFE.bottom}px}.reel_cover header{display:none}.reel_cover footer{order:-1;font-size:${REEL.small}px}.reel_cover .logo{${logo(REEL.logo)}}.reel_cover h1{font-size:${REEL.cover}px}
.quote_insight h1{font-size:${POST.cover}px}`;
}
const page = (p: Palette, content: string) => `<!doctype html><html lang="en"><meta charset="utf-8"><title>KISHTARA visuals</title><style>${css(p)}</style><body>${content}</body></html>`;
const strip = (t: TemplateId, slides: Slide[], keywords: string[]) => `<div class="strip">${slides.map((_, n) => artboard(t, slides, n, keywords)).join("")}</div>`;

/** A layout preview of a draft: every slide of a post, or the cover of a Reel. */
export function draftPreview(d: Draft, p: Palette) {
  const slides = d.template === "reel_cover" ? [{ text: d.hook }] : d.script.map((s) => ({ text: s.on_screen_text }));
  return page(p, strip(d.template, slides, d.keywords));
}

const SAMPLES: Record<TemplateId, { keywords: string[]; slides: string[] }> = {
  educational_carousel: { keywords: ["four parts", "one job"], slides: ["An AI marketing team needs four parts.", "Specialists\n\nEach agent has one job and clear instructions.\n\nOne writes. A different one checks.", "Which part is missing from yours?\n\nSave this for your next set-up."] },
  ai_marketing_tips: { keywords: ["better briefs", "what is missing"], slides: ["Three ways to write better briefs with AI", "1. Ask what is missing\n\nBefore any copy, have AI list the facts your notes leave out.", "Save this for your next brief."] },
  ai_tools_comparison: { keywords: ["agent"], slides: ["Saved prompt or AI agent?\n\nHow to choose for one marketing task", "Compare the job, not the tool\n\nSaved prompt | Agent\nOne step | Several steps\nYou start it each time | Works through a goal\nYou check the answer | You approve the result", "Start with the simplest one that does the job."] },
  build_in_public: { keywords: ["wrong"], slides: ["Our AI planner got our own page wrong.", "The cause\n\nWe had not given it our positioning or our content pillars.", "Follow KISHTARA to see how we build ours."] },
  reel_cover: { keywords: ["its own"], slides: ["Don’t let AI check its own captions."] },
  quote_insight: { keywords: ["can fail"], slides: ["A good check is one a draft can fail."] },
  tutorial: { keywords: ["Missing"], slides: ["Turn messy notes into a campaign brief", "1. Ask for three lists\n\n“Sort these notes into Confirmed, Missing and Assumed. Do not write any copy yet.”\n\nRead Missing first.", "Save this for your next launch."] },
};
export const templateGallery = (p: Palette) => page(p, TEMPLATE_IDS.map((t) => `<h2>${esc(TEMPLATES[t].name)}</h2>${strip(t, SAMPLES[t].slides.map((text) => ({ text })), SAMPLES[t].keywords)}`).join(""));
