/**
 * Renders the post pose library: transparent cut-outs of the permanent Claude and Human characters in
 * fixed poses and expressions, for carousel slides and single-image posts. Same models, same studio
 * lights as the Reels, so the characters look identical everywhere.
 *
 *   node scripts/make-poses.ts            render every pose (about 2 minutes)
 *   node scripts/make-poses.ts human-*    render only the poses whose id matches
 *
 * Writes assets/characters/poses/<id>.png and poses.json. An existing pose folder is copied to
 * assets/characters/backups/ first; nothing else is changed. The models are only read.
 */
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CHARACTER_ROOT, findBlender, runBlenderProcess } from "../src/characters.ts";
import { POSES } from "../src/poses.ts";

const bin = findBlender();
if (!bin) throw new Error("Blender was not found. Install it or set KISHTARA_BLENDER.");
const only = process.argv[2] ? new RegExp(`^${process.argv[2].replace(/[.+?^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*")}$`) : null;
const poses = POSES.filter((p) => !only || only.test(p.id));
if (!poses.length) throw new Error(`No pose matches ${process.argv[2]}.`);

const dir = join(CHARACTER_ROOT, "poses");
if (existsSync(dir)) {
  const backup = join(CHARACTER_ROOT, "backups", `poses-${new Date().toISOString().replace(/[:.]/g, "-")}`);
  mkdirSync(join(CHARACTER_ROOT, "backups"), { recursive: true });
  cpSync(dir, backup, { recursive: true });
  console.log(`Backed up the old poses to ${backup}`);
}
mkdirSync(dir, { recursive: true });
const work = mkdtempSync(join(tmpdir(), "kishtara-poses-"));
const job = join(work, "job.json");
writeFileSync(job, JSON.stringify({ out_dir: work, height: 1400, samples: 48, poses: poses.map(({ id, who, frame, crop, yaw, claude, human }) => ({ id, who, frame, crop, yaw, claude, human })) }));
await runBlenderProcess(bin, ["-b", join(CHARACTER_ROOT, "models", "kishtara_duo.blend"), "--python", join(CHARACTER_ROOT, "scripts", "render_poses.py"), "--", job], (line) => {
  if (line.startsWith("POSE ")) console.log(line);
});
const rendered: { id: string; file: string; width: number; height: number }[] = JSON.parse(readFileSync(join(work, "rendered.json"), "utf8"));
const manifestFile = join(dir, "poses.json");
const old: { id: string }[] = existsSync(manifestFile) ? JSON.parse(readFileSync(manifestFile, "utf8")).poses : [];
const byId = new Map(old.map((p) => [p.id, p]));
for (const r of rendered) {
  renameSync(join(work, r.file), join(dir, r.file));
  const def = POSES.find((p) => p.id === r.id)!;
  byId.set(r.id, { id: r.id, who: def.who, label: def.label, mood: def.mood, crop: def.crop ?? "full", file: r.file, width: r.width, height: r.height });
}
const ordered = POSES.map((p) => byId.get(p.id)).filter(Boolean);
writeFileSync(manifestFile, JSON.stringify({ note: "Transparent cut-outs of the permanent characters, made by scripts/make-poses.ts from models/kishtara_duo.blend.", poses: ordered }, null, 1) + "\n");
console.log(`${rendered.length} poses written to ${dir}`);
