# Voices

A voice is a named asset plus the parameters of one speech framework. A persona (`voice_profile.schema.json`) is a different document: it names an agent such as Alice and may point at a voice. This page is the voice library.

The compare-list in `gen_audio.engines` says which synthesizers this package can score. The voice registry says which frameworks can describe a voice. Those lists overlap on purpose and they are not the same list.

| Piece | Where |
| --- | --- |
| JSON Schema 2020-12, `schema_version` `1.0.0` | `schemas/voices/` |
| Shipped framework rows | `schemas/voices/registry.v1.json` |
| Example voices, G2P configs, catalog, cast | `voices/` |
| Python loader, resolver, adapters | `src/gen_audio/voices/` |
| CLI | `gen-audio-voices` or `python scripts/voices.py` |
| Rust types and the same cross-field checks | `crates/gen-audio-core/src/voices.rs` |

Nothing in this layer downloads weights or writes audio. Kokoro `.pt` packs, ONNX files, VibeVoice checkpoints, and PersonaPlex weights stay outside the git repo.

## Library root

Asset paths on a voice are relative to a directory you choose:

1. `--library` on the CLI
2. `GENAID_VOICES_DIR`
3. `library.path` on a catalog, when that field is set

The example catalog leaves `library.path` empty. `gen-audio-voices validate` checks the documents without that directory. `--require-assets` fails until the files are actually there.

For Yumlog integration, the shared distributed-language-model library should
keep models and runtimes separate: DLM service checkouts belong under
`<dlm-lib>\services\`, while recognition checkpoints belong under
`<dlm-lib>\models\`. For VibeVoice ASR, the expected location is
`<dlm-lib>\models\vibevoice-asr-hf`. Yumlog may suggest this path, but it only
populates the active checkpoint setting after the directory exists.

Kokoro ONNX is a separate synthesis contract. Yumlog's detected defaults are
the `kokoro_onnx` engine and descriptor `kokoro_onnx.af_heart`; descriptor
identity is not itself proof that the ONNX graph and style-pack assets exist.
Keep `GENAID_VOICES_DIR` or the voice catalog pointed at the actual asset root
and use `gen-audio-voices validate --require-assets` before publishing a
profile.

`voices/catalog.example.json` is a manifest scan of [DarbotLM/genaid-voices](https://github.com/DarbotLM/genaid-voices) at `2f749142420cfeb4b4ee881ffa68f305ad79a96a` (`catalog_source` `manifest:DarbotLM/genaid-voices@2f749142420cfeb4b4ee881ffa68f305ad79a96a`). The cloud agent could not read that private repo. The catalog was built from a verified local listing: `git ls-tree -r -l HEAD` plus `git lfs ls-files -l -s` (sha256 oid and the human size `git lfs` prints). Exact byte counts were not in that listing, so `size` is the LFS display size (`297 KB`, `7.0 MB`) and text files use the `ls-tree` byte count in `bytes`.

That commit has 82 LFS files:

| Files | Count | In the catalog |
| --- | --- | --- |
| `_hf_vibevoice_samples/voices/*.wav` | 9 | vibevoice voices. Asset path is this copy |
| root `*.wav` | 9 | not separate voices. Same oid as the `voices/` copy, recorded on `duplicates` |
| `streaming_model/**/*.pt` | 50 | livevoice. 25 beside `streaming_model/`, 25 under `experimental_voices/<lang>/` |
| `example_output/*.wav` | 13 | `excluded`, kind `example_output` |
| `realtime_model/vibevoice_tts_german.wav` | 1 | `excluded`, kind `rendered_sample` |

Twelve `text_examples/*.txt` files are `excluded` with kind `text_example`. README, `.gitattributes`, and `.gitignore` are repo metadata, not voices. There are no Kokoro packs in the repo. Kokoro and PersonaPlex descriptors under `voices/kokoro/`, `voices/kokoro_onnx/`, and `voices/personaplex/` stay as illustrative schema examples and are not catalog entries.

Reference-wav languages in this commit are `en`, `zh`, and `in` (`in-Samuel_man.wav`). Streaming preset codes are `de`, `en`, `fr`, `in`, `it`, `jp`, `kr`, `nl`, `pl`, `pt`, and `sp`. `jp`, `sp`, `kr`, and `in` are the file codes (`jp` rather than `ja`, `sp` rather than `es`, `kr` rather than `ko`). `in` is not rewritten to `hi`. `_bgm` is a real suffix on `en-Mary_woman_bgm` and `zh-Anchen_man_bgm`. `experimental` is a property of the file prefix, not the directory. `en` and `in` are built-in. Every other prefix is experimental, including Spk0/Spk1 files that sit at `streaming_model/` rather than under `experimental_voices/`. `in-Samuel_man` is language `en-IN` with `file_prefix` `in`. `jp` is `ja`, `kr` is `ko`, and `sp` is `es`. `en-Alice_woman.wav` is 16 kHz; the other reference WAVs in this commit are 24 kHz. There is no `experimental_voices` directory for `en`, `in`, `it`, or `nl`.

## Common voice descriptor

`schemas/voices/voice.v1.schema.json`

| Field | Meaning |
| --- | --- |
| `id` | `framework.local-id`, for example `kokoro_onnx.af_heart` or `vibevoice.en-Alice_woman` |
| `display_name` | Short name for a UI |
| `language` | Language tag. Livevoice uses the published preset code when that is not BCP-47 (`jp`, `sp`, `kr`) |
| `gender` | `female`, `male`, `neutral`, or `unspecified` (a mixed-gender blend) |
| `framework` | Registry id. The schema allows any slug; the loader rejects ids that are not registered |
| `assets` | `{role, path, format, member?}`. `path` is relative. `..`, absolute paths, and backslashes are rejected |
| `source` | `name`, `https` URL, license, optional attribution |
| `tags` | Short lowercase tags |
| `g2p` | Misaki config id. Required for Kokoro, omitted for the other frameworks |
| `params` | Framework object. Checked against that framework's schema |

## Frameworks

`wired` in the registry means this package can hand the plan to a synthesizer that already runs here. The other rows validate, resolve paths, and build a plan. Their `prepare` result has `executable: false` and names what is missing.

### Kokoro (PyTorch) — `kokoro`

Schema: `schemas/voices/frameworks/kokoro.v1.schema.json`. Engine id:
`kokoro_dayour` (the DarbotLM Python 3.15.2 fork, pinned at 0.9.4). The adapter
loads one `KModel`, reuses one `KPipeline` per language, and defaults to CPU;
`GEN_AUDIO_KOKORO_DEVICE=auto|cuda|cuda:N|mps` opts into another device. The voice
argument is a local `.pt` path from `GENAID_VOICES_DIR` or a weighted tensor. A
blend is `Σ wᵢ·packᵢ`, not `KPipeline.load_voice`'s equal-weight mean.
`GEN_AUDIO_KOKORO_TORCH_CONFIG` and `GEN_AUDIO_KOKORO_TORCH_WEIGHTS` are paired
local checkpoint overrides. Otherwise `GEN_AUDIO_ALLOW_HF_DOWNLOAD=1` permits
the configured `GEN_AUDIO_KOKORO_REPO`; the default is Hugging Face offline mode.
Misaki is assigned to `pipeline.g2p` after lexicon entries are merged.

A pack id is `<lang><gender>_<name>`:

| Prefix | Language | `lang_code` |
| --- | --- | --- |
| `af_` / `am_` | `en-us` | `a` |
| `bf_` / `bm_` | `en-gb` | `b` |
| `ef_` / `em_` | `es` | `e` |
| `ff_` / `fm_` | `fr-fr` | `f` |
| `hf_` / `hm_` | `hi` | `h` |
| `if_` / `im_` | `it` | `i` |
| `jf_` / `jm_` | `ja` | `j` |
| `pf_` / `pm_` | `pt-br` | `p` |
| `zf_` / `zm_` | `zh` | `z` |

`f` is female and `m` is male. `speed` is 0.5–2.0. A blend lists 2–8 pack ids whose weights are greater than 0 and sum to 1. `mix_kokoro_packs` loads each `.pt` and returns the weighted sum. Each pack is a `voicepack` asset in `.pt` form, `member` set to the pack id. `framework_lang_code` on the Misaki config is the same pipeline letter (`a` through `z`).

#### Named character recipes

[`kokoro-characters.json`](../src/gen_audio/data/kokoro-characters.json) contains
eight fictional characters, their original engine choices, sample lines, pack
weights, speaking speeds and Misaki locales. Use a recipe ID as a cast speaker's
`voice` (without a descriptor `voice_id`) or as `--voice` in
`python -m gen_audio.cli.render_speech`. For example:

```powershell
'The curtains deserved a bow.' | python -m gen_audio.cli.render_speech --engine kokoro_dayour --voice v5_dame_marigold_ashby --output marigold.wav
```

Both `kokoro_dayour` and `kokoro_onnx` use the local `GEN_AUDIO_KOKORO_VOICES`
bank for these recipes; configure the chosen engine's model as usual. The
recipe supplies the speed and pronunciation locale, independently of the
accents in the blend. The engine is selected explicitly, with no fallback.
The sample line is not substituted for the caller's text.

#### Comparing Kokoro renders

Record the engine and model revisions, voice pack IDs and weights, Misaki version,
text, speed, sample rate and sample count for each clip. Keep the WAV checksum to
identify the recording. In a nine-clip comparison across two Kokoro revisions,
all nine checksums changed even though eight clips retained their sample counts.

For an intelligibility check, transcribe both sets with the same recognizer and
model revision. Use the exact text sent to the renderer as the reference. Report
insertions, deletions and substitutions divided by the reference word count.
If you also score spoken forms of times or years, apply the same rules to both
texts and report that score separately. Recalculate the reference after any
wording change so that a script edit cannot masquerade as a voice improvement.

For renders of the **same line**, run the comparator without `-o` to get JSON
on stdout without changing the recordings:

```text
gen-audio-compare torch=first.wav onnx=second.wav --reference "The curtains deserved a bow." --whisper-model tiny.en --whisper-model small.en --spoken-forms --timbre
```

With `--reference`, the default scorer requires exactly one of
`GEN_AUDIO_NEMOTRON_ASR_MODEL` and `GEN_AUDIO_VIBEVOICE_ASR_MODEL`. The
`asr_score` field identifies the recognizer and model. A missing or failing
recognizer stops scoring. Use `--whisper-model` to explicitly select Whisper.
Rows marked `caller_supplied` carry an unverified engine label. A matching
synthesis receipt must agree with the engine label and WAV digest.

Each requested faster-whisper model must be cached locally. Each gets the same
mono 16 kHz samples, CPU int8 inference and beam size 5. Raw WER retains digits;
`--spoken-forms` additionally uses `num2words` for English clock times, years
1000-2099, ordinals and cardinals. Dotted `a.m.` and `p.m.` become separate
letters; the word `am` stays a word. Neither score corrects homophones.
Comparator rows pin the source with SHA-256, byte size, frame count, channels,
container, and codec subtype. Transcript scores identify the faster-whisper
package version and requested model alongside the transcript and WER fields.
For different lines, score each against its own reference. `--timbre` can be
used without ASR: entry *j* of `mfcc_distance_to_prior` is the cosine distance
to input *j* (zero-based, earlier inputs only). Silence has no distance
(`null`). This compares acoustic features, not speaker identities.

### kokoro-onnx — `kokoro_onnx`

Schema: `schemas/voices/frameworks/kokoro_onnx.v1.schema.json`. Wired.

The v1 pair is `kokoro-v1.0.onnx` and `voices-v1.0.bin`. The `.bin` file is a
NumPy npz of named float32 style vectors. The pinned DarbotLM 0.6.1 runtime
provides `create_timed`, `create_stream`, embedded/exported vocabulary selection,
provider resolution, trim/pause controls, and continuous overlapping windows
for duration-export graphs. Non-finite audio or invalid durations are refused.
`synthesize_with_g2p` phonemizes with the referenced Misaki config and passes
`is_phonemes=True`; a blend is the ndarray from `blend_from_pack`. A cast
speaker with `voice_id` resolves its descriptor, so blends reach ordinary
multi-turn generation through `GEN_AUDIO_VOICE_CATALOG` or the checkout
descriptor. Legacy pack-only speakers continue to use `af_heart`/`am_michael`.

`prepare` reports `executable: true` only when the files and pinned package
exist. Actual provider initialization is still explicit and may refuse rather
than silently fall back to CPU. `ONNX_PROVIDER=CPUExecutionProvider` is the
node default; `CUDAExecutionProvider` and other fork-supported providers are
opt-in through `kokoro-gpu` or a compatible ONNX Runtime installation.

Later language packs use a versioned bin name such as `voices-v1.1-zh.bin`. The `voices_file` pattern allows that. The example English voices point at `voices-v1.0.bin`.

### Misaki — `misaki`

Schema for a voice's params is empty: Misaki is not a voice. The document you author is `schemas/voices/g2p.v1.schema.json`.

| `backend` | What it selects |
| --- | --- |
| `misaki-en` | English G2P. `variant` is `en-us` or `en-gb`. `british` follows that variant. `transformer` is the spaCy transformer switch. `espeak_fallback` turns on espeak for out-of-lexicon words, and `espeak_language` must match the variant |
| `misaki-ja` | Japanese Misaki. `language` is `ja`; `version` is `pyopenjtalk` (wheel-ready default) or `cutlet` when UniDic is installed separately |
| `misaki-zh` | Chinese Misaki. `language` is `zh`; `version` is `legacy` or `1.1`. The 1.1 frontend receives an English G2P callable |
| `misaki-ko` | Korean Misaki. `language` is `ko` |
| `misaki-vi` | Vietnamese Misaki. `language` is `vi`; `enable_en_g2p` controls embedded-English handling |
| `espeak` | Languages Misaki does not cover itself. `espeak_language` is required |

`custom_entries` is a small overlay (the English example records the usual
`kokoro` pronunciation). `lexicon` is an optional UTF-8 JSON object or
line-oriented `<word><tab><phonemes>` / `<word>=<phonemes>` file relative to
`GENAID_VOICES_DIR`; its entries merge with `custom_entries` into
`g2p.lexicon.golds`. `transformer` defaults to `false` (`en_core_web_sm`), and `trf=True` (`en_core_web_trf`) is supported on Python 3.15.2 when `misaki[trf]` (spaCy 3.8.20 + Thinc 10.0.0 + curated-transformers) is installed.
Python 3.15.2. `framework_lang_code` covers `a,b,e,f,h,i,j,p,z`; native Korean and
Vietnamese configs leave it unset because that fork has no Kokoro voice prefix
for those languages. `gen-audio-voices phonemize` and
`phonemize_with_misaki` build the backend and refuse missing extras explicitly.
`prepare` on a G2P config stays `executable: false` because it emits no waveform.

### VibeVoice — `vibevoice`

Schema: `schemas/voices/frameworks/vibevoice.v1.schema.json`. Wired. 1.5B loads with `device_map="cpu"` and `attn_implementation="sdpa"` when `GEN_AUDIO_VIBEVOICE_MODEL` points at a local checkout. The processor is called as `processor(text=[script], voice_samples=[[wav, ...]], padding=True, return_tensors="pt", return_attention_mask=True)`. Then `set_ddpm_inference_steps` and `generate(..., cfg_scale, tokenizer=processor.tokenizer, generation_config={"do_sample": False})`. Speakers are numbered in first-appearance order, at most 4. 7B (`vibevoice/VibeVoice-7B`, env `GEN_AUDIO_VIBEVOICE_7B_MODEL`) uses the selected CPU, DirectML, CUDA, or hybrid placement policy and reports insufficient capability or memory from preflight instead of assuming that CPU is unsupported. Real-time factor is measured per run.

Voices are reference WAVs:

```text
<lang>-<Name>_<gender>[_bgm].wav
en-Alice_woman.wav
zh-Bowen_man.wav
en-Mary_woman_bgm.wav
in-Samuel_man.wav
```

`gender` is `woman`, `man`, or `neutral`. `_bgm` sets `background_music`. The filename prefix (`en`, `zh`, `in`) is `file_prefix`. `language` is the BCP-47 tag for that prefix (`in` → `en-IN`). `reference_audio` records the WAV itself: Alice is 16 kHz, 9.3 s, mono; the other references in this library are 24 kHz mono. Output stays 24 kHz on the registry model, not on the voice. Model identity lives on the registry `models` list: 1.5B is `microsoft/VibeVoice-1.5B` (`max_position_embeddings` 65536, `device_policy` cpu, env `GEN_AUDIO_VIBEVOICE_MODEL`); 7B is `vibevoice/VibeVoice-7B` (32768, gpu, env `GEN_AUDIO_VIBEVOICE_7B_MODEL`). Both use `cfg_scale` 1.3 and 20 diffusion steps. A cast with five VibeVoice speakers fails `validate_cast`.

### Livevoice — `livevoice`

Schema: `schemas/voices/frameworks/livevoice.v1.schema.json`. Not wired. There is no compare-list engine id; `engine_id` is null.

This is VibeVoice-Realtime 0.5B (`microsoft/VibeVoice-Realtime-0.5B`): one speaker, streaming text, a `.pt` preset that is a prefilled KV-cache rather than a reference WAV. The published realtime card is English-first and quotes about 200 ms to first audio. Presets look like:

```text
streaming_model/en-Carter_man.pt
streaming_model/de-Spk0_man.pt
streaming_model/experimental_voices/de/de-Spk2_woman.pt
streaming_model/in-Samuel_man.pt
streaming_model/jp-Spk0_man.pt
streaming_model/sp-Spk0_woman.pt
```

`experimental` is true for every file prefix except built-in `en` and `in`. That includes the 18 Spk0/Spk1 presets that sit at `streaming_model/` rather than under `experimental_voices/`. There is no `experimental_voices` directory for `it` or `nl`. Preset codes in this commit are `de`, `en`, `fr`, `in`, `it`, `jp`, `kr`, `nl`, `pl`, `pt`, and `sp`. `language` is BCP-47 (`jp` → `ja`, `kr` → `ko`, `sp` → `es`, `in` → `en-IN`). A second livevoice speaker in one cast is rejected.

`preset_kind` is `kv_cache`. `single_speaker` is true. `weights_only` is true and `model_revision` is null until an upstream revision is pinned, so `prepare` stays non-executable. The load contract, once both exist, is `torch.load(..., weights_only=True)`. Output is 24 kHz on the framework, not on each preset.

The name livevoice here is this streaming family. [LiveVoice](https://livevoice.io) is a separate remote-interpreting product. It is not a speech model and nothing here calls it.

### PersonaPlex — `personaplex`

Schema: `schemas/voices/frameworks/personaplex.v1.schema.json`. Not wired. Weights were not available when this schema was written.

Public model card and README for `nvidia/personaplex-7b-v1` (Hugging Face, gated, released 2026-01-15; code at NVIDIA/personaplex):

* Full-duplex speech-to-speech, Moshi architecture, about 7B parameters, 24 kHz.
* Before the conversation the model takes two prompts: a voice prompt and a text prompt.
* Voice prompts are stock embeddings. Natural: `NATF0`–`NATF3`, `NATM0`–`NATM3`. Variety: `VARF0`–`VARF4`, `VARM0`–`VARM4`. The file is the code plus `.pt` (`NATF2.pt`).
* The text prompt is free text passed as `--text-prompt`. It is not a role enum. The project's prompting guide uses an assistant role ("You are a wise and friendly teacher..."), customer-service roles, and casual conversation roles.
* The offline entry point is `python -m moshi.offline` with `--voice-prompt`, `--text-prompt`, `--input-wav`, `--output-wav`, `--output-text`, and `--seed`.

The license string is `NVIDIA Open Model License`. Access to `nvidia/personaplex-7b-v1` is gated. The catalog helper `mock_offline_request` describes an empty request with `weights_loaded: false` and `runnable: false`. For inference, use the resident PersonaPlex worker with audio input or timed text and a voice prompt. CPU inference uses the same 7B checkpoint. Record Pocket TTS runs separately under `pocket_tts`.

## Cast map

`schemas/voices/cast_map.v1.schema.json`

`voices/cast_map.example.json` is schema 1.0.0 and still has what the sample script and the harness read:

* `engine` is `kokoro_onnx`
* speaker `1` is Alice, voice `af_heart`
* speaker `2` is Frank, voice `am_michael`

Speakers are only 1 and 2, both `kokoro_onnx`, so one engine can render the example. `characters` maps Alice, Frank, Bowen, and Carter onto scanned VibeVoice references, and Frank and Carter onto the matching livevoice presets. Kokoro pack ids stay on the speakers because those packs are not in the scanned catalog. An unknown framework fails `validate_cast`. PersonaPlex cannot fill a speaker slot.

A map with no `schema_version` is the older shape (`engine`, `speakers`, `name`, `voice`, `lang`, `speed`). Keys that start with `_` are still ignored there. Kokoro frameworks keep speed 0.5–2.0. Any other framework accepts a finite speed greater than 0 and at most 4, because generated casts always wrote `speed`. That number is not a VibeVoice or PersonaPlex parameter.

`gen-audio-voices validate-cast voices/cast_map.example.json --catalog voices/catalog.example.json` checks the links.

## CLI

```bash
python scripts/voices.py frameworks
python scripts/voices.py phonemize misaki.en-us --text "Kokoro pronunciation"
python scripts/voices.py phonemize misaki.vi --text "Xin chào."
python scripts/voices.py list --framework vibevoice
python scripts/voices.py validate voices/catalog.example.json
python scripts/voices.py validate voices/catalog.example.json --require-assets --library "$GENAID_VOICES_DIR"
python scripts/voices.py validate-cast voices/cast_map.example.json --catalog voices/catalog.example.json
python scripts/voices.py plan vibevoice.en-Alice_woman
python scripts/voices.py scan --library "$GENAID_VOICES_DIR"
python scripts/voices.py rebuild --library "$GENAID_VOICES_DIR" --check
```

`frameworks` prints id, kind, engine id, `wired` or `schema`, and the registry
summary. `phonemize` prints JSON with the exact Misaki backend, language,
version, and phonemes. `list` prints JSON. `plan` prints whether one voice can
run. `scan` and `rebuild` classify a library. `rebuild --check` fails when the
vibevoice and livevoice files on disk are not the catalog's asset paths.
Validate commands print one `ok` line or `error:` on stderr. Schemas, the
example catalog, and all G2P configs are package data under `gen_audio/data`,
so a non-editable install finds them. CI runs `validate` and `validate-cast`
without `--require-assets`, because the runner has no voice library.

## Adding a framework

1. Add `schemas/voices/frameworks/<id>.v1.schema.json` for the `params` object.
2. Add a row to `schemas/voices/registry.v1.json` (`id`, `kind`, `engine_id`, `params_schema`, `wired`, `summary`). `wired` stays false until a synthesizer in this repo actually runs it.
3. Register a `FrameworkSpec` from Python: `validate_params(params, *, language, gender, assets)` and `prepare(voice, library)`. Built-ins live in `src/gen_audio/voices/builtins.py` and must match the registry row, including the summary text. A process-local experiment can `register` without a row and `unregister` afterwards; built-ins cannot be removed.
4. Add a match arm in `crates/gen-audio-core/src/voices.rs` (`validate_params`) so the Rust checker knows the new id. The registry test lists the shipped ids in file order.
5. Add an example under `voices/<id>/`, point `voices/catalog.example.json` at it, and validate it through the PowerShell-native voice preflight. That path validates the schema and model/voice confinement before `.NET` execution.

Set `speaker_limit` when the model cannot take as many speakers as the cast map (8). VibeVoice is 4, livevoice and PersonaPlex are 1.

## Generated persona auditions

The Audio and AgentVoice cards play each generated profile with its own WAV and clock. Expand **Source recording** to inspect the original excerpts or their spectrogram preview. The source cube and appearances use the source recording timeline.

The Windows release build looks under `persona-voice-casting/profiles` in the configured Wingen Audio output directory. To package another cast, pass `-VoiceProfileSource <directory>` to `scripts/build-tauri-windows.ps1`. For a Vite development session, set `GEN_AUDIO_VOICE_PROFILES` to the same directory. Each record in `casting.json` supplies an alias, direction, audition text, engine, stock voice, duration in `measurements.duration_s`, and SHA-256 for the corresponding `<alias>.wav`. The build verifies each WAV before packaging it.
