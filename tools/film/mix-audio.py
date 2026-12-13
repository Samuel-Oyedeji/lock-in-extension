#!/usr/bin/env python3
"""Put the ambient sound bed under the fly-over and mux it onto the film.

One continuous texture, no beat, no whooshes, no hits. Takes are ElevenLabs
generations saved as tools/shots/film/audio/bed-<n>.mp3.

  python3 film/mix-audio.py --bed=2                       # -> dist/film/lock-in-flyover-bed-2.mp4
  python3 film/mix-audio.py --bed=2 --vo=vo/voice-A.mp3   # -> dist/film/lock-in-flyover-bed-2-voice-A.mp4
  python3 film/mix-audio.py --bed=2 --vo=vo/s3-take2.mp3 --groups=1,2,3,1 --video=lock-in-flyover-lockin.mp4

The voiceover is one take of the whole script. It is cut at its pauses into
phrases, and each group of phrases starts on its cue so the lines land on the
picture (script 3: 4 lines, the third is three short phrases spoken as one).
--cues overrides the start times; --groups how many phrases each line has.
"""
import subprocess, sys, os
import numpy as np

HERE = os.path.dirname(os.path.abspath(__file__))
TOOLS = os.path.dirname(HERE)
AUD = os.path.join(TOOLS, 'shots/film/audio')
DIST = os.path.join(TOOLS, '../dist/film')
SR, DUR = 48000, 14.5
N = int(SR * DUR)

args = dict(a[2:].split('=', 1) for a in sys.argv[1:] if a.startswith('--') and '=' in a)
BED = args.get('bed', '1')
VO = args.get('vo')
# The film to put the sound on, e.g. --video=lock-in-flyover-lockin.mp4 (the end title reads "Lock in.").
VIDEO = os.path.join(DIST, args.get('video', 'lock-in-flyover.mp4'))
VTAG = os.path.splitext(os.path.basename(VIDEO))[0].replace('lock-in-flyover', '')
# Line starts on the film: the hero, the dashboard, the lock screens, and the title typing on at 10.12s.
CUES = [float(c) for c in args.get('cues', '0.3,3.5,5.6,10.15').split(',')]
GROUPS = [int(g) for g in args.get('groups', '1,1,3,1').split(',')]
TAG = f'-{os.path.splitext(os.path.basename(VO))[0]}' if VO else ''
OUT = os.path.join(DIST, f'lock-in-flyover{VTAG}-bed-{BED}{TAG}.mp4')


def load(path):
    path = path if os.path.isabs(path) else os.path.join(AUD, path)
    raw = subprocess.run(['ffmpeg', '-v', 'error', '-i', path, '-ac', '2', '-ar', str(SR), '-f', 'f32le', '-'],
                         capture_output=True, check=True).stdout
    x = np.frombuffer(raw, np.float32).reshape(-1, 2)[:N]
    return np.pad(x, ((0, N - len(x)), (0, 0)))


def ramp(n, up=True):
    r = np.sin(np.linspace(0, np.pi / 2, n)) ** 2
    return r if up else r[::-1]


bed = load(f'bed-{BED}.mp3')
bed[:int(0.4 * SR)] *= ramp(int(0.4 * SR))[:, None]       # ease in from silence
bed[-int(1.2 * SR):] *= ramp(int(1.2 * SR), False)[:, None]  # settle to silence by 14.5s

def phrases(x):
    """Speech runs in a take, split at pauses longer than 0.18s: [(start, end)] in samples."""
    hop, win = SR // 100, SR // 40
    m = x.mean(1)
    db = 20 * np.log10(np.array([np.sqrt(np.mean(m[i:i + win] ** 2)) for i in range(0, len(m) - win, hop)]) + 1e-9)
    on = db > db.max() - 35
    runs, i = [], 0
    while i < len(on):
        if on[i]:
            j = i
            while j < len(on) and on[j]: j += 1
            if runs and i - runs[-1][1] < 18: runs[-1][1] = j
            else: runs.append([i, j])
            i = j
        else: i += 1
    return [(a * hop, b * hop + win) for a, b in runs if b - a > 8]


def rms(x):
    return np.sqrt(np.mean(x ** 2)) + 1e-9


if VO:
    take = load(VO)
    ph = phrases(take)
    if len(ph) != sum(GROUPS):
        sys.exit(f'{VO}: found {len(ph)} phrases, the script needs {sum(GROUPS)}: {[(a / SR, b / SR) for a, b in ph]}')
    vo, k, free = np.zeros_like(take), 0, 0.0
    for cue, g in zip(CUES, GROUPS):
        cue = max(cue, free + 0.2)   # a slow read pushes the next line back instead of overlapping it
        a, b = max(ph[k][0] - int(0.04 * SR), 0), min(ph[k + g - 1][1] + int(0.15 * SR), len(take))
        clip = take[a:b].copy()
        f = int(0.01 * SR); clip[:f] *= ramp(f)[:, None]; clip[-f:] *= ramp(f, False)[:, None]
        at = int(cue * SR); clip = clip[:N - at]
        vo[at:at + len(clip)] += clip
        print(f'line at {cue:5.2f}s  {(b - a) / SR:4.2f}s long, ends {cue + (b - a) / SR:5.2f}s')
        free = cue + (b - a) / SR
        k += g
    speech = vo[np.abs(vo).mean(1) > 1e-4]
    vo *= 0.1 / rms(speech)                                  # voice at about -20 dBFS while speaking
    bed *= 0.1 * 10 ** (-15 / 20) / rms(bed[int(SR):-int(2 * SR)])  # bed 15 dB under it
    env = np.convolve(np.abs(vo).mean(1), np.ones(SR // 5) / (SR // 5), 'same')
    duck = np.clip(env / (env.max() * 0.25), 0, 1)
    mix = bed * (1 - 0.35 * duck)[:, None] + vo                # and a little lower again under each line
else:
    mix = bed * 10 ** (-6 / 20)

raw = os.path.join(AUD, 'mix-raw.wav')
final = os.path.join(AUD, f'mix-bed-{BED}{TAG}.wav')
subprocess.run(['ffmpeg', '-v', 'error', '-y', '-f', 'f32le', '-ar', str(SR), '-ac', '2', '-i', '-', raw],
               input=mix.astype(np.float32).tobytes(), check=True)
# A quiet bed reads as atmosphere, not music: -18 LUFS alone; with a voice on top, -14 LUFS.
target = -14 if VO else -18
subprocess.run(['ffmpeg', '-v', 'error', '-y', '-i', raw, '-af', f'loudnorm=I={target}:TP=-1.5:LRA=11',
                '-ar', str(SR), final], check=True)
subprocess.run(['ffmpeg', '-v', 'error', '-y', '-i', VIDEO, '-i', final, '-map', '0:v', '-map', '1:a',
                '-c:v', 'copy', '-c:a', 'aac', '-b:a', '256k', '-shortest', '-movflags', '+faststart', OUT], check=True)
print('video →', os.path.abspath(OUT))
