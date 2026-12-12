"""Claude AI: the orange block character, built in design units (about 0.95 tall) then scaled to
characters.json's height_m. Faces −Y; its left is +X."""
import math

from mathutils import Vector

import kgeo as K

W, H, D = 0.92, 0.72, 0.66          # body block
LEG_H = 0.15
BOT, TOP = LEG_H, LEG_H + H
FRONT = -D / 2
EYE_Z = BOT + H * 0.6
EYE_X = 0.18
EYE_W, EYE_H, EYE_D = 0.078, 0.145, 0.03
ARM = dict(out=0.11, depth=0.30, h=0.19, z=BOT + 0.085)
LEGS_X = (-0.265, -0.12, 0.12, 0.265)
CUP_Z = EYE_Z + 0.02


def build(spec, collection, textures):
    c = spec["colours"]
    s = spec["height_m"] / 0.955
    orange = K.material("Claude_Orange", c["body"], rough=0.5, coat=0.12, sss=0.05, sss_radius=(1.0, 0.5, 0.2))
    black = K.material("Claude_Eyes", c["eyes"], rough=0.28, coat=0.4)
    shell = K.material("Claude_Headphones", c["headphones"], rough=0.32, metal=0.35)
    cushion = K.material("Claude_Cushion", c["cushion"], rough=0.75, sheen=0.4)
    glow = K.material("Claude_Glow", c["glow"], rough=0.4, emission=c["glow"], strength=4.0)
    emblem = K.material("Claude_Emblem", c["glow"], rough=0.4, image=textures["k-ivory"], image_emission=True, strength=1.5)

    body = K.MeshBuilder("Claude_Body", s)
    body.add(K.at(K.rounded_box((W, D, H), 0.075, 5), (0, 0, BOT + H / 2)), orange, "body", flat_faces=K.flat_big_faces(0.02))
    for side in (1, -1):
        x = side * (W / 2 + ARM["out"] / 2 - 0.03)
        body.add(K.at(K.rounded_box((ARM["out"] + 0.06, ARM["depth"], ARM["h"]), 0.035, 4), (x, -0.06, ARM["z"] + ARM["h"] / 2)),
                 orange, "arm.L" if side > 0 else "arm.R", flat_faces=K.flat_big_faces(0.004))
    for x in LEGS_X:
        body.add(K.at(K.rounded_box((0.115, 0.26, LEG_H + 0.05), 0.03, 4), (x, -0.07, (LEG_H + 0.05) / 2)), orange, "legs",
                 flat_faces=K.flat_big_faces(0.004))
    # Headphones: an arched band over the top, cushions and cups with the K emblem and a glowing ring.
    band_rx, band_rz = W / 2 + 0.085, TOP + 0.075 - CUP_Z
    pts, n = [], 40
    for i in range(n + 1):
        a = math.pi * i / n
        pts.append(Vector((band_rx * math.cos(a), 0.03, CUP_Z + band_rz * math.sin(a))))
    normals = [Vector((0, -1, 0))] * len(pts)
    body.add(K.sweep(pts, [0.016] * len(pts), [0.034] * len(pts), normals, seg=12), shell, "headphones")
    for side in (1, -1):
        x0 = side * (W / 2 - 0.005)
        axis = Vector((side, 0, 0))
        def put(geo, start, mat, tag="headphones"):
            body.add(K.transform(geo, K.between(Vector((start, 0.0, CUP_Z)), Vector((start, 0.0, CUP_Z)) + axis)), mat, tag)
        put(K.lathe([(0, 0), (0.105, 0), (0.118, 0.012), (0.118, 0.045), (0.105, 0.058), (0, 0.058)], 40), x0, cushion)
        put(K.lathe([(0, 0), (0.13, 0), (0.14, 0.015), (0.14, 0.07), (0.128, 0.09), (0, 0.092)], 48), x0 + side * 0.05, shell)
        put(K.torus(0.118, 0.0075, 64, 10), x0 + side * 0.143, glow)
        put(K.lathe([(0, 0), (0.1, 0), (0, 0.0005)], 48), x0 + side * 0.143, shell)
        # The emblem is a flat decal facing outwards, upright and readable from that side.
        quad = ([Vector((-0.07, -0.07, 0)), Vector((0.07, -0.07, 0)), Vector((0.07, 0.07, 0)), Vector((-0.07, 0.07, 0))], [(0, 1, 2, 3)])
        from mathutils import Matrix
        rot = Matrix.Rotation(math.radians(90 * side), 4, "Y") @ Matrix.Rotation(math.radians(90 * side), 4, "Z")
        body.add(K.transform(quad, Matrix.Translation((x0 + side * 0.145, 0, CUP_Z)) @ rot), emblem, "headphones", smooth=False, recalc=False)
    body_ob = body.build(collection)
    body_ob.data.uv_layers.new(name="UVMap")
    _decal_uvs(body_ob, emblem)

    face = K.MeshBuilder("Claude_Face", s)
    for side, tag in ((1, "eye.L"), (-1, "eye.R")):
        face.add(K.at(K.rounded_box((EYE_W, EYE_D, EYE_H), 0.012, 3), (side * EYE_X, FRONT - EYE_D / 2 + 0.012, EYE_Z)), black, tag)
    # The mouth hides inside the body at rest and slides out as a small dark slot when talking.
    face.add(K.at(K.rounded_box((0.11, 0.02, 0.05), 0.012, 3), (0, FRONT + 0.012, EYE_Z - 0.13), scale=(0.15, 1, 0.15)), black, "mouth")
    face_ob = face.build(collection)
    _claude_keys(face_ob, {t: face.span(t) for t in face.ranges}, s)

    bones = [
        ("Root", (0, 0, 0), (0, 0, LEG_H), None),
        ("Body", (0, 0, BOT), (0, 0, TOP), "Root"),
        ("Arm.L", (W / 2, -0.06, ARM["z"] + ARM["h"] / 2), (W / 2 + ARM["out"], -0.06, ARM["z"] + ARM["h"] / 2), "Body"),
        ("Arm.R", (-W / 2, -0.06, ARM["z"] + ARM["h"] / 2), (-W / 2 - ARM["out"], -0.06, ARM["z"] + ARM["h"] / 2), "Body"),
    ]
    arm = K.make_armature("Claude_Rig", bones, collection, s)
    K.skin(body_ob, arm, {"body": K.rigid("Body"), "arm.L": K.rigid("Arm.L"), "arm.R": K.rigid("Arm.R"),
                          "legs": K.rigid("Root"), "headphones": K.rigid("Body")}, body.ranges)
    K.skin(face_ob, arm, {"eye.L": K.rigid("Body"), "eye.R": K.rigid("Body"), "mouth": K.rigid("Body")}, face.ranges)
    _claude_actions(arm)
    return {"rig": arm, "face": face_ob, "meshes": [body_ob, face_ob], "scale": s}


def _decal_uvs(ob, mat):
    """Planar UVs for the emblem quads (the only faces using the emblem material)."""
    me = ob.data
    mi = list(me.materials).index(mat)
    uv = me.uv_layers.active.data
    for poly in me.polygons:
        if poly.material_index != mi:
            continue
        for k, li in enumerate(poly.loop_indices):
            uv[li].uv = ((0, 0), (1, 0), (1, 1), (0, 1))[k % 4]


def _claude_keys(ob, ranges, s):
    eyes = {"eye.L": ranges["eye.L"], "eye.R": ranges["eye.R"]}
    mouth = ranges["mouth"]
    centre = {t: Vector((side * EYE_X, 0, EYE_Z)) * s for t, side in (("eye.L", 1), ("eye.R", -1))}

    def which(i):
        for t, (lo, hi) in eyes.items():
            if lo <= i < hi:
                return t
        return "mouth" if mouth[0] <= i < mouth[1] else None

    def eye_fn(sx=1.0, sz=1.0, dx=0.0, dz=0.0, only=None):
        def fn(i, co):
            t = which(i)
            if t not in eyes or (only and t != only):
                return None
            c = centre[t]
            return Vector((c.x + (co.x - c.x) * sx + dx * s, co.y, c.z + (co.z - c.z) * sz + dz * s))
        return fn

    mouth_c = Vector((0, 0, EYE_Z - 0.13)) * s

    def mouth_open(i, co):
        if which(i) != "mouth":
            return None
        return Vector((mouth_c.x + (co.x - mouth_c.x) / 0.15 * 0.9, co.y - 0.02 * s, mouth_c.z + (co.z - mouth_c.z) / 0.15 * 1.1))

    K.add_shape_keys(ob, {
        "EyesHappy": eye_fn(sx=1.25, sz=0.32, dz=0.025),
        "EyesWide": eye_fn(sx=1.3, sz=1.3),
        "EyesNarrow": eye_fn(sx=1.1, sz=0.45),
        "EyeLeftTall": eye_fn(sz=1.3, dz=0.02, only="eye.L"),
        "EyeLeftUp": eye_fn(dz=0.04, only="eye.L"),
        "EyeRightDown": eye_fn(sz=0.8, dz=-0.03, only="eye.R"),
        "LookSide": eye_fn(dx=0.07),
        "LookUp": eye_fn(dz=0.06),
        "MouthOpen": mouth_open,
    })


def _claude_actions(arm):
    Y, X = (0, 1, 0), (1, 0, 0)
    sq = lambda k: ("scale", "Body", (1 + (1 - k) * 0.5, 1 + (1 - k) * 0.5, k))
    up = lambda z: ("loc", "Root", (0, 0, z))
    armL = lambda a: ("rot", "Arm.L", Y, -a)
    armR = lambda a: ("rot", "Arm.R", Y, a)
    K.bake_action(arm, "Idle", [(0, [sq(1.0)]), (30, [sq(1.025), up(0.004)]), (60, [sq(1.0)])], 60)
    K.bake_action(arm, "Talking", [
        (0, [sq(1.0), armL(0), armR(0)]), (10, [sq(1.03), ("rot", "Body", Y, 3), armL(14), armR(-6)]),
        (20, [sq(0.985), armL(-4), armR(10)]), (30, [sq(1.03), ("rot", "Body", Y, -3), armL(8), armR(14)]),
        (40, [sq(1.0), armL(0), armR(0)])], 40)
    K.bake_action(arm, "Listening", [
        (0, [("rot", "Body", Y, -6), ("rot", "Body", X, 4)]), (20, [("rot", "Body", Y, -7), ("rot", "Body", X, 8)]),
        (40, [("rot", "Body", Y, -6), ("rot", "Body", X, 3)]), (60, [("rot", "Body", Y, -6), ("rot", "Body", X, 4)])], 60)
    K.bake_action(arm, "Tilt", [(0, []), (20, [("rot", "Body", Y, -13)]), (40, [("rot", "Body", Y, -13)]), (60, [])], 60)
    K.bake_action(arm, "Reaction", [
        (0, [sq(1.0)]), (5, [sq(0.86), armL(0), armR(0)]), (11, [sq(1.12), up(0.13), armL(45), armR(45), ("loc", "Root", (0, 0.03, 0))]),
        (19, [sq(0.9), up(0.0), armL(20), armR(20), ("loc", "Root", (0, 0.05, 0))]), (28, [sq(1.04), ("loc", "Root", (0, 0.05, 0))]),
        (45, [sq(1.0), ("loc", "Root", (0, 0.05, 0))])], 45)
    K.bake_action(arm, "ExcitedBounce", [
        (0, [sq(0.88), armL(25), armR(25)]), (6, [sq(1.1), up(0.06), armL(55), armR(55)]),
        (12, [sq(1.02), up(0.11), armL(60), armR(60)]), (19, [sq(1.08), up(0.05), armL(45), armR(45)]),
        (24, [sq(0.9), armL(25), armR(25)]), (30, [sq(0.88), armL(25), armR(25)])], 30)
    K.bake_action(arm, "Thinking", [
        (0, [("rot", "Body", Y, 4), armR(55)]), (45, [("rot", "Body", Y, -4), ("rot", "Body", X, -3), armR(62)]),
        (90, [("rot", "Body", Y, 4), armR(55)])], 90)
