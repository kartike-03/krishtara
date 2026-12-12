import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { accountKpis, contentRows, resolveRange } from "../src/growth.ts";
import { connectionView, dueForSync, startConnect, syncInstagram, type IgDeps } from "../src/ig-sync.ts";
import type { Llm } from "../src/llm.ts";
import { createApp } from "../src/server.ts";
import { Store } from "../src/store.ts";
import { hideKey, numberOrNull, windsorConfig, type WindsorConfig } from "../src/windsor-api.ts";

// A fake connectors.windsor.ai. No real key, account or network is used.
const KEY = "wsk_test_9f8e7d6c5b4a3210secret";
const ACCOUNT = "17841480800944273";
const day = (offset = 0) => new Date(Date.now() + offset * 86_400_000).toISOString().slice(0, 10);
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

type Handler = (q: URLSearchParams, n: number) => Response | undefined;
function fakeWindsor(over: Partial<Record<"profile" | "days" | "totals" | "media" | "image", Handler>> = {}, profile: Record<string, unknown> = {}) {
  const requests: URLSearchParams[] = [];
  const counts: Record<string, number> = {};
  const defaults: Record<string, Handler> = {
    profile: () => json({ data: [{ account_id: ACCOUNT, username: "kishtara_co", account_name: "kishtara_co", name: "KISHTARA", followers_count: 42, follows_count: 7, media_count: 2, ...profile }] }),
    days: (q) => {
      const out = [];
      for (let d = Date.parse(q.get("date_from")!); d <= Date.parse(q.get("date_to")!); d += 86_400_000) {
        const date = new Date(d).toISOString().slice(0, 10);
        if (date === day(-5)) continue; // Windsor leaves this day out entirely
        out.push({ date, username: "kishtara_co", reach: 999, views: 999, likes: 999 }, { date, username: "other_brand", reach: 999, views: 999, likes: 999 });
        out.pop(); out.pop();
        out.push(date === day(-4)
          ? { date, username: "kishtara_co", reach: null, views: "", accounts_engaged: 0, total_interactions: 0, likes: 0, comments: 0, shares: 0, saves: 0, reposts: 0, replies: 0, profile_links_taps: 0 }
          : { date, username: "kishtara_co", reach: 50, views: 120, accounts_engaged: 6, total_interactions: 9, likes: 5, comments: 1, shares: 1, saves: 2, reposts: 0, replies: 0, profile_links_taps: 1 });
      }
      out.push({ date: day(-1), username: "other_brand", reach: 777, views: 777, likes: 777 }); // another account on the same Windsor.ai login
      return json({ data: out });
    },
    totals: () => json({ data: [{ username: "kishtara_co", reach: 210, accounts_engaged: 30 }, { username: "other_brand", reach: 5, accounts_engaged: 1 }] }),
    media: () => json({ data: [
      { username: "other_brand", media_id: "7777", timestamp: `${day(-3)}T09:00:00+0000`, media_type: "IMAGE", media_reach: 5 },
      { username: "kishtara_co", media_id: "8001", timestamp: `${day(-3)}T09:00:00+0000`, media_type: "CAROUSEL_ALBUM", media_product_type: "FEED", media_caption: "Your AI marketing needs an org chart", media_permalink: "https://www.instagram.com/p/XYZ123/", media_shortcode: "XYZ123", media_thumbnail_url: "", media_url: "https://scontent.cdninstagram.com/x.jpg", media_like_count: 12, media_comments_count: 3, media_reach: 300, media_views: 700, media_saved: 30, media_shares: 9, media_reposts: 0, media_follows: 4, media_profile_visits: 20, media_profile_activity: 2, media_engagement: 54, media_reel_avg_watch_time: null, media_reel_total_watch_time: null, media_reel_skip_rate: null, media_reel_total_interactions: null },
      { username: "kishtara_co", media_id: "8002", timestamp: `${day(-2)}T09:00:00+0000`, media_type: "VIDEO", media_product_type: "REELS", media_caption: "Stop giving one AI chat every job", media_permalink: "https://www.instagram.com/reel/RRR999/", media_shortcode: "RRR999", media_thumbnail_url: "https://evil.example.com/t.jpg", media_like_count: 40, media_comments_count: 2, media_reach: 1500, media_views: 4000, media_saved: 5, media_shares: 3, media_reposts: 1, media_follows: null, media_profile_visits: null, media_profile_activity: null, media_engagement: 50, media_reel_avg_watch_time: 3600, media_reel_total_watch_time: 900000, media_reel_skip_rate: 41.5, media_reel_total_interactions: 49 },
    ] }),
    image: () => new Response(Buffer.from([0xff, 0xd8, 0xff, 0xd9]), { headers: { "content-type": "image/jpeg" } }),
  };
  const fetch = async (raw: string) => {
    const url = new URL(raw);
    if (url.hostname.endsWith("cdninstagram.com")) { counts.image = (counts.image ?? 0) + 1; return (over.image ?? defaults.image!)(url.searchParams, counts.image)!; }
    assert.equal(url.origin + url.pathname, "https://connectors.windsor.ai/instagram");
    assert.equal(url.searchParams.get("api_key"), KEY);
    const fields = url.searchParams.get("fields")!.split(",");
    const kind = fields.includes("followers_count") ? "profile" : fields.includes("media_id") ? "media" : fields.includes("date") ? "days" : "totals";
    requests.push(url.searchParams);
    counts[kind] = (counts[kind] ?? 0) + 1;
    return (over[kind as keyof typeof over]?.(url.searchParams, counts[kind]!)) ?? defaults[kind]!(url.searchParams, counts[kind]!)!;
  };
  return { fetch, requests, counts };
}

function setup(over: Parameters<typeof fakeWindsor>[0] = {}, profile: Record<string, unknown> = {}, cfg: Partial<WindsorConfig> = {}) {
  const store = new Store(":memory:");
  const client = store.createClient("KISHTARA", { content_pillars: "AI agents: 50%\nTutorials: 50%" });
  const dir = mkdtempSync(join(tmpdir(), "kishtara-windsor-"));
  const w = fakeWindsor(over, profile);
  const sleeps: number[] = [];
  const deps: IgDeps = { windsor: { apiKey: KEY, accountId: null, expectedUsername: "kishtara_co", ...cfg }, config: null, key: null, dir, fetch: w.fetch, sleep: async (ms) => void sleeps.push(ms) };
  return { store, client, deps, w, sleeps, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
}
const everything = (store: Store) => JSON.stringify(["audit", "instagram_connections", "instagram_sync_runs", "instagram_account_insights", "instagram_media", "instagram_media_insights", "followers"].map((t) => store.db.prepare(`SELECT * FROM ${t}`).all()));

test("config: the key comes from .env only, and missing values are never 0", () => {
  assert.equal(windsorConfig({}), null);
  assert.deepEqual(windsorConfig({ WINDSOR_API_KEY: " k ", INSTAGRAM_EXPECTED_USERNAME: "@Kishtara_Co" }), { apiKey: "k", accountId: null, expectedUsername: "kishtara_co" });
  assert.equal(numberOrNull(null), null);
  assert.equal(numberOrNull(""), null);
  assert.equal(numberOrNull(undefined), null);
  assert.equal(numberOrNull("abc"), null);
  assert.equal(numberOrNull(0), 0);
  assert.equal(numberOrNull("12"), 12);
  assert.equal(hideKey(`GET https://connectors.windsor.ai/instagram?fields=a&api_key=${KEY}`), "GET https://connectors.windsor.ai/instagram?fields=a&api_key=[hidden]");
  assert.equal(hideKey(`bad key ${KEY}`, KEY), "bad key [hidden]");
});

test("first sync: finds @kishtara_co, stores followers, daily insights and posts, tagged as Windsor.ai", async () => {
  const s = setup();
  const result = await syncInstagram(s.deps, s.client, "manual");
  assert.equal(result.status, "SUCCESS", result.message);
  const conn = s.client.instagram().connection()!;
  assert.equal(conn.provider, "windsor");
  assert.equal(conn.status, "CONNECTED");
  assert.equal(conn.ig_user_id, ACCOUNT);
  assert.equal(conn.username, "kishtara_co");
  assert.equal(conn.baseline_date, day());
  assert.equal(conn.token, null, "no token is stored for Windsor.ai");

  // Without a configured account id, no account filter is sent and rows are kept by username only.
  assert.ok(s.w.requests.every((q) => q.get("select_accounts") === null));
  assert.ok(s.w.requests.every((q) => q.get("fields")!.split(",").includes("username")));
  assert.equal(s.client.instagram().media().length, 2, "another account's post is ignored");
  assert.equal(s.client.instagram().accountInsights("day", day(-1), day(-1)).find((r) => r.metric === "reach")!.value, 50, "another account's day is ignored");
  assert.ok(s.w.requests.every((q) => !q.get("fields")!.includes("impressions")), "retired metrics are not asked for");

  assert.deepEqual(s.client.followers().map((f) => ({ ...f })), [{ date: day(), count: 42, source: "instagram" }]);
  assert.equal(s.store.db.prepare("SELECT provider FROM followers").get()!.provider, "windsor");
  const ig = s.client.instagram();
  assert.equal(ig.accountDays().length, 29, "30 days asked for, one left out by Windsor.ai");
  assert.ok(!ig.accountDays().includes(day(-5)));
  assert.equal(ig.accountInsights("7d")[0]!.value != null, true);
  assert.match(JSON.stringify(ig.runs()[0]!.details.notes), /returned 29 of 30 days.*missing, not as 0/);

  // Posts and Reels with the metrics that apply to each.
  const rows = contentRows(s.client);
  const post = rows.find((r) => r.id === "8001")!, reel = rows.find((r) => r.id === "8002")!;
  assert.equal(post.format, "Carousel");
  assert.equal(reel.format, "Reel");
  assert.equal(post.metrics.saves, 30);
  assert.equal(post.metrics.follows, 4);
  assert.equal(post.metrics.profile_visits, 20);
  assert.equal(post.metrics.interactions, 54);
  assert.equal(post.rates.save_rate, 10);
  assert.equal(reel.metrics.interactions, 49, "Instagram's own Reel interactions");
  assert.equal(reel.metrics.avg_watch_seconds, 3.6);
  assert.equal(reel.metrics.follows, null, "Instagram gives follows for posts only");
  assert.equal(post.thumb, true);
  assert.equal(reel.thumb, false, "images from other hosts are not downloaded");
  assert.ok(Number(s.store.db.prepare("SELECT COUNT(*) n FROM instagram_media_insights WHERE provider='windsor'").get()!.n) > 0);
  s.cleanup();
});

test("missing data stays missing; a real zero stays zero", async () => {
  const s = setup();
  await syncInstagram(s.deps, s.client, "manual");
  const one = (date: string) => accountKpis(s.client, resolveRange({ range: "custom", since: date, until: date }));
  const zeroDay = one(day(-4));
  assert.equal(zeroDay.items.find((i) => i.key === "reach")!.value, null, "null from Windsor.ai is not 0");
  assert.equal(zeroDay.items.find((i) => i.key === "views")!.value, null, "an empty string is not 0");
  assert.equal(zeroDay.items.find((i) => i.key === "likes")!.value, 0, "a reported 0 is shown as 0");
  assert.match(zeroDay.items.find((i) => i.key === "reach")!.note!, /no value/);
  const gap = one(day(-5));
  assert.equal(gap.days_with_data, 0);
  assert.equal(gap.items.find((i) => i.key === "likes")!.value, null);
  assert.match(gap.items[0]!.note!, /No synced data/);
  // 7-day reach is Windsor.ai's own total, not a sum of days.
  assert.equal(accountKpis(s.client, resolveRange({ range: "7" })).items.find((i) => i.key === "reach")!.value, 210);
  assert.equal(accountKpis(s.client, resolveRange({ range: "7" })).items.find((i) => i.key === "profile_links_taps")!.value, 4, "days 1, 2, 3 and 6 back; day 4 was 0 and day 5 missing");
  s.cleanup();
});

test("syncing again overwrites the same rows and asks only for recent days", async () => {
  const s = setup();
  await syncInstagram(s.deps, s.client, "manual");
  const count = () => ["followers", "instagram_account_insights", "instagram_media", "instagram_media_insights"].map((t) => s.store.db.prepare(`SELECT COUNT(*) n FROM ${t}`).get()!.n);
  const before = count();
  const asked = s.w.requests.length;
  await syncInstagram(s.deps, s.client, "manual");
  assert.deepEqual(count(), before);
  const daysRequest = s.w.requests.slice(asked).find((q) => q.get("fields")!.startsWith("date,"))!;
  // The day Windsor.ai left out (5 days ago) is asked for again; nothing older.
  assert.equal(daysRequest.get("date_from"), day(-5));
  assert.equal(daysRequest.get("date_to"), day(-1));
  const mediaRequest = s.w.requests.slice(asked).find((q) => q.get("fields")!.includes("media_id"))!;
  assert.equal(mediaRequest.get("date_from"), day(-90), "the full two-year post sync runs once a week");
  s.cleanup();
});

test("errors: temporary ones are retried, a bad key is not, and nothing synced before is lost", async () => {
  const flaky = setup({ profile: (_, n) => (n <= 2 ? json({ error: { code: "server_error", message: "upstream timeout" } }, 503) : undefined) });
  assert.equal((await syncInstagram(flaky.deps, flaky.client, "manual")).status, "SUCCESS");
  assert.deepEqual(flaky.sleeps, [2_000, 8_000]);
  flaky.cleanup();

  let broken = false;
  const s = setup({ profile: () => (broken ? json({ error: { code: "authentication_error", message: `Invalid API key provided: ${KEY}` } }, 401) : undefined) });
  await syncInstagram(s.deps, s.client, "manual");
  const kept = s.client.instagram().media().length;
  broken = true;
  const logs: string[] = [];
  const original = console.warn;
  console.warn = (...a) => void logs.push(a.join(" "));
  const result = await syncInstagram(s.deps, s.client, "daily");
  console.warn = original;
  assert.equal(result.status, "FAILED");
  assert.equal(s.w.counts.profile, 2, "an auth error is not retried");
  assert.match(result.message, /did not accept the API key/);
  const view = connectionView(s.deps, s.client);
  assert.match(view.last_error!, /numbers synced before are kept/);
  assert.equal(s.client.instagram().media().length, kept);
  assert.equal(s.client.followers().length, 1);
  assert.ok(!everything(s.store).includes(KEY) && !JSON.stringify(view).includes(KEY) && !logs.join().includes(KEY) && !result.message.includes(KEY), "the key never reaches the database, the dashboard or the logs");

  // After 36 hours without a successful sync, the dashboard says the numbers may be out of date.
  const later: IgDeps = { ...s.deps, now: () => new Date(Date.now() + 40 * 3_600_000) };
  assert.equal(connectionView(later, s.client).stale, true);
  assert.equal(connectionView(s.deps, s.client).stale, false);
  s.cleanup();
});

test("rate limit pauses the daily sync; the first daily sync runs without any connection row", async () => {
  const s = setup({ media: () => json({ error: { code: "rate_limit_exceeded", message: "Too many requests" } }, 429) });
  assert.equal(dueForSync(null, [], new Date(), true), true, "Windsor.ai needs no connect step");
  assert.equal(dueForSync(null, [], new Date(), false), false);
  const result = await syncInstagram(s.deps, s.client, "daily");
  assert.equal(result.status, "RATE_LIMITED");
  const ig = s.client.instagram();
  assert.ok(ig.connection()!.rate_limited_until! > new Date().toISOString());
  assert.equal(dueForSync(ig.connection(), ig.runs(), new Date(), true), false);
  assert.equal(s.client.followers().length, 1, "what was synced before the limit is kept");
  s.cleanup();
});

test("only @kishtara_co is accepted, and a changed account cannot mix into the history", async () => {
  const wrong = setup({}, { username: "someone_else", account_name: "someone_else" });
  const result = await syncInstagram(wrong.deps, wrong.client, "manual");
  assert.equal(result.status, "FAILED");
  assert.match(result.message, /no Instagram account @kishtara_co.*@someone_else/);
  assert.equal(wrong.client.followers().length, 0);
  assert.equal(wrong.client.instagram().media().length, 0);
  wrong.cleanup();

  let switched = false;
  const s = setup({ profile: () => (switched ? json({ data: [{ account_id: "999", username: "kishtara_co", followers_count: 5 }] }) : undefined) });
  await syncInstagram(s.deps, s.client, "manual");
  switched = true;
  const r = await syncInstagram(s.deps, s.client, "manual");
  assert.match(r.message, /different Instagram account/);
  assert.equal(s.client.instagram().connection()!.ig_user_id, ACCOUNT);
  assert.equal(s.client.followers()[0]!.count, 42);
  s.cleanup();

  const none = setup({ profile: () => json({ data: [] }) });
  assert.match((await syncInstagram(none.deps, none.client, "manual")).message, /returned no Instagram account/);
  none.cleanup();
});

test("a configured Windsor.ai account id restricts every request", async () => {
  const s = setup({}, {}, { accountId: "17841480800944273" });
  assert.equal((await syncInstagram(s.deps, s.client, "manual")).status, "SUCCESS");
  assert.ok(s.w.requests.every((q) => q.get("select_accounts") === "17841480800944273"));
  s.cleanup();
});

test("Meta's sign-in is not offered while Windsor.ai is the source", () => {
  const s = setup();
  assert.throws(() => startConnect(s.deps, s.client), /through Windsor.ai/);
  const view = connectionView(s.deps, s.client);
  assert.equal(view.provider, "windsor");
  assert.equal(view.setup.ready, true);
  s.cleanup();
});

test("server: Sync now works through Windsor.ai and the dashboard never sees the key", async () => {
  const s = setup();
  const app = createApp(s.store, (async () => { throw new Error("no model"); }) as Llm, async () => ({ ready: true, label: "test" }), { instagram: s.deps });
  await new Promise<void>((r) => app.listen(0, "127.0.0.1", r));
  const base = `http://127.0.0.1:${(app.address() as AddressInfo).port}`;
  try {
    const post = (body: unknown) => fetch(`${base}/api/clients/${s.client.id}/instagram`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
    assert.equal((await post({ action: "sync" })).status, 200);
    for (let i = 0; i < 200 && connectionView(s.deps, s.client).syncing; i++) await new Promise((r) => setTimeout(r, 5));
    assert.equal((await post({ action: "connect" })).status, 409);
    const state = await (await fetch(`${base}/api/clients/${s.client.id}`)).text();
    assert.ok(!state.includes(KEY));
    assert.equal(JSON.parse(state).connection.provider, "windsor");
    const growth = await (await fetch(`${base}/api/clients/${s.client.id}/growth?range=7`)).json() as any;
    assert.equal(growth.followers.current.count, 42);
    assert.equal(growth.content.length, 2);
    assert.ok(!JSON.stringify(growth).includes(KEY));
  } finally {
    app.close();
    s.cleanup();
  }
});
