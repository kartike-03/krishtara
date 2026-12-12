"""KISHTARA studio: burgundy wall with the glowing logo, dark desk, K plinth, cinematic lights, camera."""
import math

import bpy
from mathutils import Matrix, Vector

import kgeo as K

WALL_Y = 1.6


def build(collection, env, textures, desk=True, logo_at=(-0.55, 2.05), logo_w=1.5):
    c = env["colours"]
    wall = K.material("Studio_Wall", c["wall"], rough=0.85, sheen=0.2)
    logo = K.material("Studio_Logo", c["ivory"], rough=0.5, image=textures["wall-logo-ivory"], image_emission=True, strength=2.2)
    wood = K.material("Studio_Desk", "#2B1B1B", rough=0.32, coat=0.5)
    floor = K.material("Studio_Floor", "#1E1414", rough=0.6)
    plinth = K.material("Studio_Plinth", c["charcoal"], rough=0.22, metal=0.4, coat=0.6)
    glow = K.material("Studio_Glow", "#FFE7C8", rough=0.4, emission="#FFE2BC", strength=6.0)
    k_mat = K.material("Studio_K", c["ivory"], rough=0.4, image=textures["k-ivory"], image_emission=True, strength=2.5)

    b = K.MeshBuilder("Studio_Set")
    quad = lambda w, h: ([Vector((-w / 2, 0, -h / 2)), Vector((w / 2, 0, -h / 2)), Vector((w / 2, 0, h / 2)), Vector((-w / 2, 0, h / 2))], [(0, 1, 2, 3)])
    b.add(K.at(quad(9, 5.5), (0, WALL_Y, 2.2)), wall, "wall", smooth=False, recalc=False)
    b.add(K.at(([Vector((-5, -4, 0)), Vector((5, -4, 0)), Vector((5, WALL_Y, 0)), Vector((-5, WALL_Y, 0))], [(0, 1, 2, 3)])), floor, "floor", smooth=False, recalc=False)
    lh = logo_w * 900 / 1600
    b.add(K.at(quad(logo_w, lh), (logo_at[0], WALL_Y - 0.01, logo_at[1])), logo, "logo", smooth=False, recalc=False)
    if desk:
        b.add(K.at(K.rounded_box((3.4, 1.1, 0.05), 0.012, 3), (0, -0.05, 0.735)), wood, "desk", flat_faces=K.flat_big_faces(0.01))
        b.add(K.at(K.rounded_box((3.3, 0.04, 0.72), 0.01, 2), (0, 0.45, 0.36)), wood, "desk", flat_faces=K.flat_big_faces(0.01))
    ob = b.build(collection)
    ob.data.uv_layers.new(name="UVMap")
    _quad_uvs(ob, [logo])
    return ob


def plinth(collection, env, textures, loc, radius):
    c = env["colours"]
    plinth_m = K.material("Studio_Plinth", c["charcoal"], rough=0.22, metal=0.4, coat=0.6)
    glow = K.material("Studio_Glow", "#FFE7C8", rough=0.4, emission="#FFE2BC", strength=6.0)
    k_mat = K.material("Studio_K", c["ivory"], rough=0.4, image=textures["k-ivory"], image_emission=True, strength=2.5)
    h = 0.075
    b = K.MeshBuilder("Studio_Plinth")
    b.add(K.at(K.lathe([(0, 0), (radius, 0), (radius, h - 0.006), (radius - 0.006, h), (0, h)], 96), loc), plinth_m, "plinth")
    b.add(K.at(K.torus(radius - 0.004, 0.0035, 128, 8), (loc[0], loc[1], loc[2] + h)), glow, "plinth")
    b.add(K.at(K.torus(radius + 0.0015, 0.003, 128, 8), (loc[0], loc[1], loc[2] + 0.012)), glow, "plinth")
    s = 0.05
    quad = ([Vector((-s, 0, -s)), Vector((s, 0, -s)), Vector((s, 0, s)), Vector((-s, 0, s))], [(0, 1, 2, 3)])
    b.add(K.at(quad, (loc[0], loc[1] - radius - 0.002, loc[2] + h / 2)), k_mat, "k", smooth=False, recalc=False)
    ob = b.build(collection)
    ob.data.uv_layers.new(name="UVMap")
    _quad_uvs(ob, [k_mat])
    return ob


def _quad_uvs(ob, mats):
    me = ob.data
    idx = {list(me.materials).index(m) for m in mats if m.name in me.materials}
    uv = me.uv_layers.active.data
    for poly in me.polygons:
        if poly.material_index in idx:
            for k, li in enumerate(poly.loop_indices):
                uv[li].uv = ((0, 0), (1, 0), (1, 1), (0, 1))[k % 4]


def lights(collection, target=(0, 0, 1.0)):
    def area(name, loc, energy, colour, size, look=target):
        data = bpy.data.lights.new(name, "AREA")
        data.energy, data.color, data.size = energy, K.srgb(colour)[:3], size
        data.shape = "DISK"
        if name.startswith("Rim"):
            data.spread = math.radians(55)
        ob = bpy.data.objects.new(name, data)
        collection.objects.link(ob)
        ob.location = loc
        d = Vector(look) - Vector(loc)
        ob.rotation_euler = d.to_track_quat("-Z", "Y").to_euler()
        return ob
    t = Vector(target)
    area("Key", t + Vector((-1.6, -2.4, 1.5)), 250, "#FFF0E2", 2.2)
    area("Fill", t + Vector((2.2, -2.0, 0.3)), 80, "#FFF6F0", 3.0)
    area("Rim", t + Vector((1.6, 1.2, 1.6)), 170, "#FFE0D0", 1.2)
    area("Rim2", t + Vector((-1.8, 1.0, 1.2)), 110, "#FFEBDD", 1.0)
    area("WallWash", Vector((0, 0.4, 0.15)), 70, "#FFD9C2", 3.0, look=(0, WALL_Y, 2.0))
    world = bpy.data.worlds.get("KISHTARA") or bpy.data.worlds.new("KISHTARA")
    world.use_nodes = True
    bg = world.node_tree.nodes.get("Background")
    bg.inputs["Color"].default_value = K.srgb("#2A0A0B")
    bg.inputs["Strength"].default_value = 0.35
    bpy.context.scene.world = world


def camera(collection, name, look, distance, lens=50, height=0.0, yaw=0.0):
    data = bpy.data.cameras.new(name)
    data.lens = lens
    data.dof.use_dof = True
    data.dof.aperture_fstop = 4.0
    ob = bpy.data.objects.new(name, data)
    collection.objects.link(ob)
    look = Vector(look)
    a = math.radians(yaw)
    ob.location = look + Vector((math.sin(a) * distance, -math.cos(a) * distance, height))
    ob.rotation_euler = (look - ob.location).to_track_quat("-Z", "Y").to_euler()
    data.dof.focus_distance = (look - ob.location).length
    return ob


def render_settings(width, height, samples=64):
    s = bpy.context.scene
    s.render.engine = "BLENDER_EEVEE"
    s.render.resolution_x, s.render.resolution_y = width, height
    s.render.resolution_percentage = 100
    s.render.film_transparent = False
    s.render.image_settings.file_format = "PNG"
    s.render.image_settings.color_mode = "RGB"
    try:
        # Standard keeps the brand colours (orange, burgundy) as specified; AgX desaturates them.
        s.view_settings.view_transform = "Standard"
        s.view_settings.look = "None"
        s.view_settings.exposure = -0.35
    except TypeError:
        pass
    e = s.eevee
    e.taa_render_samples = samples
    for attr, val in (("use_raytracing", True), ("use_shadows", True), ("shadow_ray_count", 2), ("shadow_step_count", 8),
                      ("use_fast_gi", True), ("fast_gi_distance", 0.6)):
        if hasattr(e, attr):
            setattr(e, attr, val)


def render(path, cam):
    s = bpy.context.scene
    s.camera = cam
    s.render.filepath = path
    bpy.ops.render.render(write_still=True)
