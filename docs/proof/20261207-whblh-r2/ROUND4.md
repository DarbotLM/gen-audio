# Round 4 (2026-12-07 PT), workshop-hub

- Re-scored the r3 set (9 clips) with faster-whisper tiny.en and small.en. small.en was fetched from the same Hugging Face Hub source and cache as tiny.en (Systran/faster-whisper-*.en under %USERPROFILE%\.cache\huggingface\hub).
- Re-rendered v1-v8 and the fresh clip on kokoro c39dc33e (same settings; r3 v5 wording; same fresh-clip text and bm_george voice). WAVs are *_r4.wav in artifacts, not committed. All nine r4 hashes differ from their r3 counterparts (same sample counts for v1-v8); treat the renderer as non-deterministic.
- kokoro remotes: origin remains dayour/kokoro (upstream origin/main, 2 ahead of origin). Added fetch-only remote darbotlm -> DarbotLM/kokoro (push URL DISABLED). HEAD == darbotlm/main == c39dc33e (0 ahead, 0 behind). c39dc33e is on DarbotLM/kokoro main (it is the tip). Nothing pushed.
- Nothing in this commit has been pushed to main (still 2a7f292).