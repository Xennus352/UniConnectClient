"""
University of Computer Studies (Taungoo) — 3D Crest Generator (Full GPU + 4K Exact-Match Texture)

Usage (once Blender is installed):
  blender --background --python scripts/blender-ucst-3d-crest.py

Outputs:
  - public/models/ucst-crest-3d.glb          (WebGL-ready 3D medallion with packed 4K PBR texture)
  - public/models/ucst-crest-4k-albedo.png   (4096x4096 exact-match BaseColor texture)
  - public/models/ucst-crest-4k-preview.png  (4K Cycles GPU studio render on NVIDIA RTX)
"""

import os
import math
import bpy

ROOT_DIR = os.path.abspath(os.path.join(os.path.dirname(__file__), ".."))
SOURCE_CREST = os.path.join(ROOT_DIR, "public", "icon.png")
OUT_DIR = os.path.join(ROOT_DIR, "public", "models")
os.makedirs(OUT_DIR, exist_ok=True)


def configure_full_gpu():
    scene = bpy.context.scene
    scene.render.engine = "CYCLES"
    scene.cycles.device = "GPU"
    scene.cycles.samples = 128
    scene.cycles.use_denoising = True

    prefs = bpy.context.preferences.addons["cycles"].preferences
    for backend in ("OPTIX", "CUDA", "HIP", "ONEAPI"):
        try:
            prefs.compute_device_type = backend
            prefs.get_devices()
            gpu_found = False
            for d in prefs.devices:
                if d.type != "CPU":
                    d.use = True
                    gpu_found = True
                    print(f"[GPU] Enabled {backend}: {d.name}")
                else:
                    d.use = False
            if gpu_found:
                return
        except Exception:
            continue
    print("[GPU] Warning: No Cycles GPU backend active; falling back to CPU.")


def build_4k_exact_texture():
    img = bpy.data.images.load(SOURCE_CREST, check_existing=True)
    orig_w, orig_h = img.size[0], img.size[1]
    # Upscale to 4K long edge while preserving exact aspect ratio of official crest
    if orig_h >= orig_w:
        new_h = 4096
        new_w = max(1, round(4096 * (orig_w / orig_h)))
    else:
        new_w = 4096
        new_h = max(1, round(4096 * (orig_h / orig_w)))
    img.scale(new_w, new_h)
    out_4k = os.path.join(OUT_DIR, "ucst-crest-4k-albedo.png")
    img.filepath_raw = out_4k
    img.file_format = "PNG"
    img.save()
    img.pack()
    return img, new_w / new_h


def build_3d_crest_medallion():
    bpy.ops.wm.read_factory_settings(use_empty=True)
    configure_full_gpu()
    crest_img, crest_aspect = build_4k_exact_texture()

    # 1. Sculpted Liquid-Glass + Gold-Rim 3D Medallion Base
    bpy.ops.mesh.primitive_cylinder_add(vertices=128, radius=1.0, depth=0.14, location=(0, 0, 0))
    medallion = bpy.context.active_object
    medallion.name = "UCST_Crest_Medallion"
    bpy.ops.object.shade_smooth()

    bevel = medallion.modifiers.new(name="Bevel", type="BEVEL")
    bevel.width = 0.035
    bevel.segments = 6

    # 2. Gold Metallic Outer Bezel Ring
    bpy.ops.mesh.primitive_torus_add(
        major_segments=128,
        minor_segments=32,
        major_radius=1.02,
        minor_radius=0.045,
        location=(0, 0, 0),
    )
    bezel = bpy.context.active_object
    bezel.name = "UCST_Gold_Bezel"
    bpy.ops.object.shade_smooth()

    gold_mat = bpy.data.materials.new("UCST_Gold_Material")
    gold_mat.use_nodes = True
    bsdf = gold_mat.node_tree.nodes["Principled BSDF"]
    bsdf.inputs["Base Color"].default_value = (0.92, 0.70, 0.08, 1.0)
    bsdf.inputs["Metallic"].default_value = 0.96
    bsdf.inputs["Roughness"].default_value = 0.18
    bezel.data.materials.append(gold_mat)

    # 3. Raised 3D Front Relief Plate with Exact-Match 4K PBR Crest Texture (exact aspect ratio)
    bpy.ops.mesh.primitive_plane_add(size=1.56, location=(0, 0, 0.076))
    plate = bpy.context.active_object
    plate.name = "UCST_Crest_4K_Relief"
    plate.scale = (crest_aspect, 1.0, 1.0)
    bpy.ops.object.transform_apply(scale=True)

    subsurf = plate.modifiers.new(name="Subsurf", type="SUBSURF")
    subsurf.subdivision_type = "SIMPLE"
    subsurf.levels = 5
    subsurf.render_levels = 6

    # 4K Exact-Match PBR Material (Albedo + Gold Metallic Mask + Relief Bump)
    crest_mat = bpy.data.materials.new("UCST_Crest_4K_PBR")
    crest_mat.use_nodes = True
    nt = crest_mat.node_tree
    nodes = nt.nodes
    links = nt.links

    out_node = nodes["Material Output"]
    p_bsdf = nodes["Principled BSDF"]
    p_bsdf.inputs["Roughness"].default_value = 0.22
    if "Coat Weight" in p_bsdf.inputs:
        p_bsdf.inputs["Coat Weight"].default_value = 0.65
        p_bsdf.inputs["Coat Roughness"].default_value = 0.08

    tex_node = nodes.new("ShaderNodeTexImage")
    tex_node.image = crest_img
    tex_node.extension = "CLIP"

    # Relief bump from luminance of the exact crest artwork
    bump = nodes.new("ShaderNodeBump")
    bump.inputs["Strength"].default_value = 0.35
    bump.inputs["Distance"].default_value = 0.015

    links.new(tex_node.outputs["Color"], p_bsdf.inputs["Base Color"])
    links.new(tex_node.outputs["Alpha"], p_bsdf.inputs["Alpha"])
    links.new(tex_node.outputs["Color"], bump.inputs["Height"])
    links.new(bump.outputs["Normal"], p_bsdf.inputs["Normal"])
    links.new(p_bsdf.outputs["BSDF"], out_node.inputs["Surface"])

    plate.data.materials.append(crest_mat)

    # Dark Sapphire Glass Body Material for the Medallion
    glass_mat = bpy.data.materials.new("UCST_Sapphire_Glass")
    glass_mat.use_nodes = True
    g_bsdf = glass_mat.node_tree.nodes["Principled BSDF"]
    g_bsdf.inputs["Base Color"].default_value = (0.02, 0.10, 0.24, 1.0)
    g_bsdf.inputs["Metallic"].default_value = 0.15
    g_bsdf.inputs["Roughness"].default_value = 0.10
    if "Coat Weight" in g_bsdf.inputs:
        g_bsdf.inputs["Coat Weight"].default_value = 1.0
    medallion.data.materials.append(glass_mat)

    # Studio 3-Point Rim Lighting + Front-Elevated Hero Camera
    bpy.ops.object.light_add(type="AREA", location=(2.2, -1.8, 3.6))
    key = bpy.context.active_object
    key.data.energy = 420
    key.data.size = 2.8
    key.rotation_euler = (math.radians(32), math.radians(28), 0)

    bpy.ops.object.light_add(type="AREA", location=(-2.4, 1.6, 2.8))
    rim = bpy.context.active_object
    rim.data.energy = 300
    rim.data.color = (0.22, 0.74, 0.98)
    rim.data.size = 3.0
    rim.rotation_euler = (math.radians(-30), math.radians(-35), 0)

    bpy.ops.object.light_add(type="AREA", location=(0.0, -2.5, 2.2))
    fill = bpy.context.active_object
    fill.data.energy = 160
    fill.data.color = (1.0, 0.94, 0.82)
    fill.data.size = 3.2
    fill.rotation_euler = (math.radians(48), 0, 0)

    # Slight 3D heroic tilt so bevel, gold rim, and relief catch specular reflections
    bpy.ops.object.camera_add(location=(0.28, -0.62, 3.25), rotation=(math.radians(11), math.radians(5), 0))
    cam = bpy.context.active_object
    cam.data.lens = 52
    bpy.context.scene.camera = cam

    # Export WebGL-ready GLB with packed 4K texture
    glb_path = os.path.join(OUT_DIR, "ucst-crest-3d.glb")
    bpy.ops.export_scene.gltf(
        filepath=glb_path,
        export_format="GLB",
        export_materials="EXPORT",
        export_image_format="AUTO",
    )
    print(f"[EXPORT] Saved 3D GLB: {glb_path}")

    # Render 4K transparent studio PNG on RTX GPU
    scene = bpy.context.scene
    scene.render.resolution_x = 2048
    scene.render.resolution_y = 2048
    scene.render.film_transparent = True
    scene.render.filepath = os.path.join(OUT_DIR, "ucst-crest-4k-preview.png")
    bpy.ops.render.render(write_still=True)
    print(f"[RENDER] Saved 3D Crest Studio Render: {scene.render.filepath}")


if __name__ == "__main__":
    build_3d_crest_medallion()
