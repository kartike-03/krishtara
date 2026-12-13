"""Render one Reel scene of the permanent characters from models/kishtara_duo.blend.

  blender -b models/kishtara_duo.blend --python scripts/render_scene.py -- <scene-job.json>

scene-job.json:
  {"frames": 96, "fps": 30, "width": 1080, "height": 1920, "quality": "preview"|"final", "frames_dir": "...",
   "camera": {"shot": "duo_wide"|"duo_medium"|"low_angle"|"claude_close"|"human_close"|"human_medium",
              "move": "static"|"push_in"|"pull_out"|"pan_left"|"pan_right"|"orbit"},
   "characters": {"claude": {"animation": "Talking", "expression": "Happy", "mouth": [0.0, 0.4, ...] | null},
                  "human":  {"animation": "Listening", "expression": "Curious", "mouth": null}}}

"mouth" is one value per frame (0 closed .. 1 open) from the scene's audio; null keeps the mouth at the
expression's own shape. Writes numbered PNG frames and prints PROGRESS n/total after each one."""
import json
import math
import os
import random
import sys

import bpy
from mathutils import Vector

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)
import studio as S  # noqa: E402

ROOT = os.path.dirname(HERE)
CFG = json.load(open(os.path.join(ROOT, "characters.json")))
JOB = json.load(open(sys.argv[sys.argv.index("--") + 1]))
scene = bpy.context.scene
FPS = JOB.get("fps", 30)
scene.render.fps = FPS
total = max(1, int(JOB["frames"]))
scene.frame_start, scene.frame_end = 0, total - 1
RIGS = {"claude": bpy.data.objects["Claude_Rig"], "human": bpy.data.objects["Human_Rig"]}
FACES = {"claude": bpy.data.objects["Claude_Face"], "human": bpy.data.objects["Human_Face"]}


def play(char, name):
    """Unmute the animation's NLA track and loop it (or hold the last frame of a one-shot)."""
    rig = RIGS[char]
    ad = rig.animation_data
    ad.action = None
    for pb in rig.pose.bones:
        pb.location, pb.rotation_quaternion, pb.scale = (0, 0, 0), (1, 0, 0, 0), (1, 1, 1)
    info = CFG["characters"][char]["animations"][name]
    for track in ad.nla_tracks:
        track.mute = track.name != name
        if track.name == name:
            strip = track.strips[0]
            length = strip.action_frame_end - strip.action_frame_start
            strip.repeat = max(1, math.ceil(total / max(1, length))) if info["loop"] else 1
            strip.extrapolation = "HOLD"


def face(char, spec):
    """Expression held for the scene; the mouth follows the audio curve; the human blinks."""
    keys = FACES[char].data.shape_keys.key_blocks
    weights = dict(CFG["characters"][char]["expressions"][spec.get("expression") or "Neutral"])
    mouth_curve = spec.get("mouth")
    for kb in keys[1:]:
        kb.value = weights.get(kb.name, 0.0)
        kb.keyframe_insert("value", frame=0)
    if mouth_curve and "MouthOpen" in keys:
        mouth = keys["MouthOpen"]
        base = weights.get("MouthOpen", 0.0) * 0.25
        last = None
        for f in range(total):
            v = round(min(1.0, base + mouth_curve[f] * 0.95) if f < len(mouth_curve) else base, 3)
            if v != last:
                mouth.value = v
                mouth.keyframe_insert("value", frame=f)
                last = v
        # Wide lips on the louder syllables for the human's richer mouth.
        if char == "human" and "MouthWide" in keys:
            wide, last = keys["MouthWide"], None
            for f in range(0, total, 2):
                v = round(max(weights.get("MouthWide", 0.0), (mouth_curve[f] if f < len(mouth_curve) else 0) * 0.35), 3)
                if v != last:
                    wide.value = v
                    wide.keyframe_insert("value", frame=f)
                    last = v
    if char == "human" and "Blink" in keys:
        rnd = random.Random(JOB.get("seed", 1))
        blink, f, base = keys["Blink"], rnd.randint(12, 40), weights.get("Blink", 0.0)
        while f + 5 < total:
            for df, v in ((0, base), (2, 1.0), (5, base)):
                blink.value = v
                blink.keyframe_insert("value", frame=f + df)
            f += rnd.randint(70, 120)
    # Linear keys: the audio curve is already smoothed per frame.
    ad = FACES[char].data.shape_keys.animation_data
    if ad and ad.action:
        for layer in getattr(ad.action, "layers", []):
            for strip in layer.strips:
                for bag in strip.channelbags:
                    for fc in bag.fcurves:
                        for kp in fc.keyframe_points:
                            kp.interpolation = "LINEAR"


def shot_pose(shot):
    """(look_at, distance, lens, height, yaw) for each named shot, from where the characters stand."""
    c, h = RIGS["claude"].location, RIGS["human"].location
    return {
        "duo_wide": ((-0.08, -0.05, 1.12), 3.1, 40, 0.08, -3),
        "duo_medium": ((-0.1, -0.05, 1.22), 2.75, 40, 0.06, -6),
        "low_angle": ((-0.1, -0.05, 1.25), 2.7, 32, -0.42, 8),
        "claude_close": ((c.x, c.y, c.z + 0.24), 1.25, 50, 0.08, -10),
        "human_close": ((h.x, h.y, 1.43), 1.55, 50, 0.0, -8),
        "human_medium": ((h.x, h.y, 1.3), 1.9, 45, 0.02, -6),
    }[shot]


def place(cam, look, distance, height, yaw):
    a = math.radians(yaw)
    look = Vector(look)
    cam.location = look + Vector((math.sin(a) * distance, -math.cos(a) * distance, height))
    cam.rotation_euler = (look - cam.location).to_track_quat("-Z", "Y").to_euler()
    return (look - cam.location).length


def camera_move(cam, spec):
    look, dist, lens, height, yaw = shot_pose(spec.get("shot", "duo_wide"))
    cam.data.lens = lens
    move = spec.get("move", "static")
    start = {"push_in": (dist * 1.1, yaw), "pull_out": (dist * 0.9, yaw), "pan_left": (dist, yaw + 7),
             "pan_right": (dist, yaw - 7), "orbit": (dist, yaw - 14)}.get(move, (dist, yaw))
    end = {"push_in": (dist * 0.92, yaw), "pull_out": (dist * 1.08, yaw), "pan_left": (dist, yaw - 5),
           "pan_right": (dist, yaw + 5), "orbit": (dist, yaw + 12)}.get(move, (dist, yaw))
    for frame, (d, y) in ((0, start), (max(1, total - 1), end)):
        cam.data.dof.focus_distance = place(cam, look, d, height, y)
        cam.keyframe_insert("location", frame=frame)
        cam.keyframe_insert("rotation_euler", frame=frame)
        cam.data.dof.keyframe_insert("focus_distance", frame=frame)


for char in ("claude", "human"):
    spec = JOB["characters"][char]
    play(char, spec["animation"])
    face(char, spec)

env = bpy.data.collections["Studio"]
cam = S.camera(env, "Camera_Scene", (0, 0, 1.2), 3.0)
camera_move(cam, JOB.get("camera", {}))
final = JOB.get("quality") == "final"
S.render_settings(JOB["width"], JOB["height"], 24 if final else 6)
if not final:
    # Preview: no ray tracing or soft shadow rays, same framing and timing, several times faster.
    e = scene.eevee
    for attr, val in (("use_raytracing", False), ("shadow_ray_count", 1), ("shadow_step_count", 4), ("use_fast_gi", False)):
        if hasattr(e, attr):
            setattr(e, attr, val)
    cam.data.dof.use_dof = False
scene.camera = cam
os.makedirs(JOB["frames_dir"], exist_ok=True)
scene.render.filepath = os.path.join(JOB["frames_dir"], "frame-")
scene.render.use_file_extension = True
done = [0]


def written(_scene, *_):
    done[0] += 1
    print(f"PROGRESS {done[0]}/{total}", flush=True)


bpy.app.handlers.render_write.append(written)
# One animation render keeps the scene loaded between frames, instead of a setup per frame.
bpy.ops.render.render(animation=True)
