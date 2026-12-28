import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import { EventType, MsgType, type MatrixEvent, type Room } from "matrix-js-sdk";
import { useClient } from "../matrix/hooks";
import { useThoseShown } from "../matrix/mediaPreviews";
import { isMxc, text } from "../matrix/events";
import { sourceUri } from "../matrix/media";
import { Lightbox, originalOf, type Step } from "./Message";
import { OpenImage } from "./openImage";

/**
 * The image viewer of a conversation or thread, which shows `events`: it's
 * opened from one of the messages in `children`, and goes on to the images
 * before and after it.
 */
export function ImageViewing({ room, events, children }: { room: Room; events: MatrixEvent[]; children: ReactNode }) {
  const [viewed, setViewed] = useState<Viewed | null>(null);
  const opener = useRef<Element | null>(null);
  const open = useCallback((event: MatrixEvent) => {
    opener.current = document.activeElement;
    setViewed({ event });
  }, []);
  const close = useCallback(() => {
    // The viewer's buttons may have had the focus, and lost it if it's gone already: give it back.
    const had = document.activeElement;
    const back = !had || had === document.body || had.closest(".lightbox") ? opener.current : null;
    setViewed(null);
    if (back instanceof HTMLElement && back.isConnected) back.focus({ preventScroll: true });
  }, []);
  return (
    <OpenImage.Provider value={open}>
      {children}
      {viewed && <Viewer room={room} events={events} viewed={viewed} go={setViewed} onClose={close} />}
    </OpenImage.Provider>
  );
}

interface Viewed {
  event: MatrixEvent;
  by?: Step;
}

/** The same message, though it may have come again: as another event, or from the server once sent. */
const same = (a: MatrixEvent, b: MatrixEvent) => a === b || (!!a.getId() && a.getId() === b.getId()) || (!!a.getTxnId() && a.getTxnId() === b.getTxnId());

/** Whether it's an image to go to. (One opened from its message may be a sticker, or damaged, which the viewer explains.) */
function isImage(event: MatrixEvent): boolean {
  if (event.getType() !== EventType.RoomMessage || event.getContent().msgtype !== MsgType.Image) return false;
  const original = originalOf(event.getContent());
  return !!original && isMxc(sourceUri(original));
}

function Viewer({ room, events, viewed, go, onClose }: { room: Room; events: MatrixEvent[]; viewed: Viewed; go(to: Viewed): void; onClose(): void }) {
  const client = useClient();
  const shown = useThoseShown(client, room, events.filter((e) => !e.isRedacted()));
  // As it is now: deleted, hidden, or from someone ignored since, it's not among them.
  const here = shown.findIndex((e) => same(e, viewed.event));
  const mxc = here < 0 ? undefined : originalOf(shown[here].getContent());
  useEffect(() => {
    if (!mxc) onClose();
  }, [mxc, onClose]);
  if (!mxc) return null;
  const before = shown.slice(0, here).filter(isImage).at(-1);
  const after = shown.slice(here + 1).find(isImage);
  return (
    <Lightbox
      key={viewed.event.getTxnId() ?? viewed.event.getId()}
      mxc={mxc}
      alt={text(shown[here].getContent().body, "Image")}
      onClose={onClose}
      onPrevious={before && (() => go({ event: before, by: "previous" }))}
      onNext={after && (() => go({ event: after, by: "next" }))}
      cameBy={viewed.by}
    />
  );
}
