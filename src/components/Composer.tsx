import { useEffect, useLayoutEffect, useId, useRef, useState, useSyncExternalStore, type ChangeEvent, type ClipboardEvent, type KeyboardEvent, type SyntheticEvent } from "react";
import { EmojiPicker } from "./EmojiPicker";
import { loadEmoji, rememberEmoji, savedTone, withSkin, type Emoji } from "../matrix/emoji";
import { emoticonBefore } from "../matrix/emoticons";
import { closedShortcode, emojiQuery, shownShortcode, suggestEmoji } from "../matrix/emojiComplete";
import { roomDisplayName, useRoomNames } from "../matrix/roomName";
import { insertQuote } from "../matrix/quote";
import { inCodeFence } from "../matrix/markdown";
import { EventType, MsgType, type MatrixEvent, type Room, type RoomMember } from "matrix-js-sdk";
import { editRange, insertMention, mentionQuery, mentionsHtml, mentionsInMessage, mentionsPlainHtml, remapMentions, suggestMembers, type Mention } from "../matrix/mentions";
import { Avatar } from "./Avatar";
import { memberColorSlot } from "../matrix/events";
import type { RoomMessageEventContent } from "matrix-js-sdk/lib/@types/events";
import { useClient } from "../matrix/hooks";
import { canEdit, editContent, editableBody, failedEdits, mentionedIn, previewText, senderName } from "../matrix/events";
import { uploadEncryptedFile, uploadFile } from "../matrix/media";
import { mediaInfo, mediaKindOf } from "../matrix/playable";
import { assertFresh, isFresh, useFresh, useIncomplete } from "../matrix/freshness";
import { threadIdOf } from "../matrix/threads";
import { commandHints, commandInfo, escapeMarkdown, FACES, parseCommand, type CommandInfo } from "../matrix/commands";
import { inviteSharesHistory } from "../matrix/roomSettings";
import { joinByAddress, parseUserId, StartError } from "../matrix/rooms";
import { useNavigate } from "./navigate";
import { keepDraft, keepEdit, keepVoice, takeDraft, takeEdit, takeVoice } from "./drafts";
import { VoiceBar, hushVoices } from "./Voice";
import { VoiceRecording, canRecordVoice, sendOrTakeBack, voiceContent, type VoiceClip } from "../matrix/voice";
import { LeaveDialog } from "./LeaveDialog";
import { ContextMenu } from "./ContextMenu";
import { CreatePollDialog } from "./CreatePollDialog";
import { FileDrop } from "./FileDrop";
import { SendFilesDialog } from "./SendFilesDialog";
import { cleanPhoto } from "../matrix/cleanPhoto";
import { confirmAction } from "../native";
import { canReadClipboard, clipboardImages, pastedFiles } from "../matrix/pasted";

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

const nothingToFollow = () => () => {};

export function Composer({ room, replyTo, onCancelReply, editing, onEdit, onEditLast, quote, threadId, mention }: Props) {
  const client = useClient();
  useRoomNames();
  const roomName = roomDisplayName(client, room);
  const [text, setText] = useState("");
  const [uploading, setUploading] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const navigate = useNavigate();
  // /leave asks first, as leaving any other way does.
  const [leaving, setLeaving] = useState(false);
  const [leaveBusy, setLeaveBusy] = useState(false);
  const [leaveError, setLeaveError] = useState<string | null>(null);
  // Commands to suggest while one is typed; Escape hides them for that text.
  const [hintIndex, setHintIndex] = useState(0);
  const [hintsHidden, setHintsHidden] = useState<string | null>(null);
  // A command's action under way.
  const acting = useRef(false);
  const input = useRef<HTMLTextAreaElement>(null);
  const file = useRef<HTMLInputElement>(null);
  const attach = useRef<HTMLButtonElement>(null);
  // The + menu: where it opens, and whether to keep the message box focused (opened by touch while typing).
  const [attachMenu, setAttachMenu] = useState<{ x: number; y: number; keepFocus: boolean } | null>(null);
  const pointer = useRef<string>("mouse");
  const [creatingPoll, setCreatingPoll] = useState(false);
  // Pasted files, shown before they're sent.
  const [pasted, setPasted] = useState<File[] | null>(null);
  const [pasteBusy, setPasteBusy] = useState(false);
  const [pasteError, setPasteError] = useState<string | null>(null);
  // Counts what's been picked to send, so a clipboard read that finishes after a newer pick is dropped.
  const picks = useRef(0);
  // A voice message being recorded, or listened to before it's sent: in the
  // message box's place, except while a message is being edited there.
  const [newestVoice, setVoice] = useState<VoiceRecording | null>(null);
  const voiceGone = useSyncExternalStore(newestVoice?.subscribe ?? nothingToFollow, () => newestVoice?.get().step === "gone");
  const voice = voiceGone ? null : newestVoice;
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
  // Emoji for the :name being typed, in the same way.
  const [emojiSuggest, setEmojiSuggest] = useState<{ start: number; query: string; items: Emoji[]; index: number } | null>(null);
  const emojiDismissed = useRef<number | null>(null);
  // Every emoji, once a :name has first been typed.
  const allEmoji = useRef<Emoji[] | null>(null);
  // A colon typed before they were loaded: it may close a :shortcode:, if nothing changes until then.
  const closing = useRef<{ value: string; at: number } | null>(null);
  // The emoticon just turned into an emoji by the space after it: deleting that space brings it back.
  // Where the last character typed (not pasted, or put there by Aether) ends, and the text then.
  const typedTo = useRef<{ value: string; at: number } | null>(null);
  // The text while its last word ends as typed, whatever is changed before that word.
  const typedEnd = useRef<{ value: string; word: string } | null>(null);
  // An edit starts, or ends, with nothing typed: what it brings back only looks the same.
  useLayoutEffect(() => {
    typedTo.current = typedEnd.current = turned.current = null;
  }, [editing]);
  const turned = useRef<{ value: string; at: number; start: number; typed: string } | null>(null);
  function closeSuggest() {
    setSuggest(null);
    setEmojiSuggest(null);
  }
  const listId = useId();
  // Commands matching what's typed: only at the start of a new message, and not while choosing someone to mention.
  const hints = !editing && !suggest && !emojiSuggest && hintsHidden !== text ? commandHints(text) : [];

  useEffect(() => {
    if (replyTo) input.current?.focus();
  }, [replyTo]);

  // Entering edit mode puts the message's text in the composer, keeping any
  // draft to give back when the edit ends.
  const draft = useRef<string | null>(null);
  const draftMentions = useRef<Mention[]>([]);
  const editingId = editing?.getId();
  useEffect(() => {
    closeSuggest();
    // A clipboard read still under way was for before the edit (or for it).
    picks.current++;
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
    // An edit of it that was under way when this went away.
    const kept = takeEdit(client, room.roomId, editingId!);
    mentions.current = kept?.mentions ?? found.mentions;
    editMentions.current = found.mentions;
    unlinked.current = found.others;
    setText((t) => {
      if (draft.current === null) draft.current = t;
      return kept?.text ?? editableBody(editing);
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

  // Sent before the app has caught up with the server: it goes by itself once
  // it has. Until then it's still a draft: changing it, or Escape, calls it off.
  const fresh = useFresh(client, room.roomId);
  const incomplete = useIncomplete(client, room.roomId);
  // A recording's controls go with the message box: it may not go on without them.
  useEffect(() => {
    if (incomplete) void voice?.stop();
  }, [incomplete, voice]);
  const [waiting, setWaiting] = useState<{ text: string; editingId: string | undefined; replyTo: MatrixEvent | null } | null>(null);
  useEffect(() => setWaiting(null), [text, editingId, replyTo]);
  useEffect(() => {
    if (!waiting || !fresh) return;
    setWaiting(null);
    // Only just what was sent: all of this may have changed in the same render.
    if (waiting.text === text && waiting.editingId === editingId && waiting.replyTo === replyTo) submit();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [waiting, fresh]);
  function submit() {
    if (!text.trim() && !editing) return;
    if (!isFresh(client, room.roomId)) return setWaiting({ text, editingId, replyTo });
    // Encryption may have been turned on meanwhile. (The SDK refuses too, but the text would be gone from here.)
    if (room.hasEncryptionStateEvent() && !client.getCrypto()) return setError("This room is encrypted, and encryption isn't available here, so this can't be sent.");
    // An emoticon just typed at the end turns into its emoji too. (Not one pasted, already in the message being
    // edited, or brought back.) Mentions come before it, so they stay where they are.
    const last = typedEnd.current?.value === text ? emoticonBefore(text, text.length, mentions.current, !!editing) : null;
    const ready = last ? text.slice(0, last.start) + last.emoji : text;
    void (editing ? saveEdit(editing, ready) : send(ready));
  }

  async function saveEdit(original: MatrixEvent, text: string) {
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

  // What was typed is still there when the room is opened again, or when the
  // app has started its client again by itself (which takes this away).
  const typedNow = useRef({ text, editing });
  typedNow.current = { text, editing };
  // Known at once, not once rendered: the room may be left before that.
  const ownVoice = useRef<VoiceRecording | null>(null);
  const holdVoice = (v: VoiceRecording) => {
    ownVoice.current = v;
    setVoice(v);
  };
  useEffect(() => {
    const kept = takeDraft(client, room.roomId, threadId);
    if (kept) {
      mentions.current = kept.mentions;
      setText(kept.text);
    }
    const keptVoice = takeVoice(client, room.roomId, threadId);
    if (keptVoice) holdVoice(keptVoice);
    return () => {
      const now = typedNow.current;
      if (ownVoice.current) keepVoice(client, room.roomId, threadId, ownVoice.current);
      if (!now.editing) return keepDraft(client, room.roomId, threadId, { text: now.text, mentions: mentions.current });
      // The draft set aside, and the edit, for when that message is edited again.
      keepDraft(client, room.roomId, threadId, { text: draft.current ?? "", mentions: draftMentions.current });
      const id = now.editing.getId();
      if (id && now.text !== editableBody(now.editing)) keepEdit(client, room.roomId, id, { text: now.text, mentions: mentions.current });
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // As the text changes, not a frame later: the next key may already have been typed.
  const turnedCaret = useRef<number | null>(null);
  useLayoutEffect(() => {
    const at = turnedCaret.current;
    turnedCaret.current = null;
    if (at !== null) input.current?.setSelectionRange(at, at);
  }, [text]);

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

  async function send(text: string) {
    const body = text.trim();
    if (!body) return;
    setError(null);
    const typed = trimmedMentions(text, mentions.current);
    // The mentions within part of the text, counted from its start.
    const within = (at: number, length: number) =>
      typed.filter((m) => m.start >= at && m.end <= at + length).map((m) => ({ ...m, start: m.start - at, end: m.end - at }));
    // A command only when typed: someone mentioned at the start (whose name may start with a slash) isn't one.
    const parsed = parseCommand(body);
    const command = parsed && !typed.some((m) => m.start < parsed.at) ? parsed : null;
    const known = command && commandInfo(command.name);
    if (command && !known && !(await confirmAction(`There's no /${command.name} command. Send it as a message?`, "Send"))) return;
    if (known && ACTIONS.has(known.name)) {
      // Everyone picked whose name is in the arguments, even partly (trimming may have cut one short).
      const touching = typed.filter((m) => m.end > command.at && m.start < command.at + command.args.length);
      return void runAction(known.name, command.args, touching.map((m) => ({ ...m, start: m.start - command.at, end: m.end - command.at })));
    }
    let content: RoomMessageEventContent;
    if (known) {
      const made = commandMessage(known.name, command.args, within(command.at, command.args.length));
      if (typeof made === "string") return setError(made);
      content = made;
    } else {
      // "//…" sends a message that starts with a slash.
      const plain = body.startsWith("//") ? body.slice(1) : body;
      content = textMessage(MsgType.Text, plain, within(body.length - plain.length, plain.length));
    }
    setText("");
    closeSuggest();
    onCancelReply();
    stopTyping();
    mentions.current = [];
    try {
      // In a thread, the SDK adds the thread relation (a reply to a message
      // there is kept as a real reply, not just the thread's fallback).
      await client.sendMessage(room.roomId, threadId ?? null, withReply(content));
    } catch {
      // Failed sends stay in the timeline with a "Not sent" retry control.
    }
  }

  /** A message's content, its mentions linked and its Markdown rendered. */
  function textMessage(msgtype: MsgType.Text | MsgType.Emote, body: string, linked: Mention[], markdown = body): RoomMessageEventContent {
    const { html, userIds } = mentionsHtml(markdown, linked);
    // Always say who is mentioned (maybe no one), so only those people are
    // notified, not anyone whose name happens to be in the text.
    return {
      msgtype,
      body,
      ...(html ? { format: "org.matrix.custom.html", formatted_body: html } : {}),
      "m.mentions": { user_ids: userIds },
    } as RoomMessageEventContent;
  }

  /** The message a command sends, or what's wrong with it. */
  function commandMessage(name: string, args: string, linked: Mention[]): RoomMessageEventContent | string {
    const face = FACES[name];
    if (face) {
      // The face as written: Markdown would eat its backslash.
      const written = escapeMarkdown(face);
      const shifted = linked.map((m) => ({ ...m, start: m.start + written.length + 1, end: m.end + written.length + 1 }));
      return args ? textMessage(MsgType.Text, `${face} ${args}`, shifted, `${written} ${args}`) : textMessage(MsgType.Text, face, [], written);
    }
    if (!args) return `Write something after /${name}.`;
    switch (name) {
      case "me":
        return textMessage(MsgType.Emote, args, linked);
      case "plain": {
        // No Markdown, but the people picked are still linked and notified.
        const { html, userIds } = mentionsPlainHtml(args, linked);
        return {
          msgtype: MsgType.Text,
          body: args,
          ...(html ? { format: "org.matrix.custom.html", formatted_body: html } : {}),
          "m.mentions": { user_ids: userIds },
        } as RoomMessageEventContent;
      }
      case "html": {
        const { html, userIds } = mentionsPlainHtml(args, linked, true);
        const body = new DOMParser().parseFromString(html!, "text/html").body.textContent?.trim() || args;
        return { msgtype: MsgType.Text, body, format: "org.matrix.custom.html", formatted_body: html, "m.mentions": { user_ids: userIds } } as RoomMessageEventContent;
      }
      case "spoiler": {
        // The plain body leaves it out, so previews and notifications don't give it away.
        const { html, userIds } = mentionsPlainHtml(args, linked);
        return {
          msgtype: MsgType.Text,
          body: "[Spoiler]",
          format: "org.matrix.custom.html",
          formatted_body: `<span data-mx-spoiler>${html ?? escapeHtml(args).replace(/\n/g, "<br>")}</span>`,
          "m.mentions": { user_ids: userIds },
        } as RoomMessageEventContent;
      }
    }
    return `/${name} can't be sent as a message.`;
  }

  /**
   * Run a command that does something rather than send a message. The text
   * stays if it fails, and is cleared on success only if it's still what
   * was run. One at a time: Enter again meanwhile does nothing.
   */
  async function runAction(name: string, args: string, linked: Mention[]) {
    if (name === "leave") return setLeaving(true);
    if (!args) return setError(`Write ${commandInfo(name)!.args} after /${name}.`);
    if (acting.current) return;
    acting.current = true;
    const ran = input.current?.value ?? text;
    try {
      switch (name) {
        case "topic":
          await client.setRoomTopic(room.roomId, args);
          break;
        case "nick": {
          const me = client.getUserId()!;
          const current = room.currentState.getStateEvents(EventType.RoomMember, me)?.getContent() ?? {};
          await client.sendStateEvent(room.roomId, EventType.RoomMember, { ...current, membership: "join", displayname: args } as never, me);
          break;
        }
        case "invite": {
          // Someone picked from the list: invite them, whatever their name looks like. An address is
          // read from the text only when no one was picked.
          if (linked.length) {
            const [m] = linked;
            const rest = args.slice(0, Math.max(0, m.start)) + args.slice(Math.min(args.length, m.end));
            if (linked.length > 1 || rest.trim()) return setError("Pick one person to invite.");
          }
          const userId = linked.length ? linked[0].userId : parseUserId(args);
          if (!userId) return setError("That isn't someone's address. It looks like @name:server.");
          await client.invite(room.roomId, userId);
          break;
        }
        case "join":
          navigate({ roomId: await joinByAddress(client, args) });
          break;
      }
      if (input.current?.value === ran) {
        changeText("", { start: 0, end: ran.length });
        stopTyping();
      }
    } catch (err) {
      setError(err instanceof StartError ? err.message : `Couldn't run /${name}: ${(err as Error).message || "unknown error"}`);
    } finally {
      acting.current = false;
    }
  }

  async function leave() {
    setLeaveBusy(true);
    setLeaveError(null);
    try {
      await client.leave(room.roomId);
      setLeaving(false);
      setText("");
    } catch (err) {
      setLeaveError(`Couldn't leave: ${(err as Error).message}`);
    } finally {
      setLeaveBusy(false);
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

  /** Suggest emoji for the :name before the caret, if there is one. */
  function refreshEmoji(value: string, at: number) {
    const q = emojiQuery(value, at);
    if (!q || q.start === emojiDismissed.current) {
      if (!q) emojiDismissed.current = null;
      setEmojiSuggest(null);
      return;
    }
    const all = allEmoji.current;
    if (!all) {
      // Then suggest for what's being typed by the time they're loaded. A failed load is tried again at the next key.
      loadEmoji().then(
        (loaded) => {
          const first = !allEmoji.current;
          allEmoji.current = loaded;
          const box = input.current;
          const colon = closing.current;
          closing.current = null;
          if (first && box && colon && box.value === colon.value && box.selectionStart === colon.at && box.selectionEnd === colon.at) {
            const closed = closedShortcode(loaded, colon.value, colon.at);
            if (closed) return latestReplace.current(colon.value, closed.start, colon.at, closed.emoji, false);
          }
          if (first && box && document.activeElement === box && box.selectionStart === box.selectionEnd) refreshEmoji(box.value, box.selectionStart);
        },
        () => {},
      );
      return;
    }
    const items = suggestEmoji(all, q.query);
    // What's typed changed: the best match is first again.
    setEmojiSuggest((s) => (items.length ? { ...q, items, index: s && s.start === q.start && s.query === q.query ? s.index : 0 } : null));
  }

  /** Put an emoji in place of the :name typed for it. */
  function replaceWithEmoji(value: string, start: number, end: number, emoji: Emoji, space: boolean) {
    const unicode = withSkin(emoji, savedTone());
    const put = unicode + (space && !/^\s/.test(value.slice(end)) ? " " : "");
    const next = value.slice(0, start) + put + value.slice(end);
    const after = start + put.length;
    rememberEmoji(unicode);
    changeText(next, { start, end: end - (value.length - text.length) });
    caretAt(after);
    setEmojiSuggest(null);
    requestAnimationFrame(() => {
      input.current?.focus();
      input.current?.setSelectionRange(after, after);
    });
  }

  // The current one, for when the emoji finish loading.
  const latestReplace = useRef(replaceWithEmoji);
  latestReplace.current = replaceWithEmoji;

  function chooseEmoji(emoji: Emoji) {
    if (emojiSuggest && input.current) replaceWithEmoji(text, emojiSuggest.start, input.current.selectionStart, emoji, true);
  }

  /** Suggest people for the @-word before the caret, or emoji for the :name, if there is one. */
  function refreshSuggest(value: string, at: number) {
    refreshEmoji(value, at);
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
    closeSuggest();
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

  /**
   * Turn the emoticon a space was just typed after into its emoji, or back
   * if that space was just deleted with Backspace. Whether it did.
   */
  function turnEmoticon(value: string, at: number, input: InputEvent): boolean {
    const was = turned.current;
    // Whether the character before `at` in `text` was typed.
    const ended = typedEnd.current?.value === text ? typedEnd.current : null;
    const typedBefore = (p: number) => (!!ended && p === text.length) || (typedTo.current?.value === text && typedTo.current.at === p);
    const fresh = typedBefore(at - 1);
    typedEnd.current = ended && value.endsWith(ended.word) && at <= value.length - ended.word.length ? { ...ended, value } : null;
    turned.current = null;
    typedTo.current = null;
    const sel = selection.current;
    if (!sel || sel.start !== sel.end) return false;
    const put = (next: string, range: { start: number; end: number }, caret: number) => {
      changeText(next, range);
      caretAt(caret);
      closeSuggest();
      turnedCaret.current = caret;
      return true;
    };
    if (was && input.inputType === "deleteContentBackward" && sel.start === was.at && text === was.value && at === was.at - 1 && value === text.slice(0, at) + text.slice(was.at)) {
      const back = was.typed + text[at];
      return put(text.slice(0, was.start) + back + text.slice(was.at), { start: was.start, end: was.at }, was.start + back.length);
    }
    if (!TYPING.has(input.inputType) || value.length !== text.length + 1 || at !== sel.start + 1) return false;
    typedTo.current = { value, at };
    const word = at === value.length && /\S+$/.exec(value)?.[0];
    if (word) typedEnd.current = { value, word };
    if (input.isComposing || !/\s/.test(value[at - 1])) return false;
    // `text` is still without the space, so its mentions are where `mentions` says.
    const found = fresh ? emoticonBefore(text, at - 1, mentions.current, !!editing) : null;
    if (!found) return false;
    const next = value.slice(0, found.start) + found.emoji + value.slice(at - 1);
    const caret = found.start + found.emoji.length + 1;
    turned.current = { value: next, at: caret, start: found.start, typed: found.typed };
    return put(next, { start: found.start, end: at - 1 }, caret);
  }

  function onChange(e: ChangeEvent<HTMLTextAreaElement>) {
    const sel = selection.current;
    // The closing colon of a :shortcode: typed in full: the emoji takes its place.
    const at = e.target.selectionEnd;
    closing.current = null;
    if (e.target.value.length === text.length + 1 && e.target.value[at - 1] === ":" && !(e.nativeEvent as InputEvent).isComposing) {
      if (!allEmoji.current) closing.current = { value: e.target.value, at };
      const closed = allEmoji.current && closedShortcode(allEmoji.current, e.target.value, at);
      if (closed) return replaceWithEmoji(e.target.value, closed.start, at, closed.emoji, false);
    }
    if (turnEmoticon(e.target.value, at, e.nativeEvent as InputEvent)) return;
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

  /** Put a command in the text box, ready for what goes after it. */
  function completeCommand(c: CommandInfo) {
    const next = `/${c.name}${c.args ? " " : ""}`;
    changeText(next, { start: 0, end: text.length });
    setHintIndex(0);
    requestAnimationFrame(() => {
      input.current?.focus();
      input.current?.setSelectionRange(next.length, next.length);
    });
  }

  function onKeyDown(e: KeyboardEvent<HTMLTextAreaElement>) {
    // Where a key's edit will be.
    selection.current = { start: e.currentTarget.selectionStart, end: e.currentTarget.selectionEnd };
    // Choosing a command.
    if (hints.length && !e.nativeEvent.isComposing && !e.altKey && !e.metaKey && !e.ctrlKey) {
      const n = hints.length;
      const index = Math.min(hintIndex, n - 1);
      if (e.key === "ArrowDown" || e.key === "ArrowUp") {
        e.preventDefault();
        setHintIndex((index + (e.key === "ArrowDown" ? 1 : n - 1)) % n);
        return;
      }
      // Enter on a command typed in full runs it; otherwise it completes, as Tab does.
      if (e.key === "Tab" || (e.key === "Enter" && !e.shiftKey && text.toLowerCase() !== `/${hints[index].name}`)) {
        e.preventDefault();
        completeCommand(hints[index]);
        return;
      }
      if (e.key === "Escape") {
        e.preventDefault();
        setHintsHidden(text);
        return;
      }
    }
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
        closeSuggest();
        return;
      }
    }
    // Choosing an emoji.
    if (emojiSuggest && !e.nativeEvent.isComposing && !e.altKey && !e.metaKey && !e.ctrlKey) {
      const n = emojiSuggest.items.length;
      if (e.key === "ArrowDown" || e.key === "ArrowUp") {
        e.preventDefault();
        setEmojiSuggest({ ...emojiSuggest, index: (emojiSuggest.index + (e.key === "ArrowDown" ? 1 : n - 1)) % n });
        return;
      }
      if ((e.key === "Enter" && !e.shiftKey) || e.key === "Tab") {
        e.preventDefault();
        chooseEmoji(emojiSuggest.items[emojiSuggest.index]);
        return;
      }
      if (e.key === "Escape") {
        e.preventDefault();
        emojiDismissed.current = emojiSuggest.start;
        setEmojiSuggest(null);
        return;
      }
    }
    // Inside an open ``` block, Enter is a new line of code.
    const inFence = e.key === "Enter" && inCodeFence(e.currentTarget.value.slice(0, e.currentTarget.selectionStart));
    if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing && !inFence) {
      e.preventDefault();
      submit();
    } else if (e.key === "Escape" && waiting) {
      e.preventDefault();
      setWaiting(null);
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
    const pick = ++picks.current;
    setError(null);
    setUploading(f.name);
    const { file: cleaned, mayTell, lostHdr, lostExtra } = await cleanPhoto(f);
    if (mayTell || lostHdr || lostExtra) {
      // It may say where it was taken, or lose something with that: for them to decide.
      setUploading(null);
      if (pick === picks.current) offerFiles([f]);
      return;
    }
    const problem = await sendFile(cleaned, true);
    if (problem) setError(problem);
  }

  /** Ask before sending pasted or dropped files: either is easily a mistake, and may hold something unexpected. */
  function offerFiles(files: File[]) {
    picks.current++;
    setError(null);
    setPasteError(null);
    setPasted(files);
  }

  function onPaste(e: ClipboardEvent<HTMLTextAreaElement>) {
    const files = pastedFiles(e.clipboardData);
    if (!files.length) return; // text: the browser pastes it
    e.preventDefault();
    if (editing) return setError("Save or cancel your edit before pasting a file.");
    if (uploading || pasteBusy) return setError("Wait for the upload to finish before pasting another file.");
    offerFiles(files);
  }

  function onDropped(files: File[], folders: boolean) {
    if (editing) return setError("Save or cancel your edit before dropping a file.");
    if (uploading || pasteBusy) return setError("Wait for the upload to finish before dropping another file.");
    if (files.length) offerFiles(files);
    if (folders) setError(files.length ? "Folders can't be sent, so they were left out." : "Folders can't be sent. Drop the files in it instead.");
  }

  /** Paste from the + menu: iPhones don't offer Paste in a text box when only an image is copied (#217). */
  async function pasteImage() {
    setError(null);
    const pick = ++picks.current;
    let files: File[];
    try {
      files = await clipboardImages();
      if (pick !== picks.current) return;
    } catch {
      if (pick !== picks.current) return;
      return setError("Couldn't read the clipboard. Your browser may need you to allow pasting.");
    }
    if (files.length) offerFiles(files);
    else setError("There's no image on the clipboard.");
  }

  /** `ready`: the same files, as they're to be sent. */
  async function sendPasted(files: File[], ready: File[]) {
    if (pasteBusy) return;
    setPasteBusy(true);
    setPasteError(null);
    for (const [i, f] of ready.entries()) {
      // Only the first is the reply.
      const problem = await sendFile(f, i === 0);
      if (problem) {
        // Those already sent aren't sent again.
        setPasted(files.slice(i));
        setPasteError(problem);
        setPasteBusy(false);
        return;
      }
    }
    setPasteBusy(false);
    closePasted();
  }

  function closePasted() {
    setPasted(null);
    input.current?.focus();
  }

  function recordVoice() {
    setError(null);
    hushVoices();
    holdVoice(new VoiceRecording());
  }

  async function sendVoice(v: VoiceRecording) {
    const sent = await v.send((clip) => sendFile(clip.file, true, { ...clip, txnId: v.txnId }));
    // Back to typing; not on a touch screen, where that brings up the keyboard.
    if (sent && !window.matchMedia?.("(pointer: coarse)").matches) requestAnimationFrame(() => input.current?.focus());
  }

  /**
   * Upload a file and send it, as a voice message if it's one; what went wrong
   * if it couldn't be uploaded. It goes as it is: see cleanPhoto first.
   */
  async function sendFile(f: File, asReply: boolean, clip?: VoiceClip & { txnId: string }): Promise<string | null> {
    setUploading(f.name);
    try {
      // Before the checks below, which must be the last thing before uploading.
      const { audioOnly, ...shape } = !clip && mediaKindOf(f.type) ? await mediaInfo(f) : {};
      if (audioOnly) f = new File([f], f.name, { type: "audio/webm" });
      // Until it has caught up, the room may be encrypted without this device knowing.
      assertFresh(client, room.roomId);
      // Nothing goes to the media repository in the clear from an encrypted
      // room: by what the SDK knows of it, or by the room's state, checked
      // again right before uploading (it may have changed meanwhile), the
      // file is encrypted first. A failed check fails closed.
      const crypto = client.getCrypto();
      const sdkSays = await crypto?.isEncryptionEnabledInRoom(room.roomId);
      const encrypt = !!sdkSays || room.hasEncryptionStateEvent();
      if (encrypt && !crypto) throw new Error("encryption isn't running on this device");
      // Picked earlier: since then they may have left, or lost the right to post.
      if (!room.maySendMessage()) throw new Error("you can't post in this room anymore");
      assertFresh(client, room.roomId);
      const where = encrypt ? { file: await uploadEncryptedFile(client, f) } : { url: await uploadFile(client, f) };
      let content: RoomMessageEventContent;
      if (clip) {
        content = voiceContent(clip, where);
      } else if (f.type.startsWith("image/")) {
        const dims = await imageSize(f).catch(() => null);
        content = {
          msgtype: MsgType.Image,
          body: f.name,
          ...where,
          info: { mimetype: f.type, size: f.size, ...(dims ?? {}) },
        } as RoomMessageEventContent;
      } else if (mediaKindOf(f.type)) {
        content = {
          msgtype: mediaKindOf(f.type) === "video" ? MsgType.Video : MsgType.Audio,
          body: f.name,
          ...where,
          info: { mimetype: f.type, size: f.size, ...shape },
        } as RoomMessageEventContent;
      } else {
        content = { msgtype: MsgType.File, body: f.name, ...where, info: { mimetype: f.type, size: f.size } } as RoomMessageEventContent;
      }
      // A file mentions no one (its name might be someone's).
      content = { ...content, "m.mentions": { user_ids: [] } } as RoomMessageEventContent;
      const message = asReply ? withReply(content) : content;
      if (clip) {
        // It stays where it was recorded if it fails, to try again: left in the
        // timeline as "Not sent", it would be lost when the app starts its client again.
        if (!(await sendOrTakeBack(client, room, threadId, message, clip.txnId))) return "Couldn't send your voice message. Try again.";
      } else {
        try {
          await client.sendMessage(room.roomId, threadId ?? null, message);
        } catch {
          // Uploaded, but not sent: it stays in the timeline with a "Not sent" retry control.
        }
      }
      if (asReply) onCancelReply();
      return null;
    } catch (err) {
      return `Couldn't upload ${f.name}: ${(err as Error).message}`;
    } finally {
      setUploading(null);
    }
  }

  if (incomplete)
    return <div className="composer-note">Aether couldn't read everything in this room, so it won't send here. Reload to try again.</div>;
  return (
    <div className="composer-wrap">
      <FileDrop onFiles={onDropped} />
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
      {hints.length > 0 && (
        <ul className="mention-list" role="listbox" id={listId} aria-label="Commands">
          {hints.map((c, i) => (
            <li
              key={c.name}
              id={`${listId}-${i}`}
              role="option"
              aria-selected={i === Math.min(hintIndex, hints.length - 1)}
              className={i === Math.min(hintIndex, hints.length - 1) ? "active" : undefined}
              onMouseDown={(e) => {
                e.preventDefault();
                completeCommand(c);
              }}
            >
              <span className="mention-name">
                /{c.name}
                {c.args && <span className="muted"> {c.args}</span>}
              </span>
              <span className="mention-id command-help">{c.name === "invite" && inviteSharesHistory(room) ? "Invite someone, who can then read earlier messages" : c.description}</span>
            </li>
          ))}
        </ul>
      )}
      {leaving && (
        <LeaveDialog
          name={roomName}
          busy={leaveBusy}
          error={leaveError}
          onCancel={() => {
            setLeaving(false);
            setLeaveError(null);
          }}
          onLeave={() => void leave()}
        />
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
      {emojiSuggest && (
        <ul className="mention-list" role="listbox" id={listId} aria-label="Emoji">
          {emojiSuggest.items.map((m, i) => (
            <li
              key={m.unicode}
              id={`${listId}-${i}`}
              role="option"
              aria-selected={i === emojiSuggest.index}
              className={i === emojiSuggest.index ? "active" : undefined}
              // Keep focus (and the caret) in the text box.
              onMouseDown={(e) => {
                e.preventDefault();
                chooseEmoji(m);
              }}
            >
              <span className="emoji-option">{withSkin(m, savedTone())}</span>
              <span className="mention-name">{shownShortcode(m, emojiSuggest.query)}</span>
              <span className="mention-id">{m.label}</span>
            </li>
          ))}
        </ul>
      )}
      {uploading && <div className="composer-status">Uploading {uploading}…</div>}
      {error && <div className="composer-status form-error" role="alert">{error}</div>}
      {voice && <VoiceBar recording={voice} held={!fresh ? "Catching up…" : uploading ? "Another file is uploading" : null} onSend={() => void sendVoice(voice)} />}
      <div className="composer" style={voice && !editing ? { display: "none" } : undefined}>
        <button
          ref={attach}
          className="icon-btn"
          onClick={() => {
            const r = attach.current!.getBoundingClientRect();
            // Touch while typing: the menu leaves the message box focused, so the
            // keyboard stays up and nothing moves under the menu (#120).
            const keepFocus = pointer.current === "touch" && document.activeElement === input.current;
            setAttachMenu((m) => (m ? null : { x: r.left, y: r.top, keepFocus }));
          }}
          // Tapping it keeps the message box focused: on a phone, the keyboard
          // closing (and the page moving) as the menu opens would leave the
          // menu where the button was, far up the screen (#120).
          onPointerDown={(e) => {
            pointer.current = e.pointerType;
            if (document.activeElement === input.current) e.preventDefault();
          }}
          onMouseDown={(e) => {
            if (document.activeElement === input.current) e.preventDefault();
          }}
          aria-label="Attach"
          aria-haspopup="menu"
          aria-expanded={!!attachMenu}
          title="Attach a file or create a poll"
          disabled={!!uploading || !!editing || !fresh}
        >
          <svg viewBox="0 0 24 24" width="20" height="20" aria-hidden><path d="M12 5v14M5 12h14" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round"/></svg>
        </button>
        <input ref={file} type="file" hidden onChange={onFile} />
        {attachMenu && (
          <ContextMenu
            x={attachMenu.x}
            y={attachMenu.y}
            label="Attach"
            keepFocus={attachMenu.keepFocus}
            returnFocus={attach.current}
            trigger={attach.current}
            onClose={() => setAttachMenu(null)}
            items={[
              { label: "Upload a file", onSelect: () => file.current?.click() },
              ...(canReadClipboard() ? [{ label: "Paste image", onSelect: () => void pasteImage() }] : []),
              { label: "Poll", onSelect: () => setCreatingPoll(true) },
            ]}
          />
        )}
        {pasted && (
          <SendFilesDialog
            files={pasted}
            busy={pasteBusy}
            waiting={!fresh}
            error={pasteError}
            onCancel={closePasted}
            onSend={(ready) => void sendPasted(pasted, ready)}
          />
        )}
        {creatingPoll && (
          <CreatePollDialog
            room={room}
            threadId={threadId}
            onClose={() => {
              setCreatingPoll(false);
              input.current?.focus();
            }}
          />
        )}
        <textarea
          ref={input}
          rows={1}
          value={text}
          onChange={onChange}
          onKeyDown={onKeyDown}
          onPaste={onPaste}
          onSelect={(e: SyntheticEvent<HTMLTextAreaElement>) => {
            const el = e.currentTarget;
            selection.current = { start: el.selectionStart, end: el.selectionEnd };
            if (el.selectionStart === el.selectionEnd) refreshSuggest(el.value, el.selectionStart);
            else closeSuggest();
          }}
          onBlur={(e) => {
            caret.current = { start: e.target.selectionStart, end: e.target.selectionEnd };
            stopTyping();
            closeSuggest();
            // Moved on: don't take focus back once the emoji load.
            closing.current = null;
          }}
          aria-autocomplete="list"
          aria-controls={suggest || emojiSuggest || hints.length ? listId : undefined}
          aria-activedescendant={suggest ? `${listId}-${suggest.index}` : emojiSuggest ? `${listId}-${emojiSuggest.index}` : hints.length ? `${listId}-${Math.min(hintIndex, hints.length - 1)}` : undefined}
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
        {!text && !editing && !voice && canRecordVoice() && (
          <button type="button" className="icon-btn" onClick={recordVoice} disabled={!!uploading} aria-label="Record a voice message" title="Record a voice message">
            <svg viewBox="0 0 24 24" width="20" height="20" aria-hidden><rect x="9" y="3.5" width="6" height="11" rx="3" fill="none" stroke="currentColor" strokeWidth="1.8"/><path d="M5.5 11.5a6.5 6.5 0 0 0 13 0M12 18v3" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round"/></svg>
          </button>
        )}
        <button
          className={`send-btn ${waiting ? "waiting" : ""}`}
          onClick={submit}
          disabled={!text.trim()}
          aria-label={waiting ? "Sending once caught up" : editing ? "Save edit" : "Send"}
          title={waiting ? "Sending once Aether has caught up" : undefined}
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
/** Input that types a character, rather than pasting, replacing or deleting. */
const TYPING = new Set(["insertText", "insertCompositionText", "insertLineBreak"]);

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

/** Commands that do something here rather than send a message. */
const ACTIONS = new Set(["topic", "nick", "invite", "join", "leave"]);

function escapeHtml(s: string): string {
  return s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}

