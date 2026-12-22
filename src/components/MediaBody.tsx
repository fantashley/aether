import { useState, type ReactNode } from "react";
import { sourceId, sourceUri, useMxcMedia, type MediaSource } from "../matrix/media";
import { useClient } from "../matrix/hooks";

const MAX_W = 360;
const MAX_H = 320;

/**
 * A video or audio message, played here. It's fetched (whole: it may have to
 * be decrypted) only once Play is pressed; its still is a preview, loaded as
 * those of images are, and never the video itself. `download` is the way to have it
 * as a file, there throughout, for what this browser can't play too.
 */
export function MediaBody({
  kind,
  name,
  source,
  poster,
  width,
  height,
  download,
}: {
  kind: "video" | "audio";
  name: string;
  source: MediaSource;
  /** A still from the video, if the message has one. */
  poster: MediaSource | null;
  width?: number;
  height?: number;
  download: ReactNode;
}) {
  const client = useClient();
  // What Play was pressed for: an edit that puts another file in the message needs its own.
  const [played, setPlayed] = useState<string | null>(null);
  const id = sourceId(source);
  if (played !== null && played !== id) setPlayed(null);
  const playing = played === id;
  const media = useMxcMedia(client, playing ? source : null, "playable");
  const still = useMxcMedia(client, poster && sourceUri(poster) !== sourceUri(source) ? poster : null, "image", { width: 720, height: 640, method: "scale" }, 4 * 1024 * 1024);
  // The sizes are the sender's word: whichever are given, it's kept to what fits.
  const scale = Math.min(1, width ? MAX_W / width : 1, height ? MAX_H / height : 1);
  const box = kind === "video" ? { width: width ? Math.max(1, Math.round(width * scale)) : undefined, aspectRatio: width && height ? `${width} / ${height}` : undefined } : undefined;

  let body: ReactNode;
  if (media.status === "ready") {
    const Player = kind;
    body = <Player className="msg-player" src={media.url} controls autoPlay playsInline aria-label={name} onError={media.broken} style={box} />;
  } else if (media.status === "failed") {
    const cant = media.reason === "refused";
    body = (
      <p className="msg-muted" role="alert">
        {cant ? `This ${kind} can't be played here. You can download it.` : `Couldn't play this ${kind}. `}
        {!cant && media.reason !== "invalid" && (
          <button type="button" className="btn-link" onClick={media.retry}>
            Try again
          </button>
        )}
      </p>
    );
  } else {
    body = (
      <button type="button" className={`msg-play msg-play-${kind}`} style={box} onClick={() => setPlayed(id)} disabled={playing} aria-label={`Play ${name}`}>
        {still.status === "ready" && <img src={still.url} alt="" onError={still.broken} draggable={false} />}
        <span>
          <svg viewBox="0 0 24 24" width="20" height="20" aria-hidden><path d="M8 5.5v13l10.5-6.5z" fill="currentColor"/></svg>
          {playing ? "Loading…" : "Play"}
        </span>
      </button>
    );
  }
  return (
    <div className="msg-media">
      {body}
      {download}
    </div>
  );
}
