import { useEffect, useRef } from "react";

/** What takes files dropped anywhere on it: a conversation, or the thread open beside it. */
const PANES = ".room, .thread-panel";
/** What can lie over one, with the dimmed area around it. */
const OVER = '[role="dialog"], .dialog-backdrop, .drawer, .drawer-scrim, .sheet-scrim, .lightbox';

/**
 * Takes files dropped on the conversation (or thread) this is in. Marks it
 * with `data-dropping` while files are held over it (see app.css).
 * `folders`: some of what was dropped were folders, which are left out.
 */
export function FileDrop({ onFiles }: { onFiles(files: File[], folders: boolean): void }) {
  const here = useRef<HTMLSpanElement>(null);
  const latest = useRef(onFiles);
  latest.current = onFiles;
  useEffect(() => {
    const pane = here.current?.closest<HTMLElement>(PANES);
    if (!pane) return;
    // Not over the thread inside a room, nor a dialog or drawer over either.
    const mine = (e: DragEvent) => {
      const at = e.target instanceof Element ? e.target : null;
      return bringsFiles(e) && at?.closest(PANES) === pane && !at.closest(OVER);
    };
    const mark = (on: boolean) => pane.toggleAttribute("data-dropping", on);
    const onOver = (e: DragEvent) => {
      const ok = mine(e);
      mark(ok);
      if (!ok) return;
      e.preventDefault();
      e.dataTransfer!.dropEffect = "copy";
    };
    const onLeave = (e: DragEvent) => {
      if (!(e.relatedTarget instanceof Node && pane.contains(e.relatedTarget))) mark(false);
    };
    const onDrop = (e: DragEvent) => {
      mark(false);
      if (!mine(e)) return;
      e.preventDefault();
      const { files, folders } = droppedFiles(e.dataTransfer!);
      if (files.length || folders) latest.current(files, folders);
    };
    // (Safari may drop right after dragenter, before any dragover.)
    pane.addEventListener("dragenter", onOver);
    pane.addEventListener("dragover", onOver);
    pane.addEventListener("dragleave", onLeave);
    pane.addEventListener("drop", onDrop);
    return () => {
      mark(false);
      pane.removeEventListener("dragenter", onOver);
      pane.removeEventListener("dragover", onOver);
      pane.removeEventListener("dragleave", onLeave);
      pane.removeEventListener("drop", onDrop);
    };
  }, []);
  return <span ref={here} hidden />;
}

/** The files in a drop, without folders: a page gets those as files that can't be read. */
export function droppedFiles(data: DataTransfer): { files: File[]; folders: boolean } {
  const items = Array.from(data.items ?? []).filter((i) => i.kind === "file");
  if (!items.length) return { files: Array.from(data.files), folders: false };
  const kept = items.filter((i) => !i.webkitGetAsEntry?.()?.isDirectory);
  return { files: kept.map((i) => i.getAsFile()).filter((f): f is File => !!f), folders: kept.length < items.length };
}

// Dragging a picture that's on the page counts as bringing a file too, in
// some browsers: not one to send.
// (What was dragged may go meanwhile, and then never says the drag is over.)
let source: Node | null = null;
const bringsFiles = (e: DragEvent) => !source?.isConnected && !!e.dataTransfer && Array.from(e.dataTransfer.types).includes("Files");

/**
 * Keep a file dropped where nothing takes it from replacing the app: a
 * browser opens it in the tab. Returns the undoing.
 */
export function guardDrops(): () => void {
  const onStart = (e: DragEvent) => void (source = e.target as Node);
  const onEnd = () => void (source = null);
  const refuse = (e: DragEvent) => {
    // A file field takes drops by itself.
    const field = e.target instanceof HTMLInputElement && e.target.type === "file";
    if (e.defaultPrevented || field || !e.dataTransfer || !Array.from(e.dataTransfer.types).includes("Files")) return;
    e.preventDefault();
    e.dataTransfer.dropEffect = "none";
  };
  window.addEventListener("dragstart", onStart, true);
  window.addEventListener("dragend", onEnd, true);
  window.addEventListener("dragenter", refuse);
  window.addEventListener("dragover", refuse);
  window.addEventListener("drop", refuse);
  return () => {
    source = null;
    window.removeEventListener("dragstart", onStart, true);
    window.removeEventListener("dragend", onEnd, true);
    window.removeEventListener("dragenter", refuse);
    window.removeEventListener("dragover", refuse);
    window.removeEventListener("drop", refuse);
  };
}
