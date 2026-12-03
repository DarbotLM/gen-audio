# Gen-Audio Purgatory

Retired legacy generators and dev-fixture helpers moved out of the active `gen-audio` `0.9.4` production tree.

| Folder | Contents | Superseded By |
| --- | --- | --- |
| `library_r3/` | Legacy 4-layer (`signal`, `tonality`, `confidence`, `quality`) BitCube revision (`library_r3`) | `library_r5` in `src/gen_audio/cube_layers.py` |
| `library_r4/` | Initial 8-layer BitCube revision (`library_r4`) before precision-calibrated log-Nyquist timbre / log-F0 pitch / active-frame stats | `library_r5` in `src/gen_audio/cube_layers.py` |
| `dev-fixtures/` | Former `apps/desktop/src/fixture-controls.ts` and `apps/desktop/src/env.ts` (`VITE_GEN_AUDIO_FIXTURES`) removed so Vite 8 Rolldown never emits dev-fixture chunks | Direct release deck (`viewport.release.json`) in `apps/desktop/src/main.ts` |
