import { z } from "zod";
import type { AgentId } from "./agents.ts";
import { BRAND_BRAIN_FIELDS, Draft, Metrics, PlanItem, type BrandField } from "./domain.ts";
import { explainError, type Llm } from "./llm.ts";
import { runSpecialist } from "./specialist.ts";
import { Conflict, type ClientStore, type ContentItem } from "./store.ts";
import { palette, TEMPLATES, visualSpec, type Palette } from "./visual.ts";
import { GOAL, instagramSummary, strategistFindings } from "./growth.ts";
import { characterBrief, readConfig } from "./characters.ts";
import { readFileSync } from "node:fs";

export { GOAL };
export const CHECKLIST = [
  "The visual or video is finished and matches the creative brief",
  "Every claim is true today, and no customers or results are implied that do not exist",
  "Music, images and fonts are licensed for a business account",
  "Caption, hashtags, alt text and cover are in place",
  "Spelling, tags and links are checked in the Instagram preview",
];
const REQUIRED: BrandField[] = ["products_services", "objectives", "target_audience", "positioning", "content_pillars", "brand_voice"];

const RULES = `Instagram rules:
- Every piece must teach or show something about AI marketing, AI agents, using AI for social media growth, or how KISHTARA is built. Test: if it would still work on a general business page with the AI part removed, it does not belong.
- Dates are only publishing slots. No holiday, seasonal, year-end or new-year content.
- Take examples from marketing work: a founder's launch, an agency's client report, a social media manager's calendar, a creator's script. No bakeries, groomers, opening hours or other general small-business templates.
- Follow the content restrictions in the Brand Brain.
- Say only what the Brand Brain states about KISHTARA's features. Build-in-public pieces may use only facts from Development progress, and must not add events, numbers or lessons to them.
- Follow the brand guidelines and visual identity in the Brand Brain. Choose one template per piece: ${Object.entries(TEMPLATES).map(([id, t]) => `${id} (${t.use})`).join("; ")}. Every Reel uses reel_cover, and no feed post does.
- The template already sets the size, HEX colours, fonts, margins and logo, and they are added to the brief automatically. Never describe other colours, fonts or sizes. In visual directions say burgundy, ivory or charcoal, never black or white.
- On a slide, the first line is the headline. Leave a blank line between blocks. Write comparison rows as "A | B", and put a prompt to copy in double quotes as its own block. Keep a slide under 60 words.
- No generic AI imagery such as robots, glowing brains or circuit patterns, no decorative gradients, and no clutter.
- Organic growth only. No bought followers, follow-for-follow, engagement pods or misleading bait.
- Never invent statistics, customers, testimonials, results or product features.
- Everything must be producible by one person with KISHTARA's free tools: Character Studio clips of the two characters, Visual Studio graphics, screen recordings and a free editor.
- Do not name a trending sound or claim something is trending, because you cannot check it.
- Captions are at most 2,200 characters. Use 3 to 5 specific hashtags.
- Mark any fact the KISHTARA team must still supply with double braces, like {{follower count}}. Fill-in templates for readers use [square brackets].
- Each piece needs a hook that works without sound and one clear call to action.`;

/** The team's creative direction and the fixed characters, read fresh so edits to the file apply to the next week. */
const creative = () => {
  let characters = "";
  try { characters = `\n\nCHARACTER STUDIO: the only characters, animations and expressions available\n${characterBrief()}`; } catch { /* assets missing: the direction still applies */ }
  return `${readFileSync(new URL("../prompts/creative-direction.md", import.meta.url), "utf8").trim()}${characters}`;
};

export const addDays = (date: string, days: number) => new Date(Date.parse(date) + days * 86_400_000).toISOString().slice(0, 10);

const SEASONAL = /\b(holidays?|christmas|xmas|festive|new year'?s?|year[- ]end|end of (the|this) year|black friday|valentine'?s|easter|halloween|thanksgiving|diwali)\b/i;
/** Build-in-public may tell the true story of a rejected holiday post, so there only the Brand Guardian judges. */
const seasonal = (pillar: string, value: unknown) => (/build[- ]in[- ]public/i.test(pillar) ? undefined : JSON.stringify(value).match(SEASONAL)?.[0]);

/** Checks that do not need a model. */
export function lint(kind: ContentItem["kind"], d: Draft, pillar = "", colours: Palette | null = null): string[] {
  const problems: string[] = [];
  const full = `${d.caption}\n\n${d.hashtags.join(" ")}`;
  if (full.length > 2200) problems.push(`Caption and hashtags are ${full.length} characters. The limit is 2,200.`);
  if (d.hashtags.length > 5) problems.push(`There are ${d.hashtags.length} hashtags. The limit is 5.`);
  if (![d.hook, d.caption, d.cta, d.takeaway, d.creative_brief].every((t) => t.trim()) || !d.script.length) problems.push("The hook, caption, call to action, takeaway, visual direction or script is missing.");
  if ((kind === "REEL") !== (d.format === "reel")) problems.push(`The format is ${d.format}, but this is a ${kind === "REEL" ? "Reel" : "feed post"}.`);
  if ((kind === "REEL") !== (d.template === "reel_cover")) problems.push(`The ${TEMPLATES[d.template].name} template does not fit a ${kind === "REEL" ? "Reel" : "feed post"}.`);
  const visuals = [d.creative_brief, ...d.script.map((s) => s.visual)].join("\n");
  const foreign = colours && visuals.match(/#[0-9a-f]{6}\b/gi)?.find((hex) => !Object.values(colours).includes(hex.toUpperCase()));
  if (foreign) problems.push(`The visual direction uses ${foreign}, which is not a brand colour.`);
  const plain = colours && visuals.match(/\b(black|white) (background|text|type|headline|card|end card|slide)\b/i)?.[0];
  if (plain) problems.push(`The visual direction says "${plain}". Use burgundy, ivory or charcoal.`);
  const crowded = kind === "POST" ? d.script.findIndex((s) => s.on_screen_text.split(/\s+/).length > 75) : -1;
  if (crowded >= 0) problems.push(`Slide ${crowded + 1} has too much text to read on a phone.`);
  const word = seasonal(pillar, d);
  if (word) problems.push(`It mentions "${word}". Seasonal content is not allowed.`);
  if (kind === "REEL" && d.script.length) {
    const seconds = d.script.reduce((n, s) => n + s.seconds, 0);
    const words = d.script.flatMap((s) => s.voiceover.split(/\s+/).filter(Boolean)).length;
    if (seconds < 25 || seconds > 45) problems.push(`The Reel is ${seconds} seconds. It must be 25 to 45.`);
    if (words > seconds * 3) problems.push(`The voiceover has ${words} words, which is too much for ${seconds} seconds.`);
    if (!d.script[0]!.on_screen_text.trim() || d.script[0]!.seconds > 3) problems.push("The first scene must show the hook as text and be at most 3 seconds, so that it lands within 2.");
    if (d.script.some((s) => !s.visual.trim())) problems.push("A scene has no visual direction.");
    problems.push(...characterProblems(d));
  }
  return problems;
}

/** Reels are Claude and Human conversations, directed only with what the Character Studio has. */
function characterProblems(d: Draft): string[] {
  let cfg;
  try { cfg = readConfig(); } catch { return []; }
  const problems: string[] = [];
  const speaks = (who: string) => d.script.filter((s) => s.speaker === who && s.voiceover.trim()).length;
  if (!speaks("claude") || speaks("human") < 2) problems.push("A Reel is a conversation: Claude must speak, and the Human must speak at least twice. Set speaker on every scene.");
  if (d.script.some((s) => s.voiceover.trim() && (!s.speaker || s.speaker === "none"))) problems.push("A scene has a spoken line but no speaker.");
  const named = { claude: cfg.characters.claude, human: cfg.characters.human };
  const directions = d.script.map((s) => s.characters?.trim() ?? "");
  if (directions.some((c) => !c)) problems.push("A scene has no character direction (shot, animation and expression).");
  const unknown = new Set<string>();
  for (const line of directions) {
    for (const [, who, anim, expr] of line.matchAll(/\b(Claude|Human)\s*:\s*([A-Za-z]+)\s*,\s*([A-Za-z]+)/g)) {
      const c = named[who!.toLowerCase() as "claude" | "human"];
      if (!c.animations[anim!]) unknown.add(`${who} animation "${anim}"`);
      if (!c.expressions[expr!]) unknown.add(`${who} expression "${expr}"`);
    }
  }
  if (unknown.size) problems.push(`The Character Studio has no ${[...unknown].join(", ")}. Use only the listed names.`);
  const shots = new Set(directions.map((c) => c.split(/[;,]/)[0]!.trim().toLowerCase()));
  const poses = new Set(directions);
  if (d.script.length >= 4 && (poses.size < Math.ceil(d.script.length / 2) || shots.size < 2)) problems.push("The characters barely change: vary the shot, animation and expression between scenes.");
  return problems;
}

/** Reads pillars written as "Name: 30%", one per line. */
export function parsePillars(text: string) {
  const pillars = text.split("\n").filter((l) => l.trim()).map((line) => {
    const m = line.match(/^\s*(?:\d+[.)]\s*)?(.+?)\s*[:–—-]\s*(\d+)\s*%\s*$/);
    if (!m) throw new Conflict(`Write each content pillar as "Name: 30%". This line does not fit: ${line.trim()}`);
    return { name: m[1]!, share: Number(m[2]) };
  });
  const total = pillars.reduce((n, p) => n + p.share, 0);
  if (total !== 100) throw new Conflict(`The content pillars add up to ${total}%. They must add up to 100%.`);
  return pillars;
}

/** Gives every slot of the week a pillar, so the mix follows the percentages whatever the model prefers. */
export function pillarSlots(start: string, pillars: { name: string; share: number }[]) {
  const total = 14;
  const quota = pillars.map((p) => ({ ...p, left: Math.floor((p.share * total) / 100), rest: (p.share * total) % 100 }));
  let open = total - quota.reduce((n, p) => n + p.left, 0);
  for (const p of [...quota].sort((a, b) => b.rest - a.rest)) if (open-- > 0) p.left++;
  let previous = "";
  return Array.from({ length: total }, (_, i) => {
    // The pillar with most still to place goes next, but not twice in a row where that can be avoided.
    const next = [...quota].filter((p) => p.left).sort((a, b) => Number(a.name === previous) - Number(b.name === previous) || b.left - a.left)[0]!;
    next.left--;
    previous = next.name;
    const date = addDays(start, Math.floor(i / 2));
    const kind: ContentItem["kind"] = i % 2 ? "REEL" : "POST";
    return { slot: `${date} ${kind}`, date, kind, pillar: next.name };
  });
}

export function startWeek(store: ClientStore, start: string) {
  const { brain } = store.brandBrain();
  const missing = REQUIRED.filter((f) => !brain[f]?.trim()).map((f) => BRAND_BRAIN_FIELDS[f]);
  if (missing.length) throw new Conflict(`Fill in the Brand Brain first: ${missing.join(", ")}.`);
  parsePillars(brain.content_pillars!);
  if (!store.week(start)) {
    const overlap = store.listWeeks().find((w) => Math.abs(Date.parse(w.start) - Date.parse(start)) < 7 * 86_400_000);
    if (overlap) throw new Conflict(`The week from ${overlap.start} already covers some of these days.`);
    store.createWeek(start);
  }
  store.startProject(store.week(start)!.project_id);
}

/**
 * Takes a week as far as the approval queue. Every step saves its result and skips finished
 * work, so running it again continues after a failure and redoes only rejected items.
 * Call startWeek first.
 */
export async function runWeek(llm: Llm, store: ClientStore, start: string): Promise<void> {
  const projectId = store.week(start)!.project_id;
  const ask = asker(llm, store, projectId);
  try {
    if (!store.week(start)!.strategy) await plan(ask, store, start);
    for (let round = 0; round < 2; round++) {
      await draft(ask, store, start);
      await review(ask, store, start, round === 0);
    }
    store.finishProject(projectId, null);
  } catch (error) {
    store.finishProject(projectId, explainError(error));
  }
}

type Ask = ReturnType<typeof asker>;
function asker(llm: Llm, store: ClientStore, projectId: string) {
  return async <S extends z.ZodType>(agent: AgentId, objective: string, instructions: string, inputs: unknown, data: S): Promise<{ text: string; data: z.infer<S> }> => {
    const id = store.createTask(projectId, agent, {
      campaign_id: null,
      objective,
      business_context: "KISHTARA's own Instagram page. Use the Brand Brain.",
      instructions: `${instructions}\n\n${RULES}\n\n${creative()}`,
      required_inputs: JSON.stringify(inputs),
      expected_output: "Put the structured deliverable in data and a short summary in output.",
      priority: "high",
      depends_on: [],
      external_action: "none", // approval happens per post and Reel, in the content queue
      quality_criteria: ["Specific to the target audience", "In the brand voice", "Follows every Instagram rule"],
    });
    const { status, result } = await runSpecialist(llm, store, store.task(id)!, data);
    if (status !== "COMPLETED") throw new Error(`${objective}: ${result?.issues.join(" ") || status}`);
    return { text: result!.output, data: result!.data as z.infer<S> };
  };
}

const Idea = PlanItem.omit({ pillar: true }).extend({ slot: z.string().describe("The slot ID, copied exactly.") });
type Idea = z.infer<typeof Idea>;

async function plan(ask: Ask, store: ClientStore, start: string) {
  const slots = pillarSlots(start, parsePillars(store.brandBrain().brain.content_pillars!));
  const { data } = await ask(
    "marketing_strategist",
    `Instagram strategy and calendar from ${start}`,
    `Goal: ${GOAL.min} to ${GOAL.max} relevant followers. The positioning and content pillars in the Brand Brain are decided. Do not replace, rename or rebalance them. Write this week's strategy within them (focus, what to test and why, how to judge it), then one idea for every slot, matching the pillar the slot already has. Build on what the recorded results show. If there are none, say the plan is a first test. Do not repeat recent topics. Discarded weeks show what was rejected and why, so avoid the same mistakes.
growth_findings come from the Growth Intelligence Agent's analysis of real Instagram data, released to you by the person. Use them: lean into what worked, drop what did not, run the recommended experiments where they fit, and try the suggested topics and hooks within the pillars. Apply only the strategy changes listed under approved_strategy_changes; never apply the ones under not_approved_do_not_apply. Say in the strategy which findings you used. If growth_findings is null, there are none yet.`,
    {
      slots,
      results: performance(store),
      growth_findings: strategistFindings(store),
      recent_topics: store.listContent().slice(-28).map((i) => i.plan.topic),
      discarded_weeks: store.discardedWeeks(),
    },
    z.object({ strategy: z.string().describe("Markdown"), ideas: z.array(Idea) }),
  );
  const ideas = new Map(data.ideas.map((i) => [i.slot, i]));
  const missing = () => slots.filter((s) => !ideas.has(s.slot));
  if (missing().length) throw new Error(`The calendar left out ${missing().map((s) => s.slot).join(", ")}. Run it again.`);

  // Topics are checked before anything is written, so an off-brand idea never becomes a draft.
  let rejected = await checkTopics(ask, start, slots, ideas);
  if (rejected.length) {
    const { data: fixed } = await ask(
      "marketing_strategist",
      `Replace ${rejected.length} off-brand topic(s), week from ${start}`,
      "These topics were rejected. Give each slot a different idea that fits its pillar and solves the stated problem.",
      { rejected, keep: [...ideas.values()].filter((i) => !rejected.some((x) => x.slot === i.slot)).map((i) => i.topic) },
      z.object({ ideas: z.array(Idea) }),
    );
    for (const { slot } of rejected) ideas.delete(slot);
    for (const idea of fixed.ideas) if (!ideas.has(idea.slot)) ideas.set(idea.slot, idea);
    if (missing().length) throw new Error(`No replacement came back for ${missing().map((s) => s.slot).join(", ")}. Run it again.`);
    rejected = await checkTopics(ask, start, slots.filter((s) => rejected.some((x) => x.slot === s.slot)), ideas);
    if (rejected.length) throw new Error(`Stopped before writing, because these topics are still off-brand: ${rejected.map((x) => `${x.topic} (${x.problem})`).join("; ")}`);
  }
  store.planWeek(start, data.strategy, slots.map(({ slot, date, kind, pillar }) => {
    const { slot: _, ...idea } = ideas.get(slot)!;
    return { date, kind, plan: { ...idea, pillar } };
  }));
}

async function checkTopics(ask: Ask, start: string, slots: ReturnType<typeof pillarSlots>, ideas: Map<string, Idea>) {
  const items = slots.map((s) => ({ ...ideas.get(s.slot)!, pillar: s.pillar }));
  const { data } = await ask(
    "brand_guardian",
    `Relevance check of ${items.length} topic(s), week from ${start}`,
    "Decide for each topic whether it belongs on this page. It must fit the positioning, its pillar, the audience and every rule. Be strict: reject topics that are generic, seasonal, or only mention AI in passing, and any that need KISHTARA features or progress the Brand Brain does not state. Judge the idea itself, not the claim in its relevance field.",
    { topics: items },
    z.object({ checks: z.array(z.object({ slot: z.string(), belongs: z.boolean(), problem: z.string().describe("Empty if it belongs.") })) }),
  );
  return items.flatMap((i) => {
    const check = data.checks.find((c) => c.slot === i.slot);
    const word = seasonal(i.pillar, { topic: i.topic, angle: i.angle, takeaway: i.takeaway });
    const problem = word ? `Seasonal content ("${word}").` : !check ? "It was not checked." : check.belongs ? "" : check.problem || "Off-brand.";
    return problem ? [{ slot: i.slot, pillar: i.pillar, topic: i.topic, problem }] : [];
  });
}

async function draft(ask: Ask, store: ClientStore, start: string) {
  const todo = store.listContent(start).filter((i) => ["PLANNED", "NEEDS_REVISION", "REJECTED"].includes(i.status));
  // One call per format instead of one per item keeps subscription use low.
  const write = async (kind: ContentItem["kind"], agent: AgentId, instructions: string) => {
    const items = todo.filter((i) => i.kind === kind);
    if (!items.length) return;
    const { data } = await ask(
      agent,
      `${items.length} ${kind === "POST" ? "feed post" : "Reel"}${items.length > 1 ? "s" : ""}, week from ${start}`,
      `${instructions} Return one finished draft for every item, with the same id. Where an item has feedback, fix exactly that and keep what worked.`,
      { strategy: store.week(start)!.strategy, items: items.map(({ id, date, plan, draft, feedback }) => ({ id, date, plan, previous_draft: feedback ? draft : null, feedback })) },
      z.object({ drafts: z.array(z.object({ id: z.string(), draft: Draft })) }),
    );
    for (const item of items) {
      const found = data.drafts.find((d) => d.id === item.id);
      if (found) store.updateContent(item.id, agent, "content.drafted", { status: "DRAFTED", draft: found.draft });
    }
    const lost = items.filter((i) => !data.drafts.some((d) => d.id === i.id)).length;
    if (lost) throw new Error(`${lost} draft(s) were not returned. Run the week again to finish them.`);
  };
  const done = await Promise.allSettled([
    write("POST", "copywriter", "Write the feed posts, following the creative direction. Choose single_image or carousel for each; carousels follow its slide structure. Every post needs a hook that stops the scroll, something useful to learn, a specific visual for each slide (with a character moment in characters where one fits) and an actionable takeaway."),
    write("REEL", "video_producer", "Write each Reel as a scene-by-scene conversation between Claude and the Human, following the creative direction's five-part structure. Set format to reel. Each lasts 25 to 45 seconds in total. The first scene is at most 3 seconds and puts the hook on screen and in the voiceover. Give every scene its seconds, visual direction (camera, action, props or overlays), voiceover (the line spoken in that scene), on-screen text, speaker, and characters (the shot plus each visible character's animation and expression, from the listed names only). Both characters speak, and the Human speaks more than once. Keep the spoken words under 2.5 per second."),
  ]);
  for (const d of done) if (d.status === "rejected") throw d.reason;
}

async function review(ask: Ask, store: ClientStore, start: string, mayRevise: boolean) {
  const items = store.listContent(start).filter((i) => i.status === "DRAFTED");
  if (!items.length) return;
  const { data } = await ask(
    "brand_guardian",
    `Brand check of ${items.length} item(s), week from ${start}`,
    "Check every item against the Brand Brain, the rules and the creative direction, and answer its ten quality-check questions for each one. Compare the items with each other too: no two may share a hook, joke, concept or call to action. Use revise for a real problem: not clearly about AI marketing or KISHTARA, an unsupported claim or feature, the wrong voice, a broken rule, a visual direction that breaks the visual identity or needs assets that do not exist, or any quality-check answer that is no (for example a weak hook, flat or unnatural dialogue, characters just standing and talking, a lecture, no interactive moment, or an ending that falls flat). Name the failed questions and say exactly what to change. For a pass, findings can be empty.",
    { items: items.map(({ id, kind, plan, draft, feedback }) => ({ id, kind, plan, draft, person_asked_for: feedback })) },
    z.object({ reviews: z.array(z.object({ id: z.string(), verdict: z.enum(["pass", "revise"]), findings: z.string() })) }),
  );
  const week = store.listContent(start).filter((i) => i.draft);
  for (const item of items) {
    const found = data.reviews.find((r) => r.id === item.id);
    const problems = lint(item.kind, item.draft!, item.plan.pillar, palette(store.brandBrain().brain));
    problems.push(...repeats(item, week));
    if (!found) problems.push("The Brand Guardian did not check this item.");
    else if (found.verdict === "revise") problems.push(found.findings);
    const findings = problems.join("\n");
    if (problems.length && mayRevise) store.updateContent(item.id, "brand_guardian", "content.needs_revision", { status: "NEEDS_REVISION", feedback: findings });
    // After one revision a person decides, with any open problem shown next to the item.
    else store.updateContent(item.id, "brand_guardian", "content.ready", { status: "AWAITING_APPROVAL", feedback: null, review: problems.length ? `Open problems: ${findings}` : "Passed" });
  }
}

/** No two pieces in a week share a hook or a call to action. The later date gets the note. */
const same = (a: string, b: string) => { const n = (t: string) => t.toLowerCase().replace(/[^a-z0-9 ]/g, "").replace(/\s+/g, " ").trim(); return !!n(a) && n(a) === n(b); };
export function repeats(item: ContentItem, week: ContentItem[]): string[] {
  const others = week.filter((o) => o.id !== item.id && o.draft && (o.date < item.date || (o.date === item.date && o.kind < item.kind)));
  const problems: string[] = [];
  const hook = others.find((o) => same(o.draft!.hook, item.draft!.hook));
  if (hook) problems.push(`The hook repeats the ${hook.date} ${hook.kind === "POST" ? "post" : "Reel"}. Write a new one.`);
  const cta = others.find((o) => same(o.draft!.cta, item.draft!.cta));
  if (cta) problems.push(`The call to action repeats the ${cta.date} ${cta.kind === "POST" ? "post" : "Reel"}. Use a different one.`);
  return problems;
}

/** Facts a person still has to supply, like {{follower count}}. Plain [brackets] are templates for readers. */
const blanks = (text: string) => [...new Set(text.match(/\{\{.*?\}\}/g))];

const day = z.iso.date();
export const ContentAction = z.discriminatedUnion("action", [
  z.object({ action: z.literal("approve") }),
  z.object({ action: z.literal("reject"), note: z.string().trim().min(1, "Say what should change").max(5_000) }),
  z.object({ action: z.literal("edit_caption"), caption: z.string().trim().min(1).max(2_200) }),
  z.object({ action: z.literal("published"), published_on: day, permalink: z.union([z.literal(""), z.url({ protocol: /^https$/, hostname: /(^|\.)instagram\.com$/ })]) }),
  z.object({ action: z.literal("metrics"), metrics: Metrics }),
]);

/** What a person does to one item in the dashboard. No agent can call this. */
export function actOnContent(store: ClientStore, id: string, input: z.infer<typeof ContentAction>) {
  const item = store.contentItem(id);
  const need = (...allowed: ContentItem["status"][]) => {
    if (!allowed.includes(item.status)) throw new Conflict(`This item is ${item.status.toLowerCase().replaceAll("_", " ")}, so that is not possible.`);
  };
  switch (input.action) {
    case "approve":
      need("AWAITING_APPROVAL");
      // The caption is copied to Instagram as it is, so an unfilled blank would be published.
      if (blanks(item.draft!.caption).length) throw new Conflict(`Fill in ${blanks(item.draft!.caption).join(", ")} in the caption first. If you don't have the facts yet, approve this later.`);
      return store.updateContent(id, "user", "content.approved", { status: "APPROVED" });
    case "reject":
      need("AWAITING_APPROVAL", "APPROVED");
      return store.updateContent(id, "user", "content.rejected", { status: "REJECTED", feedback: input.note });
    case "edit_caption":
      need("AWAITING_APPROVAL");
      return store.updateContent(id, "user", "content.edited", { draft: { ...item.draft!, caption: input.caption }, review: "Edited by you after the brand check" });
    case "published":
      need("APPROVED");
      return store.updateContent(id, "user", "content.published_by_hand", { status: "PUBLISHED", published_on: input.published_on, permalink: input.permalink || null });
    case "metrics":
      need("PUBLISHED");
      return store.updateContent(id, "user", "content.metrics_recorded", { metrics: input.metrics });
  }
}

const round = (n: number, digits = 0) => Number(n.toFixed(digits));

/** Every number here is calculated from what was entered. The model only interprets it. */
export function performance(store: ClientStore) {
  const followers = store.followers();
  const latest = followers.at(-1) ?? null;
  const weekAgo = latest && followers.findLast((f) => f.date <= addDays(latest.date, -7));
  const measured = store.listContent().flatMap((i) => (i.status === "PUBLISHED" && i.metrics ? [{ ...i, metrics: i.metrics }] : []));
  const group = (key: (i: ContentItem) => string) =>
    [...Map.groupBy(measured, key)].map(([name, items]) => {
      const sum = (f: (m: Metrics) => number) => items.reduce((n, i) => n + f(i.metrics), 0);
      const reach = sum((m) => m.reach);
      return {
        name,
        items: items.length,
        average_reach: round(reach / items.length),
        engagement_rate_percent: reach ? round((sum((m) => m.likes + m.comments + m.saves + m.shares) / reach) * 100, 1) : null,
        saves_and_shares: sum((m) => m.saves + m.shares),
        follows: sum((m) => m.follows),
      };
    });
  return {
    goal: GOAL,
    followers: latest,
    followers_change_since_first_entry: latest ? latest.count - followers[0]!.count : null,
    followers_change_over_last_week_or_more: weekAgo ? { since: weekAgo.date, change: latest!.count - weekAgo.count } : null,
    published: store.listContent().filter((i) => i.status === "PUBLISHED").length,
    measured: measured.length,
    by_format: group((i) => (i.kind === "REEL" ? "Reels" : "Posts")),
    by_pillar: group((i) => i.plan.pillar),
    items: measured.map((i) => ({ date: i.published_on, kind: i.kind, topic: i.plan.topic, pillar: i.plan.pillar, hook: i.draft!.hook, ...i.metrics })),
    instagram: instagramSummary(store),
  };
}

/** The exact brand values for a brief. Calculated when shown, so it always matches the current Brand Brain. */
function specOf(store: ClientStore, { draft }: ContentItem) {
  const colours = palette(store.brandBrain().brain);
  return colours && draft?.template ? visualSpec(draft.template, colours, draft.script.length) : null;
}

export const instagramState = (store: ClientStore) => ({
  weeks: store.listWeeks(),
  items: store.listContent().map((i) => ({ ...i, visual_spec: specOf(store, i) })),
  followers: store.followers(),
  performance: performance(store),
  reports: store.listReports(),
});
