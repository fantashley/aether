import { useCallback, useEffect, useId, useLayoutEffect, useRef, useState, type FormEvent, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { useClient } from "../matrix/hooks";
import { exportKeys, importKeys, KeyFileError, type Imported } from "../matrix/keyFile";
import { isNative, saveFile } from "../native";
import { useModal } from "./useModal";

const MIN_PASSPHRASE = 12;
const plural = (n: number) => `${n.toLocaleString()} ${n === 1 ? "key" : "keys"}`;
const why = (err: unknown, what: string) => (err instanceof KeyFileError ? err.message : typeof err === "string" ? err : `Couldn't ${what}: ${(err as Error)?.message || "unknown error"}`);

/** Exporting this device's keys to encrypted messages, and importing others, in your profile. */
export function KeyFiles() {
  const [open, setOpen] = useState<{ file: File | null; from: HTMLElement } | null>(null);
  const picker = useRef<HTMLInputElement>(null);
  const importButton = useRef<HTMLButtonElement>(null);
  const close = useCallback(() => setOpen(null), []);
  return (
    <fieldset className="setting">
      <legend>Encryption keys</legend>
      <p className="muted">Your encrypted messages can only be read with their keys. Save this device's keys to a file to read the messages in another app, or on a device you sign in to later.</p>
      <div className="device-actions">
        <button type="button" className="btn btn-sm" onClick={(e) => setOpen({ file: null, from: e.currentTarget })}>
          Export keys
        </button>
        <button ref={importButton} type="button" className="btn btn-sm" onClick={() => picker.current?.click()}>
          Import keys
        </button>
        {/* Any kind of file: phones gray out a key file by its type or name. */}
        <input
          ref={picker}
          type="file"
          hidden
          aria-label="Choose a file of encryption keys"
          onChange={(e) => {
            const file = e.target.files?.[0];
            e.target.value = "";
            if (file) setOpen({ file, from: importButton.current! });
          }}
        />
      </div>
      {open && (open.file ? <ImportDialog file={open.file} returnFocus={open.from} onClose={close} /> : <ExportDialog returnFocus={open.from} onClose={close} />)}
    </fieldset>
  );
}

function save(text: string, name: string) {
  const url = URL.createObjectURL(new Blob([text], { type: "text/plain" }));
  const a = document.createElement("a");
  a.href = url;
  a.download = name;
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 60_000); // A big one may take a while to save.
}

function ExportDialog({ returnFocus, onClose }: { returnFocus: HTMLElement; onClose(): void }) {
  const client = useClient();
  const [passphrase, setPassphrase] = useState("");
  const [again, setAgain] = useState("");
  const work = useWork("export your keys");
  const saved = useRef<{ file: string; name: string } | null>(null);
  const short = passphrase.trim().length < MIN_PASSPHRASE;

  function submit(e: FormEvent) {
    e.preventDefault();
    if (short) return work.fail(`Use at least ${MIN_PASSPHRASE} characters.`);
    if (passphrase !== again) return work.fail("The two passphrases aren't the same.");
    void work.run(async (current) => {
      const { file, count } = await exportKeys(client, passphrase);
      if (!current()) return null; // Closed meanwhile: no file, then.
      const name = `aether-keys-${new Date().toISOString().slice(0, 10)}.txt`;
      if (isNative) {
        // Canceled: back to the form.
        if (!(await saveFile(new Blob([file], { type: "text/plain" }), name))) return null;
        return `Saved ${plural(count)}. Keep the file's passphrase somewhere safe.`;
      }
      saved.current = { file, name };
      save(file, name);
      return `Your browser is saving ${plural(count)} as ${name}. Make sure the file is there, and keep its passphrase somewhere safe.`;
    });
  }

  return (
    <KeyDialog
      title="Export encryption keys"
      returnFocus={returnFocus}
      onClose={onClose}
      done={work.done}
      // Browsers may block a download that comes long after the tap that asked for it, and don't say so.
      again={
        !isNative && (
          <button type="button" className="btn" onClick={() => saved.current && save(saved.current.file, saved.current.name)}>
            Save again
          </button>
        )
      }
    >
      <form className="dialog-form" onSubmit={submit}>
        <p>The file will let anyone who has it and its passphrase read your encrypted messages, so choose a passphrase you use nowhere else. Several random words work well.</p>
        <p className="muted">Without the passphrase the file can't be opened, and nobody can recover it for you.</p>
        <label>
          Passphrase
          <input type="password" autoComplete="new-password" value={passphrase} onChange={(e) => setPassphrase(e.target.value)} readOnly={work.busy} />
        </label>
        <label>
          Passphrase again
          <input type="password" autoComplete="new-password" value={again} onChange={(e) => setAgain(e.target.value)} readOnly={work.busy} />
        </label>
        <Problem text={work.error} />
        <div className="dialog-actions">
          <button type="button" className="btn" onClick={onClose}>
            Cancel
          </button>
          <button type="submit" className="btn btn-primary" disabled={!passphrase || !again || work.busy}>
            {work.busy ? "Exporting…" : "Export"}
          </button>
        </div>
      </form>
    </KeyDialog>
  );
}

/** What came of an import: only what was seen to be so. */
function report({ count, added, skipped }: Imported): string {
  if (!count) return "There are no keys in this file.";
  const had = count - added - skipped;
  const said: string[] = [];
  if (added) said.push(`Imported ${plural(added)}. Messages that needed ${added === 1 ? "it" : "them"} can now be read here.`);
  if (had) said.push(`This device already had ${plural(had)}${had < count ? " from this file" : ", all that's in this file"}.`);
  if (skipped) said.push(`${plural(skipped)} couldn't be imported. ${skipped === 1 ? "It" : "They"} may be damaged, or not match what this device has.`);
  return said.join(" ");
}

function ImportDialog({ file, returnFocus, onClose }: { file: File; returnFocus: HTMLElement; onClose(): void }) {
  const client = useClient();
  const [passphrase, setPassphrase] = useState("");
  const work = useWork("import the keys");
  // Once keys are going in, it can't be stopped: it stays open to say how that went.
  const busy = useRef(false);
  busy.current = work.busy;
  const close = useCallback(() => void (busy.current || onClose()), [onClose]);

  function submit(e: FormEvent) {
    e.preventDefault();
    void work.run(async () => {
      return report(await importKeys(client, file, passphrase));
    });
  }

  return (
    <KeyDialog title="Import encryption keys" returnFocus={returnFocus} onClose={close} done={work.done}>
      <form className="dialog-form" onSubmit={submit}>
        <p>
          Enter the passphrase that <strong className="key-file-name">{file.name}</strong> was exported with.
        </p>
        <p className="muted">Only import a file that you exported yourself, from Aether or another Matrix app.</p>
        <label>
          Passphrase
          <input type="password" autoComplete="off" value={passphrase} onChange={(e) => setPassphrase(e.target.value)} readOnly={work.busy} />
        </label>
        <Problem text={work.error} />
        <div className="dialog-actions">
          <button type="button" className="btn" onClick={close} disabled={work.busy}>
            Cancel
          </button>
          <button type="submit" className="btn btn-primary" disabled={!passphrase || work.busy}>
            {work.busy ? "Importing…" : "Import"}
          </button>
        </div>
      </form>
    </KeyDialog>
  );
}

/** One go at something at a time, and how it went. */
function useWork(what: string) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [done, setDone] = useState<string | null>(null);
  const open = useRef(true);
  const running = useRef(false);
  useEffect(() => {
    open.current = true;
    return () => void (open.current = false);
  }, []);
  async function run(fn: (current: () => boolean) => Promise<string | null>) {
    if (running.current) return;
    running.current = true;
    setBusy(true);
    setError(null);
    try {
      setDone(await fn(() => open.current));
    } catch (err) {
      setError(why(err, what));
    } finally {
      running.current = false;
      setBusy(false);
    }
  }
  return { busy, error, done, run, fail: setError };
}

const Problem = ({ text }: { text: string | null }) =>
  text && (
    <p className="form-error" role="alert">
      {text}
    </p>
  );

/** The dialog around either: what it asks (`children`), then only what came of it (`done`). */
function KeyDialog({ title, returnFocus, onClose, done, again, children }: { title: string; returnFocus: HTMLElement; onClose(): void; done: string | null; again?: ReactNode; children: ReactNode }) {
  const titleId = useId();
  const dialog = useRef<HTMLDivElement>(null);
  const ok = useRef<HTMLButtonElement>(null);
  useModal(dialog, onClose, returnFocus);
  // With the form goes what had focus: no moment without any.
  useLayoutEffect(() => {
    if (done) ok.current?.focus();
  }, [done]);
  return createPortal(
    <div ref={dialog} className="dialog-backdrop" role="dialog" aria-modal="true" aria-labelledby={titleId}>
      <div className="dialog">
        <h2 id={titleId}>{title}</h2>
        {done ? (
          <>
            <p role="status">{done}</p>
            <div className="dialog-actions">
              {again}
              <button ref={ok} type="button" className="btn btn-primary" onClick={onClose}>
                Done
              </button>
            </div>
          </>
        ) : (
          children
        )}
      </div>
    </div>,
    document.body,
  );
}
