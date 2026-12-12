"""Render a Reel clip of the permanent characters from models/kishtara_duo.blend.

  blender -b models/kishtara_duo.blend --python scripts/render_clip.py -- <job.json>

job.json: {"shot": "duo"|"claude"|"human", "seconds": 4, "width": 1080, "height": 1920, "samples": 24,
           "frames_dir": "...", "claude": {"animation": "Talking", "expression": "Happy", "talk": true},
           "human": {"animation": "Listening", "expression": "Curious", "talk": false}}
Writes numbered PNG frames; the app encodes them to MP4 with FFmpeg. Prints PROGRESS n/total."""
import json
import math
import os
import random
import sys

import bpy

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)
import kgeo as K  # noqa: E402
import studio as S  # noqa: E402

ROOT = os.path.dirname(HERE)
CFG = json.load(open(os.path.join(ROOT, "characters.json")))
JOB = json.load(open(sys.argv[sys.argv.index("--") + 1]))
scene = bpy.context.scene
FPS = 30
scene.render.fps = FPS
total = max(1, round(JOB.get("seconds", 4) * FPS))
scene.frame_start, scene.frame_end = 0, total - 1
RIGS = {"claude": bpy.data.objects["Claude_Rig"], "human": bpy.data.objects["Human_Rig"]}
FACES = {"claude": bpy.data.objects["Claude_Face"], "human": bpy.data.objects["Human_Face"]}


def play(char, spec):
    """Unmute the animation's NLA track and repeat it (looping) or hold its last frame."""
    rig = RIGS[char]
    ad = rig.animation_data
    ad.action = None
    for pb in rig.pose.bones:
        pb.location, pb.rotation_quaternion, pb.scale = (0, 0, 0), (1, 0, 0, 0), (1, 1, 1)
    name = spec["animation"]
    info = CFG["characters"][char]["animations"][name]
    for track in ad.nla_tracks:
        track.mute = track.name != name
        if track.name == name:
            strip = track.strips[0]
            length = strip.action_frame_end - strip.action_frame_start
            strip.repeat = max(1, math.ceil(total / max(1, length))) if info["loop"] else 1
            strip.extrapolation = "HOLD"


def face_track(char, spec):
    """Key the expression, the talking mouth and (for the human) natural blinks."""
    face = FACES[char]
    keys = face.data.shape_keys.key_blocks
    weights = dict(CFG["characters"][char]["expressions"][spec.get("expression") or "Neutral"])
    for kb in keys[1:]:
        kb.value = weights.get(kb.name, 0.0)
        kb.keyframe_insert("value", frame=0)
    rnd = random.Random(char)
    talk = spec.get("talk", CFG["characters"][char]["animations"][spec["animation"]]["talk"])
    if talk and "MouthOpen" in keys:
        mouth, f, base = keys["MouthOpen"], 0, weights.get("MouthOpen", 0.0)
        while f < total:
            mouth.value = base * 0.3
            mouth.keyframe_insert("value", frame=f)
            mouth.value = min(1.0, 0.35 + rnd.random() * 0.55)
            mouth.keyframe_insert("value", frame=f + 2)
            f += rnd.choice((4, 5, 5, 6))
            if rnd.random() < 0.12:
                mouth.value = 0.0
                mouth.keyframe_insert("value", frame=f)
                f += 6
    if char == "human" and "Blink" in keys:
        blink, f = keys["Blink"], rnd.randint(20, 50)
        base = weights.get("Blink", 0.0)
        while f + 5 < total:
            for df, v in ((0, base), (2, 1.0), (5, base)):
                blink.value = v
                blink.keyframe_insert("value", frame=f + df)
            f += rnd.randint(70, 120)


shot = JOB.get("shot", "duo")
for char in ("claude", "human"):
    visible = shot in ("duo", char)
    for ob in bpy.data.collections[CFG["characters"][char]["name"]].objects:
        ob.hide_render = not visible
    if visible:
        play(char, JOB[char])
        face_track(char, JOB[char])
plinth = bpy.data.objects.get("Studio_Plinth")
if plinth:
    plinth.hide_render = shot == "human"
env = bpy.data.collections["Studio"]
if shot == "duo":
    cam = S.camera(env, "Camera_Clip", (-0.08, -0.05, 1.12), 3.1, lens=40, height=0.08, yaw=-3)
elif shot == "claude":
    c = RIGS["claude"].location
    cam = S.camera(env, "Camera_Clip", (c.x, c.y, c.z + 0.24), 1.45, lens=45, height=0.1, yaw=-8)
else:
    h = RIGS["human"].location
    cam = S.camera(env, "Camera_Clip", (h.x, h.y, 1.3), 1.9, lens=45, height=0.02, yaw=-6)
S.render_settings(JOB.get("width", 1080), JOB.get("height", 1920), JOB.get("samples", 24))
scene.camera = cam
os.makedirs(JOB["frames_dir"], exist_ok=True)
for f in range(total):
    scene.frame_set(f)
    scene.render.filepath = os.path.join(JOB["frames_dir"], f"frame-{f:05d}.png")
    bpy.ops.render.render(write_still=True)
    print(f"PROGRESS {f + 1}/{total}", flush=True)
