"""Retired ``library_r4`` (initial 8-layer) BitCube generator moved to purgatory.

Active production generation uses ``library_r5`` in ``src/gen_audio/cube_layers.py``.
Existing locked ``library_r4`` catalog JSONs under ``apps/desktop/public/library/``
remain readable for backward compatibility with ``schemas/asset-object/media.lock.json``.
"""

from __future__ import annotations

import numpy as np

from gen_audio.cube_layers import library_cube

LAYER_METHOD = "library_r4"
CUBE_REVISION = 4


def build_library_r4_compat(
    audio: np.ndarray,
    sample_rate: int,
    *,
    stem: str,
    engine: str,
    source_sha256: str,
    label: str | None = None,
) -> tuple[dict, tuple]:
    doc, cloud = library_cube(
        audio,
        sample_rate,
        stem=stem,
        engine=engine,
        source_sha256=source_sha256,
        label=label,
    )
    doc["cube_revision"] = CUBE_REVISION
    doc["provenance"]["layer_method"] = LAYER_METHOD
    return doc, cloud
