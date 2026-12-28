import { confirmAction } from "../native";
import { lazy, Suspense, useCallback, useContext, useEffect, useLayoutEffect, useMemo, useReducer, useRef, useState, type CSSProperties, type MouseEvent as ReactMouseEvent, type PointerEvent as ReactPointerEvent, type KeyboardEvent as ReactKeyboardEvent } from "react";
import { ReadReceipts } from "./ReadReceipts";
import type { Reader } from "../matrix/receipts";
import { EmojiPicker } from "./EmojiPicker";
import { copyCode, withCopyButtons } from "./codeBlocks";
import { ReactionPicture, RichText } from "./Emoticon";
import { MediaBody } from "./MediaBody";
import { VoiceBody } from "./Voice";
import { isVoice, voiceDetails } from "../matrix/voice";
import { mediaKindOf } from "../matrix/playable";
import { useLongPress } from "./useLongPress";
import { hapticTap } from "./haptics";
import { ActionIcon } from "./actionIcons";
import { ReportContext } from "./ReportDialog";
import { MessageSheet, quickReactions, type SheetAction } from "./MessageSheet";
import { recentEmoji, rememberEmoji } from "../matrix/emoji";
import { roomLink } from "../matrix/roomActions";
import { EventStatus, KnownMembership, EventType, MatrixEventEvent, MsgType, RelationType, type MatrixEvent, type Room } from "matrix-js-sdk";
import { useClient } from "../matrix/hooks";
import { chooseMedia, useMediaShows } from "../matrix/mediaPreviews";
import { canCopyImages, copyImageMxc, downloadMxc, encryptedFileOf, useMxcMedia, type MediaSource } from "../matrix/media";
import {
  canEdit,
  editableBody,
  memberColorSlot,
  failedEdits,
  formatTime,
  formattedHtml,
  hasEmoticons,
  isMxc,
  previewText,
  quotedReplyId,
  reactionShortcode,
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
import { OpenImage } from "./openImage";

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
  // Once the server has it, it's sent, though it hasn't come back in a sync yet.
  const unsent = sending && event.status !== EventStatus.SENT;
  const slow = useSlow(unsent);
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
  async function act(failure: string | (() => string | null), run: (txnId: string) => Promise<unknown>) {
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
      const said = typeof failure === "string" ? failure : failure();
      if (said) setActionError({ text: said, retry: () => void act(failure, run) });
    }
  }

  const [, redraw] = useReducer((n: number) => n + 1, 0);
  function react(key: string) {
    setAllEmoji(false);
    setPickerAnchor(null);
    if (!eventId) return;
    // Being taken back right now: this tap says whether it's wanted after all, once that's done.
    const going = takingBack(room).get(`${eventId} ${key}`);
    if (going) {
      going.again = !going.again;
      return redraw();
    }
    const mine = myReaction(room, eventId, key, client.getUserId()!);
    if (!mine) return addReaction(eventId, key);
    // (Sent, though not back in a sync yet, it can be taken back too.)
    if (mine.getId() && (!mine.status || mine.status === EventStatus.SENT)) takeBack(eventId, key, mine);
  }

  function addReaction(target: string, key: string) {
    // As others have it, so that it's named the same for everyone.
    const shortcode = isMxc(key) ? reactionShortcode(reactionsOf(room, target, key)) : undefined;
    void act(`Couldn't react with ${reactionName(room, target, key)}.`, async (txnId) => {
      // Trying again: it may be there by now.
      if (myReaction(room, target, key, client.getUserId()!)) return;
      await client.sendEvent(
        room.roomId,
        inThread,
        EventType.Reaction,
        { "m.relates_to": { rel_type: RelationType.Annotation, event_id: target, key }, ...(shortcode && { shortcode }) },
        txnId,
      );
    });
  }

  function takeBack(target: string, key: string, mine: MatrixEvent) {
    let quiet = false;
    // Refused, but wanted again by then: it's there, so nothing went wrong.
    void act(() => (quiet ? null : `Couldn't remove your ${reactionName(room, target, key)} reaction.`), async (txnId) => {
      quiet = false;
      stillWanted.get(mine)?.();
      if (mine.isRedacted()) return;
      const at = `${target} ${key}`;
      const all = takingBack(room);
      const going = { again: false };
      let state = "asked" as "asked" | "gone" | "unsure";
      // It's gone: by the server's answer, or by a sync, whichever is first (the other then changes nothing).
      const done = () => {
        state = "gone";
        stop();
        gone.add(mine);
        all.delete(at);
        leaving.delete(mine);
        redraw();
        // (Not from inside the SDK's handling of that sync.)
        if (going.again) void Promise.resolve().then(() => addReaction(target, key));
      };
      const onRedaction = (_: MatrixEvent, by: MatrixEvent) => {
        if (by.status) return; // Only our own request's echo.
        if (state === "asked" || (state === "unsure" && unanswered.get(mine)?.has(by.getUnsigned().transaction_id ?? ""))) done();
      };
      const stop = () => {
        mine.off(MatrixEventEvent.BeforeRedaction, onRedaction);
        stillWanted.delete(mine);
      };
      mine.on(MatrixEventEvent.BeforeRedaction, onRedaction);
      all.set(at, going);
      leaving.set(mine, going);
      redraw();
      try {
        await client.redactEvent(room.roomId, inThread, mine.getId()!, txnId);
      } catch (err) {
        quiet = going.again || gone.has(mine);
        if (state === "asked") {
          all.delete(at);
          leaving.delete(mine);
          // Only the answer may have been lost: if a sync shows this removal after all, or an earlier one that failed
          // so, put the reaction back.
          state = "unsure";
          unanswered.set(mine, (unanswered.get(mine) ?? new Set()).add(txnId));
          if (going.again) stillWanted.set(mine, stop);
          else stop();
          redraw();
        }
        throw err;
      }
      if (state === "asked") done();
    });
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
  const openReport = useContext(ReportContext);
  const reportable = !!openReport && !own && canAct && timelineKind(event) === "message" && room.getMyMembership() === KnownMembership.Join;
  // The version on screen. (An older server puts an edit's text in the message, and gives only the edit's ID.)
  const edit = event.replacingEvent();
  const bundled = event.getServerAggregatedRelation<{ event_id?: string; content?: object }>(RelationType.Replace);
  const report = () =>
    openReport?.({ room, event, shown: edit ?? event, shownId: edit?.getId() ?? (bundled?.content ? undefined : bundled?.event_id) ?? eventId!, name, returnFocus: article.current });
  async function deleteMessage() {
    if (await confirmAction("Delete this message for everyone?", "Delete"))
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
  // A picture that shows by itself (an image, a video's still, custom emoticons, or one in a reaction) can be hidden, and shown again.
  const pictured = imageSource ? "image" : hasStill(event.getContent()) ? "preview" : hasEmoticons(event.getContent()) || (eventId && hasPictureReactions(room, eventId)) ? "pictures" : null;
  const pictureShows = useMediaShows(client, room, eventId);
  const pictureLabel = `${pictureShows ? "Hide" : "Show"} ${pictured}`;
  const togglePicture = () => chooseMedia(client, eventId!, !pictureShows);
  function copyImage(source: MediaSource) {
    copyImageMxc(client, source).catch(() => setActionError({ text: "Couldn't copy the image.", retry: () => copyImage(source) }));
  }
  // On a touch screen, press and hold opens these in a sheet (MessageSheet),
  // under a row of quick reactions.
  const sheetActions: SheetAction[] = [
    { label: "Reply", icon: "reply", onSelect: () => onReply(event) },
    ...(threadable ? [{ label: "Reply in thread", icon: "thread" as const, onSelect: () => onOpenThread!(eventId!) }] : []),
    ...(quotable ? [{ label: "Quote", icon: "quote" as const, onSelect: () => onQuote!(event) }] : []),
    ...(imageSource
      ? canCopyImages()
        ? [{ label: "Copy image", icon: "copy" as const, onSelect: () => copyImage(imageSource) }]
        : []
      : typeof body === "string" && body
        ? [{ label: "Copy text", icon: "copy" as const, onSelect: () => void navigator.clipboard?.writeText(editableBody(event)) }]
        : []),
    ...(pictured && eventId ? [{ label: pictureLabel, icon: "hide" as const, onSelect: togglePicture }] : []),
    { label: "Copy link", icon: "link", onSelect: copyLink },
    ...(forwardable ? [{ label: "Forward", icon: "forward" as const, onSelect: () => setForwarding(true) }] : []),
    ...(pinnable ? [{ label: pinned ? "Unpin" : "Pin", icon: "pin" as const, onSelect: togglePin }] : []),
    ...(editable ? [{ label: "Edit", icon: "edit" as const, onSelect: () => onEdit(event) }] : []),
    ...(reportable ? [{ label: "Report", icon: "report" as const, onSelect: report, danger: true }] : []),
    ...(own ? [{ label: "Delete", icon: "delete" as const, onSelect: deleteMessage, danger: true }] : []),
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
        <ActionIcon name="react" />
      </button>
      <button className="icon-btn" onClick={() => onReply(event)} aria-label="Reply" data-tip="Reply">
        <ActionIcon name="reply" />
      </button>
      {threadable && (
        <button className="icon-btn" onClick={() => onOpenThread!(eventId!)} aria-label="Reply in thread" data-tip="Reply in thread">
          <ActionIcon name="thread" />
        </button>
      )}
      {quotable && (
        <button className="icon-btn" onClick={() => onQuote!(event)} aria-label="Quote" data-tip="Quote">
          <ActionIcon name="quote" />
        </button>
      )}
      {forwardable && (
        <button className="icon-btn" onClick={() => setForwarding(true)} aria-label="Forward" data-tip="Forward">
          <ActionIcon name="forward" />
        </button>
      )}
      {pinnable && (
        <button className="icon-btn" onClick={togglePin} aria-label={pinned ? "Unpin" : "Pin"} data-tip={pinned ? "Unpin" : "Pin"} aria-pressed={pinned}>
          <ActionIcon name="pin" filled={pinned} />
        </button>
      )}
      <button className="icon-btn" onClick={copyLink} aria-label={copied ? "Link copied" : "Copy link"} data-tip={copied ? "Link copied" : "Copy link"}>
        <ActionIcon name="link" />
      </button>
      {pictured && (
        <button className="icon-btn" onClick={togglePicture} aria-label={pictureLabel} data-tip={pictureLabel}>
          <ActionIcon name="hide" />
        </button>
      )}
      {editable && (
        <button className="icon-btn" onClick={() => onEdit(event)} aria-label="Edit" data-tip="Edit">
          <ActionIcon name="edit" />
        </button>
      )}
      {reportable && (
        <button className="icon-btn danger" onClick={report} aria-label="Report" data-tip="Report">
          <ActionIcon name="report" />
        </button>
      )}
      {own && (
        <button
          className="icon-btn danger"
          onClick={deleteMessage}
          aria-label="Delete"
          data-tip="Delete"
        >
          <ActionIcon name="delete" />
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
      // Focusable from script only, so focus can come back here when the
      // touch sheet closes.
      tabIndex={-1}
      id={eventId ? `${anchorPrefix}${eventId}` : undefined}
      className={`msg ${own ? "own" : "other"} ${continuation ? "cont" : ""} ${slow ? "sending" : ""} ${failed ? "failed" : ""}`}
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
      </div>
      {/* Beside the message (in the timeline's right margin, or on the
          free side of a bubble on a phone), taking no
          height: people reading on never moves the messages (#221). */}
      {readers && readers.length > 0 && <ReadReceipts room={room} readers={readers} />}

      {toolbar}
      {touchMenu && (
        <MessageSheet
          sender={own ? "You" : name}
          preview={previewText(event)}
          reactions={quickReactions(recentEmoji(), QUICK_REACTIONS)}
          mine={(key) => !!eventId && !!myReaction(room, eventId, key, client.getUserId()!)}
          onReact={(key) => {
            // A quick reaction counts as used, as one from the picker does
            // (not taking one back).
            if (!eventId || !myReaction(room, eventId, key, client.getUserId()!)) rememberEmoji(key);
            react(key);
          }}
          onMoreReactions={() => setPickerAnchor(article.current)}
          actions={sheetActions}
          onClose={() => setTouchMenu(null)}
          returnFocus={article.current}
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

/** How long sending goes unremarked: a message that's sent at once never changes look. */
export const SLOW_SEND_MS = 2_000;

/** Whether `waiting` has been so for a while. */
function useSlow(waiting: boolean): boolean {
  const [slow, setSlow] = useState(false);
  useEffect(() => {
    if (!waiting) return;
    const timer = window.setTimeout(() => setSlow(true), SLOW_SEND_MS);
    return () => {
      window.clearTimeout(timer);
      setSlow(false);
    };
  }, [waiting]);
  return waiting && slow;
}

/**
 * Your reactions taken back. The SDK keeps showing them until the deletion
 * comes back in a sync, so they're left out here from the start (and put
 * back if it fails). Here until that's settled; `again` if you've tapped
 * meanwhile to have it after all, so it shows.
 */
const leaving = new WeakMap<MatrixEvent, { again: boolean }>();
/** Those same requests by message and emoji, as a sync can drop the reaction itself before the request is answered. */
const requests = new WeakMap<Room, Map<string, { again: boolean }>>();
function takingBack(room: Room) {
  let all = requests.get(room);
  if (!all) requests.set(room, (all = new Map()));
  return all;
}
/** Taken back for good, though a sync may not show it yet. */
const gone = new WeakSet<MatrixEvent>();
/** The requests (transaction ids) to remove a reaction that failed, though the server may have done it. */
const unanswered = new WeakMap<MatrixEvent, Set<string>>();
/** Removals that failed, of reactions wanted again: how to stop watching whether they happened after all. */
const stillWanted = new WeakMap<MatrixEvent, () => void>();
const isThere = (reaction: MatrixEvent) => !reaction.isRedacted() && !gone.has(reaction) && leaving.get(reaction)?.again !== false;

function reactionsOf(room: Room, eventId: string, key: string): MatrixEvent[] {
  const rel = room.relations.getChildEventsForEvent(eventId, RelationType.Annotation, EventType.Reaction);
  return [...(rel?.getSortedAnnotationsByKey()?.find(([k]) => k === key)?.[1] ?? [])];
}

function hasPictureReactions(room: Room, eventId: string): boolean {
  const rel = room.relations.getChildEventsForEvent(eventId, RelationType.Annotation, EventType.Reaction);
  return !!rel?.getSortedAnnotationsByKey()?.some(([key, set]) => isMxc(key) && [...set].some(isThere));
}

/** A reaction as text: its emoji, or its name if it's a picture. */
const reactionName = (room: Room, eventId: string, key: string) => (isMxc(key) ? (reactionShortcode(reactionsOf(room, eventId, key)) ?? "a picture") : key);

function myReaction(room: Room, eventId: string, key: string, me: string): MatrixEvent | undefined {
  return reactionsOf(room, eventId, key).find((e) => e.getSender() === me && isThere(e));
}

export function Reactions({ room, eventId, onToggle }: { room: Room; eventId: string; onToggle(key: string): void }) {
  const client = useClient();
  const rel = room.relations.getChildEventsForEvent(eventId, RelationType.Annotation, EventType.Reaction);
  const sorted = rel?.getSortedAnnotationsByKey();
  const pictures = useMediaShows(client, room, eventId);
  if (!sorted?.length) return null;
  return (
    <div className="msg-reactions">
      {sorted.map(([key, set]) => {
        // Keys come from other people's events: only render real strings.
        if (typeof key !== "string") return null;
        const live = [...set].filter(isThere);
        if (!live.length) return null;
        const mine = live.some((e) => e.getSender() === client.getUserId());
        const names = live.map((e) => (e.getSender() === client.getUserId() ? "You" : senderName(room, e.getSender() ?? "")));
        const who = names.length > 12 ? `${names.slice(0, 12).join(", ")} and ${names.length - 12} others` : names.join(", ");
        const picture = isMxc(key);
        const name = picture ? (reactionShortcode(live) ?? "a picture") : key;
        return (
          <button
            key={key}
            className={`reaction ${mine ? "mine" : ""}`}
            onClick={() => onToggle(key)}
            data-tip={`${who} reacted with ${name}`}
            data-tip-hold=""
            aria-label={`${name}, ${live.length}: ${who}`}
            aria-pressed={mine}
          >
            {picture ? <ReactionPicture mxc={key} label={name} pictures={pictures} /> : <span>{key}</span>}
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
  const pictures = useMediaShows(client, room, event.getId());
  if (event.isRedacted()) return <p className="msg-muted">Message deleted</p>;
  const undecrypted = undecryptedText(event, !!client.getCrypto());
  if (undecrypted) return <p className="msg-muted">{undecrypted}</p>;

  const content = event.getContent();
  const isReply = !!replyTargetId(event);
  if (event.getType() === EventType.Sticker) return <ImageBody room={room} event={event} content={content} />;
  if (isPollStart(event)) return <PollBody room={room} event={event} />;

  switch (content.msgtype) {
    case MsgType.Image:
      return <ImageBody room={room} event={event} content={content} />;
    case MsgType.File:
    case MsgType.Video:
    case MsgType.Audio:
      return <PlayableBody room={room} event={event} content={content} />;
    case MsgType.Emote:
      return (
        <p className="msg-text msg-emote">
          * {senderName(room, event.getSender() ?? "")} <TextBody content={content} isReply={isReply} pictures={pictures} />
        </p>
      );
    case MsgType.Notice:
      return (
        <div className="msg-text msg-notice">
          <TextBody content={content} isReply={isReply} pictures={pictures} />
        </div>
      );
    default:
      return (
        <div className="msg-text">
          <TextBody content={content} isReply={isReply} pictures={pictures} />
        </div>
      );
  }
}

const URL_RE = /(https?:\/\/[^\s<]+[^\s<.,;:!?)\]'"])/g;
const EMOJI_ONLY = /^(?:\p{Extended_Pictographic}|\p{Emoji_Component}|\u200d|\ufe0f|\s){1,12}$/u;

function TextBody({ content, isReply, pictures }: { content: Record<string, unknown>; isReply: boolean; pictures: boolean }) {
  const formatted = formattedHtml(content);
  // The same string each time, so a re-render leaves the button's "Copied" (and a shown spoiler) as it is.
  const html = useMemo(() => formatted && withCopyButtons(formatted), [formatted]);
  if (html) return <RichText html={html} pictures={pictures} onClick={onRichClick} onAuxClick={revealSpoiler} onKeyDown={revealSpoiler} />;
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

/** A click in formatted text: on a hidden spoiler it only shows it, even on a code block in it. */
function onRichClick(e: ReactMouseEvent) {
  revealSpoiler(e);
  if (!e.defaultPrevented) copyCode(e);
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

export function originalOf(content: Record<string, unknown>): MediaSource | undefined {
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

export function ImageBody({ room, event, content }: { room: Room; event: MatrixEvent; content: Record<string, unknown> }) {
  const client = useClient();
  const shows = useMediaShows(client, room, event.getId());
  const openImage = useContext(OpenImage);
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
    shows ? preview : null,
    "image",
    { width: 720, height: 640, method: "scale" },
    typeof preview === "string" ? undefined : MAX_ENCRYPTED_PREVIEW,
  );

  if (!url && content.file) return <p className="msg-muted">This encrypted image's details are damaged, so it can't be shown.</p>;
  if (!url) return <p className="msg-muted">This image is missing its address, so it can't be shown.</p>;
  const box = { width: w, aspectRatio: w && h ? `${w} / ${h}` : undefined };
  if (!shows)
    return (
      <button type="button" className="msg-image msg-image-hidden" style={box} onClick={() => chooseMedia(client, event.getId()!, true)} aria-label={`Show ${alt}`}>
        <span className="msg-image-failed">Show image</span>
      </button>
    );
  return (
    <button
      type="button"
      className="msg-image"
      onClick={() => openImage(event)}
      aria-label={`View ${alt} full size`}
      style={box}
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
  );
}

/** Which of the viewer's buttons, or arrow keys. */
export type Step = "previous" | "next";

/** How far (px) a swipe must carry the image to close the viewer; a quicker flick (px/ms) does too. */
const SWIPE_CLOSE = 120;
const FLICK_SPEED = 0.6;
/** How long the image takes to leave the screen. */
const SWIPE_MS = 180;

/** Room left above a full-size image (see .lightbox-canvas), so the toolbar never hides any of it. */
const TOOLBAR_SPACE = 64;

/** The closest zoom, as a multiple of the image's own size. */
export const MAX_ZOOM = 2;
/** Each step of the zoom buttons and keys multiplies or divides by this. */
const ZOOM_STEP = 1.5;

/**
 * The next zoom from `current` (null: fitted) a step in or out: actual
 * size is always one of the stops, and a step out to the fitted size or
 * below is the fitted view again (null).
 */
export function zoomStep(current: number | null, fit: number, dir: 1 | -1): number | null {
  const from = current ?? fit;
  let next = dir > 0 ? from * ZOOM_STEP : from / ZOOM_STEP;
  if ((from < 1 && next > 1) || (from > 1 && next < 1)) next = 1;
  return clampZoom(next, fit);
}

/** A zoom kept between fitted (null) and MAX_ZOOM. */
export function clampZoom(scale: number, fit: number): number | null {
  // Only a rounding error's tolerance, so actual size stays a stop even for
  // an image a pixel bigger than the screen.
  if (fit >= 1 || scale <= fit * (1 + 1e-9)) return null;
  return Math.min(MAX_ZOOM, scale);
}

/**
 * The original image, fetched only once someone asks to see it, shown in
 * place (never a new tab). It opens fitted to the screen. An image larger
 * than that can be zoomed in steps up to twice its actual size (the zoom
 * buttons, + and −, ctrl or ⌘ with the scroll wheel, a trackpad pinch), or
 * straight to actual size by clicking it or the size button, and moved
 * around by dragging or scrolling; clicking it again, the size button, or
 * 0 fits it again. With others to go to (`onPrevious`, `onNext`), buttons at
 * its sides and the left and right arrow keys do. `cameBy`: which of them led here.
 */
export function Lightbox({
  mxc,
  alt,
  onClose,
  onPrevious,
  onNext,
  cameBy,
}: {
  mxc: MediaSource;
  alt: string;
  onClose(): void;
  onPrevious?(): void;
  onNext?(): void;
  cameBy?: Step;
}) {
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
  // The zoom, as a multiple of the image's own size; null: fitted to the screen.
  const [scale, setScale] = useState<number | null>(null);
  const actual = scale !== null;
  const scaleNow = useRef(scale);
  scaleNow.current = scale;
  // The fitted size, as a multiple of the image's own: below 1 when the
  // image is bigger than the screen, which is when zooming does something.
  const [fit, setFit] = useState(1);
  const zoomable = fit < 1;
  const fitNow = useRef(fit);
  fitNow.current = fit;
  const img = useRef<HTMLImageElement>(null);
  const scroller = useRef<HTMLDivElement>(null);
  // What to keep in place after zooming: a point of the image (a fraction of
  // its width and height), and where in the stage it goes (default: the middle).
  const focus = useRef<{ x: number; y: number; at?: { x: number; y: number } }>({ x: 0.5, y: 0.5 });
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
    const next = Math.min(1, (window.innerWidth - 48) / el.naturalWidth, (window.innerHeight - 80) / el.naturalHeight);
    setFit(next);
    // A zoom the new fitted size has caught up with (or a window the image
    // now fits) is the fitted view again.
    setScale((s) => (s === null ? null : clampZoom(s, next)));
  }, []);

  // The point of the image at (x, y) on screen, default the stage's middle.
  const pointAt = useCallback((x?: number, y?: number) => {
    const el = scroller.current;
    const pic = img.current;
    if (!el || !pic) return { x: 0.5, y: 0.5 };
    const box = el.getBoundingClientRect();
    const r = pic.getBoundingClientRect();
    const sx = x ?? box.left + el.clientWidth / 2;
    const sy = y ?? box.top + el.clientHeight / 2;
    const clamp = (v: number) => (Number.isFinite(v) ? Math.min(1, Math.max(0, v)) : 0.5);
    return {
      x: clamp((sx - r.left) / r.width),
      y: clamp((sy - r.top) / r.height),
      at: x === undefined || y === undefined ? undefined : { x: sx - box.left, y: sy - box.top },
    };
  }, []);

  /** Zoom to `next` (null: fit), keeping the point under (x, y), or the middle, in place. */
  const zoomTo = useCallback(
    (next: number | null, x?: number, y?: number) => {
      if (next === scaleNow.current) return;
      focus.current = pointAt(x, y);
      setScale(next);
    },
    [pointAt],
  );
  const zoomBy = useCallback((dir: 1 | -1) => zoomTo(zoomStep(scaleNow.current, fitNow.current, dir)), [zoomTo]);

  useEffect(() => {
    window.addEventListener("resize", measure);
    return () => window.removeEventListener("resize", measure);
  }, [measure]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") onClose();
      else if ((e.key === "+" || e.key === "=") && zoomable) zoomBy(1);
      else if (e.key === "-") zoomBy(-1);
      else if (e.key === "0") zoomTo(null);
      // Alt and ⌘ with an arrow go back in the browser.
      else if (e.altKey || e.metaKey || e.ctrlKey || e.shiftKey) return;
      else if (e.key === "ArrowLeft") onPrevious?.();
      else if (e.key === "ArrowRight") onNext?.();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose, onPrevious, onNext, zoomable, zoomBy, zoomTo]);

  // Ctrl or ⌘ with the scroll wheel (and a trackpad pinch, which browsers
  // send as one) zooms around the pointer, as does Safari's own pinch
  // gesture. Not passive, so the page itself doesn't zoom instead.
  const root = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const el = root.current;
    if (!el || !zoomable) return;
    const onWheel = (e: WheelEvent) => {
      if (!e.ctrlKey && !e.metaKey) return;
      e.preventDefault();
      const from = scaleNow.current ?? fitNow.current;
      zoomTo(clampZoom(from * Math.exp(-e.deltaY / 400), fitNow.current), e.clientX, e.clientY);
    };
    let gestureFrom = 1;
    const onGestureStart = (e: Event) => {
      e.preventDefault();
      gestureFrom = scaleNow.current ?? fitNow.current;
    };
    const onGestureChange = (e: Event) => {
      e.preventDefault();
      const g = e as Event & { scale: number; clientX: number; clientY: number };
      zoomTo(clampZoom(gestureFrom * g.scale, fitNow.current), g.clientX, g.clientY);
    };
    el.addEventListener("wheel", onWheel, { passive: false });
    // Safari's gesture events come from a touchscreen pinch on iOS too:
    // there, leave pinching to the browser, as before.
    const touch = window.matchMedia?.("(pointer: coarse)").matches ?? false;
    if (!touch) {
      el.addEventListener("gesturestart", onGestureStart);
      el.addEventListener("gesturechange", onGestureChange);
    }
    return () => {
      el.removeEventListener("wheel", onWheel);
      el.removeEventListener("gesturestart", onGestureStart);
      el.removeEventListener("gesturechange", onGestureChange);
    };
  }, [zoomable, zoomTo]);

  // After zooming, scroll so the point kept in place is where it was (or,
  // zooming from the buttons or keys, in the middle).
  useLayoutEffect(() => {
    const el = scroller.current;
    const pic = img.current;
    if (scale === null || !el || !pic) return;
    const { x, y, at } = focus.current;
    el.scrollLeft = x * pic.naturalWidth * scale - (at?.x ?? el.clientWidth / 2);
    el.scrollTop = TOOLBAR_SPACE + y * pic.naturalHeight * scale - (at?.y ?? el.clientHeight / 2);
  }, [scale]);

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
    if (actual) return zoomTo(null);
    if (!zoomable) return;
    zoomTo(1, e.clientX, e.clientY);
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
      ref={root}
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
              style={scale !== null && img.current ? { width: img.current.naturalWidth * scale, height: img.current.naturalHeight * scale } : undefined}
            />
            </div>
          </div>
          {/* Always there, so screen readers announce what appears in it. */}
          <div className="lightbox-status" role="status">
            {status && <span>{status}</span>}
          </div>
          <div className="lightbox-tools" onClick={(e) => e.stopPropagation()} onPointerDown={(e) => e.stopPropagation()}>
            {zoomable && (
              <>
                <button className="icon-btn" onClick={() => zoomBy(-1)} disabled={!actual} data-tip="Zoom out (−)" aria-label="Zoom out">
                  <svg viewBox="0 0 24 24" width="18" height="18" aria-hidden><circle cx="10.5" cy="10.5" r="6.5" fill="none" stroke="currentColor" strokeWidth="1.8"/><path d="M15.5 15.5L20 20M7.5 10.5h6" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round"/></svg>
                </button>
                {/* The zoom now; clicking it goes between fitted and actual size. */}
                <button className="icon-btn lightbox-zoom" onClick={() => zoomTo(actual ? null : 1)} data-tip={actual ? "Fit to screen (0)" : "Actual size"} aria-label={actual ? "Fit to screen" : "Actual size"} aria-pressed={actual}>
                  {Math.round((scale ?? fit) * 100)}%
                </button>
                <button className="icon-btn" onClick={() => zoomBy(1)} disabled={scale !== null && scale >= MAX_ZOOM} data-tip="Zoom in (+)" aria-label="Zoom in">
                  <svg viewBox="0 0 24 24" width="18" height="18" aria-hidden><circle cx="10.5" cy="10.5" r="6.5" fill="none" stroke="currentColor" strokeWidth="1.8"/><path d="M15.5 15.5L20 20M7.5 10.5h6M10.5 7.5v6" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round"/></svg>
                </button>
              </>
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
              <button className="btn btn-primary btn-sm" onClick={full.retry} autoFocus={!cameBy}>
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
      {(onPrevious || onNext) &&
        ([
          ["previous", "Previous image", "(←)", "M14.5 5.5 8 12l6.5 6.5", onPrevious],
          ["next", "Next image", "(→)", "M9.5 5.5 16 12l-6.5 6.5", onNext],
        ] as const).map(([step, label, key, path, go]) => (
          <button
            key={step}
            className={`icon-btn lightbox-step ${step}`}
            // Not disabled at either end: that would take the focus from it.
            onClick={(e) => {
              e.stopPropagation();
              go?.();
            }}
            onPointerDown={(e) => e.stopPropagation()}
            aria-disabled={!go}
            autoFocus={step === cameBy}
            data-tip={`${label} ${key}`}
            aria-label={label}
          >
            <svg viewBox="0 0 24 24" width="22" height="22" aria-hidden><path d={path} fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round"/></svg>
          </button>
        ))}
    </div>
  );
}

/** A video or audio message to play here, or any other file to download. */
/** Whether it's a video that comes with a still. (Aether used to send videos as plain files.) */
function hasStill(content: Record<string, unknown>): boolean {
  const info = infoOf(content);
  const video = content.msgtype === MsgType.Video || (content.msgtype === MsgType.File && mediaKindOf(info.mimetype) === "video");
  return video && (typeof info.thumbnail_url === "string" || !!info.thumbnail_file);
}

export function PlayableBody({ room, event, content }: { room: Room; event: MatrixEvent; content: Record<string, unknown> }) {
  const shows = useMediaShows(useClient(), room, event.getId());
  const info = infoOf(content);
  const source = originalOf(content);
  // Aether used to send these as plain files.
  const kind = content.msgtype === MsgType.Video ? "video" : content.msgtype === MsgType.Audio ? "audio" : mediaKindOf(info.mimetype);
  const file = source && content.msgtype === MsgType.File && isPdf(content) ? <PdfBody content={content} source={source} /> : <FileBody content={content} />;
  if (!kind || !source) return file;
  if (isVoice(content)) return <VoiceBody source={source} {...voiceDetails(content)} download={(compact) => <FileBody content={content} compact={compact} />} />;
  // Hidden, a video is without its still: Play is the way to see it.
  const still = shows && hasStill(content) ? previewOf(content, source) : null;
  return (
    <MediaBody
      kind={kind}
      name={text(content.body, kind)}
      source={source}
      // (Without a usable one, that's the video itself: no picture.)
      poster={still === source ? null : still}
      width={num(info.w)}
      height={num(info.h)}
      download={file}
    />
  );
}

/** " (1.2 MB)", or "" if the size isn't known. */
function sizeOf(info: Record<string, unknown>): string {
  const bytes = num(info.size);
  if (!bytes) return "";
  if (bytes < 1024 * 100) return ` (${Math.max(1, Math.round(bytes / 1024))} KB)`;
  return ` (${(bytes / 1024 / 1024).toFixed(bytes > 10_485_760 ? 0 : 1)} MB)`;
}

/** Loaded once a PDF is opened. */
const PdfViewer = lazy(() => import("./PdfViewer").then((m) => ({ default: m.PdfViewer })));

/** Whether it says it's a PDF: by its type, or by its name if the sender's app didn't know the type. */
function isPdf(content: Record<string, unknown>): boolean {
  const type = text(infoOf(content).mimetype).split(";")[0].trim().toLowerCase();
  return type === "application/pdf" || ((!type || type === "application/octet-stream") && /\.pdf$/i.test(text(content.filename) || text(content.body)));
}

/** A PDF, to read here or download. */
function PdfBody({ content, source }: { content: Record<string, unknown>; source: MediaSource }) {
  const [open, setOpen] = useState(false);
  const name = text(content.body, "file.pdf");
  return (
    <div className="msg-pdf">
      <button type="button" className="msg-file" onClick={() => setOpen(true)}>
        <svg viewBox="0 0 24 24" width="22" height="22" aria-hidden><path d="M7 3h7l5 5v13H7zM14 3v5h5M10 13h6M10 16.5h6" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinejoin="round" strokeLinecap="round"/></svg>
        <span>
          <strong>{name}</strong>
          <small>{`Open PDF${sizeOf(infoOf(content))}`}</small>
        </span>
      </button>
      <FileBody content={content} compact />
      {open && (
        <Suspense fallback={null}>
          <PdfViewer source={source} name={name} onClose={() => setOpen(false)} />
        </Suspense>
      )}
    </div>
  );
}

/** `compact`: an icon alone, beside a voice message or a PDF. */
function FileBody({ content, compact = false }: { content: Record<string, unknown>; compact?: boolean }) {
  const client = useClient();
  const [state, setState] = useState<"idle" | "busy" | "failed">("idle");
  const size = sizeOf(infoOf(content));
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

  if (compact) {
    const label = state === "busy" ? "Downloading…" : state === "failed" ? "Download failed. Try again" : "Download";
    return (
      <button type="button" className={`icon-btn ${state === "failed" ? "form-error" : ""}`} onClick={download} disabled={state === "busy"} aria-label={label} title={label}>
        <svg viewBox="0 0 24 24" width="18" height="18" aria-hidden><path d="M12 4.5v10M7.5 10.5 12 15l4.5-4.5M5.5 19h13" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round"/></svg>
      </button>
    );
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
