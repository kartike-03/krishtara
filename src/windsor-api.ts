import { IgApiError, type CallOptions } from "./instagram-api.ts";

/**
 * Windsor.ai's Connectors API, used read-only for KISHTARA's own Instagram account.
 * windsor.ai/api-documentation (checked December 2026): GET https://connectors.windsor.ai/{connector}
 * with `fields`, a date range and `api_key`. The key can only travel as a query parameter, so request
 * URLs are never logged, stored or put into an error message.
 */
export const WINDSOR_BASE = "https://connectors.windsor.ai";
export const CONNECTOR = "instagram";

export interface WindsorConfig {
  apiKey: string;
  /** Windsor's account id for the Instagram profile. Found by username on the first sync when not set. */
  accountId: string | null;
  expectedUsername: string;
}
export function windsorConfig(env: NodeJS.ProcessEnv = process.env): WindsorConfig | null {
  const apiKey = env.WINDSOR_API_KEY?.trim();
  if (!apiKey) return null;
  return {
    apiKey,
    accountId: env.WINDSOR_INSTAGRAM_ACCOUNT_ID?.trim() || null,
    expectedUsername: env.INSTAGRAM_EXPECTED_USERNAME?.trim().replace(/^@/, "").toLowerCase() || "kishtara_co",
  };
}

/** Windsor's account metric fields, under the names KISHTARA already stores. `impressions` and profile views are retired by Instagram. */
export const ACCOUNT_FIELDS: Record<string, string> = {
  reach: "reach", views: "views", accounts_engaged: "accounts_engaged", total_interactions: "total_interactions",
  likes: "likes", comments: "comments", shares: "shares", saves: "saves", reposts: "reposts", replies: "replies", profile_links_taps: "profile_links_taps",
};
export const UNIQUE_FIELDS = ["reach", "accounts_engaged"] as const;
/** Windsor media field → KISHTARA metric name (the same names as Meta's media insights). */
export const MEDIA_INSIGHT_FIELDS: Record<string, string> = {
  media_reach: "reach", media_views: "views", media_saved: "saved", media_shares: "shares", media_reposts: "reposts",
  media_follows: "follows", media_profile_visits: "profile_visits", media_profile_activity: "profile_activity",
  media_reel_avg_watch_time: "ig_reels_avg_watch_time", media_reel_total_watch_time: "ig_reels_video_view_total_time", media_reel_skip_rate: "reels_skip_rate",
  media_reel_total_interactions: "reel_total_interactions", media_engagement: "engagement",
};
const MEDIA_INFO_FIELDS = ["media_id", "timestamp", "media_type", "media_product_type", "media_caption", "media_permalink", "media_shortcode", "media_thumbnail_url", "media_url", "media_like_count", "media_comments_count"];
const PROFILE_FIELDS = ["account_id", "username", "account_name", "name", "followers_count", "follows_count", "media_count"];

/** A value Windsor left out, sent as null or as an empty string, is missing: never 0. */
export function numberOrNull(v: unknown): number | null {
  if (v == null || v === "") return null;
  const n = typeof v === "number" ? v : Number(v);
  return Number.isFinite(n) ? n : null;
}

/** Hides the API key from any text, whatever the caller passes in. */
export function hideKey(text: string, key?: string) {
  let out = text.replace(/api_key=[^&\s"']+/gi, "api_key=[hidden]");
  if (key && key.length >= 6) out = out.split(key).join("[hidden]");
  return out;
}

function classify(status: number, body: any, key: string): IgApiError {
  const e = body?.error;
  const raw = typeof e === "string" ? e : e?.message ?? body?.message ?? `HTTP ${status}`;
  const message = hideKey(String(raw), key).slice(0, 300);
  const code = typeof e === "object" ? String(e?.code ?? "") : "";
  if (status === 401 || code === "authentication_error" || /not authori[sz]ed|invalid api key/i.test(message)) return new IgApiError("auth", `Windsor.ai did not accept the API key (${message}).`, status);
  if (status === 403 || code === "permission_denied") return new IgApiError("permission", `Windsor.ai refused access (${message}). Check that your plan includes API access.`, status);
  if (status === 429 || code === "rate_limit_exceeded") return new IgApiError("rate_limit", `Windsor.ai's rate limit was reached (${message}).`, status);
  if (status >= 500 || status === 0) return new IgApiError("transient", `Windsor.ai is not responding properly (${message}).`, status);
  return new IgApiError("invalid", `Windsor.ai rejected the request (${message}).`, status);
}

const pause = (ms: number) => new Promise((r) => setTimeout(r, ms));
const RETRY_DELAYS = [2_000, 8_000];

export class WindsorClient {
  private readonly c: WindsorConfig;
  private readonly o: CallOptions;
  constructor(c: WindsorConfig, o: CallOptions = {}) {
    this.c = c;
    this.o = o;
  }

  /** One read. Network errors and 5xx are retried twice; key, permission and rate-limit errors are not. */
  async rows(fields: string[], range: { from: string; to: string } | { preset: string }): Promise<Record<string, unknown>[]> {
    const q = new URLSearchParams({ fields: [...new Set(fields)].join(","), ...("preset" in range ? { date_preset: range.preset } : { date_from: range.from, date_to: range.to }) });
    // Restricts the read to one Windsor.ai account when its id is configured; rows are also filtered by username.
    if (this.c.accountId) q.set("select_accounts", this.c.accountId);
    q.set("api_key", this.c.apiKey);
    const url = `${WINDSOR_BASE}/${CONNECTOR}?${q}`;
    const f = this.o.fetch ?? fetch;
    for (let attempt = 0; ; attempt++) {
      let error: IgApiError;
      try {
        const res = await f(url, { method: "GET", signal: AbortSignal.timeout(120_000) });
        this.o.onCall?.(null);
        const body = await res.json().catch(() => null);
        if (res.ok && body && !body.error && Array.isArray(body.data)) return body.data;
        error = res.ok && body && !body.error ? new IgApiError("invalid", "Windsor.ai sent an answer without data.") : classify(res.status, body, this.c.apiKey);
      } catch (e) {
        error = e instanceof IgApiError ? e : new IgApiError("transient", hideKey(`Could not reach Windsor.ai: ${(e as Error).message}`, this.c.apiKey));
      }
      if (error.kind !== "transient" || attempt >= RETRY_DELAYS.length) throw error;
      await (this.o.sleep ?? pause)(RETRY_DELAYS[attempt]!);
    }
  }

  /** Today's profile counts for the configured account, found by username when no account id is set. */
  async profile() {
    const rows = await this.rows(PROFILE_FIELDS, { preset: "last_1dT" });
    const name = (r: Record<string, unknown>) => String(r.username ?? r.account_name ?? "").replace(/^@/, "").toLowerCase();
    // Rows are matched by username: the id Windsor.ai selects accounts by is not always the one it reports in account_id.
    const mine = rows.filter((r) => name(r) === this.c.expectedUsername);
    if (!mine.length) {
      const seen = [...new Set(rows.map(name).filter(Boolean))];
      throw new IgApiError("permission", seen.length
        ? `Windsor.ai has no Instagram account @${this.c.expectedUsername}; it returned ${seen.map((s) => "@" + s).join(", ")}. Connect the right account in Windsor.ai, or change INSTAGRAM_EXPECTED_USERNAME.`
        : `Windsor.ai returned no Instagram account. Connect @${this.c.expectedUsername} to the Instagram connector in Windsor.ai.`);
    }
    const r = mine[0]!;
    return {
      account_id: String(r.account_id ?? ""), username: name(r), name: r.name == null ? null : String(r.name),
      followers_count: numberOrNull(r.followers_count), follows_count: numberOrNull(r.follows_count), media_count: numberOrNull(r.media_count),
    };
  }

  /** Only rows for the expected account. Rows without a username are kept only when an account id restricts the read. */
  private own(rows: Record<string, unknown>[]) {
    return rows.filter((r) => {
      const n = String(r.username ?? "").replace(/^@/, "").toLowerCase();
      return n ? n === this.c.expectedUsername : !!this.c.accountId;
    });
  }

  /** Account metrics per day. A day Windsor does not return is left out, so it shows as missing. */
  async accountDays(from: string, to: string) {
    const rows = this.own(await this.rows(["date", "username", ...Object.keys(ACCOUNT_FIELDS)], { from, to }));
    const days = new Map<string, Record<string, number | null>>();
    for (const r of rows) {
      const date = String(r.date ?? "").slice(0, 10);
      if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) continue;
      const values: Record<string, number | null> = {};
      for (const [field, metric] of Object.entries(ACCOUNT_FIELDS)) values[metric] = field in r ? numberOrNull(r[field]) : null;
      days.set(date, values);
    }
    return days;
  }

  /** Reach and accounts engaged over a period, asked without a date breakdown so each account counts once. */
  async uniqueTotals(from: string, to: string) {
    const rows = this.own(await this.rows(["username", ...UNIQUE_FIELDS], { from, to }));
    if (rows.length !== 1) return null; // more than one row would mean Windsor split it: not a true total
    return Object.fromEntries(UNIQUE_FIELDS.map((f) => [f, numberOrNull(rows[0]![f])])) as Record<(typeof UNIQUE_FIELDS)[number], number | null>;
  }

  /** Posts published in the range (Windsor selects media by publish date), with their lifetime insights. */
  async media(from: string, to: string) {
    const rows = this.own(await this.rows(["username", ...MEDIA_INFO_FIELDS, ...Object.keys(MEDIA_INSIGHT_FIELDS)], { from, to }));
    const byId = new Map<string, WindsorMedia>();
    for (const r of rows) {
      const m = toMedia(r);
      if (m) byId.set(m.id, m);
    }
    return [...byId.values()];
  }
}

function toMedia(r: Record<string, unknown>) {
  const id = String(r.media_id ?? "").trim();
  const timestamp = String(r.timestamp ?? "");
  if (!id || !timestamp) return null;
  const type = String(r.media_type ?? "IMAGE").toUpperCase();
  const product = r.media_product_type ? String(r.media_product_type).toUpperCase() : type === "REEL" ? "REELS" : null;
  const reel = product === "REELS" || type === "REEL";
  const insights: Record<string, number | null> = {};
  for (const [field, metric] of Object.entries(MEDIA_INSIGHT_FIELDS)) if (field in r) insights[metric] = numberOrNull(r[field]);
  const likes = numberOrNull(r.media_like_count), comments = numberOrNull(r.media_comments_count);
  insights.likes = likes;
  insights.comments = comments;
  // Total interactions: Instagram's own figure for Reels; for posts Windsor's engagement (likes + comments + saves + shares).
  insights.total_interactions = reel ? insights.reel_total_interactions ?? insights.engagement ?? null : insights.engagement ?? null;
  delete insights.reel_total_interactions;
  delete insights.engagement;
  if (!reel) { delete insights.ig_reels_avg_watch_time; delete insights.ig_reels_video_view_total_time; delete insights.reels_skip_rate; }
  else { delete insights.follows; delete insights.profile_visits; delete insights.profile_activity; } // Instagram gives these for posts only
  return {
    id, timestamp: new Date(timestamp).toISOString(), media_type: type === "REEL" ? "VIDEO" : type, media_product_type: reel ? "REELS" : product,
    caption: r.media_caption == null ? null : String(r.media_caption), permalink: r.media_permalink ? String(r.media_permalink) : null,
    shortcode: r.media_shortcode ? String(r.media_shortcode) : null, thumbnail: String(r.media_thumbnail_url || r.media_url || "") || null,
    like_count: likes, comments_count: comments, insights,
  };
}
export type WindsorMedia = NonNullable<ReturnType<typeof toMedia>>;
