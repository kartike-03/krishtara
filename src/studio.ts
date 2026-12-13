import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import type { Draft } from "./domain.ts";
import { explainError, type Llm } from "./llm.ts";
import { findChrome, NO_CHROME, openRenderer, type Renderer } from "./render.ts";
import { densityProblems, fixGlyphs, FORMATS, planFromDraft, slideHtml, SlideSpec, type FormatId } from "./slides.ts";
import { runSpecialist } from "./specialist.ts";
import { Conflict, type ClientStore, type ContentItem } from "./store.ts";
import { checkSlide, INSPECT, type Measure, type Problem } from "./visual-qa.ts";
import { palette, type Palette } from "./visual.ts";
import { renderedPoses } from "./poses.ts";
import { zip } from "./zip.ts";

/**
 * The Visual Studio: brief → Visual Planner → slide specs → branded templates → PNG → QA →
 * preview → human approval → export. Nothing here publishes anything; approval only marks a set
 * as ready to post by hand.
 */
export type VisualStatus = "GENERATING" | "READY" | "NEEDS_ATTENTION" | "FAILED" | "APPROVED" | "REJECTED";
export interface Scene { seconds: number; voiceover: string; visual: string; on_screen_text: string }
export interface VisualSlide {
  n: number;
  /** File name in the set's carousel/ or reel/ folder, and in preview/. */
  file: string;
  spec: SlideSpec;
  status: "READY" | "FAILED";
  /** QA failures still open. A slide with any is never marked ready. */
  problems: string[];
  /** What automatic correction changed. */
  corrections: string[];
  scale: number;
  revision: number;
  edited: boolean;
  /** For Reels: the scene this frame belongs to, copied from the draft by code. */
  scene: Scene | null;
}
export interface VisualSet {
  id: string;
  item_id: string;
  kind: Draft["format"];
  format: FormatId;
  planner: "agent" | "quick";
  status: VisualStatus;
  /** Fingerprint of the draft's on-screen parts when this set was made. */
  draft_hash: string;
  /** Relative to the output folder. */
  dir: string;
  slides: VisualSlide[];
  progress: { step: string; done: number; total: number } | null;
  error: string | null;
  /** The person's rejection note. */
  note: string | null;
  history: ({ at: string; actor: string; event: string } & Record<string, unknown>)[];
  created_at: string;
  decided_at: string | null;
}

export interface StudioDeps {
  llm: Llm;
  /** The output folder, normally output/ in the project. */
  root: string;
  open?: () => Promise<Renderer>;
}

const MAX_SLIDES = 10;
const SCALES = [1, 0.93, 0.88];
const QUEUE_STATES: ContentItem["status"][] = ["AWAITING_APPROVAL", "APPROVED"];

export const draftHash = (d: Draft) =>
  createHash("sha256").update(JSON.stringify([d.format, d.template, d.hook, d.keywords, d.cta, d.script.map((s) => [s.on_screen_text, s.seconds, s.voiceover, s.visual])])).digest("hex").slice(0, 16);
const folder = (kind: VisualSet["kind"]) => (kind === "reel" ? "reel" : "carousel");
const fileName = (kind: VisualSet["kind"], n: number) => (kind === "reel" ? (n === 1 ? "cover.png" : `scene-${String(n - 1).padStart(2, "0")}.png`) : `slide-${String(n).padStart(2, "0")}.png`);
const sourceText = (item: ContentItem) => JSON.stringify([item.draft, item.plan.topic, item.plan.takeaway]);

/** Only one render job at a time, so Chrome never runs twice and the computer stays responsive. */
let queue: Promise<unknown> = Promise.resolve();
/** Reel videos share this queue, so Chrome and the video renderer never compete. */
export function serial<T>(job: () => Promise<T>): Promise<T> {
  const next = queue.then(job, job);
  queue = next.catch(() => {});
  return next;
}

const VISUAL_RULES = `Visual rules:
- Layouts: cover (the hook), explanation (one idea, short text, optional icon), comparison (two columns, 2 to 5 rows), steps (2 to 5 numbered steps), framework (2 to 4 named parts, shown as boxes), checklist (2 to 5 points), quote (one strong statement), statistic (one figure that is already in the draft, as the headline, with a short explanation), cta (the closing call to action).
- Use only words, facts and numbers from the draft. You may shorten, split and reorder them. Never add a fact, number, name, result, customer or feature. A statistic slide only for a figure the draft states.
- One core idea per slide. Headline at most 12 words. Body at most 35 words. At most 5 items, each under 14 words. Under 55 words per slide in total; for 1080 × 1080, under 42.
- Vary the layouts: never the same layout on three slides in a row, and do not use explanation for everything.
- Backgrounds: cover and cta burgundy; most inner slides ivory; charcoal at most once, for a slide that needs extra weight.
- Icons support the idea; use none rather than a vague one. There are no photos or stock images.
- Characters: KISHTARA's two permanent 3D characters appear on the slides as cut-outs, so posts look like the Reels. Pick a pose per slide by id (the poses list in the inputs): Claude, the orange block AI expert (witty, a little sarcastic), or the Human, the young entrepreneur in the burgundy blazer (relatable, sometimes confused). Use a character on the cover and the closing slide and on most inner slides, matching the pose's mood to the slide (confused or frustrated for the problem, pointing or explaining for the solution, thinking for a question, excited or laughing for the payoff, the duo on the closing slide). Never the same pose twice in a row; alternate the two characters. Use none on a dense slide (4 or more items) if it would crowd the text.
- bubble: a short speech bubble from that character, at most 8 words, in their voice: Claude dry and a little sarcastic, the Human relatable. It reacts to or sums up the slide using its words, or is a plain reaction ("Wait, what?", "Been there."). No new facts, numbers, names or promises. Leave it empty on most dense slides.
- highlight: 0 to 3 words copied exactly from that slide's own text.
- A prompt the reader should copy goes in the body, in double quotes, as its own paragraph.
- The slide count, logo, colours, fonts and margins are added by code. Do not write them into the text.`;

function plannerInput(item: ContentItem, format: FormatId, extra: object) {
  const d = item.draft!;
  return {
    format: FORMATS[format].label,
    content_type: d.format,
    topic: item.plan.topic,
    goal: item.plan.goal,
    educational_takeaway: d.takeaway,
    template: d.template,
    keywords: d.keywords,
    hook: d.hook,
    cta: d.cta,
    draft_slides: d.script.map((s, i) => ({ number: i + 1, on_screen_text: s.on_screen_text, visual_direction: s.visual, ...(d.format === "reel" ? { seconds: s.seconds } : {}) })),
    ...(format === "story" ? {} : { poses: [...renderedPoses().values()].map((p) => ({ id: p.id, character: p.who, mood: p.mood })) }),
    creative_brief: d.creative_brief,
    ...extra,
  };
}

async function askPlanner<S extends z.ZodType>(llm: Llm, store: ClientStore, item: ContentItem, objective: string, instructions: string, inputs: unknown, data: S): Promise<z.infer<S>> {
  const week = store.week(item.week);
  if (!week) throw new Error("The week of this item no longer exists.");
  const id = store.createTask(week.project_id, "visual_planner", {
    campaign_id: null,
    objective,
    business_context: "KISHTARA's own Instagram page. The slides are rendered by code from your plan, in the brand templates.",
    instructions: `${instructions}\n\n${VISUAL_RULES}`,
    required_inputs: JSON.stringify(inputs),
    expected_output: "Put the plan in data and a one-line summary in output.",
    priority: "high",
    depends_on: [],
    external_action: "none", // a person approves the finished visuals in the Visual Studio
    quality_criteria: ["One idea per slide", "Only facts from the draft", "Little text", "Varied layouts"],
  });
  const { status, result } = await runSpecialist(llm, store, store.task(id)!, data);
  if (status !== "COMPLETED") throw new Error(`Visual Planner: ${result?.issues.join(" ") || status}`);
  return result!.data as z.infer<S>;
}

/** Checks everything that can be checked before the slow work starts. */
export function startVisuals(store: ClientStore, itemId: string, opts: { format: "portrait" | "square"; planner: "agent" | "quick" }) {
  const item = store.contentItem(itemId);
  if (!item.draft) throw new Conflict("This item has no draft yet.");
  if (!QUEUE_STATES.includes(item.status)) throw new Conflict("Only items in the approval queue or approved items can get visuals.");
  if (!palette(store.brandBrain().brain)) throw new Conflict("The Brand Brain has no complete colour palette yet.");
  if (!findChrome()) throw new Conflict(NO_CHROME);
  const sets = store.listVisualSets(itemId);
  if (sets.some((s) => s.status === "GENERATING")) throw new Conflict("Visuals for this item are already being made.");
  const kind = item.draft.format;
  return store.createVisualSet({
    item_id: itemId,
    kind,
    format: kind === "reel" ? "story" : opts.format,
    planner: opts.planner,
    draft_hash: draftHash(item.draft),
    dir: join("instagram", item.date, `${item.kind.toLowerCase()}-${item.id}`, `v${sets.length + 1}`),
  });
}

/** Makes every slide of a set. Records its own failures; never throws. */
export function runVisuals(deps: StudioDeps, store: ClientStore, setId: string): Promise<void> {
  return serial(async () => {
    const set = store.visualSet(setId);
    const item = store.contentItem(set.item_id);
    const colours = palette(store.brandBrain().brain)!;
    const progress = (step: string, done: number, total: number) => store.updateVisualSet(setId, { progress: { step, done, total } });
    let renderer: Renderer | undefined;
    try {
      progress(set.planner === "agent" ? "The Visual Planner is planning the slides" : "Laying out the slides from the draft", 0, 1);
      const rejected = store.listVisualSets(item.id).find((s) => s.status === "REJECTED" && s.note)?.note ?? null;
      const { specs, notes } = set.planner === "agent" ? await plan(deps.llm, store, item, set.format, rejected) : { specs: planFromDraft(item.draft!), notes: [] };
      renderer = await (deps.open ?? openRenderer)();
      const slides: VisualSlide[] = [];
      for (const [i, spec] of specs.entries()) {
        progress(`Rendering and checking slide ${i + 1} of ${specs.length}`, i, specs.length);
        slides.push(await produce(renderer, deps.root, set, item, colours, spec, i, specs.length, { revision: 1 }));
      }
      // One more Visual Planner call, for all slides that code could not fix, then a person decides.
      const fixable = slides.filter((s) => s.status === "FAILED" && s.problems.length);
      if (set.planner === "agent" && fixable.length) {
        progress(`The Visual Planner is shortening ${fixable.length} slide(s) that failed QA`, specs.length, specs.length + 1);
        const fixed = await rewrite(deps.llm, store, item, set.format, slides, fixable);
        for (const s of fixable) {
          const spec = fixed.get(s.n);
          if (!spec) continue;
          const again = await produce(renderer, deps.root, set, item, colours, spec, s.n - 1, slides.length, { revision: 1 });
          again.corrections.unshift(`Rewritten by the Visual Planner after QA found: ${s.problems.join(" ")}`);
          slides[s.n - 1] = again;
        }
      }
      const status: VisualStatus = slides.every((s) => s.status === "READY") ? "READY" : "NEEDS_ATTENTION";
      store.updateVisualSet(setId, { slides, status, progress: null, error: null }, {
        actor: set.planner === "agent" ? "Visual Planner" : "system",
        name: "visuals.generated",
        detail: { slides: slides.length, failed: slides.filter((s) => s.status === "FAILED").map((s) => s.n), notes },
      });
    } catch (error) {
      store.updateVisualSet(setId, { status: "FAILED", progress: null, error: explainError(error) }, { actor: "system", name: "visuals.failed", detail: { error: explainError(error) } });
    } finally {
      renderer?.close();
      writeMetadata(deps.root, store, setId);
    }
  });
}

async function plan(llm: Llm, store: ClientStore, item: ContentItem, format: FormatId, rejected: string | null) {
  const d = item.draft!;
  const reel = d.format === "reel";
  const fallback = planFromDraft(d);
  const data = await askPlanner(llm, store, item, `Visual plan: ${item.plan.topic}`,
    reel
      ? "Plan the Reel visuals: slide 1 is the cover, made from the hook (source 1). Then exactly one slide per scene, in order, with source set to the scene number; its text is that scene's on-screen text, shortened if needed. Covers and on-screen text must read in under 2 seconds."
      : `Plan the carousel. Keep roughly one slide per draft slide, at most ${MAX_SLIDES}. Slide 1 is the cover. The last slide carries the call to action.`
        + (d.format === "single_image" ? " This is a single image: return exactly one slide." : ""),
    plannerInput(item, format, rejected ? { previous_visuals_rejected_because: rejected } : {}),
    z.object({ slides: z.array(SlideSpec) }),
  );
  const notes: string[] = [];
  let specs = data.slides;
  if (reel) {
    // The cover, then one frame per scene, whatever the plan left out.
    const scenes = d.script.map((_, k) => specs.slice(1).find((s) => s.source === k + 1) ?? (notes.push(`Scene ${k + 1} was not planned, so it uses the draft's own text.`), fallback[k + 1]!));
    specs = [specs[0] ?? fallback[0]!, ...scenes].map((s, i) => ({ ...s, source: Math.max(1, i) }));
  } else if (!specs.length || specs.length > MAX_SLIDES || (d.format === "single_image" && specs.length !== 1)) {
    notes.push(`The Visual Planner returned ${specs.length} slides, so the draft's own layout was used.`);
    specs = fallback;
  }
  return { specs, notes };
}

async function rewrite(llm: Llm, store: ClientStore, item: ContentItem, format: FormatId, all: VisualSlide[], failing: VisualSlide[]) {
  const data = await askPlanner(llm, store, item, `Fix ${failing.length} slide(s) that failed visual QA: ${item.plan.topic}`,
    "These slides failed automatic visual QA. Rewrite each so it passes: usually that means less text or a simpler layout. Keep the idea and its source. Return one slide per number.",
    plannerInput(item, format, { all_slides: all.map((s) => ({ number: s.n, layout: s.spec.layout, headline: s.spec.headline })), failing: failing.map((s) => ({ number: s.n, slide: s.spec, qa_problems: s.problems })) }),
    z.object({ slides: z.array(z.object({ number: z.number().int(), slide: SlideSpec })) }),
  );
  return new Map(data.slides.map((s) => [s.number, s.slide]));
}

const fixSpecGlyphs = (s: SlideSpec): SlideSpec => ({
  ...s, eyebrow: fixGlyphs(s.eyebrow), headline: fixGlyphs(s.headline), body: s.body.split("\n").map(fixGlyphs).join("\n"),
  items: s.items.map((i) => ({ title: fixGlyphs(i.title), text: fixGlyphs(i.text) })), columns: s.columns.map(fixGlyphs),
});

/**
 * Renders one slide and runs QA, correcting what code can correct: missing glyphs, invented
 * numbers, colours, and text that is slightly too big. Writes the PNG and its preview either way.
 */
async function produce(renderer: Renderer, root: string, set: VisualSet, item: ContentItem, colours: Palette, planned: SlideSpec, index: number, total: number,
  opts: { revision: number; edited?: boolean; extraSource?: string }): Promise<VisualSlide> {
  const d = item.draft!;
  const fallback = planFromDraft(d);
  const corrections: string[] = [];
  let spec = SlideSpec.parse(planned);
  let scaleAt = 0;
  let out: { png: Buffer; preview: Buffer; problems: Problem[] } | undefined;
  for (let attempt = 0; attempt < 6; attempt++) {
    const html = slideHtml(spec, { palette: colours, format: set.format, index, total, template: d.template, scale: SCALES[scaleAt], tagline: "Promote. Connect. Grow." });
    const r = await renderer.render<Measure>(html, FORMATS[set.format], INSPECT);
    const problems = checkSlide({ spec, format: set.format, palette: colours, png: r.png, measure: r.measure, sourceText: sourceText(item) + (opts.extraSource ?? "") });
    out = { png: r.png, preview: r.preview, problems };
    const has = (code: Problem["code"]) => problems.some((p) => p.code === code);
    if (!problems.length) break;
    if (has("glyph")) { spec = fixSpecGlyphs(spec); corrections.push("Replaced symbols the brand fonts do not have."); continue; }
    if (has("invented") && !opts.edited) {
      const own = fallback[set.kind === "reel" ? index : spec.source - 1];
      if (own && JSON.stringify(own) !== JSON.stringify(spec)) { spec = own; corrections.push("Used the draft's own text, because the plan had numbers the draft does not contain."); continue; }
    }
    if (has("contrast") || has("colour")) {
      if (spec.background !== "ivory") { spec = { ...spec, background: "ivory" }; corrections.push("Switched to the ivory background for readable contrast and brand colours."); continue; }
    }
    // A character that crowds the text gives way before the text is made smaller.
    if ((has("overflow") || has("clipping")) && spec.character && spec.character !== "none" && scaleAt >= 1) {
      spec = { ...spec, character: "none", bubble: "" };
      scaleAt = 0; // the text gets its full size back now that it has the room
      corrections.push("Removed the character so the text fits.");
      continue;
    }
    if ((has("overflow") || has("clipping")) && scaleAt < SCALES.length - 1 && !densityProblems(spec, set.format).length) {
      scaleAt++;
      corrections.push(`Reduced the text size to ${Math.round(SCALES[scaleAt]! * 100)}% so it fits.`);
      continue;
    }
    break;
  }
  const n = index + 1;
  const file = fileName(set.kind, n);
  const dir = join(root, set.dir);
  for (const sub of [folder(set.kind), "preview", "history"]) mkdirSync(join(dir, sub), { recursive: true });
  // The earlier version of a regenerated or edited slide is kept, never overwritten.
  const target = join(dir, folder(set.kind), file);
  if (existsSync(target) && opts.revision > 1) renameSync(target, join(dir, "history", file.replace(".png", `-r${opts.revision - 1}.png`)));
  writeFileSync(target, out!.png);
  writeFileSync(join(dir, "preview", file), out!.preview);
  const scene = set.kind === "reel" && index > 0 ? (({ seconds, voiceover, visual, on_screen_text }) => ({ seconds, voiceover, visual, on_screen_text }))(d.script[index - 1]!) : null;
  return {
    n, file, spec, scene, corrections, scale: SCALES[scaleAt]!, revision: opts.revision, edited: !!opts.edited,
    status: out!.problems.length ? "FAILED" : "READY",
    problems: [...new Set(out!.problems.map((p) => p.message))],
  };
}

function settle(slides: VisualSlide[]): VisualStatus {
  return slides.every((s) => s.status === "READY") ? "READY" : "NEEDS_ATTENTION";
}
function editable(set: VisualSet, n: number) {
  if (set.status === "GENERATING") throw new Conflict("This set is still being made.");
  if (set.status === "FAILED" || !set.slides.length) throw new Conflict("This set has no slides. Generate the visuals again.");
  if (!set.slides[n - 1]) throw new Conflict(`There is no slide ${n}.`);
}

/** Asks the Visual Planner for a new version of one slide, then renders and checks it. */
export function regenerateSlide(deps: StudioDeps, store: ClientStore, setId: string, n: number, note: string): Promise<void> {
  const before = store.visualSet(setId);
  editable(before, n);
  store.updateVisualSet(setId, { status: "GENERATING", progress: { step: `The Visual Planner is redoing slide ${n}`, done: 0, total: 1 }, error: null });
  return serial(async () => {
    const set = store.visualSet(setId);
    const item = store.contentItem(set.item_id);
    let renderer: Renderer | undefined;
    try {
      const old = set.slides[n - 1]!;
      const data = await askPlanner(deps.llm, store, item, `Redo slide ${n}: ${item.plan.topic}`,
        `Plan a new version of slide ${n}. ${note ? "The person asked for this change, so make exactly it." : "Make it clearer and less crowded than the current version."} Use a layout that differs from its neighbours where that suits the idea. Keep its source.`,
        plannerInput(item, set.format, { current_slide: old.spec, neighbours: set.slides.filter((s) => Math.abs(s.n - n) === 1).map((s) => ({ number: s.n, layout: s.spec.layout, headline: s.spec.headline })), person_asked_for: note || null, qa_problems: old.problems }),
        z.object({ slide: SlideSpec }),
      );
      store.updateVisualSet(setId, { progress: { step: `Rendering and checking slide ${n}`, done: 0, total: 1 } });
      renderer = await (deps.open ?? openRenderer)();
      const fresh = await produce(renderer, deps.root, set, item, palette(store.brandBrain().brain)!, { ...data.slide, source: old.spec.source }, n - 1, set.slides.length, { revision: old.revision + 1 });
      const slides = set.slides.map((s) => (s.n === n ? fresh : s));
      store.updateVisualSet(setId, { slides, status: settle(slides), progress: null, decided_at: null }, { actor: "Visual Planner", name: "visuals.slide_regenerated", detail: { slide: n, note, revision: fresh.revision, passed: fresh.status === "READY" } });
    } catch (error) {
      // The slide and the earlier decision stay as they were.
      store.updateVisualSet(setId, { status: before.status, progress: null, error: `Slide ${n} was not regenerated: ${explainError(error)}` });
    } finally {
      renderer?.close();
      writeMetadata(deps.root, store, setId);
    }
  });
}

export const SlideEdit = z.object({
  eyebrow: z.string().max(60),
  headline: z.string().trim().min(1, "A slide needs a headline").max(300),
  body: z.string().max(1_500),
  items: z.array(z.object({ title: z.string().max(200), text: z.string().max(400) })).max(8),
  bubble: z.string().max(120).optional(),
  character: SlideSpec.shape.character,
});
/** A person's own text for one slide. Rendered and checked like any other, with no model call. */
export function editSlide(deps: StudioDeps, store: ClientStore, setId: string, n: number, edit: z.infer<typeof SlideEdit>): Promise<void> {
  editable(store.visualSet(setId), n);
  return serial(async () => {
    const set = store.visualSet(setId);
    editable(set, n);
    const item = store.contentItem(set.item_id);
    const old = set.slides[n - 1]!;
    const spec: SlideSpec = { ...old.spec, ...Object.fromEntries(Object.entries(edit).filter(([, v]) => v !== undefined)), highlight: old.spec.highlight.filter((h) => [edit.headline, edit.body, ...edit.items.map((i) => i.title + " " + i.text)].join(" ").includes(h)) };
    const renderer = await (deps.open ?? openRenderer)();
    try {
      const fresh = await produce(renderer, deps.root, set, item, palette(store.brandBrain().brain)!, spec, n - 1, set.slides.length, { revision: old.revision + 1, edited: true, extraSource: JSON.stringify(edit) });
      const slides = set.slides.map((s) => (s.n === n ? fresh : s));
      store.updateVisualSet(setId, { slides, status: settle(slides), error: null, decided_at: null }, { actor: "user", name: "visuals.slide_edited", detail: { slide: n, revision: fresh.revision, passed: fresh.status === "READY" } });
    } finally {
      renderer.close();
      writeMetadata(deps.root, store, setId);
    }
  });
}

/** Called only from the dashboard. No agent has a tool that reaches it. */
export function decideVisuals(deps: StudioDeps, store: ClientStore, setId: string, decision: "approve" | "reject", note = "") {
  const set = store.visualSet(setId);
  const item = store.contentItem(set.item_id);
  if (decision === "approve") {
    if (set.status !== "READY") throw new Conflict(set.status === "NEEDS_ATTENTION" ? "Some slides failed QA. Regenerate or edit them first." : `This set is ${set.status.toLowerCase().replace("_", " ")}, so it cannot be approved.`);
    if (!item.draft || draftHash(item.draft) !== set.draft_hash) throw new Conflict("The draft changed after these visuals were made. Generate them again.");
    store.updateVisualSet(setId, { status: "APPROVED", decided_at: new Date().toISOString(), note: null }, { actor: "user", name: "visuals.approved" });
  } else {
    if (!note.trim()) throw new Conflict("Say what should change, so the next version can fix it.");
    if (!["READY", "NEEDS_ATTENTION", "APPROVED"].includes(set.status)) throw new Conflict("This set cannot be rejected now.");
    store.updateVisualSet(setId, { status: "REJECTED", decided_at: new Date().toISOString(), note: note.trim() }, { actor: "user", name: "visuals.rejected", detail: { note: note.trim() } });
  }
  writeMetadata(deps.root, store, setId);
}

function metadata(store: ClientStore, set: VisualSet) {
  let item: ContentItem | null = null;
  try { item = store.contentItem(set.item_id); } catch {}
  return {
    set_id: set.id,
    item_id: set.item_id,
    date: item?.date ?? null,
    topic: item?.plan.topic ?? null,
    pillar: item?.plan.pillar ?? null,
    kind: set.kind,
    size: FORMATS[set.format].label,
    status: set.status,
    published: false,
    note: set.note,
    planner: set.planner === "agent" ? "Visual Planner (Claude Code)" : "Quick layout from the draft (no model call)",
    draft_hash: set.draft_hash,
    draft_changed_since: item?.draft ? draftHash(item.draft) !== set.draft_hash : null,
    created_at: set.created_at,
    decided_at: set.decided_at,
    slides: set.slides.map((s) => ({
      file: `${folder(set.kind)}/${s.file}`, preview: `preview/${s.file}`, layout: s.spec.layout, background: s.spec.background, headline: s.spec.headline,
      status: s.status, problems: s.problems, corrections: s.corrections, revision: s.revision, edited: s.edited, ...(s.scene ? { scene: s.scene } : {}),
    })),
    caption: item?.draft ? { text: item.draft.caption, hashtags: item.draft.hashtags, alt_text: item.draft.alt_text } : null,
    // Reserved for later video rendering: the storyboard above is the input it will need.
    video: null,
    history: set.history,
  };
}
function writeMetadata(root: string, store: ClientStore, setId: string) {
  const set = store.visualSet(setId);
  mkdirSync(join(root, set.dir), { recursive: true });
  writeFileSync(join(root, set.dir, "metadata.json"), JSON.stringify(metadata(store, set), null, 2));
}

/** Path of one file of a set, or null if the set has no such file. Names come from the set, never from the request. */
export function setFile(root: string, set: VisualSet, name: string): string | null {
  const preview = name.startsWith("preview-");
  const slide = set.slides.find((s) => s.file === (preview ? name.slice(8) : name));
  if (!slide) return name === "metadata.json" ? join(root, set.dir, "metadata.json") : null;
  return join(root, set.dir, preview ? "preview" : folder(set.kind), slide.file);
}

export function exportZip(root: string, store: ClientStore, setId: string): { name: string; data: Buffer } {
  const set = store.visualSet(setId);
  if (!set.slides.length) throw new Conflict("This set has no slides to download.");
  const item = store.contentItem(set.item_id);
  const files = set.slides.map((s) => ({ name: `${folder(set.kind)}/${s.file}`, data: readFileSync(join(root, set.dir, folder(set.kind), s.file)) }));
  const d = item.draft!;
  const text = [d.caption, "", d.hashtags.map((t) => "#" + t.replace(/^#/, "")).join(" "), "", `Alt text: ${d.alt_text}`].join("\n");
  files.push({ name: "caption.txt", data: Buffer.from(text) });
  if (set.kind === "reel") {
    const rows = set.slides.map((s) => s.scene ? `Scene ${s.n - 1} (${s.scene.seconds}s) – ${s.file}\nOn screen: ${s.scene.on_screen_text}\nVoiceover: ${s.scene.voiceover}\nVisual: ${s.scene.visual}\n` : `Cover – ${s.file}\n`);
    files.push({ name: "storyboard.txt", data: Buffer.from(rows.join("\n")) });
  }
  files.push({ name: "metadata.json", data: Buffer.from(JSON.stringify(metadata(store, set), null, 2)) });
  const version = set.dir.split(/[\\/]/).at(-1);
  return { name: `kishtara-${item.date}-${item.kind.toLowerCase()}-${version}${set.status === "APPROVED" ? "" : "-not-approved"}.zip`, data: zip(files) };
}

/** What the dashboard shows. `outdated` means the draft changed after the set was made. */
export function studioState(store: ClientStore) {
  const hashes = new Map(store.listContent().map((i) => [i.id, i.draft ? draftHash(i.draft) : null]));
  // A set whose post was discarded with its week is outdated too: it no longer has anything to illustrate.
  return store.listVisualSets().map((s) => ({ ...s, orphaned: !hashes.has(s.item_id), outdated: !hashes.has(s.item_id) || hashes.get(s.item_id) !== s.draft_hash }));
}
export const rendererReady = () => !!findChrome();
