import { spawn } from "node:child_process";
import { existsSync, realpathSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import { basename, delimiter, dirname, join, resolve, sep } from "node:path";

/**
 * Finds and runs the free local tools the Reel video engine needs: FFmpeg and FFprobe. Uses the
 * ones on PATH (or KISHTARA_FFMPEG / KISHTARA_FFPROBE), and otherwise the copies Remotion ships.
 */
function onPath(name: string): string | null {
  for (const dir of (process.env.PATH ?? "").split(delimiter)) {
    const file = join(dir, process.platform === "win32" ? `${name}.exe` : name);
    if (dir && existsSync(file)) return file;
  }
  return null;
}
function remotionCopy(name: string): string | null {
  try {
    const require = createRequire(import.meta.url);
    const pkg = `@remotion/compositor-${process.platform}-${process.arch}${process.platform === "linux" ? "-gnu" : ""}`;
    const file = join(dirname(require.resolve(`${pkg}/package.json`)), name);
    return existsSync(file) ? file : null;
  } catch {
    return null;
  }
}
export function findTool(name: "ffmpeg" | "ffprobe", env: NodeJS.ProcessEnv = process.env): string | null {
  const own = env[name === "ffmpeg" ? "KISHTARA_FFMPEG" : "KISHTARA_FFPROBE"];
  if (own) return existsSync(own) ? own : null;
  return onPath(name) ?? remotionCopy(name);
}

export interface RunResult { code: number; stdout: string; stderr: string }
/** Runs a program with arguments (never through a shell), collecting its output. */
export function run(file: string, args: string[], opts: { input?: string; timeoutMs?: number; signal?: AbortSignal } = {}): Promise<RunResult> {
  return new Promise((resolve, reject) => {
    const child = spawn(file, args, { stdio: ["pipe", "pipe", "pipe"], signal: opts.signal });
    let stdout = "", stderr = "";
    const timer = setTimeout(() => { child.kill("SIGKILL"); reject(new Error(`${file.split(/[\\/]/).at(-1)} did not finish within ${Math.round((opts.timeoutMs ?? 300_000) / 1000)} seconds.`)); }, opts.timeoutMs ?? 300_000);
    child.stdout.setEncoding("utf8").on("data", (d: string) => { if (stdout.length < 4_000_000) stdout += d; });
    child.stderr.setEncoding("utf8").on("data", (d: string) => { if (stderr.length < 400_000) stderr += d; });
    child.on("error", (e) => { clearTimeout(timer); reject(e); });
    child.on("close", (code) => { clearTimeout(timer); resolve({ code: code ?? -1, stdout, stderr }); });
    child.stdin.end(opts.input ?? "");
  });
}
/** Like run, but a non-zero exit becomes an error with the end of the tool's own message. */
export async function runOk(file: string, args: string[], opts: Parameters<typeof run>[2] = {}): Promise<RunResult> {
  const r = await run(file, args, opts);
  if (r.code !== 0) throw new Error(`${file.split(/[\\/]/).at(-1)} failed (exit ${r.code}): ${r.stderr.trim().split("\n").slice(-3).join(" ").slice(0, 400)}`);
  return r;
}

export function ffmpeg(): string {
  const f = findTool("ffmpeg");
  if (!f) throw new Error("FFmpeg was not found. Install it (on a Mac: brew install ffmpeg), or set KISHTARA_FFMPEG to its path, then restart KISHTARA.");
  return f;
}
export function ffprobe(): string {
  const f = findTool("ffprobe");
  if (!f) throw new Error("FFprobe was not found. It comes with FFmpeg: install FFmpeg, or set KISHTARA_FFPROBE to its path, then restart KISHTARA.");
  return f;
}

/** Length of an audio or video file in seconds. */
export async function mediaSeconds(file: string): Promise<number> {
  const r = await runOk(ffprobe(), ["-v", "error", "-show_entries", "format=duration", "-of", "default=nw=1:nk=1", file], { timeoutMs: 30_000 });
  const s = Number(r.stdout.trim());
  if (!Number.isFinite(s) || s <= 0) throw new Error(`Could not read the length of ${file.split(/[\\/]/).at(-1)}.`);
  return s;
}

/**
 * Deletes a temporary folder only when it is verifiably inside `base`: never `base` itself, never a path
 * outside it (symlinks are resolved first), and only when its name matches `name`. Returns false when
 * there is nothing to delete. Used for render frame folders and other scratch work, never for assets.
 */
export function removeTempInside(base: string, target: string, name: RegExp): boolean {
  if (!base || !target || !existsSync(base) || !existsSync(target)) return false;
  const root = realpathSync(resolve(base));
  const real = realpathSync(resolve(target));
  if (real === root || !real.startsWith(root + sep) || !name.test(basename(real))) throw new Error(`Refusing to delete ${target}: it is not a temporary folder inside ${base}.`);
  rmSync(real, { recursive: true, force: true });
  return true;
}
