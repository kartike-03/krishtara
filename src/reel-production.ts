/**
 * Reel Production Engine: an approved Claude and Human conversation script becomes an animated Reel.
 *
 *   approved Reel draft → Scene Planner → voices (local or ElevenLabs, per line, cached)
 *   → loudness lip-sync curves → Blender renders each scene with the permanent characters
 *   (unchanged scenes are reused) → captions drawn in Chrome → FFmpeg composes video, dialogue and
 *   captions → quality checks → a person approves or rejects. Nothing is ever published.
 *
 * Each production is a persistent job (production.json in its own folder). Every stage records what it
 * made, so a failed or cancelled job resumes without repeating finished work.
 */
import { createHash, randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { CHARACTER_ROOT, findBlender, readConfig, runBlenderProcess } from "./characters.ts";
import type { Draft } from "./domain.ts";
import { captions as makeCaptions, FPS, frameLoudness, mouthCurve, readSamples, type Caption } from "./lipsync.ts";
import { ffmpeg, ffprobe, mediaSeconds, run, runOk } from "./media-tools.ts";
import { openRenderer, type Renderer } from "./render.ts";
import { brandAssets } from "./slides.ts";
import { Conflict, NotFound, type ClientStore } from "./store.ts";
import { currentCast, speakLine, VoiceRef, type VoiceCast, type VoiceDeps } from "./voice-engine.ts";

export const SHOTS = ["duo_wide", "duo_medium", "low_angle", "claude_close", "human_close", "human_medium"] as const;
export const MOVES = ["static", "push_in", "pull_out", "pan_left", "pan_right", "orbit"] as const;
type Shot = (typeof SHOTS)[number];
type Move = (typeof MOVES)[number];
type Who = "claude" | "human";

export interface Performance { animation: string; expression: string; gesture: string }
export interface PlannedScene {
  id: string;
  n: number;
  speaker: Who | "none";
  dialogue: string;
  on_screen_text: string;
  claude: Performance;
  human: Performance;
  camera: { shot: Shot; move: Move };
  environment: string;
  lighting: string;
  props: string[];
  background: string;
  transition: "cut";
  sound_effects: string[];
  visual: string;
  planned_seconds: number;
}
export interface SceneState {
  audio: { file: string; seconds: number; voice: VoiceRef; timed: boolean; captions: Caption[] } | null;
  frames: number | null;
  /** Frame at which the line's audio starts in the scene. */
  offset: number;
  mouth_max: number | null;
  renders: Partial<Record<Quality, { file: string; key: string }>>;
}
export type Quality = "preview" | "final";
export type Status = "SCRIPT_APPROVED" | "GENERATING_AUDIO" | "BUILDING_SCENES" | "ANIMATING" | "RENDERING_PREVIEW" | "PREVIEW_READY"
  | "RENDERING_FINAL" | "FINAL_READY" | "AWAITING_APPROVAL" | "APPROVED" | "REJECTED" | "FAILED" | "CANCELLED";
export interface Check { name: string; ok: boolean; detail: string }
export interface Output { file: string; seconds: number; width: number; height: number; checks: Check[]; made_at: string }
export interface Production {
  id: string;
  client_id: string;
  item_id: string;
  topic: string;
  created_at: string;
  updated_at: string;
  status: Status;
  /** The quality being rendered or last rendered. */
  quality: Quality | null;
  progress: { label: string; done: number; total: number; scene: number | null; eta_seconds: number | null };
  cast: VoiceCast;
  keywords: string[];
  subtitles: boolean;
  scenes: PlannedScene[];
  state: SceneState[];
  outputs: Partial<Record<Quality, Output>>;
  history: { at: string; status: Status; note: string }[];
  error: string | null;
  decision: { action: "approve" | "reject"; note: string; at: string } | null;
}

export interface ProductionDeps {
  /** The output folder; productions live in <root>/productions/<id>/. */
  root: string;
  voice: VoiceDeps;
  characterRoot?: string;
  blender?: () => string | null;
  runBlender?: (bin: string, args: string[], onLine: (line: string) => void, signal?: AbortSignal) => Promise<void>;
  openRenderer?: () => Promise<Renderer>;
}

const now = () => new Date().toISOString();
const hash = (v: unknown) => createHash("sha256").update(typeof v === "string" ? v : JSON.stringify(v)).digest("hex").slice(0, 16);
const LEAD = 0.25, TAIL = 0.4;
const SIZE: Record<Quality, { width: number; height: number }> = { preview: { width: 540, height: 960 }, final: { width: 1080, height: 1920 } };

// ---------- Scene Planner ----------

/** Turns a Reel draft's conversation into a scene sequence, using only the Character Studio's names. */
export function planScenes(draft: Draft, characterRoot = CHARACTER_ROOT): PlannedScene[] {
  const cfg = readConfig(characterRoot);
  const chars = cfg.characters;
  const valid = (who: Who, kind: "animations" | "expressions", name?: string) => (name && chars[who][kind][name] ? name : undefined);
  let prevShot: Shot | null = null;
  let prevMove: Move | null = null;
  const moves: Move[] = ["push_in", "pan_left", "pull_out", "orbit", "pan_right"];
  return draft.script.map((s, i) => {
    const dialogue = s.voiceover.trim();
    const speaker: Who | "none" = s.speaker && s.speaker !== "none" ? s.speaker : dialogue ? "human" : "none";
    const direction = s.characters ?? "";
    const parsed: Partial<Record<Who, { animation?: string; expression?: string }>> = {};
    for (const [, who, anim, expr] of direction.matchAll(/\b(Claude|Human)\s*:\s*([A-Za-z]+)\s*,\s*([A-Za-z]+)/g)) {
      const w = who!.toLowerCase() as Who;
      parsed[w] = { animation: valid(w, "animations", anim), expression: valid(w, "expressions", expr) };
    }
    const perf = (who: Who): Performance => {
      const speaking = speaker === who;
      const animation = parsed[who]?.animation ?? (speaking ? "Talking" : "Listening");
      const expression = parsed[who]?.expression ?? chars[who].animations[animation]!.expression;
      return { animation, expression, gesture: chars[who].animations[animation]!.description };
    };
    const word = direction.split(/[;,]/)[0]!.trim().toLowerCase();
    const candidates: Shot[] = word === "both" ? ["duo_medium", "low_angle", "duo_wide"]
      : word === "claude" ? ["claude_close", "duo_medium"]
      : word === "human" ? ["human_close", "human_medium"]
      : speaker === "claude" ? ["claude_close", "duo_medium"] : speaker === "human" ? ["human_medium", "human_close", "duo_medium"] : ["duo_wide", "duo_medium"];
    const shot = candidates.find((c) => c !== prevShot) ?? candidates[0]!;
    let move: Move = s.seconds > 0 && s.seconds < 1.6 ? "static" : moves[i % moves.length]!;
    if (move === prevMove) move = moves[(i + 1) % moves.length]!;
    prevShot = shot;
    prevMove = move;
    const overlays = [...s.visual.matchAll(/graphic overlay:\s*([^.;]+)/gi)].map((m) => m[1]!.trim());
    return {
      id: `scene-${String(i + 1).padStart(2, "0")}`,
      n: i + 1,
      speaker,
      dialogue,
      on_screen_text: s.on_screen_text,
      claude: perf("claude"),
      human: perf("human"),
      camera: { shot, move },
      environment: cfg.environment.description,
      lighting: "Warm key light, soft fill and burgundy rim light (KISHTARA studio preset)",
      props: overlays,
      background: overlays.length ? `2D overlay planned: ${overlays.join("; ")} (not rendered yet)` : "KISHTARA wall logo",
      transition: "cut",
      sound_effects: [],
      visual: s.visual,
      planned_seconds: s.seconds,
    };
  });
}

// ---------- Jobs ----------

const dirOf = (deps: ProductionDeps, id: string) => join(deps.root, "productions", id);
function save(deps: ProductionDeps, p: Production) {
  p.updated_at = now();
  const file = join(dirOf(deps, p.id), "production.json");
  writeFileSync(`${file}.part`, JSON.stringify(p, null, 2));
  renameSync(`${file}.part`, file);
}
export function getProduction(deps: ProductionDeps, id: string): Production | null {
  if (!/^prod_[0-9a-f]{10}$/.test(id)) return null;
  const file = join(dirOf(deps, id), "production.json");
  return existsSync(file) ? (JSON.parse(readFileSync(file, "utf8")) as Production) : null;
}
export function listProductions(deps: ProductionDeps, clientId?: string): Production[] {
  const dir = join(deps.root, "productions");
  if (!existsSync(dir)) return [];
  return readdirSync(dir).map((id) => getProduction(deps, id)).filter((p): p is Production => !!p && (!clientId || p.client_id === clientId))
    .sort((a, b) => b.created_at.localeCompare(a.created_at));
}
function setStatus(deps: ProductionDeps, p: Production, status: Status, note = "") {
  p.status = status;
  p.history.push({ at: now(), status, note });
  save(deps, p);
}

/** Starts a production for an approved Reel script. Only approved scripts can be produced. */
export async function createProduction(deps: ProductionDeps, store: ClientStore, itemId: string, opts: { subtitles?: boolean } = {}): Promise<Production> {
  const item = store.contentItem(itemId);
  if (!item) throw new NotFound("Content item not found");
  if (item.kind !== "REEL" || !item.draft) throw new Conflict("Only a written Reel script can be produced.");
  if (!["APPROVED", "PUBLISHED"].includes(item.status)) throw new Conflict("Approve the Reel script first. Only approved scripts are produced.");
  const scenes = planScenes(item.draft, deps.characterRoot);
  if (!scenes.some((s) => s.dialogue)) throw new Conflict("This script has no spoken lines to produce.");
  const p: Production = {
    id: `prod_${randomBytes(5).toString("hex")}`, client_id: store.id, item_id: item.id, topic: item.plan.topic,
    created_at: now(), updated_at: now(), status: "SCRIPT_APPROVED", quality: null,
    progress: { label: "Scene plan ready", done: 0, total: 0, scene: null, eta_seconds: null },
    cast: await currentCast(deps.voice), keywords: item.draft.keywords, subtitles: opts.subtitles ?? true,
    scenes, state: scenes.map(() => ({ audio: null, frames: null, offset: Math.round(LEAD * FPS), mouth_max: null, renders: {} })),
    outputs: {}, history: [{ at: now(), status: "SCRIPT_APPROVED", note: `Planned ${scenes.length} scenes from the approved script.` }], error: null, decision: null,
  };
  mkdirSync(dirOf(deps, p.id), { recursive: true });
  save(deps, p);
  return p;
}

const running = new Map<string, AbortController>();
export const isRunning = (id: string) => running.has(id);

/** Starts (or resumes) rendering in the background. Finished stages are reused. */
export function startRender(deps: ProductionDeps, store: ClientStore, id: string, quality: Quality): Production {
  const p = getProduction(deps, id);
  if (!p || p.client_id !== store.id) throw new NotFound("Production not found");
  if (running.has(id)) throw new Conflict("This Reel is already being produced.");
  if (["APPROVED"].includes(p.status)) throw new Conflict("This Reel is approved. Start a new production to change it.");
  if (quality === "final" && !p.outputs.preview) throw new Conflict("Render and check the preview first; the final render takes much longer.");
  const ctrl = new AbortController();
  running.set(id, ctrl);
  p.error = null;
  p.quality = quality;
  p.decision = null;
  save(deps, p);
  void produce(deps, p, quality, ctrl.signal).finally(() => running.delete(id));
  return p;
}

export function cancelRender(deps: ProductionDeps, id: string): Production {
  const p = getProduction(deps, id);
  if (!p) throw new NotFound("Production not found");
  const ctrl = running.get(id);
  if (!ctrl) throw new Conflict("Nothing is rendering for this Reel.");
  ctrl.abort();
  return p;
}

/** After a restart, a job that was mid-render is marked failed; rendering again resumes it. */
export function recoverProductions(deps: ProductionDeps) {
  for (const p of listProductions(deps)) {
    if (["GENERATING_AUDIO", "BUILDING_SCENES", "ANIMATING", "RENDERING_PREVIEW", "RENDERING_FINAL"].includes(p.status) && !running.has(p.id)) {
      p.error = "KISHTARA stopped during this render. Render again to resume: finished voices and scenes are kept.";
      setStatus(deps, p, "FAILED", p.error);
    }
  }
}

// ---------- Edits ----------

export const ProductionEdit = z.discriminatedUnion("action", [
  z.object({ action: z.literal("edit_line"), scene: z.number().int().min(1), dialogue: z.string().trim().min(1).max(400) }),
  z.object({ action: z.literal("edit_scene"), scene: z.number().int().min(1), shot: z.enum(SHOTS).optional(), move: z.enum(MOVES).optional(),
    claude: z.object({ animation: z.string(), expression: z.string() }).partial().optional(),
    human: z.object({ animation: z.string(), expression: z.string() }).partial().optional() }),
  z.object({ action: z.literal("regenerate_line"), scene: z.number().int().min(1) }),
  z.object({ action: z.literal("subtitles"), on: z.boolean() }),
  z.object({ action: z.literal("cast"), claude: VoiceRef, human: VoiceRef }),
]);

/** Changes one scene or line. Only what changed is redone on the next render. */
export function editProduction(deps: ProductionDeps, id: string, edit: z.infer<typeof ProductionEdit>): Production {
  const p = getProduction(deps, id);
  if (!p) throw new NotFound("Production not found");
  if (running.has(id)) throw new Conflict("Wait for the render to finish or cancel it first.");
  if (p.status === "APPROVED") throw new Conflict("This Reel is approved. Start a new production to change it.");
  const cfg = readConfig(deps.characterRoot);
  const at = (n: number) => {
    const i = n - 1;
    if (!p.scenes[i]) throw new Conflict(`There is no scene ${n}.`);
    return i;
  };
  if (edit.action === "edit_line" || edit.action === "regenerate_line") {
    const i = at(edit.scene);
    if (edit.action === "edit_line") p.scenes[i]!.dialogue = edit.dialogue;
    if (!p.scenes[i]!.dialogue) throw new Conflict("That scene has no spoken line.");
    if (edit.action === "regenerate_line" && p.state[i]!.audio) rmSync(p.state[i]!.audio!.file, { force: true });
    p.state[i] = { ...p.state[i]!, audio: null, frames: null, mouth_max: null, renders: {} };
  } else if (edit.action === "edit_scene") {
    const i = at(edit.scene);
    const s = p.scenes[i]!;
    if (edit.shot) s.camera.shot = edit.shot;
    if (edit.move) s.camera.move = edit.move;
    for (const who of ["claude", "human"] as const) {
      const change = edit[who];
      if (!change) continue;
      if (change.animation) {
        if (!cfg.characters[who].animations[change.animation]) throw new Conflict(`${cfg.characters[who].name} has no animation called ${change.animation}.`);
        s[who].animation = change.animation;
        s[who].gesture = cfg.characters[who].animations[change.animation]!.description;
      }
      if (change.expression) {
        if (!cfg.characters[who].expressions[change.expression]) throw new Conflict(`${cfg.characters[who].name} has no expression called ${change.expression}.`);
        s[who].expression = change.expression;
      }
    }
    p.state[i]!.renders = {};
  } else if (edit.action === "subtitles") {
    p.subtitles = edit.on;
  } else {
    p.cast = { claude: edit.claude, human: edit.human };
    p.state = p.state.map((st, i) => (p.scenes[i]!.dialogue ? { ...st, audio: null, frames: null, mouth_max: null, renders: {} } : st));
  }
  // Earlier outputs no longer match the scenes.
  p.outputs = {};
  p.history.push({ at: now(), status: p.status, note: `Edited: ${edit.action}${"scene" in edit ? ` (scene ${edit.scene})` : ""}.` });
  save(deps, p);
  return p;
}

export const ProductionDecision = z.discriminatedUnion("action", [
  z.object({ action: z.literal("approve") }),
  z.object({ action: z.literal("reject"), note: z.string().trim().min(1, "Say what should change").max(2000) }),
]);
/** A person approves the final Reel for manual publishing, or rejects it. Agents cannot call this. */
export function decideProduction(deps: ProductionDeps, store: ClientStore, id: string, d: z.infer<typeof ProductionDecision>): Production {
  const p = getProduction(deps, id);
  if (!p || p.client_id !== store.id) throw new NotFound("Production not found");
  if (d.action === "approve" && (p.status !== "AWAITING_APPROVAL" || !p.outputs.final)) throw new Conflict("Only a final Reel that passed every check can be approved.");
  p.decision = { action: d.action, note: d.action === "reject" ? d.note : "", at: now() };
  store.audit("user", `production.${d.action === "approve" ? "approved" : "rejected"}`, { production: p.id, item: p.item_id, note: p.decision.note });
  setStatus(deps, p, d.action === "approve" ? "APPROVED" : "REJECTED", d.action === "approve" ? "Approved for manual publishing. Nothing was posted." : d.note);
  return p;
}

// ---------- Pipeline ----------

async function produce(deps: ProductionDeps, p: Production, quality: Quality, signal: AbortSignal): Promise<void> {
  const dir = dirOf(deps, p.id);
  const progress = (label: string, done: number, total: number, scene: number | null = null, eta: number | null = null) => {
    p.progress = { label, done, total, scene, eta_seconds: eta };
    save(deps, p);
  };
  try {
    // 1. Voices, one line at a time, cached.
    setStatus(deps, p, "GENERATING_AUDIO");
    const voiced = p.scenes.filter((s) => s.dialogue);
    for (const [k, s] of voiced.entries()) {
      const i = s.n - 1;
      if (signal.aborted) throw new Error("cancelled");
      const st = p.state[i]!;
      const voice = s.speaker === "claude" ? p.cast.claude : p.cast.human;
      if (st.audio && existsSync(st.audio.file) && st.audio.voice.id === voice.id) continue;
      progress(`Recording ${s.speaker === "claude" ? "Claude" : "the Human"}'s line in scene ${s.n}`, k, voiced.length, s.n);
      const line = await speakLine(deps.voice, s.dialogue, voice);
      st.audio = { file: line.file, seconds: line.seconds, voice, timed: !!line.alignment, captions: makeCaptions(s.dialogue, line.seconds, line.alignment, LEAD, p.keywords) };
      st.frames = Math.max(45, Math.ceil((LEAD + line.seconds + TAIL) * FPS));
      st.renders = {};
      save(deps, p);
    }
    for (const [i, s] of p.scenes.entries()) {
      if (!s.dialogue) p.state[i]!.frames = Math.round(Math.min(5, Math.max(1, s.planned_seconds || 2)) * FPS);
    }

    // 2. Scene jobs with lip-sync curves from each line's audio.
    setStatus(deps, p, "BUILDING_SCENES");
    const characterRoot = deps.characterRoot ?? CHARACTER_ROOT;
    const duo = join(characterRoot, "models", "kishtara_duo.blend");
    if (!existsSync(duo)) throw new Error("The characters' studio file (models/kishtara_duo.blend) is missing. Run npm run characters:build.");
    const assetsKey = hash([statSync(duo).size, statSync(duo).mtimeMs, readFileSync(join(characterRoot, "scripts", "render_scene.py"), "utf8")]);
    const jobs: { i: number; job: object; key: string }[] = [];
    setStatus(deps, p, "ANIMATING");
    for (const [i, s] of p.scenes.entries()) {
      const st = p.state[i]!;
      let mouth: number[] | null = null;
      if (st.audio) {
        const curve = mouthCurve(frameLoudness(await readSamples(st.audio.file)), st.frames!, st.offset, null);
        st.mouth_max = Math.max(...curve);
        mouth = curve;
      }
      const job = {
        frames: st.frames, fps: FPS, ...SIZE[quality], quality, seed: s.n,
        camera: s.camera,
        characters: {
          claude: { animation: s.claude.animation, expression: s.claude.expression, mouth: s.speaker === "claude" ? mouth : null },
          human: { animation: s.human.animation, expression: s.human.expression, mouth: s.speaker === "human" ? mouth : null },
        },
      };
      jobs.push({ i, job, key: hash([job, assetsKey]) });
    }
    save(deps, p);

    // 3. Blender renders each scene; a scene whose inputs did not change is reused.
    setStatus(deps, p, quality === "final" ? "RENDERING_FINAL" : "RENDERING_PREVIEW");
    const sceneDir = join(dir, "scenes");
    mkdirSync(sceneDir, { recursive: true });
    const todo = jobs.filter(({ i, key }) => !(p.state[i]!.renders[quality]?.key === key && existsSync(p.state[i]!.renders[quality]!.file)));
    const totalFrames = todo.reduce((n, t) => n + (t.job as { frames: number }).frames, 0);
    let doneFrames = 0;
    const started = Date.now();
    if (todo.length) {
      const bin = (deps.blender ?? findBlender)();
      if (!bin) throw new Error("Blender was not found. Install it (free, blender.org) or set KISHTARA_BLENDER to its path.");
      for (const { i, job, key } of todo) {
        if (signal.aborted) throw new Error("cancelled");
        const s = p.scenes[i]!;
        const frames = join(sceneDir, `${s.id}-${quality}-frames`);
        rmSync(frames, { recursive: true, force: true });
        const jobFile = join(sceneDir, `${s.id}-${quality}.json`);
        writeFileSync(jobFile, JSON.stringify({ ...job, frames_dir: frames }));
        const want = (job as { frames: number }).frames;
        let last = 0;
        await (deps.runBlender ?? runBlenderProcess)(bin, ["-b", duo, "--python", join(characterRoot, "scripts", "render_scene.py"), "--", jobFile], (line) => {
          const m = line.match(/^PROGRESS (\d+)\/(\d+)/);
          if (!m) return;
          const n = Number(m[1]);
          doneFrames += n - last;
          last = n;
          const rate = (Date.now() - started) / 1000 / Math.max(1, doneFrames);
          progress(`Rendering scene ${s.n} of ${p.scenes.length} (${quality})`, doneFrames, totalFrames, s.n, Math.round(rate * (totalFrames - doneFrames)));
        }, signal);
        const count = existsSync(frames) ? readdirSync(frames).filter((f) => f.endsWith(".png")).length : 0;
        if (count !== want) throw new Error(`Scene ${s.n}: Blender rendered ${count} of ${want} frames.`);
        const out = join(sceneDir, `${s.id}-${quality}-${key}.mp4`);
        await runOk(ffmpeg(), ["-v", "error", "-y", "-framerate", String(FPS), "-start_number", "0", "-i", join(frames, "frame-%04d.png"),
          "-c:v", "libx264", "-crf", quality === "final" ? "16" : "22", "-preset", quality === "final" ? "slow" : "veryfast", "-pix_fmt", "yuv420p", "-r", String(FPS), out], { timeoutMs: 600_000, signal });
        const old = p.state[i]!.renders[quality]?.file;
        if (old && old !== out) rmSync(old, { force: true });
        p.state[i]!.renders[quality] = { file: out, key };
        rmSync(frames, { recursive: true, force: true });
        save(deps, p);
      }
    }

    // 4. Compose: scenes, dialogue and captions into one MP4.
    progress("Composing the video, dialogue and captions", totalFrames, totalFrames);
    const output = await compose(deps, p, quality, signal);
    const checks = await checkReel(output.file, p, quality);
    p.outputs[quality] = { ...output, checks, made_at: now() };
    const failed = checks.filter((c) => !c.ok);
    if (failed.length) {
      p.error = `The ${quality} Reel failed ${failed.length} check(s): ${failed.map((c) => `${c.name}: ${c.detail}`).join(" ")}`;
      setStatus(deps, p, "FAILED", p.error);
      return;
    }
    p.progress = { label: `${quality === "final" ? "Final" : "Preview"} Reel ready`, done: 1, total: 1, scene: null, eta_seconds: null };
    if (quality === "preview") setStatus(deps, p, "PREVIEW_READY", "Every check passed.");
    else {
      setStatus(deps, p, "FINAL_READY", "Every check passed.");
      setStatus(deps, p, "AWAITING_APPROVAL", "Waiting for a person to approve it for manual publishing.");
    }
  } catch (error) {
    const cancelled = signal.aborted;
    p.error = cancelled ? "Cancelled. Render again to resume: finished voices and scenes are kept." : (error as Error).message;
    setStatus(deps, p, cancelled ? "CANCELLED" : "FAILED", p.error);
  }
}

// ---------- Captions ----------

const esc = (t: string) => t.replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]!);

/** One caption as a transparent full-frame PNG: speaker chip, short line, keywords emphasised. */
export function captionHtml(c: Caption, speaker: Who, width: number, height: number): string {
  const u = width / 1080;
  const claude = speaker === "claude";
  const words = c.words.map((w) => (w.emphasis ? `<em>${esc(w.text)}</em>` : esc(w.text))).join(" ");
  // Inside Instagram's safe area: clear of the bottom 420 px of buttons and caption, below the faces.
  return `<!DOCTYPE html><html><head><meta charset="utf-8"><style>${brandAssets().fonts}
html,body{margin:0;width:${width}px;height:${height}px;background:transparent;overflow:hidden}
.box{position:absolute;left:${72 * u}px;right:${72 * u}px;bottom:${470 * u}px;display:flex;flex-direction:column;align-items:center;gap:${10 * u}px}
.who{font:600 ${26 * u}px Inter;letter-spacing:${3 * u}px;padding:${6 * u}px ${16 * u}px;border-radius:${999}px;background:${claude ? "#F7931E" : "#FFF7F5"};color:${claude ? "#1A1A1A" : "#3A0E0F"}}
.line{font:600 ${60 * u}px/1.18 Inter;color:#FFF7F5;text-align:center;padding:${14 * u}px ${26 * u}px;border-radius:${18 * u}px;background:${claude ? "rgba(26,26,26,.82)" : "rgba(58,14,15,.86)"};box-shadow:0 ${6 * u}px ${24 * u}px rgba(0,0,0,.25)}
em{font:italic 600 ${64 * u}px "Playfair Display";color:${claude ? "#F7931E" : "#FFF7F5"};${claude ? "" : `text-decoration:underline;text-decoration-thickness:${4 * u}px;text-underline-offset:${8 * u}px;`}}
</style></head><body><div class="box"><div class="who">${claude ? "CLAUDE" : "HUMAN"}</div><div class="line">${words}</div></div></body></html>`;
}

async function compose(deps: ProductionDeps, p: Production, quality: Quality, signal: AbortSignal): Promise<Omit<Output, "checks" | "made_at">> {
  const dir = join(dirOf(deps, p.id), quality);
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(dir, { recursive: true });
  const { width, height } = SIZE[quality];
  // Scene audio: each line placed after the lead-in and padded to its scene's exact length.
  const parts: string[] = [];
  let t = 0;
  const overlays: { file: string; start: number; end: number }[] = [];
  let renderer: Renderer | null = null;
  try {
    for (const [i, s] of p.scenes.entries()) {
      const st = p.state[i]!;
      const seconds = st.frames! / FPS;
      const wav = join(dir, `${s.id}.wav`);
      const args = st.audio
        ? ["-i", st.audio.file, "-af", `adelay=${Math.round(st.offset / FPS * 1000)}:all=1,apad,atrim=end=${seconds.toFixed(4)}`]
        : ["-f", "lavfi", "-i", `anullsrc=r=48000:cl=mono`, "-t", seconds.toFixed(4)];
      await runOk(ffmpeg(), ["-v", "error", "-y", ...args, "-ar", "48000", "-ac", "1", "-c:a", "pcm_s16le", wav], { timeoutMs: 60_000, signal });
      parts.push(wav);
      if (p.subtitles && st.audio && s.speaker !== "none") {
        renderer ??= await (deps.openRenderer ?? openRenderer)();
        for (const [k, c] of st.audio.captions.entries()) {
          const file = join(dir, `${s.id}-caption-${k + 1}.png`);
          writeFileSync(file, (await renderer.render(captionHtml(c, s.speaker, width, height), { width, height }, "() => true", { transparent: true })).png);
          overlays.push({ file, start: t + c.start, end: Math.min(t + seconds, t + c.end) });
        }
      }
      t += seconds;
    }
  } finally {
    renderer?.close();
  }
  const list = (files: string[]) => files.map((f) => `file '${f.replace(/'/g, "'\\''")}'`).join("\n");
  writeFileSync(join(dir, "audio.txt"), list(parts));
  const dialogue = join(dir, "dialogue.wav");
  await runOk(ffmpeg(), ["-v", "error", "-y", "-f", "concat", "-safe", "0", "-i", join(dir, "audio.txt"), "-c", "copy", dialogue], { timeoutMs: 120_000, signal });
  writeFileSync(join(dir, "video.txt"), list(p.state.map((st) => st.renders[quality]!.file)));
  const video = join(dir, "video.mp4");
  await runOk(ffmpeg(), ["-v", "error", "-y", "-f", "concat", "-safe", "0", "-i", join(dir, "video.txt"), "-c", "copy", video], { timeoutMs: 120_000, signal });
  // Captions are overlaid at their times; dialogue is loudness-normalised with a true-peak ceiling (no clipping).
  const inputs = ["-i", video, ...overlays.flatMap((o) => ["-i", o.file]), "-i", dialogue];
  let chain = "[0:v]null[v0]";
  overlays.forEach((o, k) => { chain += `;[v${k}][${k + 1}:v]overlay=0:0:enable='between(t,${o.start.toFixed(3)},${o.end.toFixed(3)})'[v${k + 1}]`; });
  chain += `;[${overlays.length + 1}:a]loudnorm=I=-16:TP=-1.5:LRA=11,aresample=48000[a]`;
  const file = join(dirOf(deps, p.id), `reel-${quality}.mp4`);
  await runOk(ffmpeg(), ["-v", "error", "-y", ...inputs, "-filter_complex", chain, "-map", `[v${overlays.length}]`, "-map", "[a]",
    "-c:v", "libx264", "-crf", quality === "final" ? "17" : "22", "-preset", quality === "final" ? "slow" : "veryfast", "-pix_fmt", "yuv420p", "-r", String(FPS),
    "-c:a", "aac", "-b:a", "192k", "-ar", "48000", "-ac", "2", "-t", t.toFixed(4), "-movflags", "+faststart", `${file}.part.mp4`], { timeoutMs: 1_800_000, signal });
  renameSync(`${file}.part.mp4`, file);
  writeFileSync(join(dirOf(deps, p.id), `captions-${quality}.json`), JSON.stringify(overlays.map((o) => ({ ...o, file: o.file.split("/").pop() })), null, 2));
  return { file, seconds: t, width, height };
}

// ---------- Quality checks ----------

/** Checks the finished file and the production record. A Reel is only ready when all pass. */
export async function checkReel(file: string, p: Production, quality: Quality): Promise<Check[]> {
  const checks: Check[] = [];
  const add = (name: string, ok: boolean, detail: string) => checks.push({ name, ok, detail });
  const { width, height } = SIZE[quality];
  const probe = JSON.parse((await runOk(ffprobe(), ["-v", "error", "-show_entries", "stream=codec_type,codec_name,width,height,r_frame_rate,pix_fmt,duration:format=duration", "-of", "json", file])).stdout);
  const v = probe.streams.find((s: any) => s.codec_type === "video");
  const a = probe.streams.find((s: any) => s.codec_type === "audio");
  add("Size", v?.width === width && v?.height === height, `${v?.width}×${v?.height}, expected ${width}×${height} (9:16)`);
  add("Frame rate", v?.r_frame_rate === "30/1", `${v?.r_frame_rate}, expected 30/1`);
  add("Encoding", v?.codec_name === "h264" && v?.pix_fmt === "yuv420p" && a?.codec_name === "aac", `video ${v?.codec_name} ${v?.pix_fmt}, audio ${a?.codec_name ?? "missing"}`);
  const expected = p.state.reduce((n, s) => n + (s.frames ?? 0), 0) / FPS;
  const duration = Number(probe.format.duration);
  add("Duration", Math.abs(duration - expected) < 0.15, `${duration.toFixed(2)} s, planned ${expected.toFixed(2)} s`);
  add("Audio present", !!a, a ? "AAC stereo" : "no audio stream");
  const vd = Number(v?.duration), ad = Number(a?.duration);
  add("Audio and video in sync", Number.isFinite(vd) && Number.isFinite(ad) && Math.abs(vd - ad) < 0.1, `video ${vd.toFixed(2)} s, audio ${ad.toFixed(2)} s`);
  // A full decode finds corrupted frames; blackdetect finds black frames; astats finds clipping.
  const scan = await run(ffmpeg(), ["-v", "info", "-hide_banner", "-i", file, "-vf", "blackdetect=d=0.1:pix_th=0.05", "-af", "astats=metadata=0", "-f", "null", "-"], { timeoutMs: 600_000 });
  add("Playable, no corrupted frames", scan.code === 0 && !/Error while decoding|corrupt/i.test(scan.stderr), scan.code === 0 ? "decoded every frame" : `decoder exit ${scan.code}`);
  const black = [...scan.stderr.matchAll(/black_start:([\d.]+)/g)].map((m) => Number(m[1]));
  add("No black frames", !black.length, black.length ? `black from ${black.map((b) => `${b.toFixed(2)} s`).join(", ")}` : "none");
  const peaks = [...scan.stderr.matchAll(/Peak level dB:\s*(-?[\d.]+|-inf)/g)].map((m) => (m[1] === "-inf" ? -Infinity : Number(m[1])));
  const peak = peaks.length ? Math.max(...peaks) : NaN;
  add("No audio clipping", Number.isFinite(peak) && peak < -0.1, `peak ${Number.isFinite(peak) ? peak.toFixed(1) : "?"} dBFS`);
  const speaking = p.scenes.filter((s) => s.dialogue).map((s) => ({ s, st: p.state[s.n - 1]! }));
  const flat = speaking.filter(({ st }) => !(st.mouth_max! >= 0.3));
  add("Character animation and lip-sync", !flat.length, flat.length ? `no mouth movement in scene ${flat.map(({ s }) => s.n).join(", ")}` : `mouths follow the audio in all ${speaking.length} spoken scenes`);
  const ids = (who: Who) => new Set(speaking.filter(({ s }) => (s.speaker === "claude") === (who === "claude")).map(({ st }) => st.audio?.voice.id));
  const cl = ids("claude"), hu = ids("human");
  const one = (set: Set<string | undefined>) => set.size <= 1 && !set.has(undefined);
  const distinct = !cl.size || !hu.size || [...cl][0] !== [...hu][0];
  add("Correct voices", one(cl) && one(hu) && distinct, `Claude: ${p.cast.claude.label}; Human: ${p.cast.human.label}${distinct ? "" : " (the same voice)"}`);
  if (p.subtitles) {
    const n = speaking.reduce((k, { st }) => k + (st.audio?.captions.length ?? 0), 0);
    add("Subtitles", n > 0, `${n} captions`);
  }
  const missing = p.state.filter((st) => !st.renders[quality] || !existsSync(st.renders[quality]!.file)).length;
  add("No missing scenes or assets", !missing, missing ? `${missing} scene video(s) missing` : `${p.scenes.length} scenes rendered with the permanent characters`);
  return checks;
}

/** A file inside a production folder that the dashboard may stream. */
export function productionFile(deps: ProductionDeps, id: string, name: string): string | null {
  if (!getProduction(deps, id) || !/^(reel-(preview|final)\.mp4|(preview|final)\/scene-\d{2}-caption-\d+\.png)$/.test(name)) return null;
  const file = join(dirOf(deps, id), name);
  return existsSync(file) ? file : null;
}
/** A line's audio for previewing in the Voice Studio. */
export function lineAudio(deps: ProductionDeps, id: string, scene: number): string | null {
  const p = getProduction(deps, id);
  const file = p?.state[scene - 1]?.audio?.file;
  return file && existsSync(file) ? file : null;
}
export async function sceneSeconds(file: string) { return mediaSeconds(file); }
