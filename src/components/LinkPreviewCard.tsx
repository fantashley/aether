import { useState } from "react";
import { EventType, type MatrixEvent, type Room } from "matrix-js-sdk";
import { useClient } from "../matrix/hooks";
import { chooseMedia, useMediaShows } from "../matrix/mediaPreviews";
import { ActionIcon } from "./actionIcons";
import { useMxcMedia } from "../matrix/media";
import { bundledPreviewOf, hidePreview, isPreviewHidden, previewLinkOf, useLinkPreview } from "../matrix/previews";
import { replyTargetId } from "../matrix/events";
import { useLinkPreviewsOn } from "../theme/appearance";

const TEXT_TYPES = new Set(["m.text", "m.notice", "m.emote"]);
const MAX_EDITS = 32;
/** Of an encrypted image, which can only be loaded whole. */
const MAX_IMAGE_BYTES = 5 * 1024 * 1024;

const sent = (e: MatrixEvent) => (e.getId() ?? "").startsWith("$") && !e.status && !e.isRedacted() && !e.isEncrypted();

/** Readable: until an event is decrypted, its content is whatever anyone wrote around the encrypted part. */
const read = (e: MatrixEvent) => e.getType() === EventType.RoomMessage && !e.isDecryptionFailure() && !e.isRedacted();

/**
 * Whether a message, and every edit its content may come from, is all `ok`.
 * getContent() follows edits of edits, so each one counts; a chain too long
 * (or looping) isn't.
 */
function wholeChain(event: MatrixEvent, ok: (e: MatrixEvent) => boolean): boolean {
  const seen = new Set<MatrixEvent>();
  for (let e: MatrixEvent | undefined = event; e; e = e.replacingEvent() ?? undefined) {
    if (seen.has(e) || seen.size >= MAX_EDITS || !ok(e)) return false;
    seen.add(e);
  }
  return true;
}

/**
 * A card under a message's link: title, description and image, from the
 * homeserver. In an encrypted room, or for an encrypted message, only from
 * the message itself, and nobody is asked. Not when turned off; you can hide
 * any one.
 */
export function LinkPreviewCard({ room, event }: { room: Room; event: MatrixEvent }) {
  const client = useClient();
  const linkPreviews = useLinkPreviewsOn();
  const eventId = event.getId() ?? "";
  const [hidden, setHidden] = useState(() => !!eventId && isPreviewHidden(eventId));
  const content = event.getContent();
  const eligible = linkPreviews && !hidden && typeof content.msgtype === "string" && TEXT_TYPES.has(content.msgtype);
  const secret = room.hasEncryptionStateEvent() || event.isEncrypted();
  const isReply = !!replyTargetId(event);
  const url = eligible && !secret && wholeChain(event, sent) ? previewLinkOf(content, isReply) : null;
  const asked = useLinkPreview(client, url, event.getTs());
  const preview = !secret ? asked : eligible && wholeChain(event, read) ? bundledPreviewOf(content, isReply) : null;
  const pictures = useMediaShows(client, room, eventId);
  const { url: image } = useMxcMedia(client, pictures ? preview?.image : null, "image", { width: 96, height: 96, method: "scale" }, MAX_IMAGE_BYTES);
  if (!preview) return null;

  let host = "";
  try {
    host = new URL(preview.url).hostname.replace(/^www\./, "");
  } catch {
    // previewLinkOf gives only parsed URLs.
  }
  return (
    <div className="link-preview">
      <a className="link-preview-body" href={preview.url} target="_blank" rel="noopener noreferrer nofollow">
        {image && <img className="link-preview-image" src={image} alt="" loading="lazy" />}
        <span className="link-preview-text">
          <span className="link-preview-site">{preview.siteName ?? host}</span>
          {preview.title && <strong className="link-preview-title">{preview.title}</strong>}
          {preview.description && <span className="link-preview-description">{preview.description}</span>}
        </span>
      </a>
      {preview.image && (
        <button
          type="button"
          className="icon-btn link-preview-hide link-preview-picture"
          aria-label={pictures ? "Hide picture" : "Show picture"}
          title={pictures ? "Hide picture" : "Show picture"}
          onClick={() => chooseMedia(client, eventId, !pictures)}
        >
          <ActionIcon name="hide" />
        </button>
      )}
      <button
        type="button"
        className="icon-btn link-preview-hide"
        aria-label="Hide link preview"
        title="Hide link preview"
        onClick={() => {
          hidePreview(eventId);
          setHidden(true);
        }}
      >
        <svg viewBox="0 0 24 24" width="14" height="14" aria-hidden><path d="M6 6l12 12M18 6L6 18" stroke="currentColor" strokeWidth="2" strokeLinecap="round"/></svg>
      </button>
    </div>
  );
}
