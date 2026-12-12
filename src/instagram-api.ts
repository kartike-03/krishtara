/**
 * The official Instagram API with Instagram Login (Meta). Server-side only: the token never
 * reaches the browser, the logs or a model prompt. Endpoints, permissions and metrics follow
 * developers.facebook.com/docs/instagram-platform (checked December 2026).
 */
export const SCOPES = ["instagram_business_basic", "instagram_business_manage_insights"] as const;
export const AUTHORIZE_URL = "https://www.instagram.com/oauth/authorize";
export const TOKEN_URL = "https://api.instagram.com/oauth/access_token";
const GRAPH = "https://graph.instagram.com";

/** Account metrics requested per day. `impressions` is deprecated and replaced by `views`. */
export const ACCOUNT_METRICS = ["reach", "views", "accounts_engaged", "total_interactions", "likes", "comments", "shares", "saves", "replies", "profile_links_taps"] as const;
/** Counted per account reached, so they cannot be added up across days. */
export const UNIQUE_METRICS = ["reach", "accounts_engaged"] as const;
/** Media metrics per type. `impressions`, `plays` and `video_views` are deprecated. */
export const MEDIA_METRICS = {
  FEED: ["reach", "views", "likes", "comments", "shares", "saved", "total_interactions", "follows", "profile_visits"],
  REELS: ["reach", "views", "likes", "comments", "shares", "saved", "total_interactions", "ig_reels_avg_watch_time", "ig_reels_video_view_total_time"],
} as const;
const MEDIA_FIELDS = "id,caption,media_type,media_product_type,media_url,thumbnail_url,permalink,timestamp,like_count,comments_count";
export const PROFILE_FIELDS = "user_id,username,name,account_type,profile_picture_url,followers_count,follows_count,media_count";

export interface IgConfig {
  appId: string;
  appSecret: string;
  redirectUri: string;
  version: string;
  /** The only account that may be connected, such as kishtara_co. */
  expectedUsername: string | null;
}

export function igConfig(env: NodeJS.ProcessEnv = process.env): { config: IgConfig | null; missing: string[] } {
  const missing = ["INSTAGRAM_APP_ID", "INSTAGRAM_APP_SECRET"].filter((k) => !env[k]?.trim());
  if (missing.length) return { config: null, missing };
  return {
    config: {
      appId: env.INSTAGRAM_APP_ID!.trim(),
      appSecret: env.INSTAGRAM_APP_SECRET!.trim(),
      redirectUri: env.INSTAGRAM_REDIRECT_URI?.trim() || "https://localhost:4443/auth/instagram/callback",
      version: env.INSTAGRAM_GRAPH_VERSION?.trim() || "v27.0",
      expectedUsername: env.INSTAGRAM_EXPECTED_USERNAME?.trim().replace(/^@/, "").toLowerCase() || null,
    },
    missing: [],
  };
}

export function authorizeUrl(c: IgConfig, state: string) {
  const q = new URLSearchParams({ client_id: c.appId, redirect_uri: c.redirectUri, response_type: "code", scope: SCOPES.join(","), state, enable_fb_login: "false", force_reauth: "true" });
  return `${AUTHORIZE_URL}?${q}`;
}

export type ErrorKind = "auth" | "rate_limit" | "permission" | "unsupported" | "transient" | "invalid";
export class IgApiError extends Error {
  readonly kind: ErrorKind;
  readonly code: number | null;
  constructor(kind: ErrorKind, message: string, code: number | null = null) {
    super(message);
    this.kind = kind;
    this.code = code;
  }
}
/** Never let a token or secret into a message that may be shown or logged. */
export const redact = (text: string) => text.replace(/(access_token|client_secret|code)=[^&\s"]+/gi, "$1=[hidden]").replace(/\bIG[A-Za-z0-9_-]{20,}/g, "[hidden]");

const RATE_CODES = new Set([4, 17, 32, 613]);
export function classify(status: number, body: any): IgApiError {
  const e = body?.error ?? body ?? {};
  const code = Number(e.code ?? body?.code ?? status) || null;
  const message = redact(String(e.message ?? body?.error_message ?? `HTTP ${status}`)).slice(0, 300);
  if (code === 190 || code === 102 || (e.type === "OAuthException" && /expired|session|invalid.*token|validating access token/i.test(message))) return new IgApiError("auth", message, code);
  if (status === 429 || (code && (RATE_CODES.has(code) || (code >= 80001 && code <= 80014)))) return new IgApiError("rate_limit", message, code);
  if (code === 10 || (code && code >= 200 && code < 300)) return new IgApiError("permission", message, code);
  if (code === 100 && /metric|unsupported|not support|incompatible|nonexisting field/i.test(message)) return new IgApiError("unsupported", message, code);
  if (status >= 500 || code === 1 || code === 2) return new IgApiError("transient", message, code);
  return new IgApiError("invalid", message, code);
}

export type Fetch = (url: string, init?: RequestInit) => Promise<Response>;
export interface CallOptions {
  fetch?: Fetch;
  sleep?: (ms: number) => Promise<void>;
  /** Counts every request made, for the sync history. */
  onCall?: (usagePercent: number | null) => void;
}
const pause = (ms: number) => new Promise((r) => setTimeout(r, ms));
const RETRY_DELAYS = [1_000, 4_000];

/** One request, retried twice on network errors and 5xx. Rate limits and auth errors are not retried. */
async function request(url: string, init: RequestInit, o: CallOptions): Promise<any> {
  const f = o.fetch ?? fetch;
  for (let attempt = 0; ; attempt++) {
    let error: IgApiError;
    try {
      const res = await f(url, { ...init, signal: AbortSignal.timeout(30_000) });
      o.onCall?.(usage(res.headers));
      const body = await res.json().catch(() => null);
      if (res.ok && body && !body.error) return body;
      error = classify(res.status, body);
    } catch (e) {
      error = e instanceof IgApiError ? e : new IgApiError("transient", redact(`Could not reach Instagram: ${(e as Error).message}`));
    }
    if (error.kind !== "transient" || attempt >= RETRY_DELAYS.length) throw error;
    await (o.sleep ?? pause)(RETRY_DELAYS[attempt]!);
  }
}

/** The highest percentage in Meta's usage headers (call count, CPU time, total time), when sent. */
function usage(headers: Headers): number | null {
  const values: number[] = [];
  const walk = (v: unknown): void => {
    if (Array.isArray(v)) v.forEach(walk);
    else if (v && typeof v === "object") for (const [k, x] of Object.entries(v)) (["call_count", "total_cputime", "total_time"].includes(k) && typeof x === "number" ? values.push(x) : walk(x));
  };
  for (const name of ["x-app-usage", "x-business-use-case-usage"]) {
    try { walk(JSON.parse(headers.get(name) ?? "null")); } catch {}
  }
  return values.length ? Math.max(...values) : null;
}

/** The token response is wrapped in a `data` array in Meta's documentation; both shapes are accepted. */
export async function exchangeCode(c: IgConfig, code: string, o: CallOptions = {}) {
  const body = new URLSearchParams({ client_id: c.appId, client_secret: c.appSecret, grant_type: "authorization_code", redirect_uri: c.redirectUri, code });
  const res = await request(TOKEN_URL, { method: "POST", body }, o);
  const t = Array.isArray(res.data) ? res.data[0] : res;
  if (!t?.access_token) throw new IgApiError("invalid", "Instagram returned no access token.");
  const permissions = Array.isArray(t.permissions) ? t.permissions : String(t.permissions ?? "").split(",").filter(Boolean);
  return { token: String(t.access_token), userId: String(t.user_id ?? ""), permissions: permissions.map((p: string) => p.trim()) as string[] };
}

export async function longLivedToken(c: IgConfig, shortToken: string, o: CallOptions = {}) {
  const q = new URLSearchParams({ grant_type: "ig_exchange_token", client_secret: c.appSecret, access_token: shortToken });
  const res = await request(`${GRAPH}/access_token?${q}`, { method: "GET" }, o);
  if (!res.access_token) throw new IgApiError("invalid", "Instagram returned no long-lived token.");
  return { token: String(res.access_token), expiresIn: Number(res.expires_in) || 0 };
}

/** Needs a long-lived token that is at least 24 hours old and not expired. */
export async function refreshToken(token: string, o: CallOptions = {}) {
  const q = new URLSearchParams({ grant_type: "ig_refresh_token", access_token: token });
  const res = await request(`${GRAPH}/refresh_access_token?${q}`, { method: "GET" }, o);
  if (!res.access_token) throw new IgApiError("invalid", "Instagram returned no refreshed token.");
  return { token: String(res.access_token), expiresIn: Number(res.expires_in) || 0 };
}

export interface Profile { user_id: string; username: string; name: string | null; account_type: string | null; profile_picture_url: string | null; followers_count: number | null; follows_count: number | null; media_count: number | null }
export interface IgMedia { id: string; caption?: string; media_type: string; media_product_type?: string; media_url?: string; thumbnail_url?: string; permalink?: string; timestamp: string; like_count?: number; comments_count?: number }

export class IgClient {
  private readonly c: IgConfig;
  private readonly token: string;
  private readonly o: CallOptions;
  constructor(c: IgConfig, token: string, o: CallOptions = {}) {
    this.c = c;
    this.token = token;
    this.o = o;
  }
  private get(path: string, params: Record<string, string> = {}) {
    const q = new URLSearchParams({ ...params, access_token: this.token });
    return request(`${GRAPH}/${this.c.version}/${path}?${q}`, { method: "GET" }, this.o);
  }

  async profile(): Promise<Profile> {
    const res = await this.get("me", { fields: PROFILE_FIELDS });
    const p = Array.isArray(res.data) ? res.data[0] : res;
    if (!p?.username) throw new IgApiError("invalid", "Instagram returned no profile.");
    const num = (v: unknown) => (typeof v === "number" ? v : v == null ? null : Number(v));
    return { user_id: String(p.user_id ?? p.id), username: String(p.username), name: p.name ?? null, account_type: p.account_type ?? null, profile_picture_url: p.profile_picture_url ?? null, followers_count: num(p.followers_count), follows_count: num(p.follows_count), media_count: num(p.media_count) };
  }

  /** The most recent media, newest first, following cursors up to `maxPages`. */
  async media(igUserId: string, maxPages = 10): Promise<IgMedia[]> {
    const out: IgMedia[] = [];
    let after: string | undefined;
    for (let page = 0; page < maxPages; page++) {
      const res = await this.get(`${igUserId}/media`, { fields: MEDIA_FIELDS, limit: "50", ...(after ? { after } : {}) });
      out.push(...((res.data ?? []) as IgMedia[]));
      after = res.paging?.cursors?.after;
      if (!res.paging?.next || !after) break;
    }
    return out;
  }

  /**
   * Insights for the given metrics. When Meta rejects the set because one metric is not supported
   * for this media or account, each metric is asked for alone, and the unsupported ones are reported.
   */
  async insights(path: string, metrics: readonly string[], params: Record<string, string>): Promise<{ values: Record<string, number | null>; unsupported: string[] }> {
    const read = (res: any) => Object.fromEntries((res.data ?? []).map((m: any) => [m.name, numberOf(m)]));
    try {
      const values = read(await this.get(path, { metric: metrics.join(","), ...params }));
      return { values: Object.fromEntries(metrics.map((m) => [m, values[m] ?? null])), unsupported: [] };
    } catch (error) {
      if (!(error instanceof IgApiError) || !["unsupported", "invalid", "permission"].includes(error.kind) || metrics.length === 1) throw error;
    }
    const values: Record<string, number | null> = {};
    const unsupported: string[] = [];
    for (const metric of metrics) {
      try {
        values[metric] = read(await this.get(path, { metric, ...params }))[metric] ?? null;
      } catch (error) {
        if (!(error instanceof IgApiError) || !["unsupported", "invalid", "permission"].includes(error.kind)) throw error;
        values[metric] = null;
        unsupported.push(metric);
      }
    }
    return { values, unsupported };
  }

  accountDay(igUserId: string, metrics: readonly string[], since: number, until: number) {
    return this.insights(`${igUserId}/insights`, metrics, { period: "day", metric_type: "total_value", since: String(since), until: String(until) });
  }
  mediaInsights(mediaId: string, metrics: readonly string[]) {
    return this.insights(`${mediaId}/insights`, metrics, {});
  }
}

/** Meta returns either total_value.value or a values array. Empty data means "not available", not 0. */
function numberOf(m: any): number | null {
  if (typeof m?.total_value?.value === "number") return m.total_value.value;
  const values = m?.values;
  if (Array.isArray(values) && values.length) {
    const nums = values.map((v: any) => v?.value).filter((v: unknown) => typeof v === "number");
    return nums.length ? nums.reduce((a: number, b: number) => a + b, 0) : null;
  }
  return null;
}

/** Thumbnails come only from Instagram's own image hosts. */
export const SAFE_IMAGE_HOST = /(^|\.)(cdninstagram\.com|fbcdn\.net)$/i;
export async function downloadImage(url: string, o: CallOptions = {}): Promise<Buffer | null> {
  try {
    const u = new URL(url);
    if (u.protocol !== "https:" || !SAFE_IMAGE_HOST.test(u.hostname)) return null;
    const res = await (o.fetch ?? fetch)(url, { signal: AbortSignal.timeout(20_000) });
    const type = res.headers.get("content-type") ?? "";
    if (!res.ok || !/^image\/(jpeg|png|webp)/.test(type)) return null;
    const data = Buffer.from(await res.arrayBuffer());
    return data.length <= 5_000_000 ? data : null;
  } catch {
    return null;
  }
}

/** The short code in an Instagram link, used to match synced media to KISHTARA's own content. */
export const shortcode = (permalink: string | null | undefined) => permalink?.match(/instagram\.com\/(?:[^/]+\/)?(?:p|reel|reels|tv)\/([A-Za-z0-9_-]+)/)?.[1] ?? null;
