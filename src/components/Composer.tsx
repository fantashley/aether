import { useEffect, useId, useRef, useState, type ChangeEvent, type KeyboardEvent, type SyntheticEvent } from "react";
import { EmojiPicker } from "./EmojiPicker";
import { roomDisplayName, useRoomNames } from "../matrix/roomName";
import { insertQuote } from "../matrix/quote";
import { inCodeFence } from "../matrix/markdown";
import { MsgType, type MatrixEvent, type Room, type RoomMember } from "matrix-js-sdk";
import { editRange, insertMention, mentionQuery, mentionsHtml, mentionsInMessage, remapMentions, suggestMembers, type Mention } from "../matrix/mentions";
import { Avatar } from "./Avatar";
import { memberColorSlot } from "../matrix/events";
import type { RoomMessageEventContent } from "matrix-js-sdk/lib/@types/events";
import { useClient } from "../matrix/hooks";
import { canEdit, editContent, editableBody, failedEdits, mentionedIn, previewText, senderName } from "../matrix/events";
import { uploadEncryptedFile, uploadFile } from "../matrix/media";
import { threadIdOf } from "../matrix/threads";

interface Props {
  room: Room;
  replyTo: MatrixEvent | null;
  onCancelReply(): void;
  /** The message being edited, if any: the composer holds its text until saved or canceled. */
  editing: MatrixEvent | null;
  onEdit(event: MatrixEvent | null): void;
  /** Start editing your last message (Up in an empty composer); false if there's none. */
  onEditLast(): boolean;
  /** A quote to insert at the caret; a new object each time Quote is pressed. */
  quote?: { text: string } | null;
  /** Replying in this thread (its root's id), not to the room. */
  threadId?: string;
  /** A person to mention at the caret; a new object each time Mention is pressed. */
  mention?: { userId: string; name: string } | null;
}

export function Composer({ room, replyTo, onCancelReply, editing, onEdit, onEditLast, quote, threadId, mention }: Props) {
  const client = useClient();
  useRoomNames();
  const roomName = roomDisplayName(client, room);
  const [text, setText] = useState("");
  const [uploading, setUploading] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const input = useRef<HTMLTextAreaElement>(null);
  const file = useRef<HTMLInputElement>(null);
  const typingSent = useRef(0);
  const emojiButton = useRef<HTMLButtonElement>(null);
  const [emojiOpen, setEmojiOpen] = useState(false);
  // Where the caret was when focus left the text box for the picker.
  const caret = useRef<{ start: number; end: number } | null>(null);
  // People mentioned in the text, by where their names stand in it. People
  // a message being edited mentions without a link to them stay mentioned.
  const mentions = useRef<Mention[]>([]);
  const unlinked = useRef<string[]>([]);
  // The mentions a message being edited started with, to tell whether an
  // edit changed them.
  const editMentions = useRef<Mention[]>([]);
  // The selection just before the user's latest change, to tell where it was.
  const selection = useRef<{ start: number; end: number } | null>(null);
  /** Change the text, carrying the mentions in it along; `range` is the part of the text replaced. */
  function changeText(next: string, range?: { start: number; end: number } | null) {
    mentions.current = remapMentions(text, next, mentions.current, range);
    setText(next);
  }
  /** The composer moved the caret itself (inserting something): the next change starts from there. */
  function caretAt(at: number) {
    caret.current = { start: at, end: at };
    selection.current = { start: at, end: at };
  }
  // Suggestions for the @-word being typed; Escape dismisses them for that word.
  const [suggest, setSuggest] = useState<{ start: number; query: string; items: RoomMember[]; index: number } | null>(null);
  const dismissed = useRef<number | null>(null);
  const listId = useId();

  useEffect(() => {
    if (replyTo) input.current?.focus();
  }, [replyTo]);

  // Entering edit mode puts the message's text in the composer, keeping any
  // draft to give back when the edit ends.
  const draft = useRef<string | null>(null);
  const draftMentions = useRef<Mention[]>([]);
  const editingId = editing?.getId();
  useEffect(() => {
    setSuggest(null);
    if (!editing) {
      if (draft.current !== null) {
        setText(draft.current);
        mentions.current = draftMentions.current;
        unlinked.current = [];
        draft.current = null;
      }
      return;
    }
    if (draft.current === null) draftMentions.current = mentions.current;
    // The message's mentions stay mentions, where its text shows them.
    const found = mentionsOf(editing);
    mentions.current = found.mentions;
    editMentions.current = found.mentions;
    unlinked.current = found.others;
    setText((t) => {
      if (draft.current === null) draft.current = t;
      return editableBody(editing);
    });
    setError(null);
    const el = input.current;
    if (el) {
      el.focus();
      requestAnimationFrame(() => el.setSelectionRange(el.value.length, el.value.length));
    }
    // Only a different message re-fills it, not a re-render of the same one.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [editingId]);

  async function saveEdit(original: MatrixEvent) {
    const body = text.trim();
    if (!body) {
      setError("An edit can't be empty. To remove the message, delete it instead.");
      return;
    }
    // It may have been deleted (or otherwise changed) since editing began.
    if (!canEdit(original, client.getUserId())) {
      setError("This message can't be edited anymore. Your text is still here to copy.");
      return;
    }
    onEdit(null);
    const { html, userIds: linked } = mentionsHtml(body, trimmedMentions(text, mentions.current));
    const userIds = [...linked, ...unlinked.current.filter((id) => !linked.includes(id))];
    // Unchanged (its text, and which names in it are links to whom): nothing
    // to send, and any failed attempt stays to retry.
    const before = editableBody(original);
    const sameMentions = mentionKey(before.trim(), trimmedMentions(before, liveMentions(before, editMentions.current))) === mentionKey(body, trimmedMentions(text, liveMentions(text, mentions.current)));
    if (body === before.trim() && sameMentions) return;
    // Earlier failed attempts at this edit are superseded by this one.
    const { retry, stale } = failedEdits(room, original);
    for (const e of retry ? [...stale, retry] : stale) {
      try {
        client.cancelPendingEvent(e);
      } catch {
        // Already gone.
      }
    }
    // Nothing here changes after the send: a failed edit stays with the SDK
    // (NOT_SENT), and the message offers to retry or discard it, even if
    // this composer is gone or busy with something else by then.
    try {
      // (An edit of a thread reply carries the thread, so its echo shows there.)
      await client.sendMessage(room.roomId, threadIdOf(original) ?? null, editContent(original, body, html, userIds) as unknown as RoomMessageEventContent);
    } catch {
      // Shown on the message (failedEdits).
    }
  }

  // Autosize the textarea up to a cap.
  useEffect(() => {
    const el = input.current;
    if (!el) return;
    el.style.height = "auto";
    el.style.height = `${Math.min(el.scrollHeight, 220)}px`;
  }, [text]);

  function withReply(content: RoomMessageEventContent): RoomMessageEventContent {
    if (!replyTo?.getId()) return content;
    return { ...content, "m.relates_to": { "m.in_reply_to": { event_id: replyTo.getId()! } } } as RoomMessageEventContent;
  }

  async function send() {
    const body = text.trim();
    if (!body) return;
    setText("");
    setSuggest(null);
    onCancelReply();
    stopTyping();
    const { html, userIds } = mentionsHtml(body, trimmedMentions(text, mentions.current));
    mentions.current = [];
    // Always say who is mentioned (maybe no one), so only those people are
    // notified, not anyone whose name happens to be in the text.
    const content = {
      msgtype: MsgType.Text,
      body,
      ...(html ? { format: "org.matrix.custom.html", formatted_body: html } : {}),
      "m.mentions": { user_ids: userIds },
    } as RoomMessageEventContent;
    try {
      // In a thread, the SDK adds the thread relation (a reply to a message
      // there is kept as a real reply, not just the thread's fallback).
      await client.sendMessage(room.roomId, threadId ?? null, withReply(content));
    } catch {
      // Failed sends stay in the timeline with a "Not sent" retry control.
    }
  }

  function stopTyping() {
    if (typingSent.current) {
      typingSent.current = 0;
      client.sendTyping(room.roomId, false, 0).catch(() => {});
    }
  }

  // Quote: insert at the caret (or the end), on lines of its own, then type after it.
  useEffect(() => {
    if (!quote) return;
    const box = input.current;
    const at = box && document.activeElement === box
      ? { start: box.selectionStart, end: box.selectionEnd }
      : caret.current ?? { start: text.length, end: text.length };
    const next = insertQuote(text, at, quote.text);
    caretAt(next.caret);
    changeText(next.text, editRange(text, next.text, at, next.caret));
    requestAnimationFrame(() => {
      box?.focus();
      box?.setSelectionRange(next.caret, next.caret);
    });
    // Only a new quote request inserts; the text it read is the current one.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [quote]);

  /** Put an emoji where the caret was (or at the end), leaving the caret after it. */
  function insertEmoji(emoji: string) {
    const box = input.current;
    const at = caret.current ?? { start: text.length, end: text.length };
    const next = text.slice(0, at.start) + emoji + text.slice(at.end);
    const after = at.start + emoji.length;
    caretAt(after);
    changeText(next, at);
    requestAnimationFrame(() => box?.setSelectionRange(after, after));
  }

  useEffect(() => {
    const box = input.current;
    if (!box) return;
    const note = () => {
      selection.current = { start: box.selectionStart, end: box.selectionEnd };
    };
    box.addEventListener("beforeinput", note);
    return () => box.removeEventListener("beforeinput", note);
  }, []);

  // Members may be loaded lazily: the first suggestion loads them all, then
  // suggests again for what's being typed then.
  const [membersLoaded, setMembersLoaded] = useState(0);
  const loadingMembers = useRef(false);
  useEffect(() => {
    const box = input.current;
    if (membersLoaded && box && document.activeElement === box) refreshSuggest(box.value, box.selectionStart);
    // Only when loading finishes.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [membersLoaded]);

  /** Suggest people for the @-word before the caret, if there is one. */
  function refreshSuggest(value: string, at: number) {
    const q = mentionQuery(value, at);
    if (!q || q.start === dismissed.current) {
      if (!q) dismissed.current = null;
      setSuggest(null);
      return;
    }
    if (!loadingMembers.current) {
      loadingMembers.current = true;
      room.loadMembersIfNeeded?.().then(
        () => setMembersLoaded((n) => n + 1),
        () => {
          loadingMembers.current = false; // try again next time
        },
      );
    }
    const items = suggestMembers(room, q.query, client.getUserId());
    setSuggest((s) => (items.length ? { ...q, items, index: s && s.start === q.start ? Math.min(s.index, items.length - 1) : 0 } : null));
  }

  function choose(member: RoomMember) {
    const box = input.current;
    if (!suggest || !box) return;
    const name = member.name || member.userId;
    const next = insertMention(text, mentions.current, suggest.start, box.selectionStart, { userId: member.userId, name });
    mentions.current = next.mentions;
    caretAt(next.caret);
    setSuggest(null);
    setText(next.text);
    requestAnimationFrame(() => {
      box.focus();
      box.setSelectionRange(next.caret, next.caret);
    });
  }

  // Mention (from a person's details): insert their name at the caret, as a mention.
  useEffect(() => {
    if (!mention) return;
    const box = input.current;
    const at = box && document.activeElement === box ? box.selectionStart : caret.current?.start ?? text.length;
    const lead = at > 0 && !/\s/.test(text[at - 1]) ? " " : "";
    const withLead = lead ? { text: text.slice(0, at) + lead + text.slice(at), at: at + 1 } : { text, at };
    const next = insertMention(withLead.text, remapMentions(text, withLead.text, mentions.current, { start: at, end: at }), withLead.at, withLead.at, mention);
    mentions.current = next.mentions;
    caretAt(next.caret);
    setText(next.text);
    requestAnimationFrame(() => {
      box?.focus();
      box?.setSelectionRange(next.caret, next.caret);
    });
    // Only a new request inserts; the text it read is the current one.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [mention]);

  function onChange(e: ChangeEvent<HTMLTextAreaElement>) {
    const sel = selection.current;
    changeText(e.target.value, sel && editRange(text, e.target.value, sel, e.target.selectionEnd));
    selection.current = { start: e.target.selectionStart, end: e.target.selectionEnd };
    refreshSuggest(e.target.value, e.target.selectionStart);
    if (!e.target.value) return stopTyping();
    const now = Date.now();
    if (now - typingSent.current > 4000) {
      typingSent.current = now;
      client.sendTyping(room.roomId, true, 6000).catch(() => {});
    }
  }

  function onKeyDown(e: KeyboardEvent<HTMLTextAreaElement>) {
    // Where a key's edit will be.
    selection.current = { start: e.currentTarget.selectionStart, end: e.currentTarget.selectionEnd };
    // Choosing someone to mention.
    if (suggest && !e.nativeEvent.isComposing && !e.altKey && !e.metaKey && !e.ctrlKey) {
      const n = suggest.items.length;
      if (e.key === "ArrowDown" || e.key === "ArrowUp") {
        e.preventDefault();
        setSuggest({ ...suggest, index: (suggest.index + (e.key === "ArrowDown" ? 1 : n - 1)) % n });
        return;
      }
      if ((e.key === "Enter" && !e.shiftKey) || e.key === "Tab") {
        e.preventDefault();
        choose(suggest.items[suggest.index]);
        return;
      }
      if (e.key === "Escape") {
        // Handled: nothing else (a reply, an edit, a panel) closes.
        e.preventDefault();
        dismissed.current = suggest.start;
        setSuggest(null);
        return;
      }
    }
    // Inside an open ``` block, Enter is a new line of code.
    const inFence = e.key === "Enter" && inCodeFence(e.currentTarget.value.slice(0, e.currentTarget.selectionStart));
    if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing && !inFence) {
      e.preventDefault();
      if (editing) void saveEdit(editing);
      else void send();
    } else if (e.key === "Escape" && editing) {
      e.preventDefault();
      onEdit(null);
    } else if (e.key === "Escape" && replyTo) {
      // Handled: the thread panel around it mustn't close too.
      e.preventDefault();
      onCancelReply();
    } else if (e.key === "ArrowUp" && !text && !editing && !e.shiftKey && !e.altKey && !e.metaKey && !e.ctrlKey) {
      if (onEditLast()) e.preventDefault();
    }
  }

  async function onFile(e: ChangeEvent<HTMLInputElement>) {
    const f = e.target.files?.[0];
    e.target.value = "";
    if (!f) return;
    setError(null);
    setUploading(f.name);
    try {
      // Nothing goes to the media repository in the clear from an encrypted
      // room: by what the SDK knows of it, or by the room's state, checked
      // again right before uploading (it may have changed meanwhile), the
      // file is encrypted first. A failed check fails closed.
      const crypto = client.getCrypto();
      const sdkSays = await crypto?.isEncryptionEnabledInRoom(room.roomId);
      const encrypt = !!sdkSays || room.hasEncryptionStateEvent();
      if (encrypt && !crypto) throw new Error("encryption isn't running on this device");
      const where = encrypt ? { file: await uploadEncryptedFile(client, f) } : { url: await uploadFile(client, f) };
      let content: RoomMessageEventContent;
      if (f.type.startsWith("image/")) {
        const dims = await imageSize(f).catch(() => null);
        content = {
          msgtype: MsgType.Image,
          body: f.name,
          ...where,
          info: { mimetype: f.type, size: f.size, ...(dims ?? {}) },
        } as RoomMessageEventContent;
      } else {
        content = { msgtype: MsgType.File, body: f.name, ...where, info: { mimetype: f.type, size: f.size } } as RoomMessageEventContent;
      }
      // A file mentions no one (its name might be someone's).
      content = { ...content, "m.mentions": { user_ids: [] } } as RoomMessageEventContent;
      await client.sendMessage(room.roomId, threadId ?? null, withReply(content));
      onCancelReply();
    } catch (err) {
      setError(`Couldn't upload ${f.name}: ${(err as Error).message}`);
    } finally {
      setUploading(null);
    }
  }

  return (
    <div className="composer-wrap">
      {editing && (
        <div className="composer-reply">
          <span>
            Editing <em>{previewText(editing)}</em>
          </span>
          <button className="icon-btn" onClick={() => onEdit(null)} aria-label="Cancel editing">
            <svg viewBox="0 0 24 24" width="16" height="16" aria-hidden><path d="M6 6l12 12M18 6L6 18" stroke="currentColor" strokeWidth="2" strokeLinecap="round"/></svg>
          </button>
        </div>
      )}
      {replyTo && !editing && (
        <div className="composer-reply">
          <span>
            Replying to <strong>{senderName(room, replyTo.getSender() ?? "")}</strong>
            <em>{previewText(replyTo)}</em>
          </span>
          <button className="icon-btn" onClick={onCancelReply} aria-label="Cancel reply">
            <svg viewBox="0 0 24 24" width="16" height="16" aria-hidden><path d="M6 6l12 12M18 6L6 18" stroke="currentColor" strokeWidth="2" strokeLinecap="round"/></svg>
          </button>
        </div>
      )}
      {suggest && (
        <ul className="mention-list" role="listbox" id={listId} aria-label="People to mention">
          {suggest.items.map((m, i) => (
            <li
              key={m.userId}
              id={`${listId}-${i}`}
              role="option"
              aria-selected={i === suggest.index}
              className={i === suggest.index ? "active" : undefined}
              // Keep focus (and the caret) in the text box.
              onMouseDown={(e) => {
                e.preventDefault();
                choose(m);
              }}
            >
              <Avatar id={m.userId} name={m.name} mxc={m.getMxcAvatarUrl() ?? undefined} size={24} slot={memberColorSlot(room, m.userId, client.getUserId())} />
              <span className="mention-name">{m.name}</span>
              <span className="mention-id">{m.userId}</span>
            </li>
          ))}
        </ul>
      )}
      {uploading && <div className="composer-status">Uploading {uploading}…</div>}
      {error && <div className="composer-status form-error" role="alert">{error}</div>}
      <div className="composer">
        <button
          className="icon-btn"
          onClick={() => file.current?.click()}
          // Tapping it keeps the message box focused: on a phone, the keyboard
          // closing (and the page moving) as the file menu opens would leave
          // the menu where the button was, far up the screen (#120).
          onPointerDown={(e) => {
            if (document.activeElement === input.current) e.preventDefault();
          }}
          onMouseDown={(e) => {
            if (document.activeElement === input.current) e.preventDefault();
          }}
          aria-label="Attach a file"
          title="Attach a file"
          disabled={!!uploading || !!editing}
        >
          <svg viewBox="0 0 24 24" width="20" height="20" aria-hidden><path d="M12 5v14M5 12h14" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round"/></svg>
        </button>
        <input ref={file} type="file" hidden onChange={onFile} />
        <textarea
          ref={input}
          rows={1}
          value={text}
          onChange={onChange}
          onKeyDown={onKeyDown}
          onSelect={(e: SyntheticEvent<HTMLTextAreaElement>) => {
            const el = e.currentTarget;
            selection.current = { start: el.selectionStart, end: el.selectionEnd };
            if (el.selectionStart === el.selectionEnd) refreshSuggest(el.value, el.selectionStart);
            else setSuggest(null);
          }}
          onBlur={(e) => {
            caret.current = { start: e.target.selectionStart, end: e.target.selectionEnd };
            stopTyping();
            setSuggest(null);
          }}
          aria-autocomplete="list"
          aria-controls={suggest ? listId : undefined}
          aria-activedescendant={suggest ? `${listId}-${suggest.index}` : undefined}
          placeholder={threadId ? "Reply in thread" : `Message ${roomName}`}
          aria-label={threadId ? `Reply in thread in ${roomName}` : `Message ${roomName}`}
        />
        <button
          ref={emojiButton}
          className="icon-btn"
          onClick={() => setEmojiOpen((o) => !o)}
          aria-label="Emoji"
          title="Emoji"
          aria-expanded={emojiOpen}
        >
          <svg viewBox="0 0 24 24" width="20" height="20" aria-hidden><circle cx="12" cy="12" r="8.5" fill="none" stroke="currentColor" strokeWidth="1.8"/><path d="M8.5 14a4 4 0 0 0 7 0" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round"/><circle cx="9.3" cy="10" r="1.1" fill="currentColor"/><circle cx="14.7" cy="10" r="1.1" fill="currentColor"/></svg>
        </button>
        {emojiOpen && emojiButton.current && (
          <EmojiPicker
            anchor={emojiButton.current}
            stayOpen
            label="Insert emoji"
            returnFocus={input.current}
            onPick={insertEmoji}
            onClose={() => setEmojiOpen(false)}
          />
        )}
        <button
          className="send-btn"
          onClick={() => void (editing ? saveEdit(editing) : send())}
          disabled={!text.trim()}
          aria-label={editing ? "Save edit" : "Send"}
        >
          <svg viewBox="0 0 24 24" width="18" height="18" aria-hidden><path d="M5 12h13M13 6l6 6-6 6" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"/></svg>
        </button>
      </div>
    </div>
  );
}

async function imageSize(f: File): Promise<{ w: number; h: number }> {
  const bmp = await createImageBitmap(f);
  const size = { w: bmp.width, h: bmp.height };
  bmp.close();
  return size;
}

/** The mentions still standing in `text`, as sending would take them. */
function liveMentions(text: string, mentions: Mention[]): Mention[] {
  return mentions.filter((m) => text.slice(m.start, m.end) === m.name);
}

/** Which names in a message are links to whom, comparable between two versions. */
function mentionKey(body: string, mentions: Mention[]): string {
  return JSON.stringify(
    mentions
      .filter((m) => body.slice(m.start, m.end) === m.name)
      .sort((a, b) => a.start - b.start)
      .map((m) => [m.start, m.userId, !!m.silent]),
  );
}

/** The mentions in the text, placed in it as sent (trimmed). */
function trimmedMentions(text: string, mentions: Mention[]): Mention[] {
  const lead = text.length - text.trimStart().length;
  return mentions.map((m) => ({ ...m, start: m.start - lead, end: m.end - lead }));
}

/** The people an existing message mentions, where its text shows them, so an edit keeps them. */
function mentionsOf(event: MatrixEvent): { mentions: Mention[]; others: string[] } {
  const content = event.getContent();
  const formatted = typeof content.formatted_body === "string" ? content.formatted_body.replace(/<mx-reply>[\s\S]*?<\/mx-reply>/g, "") : undefined;
  return mentionsInMessage(editableBody(event), formatted, mentionedIn(event));
}
