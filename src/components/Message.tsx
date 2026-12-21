import { useCallback, useEffect, useLayoutEffect, useRef, useState, type CSSProperties, type MouseEvent as ReactMouseEvent, type PointerEvent as ReactPointerEvent, type KeyboardEvent as ReactKeyboardEvent } from "react";
import { ReadReceipts } from "./ReadReceipts";
import type { Reader } from "../matrix/receipts";
import { EmojiPicker } from "./EmojiPicker";
import { ContextMenu, type MenuItem } from "./ContextMenu";
import { useLongPress } from "./useLongPress";
import { hapticTap } from "./haptics";
import { roomLink } from "../matrix/roomActions";
import { EventStatus, EventType, MsgType, RelationType, type MatrixEvent, type Room } from "matrix-js-sdk";
import { useClient } from "../matrix/hooks";
import { canCopyImages, copyImageMxc, downloadMxc, encryptedFileOf, useMxcMedia, type MediaSource } from "../matrix/media";
import {
  canEdit,
  editableBody,
  memberColorSlot,
  failedEdits,
  formatTime,
  formattedHtml,
  previewText,
  quotedReplyId,
  replyTargetId,
  senderName,
  stripReplyFallback,
  timelineKind,
  text,
} from "../matrix/events";
import { undecryptedText } from "../matrix/crypto";
import { Avatar } from "./Avatar";
import { LinkPreviewCard } from "./LinkPreviewCard";
import { canReplyInThread, threadIdOf, threadsOn } from "../matrix/threads";
import { ThreadSummaryLine } from "./ThreadSummary";
import { ForwardDialog } from "./ForwardDialog";
import { canForward } from "../matrix/forward";
import { useIgnoredUsers } from "../matrix/ignore";
import { usePinsHere } from "../matrix/pins";
import { isPollStart } from "../matrix/polls";
import { PollBody } from "./PollBody";

const QUICK_REACTIONS = ["👍", "❤️", "😂", "🎉", "😮", "🙏"];

interface Props {
  room: Room;
  event: MatrixEvent;
  continuation: boolean;
  onReply(event: MatrixEvent): void;
  /** Quote this message in the composer. */
  onQuote?(event: MatrixEvent): void;
  /** Show the details of a person (the sender, when their name or avatar is clicked). */
  onOpenPerson?(userId: string): void;
  onEdit(event: MatrixEvent): void;
  /** Open this message's thread (in the room's timeline; not inside a thread). */
  onOpenThread?(rootId: string): void;
  /** The prefix of this row's element id, which links and jumps find it by: "evt-" in the room, another in a thread. */
  anchorPrefix?: string;
  /** People whose latest read message is this one. */
  readers?: Reader[];
}

const QUOTABLE = new Set(["m.text", "m.notice", "m.emote"]);

export function Message({ room, event, continuation, onReply, onQuote, onEdit, onOpenPerson, onOpenThread, anchorPrefix = "evt-", readers }: Props) {
  const client = useClient();
  const moreButton = useRef<HTMLButtonElement>(null);
  const [allEmoji, setAllEmoji] = useState(false);
  const sender = event.getSender() ?? "";
  const own = sender === client.getUserId();
  const member = room.getMember(sender);
  const name = member?.name ?? sender;
  const failed = event.status === EventStatus.NOT_SENT;
  const sending = !!event.status && !failed;
  const eventId = event.getId();
  const canAct = !!eventId && !eventId.startsWith("~") && !event.isRedacted() && !event.status;
  // A reply in a thread: its reactions and deletions go with it there.
  const inThread = threadIdOf(event) ?? null;
  const threadable = !!onOpenThread && canReplyInThread(client, event);
  const thread = onOpenThread && eventId && threadsOn(client) ? room.getThread(eventId) : null;

  const [actionError, setActionError] = useState<{ text: string; retry(): void } | null>(null);
  // On a touchscreen, pressing and holding a message opens its actions.
  const article = useRef<HTMLElement>(null);
  const [touchMenu, setTouchMenu] = useState<{ x: number; y: number } | null>(null);
  const [pickerAnchor, setPickerAnchor] = useState<HTMLElement | null>(null);
  const longPress = useLongPress(
    useCallback(
      (at: { x: number; y: number }) => {
        if (!canAct) return;
        window.getSelection()?.removeAllRanges();
        hapticTap();
        setTouchMenu(at);
      },
      [canAct],
    ),
  );

  /**
   * Run a reaction or deletion. These have local echoes that the timeline
   * hides, so the "Not sent" controls never show for them: on failure, drop
   * the echo (so the reaction or pending deletion is reverted) and offer a retry.
   */
  async function act(failure: string, run: (txnId: string) => Promise<unknown>) {
    setActionError(null);
    // Our own transaction id finds the echo whatever the failure: the SDK only
    // attaches it to the error (err.event) for server errors, not for network ones.
    const txnId = client.makeTxnId();
    try {
      await run(txnId);
    } catch (err) {
      const echo = (err as { event?: MatrixEvent }).event ?? room.getEventForTxnId(txnId);
      if (echo?.status === EventStatus.NOT_SENT) {
        try {
          client.cancelPendingEvent(echo);
        } catch {
          // Already gone.
        }
      }
      setActionError({ text: failure, retry: () => void act(failure, run) });
    }
  }

  function react(key: string) {
    setAllEmoji(false);
    setPickerAnchor(null);
    if (!eventId) return;
    const mine = myReaction(room, eventId, key, client.getUserId()!);
    if (mine?.getId() && !mine.status) {
      void act(`Couldn't remove your ${key} reaction.`, (txnId) => client.redactEvent(room.roomId, inThread, mine.getId()!, txnId));
    } else if (!mine) {
      void act(`Couldn't react with ${key}.`, (txnId) =>
        client.sendEvent(
          room.roomId,
          inThread,
          EventType.Reaction,
          { "m.relates_to": { rel_type: RelationType.Annotation, event_id: eventId, key } },
          txnId,
        ),
      );
    }
  }

  const quotable = !!onQuote && QUOTABLE.has(event.getContent().msgtype as string) && !event.isRedacted();
  const editable = canEdit(event, client.getUserId());
  const forwardable = canForward(event) && !sending && !failed;
  // Pinning: in a room that offers it, for those allowed, on a message that's there.
  const pins = usePinsHere();
  const pinnable = !!pins?.can && canAct && timelineKind(event) === "message";
  const pinned = !!eventId && !!pins?.ids.includes(eventId);
  function togglePin() {
    if (!pins || !eventId) return;
    setActionError(null);
    pins.set(eventId, !pinned).catch(() => setActionError({ text: pinned ? "Couldn't unpin this message." : "Couldn't pin this message.", retry: togglePin }));
  }
  const [forwarding, setForwarding] = useState(false);
  function deleteMessage() {
    if (confirm("Delete this message for everyone?"))
      void act("Couldn't delete this message.", (txnId) => client.redactEvent(room.roomId, inThread, eventId!, txnId));
  }
  // A matrix.to link to this message, copied; the button says so for a moment.
  const [copied, setCopied] = useState(false);
  const copiedTimer = useRef<number | undefined>(undefined);
  useEffect(() => () => window.clearTimeout(copiedTimer.current), []);
  function copyLink() {
    if (!eventId) return;
    void navigator.clipboard?.writeText(roomLink(room, eventId)).then(
      () => {
        setCopied(true);
        window.clearTimeout(copiedTimer.current);
        copiedTimer.current = window.setTimeout(() => setCopied(false), 1500);
      },
      () => setActionError({ text: "Couldn't copy the link.", retry: copyLink }),
    );
  }
  const body = event.getContent().body;
  // An image's original, for Copy image.
  const imageSource = isImageEvent(event) ? originalOf(event.getContent()) : undefined;
  function copyImage(source: MediaSource) {
    copyImageMxc(client, source).catch(() => setActionError({ text: "Couldn't copy the image.", retry: () => copyImage(source) }));
  }
  const touchItems: MenuItem[] = [
    { label: "React…", onSelect: () => setPickerAnchor(article.current) },
    { label: "Reply", onSelect: () => onReply(event) },
    ...(threadable ? [{ label: "Reply in thread", onSelect: () => onOpenThread!(eventId!) }] : []),
    ...(quotable ? [{ label: "Quote", onSelect: () => onQuote!(event) }] : []),
    ...(imageSource
      ? canCopyImages()
        ? [{ label: "Copy image", onSelect: () => copyImage(imageSource) }]
        : []
      : typeof body === "string" && body
        ? [{ label: "Copy text", onSelect: () => void navigator.clipboard?.writeText(editableBody(event)) }]
        : []),
    { label: "Copy link", onSelect: copyLink },
    ...(forwardable ? [{ label: "Forward…", onSelect: () => setForwarding(true) }] : []),
    ...(pinnable ? [{ label: pinned ? "Unpin" : "Pin", onSelect: togglePin }] : []),
    ...(editable ? [{ label: "Edit", onSelect: () => onEdit(event) }] : []),
    ...(own ? [{ label: "Delete", onSelect: deleteMessage, danger: true, separator: true }] : []),
  ];

  const toolbar = canAct && (
    <div className="msg-actions" role="toolbar" aria-label="Message actions">
      {/* One React button: the picker it opens has the quick reactions along its top. */}
      <button
        ref={moreButton}
        className="icon-btn"
        onClick={() => setAllEmoji((o) => !o)}
        aria-label="React"
        data-tip="React"
        aria-expanded={allEmoji}
      >
        <svg viewBox="0 0 24 24" width="17" height="17" aria-hidden><circle cx="12" cy="12" r="8.5" fill="none" stroke="currentColor" strokeWidth="1.7"/><path d="M8.5 14.2a4.2 4.2 0 0 0 7 0" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round"/><circle cx="9.3" cy="10" r="1.1" fill="currentColor"/><circle cx="14.7" cy="10" r="1.1" fill="currentColor"/></svg>
      </button>
      <button className="icon-btn" onClick={() => onReply(event)} aria-label="Reply" data-tip="Reply">
        <svg viewBox="0 0 24 24" width="17" height="17" aria-hidden><path d="M10 7L5 12l5 5M5.5 12H14a5 5 0 0 1 5 5v1" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round"/></svg>
      </button>
      {threadable && (
        <button className="icon-btn" onClick={() => onOpenThread!(eventId!)} aria-label="Reply in thread" data-tip="Reply in thread">
          <svg viewBox="0 0 24 24" width="17" height="17" aria-hidden><path d="M5 6.5A2.5 2.5 0 0 1 7.5 4h9A2.5 2.5 0 0 1 19 6.5v6a2.5 2.5 0 0 1-2.5 2.5H11l-4 3.5V15h0.5A2.5 2.5 0 0 1 5 12.5z" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinejoin="round"/><path d="M9 8.5h6M9 11.5h4" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round"/></svg>
        </button>
      )}
      {quotable && (
        <button className="icon-btn" onClick={() => onQuote!(event)} aria-label="Quote" data-tip="Quote">
          <svg viewBox="0 0 24 24" width="17" height="17" aria-hidden><path d="M5 17.5c0-4 1.2-7.3 4.5-9.5M12.5 17.5c0-4 1.2-7.3 4.5-9.5" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round"/><circle cx="7" cy="16" r="2.2" fill="currentColor"/><circle cx="14.5" cy="16" r="2.2" fill="currentColor"/></svg>
        </button>
      )}
      {forwardable && (
        <button className="icon-btn" onClick={() => setForwarding(true)} aria-label="Forward" data-tip="Forward">
          <svg viewBox="0 0 24 24" width="17" height="17" aria-hidden><path d="M14 7l5 5-5 5M18.5 12H10a5 5 0 0 0-5 5v1" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round"/></svg>
        </button>
      )}
      {pinnable && (
        <button className="icon-btn" onClick={togglePin} aria-label={pinned ? "Unpin" : "Pin"} data-tip={pinned ? "Unpin" : "Pin"} aria-pressed={pinned}>
          <svg viewBox="0 0 24 24" width="17" height="17" aria-hidden><path d="M9 4h6l-1 5 3 3v2H7v-2l3-3-1-5zM12 14v6" fill={pinned ? "currentColor" : "none"} stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round"/></svg>
        </button>
      )}
      <button className="icon-btn" onClick={copyLink} aria-label={copied ? "Link copied" : "Copy link"} data-tip={copied ? "Link copied" : "Copy link"}>
        <svg viewBox="0 0 24 24" width="17" height="17" aria-hidden><path d="M10 14a4 4 0 0 0 5.7 0l3-3a4 4 0 0 0-5.7-5.7l-1 1M14 10a4 4 0 0 0-5.7 0l-3 3a4 4 0 0 0 5.7 5.7l1-1" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round"/></svg>
      </button>
      {editable && (
        <button className="icon-btn" onClick={() => onEdit(event)} aria-label="Edit" data-tip="Edit">
          <svg viewBox="0 0 24 24" width="17" height="17" aria-hidden><path d="M5 19l1-4L15.5 5.5a2.1 2.1 0 0 1 3 3L9 18l-4 1zM13.5 7.5l3 3" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round"/></svg>
        </button>
      )}
      {own && (
        <button
          className="icon-btn danger"
          onClick={deleteMessage}
          aria-label="Delete"
          data-tip="Delete"
        >
          <svg viewBox="0 0 24 24" width="17" height="17" aria-hidden><path d="M5 7h14M10 7V5h4v2M7 7l1 12h8l1-12" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round"/></svg>
        </button>
      )}
      {allEmoji && moreButton.current && (
        <EmojiPicker
          anchor={moreButton.current}
          label="React with an emoji"
          quick={QUICK_REACTIONS}
          onPick={react}
          onClose={() => setAllEmoji(false)}
        />
      )}
    </div>
  );

  const slot = memberColorSlot(room, sender, client.getUserId());
  return (
    <article
      ref={article}
      {...longPress}
      id={eventId ? `${anchorPrefix}${eventId}` : undefined}
      className={`msg ${own ? "own" : "other"} ${continuation ? "cont" : ""} ${sending ? "sending" : ""} ${failed ? "failed" : ""}`}
      style={{ ["--sender-c" as string]: `var(--avatar-${slot})` }}
    >
      <div className="msg-gutter">
        {continuation ? (
          <time className="msg-gutter-time">{formatTime(event.getTs())}</time>
        ) : (
          <button type="button" className="msg-person" onClick={() => onOpenPerson?.(sender)} disabled={!onOpenPerson} aria-label={`About ${name}`} tabIndex={-1}>
            <Avatar id={sender} name={name} mxc={member?.getMxcAvatarUrl()} size={36} slot={slot} />
          </button>
        )}
      </div>

      <div className="msg-main">
        {!continuation && (
          <header className="msg-head">
            <button type="button" className="msg-sender" onClick={() => onOpenPerson?.(sender)} disabled={!onOpenPerson}>
              {name}
            </button>
            <time className="msg-time" dateTime={new Date(event.getTs()).toISOString()}>
              {formatTime(event.getTs())}
            </time>
          </header>
        )}
        <time className="msg-compact-time">{formatTime(event.getTs())}</time>
        <div className="msg-bubble">
          <ReplyQuote room={room} event={event} anchorPrefix={anchorPrefix} />
          <MessageBody room={room} event={event} />
          {event.replacingEvent() && !event.isRedacted() && <span className="msg-edited"> (edited)</span>}
          <LinkPreviewCard room={room} event={event} />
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
        {own && eventId && !eventId.startsWith("~") && <FailedEdit room={room} event={event} />}
        {actionError && (
          <p className="msg-failed" role="alert">
            {actionError.text}{" "}
            <button className="btn-link" onClick={actionError.retry}>
              Try again
            </button>{" "}
            or{" "}
            <button className="btn-link" onClick={() => setActionError(null)}>
              dismiss
            </button>
          </p>
        )}
        {eventId && <Reactions room={room} eventId={eventId} onToggle={react} />}
        {thread && <ThreadSummaryLine room={room} thread={thread} onOpen={() => onOpenThread!(thread.id)} />}
        {readers && readers.length > 0 && <ReadReceipts room={room} readers={readers} />}
      </div>

      {toolbar}
      {touchMenu && (
        <ContextMenu
          x={touchMenu.x}
          y={touchMenu.y}
          label="Message actions"
          items={touchItems}
          onClose={() => setTouchMenu(null)}
          returnFocus={article.current}
          touch
        />
      )}
      {pickerAnchor && (
        <EmojiPicker
          anchor={pickerAnchor}
          label="React with an emoji"
          quick={QUICK_REACTIONS}
          onPick={react}
          onClose={() => setPickerAnchor(null)}
        />
      )}
      {/* Gone as soon as the message can't be forwarded any more (deleted meanwhile, say). */}
      {forwarding && forwardable && <ForwardDialog event={event} onClose={() => setForwarding(false)} />}
    </article>
  );
}

function myReaction(room: Room, eventId: string, key: string, me: string): MatrixEvent | undefined {
  const rel = room.relations.getChildEventsForEvent(eventId, RelationType.Annotation, EventType.Reaction);
  const byKey = rel?.getSortedAnnotationsByKey()?.find(([k]) => k === key)?.[1];
  return byKey ? [...byKey].find((e) => e.getSender() === me && !e.isRedacted()) : undefined;
}

export function Reactions({ room, eventId, onToggle }: { room: Room; eventId: string; onToggle(key: string): void }) {
  const client = useClient();
  const rel = room.relations.getChildEventsForEvent(eventId, RelationType.Annotation, EventType.Reaction);
  const sorted = rel?.getSortedAnnotationsByKey();
  if (!sorted?.length) return null;
  return (
    <div className="msg-reactions">
      {sorted.map(([key, set]) => {
        // Keys come from other people's events: only render real strings.
        if (typeof key !== "string") return null;
        const live = [...set].filter((e) => !e.isRedacted());
        if (!live.length) return null;
        const mine = live.some((e) => e.getSender() === client.getUserId());
        const names = live.map((e) => (e.getSender() === client.getUserId() ? "You" : senderName(room, e.getSender() ?? "")));
        const who = names.length > 12 ? `${names.slice(0, 12).join(", ")} and ${names.length - 12} others` : names.join(", ");
        return (
          <button
            key={key}
            className={`reaction ${mine ? "mine" : ""}`}
            onClick={() => onToggle(key)}
            data-tip={`${who} reacted with ${key}`}
            data-tip-hold=""
            aria-label={`${key}, ${live.length}: ${who}`}
            aria-pressed={mine}
          >
            <span>{key}</span>
            <span className="reaction-count">{live.length}</span>
          </button>
        );
      })}
    </div>
  );
}

function ReplyQuote({ room, event, anchorPrefix }: { room: Room; event: MatrixEvent; anchorPrefix: string }) {
  const client = useClient();
  const targetId = quotedReplyId(event, threadsOn(client));
  if (!targetId || event.isRedacted()) return null;
  // Only replies follow your ignore list, not every message.
  return <QuoteOf room={room} targetId={targetId} anchorPrefix={anchorPrefix} />;
}

function QuoteOf({ room, targetId, anchorPrefix }: { room: Room; targetId: string; anchorPrefix: string }) {
  const ignored = useIgnoredUsers(useClient());
  const found = room.findEventById(targetId);
  // A message from someone you've ignored is hidden, here too.
  if (found && ignored.has(found.getSender() ?? ""))
    return (
      <button className="reply-quote" disabled>
        <span>Replying to someone you've ignored</span>
      </button>
    );
  const target = found;
  const jump = () => document.getElementById(`${anchorPrefix}${targetId}`)?.scrollIntoView({ behavior: "smooth", block: "center" });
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
  const client = useClient();
  if (event.isRedacted()) return <p className="msg-muted">Message deleted</p>;
  const undecrypted = undecryptedText(event, !!client.getCrypto());
  if (undecrypted) return <p className="msg-muted">{undecrypted}</p>;

  const content = event.getContent();
  const isReply = !!replyTargetId(event);
  if (event.getType() === EventType.Sticker) return <ImageBody content={content} />;
  if (isPollStart(event)) return <PollBody room={room} event={event} />;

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
          * {senderName(room, event.getSender() ?? "")} <TextBody content={content} isReply={isReply} />
        </p>
      );
    case MsgType.Notice:
      return (
        <div className="msg-text msg-notice">
          <TextBody content={content} isReply={isReply} />
        </div>
      );
    default:
      return (
        <div className="msg-text">
          <TextBody content={content} isReply={isReply} />
        </div>
      );
  }
}

const URL_RE = /(https?:\/\/[^\s<]+[^\s<.,;:!?)\]'"])/g;
const EMOJI_ONLY = /^(?:\p{Extended_Pictographic}|\p{Emoji_Component}|\u200d|\ufe0f|\s){1,12}$/u;

function TextBody({ content, isReply }: { content: Record<string, unknown>; isReply: boolean }) {
  const html = formattedHtml(content);
  if (html) return <span className="rich" onClick={revealSpoiler} onAuxClick={revealSpoiler} onKeyDown={revealSpoiler} dangerouslySetInnerHTML={{ __html: html }} />;
  const body = stripReplyFallback(text(content.body), isReply);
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

/**
 * Show a hidden spoiler that was clicked (with any button), or chosen with
 * Enter or Space. The first click only reveals it: a link inside isn't
 * followed until it shows.
 */
function revealSpoiler(e: ReactMouseEvent | ReactKeyboardEvent) {
  if ("key" in e && e.key !== "Enter" && e.key !== " ") return;
  const spoiler = (e.target as Element).closest?.(".spoiler:not(.revealed)");
  if (!spoiler) return;
  e.preventDefault();
  e.stopPropagation();
  spoiler.classList.add("revealed");
  spoiler.removeAttribute("role");
  spoiler.removeAttribute("tabindex");
  spoiler.removeAttribute("aria-label");
}

/** Event content is untrusted: read fields by their runtime type, not a type assertion. */
function num(v: unknown): number | undefined {
  return typeof v === "number" && Number.isFinite(v) && v > 0 ? v : undefined;
}
function infoOf(content: Record<string, unknown>): Record<string, unknown> {
  return content.info && typeof content.info === "object" ? (content.info as Record<string, unknown>) : {};
}

/** The most of an encrypted image (thumbnail or original) fetched for an inline preview; more only when opened. */
const MAX_ENCRYPTED_PREVIEW = 4 * 1024 * 1024;

/**
 * Where an attachment's original is: an mxc:// URI, or an encrypted file
 * (with the type its event gives it). Undefined if the content has neither
 * usable one.
 */
function isImageEvent(event: MatrixEvent): boolean {
  return event.getType() === EventType.Sticker || (event.getType() === EventType.RoomMessage && event.getContent().msgtype === MsgType.Image);
}

function originalOf(content: Record<string, unknown>): MediaSource | undefined {
  if (typeof content.url === "string") return content.url;
  const file = encryptedFileOf(content.file);
  const mimetype = infoOf(content).mimetype;
  return file ? { file, mimetype: typeof mimetype === "string" ? mimetype : undefined } : undefined;
}

/**
 * What to show inline for an image: its thumbnail when it has a usable one,
 * else the original; for an encrypted original, only when it's small enough
 * (the server can't make thumbnails of ciphertext).
 */
function previewOf(content: Record<string, unknown>, original: MediaSource): MediaSource | null {
  const info = infoOf(content);
  if (typeof original === "string") {
    // A thumbnail that isn't a valid mxc:// URI is ignored in favor of the original's thumbnail.
    return typeof info.thumbnail_url === "string" && info.thumbnail_url.startsWith("mxc://") ? info.thumbnail_url : original;
  }
  const thumbFile = encryptedFileOf(info.thumbnail_file);
  const thumbInfo = info.thumbnail_info && typeof info.thumbnail_info === "object" ? (info.thumbnail_info as Record<string, unknown>) : {};
  if (thumbFile) {
    return { file: thumbFile, mimetype: typeof thumbInfo.mimetype === "string" ? thumbInfo.mimetype : undefined };
  }
  const size = num(info.size);
  return size !== undefined && size <= MAX_ENCRYPTED_PREVIEW ? original : null;
}

function ImageBody({ content }: { content: Record<string, unknown> }) {
  const client = useClient();
  const [viewing, setViewing] = useState(false);
  const info = infoOf(content);
  const url = originalOf(content);
  const preview = url ? previewOf(content, url) : null;
  const iw = num(info.w);
  const ih = num(info.h);
  const maxW = 360;
  const maxH = 320;
  const scale = iw && ih ? Math.min(1, maxW / iw, maxH / ih) : 1;
  const w = iw ? Math.round(iw * scale) : undefined;
  const h = ih ? Math.round(ih * scale) : undefined;
  const alt = text(content.body, "Image");
  // An encrypted preview is fetched only up to the limit, whatever the event claims its size is.
  const thumb = useMxcMedia(
    client,
    preview,
    "image",
    { width: 720, height: 640, method: "scale" },
    typeof preview === "string" ? undefined : MAX_ENCRYPTED_PREVIEW,
  );

  if (!url && content.file) return <p className="msg-muted">This encrypted image's details are damaged, so it can't be shown.</p>;
  if (!url) return <p className="msg-muted">This image is missing its address, so it can't be shown.</p>;
  return (
    <>
      <button
        type="button"
        className="msg-image"
        onClick={() => setViewing(true)}
        aria-label={`View ${alt} full size`}
        style={{ width: w, aspectRatio: w && h ? `${w} / ${h}` : undefined }}
      >
        {!preview ? (
          <span className="msg-image-failed">{alt}: large encrypted image. Open to view.</span>
        ) : thumb.status === "ready" ? (
          // Not draggable: on iOS a held image lifts out as a drag, which
          // hides and closes the press-and-hold menu.
          <img src={thumb.url} alt={alt} onError={thumb.broken} draggable={false} />
        ) : thumb.status === "failed" ? (
          // Still clickable: the lightbox explains and offers a retry or download.
          <span className="msg-image-failed">{alt}: preview unavailable</span>
        ) : (
          <span className="msg-image-loading" />
        )}
      </button>
      {viewing && <Lightbox mxc={url} alt={alt} onClose={() => setViewing(false)} />}
    </>
  );
}

/** How far (px) a swipe must carry the image to close the viewer; a quicker flick (px/ms) does too. */
const SWIPE_CLOSE = 120;
const FLICK_SPEED = 0.6;
/** How long the image takes to leave the screen. */
const SWIPE_MS = 180;

/** Room left above a full-size image (see .lightbox-canvas), so the toolbar never hides any of it. */
const TOOLBAR_SPACE = 64;

/**
 * The original image, fetched only once someone asks to see it, shown in
 * place (never a new tab). It opens fitted to the screen; an image larger
 * than that can be shown at its actual size (click it, the button, or +)
 * and moved around by dragging or scrolling, then fitted again (click,
 * the button, or −).
 */
export function Lightbox({ mxc, alt, onClose }: { mxc: MediaSource; alt: string; onClose(): void }) {
  const client = useClient();
  const full = useMxcMedia(client, mxc, "image");
  const [download, setDownload] = useState<"idle" | "busy" | "failed">("idle");
  const [copy, setCopy] = useState<"idle" | "copied" | "failed">("idle");
  const copyTimer = useRef<number | undefined>(undefined);
  useEffect(() => () => window.clearTimeout(copyTimer.current), []);
  function copyOriginal() {
    window.clearTimeout(copyTimer.current);
    setCopy("idle");
    // An earlier failed Save isn't news any more.
    setDownload((d) => (d === "failed" ? "idle" : d));
    copyImageMxc(client, mxc).then(
      () => setCopy("copied"),
      () => setCopy("failed"),
    );
  }
  // The result shows for a moment (a failure for longer): tooltips don't
  // show on touchscreens, so it's said on screen, and to screen readers.
  useEffect(() => {
    if (copy === "idle") return;
    copyTimer.current = window.setTimeout(() => setCopy("idle"), copy === "failed" ? 4000 : 1500);
    return () => window.clearTimeout(copyTimer.current);
  }, [copy]);
  const status =
    copy === "copied" ? "Image copied" : copy === "failed" ? "Couldn't copy the image." : download === "failed" ? "Couldn't save the image." : "";
  const [actual, setActual] = useState(false);
  // Whether the image is bigger than the screen, so zooming does something.
  const [zoomable, setZoomable] = useState(false);
  const img = useRef<HTMLImageElement>(null);
  const scroller = useRef<HTMLDivElement>(null);
  // Where to center after zooming in: a fraction of the image's width and height.
  const focus = useRef<{ x: number; y: number }>({ x: 0.5, y: 0.5 });
  // A drag, followed for the pointer that started it only. `pinch`: a second
  // finger came down, so it's no swipe (and no click).
  const drag = useRef<{
    id: number;
    x: number;
    y: number;
    left: number;
    top: number;
    moved: boolean;
    touch: boolean;
    at: number;
    pinch?: boolean;
  } | null>(null);
  // Swiping the fitted image away on a touch screen: how far it's moved
  // (px, up or down), and whether it's springing back or leaving.
  const [swipe, setSwipe] = useState<{ dy: number; settling?: "back" | "away" }>({ dy: 0 });
  const leaving = useRef<number | undefined>(undefined);
  useEffect(() => () => window.clearTimeout(leaving.current), []);

  const measure = useCallback(() => {
    const el = img.current;
    if (!el || !el.naturalWidth) return;
    // The stage fills the window, less the fitted image's padding.
    setZoomable(el.naturalWidth > window.innerWidth - 48 || el.naturalHeight > window.innerHeight - 80);
  }, []);

  useEffect(() => {
    window.addEventListener("resize", measure);
    return () => window.removeEventListener("resize", measure);
  }, [measure]);

  const zoomIn = useCallback((at?: { x: number; y: number }) => {
    focus.current = at ?? { x: 0.5, y: 0.5 };
    setActual(true);
  }, []);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") onClose();
      else if ((e.key === "+" || e.key === "=") && zoomable) zoomIn();
      else if (e.key === "-" || e.key === "0") setActual(false);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose, zoomable, zoomIn]);

  // After zooming in, scroll so the spot that was clicked is in the middle.
  useLayoutEffect(() => {
    const el = scroller.current;
    const pic = img.current;
    if (!actual || !el || !pic) return;
    el.scrollLeft = focus.current.x * pic.naturalWidth - el.clientWidth / 2;
    el.scrollTop = TOOLBAR_SPACE + focus.current.y * pic.naturalHeight - el.clientHeight / 2;
  }, [actual]);

  async function saveOriginal() {
    setDownload("busy");
    try {
      await downloadMxc(client, mxc, alt);
      setDownload("idle");
    } catch {
      setDownload("failed");
    }
  }

  function onImageClick(e: ReactMouseEvent<HTMLImageElement>) {
    e.stopPropagation();
    if (drag.current?.moved) return; // The end of a drag, not a click.
    if (actual) return setActual(false);
    if (!zoomable) return;
    const r = e.currentTarget.getBoundingClientRect();
    zoomIn({ x: (e.clientX - r.left) / r.width, y: (e.clientY - r.top) / r.height });
  }

  // A drag (in either mode) is never a click; at actual size it moves the image.
  function onPointerDown(e: ReactPointerEvent<HTMLDivElement>) {
    const el = scroller.current;
    if (!el || e.button !== 0) return;
    if (drag.current && drag.current.id !== e.pointerId) return; // Another finger: see onAnyPointerDown.
    drag.current = {
      id: e.pointerId,
      x: e.clientX,
      y: e.clientY,
      left: el.scrollLeft,
      top: el.scrollTop,
      moved: false,
      touch: e.pointerType === "touch",
      at: Date.now(),
    };
  }
  // Another finger landing anywhere in the viewer (the backdrop a swipe has
  // uncovered too): a pinch, not a swipe. Put the image back.
  function onAnyPointerDown(e: ReactPointerEvent<HTMLElement>) {
    const d = drag.current;
    if (!d || d.id === e.pointerId) return;
    d.pinch = true;
    d.moved = true;
    if (swipe.settling !== "away" && swipe.dy) setSwipe({ dy: 0, settling: "back" });
  }
  function onPointerMove(e: ReactPointerEvent<HTMLElement>) {
    const d = drag.current;
    const el = scroller.current;
    if (!d || !el || d.id !== e.pointerId) return;
    if (d.pinch) return;
    const dx = e.clientX - d.x;
    const dy = e.clientY - d.y;
    if (!d.moved && Math.hypot(dx, dy) < 4) return;
    if (!d.moved) {
      try {
        el.setPointerCapture(e.pointerId);
      } catch {
        // Not every pointer can be captured; dragging still works without it.
      }
    }
    d.moved = true;
    if (!actual) {
      // Fitted, by touch: the image follows your finger up or down.
      if (d.touch && swipe.settling !== "away") setSwipe({ dy });
      return;
    }
    el.scrollLeft = d.left - dx;
    el.scrollTop = d.top - dy;
  }
  function onPointerUp(e: ReactPointerEvent<HTMLElement>) {
    const d = drag.current;
    // Another finger lifting: the drag is still the first one's.
    if (d && d.id !== e.pointerId) return;
    if (d?.touch && d.moved && !d.pinch && !actual && swipe.settling !== "away") {
      const dy = e.clientY - d.y;
      const speed = Math.abs(dy) / Math.max(1, Date.now() - d.at);
      // Far enough, or flicked: off the screen it goes, then the viewer closes.
      if (e.type === "pointerup" && (Math.abs(dy) > SWIPE_CLOSE || (speed > FLICK_SPEED && Math.abs(dy) > 30))) {
        setSwipe({ dy: Math.sign(dy) * window.innerHeight, settling: "away" });
        leaving.current = window.setTimeout(onClose, SWIPE_MS);
      } else setSwipe({ dy: 0, settling: "back" });
    }
    // Keep `moved` until the click that follows has seen it.
    setTimeout(() => (drag.current = null), 0);
  }

  return (
    // Drags are followed on the whole viewer, so one that ends anywhere
    // (the backdrop, the toolbar) is never taken for a click.
    <div
      className="lightbox"
      // The backdrop fades as the image is swiped away.
      style={swipe.dy ? ({ "--swipe-fade": String(Math.max(0, 1 - Math.abs(swipe.dy) / (window.innerHeight * 0.6))) } as CSSProperties) : undefined}
      data-swipe={swipe.settling}
      role="dialog"
      aria-modal="true"
      aria-label={alt}
      onClick={() => !drag.current?.moved && onClose()}
      onPointerDownCapture={onAnyPointerDown}
      onPointerMove={onPointerMove}
      onPointerUp={onPointerUp}
      onPointerCancel={onPointerUp}
    >
      {full.status === "ready" ? (
        <>
          <div
            ref={scroller}
            className={`lightbox-stage ${actual ? "actual" : "fit"}`}
            onPointerDown={onPointerDown}
            style={!actual && swipe.dy ? { transform: `translateY(${swipe.dy}px)` } : undefined}
            onTransitionEnd={() => swipe.settling === "back" && setSwipe({ dy: 0 })}
          >
            <div className="lightbox-canvas">
            <img
              ref={img}
              src={full.url}
              alt={alt}
              onError={full.broken}
              onLoad={measure}
              onClick={onImageClick}
              draggable={false}
              className={actual ? "zoom-out" : zoomable ? "zoom-in" : ""}
            />
            </div>
          </div>
          {/* Always there, so screen readers announce what appears in it. */}
          <div className="lightbox-status" role="status">
            {status && <span>{status}</span>}
          </div>
          <div className="lightbox-tools" onClick={(e) => e.stopPropagation()} onPointerDown={(e) => e.stopPropagation()}>
            {zoomable && (
              <button className="icon-btn" onClick={() => (actual ? setActual(false) : zoomIn())} data-tip={actual ? "Fit to screen (−)" : "Actual size (+)"} aria-label={actual ? "Fit to screen" : "Actual size"} aria-pressed={actual}>
                {actual ? (
                  <svg viewBox="0 0 24 24" width="18" height="18" aria-hidden><circle cx="10.5" cy="10.5" r="6.5" fill="none" stroke="currentColor" strokeWidth="1.8"/><path d="M15.5 15.5L20 20M7.5 10.5h6" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round"/></svg>
                ) : (
                  <svg viewBox="0 0 24 24" width="18" height="18" aria-hidden><circle cx="10.5" cy="10.5" r="6.5" fill="none" stroke="currentColor" strokeWidth="1.8"/><path d="M15.5 15.5L20 20M7.5 10.5h6M10.5 7.5v6" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round"/></svg>
                )}
              </button>
            )}
            {canCopyImages() && (
              <button
                className="icon-btn"
                onClick={copyOriginal}
                data-tip={copy === "copied" ? "Copied" : copy === "failed" ? "Couldn't copy. Try again" : "Copy image"}
                aria-label={copy === "copied" ? "Image copied" : "Copy image"}
              >
                <svg viewBox="0 0 24 24" width="18" height="18" aria-hidden><rect x="8.5" y="8.5" width="11" height="11" rx="2" fill="none" stroke="currentColor" strokeWidth="1.8"/><path d="M15.5 5.5v-.5a1.5 1.5 0 0 0-1.5-1.5H6A2.5 2.5 0 0 0 3.5 6v8a1.5 1.5 0 0 0 1.5 1.5h.5" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round"/></svg>
              </button>
            )}
            <button className="icon-btn" onClick={saveOriginal} disabled={download === "busy"} data-tip={download === "failed" ? "Couldn't save. Try again" : "Save"} aria-label="Save">
              <svg viewBox="0 0 24 24" width="18" height="18" aria-hidden><path d="M12 4v11M7 10.5l5 5 5-5M5 19.5h14" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round"/></svg>
            </button>
            <button className="icon-btn" onClick={onClose} data-tip="Close (Esc)" aria-label="Close">
              <svg viewBox="0 0 24 24" width="18" height="18" aria-hidden><path d="M6 6l12 12M18 6L6 18" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round"/></svg>
            </button>
          </div>
        </>
      ) : full.status === "failed" ? (
        // Clicks inside the panel shouldn't close the lightbox.
        <div className="lightbox-panel" role="alert" onClick={(e) => e.stopPropagation()}>
          {full.reason === "refused" ? (
            <p>
              Aether can't show this image here{full.mediaType ? ` (${full.mediaType})` : ""}. You can save the original
              file instead.
            </p>
          ) : full.reason === "invalid" ? (
            <p>This image's address isn't valid, so it can't be loaded.</p>
          ) : (
            <p>Couldn't load the full-size image.</p>
          )}
          {download === "failed" && <p className="form-error">The download failed too.</p>}
          <div className="lightbox-actions">
            {full.reason === "invalid" ? null : full.reason === "refused" ? (
              <button className="btn btn-primary btn-sm" onClick={saveOriginal} disabled={download === "busy"}>
                {download === "busy" ? "Downloading…" : "Download"}
              </button>
            ) : (
              <button className="btn btn-primary btn-sm" onClick={full.retry} autoFocus>
                Try again
              </button>
            )}
            <button className="btn btn-sm" onClick={onClose}>
              Close
            </button>
          </div>
        </div>
      ) : (
        <span className="msg-image-loading" aria-label="Loading image" />
      )}
    </div>
  );
}

function FileBody({ content }: { content: Record<string, unknown> }) {
  const client = useClient();
  const [state, setState] = useState<"idle" | "busy" | "failed">("idle");
  const bytes = num(infoOf(content).size);
  const size = bytes ? ` (${(bytes / 1024 / 1024).toFixed(bytes > 10_485_760 ? 0 : 1)} MB)` : "";
  const name = text(content.body, "file");

  async function download() {
    setState("busy");
    try {
      // Fetched on click only, and always as an inert download.
      const source = originalOf(content);
      if (!source) throw new Error("no usable address");
      await downloadMxc(client, source, name);
      setState("idle");
    } catch {
      setState("failed");
    }
  }

  return (
    <button type="button" className="msg-file" onClick={download} disabled={state === "busy"}>
      <svg viewBox="0 0 24 24" width="22" height="22" aria-hidden><path d="M7 3h7l5 5v13H7zM14 3v5h5" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinejoin="round"/></svg>
      <span>
        <strong>{name}</strong>
        <small>{state === "busy" ? "Downloading…" : state === "failed" ? "Download failed. Try again" : `Download${size}`}</small>
      </span>
    </button>
  );
}

/**
 * This message's newest edit, if it failed: retry it (while the message can
 * still be edited) or discard it. Obsolete failures go with either.
 */
export function FailedEdit({ room, event }: { room: Room; event: MatrixEvent }) {
  const client = useClient();
  const { retry, stale } = failedEdits(room, event);
  if (!retry) return null;
  const discard = () => [...stale, retry].forEach((e) => cancel(client, e));
  const editable = canEdit(event, client.getUserId());
  return (
    <p className="msg-failed" role="alert">
      {editable ? "Your edit wasn't saved." : "Your edit wasn't saved, and this message can't be edited anymore."}{" "}
      {editable && (
        <>
          <button
            className="btn-link"
            onClick={() => {
              // Checked again now: it may have been deleted since this rendered.
              if (!canEdit(event, client.getUserId())) return discard();
              stale.forEach((e) => cancel(client, e));
              client.resendEvent(retry, room).catch(() => {});
            }}
          >
            Try again
          </button>{" "}
          or{" "}
        </>
      )}
      <button className="btn-link" onClick={discard}>
        discard it
      </button>
    </p>
  );
}

function cancel(client: ReturnType<typeof useClient>, event: MatrixEvent) {
  try {
    client.cancelPendingEvent(event);
  } catch {
    // Already sent or gone.
  }
}
