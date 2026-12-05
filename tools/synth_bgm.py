"""Synthesize royalty-free placeholder BGM beds for the niche presets.

Usage: python tools/synth_bgm.py <out_dir>
Writes bgm_us_thriller_bed.wav, bgm_ph_kababalaghan_bed.wav, bgm_ph_teleserye_bed.wav
(90 s each). Convert to mp3 with ffmpeg. Everything is generated from sine waves and
noise, so there is no license issue. Replace with real tracks when you have them.
"""
import sys, os, wave
import numpy as np

SR = 44100
DUR = 90.0
t = np.arange(int(SR * DUR)) / SR
rng = np.random.default_rng(7)


def hz(m):
    return 440 * 2 ** ((m - 69) / 12)


def lowpass(x, cutoff):
    # one-pole low-pass, good enough for soft noise beds
    a = np.exp(-2 * np.pi * cutoff / SR)
    y = np.empty_like(x)
    acc = 0.0
    for i in range(len(x)):
        acc = (1 - a) * x[i] + a * acc
        y[i] = acc
    return y


def tone(f, tt, bright=0.25):
    return np.sin(2 * np.pi * f * tt) + bright * np.sin(2 * np.pi * 2 * f * tt) + 0.1 * np.sin(2 * np.pi * f * 1.004 * tt)


def bell(out, start, note, amp, decay=1.6, length=4.0):
    m = (t >= start) & (t < start + length)
    bt = t[m] - start
    f = hz(note)
    out[m] += amp * np.exp(-bt * decay) * (np.sin(2 * np.pi * f * bt) + 0.5 * np.sin(2 * np.pi * f * 2.76 * bt) + 0.25 * np.sin(2 * np.pi * f * 5.4 * bt))


def finish(out, path):
    fade = np.minimum(1, t / 2.0) * np.minimum(1, (DUR - t) / 3.0)
    out = out * fade
    out /= np.max(np.abs(out)) * 1.3
    d = int(0.014 * SR)
    left, right = out, np.concatenate([np.zeros(d), out[:-d]])
    pcm = (np.stack([left, right], 1) * 32767).astype(np.int16)
    w = wave.open(path, 'wb')
    w.setnchannels(2); w.setsampwidth(2); w.setframerate(SR)
    w.writeframes(pcm.tobytes()); w.close()


def us_thriller():
    # D minor drone, heartbeat sub pulse (~68 bpm), ticking clock, dark filtered noise
    out = np.zeros_like(t)
    swell = 0.6 + 0.4 * np.sin(2 * np.pi * t / 22)
    for n, v in [(38, 0.22), (45, 0.12), (50, 0.08), (51, 0.025)]:
        out += v * swell * tone(hz(n), t, 0.15)
    beat = 60 / 68
    for k in range(int(DUR / beat)):
        for off, amp in [(0.0, 0.5), (0.22, 0.32)]:
            s = k * beat + off
            m = (t >= s) & (t < s + 0.35)
            bt = t[m] - s
            out[m] += amp * np.exp(-bt * 14) * np.sin(2 * np.pi * (55 - 20 * bt) * bt)
    for k in range(int(DUR)):
        s = k + 0.5
        m = (t >= s) & (t < s + 0.03)
        out[m] += 0.05 * rng.standard_normal(m.sum())
    out += 0.05 * lowpass(rng.standard_normal(len(t)), 300)
    return out


def ph_kababalaghan():
    # Dissonant low drone (minor 2nd), slow bell tolls, wind
    out = np.zeros_like(t)
    wob = 1 + 0.15 * np.sin(2 * np.pi * t / 9)
    for n, v in [(36, 0.2), (37, 0.12), (43, 0.08), (48, 0.05)]:
        out += v * wob * tone(hz(n), t, 0.2)
    for k, s in enumerate(np.arange(3.0, DUR - 5, 9.0)):
        bell(out, s, [60, 61, 55][k % 3], 0.22, decay=0.7, length=8.0)
    wind = lowpass(rng.standard_normal(len(t)), 500)
    out += 0.12 * wind * (0.5 + 0.5 * np.sin(2 * np.pi * t / 13) ** 2)
    return out


def ph_teleserye():
    # Slow minor ballad: Am - F - C - G pad with soft piano-like arpeggio
    out = np.zeros_like(t)
    chords = [[45, 57, 60, 64], [41, 57, 60, 65], [48, 55, 60, 64], [43, 55, 59, 62]]
    seg = 4.0
    for i, s in enumerate(np.arange(0, DUR, seg)):
        ch = chords[i % 4]
        e = s + seg + 1.0
        m = (t >= s) & (t < e)
        tt = t[m] - s
        env = np.minimum(1, tt / 1.0) * np.minimum(1, np.maximum(0, (e - s - tt)) / 1.0)
        for n in ch:
            out[m] += (0.14 if n < 50 else 0.07) * env * tone(hz(n), tt, 0.2) * (1 + 0.06 * np.sin(2 * np.pi * 5 * tt))
        for k, n in enumerate([ch[1] + 12, ch[2] + 12, ch[3] + 12, ch[2] + 12]):
            bell(out, s + k * 1.0, n, 0.06, decay=2.5, length=2.5)
    return out


def main():
    out_dir = sys.argv[1] if len(sys.argv) > 1 else '.'
    os.makedirs(out_dir, exist_ok=True)
    for name, fn in [('us_thriller', us_thriller), ('ph_kababalaghan', ph_kababalaghan), ('ph_teleserye', ph_teleserye)]:
        path = os.path.join(out_dir, f'bgm_{name}_bed.wav')
        finish(fn(), path)
        print(path)


if __name__ == '__main__':
    main()
