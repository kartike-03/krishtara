// KISHTARA Character Preview: plays the real GLB exports (rig, morph-target expressions, animations).
import * as THREE from "/vendor/three/build/three.module.js";
import { GLTFLoader } from "/vendor/three/examples/jsm/loaders/GLTFLoader.js";
import { OrbitControls } from "/vendor/three/examples/jsm/controls/OrbitControls.js";
import { RoomEnvironment } from "/vendor/three/examples/jsm/environments/RoomEnvironment.js";

const $ = (id) => document.getElementById(id);
const params = new URLSearchParams(location.search);
const stage = $("stage");
const renderer = new THREE.WebGLRenderer({ antialias: true, alpha: true, preserveDrawingBuffer: true });
renderer.setPixelRatio(Math.min(devicePixelRatio, 2));
renderer.toneMapping = THREE.NeutralToneMapping;
renderer.shadowMap.enabled = true;
renderer.shadowMap.type = THREE.PCFSoftShadowMap;
stage.append(renderer.domElement);
const scene = new THREE.Scene();
scene.environment = new THREE.PMREMGenerator(renderer).fromScene(new RoomEnvironment(), 0.04).texture;
scene.environmentIntensity = 0.55;
const camera = new THREE.PerspectiveCamera(32, 1, 0.01, 50);
const controls = new OrbitControls(camera, renderer.domElement);
controls.enableDamping = true;
controls.minDistance = 0.4;
controls.maxDistance = 8;

const key = new THREE.DirectionalLight(0xfff0e2, 2.4);
key.position.set(-1.6, 2.6, 2.4);
key.castShadow = true;
key.shadow.mapSize.set(2048, 2048);
Object.assign(key.shadow.camera, { left: -1.5, right: 1.5, top: 2.2, bottom: -0.2, near: 0.1, far: 8 });
key.shadow.bias = -0.0004;
const rim = new THREE.DirectionalLight(0xffd9c9, 1.6);
rim.position.set(1.8, 2.0, -2.0);
scene.add(key, rim, new THREE.HemisphereLight(0xfff7f5, 0x3a0e0f, 0.55));
const ground = new THREE.Mesh(new THREE.CircleGeometry(2.4, 64), new THREE.ShadowMaterial({ opacity: 0.28 }));
ground.rotation.x = -Math.PI / 2;
ground.receiveShadow = true;
scene.add(ground);
const plinth = new THREE.Group();
const desk = new THREE.Mesh(new THREE.CylinderGeometry(0.22, 0.26, 0.76, 48), new THREE.MeshStandardMaterial({ color: 0x1a1a1a, roughness: 0.3, metalness: 0.4 }));
desk.position.y = 0.38;
const ring = new THREE.Mesh(new THREE.TorusGeometry(0.33, 0.004, 8, 96), new THREE.MeshBasicMaterial({ color: 0xffe2bc }));
ring.rotation.x = Math.PI / 2;
ring.position.y = 0.835;
const top = new THREE.Mesh(new THREE.CylinderGeometry(0.335, 0.335, 0.075, 64), new THREE.MeshStandardMaterial({ color: 0x1a1a1a, roughness: 0.2, metalness: 0.4 }));
top.position.y = 0.7975;
for (const m of [desk, top]) { m.castShadow = true; m.receiveShadow = true; }
plinth.add(desk, top, ring);
scene.add(plinth);

const chars = {}; // id -> { def, root, mixer, actions, face, targets, current }
let library, show = params.get("c") || "claude", target = show === "human" ? "human" : "claude", playing = true;
const clock = new THREE.Clock();

function resize() {
  const w = stage.clientWidth, h = stage.clientHeight;
  renderer.setSize(w, h, false);
  camera.aspect = w / h;
  camera.updateProjectionMatrix();
}
addEventListener("resize", resize);

async function load(def) {
  const gltf = await new GLTFLoader().loadAsync(def.glb);
  const root = gltf.scene;
  let face = null;
  root.traverse((o) => {
    if (o.isMesh) {
      o.castShadow = true;
      o.receiveShadow = true;
      if (o.morphTargetDictionary && Object.keys(o.morphTargetDictionary).length) face = o;
    }
  });
  if (!face) throw new Error(`${def.name}: the model has no expression controls`);
  const mixer = new THREE.AnimationMixer(root);
  const actions = Object.fromEntries(gltf.animations.map((clip) => [clip.name, mixer.clipAction(clip)]));
  const missing = def.animations.filter((a) => !actions[a.name]).map((a) => a.name);
  scene.add(root);
  return { def, root, mixer, actions, face, weights: {}, expression: "Neutral", animation: null, missing, blinkAt: 2 };
}

function setExpression(c, name) {
  c.expression = name;
  c.weights = { ...(c.def.expressions.find((e) => e.name === name)?.weights ?? {}) };
  draw();
}

function play(c, name) {
  const a = c.def.animations.find((x) => x.name === name);
  const next = c.actions[name];
  if (!next) return;
  next.reset();
  next.setLoop(a.loop ? THREE.LoopRepeat : THREE.LoopOnce, Infinity);
  next.clampWhenFinished = !a.loop;
  if (c.current && c.current !== next) next.crossFadeFrom(c.current, 0.25, false);
  next.play();
  c.current = next;
  c.animation = name;
  setExpression(c, a.expression);
}

function layout() {
  const both = show === "both";
  for (const [id, c] of Object.entries(chars)) c.root.visible = both || show === id;
  const claude = chars.claude, human = chars.human;
  if (claude) claude.root.position.set(both ? -0.42 : 0, both ? 0.835 : 0.835, both ? 0.05 : 0);
  if (human) human.root.position.set(both ? 0.32 : 0, 0, 0);
  if (claude && both) claude.root.rotation.y = 0.35; else if (claude) claude.root.rotation.y = 0;
  plinth.visible = both || show === "claude";
  plinth.position.set(both ? -0.42 : 0, 0, both ? 0.05 : 0);
  frame();
}

function frame() {
  // Rest-pose mesh bounds: Box3.expandByObject is unreliable for skinned meshes before the first frame.
  const box = new THREE.Box3();
  for (const c of Object.values(chars)) {
    if (!c.root.visible) continue;
    c.root.updateMatrixWorld(true);
    c.root.traverse((o) => {
      if (!o.isMesh) return;
      o.geometry.computeBoundingBox();
      box.union(o.geometry.boundingBox.clone().applyMatrix4(o.matrixWorld));
    });
  }
  if (box.isEmpty()) return;
  const centre = box.getCenter(new THREE.Vector3()), size = box.getSize(new THREE.Vector3());
  const fit = Math.max(size.y, size.x / camera.aspect) * 0.62 / Math.tan(THREE.MathUtils.degToRad(camera.fov / 2));
  controls.target.copy(centre);
  camera.position.set(centre.x - fit * 0.25, centre.y + size.y * 0.06, centre.z + fit);
  controls.update();
}

function chip(text, on, click) {
  const b = document.createElement("button");
  b.textContent = text;
  if (on) b.classList.add("on");
  b.setAttribute("aria-pressed", on ? "true" : "false");
  b.onclick = click;
  return b;
}

function draw() {
  for (const b of document.querySelectorAll("[data-show]")) b.setAttribute("aria-pressed", b.dataset.show === show ? "true" : "false");
  const t = $("target");
  t.hidden = show !== "both";
  t.replaceChildren(...Object.values(chars).map((c) => chip(`Direct ${c.def.name}`, target === c.def.id, () => { target = c.def.id; draw(); })));
  const c = chars[show === "both" ? target : show];
  if (!c) return;
  $("expressions").replaceChildren(...c.def.expressions.map((e) => chip(e.name, c.expression === e.name, () => setExpression(c, e.name))));
  $("animations").replaceChildren(...c.def.animations.map((a) => chip(a.name, c.animation === a.name, () => play(c, a.name))));
  const kb = Math.round(c.def.files.find((f) => f.file.endsWith(".glb"))?.bytes / 1024);
  $("status").textContent = `${c.def.name}: real-time preview of ${c.def.glb.split("?")[0].split("/").pop()} (${kb} KB, ${c.def.stats?.bones ?? "?"} bones, ${c.def.stats?.shape_keys ?? "?"} expression controls).` +
    (c.missing.length ? ` Missing animations: ${c.missing.join(", ")}.` : "") + " Drag to rotate, scroll to zoom.";
}

function tick() {
  requestAnimationFrame(tick);
  const dt = playing ? clock.getDelta() : (clock.getDelta(), 0);
  const t = clock.elapsedTime;
  for (const c of Object.values(chars)) {
    c.mixer.update(dt);
    const anim = c.def.animations.find((a) => a.name === c.animation);
    const goal = { ...c.weights };
    if (anim?.talk && playing && "MouthOpen" in c.face.morphTargetDictionary) {
      const syllable = 0.5 + 0.5 * Math.sin(t * 17) * Math.sin(t * 5.3 + 1);
      goal.MouthOpen = Math.max(goal.MouthOpen ?? 0, 0.15 + 0.7 * syllable);
    }
    if ("Blink" in c.face.morphTargetDictionary && playing) {
      if (t > c.blinkAt + 0.16) c.blinkAt = t + 2.5 + Math.random() * 2.5;
      if (t > c.blinkAt) goal.Blink = 1;
    }
    for (const [name, i] of Object.entries(c.face.morphTargetDictionary)) {
      const want = goal[name] ?? 0, k = name === "Blink" || name === "MouthOpen" ? 0.6 : 0.18;
      c.face.morphTargetInfluences[i] += (want - c.face.morphTargetInfluences[i]) * k;
    }
  }
  controls.update();
  renderer.render(scene, camera);
}

document.querySelectorAll("[data-show]").forEach((b) => (b.onclick = () => { show = b.dataset.show; if (show !== "both") target = show; layout(); draw(); }));
$("play").onclick = () => { playing = !playing; $("play").textContent = playing ? "Pause" : "Play"; $("play").setAttribute("aria-pressed", playing ? "true" : "false"); };
$("reset").onclick = frame;
$("bg").onclick = () => { const ivory = document.body.classList.toggle("ivory"); $("bg").textContent = ivory ? "Studio background" : "Ivory background"; };

try {
  resize();
  library = await (await fetch("/api/characters")).json();
  for (const def of library.characters) chars[def.id] = await load(def);
  layout();
  for (const c of Object.values(chars)) play(c, "Idle");
  draw();
  document.body.dataset.ready = "true"; // for automated checks
  window.kishtaraViewer = { chars, show: (s) => { show = s; layout(); draw(); }, play: (id, n) => play(chars[id], n), expression: (id, n) => setExpression(chars[id], n) };
  tick();
} catch (error) {
  $("status").textContent = "The 3D preview could not load: " + error.message;
  $("status").classList.add("error");
  document.body.dataset.ready = "error";
}
