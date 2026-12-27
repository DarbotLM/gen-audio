---
title: Shared media presets
description: Consistent duration, frame-rate, resolution and audio targets for Gen-Audio.
---

Gen-Audio keeps one media-target catalog in `src/gen_audio/data/media-presets.json`
and an identical desktop copy in `apps/desktop/src/media-presets.json`.

Durations range from 5 seconds through 120 minutes. Fractional frame rates use
exact rational values, and video resolutions include landscape, portrait and
square delivery targets. Audio presets distinguish model inference rates from
delivery formats.

```powershell
gen-audio-media-presets --duration 120m --frame-rate 59.94 --resolution 2160p
gen-audio-synth .\script.txt --cast-map .\cast.json -o .\speech.wav `
  --duration-preset 3m
pwsh .\scripts\export-media-preset.ps1 -InputFile .\source.mp4 `
  -OutputFile .\clip.mp4 -Duration 30s -FrameRate 29.97 -Resolution 720p
```

The desktop duration picker plans the request but does not claim that the
generated speech has that measured duration. `gen-audio-synth` records
`duration_evaluation` in its sidecar. The explicit video exporter fits and pads
without cropping, writes a SHA-256 receipt, probes the output, and decodes the
whole result before reporting success.
