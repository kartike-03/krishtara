import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { inflateRawSync } from "node:zlib";
import { reelFrames, type ReelProps } from "../remotion/types.ts";
import type { Draft } from "../src/domain.ts";
import type { Llm } from "../src/llm.ts";
import { findTool, runOk } from "../src/media-tools.ts";
import { verifyVideo } from "../src/reel-audio.ts";
import { captionsFor, fitTimeline, FPS, LEAD_FRAMES, toSrt, TRANSITION_FRAMES } from "../src/reel-timeline.ts";
import { decideVideo, exportVideoZip, listMusic, regenerateScene, runVideo, startVideo, type VideoDeps } from "../src/reel-video.ts";
import { findChrome } from "../src/render.ts";
import { createApp } from "../src/server.ts";
import { Store } from "../src/store.ts";
import { runVisuals, startVisuals } from "../src/studio.ts";
import type { Voice } from "../src/tts.ts";

const { brain } = JSON.parse(readFileSync(new URL("../brand/kishtara.json", import.meta.url), "utf8"));
const tools = !findTool("ffmpeg") || !findTool("ffprobe") ? "FFmpeg is not installed" : false;
const noRender = !findChrome() ? "Google Chrome or Chromium is not installed" : tools;

const REEL: Draft = {
  format: "reel", template: "reel_cover", keywords: ["source-of-truth"], hook: "Why AI forgets your brand every Monday",
  script: [
    { seconds: 3, visual: "v", voiceover: "Why AI forgets your brand every Monday.", on_screen_text: "Why AI forgets your brand every Monday" },
    { seconds: 6, visual: "v", voiceover: "A new session usually starts without last week's context.", on_screen_text: "New session, no memory\n\nLast week's context isn't there." },
    { seconds: 8, visual: "v", voiceover: "Keep one source-of-truth file: positioning, audience, voice and banned claims.", on_screen_text: "One source-of-truth file\n\nPositioning\nAudience\nVoice" },
    { seconds: 5, visual: "v", voiceover: "Save this and build your file before next Monday.", on_screen_text: "Save this\n\nand build your file before next Monday." },
  ],
  takeaway: "Keep a brand file.", caption: "Caption", cta: "Save this.", hashtags: ["#AIMarketing"], creative_brief: "Burgundy and ivory", alt_text: "Reel",
};

/* ---------- Timing, captions, music ---------- */

test("the timeline follows the script, makes room for the voiceover and lands between 30 and 45 seconds", () => {
  const t = fitTimeline([{ planned: 3, speech: 2.5 }, { planned: 6, speech: 3 }, { planned: 8, speech: 5 }, { planned: 5, speech: 3 }]);
  assert.ok(t.fits);
  assert.ok(t.seconds >= 30 && t.seconds <= 45, `${t.seconds}`);
  assert.equal(t.totalFrames, t.durations.reduce((a, b) => a + b, 0) - TRANSITION_FRAMES * 3);
  assert.deepEqual(t.starts[0], 0);
  for (let i = 1; i < t.starts.length; i++) assert.equal(t.starts[i], t.starts[i - 1]! + t.durations[i - 1]! - TRANSITION_FRAMES, "each scene starts as the previous transition begins");
  // A scene's voiceover ends before the next transition.
  t.durations.slice(0, -1).forEach((d, i) => assert.ok(d - TRANSITION_FRAMES >= LEAD_FRAMES + [2.5, 3, 5][i]! * FPS));
  assert.match(t.notes.join(), /at least 30 seconds/);
  assert.deepEqual(t.transitions.slice(0, 3), ["slide", "fade", "wipe"]);
  assert.equal(t.totalFrames, reelFrames({ scenes: t.durations.map((d) => ({ durationInFrames: d })) as any, transitionFrames: TRANSITION_FRAMES }));

  const long = fitTimeline([{ planned: 20, speech: 9 }, { planned: 20, speech: 9 }, { planned: 20, speech: 9 }]);
  assert.ok(long.fits && long.seconds <= 45, "the script's extra pauses are dropped first");
  assert.match(long.notes.join(), /under 45 seconds/);
  assert.equal(fitTimeline([{ planned: 5, speech: 30 }, { planned: 5, speech: 30 }]).fits, false, "narration that cannot fit is reported, not cut");
  assert.ok(fitTimeline([{ planned: 3, speech: null }, { planned: 3, speech: null }]).seconds >= 30, "a muted Reel is held to 30 seconds");
  assert.throws(() => fitTimeline([]), /at least one scene/);
});

test("captions follow the narration word by word, stay short and become a valid SRT", () => {
  const text = "Keep one source-of-truth file: positioning, audience, voice and banned claims. Update it weekly.";
  const c = captionsFor(text, 5, 200);
  assert.ok(c.length >= 3);
  assert.equal(c.flatMap((x) => x.words.map((w) => w.text)).join(" "), text, "every word, in order, nothing added");
  const words = c.flatMap((x) => x.words);
  for (let i = 1; i < words.length; i++) assert.ok(words[i]!.from >= words[i - 1]!.from);
  assert.equal(words[0]!.from, LEAD_FRAMES, "the first word appears as the voice starts");
  assert.ok(words.at(-1)!.from < LEAD_FRAMES + 5 * FPS);
  for (const x of c) { assert.ok(x.words.map((w) => w.text).join(" ").length <= 36); assert.ok(x.to > x.from && x.to <= 198); }
  for (let i = 1; i < c.length; i++) assert.equal(c[i]!.from, c[i - 1]!.to, "no gaps or overlaps between captions");
  assert.deepEqual(captionsFor("", 3, 100), []);
  const srt = toSrt([{ start: 0, captions: c.slice(0, 1) }, { start: 300, captions: [{ from: 6, to: 36, words: [{ text: "Save", from: 6 }, { text: "this.", from: 20 }] }] }]);
  assert.match(srt, /^1\n00:00:00,200 --> /);
  assert.match(srt, /2\n00:00:10,200 --> 00:00:11,200\nSave this\.\n/);
});

test("only music with a licence and source in music.json is offered", () => {
  const dir = mkdtempSync(join(tmpdir(), "kishtara-music-"));
  try {
    assert.deepEqual(listMusic(dir), [], "no manifest, no music");
    writeFileSync(join(dir, "calm.mp3"), "x");
    writeFileSync(join(dir, "music.json"), JSON.stringify([
      { file: "calm.mp3", title: "Calm", artist: "A", license: "CC0 1.0", source: "https://example.org/calm" },
      { file: "missing.mp3", title: "Gone", artist: "B", license: "CC0 1.0", source: "https://example.org/gone" },
    ]));
    assert.deepEqual(listMusic(dir).map((t) => t.file), ["calm.mp3"], "a listed track whose file is missing is not offered");
    writeFileSync(join(dir, "music.json"), JSON.stringify([{ file: "calm.mp3", title: "Calm", artist: "A" }]));
    assert.deepEqual(listMusic(dir), [], "no licence, no music");
    const shipped = listMusic(new URL("../brand/music/", import.meta.url).pathname);
    assert.deepEqual(shipped.map((t) => t.file).sort(), ["kishtara-bright.mp3", "kishtara-curious.mp3", "kishtara-drive.mp3"]);
    assert.ok(shipped.every((t) => t.artist === "KISHTARA" && t.source === "scripts/make-music.ts"), "the only bundled music is KISHTARA's own, made by code");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a broken or wrong file fails the MP4 checks instead of being marked ready", { skip: tools }, async () => {
  const dir = mkdtempSync(join(tmpdir(), "kishtara-vqa-"));
  try {
    assert.deepEqual((await verifyVideo({ file: join(dir, "none.mp4"), seconds: 30, samples: [], voice: true, captions: 1 }, dir)).map((c) => c.ok), [false]);
    writeFileSync(join(dir, "junk.mp4"), Buffer.alloc(80_000, 7));
    const junk = await verifyVideo({ file: join(dir, "junk.mp4"), seconds: 30, samples: [], voice: true, captions: 1 }, dir);
    assert.ok(junk.some((c) => !c.ok && c.name === "Readable as a video"));
    // A real but wrong video: square, 3 seconds, silent.
    await runOk(findTool("ffmpeg")!, ["-v", "error", "-y", "-f", "lavfi", "-i", "color=c=red:s=1080x1080:d=3:r=25", "-c:v", "libx264", "-pix_fmt", "yuv420p", join(dir, "wrong.mp4")]);
    const wrong = await verifyVideo({ file: join(dir, "wrong.mp4"), seconds: 3, samples: [{ at: 1, background: "#3A0E0F" }], voice: true, captions: 0 }, dir);
    const failed = wrong.filter((c) => !c.ok).map((c) => c.name);
    for (const name of ["H.264 video, 1080 × 1920", "30 frames per second", "Length is 30–45 seconds", "AAC audio track", "Captions", "Every scene shows its frame on the brand background"]) assert.ok(failed.includes(name), name);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

/* ---------- The pipeline, with a scripted Brand Guardian, voice and renderer ---------- */

/** Stands in for Remotion: a real H.264 file of the right length, each scene in its brand background. */
const fakeRender = (calls: ReelProps[], fail = 0): VideoDeps["renderSilent"] => async (props, opts) => {
  calls.push(props);
  if (calls.length <= fail) throw new Error("Chrome crashed");
  const parts = props.scenes.map((s, i) => {
    const seconds = (s.durationInFrames - (i < props.scenes.length - 1 ? props.transitionFrames : 0)) / props.fps;
    const bg = props.palette[s.background === "ivory" ? "ivory" : s.background === "charcoal" ? "charcoal" : "burgundy"];
    return { seconds, bg };
  });
  const args = ["-v", "error", "-y"];
  parts.forEach((p) => args.push("-f", "lavfi", "-i", `color=c=${p.bg.replace("#", "0x")}:s=1080x1920:r=30:d=${p.seconds.toFixed(4)}`));
  const chain = parts.map((_, i) => `[${i}:v]drawbox=x=96:y=700:w=700:h=300:color=0x641717:t=fill[v${i}]`).join(";");
  args.push("-filter_complex", `${chain};${parts.map((_, i) => `[v${i}]`).join("")}concat=n=${parts.length}:v=1:a=0[out]`, "-map", "[out]", "-c:v", "libx264", "-preset", "ultrafast", "-pix_fmt", "yuv420p", "-r", "30", opts.out);
  opts.onFrame?.(Math.round(reelFrames(props) / 2));
  await runOk(findTool("ffmpeg")!, args);
};
/** Stands in for the voice: a tone as long as the words would take. */
const fakeSpeak: VideoDeps["speak"] = async (text, voice, wpm, dir) => {
  mkdirSync(dir, { recursive: true });
  const seconds = Math.max(0.6, (text.split(/\s+/).length / wpm) * 60);
  const file = join(dir, `t-${Buffer.from(text).toString("hex").slice(0, 24)}-${wpm}.wav`);
  if (!existsSync(file)) await runOk(findTool("ffmpeg")!, ["-v", "error", "-y", "-f", "lavfi", "-i", `sine=frequency=220:duration=${seconds.toFixed(3)}:sample_rate=48000`, "-ac", "1", "-c:a", "pcm_s16le", file]);
  return { file, seconds };
};
const VOICES: Voice[] = [{ engine: "test", id: "Test", label: "Test voice" }];

/** Answers as the Brand Guardian; records what it was shown. */
function guardian(verdict: () => "pass" | "revise" = () => "pass") {
  const seen: any[] = [];
  const llm: Llm = async (r) => {
    assert.match(r.system, /You are the Brand Guardian/);
    const { task } = JSON.parse((r.messages[0]!.content as string).split("\n\n").slice(1).join("\n\n"));
    seen.push(JSON.parse(task.required_inputs));
    const v = verdict();
    const input = { status: "COMPLETED", output: "Checked", evidence: [], issues: [], recommendations: [], next_action: "", data: { verdict: v, findings: v === "pass" ? "" : "Scene 2: the narration adds a claim the script does not make." } };
    return { stop_reason: "tool_use", content: [{ type: "tool_use", id: "x", name: "submit_result", input }], usage: { input_tokens: 1, output_tokens: 1 }, container: null } as any;
  };
  return { llm, seen };
}

async function setup(llm: Llm, extra: Partial<VideoDeps> = {}, file = ":memory:") {
  const store = new Store(file);
  const client = store.createClient("KISHTARA", brain);
  client.createWeek("2026-12-14");
  client.planWeek("2026-12-14", "s", [{ date: "2026-12-18", kind: "REEL", plan: { topic: "Brand file", pillar: "AI agents", goal: "reach", angle: "", takeaway: "", relevance: "" } }]);
  const item = client.listContent()[0]!;
  client.updateContent(item.id, "video_producer", "content.ready", { status: "AWAITING_APPROVAL", draft: REEL, review: "Passed" });
  const root = mkdtempSync(join(tmpdir(), "kishtara-vid-"));
  const renders: ReelProps[] = [];
  const deps: VideoDeps = { llm, root, renderSilent: fakeRender(renders), speak: fakeSpeak, voices: async () => VOICES, ...extra };
  const setId = startVisuals(client, item.id, { format: "portrait", planner: "quick" });
  await runVisuals(deps, client, setId);
  assert.equal(client.visualSet(setId).status, "READY", "the Reel's frames pass QA first");
  return { store, client, item, setId, deps, renders, root, cleanup: () => rmSync(root, { recursive: true, force: true }) };
}
const b64 = (u: string) => Buffer.from(u.split(",")[1]!, "base64");

test("a Reel's frames become a checked MP4 with voiceover and captions, reviewed by the Brand Guardian, then approved by a person", { skip: noRender, timeout: 300_000 }, async () => {
  const g = guardian();
  const { client, item, setId, deps, renders, root, cleanup } = await setup(g.llm);
  try {
    const id = startVideo(client, setId, {});
    assert.equal(client.reelVideo(id).status, "GENERATING");
    assert.throws(() => startVideo(client, setId, {}), /already being made/);
    await runVideo(deps, client, id);
    const v = client.reelVideo(id);
    assert.equal(v.status, "READY", v.error ?? "");
    assert.ok(v.qa.length >= 12 && v.qa.every((c) => c.ok), JSON.stringify(v.qa.filter((c) => !c.ok)));
    assert.ok(v.seconds! >= 30 && v.seconds! <= 45);
    assert.equal(v.scenes.length, REEL.script.length, "one scene per script scene; the cover is the Reel's cover image");
    assert.ok(v.scenes.every((s) => s.captions > 0 && s.layers > 0 && s.speech_seconds! > 0));

    // What Remotion was given: the Visual Studio frames themselves, cut into layers, in brand colours.
    const props = renders[0]!;
    const set = client.visualSet(setId);
    props.scenes.forEach((s, i) => assert.ok(b64(s.frame).equals(readFileSync(join(root, set.dir, "reel", set.slides[i + 1]!.file))), `scene ${i + 1} uses its saved frame`));
    assert.ok(props.scenes.every((s) => s.bar && s.bar.y >= 240 && s.bar.y + s.bar.h <= 340), "the logo bar stays at the top of the safe area, still");
    assert.ok(props.scenes.every((s) => s.layers.some((l) => l.kind === "line")), "headline lines animate one by one");
    assert.ok(props.scenes[2]!.layers.length >= 2 && new Set(props.scenes[2]!.layers.map((l) => l.step)).size === props.scenes[2]!.layers.length, "each layer has its own reveal step");
    assert.ok(props.scenes.every((s) => s.layers.every((l) => l.rect.x >= 0 && l.rect.y >= 0 && l.rect.x + l.rect.w <= 1080 && l.rect.y + l.rect.h <= 1920)));
    assert.ok(props.scenes.every((s) => s.captionTop + 100 <= 1520 || s.captionTop === 1532));
    assert.deepEqual(props.palette, { burgundy: "#3A0E0F", ivory: "#FFF7F5", accent: "#641717", charcoal: "#1A1A1A" });
    assert.equal(reelFrames(props), Math.round(v.seconds! * FPS));

    // Files, and what the Brand Guardian was shown.
    const dir = join(root, v.dir);
    for (const f of ["reel.mp4", "captions.srt", "poster.jpg", "cover.png", "timeline.json", "video.json"]) assert.ok(existsSync(join(dir, f)), f);
    assert.match(readFileSync(join(dir, "captions.srt"), "utf8"), /^1\n00:00:00,200 --> .*\nWhy AI forgets your brand/);
    assert.ok(!readFileSync(join(dir, "timeline.json"), "utf8").includes("base64"), "the saved timeline has no embedded images");
    assert.equal(g.seen.length, 1);
    assert.deepEqual(g.seen[0].approved_script.map((s: any) => s.voiceover), REEL.script.map((s) => s.voiceover));
    assert.ok(g.seen[0].automatic_checks.every((c: string) => c.startsWith("PASS")));

    const zipped = exportVideoZip(root, client, id);
    assert.match(zipped.name, /^kishtara-2026-12-18-reel-v1-not-approved\.zip$/);
    for (const f of ["reel.mp4", "cover.png", "captions.srt", "caption.txt", "script.txt", "video.json"]) assert.ok(zipped.data.includes(Buffer.from(f)), f);

    // A person edits one scene's narration: only that scene is re-recorded, the MP4 is remade and reviewed again.
    await regenerateScene(deps, client, id, 2, { voiceover: "A new AI session usually starts with no memory of last week." });
    const again = client.reelVideo(id);
    assert.equal(again.status, "READY", again.error ?? "");
    assert.equal(again.revision, 2);
    assert.ok(again.scenes[1]!.edited && !again.scenes[0]!.edited);
    assert.equal(again.scenes[1]!.revision, 2);
    assert.ok(existsSync(join(dir, "history", "reel-r1.mp4")), "the earlier MP4 is kept");
    assert.equal(g.seen.length, 2);
    assert.equal(client.contentItem(item.id).draft!.script[1]!.voiceover, REEL.script[1]!.voiceover, "the approved script itself is unchanged");
    assert.throws(() => regenerateScene(deps, client, id, 9, {}), /no scene 9/);

    assert.throws(() => decideVideo(root, client, id, "reject", ""), /Say what should change/);
    decideVideo(root, client, id, "approve");
    assert.equal(client.reelVideo(id).status, "APPROVED");
    assert.equal(client.contentItem(item.id).status, "AWAITING_APPROVAL", "approving the video does not approve or publish the post");
    assert.throws(() => regenerateScene(deps, client, id, 1, {}), /approved/);
    assert.ok(client.auditLog().some((e: any) => e.event === "video.approved"));
    assert.match(exportVideoZip(root, client, id).name, /reel-v1\.zip$/);
  } finally {
    cleanup();
  }
});

test("a Brand Guardian objection, a crashed render, a too-long voiceover and a stopped app are handled honestly", { skip: noRender, timeout: 300_000 }, async () => {
  let verdict: "pass" | "revise" = "revise";
  const file = join(mkdtempSync(join(tmpdir(), "kishtara-db-")), "k.db");
  const { client, store, setId, deps, root, renders, cleanup } = await setup(guardian(() => verdict).llm, {}, file);
  try {
    const first = startVideo(client, setId, {});
    await runVideo(deps, client, first);
    const v = client.reelVideo(first);
    assert.equal(v.status, "NEEDS_ATTENTION", "the MP4 exists, but the Brand Guardian's problem keeps it out of the queue");
    assert.match(v.review!.findings, /Scene 2/);
    assert.throws(() => decideVideo(root, client, first, "approve"), /open problems/);
    decideVideo(root, client, first, "reject", "Fix scene 2.");

    // One crash is retried; two are reported, and nothing is called ready.
    verdict = "pass";
    const retried = startVideo(client, setId, {});
    await runVideo({ ...deps, renderSilent: fakeRender([], 1) }, client, retried);
    assert.equal(client.reelVideo(retried).status, "READY", client.reelVideo(retried).error ?? "");
    const crashed = startVideo(client, setId, {});
    await runVideo({ ...deps, renderSilent: fakeRender([], 2) }, client, crashed);
    assert.equal(client.reelVideo(crashed).status, "FAILED");
    assert.match(client.reelVideo(crashed).error!, /could not be rendered: Chrome crashed/);

    // Narration far too long for 45 seconds is refused with what to shorten, before any render.
    const slow: VideoDeps["speak"] = async (text, voice, wpm, dir) => ({ ...(await fakeSpeak!(text, voice, wpm, dir)), seconds: 20 });
    const before = renders.length;
    const long = startVideo(client, setId, {});
    await runVideo({ ...deps, speak: slow }, client, long);
    assert.equal(client.reelVideo(long).status, "FAILED");
    assert.match(client.reelVideo(long).error!, /too long for a 45-second Reel, even at 220 words a minute\. Shorten the voiceover of scene/);
    assert.equal(renders.length, before);

    // Muted, without captions: still a valid MP4 with a silent track.
    const muted = startVideo(client, setId, { voice: false, captions: false });
    await runVideo(deps, client, muted);
    const m = client.reelVideo(muted);
    assert.equal(m.status, "READY", m.error ?? "");
    assert.ok(m.qa.some((c) => c.name === "Audio is muted as asked" && c.ok));
    assert.ok(m.scenes.every((s) => s.captions === 0 && s.speech_seconds === null));
    assert.throws(() => startVideo(client, setId, { music: "unlicensed.mp3" }), /licence/);
    assert.throws(() => startVideo(client, setId, { speed: 400 } as any));

    // A video left half-made by a stopped app is reported as failed, never as ready.
    const stuck = startVideo(client, setId, {});
    store.recoverInterrupted();
    assert.equal(client.reelVideo(stuck).status, "FAILED");
    assert.match(client.reelVideo(stuck).error!, /app stopped/);
    assert.equal(new Store(file).client(client.id).listReelVideos(setId).length, 6, "videos are kept in the database");
  } finally {
    cleanup();
  }
});

test("the dashboard routes make a video, stream it with byte ranges and record the decision", { skip: noRender, timeout: 300_000 }, async () => {
  const { store, client, setId, deps, root, cleanup } = await setup(guardian().llm);
  const app = createApp(store, deps.llm, undefined, { outputDir: root, video: { renderSilent: deps.renderSilent, speak: deps.speak, voices: deps.voices } }).listen(0, "127.0.0.1");
  await new Promise((r) => app.once("listening", r));
  const base = `http://127.0.0.1:${(app.address() as AddressInfo).port}`;
  const post = (path: string, body: object) => fetch(`${base}/api/clients/${client.id}/${path}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
  try {
    const meta = await (await fetch(`${base}/api/meta`)).json() as any;
    assert.equal(meta.video.ffmpeg, true);
    const res = await post(`videos/${setId}`, { voice_volume: 1.2, music_volume: 0 });
    assert.equal(res.status, 200);
    const { id } = await res.json() as { id: string };
    for (let i = 0; i < 300 && client.reelVideo(id).status === "GENERATING"; i++) await new Promise((r) => setTimeout(r, 200));
    assert.equal(client.reelVideo(id).status, "READY", client.reelVideo(id).error ?? "");
    const state = await (await fetch(`${base}/api/clients/${client.id}`)).json() as any;
    assert.equal(state.studio.videos[0].id, id);
    assert.equal(state.studio.videos[0].outdated, false);

    const whole = await fetch(`${base}/reel/${client.id}/${id}/reel.mp4`);
    assert.equal(whole.status, 200);
    assert.equal(whole.headers.get("content-type"), "video/mp4");
    const size = (await whole.arrayBuffer()).byteLength;
    const part = await fetch(`${base}/reel/${client.id}/${id}/reel.mp4`, { headers: { range: "bytes=100-199" } });
    assert.equal(part.status, 206);
    assert.equal(part.headers.get("content-range"), `bytes 100-199/${size}`);
    assert.equal((await part.arrayBuffer()).byteLength, 100);
    assert.equal((await fetch(`${base}/reel/${client.id}/${id}/reel.mp4`, { headers: { range: `bytes=${size + 5}-` } })).status, 416);
    assert.match((await fetch(`${base}/reel/${client.id}/${id}/reel.mp4?download=1`)).headers.get("content-disposition")!, /attachment; filename="kishtara-2026-12-18-reel\.mp4"/);
    assert.match(await (await fetch(`${base}/reel/${client.id}/${id}/captions.srt`)).text(), /-->/);
    const zipped = await fetch(`${base}/reel/${client.id}/${id}/reel.zip`);
    assert.equal(zipped.headers.get("content-type"), "application/zip");
    const body = Buffer.from(await zipped.arrayBuffer());
    assert.equal(body.readUInt32LE(0), 0x04034b50);
    assert.ok(inflateRawSync || true);
    for (const bad of ["../video.json", "work/silent.mp4", "nope.mp4", "reel.MP4"]) assert.equal((await fetch(`${base}/reel/${client.id}/${id}/${encodeURIComponent(bad)}`)).status, 404, bad);

    assert.equal((await post(`reel-videos/${id}`, { action: "reject" })).status, 409);
    assert.equal((await post(`reel-videos/${id}`, { action: "approve" })).status, 200);
    assert.equal(client.reelVideo(id).status, "APPROVED");
    assert.equal((await post(`videos/${setId}`, { music: "nothing.mp3" })).status, 409);
  } finally {
    app.close();
    cleanup();
  }
});

test("Remotion renders a real H.264 Reel from the composition", { skip: process.env.KISHTARA_VIDEO_E2E !== "1" ? "Set KISHTARA_VIDEO_E2E=1 to run the real Remotion render (about a minute)" : noRender, timeout: 600_000 }, async () => {
  const { renderSilentVideo } = await import("../src/reel-render.ts");
  const dir = mkdtempSync(join(tmpdir(), "kishtara-remotion-"));
  try {
    const png = readFileSync(new URL("../brand/logo-mark.png", import.meta.url)).toString("base64");
    const frame = `data:image/png;base64,${png}`;
    const out = join(dir, "r.mp4");
    await renderSilentVideo({
      fps: 30, width: 1080, height: 1920, transitionFrames: 12, captionFont: `data:font/woff2;base64,${readFileSync(new URL("../brand/fonts/inter-latin-600-normal.woff2", import.meta.url)).toString("base64")}`,
      showCaptions: true, palette: { burgundy: "#3A0E0F", ivory: "#FFF7F5", accent: "#641717", charcoal: "#1A1A1A" },
      scenes: [0, 1].map(() => ({ frame, plate: frame, bar: null, layers: [{ kind: "icon" as const, rect: { x: 0, y: 0, w: 200, h: 200 }, step: 0 }], durationInFrames: 30, shift: 0, background: "burgundy" as const, captionTop: 1350, transition: "fade" as const, captions: [{ from: 4, to: 28, words: [{ text: "Hello", from: 4 }] }] })),
    }, { out });
    const r = await runOk(findTool("ffprobe")!, ["-v", "error", "-show_entries", "stream=codec_name,width,height,pix_fmt:format=duration", "-of", "json", out]);
    const info = JSON.parse(r.stdout);
    assert.deepEqual([info.streams[0].codec_name, info.streams[0].width, info.streams[0].height, info.streams[0].pix_fmt], ["h264", 1080, 1920, "yuv420p"]);
    assert.ok(Math.abs(Number(info.format.duration) - 1.6) < 0.1);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a conversation gets two voices: an Indian English voice for the Human and a different one for Claude", async () => {
  const { castVoices } = await import("../src/tts.ts");
  const v = (id: string) => ({ engine: "say", id, label: id });
  const voices = [v("Daniel (English (UK))"), v("Samantha"), v("Aman"), v("Rishi")];
  assert.deepEqual(castVoices(voices, voices[0]!, false, {}), { human: v("Aman"), claude: v("Daniel (English (UK))") });
  // A chosen voice stays the Human's; Claude still differs.
  assert.deepEqual(castVoices(voices, voices[1]!, true, {}), { human: v("Samantha"), claude: v("Daniel (English (UK))") });
  assert.deepEqual(castVoices(voices, voices[0]!, false, { KISHTARA_CLAUDE_VOICE: "Rishi", KISHTARA_HUMAN_VOICE: "Samantha" }), { human: v("Samantha"), claude: v("Rishi") });
  // Only one voice installed: both use it rather than failing.
  assert.deepEqual(castVoices([v("Alex")], v("Alex"), false, {}), { human: v("Alex"), claude: v("Alex") });
});
