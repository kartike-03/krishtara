/**
 * KISHTARA's permanent Reel characters (Claude AI and Human).
 *
 * The definitions live in assets/characters/characters.json, the real 3D assets (Blender files, rigged
 * GLB exports, previews) next to it, and manifest.json records what the last Blender build produced.
 * This module checks those assets, serves them safely, and renders Reel clips of the characters with
 * Blender (free, local), encoding the frames with FFmpeg. Nothing here calls a paid service.
 */
import { spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { z } from "zod";
import { ffmpeg, ffprobe, removeTempInside, run, runOk } from "./media-tools.ts";

export const CHARACTER_ROOT = fileURLToPath(new URL("../assets/characters/", import.meta.url));

const Animation = z.object({ description: z.string(), loop: z.boolean(), talk: z.boolean(), expression: z.string() });
const Character = z.object({
  name: z.string(), role: z.string(), description: z.string(), design_rules: z.array(z.string()),
  colours: z.record(z.string(), z.string().regex(/^#[0-9A-Fa-f]{6}$/)), height_m: z.number().positive(),
  files: z.object({ blend: z.string(), glb: z.string(), preview: z.string() }), face_mesh: z.string(),
  expressions: z.record(z.string(), z.record(z.string(), z.number().min(0).max(1))),
  animations: z.record(z.string(), Animation),
});
export const CharacterConfig = z.object({
  version: z.number(), about: z.string(),
  references: z.record(z.string(), z.string()),
  environment: z.object({ name: z.string(), description: z.string(), colours: z.record(z.string(), z.string()) }),
  characters: z.object({ claude: Character, human: Character }),
  duo: z.object({ files: z.object({ blend: z.string(), preview: z.string() }), staging: z.string() }),
});
export type CharacterConfig = z.infer<typeof CharacterConfig>;
export type CharacterId = keyof CharacterConfig["characters"];
export const CHARACTER_IDS: CharacterId[] = ["claude", "human"];

type ManifestEntry = { files: Record<string, { bytes: number; sha256: string }>; built_at: string; shape_keys?: string[]; actions?: Record<string, { frames: number }>;
  vertices?: number; triangles?: number; bones?: string[]; bounds_m?: { width: number; depth: number; height: number }; materials?: string[] };
type Manifest = { characters: Partial<Record<CharacterId, ManifestEntry>>; duo?: ManifestEntry; blender?: string; fast_preview?: boolean };

export function readConfig(root = CHARACTER_ROOT): CharacterConfig {
  return CharacterConfig.parse(JSON.parse(readFileSync(join(root, "characters.json"), "utf8")));
}

function readManifest(root: string): Manifest | null {
  const file = join(root, "manifest.json");
  return existsSync(file) ? (JSON.parse(readFileSync(file, "utf8")) as Manifest) : null;
}

const hashes = new Map<string, { mtime: number; sha: string }>();
function sha256(file: string): string {
  const mtime = statSync(file).mtimeMs;
  const hit = hashes.get(file);
  if (hit && hit.mtime === mtime) return hit.sha;
  const sha = createHash("sha256").update(readFileSync(file)).digest("hex");
  hashes.set(file, { mtime, sha });
  return sha;
}

const url = (rel: string, sha?: string) => `/characters/assets/${rel}${sha ? `?v=${sha.slice(0, 10)}` : ""}`;
const expressionPreview = (id: string, name: string) => `previews/expressions/${id}-${name.toLowerCase()}.png`;

/** Every character with its asset status. A character is READY only when every file exists, matches the
 *  build manifest, and the build produced every shape key and action its definition relies on. */
export function characterLibrary(root = CHARACTER_ROOT) {
  const cfg = readConfig(root);
  const manifest = readManifest(root);
  const check = (rel: string, entry?: ManifestEntry) => {
    const file = join(root, rel);
    if (!existsSync(file)) return { file: rel, ok: false, problem: "missing" };
    const sha = sha256(file);
    const want = entry?.files[rel]?.sha256;
    if (want && want !== sha) return { file: rel, ok: false, problem: "changed since the last build", sha };
    return { file: rel, ok: true, bytes: statSync(file).size, sha };
  };
  const characters = CHARACTER_IDS.map((id) => {
    const c = cfg.characters[id];
    const built = manifest?.characters[id];
    const problems: string[] = [];
    const files = [c.files.blend, c.files.glb, c.files.preview, `previews/${id}-expressions.png`, ...Object.keys(c.expressions).map((e) => expressionPreview(id, e))].map((f) => check(f, built));
    for (const f of files) if (!f.ok) problems.push(`${f.file}: ${f.problem}`);
    if (!built) problems.push("Not built yet: run npm run characters:build");
    else {
      const keys = new Set(built.shape_keys ?? []);
      for (const [name, weights] of Object.entries(c.expressions)) for (const k of Object.keys(weights)) if (!keys.has(k)) problems.push(`Expression ${name} needs shape key ${k}, which the model does not have`);
      for (const a of Object.keys(c.animations)) if (!built.actions?.[a]) problems.push(`Animation ${a} is missing from the model`);
    }
    const sha = (rel: string) => files.find((f) => f.file === rel)?.sha;
    return {
      id, name: c.name, role: c.role, description: c.description, design_rules: c.design_rules, colours: c.colours,
      expressions: Object.entries(c.expressions).map(([name, weights]) => ({ name, weights, preview: url(expressionPreview(id, name), sha(expressionPreview(id, name))) })),
      animations: Object.entries(c.animations).map(([name, a]) => ({ name, ...a, frames: built?.actions?.[name]?.frames ?? null })),
      face_mesh: c.face_mesh,
      preview: url(c.files.preview, sha(c.files.preview)), sheet: url(`previews/${id}-expressions.png`, sha(`previews/${id}-expressions.png`)),
      glb: url(c.files.glb, sha(c.files.glb)), blend: url(c.files.blend),
      stats: built ? { vertices: built.vertices, triangles: built.triangles, bones: built.bones?.length, shape_keys: built.shape_keys?.length, bounds_m: built.bounds_m, built_at: built.built_at } : null,
      files, status: problems.length ? "NEEDS_BUILD" : "READY", problems,
    };
  });
  const duoFiles = [cfg.duo.files.blend, cfg.duo.files.preview].map((f) => check(f, manifest?.duo));
  return {
    environment: cfg.environment,
    characters,
    duo: { staging: cfg.duo.staging, preview: url(cfg.duo.files.preview, duoFiles[1]?.sha), files: duoFiles, status: duoFiles.every((f) => f.ok) && manifest?.duo ? "READY" : "NEEDS_BUILD" },
    references: Object.fromEntries(Object.entries(cfg.references).map(([k, rel]) => [k, existsSync(join(root, rel)) ? url(rel) : null])),
    build: manifest ? { blender: manifest.blender ?? null, fast_preview: !!manifest.fast_preview } : null,
  };
}

/** A short, factual brief of both characters for any agent planning a Reel scene with them. */
export function characterBrief(root = CHARACTER_ROOT): string {
  const cfg = readConfig(root);
  return CHARACTER_IDS.map((id) => {
    const c = cfg.characters[id];
    return `${c.name} (${id}): ${c.description} Rules: ${c.design_rules.join(" ")} Expressions: ${Object.keys(c.expressions).join(", ")}. Animations: ${Object.keys(c.animations).join(", ")}.`;
  }).join("\n");
}

const TYPES: Record<string, string> = { ".glb": "model/gltf-binary", ".png": "image/png", ".blend": "application/octet-stream" };

/** Only models, previews, references and textures are served; nothing outside the character folder. */
export function characterFile(root: string, rel: string): { path: string; type: string; download: boolean } | null {
  if (!/^(models\/[\w-]+\.(glb|blend)|previews\/(expressions\/)?[\w-]+\.png|references\/[\w-]+\.png|textures\/[\w-]+\.png)$/.test(rel)) return null;
  const base = resolve(root);
  const path = resolve(base, rel);
  if (!path.startsWith(base + sep) || !existsSync(path)) return null;
  const ext = rel.slice(rel.lastIndexOf("."));
  return { path, type: TYPES[ext]!, download: ext === ".blend" };
}

// ---------- Blender ----------

export function findBlender(env: NodeJS.ProcessEnv = process.env): string | null {
  const candidates = [env.KISHTARA_BLENDER, "/Applications/Blender.app/Contents/MacOS/Blender", "/opt/homebrew/bin/blender", "/usr/local/bin/blender", "/usr/bin/blender", "/snap/bin/blender"];
  return candidates.find((c): c is string => !!c && existsSync(c)) ?? null;
}

// ---------- Reel clips ----------

const Performance = z.object({ animation: z.string(), expression: z.string(), talk: z.boolean().optional() });
export const ClipRequest = z.object({
  shot: z.enum(["duo", "claude", "human"]),
  seconds: z.number().min(1).max(15),
  quality: z.enum(["preview", "final"]),
  claude: Performance,
  human: Performance,
});
export type ClipRequest = z.infer<typeof ClipRequest>;
export type Clip = { id: string; status: "QUEUED" | "RENDERING" | "READY" | "FAILED"; request: ClipRequest; created_at: string; finished_at?: string;
  progress: { done: number; total: number }; error?: string; file?: string; seconds?: number; width?: number; height?: number };

export type ClipDeps = {
  root?: string;                 // the character asset folder
  dir: string;                   // where clips are stored (output/characters/clips)
  blender?: () => string | null;
  /** Runs Blender; calls onLine for each output line. Replaceable in tests. */
  runBlender?: (bin: string, args: string[], onLine: (line: string) => void) => Promise<void>;
};

const QUALITY = { preview: { width: 540, height: 960, samples: 12 }, final: { width: 1080, height: 1920, samples: 32 } };

/** Checks the requested animations and expressions exist; throws a readable error otherwise. */
export function validateClip(req: ClipRequest, root = CHARACTER_ROOT): ClipRequest {
  const cfg = readConfig(root);
  for (const id of CHARACTER_IDS) {
    if (req.shot !== "duo" && req.shot !== id) continue;
    const c = cfg.characters[id], p = req[id];
    if (!c.animations[p.animation]) throw new Error(`${c.name} has no animation called ${p.animation}.`);
    if (!c.expressions[p.expression]) throw new Error(`${c.name} has no expression called ${p.expression}.`);
  }
  return req;
}

const clipFile = (deps: ClipDeps, id: string) => join(deps.dir, id, "clip.json");
function saveClip(deps: ClipDeps, clip: Clip) {
  mkdirSync(join(deps.dir, clip.id), { recursive: true });
  writeFileSync(clipFile(deps, clip.id), JSON.stringify(clip, null, 2));
}

export function listClips(deps: ClipDeps): Clip[] {
  if (!existsSync(deps.dir)) return [];
  return readdirSync(deps.dir).filter((d) => /^clip_\w+$/.test(d) && existsSync(clipFile(deps, d)))
    .map((d) => JSON.parse(readFileSync(clipFile(deps, d), "utf8")) as Clip)
    .sort((a, b) => b.created_at.localeCompare(a.created_at));
}

export function getClip(deps: ClipDeps, id: string): Clip | null {
  if (!/^clip_\w+$/.test(id) || !existsSync(clipFile(deps, id))) return null;
  return JSON.parse(readFileSync(clipFile(deps, id), "utf8")) as Clip;
}

/** After a restart, a clip that was rendering will never finish: say so instead of showing it as busy. */
export function recoverClips(deps: ClipDeps) {
  for (const c of listClips(deps)) if (c.status === "QUEUED" || c.status === "RENDERING") saveClip(deps, { ...c, status: "FAILED", error: "KISHTARA stopped before this clip finished. Render it again." });
}

let queue: Promise<unknown> = Promise.resolve();

export function startClip(deps: ClipDeps, request: ClipRequest): Clip {
  const req = validateClip(ClipRequest.parse(request), deps.root);
  const clip: Clip = { id: `clip_${randomUUID().replace(/-/g, "").slice(0, 10)}`, status: "QUEUED", request: req, created_at: new Date().toISOString(), progress: { done: 0, total: Math.round(req.seconds * 30) } };
  saveClip(deps, clip);
  queue = queue.then(() => renderClip(deps, clip)).catch(() => undefined); // one Blender at a time; renderClip records its own failures
  return clip;
}

/** Runs Blender headless, streaming its output lines. An abort signal stops it (render cancellation). */
export function runBlenderProcess(bin: string, args: string[], onLine: (line: string) => void, signal?: AbortSignal): Promise<void> {
  return new Promise((resolvePromise, reject) => {
    const child = spawn(bin, args, { stdio: ["ignore", "pipe", "pipe"], signal });
    let tail = "", buffer = "";
    const feed = (chunk: Buffer) => {
      buffer += chunk.toString();
      const lines = buffer.split("\n");
      buffer = lines.pop() ?? "";
      for (const l of lines) { onLine(l); tail = (tail + "\n" + l).slice(-2000); }
    };
    child.stdout.on("data", feed);
    child.stderr.on("data", feed);
    child.on("error", reject);
    child.on("close", (code) => (code === 0 ? resolvePromise() : reject(new Error(`Blender exited with code ${code}: ${tail.split("\n").filter((l) => /error|Error|Traceback/.test(l)).slice(-3).join(" ") || "see the terminal"}`))));
  });
}

async function renderClip(deps: ClipDeps, clip: Clip): Promise<void> {
  const root = deps.root ?? CHARACTER_ROOT;
  const dir = join(deps.dir, clip.id);
  const frames = join(dir, "frames");
  const update = (patch: Partial<Clip>) => { Object.assign(clip, patch); saveClip(deps, clip); };
  try {
    const bin = (deps.blender ?? findBlender)();
    if (!bin) throw new Error("Blender was not found. Install it (free, blender.org) or set KISHTARA_BLENDER to its path.");
    const duo = join(root, readConfig(root).duo.files.blend);
    if (!existsSync(duo)) throw new Error("The character models are not built yet. Run npm run characters:build.");
    const q = QUALITY[clip.request.quality];
    const job = { ...clip.request, ...q, frames_dir: frames };
    writeFileSync(join(dir, "job.json"), JSON.stringify(job, null, 2));
    update({ status: "RENDERING", width: q.width, height: q.height });
    let last = 0;
    await (deps.runBlender ?? runBlenderProcess)(bin, ["-b", duo, "--python", join(root, "scripts", "render_clip.py"), "--", join(dir, "job.json")], (line) => {
      const m = line.match(/^PROGRESS (\d+)\/(\d+)/);
      if (m && Date.now() - last > 1000) { last = Date.now(); update({ progress: { done: Number(m[1]), total: Number(m[2]) } }); }
    });
    const expected = Math.round(clip.request.seconds * 30); // from the request, not from what Blender reported
    const count = existsSync(frames) ? readdirSync(frames).filter((f) => f.endsWith(".png")).length : 0;
    if (count !== expected) throw new Error(`Blender rendered ${count} of ${expected} frames.`);
    const out = join(dir, "clip.mp4");
    await runOk(ffmpeg(), ["-v", "error", "-y", "-framerate", "30", "-i", join(frames, "frame-%05d.png"), "-c:v", "libx264", "-preset", "medium", "-crf", "18",
      "-pix_fmt", "yuv420p", "-color_primaries", "bt709", "-color_trc", "bt709", "-colorspace", "bt709", "-movflags", "+faststart", out], { timeoutMs: 600_000 });
    // Only a file that decodes, at the right size and length, counts as a finished clip.
    const probe = await run(ffprobe(), ["-v", "error", "-select_streams", "v:0", "-show_entries", "stream=width,height,nb_frames:format=duration", "-of", "json", out]);
    const info = JSON.parse(probe.stdout || "{}") as { streams?: { width: number; height: number; nb_frames?: string }[]; format?: { duration?: string } };
    const s = info.streams?.[0];
    const seconds = Number(info.format?.duration ?? 0);
    if (!s || s.width !== q.width || s.height !== q.height || Math.abs(seconds - clip.request.seconds) > 0.1) throw new Error("The encoded clip did not match the requested size or length.");
    await runOk(ffmpeg(), ["-v", "error", "-i", out, "-f", "null", "-"], { timeoutMs: 300_000 });
    removeTempInside(dir, frames, /^frames$/); // the encoded, verified clip.mp4 stays
    update({ status: "READY", file: "clip.mp4", seconds, progress: { done: expected, total: expected }, finished_at: new Date().toISOString() });
  } catch (error) {
    update({ status: "FAILED", error: (error as Error).message, finished_at: new Date().toISOString() });
  }
}

export function clipVideo(deps: ClipDeps, id: string): string | null {
  const clip = getClip(deps, id);
  if (!clip || clip.status !== "READY" || !clip.file) return null;
  const path = join(deps.dir, id, clip.file);
  return existsSync(path) ? path : null;
}
