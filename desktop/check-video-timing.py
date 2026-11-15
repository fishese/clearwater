"""Compare decoded timestamps for the synthetic desktop video-smoke output.

Uses the same imageio-ffmpeg dependency as editor/scripts/create-video-fixtures.py.
This checks decoded timestamps/durations, not perceptual lip sync or long-run drift.
"""
from pathlib import Path
import json
import re
import subprocess
import os
import imageio_ffmpeg

root = Path(__file__).resolve().parent
prefix = os.environ.get('CW_VIDEO_REPORT_PREFIX', 'video')
assert re.fullmatch(r'[a-zA-Z0-9-]+', prefix)
report = json.loads((root / f'test-results/{prefix}.json').read_text())
ffmpeg = imageio_ffmpeg.get_ffmpeg_exe()

def inspect(filename):
    streams = {}
    for kind, selector, filter_name in [('video', '0:v:0', 'showinfo'), ('audio', '0:a:0', 'ashowinfo')]:
        command = [ffmpeg, '-hide_banner', '-i', filename, '-map', selector,
                   '-vf' if kind == 'video' else '-af', filter_name, '-f', 'null', '-']
        output = subprocess.run(command, capture_output=True, text=True, check=True).stderr
        creation = re.search(r'creation_time\s*:\s*(\S+)', output)
        if creation:
            streams['creationTime'] = creation[1]
        lines = [line for line in output.splitlines() if f'Parsed_{filter_name}' in line and re.search(r'\bn:\s*\d+', line)]
        timestamps = [float(re.search(r'\bpts_time:([-\d.e+]+)', line)[1]) for line in lines]
        if not timestamps:
            raise AssertionError(f'No decoded {kind} timestamps')
        if kind == 'video':
            durations = [float(re.search(r'\bduration_time:([-\d.e+]+)', line)[1]) for line in lines]
        else:
            durations = [int(re.search(r'nb_samples:(\d+)', line)[1]) / int(re.search(r'\brate:(\d+)', line)[1]) for line in lines]
        streams[kind] = {'timestamps': timestamps, 'count': len(timestamps),
                         'first': timestamps[0], 'last': timestamps[-1],
                         'decodedEnd': timestamps[-1] + durations[-1]}
    streams['decodedAudioMinusVideoEndSeconds'] = streams['audio']['decodedEnd'] - streams['video']['decodedEnd']
    return streams

source, result = inspect(report['fixture']), inspect(report['output'])
assert source.get('creationTime') == result.get('creationTime') == '2024-03-04T05:06:07.000000Z'
comparisons = {}
for kind in ['video', 'audio']:
    assert source[kind]['count'] == result[kind]['count'], f'{kind} decoded count changed'
    drift = max(abs(a-b) for a, b in zip(source[kind]['timestamps'], result[kind]['timestamps']))
    comparisons[kind + 'MaxTimestampDifferenceSeconds'] = drift
    assert drift <= 0.00001, f'{kind} timestamps differ by {drift}'
comparisons['audioMinusVideoEndDifferenceSeconds'] = result['decodedAudioMinusVideoEndSeconds'] - source['decodedAudioMinusVideoEndSeconds']
assert abs(comparisons['audioMinusVideoEndDifferenceSeconds']) <= 0.00001
timing = {'source': source, 'output': result, 'comparison': comparisons,
          'note': 'Decoded timestamp parity on a synthetic sine/test-pattern fixture. AAC decoded padding is included. No perceptual sync or general long-run drift claim.'}
(root / f'test-results/{prefix}-timing.json').write_text(json.dumps(timing, indent=2))
print(json.dumps({'pass': True, 'comparison': comparisons, 'outputDecodedAudioMinusVideoEndSeconds': result['decodedAudioMinusVideoEndSeconds']}, indent=2))
