import { CALL_OUTPUT_SAMPLE_RATE } from "../../shared/voice-call";
// Emitted as a file: both content security policies refuse worklets from data URLs.
import captureWorkletUrl from "./call-capture-worklet.js?url&no-inline";

/** How often the microphone level is checked for ducking and the pill's meter. */
const LEVEL_INTERVAL_MS = 20;
/** Speech over the Wisp lowers it to this gain at once, before the transcript says anything. */
const DUCK_GAIN = 0.2;
/** The level, after echo cancellation, that counts as the person talking. */
const DUCK_THRESHOLD_DB = -35;
const DUCK_HOLD_MS = 60;
const DUCK_RELEASE_MS = 1000;
/** Audio is scheduled a little ahead, so the first chunk of a reply does not click. */
const SCHEDULE_AHEAD_SECONDS = 0.03;

/**
 * Lowers the Wisp while the microphone hears the person over it. The
 * transcript decides whether they interrupted; this only keeps the Wisp from
 * talking over them in the meantime.
 */
export class Ducker {
  private loudSince: number | undefined;
  private lastLoudAt = 0;
  ducked = false;

  /** The gain to apply, or undefined when it stays as it is. */
  update(levelDb: number, wispSpeaking: boolean, now: number): number | undefined {
    if (!wispSpeaking) {
      this.loudSince = undefined;
      return this.set(false);
    }
    if (levelDb > DUCK_THRESHOLD_DB) {
      this.loudSince ??= now;
      this.lastLoudAt = now;
      return now - this.loudSince >= DUCK_HOLD_MS ? this.set(true) : undefined;
    }
    this.loudSince = undefined;
    return now - this.lastLoudAt > DUCK_RELEASE_MS ? this.set(false) : undefined;
  }

  private set(ducked: boolean): number | undefined {
    if (ducked === this.ducked) return undefined;
    this.ducked = ducked;
    return ducked ? DUCK_GAIN : 1;
  }
}

export interface CallPlayerOutput {
  readonly currentTime: number;
  readonly state: AudioContextState;
  createBuffer(channels: number, length: number, sampleRate: number): AudioBuffer;
  createBufferSource(): AudioBufferSourceNode;
  suspend(): Promise<void>;
  resume(): Promise<void>;
}

/**
 * Plays the Wisp's speech in order and reports when a reply starts and
 * finishes playing. Audio of a reply the call stopped is dropped, and pausing
 * suspends the output, so a resumed reply continues mid-word.
 */
export class CallPlayer {
  private generation = 0;
  private stopped = 0;
  private nextTime = 0;
  private readonly sources = new Set<AudioBufferSourceNode>();
  private ending: number | undefined;
  private reported = 0;

  constructor(
    private readonly output: CallPlayerOutput,
    private readonly destination: AudioNode,
    private readonly onPlayback: (generation: number, state: "started" | "idle") => void,
  ) {}

  get speaking(): boolean {
    return this.sources.size > 0 && this.output.state === "running";
  }

  play(generation: number, pcm: Uint8Array): void {
    if (generation <= this.stopped || generation < this.generation || pcm.length < 2) return;
    if (generation !== this.generation) {
      this.clear();
      this.generation = generation;
    }
    const view = new DataView(pcm.buffer, pcm.byteOffset, pcm.byteLength);
    const buffer = this.output.createBuffer(1, Math.floor(pcm.length / 2), CALL_OUTPUT_SAMPLE_RATE);
    const samples = buffer.getChannelData(0);
    for (let index = 0; index < samples.length; index++) samples[index] = view.getInt16(index * 2, true) / 0x8000;
    const source = this.output.createBufferSource();
    source.buffer = buffer;
    source.connect(this.destination);
    const at = Math.max(this.nextTime, this.output.currentTime + SCHEDULE_AHEAD_SECONDS);
    source.start(at);
    this.nextTime = at + buffer.duration;
    this.sources.add(source);
    source.onended = () => {
      this.sources.delete(source);
      if (this.sources.size === 0 && this.ending === generation) this.finish(generation);
    };
    if (this.reported !== generation) {
      this.reported = generation;
      this.onPlayback(generation, "started");
    }
  }

  control(action: "pause" | "resume" | "stop" | "end", generation: number): void {
    if (action === "pause") {
      if (generation >= this.generation && generation > this.stopped) void this.output.suspend();
    } else if (action === "resume") {
      void this.output.resume();
    } else if (action === "stop") {
      this.stopped = Math.max(this.stopped, generation);
      if (generation >= this.generation) this.clear();
      void this.output.resume();
    } else if (generation === this.generation && this.sources.size > 0) {
      this.ending = generation;
    } else if (generation > this.stopped) {
      this.finish(generation);
    }
  }

  clear(): void {
    for (const source of this.sources) {
      source.onended = null;
      source.stop();
    }
    this.sources.clear();
    this.nextTime = 0;
    this.ending = undefined;
  }

  private finish(generation: number): void {
    this.ending = undefined;
    this.onPlayback(generation, "idle");
  }
}

export interface CallAudioOptions {
  deviceId: string;
  onMicrophone: (pcm: Uint8Array) => void;
  onPlayback: (generation: number, state: "started" | "idle") => void;
}

export interface CallAudio {
  play(generation: number, pcm: Uint8Array): void;
  control(action: "pause" | "resume" | "stop" | "end", generation: number): void;
  setMuted(muted: boolean): void;
  /** Loudness for the pill, 0–1: the Wisp while it speaks, otherwise the microphone. */
  level(): number;
  close(): void;
}

async function openCallMicrophone(deviceId: string): Promise<MediaStream> {
  // Echo cancellation keeps the Wisp's own voice, played through a speaker, out of what it hears.
  const audio = { echoCancellation: true, noiseSuppression: true, autoGainControl: true };
  if (deviceId === "default") return navigator.mediaDevices.getUserMedia({ audio });
  try {
    return await navigator.mediaDevices.getUserMedia({ audio: { ...audio, deviceId: { exact: deviceId } } });
  } catch (error) {
    if (error instanceof DOMException && (error.name === "OverconstrainedError" || error.name === "NotFoundError")) {
      return navigator.mediaDevices.getUserMedia({ audio });
    }
    throw error;
  }
}

function levelOf(analyser: AnalyserNode, samples: Float32Array<ArrayBuffer>): number {
  analyser.getFloatTimeDomainData(samples);
  let sum = 0;
  for (const sample of samples) sum += sample * sample;
  return sum / samples.length;
}

/** Opens the microphone and the speaker for a call; throws a `DOMException` when the microphone is refused. */
export async function openCallAudio(options: CallAudioOptions): Promise<CallAudio> {
  const stream = await openCallMicrophone(options.deviceId);
  const capture = new AudioContext();
  const output = new AudioContext({ sampleRate: CALL_OUTPUT_SAMPLE_RATE });
  try {
    await capture.audioWorklet.addModule(captureWorkletUrl);
  } catch (error) {
    for (const track of stream.getTracks()) track.stop();
    void capture.close();
    void output.close();
    throw error;
  }
  const microphone = capture.createMediaStreamSource(stream);
  const worklet = new AudioWorkletNode(capture, "call-capture");
  worklet.port.onmessage = (event: MessageEvent<ArrayBuffer>) => options.onMicrophone(new Uint8Array(event.data));
  microphone.connect(worklet);
  const micAnalyser = new AnalyserNode(capture, { fftSize: 512 });
  microphone.connect(micAnalyser);

  const gain = new GainNode(output);
  const wispAnalyser = new AnalyserNode(output, { fftSize: 512 });
  gain.connect(wispAnalyser);
  wispAnalyser.connect(output.destination);
  const player = new CallPlayer(output, gain, options.onPlayback);
  const ducker = new Ducker();
  const samples = new Float32Array(512);
  let micPower = 0;
  const timer = setInterval(() => {
    micPower = levelOf(micAnalyser, samples);
    const next = ducker.update(10 * Math.log10(micPower + 1e-12), player.speaking, performance.now());
    if (next !== undefined) gain.gain.setTargetAtTime(next, output.currentTime, next < 1 ? 0.02 : 0.15);
  }, LEVEL_INTERVAL_MS);
  // A suspended context stays silent until a gesture resumes it; the call starts from one.
  void output.resume();

  return {
    play: (generation, pcm) => player.play(generation, pcm),
    control: (action, generation) => player.control(action, generation),
    setMuted(muted) {
      for (const track of stream.getAudioTracks()) track.enabled = !muted;
    },
    level() {
      const power = player.speaking ? levelOf(wispAnalyser, samples) : micPower;
      return Math.min(1, Math.sqrt(power) * 4);
    },
    close() {
      clearInterval(timer);
      player.clear();
      worklet.port.onmessage = null;
      for (const track of stream.getTracks()) track.stop();
      void capture.close();
      void output.close();
    },
  };
}
