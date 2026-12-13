import { createReadStream, existsSync, mkdirSync, readFileSync, statSync } from "node:fs";
import { createServer, type IncomingMessage } from "node:http";
import { createServer as createHttpsServer } from "node:https";
import { igConfig } from "./instagram-api.ts";
import { windsorConfig } from "./windsor-api.ts";
import { tokenKey } from "./secrets.ts";
import { startScheduler } from "./ig-sync.ts";
import { fileURLToPath } from "node:url";
import { z } from "zod";
import { AGENTS } from "./agents.ts";
import { runCmo } from "./cmo.ts";
import { BRAND_BRAIN_FIELDS, BrandBrainInput } from "./domain.ts";
import { claudeCodeLlm, claudeCodeStatus } from "./claude-code.ts";
import { ContentAction, CHECKLIST, actOnContent, instagramState, runWeek, startWeek } from "./instagram.ts";
import { ExperimentInput, feedToStrategist, growthView, mediaDetail, RangeQuery, runReport, startReport } from "./growth.ts";
import { COOKIE, completeConnect, connectionView, disconnect, imagePath, startConnect, syncInstagram, type IgDeps } from "./ig-sync.ts";
import { createApiLlm, type Llm } from "./llm.ts";
import { Conflict, NotFound, Store } from "./store.ts";
import { draftPreview, palette, templateGallery } from "./visual.ts";
import type { Renderer } from "./render.ts";
import { decideVideo, exportVideoZip, listMusic, makeWeekReels, regenerateScene, runVideo, SceneEdit, startVideo, VideoOptions, videoFile, videoReady, videoState, type VideoDeps } from "./reel-video.ts";
import { cancelRender, createProduction, decideProduction, editProduction, getProduction, isRunning, lineAudio, listProductions, productionFile, ProductionDecision, ProductionEdit, PROP_LABELS, recoverProductions, redirectProduction, sceneClip, startRender, type ProductionDeps } from "./reel-production.ts";
import { currentCast, elevenConfigured, elevenModel, elevenVoices, localVoices, saveCast, VoiceCast } from "./voice-engine.ts";
import { characterFile, characterLibrary, CHARACTER_ROOT, ClipRequest, clipVideo, findBlender, listClips, recoverClips, startClip, type ClipDeps } from "./characters.ts";
import { renderedPoses } from "./poses.ts";
import { decideVisuals, editSlide, exportZip, regenerateSlide, rendererReady, runVisuals, setFile, SlideEdit, startVisuals, studioState, type StudioDeps } from "./studio.ts";

/** The only files served from brand/. */
const ASSETS: Record<string, string> = Object.fromEntries([
  ["logo-mark.png", "image/png"],
  ...["playfair-display-latin-600-normal", "playfair-display-latin-600-italic", "inter-latin-400-normal", "inter-latin-600-normal"].map((f) => [`${f}.woff2`, "font/woff2"]),
]);
const MAX_BODY = 1_000_000;
class BadRequest extends Error {
  readonly status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

const NewClient = z.object({ name: z.string().trim().min(1).max(200) });
const UserMessage = z.object({ message: z.string().trim().min(1).max(50_000) });
const WeekStart = z.object({ start: z.iso.date() });
const VideoAction = z.discriminatedUnion("action", [
  z.object({ action: z.literal("approve") }),
  z.object({ action: z.literal("reject"), note: z.string().trim().max(2_000).default("") }),
  z.object({ action: z.literal("regenerate_scene"), scene: z.number().int().min(1).max(30), voiceover: SceneEdit.shape.voiceover.optional() }),
]);
const DiscardWeek = WeekStart.extend({ reason: z.string().trim().min(1, "Say what was wrong, so the next plan avoids it").max(5_000) });
const Followers = z.object({ date: z.iso.date(), count: z.number().int().min(0).max(1_000_000_000) });
const VisualRequest = z.object({ format: z.enum(["portrait", "square"]).default("portrait"), planner: z.enum(["agent", "quick"]).default("agent") });
const slide = z.number().int().min(1).max(20);
const VisualAction = z.discriminatedUnion("action", [
  z.object({ action: z.literal("regenerate_slide"), slide, note: z.string().trim().max(2_000).default("") }),
  z.object({ action: z.literal("edit_slide"), slide, ...SlideEdit.shape }),
  z.object({ action: z.literal("approve") }),
  z.object({ action: z.literal("reject"), note: z.string().trim().max(5_000).default("") }),
]);
const ReportPeriod = z.object({ start: z.iso.date().optional(), end: z.iso.date().optional() });
const ReportAction = z.discriminatedUnion("action", [
  z.object({ action: z.literal("save") }),
  z.object({ action: z.literal("feed"), approve_major: z.array(z.string().max(40)).max(50).default([]) }),
  z.object({ action: z.literal("dismiss_recommendation"), recommendation: z.string().max(40) }),
]);
const ExperimentAction = z.discriminatedUnion("action", [
  z.object({ action: z.literal("update_variants"), variants: z.array(z.object({ name: z.string().trim().min(1).max(100), media_ids: z.array(z.string().max(40)).max(100) })).min(2).max(4) }),
  z.object({ action: z.literal("conclude"), conclusion: z.string().trim().min(1, "Write the conclusion").max(5_000) }),
  z.object({ action: z.literal("reopen") }),
  z.object({ action: z.literal("delete") }),
]);
const Decision = z.object({ decision: z.enum(["APPROVED", "REJECTED"]), note: z.string().max(5_000).default("") });

async function body<T>(req: IncomingMessage, schema: z.ZodType<T>): Promise<T> {
  // Browsers cannot send JSON across sites without asking first, so this also blocks forged requests.
  if (!req.headers["content-type"]?.startsWith("application/json")) throw new BadRequest(415, "Send JSON");
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > MAX_BODY) throw new BadRequest(413, "Request too large");
    chunks.push(chunk);
  }
  let json: unknown;
  try {
    json = JSON.parse(Buffer.concat(chunks).toString("utf8"));
  } catch {
    throw new BadRequest(400, "Invalid JSON");
  }
  const parsed = schema.safeParse(json);
  if (!parsed.success) throw new BadRequest(400, z.prettifyError(parsed.error));
  return parsed.data;
}

function parseQuery<T>(req: IncomingMessage, schema: z.ZodType<T>): T {
  const params = Object.fromEntries(new URL(req.url ?? "/", "http://localhost").searchParams);
  const parsed = schema.safeParse(params);
  if (!parsed.success) throw new BadRequest(400, z.prettifyError(parsed.error));
  return parsed.data;
}

type EngineStatus = () => Promise<{ ready: boolean; label: string }>;

export interface AppOptions {
  /** Where generated visuals are saved. Defaults to output/ in the project. */
  outputDir?: string;
  /** Replaces the Chrome renderer, for tests. */
  openRenderer?: () => Promise<Renderer>;
  /** The Instagram connection settings. Without them, the dashboard shows what to set up. */
  instagram?: IgDeps;
  /** Where the OAuth callback page sends the browser back to. */
  dashboardPort?: number;
  /** Replaces parts of the Reel video engine, for tests. */
  video?: Partial<Pick<VideoDeps, "renderSilent" | "speak" | "voices" | "musicDir">>;
  /** Make Reel videos automatically once a week's drafts reach the approval queue. */
  autoReels?: boolean;
  /** Replaces parts of the Character Studio (asset folder, Blender), for tests. */
  characters?: Partial<ClipDeps>;
  /** Replaces parts of the Reel Production Engine (voices, Blender, renderer), for tests. */
  production?: Partial<ProductionDeps>;
}

/** three.js modules the character viewer may load, served from node_modules (no CDN). */
const THREE_FILES = new Set(["build/three.module.js", "build/three.core.js", "examples/jsm/loaders/GLTFLoader.js", "examples/jsm/controls/OrbitControls.js",
  "examples/jsm/environments/RoomEnvironment.js", "examples/jsm/utils/BufferGeometryUtils.js", "examples/jsm/utils/SkeletonUtils.js"]);
const VIEWER_CSP = "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' blob: data:; connect-src 'self' blob: data:; font-src 'self'; frame-ancestors 'self'";

/** Reads one cookie. Only the OAuth nonce is ever set. */
const cookie = (req: IncomingMessage, name: string) => req.headers.cookie?.split(";").map((c) => c.trim().split("=")).find(([k]) => k === name)?.[1];

export function createApp(store: Store, llm: Llm, engine: EngineStatus = async () => ({ ready: true, label: "Scripted test model" }), options: AppOptions = {}) {
  const page = () => readFileSync(new URL("../public/index.html", import.meta.url));
  const ig: IgDeps = options.instagram ?? { config: null, key: null, dir: fileURLToPath(new URL("../data/instagram/", import.meta.url)) };
  const studio: StudioDeps = { llm, root: options.outputDir ?? fileURLToPath(new URL("../output/", import.meta.url)), ...(options.openRenderer ? { open: options.openRenderer } : {}) };
  const video: VideoDeps = { ...studio, ...options.video };
  const production: ProductionDeps = {
    root: studio.root,
    voice: { castFile: `${studio.root.replace(/\/$/, "")}/productions/voices.json`, cacheDir: `${studio.root.replace(/\/$/, "")}/productions/voice-cache` },
    llm, // the Motion Director plans graphics and beats through the same Claude adapter as every agent
    ...options.production,
  };
  const chars: ClipDeps = { root: CHARACTER_ROOT, dir: `${studio.root.replace(/\/$/, "")}/characters/clips`, ...options.characters };

  /** /output/:client/:set/:file serves one generated slide, its preview, metadata or the ZIP. */
  function output(path: string): { type: string; data: Buffer; download?: string } {
    const [, , clientId = "", setId = "", name = "", ...rest] = path.split("/");
    if (rest.length) throw new NotFound("Not found");
    const client = store.client(clientId);
    const set = client.visualSet(setId);
    if (name === "carousel.zip") {
      const { name: file, data } = exportZip(studio.root, client, set.id);
      return { type: "application/zip", data, download: file };
    }
    const file = setFile(studio.root, set, name);
    if (!file || !existsSync(file)) throw new NotFound("Not found");
    return { type: name.endsWith(".json") ? "application/json" : "image/png", data: readFileSync(file) };
  }

  /** /visuals/:client/templates shows all templates, /visuals/:client/:item one draft in its template. */
  function visuals(path: string) {
    const [, , clientId = "", item = "", ...rest] = path.split("/");
    if (rest.length) throw new NotFound("Not found");
    const client = store.client(clientId);
    const colours = palette(client.brandBrain().brain);
    if (!colours) throw new Conflict("The Brand Brain has no complete colour palette yet");
    if (item === "templates") return templateGallery(colours);
    const { draft } = client.contentItem(item);
    if (!draft?.template) throw new NotFound("This draft has no template");
    return draftPreview(draft, colours);
  }

  async function route(req: IncomingMessage): Promise<unknown> {
    const path = new URL(req.url ?? "/", "http://localhost").pathname;
    const [, api, root, clientId, section, itemId, ...rest] = path.split("/");
    if (api !== "api" || rest.length) throw new NotFound("Not found");
    const at = `${req.method} ${root}${clientId ? "/:id" : ""}${section ? `/${section}` : ""}${itemId ? "/:item" : ""}`;

    if (at === "GET meta") {
      return { engine: await engine(), video: await videoReady(), checklist: CHECKLIST, fields: BRAND_BRAIN_FIELDS, agents: Object.fromEntries(Object.entries(AGENTS).map(([id, a]) => [id, a.name])) };
    }
    if (at === "GET characters") {
      return { ...characterLibrary(chars.root), clips: listClips(chars), blender: !!(chars.blender ?? findBlender)() };
    }
    if (at === "POST characters/:id" && clientId === "clips") {
      try {
        return { id: startClip(chars, await body(req, ClipRequest)).id };
      } catch (error) {
        if (error instanceof BadRequest) throw error;
        throw new BadRequest(400, (error as Error).message);
      }
    }
    if (at === "GET clients") return store.listClients();
    if (at === "POST clients") return { id: store.createClient((await body(req, NewClient)).name).id };
    if (root !== "clients" || !clientId) throw new NotFound("Not found");

    const client = store.client(clientId);
    const start = (projectId: string, message: string) => {
      client.startProject(projectId);
      void runCmo(llm, client, projectId, message); // records its own failures; the dashboard polls for progress
      return { id: projectId };
    };
    switch (at) {
      case "GET clients/:id":
        return {
          ...client.brandBrain(),
          projects: client.listProjects(),
          chat: client.chat(),
          campaigns: client.listCampaigns(),
          tasks: client.listTasks(),
          approvals: client.listApprovals(),
          audit: client.auditLog(),
          instagram: instagramState(client),
          studio: { sets: studioState(client), renderer: rendererReady(), videos: videoState(client), poses: [...renderedPoses().values()].map((p) => ({ id: p.id, label: p.label })) },
          connection: connectionView(ig, client),
        };
      case "PUT clients/:id/brain":
        client.updateBrain(await body(req, BrandBrainInput), "user");
        return { ok: true };
      case "POST clients/:id/projects": {
        const { message } = await body(req, UserMessage);
        return start(client.createProject(message.split("\n")[0]!.slice(0, 90)), message);
      }
      case "POST clients/:id/projects/:item":
        return start(itemId!, (await body(req, UserMessage)).message);
      case "POST clients/:id/approvals/:item": {
        const { decision, note } = await body(req, Decision);
        client.decideApproval(itemId!, decision, note);
        return { ok: true };
      }
      case "POST clients/:id/content/:item":
        actOnContent(client, itemId!, await body(req, ContentAction));
        return { ok: true };
      case "POST clients/:id/visuals/:item": {
        const id = startVisuals(client, itemId!, await body(req, VisualRequest));
        void runVisuals(studio, client, id); // records its own failures; the dashboard polls for progress
        return { id };
      }
      case "POST clients/:id/visual-sets/:item": {
        const input = await body(req, VisualAction);
        if (input.action === "approve" || input.action === "reject") decideVisuals(studio, client, itemId!, input.action, input.action === "reject" ? input.note : "");
        else if (input.action === "regenerate_slide") void regenerateSlide(studio, client, itemId!, input.slide, input.note);
        else {
          const { action: _, slide: n, ...edit } = input;
          await editSlide(studio, client, itemId!, n, edit);
        }
        return { ok: true };
      }
      case "POST clients/:id/videos/:item": {
        const id = startVideo(client, itemId!, await body(req, VideoOptions.partial()));
        void runVideo(video, client, id); // records its own failures; the dashboard polls for progress
        return { id };
      }
      case "POST clients/:id/reel-videos/:item": {
        const input = await body(req, VideoAction);
        if (input.action === "approve" || input.action === "reject") decideVideo(video.root, client, itemId!, input.action, input.action === "reject" ? input.note : "");
        else void regenerateScene(video, client, itemId!, input.scene, input.voiceover ? { voiceover: input.voiceover } : {});
        return { ok: true };
      }
      case "GET clients/:id/productions":
        return {
          productions: listProductions(production, client.id).map((p) => ({ ...p, running: isRunning(p.id) })),
          cast: await currentCast(production.voice),
          elevenlabs: { configured: elevenConfigured(production.voice.env), model: elevenModel(production.voice.env) },
          blender: !!(production.blender ?? findBlender)(),
          approved_reels: client.listContent().filter((i) => i.kind === "REEL" && i.draft && ["APPROVED", "PUBLISHED"].includes(i.status)).map((i) => ({ id: i.id, date: i.date, topic: i.plan.topic })),
          props: PROP_LABELS,
          music: listMusic(production.musicDir).map((m) => ({ file: m.file, title: m.title, artist: m.artist, license: m.license })),
        };
      case "GET clients/:id/voices": {
        const provider = new URL(req.url ?? "/", "http://localhost").searchParams.get("provider");
        if (provider === "elevenlabs") {
          if (!elevenConfigured(production.voice.env)) throw new Conflict("ElevenLabs is not set up: add ELEVENLABS_API_KEY to .env and restart KISHTARA.");
          return { voices: await elevenVoices(production.voice) };
        }
        return { voices: await localVoices() };
      }
      case "POST clients/:id/voices":
        return { cast: await saveCast(production.voice, await body(req, VoiceCast)) };
      case "POST clients/:id/productions": {
        const { item_id } = await body(req, z.object({ item_id: z.string().min(1).max(64) }));
        return { id: (await createProduction(production, client, item_id)).id };
      }
      case "POST clients/:id/productions/:item": {
        const input = await body(req, z.union([
          z.object({ action: z.literal("render"), quality: z.enum(["preview", "final"]) }),
          z.object({ action: z.literal("cancel") }),
          z.object({ action: z.literal("redirect") }),
          ProductionEdit, ProductionDecision,
        ]));
        const owned = getProduction(production, itemId!);
        if (!owned || owned.client_id !== client.id) throw new NotFound("Production not found");
        if (input.action === "render") startRender(production, client, itemId!, input.quality);
        else if (input.action === "cancel") cancelRender(production, itemId!);
        else if (input.action === "redirect") await redirectProduction(production, client, itemId!);
        else if (input.action === "approve" || input.action === "reject") decideProduction(production, client, itemId!, input);
        else editProduction(production, itemId!, input);
        return { ok: true };
      }
      case "POST clients/:id/week-videos": {
        const { start } = await body(req, WeekStart);
        if (!client.week(start)) throw new NotFound("Week not found");
        void makeWeekReels(video, client, start).catch(() => {});
        return { ok: true };
      }
      case "GET clients/:id/growth":
        return growthView(client, parseQuery(req, RangeQuery));
      case "GET clients/:id/instagram-media/:item":
        return mediaDetail(client, itemId!);
      case "POST clients/:id/instagram": {
        const { action } = await body(req, z.object({ action: z.enum(["connect", "sync", "disconnect"]) }));
        if (action === "connect") {
          const { url, nonce } = startConnect(ig, client);
          return { url, cookie: nonce };
        }
        if (action === "disconnect") return disconnect(client), { ok: true };
        if (!ig.windsor && client.instagram().connection()?.status !== "CONNECTED") throw new Conflict("Set up Windsor.ai (WINDSOR_API_KEY in .env), or connect Instagram, first.");
        void syncInstagram(ig, client, "manual");
        return { ok: true };
      }
      case "POST clients/:id/growth-reports": {
        const period = await body(req, ReportPeriod);
        void runReport(llm, client, startReport(client, period.start && period.end ? { start: period.start, end: period.end } : undefined));
        return { ok: true };
      }
      case "POST clients/:id/growth-reports/:item": {
        const input = await body(req, ReportAction);
        if (input.action === "save") client.updateReport(itemId!, { status: "SAVED" });
        else if (input.action === "feed") feedToStrategist(client, itemId!, input.approve_major);
        else client.instagram().decideRecommendation(input.recommendation, "DISMISSED");
        return { ok: true };
      }
      case "POST clients/:id/experiments":
        return { id: client.instagram().createExperiment(await body(req, ExperimentInput)) };
      case "POST clients/:id/experiments/:item": {
        const input = await body(req, ExperimentAction);
        const store = client.instagram();
        if (!store.experiments().some((e) => e.id === itemId)) throw new NotFound("Experiment not found");
        if (input.action === "delete") store.deleteExperiment(itemId!);
        else if (input.action === "update_variants") store.updateExperiment(itemId!, { variants: input.variants });
        else if (input.action === "conclude") store.updateExperiment(itemId!, { status: "CONCLUDED", conclusion: input.conclusion });
        else store.updateExperiment(itemId!, { status: "RUNNING" });
        return { ok: true };
      }
      case "POST clients/:id/followers": {
        const { date, count } = await body(req, Followers);
        client.recordFollowers(date, count);
        return { ok: true };
      }
      case "POST clients/:id/weeks": {
        const { start } = await body(req, WeekStart);
        startWeek(client, start);
        // Records its own failures. With auto Reels on, each Reel then gets frames and a video, queued one at a time.
        void runWeek(llm, client, start).then(() => options.autoReels ? makeWeekReels(video, client, start) : undefined).catch(() => {});
        return { ok: true };
      }
      case "POST clients/:id/discarded-weeks": {
        const { start, reason } = await body(req, DiscardWeek);
        client.discardWeek(start, reason);
        return { ok: true };
      }
      case "POST clients/:id/reports": {
        await body(req, z.object({}));
        void runReport(llm, client, startReport(client));
        return { ok: true };
      }
    }
    throw new NotFound("Not found");
  }

  /** Instagram sends the browser back here. The result is shown in the dashboard, never in the URL. */
  async function callback(req: IncomingMessage, res: import("node:http").ServerResponse) {
    const query = new URL(req.url ?? "/", "http://localhost").searchParams;
    const result = await completeConnect(ig, store, query, cookie(req, COOKIE));
    if (!result.ok) console.warn(`Instagram connection failed: ${result.message}`);
    const back = `http://localhost:${options.dashboardPort ?? 4200}/?view=growth`;
    res.writeHead(200, { "content-type": "text/html; charset=utf-8", "set-cookie": `${COOKIE}=; HttpOnly; SameSite=Lax; Path=/; Max-Age=0`, "cache-control": "no-store", "content-security-policy": "default-src 'none'; style-src 'unsafe-inline'" });
    const esc = (t: string) => t.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
    res.end(`<!doctype html><meta charset="utf-8"><title>KISHTARA</title><meta http-equiv="refresh" content="2;url=${back}"><body style="font:16px system-ui;padding:40px;background:#FFF7F5;color:#1A1A1A"><h1 style="font:600 28px Georgia,serif;color:#3A0E0F">${result.ok ? "Instagram connected" : "Instagram was not connected"}</h1><p>${esc(result.message)}</p><p><a href="${back}" style="color:#641717">Back to KISHTARA</a></p></body>`);
  }

  return createServer(async (req, res) => {
    const send = (status: number, value: unknown) => {
      res.writeHead(status, { "content-type": "application/json", "cache-control": "no-store" });
      res.end(JSON.stringify(value));
    };
    try {
      // The app has no login, so it only answers to this computer's own address.
      if (!/^(localhost|127\.0\.0\.1)(:\d+)?$/.test(req.headers.host ?? "")) return send(403, { error: "Forbidden" });
      if (req.method === "GET" && new URL(req.url ?? "/", "http://localhost").pathname === "/") {
        res.writeHead(200, {
          "content-type": "text/html; charset=utf-8",
          "content-security-policy": "default-src 'self'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; frame-ancestors 'none'",
        });
        return res.end(page());
      }
      const path = new URL(req.url ?? "/", "http://localhost").pathname;
      const asset = path.startsWith("/brand/") ? path.slice(7) : "";
      if (req.method === "GET" && Object.hasOwn(ASSETS, asset)) {
        res.writeHead(200, { "content-type": ASSETS[asset]!, "cache-control": "max-age=3600" });
        return res.end(readFileSync(new URL(`../brand/${asset.endsWith(".woff2") ? "fonts/" : ""}${asset}`, import.meta.url)));
      }
      if (req.method === "GET" && path.startsWith("/visuals/")) {
        const html = visuals(path);
        res.writeHead(200, {
          "content-type": "text/html; charset=utf-8",
          "cache-control": "no-store",
          "content-security-policy": "default-src 'none'; img-src 'self'; font-src 'self'; style-src 'unsafe-inline'; frame-ancestors 'self'",
        });
        return res.end(html);
      }
      if (req.method === "GET" && path.startsWith("/output/")) {
        const file = output(path);
        const download = new URL(req.url ?? "/", "http://localhost").searchParams.has("download");
        res.writeHead(200, {
          "content-type": file.type,
          "cache-control": "no-cache",
          "x-content-type-options": "nosniff",
          ...(file.download || download ? { "content-disposition": `attachment; filename="${file.download ?? path.split("/").at(-1)}"` } : {}),
        });
        return res.end(file.data);
      }
      if (req.method === "GET" && path.startsWith("/reel/")) {
        // /reel/:client/:video/:file — the MP4 with byte ranges, so the player can seek.
        const [, , clientId = "", videoId = "", name = "", ...rest] = path.split("/");
        if (rest.length) throw new NotFound("Not found");
        const client = store.client(clientId);
        const v = client.reelVideo(videoId);
        const download = new URL(req.url ?? "/", "http://localhost").searchParams.has("download");
        if (name === "reel.zip") {
          const { name: file, data } = exportVideoZip(video.root, client, v.id);
          res.writeHead(200, { "content-type": "application/zip", "content-disposition": `attachment; filename="${file}"`, "x-content-type-options": "nosniff" });
          return res.end(data);
        }
        const file = videoFile(video.root, v, name);
        if (!file) throw new NotFound("Not found");
        const size = statSync(file.path).size;
        const range = req.headers.range?.match(/^bytes=(\d*)-(\d*)$/);
        const head = { "content-type": file.type, "accept-ranges": "bytes", "cache-control": "no-cache", "x-content-type-options": "nosniff",
          ...(download ? { "content-disposition": `attachment; filename="kishtara-${v.dir.split(/[\\/]/)[1] ?? "reel"}-${name}"` } : {}) };
        if (range && (range[1] || range[2])) {
          const startAt = range[1] ? Number(range[1]) : Math.max(0, size - Number(range[2]));
          const end = range[1] && range[2] ? Math.min(size - 1, Number(range[2])) : size - 1;
          if (startAt >= size || startAt > end) { res.writeHead(416, { "content-range": `bytes */${size}` }); return res.end(); }
          res.writeHead(206, { ...head, "content-range": `bytes ${startAt}-${end}/${size}`, "content-length": end - startAt + 1 });
          return createReadStream(file.path, { start: startAt, end }).pipe(res);
        }
        res.writeHead(200, { ...head, "content-length": size });
        return createReadStream(file.path).pipe(res);
      }
      if (req.method === "GET" && path === "/characters/viewer") {
        res.writeHead(200, { "content-type": "text/html; charset=utf-8", "cache-control": "no-cache", "content-security-policy": VIEWER_CSP });
        return res.end(readFileSync(new URL("../public/characters-viewer.html", import.meta.url)));
      }
      if (req.method === "GET" && (path === "/characters/viewer.js" || path === "/characters/viewer.css")) {
        res.writeHead(200, { "content-type": path.endsWith(".js") ? "text/javascript; charset=utf-8" : "text/css; charset=utf-8", "cache-control": "no-cache", "x-content-type-options": "nosniff" });
        return res.end(readFileSync(new URL(`../public/characters-${path.split("/").pop()}`, import.meta.url)));
      }
      if (req.method === "GET" && path.startsWith("/vendor/three/")) {
        const rel = path.slice("/vendor/three/".length);
        if (!THREE_FILES.has(rel)) throw new NotFound("Not found");
        // The examples import the bare specifier "three"; point it at the served build instead of an import map.
        const code = readFileSync(new URL(`../node_modules/three/${rel}`, import.meta.url), "utf8").replace(/from\s*(['"])three\1/g, "from '/vendor/three/build/three.module.js'");
        res.writeHead(200, { "content-type": "text/javascript; charset=utf-8", "cache-control": "max-age=86400", "x-content-type-options": "nosniff" });
        return res.end(code);
      }
      if (req.method === "GET" && path.startsWith("/characters/assets/")) {
        const file = characterFile(chars.root ?? CHARACTER_ROOT, decodeURIComponent(path.slice("/characters/assets/".length)));
        if (!file) throw new NotFound("Not found");
        res.writeHead(200, { "content-type": file.type, "cache-control": "no-cache", "x-content-type-options": "nosniff",
          ...(file.download ? { "content-disposition": `attachment; filename="${path.split("/").pop()}"` } : {}) });
        return createReadStream(file.path).pipe(res);
      }
      if (req.method === "GET" && /^\/characters\/clips\/clip_\w+\.mp4$/.test(path)) {
        const id = path.split("/").pop()!.slice(0, -4);
        const file = clipVideo(chars, id);
        if (!file) throw new NotFound("Not found");
        const size = statSync(file).size;
        const download = new URL(req.url ?? "/", "http://localhost").searchParams.has("download");
        const head = { "content-type": "video/mp4", "accept-ranges": "bytes", "cache-control": "no-cache", "x-content-type-options": "nosniff",
          ...(download ? { "content-disposition": `attachment; filename="kishtara-characters-${id}.mp4"` } : {}) };
        const range = req.headers.range?.match(/^bytes=(\d*)-(\d*)$/);
        if (range && (range[1] || range[2])) {
          const startAt = range[1] ? Number(range[1]) : Math.max(0, size - Number(range[2]));
          const end = range[1] && range[2] ? Math.min(size - 1, Number(range[2])) : size - 1;
          if (startAt >= size || startAt > end) { res.writeHead(416, { "content-range": `bytes */${size}` }); return res.end(); }
          res.writeHead(206, { ...head, "content-range": `bytes ${startAt}-${end}/${size}`, "content-length": end - startAt + 1 });
          return createReadStream(file, { start: startAt, end }).pipe(res);
        }
        res.writeHead(200, { ...head, "content-length": size });
        return createReadStream(file).pipe(res);
      }
      if (req.method === "GET" && path.startsWith("/production/")) {
        // /production/<id>/reel-preview.mp4, /production/<id>/preview/scene-01-caption-1.png, /production/<id>/line/3.wav
        const [, , id, ...rest] = path.split("/");
        const name = decodeURIComponent(rest.join("/"));
        const line = name.match(/^line\/(\d+)\.wav$/);
        const scene = name.match(/^scene\/(\d+)-(preview|final)\.mp4$/);
        const file = line ? lineAudio(production, id!, Number(line[1]))
          : scene ? sceneClip(production, id!, Number(scene[1]), scene[2] as "preview" | "final")
          : productionFile(production, id!, name);
        if (!file) throw new NotFound("Not found");
        const type = file.endsWith(".mp4") ? "video/mp4" : file.endsWith(".wav") ? "audio/wav" : "image/png";
        const size = statSync(file).size;
        const download = new URL(req.url ?? "/", "http://localhost").searchParams.has("download");
        const head = { "content-type": type, "accept-ranges": "bytes", "cache-control": "no-cache", "x-content-type-options": "nosniff",
          ...(download ? { "content-disposition": `attachment; filename="kishtara-${id}-${name.split("/").pop()}"` } : {}) };
        const range = req.headers.range?.match(/^bytes=(\d*)-(\d*)$/);
        if (range && (range[1] || range[2])) {
          const startAt = range[1] ? Number(range[1]) : Math.max(0, size - Number(range[2]));
          const end = range[1] && range[2] ? Math.min(size - 1, Number(range[2])) : size - 1;
          if (startAt >= size || startAt > end) { res.writeHead(416, { "content-range": `bytes */${size}` }); return res.end(); }
          res.writeHead(206, { ...head, "content-range": `bytes ${startAt}-${end}/${size}`, "content-length": end - startAt + 1 });
          return createReadStream(file, { start: startAt, end }).pipe(res);
        }
        res.writeHead(200, { ...head, "content-length": size });
        return createReadStream(file).pipe(res);
      }
      if (req.method === "GET" && path === "/auth/instagram/callback") return callback(req, res);
      if (req.method === "GET" && path.startsWith("/ig-media/")) {
        const [, , clientId = "", name = ""] = path.split("/");
        store.client(clientId);
        const file = imagePath(ig, clientId, name);
        if (!file) throw new NotFound("Not found");
        res.writeHead(200, { "content-type": "image/jpeg", "cache-control": "max-age=3600", "x-content-type-options": "nosniff" });
        return res.end(readFileSync(file));
      }
      if (req.method === "GET" && /^\/reports\/[\w-]+\/rep_\w+\.md$/.test(path)) {
        const [, , clientId = "", file = ""] = path.split("/");
        const report = store.client(clientId).listReports().find((r) => r.id === file.slice(0, -3));
        if (!report) throw new NotFound("Not found");
        res.writeHead(200, { "content-type": "text/markdown; charset=utf-8", "content-disposition": `attachment; filename="kishtara-growth-report-${report.period_start ?? report.created_at.slice(0, 10)}.md"`, "x-content-type-options": "nosniff" });
        return res.end(report.text);
      }
      const result = await route(req);
      // The OAuth nonce goes into an HttpOnly cookie, never into page JavaScript.
      if (result && typeof result === "object" && "cookie" in result) {
        const { cookie: nonce, ...rest } = result as { cookie: string };
        res.setHeader("set-cookie", `${COOKIE}=${nonce}; HttpOnly; SameSite=Lax; Path=/; Max-Age=600`);
        return send(200, rest);
      }
      send(200, result);
    } catch (error) {
      if (error instanceof BadRequest) return send(error.status, { error: error.message });
      if (error instanceof NotFound) return send(404, { error: error.message });
      if (error instanceof Conflict) return send(409, { error: error.message });
      console.error(error);
      send(500, { error: "Something went wrong. See the terminal for details." });
    }
  });
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const dataDir = fileURLToPath(new URL("../data/", import.meta.url));
  mkdirSync(dataDir, { recursive: true });
  const store = new Store(`${dataDir}kishtara.db`);
  const port = Number(process.env.PORT ?? 4200);
  if (!store.listClients().length) {
    const { name, brain } = JSON.parse(readFileSync(new URL("../brand/kishtara.json", import.meta.url), "utf8"));
    store.createClient(name, BrandBrainInput.parse(brain));
  }
  // Claude Code on the owner's subscription, unless the paid API is asked for by name.
  const api = process.env.KISHTARA_ENGINE === "api";
  const engine: EngineStatus = api ? async () => ({ ready: true, label: "Claude API (billed per use)" }) : claudeCodeStatus;
  const { config, missing } = igConfig();
  // Windsor.ai is the primary Instagram source; Meta's own API is only used when Windsor.ai is not set up.
  const windsor = windsorConfig();
  const instagram: IgDeps = { windsor, config, missing, key: tokenKey(), dir: `${dataDir}instagram/` };
  const handler = createApp(store, api ? createApiLlm() : claudeCodeLlm, engine, { instagram, dashboardPort: port, autoReels: process.env.KISHTARA_AUTO_REELS !== "0" });
  handler.listen(port, "127.0.0.1", () => {
    store.recoverInterrupted(); // after the port is ours, so a second copy cannot disturb a running one
    recoverClips({ dir: fileURLToPath(new URL("../output/characters/clips/", import.meta.url)) });
    recoverProductions({ root: fileURLToPath(new URL("../output/", import.meta.url)), voice: { castFile: "", cacheDir: "" } });
    console.log(`KISHTARA Marketing OS: http://localhost:${port}`);
    void engine().then((e) => console.log(`Model: ${e.label}`));
    startScheduler(instagram, store);
    // Meta needs an HTTPS redirect, so the OAuth callback gets its own local HTTPS listener.
    if (windsor) console.log("Instagram: read through Windsor.ai, synced daily.");
    const redirect = config && !windsor ? new URL(config.redirectUri) : null;
    if (redirect?.protocol === "https:" && /^(localhost|127\.0\.0\.1)$/.test(redirect.hostname)) {
      const key = `${dataDir}tls/localhost-key.pem`, cert = `${dataDir}tls/localhost.pem`;
      if (!existsSync(key) || !existsSync(cert)) return console.log("Instagram: run `npm run instagram:cert` once to create the local HTTPS certificate for the sign-in callback.");
      createHttpsServer({ key: readFileSync(key), cert: readFileSync(cert) }, (req, res) => {
        const path = new URL(req.url ?? "/", "https://localhost").pathname;
        if (path !== redirect.pathname) { res.writeHead(404); return res.end(); }
        handler.emit("request", Object.assign(req, { url: `/auth/instagram/callback${req.url!.slice(path.length)}` }), res);
      }).listen(Number(redirect.port || 443), "127.0.0.1", () => console.log(`Instagram sign-in callback: ${config!.redirectUri}`));
    } else if (!config && !windsor) console.log("Instagram: not set up yet (WINDSOR_API_KEY missing in .env). See the README.");
  });
}
