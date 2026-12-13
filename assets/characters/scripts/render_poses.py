"""Render transparent cut-outs of the permanent characters for posts and carousels.

  blender -b models/kishtara_duo.blend --python scripts/render_poses.py -- <poses-job.json>

poses-job.json:
  {"out_dir": "...", "height": 1400, "samples": 32,
   "poses": [{"id": "claude-excited", "who": "claude"|"human"|"duo", "frame": 18,
              "claude": {"animation": "ExcitedBounce", "expression": "Excited"},
              "human": {"animation": "Pointing", "expression": "Happy"},
              "crop": "full"|"half"|"head", "yaw": -8}]}

The studio set and plinth are hidden and the film is transparent, so only the characters render, lit by
the same studio lights as the Reels. Each picture is trimmed to its visible pixels (plus a small margin)
and written as <id>.png. The models themselves are never changed or saved."""
import json
import math
import os
import sys

import bpy
import numpy as np
from mathutils import Vector

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)
import studio as S  # noqa: E402

ROOT = os.path.dirname(HERE)
CFG = json.load(open(os.path.join(ROOT, "characters.json")))
JOB = json.load(open(sys.argv[sys.argv.index("--") + 1]))
scene = bpy.context.scene
RIGS = {"claude": bpy.data.objects["Claude_Rig"], "human": bpy.data.objects["Human_Rig"]}
FACES = {"claude": bpy.data.objects["Claude_Face"], "human": bpy.data.objects["Human_Face"]}
MESHES = {w: [o for o in bpy.data.objects if o.type == "MESH" and o.parent == RIGS[w]] for w in RIGS}

for name in ("Studio_Set", "Studio_Plinth"):
    bpy.data.objects[name].hide_render = True


def play(char, name, frame):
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
            strip.repeat = max(1, math.ceil((frame + 2) / max(1, length))) if info["loop"] else 1
            strip.extrapolation = "HOLD"


def face(char, expression):
    keys = FACES[char].data.shape_keys.key_blocks
    weights = dict(CFG["characters"][char]["expressions"][expression or "Neutral"])
    sk = FACES[char].data.shape_keys
    if sk.animation_data:
        sk.animation_data.action = None
    for kb in keys[1:]:
        kb.value = weights.get(kb.name, 0.0)


def bounds(who):
    """World-space box of the visible meshes at the current frame (deformed by the rig)."""
    dg = bpy.context.evaluated_depsgraph_get()
    pts = []
    for w in who:
        for ob in MESHES[w]:
            ev = ob.evaluated_get(dg)
            me = ev.to_mesh()
            m = ev.matrix_world
            co = np.empty(len(me.vertices) * 3, dtype=np.float32)
            me.vertices.foreach_get("co", co)
            co = co.reshape(-1, 3)[:: max(1, len(me.vertices) // 4000)]
            pts.extend(m @ Vector(c) for c in co)
            ev.to_mesh_clear()
    lo = Vector((min(p.x for p in pts), min(p.y for p in pts), min(p.z for p in pts)))
    hi = Vector((max(p.x for p in pts), max(p.y for p in pts), max(p.z for p in pts)))
    return lo, hi


def trim(path, margin=12):
    img = bpy.data.images.load(path)
    w, h = img.size
    px = np.array(img.pixels[:], dtype=np.float32).reshape(h, w, 4)
    ys, xs = np.nonzero(px[:, :, 3] > 0.01)
    y0, y1 = max(0, ys.min() - margin), min(h, ys.max() + 1 + margin)
    x0, x1 = max(0, xs.min() - margin), min(w, xs.max() + 1 + margin)
    crop = px[y0:y1, x0:x1].copy()
    out = bpy.data.images.new("trimmed", x1 - x0, y1 - y0, alpha=True)
    out.pixels.foreach_set(crop.ravel())
    out.filepath_raw = path
    out.file_format = "PNG"
    out.save()
    bpy.data.images.remove(img)
    bpy.data.images.remove(out)
    return int(x1 - x0), int(y1 - y0)


env = bpy.data.collections["Studio"]
cam = S.camera(env, "Camera_Pose", (0, 0, 1.0), 3.0, lens=70)
cam.data.dof.use_dof = False
S.render_settings(800, 800, JOB.get("samples", 32))
scene.render.film_transparent = True
scene.render.image_settings.color_mode = "RGBA"
scene.camera = cam
os.makedirs(JOB["out_dir"], exist_ok=True)
H = JOB.get("height", 1400)
results = []
for pose in JOB["poses"]:
    who = ["claude", "human"] if pose["who"] == "duo" else [pose["who"]]
    frame = int(pose.get("frame", 12))
    # Claude stands on his K plinth in duo shots; without it he would float beside the Human.
    bpy.data.objects["Studio_Plinth"].hide_render = pose["who"] != "duo"
    for w in RIGS:
        show = w in who
        for ob in MESHES[w]:
            ob.hide_render = not show
        spec = pose.get(w) or {"animation": "Idle", "expression": "Neutral"}
        play(w, spec.get("animation", "Idle"), frame)
        face(w, spec.get("expression", "Neutral"))
    scene.frame_set(frame)
    lo, hi = bounds(who)
    if pose.get("crop") == "half":
        lo.z = hi.z - (hi.z - lo.z) * 0.58
    elif pose.get("crop") == "head" and pose["who"] == "human":
        lo.z = hi.z - (hi.z - lo.z) * 0.24
    centre = (lo + hi) / 2
    size = hi - lo
    fov = 2 * math.atan(cam.data.sensor_width / (2 * cam.data.lens))  # horizontal FOV of a square frame
    span = max(size.z, math.hypot(size.x, size.y)) * 1.18
    dist = span / 2 / math.tan(fov / 2) + max(size.y, 0.3)
    # Face the character: a solo shot follows that character's own turn in the studio.
    facing = math.degrees(RIGS[who[0]].rotation_euler.z) if len(who) == 1 else 0.0
    a = math.radians(facing + pose.get("yaw", 0))
    cam.location = centre + Vector((math.sin(a) * dist, -math.cos(a) * dist, size.z * 0.06))
    cam.rotation_euler = (centre - cam.location).to_track_quat("-Z", "Y").to_euler()
    scene.render.resolution_x = scene.render.resolution_y = H
    path = os.path.join(JOB["out_dir"], f"{pose['id']}.png")
    scene.render.filepath = path
    bpy.ops.render.render(write_still=True)
    w_, h_ = trim(path)
    results.append({"id": pose["id"], "file": f"{pose['id']}.png", "width": w_, "height": h_})
    print(f"POSE {pose['id']} {w_}x{h_}", flush=True)

json.dump(results, open(os.path.join(JOB["out_dir"], "rendered.json"), "w"), indent=1)
