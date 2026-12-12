"""Build KISHTARA's permanent characters from characters.json.

  blender -b --factory-startup --python assets/characters/scripts/build_characters.py -- [claude|human|duo|all] [--fast]

Writes models/*.blend, models/*.glb, previews/*.png and manifest.json. Existing files are moved to
backups/<timestamp>/ first, so nothing is overwritten without a copy."""
import datetime
import hashlib
import json
import os
import shutil
import subprocess
import sys

import bpy

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)
import kgeo as K  # noqa: E402
import studio as S  # noqa: E402
import claude_char  # noqa: E402

ROOT = os.path.dirname(HERE)
CFG = json.load(open(os.path.join(ROOT, "characters.json")))
TEX = {n: os.path.join(ROOT, "textures", f"{n}.png") for n in ("k-ivory", "k-silver", "wall-logo-ivory")}
ARGS = sys.argv[sys.argv.index("--") + 1:] if "--" in sys.argv else []
TARGET = next((a for a in ARGS if not a.startswith("--")), "all")
FAST = "--fast" in ARGS
STAMP = datetime.datetime.now().strftime("%Y%m%d-%H%M%S")


def _human(*a):
    import human_char
    return human_char.build(*a)


BUILDERS = {"claude": claude_char.build, "human": _human}


def path(*p):
    return os.path.join(ROOT, *p)


def backup(rel):
    """Move an existing output aside before it is replaced."""
    src = path(rel)
    if os.path.exists(src):
        dst = path("backups", STAMP, rel)
        os.makedirs(os.path.dirname(dst), exist_ok=True)
        shutil.move(src, dst)


def fresh():
    bpy.ops.wm.read_factory_settings(use_empty=True)
    for addon in ("io_scene_gltf2",):
        try:
            bpy.ops.preferences.addon_enable(module=addon)
        except Exception:
            pass
    s = bpy.context.scene
    s.render.fps = 30
    s.unit_settings.system = "METRIC"
    return s


def collection(name):
    col = bpy.data.collections.new(name)
    bpy.context.scene.collection.children.link(col)
    return col


def montage(files, out, cols):
    """Tile preview renders with FFmpeg (already a KISHTARA dependency)."""
    ff = shutil.which("ffmpeg") or "/opt/homebrew/bin/ffmpeg"
    inputs = [x for f in files for x in ("-i", f)]
    layout = "|".join(f"{(i % cols) * 540}_{(i // cols) * 675}" for i in range(len(files)))
    pads = "".join(f"[{i}]" for i in range(len(files)))
    subprocess.run([ff, "-v", "error", "-y", *inputs, "-filter_complex", f"{pads}xstack=inputs={len(files)}:layout={layout}:fill=0xFFF7F5",
                    "-frames:v", "1", out], check=True)


def export_glb(char, meshes, rig, out):
    bpy.ops.object.select_all(action="DESELECT")
    for ob in [rig, *meshes]:
        ob.select_set(True)
    bpy.context.view_layer.objects.active = rig
    kwargs = dict(filepath=out, export_format="GLB", use_selection=True, export_animations=True, export_animation_mode="ACTIONS",
                  export_morph=True, export_morph_normal=False, export_skins=True, export_yup=True, export_apply=False,
                  export_force_sampling=True, export_extras=True)
    try:
        bpy.ops.export_scene.gltf(**kwargs)
    except TypeError:
        for k in ("export_morph_normal", "export_force_sampling", "export_extras"):
            kwargs.pop(k, None)
        bpy.ops.export_scene.gltf(**kwargs)


def stats(char, built):
    rig, face = built["rig"], built["face"]
    verts = sum(len(m.data.vertices) for m in built["meshes"])
    tris = sum(sum(len(p.vertices) - 2 for p in m.data.polygons) for m in built["meshes"])
    xs, ys, zs = [], [], []
    for m in built["meshes"]:
        for v in m.data.vertices:
            w = m.matrix_world @ v.co
            xs.append(w.x), ys.append(w.y), zs.append(w.z)
    return {
        "vertices": verts, "triangles": tris,
        "bounds_m": {"width": round(max(xs) - min(xs), 3), "depth": round(max(ys) - min(ys), 3), "height": round(max(zs) - min(zs), 3)},
        "bones": [b.name for b in rig.data.bones],
        "shape_keys": [k.name for k in face.data.shape_keys.key_blocks[1:]],
        "actions": {t.name: {"frames": int(t.strips[0].action.frame_range[1])} for t in rig.animation_data.nla_tracks},
        "materials": sorted({m.name for ob in built["meshes"] for m in ob.data.materials}),
    }


def hero(char, built, spec):
    """Character in the KISHTARA studio: hero render and one render per expression."""
    env = collection("Studio")
    s = built["scale"]
    if char == "claude":
        S.build(env, CFG["environment"], TEX, desk=True, logo_at=(0.0, 1.75), logo_w=1.2)
        S.plinth(env, CFG["environment"], TEX, (0, -0.02, 0.76), 0.33)
        built["rig"].location = (0, 0, 0.76 + 0.075)
        look = (0, 0, 0.76 + 0.075 + spec["height_m"] * 0.5)
        S.lights(env, look)
        cam = S.camera(env, "Camera_Hero", look, 1.65, lens=60, height=0.18, yaw=-18)
        face_cam = S.camera(env, "Camera_Face", (0, 0, 0.835 + spec["height_m"] * 0.55), 1.15, lens=70, height=0.08, yaw=-12)
    else:
        S.build(env, CFG["environment"], TEX, desk=False, logo_at=(0.85, 2.0), logo_w=1.3)
        look = (0, 0, 0.92)
        S.lights(env, (0, 0, 1.3))
        cam = S.camera(env, "Camera_Hero", look, 2.75, lens=50, height=0.12, yaw=-14)
        face_cam = S.camera(env, "Camera_Face", (0, 0, 1.5), 1.05, lens=85, height=0.02, yaw=-10)
    bpy.context.view_layer.update()
    out = []
    S.render_settings(1080, 1350, 24 if FAST else 96)
    first = spec["expressions"].get("Happy" if char == "human" else "Neutral", {})
    K.set_expression(built["face"], first)
    S.render(path(spec["files"]["preview"]), cam)
    out.append(spec["files"]["preview"])
    S.render_settings(540, 675, 16 if FAST else 48)
    tiles = []
    for name, weights in spec["expressions"].items():
        K.set_expression(built["face"], weights)
        rel = f"previews/expressions/{char}-{name.lower()}.png"
        S.render(path(rel), face_cam)
        tiles.append(path(rel))
        out.append(rel)
    K.set_expression(built["face"], {})
    montage(tiles, path(f"previews/{char}-expressions.png"), 3)
    out.append(f"previews/{char}-expressions.png")
    built["rig"].location = (0, 0, 0)
    return env, out


def build_character(char):
    spec = CFG["characters"][char]
    for rel in (spec["files"]["blend"], spec["files"]["glb"], spec["files"]["preview"], f"previews/{char}-expressions.png"):
        backup(rel)
    fresh()
    col = collection(spec["name"])
    built = BUILDERS[char](spec, col, TEX)
    export_glb(char, built["meshes"], built["rig"], path(spec["files"]["glb"]))
    info = stats(char, built)
    env, previews = hero(char, built, spec)
    bpy.context.scene.frame_start, bpy.context.scene.frame_end = 0, 90
    bpy.ops.wm.save_as_mainfile(filepath=path(spec["files"]["blend"]), compress=True)
    return info, previews


def build_duo():
    duo = CFG["duo"]
    for rel in (duo["files"]["blend"], duo["files"]["preview"]):
        backup(rel)
    fresh()
    objs = {}
    for char in ("claude", "human"):
        spec = CFG["characters"][char]
        with bpy.data.libraries.load(path(spec["files"]["blend"]), link=False) as (src, dst):
            dst.collections = [spec["name"]]
        col = bpy.data.collections[spec["name"]]
        bpy.context.scene.collection.children.link(col)
        objs[char] = {ob.name: ob for ob in col.objects}
        rig = next(ob for ob in col.objects if ob.type == "ARMATURE")
        for track in rig.animation_data.nla_tracks:   # both characters have an "Idle": name them per character
            track.strips[0].action.name = f"{spec['name'].split()[0]}.{track.name}"
    env = collection("Studio")
    S.build(env, CFG["environment"], TEX, desk=True, logo_at=(-0.45, 1.95), logo_w=1.45)
    claude_rig, human_rig = objs["claude"]["Claude_Rig"], objs["human"]["Human_Rig"]
    S.plinth(env, CFG["environment"], TEX, (-0.44, -0.3, 0.76), 0.3)
    claude_rig.location = (-0.44, -0.3, 0.835)
    claude_rig.rotation_euler = (0, 0, 0.3)
    human_rig.location = (0.3, 0.12, 0.0)
    human_rig.rotation_euler = (0, 0, 0.1)
    # The reference pose: he points across at Claude, both happy.
    _pose_from_action(human_rig, "Pointing", 60)
    _pose_from_action(claude_rig, "Listening", 0)
    K.set_expression(objs["claude"]["Claude_Face"], CFG["characters"]["claude"]["expressions"]["Curious"])
    K.set_expression(objs["human"]["Human_Face"], CFG["characters"]["human"]["expressions"]["Happy"])
    S.lights(env, (0, 0, 1.2))
    cam = S.camera(env, "Camera_Duo", (-0.05, 0.0, 1.18), 2.35, lens=45, height=0.05, yaw=-4)
    S.render_settings(1080, 1350, 24 if FAST else 128)
    S.render(path(duo["files"]["preview"]), cam)
    bpy.ops.wm.save_as_mainfile(filepath=path(duo["files"]["blend"]), compress=True)
    return [duo["files"]["preview"]]


def _pose_from_action(rig, track_name, frame):
    """Freeze one frame of an action as the rig's static pose (the scene clock is shared by every rig)."""
    ad = rig.animation_data
    track = ad.nla_tracks[track_name]
    ad.action = track.strips[0].action
    if getattr(ad, "action_slot", None) is None and getattr(ad, "action_suitable_slots", None):
        ad.action_slot = ad.action_suitable_slots[0]
    bpy.context.scene.frame_set(frame)
    pose = {pb.name: (pb.location.copy(), pb.rotation_quaternion.copy(), pb.scale.copy()) for pb in rig.pose.bones}
    ad.action = None
    for pb in rig.pose.bones:
        pb.location, pb.rotation_quaternion, pb.scale = pose[pb.name]
    rig["pose_action"], rig["pose_frame"] = track_name, frame


def sha(rel):
    h = hashlib.sha256()
    with open(path(rel), "rb") as f:
        for chunk in iter(lambda: f.read(1 << 20), b""):
            h.update(chunk)
    return h.hexdigest()


def main():
    os.makedirs(path("previews", "expressions"), exist_ok=True)
    os.makedirs(path("models"), exist_ok=True)
    mpath = path("manifest.json")
    manifest = json.load(open(mpath)) if os.path.exists(mpath) else {"characters": {}}
    for char in ("claude", "human"):
        if TARGET in (char, "all"):
            info, previews = build_character(char)
            spec = CFG["characters"][char]
            files = [spec["files"]["blend"], spec["files"]["glb"], *previews]
            manifest["characters"][char] = {**info, "files": {f: {"bytes": os.path.getsize(path(f)), "sha256": sha(f)} for f in files},
                                            "built_at": datetime.datetime.now().isoformat(timespec="seconds")}
    if TARGET in ("duo", "all"):
        previews = build_duo()
        files = [CFG["duo"]["files"]["blend"], *previews]
        manifest["duo"] = {"files": {f: {"bytes": os.path.getsize(path(f)), "sha256": sha(f)} for f in files},
                           "built_at": datetime.datetime.now().isoformat(timespec="seconds")}
    manifest.update({"version": 1, "blender": bpy.app.version_string, "generator": "assets/characters/scripts/build_characters.py",
                     "fast_preview": FAST})
    with open(mpath, "w") as f:
        json.dump(manifest, f, indent=2)
    print("KISHTARA characters built:", TARGET)


main()
