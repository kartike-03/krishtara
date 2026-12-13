import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { CHARACTER_ROOT } from "../src/characters.ts";
import type { Draft } from "../src/domain.ts";
import { decodePng, hexToRgb, pngSize } from "../src/png.ts";
import { POSES, renderedPoses } from "../src/poses.ts";
import { findChrome, openRenderer } from "../src/render.ts";
import { densityProblems, FORMATS, planFromDraft, slideHtml, type SlideSpec } from "../src/slides.ts";
import { checkSlide, INSPECT, type Measure } from "../src/visual-qa.ts";

const PALETTE = { burgundy: "#3A0E0F", ivory: "#FFF7F5", accent: "#641717", charcoal: "#1A1A1A" };
const base = (over: Partial<SlideSpec> = {}): SlideSpec => ({
  layout: "explanation", background: "ivory", eyebrow: "", headline: "Save the prompt once", body: "Reuse it every Friday.",
  items: [], columns: [], highlight: [], icon: "none", source: 1, ...over,
});
const ctx = (index = 0, total = 5) => ({ palette: PALETTE, format: "portrait" as const, index, total, template: "educational_carousel" as const, tagline: "Promote. Connect. Grow." });

test("the pose library holds every pose as a transparent cut-out of the permanent characters", () => {
  const poses = renderedPoses();
  assert.deepEqual([...poses.keys()], POSES.map((p) => p.id), "every defined pose is rendered, in order");
  for (const p of poses.values()) {
    const png = readFileSync(join(CHARACTER_ROOT, "poses", p.file));
    assert.deepEqual(pngSize(png), { width: p.width, height: p.height });
    assert.equal(png[25], 6, `${p.id} is an RGBA PNG (with transparency)`);
  }
  const manifest = JSON.parse(readFileSync(join(CHARACTER_ROOT, "poses", "poses.json"), "utf8"));
  assert.match(manifest.note, /make-poses\.ts/);
});

test("a slide shows the chosen character with its bubble, alternating sides; Reel frames never get one", () => {
  const right = slideHtml(base({ character: "claude-thinking", bubble: "Save once." }), ctx(2));
  assert.match(right, /data-qa="character"[^>]*right:48px/);
  assert.match(right, /<img src="data:image\/png;base64,/);
  assert.match(right, /class="bubble"[^>]*><span data-qa="text" data-role="body">Save once\.<\/span>/);
  assert.doesNotMatch(right, /class="slide[^"]*cast-left/);
  const left = slideHtml(base({ character: "human-confused" }), ctx(1));
  assert.match(left, /class="slide[^"]*cast-left/);
  assert.match(left, /data-qa="character"[^>]*left:48px/);
  assert.doesNotMatch(slideHtml(base({ character: "none" }), ctx()), /data-qa="character"/);
  assert.doesNotMatch(slideHtml(base({ character: "claude-happy" }), { ...ctx(), format: "story" }), /data-qa="character"/);
  assert.match(slideHtml(base({ character: "claude-happy" }), ctx()), /padding-bottom:\d+px/, "the text leaves room for the character");
});

test("drawn visuals: a chat with both faces, a phone showing the caption, and a ladder with the highlighted rung", () => {
  const chat = slideHtml(base({ visual: "chat", items: [{ title: "Human", text: "Write my caption." }, { title: "Claude", text: "Ask, edit, post." }] }), ctx());
  assert.equal((chat.match(/class="msg human"/g) ?? []).length, 1);
  assert.equal((chat.match(/class="msg claude"/g) ?? []).length, 1);
  assert.equal((chat.match(/class="av (human|claude)"><img src="data:image\/png/g) ?? []).length, 2);
  const phone = slideHtml(base({ visual: "phone", body: "\"Exciting news!!! We are launching!!!\"" }), ctx());
  assert.match(phone, /class="pcap"[^>]*>Exciting news!!! We are launching!!!</);
  assert.doesNotMatch(phone, /class="body"/, "the caption is not repeated under the phone");
  const ladder = slideHtml(base({ visual: "ladder", highlight: ["Saved workflow"], items: ["Prompt", "Saved workflow", "Agent", "Team"].map((title) => ({ title, text: "" })) }), ctx());
  assert.equal((ladder.match(/class="rung/g) ?? []).length, 4);
  assert.match(ladder, /class="rung on"><span class="n">2<\/span>/);
  const numbered = slideHtml(base({ visual: "ladder", items: [{ title: "1. Prompt", text: "" }, { title: "2. Saved workflow", text: "" }] }), ctx());
  assert.match(numbered, /<span class="n">1<\/span><div data-qa="text" data-role="body"><b>Prompt<\/b>/, "a number in the label is not shown twice");
});

test("density rules cover the new parts: bubbles stay short, chats and ladders need items, a phone needs a caption", () => {
  assert.match(densityProblems(base({ bubble: "one two three four five six seven eight nine ten eleven" }), "portrait").join(), /speech bubble has 11 words/);
  assert.match(densityProblems(base({ visual: "chat", items: [{ title: "Human", text: "Hi" }] }), "portrait").join(), /chat slide needs at least 2 items/);
  assert.match(densityProblems(base({ visual: "phone", body: "" }), "portrait").join(), /phone visual needs the post's caption/);
  assert.deepEqual(densityProblems(base({ character: "claude-happy", bubble: "Save once." }), "portrait"), []);
});

test("Quick layout gives posts a character per slide: alternating, the duo at the end, none on dense slides", () => {
  const draft = {
    format: "carousel", template: "educational", hook: "h", keywords: [], takeaway: "", cta: "", creative_brief: "",
    script: [
      { seconds: 0, visual: "", voiceover: "", on_screen_text: "Why your AI captions sound the same" },
      { seconds: 0, visual: "", voiceover: "", on_screen_text: "Write your take first\n\nAI writes the rest." },
      { seconds: 0, visual: "", voiceover: "", on_screen_text: "Four parts\n\nGoal: one\nAudience: two\nVoice: three\nProof: four" },
      { seconds: 0, visual: "", voiceover: "", on_screen_text: "Paste your best post\n\nThen ask for three hooks." },
      { seconds: 0, visual: "", voiceover: "", on_screen_text: "Which one are you?\n\nTell us below." },
    ],
  } as unknown as Draft;
  const plan = planFromDraft(draft);
  assert.equal(plan[0]!.character, "human-confused", "a question on the cover gets the confused Human");
  assert.equal(plan[2]!.character, "none", "4 items leave no room");
  assert.equal(plan.at(-1)!.layout, "cta");
  assert.match(plan.at(-1)!.character!, /^duo-/);
  assert.notEqual(plan[1]!.character, plan[3]!.character);
  assert.ok(plan.every((s) => s.bubble === ""), "no invented bubble text without a planner");
});

test("rendered with characters and visuals, slides pass every QA check and keep their background corners", { skip: !findChrome() && "Chrome or Chromium not found" }, async () => {
  const r = await openRenderer();
  try {
    const specs: SlideSpec[] = [
      base({ layout: "cover", background: "burgundy", headline: "You don't need an AI team. Yet.", body: "", character: "human-confused", bubble: "Wait, I don't?" }),
      base({ character: "claude-happy", bubble: "Save once." }),
      base({ layout: "steps", visual: "chat", body: "", items: [{ title: "Human", text: "Write my caption." }, { title: "Claude", text: "Ask, edit, post." }], character: "human-thinking" }),
      base({ layout: "steps", visual: "ladder", body: "", highlight: ["Agent"], items: ["Prompt", "Saved workflow", "Agent"].map((title) => ({ title, text: "" })), character: "claude-thinking" }),
      base({ layout: "cta", background: "burgundy", headline: "Which rung are you on?", body: "Comment below.", character: "duo-talking" }),
    ];
    for (const [i, s] of specs.entries()) {
      for (const format of ["portrait", "square"] as const) {
        const res = await r.render<Measure>(slideHtml(s, { ...ctx(i, specs.length), format }), FORMATS[format], INSPECT);
        const problems = checkSlide({ spec: s, format, palette: PALETTE, png: res.png, measure: res.measure, sourceText: JSON.stringify(specs) });
        assert.deepEqual(problems.map((p) => p.message), [], `slide ${i + 1} (${s.layout}, ${format})`);
        const px = decodePng(res.png);
        const bg = hexToRgb(PALETTE[s.background]);
        const corner = px.at(px.width - 4, px.height - 4);
        assert.ok(Math.abs(corner[0]! - bg[0]!) + Math.abs(corner[1]! - bg[1]!) + Math.abs(corner[2]! - bg[2]!) < 8, "the bottom-right corner stays background");
      }
    }
  } finally {
    r.close();
  }
});

test("the pose renderer script and its library builder exist and never write the models", () => {
  const script = readFileSync(join(CHARACTER_ROOT, "scripts", "render_poses.py"), "utf8");
  assert.doesNotMatch(script, /save_as_mainfile|save_mainfile/);
  assert.ok(existsSync(new URL("../scripts/make-poses.ts", import.meta.url)));
});
