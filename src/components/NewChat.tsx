import { useState, type FormEvent } from "react";
import type { Room } from "matrix-js-sdk";
import { createPortal } from "react-dom";
import { useClient } from "../matrix/hooks";
import { createRoom, joinByAddress, parseRoomAddress, parseUserId, startDm, StartError } from "../matrix/rooms";
import { encryptionUnavailable } from "../matrix/crypto";
import { addToSpace, canAddToSpace, createSpace } from "../matrix/spaces";

export type Mode = "dm" | "room" | "join" | "space";

const TITLES: Record<Mode, string> = { dm: "Message someone", room: "New room", join: "Join a room", space: "New space" };

interface Props {
  /** The room to open: a conversation started, created or joined. */
  onDone(roomId: string): void;
  /** A space created: to choose on the rail. */
  onSpace(spaceId: string): void;
  onClose(): void;
  /** The space chosen in the rail: a new room can go in it. */
  space?: Room | null;
  initialMode?: Mode;
}

/** Start a direct message, create a room or a space, or join a room by address. */
export function NewChat({ onDone, onSpace, onClose, space, initialMode = "dm" }: Props) {
  const client = useClient();
  const [mode, setMode] = useState<Mode>(initialMode);
  // A new room goes in the chosen space, if you may add to it, unless you say not.
  const canAdd = !!space && canAddToSpace(client, space);
  const [inSpace, setInSpace] = useState(true);
  // A room made whose link into a space failed: the room, and that space
  // (as it was when you submitted, whatever is chosen since). `stuck`: you
  // may no longer add to it, so the room can only be opened.
  const [partly, setPartly] = useState<{ roomId: string; space: Room; stuck?: boolean } | null>(null);
  const [who, setWho] = useState("");
  const [name, setName] = useState("");
  const [topic, setTopic] = useState("");
  const [isPublic, setPublic] = useState(false);
  const [address, setAddress] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // While working, and once a room is made, what it was made from stays as it is.
  const frozen = busy || !!partly;
  const cryptoOff = !client.getCrypto() || !!encryptionUnavailable(client);

  const userId = parseUserId(who);
  const room = parseRoomAddress(address);
  const ready = partly ? true : mode === "dm" ? !!userId : mode === "room" || mode === "space" ? !!name.trim() : !!room;

  async function submit(e: FormEvent) {
    e.preventDefault();
    if (!ready || busy) return;
    setBusy(true);
    setError(null);
    try {
      if (mode === "space") {
        onSpace(await createSpace(client, { name, topic, isPublic }));
        return;
      }
      if (partly) {
        // Made already; only adding it to the space failed. Try that again,
        // in the same space, if you still may.
        if (!partly.stuck && !canAddToSpace(client, partly.space)) {
          setPartly({ ...partly, stuck: true });
          setError(`You can't add rooms to ${partly.space.name} any more. The room is under Home.`);
          setBusy(false);
          return;
        }
        if (!partly.stuck) await addToSpace(client, partly.space.roomId, partly.roomId);
        onDone(partly.roomId);
        return;
      }
      // The space as it is now, kept for a retry.
      const target = space;
      const id =
        mode === "dm"
          ? await startDm(client, userId!)
          : mode === "room"
            ? await createRoom(client, { name, topic, isPublic })
            : await joinByAddress(client, address);
      if (mode === "room" && canAdd && inSpace && target) {
        try {
          await addToSpace(client, target.roomId, id);
        } catch {
          setPartly({ roomId: id, space: target });
          setError(`The room was made, but couldn't be added to ${target.name}. Try again, or open it from Home.`);
          setBusy(false);
          return;
        }
      }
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
              disabled={frozen}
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
        {(mode === "room" || mode === "space") && (
          <>
            <label>
              Name
              <input value={name} onChange={(e) => setName(e.target.value)} disabled={frozen} autoFocus />
            </label>
            <label>
              Topic (optional)
              <input value={topic} onChange={(e) => setTopic(e.target.value)} disabled={frozen} />
            </label>
            <label className="dialog-check">
              <input type="checkbox" checked={isPublic} onChange={(e) => setPublic(e.target.checked)} disabled={frozen} /> Anyone
              can join{mode === "room" ? " (not encrypted)" : ""}
            </label>
            {/* Once made, the space it's going in, whatever is chosen since. */}
            {mode === "room" && (partly || canAdd) && (
              <label className="dialog-check">
                <input type="checkbox" checked={partly ? true : inSpace} onChange={(e) => setInSpace(e.target.checked)} disabled={frozen} /> Add
                it to {partly ? partly.space.name : space!.name}
              </label>
            )}
            {mode === "space" && <p className="muted">A space groups rooms. Add rooms to it once it's made.</p>}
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
          <button type="button" className="btn btn-sm" onClick={onClose} disabled={busy} data-back>
            Cancel
          </button>
          <button className="btn btn-primary btn-sm" disabled={!ready || busy}>
            {busy ? "Working…" : partly?.stuck ? "Open it" : partly ? "Try again" : mode === "dm" ? "Message" : mode === "join" ? "Join" : "Create"}
          </button>
        </div>
      </form>
    </div>,
    document.body,
  );
}
