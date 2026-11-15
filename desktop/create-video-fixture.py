"""Generate only the desktop harness's synthetic 2s H.264/AAC input."""
from pathlib import Path
import subprocess
import imageio_ffmpeg

folder = Path(__file__).resolve().parent / 'test-results'
folder.mkdir(exist_ok=True)
ffmpeg = imageio_ffmpeg.get_ffmpeg_exe()
command = [ffmpeg, '-hide_banner', '-loglevel', 'error', '-y',
           '-f', 'lavfi', '-i', 'testsrc2=size=320x240:rate=12',
           '-f', 'lavfi', '-i', 'sine=frequency=440:sample_rate=48000',
           '-t', '2', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-c:a', 'aac',
           '-metadata', 'creation_time=2024-03-04T05:06:07Z',
           str(folder / 'video-input.mp4')]
subprocess.run(command, check=True)
print(ffmpeg)
