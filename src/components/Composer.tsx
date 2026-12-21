import { useEffect, useRef, useState, type ChangeEvent, type KeyboardEvent } from "react";
import { EmojiPicker } from "./EmojiPicker";
import { roomDisplayName, useRoomNames } from "../matrix/roomName";
import { insertQuote } from "../matrix/quote";
import { inCodeFence, markdownHtml } from "../matrix/markdown";
import { MsgType, type MatrixEvent, type Room } from "matrix-js-sdk";
import type { RoomMessageEventContent } from "matrix-js-sdk/lib/@types/events";
import { useClient } from "../matrix/hooks";
import { canEdit, editContent, editableBody, failedEdits, previewText, senderName } from "../matrix/events";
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
}

export function Composer({ room, replyTo, onCancelReply, editing, onEdit, onEditLast, quote, threadId }: Props) {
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

  useEffect(() => {
    if (replyTo) input.current?.focus();
  }, [replyTo]);

  // Entering edit mode puts the message's text in the composer, keeping any
  // draft to give back when the edit ends.
  const draft = useRef<string | null>(null);
  const editingId = editing?.getId();
  useEffect(() => {
    if (!editing) {
      if (draft.current !== null) {
        setText(draft.current);
        draft.current = null;
      }
      return;
    }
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
    // Unchanged: nothing to send, and any failed attempt stays to retry.
    if (body === editableBody(original).trim()) return;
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
      await client.sendMessage(room.roomId, threadIdOf(original) ?? null, editContent(original, body, markdownHtml(body)) as unknown as RoomMessageEventContent);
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
    onCancelReply();
    stopTyping();
    const html = markdownHtml(body);
    const content: RoomMessageEventContent = html
      ? { msgtype: MsgType.Text, body, format: "org.matrix.custom.html", formatted_body: html }
      : { msgtype: MsgType.Text, body };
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
    caret.current = { start: next.caret, end: next.caret };
    setText(next.text);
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
    caret.current = { start: after, end: after };
    setText(next);
    requestAnimationFrame(() => box?.setSelectionRange(after, after));
  }

  function onChange(e: ChangeEvent<HTMLTextAreaElement>) {
    setText(e.target.value);
    if (!e.target.value) return stopTyping();
    const now = Date.now();
    if (now - typingSent.current > 4000) {
      typingSent.current = now;
      client.sendTyping(room.roomId, true, 6000).catch(() => {});
    }
  }

  function onKeyDown(e: KeyboardEvent<HTMLTextAreaElement>) {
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
      {uploading && <div className="composer-status">Uploading {uploading}…</div>}
      {error && <div className="composer-status form-error" role="alert">{error}</div>}
      <div className="composer">
        <button className="icon-btn" onClick={() => file.current?.click()} aria-label="Attach a file" title="Attach a file" disabled={!!uploading || !!editing}>
          <svg viewBox="0 0 24 24" width="20" height="20" aria-hidden><path d="M12 5v14M5 12h14" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round"/></svg>
        </button>
        <input ref={file} type="file" hidden onChange={onFile} />
        <textarea
          ref={input}
          rows={1}
          value={text}
          onChange={onChange}
          onKeyDown={onKeyDown}
          onBlur={(e) => {
            caret.current = { start: e.target.selectionStart, end: e.target.selectionEnd };
            stopTyping();
          }}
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
