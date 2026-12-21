import { CALL_OUTPUT_SAMPLE_RATE } from "../../shared/voice-call";
// Emitted as a file: both content security policies refuse worklets from data URLs.
import captureWorkletUrl from "./call-capture-worklet.js?url&no-inline";

/** How often the microphone level is checked for ducking and the pill's meter. */
const LEVEL_INTERVAL_MS = 20;
/** Speech over the Wisp lowers it to this gain at once, before the transcript says anything. */
const DUCK_GAIN = 0.25;
/** Minimum microphone level (dBFS) that can duck the Wisp, even in a quiet room. */
const DUCK_MIN_THRESHOLD_DB = -26;
/** Speech must exceed the ambient noise floor by at least this much to duck the Wisp. */
const DUCK_SNR_DB = 12;
/** Sustained speech required before ducking, so keyboard taps, clicks, and breaths do not dip playback. */
const DUCK_HOLD_MS = 180;
const DUCK_RELEASE_MS = 750;
const INITIAL_NOISE_FLOOR_DB = -55;
const MIN_NOISE_FLOOR_DB = -75;
const MAX_NOISE_FLOOR_DB = -24;
/** Removes low-frequency fan hum, desk vibration, and breath pops before STT and level metering. */
const MIC_HIGHPASS_HZ = 85;
/** Audio is scheduled a little ahead, so the first chunk of a reply does not click. */
const SCHEDULE_AHEAD_SECONDS = 0.03;

/**
 * Lowers the Wisp while the microphone hears sustained speech clearly above the
 * ambient noise floor. The transcript decides whether the person interrupted;
 * this only keeps the Wisp from talking over them without dipping on room noise
 * or brief transients.
 */
export class Ducker {
  private loudSince: number | undefined;
  private lastLoudAt = 0;
  private noiseFloorDb = INITIAL_NOISE_FLOOR_DB;
  ducked = false;

  get thresholdDb(): number {
    return Math.max(DUCK_MIN_THRESHOLD_DB, this.noiseFloorDb + DUCK_SNR_DB);
  }

  /** The gain to apply, or undefined when it stays as it is. */
  update(levelDb: number, wispSpeaking: boolean, now: number): number | undefined {
    const threshold = this.thresholdDb;
    if (!wispSpeaking) {
      this.loudSince = undefined;
      this.trackNoiseFloor(levelDb, false);
      return this.set(false);
    }
    if (levelDb > threshold) {
      this.loudSince ??= now;
      this.lastLoudAt = now;
      return now - this.loudSince >= DUCK_HOLD_MS ? this.set(true) : undefined;
    }
    this.loudSince = undefined;
    if (!this.ducked) this.trackNoiseFloor(levelDb, true);
    return now - this.lastLoudAt > DUCK_RELEASE_MS ? this.set(false) : undefined;
  }

  reset(): number | undefined {
    this.loudSince = undefined;
    return this.set(false);
  }

  private trackNoiseFloor(levelDb: number, whileSpeaking: boolean): void {
    if (!Number.isFinite(levelDb)) return;
    const clamped = Math.max(MIN_NOISE_FLOOR_DB, Math.min(MAX_NOISE_FLOOR_DB, levelDb));
    if (clamped < this.noiseFloorDb) {
      this.noiseFloorDb += (clamped - this.noiseFloorDb) * 0.2;
      return;
    }
    // Only follow steady room noise upward, not loud speech while listening.
    if (!whileSpeaking && levelDb > DUCK_MIN_THRESHOLD_DB) return;
    this.noiseFloorDb += (clamped - this.noiseFloorDb) * 0.03;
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
      if (this.output.state === "suspended") void this.output.resume();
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
  const audio: MediaTrackConstraints = {
    echoCancellation: true,
    noiseSuppression: true,
    autoGainControl: true,
    channelCount: { ideal: 1 },
  };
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
  const highpass = new BiquadFilterNode(capture, { type: "highpass", frequency: MIC_HIGHPASS_HZ, Q: 0.707 });
  const worklet = new AudioWorkletNode(capture, "call-capture");
  worklet.port.onmessage = (event: MessageEvent<ArrayBuffer>) => options.onMicrophone(new Uint8Array(event.data));
  microphone.connect(highpass);
  highpass.connect(worklet);
  const micAnalyser = new AnalyserNode(capture, { fftSize: 512 });
  highpass.connect(micAnalyser);

  const gain = new GainNode(output);
  const wispAnalyser = new AnalyserNode(output, { fftSize: 512 });
  gain.connect(wispAnalyser);
  wispAnalyser.connect(output.destination);
  const player = new CallPlayer(output, gain, options.onPlayback);
  const ducker = new Ducker();
  const samples = new Float32Array(512);
  let micPower = 0;
  let muted = false;
  const applyGain = (next: number | undefined): void => {
    if (next !== undefined) gain.gain.setTargetAtTime(next, output.currentTime, next < 1 ? 0.03 : 0.15);
  };
  const timer = setInterval(() => {
    micPower = muted ? 0 : levelOf(micAnalyser, samples);
    applyGain(ducker.update(10 * Math.log10(micPower + 1e-12), !muted && player.speaking, performance.now()));
  }, LEVEL_INTERVAL_MS);
  // A suspended context stays silent until a gesture resumes it; the call starts from one.
  void output.resume();

  return {
    play: (generation, pcm) => player.play(generation, pcm),
    control(action, generation) {
      player.control(action, generation);
      if (action === "stop") applyGain(ducker.reset());
    },
    setMuted(next) {
      muted = next;
      for (const track of stream.getAudioTracks()) track.enabled = !next;
      if (next) applyGain(ducker.reset());
    },
    level() {
      const power = player.speaking ? levelOf(wispAnalyser, samples) : muted ? 0 : micPower;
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
