import { isVoice } from "./voice";
import DOMPurify from "dompurify";
import { EventStatus, EventType, MsgType, RelationType, type MatrixEvent, type Room } from "matrix-js-sdk";
import { threadEchoes } from "./threadEchoes";
import { isPollStart, pollOf } from "./polls";
import { isCallNotice } from "./calls";

/**
 * Event content is untrusted (anyone in a room can send any JSON): read a
 * field as a string only if it is one. Never String() or interpolate it
 * directly, since an object with a broken toString throws.
 */
export function text(v: unknown, fallback = ""): string {
  return typeof v === "string" ? v : fallback;
}

export function senderName(room: Room, userId: string): string {
  return room.getMember(userId)?.name ?? userId;
}

/**
 * Strip the legacy "> <@user> quoted text" reply fallback from a plain body.
 * Only replies carry one: anything else starting with "> " is a real quote.
 */
export function stripReplyFallback(body: string, isReply: boolean): string {
  // "> * <" is the fallback quoting an emote.
  if (!isReply || !(body.startsWith("> <") || body.startsWith("> * <"))) return body;
  const lines = body.split("\n");
  let i = 0;
  while (i < lines.length && lines[i].startsWith("> ")) i++;
  if (i > 0 && lines[i] === "") i++;
  return i > 0 ? lines.slice(i).join("\n") : body;
}

DOMPurify.addHook("afterSanitizeAttributes", (node) => {
  if (node.tagName === "A") {
    node.setAttribute("target", "_blank");
    node.setAttribute("rel", "noreferrer noopener");
  }
  // A spoiler: hidden until clicked (or Enter, with the keyboard). Its reason, if any, stays in data-mx-spoiler.
  // One inside another is just part of it: revealed with it, its reason never shown before then.
  if (node.tagName === "SPAN" && node.hasAttribute("data-mx-spoiler") && node.parentElement?.closest("span[data-mx-spoiler]")) {
    node.removeAttribute("data-mx-spoiler");
  }
  if (node.tagName === "SPAN" && node.hasAttribute("data-mx-spoiler")) {
    node.setAttribute("class", "spoiler");
    node.setAttribute("tabindex", "0");
    node.setAttribute("role", "button");
    const reason = node.getAttribute("data-mx-spoiler")?.trim();
    node.setAttribute("aria-label", reason ? `Spoiler: ${reason}. Show it` : "Spoiler. Show it");
  }
});

const MXC = /^mxc:\/\/(?:\[[\da-f:.]+\]|[\w.-]+)(?::\d+)?\/[\w-]+$/i;
export const isMxc = (v: unknown): v is string => typeof v === "string" && MXC.test(v);

// Images in a message become the text that describes them: only removed,
// they'd leave no sign that something was there. Put in as text, never read
// as HTML; the image itself then goes, as no allowed tag. A custom emoticon's
// text goes in a span that says where its picture is, for RichText to show.
// (A sender can't write such a span: its attribute isn't allowed.)
DOMPurify.addHook("uponSanitizeElement", (node) => {
  if (!(node instanceof Element) || node.tagName !== "IMG") return;
  const label = node.getAttribute("alt")?.trim() || node.getAttribute("title")?.trim() || "";
  const mxc = node.getAttribute("src");
  if (!node.hasAttribute("data-mx-emoticon") || !isMxc(mxc)) return node.before(label);
  const place = document.createElement("span");
  const name = document.createElement("span");
  name.textContent = label || "emoticon";
  place.dataset.mxc = mxc;
  place.append(name);
  node.before(place);
});

const ALLOWED_TAGS = [
  "font", "del", "s", "h1", "h2", "h3", "h4", "h5", "h6", "blockquote", "p", "a", "ul", "ol",
  "sup", "sub", "li", "b", "i", "u", "strong", "em", "strike", "code", "hr", "br", "div",
  "table", "thead", "tbody", "tr", "th", "td", "caption", "pre", "span", "details", "summary",
];

/** Sanitized HTML for formatted messages, or null when the body is plain text. */
export function formattedHtml(content: Record<string, unknown>): string | null {
  if (content.format !== "org.matrix.custom.html" || typeof content.formatted_body !== "string") return null;
  const withoutReply = content.formatted_body.replace(/<mx-reply>[\s\S]*?<\/mx-reply>/gi, "");
  return DOMPurify.sanitize(withoutReply, {
    ALLOWED_TAGS,
    ALLOWED_ATTR: ["href", "data-mx-color", "data-mx-bg-color", "data-mx-spoiler", "color", "start", "class"],
    // Aether reads some itself (data-tip, data-mxc): only those above are a sender's to give.
    ALLOW_DATA_ATTR: false,
    // Not addresses, so not held to the rule for those.
    ADD_URI_SAFE_ATTR: ["data-mx-color", "data-mx-bg-color", "data-mx-spoiler"],
    ALLOWED_URI_REGEXP: /^(?:https?|mailto|matrix):/i,
  });
}

/** Whether a message has custom emoticons in it that can be shown. */
export function hasEmoticons(content: Record<string, unknown>): boolean {
  // Looked for in the text first, so that few messages are read twice.
  return typeof content.formatted_body === "string" && /data-mx-emoticon/i.test(content.formatted_body) && !!formattedHtml(content)?.includes("<span data-mxc=");
}

export function replyTargetId(event: MatrixEvent): string | undefined {
  const rel = event.getWireContent()["m.relates_to"] as { "m.in_reply_to"?: { event_id?: unknown } } | undefined;
  const id = rel?.["m.in_reply_to"]?.event_id;
  return typeof id === "string" && id ? id : undefined;
}

/**
 * The message a reply quotes, for its quote card: not a thread reply's
 * fallback pointer (to the thread's previous message, for clients without
 * threads), when threads are shown as threads.
 */
export function quotedReplyId(event: MatrixEvent, threads: boolean): string | undefined {
  const rel = event.getWireContent()["m.relates_to"] as { rel_type?: unknown; is_falling_back?: unknown } | undefined;
  if (threads && rel?.rel_type === "m.thread" && rel.is_falling_back === true) return undefined;
  return replyTargetId(event);
}

/** One-line preview of a message, for replies and the room list. */
export function previewText(event: MatrixEvent | undefined): string {
  if (!event) return "";
  if (event.isRedacted()) return "Message deleted";
  if (event.isDecryptionFailure()) return "Encrypted message (couldn't be decrypted)";
  if (event.getType() === EventType.RoomMessageEncrypted) return "Encrypted message";
  const content = event.getContent();
  switch (content.msgtype) {
    case MsgType.Image:
      return "Image";
    case MsgType.Video:
      return "Video";
    case MsgType.Audio:
      return isVoice(content) ? "Voice message" : "Audio";
    case MsgType.File:
      return `File: ${text(content.body)}`;
  }
  if (event.getType() === EventType.Sticker) return "Sticker";
  if (isPollStart(event)) {
    const poll = pollOf(event);
    return poll ? `Poll: ${poll.question.split("\n")[0]}` : "Poll";
  }
  // Never a spoiler's hidden text (in the room list, a notification, the
  // touch sheet...): its plain body has it in the clear.
  if (typeof content.formatted_body === "string" && /data-mx-spoiler/i.test(content.formatted_body)) return "Message with a spoiler";
  return stripReplyFallback(text(content.body), !!replyTargetId(event)).split("\n")[0];
}

export function isEdit(event: MatrixEvent): boolean {
  return (event.getWireContent()["m.relates_to"] as { rel_type?: string } | undefined)?.rel_type === RelationType.Replace;
}

const EDITABLE = new Set<string>([MsgType.Text, MsgType.Emote, MsgType.Notice]);

/** Whether `userId` can edit `event`: their own sent text message, not deleted and not itself an edit. */
export function canEdit(event: MatrixEvent, userId: string | null): boolean {
  const id = event.getId();
  return (
    !!userId &&
    event.getSender() === userId &&
    event.getType() === EventType.RoomMessage &&
    !!id &&
    !id.startsWith("~") &&
    !event.status &&
    !event.isRedacted() &&
    !isEdit(event) &&
    EDITABLE.has(event.getContent().msgtype as string)
  );
}

/** The text to edit: the message as now shown (after earlier edits), without any reply quote. */
export function editableBody(event: MatrixEvent): string {
  return stripReplyFallback(text(event.getContent().body), !!replyTargetId(event));
}

/**
 * The failed edits of `eventId`. Edits are hidden in the timeline, so the
 * message they edit offers to retry or discard them; the SDK keeps them (in
 * the live timeline, in the order they were made) whatever the composer
 * does meanwhile. Only the newest edit of the message, if it failed, can be
 * retried (`retry`): a failure followed by any later edit (sent, sending, or
 * from elsewhere) is obsolete (`stale`), never to be sent over it.
 */
export function failedEdits(room: Room, original: MatrixEvent): { retry: MatrixEvent | null; stale: MatrixEvent[] } {
  const eventId = original.getId();
  const sender = original.getSender();
  // Only the sender's own edits count: anyone can relate an m.replace to
  // a message, but only the sender's can edit it.
  // A thread reply's edits are in its thread's timeline.
  // Where the SDK keeps them is where it keeps the message. In a thread,
  // its failed ones are only in the thread's record of echoes (the SDK
  // keeps a pending thread event in no timeline), so the two are merged in
  // the order they were sent: a later edit, sent from anywhere, supersedes
  // an earlier failure.
  const where = room.eventShouldLiveIn(original);
  const threadId = !where.shouldLiveInRoom && where.threadId ? where.threadId : null;
  const candidates = threadId
    ? [...new Set([...(room.getThread(threadId)?.liveTimeline.getEvents() ?? []), ...threadEchoes(room, threadId)])].sort(
        (a, b) => a.getTs() - b.getTs(),
      )
    : room.getLiveTimeline().getEvents();
  const edits = candidates
    .filter(
      (e) =>
        e.status !== EventStatus.CANCELLED &&
        e.getSender() === sender &&
        (e.getType() === EventType.RoomMessage || e.getType() === EventType.RoomMessageEncrypted) &&
        isEdit(e) &&
        (e.getWireContent()["m.relates_to"] as { event_id?: string } | undefined)?.event_id === eventId,
    );
  const latest = edits[edits.length - 1];
  const retry = latest?.status === EventStatus.NOT_SENT ? latest : null;
  return { retry, stale: edits.filter((e) => e !== retry && e.status === EventStatus.NOT_SENT) };
}

/** An edit of `original` to `body`: m.new_content, with a "* " fallback for clients without edits. */
export function editContent(original: MatrixEvent, body: string, html: string | null = null, mentioned?: string[]): Record<string, unknown> {
  const msgtype = original.getContent().msgtype as string;
  const formatted = html ? { format: "org.matrix.custom.html", formatted_body: html } : {};
  // The edited message mentions `mentioned`; only those it didn't before are
  // notified (the spec's rule for edits).
  const before = new Set(mentionedIn(original));
  const mentions = mentioned ? { "m.mentions": { user_ids: mentioned.filter((id) => !before.has(id)) } } : {};
  return {
    msgtype,
    body: `* ${body}`,
    ...(html ? { format: "org.matrix.custom.html", formatted_body: `* ${html}` } : {}),
    ...mentions,
    "m.new_content": { msgtype, body, ...formatted, ...(mentioned ? { "m.mentions": { user_ids: mentioned } } : {}) },
    "m.relates_to": { rel_type: RelationType.Replace, event_id: original.getId() },
  };
}

export type TimelineKind = "message" | "state" | "hidden";

const STATE_TYPES = new Set<string>([
  EventType.RoomMember,
  EventType.RoomName,
  EventType.RoomTopic,
  EventType.RoomCreate,
  EventType.RoomAvatar,
]);

export function timelineKind(event: MatrixEvent): TimelineKind {
  const type = event.getType();
  if (type === EventType.RoomMessage || type === EventType.Sticker || type === EventType.RoomMessageEncrypted) {
    return isEdit(event) ? "hidden" : "message";
  }
  // A poll, if it's well formed (a deleted one still shows as deleted).
  if (isPollStart(event)) return event.isRedacted() || pollOf(event) ? "message" : "hidden";
  if (STATE_TYPES.has(type) || isCallNotice(event)) return "state";
  return "hidden";
}

/** Human sentence for a state event, or a call's start; or null if it isn't worth showing. */
export function describeState(room: Room, event: MatrixEvent): string | null {
  const who = senderName(room, event.getSender() ?? "");
  const content = event.getContent();
  const prev = event.getPrevContent();
  switch (event.getType()) {
    case EventType.RTCNotification:
      return `${who} started a call`;
    case EventType.RoomCreate:
      return `${who} created the room`;
    case EventType.RoomName:
      return text(content.name) ? `${who} renamed the room to “${text(content.name)}”` : `${who} removed the room name`;
    case EventType.RoomTopic:
      return text(content.topic) ? `${who} changed the topic` : `${who} removed the topic`;
    case EventType.RoomAvatar:
      return `${who} changed the room picture`;
    case EventType.RoomMember: {
      const key = event.getStateKey() ?? "";
      const target = text(content.displayname, key);
      const prevName = text(prev.displayname, target);
      const before = prev.membership;
      switch (content.membership) {
        case "join":
          if (before === "join") {
            if (text(prev.displayname, key) !== target) return `${text(prev.displayname, key)} is now ${target}`;
            return null; // avatar changes etc.
          }
          return `${target} joined`;
        case "leave":
          return event.getSender() === key ? `${prevName} left` : `${who} removed ${prevName}`;
        case "invite":
          return `${who} invited ${target}`;
        case "ban":
          return `${who} banned ${prevName}`;
      }
      return null;
    }
  }
  return null;
}

export function sameDay(a: number, b: number): boolean {
  const da = new Date(a);
  const db = new Date(b);
  return da.getFullYear() === db.getFullYear() && da.getMonth() === db.getMonth() && da.getDate() === db.getDate();
}

export function formatDay(ts: number): string {
  const d = new Date(ts);
  const now = new Date();
  if (sameDay(ts, now.getTime())) return "Today";
  if (sameDay(ts, now.getTime() - 86_400_000)) return "Yesterday";
  return d.toLocaleDateString(undefined, {
    weekday: "long",
    month: "long",
    day: "numeric",
    year: d.getFullYear() === now.getFullYear() ? undefined : "numeric",
  });
}

export function formatTime(ts: number): string {
  return new Date(ts).toLocaleTimeString(undefined, { hour: "numeric", minute: "2-digit" });
}

/** Stable color slot (1–6) for a user, used for avatars and names. */
export function colorSlot(id: string): number {
  let h = 0;
  for (let i = 0; i < id.length; i++) h = (h * 31 + id.charCodeAt(i)) | 0;
  return (Math.abs(h) % 6) + 1;
}

/**
 * A user's color in `room`. In a room of two (a 1:1), the other person
 * never shares your color: if theirs would match, they take the next one.
 * Elsewhere everyone keeps their usual color.
 */
export function memberColorSlot(room: Room, userId: string, me: string | null): number {
  const slot = colorSlot(userId);
  if (!me || userId === me || room.getJoinedMemberCount() + room.getInvitedMemberCount() > 2) return slot;
  return slot === colorSlot(me) ? (slot % 6) + 1 : slot;
}

/** Who a message mentions, as last edited. */
export function mentionedIn(event: MatrixEvent): string[] {
  const content = (event.replacingEvent()?.getContent()["m.new_content"] as Record<string, unknown> | undefined) ?? event.getContent();
  const ids = (content["m.mentions"] as { user_ids?: unknown } | undefined)?.user_ids;
  return Array.isArray(ids) ? ids.filter((id): id is string => typeof id === "string") : [];
}

/** The name of a reaction that's a picture (its key is an mxc:// address), such as ":blobcat:", if any of these say it. */
export function reactionShortcode(reactions: Iterable<MatrixEvent>): string | undefined {
  for (const event of reactions) {
    const content = event.getContent();
    const name = (text(content.shortcode) || text(content["com.beeper.reaction.shortcode"])).replace(/\s+/g, " ").trim();
    if (name) return name.length > 60 ? `${name.slice(0, 59)}…` : name;
  }
}
