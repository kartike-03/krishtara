import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { createServer, type IncomingMessage } from "node:http";
import { fileURLToPath } from "node:url";
import { z } from "zod";
import { AGENTS } from "./agents.ts";
import { runCmo } from "./cmo.ts";
import { BRAND_BRAIN_FIELDS, BrandBrainInput } from "./domain.ts";
import { claudeCodeLlm, claudeCodeStatus } from "./claude-code.ts";
import { ContentAction, CHECKLIST, actOnContent, instagramState, runReport, runWeek, startReport, startWeek } from "./instagram.ts";
import { createApiLlm, type Llm } from "./llm.ts";
import { Conflict, NotFound, Store } from "./store.ts";
import { draftPreview, palette, templateGallery } from "./visual.ts";
import type { Renderer } from "./render.ts";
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

type EngineStatus = () => Promise<{ ready: boolean; label: string }>;

export interface AppOptions {
  /** Where generated visuals are saved. Defaults to output/ in the project. */
  outputDir?: string;
  /** Replaces the Chrome renderer, for tests. */
  openRenderer?: () => Promise<Renderer>;
}

export function createApp(store: Store, llm: Llm, engine: EngineStatus = async () => ({ ready: true, label: "Scripted test model" }), options: AppOptions = {}) {
  const page = () => readFileSync(new URL("../public/index.html", import.meta.url));
  const studio: StudioDeps = { llm, root: options.outputDir ?? fileURLToPath(new URL("../output/", import.meta.url)), ...(options.openRenderer ? { open: options.openRenderer } : {}) };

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
      return { engine: await engine(), checklist: CHECKLIST, fields: BRAND_BRAIN_FIELDS, agents: Object.fromEntries(Object.entries(AGENTS).map(([id, a]) => [id, a.name])) };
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
          studio: { sets: studioState(client), renderer: rendererReady() },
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
      case "POST clients/:id/followers": {
        const { date, count } = await body(req, Followers);
        client.recordFollowers(date, count);
        return { ok: true };
      }
      case "POST clients/:id/weeks": {
        const { start } = await body(req, WeekStart);
        startWeek(client, start);
        void runWeek(llm, client, start);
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

  return createServer(async (req, res) => {
    const send = (status: number, value: unknown) => {
      res.writeHead(status, { "content-type": "application/json", "cache-control": "no-store" });
      res.end(JSON.stringify(value));
    };
    try {
      // The app has no login, so it only answers to this computer's own address.
      if (!/^(localhost|127\.0\.0\.1)(:\d+)?$/.test(req.headers.host ?? "")) return send(403, { error: "Forbidden" });
      if (req.method === "GET" && req.url === "/") {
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
      send(200, await route(req));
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
  createApp(store, api ? createApiLlm() : claudeCodeLlm, engine).listen(port, "127.0.0.1", () => {
    store.recoverInterrupted(); // after the port is ours, so a second copy cannot disturb a running one
    console.log(`KISHTARA Marketing OS: http://localhost:${port}`);
    void engine().then((e) => console.log(`Model: ${e.label}`));
  });
}
