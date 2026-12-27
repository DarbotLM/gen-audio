"""Use the retained inverse-HDR cells and the measured band envelope for voice previews."""
from __future__ import annotations

import numpy as np


def shape_voice(amplitudes, edges, cube, rate, hop):
    """Attenuate steady background and mud; retain bands marked salient by the cube."""
    bands = np.sqrt(edges[:-1] * edges[1:])
    columns = (np.arange(len(amplitudes)) + .5) * hop / rate
    nf, nt = cube["cube_shape_f_t"]
    weights = {"signal": .25, "tonality": .25, "confidence": .35, "quality": .15}
    support = np.zeros((nt, nf))
    for name, weight in weights.items():
        plane = np.zeros_like(support)
        for cell in cube["points_preview"]:
            if cell["layer"] == name:
                t, f = round(cell["t"] * (nt - 1)), round(cell["f"] * (nf - 1))
                plane[t, f] = max(plane[t, f], cell["v"])
        support += weight * plane
    bin_hz = rate / cube["n_fft"] * cube["downsample_sf_st"][0]
    t = np.clip(columns / cube["bin_seconds"] - .5, 0, nt - 1)
    f = np.clip(bands / bin_hz - .5, 0, nf - 1)
    by_band = np.stack([np.interp(f, np.arange(nf), row) for row in support])
    lo = t.astype(int)
    protection = by_band[lo] + (t - lo)[:, None] * (by_band[np.minimum(lo + 1, nt - 1)] - by_band[lo])
    # Sparse cells are positive evidence. The PNG supplies the envelope between them.
    pad = np.pad(amplitudes, ((10, 10), (0, 0)), mode="edge")
    floor = np.percentile(np.lib.stride_tricks.sliding_window_view(pad, 21, axis=0), 15, axis=-1)
    power_ratio = (floor / np.maximum(amplitudes, 1e-9)) ** 2
    attenuation = np.sqrt(np.maximum(.09, 1 - 1.25 * power_ratio))
    attenuation += (1 - attenuation) * protection
    # Soft expansion in gaps preserves unvoiced edges. Boost consonant presence gently.
    energy = np.sqrt(np.sum(amplitudes**2 * np.diff(edges), axis=1))
    relative = 20 * np.log10(np.maximum(energy, 1e-10) / max(np.percentile(energy, 90), 1e-10))
    gate = 10 ** (np.clip((relative + 16) * .75, -15, 0) / 20)
    eq_db = np.interp(np.log(bands), np.log([60, 100, 220, 400, 800, 1800, 3200, 4800, 8000]),
                      [-10, -4, -5.5, -4, 0, 5.5, 6, 2, -4])
    return amplitudes * attenuation * gate[:, None] * 10 ** (eq_db / 20)


def voiced_excitation(amplitudes, edges, rate, hop, samples):
    """Derive a continuous excitation only where the strip resolves a harmonic comb."""
    bands = np.sqrt(edges[:-1] * edges[1:])
    candidates = np.geomspace(75, 330, 70)
    db = 20 * np.log10(np.maximum(amplitudes, 1e-5))
    scores = np.zeros((len(db), len(candidates)))
    for harmonic, weight in [(1, .25), (2, .35), (3, .25), (4, .15)]:
        for offset, scale in [(0, 1), (-.45, -.5), (.45, -.5)]:
            pos = np.interp(candidates * (harmonic + offset), bands, np.arange(len(bands)))
            left = pos.astype(int)
            interp = db[:, left] + (pos - left) * (db[:, np.minimum(left + 1, len(bands) - 1)] - db[:, left])
            scores += weight * scale * interp
    choice = scores.argmax(axis=1)
    contrast = scores[np.arange(len(db)), choice]
    mix = np.clip((contrast - 2) / 10, 0, .75)
    # Suppress periodic synthesis on fricatives and weak/empty columns.
    low = amplitudes[:, (bands >= 80) & (bands <= 1200)].max(axis=1)
    high = amplitudes[:, bands >= 1800].max(axis=1)
    mix *= np.clip((low - high) / np.maximum(low, 1e-9), 0, 1)
    mix *= np.clip((20 * np.log10(np.maximum(low, 1e-9)) + 52) / 18, 0, 1)
    centers = (np.arange(len(db)) + .5) * hop
    phase = np.cumsum(np.interp(np.arange(samples), centers, candidates[choice]) / rate)
    wraps = np.flatnonzero(np.diff(np.floor(phase)) > 0) + 1
    pulses = np.zeros(samples, dtype=np.float32)
    # Fractional placement avoids high-frequency jitter when the period is non-integral.
    wraps = wraps[wraps < samples - 1]
    frac = (phase[wraps] % 1) / (phase[wraps] - phase[wraps - 1])
    pulses[wraps - 1] += frac
    pulses[wraps] += 1 - frac
    return pulses, mix
