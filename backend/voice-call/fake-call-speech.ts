import { CALL_INPUT_SAMPLE_RATE, CALL_OUTPUT_SAMPLE_RATE } from "../../shared/voice-call.js";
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
