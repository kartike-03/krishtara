import { z } from "zod";
import { explainError, type Llm } from "./llm.ts";
import { UNIQUE_METRICS } from "./instagram-api.ts";
import type { Experiment, MediaRow } from "./ig-store.ts";
import { runSpecialist } from "./specialist.ts";
import { Conflict, NotFound, type ClientStore } from "./store.ts";

/**
 * Growth Intelligence. Every number here is calculated by code from what Instagram returned or
 * what a person entered. The Growth Intelligence Agent only interprets these numbers; its text is
 * checked for numbers that are not in the data.
 */
export const GOAL = { min: 10_000, max: 15_000 };
const DAY = 86_400_000;
const today = () => new Date().toISOString().slice(0, 10);
const addDays = (d: string, n: number) => new Date(Date.parse(d) + n * DAY).toISOString().slice(0, 10);
const round = (n: number, digits = 1) => Number(n.toFixed(digits));

// ---------- Ranges ----------
export const RangeQuery = z.object({
  range: z.enum(["7", "30", "90", "custom"]).default("30"),
  since: z.iso.date().optional(),
  until: z.iso.date().optional(),
});
export type Range = { key: "7" | "30" | "90" | "custom"; start: string; end: string; days: number };
export function resolveRange(q: z.infer<typeof RangeQuery>, now = today()): Range {
  if (q.range !== "custom") {
    const n = Number(q.range);
    return { key: q.range, start: addDays(now, -(n - 1)), end: now, days: n };
  }
  if (!q.since || !q.until) throw new Conflict("Choose a start and an end date.");
  if (q.since > q.until) throw new Conflict("The start date is after the end date.");
  if (q.until > now) throw new Conflict("The end date is in the future.");
  const days = Math.round((Date.parse(q.until) - Date.parse(q.since)) / DAY) + 1;
  if (days > 730) throw new Conflict("Instagram keeps insights for 2 years, so choose a shorter range.");
  return { key: "custom", start: q.since, end: q.until, days };
}

// ---------- Followers ----------
export function followerTracker(client: ClientStore, range: Range) {
  const all = client.followers();
  const conn = client.instagram().connection();
  const inRange = all.filter((s) => s.date >= range.start && s.date <= range.end);
  const current = all.at(-1) ?? null;
  const first = inRange[0], last = inRange.at(-1);
  const net = first && last && first !== last ? last.count - first.count : null;
  const changes = (points: typeof all, key: (d: string) => string) => {
    const groups = [...Map.groupBy(points, (p) => key(p.date))].map(([period, ps]) => ({ period, count: ps.at(-1)!.count, date: ps.at(-1)!.date }));
    return groups.slice(1).map((g, i) => ({ period: g.period, change: g.count - groups[i]!.count, followers: g.count }));
  };
  const week = (d: string) => { const t = new Date(d + "T00:00:00Z"); const dow = (t.getUTCDay() + 6) % 7; return addDays(d, -dow); };
  const daily = inRange.slice(1).map((s, i) => ({ date: s.date, change: s.count - inRange[i]!.count, days: Math.round((Date.parse(s.date) - Date.parse(inRange[i]!.date)) / DAY), followers: s.count }));
  return {
    goal: GOAL,
    current,
    baseline: conn?.baseline_date ? { date: conn.baseline_date, count: all.find((s) => s.date >= conn.baseline_date! && s.source === "instagram")?.count ?? null } : null,
    progress_percent: current ? round((current.count / GOAL.min) * 100, 2) : null,
    progress_max_percent: current ? round((current.count / GOAL.max) * 100, 2) : null,
    net_change: net,
    percent_change: net != null && first!.count > 0 ? round((net / first!.count) * 100, 1) : null,
    period: first && last ? { from: first.date, to: last.date } : null,
    snapshots: inRange,
    daily,
    weekly: changes(all, week),
    monthly: changes(all, (d) => d.slice(0, 7)),
    projection: projection(all),
    notes: [
      !all.length && "No follower counts yet. Connect Instagram, or enter a count by hand, to start the history.",
      conn?.baseline_date && `History starts on ${conn.baseline_date}, the day Instagram was first connected. Earlier counts are not available from Instagram and are not estimated.`,
      daily.some((d) => d.days > 1) && "Some days have no snapshot (KISHTARA was not running). Changes across those gaps are shown on the next day with a snapshot.",
    ].filter(Boolean) as string[],
  };
}

/** A straight-line trend over the last 30 days. Shown only with enough snapshots, and only as "if this continued". */
export function projection(snapshots: { date: string; count: number }[]) {
  const recent = snapshots.filter((s) => s.date >= addDays(snapshots.at(-1)?.date ?? today(), -30));
  const span = recent.length ? (Date.parse(recent.at(-1)!.date) - Date.parse(recent[0]!.date)) / DAY : 0;
  if (recent.length < 7 || span < 14) return { available: false as const, message: `A projection needs at least 7 follower snapshots over 14 days or more. There are ${recent.length} over ${Math.round(span)} day(s).` };
  const xs = recent.map((s) => (Date.parse(s.date) - Date.parse(recent[0]!.date)) / DAY), ys = recent.map((s) => s.count);
  const mx = xs.reduce((a, b) => a + b, 0) / xs.length, my = ys.reduce((a, b) => a + b, 0) / ys.length;
  const slope = xs.reduce((a, x, i) => a + (x - mx) * (ys[i]! - my), 0) / xs.reduce((a, x) => a + (x - mx) ** 2, 0);
  const current = recent.at(-1)!;
  if (!(slope > 0)) return { available: false as const, message: `Followers did not grow on average over the last ${Math.round(span)} days, so no date can be projected.` };
  const at = (target: number) => (current.count >= target ? current.date : addDays(current.date, Math.ceil((target - current.count) / slope)));
  return { available: true as const, per_day: round(slope, 2), based_on_days: Math.round(span), snapshots: recent.length, reach_min: at(GOAL.min), reach_max: at(GOAL.max),
    message: `If the average of the last ${Math.round(span)} days (${round(slope, 1)} followers a day) continued, the account would reach ${GOAL.min.toLocaleString("en")} around ${at(GOAL.min)}. This is a straight line, not a forecast.` };
}

// ---------- Account KPIs ----------
const LABELS: Record<string, string> = { reach: "Accounts reached", views: "Views", accounts_engaged: "Accounts engaged", total_interactions: "Interactions", likes: "Likes", comments: "Comments", shares: "Shares", saves: "Saves", reposts: "Reposts", profile_links_taps: "Profile link taps" };
export function accountKpis(client: ClientStore, range: Range) {
  const ig = client.instagram();
  const rows = ig.accountInsights("day", range.start, range.end);
  const days = [...new Set(rows.map((r) => r.date))];
  const sum = (metric: string) => {
    const values = rows.filter((r) => r.metric === metric && r.value != null).map((r) => r.value!);
    return values.length ? values.reduce((a, b) => a + b, 0) : null;
  };
  const unsupported = new Set(ig.connection()?.unsupported ?? []);
  const window = range.key === "7" || range.key === "30" ? (range.key === "7" ? "7d" : "30d") : null;
  const latestWindow = window ? ig.accountInsights(window).filter((r) => r.date >= addDays(range.end, -2)) : [];
  const items = Object.entries(LABELS).map(([metric, label]) => {
    const unique = (UNIQUE_METRICS as readonly string[]).includes(metric);
    const fromWindow = unique ? latestWindow.find((r) => r.metric === metric)?.value ?? null : null;
    const value = unique && fromWindow != null ? fromWindow : sum(metric);
    const note = unsupported.has(metric) ? "Instagram does not provide this metric for this account."
      : value == null ? (days.length ? "Instagram returned no value for this period." : "No synced data for this period.")
      : unique && fromWindow == null ? "Sum of daily values: an account reached on two days is counted twice." : null;
    return { key: metric, label, value, source: "observed" as const, note };
  });
  const get = (k: string) => items.find((i) => i.key === k)?.value ?? null;
  const reach = get("reach"), interactions = get("total_interactions");
  return {
    days_with_data: days.length,
    days_in_range: range.days,
    items,
    engagement_rate: { value: reach && interactions != null ? round((interactions / reach) * 100, 2) : null, source: "calculated" as const, formula: "interactions ÷ accounts reached × 100" },
    notes: [
      !days.length && "No account insights are stored for this period. They are synced daily once Instagram is connected, up to 30 days back from the first sync.",
      days.length > 0 && days.length < range.days && `Account insights exist for ${days.length} of the ${range.days} days. Totals cover those days only.`,
      "Days are UTC days. Instagram can deliver data up to 48 hours late, so the last two days may still change.",
    ].filter(Boolean) as string[],
  };
}

// ---------- Content performance and scoring ----------
export type Format = "Reel" | "Carousel" | "Post";
const formatOf = (m: Pick<MediaRow, "media_type" | "media_product_type">): Format => m.media_product_type === "REELS" ? "Reel" : m.media_type === "CAROUSEL_ALBUM" ? "Carousel" : "Post";
/** Below this reach, a few interactions swing the rates too much to rank them. */
export const MIN_REACH = 30;
export const WEIGHTS = [
  { key: "save_rate", label: "Saves per account reached", weight: 30 },
  { key: "share_rate", label: "Shares per account reached", weight: 30 },
  { key: "engagement_rate", label: "Interactions per account reached", weight: 20 },
  { key: "follow_rate", label: "Follows per account reached (posts only, where Instagram gives it)", weight: 10 },
  { key: "watch", label: "Average watch time (Reels only, compared with other Reels)", weight: 10 },
] as const;
export const SCORING = {
  normalized: `Normalised score (0–100): how well a piece did for the people it reached, compared with this account's other content. Each part is turned into a percentile among the account's media (50 = middle), then weighted: ${WEIGHTS.map((w) => `${w.label} ${w.weight}%`).join(", ")}. Parts Instagram does not give for a piece are left out and the other weights are scaled up. Pieces reaching fewer than ${MIN_REACH} accounts, or accounts with fewer than 3 such pieces, get no normalised score.`,
  absolute: "Absolute score (0–100): the average percentile of reach and views among the account's media. Big reach scores high here even if few people saved, shared or followed, which is why the two are shown apart.",
};

const pct = (n: number | null | undefined, d: number | null | undefined) => (n != null && d ? round((n / d) * 100, 2) : null);
function percentile(value: number, all: number[]) {
  const below = all.filter((v) => v < value).length, equal = all.filter((v) => v === value).length;
  return round(((below + 0.5 * equal) / all.length) * 100, 0);
}

export function contentRows(client: ClientStore) {
  const ig = client.instagram();
  const insights = ig.latestMediaInsights();
  const items = new Map(client.listContent().map((i) => [i.id, i]));
  const rows = ig.media().filter((m) => m.media_product_type !== "STORY").map((m) => {
    const v = insights.get(m.id) ?? {};
    const reach = v.reach ?? null;
    const interactions = v.total_interactions ?? ([v.likes, v.comments, v.shares, v.saved].every((x) => x == null) ? null : [v.likes, v.comments, v.shares, v.saved].reduce((a: number, b) => a + (b ?? 0), 0));
    const item = m.content_item_id ? items.get(m.content_item_id) : undefined;
    return {
      id: m.id, format: formatOf(m), media_type: m.media_type, caption: m.caption ?? "", timestamp: m.timestamp, date: m.timestamp.slice(0, 10), permalink: m.permalink, thumb: !!m.thumb,
      content_item_id: m.content_item_id, topic: item?.plan.topic ?? null, pillar: item?.plan.pillar ?? null,
      hook: item?.draft?.hook ?? ((m.caption ?? "").split("\n")[0]!.slice(0, 140) || null),
      metrics: { reach, views: v.views ?? null, likes: v.likes ?? m.like_count ?? null, comments: v.comments ?? m.comments_count ?? null, shares: v.shares ?? null, saves: v.saved ?? null, interactions, follows: v.follows ?? null, profile_visits: v.profile_visits ?? null, avg_watch_seconds: v.ig_reels_avg_watch_time != null ? round(v.ig_reels_avg_watch_time / 1000, 1) : null },
      rates: { engagement_rate: pct(interactions, reach), save_rate: pct(v.saved, reach), share_rate: pct(v.shares, reach), follow_rate: pct(v.follows, reach) },
      has_insights: insights.has(m.id),
    };
  });
  return score(rows);
}
export type ContentRow = ReturnType<typeof contentRows>[number];

/** Adds both scores and the calculation behind them. Exported for tests. */
export function score<T extends { format: Format; metrics: { reach: number | null; views: number | null; avg_watch_seconds: number | null }; rates: Record<string, number | null> }>(rows: T[]) {
  const eligible = rows.filter((r) => (r.metrics.reach ?? 0) >= MIN_REACH);
  const reaches = rows.map((r) => r.metrics.reach).filter((v): v is number => v != null);
  const views = rows.map((r) => r.metrics.views).filter((v): v is number => v != null);
  const values = (key: string) => eligible.map((r) => (key === "watch" ? (r.format === "Reel" ? r.metrics.avg_watch_seconds : null) : r.rates[key])).filter((v): v is number => v != null);
  const pools = Object.fromEntries(WEIGHTS.map((w) => [w.key, values(w.key)]));
  return rows.map((r) => {
    const absParts = [r.metrics.reach != null && reaches.length ? percentile(r.metrics.reach, reaches) : null, r.metrics.views != null && views.length ? percentile(r.metrics.views, views) : null].filter((v): v is number => v != null);
    const absolute = absParts.length ? round(absParts.reduce((a, b) => a + b, 0) / absParts.length, 0) : null;
    let normalized: number | null = null, note: string | null = null;
    const parts: { key: string; label: string; weight: number; value: number | null; percentile: number | null }[] = [];
    if ((r.metrics.reach ?? 0) < MIN_REACH) note = r.metrics.reach == null ? "No reach from Instagram yet." : `Reached ${r.metrics.reach} accounts, fewer than ${MIN_REACH}, so its rates are not reliable enough to rank.`;
    else if (eligible.length < 3) note = `Only ${eligible.length} piece(s) reached ${MIN_REACH}+ accounts. Ranking needs at least 3.`;
    else {
      for (const w of WEIGHTS) {
        const value = w.key === "watch" ? (r.format === "Reel" ? r.metrics.avg_watch_seconds : null) : r.rates[w.key] ?? null;
        const pool = pools[w.key]!;
        parts.push({ key: w.key, label: w.label, weight: w.weight, value, percentile: value != null && pool.length >= 2 ? percentile(value, pool) : null });
      }
      const used = parts.filter((p) => p.percentile != null);
      const total = used.reduce((a, p) => a + p.weight, 0);
      normalized = total ? round(used.reduce((a, p) => a + p.percentile! * p.weight, 0) / total, 0) : null;
      parts.forEach((p) => (p.weight = p.percentile != null && total ? round((p.weight / total) * 100, 0) : 0));
    }
    return { ...r, score: { normalized, absolute, parts, note } };
  });
}

export function mediaDetail(client: ClientStore, mediaId: string) {
  const row = contentRows(client).find((r) => r.id === mediaId);
  if (!row) throw new NotFound("Media not found");
  const history = client.instagram().mediaHistory(mediaId);
  const metrics = [...new Set(history.map((h) => h.metric))];
  return { ...row, history: Object.fromEntries(metrics.map((m) => [m, history.filter((h) => h.metric === m && h.value != null).map((h) => ({ date: h.date, value: h.value! }))])) };
}

/** Averages per format, from pieces with insights. */
export function formatComparison(rows: ContentRow[]) {
  const avg = (xs: (number | null)[]) => { const v = xs.filter((x): x is number => x != null); return v.length ? round(v.reduce((a, b) => a + b, 0) / v.length, 1) : null; };
  return (["Reel", "Carousel", "Post"] as Format[]).map((format) => {
    const rs = rows.filter((r) => r.format === format && r.has_insights);
    return { format, items: rs.length, average_reach: avg(rs.map((r) => r.metrics.reach)), average_views: avg(rs.map((r) => r.metrics.views)), engagement_rate: avg(rs.map((r) => r.rates.engagement_rate)), save_rate: avg(rs.map((r) => r.rates.save_rate)), share_rate: avg(rs.map((r) => r.rates.share_rate)), average_normalized_score: avg(rs.map((r) => r.score.normalized)) };
  }).filter((f) => f.items);
}

// ---------- Experiments ----------
export const SUCCESS_METRICS = { save_rate: "Save rate (%)", share_rate: "Share rate (%)", engagement_rate: "Engagement rate (%)", follow_rate: "Follow rate (%)", reach: "Reach", views: "Views", normalized: "Normalised score" } as const;
export const MIN_PER_VARIANT = 5;
export const ExperimentInput = z.object({
  name: z.string().trim().min(1).max(200),
  hypothesis: z.string().trim().min(1, "Write the hypothesis").max(2_000),
  variable: z.string().trim().min(1).max(300),
  success_metric: z.enum(Object.keys(SUCCESS_METRICS) as [keyof typeof SUCCESS_METRICS, ...(keyof typeof SUCCESS_METRICS)[]]),
  variants: z.array(z.object({ name: z.string().trim().min(1).max(100), media_ids: z.array(z.string().max(40)).max(100) })).min(2).max(4),
  start_date: z.iso.date(),
  end_date: z.iso.date(),
}).refine((e) => e.start_date <= e.end_date, "The start date is after the end date.");

const metricOf = (r: ContentRow, metric: keyof typeof SUCCESS_METRICS) => (metric === "reach" ? r.metrics.reach : metric === "views" ? r.metrics.views : metric === "normalized" ? r.score.normalized : r.rates[metric]);
const mean = (xs: number[]) => xs.reduce((a, b) => a + b, 0) / xs.length;
const variance = (xs: number[]) => { const m = mean(xs); return xs.reduce((a, x) => a + (x - m) ** 2, 0) / (xs.length - 1); };

/** The decision follows a fixed rule, so no winner is declared on a hunch: at least 5 pieces per variant, and Welch's t-test p < 0.05. */
export function experimentResults(e: Pick<Experiment, "variants" | "success_metric" | "variable">, rows: ContentRow[]) {
  const metric = e.success_metric as keyof typeof SUCCESS_METRICS;
  const variants = e.variants.map((v) => {
    const values = v.media_ids.map((id) => rows.find((r) => r.id === id)).filter(Boolean).map((r) => metricOf(r!, metric)).filter((x): x is number => x != null);
    return { name: v.name, pieces: v.media_ids.length, measured: values.length, mean: values.length ? round(mean(values), 2) : null, sd: values.length > 1 ? round(Math.sqrt(variance(values)), 2) : null, values };
  });
  const ranked = [...variants].filter((v) => v.mean != null).sort((a, b) => b.mean! - a.mean!);
  const timing = /time|hour|day of|schedule|publish/i.test(e.variable);
  const small = variants.filter((v) => v.measured < MIN_PER_VARIANT);
  let verdict: string, winner: string | null = null, p: number | null = null;
  if (ranked.length < 2) verdict = "Not enough measured content in at least two variants to compare.";
  else if (small.length) verdict = `No winner yet: each variant needs at least ${MIN_PER_VARIANT} measured pieces. ${small.map((v) => `${v.name} has ${v.measured}`).join(", ")}.`;
  else {
    p = welchP(ranked[0]!.values, ranked[1]!.values);
    if (p != null && p < 0.05) { winner = ranked[0]!.name; verdict = `${ranked[0]!.name} did better on ${SUCCESS_METRICS[metric].toLowerCase()} (${ranked[0]!.mean} vs ${ranked[1]!.mean}, p = ${round(p, 3)}).`; }
    else verdict = `No clear winner: the difference between ${ranked[0]!.name} and ${ranked[1]!.name} could be chance (p = ${p == null ? "n/a" : round(p, 2)}, needs < 0.05).`;
  }
  if (timing && !winner) verdict += " No publishing time is called better until the data shows it.";
  return { metric: SUCCESS_METRICS[metric], variants: variants.map(({ values: _, ...v }) => v), winner, p_value: p == null ? null : round(p, 3), verdict, rule: `A winner needs at least ${MIN_PER_VARIANT} measured pieces per variant and Welch's t-test p < 0.05 between the top two.` };
}

/** Two-sided p-value of Welch's t-test. */
export function welchP(a: number[], b: number[]): number | null {
  if (a.length < 2 || b.length < 2) return null;
  const va = variance(a) / a.length, vb = variance(b) / b.length;
  if (va + vb === 0) return mean(a) === mean(b) ? 1 : 0;
  const t = (mean(a) - mean(b)) / Math.sqrt(va + vb);
  const df = (va + vb) ** 2 / (va ** 2 / (a.length - 1) + vb ** 2 / (b.length - 1));
  return incompleteBeta(df / (df + t * t), df / 2, 0.5);
}
function incompleteBeta(x: number, a: number, b: number): number {
  if (x <= 0) return 0;
  if (x >= 1) return 1;
  const lbeta = lgamma(a + b) - lgamma(a) - lgamma(b);
  const front = Math.exp(Math.log(x) * a + Math.log(1 - x) * b + lbeta);
  if (x < (a + 1) / (a + b + 2)) return (front * betacf(x, a, b)) / a;
  return 1 - (front * betacf(1 - x, b, a)) / b;
}
function betacf(x: number, a: number, b: number) {
  let c = 1, d = 1 - ((a + b) * x) / (a + 1);
  d = 1 / (Math.abs(d) < 1e-30 ? 1e-30 : d);
  let h = d;
  for (let m = 1; m <= 200; m++) {
    for (const [num] of [[(m * (b - m) * x) / ((a + 2 * m - 1) * (a + 2 * m))], [(-(a + m) * (a + b + m) * x) / ((a + 2 * m) * (a + 2 * m + 1))]] as [number][]) {
      d = 1 + num * d; d = 1 / (Math.abs(d) < 1e-30 ? 1e-30 : d);
      c = 1 + num / c; c = Math.abs(c) < 1e-30 ? 1e-30 : c;
      h *= d * c;
    }
    if (Math.abs(d * c - 1) < 1e-12) break;
  }
  return h;
}
function lgamma(z: number): number {
  const g = [676.5203681218851, -1259.1392167224028, 771.32342877765313, -176.61502916214059, 12.507343278686905, -0.13857109526572012, 9.9843695780195716e-6, 1.5056327351493116e-7];
  if (z < 0.5) return Math.log(Math.PI / Math.abs(Math.sin(Math.PI * z))) - lgamma(1 - z);
  z -= 1;
  let x = 0.99999999999980993;
  g.forEach((v, i) => (x += v / (z + i + 1)));
  const t = z + g.length - 0.5;
  return 0.5 * Math.log(2 * Math.PI) + (z + 0.5) * Math.log(t) - t + Math.log(x);
}

// ---------- The dashboard ----------
export function growthView(client: ClientStore, q: z.infer<typeof RangeQuery>) {
  const range = resolveRange(q);
  const rows = contentRows(client);
  const ig = client.instagram();
  const inRange = rows.filter((r) => r.date >= range.start && r.date <= range.end);
  const reels = inRange.filter((r) => r.format === "Reel" && r.has_insights);
  const avg = (xs: (number | null)[]) => { const v = xs.filter((x): x is number => x != null); return v.length ? round(v.reduce((a, b) => a + b, 0) / v.length, 1) : null; };
  return {
    range,
    available_from: ig.accountDays()[0] ?? null,
    followers: followerTracker(client, range),
    kpis: accountKpis(client, range),
    reels: { published: reels.length, average_views: avg(reels.map((r) => r.metrics.views)), average_reach: avg(reels.map((r) => r.metrics.reach)), average_watch_seconds: avg(reels.map((r) => r.metrics.avg_watch_seconds)), engagement_rate: avg(reels.map((r) => r.rates.engagement_rate)) },
    content: rows,
    formats: formatComparison(inRange),
    scoring: SCORING,
    experiments: ig.experiments().map((e) => ({ ...e, results: experimentResults(e, rows) })),
    recommendations: ig.recommendations(),
    success_metrics: SUCCESS_METRICS,
  };
}

// ---------- Weekly report ----------
export function reportFacts(client: ClientStore, start: string, end: string) {
  const range: Range = { key: "custom", start, end, days: Math.round((Date.parse(end) - Date.parse(start)) / DAY) + 1 };
  const rows = contentRows(client);
  const published = rows.filter((r) => r.date >= start && r.date <= end && r.has_insights);
  const followers = followerTracker(client, range);
  const kpis = accountKpis(client, range);
  const byScore = (a: ContentRow, b: ContentRow) => (b.score.normalized ?? -1) - (a.score.normalized ?? -1) || (b.metrics.reach ?? 0) - (a.metrics.reach ?? 0);
  const brief = (r: ContentRow) => ({ id: r.id, date: r.date, format: r.format, topic: r.topic, pillar: r.pillar, hook: r.hook, ...r.metrics, ...r.rates, normalized_score: r.score.normalized, absolute_score: r.score.absolute });
  const scored = published.filter((r) => r.score.normalized != null).sort(byScore);
  const groupBy = (key: (r: ContentRow) => string | null) => [...Map.groupBy(published.filter((r) => key(r)), (r) => key(r)!)].map(([name, rs]) => ({ name, items: rs.length, average_normalized_score: rs.some((r) => r.score.normalized != null) ? round(mean(rs.map((r) => r.score.normalized).filter((x): x is number => x != null)), 0) : null, saves: rs.reduce((a, r) => a + (r.metrics.saves ?? 0), 0), shares: rs.reduce((a, r) => a + (r.metrics.shares ?? 0), 0) })).sort((a, b) => (b.average_normalized_score ?? -1) - (a.average_normalized_score ?? -1));
  const manual = client.listContent().filter((i) => i.status === "PUBLISHED" && i.metrics && i.published_on! >= start && i.published_on! <= end).map((i) => ({ date: i.published_on, kind: i.kind, topic: i.plan.topic, pillar: i.plan.pillar, hook: i.draft?.hook, ...i.metrics }));
  const conn = client.instagram().connection();
  return {
    period: { start, end },
    source: conn?.ig_user_id ? `Instagram API (@${conn.username})` : "Numbers entered by hand",
    followers: { start: followers.snapshots[0] ?? null, end: followers.snapshots.at(-1) ?? null, net_change: followers.net_change, percent_change: followers.percent_change, goal: GOAL, notes: followers.notes },
    account: { ...Object.fromEntries(kpis.items.map((i) => [i.key, i.value])), engagement_rate_percent: kpis.engagement_rate.value, days_with_data: kpis.days_with_data, notes: kpis.notes },
    top_posts: published.filter((r) => r.format !== "Reel").sort(byScore).slice(0, 5).map(brief),
    top_reels: published.filter((r) => r.format === "Reel").sort(byScore).slice(0, 5).map(brief),
    weakest: scored.length >= 3 ? scored.slice(-3).reverse().map(brief) : [],
    high_saves_and_shares: [...published].sort((a, b) => ((b.metrics.saves ?? 0) + (b.metrics.shares ?? 0)) - ((a.metrics.saves ?? 0) + (a.metrics.shares ?? 0))).slice(0, 3).filter((r) => (r.metrics.saves ?? 0) + (r.metrics.shares ?? 0) > 0).map(brief),
    formats: formatComparison(published),
    topics: groupBy((r) => r.pillar),
    hooks: scored.slice(0, 5).map((r) => ({ hook: r.hook, format: r.format, normalized_score: r.score.normalized })),
    experiments: client.instagram().experiments().map((e) => ({ name: e.name, variable: e.variable, ...experimentResults(e, rows) })),
    entered_by_hand: manual,
    scoring: SCORING,
    published_in_period: published.length,
  };
}
export type Facts = ReturnType<typeof reportFacts>;
const hasData = (f: Facts) => f.published_in_period > 0 || f.account.days_with_data > 0 || f.entered_by_hand.length > 0;

const Finding = z.object({ finding: z.string(), evidence: z.string().describe("The fact or calculated metric from the data that shows it.") });
export const ReportAnalysis = z.object({
  executive_summary: z.string().describe("3 to 5 sentences. Say plainly when there is too little data to conclude anything."),
  what_worked: z.array(Finding),
  what_did_not_work: z.array(Finding),
  hypotheses: z.array(z.string()).describe("Possible explanations. They are guesses, not facts, and are shown as such."),
  experiments: z.array(z.object({ name: z.string(), hypothesis: z.string(), variable: z.string(), success_metric: z.string() })),
  topics: z.array(z.string()),
  hooks: z.array(z.string()),
  priorities: z.array(z.string()).describe("Next week's priorities, at most 5."),
  strategist_recommendations: z.array(z.object({ text: z.string(), major: z.boolean().describe("True if it would change positioning, content pillars or their percentages, target audience, brand voice or visual identity.") })),
  data_limits: z.array(z.string()),
});
export type ReportAnalysis = z.infer<typeof ReportAnalysis>;

/** Numbers in the agent's text that do not appear in the data. Small counts (up to 10) are allowed, for wording such as "try 3 Reels". */
export function unverifiedNumbers(analysis: ReportAnalysis, facts: Facts) {
  const known = new Set((JSON.stringify(facts).match(/-?\d+(?:\.\d+)?/g) ?? []).flatMap((n) => [n, String(Math.round(Number(n))), String(Number(Number(n).toFixed(1)))]));
  const text = JSON.stringify(analysis).replace(/\d{4}-\d{2}-\d{2}/g, "");
  return [...new Set((text.match(/\d[\d,]*(?:\.\d+)?/g) ?? []).map((n) => n.replaceAll(",", "")).filter((n) => Number(n) > 10 && !known.has(n) && !known.has(String(Number(n)))))];
}

export function startReport(client: ClientStore, period?: { start: string; end: string }) {
  const end = period?.end ?? addDays(today(), -1);
  const start = period?.start ?? addDays(end, -6);
  if (start > end) throw new Conflict("The start date is after the end date.");
  if (!hasData(reportFacts(client, start, end))) throw new Conflict(`There is no data for ${start} to ${end} yet: sync Instagram or record results for at least one published item first. A report without data would be guesswork.`);
  const projectId = client.createProject(`Instagram report ${start} to ${end}`);
  client.startProject(projectId);
  return { projectId, start, end };
}

/** Writes the report as a DRAFT for a person to preview, save, export or feed to the Strategist. */
export async function runReport(llm: Llm, client: ClientStore, job: { projectId: string; start: string; end: string }): Promise<void> {
  try {
    const facts = reportFacts(client, job.start, job.end);
    const taskId = client.createTask(job.projectId, "growth_intelligence", {
      campaign_id: null,
      objective: `Weekly Instagram growth report, ${job.start} to ${job.end}`,
      business_context: "KISHTARA's own Instagram page. Goal: 10,000 to 15,000 relevant followers through organic growth.",
      instructions: [
        "Analyse the facts and calculated metrics in required_inputs. They are the only data that exists: never invent or estimate an Instagram number, and quote figures exactly as given.",
        "Separate what the data shows (what_worked, what_did_not_work, each with its evidence) from possible explanations (hypotheses) and from recommendations.",
        "Compare formats (Reels, carousels, posts), topics and hooks, and point out content with high saves and shares. Use the normalised score for 'best', not reach alone.",
        "When there are few pieces or few days of data, say so in the summary and in data_limits, and keep conclusions tentative. Do not call a publishing time better unless an experiment shows it.",
        "Recommend experiments, topics, hooks and next week's priorities that fit the Brand Brain. Mark a recommendation as major if it would change positioning, pillars, audience, voice or visual identity: those need the person's approval and you cannot change them.",
      ].join("\n"),
      required_inputs: JSON.stringify(facts),
      expected_output: "Put the analysis in data and a one-line summary in output.",
      priority: "high",
      depends_on: [],
      external_action: "none",
      quality_criteria: ["Uses only the given numbers", "Facts, hypotheses and recommendations kept apart", "Says when data is insufficient"],
    });
    const { status, result } = await runSpecialist(llm, client, client.task(taskId)!, ReportAnalysis);
    if (status !== "COMPLETED") throw new Error(`Growth Intelligence Agent: ${result?.issues.join(" ") || status}`);
    const analysis = result!.data as ReportAnalysis;
    const warnings = unverifiedNumbers(analysis, facts);
    const reportId = client.addReport(job.projectId, renderReport(facts, analysis, warnings), { period_start: job.start, period_end: job.end, data: { facts, analysis, warnings }, status: "DRAFT" });
    client.instagram().addRecommendations(reportId, analysis.strategist_recommendations);
    client.finishProject(job.projectId, null);
  } catch (error) {
    client.finishProject(job.projectId, explainError(error));
  }
}

const n = (v: number | null | undefined, suffix = "") => (v == null ? "not available" : `${v.toLocaleString("en")}${suffix}`);
const cell = (v: unknown) => String(v ?? "–").replaceAll("|", "/").replaceAll("\n", " ").slice(0, 90);
function table(heads: string[], rows: unknown[][]) {
  if (!rows.length) return "_None in this period._";
  return [`| ${heads.join(" | ")} |`, `|${heads.map(() => "---").join("|")}|`, ...rows.map((r) => `| ${r.map(cell).join(" | ")} |`)].join("\n");
}
export function renderReport(f: Facts, a: ReportAnalysis, warnings: string[]): string {
  const list = (xs: string[]) => (xs.length ? xs.map((x) => `- ${x}`).join("\n") : "_None._");
  const findings = (xs: { finding: string; evidence: string }[]) => (xs.length ? xs.map((x) => `- ${x.finding} (evidence: ${x.evidence})`).join("\n") : "_None._");
  const content = (rs: Facts["top_posts"]) => table(["Date", "Format", "Hook", "Reach", "Views", "Saves", "Shares", "Engagement %", "Score"], rs.map((r) => [r.date, r.format, r.hook, r.reach, r.views, r.saves, r.shares, r.engagement_rate, r.normalized_score]));
  return [
    `# Weekly growth report, ${f.period.start} to ${f.period.end}`,
    `Source: ${f.source}. Content insights are lifetime totals at the last sync.`,
    warnings.length ? `**Check before using:** the agent wrote numbers that are not in the data: ${warnings.join(", ")}.` : "",
    "## Executive summary (AI)", a.executive_summary,
    "## Key metrics: observed (Instagram)",
    table(["Metric", "Value"], [
      ["Followers at the start", f.followers.start ? `${n(f.followers.start.count)} (${f.followers.start.date})` : "not recorded"],
      ["Followers at the end", f.followers.end ? `${n(f.followers.end.count)} (${f.followers.end.date})` : "not recorded"],
      ...Object.entries(LABELS).map(([k, label]) => [label, n((f.account as any)[k])]),
    ]),
    "## Key metrics: calculated",
    table(["Metric", "Value", "How"], [
      ["Net follower growth", n(f.followers.net_change), "end − start"],
      ["Follower growth", n(f.followers.percent_change, "%"), "net ÷ start"],
      ["Engagement rate", n(f.account.engagement_rate_percent, "%"), "interactions ÷ accounts reached"],
      ["Progress to 10,000", f.followers.end ? `${((f.followers.end.count / GOAL.min) * 100).toFixed(2)}%` : "–", "followers ÷ 10,000"],
    ]),
    "### Format comparison", table(["Format", "Pieces", "Avg reach", "Avg views", "Engagement %", "Save %", "Share %", "Avg score"], f.formats.map((x) => [x.format, x.items, x.average_reach, x.average_views, x.engagement_rate, x.save_rate, x.share_rate, x.average_normalized_score])),
    "## Top 5 posts", content(f.top_posts),
    "## Top 5 Reels", content(f.top_reels),
    "## Weakest-performing content", f.weakest.length ? content(f.weakest) : "_Needs at least 3 ranked pieces._",
    "## Most effective hooks (by normalised score)", table(["Hook", "Format", "Score"], f.hooks.map((h) => [h.hook, h.format, h.normalized_score])),
    "## Most effective topics (by pillar)", table(["Pillar", "Pieces", "Avg score", "Saves", "Shares"], f.topics.map((t) => [t.name, t.items, t.average_normalized_score, t.saves, t.shares])),
    "## What worked (AI, from the data)", findings(a.what_worked),
    "## What did not work (AI, from the data)", findings(a.what_did_not_work),
    "## Possible explanations (AI hypotheses, not facts)", list(a.hypotheses),
    "## Recommended experiments", list(a.experiments.map((e) => `**${e.name}**: ${e.hypothesis} Variable: ${e.variable}. Success metric: ${e.success_metric}.`)),
    "## Recommended content topics", list(a.topics),
    "## Suggested hooks", list(a.hooks),
    "## Next week's priorities", list(a.priorities),
    "## Recommendations for the Marketing Strategist", list(a.strategist_recommendations.map((r) => (r.major ? `${r.text} **(major change: needs your approval)**` : r.text))),
    "## Data limits", list([...a.data_limits, ...f.account.notes]),
    "## How the scores work", `${SCORING.normalized}\n\n${SCORING.absolute}`,
  ].filter(Boolean).join("\n\n");
}

/** A person releases a report to the Strategist. Major changes go only if approved one by one. */
export function feedToStrategist(client: ClientStore, reportId: string, approveMajor: string[]) {
  const report = client.listReports().find((r) => r.id === reportId);
  if (!report) throw new NotFound("Report not found");
  if (!report.data) throw new Conflict("This older report has no structured findings to pass on.");
  const ig = client.instagram();
  for (const r of ig.recommendations(reportId)) {
    if (r.status !== "OPEN") continue;
    if (!r.major || approveMajor.includes(r.id)) ig.decideRecommendation(r.id, "ACCEPTED");
  }
  client.updateReport(reportId, { status: "SAVED", fed_at: new Date().toISOString() });
}

/** What the Marketing Strategist receives when planning: only what a person released. */
export function strategistFindings(client: ClientStore) {
  const report = client.listReports().find((r) => r.fed_at && r.data);
  if (!report) return null;
  const { facts, analysis } = report.data as { facts: Facts; analysis: ReportAnalysis };
  const recs = client.instagram().recommendations(report.id);
  return {
    period: facts.period,
    released_by_person_on: report.fed_at,
    executive_summary: analysis.executive_summary,
    key_metrics: { followers: facts.followers, account: facts.account, formats: facts.formats, topics: facts.topics, hooks: facts.hooks },
    what_worked: analysis.what_worked,
    what_did_not_work: analysis.what_did_not_work,
    recommended_experiments: analysis.experiments,
    recommended_topics: analysis.topics,
    suggested_hooks: analysis.hooks,
    priorities: analysis.priorities,
    accepted_recommendations: recs.filter((r) => r.status === "ACCEPTED" && !r.major).map((r) => r.text),
    approved_strategy_changes: recs.filter((r) => r.status === "ACCEPTED" && r.major).map((r) => r.text),
    not_approved_do_not_apply: recs.filter((r) => r.status !== "ACCEPTED" && r.major).map((r) => r.text),
  };
}

/** A short summary for the Strategist's and the CMO's existing performance data. */
export function instagramSummary(client: ClientStore) {
  const conn = client.instagram().connection();
  if (!conn?.ig_user_id) return null;
  const range = resolveRange({ range: "30" });
  const rows = contentRows(client);
  return {
    account: conn.username,
    followers_now: conn.followers,
    last_30_days: Object.fromEntries(accountKpis(client, range).items.map((i) => [i.key, i.value])),
    formats: formatComparison(rows),
    best_content: rows.filter((r) => r.score.normalized != null).sort((a, b) => b.score.normalized! - a.score.normalized!).slice(0, 5).map((r) => ({ date: r.date, format: r.format, hook: r.hook, topic: r.topic, normalized_score: r.score.normalized, saves: r.metrics.saves, shares: r.metrics.shares, reach: r.metrics.reach })),
  };
}
