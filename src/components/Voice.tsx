import { useEffect, useRef, useState, useSyncExternalStore, type CSSProperties, type ReactNode } from "react";
import { useClient } from "../matrix/hooks";
import { sourceId, useMxcMedia, type MediaSource } from "../matrix/media";
import { formatLength, resample, type VoiceClip, type VoiceRecording } from "../matrix/voice";

/** Bars drawn for a waveform. */
const BARS = 36;

/** The one playing: another starting, or a recording, stops it. */
let sounding: HTMLAudioElement | null = null;
export function hushVoices() {
  sounding?.pause();
}

const PLAY = <path d="M8 5.5v13l10.5-6.5z" fill="currentColor" />;
const PAUSE = <path d="M8 5.5h3v13H8zM13.5 5.5h3v13h-3z" fill="currentColor" />;

/**
 * A voice message to listen to: play and pause, and its waveform, which
 * shows how far it is and takes it anywhere. `src` may come once Play is
 * pressed (`onWanted`): it plays then.
 */
function VoicePlayer({ src, onWanted, loading = false, duration, waveform, onBroken, children }: { src: string | null; onWanted?(): void; loading?: boolean; duration: number | null; waveform: number[]; onBroken?(): void; children?: ReactNode }) {
  const audio = useRef<HTMLAudioElement>(null);
  const wanted = useRef(false);
  const [playing, setPlaying] = useState(false);
  const [at, setAt] = useState(0);
  // The file's own length, where it says (a browser's recording may not).
  const [measured, setMeasured] = useState<number | null>(null);
  const length = measured ?? (duration ?? 0) / 1000;

  useEffect(() => {
    setAt(0);
    setMeasured(null);
    setPlaying(false);
    const el = audio.current;
    if (!src || !el) return;
    // Pressed before it was here. If the browser won't start it by itself, Play is there to press again.
    if (wanted.current) el.play().catch(() => {});
    return () => {
      el.pause();
      if (sounding === el) sounding = null;
    };
  }, [src]);

  function press() {
    const el = audio.current;
    if (!el) {
      wanted.current = true;
      onWanted?.();
    } else if (el.paused) el.play().catch(() => {});
    else el.pause();
  }

  const done = length ? Math.min(1, at / length) : 0;
  const shown = playing || at > 0 ? at * 1000 : length * 1000;
  return (
    <div className="voice-player" role="group" aria-label="Voice message">
      <button type="button" className="voice-play" onClick={press} disabled={loading} aria-label={loading ? "Loading voice message" : playing ? "Pause voice message" : "Play voice message"}>
        <svg viewBox="0 0 24 24" width="20" height="20" aria-hidden>{playing ? PAUSE : PLAY}</svg>
      </button>
      <div className="voice-wave" style={{ "--done": `${done * 100}%` } as CSSProperties}>
        <Bars levels={waveform} />
        <input
          type="range"
          min={0}
          max={length || 1}
          step="any"
          value={Math.min(at, length || 1)}
          disabled={!src || !length}
          aria-label="Position in voice message"
          aria-valuetext={`${formatLength(at * 1000)} of ${formatLength(length * 1000)}`}
          // Resting a finger here moves through it, and isn't a press and hold on the message.
          onPointerDown={(e) => e.stopPropagation()}
          onChange={(e) => {
            const to = Number(e.target.value);
            setAt(to);
            if (audio.current) audio.current.currentTime = to;
          }}
        />
      </div>
      <span className="voice-time">{length || at ? formatLength(shown) : ""}</span>
      {children}
      {src && (
        <audio
          ref={audio}
          src={src}
          preload="metadata"
          onPlay={(e) => {
            if (sounding !== e.currentTarget) sounding?.pause();
            sounding = e.currentTarget;
            setPlaying(true);
          }}
          onPause={() => setPlaying(false)}
          onTimeUpdate={(e) => setAt(e.currentTarget.currentTime)}
          onDurationChange={(e) => setMeasured(Number.isFinite(e.currentTarget.duration) && e.currentTarget.duration > 0 ? e.currentTarget.duration : null)}
          onEnded={(e) => {
            e.currentTarget.currentTime = 0;
            setPlaying(false);
            setAt(0);
          }}
          onError={onBroken}
        />
      )}
    </div>
  );
}

function Bars({ levels }: { levels: number[] }) {
  const bars = levels.length ? resample(levels, BARS) : Array<number>(BARS).fill(0);
  return (
    <span className="voice-bars" aria-hidden>
      {bars.map((v, i) => (
        <i key={i} style={{ height: `${Math.round(12 + v * 88)}%` }} />
      ))}
    </span>
  );
}

/** A voice message in the timeline. Like other media, it's fetched only once Play is pressed. */
export function VoiceBody({ source, duration, waveform, download }: { source: MediaSource; duration: number | null; waveform: number[]; /** The way to have it as a file: an icon, or in full. */ download(compact: boolean): ReactNode }) {
  const client = useClient();
  const id = sourceId(source);
  const [wanted, setWanted] = useState<string | null>(null);
  const media = useMxcMedia(client, wanted === id ? source : null, "playable");
  if (media.status === "failed") {
    const cant = media.reason === "refused";
    return (
      <div className="msg-media">
        <p className="msg-muted" role="alert">
          {cant ? "This voice message can't be played here. You can download it." : "Couldn't play this voice message. "}
          {!cant && media.reason !== "invalid" && (
            <button type="button" className="btn-link" onClick={media.retry}>
              Try again
            </button>
          )}
        </p>
        {download(false)}
      </div>
    );
  }
  return (
    <VoicePlayer
      key={id}
      src={media.url}
      loading={media.status === "loading"}
      onWanted={() => setWanted(id)}
      duration={duration}
      waveform={waveform}
      onBroken={media.status === "ready" ? media.broken : undefined}
    >
      {download(true)}
    </VoicePlayer>
  );
}

/** Recording a voice message, in the message box's place; then listening to it, before it's sent or discarded. */
export function VoiceBar({ recording, held, onSend }: { recording: VoiceRecording; /** Why it can't be sent just now, if it can't. */ held: string | null; onSend(): void }) {
  const state = useSyncExternalStore(recording.subscribe, recording.get);
  const main = useRef<HTMLButtonElement>(null);
  const { step } = state;
  // Each step's main button takes focus: what had it went with the step
  // before (and never Discard, which a key meant for that would press). Not
  // from a message being edited, or anything outside the message box.
  useEffect(() => {
    const had = document.activeElement;
    if (!had || had === document.body || (had.tagName === "BUTTON" && main.current?.closest(".composer-wrap")?.contains(had))) main.current?.focus();
  }, [step]);
  // Something covers its controls (a panel, a thread on a phone): it may not
  // go on recording out of reach. What there is so far is kept.
  useEffect(() => {
    if ((step !== "asking" && step !== "recording") || !document.elementFromPoint) return;
    let covered = 0;
    const timer = setInterval(() => {
      const r = main.current?.getBoundingClientRect();
      const there = r && document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
      covered = there && main.current?.contains(there) ? 0 : covered + 1;
      // (Not for a moment's overlap.)
      if (covered >= 3) void recording.stop();
    }, 200);
    return () => clearInterval(timer);
  }, [step, recording]);
  if (step === "gone") return null;
  const sending = step === "recorded" && state.sending;
  const error = step === "failed" || step === "recorded" ? state.error : null;
  return (
    <>
      {error && (
        <div className="composer-status form-error" role="alert">
          {error}
        </div>
      )}
      <div className="composer voice-bar" role="group" aria-label="New voice message">
        <button type="button" className="icon-btn" onClick={() => recording.discard()} disabled={sending} aria-label={step === "asking" ? "Cancel" : step === "failed" ? "Close" : "Discard voice message"} title={step === "recording" || step === "recorded" ? "Discard" : undefined} ref={step === "asking" || step === "failed" ? main : undefined}>
          {step === "asking" || step === "failed" ? (
            <svg viewBox="0 0 24 24" width="18" height="18" aria-hidden><path d="M6 6l12 12M18 6L6 18" stroke="currentColor" strokeWidth="2" strokeLinecap="round"/></svg>
          ) : (
            <svg viewBox="0 0 24 24" width="18" height="18" aria-hidden><path d="M5 7h14M10 7V4.5h4V7M7 7l1 12.5h8L17 7" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round"/></svg>
          )}
        </button>
        {step === "asking" && <p className="voice-note" role="status">Waiting for the microphone…</p>}
        {step === "failed" && <p className="voice-note">No voice message was recorded.</p>}
        {step === "recording" && (
          <>
            <span className="voice-live" role="img" aria-label="Recording" />
            <span className="voice-time">{formatLength(state.elapsed)}</span>
            <Meter levels={state.levels} />
            <button type="button" className="icon-btn" onClick={() => void recording.stop()} aria-label="Stop recording" title="Stop, and listen to it" ref={main}>
              <svg viewBox="0 0 24 24" width="20" height="20" aria-hidden><rect x="6.5" y="6.5" width="11" height="11" rx="2" fill="currentColor"/></svg>
            </button>
          </>
        )}
        {step === "recorded" && <Review clip={state.clip} />}
        {(step === "recording" || step === "recorded") && (
          <button type="button" className="send-btn" onClick={onSend} disabled={sending || !!held} aria-label={sending ? "Sending voice message" : (held ?? "Send voice message")} title={held ?? undefined} ref={step === "recorded" ? main : undefined}>
            <svg viewBox="0 0 24 24" width="18" height="18" aria-hidden><path d="M5 12h13M13 6l6 6-6 6" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"/></svg>
          </button>
        )}
      </div>
    </>
  );
}

/** The last few seconds' levels, newest on the right: that the microphone hears you. */
function Meter({ levels }: { levels: number[] }) {
  const last = levels.slice(-BARS);
  return (
    <div className="voice-wave voice-meter">
      <Bars levels={[...Array<number>(BARS - last.length).fill(0), ...last.map((v) => Math.min(1, v * 2))]} />
    </div>
  );
}

function Review({ clip }: { clip: VoiceClip }) {
  const [src, setSrc] = useState<string | null>(null);
  useEffect(() => {
    const url = URL.createObjectURL(clip.original ?? clip.file);
    setSrc(url);
    return () => URL.revokeObjectURL(url);
  }, [clip]);
  return <VoicePlayer src={src} duration={clip.duration} waveform={clip.waveform} />;
}
