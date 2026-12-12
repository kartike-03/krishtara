import type { DatabaseSync } from "node:sqlite";
import { randomUUID } from "node:crypto";

/**
 * Storage for the Instagram connection, synced insights, experiments and recommendations.
 * Follower snapshots use the existing `followers` table; weekly reports use `reports`.
 * Every statement is limited to one client.
 */
const TABLES = `
CREATE TABLE IF NOT EXISTS instagram_connections (
  client_id TEXT PRIMARY KEY, ig_user_id TEXT, username TEXT, name TEXT, account_type TEXT, profile_picture TEXT,
  token TEXT, token_expires_at TEXT, token_refreshed_at TEXT, scopes TEXT NOT NULL DEFAULT '[]',
  status TEXT NOT NULL, last_error TEXT, connected_at TEXT, baseline_date TEXT,
  followers INTEGER, follows INTEGER, media_count INTEGER,
  unsupported TEXT NOT NULL DEFAULT '[]', rate_limited_until TEXT, updated_at TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS instagram_oauth_states (
  state_hash TEXT PRIMARY KEY, client_id TEXT NOT NULL, nonce_hash TEXT NOT NULL, created_at TEXT NOT NULL, used_at TEXT);
CREATE TABLE IF NOT EXISTS instagram_account_insights (
  client_id TEXT NOT NULL, date TEXT NOT NULL, span TEXT NOT NULL, metric TEXT NOT NULL, value REAL, fetched_at TEXT NOT NULL,
  PRIMARY KEY (client_id, date, span, metric));
CREATE TABLE IF NOT EXISTS instagram_media (
  client_id TEXT NOT NULL, id TEXT NOT NULL, caption TEXT, media_type TEXT NOT NULL, media_product_type TEXT,
  permalink TEXT, shortcode TEXT, timestamp TEXT NOT NULL, like_count INTEGER, comments_count INTEGER,
  thumb INTEGER NOT NULL DEFAULT 0, content_item_id TEXT, first_seen TEXT NOT NULL, last_synced TEXT NOT NULL, insights_synced_at TEXT,
  PRIMARY KEY (client_id, id));
CREATE TABLE IF NOT EXISTS instagram_media_insights (
  client_id TEXT NOT NULL, media_id TEXT NOT NULL, date TEXT NOT NULL, metric TEXT NOT NULL, value REAL,
  PRIMARY KEY (client_id, media_id, date, metric));
CREATE TABLE IF NOT EXISTS instagram_sync_runs (
  id TEXT PRIMARY KEY, client_id TEXT NOT NULL, trigger TEXT NOT NULL, started_at TEXT NOT NULL, finished_at TEXT,
  status TEXT NOT NULL, calls INTEGER NOT NULL DEFAULT 0, error TEXT, details TEXT NOT NULL DEFAULT '{}');
CREATE TABLE IF NOT EXISTS growth_experiments (
  id TEXT PRIMARY KEY, client_id TEXT NOT NULL, name TEXT NOT NULL, hypothesis TEXT NOT NULL, variable TEXT NOT NULL,
  success_metric TEXT NOT NULL, variants TEXT NOT NULL, start_date TEXT NOT NULL, end_date TEXT NOT NULL,
  status TEXT NOT NULL, conclusion TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS growth_recommendations (
  id TEXT PRIMARY KEY, client_id TEXT NOT NULL, report_id TEXT NOT NULL, text TEXT NOT NULL, major INTEGER NOT NULL,
  status TEXT NOT NULL, decided_at TEXT, created_at TEXT NOT NULL);
`;

/** Adds columns to existing tables only when missing, so old databases upgrade in place. */
export function migrate(db: DatabaseSync) {
  db.exec(TABLES);
  const add = (table: string, column: string, definition: string) => {
    const columns = (db.prepare(`PRAGMA table_info(${table})`).all() as { name: string }[]).map((c) => c.name);
    if (!columns.includes(column)) db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${definition}`);
  };
  add("followers", "source", "TEXT NOT NULL DEFAULT 'manual'");
  add("followers", "follows", "INTEGER");
  add("followers", "media_count", "INTEGER");
  add("followers", "synced_at", "TEXT");
  add("reports", "period_start", "TEXT");
  add("reports", "period_end", "TEXT");
  add("reports", "data", "TEXT");
  add("reports", "status", "TEXT NOT NULL DEFAULT 'SAVED'");
  add("reports", "fed_at", "TEXT");
  // Where each Instagram number came from: 'windsor' (Windsor.ai) or 'meta' (Meta's API). Old rows keep NULL.
  for (const table of ["followers", "instagram_connections", "instagram_account_insights", "instagram_media", "instagram_media_insights", "instagram_sync_runs"]) add(table, "provider", "TEXT");
}
export type Provider = "windsor" | "meta";

export type ConnectionStatus = "CONNECTED" | "EXPIRED" | "ERROR" | "DISCONNECTED";
export interface ConnectionRow {
  ig_user_id: string | null; username: string | null; name: string | null; account_type: string | null; profile_picture: string | null;
  token: string | null; token_expires_at: string | null; token_refreshed_at: string | null; scopes: string[];
  status: ConnectionStatus; last_error: string | null; connected_at: string | null; baseline_date: string | null;
  followers: number | null; follows: number | null; media_count: number | null; unsupported: string[]; rate_limited_until: string | null; updated_at: string;
  provider: Provider | null;
}
export interface MediaRow {
  id: string; caption: string | null; media_type: string; media_product_type: string | null; permalink: string | null; shortcode: string | null;
  timestamp: string; like_count: number | null; comments_count: number | null; thumb: number; content_item_id: string | null; first_seen: string; last_synced: string; insights_synced_at: string | null;
}
export interface SyncRun { id: string; trigger: string; started_at: string; finished_at: string | null; status: string; calls: number; error: string | null; details: Record<string, unknown> }
export interface Variant { name: string; media_ids: string[] }
export interface Experiment { id: string; name: string; hypothesis: string; variable: string; success_metric: string; variants: Variant[]; start_date: string; end_date: string; status: "RUNNING" | "CONCLUDED"; conclusion: string | null; created_at: string; updated_at: string }
export interface Recommendation { id: string; report_id: string; text: string; major: boolean; status: "OPEN" | "ACCEPTED" | "DISMISSED"; decided_at: string | null; created_at: string }

const now = () => new Date().toISOString();
const newId = (prefix: string) => `${prefix}_${randomUUID().replaceAll("-", "").slice(0, 10)}`;
type Row = Record<string, any>;

export class InstagramStore {
  private readonly db: DatabaseSync;
  readonly clientId: string;
  private readonly audit: (actor: string, event: string, detail: object) => void;
  /** Written on every row this store saves. */
  readonly provider: Provider;
  constructor(db: DatabaseSync, clientId: string, audit: (actor: string, event: string, detail: object) => void, provider: Provider = "meta") {
    this.db = db;
    this.clientId = clientId;
    this.audit = audit;
    this.provider = provider;
  }

  connection(): ConnectionRow | null {
    const r = this.db.prepare("SELECT * FROM instagram_connections WHERE client_id=?").get(this.clientId) as Row | undefined;
    if (!r) return null;
    const { client_id: _, ...rest } = r;
    return { ...rest, scopes: JSON.parse(r.scopes), unsupported: JSON.parse(r.unsupported) } as ConnectionRow;
  }
  saveConnection(changes: Partial<ConnectionRow>) {
    const current = this.connection();
    const next = { ...(current ?? { ig_user_id: null, username: null, name: null, account_type: null, profile_picture: null, token: null, token_expires_at: null, token_refreshed_at: null, scopes: [], status: "DISCONNECTED", last_error: null, connected_at: null, baseline_date: null, followers: null, follows: null, media_count: null, unsupported: [], rate_limited_until: null, provider: null }), ...changes, updated_at: now() } as ConnectionRow;
    this.db.prepare(`INSERT INTO instagram_connections (client_id, ig_user_id, username, name, account_type, profile_picture, token, token_expires_at, token_refreshed_at, scopes, status, last_error, connected_at, baseline_date, followers, follows, media_count, unsupported, rate_limited_until, updated_at, provider)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT(client_id) DO UPDATE SET ig_user_id=excluded.ig_user_id, username=excluded.username, name=excluded.name, account_type=excluded.account_type,
      profile_picture=excluded.profile_picture, token=excluded.token, token_expires_at=excluded.token_expires_at, token_refreshed_at=excluded.token_refreshed_at, scopes=excluded.scopes, status=excluded.status,
      last_error=excluded.last_error, connected_at=excluded.connected_at, baseline_date=excluded.baseline_date, followers=excluded.followers, follows=excluded.follows, media_count=excluded.media_count,
      unsupported=excluded.unsupported, rate_limited_until=excluded.rate_limited_until, updated_at=excluded.updated_at, provider=excluded.provider`)
      .run(this.clientId, next.ig_user_id, next.username, next.name, next.account_type, next.profile_picture, next.token, next.token_expires_at, next.token_refreshed_at, JSON.stringify(next.scopes), next.status, next.last_error, next.connected_at, next.baseline_date, next.followers, next.follows, next.media_count, JSON.stringify(next.unsupported), next.rate_limited_until, next.updated_at, next.provider ?? null);
  }

  createState(stateHash: string, nonceHash: string) {
    this.db.prepare("DELETE FROM instagram_oauth_states WHERE created_at < ?").run(new Date(Date.now() - 86_400_000).toISOString());
    this.db.prepare("INSERT INTO instagram_oauth_states (state_hash, client_id, nonce_hash, created_at) VALUES (?,?,?,?)").run(stateHash, this.clientId, nonceHash, now());
  }

  /** Today's follower count from Instagram. Replaces a hand-entered count for the same day. */
  snapshot(date: string, followers: number, follows: number | null, media: number | null) {
    this.db.prepare(`INSERT INTO followers (client_id, date, count, source, follows, media_count, synced_at, provider) VALUES (?,?,?,'instagram',?,?,?,?)
      ON CONFLICT DO UPDATE SET count=excluded.count, source='instagram', follows=excluded.follows, media_count=excluded.media_count, synced_at=excluded.synced_at, provider=excluded.provider`).run(this.clientId, date, followers, follows, media, now(), this.provider);
  }

  putAccountInsights(date: string, span: "day" | "7d" | "30d", values: Record<string, number | null>) {
    const put = this.db.prepare("INSERT INTO instagram_account_insights (client_id, date, span, metric, value, fetched_at, provider) VALUES (?,?,?,?,?,?,?) ON CONFLICT DO UPDATE SET value=excluded.value, fetched_at=excluded.fetched_at, provider=excluded.provider");
    for (const [metric, value] of Object.entries(values)) put.run(this.clientId, date, span, metric, value, now(), this.provider);
  }
  accountInsights(span: "day" | "7d" | "30d", start = "0000", end = "9999") {
    return this.db.prepare("SELECT date, metric, value FROM instagram_account_insights WHERE client_id=? AND span=? AND date>=? AND date<=? ORDER BY date").all(this.clientId, span, start, end) as { date: string; metric: string; value: number | null }[];
  }
  accountDays() {
    return (this.db.prepare("SELECT DISTINCT date FROM instagram_account_insights WHERE client_id=? AND span='day' ORDER BY date").all(this.clientId) as { date: string }[]).map((r) => r.date);
  }

  upsertMedia(m: Omit<MediaRow, "first_seen" | "last_synced" | "insights_synced_at" | "thumb" | "content_item_id">) {
    const t = now();
    this.db.prepare(`INSERT INTO instagram_media (client_id, id, caption, media_type, media_product_type, permalink, shortcode, timestamp, like_count, comments_count, first_seen, last_synced, provider)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT DO UPDATE SET provider=excluded.provider, caption=excluded.caption, media_type=excluded.media_type, media_product_type=excluded.media_product_type, permalink=excluded.permalink,
      shortcode=excluded.shortcode, like_count=excluded.like_count, comments_count=excluded.comments_count, last_synced=excluded.last_synced`)
      .run(this.clientId, m.id, m.caption, m.media_type, m.media_product_type, m.permalink, m.shortcode, m.timestamp, m.like_count, m.comments_count, t, t, this.provider);
  }
  updateMedia(id: string, changes: Partial<Pick<MediaRow, "thumb" | "content_item_id" | "insights_synced_at">>) {
    for (const [k, v] of Object.entries(changes)) {
      if (!["thumb", "content_item_id", "insights_synced_at"].includes(k)) continue;
      this.db.prepare(`UPDATE instagram_media SET ${k}=? WHERE client_id=? AND id=?`).run(v as any, this.clientId, id);
    }
  }
  media(): MediaRow[] {
    return this.db.prepare("SELECT * FROM instagram_media WHERE client_id=? ORDER BY timestamp DESC").all(this.clientId).map(({ client_id: _, ...r }: Row) => r as MediaRow);
  }

  putMediaInsights(mediaId: string, date: string, values: Record<string, number | null>) {
    const put = this.db.prepare("INSERT INTO instagram_media_insights (client_id, media_id, date, metric, value, provider) VALUES (?,?,?,?,?,?) ON CONFLICT DO UPDATE SET value=excluded.value, provider=excluded.provider");
    for (const [metric, value] of Object.entries(values)) put.run(this.clientId, mediaId, date, metric, value, this.provider);
  }
  /** The newest value of every metric, per media. */
  latestMediaInsights(): Map<string, Record<string, number | null>> {
    const rows = this.db.prepare(`SELECT i.media_id, i.metric, i.value FROM instagram_media_insights i JOIN
      (SELECT media_id, MAX(date) AS date FROM instagram_media_insights WHERE client_id=? GROUP BY media_id) l ON l.media_id=i.media_id AND l.date=i.date WHERE i.client_id=?`).all(this.clientId, this.clientId) as Row[];
    const out = new Map<string, Record<string, number | null>>();
    for (const r of rows) out.set(r.media_id, { ...out.get(r.media_id), [r.metric]: r.value });
    return out;
  }
  mediaHistory(mediaId: string) {
    return this.db.prepare("SELECT date, metric, value FROM instagram_media_insights WHERE client_id=? AND media_id=? ORDER BY date").all(this.clientId, mediaId) as { date: string; metric: string; value: number | null }[];
  }

  startRun(trigger: string) {
    const id = newId("sync");
    this.db.prepare("INSERT INTO instagram_sync_runs (id, client_id, trigger, started_at, status, provider) VALUES (?,?,?,?,'RUNNING',?)").run(id, this.clientId, trigger, now(), this.provider);
    return id;
  }
  finishRun(id: string, status: string, calls: number, error: string | null, details: object) {
    this.db.prepare("UPDATE instagram_sync_runs SET finished_at=?, status=?, calls=?, error=?, details=? WHERE id=? AND client_id=?").run(now(), status, calls, error, JSON.stringify(details), id, this.clientId);
    this.audit("system", "instagram.synced", { run_id: id, status, calls, ...(error ? { error } : {}) });
  }
  runs(limit = 20): SyncRun[] {
    return (this.db.prepare("SELECT * FROM instagram_sync_runs WHERE client_id=? ORDER BY started_at DESC, rowid DESC LIMIT ?").all(this.clientId, limit) as Row[]).map(({ client_id: _, ...r }) => ({ ...r, details: JSON.parse(r.details) }) as SyncRun);
  }
  lastSuccess(): SyncRun | null {
    const r = this.db.prepare("SELECT * FROM instagram_sync_runs WHERE client_id=? AND status IN ('SUCCESS','PARTIAL') ORDER BY finished_at DESC LIMIT 1").get(this.clientId) as Row | undefined;
    return r ? ({ ...r, details: JSON.parse(r.details) } as SyncRun) : null;
  }
  /** Runs still marked RUNNING when the app stopped. */
  failInterrupted() {
    this.db.prepare("UPDATE instagram_sync_runs SET status='FAILED', finished_at=?, error='The app stopped during this sync.' WHERE client_id=? AND status='RUNNING'").run(now(), this.clientId);
  }

  createExperiment(e: Omit<Experiment, "id" | "status" | "conclusion" | "created_at" | "updated_at">) {
    const id = newId("exp");
    this.db.prepare("INSERT INTO growth_experiments (id, client_id, name, hypothesis, variable, success_metric, variants, start_date, end_date, status, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?,?,'RUNNING',?,?)")
      .run(id, this.clientId, e.name, e.hypothesis, e.variable, e.success_metric, JSON.stringify(e.variants), e.start_date, e.end_date, now(), now());
    this.audit("user", "experiment.created", { experiment_id: id, name: e.name });
    return id;
  }
  experiments(): Experiment[] {
    return (this.db.prepare("SELECT * FROM growth_experiments WHERE client_id=? ORDER BY created_at DESC, rowid DESC").all(this.clientId) as Row[]).map(({ client_id: _, ...r }) => ({ ...r, variants: JSON.parse(r.variants) }) as Experiment);
  }
  updateExperiment(id: string, changes: Partial<Pick<Experiment, "variants" | "status" | "conclusion" | "end_date">>) {
    const e = this.experiments().find((x) => x.id === id);
    if (!e) return false;
    const next = { ...e, ...changes };
    this.db.prepare("UPDATE growth_experiments SET variants=?, status=?, conclusion=?, end_date=?, updated_at=? WHERE id=? AND client_id=?").run(JSON.stringify(next.variants), next.status, next.conclusion, next.end_date, now(), id, this.clientId);
    this.audit("user", "experiment.updated", { experiment_id: id, ...changes });
    return true;
  }
  deleteExperiment(id: string) {
    this.db.prepare("DELETE FROM growth_experiments WHERE id=? AND client_id=?").run(id, this.clientId);
    this.audit("user", "experiment.deleted", { experiment_id: id });
  }

  addRecommendations(reportId: string, items: { text: string; major: boolean }[]) {
    const put = this.db.prepare("INSERT INTO growth_recommendations (id, client_id, report_id, text, major, status, created_at) VALUES (?,?,?,?,?,'OPEN',?)");
    for (const i of items) put.run(newId("rec"), this.clientId, reportId, i.text, i.major ? 1 : 0, now());
  }
  recommendations(reportId?: string): Recommendation[] {
    return (this.db.prepare("SELECT * FROM growth_recommendations WHERE client_id=? AND (? IS NULL OR report_id=?) ORDER BY created_at, rowid").all(this.clientId, reportId ?? null, reportId ?? null) as Row[])
      .map(({ client_id: _, ...r }) => ({ ...r, major: !!r.major }) as Recommendation);
  }
  decideRecommendation(id: string, status: "ACCEPTED" | "DISMISSED") {
    this.db.prepare("UPDATE growth_recommendations SET status=?, decided_at=? WHERE id=? AND client_id=?").run(status, now(), id, this.clientId);
    this.audit("user", "recommendation.decided", { recommendation_id: id, status });
  }
}

/** OAuth states are looked up before the client is known, so this works across clients. */
export function takeState(db: DatabaseSync, stateHash: string): { client_id: string; nonce_hash: string; created_at: string; used_at: string | null } | null {
  const row = db.prepare("SELECT client_id, nonce_hash, created_at, used_at FROM instagram_oauth_states WHERE state_hash=?").get(stateHash) as Row | undefined;
  if (!row) return null;
  db.prepare("UPDATE instagram_oauth_states SET used_at=? WHERE state_hash=? AND used_at IS NULL").run(now(), stateHash);
  return row as any;
}
