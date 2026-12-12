"""Human: KISHTARA's young Indian entrepreneur, stylised premium 3D. Built in metres, faces −Y,
his left is +X. Head, hair, face (with shape keys) and body are separate meshes on one rig."""
import math

import bpy
from mathutils import Matrix, Quaternion, Vector

import kgeo as K

HS = 1.1                                # stylised head scale (big head, teen proportions)
HC = Vector((0.0, 0.0, 1.502))          # head centre
RX, RY, RZ = 0.116 * HS, 0.121 * HS, 0.137 * HS
EYE_X, EYE_Z, ER = 0.05, HC.z + 0.004, 0.0335
MOUTH_Z = HC.z - 0.092
SHOULDER = Vector((0.19, 0.0, 1.265))
ELBOW = Vector((0.235, 0.012, 1.00))
WRIST = Vector((0.258, -0.012, 0.77))
HIP = Vector((0.085, 0.0, 0.84))
KNEE = Vector((0.092, -0.005, 0.46))
ANKLE = Vector((0.095, 0.01, 0.095))
MB = 0.575                              # metaball surface ≈ MB × radius × size


def mirror(v, side):
    return Vector((v.x * side, v.y, v.z))


# ---------- head ----------

def head_pt(x, y, z):
    """Unit-sphere point → head surface (stylised: full cheeks, soft wide jaw, rounded chin)."""
    X, Y, Z = x * RX, y * RY, z * RZ
    if z < 0:
        t = -z
        X *= 1 - 0.16 * t ** 2.0
        Y *= (1 - 0.20 * t) if y > 0 else (1 - 0.04 * t)
        if y < 0 and z < -0.62:
            Y -= 0.012 * ((-z - 0.62) / 0.38) * (-y)
    else:
        X *= 1 + 0.03 * math.sin(math.pi * z)
        if y > 0:
            Y *= 1 + 0.06 * z
    if y < -0.5 and -0.6 < z < 0.2:                  # cheeks
        X *= 1 + 0.035 * math.cos((z + 0.2) * 2.6)
    return HC + Vector((X, Y, Z))


def head_geo():
    verts, faces = K.uv_sphere(1.0, 72, 48)
    return [head_pt(*p) for p in verts], faces


def hair_geo():
    """Hair as a shell over the scalp: a hairline curve, a thickness map (high swept front, short sides),
    strand grooves that curve up and back, and a scalloped fringe. Angles: polar from the top, azimuth 0 = front."""
    NR, NP = 44, 200

    def unit(theta, phi):
        return Vector((math.sin(theta) * math.sin(phi), -math.sin(theta) * math.cos(phi), math.cos(theta)))

    def line(phi):
        c, s2 = math.cos(phi), math.sin(phi) ** 2
        front = max(0.0, c) ** 4
        return math.radians(80 - 35 * c - 8 * s2 + front * 2.5 * math.cos(phi * 15))

    def thick(theta, phi):
        c = math.cos(phi)
        top = math.exp(-((math.degrees(theta) - 30) / 32) ** 2) * (0.45 + 0.55 * c)
        quiff = math.exp(-((math.degrees(line(phi) - theta) - 9) / 9) ** 2) * max(0.0, c) ** 2
        sweep = 1 + 0.45 * math.sin(phi)                  # the swoop rises towards his left
        return 0.022 + 0.026 * top + 0.05 * quiff * sweep + 0.006 * max(0.0, -c)

    verts = []
    for i in range(NR + 1):
        r = 0.015 + 0.985 * i / NR
        for j in range(NP):
            phi = 2 * math.pi * j / NP - math.pi
            tl = line(phi)
            theta = r * tl
            u = unit(theta, phi)
            p = head_pt(*u)
            q = head_pt(*unit(theta + 0.01, phi))
            w = head_pt(*unit(theta, phi + 0.01))
            n = (q - p).cross(w - p).normalized()
            if n.dot(p - HC) < 0:
                n = -n
            band = math.radians(3 + 9 * (1 - max(0.0, math.cos(phi))))
            taper = K.smoothstep(tl, tl - band, theta)
            swirl = phi + 0.5 * (tl - theta) * (1 if phi > 0 else -1) * 0.6
            groove = 0.0055 * (0.5 - 0.5 * math.cos(swirl * 15)) ** 1.5 * (0.35 + 0.65 * max(0.0, math.cos(phi)))
            t = (thick(theta, phi) - groove) * taper + 0.0012
            lift = 0.03 * (1 + 0.5 * math.sin(phi)) * math.exp(-((math.degrees(tl - theta) - 6) / 10) ** 2) * max(0.0, math.cos(phi)) ** 2 * taper
            verts.append(p + n * t + Vector((0, -0.3 * lift, lift)))
    faces = [(i * NP + j, i * NP + (j + 1) % NP, (i + 1) * NP + (j + 1) % NP, (i + 1) * NP + j) for i in range(NR) for j in range(NP)]
    c = len(verts)
    verts.append(head_pt(0, 0, 1) + Vector((0, 0, thick(0, 0) + 0.0012)))
    faces += [(c, (j + 1) % NP, j) for j in range(NP)]
    return verts, faces


def sphere_cap(radius, angle_deg, rings=10, seg=40):
    """Cap around +Z from the pole down to angle_deg."""
    a = math.radians(angle_deg)
    prof = [(radius * math.sin(a * (rings - k) / rings), radius * math.cos(a * (rings - k) / rings)) for k in range(rings + 1)]
    return K.lathe(prof, seg)


def towards(direction):
    return Vector((0, 0, 1)).rotation_difference(Vector(direction).normalized()).to_matrix().to_4x4()


# ---------- mouth (parametric so every expression shares one topology) ----------

NEUTRAL = dict(smile=0.3, open=0.0, wide=0.0, round=0.0, frown=0.0)
NU, NV = 24, 6


def mouth_parts(tree, P):
    w = 0.034 * (1 + 0.15 * P["smile"] + 0.35 * P["wide"] - 0.42 * P["round"])
    lift = 0.0095 * P["smile"] - 0.011 * P["frown"]

    def top(u):
        return lift * u * u + 0.0012 * (1 - u * u) + 0.0045 * P["open"] * (1 - u * u)

    def thick(u):
        return (0.0021 + 0.030 * P["open"] + 0.016 * P["round"]) * max(0.0, 1 - u * u) ** 0.6 + 0.0003

    def surf(x, z, off):
        p, _n = K.project_front(tree, x, MOUTH_Z + z, off)
        return p

    def grid(u0, u1, v_of, off):
        verts = []
        for j in range(NV + 1):
            for i in range(NU + 1):
                u = u0 + (u1 - u0) * i / NU
                zt, th = top(u), thick(u)
                z = v_of(u, j / NV, zt, th)
                verts.append(surf(w * u * (1 - 0.12 * P["round"] * (j / NV - 0.5) ** 2), z, off))
        faces = [(j * (NU + 1) + i, j * (NU + 1) + i + 1, (j + 1) * (NU + 1) + i + 1, (j + 1) * (NU + 1) + i) for j in range(NV) for i in range(NU)]
        return verts, faces

    cavity = grid(-1, 1, lambda u, v, zt, th: zt - th * v, 0.0011)
    teeth_h = lambda th: 0.32 * max(0.0, th - 0.0045)
    teeth = grid(-0.78, 0.78, lambda u, v, zt, th: zt - 0.0004 - teeth_h(th) * v, 0.0016)
    tongue = grid(-0.5, 0.5, lambda u, v, zt, th: zt - th * (0.68 + 0.3 * v) * (1 if th > 0.004 else 0.999), 0.0014)
    lip = grid(-0.72, 0.72, lambda u, v, zt, th: zt - th - 0.0004 - 0.0048 * max(0.0, 1 - u * u) ** 0.8 * v, 0.0016)
    return {"mouth": cavity, "teeth": teeth, "tongue": tongue, "lip": lip}


# ---------- brows, lids ----------

def brow_points(tree, side, raise_=0.0, inner=0.0, outer=0.0):
    pts, normals = [], []
    n = 12
    for k in range(n):
        u = k / (n - 1)
        x = side * (0.017 + 0.072 * u)
        z = EYE_Z + ER + 0.015 + 0.011 * math.sin(math.pi * min(1.0, u * 1.15)) - 0.004 * u + raise_ + inner * (1 - u) + outer * u
        p, nrm = K.project_front(tree, x, z, 0.0035)
        pts.append(p), normals.append(nrm)
    return pts, normals


def brow_geo(tree, side, **kw):
    pts, normals = brow_points(tree, side, **kw)
    n = len(pts)
    hh = [0.0078 * (1 - k / (n - 1)) + 0.0038 * (k / (n - 1)) for k in range(n)]
    return K.sweep(pts, hh, [0.0036] * n, normals, seg=10)


def lid_geo(centre, theta, lr):
    """Upper lid: a shell over the eyeball from the top down to polar angle theta, plus the lash line."""
    cap = K.transform(sphere_cap(lr, theta, 12, 40), Matrix.Translation(centre))
    a = math.radians(theta)
    lash = K.transform(K.torus(lr * math.sin(a), 0.0023, 48, 8, flat=0.8), Matrix.Translation(centre + Vector((0, 0, lr * math.cos(a)))))
    return cap, lash


# ---------- body ----------

SHIRT = [  # z, rx, ry, cy
    (0.86, 0.150, 0.098, 0.005), (0.95, 0.146, 0.095, 0.005), (1.05, 0.152, 0.098, 0.0), (1.15, 0.163, 0.104, -0.003),
    (1.23, 0.170, 0.103, 0.0), (1.285, 0.160, 0.095, 0.005), (1.315, 0.125, 0.080, 0.008), (1.335, 0.068, 0.056, 0.012),
    (1.345, 0.050, 0.050, 0.012)]


def shirt_at(z):
    rows = SHIRT
    if z <= rows[0][0]:
        return rows[0][1:]
    for a, b in zip(rows, rows[1:]):
        if a[0] <= z <= b[0]:
            t = (z - a[0]) / (b[0] - a[0])
            return tuple(a[i] + (b[i] - a[i]) * t for i in (1, 2, 3))
    return rows[-1][1:]


def blazer_dims(z):
    rx, ry, cy = shirt_at(max(z, 0.86))
    if z < 0.86:                                   # a little flare to the hem
        f = (0.86 - z) / 0.13
        rx, ry = rx + 0.02 * f, ry + 0.016 * f
    return rx * 1.07 + 0.006, ry * 1.08 + 0.006, cy


def blazer_open(z):
    """Half-angle (radians) of the front opening: a V above the button, a cutaway below it."""
    if z >= 1.0:
        return math.radians(min(52.0, (z - 1.0) / 0.33 * 52.0))
    return math.radians((1.0 - z) / 0.27 * 14.0)


def blazer_point(z, a, push=0.0):
    rx, ry, cy = blazer_dims(z)
    p = Vector((rx * math.sin(a), cy - ry * math.cos(a), z))
    n = Vector((math.sin(a) / rx, -math.cos(a) / ry, 0)).normalized()
    return p + n * push, n


def blazer_geo():
    zs = [0.73 + (1.33 - 0.73) * k / 30 for k in range(31)]
    rings = []
    for z in zs:
        o = blazer_open(z)
        rings.append([blazer_point(z, o + (2 * math.pi - 2 * o) * i / 48)[0] for i in range(49)])
    return K.loft(rings, closed=False)


def lapel_geo(side):
    rows = []
    zs = [1.0 + (1.325 - 1.0) * k / 16 for k in range(17)]
    for z in zs:
        o = blazer_open(z)
        t = (z - 1.0) / 0.325
        width = 0.055 * min(1.0, t / 0.72) if t < 0.86 else 0.055 * (1 - (t - 0.86) / 0.14 * 0.55)
        rx = blazer_dims(z)[0]
        cols = []
        for c, (dw, push) in enumerate(((0.0, 0.004), (0.5, 0.009), (1.0, 0.006))):
            a = o + width * dw / rx
            p, _n = blazer_point(z, a if side > 0 else -a, push)
            cols.append(p)
        rows.append(cols)
    verts = [p for r in rows for p in r]
    faces = [(k * 3 + c, k * 3 + c + 1, (k + 1) * 3 + c + 1, (k + 1) * 3 + c) for k in range(len(rows) - 1) for c in range(2)]
    return verts, faces


def hand_geo(side):
    """Hand hanging along the forearm, palm facing the body, fingers pointing down.
    Built in a local frame where the fingers point −Z and the palm side is −X·side."""
    wrist, elbow = mirror(WRIST, side), mirror(ELBOW, side)
    d = (wrist - elbow).normalized()
    place = Matrix.Translation(wrist) @ Vector((0, 0, -1)).rotation_difference(d).to_matrix().to_4x4() @ Matrix.Diagonal((1.22, 1.22, 1.22, 1))
    parts = {"palm": K.transform(K.at(K.rounded_box((0.026, 0.07, 0.078), 0.012, 3), (0, -0.002, -0.046)), place)}
    curl = -side * 0.012
    fingers = []
    for name, y, length in (("index", -0.025, 0.056), ("f_middle", -0.008, 0.062), ("f_ring", 0.009, 0.058), ("f_pinky", 0.025, 0.048)):
        a = Vector((0, y, -0.08))
        mid = a + Vector((curl * 0.2, 0, -length * 0.55))
        tip = mid + Vector((curl, 0, -length * 0.42))
        g = [K.transform(K.limb(a, mid, 0.0088, 0.0082, 14), place), K.transform(K.limb(mid, tip, 0.0082, 0.0074, 14), place)]
        fingers.append((name, g, place @ a, place @ tip))
    thumb_a, thumb_b = Vector((-side * 0.006, -0.03, -0.022)), Vector((-side * 0.017, -0.047, -0.06))
    parts["thumb"] = K.transform(K.limb(thumb_a, thumb_b, 0.0105, 0.0085, 14), place)
    return parts, fingers, place, (place @ thumb_a, place @ thumb_b)


def build(spec, collection, textures):
    c = spec["colours"]
    skin_m = K.material("Human_Skin", c["skin"], rough=0.5, sss=0.12, sss_radius=(1.0, 0.45, 0.3))
    lip_m = K.material("Human_Lip", "#8E4B3D", rough=0.4, sss=0.2)
    mouth_m = K.material("Human_Mouth", "#3A1416", rough=0.6)
    teeth_m = K.material("Human_Teeth", "#F6F2EA", rough=0.25, coat=0.3)
    tongue_m = K.material("Human_Tongue", "#A4504E", rough=0.45)
    hair_m = K.material("Human_Hair", c["hair"], rough=0.5)
    brow_m = K.material("Human_Brows", "#18110E", rough=0.6)
    sclera_m = K.material("Human_Sclera", "#F4F0EA", rough=0.12, coat=0.8)
    iris_m = K.material("Human_Iris", c["eyes"], rough=0.15, coat=0.8)
    pupil_m = K.material("Human_Pupil", "#0A0706", rough=0.1, coat=0.8)
    catch_m = K.material("Human_Catchlight", "#FFFFFF", rough=0.2, emission="#FFFFFF", strength=3.0)
    lash_m = K.material("Human_Lashes", "#120C0A", rough=0.5)
    blazer_m = K.material("Human_Blazer", c["blazer"], rough=0.8)
    lapel_m = K.material("Human_Lapel", "#5A1822", rough=0.72)
    tee_m = K.material("Human_Tshirt", c["tshirt"], rough=0.85)
    trousers_m = K.material("Human_Trousers", c["trousers"], rough=0.62)
    shoe_m = K.material("Human_Shoes", c["shoes"], rough=0.3, coat=0.5)
    sole_m = K.material("Human_Sole", "#26201E", rough=0.7)
    watch_m = K.material("Human_Watch", c["watch"], rough=0.35, metal=0.3)
    screen_m = K.material("Human_WatchScreen", "#050506", rough=0.05, coat=1.0)
    button_m = K.material("Human_Buttons", "#1C1416", rough=0.3, coat=0.5)
    pin_m = K.material("Human_Pin", c["pin"], rough=0.25, metal=0.9, image=textures["k-silver"])

    # Head skin, ears, nose, eyes.
    head = K.MeshBuilder("Human_Head")
    head.add(head_geo(), skin_m, "head")
    head_ob_tmp = head.build(collection)
    tree = K.bvh(head_ob_tmp)
    for side in (1, -1):
        head.add(K.at(K.uv_sphere(1.0, 24, 16), (side * (RX - 0.002), 0.012, HC.z - 0.016), (0, 0, side * -14), (0.015, 0.026, 0.037)), skin_m, "head")
    tip_z = HC.z - 0.047
    tip, _ = K.project_front(tree, 0.0, tip_z, -0.006)
    root, _ = K.project_front(tree, 0.0, HC.z - 0.018, 0.002)
    head.add(K.at(K.uv_sphere(1.0, 24, 16), (0, tip.y - 0.003, tip_z - 0.002), scale=(0.018, 0.0155, 0.0145)), skin_m, "head")
    for side in (1, -1):
        head.add(K.at(K.uv_sphere(1.0, 16, 12), (side * 0.0128, tip.y + 0.005, tip_z - 0.008), scale=(0.0092, 0.0082, 0.0078)), skin_m, "head")
    eyes = {}
    for side in (1, -1):
        hit, _ = K.project_front(tree, side * EYE_X, EYE_Z, 0.0)
        centre = Vector((side * EYE_X, hit.y + ER * 0.55, EYE_Z))
        eyes[side] = centre
        gaze = Vector((-side * 0.03, -1, 0.02)).normalized()
        head.add(K.transform(K.uv_sphere(ER, 40, 24), Matrix.Translation(centre)), sclera_m, "head")
        head.add(K.transform(sphere_cap(ER * 1.004, 43, 8, 40), Matrix.Translation(centre) @ towards(gaze)), iris_m, "head", recalc=False)
        head.add(K.transform(sphere_cap(ER * 1.008, 20, 6, 32), Matrix.Translation(centre) @ towards(gaze)), pupil_m, "head", recalc=False)
        lower = K.transform(sphere_cap(ER * 1.05, 30, 8, 40), Matrix.Translation(centre) @ towards((0, -0.12, -1)))
        head.add(lower, skin_m, "head", recalc=False)
        glint = (Quaternion(Vector((0, 0, 1)), math.radians(-18)) @ Quaternion(Vector((1, 0, 0)), math.radians(-20))) @ gaze
        head.add(K.transform(K.uv_sphere(0.0048, 12, 8), Matrix.Translation(centre + glint * ER * 1.0)), catch_m, "head")
    bpy.data.meshes.remove(head_ob_tmp.data)
    head_ob = head.build(collection)
    tree = K.bvh(head_ob)

    # Face: brows, lids and lash lines, mouth. Shape keys are computed from the same generators.
    face = K.MeshBuilder("Human_Face")
    LR, TH0 = ER * 1.13, 41.0
    for side, tag in ((1, "brow.L"), (-1, "brow.R")):
        face.add(brow_geo(tree, side), brow_m, tag)
    for side, tag in ((1, "lid.L"), (-1, "lid.R")):
        cap, lash = lid_geo(eyes[side], TH0, LR)
        face.add(cap, skin_m, tag, recalc=False)
        face.add(lash, lash_m, tag + "_lash")
    mp = mouth_parts(tree, NEUTRAL)
    face.add(mp["mouth"], mouth_m, "mouth", recalc=False)
    face.add(mp["teeth"], teeth_m, "teeth", recalc=False)
    face.add(mp["tongue"], tongue_m, "tongue", recalc=False)
    face.add(mp["lip"], lip_m, "lip", recalc=False)
    face_ob = face.build(collection)
    face_spans = {t: face.span(t) for t in face.ranges}
    _orient_open_surfaces(face_ob, face_spans, eyes)
    _face_keys(face_ob, face_spans, tree, eyes, LR, TH0)

    hair_ob = _hair(collection, hair_m)

    # Body.
    body = K.MeshBuilder("Human_Body")
    shirt_rings = [K.ring(40, rx, ry, z, 0, cy) for z, rx, ry, cy in SHIRT]
    body.add(K.loft(shirt_rings, cap_bottom=True, cap_top=True), tee_m, "torso")
    body.add(K.at(K.torus(0.056, 0.0075, 40, 10, flat=0.8), (0, 0.012, 1.338)), tee_m, "torso")
    body.add(blazer_geo(), blazer_m, "torso", recalc=False)
    for side in (1, -1):
        body.add(lapel_geo(side), lapel_m, "torso", recalc=False)
    collar = []
    for k in range(4):
        z = 1.305 + 0.04 * k / 3
        o = math.radians(70)
        g = 1 + 0.28 * k / 3
        collar.append([Vector((0.08 * g * math.sin(a), 0.02 - 0.066 * g * math.cos(a), z)) for a in (o + (2 * math.pi - 2 * o) * i / 30 for i in range(31))])
    body.add(K.loft(collar, closed=False), lapel_m, "torso", recalc=False)
    bp, _ = blazer_point(1.0, 0.0, 0.004)
    body.add(K.transform(K.lathe([(0, 0), (0.011, 0), (0.0115, 0.002), (0.009, 0.0045), (0, 0.005)], 20), K.between(bp, bp + Vector((0, -1, 0)))), button_m, "torso")
    for side in (1, -1):
        tag = "L" if side > 0 else "R"
        sh, el, wr = mirror(SHOULDER, side), mirror(ELBOW, side), mirror(WRIST, side)
        body.add(K.at(K.uv_sphere(0.054, 32, 18), mirror(Vector((0.18, 0.0, 1.248)), side)), blazer_m, "pad." + tag)
        body.add(K.limb(sh, el, 0.056, 0.049, 28), blazer_m, "sleeve." + tag)
        d = (wr - el).normalized()
        body.add(K.limb(el, wr - d * 0.03, 0.049, 0.045, 28), blazer_m, "sleeve." + tag)
        body.add(K.limb(wr - d * 0.05, wr + d * 0.012, 0.0285, 0.029, 20), skin_m, "wrist." + tag)
        out = Vector((side, 0, 0))
        for k in range(3):
            p = wr - d * (0.07 + 0.016 * k) + (out - d * out.dot(d)).normalized() * 0.044 + Vector((0, 0.012, 0))
            body.add(K.at(K.uv_sphere(0.0045, 12, 8), p), button_m, "sleeve." + tag)
        parts, fingers, place, thumb = hand_geo(side)
        body.add(parts["palm"], skin_m, "palm." + tag)
        body.add(parts["thumb"], skin_m, "thumb." + tag)
        for name, geos, _a, _t in fingers:
            for g in geos:
                body.add(g, skin_m, ("index." if name == "index" else "fingers.") + tag)
        if side > 0:  # the black smartwatch on his left wrist
            wc = wr - d * 0.012
            body.add(K.transform(K.torus(0.031, 0.0055, 40, 10, flat=1.7), K.between(wc, wc + d)), watch_m, "watch")
            face_dir = (out - d * out.dot(d)).normalized()
            wp = wc + face_dir * 0.035
            body.add(K.transform(K.at(K.rounded_box((0.031, 0.037, 0.009), 0.004, 3)), Matrix.Translation(wp) @ towards(face_dir)), watch_m, "watch")
            body.add(K.transform(K.at(K.rounded_box((0.026, 0.031, 0.002), 0.002, 2), (0, 0, 0.004)), Matrix.Translation(wp) @ towards(face_dir)), screen_m, "watch")
        hp, kn, an = mirror(HIP, side), mirror(KNEE, side), mirror(ANKLE, side)
        body.add(K.limb(hp, kn, 0.078, 0.059, 28), trousers_m, "leg." + tag)
        body.add(K.limb(kn, an, 0.057, 0.046, 28), trousers_m, "leg." + tag)
        body.add(K.at(K.rounded_box((0.094, 0.235, 0.072), 0.03, 4), (side * 0.095, -0.04, 0.044)), shoe_m, "shoe." + tag)
        body.add(K.at(K.rounded_box((0.095, 0.238, 0.014), 0.006, 2), (side * 0.095, -0.04, 0.007)), sole_m, "shoe." + tag)
    pelvis = [K.ring(40, rx, ry, z, 0, 0.004) for z, rx, ry in ((0.72, 0.125, 0.085), (0.78, 0.143, 0.094), (0.90, 0.150, 0.098))]
    body.add(K.loft(pelvis, cap_bottom=True, cap_top=True), trousers_m, "pelvis")
    body.add(K.limb(Vector((0, 0.012, 1.27)), Vector((0, 0.016, 1.43)), 0.058, 0.055, 28), skin_m, "neck")
    # The silver K pin on his left chest, flat on the blazer, upright.
    a = math.asin(0.088 / blazer_dims(1.205)[0])
    pp, pn = blazer_point(1.205, a, 0.0035)
    up = Vector((0, 0, 1))
    right = up.cross(pn).normalized()
    s = 0.021
    quad = [pp - right * s - up * s, pp + right * s - up * s, pp + right * s + up * s, pp - right * s + up * s]
    body.add((quad, [(0, 1, 2, 3)]), pin_m, "torso", smooth=False, recalc=False)
    body_ob = body.build(collection)
    body_ob.data.uv_layers.new(name="UVMap")
    uv = body_ob.data.uv_layers.active.data
    pin_index = list(body_ob.data.materials).index(pin_m)
    for poly in body_ob.data.polygons:
        if poly.material_index == pin_index:
            for k, li in enumerate(poly.loop_indices):
                uv[li].uv = ((1, 0), (0, 0), (0, 1), (1, 1))[k % 4]

    # Rig.
    bones = [("Root", (0, 0, 0), (0, 0, 0.1), None), ("Hips", (0, 0.005, 0.86), (0, 0.005, 0.98), "Root"),
             ("Spine", (0, 0.005, 0.98), (0, 0.0, 1.13), "Hips"), ("Chest", (0, 0.0, 1.13), (0, 0.005, 1.30), "Spine"),
             ("Neck", (0, 0.012, 1.30), (0, 0.016, 1.40), "Chest"), ("Head", (0, 0.016, 1.40), (0, 0.016, 1.62), "Neck")]
    for side in (1, -1):
        t = "L" if side > 0 else "R"
        _p, fingers, place, thumb = hand_geo(side)
        d = (mirror(WRIST, side) - mirror(ELBOW, side)).normalized()
        index_f = next(f for f in fingers if f[0] == "index")
        middle_f = next(f for f in fingers if f[0] == "f_middle")
        bones += [
            (f"Shoulder.{t}", mirror(Vector((0.03, 0, 1.27)), side), mirror(Vector((0.165, 0, 1.265)), side), "Chest"),
            (f"UpperArm.{t}", mirror(SHOULDER, side), mirror(ELBOW, side), f"Shoulder.{t}"),
            (f"LowerArm.{t}", mirror(ELBOW, side), mirror(WRIST, side), f"UpperArm.{t}"),
            (f"Hand.{t}", mirror(WRIST, side), mirror(WRIST, side) + d * 0.084, f"LowerArm.{t}"),
            (f"Index.{t}", index_f[2], index_f[3], f"Hand.{t}"),
            (f"Fingers.{t}", middle_f[2], middle_f[3], f"Hand.{t}"),
            (f"Thumb.{t}", thumb[0], thumb[1], f"Hand.{t}"),
            (f"Thigh.{t}", mirror(HIP, side), mirror(KNEE, side), "Hips"),
            (f"Shin.{t}", mirror(KNEE, side), mirror(ANKLE, side), f"Thigh.{t}"),
            (f"Foot.{t}", mirror(ANKLE, side), mirror(Vector((0.095, -0.12, 0.03)), side), f"Shin.{t}")]
    arm = K.make_armature("Human_Rig", bones, collection)

    def torso(co):
        z = co.z
        hips = 1 - K.smoothstep(0.90, 0.98, z)
        chest = K.smoothstep(1.06, 1.16, z)
        w = {"Hips": hips, "Spine": max(0.0, 1 - hips - chest), "Chest": chest}
        ax = abs(co.x)
        if ax > 0.13 and z > 1.14:
            side = "L" if co.x > 0 else "R"
            a = K.smoothstep(0.145, 0.2, ax) * K.smoothstep(1.14, 1.22, z) * 0.7
            w = {k: v * (1 - a) for k, v in w.items()}
            w[f"UpperArm.{side}"] = a
        return w

    rules = {"torso": torso, "pelvis": K.rigid("Hips"), "neck": K.chain("Neck", "Head", (0, 0, 1.27), (0, 0, 1.44), 0.85, 0.12),
             "watch": K.rigid("LowerArm.L")}
    for side in (1, -1):
        t = "L" if side > 0 else "R"
        rules[f"pad.{t}"] = lambda co, t=t: {"Chest": 0.45, f"UpperArm.{t}": 0.55}
        rules[f"sleeve.{t}"] = K.chain(f"UpperArm.{t}", f"LowerArm.{t}", mirror(SHOULDER, side), mirror(WRIST, side),
                                       (ELBOW - SHOULDER).length / (WRIST - SHOULDER).length, 0.07)
        rules[f"palm.{t}"] = K.rigid(f"Hand.{t}")
        rules[f"wrist.{t}"] = K.chain(f"LowerArm.{t}", f"Hand.{t}", mirror(WRIST, side) - mirror((WRIST - ELBOW).normalized(), side) * 0.05,
                                      mirror(WRIST, side), 0.75, 0.25)
        rules[f"thumb.{t}"] = K.rigid(f"Thumb.{t}")
        rules[f"index.{t}"] = K.rigid(f"Index.{t}")
        rules[f"fingers.{t}"] = K.rigid(f"Fingers.{t}")
        rules[f"leg.{t}"] = K.chain(f"Thigh.{t}", f"Shin.{t}", mirror(HIP, side), mirror(ANKLE, side),
                                    (KNEE - HIP).length / (ANKLE - HIP).length, 0.08)
        rules[f"shoe.{t}"] = K.rigid(f"Foot.{t}")
    K.skin(body_ob, arm, rules, body.ranges)
    K.skin(head_ob, arm, {"head": K.rigid("Head")}, head.ranges)
    K.skin(face_ob, arm, {t: K.rigid("Head") for t in face.ranges}, face.ranges)
    K.skin(hair_ob, arm, {"hair": K.rigid("Head")}, {"hair": (0, len(hair_ob.data.vertices))})
    _human_actions(arm)
    return {"rig": arm, "face": face_ob, "meshes": [body_ob, head_ob, face_ob, hair_ob], "scale": 1.0}


def _orient_open_surfaces(ob, spans, eyes):
    """Open shells (lids, mouth parts) face outwards: lids away from the eyeball, mouth towards −Y."""
    me = ob.data
    import bmesh
    bm = bmesh.new()
    bm.from_mesh(me)
    bm.faces.ensure_lookup_table()
    for f in bm.faces:
        i = f.verts[0].index
        tag = next((t for t, (lo, hi) in spans.items() if lo <= i < hi), "")
        c = f.calc_center_median()
        if tag.startswith("lid.") and not tag.endswith("_lash"):
            centre = eyes[1 if tag == "lid.L" else -1]
            want = c - centre
        elif tag in ("mouth", "teeth", "tongue", "lip"):
            want = Vector((0, -1, 0))
        else:
            continue
        if f.normal.dot(want) < 0:
            f.normal_flip()
    bm.to_mesh(me)
    bm.free()


def _face_keys(ob, ranges, tree, eyes, LR, TH0):
    """Shape keys regenerate each feature from its own generator, so every key stays on the face."""
    import itertools

    def part_verts(geo):
        return geo[0]

    def override(parts):
        """parts: tag -> new vertex list; returns fn(i, co)."""
        table = {}
        for tag, verts in parts.items():
            lo, hi = ranges[tag]
            assert hi - lo == len(verts), (tag, hi - lo, len(verts))
            for k, v in enumerate(verts):
                table[lo + k] = v
        return lambda i, co: table.get(i)

    def brows(raise_l=0.0, raise_r=0.0, inner=0.0, outer=0.0):
        return {"brow.L": part_verts(brow_geo(tree, 1, raise_=raise_l, inner=inner, outer=outer)),
                "brow.R": part_verts(brow_geo(tree, -1, raise_=raise_r, inner=inner, outer=outer))}

    def lids(theta):
        out = {}
        for side, tag in ((1, "lid.L"), (-1, "lid.R")):
            cap, lash = lid_geo(eyes[side], theta, LR)
            out[tag], out[tag + "_lash"] = cap[0], lash[0]
        return out

    def mouth(**delta):
        P = dict(NEUTRAL)
        for k, v in delta.items():
            P[k] = P[k] + v
        return {k: v[0] for k, v in mouth_parts(tree, P).items()}

    keys = {
        "Smile": override(mouth(smile=1.0)),
        "MouthOpen": override(mouth(open=1.0)),
        "MouthWide": override(mouth(wide=1.0)),
        "MouthO": override(mouth(round=1.0, smile=-0.3)),
        "Frown": override(mouth(frown=1.0, smile=-0.3)),
        "BrowsUp": override(brows(0.012, 0.012)),
        "BrowsDown": override(brows(-0.006, -0.006, inner=-0.006)),
        "BrowsWorried": override(brows(0.0, 0.0, inner=0.012, outer=-0.003)),
        "BrowLeftUp": override({"brow.L": part_verts(brow_geo(tree, 1, raise_=0.015))}),
        "Blink": override(lids(TH0 + 55.0)),
        "LidsWide": override(lids(TH0 - 12.0)),
    }
    K.add_shape_keys(ob, keys)


def _hair(collection, mat):
    b = K.MeshBuilder("Human_Hair")
    b.add(hair_geo(), mat, "hair", recalc=False)
    ob = b.build(collection)
    me = ob.data
    import bmesh
    bm = bmesh.new()
    bm.from_mesh(me)
    for f in bm.faces:
        if f.normal.dot(f.calc_center_median() - HC) < 0:
            f.normal_flip()
    bm.to_mesh(me)
    bm.free()
    return ob


CURL = 100.0   # degrees, about the bone's own Z axis: closes the fingers into the palm


def _human_actions(arm):
    X, Y, Z = (1, 0, 0), (0, 1, 0), (0, 0, 1)
    nod = lambda a: ("rot", "Head", X, a)
    turn = lambda a: ("rot", "Head", Z, a)
    tilt = lambda a: ("rot", "Head", Y, a)
    breath = lambda a: ("rot", "Chest", X, -a)

    def forearm(side, direction):
        return ("aim", f"LowerArm.{side}", direction)

    def upper(side, direction):
        return ("aim", f"UpperArm.{side}", direction)

    rest_up = {"L": (0.17, 0.045, -1.0), "R": (-0.17, 0.045, -1.0)}
    K.bake_action(arm, "Idle", [
        (0, [breath(0), ("loc", "Hips", (0, 0, 0))]), (45, [breath(1.6), ("rot", "Hips", Y, 0.8), nod(-1.2)]), (90, [breath(0)])], 90)
    gesture_r = [upper("R", (-0.2, -0.35, -0.9)), forearm("R", (-0.15, -0.95, 0.15))]
    K.bake_action(arm, "Talking", [
        (0, [nod(0), *gesture_r]), (15, [nod(4), turn(3), upper("R", (-0.2, -0.3, -0.92)), forearm("R", (-0.25, -0.9, 0.3))]),
        (30, [nod(-1.5), *gesture_r]), (45, [nod(3.5), turn(-2), upper("R", (-0.22, -0.32, -0.9)), forearm("R", (-0.05, -0.95, 0.25))]),
        (60, [nod(0), *gesture_r])], 60)
    lean = [turn(-14), tilt(-7)]
    K.bake_action(arm, "Listening", [(0, [*lean, nod(0)]), (30, [*lean, nod(6)]), (60, [*lean, nod(0)]), (90, [*lean, nod(0)])], 90)
    point = [("rot", "Chest", Z, -8), upper("L", (-0.3, -0.75, -0.55)), forearm("L", (-0.92, -0.38, 0.08)), ("aim", "Hand.L", (-0.95, -0.3, 0.06)),
             ("lrot", "Fingers.L", "Z", CURL), ("lrot", "Thumb.L", "Z", CURL * 0.5), ("lrot", "Thumb.L", "X", 70), turn(-22), nod(2)]
    K.bake_action(arm, "Pointing", [(0, []), (14, point[:4] + [turn(-10)]), (22, point), (60, point)], 60)
    explain = lambda a, b: [upper("L", (0.12, -0.45, -0.85)), forearm("L", (0.25, -0.9, a)), upper("R", (-0.12, -0.45, -0.85)), forearm("R", (-0.25, -0.9, b)),
                            ("rot", "Hand.L", (0, 1, 0), 25), ("rot", "Hand.R", (0, 1, 0), -25)]
    K.bake_action(arm, "Explaining", [(0, explain(0.2, 0.2)), (15, explain(0.35, 0.05) + [nod(3)]), (30, explain(0.15, 0.3)),
                                       (45, explain(0.3, 0.1) + [nod(2)]), (60, explain(0.2, 0.2))], 60)
    K.bake_action(arm, "HandGestures", [
        (0, [upper("R", (-0.2, -0.4, -0.88)), forearm("R", (-0.3, -0.92, 0.1))]),
        (15, [upper("R", (-0.25, -0.45, -0.85)), forearm("R", (-0.35, -0.85, 0.4)), turn(4)]),
        (30, [upper("L", (0.2, -0.4, -0.88)), forearm("L", (0.3, -0.92, 0.1)), turn(-3)]),
        (45, [upper("L", (0.25, -0.45, -0.85)), forearm("L", (0.35, -0.85, 0.4)), turn(-5)]),
        (60, [upper("R", (-0.2, -0.4, -0.88)), forearm("R", (-0.3, -0.92, 0.1))])], 60)
    K.bake_action(arm, "Nodding", [(0, [nod(0)]), (10, [nod(9)]), (20, [nod(-1)]), (30, [nod(8)]), (40, [nod(0)])], 40)
    K.bake_action(arm, "FaceReaction", [
        (0, []), (6, [("rot", "Chest", X, -6), nod(-10), upper("L", (0.3, -0.3, -0.9)), upper("R", (-0.3, -0.3, -0.9))]),
        (20, [("rot", "Chest", X, -4), nod(-6), upper("L", (0.25, -0.2, -0.95)), upper("R", (-0.25, -0.2, -0.95))]),
        (45, [nod(0)])], 45)
