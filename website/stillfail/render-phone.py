"""still.fail's phone: Apple's iPhone 18 Pro Max AR model, straight on and on transparency, with an apps/mbui screen on it.

  blender -b -P website/stillfail/render-phone.py -- --models DIR --screen screen.png --out out.png \
      [--size 1290x2640] [--samples 256] [--k 0.35] [--fr 0.3]

website/stillfail/phone.sh downloads the model and the CC0 studio_small_09 HDRI into --models. The screen is an emission
of the exact pixels: the film is Standard and only the hardware gets a highlight roll-off and denoising in the
compositor (final = rolloff(denoise(combined - emit)) + emit), so the UI's text is never smeared or tone-mapped.
"""
import bpy, math, mathutils, os, sys

A = sys.argv[sys.argv.index("--") + 1:] if "--" in sys.argv else []
def arg(name, default=None):
    return A[A.index(name) + 1] if name in A else default

SCREEN = arg("--screen")
OUT = arg("--out", "/tmp/out.png")
W, H = (int(x) for x in arg("--size", "1290x2640").split("x"))
SAMPLES = int(arg("--samples", "256"))
MODELS = arg("--models", ".")

V = mathutils.Vector




def setup_scene():
    bpy.ops.wm.read_factory_settings(use_empty=True)
    sc = bpy.context.scene
    sc.render.engine = "CYCLES"
    prefs = bpy.context.preferences.addons["cycles"].preferences
    sc.cycles.device = "CPU"
    for backend in ("OPTIX", "CUDA"):
        try:
            prefs.compute_device_type = backend
            prefs.get_devices()
            gpus = [d for d in prefs.devices if d.type == backend]
            if gpus:
                for d in prefs.devices:
                    d.use = d.type == backend
                sc.cycles.device = "GPU"
                break
        except Exception:
            pass
    print("[render] device", sc.cycles.device)
    sc.cycles.samples = SAMPLES
    # every pixel takes every sample: adaptive sampling stops early on the flat screen and leaves its
    # glyph and bezel edges under-sampled (stair steps)
    sc.cycles.use_adaptive_sampling = False
    sc.cycles.use_denoising = False
    sc.cycles.max_bounces = 12
    sc.cycles.glossy_bounces = 8
    sc.cycles.transmission_bounces = 8
    sc.cycles.transparent_max_bounces = 16
    sc.cycles.sample_clamp_indirect = 3.0
    sc.cycles.pixel_filter_type = "BLACKMAN_HARRIS"
    sc.cycles.filter_width = 1.5
    sc.render.resolution_x, sc.render.resolution_y = W, H
    sc.render.resolution_percentage = 100
    sc.render.film_transparent = False
    sc.render.image_settings.file_format = "PNG"
    sc.render.image_settings.color_mode = "RGB"
    sc.render.image_settings.color_depth = "16"
    # The screen must keep its exact sRGB colours, so the film is Standard and the
    # hardware (everything but the screen's emission) gets its own highlight roll-off
    # in the compositor: final = rolloff(denoise(combined - emit)) + emit.
    sc.view_settings.view_transform = "Standard"
    sc.view_settings.look = "None"
    vl = sc.view_layers[0]
    vl.use_pass_emit = True
    vl.cycles.denoising_store_passes = True
    sc.use_nodes = True
    nt = sc.node_tree
    nt.nodes.clear()
    rl = nt.nodes.new("CompositorNodeRLayers")
    sub = nt.nodes.new("CompositorNodeMixRGB"); sub.blend_type = "SUBTRACT"
    nt.links.new(rl.outputs["Image"], sub.inputs[1]); nt.links.new(rl.outputs["Emit"], sub.inputs[2])
    den = nt.nodes.new("CompositorNodeDenoise"); den.prefilter = "ACCURATE"; den.use_hdr = True
    nt.links.new(sub.outputs["Image"], den.inputs["Image"])
    nt.links.new(rl.outputs["Denoising Normal"], den.inputs["Normal"])
    nt.links.new(rl.outputs["Denoising Albedo"], den.inputs["Albedo"])
    # Soft shoulder: identity below 0.6, smooth compression to 1.0 above (per channel).
    sep = nt.nodes.new("CompositorNodeSeparateColor")
    comb = nt.nodes.new("CompositorNodeCombineColor")
    nt.links.new(den.outputs["Image"], sep.inputs["Image"])
    for ch in ("Red", "Green", "Blue"):
        # y = x for x<t ; y = t + (1-t) * (1 - exp(-(x-t)/(1-t))) for x>=t
        t = 0.6
        s1 = nt.nodes.new("CompositorNodeMath"); s1.operation = "SUBTRACT"; s1.inputs[1].default_value = t
        nt.links.new(sep.outputs[ch], s1.inputs[0])
        mx = nt.nodes.new("CompositorNodeMath"); mx.operation = "MAXIMUM"; mx.inputs[1].default_value = 0.0
        nt.links.new(s1.outputs[0], mx.inputs[0])
        dv = nt.nodes.new("CompositorNodeMath"); dv.operation = "MULTIPLY"; dv.inputs[1].default_value = -1.0 / (1 - t)
        nt.links.new(mx.outputs[0], dv.inputs[0])
        ex = nt.nodes.new("CompositorNodeMath"); ex.operation = "EXPONENT"
        nt.links.new(dv.outputs[0], ex.inputs[0])
        om = nt.nodes.new("CompositorNodeMath"); om.operation = "SUBTRACT"; om.inputs[0].default_value = 1.0
        nt.links.new(ex.outputs[0], om.inputs[1])
        sc2 = nt.nodes.new("CompositorNodeMath"); sc2.operation = "MULTIPLY"; sc2.inputs[1].default_value = 1 - t
        nt.links.new(om.outputs[0], sc2.inputs[0])
        hi = nt.nodes.new("CompositorNodeMath"); hi.operation = "ADD"; hi.inputs[1].default_value = t
        nt.links.new(sc2.outputs[0], hi.inputs[0])
        lo = nt.nodes.new("CompositorNodeMath"); lo.operation = "MINIMUM"; lo.inputs[1].default_value = t
        nt.links.new(sep.outputs[ch], lo.inputs[0])
        # x<t -> lo == x and mx == 0 -> hi == t; result = lo + hi - t
        a = nt.nodes.new("CompositorNodeMath"); a.operation = "ADD"
        nt.links.new(lo.outputs[0], a.inputs[0]); nt.links.new(hi.outputs[0], a.inputs[1])
        b = nt.nodes.new("CompositorNodeMath"); b.operation = "SUBTRACT"; b.inputs[1].default_value = t
        nt.links.new(a.outputs[0], b.inputs[0])
        nt.links.new(b.outputs[0], comb.inputs[ch])
    add = nt.nodes.new("CompositorNodeMixRGB"); add.blend_type = "ADD"
    nt.links.new(comb.outputs["Image"], add.inputs[1]); nt.links.new(rl.outputs["Emit"], add.inputs[2])
    out = nt.nodes.new("CompositorNodeComposite")
    nt.links.new(add.outputs["Image"], out.inputs["Image"])
    return sc


def world(u, hdri_strength=0.35, hdri_rot=0.0, bg=(0.030, 0.030, 0.033), bg_edge=(0.006, 0.006, 0.007)):
    """Reflections come from a studio HDRI (dimmed); the camera sees a soft dark vignette."""
    w = bpy.data.worlds.new("W"); bpy.context.scene.world = w
    w.use_nodes = True
    n, l = w.node_tree.nodes, w.node_tree.links
    n.clear()
    out = n.new("ShaderNodeOutputWorld")
    mix = n.new("ShaderNodeMixShader")
    lp = n.new("ShaderNodeLightPath")
    env_bg = n.new("ShaderNodeBackground"); env_bg.inputs["Strength"].default_value = hdri_strength
    tc = n.new("ShaderNodeTexCoord"); mp = n.new("ShaderNodeMapping")
    mp.inputs["Rotation"].default_value = (0, 0, math.radians(hdri_rot))
    env = n.new("ShaderNodeTexEnvironment")
    env.image = bpy.data.images.load(os.path.join(MODELS, "studio_small_09_4k.exr"))
    l.new(tc.outputs["Generated"], mp.inputs["Vector"]); l.new(mp.outputs["Vector"], env.inputs["Vector"])
    l.new(env.outputs["Color"], env_bg.inputs["Color"])
    # Camera background: radial vignette from window coordinates.
    cam_bg = n.new("ShaderNodeBackground")
    win = n.new("ShaderNodeTexCoord")
    m2 = n.new("ShaderNodeMapping"); m2.inputs["Location"].default_value = (-0.5, -0.56, 0)
    m2.inputs["Scale"].default_value = (1.0, H / W, 1)
    l.new(win.outputs["Window"], m2.inputs["Vector"])
    ln = n.new("ShaderNodeVectorMath"); ln.operation = "LENGTH"
    l.new(m2.outputs["Vector"], ln.inputs[0])
    ramp = n.new("ShaderNodeValToRGB")
    ramp.color_ramp.interpolation = "EASE"
    ramp.color_ramp.elements[0].position = 0.0; ramp.color_ramp.elements[0].color = (*bg, 1)
    ramp.color_ramp.elements[1].position = 0.75; ramp.color_ramp.elements[1].color = (*bg_edge, 1)
    l.new(ln.outputs["Value"], ramp.inputs["Fac"])
    l.new(ramp.outputs["Color"], cam_bg.inputs["Color"])
    l.new(lp.outputs["Is Camera Ray"], mix.inputs["Fac"])
    l.new(env_bg.outputs["Background"], mix.inputs[1]); l.new(cam_bg.outputs["Background"], mix.inputs[2])
    l.new(mix.outputs["Shader"], out.inputs["Surface"])


def area(name, loc, target, power, sx, sy, color=(1, 1, 1), u=1.0, spread=180, camera=False):
    d = bpy.data.lights.new(name, "AREA"); d.shape = "RECTANGLE"
    d.size, d.size_y = sx * u, sy * u
    d.energy = power * u * u
    d.color = color
    d.spread = math.radians(spread)
    o = bpy.data.objects.new(name, d); bpy.context.collection.objects.link(o)
    o.location = V(loc) * u
    o.rotation_euler = (V(target) * u - o.location).to_track_quat("-Z", "Y").to_euler()
    o.visible_camera = camera
    return o


def camera(loc, target, lens=85.0, fstop=None):
    """Scenes are modelled in centimetres but Blender reads them as metres, so the f-stop only
    softens the far floor and backdrop a little; the device and its screen stay sharp."""
    cd = bpy.data.cameras.new("Cam"); cd.lens = lens; cd.sensor_width = 36
    cd.clip_start = 0.1; cd.clip_end = 1e5
    c = bpy.data.objects.new("Cam", cd); bpy.context.collection.objects.link(c)
    c.location = V(loc)
    c.rotation_euler = (V(target) - c.location).to_track_quat("-Z", "Y").to_euler()
    if fstop:
        cd.dof.use_dof = True; cd.dof.focus_distance = (V(target) - c.location).length; cd.dof.aperture_fstop = fstop
    bpy.context.scene.camera = c
    return c


GLOW = float(arg("--glow", "2.5"))


def screen_material(path, name="Screen", sheen=0.006):
    """The app's pixels as emission, plus the faintest reflection of a matte (anti-glare) screen."""
    m = bpy.data.materials.new(name); m.use_nodes = True
    n, l = m.node_tree.nodes, m.node_tree.links
    n.clear()
    out = n.new("ShaderNodeOutputMaterial")
    tex = n.new("ShaderNodeTexImage"); tex.image = bpy.data.images.load(path)
    tex.interpolation = "Linear"; tex.extension = "EXTEND"
    em = n.new("ShaderNodeEmission")
    l.new(tex.outputs["Color"], em.inputs["Color"])
    # the camera sees the exact pixels (strength 1); every other ray sees a brighter screen, so it is
    # the light that falls on the keyboard, the bezel and the floor
    lp = n.new("ShaderNodeLightPath")
    st = n.new("ShaderNodeMapRange")
    st.inputs["From Min"].default_value = 0.0; st.inputs["From Max"].default_value = 1.0
    st.inputs["To Min"].default_value = GLOW; st.inputs["To Max"].default_value = 1.0
    l.new(lp.outputs["Is Camera Ray"], st.inputs["Value"])
    l.new(st.outputs["Result"], em.inputs["Strength"])
    gl = n.new("ShaderNodeBsdfGlossy"); gl.inputs["Roughness"].default_value = 0.02
    none = n.new("ShaderNodeEmission"); none.inputs["Strength"].default_value = 0.0
    glass = n.new("ShaderNodeMixShader"); glass.inputs["Fac"].default_value = sheen
    l.new(none.outputs[0], glass.inputs[1]); l.new(gl.outputs[0], glass.inputs[2])
    add = n.new("ShaderNodeAddShader")
    l.new(em.outputs[0], add.inputs[0]); l.new(glass.outputs[0], add.inputs[1])
    l.new(add.outputs[0], out.inputs["Surface"])
    return m


def principled(mat):
    if not mat or not mat.use_nodes:
        return None
    return next((x for x in mat.node_tree.nodes if x.type == "BSDF_PRINCIPLED"), None)


def import_model(path):
    before = set(bpy.data.objects)
    if path.endswith(".glb"):
        bpy.ops.import_scene.gltf(filepath=path)
    else:
        bpy.ops.wm.usd_import(filepath=path)
    objs = [o for o in bpy.data.objects if o not in before]
    root = bpy.data.objects.new("Root", None); bpy.context.collection.objects.link(root)
    for o in objs:
        if o.parent is None:
            o.parent = root
    return root, objs


def bbox(objs):
    bpy.context.view_layer.update()
    pts = [o.matrix_world @ V(c) for o in objs if o.type == "MESH" and not o.hide_render for c in o.bound_box]
    lo = V((min(p.x for p in pts), min(p.y for p in pts), min(p.z for p in pts)))
    hi = V((max(p.x for p in pts), max(p.y for p in pts), max(p.z for p in pts)))
    return lo, hi


def keep_branch(objs, keep_name, drop_name):
    def chain(o):
        c = []
        while o is not None:
            c.append(o); o = o.parent
        return c[::-1]
    a, b = chain(bpy.data.objects[keep_name]), chain(bpy.data.objects[drop_name])
    br = next(x for x, y in zip(a, b) if x != y)
    kept = []
    for o in objs:
        if br in chain(o):
            kept.append(o)
        else:
            o.hide_render = True; o.hide_viewport = True
    return kept


def recolor(objs, pred, color, metallic=None, rough=None):
    seen = set()
    for o in objs:
        if o.type != "MESH":
            continue
        for m in o.data.materials:
            b = principled(m)
            if not b or m.name in seen:
                continue
            seen.add(m.name)
            bc = b.inputs["Base Color"]
            if bc.is_linked:
                continue
            if pred(tuple(bc.default_value[:3]), b):
                bc.default_value = (*color, 1)
                if metallic is not None and not b.inputs["Metallic"].is_linked:
                    b.inputs["Metallic"].default_value = metallic
                if rough is not None:
                    for lk in list(b.inputs["Roughness"].links):
                        m.node_tree.links.remove(lk)
                    b.inputs["Roughness"].default_value = rough


def tint_textured(objs, sat=0.0, val=0.6, skip=()):
    seen = set()
    for o in objs:
        if o.type != "MESH" or o.name in skip:
            continue
        for m in o.data.materials:
            b = principled(m)
            if not b or m.name in seen:
                continue
            seen.add(m.name)
            bc = b.inputs["Base Color"]
            if not bc.is_linked:
                continue
            src = bc.links[0].from_socket
            hs = m.node_tree.nodes.new("ShaderNodeHueSaturation")
            hs.inputs["Saturation"].default_value = sat
            hs.inputs["Value"].default_value = val
            m.node_tree.links.new(src, hs.inputs["Color"])
            m.node_tree.links.new(hs.outputs["Color"], bc)


def glassify_black(objs, rough=0.06):
    """AR models ship pure-black rough materials for cover glass; make them glossy black glass."""
    seen = set()
    for o in objs:
        if o.type != "MESH":
            continue
        for m in o.data.materials:
            b = principled(m)
            if not b or m.name in seen:
                continue
            seen.add(m.name)
            bc = b.inputs["Base Color"]
            if bc.is_linked or b.inputs["Roughness"].is_linked:
                continue
            c = bc.default_value
            if max(c[:3]) < 0.012 and b.inputs["Roughness"].default_value > 0.9 and b.inputs["Metallic"].default_value < 0.1:
                bc.default_value = (0.004, 0.004, 0.005, 1)
                b.inputs["Roughness"].default_value = rough
                b.inputs["Coat Weight"].default_value = 1.0
                b.inputs["Coat Roughness"].default_value = 0.02


FRAME = (0.34, 0.335, 0.33)
TRIM = (0.02, 0.02, 0.022)


def render():
    sc = bpy.context.scene
    sc.render.filepath = OUT
    bpy.ops.render.render(write_still=True)
    print("RENDERED", OUT)


def iphone_model():
    """The iPhone 18 Pro Max of Apple's model, its metal titanium and its textured parts (the antenna bands among them) dark."""
    root, objs = import_model(os.path.join(MODELS, "iphone-18-pro.usdz"))
    objs = keep_branch(objs, "EHjrGDHNHzgNjtE", "EHjrGDHNHzgNjtE.001")
    reddish = lambda c, b: c[0] > c[1] * 1.4 and c[0] > 0.03
    recolor(objs, lambda c, b: reddish(c, b) and b.inputs["Metallic"].default_value >= 0.6,
            FRAME, metallic=1.0, rough=float(arg("--fr", "0.3")))
    recolor(objs, lambda c, b: reddish(c, b), TRIM)
    glassify_black(objs)
    tint_textured(objs, val=0.25, skip=("EHjrGDHNHzgNjtE",))
    scr = bpy.data.objects["EHjrGDHNHzgNjtE"]
    scr.data.materials.clear(); scr.data.materials.append(screen_material(SCREEN))
    return root, objs


def iphone_front():
    """The same phone seen straight on by an orthographic camera (so its proportions are the model's own), on
    transparency: still.fail's phone, which stands on the page's own ground."""
    sc = setup_scene()
    # its edge is all that is seen of its metal here, and the page under it may be black: titanium, over black glass
    root, objs = iphone_model()
    for o in objs:
        for m in (o.data.materials if o.type == "MESH" else []):
            b = principled(m)
            if b and b.inputs["Coat Weight"].default_value == 1.0:
                b.inputs["Base Color"].default_value = (0, 0, 0, 1)
                b.inputs["Coat Weight"].default_value = 0.0
                b.inputs["Specular IOR Level"].default_value = 0.0
    lo, hi = bbox(objs)
    root.location -= (lo + hi) / 2
    world(1, hdri_strength=float(arg("--hdri", "0.02")), hdri_rot=float(arg("--hrot", "120")))
    # only from the sides and from behind its edges: nothing the flat glass, seen straight on, could mirror
    k = float(arg("--k", "0.35"))
    area("SideL", (-40, -14, 0), (0, 0, 0), 5e4 * k, 10, 90, (1, 0.98, 0.96))
    area("SideR", (40, -14, 0), (0, 0, 0), 5e4 * k, 10, 90, (0.95, 0.97, 1))
    area("Over", (0, -6, 45), (0, 0, 0), 3e4 * k, 60, 6)
    area("Under", (0, -6, -45), (0, 0, 0), 1.5e4 * k, 60, 6)
    cam = camera((0, -100, 0), (0, 0, 0))
    cam.data.type = "ORTHO"
    cam.data.ortho_scale = max(hi.z - lo.z, (hi.x - lo.x) * H / W) * 1.012
    print("[render] body", round(hi.x - lo.x, 3), round(hi.z - lo.z, 3))
    sc.render.film_transparent = True
    sc.render.image_settings.color_mode = "RGBA"
    nt = sc.node_tree
    rl = next(n for n in nt.nodes if n.type == "R_LAYERS")
    out = next(n for n in nt.nodes if n.type == "COMPOSITE")
    alpha = nt.nodes.new("CompositorNodeSetAlpha"); alpha.mode = "REPLACE_ALPHA"
    nt.links.new(out.inputs["Image"].links[0].from_socket, alpha.inputs["Image"])
    nt.links.new(rl.outputs["Alpha"], alpha.inputs["Alpha"])
    nt.links.new(alpha.outputs["Image"], out.inputs["Image"])
    render()


iphone_front()
