import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { findBlender } from "../src/characters.ts";
import type { Draft } from "../src/domain.ts";
import { actOnContent } from "../src/instagram.ts";
import { captions, frameLoudness, mouthCurve, readSamples, wordTimes } from "../src/lipsync.ts";
import { ffmpeg, removeTempInside, run, runOk } from "../src/media-tools.ts";
import { findChrome } from "../src/render.ts";
import {
  cancelRender, captionHtml, createProduction, decideProduction, editProduction, getProduction, listProductions, pickProp, planScenes,
  musicDrops, recoverProductions, redirectProduction, soundCues, soundEffects, startRender, cameraFx, type Production, type ProductionDeps,
} from "../src/reel-production.ts";
import { createApp } from "../src/server.ts";
import { directMotion, layersFor, motion, rulesPlan, tidyPlan, zoneFor, MAX_BEATS, type SceneDirection } from "../src/motion.ts";
import type { Llm } from "../src/llm.ts";
import { Store } from "../src/store.ts";
import { currentCast, saveCast, speakLine, VoiceError, type VoiceDeps } from "../src/voice-engine.ts";

const noChrome = !findChrome() && "Chrome is needed to draw captions";

const SCRIPT: Draft["script"] = [
  { seconds: 3, visual: "Human slams a laptop shut. Graphic overlay: an empty client chair", voiceover: "Why do I get likes but no clients?", on_screen_text: "Likes, no clients?", speaker: "human", characters: "human; Human: Talking, Frustrated" },
  { seconds: 6, visual: "Claude hops onto the plinth", voiceover: "Because likes don't pay invoices.", on_screen_text: "Likes don't pay", speaker: "claude", characters: "both; Claude: Talking, Serious; Human: Listening, Confused" },
  { seconds: 6, visual: "Human leans in", voiceover: "So what does?", on_screen_text: "What does?", speaker: "human", characters: "both; Claude: Moonwalk, Smug; Human: Talking, Curious" },
  { seconds: 1, visual: "Beat", voiceover: "", on_screen_text: "…", speaker: "none", characters: "claude; Claude: Thinking, Thinking" },
];
const DRAFT: Draft = { format: "reel", template: "reel_cover", keywords: ["clients", "invoices"], hook: "Likes but no clients?", script: SCRIPT, takeaway: "t", caption: "c", cta: "Follow", hashtags: ["#ai"], creative_brief: "b", alt_text: "a" };

test("the Scene Planner turns the conversation into varied scenes with only real Character Studio names", () => {
  const scenes = planScenes(DRAFT);
  assert.equal(scenes.length, 4);
  assert.deepEqual(scenes.map((s) => s.speaker), ["human", "claude", "human", "none"]);
  assert.deepEqual([scenes[0]!.human.animation, scenes[0]!.human.expression], ["Talking", "Frustrated"]);
  assert.deepEqual([scenes[1]!.claude.animation, scenes[1]!.claude.expression], ["Talking", "Serious"]);
  // Invented names fall back to the character's defaults instead of breaking the render.
  assert.deepEqual([scenes[2]!.claude.animation, scenes[2]!.claude.expression], ["Listening", "Curious"]);
  for (let i = 1; i < scenes.length; i++) assert.notEqual(scenes[i]!.camera.shot, scenes[i - 1]!.camera.shot, "no two scenes in a row share a shot");
  assert.ok(new Set(scenes.map((s) => s.camera.move)).size >= 3, "camera moves vary");
  assert.equal(scenes[3]!.camera.move, "static", "a one-second beat holds still");
  assert.deepEqual(scenes[0]!.props, ["an empty client chair"]);
  // Story props act out the line: the empty chair, then invoices; a new prop arrives with a burgundy dip.
  assert.deepEqual(scenes.map((s) => s.prop), ["chair", "papers", null, null]);
  assert.match(scenes[0]!.background, /Empty client chair \(3D/);
  assert.deepEqual(scenes.map((s) => s.transition), ["cut", "dip", "cut", "cut"]);
  for (const s of scenes.filter((x) => x.prop)) assert.ok(!/close/.test(s.camera.shot), `scene ${s.n}'s prop stays in frame (${s.camera.shot})`);
  assert.deepEqual(scenes[1]!.sound_effects, ["pop as the papers appears", "soft whoosh on the transition"]);
  for (const s of scenes) for (const k of ["id", "environment", "lighting", "transition", "sound_effects", "gesture" in s.claude ? "visual" : "x"]) assert.ok(k in s, k);
});

test("lip-sync follows loudness, stays closed outside the line, and closes between words with timings", () => {
  const loud = [0, 0.02, 0.3, 0.32, 0.05, 0.28, 0.31, 0.29, 0, 0];
  const curve = mouthCurve(loud, 20, 5);
  assert.equal(curve.length, 20);
  assert.ok(curve.slice(0, 5).every((v) => v === 0), "closed before the line starts");
  assert.ok(curve.slice(15).every((v) => v === 0), "closed after it ends");
  assert.ok(Math.max(...curve) > 0.6, "opens on loud syllables");
  assert.ok(curve[9]! < curve[8]!, "closes on the quiet frame");
  // With timings, a space between words closes the mouth even if the audio is loud.
  const alignment = { characters: ["h", "i", " ", "y", "o"], start: [0, 0.033, 0.066, 0.1, 0.133], end: [0.033, 0.066, 0.1, 0.133, 0.166] };
  const timed = mouthCurve([0.3, 0.3, 0.3, 0.3, 0.3], 5, 0, alignment);
  assert.ok(timed[2]! < timed[1]!, "the space frame is more closed");
  assert.deepEqual(mouthCurve([0, 0, 0], 3, 0), [0, 0, 0], "silence never opens the mouth");
});

test("subtitles are short, timed to the words, and emphasise the keywords", () => {
  const caps = captions("Because likes don't pay invoices, and trust brings clients back.", 4, null, 0.25, ["invoices", "clients"]);
  assert.ok(caps.every((c) => c.words.length <= 4 && c.text.length <= 32), "short lines");
  assert.equal(caps[0]!.start, 0.25, "starts with the audio, after the lead-in");
  for (let i = 1; i < caps.length; i++) assert.ok(caps[i]!.start >= caps[i - 1]!.start && caps[i - 1]!.end <= caps[i]!.start + 1e-9);
  assert.ok(caps.flatMap((c) => c.words).filter((w) => w.emphasis).map((w) => w.text).join(" ").includes("invoices,"));
  const words = wordTimes("hi yo", 1, { characters: ["h", "i", " ", "y", "o"], start: [0, 0.1, 0.2, 0.3, 0.4], end: [0.1, 0.2, 0.3, 0.4, 0.5] });
  assert.deepEqual(words, [{ text: "hi", start: 0, end: 0.2 }, { text: "yo", start: 0.3, end: 0.5 }]);
  const html = captionHtml(caps[0]!, "claude", 1080, 1920);
  assert.match(html, /CLAUDE/);
  assert.match(html, /bottom:470px/, "inside Instagram's safe area");
  assert.ok(!captionHtml({ text: "<b>", start: 0, end: 1, words: [{ text: "<script>", emphasis: false }] }, "human", 540, 960).includes("<script>"), "text is escaped");
});

async function tone(file: string, seconds = 1.2) {
  await runOk(ffmpeg(), ["-v", "error", "-y", "-f", "lavfi", "-i", `sine=frequency=220:duration=${seconds}`, "-af", "volume='0.25+0.25*sin(2*PI*4*t)':eval=frame", "-ar", "48000", "-ac", "1", file]);
}

test("ElevenLabs: lines are generated once with timings, retried on rate limits, and the key never leaks", async () => {
  const dir = mkdtempSync(join(tmpdir(), "kishtara-eleven-"));
  const mp3 = join(dir, "x.mp3");
  await runOk(ffmpeg(), ["-v", "error", "-y", "-f", "lavfi", "-i", "sine=frequency=300:duration=0.8", mp3]);
  const audio = readFileSync(mp3).toString("base64");
  const KEY = "sk_test_secret_value_123";
  const calls: string[] = [];
  let rateLimitOnce = true;
  const fake: typeof fetch = async (url, init) => {
    const u = String(url);
    calls.push(u);
    assert.equal((init!.headers as Record<string, string>)["xi-api-key"], KEY, "the key goes only in the request header");
    if (u.endsWith("/v1/voices")) return Response.json({ voices: [{ voice_id: "voiceA", name: "Calm", labels: { accent: "British" } }, { voice_id: "voiceB", name: "Warm" }] });
    if (rateLimitOnce) { rateLimitOnce = false; return new Response("busy", { status: 429, headers: { "retry-after": "0" } }); }
    return Response.json({ audio_base64: audio, alignment: { characters: ["H", "i"], character_start_times_seconds: [0, 0.2], character_end_times_seconds: [0.2, 0.4] } });
  };
  const deps: VoiceDeps = { castFile: join(dir, "voices.json"), cacheDir: join(dir, "cache"), env: { ELEVENLABS_API_KEY: KEY }, fetch: fake, sleep: async () => {} };
  const voice = { provider: "elevenlabs" as const, id: "voiceA", label: "Calm" };
  const line = await speakLine(deps, "Hi", voice);
  assert.ok(existsSync(line.file) && line.seconds > 0.5);
  assert.deepEqual(line.alignment, { characters: ["H", "i"], start: [0, 0.2], end: [0.2, 0.4] });
  assert.equal(calls.filter((c) => c.includes("with-timestamps")).length, 2, "one rate-limited attempt, one success");
  await speakLine(deps, "Hi", voice);
  assert.equal(calls.filter((c) => c.includes("with-timestamps")).length, 2, "the cached line is not generated again");
  // Saving a cast checks the voice ids against the account; the file holds ids, never the key.
  await saveCast(deps, { claude: voice, human: { provider: "elevenlabs", id: "voiceB", label: "Warm" } });
  assert.ok(!readFileSync(deps.castFile, "utf8").includes(KEY));
  await assert.rejects(saveCast(deps, { claude: { provider: "elevenlabs", id: "invented", label: "x" }, human: voice }), /not available/);
  // A key without the needed permission says which one is missing.
  const limited: VoiceDeps = { ...deps, fetch: async () => Response.json({ detail: { status: "missing_permissions", message: "The API key you used is missing the permission voices_read to execute this operation." } }, { status: 401 }) };
  await assert.rejects(saveCast(limited, { claude: voice, human: voice }), /lacks the "voices_read" permission/);
  // A refused key gives a clear message without echoing the key.
  const refused: VoiceDeps = { ...deps, cacheDir: join(dir, "c2"), fetch: async () => new Response(JSON.stringify({ detail: { message: `bad key ${KEY}` } }), { status: 401 }) };
  await assert.rejects(speakLine(refused, "Hello", voice), (e: Error) => e instanceof VoiceError && /refused the API key/.test(e.message) && !e.message.includes(KEY));
  // No key: a clear setup message, nothing invented.
  await assert.rejects(speakLine({ ...deps, cacheDir: join(dir, "c3"), env: {} }, "Hello", voice), /add ELEVENLABS_API_KEY/);
  rmSync(dir, { recursive: true, force: true });
});

test("story props are picked from the scene's words and never repeated back to back", () => {
  assert.equal(pickProp("Claude points at a floating dashboard of engagement metrics"), "dashboard");
  assert.equal(pickProp("The Human throws random posts into a machine"), "machine");
  assert.equal(pickProp("A funnel catches leads"), "funnel");
  assert.equal(pickProp("Claude runs the command centre"), "command_center");
  assert.equal(pickProp("They stand and talk"), null);
  // Two matches: the one used in the previous scene is skipped.
  assert.equal(pickProp("strategy dashboard", "blueprint"), "dashboard");
  assert.equal(pickProp("strategy only", "blueprint"), "blueprint", "a single fitting prop may repeat rather than show nothing");
  // The visual direction outranks a word in the dialogue.
  assert.equal(pickProp(["Claude points at a floating dashboard", "", "", "Likes don't pay invoices"]), "dashboard");
  assert.equal(pickProp(["Claude hops onto the plinth", "", "", "Likes don't pay invoices"]), "papers");
});

test("sound effects: a pop when a prop arrives and a whoosh on each dip, timed to the scene starts", () => {
  const scenes = planScenes(DRAFT);
  const p = { scenes, state: [60, 90, 75, 30].map((frames) => ({ frames })) } as unknown as Production;
  assert.deepEqual(soundCues(p).map((c) => [c.kind, Number(c.at.toFixed(3))]), [["pop", 0.133], ["whoosh", 1.75], ["pop", 2.133]]);
});

test("the generated effects are real, short audio files made once and reused", async () => {
  const root = mkdtempSync(join(tmpdir(), "kishtara-sfx-"));
  const deps = { root } as ProductionDeps;
  const first = await soundEffects(deps);
  for (const f of Object.values(first)) {
    const info = JSON.parse((await run("ffprobe", ["-v", "error", "-show_entries", "format=duration", "-of", "json", f])).stdout);
    assert.ok(Number(info.format.duration) > 0.1 && Number(info.format.duration) <= 2.05, f);
  }
  const mtime = (await import("node:fs")).statSync(first.pop).mtimeMs;
  await soundEffects(deps);
  assert.equal((await import("node:fs")).statSync(first.pop).mtimeMs, mtime, "not re-made");
  rmSync(root, { recursive: true, force: true });
});

test("temporary folders are only deleted when they are verifiably inside their job folder", () => {
  const base = mkdtempSync(join(tmpdir(), "kishtara-guard-"));
  const frames = join(base, "scenes", "scene-01-preview-frames");
  mkdirSync(frames, { recursive: true });
  const asset = join(base, "scene-01-frames.mp4");
  mkdirSync(asset);
  const outside = mkdtempSync(join(tmpdir(), "kishtara-outside-"));
  assert.throws(() => removeTempInside(base, base, /.*/), /Refusing/, "never the job folder itself");
  assert.throws(() => removeTempInside(base, outside, /.*/), /Refusing/, "never a folder outside it");
  assert.throws(() => removeTempInside(base, join(base, "scenes", "..", "..", outside.split("/").pop()!), /.*/), /Refusing/, "no escaping with ..");
  assert.throws(() => removeTempInside(base, asset, /-frames$/), /Refusing/, "only folders with the expected name");
  assert.equal(removeTempInside("", frames, /-frames$/), false, "an empty base deletes nothing");
  assert.equal(removeTempInside(base, join(base, "missing-frames"), /-frames$/), false);
  assert.ok(existsSync(asset) && existsSync(outside));
  assert.equal(removeTempInside(base, frames, /-frames$/), true);
  assert.ok(!existsSync(frames) && existsSync(join(base, "scenes")));
  rmSync(base, { recursive: true, force: true });
  rmSync(outside, { recursive: true, force: true });
});

const SCENES = SCRIPT.map((s, i) => ({ n: i + 1, speaker: s.speaker!, dialogue: s.voiceover, visual: s.visual, on_screen_text: s.on_screen_text }));

test("rules plan: kinetic text, graphics named by the visual direction, a boom on the hook and a dun-dun at the end", () => {
  const scenes = [
    ...SCENES.slice(0, 3),
    { n: 4, speaker: "human", dialogue: "Exhibit A.", visual: 'Graphic overlay: a generic post that reads "Exciting news!!!" gets stamped HATE FILE.', on_screen_text: "Exhibit A" },
    { n: 5, speaker: "claude", dialogue: "Paste both.", visual: "Graphic overlay: four rocket emoji icons drop onto the caption card", on_screen_text: "Paste both" },
    { n: 6, speaker: "claude", dialogue: "The list proves it.", visual: "Graphic overlay: a short 'Avoided' checklist ticks itself off: hype words, stacked exclamation marks, emoji filler.", on_screen_text: "Proof" },
  ];
  const plan = rulesPlan(scenes);
  assert.equal(plan[0]!.beat, "boom");
  assert.equal(plan.at(-1)!.beat, "dun_dun");
  assert.ok(plan.at(-1)!.music_drop);
  assert.deepEqual(plan[3]!.graphics.find((g) => g.kind === "post"), { kind: "post", text: "Exciting news!!!", stamp: "HATE FILE" });
  assert.deepEqual(plan[4]!.graphics.find((g) => g.kind === "emoji_drop"), { kind: "emoji_drop", emoji: "🚀", count: 4, onto: "Paste both" });
  const list = plan[5]!.graphics.find((g) => g.kind === "checklist") as any;
  assert.deepEqual(list.items, ["hype words", "stacked exclamation marks", "emoji filler"]);
  assert.equal(list.title, "Avoided");
  assert.ok(plan.every((d) => d.graphics.length >= 1), "every scene shows something");
});

test("a motion plan is kept inside the rules: capped beats, no invented numbers", () => {
  const many: SceneDirection[] = SCENES.map((s) => ({ scene: s.n, beat: "boom", music_drop: true, punch_in: false, graphics: [{ kind: "stat", value: "73%", label: "made up" }, { kind: "title", text: "Hi", emphasis: [] }] }));
  const tidy = tidyPlan([...many, ...many.map((m) => ({ ...m, scene: m.scene + 4 }))], [...SCENES, ...SCENES.map((s) => ({ ...s, n: s.n + 4 }))]);
  assert.equal(tidy.filter((d) => d.beat !== "none").length, MAX_BEATS);
  assert.ok(tidy.every((d) => !d.graphics.some((g) => g.kind === "stat")), "a number that is not in the script is dropped");
  assert.ok(tidy.filter((d) => d.beat === "none").every((d) => !d.music_drop));
});

test("the Motion Director plans through the Claude adapter, and falls back to rules when the model fails", async () => {
  const { client, cleanup } = await setup();
  client.createWeek("2026-12-21");
  const item = { id: "item_reel", week: "2026-12-21", plan: { topic: "Likes but no clients" }, draft: { hook: "h", keywords: [] } };
  const seen: string[] = [];
  const llm: Llm = async (r) => {
    seen.push(r.system);
    const data = { scenes: SCENES.map((s) => ({ scene: s.n, graphics: [{ kind: "card", title: "", lines: [s.on_screen_text] }], beat: s.n === 2 ? "ding" : "none", music_drop: false, punch_in: s.n === 2 })) };
    return { stop_reason: "tool_use", content: [{ type: "tool_use", id: "x", name: "submit_result", input: { status: "COMPLETED", output: "Planned", evidence: [], issues: [], recommendations: [], next_action: "", data } }], usage: { input_tokens: 1, output_tokens: 1 }, container: null } as any;
  };
  const made = await directMotion(llm, client, item, SCENES);
  assert.equal(made.by, "agent");
  assert.match(seen[0]!, /Motion Director/);
  assert.equal(made.plan[1]!.beat, "ding");
  assert.deepEqual(made.plan[0]!.graphics, [{ kind: "card", title: "", lines: ["Likes, no clients?"] }]);
  const broken: Llm = async () => { throw new Error("offline"); };
  const fallback = await directMotion(broken, client, item, SCENES);
  assert.equal(fallback.by, "rules");
  assert.match(fallback.note, /offline/);
  assert.equal((await directMotion(undefined, client, item, SCENES)).by, "rules");
  cleanup();
});

test("graphics become timed layers inside their zone; typing and checklists change state, entrances animate", () => {
  const zone = zoneFor("duo_medium");
  const layers = layersFor([{ kind: "typing", title: "Prompt", lines: ["Paste a caption you like", "and one you [hate]"] }, { kind: "post", text: "Exciting news!!!", stamp: "HATE FILE" }], zone, 0.5, 0.25, 4, 5);
  assert.ok(layers.length >= 4);
  assert.ok(layers.every((l) => l.start >= 0.25 && l.end <= 5 && l.start < l.end));
  const typing = layers.filter((l) => l.html.includes('class="term"'));
  assert.equal(typing.length, 2);
  assert.equal(typing[0]!.end, typing[1]!.start, "the second line replaces the first state exactly");
  assert.ok(layers.some((l) => l.html.includes("HATE FILE") && l.anim === "slam"));
  assert.ok(layers.every((l) => l.html.includes("zoom:0.5")), "drawn at the output scale");
  assert.ok(zoneFor("human_close").h < zone.h, "a slimmer band in close-ups keeps faces clear");
  const m = motion("drop", 35, 70, 2, 0.5);
  assert.match(m.y, /^70-/);
  assert.equal(motion("none", 35, 70, 2, 0.5).y, "70");
});

test("beats: timed in the pause after the line, the music drops out, the scene holds longer, and the camera punches in", () => {
  const scenes = planScenes(DRAFT);
  scenes[0]!.beat = "boom"; scenes[0]!.punch_in = true;
  scenes[1]!.beat = "riser";
  scenes[2]!.beat = "dun_dun"; scenes[2]!.music_drop = true;
  const state = [60, 90, 75, 30].map((frames, i) => ({ frames, offset: 8, audio: i < 3 ? { seconds: 1 } : null }));
  const p = { scenes, state } as unknown as Production;
  const cues = soundCues(p);
  assert.deepEqual(cues.find((c) => c.kind === "boom"), { kind: "boom", at: Number((8 / 30 + 1 + 0.08).toFixed(3)) });
  assert.deepEqual(cues.find((c) => c.kind === "riser"), { kind: "riser", at: Number((2 + 3 - 1).toFixed(3)) }, "a riser ends as the next scene starts");
  assert.deepEqual(musicDrops(p), [[Number((5 + 8 / 30 + 1 + 0.05).toFixed(3)), Number((5 + 2.5 + 0.15).toFixed(3))]]);
  const cam = cameraFx(scenes[0]!, state[0] as any, 540, 960)!;
  assert.match(cam, /^zoompan=z='max\(1\+0\.08/);
  assert.match(cam, /sin\(/, "a boom shakes the camera");
  assert.equal(cameraFx(scenes[3]!, state[3] as any, 540, 960), null);
});

/** A stand-in for Blender: writes the requested number of frames at the requested size, as real PNGs. */
function fakeBlender(opts: { colour?: string; calls?: string[]; hang?: boolean } = {}): ProductionDeps["runBlender"] {
  return async (_bin, args, onLine, signal) => {
    const job = JSON.parse(readFileSync(args.at(-1)!, "utf8"));
    opts.calls?.push(args.at(-1)!);
    if (opts.hang) await new Promise((_, reject) => signal?.addEventListener("abort", () => reject(new Error("aborted"))));
    mkdirSync(job.frames_dir, { recursive: true });
    await runOk(ffmpeg(), ["-v", "error", "-y", "-f", "lavfi", "-i", `color=c=${opts.colour ?? "0x3A0E0F"}:s=${job.width}x${job.height}:r=30`, "-frames:v", String(job.frames), "-start_number", "0", join(job.frames_dir, "frame-%04d.png")]);
    for (let f = 1; f <= job.frames; f++) onLine(`PROGRESS ${f}/${job.frames}`);
  };
}

async function setup(approve = true) {
  const root = mkdtempSync(join(tmpdir(), "kishtara-prod-"));
  const store = new Store(join(root, "k.db"));
  const client = store.createClient("KISHTARA", { products_services: "a" });
  (store as any).db.prepare("INSERT INTO content (id, client_id, week, date, kind, status, plan, draft) VALUES (?,?,?,?,?,?,?,?)")
    .run("item_reel", client.id, "2026-12-21", "2026-12-21", "REEL", "AWAITING_APPROVAL", JSON.stringify({ topic: "Likes but no clients", pillar: "x" }), JSON.stringify(DRAFT));
  if (approve) actOnContent(client, "item_reel", { action: "approve" });
  const calls: string[] = [];
  const voice: VoiceDeps = {
    castFile: join(root, "voices.json"), cacheDir: join(root, "voice-cache"),
    speakLocal: async (text, _v, dir) => { const f = join(dir, `t-${text.length}.wav`); await tone(f, 0.6 + text.length / 40); return { file: f, seconds: 0 }; },
  };
  await (async () => { const { writeFileSync } = await import("node:fs"); writeFileSync(voice.castFile, JSON.stringify({ claude: { provider: "local", id: "Daniel", label: "Daniel" }, human: { provider: "local", id: "Aman", label: "Aman" } })); })();
  const deps: ProductionDeps = { root, voice, blender: () => "/fake/blender", runBlender: fakeBlender({ calls }) };
  return { root, store, client, deps, calls, cleanup: () => rmSync(root, { recursive: true, force: true }) };
}

async function settle(deps: ProductionDeps, id: string): Promise<Production> {
  for (let i = 0; i < 600; i++) {
    const p = getProduction(deps, id)!;
    if (["PREVIEW_READY", "AWAITING_APPROVAL", "FAILED", "CANCELLED"].includes(p.status)) return p;
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error("production did not settle");
}

test("in a close-up there is room for one graphic, so each gives way to the next; wide shots stack them", () => {
  const two = [{ kind: "title" as const, text: "That's called taste.", emphasis: ["taste"] }, { kind: "card" as const, title: "Claude's taste", lines: ["Still rockets"], at: 1.4 }];
  const close = layersFor(two, zoneFor("claude_close"), 0.5, 0.25, 3.5, 4.5);
  const title = close.find((l) => l.html.includes('class="title"'))!;
  const card = close.find((l) => l.html.includes("Still rockets"))!;
  assert.ok(Math.abs(title.end - card.start) < 1e-9 && title.fadeOut, "the headline fades out as the card arrives");
  const wide = layersFor(two, zoneFor("duo_medium"), 0.5, 0.25, 3.5, 4.5);
  assert.ok(wide.every((l) => Math.abs(l.end - 4.5) < 1e-9), "in a wide shot both stay to the end");
});

test("scenes can be inserted, removed and re-directed; render seeds stay with their scenes", async () => {
  const { client, deps, cleanup } = await setup();
  try {
    const p = await createProduction(deps, client, "item_reel");
    const before = getProduction(deps, p.id)!;
    const second = before.scenes[1]!.dialogue;
    editProduction(deps, p.id, { action: "insert_scene", after: 0, speaker: "human", dialogue: "I asked AI for a caption.", on_screen_text: "POV: you ask AI", visual: "", characters: "",
      graphics: [{ kind: "typing", title: "Prompt", lines: ["Write an [engaging] caption"] }], beat: "none", music_drop: false, punch_in: false });
    let now = getProduction(deps, p.id)!;
    assert.equal(now.scenes.length, before.scenes.length + 1);
    assert.equal(now.scenes[0]!.dialogue, "I asked AI for a caption.");
    assert.deepEqual(now.scenes.map((s) => s.n), now.scenes.map((_, i) => i + 1));
    assert.equal(now.scenes[0]!.id, "scene-01");
    assert.equal(now.scenes[2]!.dialogue, second);
    assert.equal(now.scenes[2]!.seed, 2, "the old second scene keeps its render seed");
    assert.ok(now.scenes[0]!.seed! > 1000, "the new scene gets a seed of its own");
    assert.equal(now.state[0]!.audio, null, "the new line still needs recording");
    editProduction(deps, p.id, { action: "edit_scene", scene: 1, graphics: [{ kind: "title", text: "POV", emphasis: [] }], on_screen_text: "POV" });
    now = getProduction(deps, p.id)!;
    assert.deepEqual(now.scenes[0]!.graphics, [{ kind: "title", text: "POV", emphasis: [] }]);
    editProduction(deps, p.id, { action: "remove_scene", scene: 2 });
    now = getProduction(deps, p.id)!;
    assert.equal(now.scenes.length, before.scenes.length);
    assert.equal(now.scenes[1]!.dialogue, second);
    assert.throws(() => editProduction(deps, p.id, { action: "insert_scene", after: 99, speaker: "claude", dialogue: "x", on_screen_text: "", visual: "", characters: "", beat: "none", music_drop: false, punch_in: false }), /only/);
  } finally { cleanup(); }
});

test("only an approved Reel script can be produced", async () => {
  const { client, deps, cleanup } = await setup(false);
  await assert.rejects(createProduction(deps, client, "item_reel"), /Approve the Reel script first/);
  cleanup();
});

test("end to end: voices, lip-sync, scenes, captions and composition give a checked Reel; unchanged scenes are reused", { skip: noChrome, timeout: 300_000 }, async () => {
  const { client, deps, calls, cleanup } = await setup();
  const p = await createProduction(deps, client, "item_reel");
  assert.equal(p.status, "SCRIPT_APPROVED");
  assert.throws(() => startRender(deps, client, p.id, "final"), /preview first/);
  startRender(deps, client, p.id, "preview");
  const done = await settle(deps, p.id);
  assert.equal(done.status, "PREVIEW_READY", done.error ?? "");
  const out = done.outputs.preview!;
  assert.deepEqual(out.checks.filter((c) => !c.ok), [], "every check passes");
  assert.deepEqual([out.width, out.height], [540, 960]);
  const probe = JSON.parse((await run("ffprobe", ["-v", "error", "-show_entries", "stream=codec_name,r_frame_rate", "-of", "json", out.file])).stdout);
  assert.deepEqual(probe.streams.map((s: any) => s.codec_name).sort(), ["aac", "h264"]);
  // Voices: Claude's and the Human's lines use their own voices; the mouth moves in every spoken scene.
  assert.deepEqual(done.state.map((s) => s.audio?.voice.id ?? null), ["Aman", "Daniel", "Aman", null]);
  assert.ok(done.state.filter((s) => s.audio).every((s) => s.mouth_max! >= 0.3));
  // Scene lengths follow the audio: lead-in + line + tail.
  assert.ok(done.state[0]!.frames! >= 45);
  assert.equal(calls.length, 4, "four scenes rendered");
  assert.deepEqual(calls.map((f) => JSON.parse(readFileSync(f, "utf8")).prop ?? null), ["chair", "papers", null, null], "the props reach Blender");
  assert.ok(out.effects! >= 3, "pops and a whoosh were mixed in");
  assert.ok(out.graphics! >= 3, "motion graphics were drawn (a headline for each scene with on-screen text)");
  assert.equal(done.motion_by, "rules", "no model in this test, so rules planned the graphics");
  assert.match(out.music ?? "", /KISHTARA Bright/, "KISHTARA's own music is on by default");
  assert.ok(existsSync(join(deps.root, "productions", p.id, "preview", "scene-01-gfx-01.png")));
  // Transitions and subtitle style are applied when the Reel is put together: no scene renders again.
  editProduction(deps, p.id, { action: "edit_scene", scene: 3, transition: "dip" });
  editProduction(deps, p.id, { action: "subtitle_style", size: "large", position: "middle" });
  startRender(deps, client, p.id, "preview");
  const restyled = await settle(deps, p.id);
  assert.equal(restyled.status, "PREVIEW_READY", restyled.error ?? "");
  assert.equal(calls.length, 4, "no scene was rendered again");
  assert.deepEqual(restyled.outputs.preview!.checks.filter((c) => !c.ok), []);
  // A new take is recorded beside the old one; the old recording stays on disk.
  const oldTake = restyled.state[0]!.audio!.file;
  editProduction(deps, p.id, { action: "regenerate_line", scene: 1 });
  startRender(deps, client, p.id, "preview");
  const retaken = await settle(deps, p.id);
  assert.equal(retaken.status, "PREVIEW_READY", retaken.error ?? "");
  assert.notEqual(retaken.state[0]!.audio!.file, oldTake);
  assert.ok(existsSync(oldTake), "the earlier take was kept");
  assert.equal(calls.length, 5, "only the re-recorded scene rendered again");
  // Edit one scene: only that scene renders again.
  editProduction(deps, p.id, { action: "edit_scene", scene: 2, shot: "duo_wide", claude: { expression: "Happy" } });
  assert.throws(() => editProduction(deps, p.id, { action: "edit_scene", scene: 2, claude: { animation: "Moonwalk" } }), /no animation called Moonwalk/);
  startRender(deps, client, p.id, "preview");
  assert.equal((await settle(deps, p.id)).status, "PREVIEW_READY");
  assert.equal(calls.length, 6, "only the edited scene was rendered again");
  // Final, then a person decides.
  startRender(deps, client, p.id, "final");
  const final = await settle(deps, p.id);
  assert.equal(final.status, "AWAITING_APPROVAL", final.error ?? "");
  assert.deepEqual([final.outputs.final!.width, final.outputs.final!.height], [1080, 1920]);
  assert.ok(final.history.some((h) => h.status === "FINAL_READY"));
  decideProduction(deps, client, p.id, { action: "approve" });
  assert.equal(getProduction(deps, p.id)!.status, "APPROVED");
  assert.throws(() => editProduction(deps, p.id, { action: "subtitles", on: false }), /approved/);
  assert.ok(client.auditLog().some((a: any) => a.event === "production.approved"));
  cleanup();
});

test("a Reel that fails a check is never marked ready, and shows why", { skip: noChrome, timeout: 300_000 }, async () => {
  const { client, deps, cleanup } = await setup();
  const black = { ...deps, runBlender: fakeBlender({ colour: "black" }) };
  const p = await createProduction(black, client, "item_reel");
  startRender(black, client, p.id, "preview");
  const done = await settle(black, p.id);
  assert.equal(done.status, "FAILED");
  assert.match(done.error!, /No black frames/);
  assert.throws(() => decideProduction(black, client, p.id, { action: "approve" }), /Only a final Reel/);
  cleanup();
});

test("cancel and restart recovery keep finished work, and rendering again resumes", { skip: noChrome, timeout: 300_000 }, async () => {
  const { client, deps, cleanup } = await setup();
  const hanging = { ...deps, runBlender: fakeBlender({ hang: true }) };
  const p = await createProduction(hanging, client, "item_reel");
  startRender(hanging, client, p.id, "preview");
  for (let i = 0; i < 100 && getProduction(hanging, p.id)!.status !== "RENDERING_PREVIEW"; i++) await new Promise((r) => setTimeout(r, 50));
  cancelRender(hanging, p.id);
  const cancelled = await settle(hanging, p.id);
  assert.equal(cancelled.status, "CANCELLED");
  assert.ok(cancelled.state.filter((s) => s.audio).length === 3, "the recorded lines are kept");
  // A job left mid-render by a crash is marked failed on restart.
  const stuck = getProduction(deps, p.id)!;
  stuck.status = "RENDERING_PREVIEW";
  (await import("node:fs")).writeFileSync(join(deps.root, "productions", p.id, "production.json"), JSON.stringify(stuck));
  recoverProductions(deps);
  assert.match(getProduction(deps, p.id)!.error!, /Render again to resume/);
  startRender(deps, client, p.id, "preview");
  assert.equal((await settle(deps, p.id)).status, "PREVIEW_READY");
  assert.equal(listProductions(deps, client.id).length, 1);
  cleanup();
});

test("the local cast defaults to two different voices when the computer has more than one", async () => {
  const { listVoices } = await import("../src/tts.ts");
  const dir = mkdtempSync(join(tmpdir(), "kishtara-cast-"));
  if ((await listVoices()).length > 1) {
    const cast = await currentCast({ castFile: join(dir, "none.json"), cacheDir: dir });
    assert.notEqual(cast.claude.id, cast.human.id);
    assert.equal(cast.claude.provider, "local");
  }
  rmSync(dir, { recursive: true, force: true });
});

test("licensed music ducks under the voices and the Reel still passes every check", { skip: noChrome, timeout: 300_000 }, async () => {
  const { client, deps, cleanup } = await setup();
  const musicDir = join(deps.root, "music");
  mkdirSync(musicDir);
  await runOk(ffmpeg(), ["-v", "error", "-y", "-f", "lavfi", "-i", "sine=f=220:d=4:r=48000", "-c:a", "libmp3lame", join(musicDir, "bed.mp3")]);
  (await import("node:fs")).writeFileSync(join(musicDir, "music.json"), JSON.stringify([{ file: "bed.mp3", title: "Bed", artist: "Test", license: "CC0 1.0", source: "made for the test" }]));
  const withMusic = { ...deps, musicDir };
  const p = await createProduction(withMusic, client, "item_reel");
  assert.throws(() => editProduction(withMusic, p.id, { action: "music", file: "other.mp3", volume: 0.5 }), /licence/);
  editProduction(withMusic, p.id, { action: "music", file: "bed.mp3", volume: 1 });
  startRender(withMusic, client, p.id, "preview");
  const done = await settle(withMusic, p.id);
  assert.equal(done.status, "PREVIEW_READY", done.error ?? "");
  const out = done.outputs.preview!;
  assert.deepEqual(out.checks.filter((c) => !c.ok), [], "no clipping, in sync, right length");
  assert.match(out.music!, /Bed by Test \(CC0 1.0\)/);
  // The bed stays well under the dialogue: the last second (music only, after the voices) is far quieter than the whole.
  const loud = async (args: string[]) => Number((await run(ffmpeg(), ["-hide_banner", ...args, "-i", out.file, "-af", "volumedetect", "-f", "null", "-"])).stderr.match(/mean_volume:\s*(-?[\d.]+)/)![1]);
  const whole = await loud([]);
  const tail = await loud(["-sseof", "-0.6"]);
  assert.ok(whole - tail > 6, `music under voices: whole ${whole} dB, music-only tail ${tail} dB`);
  cleanup();
});

test("the Reel Production routes: plan, render, stream with ranges, and refuse other files", { skip: noChrome, timeout: 300_000 }, async () => {
  const { store, client, deps, cleanup } = await setup();
  const app = createApp(store, (async () => { throw new Error("no model calls"); }) as any, undefined, { outputDir: deps.root, production: deps }).listen(0, "127.0.0.1");
  await new Promise((r) => app.once("listening", r));
  const base = `http://127.0.0.1:${(app.address() as AddressInfo).port}`;
  const post = (path: string, body: object) => fetch(`${base}/api/clients/${client.id}/${path}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
  try {
    const state = await (await fetch(`${base}/api/clients/${client.id}/productions`)).json() as any;
    assert.deepEqual(state.approved_reels.map((r: any) => r.id), ["item_reel"]);
    assert.equal(state.elevenlabs.configured, false);
    const { id } = await (await post("productions", { item_id: "item_reel" })).json() as any;
    assert.equal((await post(`productions/${id}`, { action: "render", quality: "final" })).status, 409, "final needs a preview first");
    assert.equal((await post(`productions/${id}`, { action: "render", quality: "preview" })).status, 200);
    assert.equal((await settle(deps, id)).status, "PREVIEW_READY");
    const part = await fetch(`${base}/production/${id}/reel-preview.mp4`, { headers: { range: "bytes=0-99" } });
    assert.equal(part.status, 206);
    assert.equal((await fetch(`${base}/production/${id}/line/1.wav`)).headers.get("content-type"), "audio/wav");
    const clip = await fetch(`${base}/production/${id}/scene/2-preview.mp4`);
    assert.equal(clip.status, 200, "one scene's clip for the Preview Studio");
    assert.equal(clip.headers.get("content-type"), "video/mp4");
    assert.equal((await fetch(`${base}/production/${id}/scene/2-final.mp4`)).status, 404, "no final render yet");
    assert.equal((await fetch(`${base}/production/${id}/scene/9-preview.mp4`)).status, 404);
    assert.equal(Object.keys(state.props).length, 10, "the Scene Studio lists the ten props");
    assert.ok(state.music.length >= 3 && state.music.every((m: any) => m.artist === "KISHTARA" && /Original/.test(m.license)), "KISHTARA's own tracks are offered");
    assert.equal((await post(`productions/${id}`, { action: "music", file: "song.mp3", volume: 0.5 })).status, 409, "unlisted music is refused");
    assert.equal((await fetch(`${base}/production/${id}/production.json`)).status, 404, "the job record is not served");
    assert.equal((await fetch(`${base}/production/${id}/..%2F..%2Fk.db`)).status, 404);
    assert.equal((await post(`productions/${id}`, { action: "approve" })).status, 409, "a preview cannot be approved");
  } finally {
    app.close();
    cleanup();
  }
});

test("a real Blender preview of the permanent characters", { skip: (process.env.KISHTARA_PRODUCTION_E2E !== "1" || !findBlender() || noChrome) && "Set KISHTARA_PRODUCTION_E2E=1 to render a real Reel with Blender (a few minutes)", timeout: 1_200_000 }, async () => {
  const { client, deps, cleanup } = await setup();
  const real = { ...deps, blender: undefined, runBlender: undefined };
  const p = await createProduction(real, client, "item_reel");
  startRender(real, client, p.id, "preview");
  for (let i = 0; i < 2400; i++) {
    const q = getProduction(real, p.id)!;
    if (["PREVIEW_READY", "FAILED"].includes(q.status)) { assert.equal(q.status, "PREVIEW_READY", q.error ?? ""); break; }
    await new Promise((r) => setTimeout(r, 500));
  }
  const samples = await readSamples(getProduction(real, p.id)!.outputs.preview!.file);
  assert.ok(Math.max(...frameLoudness(samples)) > 0.01, "the Reel has audible dialogue");
  cleanup();
});
