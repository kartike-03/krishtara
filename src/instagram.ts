import { z } from "zod";
import type { AgentId } from "./agents.ts";
import { BRAND_BRAIN_FIELDS, Draft, Metrics, PlanItem, type BrandField } from "./domain.ts";
import { explainError, type Llm } from "./llm.ts";
import { runSpecialist } from "./specialist.ts";
import { Conflict, type ClientStore, type ContentItem } from "./store.ts";

export const GOAL = { min: 10_000, max: 15_000 };
export const CHECKLIST = [
  "The visual or video is finished and matches the creative brief",
  "Every claim is true today, and no customers or results are implied that do not exist",
  "Music, images and fonts are licensed for a business account",
  "Caption, hashtags, alt text and cover are in place",
  "Spelling, tags and links are checked in the Instagram preview",
];
const REQUIRED: BrandField[] = ["products_services", "objectives", "target_audience", "brand_voice"];

const RULES = `Instagram rules:
- Organic growth only. No bought followers, follow-for-follow, engagement pods or misleading bait.
- Never invent statistics, customers, testimonials, results or product features.
- Everything must be producible by one person with a phone and free tools.
- Do not name a trending sound or claim something is trending, because you cannot check it.
- Captions are at most 2,200 characters. Use 3 to 5 specific hashtags.
- Mark any fact the KISHTARA team must still supply with double braces, like {{follower count}}. Fill-in templates for readers use [square brackets].
- Each piece needs a hook that works without sound and one clear call to action.`;

export const addDays = (date: string, days: number) => new Date(Date.parse(date) + days * 86_400_000).toISOString().slice(0, 10);

/** Checks that do not need a model. */
export function lint(kind: ContentItem["kind"], d: Draft): string[] {
  const problems: string[] = [];
  const full = `${d.caption}\n\n${d.hashtags.join(" ")}`;
  if (full.length > 2200) problems.push(`Caption and hashtags are ${full.length} characters. The limit is 2,200.`);
  if (d.hashtags.length > 5) problems.push(`There are ${d.hashtags.length} hashtags. The limit is 5.`);
  if (!d.hook.trim() || !d.caption.trim() || !d.cta.trim() || !d.script.length) problems.push("The hook, caption, call to action or script is missing.");
  if ((kind === "REEL") !== (d.format === "reel")) problems.push(`The format is ${d.format}, but this is a ${kind === "REEL" ? "Reel" : "feed post"}.`);
  return problems;
}

export function startWeek(store: ClientStore, start: string) {
  const { brain } = store.brandBrain();
  const missing = REQUIRED.filter((f) => !brain[f]?.trim()).map((f) => BRAND_BRAIN_FIELDS[f]);
  if (missing.length) throw new Conflict(`Fill in the Brand Brain first: ${missing.join(", ")}.`);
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
      instructions: `${instructions}\n\n${RULES}`,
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

async function plan(ask: Ask, store: ClientStore, start: string) {
  const days = Array.from({ length: 7 }, (_, i) => addDays(start, i));
  const { data } = await ask(
    "marketing_strategist",
    `Instagram strategy and calendar from ${start}`,
    `Goal: ${GOAL.min} to ${GOAL.max} relevant followers. Write this week's strategy (3 to 4 content pillars, what to test and why), then plan exactly one feed post and one Reel for each date. Build on what the recorded results show. If there are none, say the plan is a first test. Do not repeat recent topics.`,
    {
      dates: days,
      results: performance(store),
      latest_report: store.listReports()[0]?.text ?? null,
      recent_topics: store.listContent().slice(-28).map((i) => i.plan.topic),
    },
    z.object({ strategy: z.string().describe("Markdown"), days: z.array(z.object({ date: z.string(), post: PlanItem, reel: PlanItem })) }),
  );
  const byDate = new Map(data.days.map((d) => [d.date, d]));
  if (data.days.length !== 7 || !days.every((d) => byDate.has(d))) throw new Error("The calendar did not cover each of the 7 days once. Run it again.");
  store.planWeek(start, data.strategy, data.days.flatMap((d) => [
    { date: d.date, kind: "POST" as const, plan: d.post },
    { date: d.date, kind: "REEL" as const, plan: d.reel },
  ]));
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
    write("POST", "copywriter", "Write the feed posts. Choose single_image or carousel for each."),
    write("REEL", "video_producer", "Write the Reel scripts, 15 to 45 seconds each, with caption and creative brief. Set format to reel."),
  ]);
  for (const d of done) if (d.status === "rejected") throw d.reason;
}

async function review(ask: Ask, store: ClientStore, start: string, mayRevise: boolean) {
  const items = store.listContent(start).filter((i) => i.status === "DRAFTED");
  if (!items.length) return;
  const { data } = await ask(
    "brand_guardian",
    `Brand check of ${items.length} item(s), week from ${start}`,
    "Check every item against the Brand Brain and the rules. Use revise only for a real problem: an unsupported claim, the wrong voice, a broken rule or a weak hook. Say exactly what to change. For a pass, findings can be empty.",
    { items: items.map(({ id, kind, plan, draft, feedback }) => ({ id, kind, plan, draft, person_asked_for: feedback })) },
    z.object({ reviews: z.array(z.object({ id: z.string(), verdict: z.enum(["pass", "revise"]), findings: z.string() })) }),
  );
  for (const item of items) {
    const found = data.reviews.find((r) => r.id === item.id);
    const problems = lint(item.kind, item.draft!);
    if (!found) problems.push("The Brand Guardian did not check this item.");
    else if (found.verdict === "revise") problems.push(found.findings);
    const findings = problems.join("\n");
    if (problems.length && mayRevise) store.updateContent(item.id, "brand_guardian", "content.needs_revision", { status: "NEEDS_REVISION", feedback: findings });
    // After one revision a person decides, with any open problem shown next to the item.
    else store.updateContent(item.id, "brand_guardian", "content.ready", { status: "AWAITING_APPROVAL", feedback: null, review: problems.length ? `Open problems: ${findings}` : "Passed" });
  }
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
  };
}

/** Returns the project ID for the report run. */
export function startReport(store: ClientStore) {
  if (!performance(store).measured) throw new Conflict("Record results for at least one published item first. A report without data would be guesswork.");
  const id = store.createProject(`Instagram report ${new Date().toISOString().slice(0, 10)}`);
  store.startProject(id);
  return id;
}
export async function runReport(llm: Llm, store: ClientStore, projectId: string): Promise<void> {
  try {
    const { data } = await asker(llm, store, projectId)(
      "marketing_analytics",
      "Weekly Instagram report",
      "Explain what worked, what did not and what to change next week: keep, stop and test. Use only the numbers provided. Say when there are too few items to conclude anything, and do not claim a cause that the data cannot show. Do not forecast follower numbers.",
      { results: performance(store), previous_report: store.listReports()[0]?.text ?? null },
      z.object({ report: z.string().describe("The full report in Markdown, under 500 words.") }),
    );
    store.addReport(projectId, data.report);
    store.finishProject(projectId, null);
  } catch (error) {
    store.finishProject(projectId, explainError(error));
  }
}

export const instagramState = (store: ClientStore) => ({
  weeks: store.listWeeks(),
  items: store.listContent(),
  followers: store.followers(),
  performance: performance(store),
  reports: store.listReports(),
});
