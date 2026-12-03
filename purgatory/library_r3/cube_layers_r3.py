"""Retired ``library_r3`` (4-layer) BitCube generator moved to purgatory.

Active production generation uses ``library_r5`` in ``src/gen_audio/cube_layers.py``.
"""

from __future__ import annotations

from dataclasses import asdict
import numpy as np

from gen_audio.cube_layers import (
    LEGACY_LAYERS,
    LIBRARY_LEGEND,
    LIBRARY_PARAMS,
    compute_layers,
    downsample_cube,
    generator_sha256,
    layer_score,
    layers_to_points,
    preview_points,
    stft_mag,
)
from gen_audio.cube_revision import measure

LAYER_METHOD = "library_r3"
CUBE_REVISION = 3


def build_library_r3_cube(
    audio: np.ndarray,
    sample_rate: int,
    *,
    stem: str,
    engine: str,
    source_sha256: str,
    label: str | None = None,
) -> tuple[dict, tuple]:
    params = LIBRARY_PARAMS
    y = np.asarray(audio, dtype=np.float64)
    mag = stft_mag(y, n_fft=params.n_fft, hop=params.hop)
    full = {name: compute_layers(mag, sample_rate, params.n_fft)[name] for name in LEGACY_LAYERS}
    layers, sf, st = downsample_cube(full, max_f=params.max_f, max_t=params.max_t)
    cloud = layers_to_points(layers, thresh=params.thresh)
    x = cloud[0]
    nf, nt = next(iter(layers.values())).shape
    bin_s = st * params.hop / sample_rate
    points, counts = preview_points(cloud, (nf, nt), params.per_layer, LEGACY_LAYERS)
    stats = {
        name: {
            "mean": float(full[name].mean()),
            "std": float(full[name].std()),
            "p50": float(np.percentile(full[name], 50)),
            "p90": float(np.percentile(full[name], 90)),
            "active_frac": float((full[name] > 0.2).mean()),
            "shape": [int(nf), int(nt)],
        }
        for name in LEGACY_LAYERS
    }
    doc = {
        "source_wav": f"artifacts/library/{stem}.wav",
        "source_sha256": source_sha256,
        "engine": engine,
        "title": f"Inverse-HDR cube \u2014 {label or stem}",
        "cube_revision": CUBE_REVISION,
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
        "legend": {name: LIBRARY_LEGEND[name] for name in LEGACY_LAYERS},
        "provenance": {
            "generator": "purgatory/library_r3/cube_layers_r3.py",
            "generator_sha256": generator_sha256(),
            "layer_method": LAYER_METHOD,
            "params": asdict(params),
        },
    }
    return doc, cloud
