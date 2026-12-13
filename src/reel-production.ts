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
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { CHARACTER_ROOT, findBlender, readConfig, runBlenderProcess } from "./characters.ts";
import type { Draft } from "./domain.ts";
import { captions as makeCaptions, FPS, frameLoudness, mouthCurve, readSamples, type Caption } from "./lipsync.ts";
import { ffmpeg, ffprobe, mediaSeconds, removeTempInside, run, runOk } from "./media-tools.ts";
import { listMusic } from "./reel-video.ts";
import type { Llm } from "./llm.ts";
import { BEAT_PAUSE, BEATS, directMotion, drawLayer, FADE, Graphic as GraphicSchema, layersFor, motion, zoneFor, type Anim, type Beat, type Graphic, type SceneDirection } from "./motion.ts";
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
  /** The 3D story prop built into the scene, or null for the plain studio. */
  prop?: Prop | null;
  background: string;
  /** How this scene starts: a straight cut, or a quick dip through brand burgundy. */
  transition: Transition;
  /** Motion graphics that show what the line is about (drawn by code, animated by FFmpeg). */
  graphics?: Graphic[];
  /** A dramatic sound in the pause after the line. */
  beat?: Beat;
  /** Cut the music for that pause. */
  music_drop?: boolean;
  /** A quick camera punch-in as the line starts (with a shake on a boom). */
  punch_in?: boolean;
  sound_effects: string[];
  visual: string;
  planned_seconds: number;
  /** Render seed; kept when scenes are inserted or removed so unchanged scenes reuse their renders. */
  seed?: number;
}
export interface SceneState {
  audio: { file: string; seconds: number; voice: VoiceRef; timed: boolean; captions: Caption[] } | null;
  frames: number | null;
  /** Frame at which the line's audio starts in the scene. */
  offset: number;
  /** Recording take of the line; a new take is recorded beside the old one, never over it. */
  take?: number;
  mouth_max: number | null;
  renders: Partial<Record<Quality, { file: string; key: string }>>;
}
export type Quality = "preview" | "final";
export const PROPS = ["dashboard", "growth_chart", "funnel", "blueprint", "machine", "chair", "papers", "phone", "checklist", "command_center"] as const;
export type Prop = (typeof PROPS)[number];
export const TRANSITIONS = ["cut", "dip"] as const;
export type Transition = (typeof TRANSITIONS)[number];
/** What each prop shows, for the Scene Studio. */
export const PROP_LABELS: Record<Prop, string> = {
  dashboard: "Analytics screen with climbing bars", growth_chart: "Growth bars rising from the desk", funnel: "Funnel catching leads",
  blueprint: "Strategy blueprint with plan nodes", machine: "Machine swallowing random posts", chair: "Empty client chair",
  papers: "Papers falling from above", phone: "Phone showing an Instagram grid", checklist: "Checklist ticking itself off",
  command_center: "Command centre screens around Claude",
};
/** Keywords in a scene's visual direction, on-screen text or line that call for each prop. First match wins. */
const PROP_CUES: [Prop, RegExp][] = [
  ["machine", /\b(machine|random posts?|throw(s|ing)? (posts?|content)|content mill|spam)\b/i],
  ["funnel", /\b(funnel|leads?|lead gen|pipeline|enquir(y|ies)|inquir(y|ies))\b/i],
  ["chair", /\b(empty (chair|office|room)|no clients?|clients? (leave|walk|left)|walk(s|ing)? away)\b/i],
  ["papers", /\b(invoices?|papers?|paperwork|bills?|receipts?|falling)\b/i],
  ["command_center", /\b(command (center|centre)|automat(e|ion|ed)|control room|workflow|agents? (run|working))\b/i],
  ["blueprint", /\b(blueprint|strategy|plan(ning)?|roadmap|framework|pillars?|brief)\b/i],
  ["checklist", /\b(checklist|check list|steps?|to-?do|tick|rules?|fields?|lines? to add)\b/i],
  ["growth_chart", /\b(growth|grow|followers?|scale|climb|up and to the right)\b/i],
  ["dashboard", /\b(dashboard|analytics|insights?|metrics?|reach|engagement|saves?|shares?|views?|data|numbers?)\b/i],
  ["phone", /\b(phone|instagram|grid|feed|reels?|posts?|caption|profile|scroll(ing)?)\b/i],
];
/**
 * Picks the prop for a scene. `texts` are searched in priority order (the visual direction first, then
 * overlays, on-screen text and the line), so what the writer asked to see wins over a word in the dialogue.
 */
export function pickProp(texts: string | string[], avoid: Prop | null = null): Prop | null {
  let fallback: Prop | null = null;
  for (const text of Array.isArray(texts) ? texts : [texts]) {
    const hits = PROP_CUES.filter(([, re]) => re.test(text)).map(([p]) => p);
    const fresh = hits.find((p) => p !== avoid);
    if (fresh) return fresh;
    fallback ??= hits[0] ?? null;
  }
  return fallback;
}
export const SUBTITLE_SIZES = ["small", "medium", "large"] as const;
export const SUBTITLE_POSITIONS = ["lower", "middle"] as const;
export interface SubtitleStyle { size: (typeof SUBTITLE_SIZES)[number]; position: (typeof SUBTITLE_POSITIONS)[number] }
export const DEFAULT_SUBTITLE_STYLE: SubtitleStyle = { size: "medium", position: "lower" };
/** Optional background music: only a track listed with its licence in brand/music/music.json. */
export interface MusicChoice { file: string; volume: number }
export type Status = "SCRIPT_APPROVED" | "GENERATING_AUDIO" | "BUILDING_SCENES" | "ANIMATING" | "RENDERING_PREVIEW" | "PREVIEW_READY"
  | "RENDERING_FINAL" | "FINAL_READY" | "AWAITING_APPROVAL" | "APPROVED" | "REJECTED" | "FAILED" | "CANCELLED";
export interface Check { name: string; ok: boolean; detail: string }
export interface Output {
  file: string; seconds: number; width: number; height: number; checks: Check[]; made_at: string;
  /** The licensed track used, with its licence, when music was on. */
  music?: string;
  /** How many generated sound effects were mixed in. */
  effects?: number;
  /** How many motion-graphic layers were drawn. */
  graphics?: number;
}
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
  subtitle_style?: SubtitleStyle;
  music?: MusicChoice | null;
  /** Generated sound effects (pops, whooshes, dramatic beats); on by default, kept under the dialogue. */
  sound_effects?: boolean;
  /** Who planned the motion graphics and beats: the Motion Director agent, or rules. */
  motion_by?: "agent" | "rules";
  motion_note?: string;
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
  /** Licensed music folder (brand/music by default). */
  musicDir?: string;
  /** The Claude adapter, for the Motion Director. Without it, rules plan the motion graphics. */
  llm?: Llm;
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
  let prevProp: Prop | null = null;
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
    const overlays = [...s.visual.matchAll(/graphic overlay:\s*([^.;]+)/gi)].map((m) => m[1]!.trim());
    // A story prop that acts out the line; the same prop is not repeated back to back.
    const prop = pickProp([s.visual, overlays.join(" "), s.on_screen_text, dialogue], prevProp);
    // Props stand between the characters, so a scene with one uses a shot that shows it (close-ups would crop it).
    const candidates: Shot[] = prop === "command_center" ? ["claude_close", "duo_medium", "low_angle"]
      : prop ? ["duo_medium", "low_angle", "duo_wide"]
      : word === "both" ? ["duo_medium", "low_angle", "duo_wide"]
      : word === "claude" ? ["claude_close", "duo_medium"]
      : word === "human" ? ["human_close", "human_medium"]
      : speaker === "claude" ? ["claude_close", "duo_medium"] : speaker === "human" ? ["human_medium", "human_close", "duo_medium"] : ["duo_wide", "duo_medium"];
    const shot = candidates.find((c) => c !== prevShot) ?? candidates[0]!;
    let move: Move = s.seconds > 0 && s.seconds < 1.6 ? "static" : moves[i % moves.length]!;
    if (move === prevMove) move = moves[(i + 1) % moves.length]!;
    prevShot = shot;
    prevMove = move;
    const transition: Transition = i > 0 && prop && prop !== prevProp ? "dip" : "cut";
    const sfx = [...(prop ? [`pop as the ${prop.replace("_", " ")} appears`] : []), ...(transition === "dip" ? ["soft whoosh on the transition"] : [])];
    if (prop) prevProp = prop;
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
      prop,
      background: prop ? `${PROP_LABELS[prop]} (3D, built into the scene) in front of the KISHTARA wall logo` : "KISHTARA wall logo",
      transition,
      sound_effects: sfx,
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
  const direction = await directMotion(deps.llm, store, item as never, scenes);
  applyDirection(scenes, direction.plan);
  const music = defaultMusic(deps);
  const p: Production = {
    id: `prod_${randomBytes(5).toString("hex")}`, client_id: store.id, item_id: item.id, topic: item.plan.topic,
    created_at: now(), updated_at: now(), status: "SCRIPT_APPROVED", quality: null,
    progress: { label: "Scene plan ready", done: 0, total: 0, scene: null, eta_seconds: null },
    cast: await currentCast(deps.voice), keywords: item.draft.keywords, subtitles: opts.subtitles ?? true,
    music, sound_effects: true, motion_by: direction.by, motion_note: direction.note,
    scenes, state: scenes.map(() => ({ audio: null, frames: null, offset: Math.round(LEAD * FPS), mouth_max: null, renders: {} })),
    outputs: {}, history: [{ at: now(), status: "SCRIPT_APPROVED", note: `Planned ${scenes.length} scenes from the approved script.` }], error: null, decision: null,
  };
  mkdirSync(dirOf(deps, p.id), { recursive: true });
  save(deps, p);
  return p;
}

/** Gives scenes their order numbers and ids again after an insert or a removal (render seeds stay). */
function renumber(p: Production) {
  p.scenes.forEach((s, i) => { s.n = i + 1; s.id = `scene-${String(i + 1).padStart(2, "0")}`; });
}

/** Puts the motion plan on the scenes. A scene with two or more graphics drops its desk prop to stay uncluttered. */
export function applyDirection(scenes: PlannedScene[], plan: SceneDirection[]) {
  for (const s of scenes) {
    const d = plan.find((x) => x.scene === s.n);
    if (!d) continue;
    s.graphics = d.graphics;
    s.beat = d.beat;
    s.music_drop = d.music_drop;
    s.punch_in = d.punch_in;
    if (d.graphics.length >= 2 && s.prop) {
      s.prop = null;
      s.background = "KISHTARA wall logo";
    }
    const fx = s.sound_effects.filter((x) => !/^(boom|riser|ding|dun-dun) /.test(x));
    if (d.beat !== "none") fx.push(`${d.beat.replace("_", "-")} in the pause after the line${d.music_drop ? " (music drops out)" : ""}`);
    s.sound_effects = fx;
  }
}
/** New productions start with KISHTARA's own Bright track (no licence needed) when it is there. */
function defaultMusic(deps: ProductionDeps): MusicChoice | null {
  const pick = listMusic(deps.musicDir).find((t) => t.file === "kishtara-bright.mp3");
  return pick ? { file: pick.file, volume: 0.6 } : null;
}

/** Asks the Motion Director again (or the rules) for this production's graphics and beats. */
export async function redirectProduction(deps: ProductionDeps, store: ClientStore, id: string): Promise<Production> {
  const p = getProduction(deps, id);
  if (!p) throw new NotFound("Production not found");
  if (running.has(id)) throw new Conflict("Wait for the render to finish or cancel it first.");
  if (p.status === "APPROVED") throw new Conflict("This Reel is approved. Start a new production to change it.");
  const item = store.contentItem(p.item_id);
  if (!item?.draft) throw new Conflict("The Reel script is no longer there.");
  const direction = await directMotion(deps.llm, store, item as never, p.scenes);
  applyDirection(p.scenes, direction.plan);
  p.motion_by = direction.by;
  p.motion_note = direction.note;
  p.outputs = {};
  p.history.push({ at: now(), status: p.status, note: `Motion graphics planned again (${direction.by === "agent" ? "Motion Director" : "rules"}).` });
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
    prop: z.enum(PROPS).nullable().optional(), transition: z.enum(TRANSITIONS).optional(),
    beat: z.enum(["none", "boom", "riser", "ding", "dun_dun"]).optional(), music_drop: z.boolean().optional(), punch_in: z.boolean().optional(),
    graphics: z.array(GraphicSchema).max(3).optional(), on_screen_text: z.string().max(200).optional(),
    claude: z.object({ animation: z.string(), expression: z.string() }).partial().optional(),
    human: z.object({ animation: z.string(), expression: z.string() }).partial().optional() }),
  z.object({ action: z.literal("regenerate_line"), scene: z.number().int().min(1) }),
  z.object({ action: z.literal("subtitles"), on: z.boolean() }),
  z.object({ action: z.literal("subtitle_style"), size: z.enum(SUBTITLE_SIZES), position: z.enum(SUBTITLE_POSITIONS) }),
  z.object({ action: z.literal("music"), file: z.string().max(200).nullable(), volume: z.number().min(0).max(1).default(0.5) }),
  z.object({ action: z.literal("sound_effects"), on: z.boolean() }),
  z.object({ action: z.literal("cast"), claude: VoiceRef, human: VoiceRef }),
  z.object({
    action: z.literal("insert_scene"), after: z.number().int().min(0).describe("0 puts it first"),
    speaker: z.enum(["claude", "human"]), dialogue: z.string().trim().min(1).max(300), on_screen_text: z.string().max(80).default(""),
    visual: z.string().max(400).default(""), characters: z.string().max(200).default(""),
    graphics: z.array(GraphicSchema).max(3).optional(), beat: z.enum(BEATS).default("none"), music_drop: z.boolean().default(false), punch_in: z.boolean().default(false),
  }),
  z.object({ action: z.literal("remove_scene"), scene: z.number().int().min(1) }),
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
    const take = (p.state[i]!.take ?? 1) + (edit.action === "regenerate_line" ? 1 : 0);
    p.state[i] = { ...p.state[i]!, take, audio: null, frames: null, mouth_max: null, renders: {} };
  } else if (edit.action === "edit_scene") {
    const i = at(edit.scene);
    const s = p.scenes[i]!;
    if (edit.shot) s.camera.shot = edit.shot;
    if (edit.move) s.camera.move = edit.move;
    if (edit.prop !== undefined) {
      s.prop = edit.prop;
      s.background = edit.prop ? `${PROP_LABELS[edit.prop]} (3D, built into the scene) in front of the KISHTARA wall logo` : "KISHTARA wall logo";
    }
    if (edit.transition) s.transition = edit.transition;
    if (edit.beat) applyDirection([s], [{ scene: s.n, graphics: s.graphics ?? [], beat: edit.beat, music_drop: edit.music_drop ?? (edit.beat !== "none" && !!s.music_drop), punch_in: edit.punch_in ?? !!s.punch_in }]);
    if (edit.music_drop !== undefined) s.music_drop = edit.music_drop && (s.beat ?? "none") !== "none";
    if (edit.punch_in !== undefined) s.punch_in = edit.punch_in;
    // Graphics and on-screen text are drawn when the Reel is put together, so they never re-render the scene.
    if (edit.graphics) s.graphics = edit.graphics;
    if (edit.on_screen_text !== undefined) s.on_screen_text = edit.on_screen_text;
    // Transitions and beats are applied when the Reel is put together (a beat also lengthens its scene by the
    // pause, which re-renders that scene); camera, prop and character changes re-render the scene.
    const visual = !!(edit.shot || edit.move || edit.prop !== undefined || edit.claude || edit.human);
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
    if (visual) p.state[i]!.renders = {};
  } else if (edit.action === "subtitles") {
    p.subtitles = edit.on;
  } else if (edit.action === "subtitle_style") {
    p.subtitle_style = { size: edit.size, position: edit.position };
  } else if (edit.action === "music") {
    if (edit.file && !listMusic(deps.musicDir).some((t) => t.file === edit.file)) throw new Conflict("That track is not in brand/music/music.json with its licence, so it cannot be used.");
    p.music = edit.file ? { file: edit.file, volume: edit.volume } : null;
  } else if (edit.action === "sound_effects") {
    p.sound_effects = edit.on;
  } else if (edit.action === "insert_scene") {
    if (edit.after > p.scenes.length) throw new Conflict(`There are only ${p.scenes.length} scenes.`);
    // Plan the new line like any other (shot, animation, prop), then give it the direction it came with.
    const draftLike = { script: [{ seconds: 3, visual: edit.visual, voiceover: edit.dialogue, on_screen_text: edit.on_screen_text, speaker: edit.speaker, characters: edit.characters }] } as unknown as Draft;
    const planned = planScenes(draftLike, deps.characterRoot)[0]!;
    const prev = p.scenes[edit.after - 1];
    if (prev && planned.camera.shot === prev.camera.shot) planned.camera.shot = planned.camera.shot === "duo_medium" ? "low_angle" : "duo_medium";
    planned.seed = 1000 + Math.max(0, ...p.scenes.map((x) => x.seed ?? x.n)) + 1;
    applyDirection([planned], [{ scene: planned.n, graphics: edit.graphics ?? (edit.on_screen_text ? [{ kind: "title", text: edit.on_screen_text, emphasis: [] }] : []), beat: edit.beat, music_drop: edit.music_drop, punch_in: edit.punch_in }]);
    for (const x of p.scenes) x.seed ??= x.n;
    p.scenes.splice(edit.after, 0, planned);
    p.state.splice(edit.after, 0, { audio: null, frames: null, offset: Math.round(LEAD * FPS), mouth_max: null, renders: {} });
    renumber(p);
  } else if (edit.action === "remove_scene") {
    at(edit.scene);
    if (p.scenes.length <= 1) throw new Conflict("A Reel needs at least one scene.");
    for (const x of p.scenes) x.seed ??= x.n;
    p.scenes.splice(edit.scene - 1, 1);
    p.state.splice(edit.scene - 1, 1);
    renumber(p);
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
      const line = await speakLine(deps.voice, s.dialogue, voice, st.take ?? 1);
      st.audio = { file: line.file, seconds: line.seconds, voice, timed: !!line.alignment, captions: makeCaptions(s.dialogue, line.seconds, line.alignment, LEAD, p.keywords) };
      st.renders = {};
      save(deps, p);
    }
    // Scene length: lead-in, the line, a tail, and a held pause when the scene has a dramatic beat.
    for (const [i, s] of p.scenes.entries()) {
      const st = p.state[i]!;
      if (st.audio) st.frames = Math.max(45, Math.ceil((LEAD + st.audio.seconds + TAIL + (s.beat && s.beat !== "none" ? BEAT_PAUSE : 0)) * FPS));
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
        frames: st.frames, fps: FPS, ...SIZE[quality], quality, seed: s.seed ?? s.n,
        camera: s.camera,
        ...(s.prop ? { prop: s.prop } : {}),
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
        removeTempInside(dir, frames, /-frames$/); // leftovers of a cancelled render, so the frame count is exact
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
        // Earlier renders of this scene stay on disk; only the temporary frames are removed.
        p.state[i]!.renders[quality] = { file: out, key };
        removeTempInside(dir, frames, /-frames$/);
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
export function captionHtml(c: Caption, speaker: Who, width: number, height: number, style: SubtitleStyle = DEFAULT_SUBTITLE_STYLE): string {
  const u = (width / 1080) * { small: 0.82, medium: 1, large: 1.16 }[style.size];
  const bottom = (style.position === "middle" ? 760 : 470) * (width / 1080);
  const claude = speaker === "claude";
  const words = c.words.map((w) => (w.emphasis ? `<em>${esc(w.text)}</em>` : esc(w.text))).join(" ");
  // Inside Instagram's safe area: clear of the bottom 420 px of buttons and caption, below the faces.
  return `<!DOCTYPE html><html><head><meta charset="utf-8"><style>${brandAssets().fonts}
html,body{margin:0;width:${width}px;height:${height}px;background:transparent;overflow:hidden}
.box{position:absolute;left:${72 * (width / 1080)}px;right:${72 * (width / 1080)}px;bottom:${bottom}px;display:flex;flex-direction:column;align-items:center;gap:${10 * u}px}
.who{font:600 ${26 * u}px Inter;letter-spacing:${3 * u}px;padding:${6 * u}px ${16 * u}px;border-radius:${999}px;background:${claude ? "#F7931E" : "#FFF7F5"};color:${claude ? "#1A1A1A" : "#3A0E0F"}}
.line{font:600 ${60 * u}px/1.18 Inter;color:#FFF7F5;text-align:center;padding:${14 * u}px ${26 * u}px;border-radius:${18 * u}px;background:${claude ? "rgba(26,26,26,.82)" : "rgba(58,14,15,.86)"};box-shadow:0 ${6 * u}px ${24 * u}px rgba(0,0,0,.25)}
em{font:italic 600 ${64 * u}px "Playfair Display";color:${claude ? "#F7931E" : "#FFF7F5"};${claude ? "" : `text-decoration:underline;text-decoration-thickness:${4 * u}px;text-underline-offset:${8 * u}px;`}}
</style></head><body><div class="box"><div class="who">${claude ? "CLAUDE" : "HUMAN"}</div><div class="line">${words}</div></div></body></html>`;
}

const DIP = 0.2;
const BURGUNDY_HEX = "0x3A0E0F";
const MUSIC_MAX = 0.16;
const DEFAULT_MUSIC_DIR = new URL("../brand/music/", import.meta.url).pathname;

export type SoundKind = "pop" | "whoosh" | "boom" | "riser" | "ding" | "dun_dun";
/** How loud each effect sits in the mix (dialogue is normalised to -16 LUFS). Beats land in pauses, so they can be bigger. */
export const SFX_GAINS: Record<SoundKind, number> = { pop: 0.18, whoosh: 0.18, boom: 0.6, riser: 0.32, ding: 0.3, dun_dun: 0.5 };
const lineTimes = (p: Production, i: number, sceneStart: number) => {
  const st = p.state[i]!;
  const start = sceneStart + (st.audio ? st.offset / FPS : 0);
  return { start, end: start + (st.audio?.seconds ?? 0) };
};

/**
 * When each effect plays: a pop as a scene's prop arrives (frame 4), a whoosh on each dip, and the scene's
 * dramatic beat in the pause after its line (a riser instead ends as the next scene starts).
 */
export function soundCues(p: Production): { kind: SoundKind; at: number }[] {
  const cues: { kind: SoundKind; at: number }[] = [];
  let t = 0;
  p.scenes.forEach((s, i) => {
    const len = p.state[i]!.frames! / FPS;
    if (i > 0 && s.transition === "dip") cues.push({ kind: "whoosh", at: Math.max(0, t - 0.25) });
    if (s.prop && s.prop !== p.scenes[i - 1]?.prop) cues.push({ kind: "pop", at: t + 4 / FPS });
    if (s.beat && s.beat !== "none") {
      const line = lineTimes(p, i, t);
      cues.push({ kind: s.beat, at: s.beat === "riser" ? Math.max(line.end - 0.3, t + len - 1.0) : line.end + 0.08 });
    }
    t += len;
  });
  return cues.map((c) => ({ ...c, at: Number(c.at.toFixed(3)) }));
}

/** Where the music cuts out: the pause after each line whose beat has music_drop, until just into the next scene. */
export function musicDrops(p: Production): [number, number][] {
  const out: [number, number][] = [];
  let t = 0;
  p.scenes.forEach((s, i) => {
    const len = p.state[i]!.frames! / FPS;
    if (s.music_drop && s.beat && s.beat !== "none") out.push([Number((lineTimes(p, i, t).end + 0.05).toFixed(3)), Number((t + len + 0.15).toFixed(3))]);
    t += len;
  });
  return out;
}

/**
 * The effects are synthesised here with FFmpeg (no samples, no licences) and made once: a tuned pop, a
 * filtered-noise whoosh, a sub boom, a rising sweep, a bell ding and a two-note dramatic "dun-dun".
 */
export async function soundEffects(deps: ProductionDeps, signal?: AbortSignal): Promise<Record<SoundKind, string>> {
  const dir = join(deps.root, "productions", "sfx");
  mkdirSync(dir, { recursive: true });
  const brass = (f: number) => [1, 2, 3, 4, 5, 6].map((k) => `sin(2*PI*${f * k}*t)/${k}`).join("+");
  const recipes: Record<SoundKind, readonly string[]> = {
    pop: ["-f", "lavfi", "-i", "aevalsrc='0.9*sin(2*PI*(520+900*exp(-t*30))*t)*exp(-t*22)':s=48000:d=0.22"],
    whoosh: ["-f", "lavfi", "-i", "anoisesrc=d=0.5:c=pink:r=48000:a=0.6", "-af", "bandpass=f=1400:w=1800,afade=t=in:d=0.28:curve=exp,afade=t=out:st=0.28:d=0.22"],
    boom: ["-f", "lavfi", "-i", "aevalsrc='0.95*sin(2*PI*(34*t+(70/9)*(1-exp(-t*9))))*exp(-t*2.6)+0.35*(2*random(0)-1)*exp(-t*35)':s=48000:d=1.8", "-af", "lowpass=f=900"],
    riser: ["-f", "lavfi", "-i", "aevalsrc='0.45*sin(2*PI*(180*t+520*t*t))*pow(t/1.0,2)+0.3*(2*random(0)-1)*pow(t/1.0,3)':s=48000:d=1.0", "-af", "highpass=f=200,afade=t=out:st=0.94:d=0.06"],
    ding: ["-f", "lavfi", "-i", "aevalsrc='0.6*sin(2*PI*1046*t)*exp(-t*3)+0.3*sin(2*PI*2637*t)*exp(-t*5)+0.15*sin(2*PI*4186*t)*exp(-t*8)':s=48000:d=1.4"],
    dun_dun: ["-f", "lavfi", "-i", `aevalsrc='0.22*if(lt(t,0.42),(${brass(98)})*min(1,t*60)*exp(-t*2.5),(${brass(92.5)})*min(1,(t-0.42)*60)*exp(-(t-0.42)*1.3))':s=48000:d=2.0`, "-af", "lowpass=f=1800,afade=t=out:st=1.7:d=0.3"],
  };
  const out = {} as Record<SoundKind, string>;
  for (const [name, args] of Object.entries(recipes) as [SoundKind, readonly string[]][]) {
    const file = join(dir, `${name}-v1.wav`);
    if (!existsSync(file)) {
      await runOk(ffmpeg(), ["-v", "error", "-y", ...args, "-ac", "1", "-ar", "48000", "-c:a", "pcm_s16le", `${file}.part.wav`], { timeoutMs: 30_000, signal });
      renameSync(`${file}.part.wav`, file);
    }
    out[name] = file;
  }
  return out;
}

/** A per-scene camera move added at assembly: a quick punch-in as the line starts, and a short shake after a boom. */
export function cameraFx(s: PlannedScene, st: SceneState, width: number, height: number): string | null {
  const boom = s.beat === "boom";
  if (!s.punch_in && !boom) return null;
  const tau = "(on/30)";
  const t0 = (st.offset / FPS).toFixed(3);
  const tb = ((st.offset / FPS) + (st.audio?.seconds ?? 0) + 0.08).toFixed(3);
  const punch = s.punch_in ? `1+0.08*min(1,max(0,${tau}-${t0})/0.12)` : "1";
  const z = boom ? `max(${punch},1.035)` : punch;
  const amp = (12 * width / 1080).toFixed(1);
  const shake = (fn: string, k: number) => (boom ? `+if(gt(${tau},${tb}),${amp}*${fn}(${tau}*${k})*exp(-(${tau}-${tb})*8),0)` : "");
  return `zoompan=z='${z}':x='iw/2-(iw/zoom/2)${shake("sin", 71)}':y='ih/2-(ih/zoom/2)${shake("cos", 53)}':d=1:s=${width}x${height}:fps=30`;
}

async function compose(deps: ProductionDeps, p: Production, quality: Quality, signal: AbortSignal): Promise<Omit<Output, "checks" | "made_at">> {
  // Files are overwritten in place; nothing in the folder is deleted.
  const dir = join(dirOf(deps, p.id), quality);
  mkdirSync(dir, { recursive: true });
  const { width, height } = SIZE[quality];
  // Scene audio: each line placed after the lead-in and padded to its scene's exact length.
  const parts: string[] = [];
  let t = 0;
  const overlays: { file: string; start: number; end: number }[] = [];
  const gfx: { file: string; start: number; end: number; anim: Anim; fadeOut: boolean; x: number; y: number }[] = [];
  const gfxPops: number[] = [];
  const u = width / 1080;
  let renderer: Renderer | null = null;
  try {
    for (const [i, s] of p.scenes.entries()) {
      const st = p.state[i]!;
      const seconds = st.frames! / FPS;
      // Motion graphics: drawn by Chrome in the brand styles, animated below by FFmpeg.
      if (s.graphics?.length) {
        renderer ??= await (deps.openRenderer ?? openRenderer)();
        const zone = zoneFor(s.camera.shot);
        const lineStart = st.audio ? st.offset / FPS : 0.2;
        const lineEnd = lineStart + (st.audio?.seconds ?? Math.max(0.8, seconds - 0.6));
        for (const [k, layer] of layersFor(s.graphics, zone, u, lineStart, lineEnd, seconds).entries()) {
          const file = join(dir, `${s.id}-gfx-${String(k + 1).padStart(2, "0")}.png`);
          writeFileSync(file, await drawLayer(renderer, layer, zone, u));
          gfx.push({ file, start: t + layer.start, end: t + layer.end, anim: layer.anim, fadeOut: layer.fadeOut, x: Math.round(zone.x * u), y: Math.round(zone.y * u) });
          if (layer.pop) gfxPops.push(t + layer.start);
        }
      }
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
          writeFileSync(file, (await renderer.render(captionHtml(c, s.speaker, width, height, p.subtitle_style), { width, height }, "() => true", { transparent: true })).png);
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

  // Video: scene clips joined in order. A "dip" scene fades in from brand burgundy and the scene before it
  // fades out to it (DIP seconds each side), so the total length never changes. The Reel opens and closes the same way.
  const clips = p.state.map((st) => st.renders[quality]!.file);
  const seconds = p.state.map((st) => st.frames! / FPS);
  const dipIn = (i: number) => i === 0 || p.scenes[i]!.transition === "dip";
  const dipOut = (i: number) => i === p.scenes.length - 1 || p.scenes[i + 1]?.transition === "dip";
  const inputs: string[] = [...clips.flatMap((f) => ["-i", f])];
  const graph: string[] = [];
  clips.forEach((_, i) => {
    const f: string[] = [];
    const cam = cameraFx(p.scenes[i]!, p.state[i]!, width, height);
    if (cam) f.push(cam);
    if (dipIn(i)) f.push(`fade=t=in:st=0:d=${DIP}:color=${BURGUNDY_HEX}`);
    if (dipOut(i)) f.push(`fade=t=out:st=${(seconds[i]! - DIP).toFixed(4)}:d=${DIP}:color=${BURGUNDY_HEX}`);
    graph.push(`[${i}:v]${f.length ? f.join(",") : "null"},setpts=PTS-STARTPTS[c${i}]`);
  });
  graph.push(`${clips.map((_, i) => `[c${i}]`).join("")}concat=n=${clips.length}:v=1:a=0[v0]`);
  let next = clips.length;
  let v = 0;
  // Graphics first (under the subtitles): each a looped transparent picture with its entrance and exit.
  for (const g of gfx) {
    inputs.push("-loop", "1", "-framerate", String(FPS), "-t", g.end.toFixed(3), "-i", g.file);
    const fades = [FADE[g.anim] ? `fade=t=in:st=${g.start.toFixed(3)}:d=${FADE[g.anim]}:alpha=1` : "", g.fadeOut ? `fade=t=out:st=${Math.max(g.start, g.end - 0.15).toFixed(3)}:d=0.15:alpha=1` : ""].filter(Boolean);
    graph.push(`[${next++}:v]format=rgba${fades.length ? "," + fades.join(",") : ""}[g${v}]`);
    const m = motion(g.anim, g.x, g.y, g.start, u);
    graph.push(`[v${v}][g${v}]overlay=x='${m.x}':y='${m.y}':eval=frame:enable='between(t,${g.start.toFixed(3)},${g.end.toFixed(3)})'[v${v + 1}]`);
    v++;
  }
  for (const o of overlays) {
    inputs.push("-i", o.file);
    graph.push(`[v${v}][${next++}:v]overlay=0:0:enable='between(t,${o.start.toFixed(3)},${o.end.toFixed(3)})'[v${v + 1}]`);
    v++;
  }
  const vOut = `[v${v}]`;

  // Audio: dialogue is loudness-normalised first; quiet generated effects and optional licensed music sit under it.
  inputs.push("-i", dialogue);
  const dIn = next++;
  graph.push(`[${dIn}:a]loudnorm=I=-16:TP=-2:LRA=11,aresample=48000,aformat=channel_layouts=stereo[dlg]`);
  const beds: string[] = [];
  // Graphic arrivals get a soft pop too (at most one every 0.6 s, so it never chatters).
  const soft = gfxPops.sort((a, b) => a - b).filter((at, i, a) => i === 0 || at - a[i - 1]! >= 0.6).map((at) => ({ kind: "pop" as SoundKind, at, gain: 0.08 }));
  const effects = p.sound_effects === false ? [] : [...soundCues(p).map((c) => ({ ...c, gain: SFX_GAINS[c.kind] })), ...soft];
  if (effects.length) {
    const sfx = await soundEffects(deps, signal);
    effects.forEach((e, k) => {
      inputs.push("-i", sfx[e.kind]);
      graph.push(`[${next++}:a]aformat=channel_layouts=stereo,volume=${e.gain},adelay=${Math.round(e.at * 1000)}:all=1[fx${k}]`);
      beds.push(`[fx${k}]`);
    });
  }
  const music = p.music ? listMusic(deps.musicDir).find((m) => m.file === p.music!.file) : undefined;
  if (p.music && !music) throw new Error(`The music track ${p.music.file} is no longer in brand/music/music.json, so it cannot be used.`);
  if (music) {
    inputs.push("-stream_loop", "-1", "-i", join(deps.musicDir ?? DEFAULT_MUSIC_DIR, music.file));
    // Music ducks under the voices (sidechain) and never rises above MUSIC_MAX of full scale.
    // Music drops out for the punchline pauses, then comes back.
    const drops = musicDrops(p);
    const drop = drops.length ? `,volume=eval=frame:volume='if(${drops.map(([a, b]) => `between(t,${a},${b})`).join("+")},0,1)'` : "";
    graph.push(`[${next++}:a]aformat=channel_layouts=stereo,aresample=48000,volume=${(MUSIC_MAX * p.music!.volume).toFixed(3)}${drop},afade=t=in:d=1,afade=t=out:st=${Math.max(0, t - 1.5).toFixed(3)}:d=1.5[mus]`);
    graph.push(`[dlg]asplit=2[dlg][key]`);
    graph.push(`[mus][key]sidechaincompress=threshold=0.03:ratio=8:attack=20:release=400[duck]`);
    beds.push("[duck]");
  }
  if (beds.length) graph.push(`[dlg]${beds.join("")}amix=inputs=${beds.length + 1}:duration=first:normalize=0,alimiter=limit=0.89:level=false[a]`);
  else graph.push(`[dlg]anull[a]`);
  const file = join(dirOf(deps, p.id), `reel-${quality}.mp4`);
  await runOk(ffmpeg(), ["-v", "error", "-y", ...inputs, "-filter_complex", graph.join(";"), "-map", vOut, "-map", "[a]",
    "-c:v", "libx264", "-crf", quality === "final" ? "17" : "22", "-preset", quality === "final" ? "slow" : "veryfast", "-pix_fmt", "yuv420p", "-r", String(FPS),
    "-c:a", "aac", "-b:a", "192k", "-ar", "48000", "-ac", "2", "-t", t.toFixed(4), "-movflags", "+faststart", `${file}.part.mp4`], { timeoutMs: 1_800_000, signal });
  renameSync(`${file}.part.mp4`, file);
  writeFileSync(join(dirOf(deps, p.id), `captions-${quality}.json`), JSON.stringify(overlays.map((o) => ({ ...o, file: o.file.split("/").pop() })), null, 2));
  return { file, seconds: t, width, height, ...(music ? { music: `${music.title} by ${music.artist} (${music.license})` } : {}), effects: effects.length, graphics: gfx.length };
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
/** One rendered scene clip, for the Preview Studio (silent; the full Reel has the sound). */
export function sceneClip(deps: ProductionDeps, id: string, scene: number, quality: Quality): string | null {
  const file = getProduction(deps, id)?.state[scene - 1]?.renders[quality]?.file;
  return file && existsSync(file) ? file : null;
}
/** A line's audio for previewing in the Voice Studio. */
export function lineAudio(deps: ProductionDeps, id: string, scene: number): string | null {
  const p = getProduction(deps, id);
  const file = p?.state[scene - 1]?.audio?.file;
  return file && existsSync(file) ? file : null;
}
export async function sceneSeconds(file: string) { return mediaSeconds(file); }
