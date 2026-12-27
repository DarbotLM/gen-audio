/// <reference types="vite/client" />

interface ImportMetaEnv {
  /** "1" loads the dev/test fixture deck and its assets. Unset in release builds. */
  readonly VITE_GEN_AUDIO_FIXTURES?: string;
}
