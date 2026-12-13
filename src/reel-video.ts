/// <reference lib="dom" />
import { createHash } from "node:crypto";
import { copyFileSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import type { ReelLayer, ReelProps, ReelScene, Rect, Transition } from "../remotion/types.ts";
import { explainError, type Llm } from "./llm.ts";
import { ffmpeg, findTool, removeTempInside, runOk } from "./media-tools.ts";
import { decodePng } from "./png.ts";
import { muxAudio, verifyVideo, type Check } from "./reel-audio.ts";
import { renderSilentVideo } from "./reel-render.ts";
import { captionsFor, fitTimeline, FPS, LEAD_FRAMES, MAX_SECONDS, toSrt, TRANSITION_FRAMES } from "./reel-timeline.ts";
import { findChrome, NO_CHROME, openRenderer, type Renderer } from "./render.ts";
import { FORMATS, slideHtml } from "./slides.ts";
import { runSpecialist } from "./specialist.ts";
import { Conflict, type ClientStore, type ContentItem } from "./store.ts";
import { draftHash, runVisuals, serial, startVisuals, type StudioDeps, type VisualSet } from "./studio.ts";
import { castVoices, defaultVoice, listVoices, speak, type Voice } from "./tts.ts";
import { palette, type Palette } from "./visual.ts";
import { zip } from "./zip.ts";

/**
 * The Reel video engine: a Reel's passed Visual Studio frames + its script → layer cut-outs →
 * local voiceover → timeline and captions → Remotion render → FFmpeg audio mix → MP4 checks →
 * Brand Guardian → approval queue. Free and local throughout. Nothing here publishes anything.
 */
export type VideoStatus = "GENERATING" | "READY" | "NEEDS_ATTENTION" | "FAILED" | "APPROVED" | "REJECTED";
export const VideoOptions = z.object({
  voice: z.boolean().default(true),
  /** A voice from /api/meta's voice list; null uses the default. */
  voice_id: z.string().max(80).nullable().default(null),
  voice_volume: z.number().min(0).max(2).default(1),
  /** Words per minute. */
  speed: z.number().int().min(150).max(230).default(180),
  captions: z.boolean().default(true),
  /** A track listed in brand/music/music.json, or null for none. */
  music: z.string().max(120).nullable().default(null),
  music_volume: z.number().min(0).max(1).default(0.15),
});
export type VideoOptions = z.infer<typeof VideoOptions>;

export interface VideoScene {
  n: number;
  /** The Visual Studio slide this scene's frame comes from (the cover is slide 1). */
  slide: number;
  frame: string;
  slide_revision: number;
  on_screen_text: string;
  voiceover: string;
  /** Who speaks this scene's line, from the script; scenes made before conversations have none. */
  speaker?: "claude" | "human" | "none";
  /** True when a person changed this scene's voiceover for the video. */
  edited: boolean;
  planned_seconds: number;
  speech_seconds: number | null;
  start: number | null;
  seconds: number | null;
  transition: Transition | null;
  captions: number;
  layers: number;
  revision: number;
}
export interface ReelVideo {
  id: string;
  item_id: string;
  set_id: string;
  status: VideoStatus;
  /** Relative to the output folder. */
  dir: string;
  options: VideoOptions;
  voice: string | null;
  scenes: VideoScene[];
  seconds: number | null;
  /** Goes up each time the MP4 is made again; earlier files move to history/. */
  revision: number;
  qa: Check[];
  review: { verdict: "pass" | "revise"; findings: string } | null;
  notes: string[];
  progress: { step: string; done: number; total: number; scene: number | null } | null;
  error: string | null;
  note: string | null;
  draft_hash: string;
  /** Which frame revisions the video was made from. */
  frames_key: string;
  history: ({ at: string; actor: string; event: string } & Record<string, unknown>)[];
  created_at: string;
  decided_at: string | null;
}

export interface VideoDeps extends StudioDeps {
  /** Replaces the Remotion render, for tests. */
  renderSilent?: typeof renderSilentVideo;
  /** Replaces text-to-speech, for tests. */
  speak?: typeof speak;
  voices?: () => Promise<Voice[]>;
  /** Where licensed music lives. Defaults to brand/music. */
  musicDir?: string;
}

const BRAND = new URL("../brand/", import.meta.url);
const TAGLINE = "Promote. Connect. Grow.";
const CAPTION_TOP = 1350;
const CAPTION_LOW = 1532;
const QUEUE: ContentItem["status"][] = ["AWAITING_APPROVAL", "APPROVED"];
const framesKey = (set: VisualSet) => set.slides.map((s) => `${s.n}:${s.revision}`).join(",");

/* ---------- Licensed music ---------- */

export const MusicTrack = z.object({
  file: z.string().regex(/^[\w.-]+\.(mp3|m4a|wav|aac)$/i),
  title: z.string().min(1),
  artist: z.string().min(1),
  license: z.string().min(3),
  source: z.string().min(3),
  attribution: z.string().default(""),
});
export type MusicTrack = z.infer<typeof MusicTrack>;
/** Tracks listed in music.json with their licence and source, whose file exists. Nothing else is offered. */
export function listMusic(dir = new URL("music/", BRAND).pathname): MusicTrack[] {
  const manifest = join(dir, "music.json");
  if (!existsSync(manifest)) return [];
  try {
    const parsed = z.array(MusicTrack).safeParse(JSON.parse(readFileSync(manifest, "utf8")));
    return parsed.success ? parsed.data.filter((t) => existsSync(join(dir, t.file))) : [];
  } catch {
    return [];
  }
}

/* ---------- Frame layers ---------- */

/** Runs in the rendered slide: where each piece of text, item and icon is, in reveal order. */
export const LAYERS = String(() => {
  const W = 1080, H = 1920, P = 6;
  const clamp = (r: { left: number; top: number; right: number; bottom: number }) => {
    const x = Math.max(0, Math.floor(r.left) - P), y = Math.max(0, Math.floor(r.top) - P);
    return { x, y, w: Math.min(W, Math.ceil(r.right) + P) - x, h: Math.min(H, Math.ceil(r.bottom) + P) - y };
  };
  const layers: { kind: string; rect: { x: number; y: number; w: number; h: number }; step: number }[] = [];
  let step = 0;
  const add = (el: Element, kind: string, bottom?: number) => {
    const r = el.getBoundingClientRect();
    if (r.width < 1 || r.height < 1) return;
    layers.push({ kind, rect: clamp({ left: r.left, top: r.top, right: r.right, bottom: bottom ?? r.bottom }), step: step++ });
  };
  // A list's items reach down to the next item, so connector lines between steps travel with them.
  const children = (box: Element, kind: string) => {
    const kids = [...box.children].filter((k) => k.getBoundingClientRect().height > 0);
    kids.forEach((k, i) => add(k, kind, i < kids.length - 1 ? kids[i + 1]!.getBoundingClientRect().top : undefined));
  };
  for (const el of document.querySelectorAll(".top > span")) if ((el.textContent ?? "").trim()) add(el, "block");
  const safe = document.querySelector(".safe");
  for (const el of safe ? [...safe.children] : []) {
    if (el.tagName === "H1") {
      // One layer per headline line, as wide as the headline, so italics are never cut.
      const box = el.getBoundingClientRect();
      const range = document.createRange();
      range.selectNodeContents(el);
      const lines: { top: number; bottom: number }[] = [];
      for (const r of range.getClientRects()) {
        if (r.width < 1) continue;
        const line = lines.find((l) => Math.abs(l.top - r.top) < r.height / 2);
        if (line) { line.top = Math.min(line.top, r.top); line.bottom = Math.max(line.bottom, r.bottom); } else lines.push({ top: r.top, bottom: r.bottom });
      }
      lines.sort((a, b) => a.top - b.top);
      // Bands that touch but never overlap, so a moving line
      // never carries a strip of its neighbour. The first and last bands reach past the box for
      // ascenders and descenders.
      // Descenders stay with their own line: the cut is at the bottom of the upper line's glyph box.
      const cut = (i: number) => Math.max(lines[i - 1]!.bottom, (lines[i - 1]!.bottom + lines[i]!.top) / 2);
      lines.forEach((l, i) => {
        const top = i === 0 ? Math.min(l.top, box.top) - 14 : cut(i);
        const bottom = i === lines.length - 1 ? Math.max(l.bottom, box.bottom) + 14 : cut(i + 1);
        const x = Math.max(0, Math.floor(box.left) - 10);
        layers.push({ kind: "line", rect: { x, y: Math.max(0, Math.round(top)), w: Math.min(W, Math.ceil(box.right) + 10) - x, h: Math.round(bottom) - Math.max(0, Math.round(top)) }, step: step++ });
      });
    } else if (el.matches(".items, .grid")) children(el, "item");
    else if (el.matches("table")) children((el as HTMLTableElement).tBodies[0] ?? el, "item");
    else if (el.matches(".body")) children(el, "block");
    else if (el.matches("svg, .icon")) add(el, "icon");
    else add(el, "block");
  }
  const bar = document.querySelector(".bottom");
  const b = bar?.getBoundingClientRect();
  return { layers, bar: b ? clamp({ left: b.left, top: b.top, right: b.right, bottom: b.bottom }) : null };
});
interface Measured { layers: ReelLayer[]; bar: Rect | null }
const plateHtml = (html: string) => html.replace("</head>", "<style>.top,.safe,.bottom{visibility:hidden}</style></head>");

/** Fraction of sampled pixels that differ between two PNGs of the same size. */
function difference(a: Buffer, b: Buffer): number {
  const x = decodePng(a), y = decodePng(b);
  if (x.width !== y.width || x.height !== y.height) return 1;
  let diff = 0, n = 0;
  for (let j = 4; j < x.height; j += 23) for (let i = 4; i < x.width; i += 23) {
    const p = x.at(i, j), q = y.at(i, j);
    n++;
    if (Math.abs(p[0] - q[0]) > 3 || Math.abs(p[1] - q[1]) > 3 || Math.abs(p[2] - q[2]) > 3) diff++;
  }
  return diff / n;
}

/* ---------- Starting and running ---------- */

/** Checks everything that can be checked before the slow work starts. */
export function startVideo(store: ClientStore, setId: string, input: Partial<VideoOptions> = {}) {
  const options = VideoOptions.parse(input);
  const set = store.visualSet(setId);
  if (set.kind !== "reel") throw new Conflict("Only Reels get videos.");
  const item = store.contentItem(set.item_id);
  if (!item.draft) throw new Conflict("This Reel has no draft.");
  if (!QUEUE.includes(item.status)) throw new Conflict("Only Reels in the approval queue or approved Reels get videos.");
  if (!["READY", "APPROVED"].includes(set.status)) throw new Conflict("Every frame must pass QA first. Fix or regenerate the failed frames in the Visual Studio.");
  if (draftHash(item.draft) !== set.draft_hash) throw new Conflict("The Reel script changed after these frames were made. Generate new visuals first.");
  if (!palette(store.brandBrain().brain)) throw new Conflict("The Brand Brain has no complete colour palette yet.");
  if (!findChrome()) throw new Conflict(NO_CHROME);
  if (!findTool("ffmpeg") || !findTool("ffprobe")) throw new Conflict("FFmpeg was not found. Install it (on a Mac: brew install ffmpeg), then restart KISHTARA.");
  if (options.music && !listMusic().some((t) => t.file === options.music)) throw new Conflict("That music track is not in brand/music/music.json with its licence, so it cannot be used.");
  const videos = store.listReelVideos(set.id);
  if (videos.some((v) => v.status === "GENERATING")) throw new Conflict("A video for these frames is already being made.");
  const scenes: VideoScene[] = set.slides.slice(1).map((s, i) => ({
    n: i + 1, slide: s.n, frame: s.file, slide_revision: s.revision,
    on_screen_text: s.scene?.on_screen_text ?? item.draft!.script[i]?.on_screen_text ?? s.spec.headline,
    voiceover: s.scene?.voiceover ?? item.draft!.script[i]?.voiceover ?? "",
    speaker: item.draft!.script[i]?.speaker,
    edited: false, planned_seconds: s.scene?.seconds ?? item.draft!.script[i]?.seconds ?? 4,
    speech_seconds: null, start: null, seconds: null, transition: null, captions: 0, layers: 0, revision: 1,
  }));
  if (!scenes.length) throw new Conflict("This Reel has no scene frames.");
  return store.createReelVideo({ item_id: item.id, set_id: set.id, dir: join(set.dir, "video", `v${videos.length + 1}`), options, scenes, draft_hash: set.draft_hash, frames_key: framesKey(set) });
}

const fail = (store: ClientStore, id: string, message: string, extra: Partial<ReelVideo> = {}) =>
  store.updateReelVideo(id, { status: "FAILED", progress: null, error: message, ...extra }, { actor: "system", name: "video.failed", detail: { error: message } });

/** Makes (or remakes) a video. Records its own failures; never throws. */
export function runVideo(deps: VideoDeps, store: ClientStore, id: string): Promise<void> {
  return serial(async () => {
    let renderer: Renderer | undefined;
    try {
      await make(deps, store, id, (r) => (renderer = r));
    } catch (error) {
      fail(store, id, explainError(error));
    } finally {
      renderer?.close();
      writeVideoJson(deps.root, store, id);
    }
  });
}

async function make(deps: VideoDeps, store: ClientStore, id: string, keep: (r: Renderer) => void) {
  let video = store.reelVideo(id);
  const set = store.visualSet(video.set_id);
  const item = store.contentItem(video.item_id);
  const colours = palette(store.brandBrain().brain)!;
  const o = video.options;
  const root = deps.root;
  const dir = join(root, video.dir);
  const work = join(dir, "work");
  const cache = join(root, set.dir, "video", "cache");
  for (const d of [work, cache]) mkdirSync(d, { recursive: true });
  const n = video.scenes.length;
  const progress = (step: string, done: number, total: number, scene: number | null = null) => store.updateReelVideo(id, { progress: { step, done, total, scene } });
  if (framesKey(set) !== video.frames_key) throw new Error("The frames changed after this video was started. Start a new video.");

  // 1. Layers and plates, measured from the same templates the Visual Studio used.
  const measured: Measured[] = [];
  const plates: Buffer[] = [];
  const frames: Buffer[] = [];
  let chrome: Renderer | undefined;
  const browser = async () => { if (!chrome) { chrome = await (deps.open ?? openRenderer)(); keep(chrome); } return chrome; };
  for (const [i, sc] of video.scenes.entries()) {
    progress(`Preparing scene ${i + 1} of ${n}: cutting its frame into layers`, i, n, sc.n);
    const slide = set.slides[sc.slide - 1]!;
    const frameFile = join(root, set.dir, "reel", slide.file);
    if (!existsSync(frameFile)) throw new Error(`Scene ${sc.n}'s frame (${slide.file}) is missing. Generate new visuals.`);
    const frame = readFileSync(frameFile);
    // The layer code's version is part of the key, so a change to LAYERS measures frames again.
    const key = createHash("sha256").update(LAYERS).update(frame).digest("hex").slice(0, 16);
    const json = join(cache, `layers-${key}.json`), plate = join(cache, `plate-${key}.png`);
    if (!existsSync(json) || !existsSync(plate)) {
      const page = await browser();
      const html = slideHtml(slide.spec, { palette: colours, format: "story", index: slide.n - 1, total: set.slides.length, template: item.draft!.template, scale: slide.scale, tagline: TAGLINE });
      const r = await page.render<Measured>(html, FORMATS.story, LAYERS);
      if (difference(r.png, frame) > 0.004) throw new Error(`Scene ${sc.n}'s frame no longer matches the brand templates (the Brand Brain colours or templates changed after it was made). Generate new visuals first.`);
      const p = await page.render<null>(plateHtml(html), FORMATS.story, "() => null");
      writeFileSync(plate, p.png);
      writeFileSync(json, JSON.stringify(r.measure));
    }
    measured.push(JSON.parse(readFileSync(json, "utf8")) as Measured);
    plates.push(readFileSync(plate));
    frames.push(frame);
  }
  // Chrome is not needed again; free it before the video render starts its own browser.
  chrome?.close();

  // 2. Voiceover, one recording per scene.
  const voices = await (deps.voices ?? listVoices)();
  const voice = o.voice ? (voices.find((v) => v.id === o.voice_id) ?? (o.voice_id ? null : voices[0] ?? (await defaultVoice()))) : null;
  if (o.voice && !voice) throw new Error(o.voice_id ? `The voice "${o.voice_id}" is not installed on this computer.` : "No text-to-speech voice was found on this computer (macOS 'say' or espeak-ng).");
  const say = deps.speak ?? speak;
  // A conversation gets one voice per character.
  const cast = voice && video.scenes.some((s) => s.speaker === "claude") ? castVoices(voices, voice, !!o.voice_id) : null;
  const voiceFor = (s: VideoScene) => (cast ? (s.speaker === "claude" ? cast.claude : cast.human) : voice!);
  let wpm = o.speed;
  let speech: ({ file: string; seconds: number } | null)[] = [];
  let timeline = fitTimeline(video.scenes.map((s) => ({ planned: s.planned_seconds, speech: null })));
  for (let attempt = 0; attempt < 3; attempt++) {
    speech = [];
    for (const [i, sc] of video.scenes.entries()) {
      progress(`Recording the voiceover for scene ${i + 1} of ${n}${attempt ? ` (faster, ${wpm} words a minute)` : ""}`, i, n, sc.n);
      speech.push(voice && sc.voiceover.trim() ? await say(sc.voiceover.trim(), voiceFor(sc), wpm, join(cache, "voice")) : null);
    }
    timeline = fitTimeline(video.scenes.map((s, i) => ({ planned: s.planned_seconds, speech: speech[i]?.seconds ?? null })));
    if (timeline.fits || !voice || wpm >= 220) break;
    wpm = Math.min(220, wpm + 20);
  }
  if (!timeline.fits) {
    const long = video.scenes.map((s, i) => ({ n: s.n, sec: speech[i]?.seconds ?? 0 })).sort((a, b) => b.sec - a.sec).slice(0, 2);
    throw new Error(`The voiceover is too long for a ${MAX_SECONDS}-second Reel, even at ${wpm} words a minute. Shorten the voiceover of scene ${long.map((l) => l.n).join(" or ")} and regenerate.`);
  }

  // 3. Props for Remotion: frames and plates as data URLs, layers, captions and transitions.
  const url = (png: Buffer) => `data:image/png;base64,${png.toString("base64")}`;
  const notes = [...timeline.notes];
  if (wpm !== o.speed) notes.push(`The voiceover was spoken at ${wpm} words a minute to fit in ${MAX_SECONDS} seconds.`);
  const scenes: ReelScene[] = video.scenes.map((sc, i) => {
    const m = measured[i]!;
    const spec = set.slides[sc.slide - 1]!.spec;
    const captions = o.captions && speech[i] ? captionsFor(sc.voiceover.trim(), speech[i]!.seconds, timeline.durations[i]!) : [];
    let shift = 0, captionTop = CAPTION_TOP;
    if (captions.length && m.layers.length) {
      const top = Math.min(...m.layers.map((l) => l.rect.y));
      const bottom = Math.max(...m.layers.map((l) => l.rect.y + l.rect.h));
      const need = bottom + 28 - CAPTION_TOP;
      const room = top - ((m.bar ? m.bar.y + m.bar.h : 330) + 36);
      if (need > 0) {
        shift = Math.max(0, Math.min(need, room));
        if (need > room) { captionTop = CAPTION_LOW; notes.push(`Scene ${sc.n} is full, so its captions sit just below Instagram's safe area.`); }
      }
    }
    return {
      frame: url(frames[i]!), plate: url(plates[i]!), bar: m.bar, layers: m.layers, durationInFrames: timeline.durations[i]!,
      shift, background: spec.background, captions, captionTop, transition: timeline.transitions[i]!,
    };
  });
  const props: ReelProps = {
    fps: FPS, width: 1080, height: 1920, transitionFrames: TRANSITION_FRAMES, palette: colours,
    captionFont: `data:font/woff2;base64,${readFileSync(new URL("fonts/inter-latin-600-normal.woff2", BRAND)).toString("base64")}`,
    showCaptions: o.captions, scenes,
  };

  // 4. Render the silent video, scene by scene progress. One retry for a crashed render.
  const silent = join(work, "silent.mp4");
  const render = deps.renderSilent ?? renderSilentVideo;
  const sceneAt = (f: number) => { let k = 0; timeline.starts.forEach((s, i) => { if (f >= s) k = i; }); return k; };
  let lastScene = -1;
  for (let attempt = 0; ; attempt++) {
    try {
      await render(props, {
        out: silent,
        onFrame: (f) => {
          const k = sceneAt(f);
          if (k !== lastScene || f % 30 === 0) { lastScene = k; progress(`Rendering scene ${k + 1} of ${n} (frame ${f} of ${timeline.totalFrames})`, f, timeline.totalFrames, k + 1); }
        },
      });
      break;
    } catch (error) {
      if (attempt >= 1) throw new Error(`The video could not be rendered: ${explainError(error)}`);
      progress(`The render stopped (${explainError(error).slice(0, 120)}). Trying once more`, 0, timeline.totalFrames);
    }
  }
  if (!existsSync(silent)) throw new Error("The renderer finished without writing a video.");

  // 5. Audio: voiceover placed at each scene's start, optional licensed music, loudness-normalised.
  progress("Mixing the voiceover and music with FFmpeg", timeline.totalFrames, timeline.totalFrames);
  const out = join(dir, "reel.mp4");
  if (existsSync(out)) { mkdirSync(join(dir, "history"), { recursive: true }); renameSync(out, join(dir, "history", `reel-r${video.revision - 1 || 1}.mp4`)); }
  const music = o.music ? listMusic(deps.musicDir).find((t) => t.file === o.music) : undefined;
  if (o.music && !music) throw new Error("The chosen music track is no longer listed with its licence.");
  const tmp = join(work, "mixed.mp4");
  await muxAudio({
    video: silent, out: tmp, seconds: timeline.seconds, voiceVolume: o.voice ? o.voice_volume : 0,
    narration: speech.flatMap((s, i) => (s ? [{ file: s.file, atSeconds: (timeline.starts[i]! + LEAD_FRAMES) / FPS }] : [])),
    music: music ? { file: join(deps.musicDir ?? new URL("music/", BRAND).pathname, music.file), volume: o.music_volume } : null,
  });
  renameSync(tmp, out);
  const srt = toSrt(scenes.map((s, i) => ({ start: timeline.starts[i]!, captions: s.captions })));
  writeFileSync(join(dir, "captions.srt"), srt);
  await runOk(ffmpeg(), ["-v", "error", "-y", "-ss", ((timeline.starts[0]! + Math.min(timeline.durations[0]! - 6, 45)) / FPS).toFixed(2), "-i", out, "-frames:v", "1", "-q:v", "3", join(dir, "poster.jpg")], { timeoutMs: 60_000 });
  copyFileSync(join(root, set.dir, "reel", set.slides[0]!.file), join(dir, "cover.png"));

  // 6. Record the timeline, then check the MP4 itself.
  const sceneRows: VideoScene[] = video.scenes.map((sc, i) => ({
    ...sc, slide_revision: set.slides[sc.slide - 1]!.revision, speech_seconds: speech[i]?.seconds ?? null,
    start: timeline.starts[i]! / FPS, seconds: (timeline.durations[i]! - (i < n - 1 ? TRANSITION_FRAMES : 0)) / FPS,
    transition: i < n - 1 ? timeline.transitions[i]! : null, captions: scenes[i]!.captions.length, layers: scenes[i]!.layers.length,
  }));
  writeFileSync(join(dir, "timeline.json"), JSON.stringify({ ...props, captionFont: "inter-latin-600-normal.woff2", scenes: scenes.map((s, i) => ({ ...s, frame: `../../reel/${video.scenes[i]!.frame}`, plate: "(cut from the frame)" })) }, null, 2));
  progress("Checking the MP4: encoding, length, audio, captions and every scene", 0, 1);
  const qa = await verifyVideo({
    file: out, seconds: timeline.seconds, voice: !!voice && o.voice_volume > 0, captions: o.captions ? scenes.reduce((a, s) => a + s.captions.length, 0) : 1,
    samples: scenes.map((s, i) => ({ at: (timeline.starts[i]! + s.durationInFrames * 0.6) / FPS, background: colours[s.background === "ivory" ? "ivory" : s.background === "charcoal" ? "charcoal" : "burgundy"] })),
  }, work);
  const pace = sceneRows.filter((s) => s.speech_seconds && s.voiceover.split(/\s+/).length / s.speech_seconds > 3.4);
  qa.push({ name: "Narration pace is easy to follow", ok: !pace.length, detail: pace.length ? `Too fast in scene ${pace.map((s) => s.n).join(", ")}` : "Under 3.4 words a second in every scene" });
  qa.push({ name: "Transitions between scenes", ok: true, detail: `${n - 1} transitions: ${[...new Set(timeline.transitions.slice(0, n - 1))].join(", ")}` });
  store.updateReelVideo(id, { scenes: sceneRows, seconds: timeline.seconds, qa, notes, voice: cast ? `Human: ${cast.human.label} · Claude: ${cast.claude.label}` : voice?.label ?? null });
  video = store.reelVideo(id);
  const failed = qa.filter((c) => !c.ok);
  if (failed.length) {
    store.updateReelVideo(id, { status: existsSync(out) ? "NEEDS_ATTENTION" : "FAILED", progress: null, error: `The MP4 failed ${failed.length} check(s): ${failed.map((c) => `${c.name} (${c.detail})`).join("; ")}`, review: null },
      { actor: "system", name: "video.qa_failed", detail: { failed: failed.map((c) => c.name) } });
    return;
  }

  // 7. Brand Guardian, before the video enters the approval queue.
  progress("The Brand Guardian is reviewing the video", 0, 1);
  const review = await guardian(deps.llm, store, item, video, music ?? null);
  store.updateReelVideo(id, { status: review.verdict === "pass" ? "READY" : "NEEDS_ATTENTION", review, progress: null, error: null, decided_at: null },
    { actor: "Brand Guardian", name: review.verdict === "pass" ? "video.ready" : "video.needs_attention", detail: { seconds: video.seconds, revision: video.revision, findings: review.findings || null } });
}

async function guardian(llm: Llm, store: ClientStore, item: ContentItem, video: ReelVideo, music: MusicTrack | null) {
  const week = store.week(item.week);
  if (!week) throw new Error("The week of this Reel no longer exists.");
  const task = store.createTask(week.project_id, "brand_guardian", {
    campaign_id: null,
    objective: `Brand check of the Reel video: ${item.plan.topic}`,
    business_context: "KISHTARA's own Instagram page. The video was rendered by code from frames that already passed visual QA; you check what it says and how it is paced.",
    instructions: "Check the finished Reel video against the Brand Brain. For each scene you get the on-screen text, the narrated voiceover and its timing. Use revise only for a real problem: an unsupported claim or feature, narration that contradicts or adds facts to the approved script, the wrong voice, a scene too fast to read (more than about 3 words a second), captions that do not match the narration, or music without a licence. Quote each problem with its scene and a fix. For a pass, findings can be empty.",
    required_inputs: JSON.stringify({
      topic: item.plan.topic,
      approved_script: item.draft!.script.map((s, i) => ({ scene: i + 1, seconds: s.seconds, on_screen_text: s.on_screen_text, voiceover: s.voiceover })),
      video: video.scenes.map((s) => ({ scene: s.n, on_screen_text: s.on_screen_text, narrated: s.voiceover, voiceover_edited_by_person: s.edited, starts_at_seconds: s.start, on_screen_seconds: s.seconds, voiceover_seconds: s.speech_seconds, captions: s.captions })),
      total_seconds: video.seconds,
      voice: video.voice,
      music: music ? { title: music.title, artist: music.artist, license: music.license, source: music.source } : "none",
      automatic_checks: video.qa.map((c) => `${c.ok ? "PASS" : "FAIL"} ${c.name}: ${c.detail}`),
    }),
    expected_output: "Put the verdict and findings in data, and a one-line summary in output.",
    priority: "high",
    depends_on: [],
    external_action: "none", // a person approves the video in the Visual Studio
    quality_criteria: ["Only facts from the approved script", "On brand", "Readable pace", "Licensed audio only"],
  });
  const { status, result } = await runSpecialist(llm, store, store.task(task)!, z.object({ verdict: z.enum(["pass", "revise"]), findings: z.string() }));
  if (status !== "COMPLETED" || !result?.data) throw new Error(`Brand Guardian: ${result?.issues.join(" ") || status}`);
  return result.data as { verdict: "pass" | "revise"; findings: string };
}

/* ---------- Editing, regenerating, deciding ---------- */

export const SceneEdit = z.object({ voiceover: z.string().trim().min(1, "A scene needs some narration").max(600) });

/** Changes one scene's narration for this video, re-records it and remakes the MP4. The draft stays as it was. */
export function regenerateScene(deps: VideoDeps, store: ClientStore, id: string, n: number, edit: { voiceover?: string }): Promise<void> {
  const video = store.reelVideo(id);
  if (video.status === "GENERATING") throw new Conflict("This video is still being made.");
  if (video.status === "APPROVED") throw new Conflict("This video is approved. Start a new video to change it.");
  const scene = video.scenes.find((s) => s.n === n);
  if (!scene) throw new Conflict(`There is no scene ${n}.`);
  const set = store.visualSet(video.set_id);
  if (framesKey(set) !== video.frames_key) throw new Conflict("The frames changed in the Visual Studio. Start a new video, so it uses them.");
  const voiceover = edit.voiceover?.trim() || scene.voiceover;
  const scenes = video.scenes.map((s) => (s.n === n ? { ...s, voiceover, edited: s.edited || voiceover !== s.voiceover, revision: s.revision + 1 } : s));
  store.updateReelVideo(id, { status: "GENERATING", scenes, revision: video.revision + 1, error: null, review: null, qa: [], decided_at: null, progress: { step: `Regenerating scene ${n}`, done: 0, total: 1, scene: n } },
    { actor: "user", name: "video.scene_regenerated", detail: { scene: n, voiceover_changed: voiceover !== scene.voiceover } });
  return runVideo(deps, store, id);
}

/** Called only from the dashboard. No agent has a tool that reaches it. Approving publishes nothing. */
export function decideVideo(root: string, store: ClientStore, id: string, decision: "approve" | "reject", note = "") {
  const video = store.reelVideo(id);
  const set = store.visualSet(video.set_id);
  const item = store.contentItem(video.item_id);
  if (decision === "approve") {
    if (video.status !== "READY") throw new Conflict(video.status === "NEEDS_ATTENTION" ? "This video has open problems. Fix them and regenerate first." : `This video is ${video.status.toLowerCase().replace("_", " ")}, so it cannot be approved.`);
    if (!item.draft || draftHash(item.draft) !== video.draft_hash || framesKey(set) !== video.frames_key) throw new Conflict("The script or frames changed after this video was made. Make a new video.");
    if (!existsSync(join(root, video.dir, "reel.mp4"))) throw new Conflict("The MP4 is missing. Make a new video.");
    store.updateReelVideo(id, { status: "APPROVED", decided_at: new Date().toISOString(), note: null }, { actor: "user", name: "video.approved" });
  } else {
    if (!note.trim()) throw new Conflict("Say what should change, so the next version can fix it.");
    if (!["READY", "NEEDS_ATTENTION", "APPROVED"].includes(video.status)) throw new Conflict("This video cannot be rejected now.");
    store.updateReelVideo(id, { status: "REJECTED", decided_at: new Date().toISOString(), note: note.trim() }, { actor: "user", name: "video.rejected", detail: { note: note.trim() } });
  }
  writeVideoJson(root, store, id);
}

/* ---------- Files ---------- */

function videoJson(store: ClientStore, v: ReelVideo) {
  let item: ContentItem | null = null;
  try { item = store.contentItem(v.item_id); } catch {}
  return {
    video_id: v.id, item_id: v.item_id, visual_set_id: v.set_id, date: item?.date ?? null, topic: item?.plan.topic ?? null,
    status: v.status, published: false, size: "1080 × 1920", fps: FPS, seconds: v.seconds, revision: v.revision,
    files: { video: "reel.mp4", cover: "cover.png", poster: "poster.jpg", captions: "captions.srt", timeline: "timeline.json" },
    voice: v.voice, options: v.options, scenes: v.scenes, checks: v.qa, brand_guardian: v.review, notes: v.notes,
    note: v.note, error: v.error, created_at: v.created_at, decided_at: v.decided_at, history: v.history,
  };
}
function writeVideoJson(root: string, store: ClientStore, id: string) {
  const v = store.reelVideo(id);
  mkdirSync(join(root, v.dir), { recursive: true });
  writeFileSync(join(root, v.dir, "video.json"), JSON.stringify(videoJson(store, v), null, 2));
}

const FILES: Record<string, string> = { "reel.mp4": "video/mp4", "poster.jpg": "image/jpeg", "cover.png": "image/png", "captions.srt": "application/x-subrip", "video.json": "application/json" };
/** Path and type of one file of a video. Names come from this list, never from the request. */
export function videoFile(root: string, v: ReelVideo, name: string): { path: string; type: string } | null {
  return Object.hasOwn(FILES, name) && existsSync(join(root, v.dir, name)) ? { path: join(root, v.dir, name), type: FILES[name]! } : null;
}
export function exportVideoZip(root: string, store: ClientStore, id: string): { name: string; data: Buffer } {
  const v = store.reelVideo(id);
  const mp4 = join(root, v.dir, "reel.mp4");
  if (!existsSync(mp4)) throw new Conflict("This video has no MP4 to download.");
  const item = store.contentItem(v.item_id);
  const d = item.draft!;
  const files = ["reel.mp4", "cover.png", "captions.srt"].filter((f) => existsSync(join(root, v.dir, f))).map((f) => ({ name: f, data: readFileSync(join(root, v.dir, f)) }));
  files.push({ name: "caption.txt", data: Buffer.from([d.caption, "", d.hashtags.map((t) => "#" + t.replace(/^#/, "")).join(" ")].join("\n")) });
  files.push({ name: "script.txt", data: Buffer.from(v.scenes.map((s) => `Scene ${s.n} (${s.seconds?.toFixed(1) ?? "?"} s)\nOn screen: ${s.on_screen_text}\nVoiceover: ${s.voiceover}\n`).join("\n")) });
  files.push({ name: "video.json", data: Buffer.from(JSON.stringify(videoJson(store, v), null, 2)) });
  return { name: `kishtara-${item.date}-reel-${v.dir.split(/[\\/]/).at(-1)}${v.status === "APPROVED" ? "" : "-not-approved"}.zip`, data: zip(files) };
}
export function removeWork(root: string, v: ReelVideo) { removeTempInside(join(root, v.dir), join(root, v.dir, "work"), /^work$/); }

/** What the dashboard shows. `outdated` means the script or frames changed after the video was made. */
export function videoState(store: ClientStore) {
  const items = new Map(store.listContent().map((i) => [i.id, i]));
  const sets = new Map(store.listVisualSets().map((s) => [s.id, s]));
  return store.listReelVideos().map((v) => {
    const item = items.get(v.item_id), set = sets.get(v.set_id);
    return { ...v, orphaned: !item, outdated: !item?.draft || draftHash(item.draft) !== v.draft_hash || !set || framesKey(set) !== v.frames_key };
  });
}
export async function videoReady() {
  const voices = await listVoices().catch(() => []);
  return { ffmpeg: !!findTool("ffmpeg") && !!findTool("ffprobe"), chrome: !!findChrome(), voices: voices.map((v) => ({ id: v.id, label: v.label })), music: listMusic().map((t) => ({ file: t.file, label: `${t.title} – ${t.artist} (${t.license})` })) };
}

/* ---------- The daily plan ---------- */

/**
 * Makes videos for every Reel of a week that has a draft in the approval queue: quick frames
 * from the script where none have passed yet (no Claude call), then the video (one Brand
 * Guardian call each). Runs in the background and records its result on each video.
 */
export async function makeWeekReels(deps: VideoDeps, store: ClientStore, start: string, options: Partial<VideoOptions> = {}): Promise<{ item: string; video: string | null; skipped: string | null }[]> {
  const out: { item: string; video: string | null; skipped: string | null }[] = [];
  for (const item of store.listContent(start).filter((i) => i.kind === "REEL" && i.draft && QUEUE.includes(i.status))) {
    try {
      const hash = draftHash(item.draft!);
      let set = store.listVisualSets(item.id).find((s) => ["READY", "APPROVED"].includes(s.status) && s.draft_hash === hash);
      if (!set) {
        const setId = startVisuals(store, item.id, { format: "portrait", planner: "quick" });
        await runVisuals(deps, store, setId);
        set = store.visualSet(setId);
        if (set.status !== "READY") { out.push({ item: item.id, video: null, skipped: `Frames need attention in the Visual Studio (${set.error ?? "some failed QA"}).` }); continue; }
      }
      const existing = store.listReelVideos(set.id).find((v) => ["GENERATING", "READY", "APPROVED"].includes(v.status));
      if (existing) { out.push({ item: item.id, video: existing.id, skipped: "A video already exists." }); continue; }
      const id = startVideo(store, set.id, options);
      await runVideo(deps, store, id);
      out.push({ item: item.id, video: id, skipped: null });
    } catch (error) {
      out.push({ item: item.id, video: null, skipped: explainError(error) });
    }
  }
  return out;
}
export type { Palette };
