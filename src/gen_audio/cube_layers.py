"""Eight-layer inverse-HDR "bitdot" cube for Library clips.

This is the generator behind every shipped Library cube JSON. It replaces
the one-off ``make_library_cube.py`` and ``make_optimus_*`` generators, which
each kept their own WAV reader, STFT and layer formulas.

Revision 5 (``LIBRARY_REVISION``, ``LAYER_METHOD`` ``library_r5``) is the
precision-calibrated eight-layer method for Library clips (log-Nyquist timbre,
log-F0 ``65–450 Hz`` pitch depth, temporal-mean / active-mean downsampling,
time-stratified previews, and active-domain stats): the same ``LIBRARY_PARAMS``
for every WAV, no per-clip overrides. Revision 4 (``library_r4``) and Revision 3
(``library_r3``) remain selectable for backward compatibility. Each cube JSON
records ``source_sha256`` (sha256 of the
WAV bytes) and ``provenance``: ``generator`` (this file's repo path),
``generator_sha256`` (sha256 of this file's bytes with CRLF normalized to LF,
:func:`generator_sha256`), ``layer_method`` and ``params``. Those bytes are
the cube asset's identity (its uid hashes the cube JSON), so identity comes
from what the generator says, not from git history: a commit that changes
this file needs a regen, and a rebase, squash or CRLF checkout does not
(tests/test_cube_layers.py fails with "regenerate cubes" on a mismatch, and
build_assets checks it too). No commit SHA is written here. The commit that
holds these bytes is information only; ``cube_revision.py manifest
--record-generator-commit`` writes it to the manifest cube block after the
regen is committed, and build_assets copies it into the cube envelope's
unhashed provenance (docs/ASSET_OBJECT_MODEL.md, "Cube identity").

Method:

- STFT: Hann window, ``n_fft`` 1024, ``hop`` 256, reflect padding.
- Layers, each in [0, 1] and the shape of the magnitude spectrogram:
  ``signal`` (percentile-stretched log magnitude, power 0.65),
  ``tonality`` (1 - spectral flatness blended with local peakiness),
  ``confidence`` (log SNR over a 20th-percentile noise floor) and
  ``quality`` (formant/clarity/mud balance weighted by speech band).
- Block-average downsample to at most ``max_f`` x ``max_t`` bins.
- Library preview: the ``per_layer`` strongest points per layer above
  ``thresh``, t and f normalized by bin / (n - 1), z = layer index / (layer count - 1),
  v min-max scaled within the selected points.
- ``inv_hdr`` is the repo's one definition, ``rms / peak`` of the WAV
  (``gen_audio.cube_revision.measure``; ARCHITECTURE.md, cube_revision.py).
  The cube JSON's ``inv_hdr_ppm`` identity field derives from it.
- ``layer_score`` = 0.35 signal + 0.25 tonality + 0.20 confidence + 0.20
  quality (layer means over the full-resolution layers). Revisions 1 and 2
  stored this composite under ``inv_hdr``; it is not rms/peak, so it has its
  own key.

Scrub mapping: ``bin_seconds`` = ``downsample_sf_st[1] * hop / sample_rate``;
the cube covers ``cube_shape_f_t[1] * bin_seconds`` seconds of the WAV.
"""

from __future__ import annotations

from dataclasses import asdict, dataclass
from pathlib import Path

import numpy as np

from gen_audio.cube_revision import measure
from gen_audio.library_manifest import normalized_sha256

LEGACY_LAYERS = ("signal", "tonality", "confidence", "quality")
LIBRARY_LAYER_NAMES = ("signal", "timbre", "tonality", "confidence", "quality", "pitch", "pace", "volume")
LIBRARY_LAYER_COLORS = (
    (0.15, 0.55, 1.0),
    (0.85, 0.62, 1.0),
    (0.2, 0.9, 0.35),
    (1.0, 0.75, 0.1),
    (0.95, 0.25, 0.55),
    (0.24, 0.9, 0.96),
    (1.0, 0.42, 0.16),
    (0.83, 0.91, 0.35),
)
LIBRARY_LEGEND = dict(zip(LIBRARY_LAYER_NAMES, ("blue", "lavender", "green", "orange", "pink", "cyan", "coral", "lime")))
# The comparison generator imports these four-layer definitions.
LAYER_NAMES = LEGACY_LAYERS
LAYER_COLORS = tuple(LIBRARY_LAYER_COLORS[LIBRARY_LAYER_NAMES.index(name)] for name in LAYER_NAMES)
LEGEND = {name: LIBRARY_LEGEND[name] for name in LAYER_NAMES}
DESCRIPTORS = {
    "timbre": {"method": "log_nyquist_spectral_centroid", "unit": "Hz", "frequency_encoding": "measured_bin"},
    "pitch": {"method": "hann_corrected_normalized_autocorrelation_peak", "unit": "Hz", "frequency_encoding": "log_f0_65_450_hz"},
    "pace": {"method": "spectral_flux_local_onsets", "unit": "onsets/s", "frequency_encoding": "time_only_at_f_zero"},
    "volume": {"method": "windowed_rms", "unit": "dBFS", "frequency_encoding": "time_only_at_f_zero"},
}
TIME_ONLY_DESCRIPTORS = frozenset({"pace", "volume"})


@dataclass(frozen=True)
class CubeParams:
    n_fft: int = 1024
    hop: int = 256
    max_f: int = 128
    max_t: int = 400
    thresh: float = 0.12
    per_layer: int = 900


# The current Library cube method (rev 5: log-Nyquist timbre, log-F0 pitch, temporal mean downsampling, active-frame stats).
LIBRARY_REVISION = 5
LAYER_METHOD = "library_r5"
LIBRARY_PARAMS = CubeParams()
GENERATOR_PATH = "src/gen_audio/cube_layers.py"
REPO_ROOT = Path(__file__).resolve().parents[2]


def generator_sha256(repo: Path | str = REPO_ROOT) -> str:
    """sha256 of this generator's bytes with CRLF normalized to LF.

    A Windows checkout with core.autocrlf=true hashes the same as a Linux one.
    Falls back to ``__file__`` when imported from an installed wheel outside the repo.
    """
    candidate = Path(repo) / GENERATOR_PATH
    source = candidate if candidate.is_file() else Path(__file__).resolve()
    return normalized_sha256(source.read_bytes())


def check_generator(doc: dict, repo: Path | str = REPO_ROOT) -> None:
    """Raise ValueError unless a cube JSON was made by this generator's bytes."""
    recorded = (doc.get("provenance") or {}).get("generator_sha256")
    current = generator_sha256(repo)
    if recorded != current:
        raise ValueError(
            f"cube {doc.get('wavUrl')} was made by {GENERATOR_PATH} with sha256 {recorded}, "
            f"but the file now hashes to {current} (CRLF->LF); regenerate cubes: "
            "python scripts/cube_revision.py layers ... for each Library WAV"
        )


def stft_mag(audio: np.ndarray, n_fft: int = 1024, hop: int = 256) -> np.ndarray:
    """Magnitude STFT, shape (freq, time), Hann window, reflect padding."""
    y = np.asarray(audio, dtype=np.float64)
    win = np.hanning(n_fft)
    pad = n_fft // 2
    yp = np.pad(y, (pad, pad), mode="reflect")
    n_frames = 1 + (len(yp) - n_fft) // hop
    if n_frames < 1:
        n_frames = 1
        yp = np.pad(yp, (0, max(0, n_fft - len(yp))))
    frames = np.lib.stride_tricks.as_strided(
        yp,
        shape=(n_frames, n_fft),
        strides=(yp.strides[0] * hop, yp.strides[0]),
        writeable=False,
    ).copy()
    frames *= win
    return np.abs(np.fft.rfft(frames, axis=1)).T


def compute_layers(mag: np.ndarray, sample_rate: int, n_fft: int) -> dict[str, np.ndarray]:
    """The four honesty layers at full STFT resolution, float32 in [0, 1]."""
    eps = 1e-12
    logm = np.log1p(mag)
    lo, hi = np.percentile(logm, [5, 99.5])
    signal = np.clip((logm - lo) / max(hi - lo, eps), 0, 1)
    signal = np.power(signal, 0.65)

    power = mag**2 + eps
    geo = np.exp(np.mean(np.log(power), axis=0))
    arith = np.mean(power, axis=0)
    tonality_t = 1.0 - np.clip(geo / (arith + eps), 0, 1)
    kernel = 5
    half = kernel // 2
    padded = np.pad(mag, ((half, half), (0, 0)), mode="edge")
    local = np.stack([padded[i : i + mag.shape[0]] for i in range(kernel)], axis=0).mean(axis=0)
    peakiness = np.clip((mag / (local + eps) - 1.0) / 3.0, 0, 1)
    tonality = np.clip(0.55 * tonality_t[None, :] + 0.45 * peakiness, 0, 1)
    tonality *= (signal > 0.08).astype(np.float64)

    noise_floor = np.percentile(mag, 20, axis=1, keepdims=True) + eps
    confidence = np.clip(np.log1p(mag / noise_floor) / np.log1p(40.0), 0, 1)
    confidence *= (signal > 0.05).astype(np.float64)

    freqs = np.fft.rfftfreq(n_fft, d=1.0 / sample_rate)
    mid = ((freqs >= 300) & (freqs <= 3400)).astype(np.float64)[:, None]
    hi_band = ((freqs >= 4000) & (freqs <= 8000)).astype(np.float64)[:, None]
    mud = ((freqs > 0) & (freqs <= 200)).astype(np.float64)[:, None]
    mid_e = (mag * mid).sum(axis=0) + eps
    hi_e = (mag * hi_band).sum(axis=0) + eps
    mud_e = (mag * mud).sum(axis=0) + eps
    clarity = hi_e / (mid_e + hi_e)
    muddiness = mud_e / (mid_e + mud_e)
    q_t = np.clip(0.6 * (1.0 - muddiness) + 0.4 * clarity, 0, 1)
    speech_band = ((freqs >= 200) & (freqs <= 5000)).astype(np.float64)[:, None]
    band_w = (mag * speech_band) / ((mag * speech_band).max(axis=0, keepdims=True) + eps)
    quality = np.clip(0.5 * q_t[None, :] + 0.5 * band_w * signal, 0, 1)

    return {
        "signal": signal.astype(np.float32),
        "tonality": tonality.astype(np.float32),
        "confidence": confidence.astype(np.float32),
        "quality": quality.astype(np.float32),
    }


def acoustic_descriptors(mag, rate, n_fft, hop):
    """Return four measured point rasters and statistics in physical units."""
    frequencies = np.fft.rfftfreq(n_fft, 1.0 / rate)
    power = mag**2
    # Parseval with the real-FFT endpoints counted only once.
    energy = (2 * power.sum(axis=0) - power[0] - power[-1]) / (n_fft * np.square(np.hanning(n_fft)).sum())
    dbfs = 10 * np.log10(np.maximum(energy, 1e-12))
    active = dbfs > -65
    centroid = (frequencies @ mag) / np.maximum(mag.sum(axis=0), 1e-12)
    frames = mag.shape[1]
    f0 = np.zeros(frames)
    minimum_lag = max(2, int(np.ceil(rate / 450)))
    maximum_lag = min(n_fft // 3 - 1, int(rate / 65))
    window = np.hanning(n_fft)
    window_power = np.abs(np.fft.rfft(window))**2
    window_acf = np.fft.irfft(window_power)
    if maximum_lag > minimum_lag:
        lags = np.arange(minimum_lag, maximum_lag + 1)
        window_correction = window_acf[:maximum_lag + 2] / window_acf[0]
        for start in range(0, frames, 256):
            stop = min(start + 256, frames)
            acf = np.fft.irfft(power[:, start:stop], axis=0)[:maximum_lag + 2]
            corr = acf / np.maximum(acf[0] * window_correction[:, None], 1e-12)
            peaks = (corr[lags] > corr[lags - 1]) & (corr[lags] >= corr[lags + 1])
            strength = np.where(peaks, corr[lags], 0)
            above = (strength >= np.maximum(0.55, 0.88 * strength.max(axis=0))) & active[start:stop]
            valid = above.any(axis=0)
            f0[start:stop] = np.where(valid, rate / lags[above.argmax(axis=0)], 0)

    flux = np.maximum(np.diff(np.log1p(mag), axis=1, prepend=np.log1p(mag[:, :1])), 0).mean(axis=0)
    baseline = np.median(flux)
    gate = max(1e-6, baseline + 3 * np.median(np.abs(flux - baseline)))
    onsets = np.zeros(frames, dtype=np.int32)
    last = -frames
    refractory = max(1, round(0.11 * rate / hop))
    for index in range(1, frames - 1):
        if active[index] and flux[index] > gate and flux[index] > flux[index - 1] and flux[index] >= flux[index + 1] and index - last >= refractory:
            onsets[index] = 1
            last = index
    times = np.arange(frames)
    radius = max(1, round(rate / hop))
    left, right = np.maximum(times - radius, 0), np.minimum(times + radius, frames)
    total = np.concatenate(([0], onsets.cumsum()))
    onset_rate = (total[right] - total[left]) * rate / ((right - left) * hop)

    layers = {name: np.zeros(mag.shape, dtype=np.float32) for name in DESCRIPTORS}
    nyquist = max(rate / 2.0, 200.0)
    log_nyq = np.log2(nyquist / 100.0)
    timbre_norm = np.clip(np.log2(np.maximum(centroid, 100.0) / 100.0) / log_nyq, 0.0, 1.0)
    timbre_bins = np.clip(np.rint(centroid * n_fft / rate).astype(int), 0, mag.shape[0] - 1)
    layers["timbre"][timbre_bins, times] = np.where(active, timbre_norm, 0.0)

    # Map speech F0 (65..450 Hz) logarithmically across the full frequency-bin axis so pitch spans [0, 1].
    log_f0_span = np.log2(450.0 / 65.0)
    f0_log_norm = np.clip(np.log2(np.maximum(f0, 65.0) / 65.0) / log_f0_span, 0.0, 1.0)
    pitch_bins = np.clip(np.rint(f0_log_norm * (mag.shape[0] - 1)).astype(int), 0, mag.shape[0] - 1)
    layers["pitch"][pitch_bins, times] = np.where(f0 > 0, 0.15 + 0.85 * f0_log_norm, 0.0)

    layers["pace"][0] = np.clip(onset_rate / 8.0, 0.0, 1.0)
    layers["volume"][0] = np.clip((dbfs + 60.0) / 60.0, 0.0, 1.0)
    stats = {}
    for name, values in (("timbre", centroid[active]), ("pitch", f0[f0 > 0]), ("pace", onset_rate), ("volume", dbfs)):
        stats[name] = {"measurement_median": float(np.median(values)) if values.size else None}
    stats["pitch"]["voiced_fraction"] = float((f0 > 0).mean())
    stats["pace"]["detected_onsets"] = int(onsets.sum())
    return layers, stats


def downsample_cube(layers: dict[str, np.ndarray], max_f: int, max_t: int) -> tuple[dict[str, np.ndarray], int, int]:
    """Downsample every layer to at most max_f x max_t; returns (layers, sf, st).

    - 2D spectral layers: block mean across (sf, st).
    - 1D time-only descriptors (pace, volume): temporal mean at row 0 (preserves pauses/valleys).
    - Sparse bin-indexed descriptors (timbre, pitch): mean over active (> 0) cells per block.
    """
    f, t = next(iter(layers.values())).shape
    sf = max(1, int(np.ceil(f / max_f)))
    st = max(1, int(np.ceil(t / max_t)))
    nf, nt = f // sf, t // st
    out = {}
    for name, layer in layers.items():
        if name in TIME_ONLY_DESCRIPTORS:
            mat = np.zeros((nf, nt), dtype=np.float32)
            mat[0] = layer[0, : nt * st].reshape(nt, st).mean(axis=1)
            out[name] = mat
        elif name in DESCRIPTORS:
            blocks = layer[: nf * sf, : nt * st].reshape(nf, sf, nt, st)
            active_mask = blocks > 0
            counts = active_mask.sum(axis=(1, 3))
            sums = blocks.sum(axis=(1, 3))
            out[name] = np.where(counts > 0, sums / np.maximum(counts, 1), 0.0).astype(np.float32)
        else:
            blocks = layer[: nf * sf, : nt * st].reshape(nf, sf, nt, st)
            out[name] = blocks.mean(axis=(1, 3))
    return out, sf, st


def layers_to_points(layers: dict[str, np.ndarray], thresh: float = 0.12):
    """Point cloud over the downsampled layers: (t, f, z, rgba, value, layer_id) arrays."""
    xs, ys, zs, cs, vs, ls = [], [], [], [], [], []
    for li, (name, mat) in enumerate(layers.items()):
        f_idx, t_idx = np.where(mat > 0 if name in DESCRIPTORS else mat >= thresh)
        if len(f_idx) == 0:
            continue
        vals = mat[f_idx, t_idx]
        xs.append(t_idx.astype(np.float32))
        ys.append(f_idx.astype(np.float32))
        zs.append(li + vals * 0.85)
        rgba = np.zeros((len(vals), 4), dtype=np.float32)
        rgba[:, :3] = LIBRARY_LAYER_COLORS[LIBRARY_LAYER_NAMES.index(name)]
        rgba[:, 3] = 0.25 + 0.75 * vals
        cs.append(rgba)
        vs.append(vals.astype(np.float32))
        ls.append(np.full(len(vals), li, dtype=np.int32))
    if not xs:
        empty = np.zeros(0, np.float32)
        return empty, empty, empty, np.zeros((0, 4), np.float32), empty, np.zeros(0, np.int32)
    return (
        np.concatenate(xs),
        np.concatenate(ys),
        np.concatenate(zs),
        np.concatenate(cs),
        np.concatenate(vs),
        np.concatenate(ls),
    )


def preview_points(cloud: tuple, shape_f_t: tuple[int, int], per_layer: int, names=LEGACY_LAYERS) -> tuple[list[dict], dict[str, int]]:
    """Library preview selection over a :func:`layers_to_points` cloud.

    Per layer: the ``per_layer`` strongest points (stable order), t and f
    normalized by bin / (n - 1) of ``shape_f_t``, z = layer index over layer count minus one, v
    min-max scaled within the selected points. Returns (points, counts) where
    counts is the source point count per layer. Public so every layer method
    shares one selection (import it; a copy would fork the preview silently).
    """
    x, yy, _z, _rgba, vals, lids = cloud
    nf, nt = shape_f_t
    points, counts = [], {}
    for li, name in enumerate(names):
        mask = lids == li
        tx, fy, vv = x[mask], yy[mask], vals[mask]
        counts[name] = int(mask.sum())
        if name in DESCRIPTORS:
            # Time-ordered uniform decimation preserves full dynamic range (lows, mids, highs) across the clip.
            chrono = np.lexsort((fy, tx))
            if len(chrono) > per_layer:
                picks = np.linspace(0, len(chrono) - 1, per_layer, dtype=np.int64)
                order = chrono[picks]
            else:
                order = chrono
        else:
            order = np.argsort(-vv, kind="stable")[:per_layer]
        if len(order):
            sel = vv[order]
            lo, hi = float(sel.min()), float(sel.max())
        for i in order:
            v = float(vv[i]) if name in DESCRIPTORS else 1.0 if hi <= lo else (float(vv[i]) - lo) / (hi - lo)
            points.append(
                {
                    "t": round(float(tx[i]) / max(nt - 1, 1), 5),
                    "f": round(float(fy[i]) / max(nf - 1, 1), 5),
                    "z": li / max(len(names) - 1, 1),
                    "v": round(v, 5),
                    "layer": name,
                }
            )
    return points, counts


def layer_score(layers: dict[str, np.ndarray]) -> float:
    """Weighted mean of the four layers (informational; not inv_hdr)."""
    return float(
        0.35 * layers["signal"].mean()
        + 0.25 * layers["tonality"].mean()
        + 0.20 * layers["confidence"].mean()
        + 0.20 * layers["quality"].mean()
    )


def library_cube(
    audio: np.ndarray,
    sample_rate: int,
    *,
    stem: str,
    engine: str,
    source_sha256: str,
    label: str | None = None,
    revision: int = LIBRARY_REVISION,
) -> tuple[dict, tuple]:
    """Build the rev 5 Library cube document. Returns (doc, point_cloud) where
    point_cloud feeds :func:`write_cube_png`. ``source_sha256`` is the sha256
    of the WAV file and ``label`` names the clip in the title (default: the
    stem). ``provenance.generator_sha256`` is :func:`generator_sha256`.
    Retired ``library_r3`` and ``library_r4`` generators live under ``purgatory/``."""
    params = LIBRARY_PARAMS
    if revision != LIBRARY_REVISION:
        raise ValueError(
            f"library_r{revision} was retired to purgatory/library_r{revision}; "
            f"active generator produces library_r{LIBRARY_REVISION} only"
        )
    if len(source_sha256) != 64 or any(c not in "0123456789abcdef" for c in source_sha256):
        raise ValueError("source_sha256 must be 64 lowercase hex digits")
    y = np.asarray(audio, dtype=np.float64)
    if y.ndim != 1 or len(y) == 0:
        raise ValueError("library_cube expects non-empty mono audio")
    if sample_rate <= 0:
        raise ValueError("sample rate must be positive")
    mag = stft_mag(y, n_fft=params.n_fft, hop=params.hop)
    full = compute_layers(mag, sample_rate, params.n_fft)
    names = LIBRARY_LAYER_NAMES
    acoustic, measurements = acoustic_descriptors(mag, sample_rate, params.n_fft, params.hop)
    full.update(acoustic)
    full = {name: full[name] for name in names}
    layers, sf, st = downsample_cube(full, max_f=params.max_f, max_t=params.max_t)
    cloud = layers_to_points(layers, thresh=params.thresh)
    x, yy, _z, _rgba, vals, lids = cloud
    nf, nt = next(iter(layers.values())).shape
    bin_s = st * params.hop / sample_rate
    points, counts = preview_points(cloud, (nf, nt), params.per_layer, names)
    stats = {}
    for name in names:
        mat = full[name]
        if name in TIME_ONLY_DESCRIPTORS:
            measured_vals = mat[0]
        elif name in DESCRIPTORS:
            active_vals = mat[mat > 0]
            measured_vals = active_vals if active_vals.size else np.zeros(1, dtype=np.float32)
        else:
            measured_vals = mat
        stats[name] = {
            "mean": float(measured_vals.mean()),
            "std": float(measured_vals.std()),
            "p50": float(np.percentile(measured_vals, 50)),
            "p90": float(np.percentile(measured_vals, 90)),
            "active_frac": float((measured_vals > 0.2).mean()),
            "shape": [int(nf), int(nt)],
        }
        if name in measurements:
            stats[name].update(DESCRIPTORS[name])
            stats[name].update(measurements[name])
    doc = {
        "source_wav": f"artifacts/library/{stem}.wav",
        "source_sha256": source_sha256,
        "engine": engine,
        "title": f"Inverse-HDR cube \u2014 {label or stem}",
        "cube_revision": revision,
        "sample_rate": int(sample_rate),
        "duration_s": float(len(y) / sample_rate),
        "n_fft": params.n_fft,
        "hop": params.hop,
        "inv_hdr": measure(y, sample_rate).inv_hdr,
        "layer_score": layer_score(full),
        "n_points": len(points),
        "n_points_source": int(len(x)),
        "n_points_source_per_layer": counts,
        "cube_shape_f_t": [int(nf), int(nt)],
        "downsample_sf_st": [int(sf), int(st)],
        "bin_seconds": bin_s,
        "cube_covers_s": min(len(y) / sample_rate, nt * bin_s),
        "stft_frames": int(mag.shape[1]),
        "axes": {"x": "time bin", "y": "freq bin", "z": "layer (+value)"},
        "layers": stats,
        "points_preview": points,
        "pngUrl": f"/library/{stem}_cube3d.png",
        "wavUrl": f"/library/{stem}.wav",
        "legend": {name: LIBRARY_LEGEND[name] for name in names},
        "provenance": {
            "generator": GENERATOR_PATH,
            "generator_sha256": generator_sha256(),
            "layer_method": f"library_r{revision}",
            "params": asdict(params),
        },
    }
    return doc, cloud


def write_cube_png(path: Path | str, cloud: tuple, title: str, max_points: int = 80000, layer_names=LIBRARY_LAYER_NAMES) -> Path:
    """Static 3D scatter of the cube point cloud (matplotlib, Agg)."""
    import matplotlib

    matplotlib.use("Agg")
    import matplotlib.pyplot as plt

    x, y, z, rgba, _vals, _lids = cloud
    n = len(x)
    if n > max_points:
        idx = np.random.default_rng(42).choice(n, size=max_points, replace=False)
        x, y, z, rgba = x[idx], y[idx], z[idx], rgba[idx]
    out = Path(path)
    out.parent.mkdir(parents=True, exist_ok=True)
    fig = plt.figure(figsize=(12, 9), dpi=140)
    ax = fig.add_subplot(111, projection="3d")
    ax.scatter(x, y, z, c=rgba, s=2.0, linewidths=0, depthshade=True)
    ax.set_xlabel("time bin")
    ax.set_ylabel("freq bin")
    ax.set_zlabel("layer (+ value)")
    ax.set_zticks(range(len(layer_names)))
    ax.set_zticklabels(list(layer_names))
    ax.set_title(title)
    for i, name in enumerate(layer_names):
        ax.scatter([], [], [], c=[LIBRARY_LAYER_COLORS[LIBRARY_LAYER_NAMES.index(name)]], label=name, s=30)
    ax.legend(loc="upper left", fontsize=8)
    ax.view_init(elev=22, azim=-58)
    fig.tight_layout()
    fig.savefig(out, bbox_inches="tight")
    plt.close(fig)
    return out
