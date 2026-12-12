import { existsSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { decodePng, hexToRgb } from "./png.ts";
import { ffmpeg, ffprobe, run, runOk } from "./media-tools.ts";

/**
 * FFmpeg steps of the Reel video engine: mixes the voiceover (and optional licensed music) onto
 * Remotion's silent video, and checks that the finished MP4 really is a playable Instagram Reel.
 */
export interface Narration { file: string; atSeconds: number }
export interface MixOptions {
  video: string;
  out: string;
  seconds: number;
  narration: Narration[];
  /** 0 mutes the voice; 1 is normal. */
  voiceVolume: number;
  music: { file: string; volume: number } | null;
}

export async function muxAudio(o: MixOptions): Promise<void> {
  const args = ["-v", "error", "-y", "-i", o.video];
  const parts: string[] = [];
  const voice = o.voiceVolume > 0 && o.narration.length > 0;
  o.narration.forEach((n) => args.push("-i", n.file));
  if (voice) {
    o.narration.forEach((n, i) => parts.push(`[${i + 1}:a]adelay=${Math.round(n.atSeconds * 1000)}:all=1,volume=${o.voiceVolume.toFixed(2)}[v${i}]`));
    parts.push(`${o.narration.map((_, i) => `[v${i}]`).join("")}amix=inputs=${o.narration.length}:normalize=0:dropout_transition=0,apad,atrim=0:${o.seconds.toFixed(3)}[voice]`);
  }
  const music = o.music && o.music.volume > 0 ? o.music : null;
  if (music) {
    const m = o.narration.length + 1;
    args.push("-stream_loop", "-1", "-i", music.file);
    parts.push(`[${m}:a]aformat=sample_rates=48000:channel_layouts=stereo,atrim=0:${o.seconds.toFixed(3)},volume=${music.volume.toFixed(2)},afade=t=in:d=1,afade=t=out:st=${Math.max(0, o.seconds - 1.5).toFixed(3)}:d=1.5[music]`);
    if (voice) {
      // The music dips under the voice, so the narration stays clear.
      parts.push("[voice]asplit=2[voice1][key]", "[music][key]sidechaincompress=threshold=0.03:ratio=8:attack=15:release=350[ducked]", "[voice1][ducked]amix=inputs=2:normalize=0:dropout_transition=0[mix]");
    } else parts.push("[music]anull[mix]");
  } else if (voice) parts.push("[voice]anull[mix]");
  if (parts.length) {
    parts.push("[mix]loudnorm=I=-16:TP=-1.5:LRA=11,aformat=sample_rates=48000:channel_layouts=stereo[aout]");
    args.push("-filter_complex", parts.join(";"), "-map", "0:v", "-map", "[aout]");
  } else {
    // Muted: a silent track, so every player and Instagram treat the file the same way.
    args.push("-f", "lavfi", "-t", o.seconds.toFixed(3), "-i", "anullsrc=r=48000:cl=stereo", "-map", "0:v", "-map", `${o.narration.length + 1}:a`);
  }
  args.push("-c:v", "copy", "-c:a", "aac", "-b:a", "192k", "-ar", "48000", "-ac", "2", "-t", o.seconds.toFixed(3), "-movflags", "+faststart", o.out);
  await runOk(ffmpeg(), args, { timeoutMs: 300_000 });
}

export interface Check { name: string; ok: boolean; detail: string }
export interface VerifyInput {
  file: string;
  seconds: number;
  /** Middle of each scene, in seconds, with the background colour that should fill it. */
  samples: { at: number; background: string }[];
  voice: boolean;
  captions: number;
}

/** Checks the finished MP4. A video is ready only when every check passes. */
export async function verifyVideo(v: VerifyInput, workDir: string): Promise<Check[]> {
  const checks: Check[] = [];
  const add = (name: string, ok: boolean, detail: string) => checks.push({ name, ok, detail });
  if (!existsSync(v.file)) { add("MP4 file exists", false, "No MP4 was written."); return checks; }
  const bytes = statSync(v.file).size;
  add("MP4 file exists", bytes > 50_000, `${(bytes / 1_048_576).toFixed(1)} MB`);
  const probe = await run(ffprobe(), ["-v", "error", "-show_streams", "-show_format", "-of", "json", v.file], { timeoutMs: 30_000 });
  if (probe.code !== 0) { add("Readable as a video", false, probe.stderr.trim().slice(0, 300) || "FFprobe could not read the file."); return checks; }
  const info = JSON.parse(probe.stdout) as { streams: Record<string, any>[]; format: Record<string, any> };
  const video = info.streams.find((s) => s.codec_type === "video");
  const audio = info.streams.find((s) => s.codec_type === "audio");
  const fps = video?.r_frame_rate ? eval_(video.r_frame_rate) : 0;
  add("H.264 video, 1080 × 1920", video?.codec_name === "h264" && video.width === 1080 && video.height === 1920, video ? `${video.codec_name}, ${video.width} × ${video.height}` : "No video stream.");
  add("Pixel format plays everywhere (yuv420p)", video?.pix_fmt === "yuv420p", video?.pix_fmt ?? "unknown");
  add("30 frames per second", Math.abs(fps - 30) < 0.01, `${fps.toFixed(2)} fps`);
  const duration = Number(info.format.duration);
  add("Length is 30–45 seconds", duration >= 29.9 && duration <= 45.1, `${duration.toFixed(2)} s`);
  add("Length matches the timeline", Math.abs(duration - v.seconds) < 0.25, `planned ${v.seconds.toFixed(2)} s`);
  add("AAC audio track", audio?.codec_name === "aac" && Number(audio.sample_rate) === 48000, audio ? `${audio.codec_name}, ${audio.sample_rate} Hz, ${audio.channels} ch` : "No audio stream.");
  // A full decode: any corrupt frame or packet shows up as an error here.
  const decode = await run(ffmpeg(), ["-v", "error", "-i", v.file, "-f", "null", "-"], { timeoutMs: 300_000 });
  add("Decodes from start to end without errors", decode.code === 0 && !decode.stderr.trim(), decode.stderr.trim().split("\n").slice(0, 2).join(" ").slice(0, 300) || "No errors");
  const vol = await run(ffmpeg(), ["-v", "info", "-i", v.file, "-map", "0:a:0", "-af", "volumedetect", "-f", "null", "-"], { timeoutMs: 120_000 });
  const mean = Number(vol.stderr.match(/mean_volume:\s*(-?[\d.]+|-inf)/)?.[1] ?? "-inf");
  const max = Number(vol.stderr.match(/max_volume:\s*(-?[\d.]+|-inf)/)?.[1] ?? "-inf");
  if (v.voice) add("Voiceover is audible and does not clip", mean > -35 && max <= 0.1, `mean ${Number.isFinite(mean) ? mean.toFixed(1) : "silent"} dB, peak ${Number.isFinite(max) ? max.toFixed(1) : "silent"} dB`);
  else add("Audio is muted as asked", !(mean > -60), `mean ${Number.isFinite(mean) ? mean.toFixed(1) + " dB" : "silent"}`);
  add("Captions", v.voice ? v.captions > 0 : true, v.voice ? `${v.captions} timed captions` : "No voiceover, so no captions");
  // Frames from the middle of each scene: not blank, and filled with the brand background.
  const bad: string[] = [];
  for (const [i, s] of v.samples.entries()) {
    const png = join(workDir, `check-${i + 1}.png`);
    const r = await run(ffmpeg(), ["-v", "error", "-y", "-ss", s.at.toFixed(3), "-i", v.file, "-frames:v", "1", png], { timeoutMs: 60_000 });
    if (r.code !== 0 || !existsSync(png)) { bad.push(`scene ${i + 1}: no frame`); continue; }
    const img = decodePng(readFileSync(png));
    const [wr, wg, wb] = hexToRgb(s.background);
    let match = 0, distinct = 0, total = 0, first = -1;
    for (let y = 0; y < img.height; y += 16) for (let x = 0; x < img.width; x += 16) {
      const [r, g, b] = img.at(x, y);
      total++;
      if (Math.abs(r - wr) <= 10 && Math.abs(g - wg) <= 10 && Math.abs(b - wb) <= 10) match++;
      const packed = (r >> 3) * 1024 + (g >> 3) * 32 + (b >> 3);
      if (first === -1) first = packed; else if (packed !== first) distinct++;
    }
    if (match / total < 0.45) bad.push(`scene ${i + 1}: the background is not the brand ${s.background} (${Math.round((match / total) * 100)}% match)`);
    if (distinct / total < 0.01) bad.push(`scene ${i + 1}: the frame is blank`);
  }
  add("Every scene shows its frame on the brand background", !bad.length, bad.join("; ") || `${v.samples.length} scenes checked`);
  return checks;
}
const eval_ = (rate: string) => { const [a, b] = rate.split("/").map(Number); return b ? a! / b : a!; };
