"""ホーム画面用のループ動画の連番画像を、castle_field_diorama.blend から描く（CPU / bpy モジュール版）。
作り方・動画への変換は render_home_loop.md。
  python render_home_loop.py <blend> <出力フォルダ> <camera名> <frames> <w> <h> <samples> [開始コマ 終了コマ]
  環境変数 LOOP_FIT：縦画面は VERTICAL（既定）、横画面は AUTO
カメラを正弦波でゆっくり揺らす（最初と最後が同じ位置になり、継ぎ目なくループする）。"""
import sys, math
import bpy
from mathutils import Vector

blend, outdir, camname, frames, w, h, samples = sys.argv[1:8]
frames, w, h, samples = int(frames), int(w), int(h), int(samples)
lo = int(sys.argv[8]) if len(sys.argv) > 8 else 0
hi = int(sys.argv[9]) if len(sys.argv) > 9 else frames - 1

bpy.ops.wm.open_mainfile(filepath=blend)
scene = bpy.context.scene
cam = bpy.data.objects[camname]
import os
cam.data.sensor_fit = os.environ.get('LOOP_FIT', 'VERTICAL')  # 縦画面は VERTICAL（既存の 9:16 と同じ）、横画面は AUTO
scene.camera = cam
scene.render.engine = 'CYCLES'
scene.cycles.device = 'CPU'
scene.cycles.samples = samples
scene.cycles.use_denoising = True
try: scene.cycles.denoiser = 'OPENIMAGEDENOISE'
except Exception: pass
scene.render.resolution_x, scene.render.resolution_y, scene.render.resolution_percentage = w, h, 100
scene.render.image_settings.file_format = 'PNG'
scene.render.threads_mode = 'AUTO'

base_loc = cam.location.copy()
base_rot = cam.rotation_euler.copy()
# 注視点（カメラの向きの先）を保ったまま、横にゆっくり揺れ・少し上下する
fwd = cam.matrix_world.to_quaternion() @ Vector((0, 0, -1))
right = cam.matrix_world.to_quaternion() @ Vector((1, 0, 0))
dist = 16.0
target = base_loc + fwd * dist

for f in range(lo, hi + 1):
    t = 2 * math.pi * f / frames
    cam.location = base_loc + right * (math.sin(t) * 1.1) + Vector((0, 0, math.sin(t * 2) * 0.25))
    d = (target - cam.location).normalized()
    cam.rotation_euler = d.to_track_quat('-Z', 'Y').to_euler()
    scene.render.filepath = f"{outdir}/f_{f:03d}.png"
    bpy.ops.render.render(write_still=True)
    print("FRAME", f, flush=True)
