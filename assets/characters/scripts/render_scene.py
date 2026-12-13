"""Render one Reel scene of the permanent characters from models/kishtara_duo.blend.

  blender -b models/kishtara_duo.blend --python scripts/render_scene.py -- <scene-job.json>

scene-job.json:
  {"frames": 96, "fps": 30, "width": 1080, "height": 1920, "quality": "preview"|"final", "frames_dir": "...",
   "camera": {"shot": "duo_wide"|"duo_medium"|"low_angle"|"claude_close"|"human_close"|"human_medium",
              "move": "static"|"push_in"|"pull_out"|"pan_left"|"pan_right"|"orbit"},
   "characters": {"claude": {"animation": "Talking", "expression": "Happy", "mouth": [0.0, 0.4, ...] | null},
                  "human":  {"animation": "Listening", "expression": "Curious", "mouth": null}},
   "prop": "dashboard"|"growth_chart"|"funnel"|"blueprint"|"machine"|"chair"|"papers"|"phone"|"checklist"|"command_center"|null}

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

# ---------- Story props: simple branded 3D objects that act out the scene's idea ----------
BURGUNDY, IVORY, CHARCOAL, ORANGE, ACCENT = "#3A0E0F", "#FFF7F5", "#1A1A1A", "#F7931E", "#641717"
PROPS = bpy.data.collections.new("Story_Props")
scene.collection.children.link(PROPS)
_mats = {}


def mat(hexcode, emit=0.0, rough=0.45):
    key = (hexcode, emit, rough)
    if key in _mats:
        return _mats[key]
    m = bpy.data.materials.new(f"Prop_{hexcode}_{emit}")
    m.use_nodes = True
    b = m.node_tree.nodes["Principled BSDF"]
    rgb = tuple(int(hexcode[i:i + 2], 16) / 255 for i in (1, 3, 5))
    lin = tuple(c / 12.92 if c <= 0.04045 else ((c + 0.055) / 1.055) ** 2.4 for c in rgb)
    b.inputs["Base Color"].default_value = (*lin, 1)
    b.inputs["Roughness"].default_value = rough
    if emit:
        b.inputs["Emission Color"].default_value = (*lin, 1)
        b.inputs["Emission Strength"].default_value = emit
    _mats[key] = m
    return m


def prim(kind, name, dims, loc, material, rot=(0, 0, 0), **kw):
    {"cube": bpy.ops.mesh.primitive_cube_add, "cyl": bpy.ops.mesh.primitive_cylinder_add,
     "cone": bpy.ops.mesh.primitive_cone_add, "sphere": bpy.ops.mesh.primitive_uv_sphere_add}[kind](location=loc, rotation=rot, **kw)
    ob = bpy.context.active_object
    ob.name = name
    ob.dimensions = dims
    ob.data.materials.append(material)
    for c in list(ob.users_collection):
        c.objects.unlink(ob)
    PROPS.objects.link(ob)
    if kind != "cube":
        for poly in ob.data.polygons:
            poly.use_smooth = True
    return ob


def pop_in(ob, start=4, length=9):
    """Scale up from nothing with a small overshoot, so a prop arrives instead of being there."""
    final = tuple(ob.scale)
    for f, k in ((start, 0.001), (start + length * 0.7, 1.12), (start + length, 1.0)):
        ob.scale = tuple(v * k for v in final)
        ob.keyframe_insert("scale", frame=int(f))


def grow_z(ob, start, length, base_z, h):
    """A bar of height h that rises from base_z (h is passed in: dimensions update only after a depsgraph pass)."""
    sz = ob.scale.z
    for f, k in ((start, 0.02), (start + length, 1.0)):
        ob.scale.z = sz * k
        ob.location.z = base_z + h * k / 2
        ob.keyframe_insert("scale", frame=int(f))
        ob.keyframe_insert("location", frame=int(f))


# Props stand on the desk between the characters, in front of them: faces and the wall logo stay clear.
DESK = 0.84
X, Y = -0.02, -0.36


def stand(name, w, h, colour=CHARCOAL, lift=0.07):
    """A standing board on a small foot; returns its centre."""
    prim("cyl", f"{name}_Foot", (0.08, 0.05, 0.012), (X, Y + 0.02, DESK + 0.006), mat(CHARCOAL, rough=0.3), vertices=24)
    prim("cube", f"{name}_Stem", (0.012, 0.012, lift), (X, Y + 0.02, DESK + lift / 2), mat(CHARCOAL, rough=0.3))
    c = (X, Y, DESK + lift + h / 2)
    prim("cube", f"{name}_Frame", (w + 0.016, 0.02, h + 0.016), c, mat(colour, rough=0.3), rot=(0.12, 0, 0))
    return c


def face_of(c, dy=-0.013):
    return (c[0], c[1] + dy, c[2])


def build_prop(kind):
    """Builds one prop; returns the names of the objects that should pop in as a whole."""
    end = total - 1
    if kind == "dashboard":
        c = stand("Dash", 0.27, 0.19)
        prim("cube", "Dash_Screen", (0.255, 0.004, 0.175), face_of(c), mat(BURGUNDY, emit=0.6), rot=(0.12, 0, 0))
        for i, h in enumerate((0.045, 0.07, 0.055, 0.1, 0.135)):
            bar = prim("cube", f"Dash_Bar{i}", (0.028, 0.006, h), (c[0] - 0.09 + i * 0.045, c[1] - 0.022, 0), mat(IVORY, emit=1.2), rot=(0.12, 0, 0))
            grow_z(bar, 8 + i * 4, 14, c[2] - 0.075, h)
        dot = prim("sphere", "Dash_Dot", (0.022, 0.022, 0.022), (c[0] + 0.11, c[1] - 0.03, c[2] - 0.05), mat(ORANGE, emit=2.0))
        dot.keyframe_insert("location", frame=8)
        dot.location.z = c[2] + 0.07
        dot.keyframe_insert("location", frame=min(end, 40))
        return ["Dash_Frame"]
    if kind == "growth_chart":
        for i, h in enumerate((0.08, 0.13, 0.19, 0.28)):
            bar = prim("cube", f"Grow_Bar{i}", (0.05, 0.05, h), (X - 0.11 + i * 0.072, Y, 0), mat(IVORY if i < 3 else ORANGE, emit=0.15 if i < 3 else 0.8))
            grow_z(bar, 6 + i * 6, 16, DESK, h)
        return []
    if kind == "funnel":
        prim("cone", "Funnel", (0.24, 0.24, 0.2), (X, Y, DESK + 0.24), mat(IVORY, rough=0.35), rot=(math.pi, 0, 0), radius1=0.5, radius2=0.08, depth=1, vertices=40)
        prim("cyl", "Funnel_Stand", (0.02, 0.02, 0.14), (X, Y, DESK + 0.07), mat(CHARCOAL, rough=0.3))
        for i in range(6):
            lead = prim("sphere", f"Lead{i}", (0.028, 0.028, 0.028), (X - 0.08 + (i % 3) * 0.08, Y, 1.55), mat(ORANGE if i % 2 else IVORY, emit=0.8))
            t0 = 6 + i * 7
            lead.keyframe_insert("location", frame=t0)
            lead.location = (X, Y, DESK + 0.27)
            lead.keyframe_insert("location", frame=t0 + 10)
            lead.location = (X + 0.06 + (i % 3) * 0.035, Y - 0.05, DESK + 0.014)
            lead.keyframe_insert("location", frame=t0 + 18)
        return ["Funnel"]
    if kind == "blueprint":
        c = stand("Plan", 0.3, 0.2, colour=ACCENT)
        for i in range(5):
            prim("cube", f"Plan_GridV{i}", (0.003, 0.004, 0.18), (c[0] - 0.12 + i * 0.06, c[1] - 0.014, c[2]), mat(IVORY, emit=0.5), rot=(0.12, 0, 0))
        for i in range(3):
            prim("cube", f"Plan_GridH{i}", (0.28, 0.004, 0.003), (c[0], c[1] - 0.014, c[2] - 0.06 + i * 0.06), mat(IVORY, emit=0.5), rot=(0.12, 0, 0))
        for i, (x, z) in enumerate(((-0.09, 0.04), (0.0, -0.03), (0.09, 0.045))):
            node = prim("cube", f"Plan_Node{i}", (0.055, 0.01, 0.035), (c[0] + x, c[1] - 0.02, c[2] + z), mat(ORANGE, emit=1.5), rot=(0.12, 0, 0))
            pop_in(node, 10 + i * 9)
        return ["Plan_Frame"]
    if kind == "machine":
        box = prim("cube", "Machine", (0.2, 0.15, 0.17), (X, Y, DESK + 0.085), mat(CHARCOAL, rough=0.3))
        prim("cone", "Machine_Hopper", (0.17, 0.13, 0.08), (X, Y, DESK + 0.21), mat(BURGUNDY, rough=0.4), rot=(math.pi, 0, 0), radius1=0.5, radius2=0.25, depth=1)
        prim("cube", "Machine_Light", (0.03, 0.005, 0.03), (X + 0.06, Y - 0.077, DESK + 0.11), mat(ORANGE, emit=3.0))
        for i in range(5):
            card = prim("cube", f"Post{i}", (0.06, 0.002, 0.075), (X - 0.16 + i * 0.08, Y, 1.7), mat(IVORY, emit=0.2), rot=(0.3 * i, 0.2, 0.5 * i))
            t0 = 4 + i * 8
            card.keyframe_insert("location", frame=t0)
            card.keyframe_insert("rotation_euler", frame=t0)
            card.location = (X, Y, DESK + 0.2)
            card.rotation_euler = (1.5, 0.4 * i, 2.0)
            card.keyframe_insert("location", frame=t0 + 14)
            card.keyframe_insert("rotation_euler", frame=t0 + 14)
        for f in range(10, end, 6):  # it shudders as it swallows the posts
            box.location.x = X + (0.006 if (f // 6) % 2 else -0.006)
            box.keyframe_insert("location", frame=f)
        return ["Machine"]
    if kind == "chair":
        # An empty client chair in front of the desk.
        prim("cube", "Chair_Seat", (0.3, 0.28, 0.05), (X, -0.66, 0.48), mat(BURGUNDY, rough=0.5))
        prim("cube", "Chair_Back", (0.3, 0.04, 0.34), (X, -0.53, 0.68), mat(BURGUNDY, rough=0.5), rot=(-0.12, 0, 0))
        prim("cyl", "Chair_Post", (0.035, 0.035, 0.42), (X, -0.66, 0.24), mat(CHARCOAL, rough=0.3))
        prim("cyl", "Chair_Base", (0.3, 0.3, 0.02), (X, -0.66, 0.02), mat(CHARCOAL, rough=0.3), vertices=5)
        return ["Chair_Seat"]
    if kind == "papers":
        rnd = random.Random(7)
        for i in range(16):
            x = rnd.uniform(-0.6, 0.5)
            p = prim("cube", f"Paper{i}", (0.07, 0.001, 0.09), (x, rnd.uniform(-0.5, -0.1), 2.3 + rnd.uniform(0, 0.6)), mat(IVORY, emit=0.1), rot=(rnd.random(), rnd.random(), rnd.random()))
            t0 = rnd.randint(0, 20)
            p.keyframe_insert("location", frame=t0)
            p.keyframe_insert("rotation_euler", frame=t0)
            p.location.z = DESK + 0.02
            p.location.x += rnd.uniform(-0.15, 0.15)
            p.rotation_euler = (rnd.uniform(1.4, 1.7), rnd.random() * 3, rnd.random() * 6)
            p.keyframe_insert("location", frame=min(end, t0 + rnd.randint(35, 60)))
            p.keyframe_insert("rotation_euler", frame=min(end, t0 + 40))
        return []
    if kind == "phone":
        c = (X, Y, DESK + 0.15)
        prim("cube", "Phone", (0.13, 0.014, 0.26), c, mat(CHARCOAL, rough=0.25), rot=(0.2, 0, 0.1))
        prim("cube", "Phone_Screen", (0.118, 0.003, 0.24), face_of(c, -0.009), mat(BURGUNDY, emit=0.7), rot=(0.2, 0, 0.1))
        for i in range(3):
            tile = prim("cube", f"Phone_Tile{i}", (0.095, 0.003, 0.06), (c[0], c[1] - 0.012 - i * 0.014, c[2] + 0.07 - i * 0.07), mat(IVORY if i != 1 else ORANGE, emit=0.9), rot=(0.2, 0, 0.1))
            pop_in(tile, 8 + i * 6)
        return ["Phone"]
    if kind == "checklist":
        c = stand("List", 0.24, 0.22, colour=IVORY)
        for i in range(3):
            z = c[2] + 0.065 - i * 0.065
            prim("cube", f"List_Row{i}", (0.12, 0.006, 0.018), (c[0] + 0.035, c[1] - 0.016, z), mat(BURGUNDY), rot=(0.12, 0, 0))
            prim("cube", f"List_Box{i}", (0.03, 0.006, 0.03), (c[0] - 0.075, c[1] - 0.016, z), mat(BURGUNDY), rot=(0.12, 0, 0))
            tick = prim("cube", f"List_Tick{i}", (0.04, 0.008, 0.011), (c[0] - 0.073, c[1] - 0.024, z + 0.004), mat(ORANGE, emit=2.0), rot=(0.12, -0.7, 0))
            pop_in(tick, 12 + i * 10, 6)
        return ["List_Frame"]
    if kind == "command_center":
        cl = RIGS["claude"].location
        for i, a in enumerate((-0.6, 0.0, 0.6)):
            x, y = cl.x + math.sin(a) * 0.42, cl.y + 0.3 - (1 - math.cos(a)) * 0.22
            scr = prim("cube", f"Cmd_Screen{i}", (0.26, 0.012, 0.16), (x, y, cl.z + 0.5), mat(BURGUNDY, emit=0.9), rot=(0, 0, -a))
            for k in range(3):
                prim("cube", f"Cmd_Line{i}{k}", (0.18 - k * 0.05, 0.004, 0.012), (x, y - 0.012, cl.z + 0.54 - k * 0.035), mat(ORANGE if k == 0 else IVORY, emit=2.0), rot=(0, 0, -a))
            pop_in(scr, 4 + i * 5)
        return []
    return []


prop = JOB.get("prop")
if prop:
    for name in build_prop(prop):
        pop_in(bpy.data.objects[name])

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
