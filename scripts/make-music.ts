/**
 * Writes KISHTARA's original background music into brand/music/ and lists it in music.json.
 *
 * Everything is synthesised here from sine, saw and noise generators and a Karplus-Strong pluck:
 * no samples, loops or third-party material, so the tracks are KISHTARA's own and need no licence.
 * The output is deterministic: running it again writes the same music.
 *
 *   node scripts/make-music.ts
 */
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { ffmpeg } from "../src/media-tools.ts";

const SR = 44100;
const DIR = new URL("../brand/music/", import.meta.url).pathname;

interface Mood { file: string; title: string; bpm: number; bars: number; chords: number[][]; drums: "four" | "backbeat" | "light"; pluck: number; seed: number }
// Chords as MIDI notes (root first).
const MOODS: Mood[] = [
  { file: "kishtara-bright.mp3", title: "KISHTARA Bright", bpm: 108, bars: 24, drums: "backbeat", pluck: 0.5, seed: 1,
    chords: [[48, 55, 60, 64], [43, 55, 59, 62], [45, 57, 60, 64], [41, 53, 57, 60]] }, // C G Am F
  { file: "kishtara-curious.mp3", title: "KISHTARA Curious", bpm: 96, bars: 24, drums: "light", pluck: 0.6, seed: 2,
    chords: [[45, 57, 60, 64], [41, 57, 60, 65], [48, 55, 60, 64], [43, 55, 59, 62]] }, // Am F C G
  { file: "kishtara-drive.mp3", title: "KISHTARA Drive", bpm: 118, bars: 24, drums: "four", pluck: 0.45, seed: 3,
    chords: [[50, 57, 62, 65], [46, 58, 62, 65], [41, 57, 60, 65], [48, 55, 60, 64]] }, // Dm Bb F C
];

const hz = (m: number) => 440 * 2 ** ((m - 69) / 12);
function rng(seed: number) { let s = seed * 9301 + 49297; return () => ((s = (s * 9301 + 49297) % 233280) / 233280); }

function render(m: Mood): Float32Array[] {
  const beat = 60 / m.bpm, bar = beat * 4, len = Math.ceil(bar * m.bars * SR);
  const L = new Float32Array(len), R = new Float32Array(len);
  const rand = rng(m.seed);
  const put = (i: number, l: number, r = l) => { if (i >= 0 && i < len) { L[i]! += l; R[i]! += r; } };

  for (let b = 0; b < m.bars; b++) {
    const chord = m.chords[b % m.chords.length]!;
    const t0 = b * bar;
    const intro = b < 2; // the first two bars build in
    // Pad: two detuned saws per note through a gentle one-pole low-pass, slow swell.
    for (const [k, note] of chord.slice(1).entries()) {
      const f = hz(note);
      let lp = 0, ph1 = 0, ph2 = 0;
      const n = Math.floor(bar * SR);
      for (let i = 0; i < n; i++) {
        ph1 = (ph1 + f * 1.003 / SR) % 1; ph2 = (ph2 + f * 0.997 / SR) % 1;
        const saw = (ph1 * 2 - 1) + (ph2 * 2 - 1);
        lp += 0.035 * (saw - lp);
        const env = Math.min(1, i / (0.35 * SR)) * Math.min(1, (n - i) / (0.25 * SR));
        const v = lp * env * 0.045;
        put(Math.floor(t0 * SR) + i, v * (k === 0 ? 1 : 0.7), v * (k === 2 ? 1 : 0.7));
      }
    }
    // Bass: a round sine on the root.
    const bassHits = m.drums === "four" ? [0, 1, 2, 3] : [0, 1.5, 2, 3.5];
    for (const h of bassHits) {
      const f = hz(chord[0]! - 12), n = Math.floor(beat * 0.9 * SR), start = Math.floor((t0 + h * beat) * SR);
      for (let i = 0; i < n; i++) { const e = Math.exp(-i / (0.35 * SR)) * Math.min(1, i / 200); put(start + i, Math.sin(2 * Math.PI * f * i / SR) * e * 0.22); }
    }
    // Pluck arpeggio (Karplus-Strong), eighth notes over the chord, a little panned.
    if (!intro || b === 1) {
      for (let s = 0; s < 8; s++) {
        if (rand() > 0.92) continue;
        const note = chord[1 + ((s * (s % 3 === 0 ? 2 : 1)) % 3)]! + (s >= 4 ? 12 : 0);
        const period = Math.round(SR / hz(note));
        const buf = Float32Array.from({ length: period }, () => rand() * 2 - 1);
        const n = Math.floor(beat * 1.6 * SR), start = Math.floor((t0 + s * beat / 2) * SR), pan = (s % 2 ? 0.35 : -0.35);
        let idx = 0;
        for (let i = 0; i < n; i++) {
          const a = buf[idx]!, b2 = buf[(idx + 1) % period]!;
          buf[idx] = 0.497 * (a + b2);
          idx = (idx + 1) % period;
          const v = a * m.pluck * 0.16;
          put(start + i, v * (1 - pan), v * (1 + pan));
        }
      }
    }
    if (intro) continue;
    // Drums.
    const kick = m.drums === "four" ? [0, 1, 2, 3] : m.drums === "backbeat" ? [0, 2, 2.5] : [0, 2];
    for (const h of kick) {
      const start = Math.floor((t0 + h * beat) * SR), n = Math.floor(0.3 * SR);
      let ph = 0;
      for (let i = 0; i < n; i++) { const t = i / SR; ph += (45 + 90 * Math.exp(-t * 30)) / SR; put(start + i, Math.sin(2 * Math.PI * ph) * Math.exp(-t * 9) * (m.drums === "light" ? 0.32 : 0.45)); }
    }
    if (m.drums !== "light") for (const h of [1, 3]) {
      const start = Math.floor((t0 + h * beat) * SR), n = Math.floor(0.18 * SR);
      let hp = 0, prev = 0;
      for (let i = 0; i < n; i++) { const x = rand() * 2 - 1; hp = 0.7 * (hp + x - prev); prev = x; put(start + i, hp * Math.exp(-i / (0.045 * SR)) * 0.16); }
    }
    for (let s = 0; s < 8; s++) {
      const start = Math.floor((t0 + s * beat / 2) * SR), n = Math.floor(0.05 * SR), g = s % 2 ? 0.05 : 0.08;
      let hp = 0, prev = 0;
      for (let i = 0; i < n; i++) { const x = rand() * 2 - 1; hp = 0.9 * (hp + x - prev); prev = x; put(start + i, hp * Math.exp(-i / (0.012 * SR)) * g * 0.9, hp * Math.exp(-i / (0.012 * SR)) * g * 1.1); }
    }
  }
  // Gentle saturation and normalisation to -3 dBFS.
  let peak = 0;
  for (const ch of [L, R]) for (let i = 0; i < len; i++) { ch[i] = Math.tanh(ch[i]! * 1.4); peak = Math.max(peak, Math.abs(ch[i]!)); }
  const g = 0.707 / (peak || 1);
  for (const ch of [L, R]) for (let i = 0; i < len; i++) ch[i]! *= g;
  return [L, R];
}

function wav([L, R]: Float32Array[]): Buffer {
  const n = L!.length, data = Buffer.alloc(n * 4);
  for (let i = 0; i < n; i++) { data.writeInt16LE(Math.round(L![i]! * 32767), i * 4); data.writeInt16LE(Math.round(R![i]! * 32767), i * 4 + 2); }
  const h = Buffer.alloc(44);
  h.write("RIFF", 0); h.writeUInt32LE(36 + data.length, 4); h.write("WAVE", 8); h.write("fmt ", 12); h.writeUInt32LE(16, 16); h.writeUInt16LE(1, 20); h.writeUInt16LE(2, 22);
  h.writeUInt32LE(SR, 24); h.writeUInt32LE(SR * 4, 28); h.writeUInt16LE(4, 32); h.writeUInt16LE(16, 34); h.write("data", 36); h.writeUInt32LE(data.length, 40);
  return Buffer.concat([h, data]);
}

mkdirSync(DIR, { recursive: true });
const manifest = join(DIR, "music.json");
const listed: { file: string }[] = existsSync(manifest) ? JSON.parse(readFileSync(manifest, "utf8")) : [];
for (const m of MOODS) {
  const tmp = join(DIR, `${m.file}.part.wav`);
  writeFileSync(tmp, wav(render(m)));
  const out = join(DIR, m.file);
  const r = spawnSync(ffmpeg(), ["-v", "error", "-y", "-i", tmp, "-c:a", "libmp3lame", "-b:a", "192k", `${out}.part.mp3`], { encoding: "utf8" });
  if (r.status !== 0) throw new Error(`ffmpeg failed for ${m.file}: ${r.stderr}`);
  renameSync(`${out}.part.mp3`, out);
  renameSync(tmp, join(DIR, `.${m.file}.last-render.wav`)); // kept beside it (git-ignored), never deleted
  const entry = { file: m.file, title: m.title, artist: "KISHTARA", license: "Original (KISHTARA's own code, no samples)", source: "scripts/make-music.ts", attribution: "" };
  const i = listed.findIndex((t) => t.file === m.file);
  if (i >= 0) listed[i] = entry; else listed.push(entry);
  console.log(`${m.file}: ${m.bpm} BPM, ${m.bars} bars`);
}
writeFileSync(manifest, JSON.stringify(listed, null, 2) + "\n");
console.log(`Listed ${listed.length} track(s) in brand/music/music.json`);
