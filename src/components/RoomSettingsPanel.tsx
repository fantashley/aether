import { useEffect, useRef, useState, type FormEvent } from "react";
import { JoinRule, RoomStateEvent, type MatrixEvent, type Room, type RoomState } from "matrix-js-sdk";
import { useClient } from "../matrix/hooks";
import { encryptionUnavailable } from "../matrix/crypto";
import {
  currentSettings,
  enableEncryption,
  MAX_NAME,
  MAX_TOPIC,
  removeRoomAvatar,
  saveNameAndTopic,
  setRoomAvatar,
  settingsPermissions,
  SettingsError,
} from "../matrix/roomSettings";
import { RoomAvatar } from "./Avatar";
import { LeaveDialog } from "./LeaveDialog";
import { roomDisplayName } from "../matrix/roomName";

function describe(err: unknown, what: string): string {
  return err instanceof SettingsError ? err.message : `Couldn't ${what}: ${(err as Error).message}`;
}

/** Follow the room's state, re-rendering when it changes. */
function useRoomState(room: Room): number {
  const client = useClient();
  const [version, setVersion] = useState(0);
  useEffect(() => {
    const onEvent = (_e: MatrixEvent, state: RoomState) => {
      if (state.roomId === room.roomId) setVersion((v) => v + 1);
    };
    client.on(RoomStateEvent.Events, onEvent);
    return () => {
      client.off(RoomStateEvent.Events, onEvent);
    };
  }, [client, room]);
  return version;
}

/**
 * A room's settings, or a space's: a space has no conversation to
 * encrypt, and is left from the spaces rail, so it shows only its picture,
 * name and topic.
 */
export function RoomSettingsPanel({ room, onClose, space = false }: { room: Room; onClose(): void; space?: boolean }) {
  const title = space ? "Space settings" : "Room settings";
  const panel = useRef<HTMLElement>(null);
  useRoomState(room);

  useEffect(() => {
    panel.current?.focus();
    const onKey = (e: KeyboardEvent) => e.key === "Escape" && !e.defaultPrevented && onClose();
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose]);

  return (
    <>
      <div className="drawer-scrim" onClick={onClose} />
      <aside className="drawer" ref={panel} tabIndex={-1} aria-label={title} role="dialog">
        <header className="drawer-head">
          <h2>{title}</h2>
          <button className="icon-btn" onClick={onClose} aria-label={`Close ${title.toLowerCase()}`}>
            <svg viewBox="0 0 24 24" width="18" height="18" aria-hidden><path d="M6 6l12 12M18 6L6 18" stroke="currentColor" strokeWidth="2" strokeLinecap="round"/></svg>
          </button>
        </header>
        <AvatarSetting room={room} />
        <NameAndTopic room={room} />
        {!space && <EncryptionSetting room={room} />}
        {!space && <LeaveSetting room={room} onLeft={onClose} />}
      </aside>
    </>
  );
}

function AvatarSetting({ room }: { room: Room }) {
  const client = useClient();
  const may = settingsPermissions(client, room).avatar;
  const has = !!currentSettings(room).avatar;
  const picker = useRef<HTMLInputElement>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function run(what: string, fn: () => Promise<void>) {
    setBusy(true);
    setError(null);
    try {
      await fn();
    } catch (err) {
      setError(describe(err, what));
    } finally {
      setBusy(false);
    }
  }

  return (
    <fieldset className="setting">
      <legend>Picture</legend>
      <div className="avatar-setting">
        <RoomAvatar room={room} size={64} />
        {may ? (
          <span className="avatar-actions">
            <button type="button" className="btn btn-sm" disabled={busy} onClick={() => picker.current?.click()}>
              {busy ? "Saving…" : "Change"}
            </button>
            {has && (
              <button type="button" className="btn btn-sm" disabled={busy} onClick={() => void run("remove it", () => removeRoomAvatar(client, room))}>
                Remove
              </button>
            )}
            <input
              ref={picker}
              type="file"
              accept="image/png,image/jpeg,image/gif,image/webp,image/avif,image/bmp"
              hidden
              onChange={(e) => {
                const file = e.target.files?.[0];
                e.target.value = "";
                if (file) void run("change it", () => setRoomAvatar(client, room, file));
              }}
            />
          </span>
        ) : (
          <span className="muted">Only some members can change it.</span>
        )}
      </div>
      {error && (
        <p className="form-error" role="alert">
          {error}
        </p>
      )}
    </fieldset>
  );
}

function NameAndTopic({ room }: { room: Room }) {
  const client = useClient();
  const now = currentSettings(room);
  const may = settingsPermissions(client, room);
  // A field shows the room's current value until you edit it (null: not
  // edited), so changes others make show up, and only what you edited is saved.
  const [nameDraft, setNameDraft] = useState<string | null>(null);
  const [topicDraft, setTopicDraft] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<{ error: boolean; text: string } | null>(null);
  const edits = {
    ...(nameDraft !== null && nameDraft.trim() !== now.name ? { name: nameDraft } : {}),
    ...(topicDraft !== null && topicDraft.trim() !== now.topic ? { topic: topicDraft } : {}),
  };
  const changed = Object.keys(edits).length > 0;

  async function submit(e: FormEvent) {
    e.preventDefault();
    if (!changed || busy) return;
    setBusy(true);
    setMessage(null);
    try {
      const sent = await saveNameAndTopic(client, room, edits);
      if (sent.includes("name")) setNameDraft(null);
      if (sent.includes("topic")) setTopicDraft(null);
      setMessage({ error: false, text: "Saved." });
    } catch (err) {
      setMessage({ error: true, text: describe(err, "save") });
    } finally {
      setBusy(false);
    }
  }

  if (!may.name && !may.topic) {
    return (
      <fieldset className="setting">
        <legend>Name and topic</legend>
        <p className="muted">Only some members can change these.</p>
      </fieldset>
    );
  }

  return (
    <form className="setting dialog-form" onSubmit={submit}>
      <label>
        Name
        <input value={nameDraft ?? now.name} maxLength={MAX_NAME} onChange={(e) => setNameDraft(e.target.value === now.name ? null : e.target.value)} disabled={!may.name || busy} />
      </label>
      <label>
        Topic
        <textarea
          value={topicDraft ?? now.topic}
          rows={3}
          maxLength={MAX_TOPIC}
          // Typing the live value back counts as no edit, so a later change by
          // someone else isn't mistaken for one.
          onChange={(e) => setTopicDraft(e.target.value === now.topic ? null : e.target.value)}
          disabled={!may.topic || busy}
        />
      </label>
      <div className="dialog-actions">
        <button className="btn btn-primary btn-sm" disabled={!changed || busy}>
          {busy ? "Saving…" : "Save"}
        </button>
      </div>
      {message && (
        <p className={message.error ? "form-error" : "muted"} role={message.error ? "alert" : "status"}>
          {message.text}
        </p>
      )}
    </form>
  );
}

function EncryptionSetting({ room }: { room: Room }) {
  const client = useClient();
  const { encrypted } = currentSettings(room);
  const may = settingsPermissions(client, room).encryption;
  const isPublic = room.getJoinRule() === JoinRule.Public;
  const cantEncrypt = encryptionUnavailable(client);
  const [sure, setSure] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  return (
    <fieldset className="setting">
      <legend>Encryption</legend>
      {encrypted ? (
        <p className="muted">Messages here are end-to-end encrypted. This can't be turned off.</p>
      ) : !may ? (
        <p className="muted">Messages here aren't encrypted, and only some members can turn it on.</p>
      ) : (
        <>
          <p className="muted">
            Messages here aren't encrypted. Encryption covers messages sent from then on; what's already been sent
            stays unencrypted, visible as before. Once on, it can't be turned off.
            {isPublic && " Anyone can join this room, so encrypting it isn't recommended: it slows things down without keeping much private."}
          </p>
          {cantEncrypt && (
            <p className="form-error">
              {cantEncrypt} Once encryption is on, you won't be able to send messages here from this device.
            </p>
          )}
          <label className="dialog-check">
            <input type="checkbox" checked={sure} onChange={(e) => setSure(e.target.checked)} disabled={busy} /> I understand it
            can't be undone
          </label>
          <div className="dialog-actions">
            <button
              type="button"
              className="btn btn-primary btn-sm"
              disabled={!sure || busy}
              onClick={async () => {
                setBusy(true);
                setError(null);
                try {
                  await enableEncryption(client, room);
                } catch (err) {
                  setError(describe(err, "turn it on"));
                } finally {
                  setBusy(false);
                }
              }}
            >
              {busy ? "Turning on…" : "Turn on encryption"}
            </button>
          </div>
        </>
      )}
      {error && (
        <p className="form-error" role="alert">
          {error}
        </p>
      )}
    </fieldset>
  );
}

/** Leave the room, after asking. */
function LeaveSetting({ room, onLeft }: { room: Room; onLeft(): void }) {
  const client = useClient();
  const [asking, setAsking] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const name = roomDisplayName(client, room);

  async function leave() {
    if (busy) return;
    setBusy(true);
    setError(null);
    try {
      await client.leave(room.roomId);
      onLeft();
    } catch (err) {
      setError(`Couldn't leave: ${(err as Error).message}`);
    } finally {
      setBusy(false);
    }
  }

  return (
    <section className="setting">
      <button
        className="btn btn-danger"
        onClick={() => {
          setError(null);
          setAsking(true);
        }}
      >
        Leave room…
      </button>
      {asking && (
        <LeaveDialog
          name={name}
          busy={busy}
          error={error}
          onCancel={() => {
            setAsking(false);
            setError(null);
          }}
          onLeave={() => void leave()}
        />
      )}
    </section>
  );
}
