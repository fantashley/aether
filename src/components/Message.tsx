import { useState } from "react";
import { EventStatus, EventType, MsgType, RelationType, type MatrixEvent, type Room } from "matrix-js-sdk";
import { useClient, useMxcUrl } from "../matrix/hooks";
import {
  colourSlot,
  formatTime,
  formattedHtml,
  previewText,
  replyTargetId,
  senderName,
  stripReplyFallback,
} from "../matrix/events";
import { Avatar } from "./Avatar";

const QUICK_REACTIONS = ["👍", "❤️", "😂", "🎉", "😮", "🙏"];

interface Props {
  room: Room;
  event: MatrixEvent;
  continuation: boolean;
  onReply(event: MatrixEvent): void;
}

export function Message({ room, event, continuation, onReply }: Props) {
  const client = useClient();
  const [picking, setPicking] = useState(false);
  const sender = event.getSender() ?? "";
  const own = sender === client.getUserId();
  const member = room.getMember(sender);
  const name = member?.name ?? sender;
  const failed = event.status === EventStatus.NOT_SENT;
  const sending = !!event.status && !failed;
  const eventId = event.getId();
  const canAct = !!eventId && !eventId.startsWith("~") && !event.isRedacted() && !event.status;

  async function react(key: string) {
    setPicking(false);
    if (!eventId) return;
    const mine = myReaction(room, eventId, key, client.getUserId()!);
    if (mine) await client.redactEvent(room.roomId, mine.getId()!);
    else
      await client.sendEvent(room.roomId, EventType.Reaction, {
        "m.relates_to": { rel_type: RelationType.Annotation, event_id: eventId, key },
      });
  }

  return (
    <article
      id={eventId ? `evt-${eventId}` : undefined}
      className={`msg ${own ? "own" : "other"} ${continuation ? "cont" : ""} ${sending ? "sending" : ""} ${failed ? "failed" : ""}`}
      style={{ ["--sender-c" as string]: `var(--avatar-${colourSlot(sender)})` }}
    >
      <div className="msg-gutter">
        {continuation ? (
          <time className="msg-gutter-time">{formatTime(event.getTs())}</time>
        ) : (
          <Avatar id={sender} name={name} mxc={member?.getMxcAvatarUrl()} size={36} />
        )}
      </div>

      <div className="msg-main">
        {!continuation && (
          <header className="msg-head">
            <span className="msg-sender">{name}</span>
            <time className="msg-time" dateTime={new Date(event.getTs()).toISOString()}>
              {formatTime(event.getTs())}
            </time>
          </header>
        )}
        <time className="msg-compact-time">{formatTime(event.getTs())}</time>
        <div className="msg-bubble">
          <ReplyQuote room={room} event={event} />
          <MessageBody room={room} event={event} />
          {event.replacingEvent() && !event.isRedacted() && <span className="msg-edited"> (edited)</span>}
        </div>
        {failed && (
          <p className="msg-failed">
            Not sent.{" "}
            <button className="btn-link" onClick={() => client.resendEvent(event, room)}>
              Try again
            </button>{" "}
            or{" "}
            <button className="btn-link" onClick={() => client.cancelPendingEvent(event)}>
              discard
            </button>
          </p>
        )}
        {eventId && <Reactions room={room} eventId={eventId} onToggle={react} />}
      </div>

      {canAct && (
        <div className="msg-actions" role="toolbar" aria-label="Message actions">
          <button className="icon-btn" onClick={() => setPicking((p) => !p)} aria-label="React" title="React">
            <svg viewBox="0 0 24 24" width="17" height="17" aria-hidden><circle cx="12" cy="12" r="8.5" fill="none" stroke="currentColor" strokeWidth="1.7"/><path d="M8.5 14.2a4.2 4.2 0 0 0 7 0" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round"/><circle cx="9.3" cy="10" r="1.1" fill="currentColor"/><circle cx="14.7" cy="10" r="1.1" fill="currentColor"/></svg>
          </button>
          <button className="icon-btn" onClick={() => onReply(event)} aria-label="Reply" title="Reply">
            <svg viewBox="0 0 24 24" width="17" height="17" aria-hidden><path d="M10 7L5 12l5 5M5.5 12H14a5 5 0 0 1 5 5v1" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round"/></svg>
          </button>
          {own && (
            <button
              className="icon-btn danger"
              onClick={() => {
                if (confirm("Delete this message for everyone?")) client.redactEvent(room.roomId, eventId!);
              }}
              aria-label="Delete"
              title="Delete"
            >
              <svg viewBox="0 0 24 24" width="17" height="17" aria-hidden><path d="M5 7h14M10 7V5h4v2M7 7l1 12h8l1-12" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round"/></svg>
            </button>
          )}
          {picking && (
            <div className="quick-reactions">
              {QUICK_REACTIONS.map((r) => (
                <button key={r} onClick={() => react(r)} aria-label={`React with ${r}`}>
                  {r}
                </button>
              ))}
            </div>
          )}
        </div>
      )}
    </article>
  );
}

function myReaction(room: Room, eventId: string, key: string, me: string): MatrixEvent | undefined {
  const rel = room.relations.getChildEventsForEvent(eventId, RelationType.Annotation, EventType.Reaction);
  const byKey = rel?.getSortedAnnotationsByKey()?.find(([k]) => k === key)?.[1];
  return byKey ? [...byKey].find((e) => e.getSender() === me && !e.isRedacted()) : undefined;
}

function Reactions({ room, eventId, onToggle }: { room: Room; eventId: string; onToggle(key: string): void }) {
  const client = useClient();
  const rel = room.relations.getChildEventsForEvent(eventId, RelationType.Annotation, EventType.Reaction);
  const sorted = rel?.getSortedAnnotationsByKey();
  if (!sorted?.length) return null;
  return (
    <div className="msg-reactions">
      {sorted.map(([key, set]) => {
        const live = [...set].filter((e) => !e.isRedacted());
        if (!live.length) return null;
        const mine = live.some((e) => e.getSender() === client.getUserId());
        const who = live.map((e) => senderName(room, e.getSender() ?? "")).join(", ");
        return (
          <button key={key} className={`reaction ${mine ? "mine" : ""}`} onClick={() => onToggle(key)} title={who} aria-pressed={mine}>
            <span>{key}</span>
            <span className="reaction-count">{live.length}</span>
          </button>
        );
      })}
    </div>
  );
}

function ReplyQuote({ room, event }: { room: Room; event: MatrixEvent }) {
  const targetId = replyTargetId(event);
  if (!targetId || event.isRedacted()) return null;
  const target = room.findEventById(targetId);
  const jump = () => document.getElementById(`evt-${targetId}`)?.scrollIntoView({ behavior: "smooth", block: "center" });
  return (
    <button className="reply-quote" onClick={jump} disabled={!target}>
      {target ? (
        <>
          <strong>{senderName(room, target.getSender() ?? "")}</strong>
          <span>{previewText(target)}</span>
        </>
      ) : (
        <span>Replying to an earlier message</span>
      )}
    </button>
  );
}

function MessageBody({ room, event }: { room: Room; event: MatrixEvent }) {
  if (event.isRedacted()) return <p className="msg-muted">Message deleted</p>;
  if (event.getType() === EventType.RoomMessageEncrypted || event.isDecryptionFailure())
    return <p className="msg-muted">Encrypted message. Aether can't decrypt messages yet.</p>;

  const content = event.getContent();
  if (event.getType() === EventType.Sticker) return <ImageBody content={content} />;

  switch (content.msgtype) {
    case MsgType.Image:
      return <ImageBody content={content} />;
    case MsgType.File:
    case MsgType.Video:
    case MsgType.Audio:
      return <FileBody content={content} />;
    case MsgType.Emote:
      return (
        <p className="msg-text msg-emote">
          * {senderName(room, event.getSender() ?? "")} <TextBody content={content} />
        </p>
      );
    case MsgType.Notice:
      return (
        <div className="msg-text msg-notice">
          <TextBody content={content} />
        </div>
      );
    default:
      return (
        <div className="msg-text">
          <TextBody content={content} />
        </div>
      );
  }
}

const URL_RE = /(https?:\/\/[^\s<]+[^\s<.,;:!?)\]'"])/g;
const EMOJI_ONLY = /^(?:\p{Extended_Pictographic}|\p{Emoji_Component}|\u200d|\ufe0f|\s){1,12}$/u;

function TextBody({ content }: { content: Record<string, unknown> }) {
  const html = formattedHtml(content);
  if (html) return <span className="rich" dangerouslySetInnerHTML={{ __html: html }} />;
  const body = stripReplyFallback(String(content.body ?? ""));
  const big = EMOJI_ONLY.test(body) && /\p{Extended_Pictographic}/u.test(body);
  const parts = body.split(URL_RE);
  return (
    <span className={big ? "big-emoji" : undefined}>
      {parts.map((part, i) =>
        i % 2 === 1 ? (
          <a key={i} href={part} target="_blank" rel="noreferrer noopener">
            {part}
          </a>
        ) : (
          part
        ),
      )}
    </span>
  );
}

function ImageBody({ content }: { content: Record<string, unknown> }) {
  const client = useClient();
  const info = (content.info ?? {}) as { w?: number; h?: number; thumbnail_url?: string };
  const mxc = (info.thumbnail_url ?? content.url) as string | undefined;
  const maxW = 360;
  const maxH = 320;
  const scale = info.w && info.h ? Math.min(1, maxW / info.w, maxH / info.h) : 1;
  const w = info.w ? Math.round(info.w * scale) : undefined;
  const h = info.h ? Math.round(info.h * scale) : undefined;
  const thumb = useMxcUrl(client, mxc, { width: 720, height: 640, method: "scale" });
  const full = useMxcUrl(client, content.url as string | undefined);

  if (!content.url) return <p className="msg-muted">Encrypted image. Aether can't decrypt media yet.</p>;
  return (
    <a className="msg-image" href={full ?? undefined} target="_blank" rel="noreferrer" style={{ width: w, aspectRatio: w && h ? `${w} / ${h}` : undefined }}>
      {thumb ? <img src={thumb} alt={String(content.body ?? "Image")} /> : <span className="msg-image-loading" />}
    </a>
  );
}

function FileBody({ content }: { content: Record<string, unknown> }) {
  const client = useClient();
  const url = useMxcUrl(client, content.url as string | undefined);
  const info = (content.info ?? {}) as { size?: number };
  const size = info.size ? ` (${(info.size / 1024 / 1024).toFixed(info.size > 10_485_760 ? 0 : 1)} MB)` : "";
  return (
    <a className="msg-file" href={url ?? undefined} download={String(content.body ?? "file")}>
      <svg viewBox="0 0 24 24" width="22" height="22" aria-hidden><path d="M7 3h7l5 5v13H7zM14 3v5h5" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinejoin="round"/></svg>
      <span>
        <strong>{String(content.body ?? "File")}</strong>
        <small>{url ? `Download${size}` : "Preparing…"}</small>
      </span>
    </a>
  );
}
