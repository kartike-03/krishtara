import { createHash } from "node:crypto";
import { existsSync, mkdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { ffmpeg, mediaSeconds, run, runOk } from "./media-tools.ts";

/**
 * Free, local text-to-speech for Reel voiceovers. No account, API or network: macOS's own `say`
 * voices, or espeak-ng on Linux. A different engine can be added by implementing TtsEngine.
 */
export interface Voice { engine: string; id: string; label: string }
export interface TtsEngine {
  id: string;
  /** Null when this engine cannot run on this computer. */
  voices(): Promise<Voice[]>;
  /** Writes speech for `text` to `aiffOrWav`, at `wpm` words per minute. */
  speak(text: string, voice: string, wpm: number, out: string): Promise<void>;
}

/** Preferred voices, best first. Daniel (British English) suits KISHTARA's editorial tone. */
const PREFERRED = ["Daniel", "Serena", "Kate", "Samantha", "Moira", "Karen", "Rishi", "Alex"];

const sayEngine: TtsEngine = {
  id: "say",
  async voices() {
    if (process.platform !== "darwin") return [];
    const r = await run("say", ["-v", "?"], { timeoutMs: 15_000 }).catch(() => null);
    if (!r || r.code !== 0) return [];
    return r.stdout.split("\n").flatMap((line) => {
      const m = line.match(/^(.+?)\s+(en[_-][A-Za-z]+)\s+#/);
      if (!m) return [];
      const id = m[1]!.trim();
      // Novelty voices (Bells, Bubbles, Zarvox…) sound wrong for a brand; keep real speaking voices.
      if (/^(Albert|Bad News|Bahh|Bells|Boing|Bubbles|Cellos|Good News|Jester|Organ|Superstar|Trinoids|Whisper|Wobble|Zarvox|Junior|Ralph|Fred|Kathy)\b/.test(id)) return [];
      return [{ engine: "say", id, label: id.includes("(") ? id : `${id} (${m[2]!.replace("_", "-")})` }];
    }).filter((v, i, all) => all.findIndex((x) => x.id === v.id) === i);
  },
  async speak(text, voice, wpm, out) {
    const dir = join(out, "..");
    const input = join(dir, `.say-${process.pid}-${Date.now()}.txt`);
    writeFileSync(input, text);
    try {
      // Text goes in through a file, never through a shell.
      await runOk("say", ["-v", voice, "-r", String(Math.round(wpm)), "-f", input, "-o", out], { timeoutMs: 120_000 });
    } finally {
      rmSync(input, { force: true });
    }
  },
};

const espeakEngine: TtsEngine = {
  id: "espeak-ng",
  async voices() {
    const r = await run("espeak-ng", ["--version"], { timeoutMs: 10_000 }).catch(() => null);
    return r && r.code === 0 ? [{ engine: "espeak-ng", id: "en-gb", label: "espeak-ng British English" }, { engine: "espeak-ng", id: "en-us", label: "espeak-ng American English" }] : [];
  },
  async speak(text, voice, wpm, out) {
    await runOk("espeak-ng", ["-v", voice, "-s", String(Math.round(wpm)), "-w", out, "--stdin"], { input: text, timeoutMs: 120_000 });
  },
};

export const ENGINES: TtsEngine[] = [sayEngine, espeakEngine];

let cached: Promise<Voice[]> | null = null;
/** Every voice available on this computer, preferred ones first. */
export function listVoices(): Promise<Voice[]> {
  cached ??= (async () => {
    const all = (await Promise.all(ENGINES.map((e) => e.voices().catch(() => [])))).flat();
    const rank = (v: Voice) => { const i = PREFERRED.findIndex((p) => v.id === p || v.id.startsWith(`${p} (`)); return i === -1 ? 99 : i; };
    return all.sort((a, b) => rank(a) - rank(b));
  })();
  return cached;
}
export async function defaultVoice(env: NodeJS.ProcessEnv = process.env): Promise<Voice | null> {
  const voices = await listVoices();
  return (env.KISHTARA_TTS_VOICE && voices.find((v) => v.id === env.KISHTARA_TTS_VOICE)) || voices[0] || null;
}

/**
 * Two voices for a Claude and Human conversation. The Human (and any unattributed line) uses the chosen
 * voice, or an Indian English voice when none was chosen; Claude always gets a different voice.
 * KISHTARA_HUMAN_VOICE and KISHTARA_CLAUDE_VOICE override the picks.
 */
export function castVoices(voices: Voice[], main: Voice, chosen: boolean, env: NodeJS.ProcessEnv = process.env): { human: Voice; claude: Voice } {
  const byId = (id?: string) => (id ? voices.find((v) => v.id === id) : undefined);
  const named = (...names: string[]) => names.map((n) => voices.find((v) => v.id === n || v.id.startsWith(`${n} (`))).find(Boolean);
  const human = (!chosen && (byId(env.KISHTARA_HUMAN_VOICE) ?? named("Aman", "Rishi"))) || main;
  const claude = byId(env.KISHTARA_CLAUDE_VOICE) ?? voices.find((v) => v.id !== human.id) ?? human;
  return { human, claude };
}

export interface Speech { file: string; seconds: number }
/**
 * Speaks one scene's voiceover to a 48 kHz mono WAV and measures it. Results are cached by text,
 * voice and speed, so regenerating one scene does not re-record the others. Retries once.
 */
export async function speak(text: string, voice: Voice, wpm: number, dir: string): Promise<Speech> {
  const engine = ENGINES.find((e) => e.id === voice.engine);
  if (!engine) throw new Error(`The voice engine "${voice.engine}" is not available.`);
  mkdirSync(dir, { recursive: true });
  const key = createHash("sha256").update(JSON.stringify([voice.engine, voice.id, Math.round(wpm), text])).digest("hex").slice(0, 16);
  const file = join(dir, `speech-${key}.wav`);
  if (existsSync(file)) return { file, seconds: await mediaSeconds(file) };
  const raw = join(dir, `speech-${key}.${engine.id === "say" ? "aiff" : "raw.wav"}`);
  let lastError: unknown;
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      await engine.speak(text, voice.id, wpm, raw);
      // Trims the engine's own silence at both ends, so scene timing follows the words.
      const tmp = `${file}.part.wav`;
      await runOk(ffmpeg(), ["-v", "error", "-y", "-i", raw, "-af", "silenceremove=start_periods=1:start_threshold=-50dB,areverse,silenceremove=start_periods=1:start_threshold=-50dB,areverse", "-ar", "48000", "-ac", "1", "-c:a", "pcm_s16le", tmp], { timeoutMs: 60_000 });
      renameSync(tmp, file);
      rmSync(raw, { force: true });
      return { file, seconds: await mediaSeconds(file) };
    } catch (error) {
      lastError = error;
    }
  }
  throw new Error(`The voiceover could not be recorded: ${lastError instanceof Error ? lastError.message : String(lastError)}`);
}
