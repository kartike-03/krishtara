import { existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { authorizeUrl, downloadImage, exchangeCode, IgApiError, IgClient, longLivedToken, redact, refreshToken, shortcode, ACCOUNT_METRICS, MEDIA_METRICS, SCOPES, UNIQUE_METRICS, type CallOptions, type Fetch, type IgConfig } from "./instagram-api.ts";
import { takeState, type ConnectionRow } from "./ig-store.ts";
import { randomToken, seal, sha256, unseal } from "./secrets.ts";
import { Conflict, type ClientStore, type Store } from "./store.ts";

/**
 * Connecting, syncing and disconnecting the Instagram account. Read-only: nothing here can post,
 * comment or message. The token is decrypted only inside this module, for the request that needs it.
 */
export interface IgDeps {
  config: IgConfig | null;
  /** Why config is null: the missing environment variables. */
  missing?: string[];
  key: Buffer | null;
  /** Where profile pictures and thumbnails are kept (data/instagram). */
  dir: string;
  fetch?: Fetch;
  sleep?: (ms: number) => Promise<void>;
  now?: () => Date;
}

const STATE_TTL_MS = 10 * 60_000;
const DAY_MS = 86_400_000;
const BACKFILL_DAYS = 30;
/** Data can be up to 48 hours late, so recent days are fetched again. */
const REFETCH_DAYS = 3;
const MEDIA_FRESH_DAYS = 60;
const REFRESH_EVERY_MS = 7 * DAY_MS;
export const COOKIE = "kishtara_ig_oauth";
const day = (d: Date) => d.toISOString().slice(0, 10);

export function readiness(deps: IgDeps) {
  const problems: string[] = [];
  if (!deps.config) problems.push(`Add ${(deps.missing ?? ["INSTAGRAM_APP_ID", "INSTAGRAM_APP_SECRET"]).join(" and ")} to .env.`);
  if (!deps.key) problems.push("Add KISHTARA_TOKEN_KEY to .env (run npm run instagram:key).");
  return { ready: !problems.length, problems };
}

/** What the dashboard may see. Never the token. */
export function connectionView(deps: IgDeps, client: ClientStore) {
  const ig = client.instagram();
  const c = ig.connection();
  const nowMs = (deps.now?.() ?? new Date()).getTime();
  const expires = c?.token_expires_at ? Date.parse(c.token_expires_at) : null;
  const last = ig.lastSuccess();
  return {
    setup: readiness(deps),
    redirect_uri: deps.config?.redirectUri ?? null,
    expected_username: deps.config?.expectedUsername ?? null,
    status: c?.status ?? "DISCONNECTED",
    username: c?.username ?? null,
    name: c?.name ?? null,
    account_type: c?.account_type ?? null,
    has_picture: !!c?.profile_picture,
    followers: c?.followers ?? null,
    media_count: c?.media_count ?? null,
    scopes: c?.scopes ?? [],
    missing_scopes: c?.status === "CONNECTED" ? SCOPES.filter((s) => !c.scopes.includes(s)) : [],
    connected_at: c?.connected_at ?? null,
    baseline_date: c?.baseline_date ?? null,
    last_error: c?.last_error ?? null,
    unsupported: c?.unsupported ?? [],
    rate_limited_until: c?.rate_limited_until ?? null,
    token: c?.token && expires ? { expires_at: c.token_expires_at, days_left: Math.max(0, Math.floor((expires - nowMs) / DAY_MS)), refreshed_at: c.token_refreshed_at } : null,
    last_sync: last?.finished_at ?? null,
    syncing: running.has(client.id),
    runs: ig.runs(10),
  };
}

/** Step 1: a one-time state, stored hashed, and a browser nonce that must come back with it. */
export function startConnect(deps: IgDeps, client: ClientStore) {
  const ready = readiness(deps);
  if (!ready.ready) throw new Conflict(ready.problems.join(" "));
  const state = randomToken(), nonce = randomToken();
  client.instagram().createState(sha256(state), sha256(nonce));
  client.audit("user", "instagram.connect_started", {});
  return { url: authorizeUrl(deps.config!, state), nonce };
}

export type CallbackResult = { clientId: string | null; ok: boolean; message: string };

/** Step 2: Instagram redirects back here. Every failure is saved on the connection for the dashboard. */
export async function completeConnect(deps: IgDeps, store: Store, query: URLSearchParams, nonce: string | undefined): Promise<CallbackResult> {
  const state = query.get("state") ?? "";
  const row = state ? takeState(store.db, sha256(state)) : null;
  if (!row || row.used_at || Date.now() - Date.parse(row.created_at) > STATE_TTL_MS || !nonce || sha256(nonce) !== row.nonce_hash) {
    // Not tied to a client we can trust, so nothing is written.
    return { clientId: row?.client_id ?? null, ok: false, message: "The sign-in link was invalid or expired. Press Connect Instagram again." };
  }
  const client = store.client(row.client_id);
  const ig = client.instagram();
  const fail = (message: string): CallbackResult => {
    const existing = ig.connection();
    ig.saveConnection({ last_error: message, ...(existing?.status === "CONNECTED" ? {} : { status: "ERROR" }) });
    client.audit("system", "instagram.connect_failed", { error: message });
    return { clientId: client.id, ok: false, message };
  };
  if (query.get("error")) return fail(query.get("error_reason") === "user_denied" ? "You cancelled the Instagram sign-in." : `Instagram refused the sign-in: ${redact(query.get("error_description") ?? query.get("error") ?? "")}`.slice(0, 300));
  const code = (query.get("code") ?? "").replace(/#_$/, "");
  if (!code) return fail("Instagram sent no authorization code.");
  if (!deps.config || !deps.key) return fail(readiness(deps).problems.join(" "));
  try {
    const o = options(deps);
    const short = await exchangeCode(deps.config, code, o);
    const long = await longLivedToken(deps.config, short.token, o);
    const profile = await new IgClient(deps.config, long.token, o).profile();
    const expected = deps.config.expectedUsername;
    if (expected && profile.username.toLowerCase() !== expected) return fail(`You signed in as @${profile.username}, but KISHTARA is set up for @${expected}. Sign in with that account, or change INSTAGRAM_EXPECTED_USERNAME.`);
    if (profile.account_type && !/business|creator/i.test(profile.account_type)) return fail(`@${profile.username} is a ${profile.account_type} account. The Instagram API needs a professional (Business or Creator) account.`);
    const now = deps.now?.() ?? new Date();
    const previous = ig.connection();
    const sameAccount = previous?.ig_user_id === profile.user_id;
    ig.saveConnection({
      ig_user_id: profile.user_id, username: profile.username, name: profile.name, account_type: profile.account_type,
      token: seal(deps.key, long.token, `${client.id}:${profile.user_id}`),
      token_expires_at: new Date(now.getTime() + (long.expiresIn || 60 * 86_400) * 1000).toISOString(),
      token_refreshed_at: now.toISOString(), scopes: short.permissions.length ? short.permissions : [...SCOPES],
      status: "CONNECTED", last_error: null, connected_at: now.toISOString(),
      // The baseline is the first successful connection: no history is claimed before it.
      baseline_date: sameAccount && previous?.baseline_date ? previous.baseline_date : day(now),
      followers: profile.followers_count, follows: profile.follows_count, media_count: profile.media_count,
      unsupported: sameAccount ? previous!.unsupported : [], rate_limited_until: null,
    });
    client.audit("user", "instagram.connected", { username: profile.username, account_type: profile.account_type, permissions: short.permissions });
    void syncInstagram(deps, client, "first connection"); // the baseline snapshot and first data
    return { clientId: client.id, ok: true, message: `Connected @${profile.username}.` };
  } catch (error) {
    return fail(error instanceof IgApiError ? `Instagram: ${error.message}` : redact(`Connecting failed: ${(error as Error).message}`));
  }
}

/** Removes the token. Synced numbers stay, because they are KISHTARA's own history. */
export function disconnect(client: ClientStore) {
  const ig = client.instagram();
  if (!ig.connection()) throw new Conflict("Instagram is not connected.");
  ig.saveConnection({ token: null, token_expires_at: null, token_refreshed_at: null, status: "DISCONNECTED", last_error: null, rate_limited_until: null });
  client.audit("user", "instagram.disconnected", {});
}

const running = new Set<string>();
const options = (deps: IgDeps, onCall?: CallOptions["onCall"]): CallOptions => ({ ...(deps.fetch ? { fetch: deps.fetch } : {}), ...(deps.sleep ? { sleep: deps.sleep } : {}), ...(onCall ? { onCall } : {}) });

export type SyncResult = { status: "SUCCESS" | "PARTIAL" | "FAILED" | "RATE_LIMITED" | "SKIPPED"; message: string };

/**
 * One sync. Never throws, and never runs twice at once for a client. Partial data is kept when a
 * later step fails; repeated syncs overwrite the same rows, so nothing is counted twice.
 */
export async function syncInstagram(deps: IgDeps, client: ClientStore, trigger: string): Promise<SyncResult> {
  const ig = client.instagram();
  const c = ig.connection();
  if (!c || c.status !== "CONNECTED" || !c.token || !c.ig_user_id) return { status: "SKIPPED", message: "Instagram is not connected." };
  if (!deps.config || !deps.key) return { status: "SKIPPED", message: readiness(deps).problems.join(" ") };
  if (running.has(client.id)) return { status: "SKIPPED", message: "A sync is already running." };
  running.add(client.id);
  const now = deps.now?.() ?? new Date();
  const runId = ig.startRun(trigger);
  let calls = 0, peakUsage = 0;
  const details: Record<string, unknown> = {};
  const notes: string[] = [];
  const unsupported = new Set(c.unsupported);
  const o = options(deps, (u) => { calls++; if (u != null) peakUsage = Math.max(peakUsage, u); });
  const finish = (status: SyncResult["status"], error: string | null): SyncResult => {
    ig.saveConnection({ unsupported: [...unsupported] });
    ig.finishRun(runId, status, calls, error, { ...details, notes, peak_usage_percent: peakUsage || null });
    running.delete(client.id);
    return { status, message: error ?? notes.join(" ") };
  };
  try {
    // Missed days are said out loud, never filled in.
    const last = ig.lastSuccess();
    if (last?.finished_at) {
      const gap = Math.floor((Date.parse(day(now)) - Date.parse(last.finished_at.slice(0, 10))) / DAY_MS);
      if (gap > 1) notes.push(`No sync ran for ${gap - 1} day(s) while KISHTARA was not running. Follower counts for those days are unknown and are not estimated. Daily account insights for them are fetched now, up to ${BACKFILL_DAYS} days back.`);
    }
    if (c.token_expires_at && Date.parse(c.token_expires_at) <= now.getTime()) {
      ig.saveConnection({ status: "EXPIRED", last_error: "The Instagram access expired. Connect Instagram again." });
      return finish("FAILED", "The access token expired.");
    }
    const owner = `${client.id}:${c.ig_user_id}`;
    let token = unseal(deps.key, c.token, owner);

    // A long-lived token lasts 60 days; refreshing weekly keeps it alive while KISHTARA is used.
    const refreshedAt = Date.parse(c.token_refreshed_at ?? c.connected_at ?? "");
    if (now.getTime() - refreshedAt >= REFRESH_EVERY_MS) {
      const fresh = await refreshToken(token, o);
      token = fresh.token;
      ig.saveConnection({ token: seal(deps.key, token, owner), token_expires_at: new Date(now.getTime() + (fresh.expiresIn || 60 * 86_400) * 1000).toISOString(), token_refreshed_at: now.toISOString() });
      notes.push("The access token was renewed for another 60 days.");
    }
    const api = new IgClient(deps.config, token, o);

    const profile = await api.profile();
    if (profile.user_id !== c.ig_user_id) throw new IgApiError("auth", "The token now belongs to a different Instagram account.");
    ig.saveConnection({ username: profile.username, name: profile.name, account_type: profile.account_type, followers: profile.followers_count, follows: profile.follows_count, media_count: profile.media_count });
    if (profile.followers_count != null) ig.snapshot(day(now), profile.followers_count, profile.follows_count, profile.media_count);
    details.followers = profile.followers_count;
    if (profile.profile_picture_url) {
      const picture = await downloadImage(profile.profile_picture_url, o);
      if (picture) { save(deps, client.id, "profile.jpg", picture); ig.saveConnection({ profile_picture: "profile.jpg" }); }
    }

    let partial = false;
    // Account insights, one call per UTC day, for days not stored yet plus the last few.
    const stored = new Set(ig.accountDays());
    const metrics = ACCOUNT_METRICS.filter((m) => !unsupported.has(m));
    let days = 0;
    for (let back = BACKFILL_DAYS; back >= 1; back--) {
      const start = Date.parse(day(now)) - back * DAY_MS;
      const date = day(new Date(start));
      if (stored.has(date) && back > REFETCH_DAYS) continue;
      const r = await api.accountDay(c.ig_user_id, metrics, start / 1000, (start + DAY_MS) / 1000);
      r.unsupported.forEach((m) => unsupported.add(m));
      ig.putAccountInsights(date, "day", r.values);
      days++;
    }
    // Reach and accounts engaged count each account once, so 7- and 30-day totals come from Meta, not from adding days.
    for (const [span, n] of [["7d", 7], ["30d", 30]] as const) {
      const end = Date.parse(day(now));
      const r = await api.accountDay(c.ig_user_id, UNIQUE_METRICS.filter((m) => !unsupported.has(m)), (end - n * DAY_MS) / 1000, end / 1000);
      ig.putAccountInsights(day(new Date(end - DAY_MS)), span, r.values);
    }
    details.account_days = days;

    // Media, then insights for recent media and anything not checked for a week.
    const media = await api.media(c.ig_user_id);
    const known = new Map(ig.media().map((m) => [m.id, m]));
    const items = client.listContent();
    for (const m of media) {
      ig.upsertMedia({ id: m.id, caption: m.caption ?? null, media_type: m.media_type, media_product_type: m.media_product_type ?? null, permalink: m.permalink ?? null, shortcode: shortcode(m.permalink), timestamp: m.timestamp, like_count: m.like_count ?? null, comments_count: m.comments_count ?? null });
      const code = shortcode(m.permalink);
      const linked = code ? items.find((i) => shortcode(i.permalink) === code) : undefined;
      if (linked && known.get(m.id)?.content_item_id !== linked.id) ig.updateMedia(m.id, { content_item_id: linked.id });
      if (!known.get(m.id)?.thumb) {
        const image = await downloadImage(m.thumbnail_url ?? m.media_url ?? "", o);
        if (image) { save(deps, client.id, `${m.id.replace(/\D/g, "")}.jpg`, image); ig.updateMedia(m.id, { thumb: 1 }); }
      }
    }
    let insightCalls = 0;
    for (const m of ig.media()) {
      const age = now.getTime() - Date.parse(m.timestamp);
      const checked = m.insights_synced_at ? now.getTime() - Date.parse(m.insights_synced_at) : Infinity;
      if (age > MEDIA_FRESH_DAYS * DAY_MS && checked < 7 * DAY_MS) continue;
      if (m.media_product_type === "STORY" || m.media_product_type === "AD") continue;
      const kind = m.media_product_type === "REELS" ? "REELS" : "FEED";
      const wanted = MEDIA_METRICS[kind].filter((x) => !unsupported.has(`${kind}:${x}`));
      try {
        const r = await api.mediaInsights(m.id, wanted);
        r.unsupported.forEach((x) => unsupported.add(`${kind}:${x}`));
        ig.putMediaInsights(m.id, day(now), r.values);
        ig.updateMedia(m.id, { insights_synced_at: now.toISOString() });
        insightCalls++;
      } catch (error) {
        if (error instanceof IgApiError && error.kind === "permission") { partial = true; notes.push(`No insights for one ${kind === "REELS" ? "Reel" : "post"}: ${error.message}`); continue; }
        throw error;
      }
      if (peakUsage >= 90) { partial = true; notes.push("Meta's usage limit is nearly reached, so the remaining media are left for the next sync."); break; }
    }
    details.media = media.length;
    details.media_insights = insightCalls;
    if (unsupported.size) details.unsupported = [...unsupported];
    ig.saveConnection({ last_error: null, rate_limited_until: null });
    return finish(partial ? "PARTIAL" : "SUCCESS", null);
  } catch (error) {
    const e = error instanceof IgApiError ? error : null;
    const message = e ? e.message : redact((error as Error).message);
    if (e?.kind === "auth") {
      ig.saveConnection({ status: "EXPIRED", last_error: `Instagram no longer accepts KISHTARA's access (${message}). Connect Instagram again.` });
      return finish("FAILED", message);
    }
    if (e?.kind === "rate_limit") {
      const until = new Date(now.getTime() + 60 * 60_000).toISOString();
      ig.saveConnection({ rate_limited_until: until, last_error: "Meta's rate limit was reached. KISHTARA waits an hour and tries again; what was synced is kept." });
      return finish("RATE_LIMITED", message);
    }
    ig.saveConnection({ last_error: `The last sync failed: ${message}` });
    return finish("FAILED", message);
  }
}

function save(deps: IgDeps, clientId: string, name: string, data: Buffer) {
  const dir = join(deps.dir, clientId.replace(/[^\w-]/g, ""));
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, name), data);
}
export function imagePath(deps: IgDeps, clientId: string, name: string) {
  if (!/^(profile|\d+)\.jpg$/.test(name)) return null;
  const path = join(deps.dir, clientId.replace(/[^\w-]/g, ""), name);
  return existsSync(path) ? path : null;
}
export function deleteImages(deps: IgDeps, clientId: string) {
  rmSync(join(deps.dir, clientId.replace(/[^\w-]/g, "")), { recursive: true, force: true });
}

/** Should the daily sync run now? Failed runs are retried after an hour, at most three times a day. */
export function dueForSync(conn: ConnectionRow | null, runs: { started_at: string; status: string }[], now: Date): boolean {
  if (!conn || conn.status !== "CONNECTED" || !conn.token) return false;
  if (conn.rate_limited_until && Date.parse(conn.rate_limited_until) > now.getTime()) return false;
  const today = runs.filter((r) => r.started_at.slice(0, 10) === day(now));
  if (today.some((r) => r.status === "SUCCESS" || r.status === "PARTIAL" || r.status === "RUNNING")) return false;
  const failures = today.filter((r) => r.status === "FAILED" || r.status === "RATE_LIMITED");
  if (failures.length >= 3) return false;
  const lastTry = failures[0] ? Date.parse(failures[0].started_at) : 0;
  return now.getTime() - lastTry >= 60 * 60_000;
}

/**
 * The daily sync: checked every 15 minutes while KISHTARA runs, and soon after it starts, so a day
 * missed while the computer was off is caught up on the next start. It runs in the background and
 * never blocks the dashboard.
 */
export function startScheduler(deps: IgDeps, store: Store, everyMs = 15 * 60_000) {
  const tick = () => {
    for (const { id } of store.listClients()) {
      const client = store.client(id);
      const ig = client.instagram();
      if (dueForSync(ig.connection(), ig.runs(10), deps.now?.() ?? new Date())) void syncInstagram(deps, client, "daily");
    }
  };
  const first = setTimeout(tick, 10_000);
  const timer = setInterval(tick, everyMs);
  first.unref();
  timer.unref();
  return () => { clearTimeout(first); clearInterval(timer); };
}
