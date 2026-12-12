import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { AGENT_IDS, AGENTS } from "../src/agents.ts";
import { accountKpis, experimentResults, feedToStrategist, followerTracker, contentRows, projection, reportFacts, resolveRange, runReport, score, startReport, strategistFindings, unverifiedNumbers, welchP, type ContentRow, type ReportAnalysis } from "../src/growth.ts";
import { authorizeUrl, classify, IgClient, SCOPES, type IgConfig } from "../src/instagram-api.ts";
import { completeConnect, connectionView, disconnect, dueForSync, startConnect, syncInstagram, type IgDeps } from "../src/ig-sync.ts";
import type { Llm } from "../src/llm.ts";
import { newKey, seal, tokenKey, unseal } from "../src/secrets.ts";
import { createApp } from "../src/server.ts";
import { Store } from "../src/store.ts";

// Everything here talks to a fake Instagram. No real account, token or network is used.
const CONFIG: IgConfig = { appId: "app-1", appSecret: "app-secret-xyz", redirectUri: "https://localhost:4443/auth/instagram/callback", version: "v27.0", expectedUsername: "kishtara_co" };
const IG_ID = "17841400000000001";
const LONG = "IGAAlongLivedSecretToken123";
const day = (offset = 0) => new Date(Date.now() + offset * 86_400_000).toISOString().slice(0, 10);
const json = (body: unknown, status = 200, headers: Record<string, string> = {}) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", ...headers } });

type Over = Partial<Record<"token" | "long" | "refresh" | "me" | "accountInsights" | "media" | "mediaInsights" | "image", (url: URL, n: number) => Response | undefined>>;
/** A fake graph.instagram.com. Each handler can be replaced to simulate an error. */
function fakeInstagram(over: Over = {}, profile: Record<string, unknown> = {}) {
  const calls: string[] = [];
  const counts: Record<string, number> = {};
  const media = [
    { id: "9001", caption: "Your AI marketing needs an org chart", media_type: "CAROUSEL_ALBUM", media_product_type: "FEED", permalink: "https://www.instagram.com/p/AAA111/", timestamp: `${day(-3)}T10:00:00+0000`, thumbnail_url: "https://scontent.cdninstagram.com/a.jpg", like_count: 20, comments_count: 3 },
    { id: "9002", caption: "Stop giving one AI chat every job", media_type: "VIDEO", media_product_type: "REELS", permalink: "https://www.instagram.com/reel/BBB222/", timestamp: `${day(-2)}T10:00:00+0000`, thumbnail_url: "https://evil.example.com/x.jpg", like_count: 50, comments_count: 4 },
    { id: "9003", caption: "Three prompts", media_type: "IMAGE", media_product_type: "FEED", permalink: "https://www.instagram.com/p/CCC333/", timestamp: `${day(-1)}T10:00:00+0000`, media_url: "https://scontent.cdninstagram.com/c.jpg" },
  ];
  const mediaValues: Record<string, Record<string, number>> = {
    "9001": { reach: 400, views: 900, likes: 20, comments: 3, shares: 12, saved: 40, total_interactions: 75, follows: 6, profile_visits: 30 },
    "9002": { reach: 2000, views: 5000, likes: 50, comments: 4, shares: 5, saved: 6, total_interactions: 65, ig_reels_avg_watch_time: 4200 },
    "9003": { reach: 300, views: 600, likes: 10, comments: 1, shares: 2, saved: 3, total_interactions: 16, follows: 1 },
  };
  const defaults: Required<Over> = {
    token: () => json({ data: [{ access_token: "IGAAshort", user_id: IG_ID, permissions: SCOPES.join(",") }] }),
    long: () => json({ access_token: LONG, token_type: "bearer", expires_in: 5_184_000 }),
    refresh: () => json({ access_token: "IGAArefreshedToken456", token_type: "bearer", expires_in: 5_184_000 }),
    me: () => json({ user_id: IG_ID, username: "kishtara_co", name: "KISHTARA", account_type: "Business", profile_picture_url: "https://scontent.cdninstagram.com/p.jpg", followers_count: 120, follows_count: 10, media_count: 3, ...profile }),
    accountInsights: (u) => {
      const metrics = u.searchParams.get("metric")!.split(",");
      if (metrics.includes("profile_links_taps") && metrics.length > 1) return json({ error: { message: "(#100) metric[9] must be one of the following values: reach, views", type: "OAuthException", code: 100 } }, 400);
      if (metrics[0] === "profile_links_taps") return json({ error: { message: "(#100) metric[0] must be one of the following values: reach", type: "OAuthException", code: 100 } }, 400);
      return json({ data: metrics.map((name) => ({ name, period: "day", total_value: { value: name === "reach" ? 100 : name === "total_interactions" ? 8 : 5 } })) });
    },
    media: () => json({ data: media, paging: { cursors: { after: "x" } } }),
    mediaInsights: (u) => {
      const id = u.pathname.split("/")[2]!;
      return json({ data: u.searchParams.get("metric")!.split(",").filter((m) => m in mediaValues[id]!).map((name) => ({ name, values: [{ value: mediaValues[id]![name] }] })) });
    },
    image: () => new Response(Buffer.from([0xff, 0xd8, 0xff, 0xd9]), { headers: { "content-type": "image/jpeg" } }),
  };
  const fetch = async (raw: string, init?: RequestInit) => {
    const url = new URL(raw);
    const kind = url.hostname === "api.instagram.com" ? "token"
      : url.hostname.endsWith("cdninstagram.com") ? "image"
      : url.pathname === "/access_token" ? "long"
      : url.pathname === "/refresh_access_token" ? "refresh"
      : url.pathname.endsWith("/me") ? "me"
      : url.pathname.endsWith(`${IG_ID}/insights`) ? "accountInsights"
      : url.pathname.endsWith("/media") ? "media"
      : url.pathname.endsWith("/insights") ? "mediaInsights" : null;
    if (!kind) throw new Error(`Unexpected request ${url.pathname}`);
    if (kind === "token") assert.equal(init?.method, "POST");
    counts[kind] = (counts[kind] ?? 0) + 1;
    calls.push(`${kind} ${url.pathname}${url.search}`);
    const k = kind as keyof Over;
    return over[k]?.(url, counts[kind]!) ?? defaults[k](url, counts[kind]!)!;
  };
  return { fetch, calls, counts, media, mediaValues };
}

function setup(over: Over = {}, profile: Record<string, unknown> = {}) {
  const store = new Store(":memory:");
  const client = store.createClient("KISHTARA", { content_pillars: "AI agents: 30%\nTutorials: 25%\nGrowth: 20%\nBuild-in-Public: 15%\nFuture: 10%", positioning: "AI marketing" });
  const dir = mkdtempSync(join(tmpdir(), "kishtara-ig-"));
  const ig = fakeInstagram(over, profile);
  const sleeps: number[] = [];
  const deps: IgDeps = { config: CONFIG, key: tokenKey({ KISHTARA_TOKEN_KEY: newKey() }), dir, fetch: ig.fetch, sleep: async (ms) => void sleeps.push(ms) };
  const cleanup = () => rmSync(dir, { recursive: true, force: true });
  return { store, client, deps, ig, sleeps, cleanup };
}
async function settle(deps: IgDeps, client: ReturnType<Store["client"]>) {
  for (let i = 0; i < 200 && connectionView(deps, client).syncing; i++) await new Promise((r) => setTimeout(r, 5));
}
/** Runs the OAuth flow the way the browser would, through startConnect and the callback. */
async function connect(s: ReturnType<typeof setup>) {
  const { url, nonce } = startConnect(s.deps, s.client);
  const state = new URL(url).searchParams.get("state")!;
  const result = await completeConnect(s.deps, s.store, new URLSearchParams({ code: "AQDcode#_", state }), nonce);
  await settle(s.deps, s.client);
  return result;
}

test("the authorize URL asks only for the two read permissions and carries the state", () => {
  const url = new URL(authorizeUrl(CONFIG, "state-abc"));
  assert.equal(url.origin + url.pathname, "https://www.instagram.com/oauth/authorize");
  assert.equal(url.searchParams.get("scope"), "instagram_business_basic,instagram_business_manage_insights");
  assert.equal(url.searchParams.get("state"), "state-abc");
  assert.equal(url.searchParams.get("redirect_uri"), CONFIG.redirectUri);
  assert.equal(url.searchParams.get("response_type"), "code");
  assert.doesNotMatch(url.href, /secret/);
});

test("OAuth state: one use only, bound to the browser nonce, and expires", async () => {
  const s = setup();
  const first = startConnect(s.deps, s.client);
  const state = new URL(first.url).searchParams.get("state")!;
  const q = () => new URLSearchParams({ code: "c", state });
  assert.equal((await completeConnect(s.deps, s.store, q(), "wrong-nonce")).ok, false, "a different browser cannot finish the flow");
  assert.equal((await completeConnect(s.deps, s.store, q(), first.nonce)).ok, false, "the state was used up by the first attempt");
  assert.equal((await completeConnect(s.deps, s.store, new URLSearchParams({ code: "c", state: "made-up" }), first.nonce)).ok, false);
  assert.equal(s.ig.counts.token, undefined, "no code was exchanged");

  const second = startConnect(s.deps, s.client);
  s.store.db.prepare("UPDATE instagram_oauth_states SET created_at=?").run(new Date(Date.now() - 11 * 60_000).toISOString());
  const expired = await completeConnect(s.deps, s.store, new URLSearchParams({ code: "c", state: new URL(second.url).searchParams.get("state")! }), second.nonce);
  assert.match(expired.message, /invalid or expired/);
  // Only hashes are stored.
  const rows = s.store.db.prepare("SELECT state_hash, nonce_hash FROM instagram_oauth_states").all() as any[];
  assert.ok(rows.every((r) => r.state_hash !== state && r.nonce_hash !== first.nonce && r.state_hash.length === 64));
  s.cleanup();
});

test("connect: exchanges the code, keeps the token encrypted, sets the baseline and syncs", async () => {
  const s = setup();
  const result = await connect(s);
  assert.equal(result.ok, true, result.message);
  assert.ok(s.ig.calls.some((c) => c.startsWith("token")) && s.ig.calls.some((c) => c.startsWith("long")));
  const conn = s.client.instagram().connection()!;
  assert.equal(conn.status, "CONNECTED");
  assert.equal(conn.username, "kishtara_co");
  assert.equal(conn.baseline_date, day());
  assert.deepEqual(conn.scopes, [...SCOPES]);
  assert.ok(conn.token!.startsWith("v1.") && !conn.token!.includes(LONG));
  assert.equal(unseal(s.deps.key!, conn.token!, `${s.client.id}:${IG_ID}`), LONG);
  assert.throws(() => unseal(s.deps.key!, conn.token!, `other-client:${IG_ID}`), "the token is bound to its owner");
  assert.throws(() => unseal(tokenKey({ KISHTARA_TOKEN_KEY: newKey() })!, conn.token!, `${s.client.id}:${IG_ID}`), "another key cannot read it");

  // Nothing the dashboard or the agents can see contains the token.
  const dump = JSON.stringify(s.store.db.prepare("SELECT * FROM audit").all()) + JSON.stringify(connectionView(s.deps, s.client));
  assert.ok(!dump.includes(LONG) && !dump.includes("IGAAshort") && !dump.includes(CONFIG.appSecret));
  assert.equal(connectionView(s.deps, s.client).token!.days_left, 59);

  // The first sync ran: follower baseline, media, insights and thumbnails from Instagram's hosts only.
  assert.deepEqual(s.client.followers().map((f) => ({ ...f })), [{ date: day(), count: 120, source: "instagram" }]);
  assert.equal(s.client.instagram().media().length, 3);
  assert.equal(s.client.instagram().media().find((m) => m.id === "9002")!.thumb, 0, "an image from another host is not downloaded");
  assert.equal(s.client.instagram().runs()[0]!.status, "SUCCESS");
  s.cleanup();
});

test("connect: refuses the wrong account, a personal account, and a cancelled sign-in, with a reason", async () => {
  const wrong = setup({}, { username: "someone_else" });
  assert.match((await connect(wrong)).message, /signed in as @someone_else.*@kishtara_co/);
  assert.equal(wrong.client.instagram().connection()!.status, "ERROR");
  assert.equal(wrong.client.instagram().connection()!.token, null);
  wrong.cleanup();

  const personal = setup({}, { account_type: "Personal" });
  assert.match((await connect(personal)).message, /professional/);
  personal.cleanup();

  const s = setup();
  const { url, nonce } = startConnect(s.deps, s.client);
  const denied = await completeConnect(s.deps, s.store, new URLSearchParams({ state: new URL(url).searchParams.get("state")!, error: "access_denied", error_reason: "user_denied" }), nonce);
  assert.equal(denied.message, "You cancelled the Instagram sign-in.");
  assert.equal(connectionView(s.deps, s.client).last_error, "You cancelled the Instagram sign-in.");

  const failing = setup({ token: () => json({ error_type: "OAuthException", code: 400, error_message: "Invalid authorization code" }, 400) });
  assert.match((await connect(failing)).message, /Invalid authorization code/);
  failing.cleanup();
  s.cleanup();
});

test("connect needs the app credentials and the token key; nothing fake is shown", () => {
  const s = setup();
  const deps: IgDeps = { config: null, missing: ["INSTAGRAM_APP_ID"], key: null, dir: s.deps.dir };
  const view = connectionView(deps, s.client);
  assert.equal(view.status, "DISCONNECTED");
  assert.equal(view.username, null);
  assert.equal(view.followers, null);
  assert.deepEqual(view.setup.problems, ["Add INSTAGRAM_APP_ID to .env.", "Add KISHTARA_TOKEN_KEY to .env (run npm run instagram:key)."]);
  assert.throws(() => startConnect(deps, s.client), /INSTAGRAM_APP_ID/);
  s.cleanup();
});

test("API errors are classified, and only temporary ones are retried", async () => {
  assert.equal(classify(400, { error: { code: 190, message: "Error validating access token", type: "OAuthException" } }).kind, "auth");
  assert.equal(classify(400, { error: { code: 4, message: "Application request limit reached" } }).kind, "rate_limit");
  assert.equal(classify(429, null).kind, "rate_limit");
  assert.equal(classify(403, { error: { code: 10, message: "Permission denied" } }).kind, "permission");
  assert.equal(classify(500, { error: { code: 2, message: "Service temporarily unavailable" } }).kind, "transient");
  assert.equal(classify(400, { error: { code: 100, message: "(#100) metric[0] must be one of" } }).kind, "unsupported");
  assert.doesNotMatch(classify(400, { error: { code: 1, message: "bad access_token=IGAAsecret123 here" } }).message, /IGAAsecret123/, "tokens are redacted from messages");

  const s = setup({ me: (_, n) => (n <= 2 ? json({ error: { code: 2, message: "Service temporarily unavailable" } }, 503) : undefined) });
  const profile = await new IgClient(CONFIG, "t", { fetch: s.ig.fetch, sleep: s.deps.sleep! }).profile();
  assert.equal(profile.username, "kishtara_co");
  assert.deepEqual(s.sleeps, [1_000, 4_000]);
  s.cleanup();

  const down = setup({ me: () => json({ error: { code: 2, message: "down" } }, 503) });
  await assert.rejects(new IgClient(CONFIG, "t", { fetch: down.ig.fetch, sleep: down.deps.sleep! }).profile(), (e: any) => e.kind === "transient");
  assert.equal(down.ig.counts.me, 3, "one try and two retries");
  const auth = setup({ me: () => json({ error: { code: 190, message: "expired", type: "OAuthException" } }, 400) });
  await assert.rejects(new IgClient(CONFIG, "t", { fetch: auth.ig.fetch, sleep: auth.deps.sleep! }).profile(), (e: any) => e.kind === "auth");
  assert.equal(auth.ig.counts.me, 1, "an auth error is not retried");
  down.cleanup();
  auth.cleanup();
});

test("insights: an unsupported metric is asked alone, remembered, and shown as unavailable rather than 0", async () => {
  const s = setup();
  await connect(s);
  const view = connectionView(s.deps, s.client);
  assert.ok(view.unsupported.includes("profile_links_taps"));
  const days = s.client.instagram().accountInsights("day");
  assert.ok(days.some((r) => r.metric === "profile_links_taps" && r.value === null));
  assert.ok(days.some((r) => r.metric === "reach" && r.value === 100));
  // The next sync does not ask for it again.
  const before = s.ig.calls.length;
  s.client.instagram().saveConnection({ token_refreshed_at: new Date().toISOString() });
  await syncInstagram(s.deps, s.client, "manual");
  assert.ok(!s.ig.calls.slice(before).some((c) => c.includes("profile_links_taps")));
  // Reels use the Reels metrics, posts the feed metrics.
  assert.ok(s.ig.calls.some((c) => c.includes("/9002/insights") && c.includes("ig_reels_avg_watch_time")));
  assert.ok(s.ig.calls.some((c) => c.includes("/9001/insights") && c.includes("follows") && !c.includes("ig_reels")));
  s.cleanup();
});

test("sync twice: nothing is counted twice, and recent days are fetched again", async () => {
  const s = setup();
  await connect(s);
  const ig = s.client.instagram();
  const count = () => ({ insights: ig.accountInsights("day").length, media: ig.media().length, snapshots: s.client.followers().length, mediaRows: s.store.db.prepare("SELECT COUNT(*) n FROM instagram_media_insights").get() });
  const first = count();
  assert.equal(ig.accountDays().length, 30);
  const accountCalls = s.ig.counts.accountInsights!;
  await syncInstagram(s.deps, s.client, "manual");
  assert.deepEqual(count(), first);
  // Only the last 3 days, the 7- and 30-day totals, and nothing older.
  assert.equal(s.ig.counts.accountInsights! - accountCalls, 3 + 2, "the unsupported metric is not asked for again");
  s.cleanup();
});

test("token: renewed weekly, expired ones stop the sync and ask to reconnect", async () => {
  const s = setup();
  await connect(s);
  const ig = s.client.instagram();
  ig.saveConnection({ token_refreshed_at: new Date(Date.now() - 8 * 86_400_000).toISOString() });
  const result = await syncInstagram(s.deps, s.client, "manual");
  assert.equal(result.status, "SUCCESS");
  assert.equal(s.ig.counts.refresh, 1);
  assert.equal(unseal(s.deps.key!, ig.connection()!.token!, `${s.client.id}:${IG_ID}`), "IGAArefreshedToken456");

  ig.saveConnection({ token_expires_at: new Date(Date.now() - 1000).toISOString() });
  assert.equal((await syncInstagram(s.deps, s.client, "manual")).status, "FAILED");
  assert.equal(ig.connection()!.status, "EXPIRED");
  assert.match(connectionView(s.deps, s.client).last_error!, /Connect Instagram again/);
  assert.equal((await syncInstagram(s.deps, s.client, "manual")).status, "SKIPPED");
  s.cleanup();

  const revoked = setup({ me: (_, n) => (n > 1 ? json({ error: { code: 190, message: "Error validating access token: The user has not authorized application", type: "OAuthException" } }, 400) : undefined) });
  await connect(revoked);
  assert.equal(revoked.client.instagram().connection()!.status, "EXPIRED");
  assert.equal(revoked.client.instagram().runs()[0]!.status, "FAILED");
  revoked.cleanup();
});

test("sync retries: rate limits pause the daily sync, failures retry hourly up to three times", async () => {
  const s = setup({ media: () => json({ error: { code: 4, message: "Application request limit reached" } }, 400) });
  await connect(s);
  const ig = s.client.instagram();
  assert.equal(ig.runs()[0]!.status, "RATE_LIMITED");
  assert.ok(ig.connection()!.rate_limited_until! > new Date().toISOString());
  assert.equal(s.client.followers().length, 1, "what was synced before the limit is kept");
  assert.equal(dueForSync(ig.connection(), ig.runs(), new Date()), false);

  const conn = { ...ig.connection()!, rate_limited_until: null };
  const now = new Date(`${day()}T12:00:00Z`);
  const at = (h: number, status: string) => ({ started_at: `${day()}T${String(h).padStart(2, "0")}:00:00.000Z`, status });
  assert.equal(dueForSync(conn, [], now), true);
  assert.equal(dueForSync(conn, [at(9, "SUCCESS")], now), false, "already synced today");
  assert.equal(dueForSync(conn, [at(11, "FAILED")].map((r) => ({ ...r, started_at: `${day()}T11:30:00.000Z` })), now), false, "less than an hour since the failure");
  assert.equal(dueForSync(conn, [at(10, "FAILED")], now), true);
  assert.equal(dueForSync(conn, [at(10, "FAILED"), at(9, "FAILED"), at(8, "FAILED")], now), false, "three failures today is enough");
  assert.equal(dueForSync({ ...conn, status: "EXPIRED" }, [], now), false);
  s.cleanup();
});

test("a missed day is reported, not filled in", async () => {
  const s = setup();
  await connect(s);
  const ig = s.client.instagram();
  s.store.db.prepare("UPDATE instagram_sync_runs SET started_at=?, finished_at=?").run(`${day(-4)}T08:00:00.000Z`, `${day(-4)}T08:01:00.000Z`);
  await syncInstagram(s.deps, s.client, "daily");
  assert.match(JSON.stringify(ig.runs()[0]!.details), /No sync ran for 3 day\(s\).*not estimated/);
  assert.equal(s.client.followers().length, 1, "no snapshots invented for the missed days");
  s.cleanup();
});

test("disconnect removes the token and keeps the history", async () => {
  const s = setup();
  await connect(s);
  disconnect(s.client);
  const conn = s.client.instagram().connection()!;
  assert.equal(conn.token, null);
  assert.equal(conn.status, "DISCONNECTED");
  assert.equal(s.client.followers().length, 1);
  assert.equal(s.client.instagram().media().length, 3);
  assert.equal((await syncInstagram(s.deps, s.client, "manual")).status, "SKIPPED");
  assert.throws(() => disconnect(store2()), /not connected/);
  s.cleanup();
  function store2() { return new Store(":memory:").createClient("x"); }
});

test("manual follower counts cannot overwrite Instagram's for the same day", async () => {
  const s = setup();
  await connect(s);
  assert.throws(() => s.client.recordFollowers(day(), 999), /Instagram already gave/);
  s.client.recordFollowers(day(-10), 80);
  assert.deepEqual(s.client.followers().map((f) => f.source), ["manual", "instagram"]);
  s.cleanup();
});

test("follower tracker: changes from real snapshots, and no projection without enough of them", () => {
  const { client, cleanup } = setup();
  const ig = client.instagram();
  ig.saveConnection({ status: "CONNECTED", baseline_date: day(-20) });
  [[-20, 100], [-19, 104], [-15, 110], [-10, 130]].forEach(([d, n]) => ig.snapshot(day(d!), n!, null, null));
  let t = followerTracker(client, resolveRange({ range: "30" }));
  assert.equal(t.net_change, 30);
  assert.equal(t.percent_change, 30);
  assert.equal(t.progress_percent, 1.3);
  assert.deepEqual(t.daily.map((d) => [d.change, d.days]), [[4, 1], [6, 4], [20, 5]]);
  assert.equal(t.projection.available, false);
  assert.match(t.projection.message, /at least 7 follower snapshots over 14 days.*There are 4/);
  assert.ok(t.notes.some((n) => /not estimated/.test(n)));
  assert.ok(t.notes.some((n) => /no snapshot/.test(n)));
  const seven = followerTracker(client, resolveRange({ range: "7" }));
  assert.equal(seven.net_change, null, "no snapshots in the last 7 days, so no change is claimed");

  [[-8, 140], [-6, 150], [-4, 160], [-2, 170], [0, 180]].forEach(([d, n]) => ig.snapshot(day(d!), n!, null, null));
  t = followerTracker(client, resolveRange({ range: "30" }));
  assert.equal(t.projection.available, true);
  if (t.projection.available) {
    assert.ok(t.projection.per_day > 3 && t.projection.per_day < 5);
    assert.ok(t.projection.reach_min > day(365));
    assert.match(t.projection.message, /not a forecast/);
  }
  assert.equal(projection([{ date: day(-20), count: 100 }, ...Array.from({ length: 8 }, (_, i) => ({ date: day(-18 + i * 2), count: 100 - i }))]).available, false, "a falling trend gives no date");
  assert.ok(t.weekly.length >= 2 && t.monthly.length >= 0);
  cleanup();
});

test("ranges: custom dates are checked", () => {
  assert.deepEqual(resolveRange({ range: "7" }, "2026-12-12"), { key: "7", start: "2026-12-06", end: "2026-12-12", days: 7 });
  assert.throws(() => resolveRange({ range: "custom", since: "2026-12-10", until: "2026-12-01" }, "2026-12-12"), /after the end/);
  assert.throws(() => resolveRange({ range: "custom" }, "2026-12-12"), /Choose/);
  assert.throws(() => resolveRange({ range: "custom", since: "2026-12-01", until: "2027-01-01" }, "2026-12-12"), /future/);
});

test("KPIs and engagement rate come only from stored insights", async () => {
  const s = setup();
  assert.equal(accountKpis(s.client, resolveRange({ range: "7" })).items.find((i) => i.key === "reach")!.value, null);
  assert.match(accountKpis(s.client, resolveRange({ range: "7" })).items[0]!.note!, /No synced data/);
  await connect(s);
  const k = accountKpis(s.client, resolveRange({ range: "7" }));
  // 6 stored days fall in the last 7 (today is not complete yet). The 7-day reach comes from Meta's own total.
  assert.equal(k.days_with_data, 6);
  assert.equal(k.items.find((i) => i.key === "reach")!.value, 100, "unique reach is Meta's 7-day total, not the sum of days");
  assert.equal(k.items.find((i) => i.key === "total_interactions")!.value, 48);
  assert.equal(k.engagement_rate.value, 48);
  const custom = accountKpis(s.client, resolveRange({ range: "custom", since: day(-5), until: day(-3) }));
  assert.equal(custom.items.find((i) => i.key === "reach")!.value, 300);
  assert.match(custom.items.find((i) => i.key === "reach")!.note!, /counted twice/);
  s.cleanup();
});

test("content scoring: normalised by reach, explained, and big reach is not automatically best", async () => {
  const s = setup();
  await connect(s);
  const rows = contentRows(s.client);
  const reel = rows.find((r) => r.id === "9002")!, carousel = rows.find((r) => r.id === "9001")!;
  assert.equal(reel.format, "Reel");
  assert.equal(carousel.format, "Carousel");
  assert.equal(carousel.rates.save_rate, 10);
  assert.equal(carousel.rates.engagement_rate, 18.75);
  assert.equal(reel.metrics.avg_watch_seconds, 4.2);
  assert.ok(reel.score.absolute! > carousel.score.absolute!, "the Reel reached the most people");
  assert.ok(carousel.score.normalized! > reel.score.normalized!, "but the carousel did better for the people it reached");
  const weights = carousel.score.parts.filter((p) => p.weight).reduce((a, p) => a + p.weight, 0);
  assert.ok(Math.abs(weights - 100) <= 1, "used weights are rescaled to 100");
  assert.equal(carousel.score.parts.find((p) => p.key === "watch")!.percentile, null, "watch time does not apply to a carousel");

  const tiny = score([...rows, { ...rows[0]!, id: "x", metrics: { ...rows[0]!.metrics, reach: 12 } }] as ContentRow[]).find((r) => r.id === "x")!;
  assert.equal(tiny.score.normalized, null);
  assert.match(tiny.score.note!, /fewer than 30/);
  const two = score(rows.slice(0, 2));
  assert.match(two[0]!.score.note!, /needs at least 3/);
  s.cleanup();
});

test("experiments: no winner without enough content or a clear difference", () => {
  const row = (id: string, save_rate: number) => ({ id, metrics: { reach: 100 }, rates: { save_rate }, score: { normalized: null } }) as unknown as ContentRow;
  const rows = [...[5.1, 5.3, 4.9, 5.2, 5.0, 5.4].map((v, i) => row(`a${i}`, v)), ...[2.1, 2.3, 1.9, 2.2, 2.0, 2.4].map((v, i) => row(`b${i}`, v))];
  const exp = (a: string[], b: string[], variable = "Hook style") => experimentResults({ variable, success_metric: "save_rate", variants: [{ name: "Question", media_ids: a }, { name: "Statement", media_ids: b }] }, rows);
  const few = exp(["a0", "a1"], ["b0", "b1", "b2"]);
  assert.equal(few.winner, null);
  assert.match(few.verdict, /at least 5 measured pieces.*Question has 2/);
  const clear = exp(rows.slice(0, 6).map((r) => r.id), rows.slice(6).map((r) => r.id));
  assert.equal(clear.winner, "Question");
  assert.ok(clear.p_value! < 0.001);
  const noise = experimentResults({ variable: "Publishing time", success_metric: "save_rate", variants: [{ name: "9am", media_ids: ["a0", "b0", "a1", "b1", "a2"] }, { name: "6pm", media_ids: ["b2", "a3", "b3", "a4", "b4"] }] }, rows);
  assert.equal(noise.winner, null);
  assert.match(noise.verdict, /could be chance.*No publishing time is called better/);
  // Welch's t-test against hand-worked values: t = -1.897, df = 5.88 → p ≈ 0.108; t = 2.777, df = 10 → p ≈ 0.0195.
  assert.ok(Math.abs(welchP([1, 2, 3, 4, 5], [2, 4, 6, 8, 10])! - 0.1075) < 0.001);
  assert.ok(Math.abs(welchP([10, 12, 9, 11, 13, 8], [7, 9, 6, 8, 10, 5])! - 0.0195) < 0.001);
  assert.equal(welchP([1], [2, 3]), null);
});

test("weekly report: built from synced facts, checked for invented numbers, released only by a person", async () => {
  const s = setup();
  assert.throws(() => startReport(s.client, { start: day(-7), end: day(-1) }), /no data/);
  await connect(s);
  const facts = reportFacts(s.client, day(-7), day(-1));
  assert.equal(facts.published_in_period, 3);
  assert.equal(facts.top_posts.length, 2);
  assert.equal(facts.top_reels.length, 1);
  assert.equal(facts.top_posts[0]!.id, "9001");
  assert.equal(facts.high_saves_and_shares[0]!.id, "9001");
  assert.deepEqual(facts.formats.map((f) => f.format).sort(), ["Carousel", "Post", "Reel"]);
  assert.ok(!JSON.stringify(facts).includes(LONG), "no secrets in what the agent sees");

  const seen: any[] = [];
  const analysis: ReportAnalysis = {
    executive_summary: "Carousels earned the most saves: 40 on the org chart post. Followers reached 4,321.",
    what_worked: [{ finding: "The org chart carousel", evidence: "save rate 10%" }], what_did_not_work: [{ finding: "The Reel reached many but few saved", evidence: "6 saves from 2000 reached" }],
    hypotheses: ["Frameworks are worth keeping"], experiments: [{ name: "Cover style", hypothesis: "h", variable: "cover", success_metric: "save rate" }], topics: ["Agent roles"], hooks: ["Your AI needs a manager"], priorities: ["Two carousels"],
    strategist_recommendations: [{ text: "Make one framework carousel a week", major: false }, { text: "Change positioning to AI for agencies", major: true }], data_limits: ["One week of data"],
  };
  const llm: Llm = async (r) => {
    assert.match(r.system, /You are the Growth Intelligence Agent/);
    const { task } = JSON.parse((r.messages[0]!.content as string).split("\n\n").slice(1).join("\n\n"));
    seen.push(JSON.parse(task.required_inputs));
    return { stop_reason: "tool_use", content: [{ type: "tool_use", id: "x", name: "submit_result", input: { status: "COMPLETED", output: "Report", evidence: [], issues: [], recommendations: [], next_action: "", data: analysis } }], usage: { input_tokens: 1, output_tokens: 1 }, container: null } as any;
  };
  await runReport(llm, s.client, startReport(s.client, { start: day(-7), end: day(-1) }));
  assert.equal(seen[0].published_in_period, 3);
  const report = s.client.listReports()[0]!;
  assert.equal(report.status, "DRAFT");
  assert.deepEqual(report.data.warnings, ["4321"], "4,321 followers is not in the data");
  for (const section of ["Executive summary", "Key metrics: observed", "Key metrics: calculated", "Top 5 posts", "Top 5 Reels", "Weakest-performing", "What worked", "What did not work", "Possible explanations (AI hypotheses, not facts)", "Recommended experiments", "Recommended content topics", "Suggested hooks", "Next week's priorities", "Data limits"])
    assert.ok(report.text.includes(section), section);
  assert.match(report.text, /Check before using.*4321/);
  assert.deepEqual(unverifiedNumbers({ ...analysis, executive_summary: "Saves were 40 from 400 reached; try 3 Reels." }, facts), []);

  assert.equal(strategistFindings(s.client), null, "nothing reaches the Strategist before a person releases it");
  const major = s.client.instagram().recommendations(report.id).find((r) => r.major)!;
  feedToStrategist(s.client, report.id, []);
  let findings = strategistFindings(s.client)!;
  assert.deepEqual(findings.accepted_recommendations, ["Make one framework carousel a week"]);
  assert.deepEqual(findings.not_approved_do_not_apply, ["Change positioning to AI for agencies"]);
  assert.equal(s.client.brandBrain().brain.positioning, "AI marketing", "the Brand Brain is unchanged");

  // The person approves the major change explicitly on the next release.
  s.client.updateReport(report.id, { status: "SAVED" });
  feedToStrategist(s.client, report.id, [major.id]);
  findings = strategistFindings(s.client)!;
  assert.deepEqual(findings.approved_strategy_changes, ["Change positioning to AI for agencies"]);
  assert.equal(s.client.brandBrain().brain.positioning, "AI marketing", "still unchanged: the Strategist reads it, a person edits the Brand Brain");
  s.cleanup();
});

test("the Growth Intelligence Agent is workflow-only, and the CMO's specialists are unchanged", () => {
  assert.equal(AGENTS.growth_intelligence.name, "Growth Intelligence Agent");
  assert.ok(!(AGENT_IDS as readonly string[]).includes("growth_intelligence"));
  assert.equal(AGENT_IDS.length, 17);
});

test("server: connect sets an HttpOnly nonce cookie, the state never shows a token, and a bad callback is refused", async () => {
  const s = setup();
  const app = createApp(s.store, (async () => { throw new Error("no model in this test"); }) as Llm, async () => ({ ready: true, label: "test" }), { instagram: s.deps });
  await new Promise<void>((r) => app.listen(0, "127.0.0.1", r));
  const base = `http://127.0.0.1:${(app.address() as AddressInfo).port}`;
  try {
    const res = await fetch(`${base}/api/clients/${s.client.id}/instagram`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ action: "connect" }) });
    const body = await res.json() as any;
    assert.equal(res.status, 200);
    assert.match(body.url, /^https:\/\/www\.instagram\.com\/oauth\/authorize\?/);
    assert.equal(body.cookie, undefined, "the nonce is not readable by page JavaScript");
    const cookie = res.headers.get("set-cookie")!;
    assert.match(cookie, /^kishtara_ig_oauth=[\w-]{40,}; HttpOnly; SameSite=Lax/);

    const form = await fetch(`${base}/api/clients/${s.client.id}/instagram`, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: "action=connect" });
    assert.notEqual(form.status, 200, "a cross-site form post is refused");

    const bad = await fetch(`${base}/auth/instagram/callback?code=x&state=forged`, { headers: { cookie } });
    assert.match(await bad.text(), /Instagram was not connected.*invalid or expired/s);
    assert.equal(s.ig.counts.token, undefined);

    const state = new URL(body.url).searchParams.get("state")!;
    const good = await fetch(`${base}/auth/instagram/callback?code=AQD%23_&state=${state}`, { headers: { cookie: cookie.split(";")[0]! } });
    assert.match(await good.text(), /Instagram connected/);
    await settle(s.deps, s.client);

    const dashboard = await (await fetch(`${base}/api/clients/${s.client.id}`)).text();
    assert.ok(!dashboard.includes(LONG) && !dashboard.includes(s.client.instagram().connection()!.token!), "no token, encrypted or not, in the dashboard state");
    const growth = await (await fetch(`${base}/api/clients/${s.client.id}/growth?range=7`)).json() as any;
    assert.equal(growth.content.length, 3);
    assert.equal(growth.followers.current.count, 120);
    assert.equal((await fetch(`${base}/api/clients/${s.client.id}/growth?range=custom&since=2026-13-01&until=x`)).status, 400);
    const thumb = await fetch(`${base}/ig-media/${s.client.id}/9001.jpg`);
    assert.equal(thumb.headers.get("content-type"), "image/jpeg");
    assert.equal((await fetch(`${base}/ig-media/${s.client.id}/..%2F..%2Fkishtara.db`)).status, 404);
  } finally {
    app.close();
    s.cleanup();
  }
});
