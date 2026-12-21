import { useState, type FormEvent } from "react";
import { createPortal } from "react-dom";
import { useClient } from "../matrix/hooks";
import { createRoom, joinByAddress, parseRoomAddress, parseUserId, startDm, StartError } from "../matrix/rooms";
import { encryptionUnavailable } from "../matrix/crypto";

type Mode = "dm" | "room" | "join";

const TITLES: Record<Mode, string> = { dm: "Message someone", room: "New room", join: "Join a room" };

/** Start a direct message, create a room, or join one by address; `onDone` gets the room to open. */
export function NewChat({ onDone, onClose }: { onDone(roomId: string): void; onClose(): void }) {
  const client = useClient();
  const [mode, setMode] = useState<Mode>("dm");
  const [who, setWho] = useState("");
  const [name, setName] = useState("");
  const [topic, setTopic] = useState("");
  const [isPublic, setPublic] = useState(false);
  const [address, setAddress] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const cryptoOff = !client.getCrypto() || !!encryptionUnavailable(client);

  const userId = parseUserId(who);
  const room = parseRoomAddress(address);
  const ready = mode === "dm" ? !!userId : mode === "room" ? !!name.trim() : !!room;

  async function submit(e: FormEvent) {
    e.preventDefault();
    if (!ready || busy) return;
    setBusy(true);
    setError(null);
    try {
      const id =
        mode === "dm"
          ? await startDm(client, userId!)
          : mode === "room"
            ? await createRoom(client, { name, topic, isPublic })
            : await joinByAddress(client, address);
      onDone(id);
    } catch (err) {
      const message = (err as Error).message;
      setError(err instanceof StartError ? message : `That didn't work: ${message}`);
      setBusy(false);
    }
  }

  const encryptedNote =
    cryptoOff && (mode === "dm" || (mode === "room" && !isPublic)) ? (
      <p className="muted">It will be encrypted, and this device can't encrypt right now, so you can't send in it from here.</p>
    ) : null;

  return createPortal(
    <div className="dialog-backdrop" role="dialog" aria-modal="true" aria-label={TITLES[mode]}>
      <form className="dialog dialog-form" onSubmit={submit}>
        <h2>{TITLES[mode]}</h2>
        <div className="dialog-choices" role="tablist">
          {(Object.keys(TITLES) as Mode[]).map((m) => (
            <button
              key={m}
              type="button"
              role="tab"
              aria-selected={mode === m}
              className={`btn btn-sm ${mode === m ? "btn-primary" : ""}`}
              onClick={() => {
                setMode(m);
                setError(null);
              }}
              disabled={busy}
            >
              {TITLES[m]}
            </button>
          ))}
        </div>
        {mode === "dm" && (
          <label>
            Their Matrix ID
            <input value={who} onChange={(e) => setWho(e.target.value)} placeholder="@name:server" spellCheck={false} autoFocus />
          </label>
        )}
        {mode === "room" && (
          <>
            <label>
              Name
              <input value={name} onChange={(e) => setName(e.target.value)} autoFocus />
            </label>
            <label>
              Topic (optional)
              <input value={topic} onChange={(e) => setTopic(e.target.value)} />
            </label>
            <label className="dialog-check">
              <input type="checkbox" checked={isPublic} onChange={(e) => setPublic(e.target.checked)} /> Anyone can join
              (not encrypted)
            </label>
          </>
        )}
        {mode === "join" && (
          <label>
            Room address
            <input
              value={address}
              onChange={(e) => setAddress(e.target.value)}
              placeholder="#room:server"
              spellCheck={false}
              autoFocus
            />
          </label>
        )}
        {encryptedNote}
        {error && (
          <p className="form-error" role="alert">
            {error}
          </p>
        )}
        <div className="dialog-actions">
          <button type="button" className="btn btn-sm" onClick={onClose} disabled={busy}>
            Cancel
          </button>
          <button className="btn btn-primary btn-sm" disabled={!ready || busy}>
            {busy ? "Working…" : mode === "dm" ? "Message" : mode === "room" ? "Create" : "Join"}
          </button>
        </div>
      </form>
    </div>,
    document.body,
  );
}
