import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { inflateRawSync, crc32 } from "node:zlib";
import { AGENT_IDS, AGENTS } from "../src/agents.ts";
import { CMO_TOOL_NAMES } from "../src/cmo.ts";
import type { Draft } from "../src/domain.ts";
import type { Llm } from "../src/llm.ts";
import { decodePng, hexToRgb, pngSize } from "../src/png.ts";
import { findChrome, openRenderer } from "../src/render.ts";
import { createApp } from "../src/server.ts";
import { densityProblems, FORMATS, LAYOUTS, planFromDraft, slideHtml, type SlideSpec } from "../src/slides.ts";
import { Store } from "../src/store.ts";
import { decideVisuals, editSlide, exportZip, regenerateSlide, runVisuals, startVisuals, type StudioDeps } from "../src/studio.ts";
import { checkSlide, contrast, INSPECT, type Measure } from "../src/visual-qa.ts";
import { palette } from "../src/visual.ts";
import { zip } from "../src/zip.ts";

const { brain } = JSON.parse(readFileSync(new URL("../brand/kishtara.json", import.meta.url), "utf8"));
const colours = palette(brain)!;
const noChrome = !findChrome() && "Google Chrome or Chromium is not installed";

const DRAFT: Draft = {
  format: "carousel", template: "educational_carousel", keywords: ["org chart", "one job"], hook: "Your AI marketing needs an org chart.",
  script: [
    "Your AI marketing needs an org chart.\n\nFour roles, explained simply.",
    "Give each job an owner\n\nHuman founder: approves\nCMO agent: runs the workflow\nSpecialist agents: do the tasks",
    "Specialist agents\n\nThey do one job each.\n\nAgent | Job\nResearch | Finds the facts\nCopywriting | Writes the posts",
    "Which role is missing?\n\n☐ Someone runs the workflow\n☐ A person approves\n\nSave this for your next launch.",
  ].map((on_screen_text) => ({ seconds: 0, visual: "v", voiceover: "", on_screen_text })),
  takeaway: "Split AI marketing into roles.", caption: "Caption", cta: "Save this for your next launch.", hashtags: ["#AIMarketing"], creative_brief: "Burgundy lines", alt_text: "Four slides",
};
const REEL: Draft = { ...DRAFT, format: "reel", template: "reel_cover", hook: "Stop giving one AI chat every job.", script: [
  { seconds: 3, visual: "Phone on desk", voiceover: "Stop giving one AI chat every job.", on_screen_text: "One chat, every job?" },
  { seconds: 12, visual: "Three chat windows", voiceover: "Split it in three.", on_screen_text: "Split it into three chats" },
  { seconds: 10, visual: "End card", voiceover: "Save this.", on_screen_text: "Save this for your next launch" },
] };

const spec = (over: Partial<SlideSpec> = {}): SlideSpec => ({ layout: "explanation", background: "ivory", eyebrow: "", headline: "Give each job an owner", body: "They do one job each.", items: [], columns: [], highlight: ["one job"], icon: "layers", source: 2, ...over });

/** Answers as the Visual Planner. `change` can alter the slides it returns. */
function planner(change: (slides: SlideSpec[], inputs: any) => SlideSpec[] = (s) => s) {
  const calls: any[] = [];
  const llm: Llm = async (r) => {
    assert.match(r.system, /You are the Visual Planner/);
    const { task } = JSON.parse((r.messages[0]!.content as string).split("\n\n").slice(1).join("\n\n"));
    const inputs = JSON.parse(task.required_inputs);
    calls.push(inputs);
    const base = planFromDraft(inputs.content_type === "reel" ? REEL : DRAFT).map((s, i) => (i === 1 ? { ...s, icon: "people" as const } : s));
    const data = inputs.current_slide ? { slide: change([{ ...inputs.current_slide, headline: "Every job needs one owner", layout: "framework" }], inputs)[0] }
      : inputs.failing ? { slides: inputs.failing.map((f: any) => ({ number: f.number, slide: { ...f.slide, body: "", items: f.slide.items.slice(0, 2) } })) }
      : { slides: change(base, inputs) };
    const input = { status: "COMPLETED", output: "Planned", evidence: [], issues: [], recommendations: [], next_action: "", data };
    return { stop_reason: "tool_use", content: [{ type: "tool_use", id: "x", name: "submit_result", input }], usage: { input_tokens: 1, output_tokens: 1 }, container: null } as any;
  };
  return { llm, calls };
}

function setup(draft: Draft = DRAFT, file = ":memory:") {
  const store = new Store(file);
  const client = store.createClient("KISHTARA", brain);
  client.createWeek("2026-12-14");
  client.planWeek("2026-12-14", "s", [{ date: "2026-12-14", kind: draft.format === "reel" ? "REEL" : "POST", plan: { topic: "Org chart", pillar: "AI agents", goal: "saves", angle: "", takeaway: "", relevance: "" } }]);
  const item = client.listContent()[0]!;
  client.updateContent(item.id, "copywriter", "content.ready", { status: "AWAITING_APPROVAL", draft, review: "Passed" });
  const root = mkdtempSync(join(tmpdir(), "kishtara-out-"));
  return { store, client, item: client.contentItem(item.id), root, cleanup: () => rmSync(root, { recursive: true, force: true }) };
}

async function renderOne(s: SlideSpec, format: keyof typeof FORMATS = "portrait", p = colours, mutate = (h: string) => h) {
  const r = await openRenderer();
  try {
    const out = await r.render<Measure>(mutate(slideHtml(s, { palette: p, format, index: 1, total: 4, template: "educational_carousel" })), FORMATS[format], INSPECT);
    return { ...out, problems: checkSlide({ spec: s, format, palette: colours, png: out.png, measure: out.measure, sourceText: JSON.stringify(DRAFT) }) };
  } finally {
    r.close();
  }
}

/** Reads a stored ZIP back and checks every file's checksum. */
function unzip(data: Buffer) {
  const files: Record<string, Buffer> = {};
  for (let at = 0; data.readUInt32LE(at) === 0x04034b50; ) {
    const method = data.readUInt16LE(at + 8), crc = data.readUInt32LE(at + 14), size = data.readUInt32LE(at + 18), nameLength = data.readUInt16LE(at + 26), extra = data.readUInt16LE(at + 28);
    const name = data.toString("utf8", at + 30, at + 30 + nameLength);
    const raw = data.subarray(at + 30 + nameLength + extra, at + 30 + nameLength + extra + size);
    const body = method ? inflateRawSync(raw) : raw;
    assert.equal(crc32(body), crc, `checksum of ${name}`);
    files[name] = body;
    at += 30 + nameLength + extra + size;
  }
  return files;
}

test("the draft becomes slide specs without a model call: cover, framework, comparison, checklist, CTA", () => {
  const slides = planFromDraft(DRAFT);
  assert.deepEqual(slides.map((s) => s.layout), ["cover", "framework", "comparison", "cta"]);
  assert.deepEqual(slides[1]!.items[0], { title: "Human founder", text: "approves" });
  assert.deepEqual(slides[2]!.columns, ["Agent", "Job"]);
  assert.deepEqual(slides[3]!.items.map((i) => i.text), ["Someone runs the workflow", "A person approves"], "checkbox symbols the fonts lack are removed");
  assert.equal(slides[3]!.body, "Save this for your next launch.");
  assert.deepEqual(slides.map((s) => s.background), ["burgundy", "ivory", "ivory", "burgundy"]);
  const reel = planFromDraft(REEL);
  assert.equal(reel.length, 4);
  assert.equal(reel[0]!.headline, REEL.hook);
});

test("text density and empty slides are caught before rendering", () => {
  assert.deepEqual(densityProblems(spec(), "portrait"), []);
  assert.match(densityProblems(spec({ headline: "" }), "portrait").join(), /empty/);
  assert.match(densityProblems(spec({ layout: "steps" }), "portrait").join(), /at least 2 items/);
  assert.match(densityProblems(spec({ body: "word ".repeat(60) }), "portrait").join(), /Too much text: 65 words/);
  assert.deepEqual(densityProblems(spec({ body: "word ".repeat(28) }), "portrait"), []);
  assert.match(densityProblems(spec({ body: "word ".repeat(28) }), "square").join(), /body has 28 words, the limit is 30|^$/);
  assert.match(densityProblems(spec({ layout: "statistic", headline: "Four roles in one team today" }), "portrait").join(), /limit is 4/);
});

test("slide text is escaped, and only brand colours and fonts are written into the page", () => {
  const html = slideHtml(spec({ headline: "<img src=x onerror=alert(1)> one job" }), { palette: colours, format: "portrait", index: 0, total: 3, template: "tutorial" });
  assert.ok(!html.includes("<img src=x"));
  assert.match(html, /&#60;img src=x/);
  assert.match(html, /<em>one job<\/em>/);
  const hexes = new Set(html.replace(/base64,[^)"]+/g, "").match(/#[0-9A-F]{6}\b/gi)!.map((h) => h.toUpperCase()));
  assert.deepEqual([...hexes].sort(), Object.values(colours).sort());
  assert.match(html, /Content-Security-Policy/);
  assert.ok(contrast({ r: 255, g: 247, b: 245, a: 1 }, { ...Object.fromEntries(["r", "g", "b"].map((k, i) => [k, hexToRgb(colours.burgundy)[i]])), a: 1 } as any) > 7);
});

test("every layout renders in every format at the exact size and passes QA", { skip: noChrome }, async () => {
  const items = [{ title: "Plan", text: "sets the goal" }, { title: "Write", text: "makes the post" }, { title: "Check", text: "finds the gaps" }];
  const r = await openRenderer();
  try {
    for (const format of ["portrait", "square", "story"] as const) {
      for (const layout of LAYOUTS) {
        const s = spec({
          layout, items: ["comparison", "steps", "framework", "checklist"].includes(layout) ? items : [], columns: layout === "comparison" ? ["Job", "What it does"] : [],
          headline: layout === "statistic" ? "4" : "Give each job an owner", background: layout === "cover" || layout === "cta" ? "burgundy" : layout === "quote" ? "charcoal" : "ivory",
        });
        const out = await r.render<Measure>(slideHtml(s, { palette: colours, format, index: 1, total: 4, template: "educational_carousel", tagline: "Promote. Connect. Grow." }), FORMATS[format], INSPECT);
        assert.deepEqual(pngSize(out.png), { width: FORMATS[format].width, height: FORMATS[format].height }, `${format} ${layout}`);
        assert.equal(pngSize(out.preview).width, Math.round(FORMATS[format].width * 0.4));
        const problems = checkSlide({ spec: s, format, palette: colours, png: out.png, measure: out.measure, sourceText: "4 roles" });
        assert.deepEqual(problems, [], `${format} ${layout}`);
        // Real pixels: the planned background, exactly.
        assert.deepEqual(decodePng(out.png).at(FORMATS[format].width - 4, 4), hexToRgb(colours[s.background]), `${format} ${layout} background`);
      }
    }
  } finally {
    r.close();
  }
});

test("the logo is the original file, square, inside the margins at the bottom left (top left on Reels)", { skip: noChrome }, async () => {
  const post = await renderOne(spec());
  assert.deepEqual(post.measure.logo.rect, { left: 96, top: 1350 - 96 - 72, width: 72, height: 72 });
  assert.equal(post.measure.logo.naturalWidth, 1040);
  const reel = await renderOne(spec(), "story");
  assert.equal(reel.measure.logo.rect.left, 96);
  assert.equal(reel.measure.logo.rect.top, 250);
  const missing = await renderOne(spec(), "portrait", colours, (h) => h.replace(/src="data:image\/png;base64,[^"]+"/, 'src=""'));
  assert.match(missing.problems.map((p) => p.message).join(), /logo is missing/);
  const stretched = await renderOne(spec(), "portrait", colours, (h) => h.replace('class="logo"', 'class="logo" style="width:140px"'));
  assert.match(stretched.problems.map((p) => p.message).join(), /stretched/);
});

test("QA catches off-brand colours, low contrast, missing fonts and overflowing text", { skip: noChrome }, async () => {
  const green = await renderOne(spec(), "portrait", { ...colours, accent: "#00AA00" });
  assert.match(green.problems.map((p) => p.message).join(), /#00AA00, which is not a brand colour/);
  const dim = await renderOne(spec(), "portrait", { ...colours, charcoal: "#F5ECEA" });
  assert.ok(dim.problems.some((p) => p.code === "contrast"));
  const noFonts = await renderOne(spec(), "portrait", colours, (h) => h.replace(/@font-face\{[^}]+\}/g, ""));
  assert.ok(noFonts.problems.some((p) => p.code === "font" && /Playfair/.test(p.message)));
  const long = await renderOne(spec({ layout: "steps", headline: "Give each job an owner before you write anything", items: Array.from({ length: 5 }, (_, i) => ({ title: `Step ${i}`, text: "write the brief with every fact you know" })) }), "square");
  assert.ok(long.problems.some((p) => p.code === "overflow" || p.code === "density"), "too much text is never passed");
  const huge = await renderOne(spec({ layout: "framework", items: [{ title: "Plan", text: "sets the goal" }, { title: "Write", text: "makes the post" }, { title: "Check", text: "finds gaps" }] }), "portrait", colours, (h) => h.replace("--s:1.000", "--s:2.400"));
  assert.ok(huge.problems.some((p) => p.code === "overflow"), "text taller than the slide is caught");
});

test("a carousel is planned, rendered, checked and saved with metadata; numbers the draft lacks are replaced", { skip: noChrome }, async (t) => {
  const { client, item, root, cleanup } = setup();
  t.after(cleanup);
  const { llm, calls } = planner((slides) => slides.map((s, i) => (i === 2 ? { ...s, body: "They do one job each. 87% of teams agree." } : s)));
  const id = startVisuals(client, item.id, { format: "portrait", planner: "agent" });
  await runVisuals({ llm, root }, client, id);
  const set = client.visualSet(id);
  assert.equal(set.status, "READY", JSON.stringify(set.slides.map((s) => s.problems)));
  assert.equal(calls.length, 1, "one model call for the whole carousel");
  assert.equal(set.slides.length, 4);
  assert.ok(set.slides.every((s) => s.status === "READY" && s.problems.length === 0));
  assert.match(set.slides[2]!.corrections.join(), /numbers the draft does not contain/);
  assert.doesNotMatch(set.slides[2]!.spec.body, /87%/);
  const dir = join(root, set.dir);
  assert.match(set.dir, /^instagram\/2026-12-14\/post-item_\w+\/v1$/);
  for (const f of ["carousel/slide-01.png", "carousel/slide-04.png", "preview/slide-01.png", "metadata.json"]) assert.ok(existsSync(join(dir, f)), f);
  const meta = JSON.parse(readFileSync(join(dir, "metadata.json"), "utf8"));
  assert.equal(meta.item_id, item.id);
  assert.equal(meta.status, "READY");
  assert.equal(meta.published, false);
  assert.equal(meta.slides[0].file, "carousel/slide-01.png");
  assert.equal(client.listTasks().filter((t) => t.agent === "visual_planner").length, 1);
});

test("one slide can be regenerated or edited; the old file is kept and the rest stay as they were", { skip: noChrome }, async (t) => {
  const { client, item, root, cleanup } = setup();
  t.after(cleanup);
  const deps: StudioDeps = { llm: planner().llm, root };
  const id = startVisuals(client, item.id, { format: "portrait", planner: "quick" });
  await runVisuals(deps, client, id);
  decideVisuals(deps, client, id, "approve");
  const before = client.visualSet(id);
  await regenerateSlide(deps, client, id, 2, "Make it a framework");
  const after = client.visualSet(id);
  assert.equal(after.status, "READY", "a changed set needs approving again");
  assert.equal(after.decided_at, null);
  assert.equal(after.slides[1]!.revision, 2);
  assert.equal(after.slides[1]!.spec.headline, "Every job needs one owner");
  assert.deepEqual(after.slides.filter((s) => s.n !== 2), before.slides.filter((s) => s.n !== 2));
  assert.ok(existsSync(join(root, after.dir, "history/slide-02-r1.png")));
  assert.deepEqual(after.history.map((h) => h.event), ["visuals.generated", "visuals.approved", "visuals.slide_regenerated"]);
  assert.equal(after.history.at(-1)!.note, "Make it a framework");

  await editSlide(deps, client, id, 3, { eyebrow: "", headline: "Specialists do one job", body: "Each has one job.", items: [] });
  const edited = client.visualSet(id).slides[2]!;
  assert.equal(edited.edited, true);
  assert.equal(edited.revision, 2);
  assert.equal(edited.spec.headline, "Specialists do one job");
  assert.ok(existsSync(join(root, after.dir, "history/slide-03-r1.png")));
});

test("Reels get a 1080 × 1920 cover and a frame per scene, with the storyboard from the draft", { skip: noChrome }, async (t) => {
  const { client, item, root, cleanup } = setup(REEL);
  t.after(cleanup);
  const id = startVisuals(client, item.id, { format: "square", planner: "agent" });
  // The plan leaves out scene 2; it is filled from the draft rather than lost.
  await runVisuals({ llm: planner((s) => s.filter((x) => x.source !== 2 || x.layout === "cover")).llm, root }, client, id);
  const set = client.visualSet(id);
  assert.equal(set.format, "story", "Reels are always 1080 × 1920");
  assert.deepEqual(set.slides.map((s) => s.file), ["cover.png", "scene-01.png", "scene-02.png", "scene-03.png"]);
  assert.equal(set.slides[0]!.scene, null);
  assert.deepEqual(set.slides[2]!.scene, { seconds: 12, voiceover: "Split it in three.", visual: "Three chat windows", on_screen_text: "Split it into three chats" });
  assert.deepEqual(pngSize(readFileSync(join(root, set.dir, "reel/cover.png"))), { width: 1080, height: 1920 });
  assert.match(String(set.history[0]!.notes), /Scene 2 was not planned/);
  const files = unzip(exportZip(root, client, id).data);
  assert.match(files["storyboard.txt"]!.toString(), /Scene 2 \(12s\)[\s\S]*Voiceover: Split it in three\./);
});

test("the ZIP holds every slide, the caption and the metadata, and says when it is not approved", { skip: noChrome }, async (t) => {
  const { client, item, root, cleanup } = setup();
  t.after(cleanup);
  const deps: StudioDeps = { llm: planner().llm, root };
  const id = startVisuals(client, item.id, { format: "square", planner: "quick" });
  await runVisuals(deps, client, id);
  const draft = exportZip(root, client, id);
  assert.match(draft.name, /^kishtara-2026-12-14-post-v1-not-approved\.zip$/);
  const files = unzip(draft.data);
  assert.deepEqual(Object.keys(files), ["carousel/slide-01.png", "carousel/slide-02.png", "carousel/slide-03.png", "carousel/slide-04.png", "caption.txt", "metadata.json"]);
  assert.deepEqual(pngSize(files["carousel/slide-01.png"]!), { width: 1080, height: 1080 });
  assert.match(files["caption.txt"]!.toString(), /Caption\n\n#AIMarketing\n\nAlt text: Four slides/);
  decideVisuals(deps, client, id, "approve");
  assert.equal(exportZip(root, client, id).name, "kishtara-2026-12-14-post-v1.zip");
  assert.equal(zip([]).length, 22, "an empty archive is just the end record");
});

test("approval stays with a person: failed QA, a changed draft or a missing note block the decision", { skip: noChrome }, async (t) => {
  const { client, item, root, cleanup } = setup();
  t.after(cleanup);
  const deps: StudioDeps = { llm: planner().llm, root };
  // Quick layout cannot shorten text, so an over-long slide stays failed and blocks approval.
  const crowded = { ...DRAFT, script: DRAFT.script.map((s, i) => (i === 1 ? { ...s, on_screen_text: `Give each job an owner\n\n${"Every agent needs a brief with every fact. ".repeat(8)}` } : s)) };
  client.updateContent(item.id, "copywriter", "content.ready", { draft: crowded });
  const id = startVisuals(client, item.id, { format: "portrait", planner: "quick" });
  await runVisuals(deps, client, id);
  const set = client.visualSet(id);
  assert.equal(set.status, "NEEDS_ATTENTION");
  assert.equal(set.slides[1]!.status, "FAILED");
  assert.match(set.slides[1]!.problems.join(), /Too much text/);
  assert.throws(() => decideVisuals(deps, client, id, "approve"), /failed QA/);
  assert.throws(() => decideVisuals(deps, client, id, "reject"), /Say what should change/);
  decideVisuals(deps, client, id, "reject", "Too wordy");
  assert.equal(client.visualSet(id).status, "REJECTED");

  client.updateContent(item.id, "copywriter", "content.ready", { draft: DRAFT });
  const next = startVisuals(client, item.id, { format: "portrait", planner: "agent" });
  const { llm, calls } = planner();
  await runVisuals({ llm, root }, client, next);
  assert.equal(calls[0].previous_visuals_rejected_because, "Too wordy", "the rejection note reaches the next plan");
  assert.match(client.visualSet(next).dir, /v2$/);
  client.updateContent(item.id, "user", "content.edited", { draft: { ...DRAFT, hook: "Changed" } });
  assert.throws(() => decideVisuals(deps, client, next, "approve"), /draft changed/);

  // No agent can approve: the CMO has no such tool, and the Visual Planner is not on the CMO's list.
  assert.ok(!CMO_TOOL_NAMES.some((n) => /approv|visual|publish/i.test(n)));
  assert.ok(!AGENT_IDS.includes("visual_planner"));
  assert.equal(AGENTS.visual_planner.name, "Visual Planner");
});

test("visual sets survive a restart, and work interrupted by a restart is marked failed", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "kishtara-db-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, "k.db");
  const first = setup(DRAFT, file);
  t.after(first.cleanup);
  const id = first.client.createVisualSet({ item_id: first.item.id, kind: "carousel", format: "portrait", planner: "quick", draft_hash: "abc", dir: "instagram/x/v1" });
  first.client.updateVisualSet(id, { progress: { step: "Rendering", done: 1, total: 4 } });
  first.store.db.close();
  const store = new Store(file);
  store.recoverInterrupted();
  const client = store.client(store.listClients()[0]!.id);
  const set = client.visualSet(id);
  assert.equal(set.status, "FAILED");
  assert.equal(set.error, "The app stopped while this was running.");
  assert.equal(set.item_id, first.item.id);
  assert.equal(client.listVisualSets(first.item.id).length, 1);
  assert.throws(() => store.createClient("Other").visualSet(id), /not found/, "sets belong to one client");
});

test("errors are reported, never swallowed: missing Chrome, a failing planner, a failing renderer", async (t) => {
  const { client, item, root, cleanup } = setup();
  t.after(cleanup);
  const saved = process.env.KISHTARA_CHROME;
  process.env.KISHTARA_CHROME = "/nowhere/chrome";
  try {
    assert.throws(() => startVisuals(client, item.id, { format: "portrait", planner: "quick" }), /Chrome or Chromium was not found/);
  } finally {
    if (saved === undefined) delete process.env.KISHTARA_CHROME; else process.env.KISHTARA_CHROME = saved;
  }
  const draftless = client.listContent()[0]!;
  client.updateContent(draftless.id, "user", "x", { status: "PUBLISHED" });
  assert.throws(() => startVisuals(client, item.id, { format: "portrait", planner: "quick" }), /approval queue/);
  client.updateContent(draftless.id, "user", "x", { status: "AWAITING_APPROVAL" });

  const id = client.createVisualSet({ item_id: item.id, kind: "carousel", format: "portrait", planner: "agent", draft_hash: "h", dir: "instagram/2026-12-14/post/v1" });
  await runVisuals({ llm: async () => { throw new Error("Claude Code is not signed in."); }, root }, client, id);
  assert.equal(client.visualSet(id).status, "FAILED");
  assert.match(client.visualSet(id).error!, /Visual Planner: Claude Code is not signed in/);

  const other = client.createVisualSet({ item_id: item.id, kind: "carousel", format: "portrait", planner: "quick", draft_hash: "h", dir: "instagram/2026-12-14/post/v2" });
  await runVisuals({ llm: planner().llm, root, open: async () => { throw new Error("Chrome did not start within 20 seconds."); } }, client, other);
  assert.equal(client.visualSet(other).status, "FAILED");
  assert.equal(client.visualSet(other).error, "Chrome did not start within 20 seconds.");
  assert.ok(existsSync(join(root, "instagram/2026-12-14/post/v2/metadata.json")), "a failed set still records what happened");
  assert.throws(() => regenerateSlide({ llm: planner().llm, root }, client, other, 1, ""), /no slides/);
});

test("the dashboard API generates, serves and exports visuals, and nothing outside a set", { skip: noChrome }, async (t) => {
  const { store, client, item, root, cleanup } = setup();
  t.after(cleanup);
  const app = createApp(store, planner().llm, undefined, { outputDir: root }).listen(0, "127.0.0.1");
  t.after(() => app.close());
  await new Promise((r) => app.once("listening", r));
  const base = `http://127.0.0.1:${(app.address() as AddressInfo).port}`;
  const post = (path: string, body: object) => fetch(`${base}/api/clients/${client.id}/${path}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
  const res = await post(`visuals/${item.id}`, { format: "portrait", planner: "quick" });
  assert.equal(res.status, 200);
  const { id } = await res.json() as { id: string };
  assert.equal((await post(`visuals/${item.id}`, { planner: "quick" })).status, 409, "one generation at a time per item");
  for (let i = 0; i < 100 && client.visualSet(id).status === "GENERATING"; i++) await new Promise((r) => setTimeout(r, 100));
  const state = await (await fetch(`${base}/api/clients/${client.id}`)).json() as any;
  assert.equal(state.studio.sets[0].status, "READY");
  assert.equal(state.studio.renderer, true);

  const png = await fetch(`${base}/output/${client.id}/${id}/slide-01.png`);
  assert.equal(png.headers.get("content-type"), "image/png");
  assert.deepEqual(pngSize(Buffer.from(await png.arrayBuffer())), { width: 1080, height: 1350 });
  assert.equal((await fetch(`${base}/output/${client.id}/${id}/preview-slide-02.png`)).status, 200);
  const zipped = await fetch(`${base}/output/${client.id}/${id}/carousel.zip`);
  assert.match(zipped.headers.get("content-disposition")!, /attachment; filename="kishtara-2026-12-14-post-v1-not-approved\.zip"/);
  for (const path of [`${id}/..%2f..%2fpackage.json`, `${id}/slide-09.png`, `nope/slide-01.png`, `${id}/carousel/slide-01.png`]) assert.equal((await fetch(`${base}/output/${client.id}/${path}`)).status, 404, path);

  assert.equal((await post(`visual-sets/${id}`, { action: "reject" })).status, 409);
  assert.equal((await post(`visual-sets/${id}`, { action: "edit_slide", slide: 2, eyebrow: "", headline: "Owners for every job", body: "", items: [{ title: "Founder", text: "approves" }, { title: "CMO agent", text: "runs it" }] })).status, 200);
  assert.equal(client.visualSet(id).slides[1]!.spec.headline, "Owners for every job");
  assert.equal((await post(`visual-sets/${id}`, { action: "approve" })).status, 200);
  assert.equal(client.visualSet(id).status, "APPROVED");
  assert.ok(client.auditLog().some((a: any) => a.event === "visuals.approved" && a.actor === "user"));
});
