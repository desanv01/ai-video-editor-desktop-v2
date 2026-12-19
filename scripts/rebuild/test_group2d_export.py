"""Fresh full-duration export regression. Uses a speech MP4 supplied by the harness, never an installed project."""
import asyncio
import hashlib
import json
import os
import subprocess
import sys
import time
from pathlib import Path

import numpy as np

root = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(root/'backend/app'))
where = Path(sys.argv[1]).resolve()
ff = Path(sys.argv[2])
count = int(sys.argv[3])
profile = where / ('long-%s' % count)
profile.mkdir(exist_ok=True)
os.environ['RUNTIME_PROFILE'] = 'desktop-native'
from desktop_native.paths import NativeDesktopPaths
paths = NativeDesktopPaths.from_environment(data_root=profile)
paths.ensure_directories()
os.environ.update(paths.settings_environment())
from services.native_semantic_compositor import render_semantic_plan_with_ffmpeg
from config import settings
settings.FFMPEG_BINARY_PATH = str(ff/'ffmpeg.exe')
settings.FFPROBE_BINARY_PATH = str(ff/'ffprobe.exe')

src = where/os.environ.get('AIVORA_LONG_FIXTURE','fresh.mp4')
total, original = {131:(1694,1794), 437:(4997,5464), 6:(15,21)}[count]
out = profile/'result.mp4'
scenes = []
for i in range(count):
    a, b = round(total*i/count), round(total*(i+1)/count)
    start = a + int((original-total)*i/count)
    scenes.append(dict(id=f'scene-{i}', slide_id=f'slide-{i%3}', layout=('full_camera_source','picture_in_picture','side_by_side')[i%3],
                       duration_seconds=b-a, source_start_time=start, source_end_time=start+b-a, start_time=a, end_time=b))
plan = {'scenes':scenes, 'timeline':dict(duration_seconds=total,scene_count=count),
        'slides':[dict(id=f'slide-{i}',title=f'Lecture slide {i+1}',body='Compare the two examples and check the green square.') for i in range(3)]}
clock = time.monotonic()
last = -1
def progress(value, message):
    global last
    if value < last-.0001:
        raise RuntimeError(f'progress decreased {value} from {last}')
    if value-last > .048 or value>=.99:
        print(round(time.monotonic()-clock,1),round(value*100,2),message,flush=True)
    last = max(last, value) if value >= .99 or value - last > .048 else last
w,h,fps = (1920,1080,30) if count==6 else (640,360,12)
asyncio.run(render_semantic_plan_with_ffmpeg(render_plan=plan,source_video_path=str(src),
    output_path=str(out),work_dir=str(paths.temp),output_width=w,output_height=h,fps=fps,
    video_bitrate='650k' if count!=6 else '4M',audio_bitrate='128k',progress_callback=progress))
meta=json.loads(subprocess.check_output([ff/'ffprobe.exe','-v','error','-show_entries','stream=codec_name,duration,nb_frames,width,height:format=duration','-of','json',out]))
print(meta,flush=True)
assert {s['codec_name'] for s in meta['streams']}=={'h264','aac'}
assert all(abs(float(s['duration'])-total)<.15 for s in meta['streams'])
assert abs(float(meta['format']['duration'])-total)<.15
for i in sorted({0,1,2,count//2,count-1}):
    ts = scenes[i]['start_time']+.5
    def grab(*flags):
        return subprocess.check_output([ff/'ffmpeg.exe','-v','error','-ss',str(ts),'-i',out,*flags,'-'])
    pixels=np.frombuffer(grab('-frames:v','1','-vf','scale=160:90','-pix_fmt','gray','-f','rawvideo'),dtype=np.uint8)
    signal=np.frombuffer(grab('-t','1.3','-vn','-ac','1','-ar','16000','-f','s16le'),dtype=np.int16)
    print('sample',i,ts,round(pixels.mean()),round(pixels.std()),np.max(np.abs(signal)),flush=True)
    assert pixels.std()>5 and pixels.mean()>15 and np.max(np.abs(signal))>50
subprocess.run([ff/'ffmpeg.exe','-loglevel','error','-xerror','-threads','3','-i',out,'-f','null','-'],check=True)
print('PASS', count,total,round(time.monotonic()-clock,1),hashlib.file_digest(out.open('rb'),'sha256').hexdigest())
