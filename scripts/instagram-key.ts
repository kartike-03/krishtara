import { appendFileSync, chmodSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { newKey } from "../src/secrets.ts";

// Adds a random KISHTARA_TOKEN_KEY to .env (readable only by you), unless one is already there.
const file = new URL("../.env", import.meta.url);
const current = existsSync(file) ? readFileSync(file, "utf8") : "";
if (/^KISHTARA_TOKEN_KEY=\S{32,}/m.test(current)) {
  console.log("KISHTARA_TOKEN_KEY is already set in .env. Changing it would make the stored Instagram token unreadable.");
} else {
  if (!existsSync(file)) writeFileSync(file, "");
  appendFileSync(file, `${current && !current.endsWith("\n") ? "\n" : ""}KISHTARA_TOKEN_KEY=${newKey()}\n`);
  chmodSync(file, 0o600);
  console.log("Added KISHTARA_TOKEN_KEY to .env. Keep .env private; it is not committed.");
}
