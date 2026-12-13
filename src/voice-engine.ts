/**
 * Character voices for Reel productions: one fixed voice for Claude and one for the Human, kept in
 * data/reel-voices.json so every Reel sounds the same. Two providers:
 *   - local: the free voices built into the computer (tts.ts), always available;
 *   - elevenlabs: the ElevenLabs REST API, when ELEVENLABS_API_KEY is set in .env. The key stays on the
 *     server: it is never sent to the browser, written to a file or included in an error message.
 * Lines are cached by provider, voice, model and text, so an unchanged line is never generated (or paid
 * for) twice. ElevenLabs also returns per-character timings, used for subtitles and mouth timing.
 */
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { z } from "zod";
import { ffmpeg, mediaSeconds, runOk } from "./media-tools.ts";
import { castVoices, defaultVoice, listVoices, speak } from "./tts.ts";

export const VoiceRef = z.object({
  provider: z.enum(["local", "elevenlabs"]),
  id: z.string().trim().min(1).max(120),
  label: z.string().trim().min(1).max(200),
});
export type VoiceRef = z.infer<typeof VoiceRef>;
export const VoiceCast = z.object({ claude: VoiceRef, human: VoiceRef });
export type VoiceCast = z.infer<typeof VoiceCast>;

/** Per-character timing of the spoken text, in seconds from the start of the line's audio. */
export interface Alignment { characters: string[]; start: number[]; end: number[] }
export interface LineAudio { file: string; seconds: number; alignment: Alignment | null; voice: VoiceRef }

export interface VoiceDeps {
  /** Where the chosen cast is kept. */
  castFile: string;
  /** Audio cache folder. */
  cacheDir: string;
  env?: NodeJS.ProcessEnv;
  fetch?: typeof fetch;
  /** Replaces the local voice engine, for tests. */
  speakLocal?: (text: string, voice: VoiceRef, dir: string) => Promise<{ file: string; seconds: number }>;
  sleep?: (ms: number) => Promise<void>;
}

const API = "https://api.elevenlabs.io";
export const elevenModel = (env: NodeJS.ProcessEnv = process.env) => env.ELEVENLABS_MODEL?.trim() || "eleven_v4";
const elevenKey = (env: NodeJS.ProcessEnv) => env.ELEVENLABS_API_KEY?.trim() || null;
export const elevenConfigured = (env: NodeJS.ProcessEnv = process.env) => !!elevenKey(env);

/** Errors never carry the key, whatever an upstream message contains. */
function clean(message: string, env: NodeJS.ProcessEnv) {
  const key = elevenKey(env);
  return key ? message.split(key).join("[key]") : message;
}

export class VoiceError extends Error {
  readonly retryable: boolean;
  constructor(message: string, retryable = false) { super(message); this.retryable = retryable; }
}

async function eleven(deps: VoiceDeps, path: string, init: RequestInit = {}): Promise<Response> {
  const env = deps.env ?? process.env;
  const key = elevenKey(env);
  if (!key) throw new VoiceError("ElevenLabs is not set up: add ELEVENLABS_API_KEY to .env and restart KISHTARA.");
  const doFetch = deps.fetch ?? fetch;
  const sleep = deps.sleep ?? ((ms: number) => new Promise((r) => setTimeout(r, ms)));
  let last = "";
  for (let attempt = 0; attempt < 4; attempt++) {
    let res: Response;
    try {
      res = await doFetch(`${API}${path}`, { ...init, headers: { "xi-api-key": key, "content-type": "application/json", ...(init.headers ?? {}) }, signal: AbortSignal.timeout(90_000) });
    } catch (error) {
      last = `ElevenLabs could not be reached (${clean((error as Error).message, env)}).`;
      await sleep(1000 * 2 ** attempt);
      continue;
    }
    if (res.ok) return res;
    const body = clean(await res.text().catch(() => ""), env);
    let detail = body.slice(0, 300);
    try { const j = JSON.parse(body); detail = j.detail?.message ?? j.detail?.status ?? j.message ?? detail; } catch {}
    if (res.status === 401) {
      if (/quota/i.test(body)) throw new VoiceError("ElevenLabs credits are used up for this month.");
      const missing = body.match(/missing the permission ([a-z_]+)/i)?.[1];
      if (missing) throw new VoiceError(`The ElevenLabs API key is valid but lacks the "${missing}" permission. In ElevenLabs, edit the key's permissions (or create a new key) and allow Text to Speech and Voices read access, then update .env and restart KISHTARA.`);
      throw new VoiceError("ElevenLabs refused the API key. Check ELEVENLABS_API_KEY in .env.");
    }
    if (res.status === 429 || res.status >= 500) {
      last = res.status === 429 ? "ElevenLabs is rate-limiting requests." : `ElevenLabs had a server error (${res.status}).`;
      const wait = Number(res.headers.get("retry-after")) * 1000 || 2000 * 2 ** attempt;
      await sleep(Math.min(wait, 30_000));
      continue;
    }
    throw new VoiceError(`ElevenLabs refused the request (${res.status}): ${detail}`);
  }
  throw new VoiceError(`${last} Tried 4 times; try again later.`, true);
}

/** The voices the account can use. Only ids returned here can be chosen, so none are ever invented. */
export async function elevenVoices(deps: VoiceDeps): Promise<VoiceRef[]> {
  const res = await eleven(deps, "/v1/voices");
  const data = (await res.json()) as { voices?: { voice_id: string; name: string; labels?: Record<string, string> }[] };
  return (data.voices ?? []).map((v) => ({
    provider: "elevenlabs" as const, id: v.voice_id,
    label: [v.name, ...Object.values(v.labels ?? {}).filter(Boolean).slice(0, 3)].join(" · "),
  }));
}

export async function localVoices(): Promise<VoiceRef[]> {
  return (await listVoices()).map((v) => ({ provider: "local" as const, id: v.id, label: `${v.label} (built into this computer)` }));
}

/** The saved cast, or the local default: an Indian English voice for the Human and a different one for Claude. */
export async function currentCast(deps: VoiceDeps): Promise<VoiceCast> {
  if (existsSync(deps.castFile)) {
    const saved = VoiceCast.safeParse(JSON.parse(readFileSync(deps.castFile, "utf8")));
    if (saved.success) return saved.data;
  }
  const voices = await listVoices();
  const main = (await defaultVoice(deps.env)) ?? voices[0];
  if (!main) throw new VoiceError("No voice is available: install a text-to-speech voice or set up ElevenLabs.");
  const { human, claude } = castVoices(voices, main, false, deps.env);
  return { claude: { provider: "local", id: claude.id, label: claude.label }, human: { provider: "local", id: human.id, label: human.label } };
}

/** Saves a new cast after checking that each voice exists, so a typo cannot silently fall back. */
export async function saveCast(deps: VoiceDeps, cast: VoiceCast): Promise<VoiceCast> {
  for (const [who, v] of Object.entries(cast)) {
    const list = v.provider === "local" ? await localVoices() : await elevenVoices(deps);
    if (!list.some((x) => x.id === v.id)) throw new VoiceError(`The ${who === "claude" ? "Claude" : "Human"} voice "${v.label}" is not available on ${v.provider === "local" ? "this computer" : "this ElevenLabs account"}.`);
  }
  mkdirSync(dirname(deps.castFile), { recursive: true });
  writeFileSync(deps.castFile, JSON.stringify(cast, null, 2));
  return cast;
}

/** Speaks one line with one character's voice, from the cache when it was made before. */
export async function speakLine(deps: VoiceDeps, text: string, voice: VoiceRef, take = 1): Promise<LineAudio> {
  const env = deps.env ?? process.env;
  const model = voice.provider === "elevenlabs" ? elevenModel(env) : "local";
  // Take 1 keeps the original cache key; later takes get their own files beside it.
  const key = createHash("sha256").update(JSON.stringify(take > 1 ? [voice.provider, voice.id, model, text, take] : [voice.provider, voice.id, model, text])).digest("hex").slice(0, 20);
  const dir = join(deps.cacheDir, voice.provider);
  mkdirSync(dir, { recursive: true });
  const wav = join(dir, `${key}.wav`);
  const meta = join(dir, `${key}.json`);
  if (existsSync(wav) && existsSync(meta)) {
    const m = JSON.parse(readFileSync(meta, "utf8"));
    return { file: wav, seconds: m.seconds, alignment: m.alignment, voice };
  }
  let alignment: Alignment | null = null;
  if (voice.provider === "local") {
    const local = deps.speakLocal
      ? await deps.speakLocal(text, voice, dir)
      : await speak(text, { engine: (await listVoices()).find((v) => v.id === voice.id)?.engine ?? "say", id: voice.id, label: voice.label }, 175, dir);
    await runOk(ffmpeg(), ["-v", "error", "-y", "-i", local.file, "-ar", "48000", "-ac", "1", "-c:a", "pcm_s16le", `${wav}.part.wav`], { timeoutMs: 60_000 });
  } else {
    const query = "?output_format=mp3_44100_128";
    const body = JSON.stringify({ text, model_id: model });
    let mp3: Buffer;
    try {
      const res = await eleven(deps, `/v1/text-to-speech/${encodeURIComponent(voice.id)}/with-timestamps${query}`, { method: "POST", body });
      const j = (await res.json()) as { audio_base64?: string; alignment?: { characters: string[]; character_start_times_seconds: number[]; character_end_times_seconds: number[] } };
      if (!j.audio_base64) throw new VoiceError("ElevenLabs returned no audio.");
      mp3 = Buffer.from(j.audio_base64, "base64");
      if (j.alignment?.characters?.length) alignment = { characters: j.alignment.characters, start: j.alignment.character_start_times_seconds, end: j.alignment.character_end_times_seconds };
    } catch (error) {
      // Some models have no timestamp endpoint; the plain one still gives audio, and lip-sync uses loudness alone.
      if (!(error instanceof VoiceError) || !/refused the request \((400|404|422)\)/.test(error.message)) throw error;
      const res = await eleven(deps, `/v1/text-to-speech/${encodeURIComponent(voice.id)}${query}`, { method: "POST", body });
      mp3 = Buffer.from(await res.arrayBuffer());
    }
    const tmp = join(dir, `${key}.mp3`);
    writeFileSync(tmp, mp3);
    await runOk(ffmpeg(), ["-v", "error", "-y", "-i", tmp, "-ar", "48000", "-ac", "1", "-c:a", "pcm_s16le", `${wav}.part.wav`], { timeoutMs: 60_000 });
  }
  renameSync(`${wav}.part.wav`, wav);
  const seconds = await mediaSeconds(wav);
  if (!(seconds > 0.1)) throw new VoiceError(`The voice produced no usable audio for "${text.slice(0, 60)}".`);
  writeFileSync(meta, JSON.stringify({ text, voice, model, seconds, alignment }));
  return { file: wav, seconds, alignment, voice };
}
