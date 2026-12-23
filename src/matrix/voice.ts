// Voice messages: recording them, and what makes an audio message one
// (MSC3245, with the length and waveform of MSC1767, as Element sends them).
import { EventStatus, MsgType, type MatrixClient, type MatrixEvent, type Room } from "matrix-js-sdk";
import type { RoomMessageEventContent } from "matrix-js-sdk/lib/@types/events";
import { webmToOgg } from "./ogg";

const VOICE = "org.matrix.msc3245.voice";
const AUDIO = "org.matrix.msc1767.audio";
const TEXT = "org.matrix.msc1767.text";

/** The loudest a waveform's sample can be. */
const WAVE_MAX = 1024;
/** Samples in a waveform sent: enough for any app's drawing of it, small in the event. */
const WAVE_LENGTH = 100;
/** A recording stops by itself at this length. */
export const MAX_VOICE_MS = 15 * 60_000;
/** How often the level is taken. */
const SAMPLE_MS = 100;

export interface VoiceClip {
  file: File;
  /** As the browser recorded it, which it can surely play. */
  original?: Blob;
  /** In milliseconds. */
  duration: number;
  /** From 0 to 1; empty if there's none. */
  waveform: number[];
}

// ---------------------------------------------------------------------------
// The message

/** Voice messages are Ogg: some apps play no other kind as one. What this browser could only record as another goes as audio. */
export function voiceContent(clip: VoiceClip, where: object): RoomMessageEventContent {
  const audio = {
    msgtype: MsgType.Audio,
    // With what kind of file it is, for one downloaded to open.
    body: clip.file.name,
    ...where,
    info: { mimetype: clip.file.type, size: clip.file.size, duration: clip.duration },
  };
  if (clip.file.type !== "audio/ogg") return audio as unknown as RoomMessageEventContent;
  return {
    ...audio,
    [TEXT]: "Voice message",
    [AUDIO]: {
      duration: clip.duration,
      ...(clip.waveform.length ? { waveform: clip.waveform.map((v) => Math.round(v * WAVE_MAX)) } : {}),
    },
    [VOICE]: {},
  } as unknown as RoomMessageEventContent;
}

export function isVoice(content: Record<string, unknown>): boolean {
  return content.msgtype === MsgType.Audio && !!content[VOICE] && typeof content[VOICE] === "object";
}

/** The length and waveform a voice message gives: its sender's word, so only what makes sense of it. */
export function voiceDetails(content: Record<string, unknown>): { duration: number | null; waveform: number[] } {
  const audio = (content[AUDIO] && typeof content[AUDIO] === "object" ? content[AUDIO] : {}) as Record<string, unknown>;
  const info = (content.info && typeof content.info === "object" ? content.info : {}) as Record<string, unknown>;
  const duration = [audio.duration, info.duration].find((d): d is number => typeof d === "number" && Number.isFinite(d) && d > 0) ?? null;
  const wave = Array.isArray(audio.waveform) ? audio.waveform.slice(0, 1000) : [];
  const valid = wave.length > 0 && wave.every((v) => typeof v === "number" && Number.isFinite(v));
  return { duration, waveform: valid ? wave.map((v: number) => Math.min(1, Math.max(0, v / WAVE_MAX))) : [] };
}

/** `levels` in `n` steps, each the loudest of its part. */
export function resample(levels: number[], n: number): number[] {
  if (!levels.length) return [];
  return Array.from({ length: n }, (_, i) => {
    const from = Math.floor((i * levels.length) / n);
    const to = Math.max(from + 1, Math.floor(((i + 1) * levels.length) / n));
    return Math.max(...levels.slice(from, to));
  });
}

/** The waveform of the levels recorded, its loudest part full height (unless it's all but silent). */
export function waveformOf(levels: number[]): number[] {
  const peak = levels.reduce((a, b) => Math.max(a, b), 0);
  if (!peak) return [];
  const scale = 1 / Math.max(peak, 0.05);
  return resample(levels, WAVE_LENGTH).map((v) => Math.min(1, v * scale));
}

/** 75000 as "1:15". */
export function formatLength(ms: number): string {
  const s = Math.floor(ms / 1000);
  const two = (n: number) => String(n).padStart(2, "0");
  return s >= 3600 ? `${Math.floor(s / 3600)}:${two(Math.floor(s / 60) % 60)}:${two(s % 60)}` : `${Math.floor(s / 60)}:${two(s % 60)}`;
}

// ---------------------------------------------------------------------------
// Recording

// Opus first, sent as Ogg; AAC where a browser records nothing else (older Safari).
const TYPES = ["audio/ogg;codecs=opus", "audio/webm;codecs=opus", "audio/mp4;codecs=mp4a.40.2", "audio/mp4", "audio/webm"];
const EXTENSIONS: Record<string, string> = { "audio/mp4": "m4a", "audio/ogg": "ogg", "audio/webm": "webm" };
const baseType = (type: string) => type.split(";")[0].trim().toLowerCase();

function recordingType(): string | null {
  if (typeof MediaRecorder === "undefined" || !navigator.mediaDevices?.getUserMedia) return null;
  return TYPES.find((t) => MediaRecorder.isTypeSupported(t)) ?? null;
}

/**
 * Send a message, taking its local echo back if that fails: whether it was
 * sent. It can be tried again with the same `txnId`, by which the server knows
 * one that did arrive the first time.
 */
export async function sendOrTakeBack(client: MatrixClient, room: Room, threadId: string | undefined, content: RoomMessageEventContent, txnId: string): Promise<boolean> {
  // It got there, and only the answer was lost: another echo of it would never settle.
  // Looked for in all there is of the room: a gap in sync starts a new timeline.
  const arrived = () =>
    [room.getUnfilteredTimelineSet(), ...(threadId ? [room.getThread(threadId)?.timelineSet] : [])]
      .flatMap((set) => set?.getTimelines() ?? [])
      .flatMap((timeline) => timeline.getEvents())
      .some((e) => e.getUnsigned().transaction_id === txnId && !e.status && e.getSender() === client.getUserId());
  if (arrived()) return true;
  try {
    await client.sendMessage(room.roomId, threadId ?? null, content, txnId);
    return true;
  } catch (err) {
    const echo = (err as { event?: MatrixEvent }).event ?? room.getEventForTxnId(txnId);
    if (echo?.status === EventStatus.NOT_SENT) {
      try {
        client.cancelPendingEvent(echo);
      } catch {
        // Already gone.
      }
      // The SDK remembers the id even so, and would refuse it.
      const { txnToEvent } = room as unknown as { txnToEvent?: Map<string, MatrixEvent> };
      if (txnToEvent?.get(txnId) === echo) txnToEvent.delete(txnId);
    }
    return arrived();
  }
}

/** The recording as a file to send, WebM made Ogg, and as it was. */
async function fileOf(chunks: Blob[], type: string): Promise<{ file: File; original: Blob }> {
  const file = (parts: BlobPart[], mime: string) => new File(parts, `Voice message.${EXTENSIONS[mime] ?? "bin"}`, { type: mime });
  const recorded = file(chunks, type);
  if (type !== "audio/webm" || !recorded.size) return { file: recorded, original: recorded };
  try {
    return { file: file(webmToOgg(new Uint8Array(await recorded.arrayBuffer())), "audio/ogg"), original: recorded };
  } catch {
    return { file: recorded, original: recorded };
  }
}

export function canRecordVoice(): boolean {
  return recordingType() !== null;
}

export type VoiceState =
  | { step: "asking" } // For the microphone.
  | { step: "recording"; elapsed: number; levels: number[] }
  | { step: "recorded"; clip: VoiceClip; sending: boolean; error: string | null }
  | { step: "failed"; error: string }
  | { step: "gone" }; // Discarded, or sent.

function whyNot(err: unknown): string {
  const name = (err as Error)?.name;
  if (name === "NotAllowedError" || name === "SecurityError") return "Aether isn't allowed to use the microphone. You can allow it in your browser's settings.";
  if (name === "NotFoundError") return "No microphone was found.";
  if (name === "NotReadableError") return "The microphone couldn't be used. Another app may have it.";
  return `Couldn't record: ${(err as Error)?.message || "unknown error"}`;
}

/**
 * One voice message, from asking for the microphone to its being sent. It
 * lives apart from what shows it, so leaving the room only stops the
 * recording (drafts.ts keeps it). The microphone is let go as soon as
 * recording ends, however it ends.
 */
export class VoiceRecording {
  private state: VoiceState = { step: "asking" };
  private readonly listeners = new Set<() => void>();
  private release: () => void = () => {};
  private recorder: MediaRecorder | null = null;
  private readonly ended: Promise<void>;
  /** The same each time it's sent, so the server takes it once even if an earlier try got there unnoticed. */
  readonly txnId = `voice-${Date.now()}-${Math.random().toString(36).slice(2)}`;
  private markEnded = () => {};

  constructor() {
    this.ended = new Promise((r) => (this.markEnded = r));
    void this.start();
  }

  readonly get = () => this.state;
  readonly subscribe = (fn: () => void) => {
    this.listeners.add(fn);
    return () => void this.listeners.delete(fn);
  };

  private set(state: VoiceState) {
    if (this.state.step === "gone") return;
    this.state = state;
    if (state.step !== "asking" && state.step !== "recording") {
      this.letGo();
      // (It holds on to what it recorded.)
      this.recorder = null;
      this.markEnded();
    }
    for (const fn of [...this.listeners]) fn();
  }

  private letGo() {
    this.release();
    this.release = () => {};
  }

  private async start() {
    let stream: MediaStream | null = null;
    let context: AudioContext | null = null;
    let timer: ReturnType<typeof setInterval> | undefined;
    const release = () => {
      clearInterval(timer);
      stream?.getTracks().forEach((t) => t.stop());
      void context?.close().catch(() => {});
    };
    try {
      const type = recordingType();
      if (!type) throw new Error("this browser can't record");
      stream = await navigator.mediaDevices.getUserMedia({ audio: { channelCount: 1, echoCancellation: true, noiseSuppression: true, autoGainControl: true } });
      // Called off while the browser was asking.
      if (this.state.step !== "asking") return release();
      this.release = release;

      const recorder = (this.recorder = new MediaRecorder(stream, { mimeType: type, audioBitsPerSecond: 48_000 }));
      const chunks: Blob[] = [];
      const levels: number[] = [];
      let begun = performance.now();
      let level = () => 0;
      try {
        context = new AudioContext();
        const analyser = context.createAnalyser();
        context.createMediaStreamSource(stream).connect(analyser);
        const samples = new Float32Array(analyser.fftSize);
        level = () => {
          analyser.getFloatTimeDomainData(samples);
          return Math.min(1, samples.reduce((a, b) => Math.max(a, Math.abs(b)), 0));
        };
        // Some browsers start it paused: without it there's only no waveform.
        void context.resume().catch(() => {});
      } catch {
        // No waveform, then.
      }
      recorder.ondataavailable = (e) => void (e.data.size && chunks.push(e.data));
      recorder.onerror = (e) => this.set({ step: "failed", error: whyNot((e as Event & { error?: unknown }).error) });
      // Also when the system takes the microphone away: what there is is kept.
      recorder.onstop = async () => {
        const duration = Math.max(1, Math.round(performance.now() - begun));
        this.letGo();
        if (this.state.step !== "recording") return;
        const { file, original } = await fileOf(chunks, baseType(recorder.mimeType || type));
        if (this.state.step !== "recording") return;
        if (!file.size) return this.set({ step: "failed", error: "Nothing was recorded. Try again." });
        this.set({ step: "recorded", clip: { file, original, duration, waveform: waveformOf(levels) }, sending: false, error: null });
      };
      recorder.onstart = () => (begun = performance.now());
      recorder.start();
      this.set({ step: "recording", elapsed: 0, levels: [] });
      timer = setInterval(() => {
        if (this.state.step !== "recording" || recorder.state !== "recording") return;
        const elapsed = performance.now() - begun;
        levels.push(level());
        this.set({ step: "recording", elapsed, levels: levels.slice(-200) });
        if (elapsed >= MAX_VOICE_MS) recorder.stop();
      }, SAMPLE_MS);
    } catch (err) {
      release();
      this.set({ step: "failed", error: whyNot(err) });
    }
  }

  /** End the recording; what was recorded, if anything. */
  async stop(): Promise<VoiceClip | null> {
    if (this.state.step === "asking") this.discard();
    if (this.recorder && this.recorder.state !== "inactive") this.recorder.stop();
    await this.ended;
    return this.state.step === "recorded" ? this.state.clip : null;
  }

  /** Send it with `send`, which gives what went wrong, if anything did. Once sent, it's gone. */
  async send(send: (clip: VoiceClip) => Promise<string | null>): Promise<boolean> {
    const clip = await this.stop();
    if (!clip || this.state.step !== "recorded" || this.state.sending) return false;
    this.set({ step: "recorded", clip, sending: true, error: null });
    const error = await send(clip).catch((err: Error) => err.message || "Couldn't send it.");
    this.set(error === null ? { step: "gone" } : { step: "recorded", clip, sending: false, error });
    return error === null;
  }

  discard() {
    const { recorder } = this;
    this.set({ step: "gone" });
    if (recorder && recorder.state !== "inactive") recorder.stop();
  }
}
