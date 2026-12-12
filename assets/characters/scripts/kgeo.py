"""Geometry, material and rig helpers for KISHTARA's character build (Blender 5.x, background mode).

Everything is generated from code so the characters can be rebuilt byte-for-byte from
characters.json: no hand edits live only inside a .blend file.
"""
import math

import bmesh
import bpy
from mathutils import Matrix, Quaternion, Vector
from mathutils.bvhtree import BVHTree


# ---------- colour and materials ----------

def srgb(hex_colour, alpha=1.0):
    h = hex_colour.lstrip("#")
    out = []
    for i in (0, 2, 4):
        c = int(h[i:i + 2], 16) / 255
        out.append(c / 12.92 if c <= 0.04045 else ((c + 0.055) / 1.055) ** 2.4)
    return (*out, alpha)


def material(name, colour, rough=0.5, metal=0.0, sss=0.0, sss_radius=(1.0, 0.45, 0.25), coat=0.0,
             sheen=0.0, emission=None, strength=0.0, image=None, image_emission=False, spec=0.5):
    """A glTF-exportable Principled material. `image` (path) drives colour and alpha."""
    m = bpy.data.materials.get(name) or bpy.data.materials.new(name)
    m.use_nodes = True
    m.use_backface_culling = False
    nt = m.node_tree
    nt.nodes.clear()
    out = nt.nodes.new("ShaderNodeOutputMaterial")
    p = nt.nodes.new("ShaderNodeBsdfPrincipled")
    nt.links.new(p.outputs["BSDF"], out.inputs["Surface"])
    p.inputs["Base Color"].default_value = srgb(colour)
    p.inputs["Roughness"].default_value = rough
    p.inputs["Metallic"].default_value = metal
    p.inputs["Specular IOR Level"].default_value = spec
    if sss:
        p.inputs["Subsurface Weight"].default_value = sss
        p.inputs["Subsurface Radius"].default_value = sss_radius
        p.inputs["Subsurface Scale"].default_value = 0.02
    if coat:
        p.inputs["Coat Weight"].default_value = coat
        p.inputs["Coat Roughness"].default_value = 0.25
    if sheen:
        p.inputs["Sheen Weight"].default_value = sheen
    if emission:
        p.inputs["Emission Color"].default_value = srgb(emission)
        p.inputs["Emission Strength"].default_value = strength
    if image:
        tex = nt.nodes.new("ShaderNodeTexImage")
        tex.image = bpy.data.images.load(image, check_existing=True)
        tex.interpolation = "Cubic"
        nt.links.new(tex.outputs["Color"], p.inputs["Base Color"])
        nt.links.new(tex.outputs["Alpha"], p.inputs["Alpha"])
        if image_emission:
            nt.links.new(tex.outputs["Color"], p.inputs["Emission Color"])
            p.inputs["Emission Strength"].default_value = strength or 1.0
        try:
            m.surface_render_method = "BLENDED"
        except AttributeError:
            pass
    m["kishtara_colour"] = colour
    return m


# ---------- raw geometry: (verts, faces) lists ----------

def ring(n, rx, ry, z, cx=0.0, cy=0.0, a0=0.0, a1=None):
    """Ellipse ring. Angle 0 points to -Y (the character's front) and grows towards +X."""
    closed = a1 is None
    span = 2 * math.pi if closed else a1 - a0
    count = n if closed else n + 1
    return [Vector((cx + rx * math.sin(a0 + span * i / n), cy - ry * math.cos(a0 + span * i / n), z)) for i in range(count)]


def loft(rings, closed=True, cap_bottom=False, cap_top=False):
    """Skin a list of rings with the same vertex count."""
    verts, faces = [], []
    n = len(rings[0])
    for r in rings:
        verts.extend(r)
    for k in range(len(rings) - 1):
        a, b = k * n, (k + 1) * n
        for i in range(n if closed else n - 1):
            j = (i + 1) % n
            faces.append((a + i, a + j, b + j, b + i))
    if cap_bottom:
        c = len(verts)
        verts.append(sum(rings[0], Vector()) / n)
        faces += [(c, (i + 1) % n, i) for i in range(n)]
    if cap_top:
        c = len(verts)
        base = (len(rings) - 1) * n
        verts.append(sum(rings[-1], Vector()) / n)
        faces += [(c, base + i, base + (i + 1) % n) for i in range(n)]
    return verts, faces


def lathe(profile, seg=32):
    """Surface of revolution around +Z. profile: [(radius, z)] from bottom to top; radius 0 = pole."""
    verts, faces, rows = [], [], []
    for r, z in profile:
        if r < 1e-7:
            rows.append([len(verts)])
            verts.append(Vector((0, 0, z)))
        else:
            rows.append(list(range(len(verts), len(verts) + seg)))
            verts.extend(Vector((r * math.cos(2 * math.pi * i / seg), r * math.sin(2 * math.pi * i / seg), z)) for i in range(seg))
    for a, b in zip(rows, rows[1:]):
        if len(a) == 1 and len(b) == 1:
            continue
        if len(a) == 1:
            faces += [(a[0], b[i], b[(i + 1) % seg]) for i in range(seg)]
        elif len(b) == 1:
            faces += [(a[i], b[0], a[(i + 1) % seg]) for i in range(seg)]
        else:
            faces += [(a[i], a[(i + 1) % seg], b[(i + 1) % seg], b[i]) for i in range(seg)]
    return verts, faces


def capsule_profile(r0, r1, length, n=8):
    """Tapered capsule from z=0 (radius r0) to z=length (radius r1), with round ends."""
    pts = []
    for i in range(n + 1):
        a = -math.pi / 2 + (math.pi / 2) * i / n
        pts.append((r0 * math.cos(a), r0 + r0 * math.sin(a) - r0))
    for i in range(n + 1):
        a = (math.pi / 2) * i / n
        pts.append((r1 * math.cos(a), length + r1 * math.sin(a)))
    return pts


def torus(R, r, seg=48, tube=12, arc=2 * math.pi, a0=0.0, flat=1.0):
    """Torus around +Z; `flat` squashes the tube along Z. Partial when arc < 2π (open ends)."""
    closed = arc >= 2 * math.pi - 1e-6
    cols = seg if closed else seg + 1
    verts, faces = [], []
    for i in range(cols):
        u = a0 + arc * i / seg
        c, s = math.cos(u), math.sin(u)
        for j in range(tube):
            v = 2 * math.pi * j / tube
            rr = R + r * math.cos(v)
            verts.append(Vector((rr * c, rr * s, r * math.sin(v) * flat)))
    for i in range(seg if closed else seg):
        i2 = (i + 1) % cols
        for j in range(tube):
            j2 = (j + 1) % tube
            faces.append((i * tube + j, i2 * tube + j, i2 * tube + j2, i * tube + j2))
    return verts, faces


def uv_sphere(radius=1.0, seg=32, rings=16):
    prof = [(radius * math.sin(math.pi * k / rings), -radius * math.cos(math.pi * k / rings)) for k in range(rings + 1)]
    return lathe(prof, seg)


def bm_geometry(bm):
    bm.verts.ensure_lookup_table()
    return [v.co.copy() for v in bm.verts], [tuple(v.index for v in f.verts) for f in bm.faces]


def rounded_box(size, bevel, segments=4):
    bm = bmesh.new()
    bmesh.ops.create_cube(bm, size=1.0)
    for v in bm.verts:
        v.co = Vector((v.co.x * size[0], v.co.y * size[1], v.co.z * size[2]))
    bmesh.ops.bevel(bm, geom=list(bm.edges), offset=bevel, segments=segments, profile=0.5, affect="EDGES", clamp_overlap=True)
    bmesh.ops.recalc_face_normals(bm, faces=bm.faces)
    g = bm_geometry(bm)
    bm.free()
    return g


def transform(geo, matrix):
    verts, faces = geo
    return [matrix @ v for v in verts], faces


def between(a, b):
    """Matrix taking +Z (length |b-a|) onto the segment a→b."""
    a, b = Vector(a), Vector(b)
    d = b - a
    q = Vector((0, 0, 1)).rotation_difference(d.normalized())
    return Matrix.Translation(a) @ q.to_matrix().to_4x4()


def limb(a, b, r0, r1, seg=24):
    length = (Vector(b) - Vector(a)).length
    return transform(lathe(capsule_profile(r0, r1, length), seg), between(a, b))


def at(geo, loc=(0, 0, 0), rot=(0, 0, 0), scale=(1, 1, 1)):
    from mathutils import Euler
    m = Matrix.Translation(loc) @ Euler([math.radians(x) for x in rot]).to_matrix().to_4x4() @ Matrix.Diagonal((*scale, 1))
    return transform(geo, m)


def sweep(points, half_h, half_d, normals, seg=10):
    """Tube along `points` with an elliptical section; half sizes per point; `normals` = forward per point."""
    verts, faces = [], []
    n = len(points)
    for k, p in enumerate(points):
        t = (points[min(k + 1, n - 1)] - points[max(k - 1, 0)]).normalized()
        f = (normals[k] - t * normals[k].dot(t)).normalized()
        u = t.cross(f).normalized()
        for j in range(seg):
            a = 2 * math.pi * j / seg
            verts.append(p + u * (math.cos(a) * half_h[k]) + f * (math.sin(a) * half_d[k]))
    for k in range(n - 1):
        for j in range(seg):
            j2 = (j + 1) % seg
            faces.append((k * seg + j, k * seg + j2, (k + 1) * seg + j2, (k + 1) * seg + j))
    c0 = len(verts)
    verts.append(points[0].copy())
    faces += [(c0, (j + 1) % seg, j) for j in range(seg)]
    c1 = len(verts)
    verts.append(points[-1].copy())
    base = (n - 1) * seg
    faces += [(c1, base + j, base + (j + 1) % seg) for j in range(seg)]
    return verts, faces


# ---------- mesh assembly ----------

class MeshBuilder:
    """Collects parts into one mesh, remembering each part's vertex range by tag."""

    def __init__(self, name, scale=1.0):
        self.name, self.scale = name, scale
        self.verts, self.faces, self.mats, self.smooth = [], [], [], []
        self.materials, self.ranges = [], {}
        self.keep = set()  # faces whose winding is set by hand (decals, open shells)

    def add(self, geo, mat, tag, smooth=True, flat_faces=None, recalc=True):
        verts, faces = geo
        if mat not in self.materials:
            self.materials.append(mat)
        mi = self.materials.index(mat)
        off = len(self.verts)
        self.verts.extend(Vector(v) for v in verts)
        for k, f in enumerate(faces):
            if not recalc:
                self.keep.add(len(self.faces))
            self.faces.append(tuple(i + off for i in f))
            self.mats.append(mi)
            self.smooth.append(smooth if flat_faces is None else not flat_faces(k, f, verts))
        spans = self.ranges.setdefault(tag, [])
        if spans and spans[-1][1] == off:
            spans[-1] = (spans[-1][0], len(self.verts))
        else:
            spans.append((off, len(self.verts)))
        return range(off, len(self.verts))

    def span(self, tag):
        """The single contiguous vertex range of a tag (shape-key parts are always added in one go)."""
        spans = self.ranges[tag]
        assert len(spans) == 1, f"{tag} is split into {len(spans)} parts"
        return spans[0]

    def build(self, collection):
        me = bpy.data.meshes.new(self.name)
        me.from_pydata([v * self.scale for v in self.verts], [], self.faces)
        me.validate(clean_customdata=False)
        for m in self.materials:
            me.materials.append(m)
        me.polygons.foreach_set("material_index", self.mats[:len(me.polygons)])
        me.polygons.foreach_set("use_smooth", self.smooth[:len(me.polygons)])
        bm = bmesh.new()
        bm.from_mesh(me)
        bm.faces.ensure_lookup_table()
        bmesh.ops.recalc_face_normals(bm, faces=[f for f in bm.faces if f.index not in self.keep])
        bm.to_mesh(me)
        bm.free()
        ob = bpy.data.objects.new(self.name, me)
        collection.objects.link(ob)
        return ob


def flat_big_faces(min_area):
    """For bevelled boxes: keep the large flat faces flat-shaded, smooth the bevels."""
    def test(_k, f, verts):
        if len(f) < 3:
            return False
        a, b, c = (Vector(verts[i]) for i in f[:3])
        area = (b - a).cross(c - a).length / 2 * (2 if len(f) == 4 else 1)
        return area > min_area
    return test


def bvh(ob):
    dg = bpy.context.evaluated_depsgraph_get()
    return BVHTree.FromObject(ob, dg)


def project_front(tree, x, z, offset=0.0, start_y=-2.0):
    """Ray from the front (−Y) onto a surface; returns the hit point pushed `offset` towards −Y along the normal."""
    hit, normal, _i, _d = tree.ray_cast(Vector((x, start_y, z)), Vector((0, 1, 0)))
    if hit is None:
        return None, None
    n = normal.normalized()
    if n.y > 0:
        n = -n
    return hit + n * offset, n


# ---------- rig ----------

def make_armature(name, bones, collection, scale=1.0):
    """bones: [(name, head, tail, parent)]."""
    arm = bpy.data.armatures.new(name)
    ob = bpy.data.objects.new(name, arm)
    collection.objects.link(ob)
    bpy.context.view_layer.objects.active = ob
    bpy.ops.object.mode_set(mode="EDIT")
    for bname, head, tail, parent in bones:
        eb = arm.edit_bones.new(bname)
        eb.head = Vector(head) * scale
        eb.tail = Vector(tail) * scale
        eb.roll = 0.0
        if parent:
            eb.parent = arm.edit_bones[parent]
    bpy.ops.object.mode_set(mode="OBJECT")
    for pb in ob.pose.bones:
        pb.rotation_mode = "QUATERNION"
    arm.display_type = "STICK"
    return ob


def skin(ob, arm_ob, weights_by_tag, ranges):
    """weights_by_tag: tag -> function(co) -> {bone: weight}. Normalised per vertex."""
    groups = {}
    for tag, fn in weights_by_tag.items():
        spans = ranges[tag] if isinstance(ranges[tag], list) else [ranges[tag]]
        for i in (i for lo, hi in spans for i in range(lo, hi)):
            co = ob.data.vertices[i].co
            w = fn(co)
            total = sum(w.values()) or 1.0
            for bone, val in w.items():
                if val <= 1e-4:
                    continue
                g = groups.get(bone) or ob.vertex_groups.new(name=bone)
                groups[bone] = g
                g.add([i], val / total, "REPLACE")
    mod = ob.modifiers.new("Armature", "ARMATURE")
    mod.object = arm_ob
    ob.parent = arm_ob


def rigid(bone):
    return lambda _co: {bone: 1.0}


def smoothstep(e0, e1, x):
    t = max(0.0, min(1.0, (x - e0) / (e1 - e0)))
    return t * t * (3 - 2 * t)


def chain(a_bone, b_bone, a, b, joint_t, blend):
    """Two-bone blend along the segment a→b: before joint_t → a_bone, after → b_bone."""
    a, b = Vector(a), Vector(b)
    d = b - a
    L2 = d.length_squared

    def fn(co):
        t = (Vector(co) - a).dot(d) / L2
        w = smoothstep(joint_t - blend, joint_t + blend, t)
        return {a_bone: 1 - w, b_bone: w}
    return fn


# ---------- posing and actions ----------

def reset_pose(arm_ob):
    for pb in arm_ob.pose.bones:
        pb.location = (0, 0, 0)
        pb.rotation_quaternion = (1, 0, 0, 0)
        pb.scale = (1, 1, 1)
    bpy.context.view_layer.update()


def apply_ops(arm_ob, ops):
    """Pose with world-space operations, parents first:
       ("aim", bone, dir) points the bone along dir; ("rot", bone, axis, deg) turns it about its head
       around a world axis; ("lrot", bone, "X"|"Z", deg) turns it about its own axis; ("loc", bone, xyz) moves it (armature space); ("scale", bone, xyz)."""
    pbs = arm_ob.pose.bones
    for op in ops:
        kind, name = op[0], op[1]
        pb = pbs[name]
        bpy.context.view_layer.update()
        m = pb.matrix.copy()
        head = m.to_translation()
        rot = m.to_quaternion()
        sc = m.to_scale()
        if kind == "aim":
            cur = (m.to_3x3() @ Vector((0, 1, 0))).normalized()
            q = cur.rotation_difference(Vector(op[2]).normalized())
            pb.matrix = Matrix.Translation(head) @ (q @ rot).to_matrix().to_4x4() @ Matrix.Diagonal((*sc, 1))
        elif kind == "rot":
            q = Quaternion(Vector(op[2]).normalized(), math.radians(op[3]))
            pb.matrix = Matrix.Translation(head) @ (q @ rot).to_matrix().to_4x4() @ Matrix.Diagonal((*sc, 1))
        elif kind == "lrot":   # about one of the bone's own axes ("X" or "Z"), as it is currently posed
            axis = m.to_3x3() @ Vector({"X": (1, 0, 0), "Z": (0, 0, 1)}[op[2]])
            q = Quaternion(axis.normalized(), math.radians(op[3]))
            pb.matrix = Matrix.Translation(head) @ (q @ rot).to_matrix().to_4x4() @ Matrix.Diagonal((*sc, 1))
        elif kind == "loc":
            pb.location = Vector(pb.location) + Vector(op[2])
        elif kind == "scale":
            pb.scale = op[2]
    bpy.context.view_layer.update()


def bake_action(arm_ob, name, keys, frame_end):
    """keys: [(frame, ops)]. Each key is posed from rest, then every bone is keyed."""
    ad = arm_ob.animation_data or arm_ob.animation_data_create()
    act = bpy.data.actions.new(name)
    act.use_fake_user = True
    ad.action = act
    for frame, ops in keys:
        reset_pose(arm_ob)
        apply_ops(arm_ob, ops)
        for pb in arm_ob.pose.bones:
            pb.keyframe_insert("location", frame=frame, group=pb.name)
            pb.keyframe_insert("rotation_quaternion", frame=frame, group=pb.name)
            pb.keyframe_insert("scale", frame=frame, group=pb.name)
    act.frame_range = (0, frame_end)
    track = ad.nla_tracks.new()
    track.name = name
    strip = track.strips.new(name, 0, act)
    strip.name = name
    track.mute = True
    ad.action = None
    reset_pose(arm_ob)
    return act


# ---------- shape keys ----------

def add_shape_keys(ob, keys):
    """keys: {name: function(index, co) -> new co or None}."""
    ob.shape_key_add(name="Basis", from_mix=False)
    base = [v.co.copy() for v in ob.data.vertices]
    for name, fn in keys.items():
        sk = ob.shape_key_add(name=name, from_mix=False)
        for i, co in enumerate(base):
            new = fn(i, co)
            if new is not None:
                sk.data[i].co = new
    return ob


def set_expression(ob, weights):
    if not ob.data.shape_keys:
        return
    for kb in ob.data.shape_keys.key_blocks[1:]:
        kb.value = weights.get(kb.name, 0.0)
