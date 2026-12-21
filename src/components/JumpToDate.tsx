import { useState, type FormEvent } from "react";
import { ContextMenu, type MenuItem } from "./ContextMenu";
import { presets } from "../matrix/jump";

/** The jump menu: recent periods, the beginning, or a date of your choosing. */
export function JumpMenu({
  x,
  y,
  returnFocus,
  onJump,
  onPickDate,
  onClose,
}: {
  x: number;
  y: number;
  returnFocus?: HTMLElement | null;
  onJump(ts: number): void;
  onPickDate(): void;
  onClose(): void;
}) {
  const items: MenuItem[] = [
    ...presets().map((p) => ({ label: p.label, onSelect: () => onJump(p.ts) })),
    { label: "Jump to date…", onSelect: onPickDate, separator: true },
  ];
  return <ContextMenu x={x} y={y} label="Jump to" items={items} onClose={onClose} returnFocus={returnFocus} />;
}

const pad = (n: number) => String(n).padStart(2, "0");
const isoDay = (d: Date) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;

/** A date picker: jumps to the start of the chosen day (local time). */
export function JumpDateDialog({ onJump, onClose }: { onJump(ts: number): void; onClose(): void }) {
  const today = isoDay(new Date());
  const [value, setValue] = useState(today);
  function submit(e: FormEvent) {
    e.preventDefault();
    const [y, m, d] = value.split("-").map(Number);
    if (!y || !m || !d) return;
    onJump(new Date(y, m - 1, d).getTime());
  }
  return (
    <div className="dialog-backdrop" onClick={onClose}>
      <form
        className="dialog dialog-form"
        role="dialog"
        aria-modal="true"
        aria-label="Jump to date"
        onClick={(e) => e.stopPropagation()}
        onKeyDown={(e) => e.key === "Escape" && onClose()}
        onSubmit={submit}
      >
        <h2>Jump to date</h2>
        <label>
          Date
          <input type="date" value={value} max={today} onChange={(e) => setValue(e.target.value)} required autoFocus />
        </label>
        <div className="dialog-actions">
          <button type="button" className="btn" onClick={onClose}>
            Cancel
          </button>
          <button type="submit" className="btn btn-primary">
            Jump
          </button>
        </div>
      </form>
    </div>
  );
}
