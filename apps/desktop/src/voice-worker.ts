import { changeProsody, checkedSettings, measureVoice, type VoiceAudio, type VoiceSettings } from "./voice-dsp";

const scope = globalThis as unknown as {
  onmessage: (event: MessageEvent<{ audio: VoiceAudio; settings: VoiceSettings }>) => void;
  postMessage: (value: unknown, transfer?: Transferable[]) => void;
};
scope.onmessage = ({ data }) => {
  try {
    const audio = changeProsody(data.audio, checkedSettings(data.settings));
    scope.postMessage({ audio, measurement: measureVoice(audio) }, audio.channels.map(c => c.buffer));
  } catch (error) {
    scope.postMessage({ error: error instanceof Error ? error.message : String(error) });
  }
};
