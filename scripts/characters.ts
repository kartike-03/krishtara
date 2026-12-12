/**
 * Rebuild KISHTARA's permanent characters with Blender (free, local).
 *   npm run characters:build            full quality (about 2–3 minutes)
 *   npm run characters:build -- --fast  quick previews while iterating
 *   npm run characters:build -- claude  one character only (claude | human | duo | all)
 * Existing models and previews are moved to assets/characters/backups/<time>/ before they are replaced.
 */
import { spawnSync } from "node:child_process";
import { join } from "node:path";
import { CHARACTER_ROOT, findBlender } from "../src/characters.ts";

const [command, ...rest] = process.argv.slice(2);
if (command !== "build") {
  console.error("Usage: node scripts/characters.ts build [claude|human|duo|all] [--fast]");
  process.exit(1);
}
const blender = findBlender();
if (!blender) {
  console.error("Blender was not found. Install it (free, https://www.blender.org or `brew install --cask blender`), or set KISHTARA_BLENDER to its path.");
  process.exit(1);
}
const result = spawnSync(blender, ["-b", "--factory-startup", "--python", join(CHARACTER_ROOT, "scripts", "build_characters.py"), "--", ...(rest.length ? rest : ["all"])], { stdio: "inherit" });
process.exit(result.status ?? 1);
