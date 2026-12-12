import { DatabaseSync } from "node:sqlite";
import { randomUUID } from "node:crypto";
import type { AgentId } from "./agents.ts";
import type { VisualSet } from "./studio.ts";
import type { ReelVideo } from "./reel-video.ts";
import { InstagramStore, migrate, type Provider } from "./ig-store.ts";
import type { BrandBrain, CampaignBrief, Draft, ExternalAction, Metrics, PlanItem, SpecialistResult, TaskStatus } from "./domain.ts";

const SCHEMA = `
CREATE TABLE IF NOT EXISTS clients (
  id TEXT PRIMARY KEY, name TEXT NOT NULL, brain TEXT NOT NULL DEFAULT '{}', created_at TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS projects (
  id TEXT PRIMARY KEY, client_id TEXT NOT NULL REFERENCES clients(id), title TEXT NOT NULL,
  status TEXT NOT NULL, error TEXT, history TEXT NOT NULL DEFAULT '[]', container TEXT,
  input_tokens INTEGER NOT NULL DEFAULT 0, output_tokens INTEGER NOT NULL DEFAULT 0, created_at TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS chat (
  seq INTEGER PRIMARY KEY AUTOINCREMENT, client_id TEXT NOT NULL, project_id TEXT NOT NULL REFERENCES projects(id),
  role TEXT NOT NULL, text TEXT NOT NULL, at TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS campaigns (
  id TEXT PRIMARY KEY, client_id TEXT NOT NULL, project_id TEXT NOT NULL REFERENCES projects(id),
  brief TEXT NOT NULL, created_at TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS tasks (
  id TEXT PRIMARY KEY, client_id TEXT NOT NULL, project_id TEXT NOT NULL REFERENCES projects(id),
  agent TEXT NOT NULL, brief TEXT NOT NULL, status TEXT NOT NULL, result TEXT,
  created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS approvals (
  id TEXT PRIMARY KEY, client_id TEXT NOT NULL, task_id TEXT NOT NULL REFERENCES tasks(id),
  action TEXT NOT NULL, status TEXT NOT NULL, note TEXT, created_at TEXT NOT NULL, decided_at TEXT);
CREATE TABLE IF NOT EXISTS audit (
  seq INTEGER PRIMARY KEY AUTOINCREMENT, client_id TEXT NOT NULL, at TEXT NOT NULL,
  actor TEXT NOT NULL, event TEXT NOT NULL, detail TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS weeks (
  client_id TEXT NOT NULL, start TEXT NOT NULL, project_id TEXT NOT NULL REFERENCES projects(id),
  strategy TEXT, PRIMARY KEY (client_id, start));
CREATE TABLE IF NOT EXISTS content (
  id TEXT PRIMARY KEY, client_id TEXT NOT NULL, week TEXT NOT NULL, date TEXT NOT NULL, kind TEXT NOT NULL,
  status TEXT NOT NULL, plan TEXT NOT NULL, draft TEXT, feedback TEXT, review TEXT,
  permalink TEXT, published_on TEXT, metrics TEXT, UNIQUE (client_id, date, kind));
CREATE TABLE IF NOT EXISTS followers (
  client_id TEXT NOT NULL, date TEXT NOT NULL, count INTEGER NOT NULL, PRIMARY KEY (client_id, date));
CREATE TABLE IF NOT EXISTS reports (
  id TEXT PRIMARY KEY, client_id TEXT NOT NULL, project_id TEXT NOT NULL REFERENCES projects(id),
  text TEXT NOT NULL, created_at TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS discarded_weeks (
  seq INTEGER PRIMARY KEY AUTOINCREMENT, client_id TEXT NOT NULL, start TEXT NOT NULL, reason TEXT NOT NULL,
  strategy TEXT, items TEXT NOT NULL, at TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS visual_sets (
  id TEXT PRIMARY KEY, client_id TEXT NOT NULL, item_id TEXT NOT NULL, kind TEXT NOT NULL, format TEXT NOT NULL,
  planner TEXT NOT NULL, status TEXT NOT NULL, draft_hash TEXT NOT NULL, dir TEXT NOT NULL,
  slides TEXT NOT NULL DEFAULT '[]', progress TEXT, error TEXT, note TEXT, history TEXT NOT NULL DEFAULT '[]',
  created_at TEXT NOT NULL, decided_at TEXT);
CREATE INDEX IF NOT EXISTS visual_sets_item ON visual_sets (client_id, item_id);
CREATE TABLE IF NOT EXISTS reel_videos (
  id TEXT PRIMARY KEY, client_id TEXT NOT NULL, item_id TEXT NOT NULL, set_id TEXT NOT NULL REFERENCES visual_sets(id),
  status TEXT NOT NULL, data TEXT NOT NULL, created_at TEXT NOT NULL);
CREATE INDEX IF NOT EXISTS reel_videos_set ON reel_videos (client_id, set_id);
CREATE TRIGGER IF NOT EXISTS audit_no_update BEFORE UPDATE ON audit BEGIN SELECT RAISE(ABORT, 'audit log is append-only'); END;
CREATE TRIGGER IF NOT EXISTS audit_no_delete BEFORE DELETE ON audit BEGIN SELECT RAISE(ABORT, 'audit log is append-only'); END;
`;

export interface TaskBrief {
  campaign_id: string | null;
  objective: string;
  business_context: string;
  instructions: string;
  required_inputs: string;
  expected_output: string;
  priority: "high" | "medium" | "low";
  depends_on: string[];
  external_action: ExternalAction;
  quality_criteria: string[];
}
export interface Task {
  id: string;
  project_id: string;
  agent: AgentId;
  brief: TaskBrief;
  status: TaskStatus;
  result: SpecialistResult | null;
  created_at: string;
  updated_at: string;
}
export interface Project {
  id: string;
  title: string;
  status: "RUNNING" | "IDLE" | "FAILED";
  error: string | null;
  input_tokens: number;
  output_tokens: number;
  created_at: string;
}
export interface Approval {
  id: string;
  task_id: string;
  action: ExternalAction;
  status: "PENDING" | "APPROVED" | "REJECTED";
  note: string | null;
  created_at: string;
  decided_at: string | null;
}

export type ContentStatus = "PLANNED" | "DRAFTED" | "NEEDS_REVISION" | "AWAITING_APPROVAL" | "REJECTED" | "APPROVED" | "PUBLISHED";
export interface ContentItem {
  id: string;
  week: string;
  date: string;
  kind: "POST" | "REEL";
  status: ContentStatus;
  plan: PlanItem;
  draft: Draft | null;
  /** Why the next draft is needed: a brand check finding or your rejection note. */
  feedback: string | null;
  /** What the last brand check said. */
  review: string | null;
  permalink: string | null;
  published_on: string | null;
  metrics: Metrics | null;
}

const now = () => new Date().toISOString();
const newId = (prefix: string) => `${prefix}_${randomUUID().replaceAll("-", "").slice(0, 10)}`;
type Row = Record<string, any>;

export class NotFound extends Error {}
export class Conflict extends Error {}

export class Store {
  readonly db: DatabaseSync;

  constructor(path: string) {
    this.db = new DatabaseSync(path);
    this.db.exec("PRAGMA foreign_keys = ON;");
    this.db.exec(SCHEMA);
    migrate(this.db);
  }

  /** Work that was in flight when the app stopped is reported as failed, not left "running". */
  recoverInterrupted() {
    const t = now();
    const message = "The app stopped while this was running.";
    const result: SpecialistResult = { status: "FAILED", output: "", evidence: [], issues: [message], recommendations: [], next_action: "Run the task again." };
    const tasks = this.db.prepare("SELECT id, client_id FROM tasks WHERE status IN ('PENDING','IN_PROGRESS')").all() as Row[];
    for (const row of tasks) {
      this.db.prepare("UPDATE tasks SET status='FAILED', result=?, updated_at=? WHERE id=?").run(JSON.stringify(result), t, row.id);
      new ClientStore(this.db, row.client_id).audit("system", "task.interrupted", { task_id: row.id });
    }
    this.db.prepare("UPDATE projects SET status='FAILED', error=? WHERE status='RUNNING'").run(message);
    this.db.prepare("UPDATE visual_sets SET status='FAILED', error=?, progress=NULL WHERE status='GENERATING'").run(message);
    for (const row of this.db.prepare("SELECT id, data FROM reel_videos WHERE status='GENERATING'").all() as Row[]) {
      const data = { ...JSON.parse(row.data), progress: null, error: "The app stopped while this video was being made. Regenerate it." };
      this.db.prepare("UPDATE reel_videos SET status='FAILED', data=? WHERE id=?").run(JSON.stringify(data), row.id);
    }
    this.db.prepare("UPDATE instagram_sync_runs SET status='FAILED', finished_at=?, error='The app stopped during this sync.' WHERE status='RUNNING'").run(t);
  }

  listClients() {
    return this.db.prepare("SELECT id, name FROM clients ORDER BY name").all() as { id: string; name: string }[];
  }

  createClient(name: string, brain: BrandBrain = {}) {
    const id = newId("client");
    this.db.prepare("INSERT INTO clients (id, name, brain, created_at) VALUES (?,?,?,?)").run(id, name, JSON.stringify(brain), now());
    const client = new ClientStore(this.db, id);
    client.audit("user", "client.created", { name });
    return client;
  }

  /** The only way to reach client data: everything on the result is limited to that client. */
  client(id: string) {
    if (!this.db.prepare("SELECT 1 FROM clients WHERE id=?").get(id)) throw new NotFound("Client not found");
    return new ClientStore(this.db, id);
  }
}

export class ClientStore {
  private readonly db: DatabaseSync;
  readonly id: string;

  constructor(db: DatabaseSync, id: string) {
    this.db = db;
    this.id = id;
  }

  audit(actor: string, event: string, detail: object) {
    this.db.prepare("INSERT INTO audit (client_id, at, actor, event, detail) VALUES (?,?,?,?,?)").run(this.id, now(), actor, event, JSON.stringify(detail));
  }
  auditLog(limit = 200) {
    const rows = this.db.prepare("SELECT seq, at, actor, event, detail FROM audit WHERE client_id=? ORDER BY seq DESC LIMIT ?").all(this.id, limit) as Row[];
    return rows.map((r) => ({ ...r, detail: JSON.parse(r.detail) }));
  }

  brandBrain(): { name: string; brain: BrandBrain } {
    const row = this.db.prepare("SELECT name, brain FROM clients WHERE id=?").get(this.id) as Row;
    return { name: row.name, brain: JSON.parse(row.brain) };
  }
  updateBrain(changes: BrandBrain, actor: string) {
    const brain = { ...this.brandBrain().brain, ...changes };
    this.db.prepare("UPDATE clients SET brain=? WHERE id=?").run(JSON.stringify(brain), this.id);
    this.audit(actor, "brand_brain.updated", { changes });
  }

  createProject(title: string) {
    const id = newId("proj");
    this.db.prepare("INSERT INTO projects (id, client_id, title, status, created_at) VALUES (?,?,?,'IDLE',?)").run(id, this.id, title, now());
    this.audit("user", "project.created", { project_id: id, title });
    return id;
  }
  listProjects() {
    return this.db
      .prepare("SELECT id, title, status, error, input_tokens, output_tokens, created_at FROM projects WHERE client_id=? ORDER BY created_at DESC, rowid DESC")
      .all(this.id) as unknown as Project[];
  }
  /** Marks the project as running, or throws if it already is, so two loops never share one history. */
  startProject(id: string) {
    const done = this.db.prepare("UPDATE projects SET status='RUNNING', error=NULL WHERE id=? AND client_id=? AND status<>'RUNNING'").run(id, this.id);
    if (done.changes) return;
    if (this.listProjects().some((p) => p.id === id)) throw new Conflict("The CMO is still working on this project");
    throw new NotFound("Project not found");
  }
  finishProject(id: string, error: string | null) {
    this.db.prepare("UPDATE projects SET status=?, error=? WHERE id=? AND client_id=?").run(error ? "FAILED" : "IDLE", error, id, this.id);
    if (error) this.audit("system", "project.failed", { project_id: id, error });
  }
  history(id: string): { messages: any[]; container: string | null } {
    const row = this.db.prepare("SELECT history, container FROM projects WHERE id=? AND client_id=?").get(id, this.id) as Row | undefined;
    if (!row) throw new NotFound("Project not found");
    return { messages: JSON.parse(row.history), container: row.container };
  }
  saveHistory(id: string, messages: unknown[], container: string | null) {
    this.db.prepare("UPDATE projects SET history=?, container=? WHERE id=? AND client_id=?").run(JSON.stringify(messages), container, id, this.id);
  }
  addUsage(id: string, input: number, output: number) {
    this.db.prepare("UPDATE projects SET input_tokens=input_tokens+?, output_tokens=output_tokens+? WHERE id=? AND client_id=?").run(input, output, id, this.id);
  }

  addChat(projectId: string, role: "user" | "cmo", text: string) {
    this.db.prepare("INSERT INTO chat (client_id, project_id, role, text, at) VALUES (?,?,?,?,?)").run(this.id, projectId, role, text, now());
  }
  chat() {
    return this.db.prepare("SELECT seq, project_id, role, text, at FROM chat WHERE client_id=? ORDER BY seq").all(this.id);
  }

  createCampaign(projectId: string, brief: CampaignBrief) {
    const id = newId("camp");
    this.db.prepare("INSERT INTO campaigns (id, client_id, project_id, brief, created_at) VALUES (?,?,?,?,?)").run(id, this.id, projectId, JSON.stringify(brief), now());
    this.audit("cmo", "campaign.created", { campaign_id: id, name: brief.name });
    return id;
  }
  listCampaigns() {
    const rows = this.db.prepare("SELECT id, project_id, brief, created_at FROM campaigns WHERE client_id=? ORDER BY created_at").all(this.id) as Row[];
    return rows.map((r) => ({ ...r, brief: JSON.parse(r.brief) as CampaignBrief })) as { id: string; project_id: string; brief: CampaignBrief; created_at: string }[];
  }

  createTask(projectId: string, agent: AgentId, brief: TaskBrief) {
    const id = newId("task");
    const t = now();
    this.db.prepare("INSERT INTO tasks (id, client_id, project_id, agent, brief, status, created_at, updated_at) VALUES (?,?,?,?,?,'PENDING',?,?)")
      .run(id, this.id, projectId, agent, JSON.stringify(brief), t, t);
    this.audit("cmo", "task.assigned", { task_id: id, agent, objective: brief.objective });
    return id;
  }
  setTask(id: string, status: TaskStatus, actor: string, result?: SpecialistResult) {
    this.db.prepare("UPDATE tasks SET status=?, result=COALESCE(?, result), updated_at=? WHERE id=? AND client_id=?")
      .run(status, result ? JSON.stringify(result) : null, now(), id, this.id);
    this.audit(actor, "task.status", { task_id: id, status, ...(result?.issues.length ? { issues: result.issues } : {}) });
  }
  private toTask(r: Row) {
    return { ...r, brief: JSON.parse(r.brief), result: r.result ? JSON.parse(r.result) : null } as Task;
  }
  task(id: string) {
    const row = this.db.prepare("SELECT * FROM tasks WHERE id=? AND client_id=?").get(id, this.id) as Row | undefined;
    return row ? this.toTask(row) : null;
  }
  listTasks(projectId?: string) {
    const rows = this.db.prepare("SELECT * FROM tasks WHERE client_id=? AND (? IS NULL OR project_id=?) ORDER BY created_at, rowid")
      .all(this.id, projectId ?? null, projectId ?? null) as Row[];
    return rows.map((r) => this.toTask(r));
  }

  requestApproval(taskId: string, action: ExternalAction) {
    const id = newId("appr");
    this.db.prepare("INSERT INTO approvals (id, client_id, task_id, action, status, created_at) VALUES (?,?,?,?,'PENDING',?)").run(id, this.id, taskId, action, now());
    this.audit("system", "approval.requested", { approval_id: id, task_id: taskId, action });
    return id;
  }
  listApprovals() {
    return this.db.prepare("SELECT id, task_id, action, status, note, created_at, decided_at FROM approvals WHERE client_id=? ORDER BY created_at DESC, rowid DESC")
      .all(this.id) as unknown as Approval[];
  }
  /** Called only from the dashboard's approval route. No agent tool reaches it. */
  decideApproval(id: string, decision: "APPROVED" | "REJECTED", note: string) {
    const approval = this.listApprovals().find((a) => a.id === id);
    if (!approval) throw new NotFound("Approval not found");
    if (approval.status !== "PENDING") throw new Conflict("This was already decided");
    this.db.prepare("UPDATE approvals SET status=?, note=?, decided_at=? WHERE id=? AND client_id=?").run(decision, note || null, now(), id, this.id);
    this.audit("user", "approval.decided", { approval_id: id, task_id: approval.task_id, action: approval.action, decision, note, executed: false });
    this.setTask(approval.task_id, decision === "APPROVED" ? "COMPLETED" : "NEEDS_REVISION", "user");
  }

  week(start: string) {
    const row = this.db.prepare("SELECT start, project_id, strategy FROM weeks WHERE client_id=? AND start=?").get(this.id, start) as Row | undefined;
    return (row ?? null) as { start: string; project_id: string; strategy: string | null } | null;
  }
  listWeeks() {
    return this.db.prepare("SELECT start, project_id, strategy FROM weeks WHERE client_id=? ORDER BY start DESC").all(this.id) as unknown as { start: string; project_id: string; strategy: string | null }[];
  }
  createWeek(start: string) {
    const projectId = this.createProject(`Instagram week from ${start}`);
    this.db.prepare("INSERT INTO weeks (client_id, start, project_id) VALUES (?,?,?)").run(this.id, start, projectId);
  }
  /** Saves the strategy and all its items together, so a week is either planned or not. */
  planWeek(start: string, strategy: string, items: { date: string; kind: ContentItem["kind"]; plan: PlanItem }[]) {
    this.db.exec("BEGIN");
    try {
      this.db.prepare("UPDATE weeks SET strategy=? WHERE client_id=? AND start=?").run(strategy, this.id, start);
      const insert = this.db.prepare("INSERT INTO content (id, client_id, week, date, kind, status, plan) VALUES (?,?,?,?,?,'PLANNED',?)");
      for (const i of items) insert.run(newId("item"), this.id, start, i.date, i.kind, JSON.stringify(i.plan));
      this.audit("system", "instagram.week_planned", { start, items: items.length });
      this.db.exec("COMMIT");
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }
  /** Takes a week out of the queue so it can be planned again. The old plan and drafts are kept. */
  discardWeek(start: string, reason: string) {
    const week = this.week(start);
    if (!week) throw new NotFound("Week not found");
    if (this.listProjects().some((p) => p.id === week.project_id && p.status === "RUNNING")) throw new Conflict("The agents are still working on this week");
    const items = this.listContent(start);
    if (items.some((i) => i.status === "APPROVED" || i.status === "PUBLISHED")) throw new Conflict("This week has approved or published items, so it cannot be discarded. Reject single items instead.");
    this.db.exec("BEGIN");
    try {
      this.db.prepare("INSERT INTO discarded_weeks (client_id, start, reason, strategy, items, at) VALUES (?,?,?,?,?,?)").run(this.id, start, reason, week.strategy, JSON.stringify(items), now());
      this.db.prepare("DELETE FROM content WHERE client_id=? AND week=?").run(this.id, start);
      this.db.prepare("DELETE FROM weeks WHERE client_id=? AND start=?").run(this.id, start);
      this.audit("user", "instagram.week_discarded", { start, reason, items: items.length });
      this.db.exec("COMMIT");
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }
  discardedWeeks() {
    const rows = this.db.prepare("SELECT start, reason, items FROM discarded_weeks WHERE client_id=? ORDER BY seq DESC LIMIT 4").all(this.id) as Row[];
    return rows.map((r) => ({ start: r.start as string, reason: r.reason as string, topics: (JSON.parse(r.items) as ContentItem[]).map((i) => i.plan.topic) }));
  }
  listContent(week?: string): ContentItem[] {
    const rows = this.db.prepare("SELECT * FROM content WHERE client_id=? AND (? IS NULL OR week=?) ORDER BY date, kind").all(this.id, week ?? null, week ?? null) as Row[];
    const json = (v: string | null) => (v ? JSON.parse(v) : null);
    return rows.map(({ client_id: _, ...r }) => ({ ...r, plan: json(r.plan), draft: json(r.draft), metrics: json(r.metrics) }) as ContentItem);
  }
  contentItem(id: string) {
    const item = this.listContent().find((i) => i.id === id);
    if (!item) throw new NotFound("Content not found");
    return item;
  }
  updateContent(id: string, actor: string, event: string, changes: Partial<Omit<ContentItem, "id" | "week" | "date" | "kind" | "plan">>) {
    const next = { ...this.contentItem(id), ...changes };
    const json = (v: unknown) => (v ? JSON.stringify(v) : null);
    this.db.prepare("UPDATE content SET status=?, draft=?, feedback=?, review=?, permalink=?, published_on=?, metrics=? WHERE id=? AND client_id=?")
      .run(next.status, json(next.draft), next.feedback, next.review, next.permalink, next.published_on, json(next.metrics), id, this.id);
    this.audit(actor, event, { item_id: id, ...changes });
  }

  /** Instagram's own count for the client and its database: read through here only. */
  instagram(provider: Provider = "meta") {
    return new InstagramStore(this.db, this.id, (actor, event, detail) => this.audit(actor, event, detail), provider);
  }

  recordFollowers(date: string, count: number) {
    const synced = this.db.prepare("SELECT 1 FROM followers WHERE client_id=? AND date=? AND source='instagram'").get(this.id, date);
    if (synced) throw new Conflict("Instagram already gave the follower count for this day, so it cannot be changed by hand.");
    this.db.prepare("INSERT INTO followers (client_id, date, count, source) VALUES (?,?,?,'manual') ON CONFLICT DO UPDATE SET count=excluded.count").run(this.id, date, count);
    this.audit("user", "instagram.followers_recorded", { date, count });
  }
  followers() {
    return this.db.prepare("SELECT date, count, source FROM followers WHERE client_id=? ORDER BY date").all(this.id) as unknown as { date: string; count: number; source: "manual" | "instagram" }[];
  }
  addReport(projectId: string, text: string, extra?: { period_start: string; period_end: string; data: unknown; status: "DRAFT" | "SAVED" }) {
    const id = newId("rep");
    this.db.prepare("INSERT INTO reports (id, client_id, project_id, text, created_at, period_start, period_end, data, status) VALUES (?,?,?,?,?,?,?,?,?)")
      .run(id, this.id, projectId, text, now(), extra?.period_start ?? null, extra?.period_end ?? null, extra ? JSON.stringify(extra.data) : null, extra?.status ?? "SAVED");
    return id;
  }
  listReports() {
    const rows = this.db.prepare("SELECT id, project_id, text, created_at, period_start, period_end, data, status, fed_at FROM reports WHERE client_id=? ORDER BY created_at DESC, rowid DESC").all(this.id) as Row[];
    return rows.map((r) => ({ ...r, data: r.data ? JSON.parse(r.data) : null })) as { id: string; project_id: string; text: string; created_at: string; period_start: string | null; period_end: string | null; data: any; status: "DRAFT" | "SAVED"; fed_at: string | null }[];
  }
  updateReport(id: string, changes: { status?: "DRAFT" | "SAVED"; fed_at?: string }) {
    if (!this.listReports().some((r) => r.id === id)) throw new NotFound("Report not found");
    if (changes.status) this.db.prepare("UPDATE reports SET status=? WHERE id=? AND client_id=?").run(changes.status, id, this.id);
    if (changes.fed_at) this.db.prepare("UPDATE reports SET fed_at=? WHERE id=? AND client_id=?").run(changes.fed_at, id, this.id);
    this.audit("user", "report.updated", { report_id: id, ...changes });
  }

  createVisualSet(set: Omit<VisualSet, "id" | "created_at" | "decided_at" | "slides" | "progress" | "error" | "note" | "history" | "status">) {
    const id = newId("vis");
    this.db.prepare("INSERT INTO visual_sets (id, client_id, item_id, kind, format, planner, status, draft_hash, dir, created_at) VALUES (?,?,?,?,?,?,'GENERATING',?,?,?)")
      .run(id, this.id, set.item_id, set.kind, set.format, set.planner, set.draft_hash, set.dir, now());
    this.audit("user", "visuals.requested", { set_id: id, item_id: set.item_id, format: set.format, planner: set.planner });
    return id;
  }
  private toVisualSet(r: Row): VisualSet {
    const { client_id: _, ...rest } = r;
    return { ...rest, slides: JSON.parse(r.slides), progress: r.progress ? JSON.parse(r.progress) : null, history: JSON.parse(r.history) } as VisualSet;
  }
  visualSet(id: string) {
    const row = this.db.prepare("SELECT * FROM visual_sets WHERE id=? AND client_id=?").get(id, this.id) as Row | undefined;
    if (!row) throw new NotFound("Visual set not found");
    return this.toVisualSet(row);
  }
  listVisualSets(itemId?: string): VisualSet[] {
    const rows = this.db.prepare("SELECT * FROM visual_sets WHERE client_id=? AND (? IS NULL OR item_id=?) ORDER BY created_at DESC, rowid DESC").all(this.id, itemId ?? null, itemId ?? null) as Row[];
    return rows.map((r) => this.toVisualSet(r));
  }
  createReelVideo(v: Pick<ReelVideo, "item_id" | "set_id" | "dir" | "options" | "scenes" | "draft_hash" | "frames_key">) {
    const id = newId("vid");
    const data: Omit<ReelVideo, "id" | "item_id" | "set_id" | "status" | "created_at"> = {
      dir: v.dir, options: v.options, voice: null, scenes: v.scenes, seconds: null, revision: 1, qa: [], review: null, notes: [],
      progress: { step: "Waiting for the renderer", done: 0, total: 1, scene: null }, error: null, note: null,
      draft_hash: v.draft_hash, frames_key: v.frames_key, history: [], decided_at: null,
    };
    this.db.prepare("INSERT INTO reel_videos (id, client_id, item_id, set_id, status, data, created_at) VALUES (?,?,?,?,'GENERATING',?,?)").run(id, this.id, v.item_id, v.set_id, JSON.stringify(data), now());
    this.audit("user", "video.requested", { video_id: id, item_id: v.item_id, set_id: v.set_id, options: v.options });
    return id;
  }
  private toReelVideo(r: Row): ReelVideo {
    return { ...JSON.parse(r.data), id: r.id, item_id: r.item_id, set_id: r.set_id, status: r.status, created_at: r.created_at } as ReelVideo;
  }
  reelVideo(id: string): ReelVideo {
    const row = this.db.prepare("SELECT * FROM reel_videos WHERE id=? AND client_id=?").get(id, this.id) as Row | undefined;
    if (!row) throw new NotFound("Video not found");
    return this.toReelVideo(row);
  }
  listReelVideos(setId?: string): ReelVideo[] {
    const rows = this.db.prepare("SELECT * FROM reel_videos WHERE client_id=? AND (? IS NULL OR set_id=?) ORDER BY created_at DESC, rowid DESC").all(this.id, setId ?? null, setId ?? null) as Row[];
    return rows.map((r) => this.toReelVideo(r));
  }
  /** Saves changes to a video. With `event`, also appends to its own history and the audit log. */
  updateReelVideo(id: string, changes: Partial<Omit<ReelVideo, "id" | "item_id" | "set_id" | "created_at" | "history">>, event?: { actor: string; name: string; detail?: object }) {
    const { id: _, item_id, set_id: __, status, created_at: ___, ...data } = { ...this.reelVideo(id), ...changes };
    if (event) data.history = [...data.history, { at: now(), actor: event.actor, event: event.name, ...event.detail }];
    this.db.prepare("UPDATE reel_videos SET status=?, data=? WHERE id=? AND client_id=?").run(status, JSON.stringify(data), id, this.id);
    if (event) this.audit(event.actor, event.name, { video_id: id, item_id, ...event.detail });
  }
  /** Saves changes to a set. With `event`, also appends to the set's own history and the audit log. */
  updateVisualSet(id: string, changes: Partial<Pick<VisualSet, "status" | "slides" | "progress" | "error" | "note" | "decided_at">>, event?: { actor: string; name: string; detail?: object }) {
    const next = { ...this.visualSet(id), ...changes };
    if (event) next.history = [...next.history, { at: now(), actor: event.actor, event: event.name, ...event.detail }];
    this.db.prepare("UPDATE visual_sets SET status=?, slides=?, progress=?, error=?, note=?, decided_at=?, history=? WHERE id=? AND client_id=?")
      .run(next.status, JSON.stringify(next.slides), next.progress ? JSON.stringify(next.progress) : null, next.error, next.note, next.decided_at, JSON.stringify(next.history), id, this.id);
    if (event) this.audit(event.actor, event.name, { set_id: id, item_id: next.item_id, ...event.detail });
  }
}
