import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import {
  CHARACTER_IDS, CHARACTER_ROOT, characterBrief, characterFile, characterLibrary, ClipRequest, findBlender, getClip, listClips,
  readConfig, recoverClips, startClip, validateClip, type Clip, type ClipDeps,
} from "../src/characters.ts";
import { ffmpeg, run, runOk } from "../src/media-tools.ts";
import { createApp } from "../src/server.ts";
import { Store } from "../src/store.ts";

const cfg = readConfig();

/** The JSON chunk of a GLB file, after checking its header. */
function glb(rel: string) {
  const b = readFileSync(join(CHARACTER_ROOT, rel));
  assert.equal(b.toString("ascii", 0, 4), "glTF", `${rel} is a binary glTF file`);
  assert.equal(b.readUInt32LE(4), 2, "glTF version 2");
  assert.equal(b.readUInt32LE(8), b.length, "the header length matches the file");
  const len = b.readUInt32LE(12);
  assert.equal(b.toString("ascii", 16, 20), "JSON");
  return JSON.parse(b.subarray(20, 20 + len).toString()) as any;
}

function pngSize(rel: string): [number, number] {
  const b = readFileSync(join(CHARACTER_ROOT, rel));
  assert.equal(b.toString("ascii", 1, 4), "PNG", `${rel} is a PNG`);
  return [b.readUInt32BE(16), b.readUInt32BE(20)];
}

const linear = (hex: string) => [1, 3, 5].map((i) => { const c = parseInt(hex.slice(i, i + 2), 16) / 255; return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4; });

test("the character definitions are complete and every expression and animation points at something real", () => {
  for (const id of CHARACTER_IDS) {
    const c = cfg.characters[id];
    assert.equal(Object.keys(c.expressions).length, 9, `${c.name} has nine expressions`);
    assert.ok(Object.keys(c.animations).length >= 7, `${c.name} has its animations`);
    for (const a of Object.values(c.animations)) assert.ok(c.expressions[a.expression], `${a.expression} exists for ${c.name}`);
  }
  assert.deepEqual(Object.keys(cfg.characters.claude.expressions), ["Neutral", "Happy", "Curious", "Confused", "Surprised", "Thinking", "Serious", "Excited", "Talking"]);
  assert.deepEqual(Object.keys(cfg.characters.human.expressions), ["Neutral", "Happy", "Confused", "Frustrated", "Curious", "Surprised", "Thinking", "Laughing", "Talking"]);
  for (const rel of Object.values(cfg.references)) assert.ok(existsSync(join(CHARACTER_ROOT, rel)), `reference ${rel} is stored`);
  const brief = characterBrief();
  assert.match(brief, /Claude AI \(claude\)/);
  assert.match(brief, /Pointing/);
});

test("both characters and the duo scene are built, match the manifest and report READY", () => {
  const lib = characterLibrary();
  for (const c of lib.characters) {
    assert.deepEqual(c.problems, [], `${c.name} has no asset problems`);
    assert.equal(c.status, "READY");
    for (const f of c.files) assert.ok(f.ok && (f.bytes ?? 0) > 0, `${f.file} exists`);
  }
  assert.equal(lib.duo.status, "READY");
  assert.ok(existsSync(join(CHARACTER_ROOT, "models/kishtara_duo.blend")));
});

test("the GLB exports are real rigged 3D models with every expression control and animation", () => {
  for (const id of CHARACTER_IDS) {
    const c = cfg.characters[id];
    const j = glb(c.files.glb);
    assert.ok(j.skins?.length === 1 && j.skins[0].joints.length >= 4, `${c.name} has a skeleton`);
    const morphs = new Set(j.meshes.flatMap((m: any) => m.extras?.targetNames ?? []));
    for (const [name, weights] of Object.entries(c.expressions)) for (const k of Object.keys(weights)) assert.ok(morphs.has(k), `${c.name} ${name} needs ${k}`);
    const anims = new Set(j.animations.map((a: any) => a.name));
    for (const a of Object.keys(c.animations)) assert.ok(anims.has(a), `${c.name} exports ${a}`);
    // Real geometry, at the defined size.
    const tris = j.meshes.reduce((n: number, m: any) => n + m.primitives.reduce((k: number, p: any) => k + j.accessors[p.indices].count / 3, 0), 0);
    assert.ok(tris > 5000, `${c.name} has ${tris} triangles`);
    let lo = Infinity, hi = -Infinity;
    for (const m of j.meshes) for (const p of m.primitives) { const a = j.accessors[p.attributes.POSITION]; lo = Math.min(lo, a.min[1]); hi = Math.max(hi, a.max[1]); }
    assert.ok(Math.abs(hi - lo - c.height_m) / c.height_m < 0.05, `${c.name} is ${(hi - lo).toFixed(3)} m tall (defined ${c.height_m} m)`);
  }
});

test("brand colours and the K emblems are applied as defined", () => {
  const claude = glb("models/claude.glb"), human = glb("models/human.glb");
  const colour = (j: any, name: string) => j.materials.find((m: any) => m.name === name)?.pbrMetallicRoughness?.baseColorFactor?.slice(0, 3);
  const near = (got: number[] | undefined, hex: string, what: string) => {
    assert.ok(got, `${what} exists`);
    linear(hex).forEach((v, i) => assert.ok(Math.abs(got![i]! - v) < 0.01, `${what} channel ${i}: ${got![i]} vs ${v}`));
  };
  near(colour(claude, "Claude_Orange"), cfg.characters.claude.colours.body!, "Claude's orange");
  near(colour(claude, "Claude_Eyes"), cfg.characters.claude.colours.eyes!, "Claude's eyes");
  near(colour(human, "Human_Blazer"), cfg.characters.human.colours.blazer!, "the burgundy blazer");
  near(colour(human, "Human_Skin"), cfg.characters.human.colours.skin!, "the skin tone");
  near(colour(human, "Human_Tshirt"), cfg.characters.human.colours.tshirt!, "the white T-shirt");
  near(colour(human, "Human_Watch"), cfg.characters.human.colours.watch!, "the black smartwatch");
  // The logo assets: textured emblem on Claude's headphones, the silver K pin on the blazer.
  const textured = (j: any, name: string) => j.materials.find((m: any) => m.name === name)?.pbrMetallicRoughness?.baseColorTexture !== undefined;
  assert.ok(textured(claude, "Claude_Emblem"), "Claude's headphones carry the K emblem texture");
  assert.ok(textured(human, "Human_Pin"), "the blazer carries the K pin texture");
  for (const j of [claude, human]) assert.ok(j.images.every((i: any) => i.mimeType === "image/png"));
  assert.equal(cfg.environment.colours.wall, "#3A0E0F", "the studio wall is the brand burgundy");
});

test("previews are rendered at the right sizes", () => {
  for (const id of CHARACTER_IDS) {
    assert.deepEqual(pngSize(cfg.characters[id].files.preview), [1080, 1350]);
    assert.deepEqual(pngSize(`previews/${id}-expressions.png`), [1620, 2025]);
    for (const e of Object.keys(cfg.characters[id].expressions)) assert.deepEqual(pngSize(`previews/expressions/${id}-${e.toLowerCase()}.png`), [540, 675]);
  }
  assert.deepEqual(pngSize("previews/duo-hero.png"), [1080, 1350]);
});

test("only character assets are served, never other files", () => {
  assert.ok(characterFile(CHARACTER_ROOT, "models/claude.glb")?.type === "model/gltf-binary");
  assert.equal(characterFile(CHARACTER_ROOT, "models/human.blend")?.download, true);
  for (const bad of ["../.env", "models/../../package.json", "characters.json", "scripts/kgeo.py", "models/claude.txt", "previews/../manifest.json", "/etc/passwd"]) {
    assert.equal(characterFile(CHARACTER_ROOT, bad), null, bad);
  }
});

test("clip requests are validated against the permanent definitions", () => {
  const ok = { shot: "duo", seconds: 2, quality: "preview", claude: { animation: "Talking", expression: "Happy" }, human: { animation: "Pointing", expression: "Happy" } } as const;
  assert.doesNotThrow(() => validateClip(ClipRequest.parse(ok)));
  assert.throws(() => validateClip({ ...ok, human: { animation: "Dancing", expression: "Happy" } }), /no animation called Dancing/);
  assert.throws(() => validateClip({ ...ok, claude: { animation: "Idle", expression: "Angry" } }), /no expression called Angry/);
  assert.doesNotThrow(() => validateClip({ ...ok, shot: "human", claude: { animation: "anything", expression: "x" } }), "the hidden character is not checked");
  assert.throws(() => ClipRequest.parse({ ...ok, seconds: 60 }));
  assert.throws(() => ClipRequest.parse({ ...ok, quality: "4k" }));
});

/** A stand-in for Blender that writes real frames with FFmpeg, so the encode and checks run for real. */
function fakeBlender(opts: { frames?: number; fail?: string } = {}): ClipDeps["runBlender"] {
  return async (_bin, args, onLine) => {
    if (opts.fail) throw new Error(opts.fail);
    const job = JSON.parse(readFileSync(args.at(-1)!, "utf8"));
    const total = opts.frames ?? Math.round(job.seconds * 30);
    mkdirSync(job.frames_dir, { recursive: true });
    await runOk(ffmpeg(), ["-v", "error", "-y", "-f", "lavfi", "-i", `color=c=0x3A0E0F:s=${job.width}x${job.height}:r=30`, "-frames:v", String(total), join(job.frames_dir, "frame-%05d.png")]);
    for (let f = 1; f <= total; f++) onLine(`PROGRESS ${f}/${total}`);
  };
}

async function settle(deps: ClipDeps, id: string): Promise<Clip> {
  for (let i = 0; i < 300; i++) {
    const c = getClip(deps, id)!;
    if (c.status === "READY" || c.status === "FAILED") return c;
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error("clip did not finish");
}

const request = { shot: "duo", seconds: 1, quality: "preview", claude: { animation: "Talking", expression: "Happy", talk: true }, human: { animation: "Listening", expression: "Curious" } } as const;

test("a clip is rendered, encoded to a playable MP4 at Reel size and saved with its request", { timeout: 120_000 }, async () => {
  const dir = mkdtempSync(join(tmpdir(), "kishtara-clips-"));
  const deps: ClipDeps = { dir, blender: () => "/fake/blender", runBlender: fakeBlender() };
  const clip = await settle(deps, startClip(deps, request).id);
  assert.equal(clip.status, "READY", clip.error);
  assert.equal(clip.width, 540);
  assert.equal(clip.height, 960);
  assert.ok(Math.abs(clip.seconds! - 1) < 0.1);
  const mp4 = join(dir, clip.id, "clip.mp4");
  const probe = JSON.parse((await run("ffprobe", ["-v", "error", "-show_entries", "stream=codec_name,pix_fmt,width,height", "-of", "json", mp4])).stdout);
  assert.deepEqual(probe.streams[0], { codec_name: "h264", width: 540, height: 960, pix_fmt: "yuv420p" });
  assert.ok(!existsSync(join(dir, clip.id, "frames")), "frames are cleaned up");
  assert.deepEqual(listClips(deps)[0]!.request, request, "the request is stored with the clip");
  rmSync(dir, { recursive: true, force: true });
});

test("clip failures are recorded, never shown as ready", { timeout: 120_000 }, async () => {
  const dir = mkdtempSync(join(tmpdir(), "kishtara-clips-"));
  const none = await settle({ dir, blender: () => null }, startClip({ dir, blender: () => null }, request).id);
  assert.equal(none.status, "FAILED");
  assert.match(none.error!, /Blender was not found/);
  const crash: ClipDeps = { dir, blender: () => "/fake", runBlender: fakeBlender({ fail: "Blender exited with code 1" }) };
  assert.match((await settle(crash, startClip(crash, request).id)).error!, /exited with code 1/);
  const short: ClipDeps = { dir, blender: () => "/fake", runBlender: fakeBlender({ frames: 10 }) };
  const partial = await settle(short, startClip(short, request).id);
  assert.equal(partial.status, "FAILED");
  assert.match(partial.error!, /rendered 10 of 30 frames/);
  assert.ok(!existsSync(join(dir, partial.id, "clip.mp4")));
  rmSync(dir, { recursive: true, force: true });
});

test("a clip interrupted by a restart is marked failed", () => {
  const dir = mkdtempSync(join(tmpdir(), "kishtara-clips-"));
  const deps: ClipDeps = { dir, blender: () => "/fake", runBlender: () => new Promise(() => {}) };
  const clip = startClip(deps, request);
  recoverClips(deps);
  const after = getClip(deps, clip.id)!;
  assert.equal(after.status, "FAILED");
  assert.match(after.error!, /stopped before this clip finished/);
  rmSync(dir, { recursive: true, force: true });
});

test("the Character Studio routes: library, viewer, three.js, assets, clips and the dashboard tab", { timeout: 120_000 }, async () => {
  const root = mkdtempSync(join(tmpdir(), "kishtara-app-"));
  const store = new Store(join(root, "k.db"));
  const app = createApp(store, (async () => { throw new Error("no model calls here"); }) as any, undefined,
    { outputDir: root, characters: { blender: () => "/fake/blender", runBlender: fakeBlender() } }).listen(0, "127.0.0.1");
  await new Promise((r) => app.once("listening", r));
  const base = `http://127.0.0.1:${(app.address() as AddressInfo).port}`;
  try {
    const lib = await (await fetch(`${base}/api/characters`)).json() as any;
    assert.deepEqual(lib.characters.map((c: any) => [c.id, c.status]), [["claude", "READY"], ["human", "READY"]]);
    assert.equal(lib.blender, true);
    const viewer = await fetch(`${base}/characters/viewer`);
    assert.match(viewer.headers.get("content-security-policy")!, /script-src 'self'/);
    assert.match(await viewer.text(), /characters\/viewer\.js/);
    const loader = await (await fetch(`${base}/vendor/three/examples/jsm/loaders/GLTFLoader.js`)).text();
    assert.ok(!/from\s*['"]three['"]/.test(loader), "the bare 'three' import is rewritten");
    assert.equal((await fetch(`${base}/vendor/three/package.json`)).status, 404);
    const model = await fetch(`${base}/characters/assets/models/human.glb`);
    assert.equal(model.headers.get("content-type"), "model/gltf-binary");
    assert.equal((await model.arrayBuffer()).byteLength, readFileSync(join(CHARACTER_ROOT, "models/human.glb")).length);
    assert.equal((await fetch(`${base}/characters/assets/..%2F..%2F.env`)).status, 404);
    const bad = await fetch(`${base}/api/characters/clips`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ ...request, human: { animation: "Moonwalk", expression: "Happy" } }) });
    assert.equal(bad.status, 400);
    assert.match((await bad.json() as any).error, /Moonwalk/);
    const made = await fetch(`${base}/api/characters/clips`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(request) });
    const { id } = await made.json() as any;
    const clip = await settle({ dir: join(root, "characters", "clips") }, id);
    assert.equal(clip.status, "READY", clip.error);
    const part = await fetch(`${base}/characters/clips/${id}.mp4`, { headers: { range: "bytes=0-99" } });
    assert.equal(part.status, 206);
    assert.equal((await part.arrayBuffer()).byteLength, 100);
    assert.match((await fetch(`${base}/characters/clips/${id}.mp4?download`)).headers.get("content-disposition")!, /attachment/);
    const page = await (await fetch(`${base}/`)).text();
    assert.match(page, /characters: "Character Studio"/);
    assert.match(page, /\/characters\/viewer\?c=claude/);
  } finally {
    app.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test("a real clip renders in Blender from the permanent assets", { skip: process.env.KISHTARA_BLENDER_E2E !== "1" || !findBlender(), timeout: 600_000 }, async () => {
  const dir = mkdtempSync(join(tmpdir(), "kishtara-clips-"));
  const deps: ClipDeps = { dir };
  const clip = await settle2(deps, startClip(deps, { ...request, seconds: 1 }).id);
  assert.equal(clip.status, "READY", clip.error);
  assert.ok(readdirSync(join(dir, clip.id)).includes("clip.mp4"));
  rmSync(dir, { recursive: true, force: true });
});

async function settle2(deps: ClipDeps, id: string): Promise<Clip> {
  for (let i = 0; i < 1200; i++) {
    const c = getClip(deps, id)!;
    if (c.status === "READY" || c.status === "FAILED") return c;
    await new Promise((r) => setTimeout(r, 500));
  }
  throw new Error("real clip did not finish");
}
