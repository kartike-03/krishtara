/**
 * Audio-driven mouth movement and subtitle timing for Reel productions.
 *
 * Lip-sync is loudness-based: the mouth opens with the speech's loudness frame by frame, and when the
 * voice provider gives per-character timings (ElevenLabs does), it also closes between words. It is NOT
 * phoneme-accurate: it never shapes visemes such as "oo" or "mm". The face controls it drives are the
 * characters' existing MouthOpen (and the Human's MouthWide) shape keys.
 */
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ffmpeg, runOk } from "./media-tools.ts";
import type { Alignment } from "./voice-engine.ts";

export const FPS = 30;
const RATE = 16_000;

/** Mono samples in [-1, 1] at 16 kHz. */
export async function readSamples(file: string): Promise<Float32Array> {
  const dir = mkdtempSync(join(tmpdir(), "kishtara-pcm-"));
  try {
    const raw = join(dir, "audio.s16");
    await runOk(ffmpeg(), ["-v", "error", "-y", "-i", file, "-f", "s16le", "-ac", "1", "-ar", String(RATE), raw], { timeoutMs: 60_000 });
    const buf = readFileSync(raw);
    const out = new Float32Array(Math.floor(buf.length / 2));
    for (let i = 0; i < out.length; i++) out[i] = buf.readInt16LE(i * 2) / 32768;
    return out;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/** Loudness (RMS) for each video frame of the audio. */
export function frameLoudness(samples: Float32Array, rate = RATE, fps = FPS): number[] {
  const per = rate / fps;
  const frames = Math.ceil(samples.length / per);
  const out: number[] = [];
  for (let f = 0; f < frames; f++) {
    const a = Math.floor(f * per), b = Math.min(samples.length, Math.floor((f + 1) * per));
    let sum = 0;
    for (let i = a; i < b; i++) sum += samples[i]! * samples[i]!;
    out.push(b > a ? Math.sqrt(sum / (b - a)) : 0);
  }
  return out;
}

const SILENT = /[\s.,!?;:'"()\-–—…]/;

/**
 * Mouth openness per frame, 0..1, for a line whose audio starts `offset` frames into the scene.
 * Frames outside the speech are 0, so the mouth is closed before and after the line.
 */
export function mouthCurve(loudness: number[], totalFrames: number, offset: number, alignment: Alignment | null = null, fps = FPS): number[] {
  const sorted = loudness.filter((v) => v > 1e-4).sort((a, b) => a - b);
  const ref = sorted[Math.floor(sorted.length * 0.9)] ?? 0;
  const out = new Array<number>(totalFrames).fill(0);
  if (!ref) return out;
  let v = 0;
  for (let i = 0; i < loudness.length; i++) {
    const f = i + offset;
    if (f < 0 || f >= totalFrames) continue;
    let target = Math.min(1, Math.max(0, (loudness[i]! / ref - 0.12) / 0.85)) ** 0.75;
    if (alignment) {
      const t = (i + 0.5) / fps;
      const k = alignment.start.findIndex((s, j) => t >= s && t < alignment.end[j]!);
      if (k === -1 || SILENT.test(alignment.characters[k]!)) target *= 0.2;
    }
    // Opens quickly, closes a little slower, like a real jaw.
    v += (target - v) * (target > v ? 0.75 : 0.45);
    out[f] = Math.round(v * 1000) / 1000;
  }
  return out;
}

export interface Word { text: string; start: number; end: number }
export interface Caption { text: string; start: number; end: number; words: { text: string; emphasis: boolean }[] }

/** Word timings from the provider's character timings, or spread over the line by length when there are none. */
export function wordTimes(text: string, seconds: number, alignment: Alignment | null): Word[] {
  if (alignment && alignment.characters.length) {
    const words: Word[] = [];
    let cur: Word | null = null;
    alignment.characters.forEach((ch, i) => {
      if (/\s/.test(ch)) { if (cur) words.push(cur); cur = null; return; }
      if (!cur) cur = { text: "", start: alignment.start[i]!, end: alignment.end[i]! };
      cur.text += ch;
      cur.end = alignment.end[i]!;
    });
    if (cur) words.push(cur);
    if (words.length) return words;
  }
  const tokens = text.split(/\s+/).filter(Boolean);
  const weight = tokens.map((w) => w.length + 1);
  const total = weight.reduce((a, b) => a + b, 0) || 1;
  let t = 0;
  return tokens.map((w, i) => {
    const d = (weight[i]! / total) * seconds;
    const word = { text: w, start: t, end: t + d };
    t += d;
    return word;
  });
}

/**
 * Short readable captions: at most 4 words or about 24 characters, breaking after punctuation.
 * Times are seconds from the start of the scene (`offset` is when the line's audio starts).
 */
export function captions(text: string, seconds: number, alignment: Alignment | null, offset: number, keywords: string[] = []): Caption[] {
  const words = wordTimes(text, seconds, alignment);
  const key = new Set(keywords.flatMap((k) => k.toLowerCase().split(/\s+/)).map((w) => w.replace(/[^\p{L}\p{N}]/gu, "")).filter((w) => w.length > 2));
  const groups: Word[][] = [];
  let cur: Word[] = [];
  for (const w of words) {
    const len = cur.reduce((n, x) => n + x.text.length + 1, 0);
    if (cur.length && (cur.length >= 4 || len + w.text.length > 24)) { groups.push(cur); cur = []; }
    cur.push(w);
    if (/[.!?,;:]$/.test(w.text) && cur.length >= 2) { groups.push(cur); cur = []; }
  }
  if (cur.length) groups.push(cur);
  return groups.map((g, i) => ({
    text: g.map((w) => w.text).join(" "),
    start: Math.round((offset + g[0]!.start) * 1000) / 1000,
    end: Math.round((offset + (groups[i + 1]?.[0]!.start ?? g.at(-1)!.end + 0.25)) * 1000) / 1000,
    words: g.map((w) => ({ text: w.text, emphasis: key.has(w.text.toLowerCase().replace(/[^\p{L}\p{N}]/gu, "")) })),
  }));
}
