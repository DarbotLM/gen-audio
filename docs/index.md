---
title: Darbot WinGEN
home: true
guides:
  - title: Voice library
    path: /VOICES.html
    summary: Choose speech engines, resolve voice assets, and assemble a cast for a multi-speaker script.
  - title: Eight-layer audio analysis
    path: /EIGHT_LAYER_AUDIO.html
    summary: Read a spectrogram alongside synchronized pitch, timbre, pace, and other acoustic measurements.
  - title: Shared media presets
    path: /MEDIA_PRESETS.html
    summary: Set duration, sample rate, frame rate, and resolution consistently across audio and video projects.
  - title: Windows audio host
    path: /WINGEN_AUDIO.html
    summary: Use the native command-line host to manage audio outputs, render media, and inspect local assets.
  - title: Agent and service connectors
    path: /CONNECTORS.html
    summary: Inspect local MCP and ACP connections and configure the optional external services.
  - title: Architecture
    path: /ARCHITECTURE.html
    summary: Follow a script from synthesis to WAV output and see how the Python SDK and desktop fit together.
---

{% assign release_base = 'https://github.com/' | append: site.repository | append: '/releases' %}
<header class="hero">
  <div class="hero-copy">
    <p class="eyebrow">Windows x64 · Python SDK</p>
    <h1>Multi-speaker audio production</h1>
    <p class="intro">Turn a script into speech, compare voices, and inspect recordings through eight acoustic layers. Work in the Windows desktop app or use the Gen-Audio Python SDK.</p>
    <div class="actions">
      <a class="button primary" href="{{ release_base }}/download/v{{ site.release }}/Gen-Audio_{{ site.release }}_x64.msix">Download Windows MSIX</a>
      <a class="button secondary" href="{{ release_base }}/download/v{{ site.release }}/Gen-Audio_{{ site.release }}_x64-setup.exe">Windows setup (.exe)</a>
      <a class="button secondary" href="{{ release_base }}/download/v{{ site.release }}/gen_audio-{{ site.release }}-py3-none-any.whl">Download Python SDK</a>
    </div>
    <a class="release-link" href="{{ release_base }}/tag/v{{ site.release }}">All {{ site.release }} downloads <span aria-hidden="true">→</span></a>
  </div>
  <div class="hero-mark" role="img" aria-label="Darbot WinGEN">{% include wordmark.html %}</div>
</header>

<section id="guides" aria-labelledby="guides-title">
  <h2 id="guides-title">Documentation</h2>
  <div class="guides">
    {% for guide in page.guides %}
    <a class="guide" href="{{ guide.path | relative_url }}">
      <h3>{{ guide.title | escape }} <span aria-hidden="true">↗</span></h3>
      <p>{{ guide.summary | escape }}</p>
    </a>
    {% endfor %}
  </div>
</section>
