import type { Caption, Transition } from "../remotion/types.ts";

/**
 * Scene timing and narration captions for Reel videos. Pure functions: no files, no tools.
 * A scene lasts as long as its script says, or longer if the voiceover needs it; the whole Reel
 * is fitted to 30–45 seconds.
 */
export const FPS = 30;
export const TRANSITION_FRAMES = 12;
/** The voiceover of a scene starts this many frames after the scene does. */
export const LEAD_FRAMES = 6;
const TAIL_SECONDS = 0.35;
const MIN_SCENE_SECONDS = 2;
export const MIN_SECONDS = 30;
export const MAX_SECONDS = 45;
const TRANSITIONS: Transition[] = ["slide", "fade", "wipe", "fade"];

export interface TimingInput {
  /** Seconds the Reel script gives this scene. */
  planned: number;
  /** Seconds of recorded voiceover, or null when the video has no voice. */
  speech: number | null;
}
export interface Timeline {
  /** Frames per scene, including the transition into the next scene. */
  durations: number[];
  /** First frame of each scene on the final video. */
  starts: number[];
  totalFrames: number;
  seconds: number;
  /** False when even the shortest timing that fits the voiceover is longer than 45 seconds. */
  fits: boolean;
  transitions: Transition[];
  notes: string[];
}

const total = (d: number[]) => d.reduce((a, b) => a + b, 0) - TRANSITION_FRAMES * Math.max(0, d.length - 1);
/** Frames a scene needs so its voiceover finishes before the next transition starts. */
const needed = (speech: number | null, last: boolean) =>
  speech === null ? 0 : Math.ceil(LEAD_FRAMES + (speech + TAIL_SECONDS) * FPS) + (last ? 0 : TRANSITION_FRAMES);

export function fitTimeline(scenes: TimingInput[]): Timeline {
  if (!scenes.length) throw new Error("A Reel needs at least one scene.");
  const notes: string[] = [];
  const min = MIN_SCENE_SECONDS * FPS;
  const last = (i: number) => i === scenes.length - 1;
  let durations = scenes.map((s, i) => Math.max(min, Math.round(s.planned * FPS), needed(s.speech, last(i))));
  if (scenes.some((s, i) => needed(s.speech, last(i)) > Math.round(s.planned * FPS) + (last(i) ? 0 : TRANSITION_FRAMES)))
    notes.push("Some scenes are longer than the script planned, so the voiceover can finish.");
  if (total(durations) > MAX_SECONDS * FPS) {
    // Drop the script's extra pauses; keep only what the voiceover needs.
    durations = scenes.map((s, i) => Math.max(min, needed(s.speech, last(i)) || Math.round(s.planned * FPS)));
    notes.push("Pauses were shortened to keep the Reel under 45 seconds.");
  }
  const fits = total(durations) <= MAX_SECONDS * FPS;
  const short = MIN_SECONDS * FPS - total(durations);
  if (short > 0) {
    // Hold every scene a little longer, in proportion, so the Reel reaches 30 seconds.
    const sum = durations.reduce((a, b) => a + b, 0);
    let left = short;
    durations = durations.map((d, i) => { const add = last(i) ? left : Math.floor((short * d) / sum); left -= add; return d + add; });
    notes.push("Scenes are held a little longer so the Reel lasts at least 30 seconds.");
  }
  const starts: number[] = [];
  let at = 0;
  for (const d of durations) { starts.push(at); at += d - TRANSITION_FRAMES; }
  const totalFrames = total(durations);
  return { durations, starts, totalFrames, seconds: totalFrames / FPS, fits, transitions: scenes.map((_, i) => TRANSITIONS[i % TRANSITIONS.length]!), notes };
}

/** How long a word takes to say, roughly: letters, plus a pause after punctuation. */
const weight = (w: string) => w.replace(/[^\p{L}\p{N}]/gu, "").length + 1 + (/[.!?]["”']?$/.test(w) ? 7 : /[,;:—–-]["”']?$/.test(w) ? 4 : 0);

/**
 * Splits a scene's voiceover into short captions and times each word across the recorded speech.
 * Frames are counted from the start of the scene.
 */
export function captionsFor(text: string, speechSeconds: number, sceneFrames: number): Caption[] {
  const words = text.split(/\s+/).map((w) => w.trim()).filter(Boolean);
  if (!words.length || speechSeconds <= 0) return [];
  const speech = speechSeconds * FPS;
  const weights = words.map(weight);
  const sum = weights.reduce((a, b) => a + b, 0);
  let acc = 0;
  const timed = words.map((text, i) => { const from = LEAD_FRAMES + Math.floor((acc / sum) * speech); acc += weights[i]!; return { text, from }; });
  const chunks: (typeof timed)[] = [];
  let cur: typeof timed = [];
  for (const w of timed) {
    const chars = cur.map((x) => x.text).join(" ").length;
    if (cur.length && (chars + 1 + w.text.length > 30 || cur.length >= 6)) { chunks.push(cur); cur = []; }
    cur.push(w);
    if (cur.length >= 2 && /[.!?,;:]["”']?$/.test(w.text)) { chunks.push(cur); cur = []; }
  }
  if (cur.length) chunks.push(cur);
  const end = Math.min(sceneFrames - 2, Math.ceil(LEAD_FRAMES + speech + 10));
  return chunks.map((c, i) => ({ from: c[0]!.from, to: i < chunks.length - 1 ? chunks[i + 1]![0]!.from : Math.max(c[0]!.from + 8, end), words: c }));
}

const stamp = (frames: number) => {
  const ms = Math.round((frames / FPS) * 1000);
  const p = (n: number, l = 2) => String(n).padStart(l, "0");
  return `${p(Math.floor(ms / 3_600_000))}:${p(Math.floor(ms / 60_000) % 60)}:${p(Math.floor(ms / 1000) % 60)},${p(ms % 1000, 3)}`;
};
/** The captions as an SRT file, on the final video's timeline. */
export function toSrt(scenes: { start: number; captions: Caption[] }[]): string {
  const cues = scenes.flatMap((s) => s.captions.map((c) => ({ from: s.start + c.from, to: s.start + c.to, text: c.words.map((w) => w.text).join(" ") })));
  return cues.map((c, i) => `${i + 1}\n${stamp(c.from)} --> ${stamp(c.to)}\n${c.text}\n`).join("\n");
}
