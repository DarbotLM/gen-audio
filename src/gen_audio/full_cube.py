"""Complete time-frequency decimation for generated recordings, using the library r5 measurements."""
from __future__ import annotations

import base64
from dataclasses import asdict
import hashlib
from pathlib import Path
import zlib

import numpy as np

from . import cube_layers as base
from .cube_revision import measure


def decimate(layers, max_f, max_t):
    """Average partial edge blocks over their actual samples, including the Nyquist bin."""
    nf, nt = next(iter(layers.values())).shape
    sf, st = (nf + max_f - 1) // max_f, (nt + max_t - 1) // max_t
    fi, ti = np.arange(0, nf, sf), np.arange(0, nt, st)
    counts = np.outer(np.diff(np.append(fi, nf)), np.diff(np.append(ti, nt)))

    def total(matrix):
        return np.add.reduceat(np.add.reduceat(matrix, ti, axis=1), fi, axis=0)

    result = {}
    for name, layer in layers.items():
        if name in base.TIME_ONLY_DESCRIPTORS:
            values = np.zeros(counts.shape, dtype=np.float32)
            values[0] = np.add.reduceat(layer[0], ti) / np.diff(np.append(ti, nt))
        elif name in base.DESCRIPTORS:
            values = total(layer) / np.maximum(total(layer > 0), 1)
        else:
            values = total(layer) / counts
        result[name] = values.astype("<f4")
    return result, sf, st


def full_cube(audio, sample_rate, *, stem, engine, source_sha256, label=None):
    """Keep all decimated cells, including those below the display threshold."""
    if len(source_sha256) != 64 or any(c not in "0123456789abcdef" for c in source_sha256):
        raise ValueError("Missing WAV identity")
    y = np.asarray(audio, dtype=np.float64)
    if y.ndim != 1 or not y.size or sample_rate <= 0 or not np.isfinite(y).all():
        raise ValueError("Expected a finite mono waveform and positive sample rate")
    p = base.LIBRARY_PARAMS
    mag = base.stft_mag(y, n_fft=p.n_fft, hop=p.hop)
    full = base.compute_layers(mag, sample_rate, p.n_fft)
    extra, measurements = base.acoustic_descriptors(mag, sample_rate, p.n_fft, p.hop)
    full.update(extra)
    names = base.LIBRARY_LAYER_NAMES
    full = {key: full[key] for key in names}
    layers, sf, st = decimate(full, p.max_f, p.max_t)
    nf, nt = layers["signal"].shape
    cloud = base.layers_to_points(layers, thresh=p.thresh)
    points, counts = base.preview_points(cloud, (nf, nt), p.per_layer, names)
    stats = {}
    for name, mat in full.items():
        if name in base.TIME_ONLY_DESCRIPTORS:
            mat = mat[0]
        elif name in base.DESCRIPTORS:
            active = mat[mat > 0]
            mat = active if active.size else np.zeros(1)
        stats[name] = dict(mean=float(mat.mean()), std=float(mat.std()), p50=float(np.percentile(mat, 50)),
                           p90=float(np.percentile(mat, 90)), active_frac=float((mat > .2).mean()), shape=[nf, nt])
        if name in measurements:
            stats[name].update(base.DESCRIPTORS[name])
            stats[name].update(measurements[name])
    grid = np.stack(list(layers.values())).astype("<f4", copy=False)
    if not points or not np.isfinite(grid).all():
        raise ValueError("No valid bitdot measurements")
    raw = grid.tobytes()
    duration = len(y) / sample_rate
    bin_s = st * p.hop / sample_rate
    provenance = dict(generator=base.GENERATOR_PATH, generator_sha256=base.generator_sha256(),
                      layer_method=base.LAYER_METHOD, params=asdict(p),
                      decimator="src/gen_audio/full_cube.py",
                      decimator_sha256=hashlib.sha256(Path(__file__).read_bytes().replace(b"\r\n", b"\n")).hexdigest())
    doc = dict(source_wav=f"artifacts/library/{stem}.wav", source_sha256=source_sha256, engine=engine,
               title=f"Inverse-HDR cube — {label or stem}", cube_revision=base.LIBRARY_REVISION,
               sample_rate=int(sample_rate), duration_s=duration, n_fft=p.n_fft, hop=p.hop,
               inv_hdr=measure(y, sample_rate).inv_hdr, layer_score=base.layer_score(full),
               n_points=len(points), n_points_source=len(cloud[0]), n_points_source_per_layer=counts,
               cube_shape_f_t=[nf, nt], downsample_sf_st=[sf, st], bin_seconds=bin_s,
               cube_covers_s=min(duration, nt * bin_s), stft_frames=mag.shape[1],
               axes={"x": "time bin", "y": "freq bin", "z": "layer (+value)"}, layers=stats,
               points_preview=points, legend={name: base.LIBRARY_LEGEND[name] for name in names},
               pngUrl=f"/library/{stem}_cube3d.png", wavUrl=f"/library/{stem}.wav", provenance=provenance,
               full_grid=dict(encoding="zlib+base64/f32le", shape=list(grid.shape), layers=list(names),
                              samples=int(y.size), sha256=hashlib.sha256(raw).hexdigest(),
                              data=base64.b64encode(zlib.compress(raw)).decode("ascii")))
    if doc["cube_covers_s"] != duration:
        raise ValueError("Incomplete time coverage")
    return doc, cloud
