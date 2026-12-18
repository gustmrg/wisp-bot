import { CALL_INPUT_SAMPLE_RATE, CALL_OUTPUT_SAMPLE_RATE } from "../../shared/voice-call.js";
import type { CallVoiceSource } from "../transcription-service.js";
import type { CallSpeech } from "./call-service.js";

export const FAKE_CALL_UTTERANCE = "Hello from a fake call.";
/** The fake hears the person once, after this much microphone audio. */
const HEARD_AFTER_BYTES = CALL_INPUT_SAMPLE_RATE * 2;
const SPOKEN_SECONDS_PER_SENTENCE = 0.5;

/**
 * Speech for `WISP_AGENT_MODE=fake`: hears one fixed sentence after a second
 * of microphone audio and speaks every sentence as a short quiet tone, so
 * calls run in tests and app checks without a speech provider.
 */
export function fakeCallSpeech(): CallSpeech {
  return {
    stt: {
      async open(onEvent) {
        let received = 0;
        let heard = false;
        return {
          send(pcm) {
            received += pcm.length;
            if (heard || received < HEARD_AFTER_BYTES) return;
            heard = true;
            onEvent({ type: "partial", text: FAKE_CALL_UTTERANCE });
            onEvent({ type: "committed", text: FAKE_CALL_UTTERANCE });
          },
          close() {},
        };
      },
    },
    tts: {
      async *stream() {
        const samples = Math.round(CALL_OUTPUT_SAMPLE_RATE * SPOKEN_SECONDS_PER_SENTENCE);
        const pcm = new Int16Array(samples);
        for (let index = 0; index < samples; index++) {
          pcm[index] = Math.round(Math.sin((2 * Math.PI * 440 * index) / CALL_OUTPUT_SAMPLE_RATE) * 1500);
        }
        yield new Uint8Array(pcm.buffer);
      },
    },
  };
}

/**
 * Voices for `WISP_AGENT_MODE=fake`, so the voice picker in Settings lists
 * and plays voices without ElevenLabs. Their samples are short tones.
 */
export const fakeCallVoices: CallVoiceSource = {
  async list() {
    return [
      { id: "fakeVoiceAria", name: "Aria", description: "Default · American · Female", previews: fakePreviews("aria") },
      {
        id: "fakeVoiceGeorge",
        name: "George",
        description: "Default · British · Male",
        previews: fakePreviews("george"),
      },
    ];
  },
  async get(_apiKey, voiceId) {
    return { id: voiceId, name: voiceId, previews: fakePreviews(voiceId) };
  },
  async fetchPreview() {
    return toneWav(SPOKEN_SECONDS_PER_SENTENCE);
  },
};

function fakePreviews(name: string) {
  return { default: `https://storage.googleapis.com/eleven-fake/${name}.mp3`, byLanguage: {} };
}

/** A quiet tone as a WAV file, which every browser decodes like the MP3 samples ElevenLabs serves. */
function toneWav(seconds: number): Uint8Array {
  const samples = Math.round(CALL_OUTPUT_SAMPLE_RATE * seconds);
  const wav = new DataView(new ArrayBuffer(44 + samples * 2));
  const text = (offset: number, value: string) => {
    for (let index = 0; index < value.length; index++) wav.setUint8(offset + index, value.charCodeAt(index));
  };
  text(0, "RIFF");
  wav.setUint32(4, 36 + samples * 2, true);
  text(8, "WAVEfmt ");
  wav.setUint32(16, 16, true);
  wav.setUint16(20, 1, true);
  wav.setUint16(22, 1, true);
  wav.setUint32(24, CALL_OUTPUT_SAMPLE_RATE, true);
  wav.setUint32(28, CALL_OUTPUT_SAMPLE_RATE * 2, true);
  wav.setUint16(32, 2, true);
  wav.setUint16(34, 16, true);
  text(36, "data");
  wav.setUint32(40, samples * 2, true);
  for (let index = 0; index < samples; index++) {
    wav.setInt16(
      44 + index * 2,
      Math.round(Math.sin((2 * Math.PI * 440 * index) / CALL_OUTPUT_SAMPLE_RATE) * 1500),
      true,
    );
  }
  return new Uint8Array(wav.buffer);
}
