import { useEffect, useLayoutEffect, useRef, useState, type HTMLAttributes } from "react";
import { createPortal } from "react-dom";
import { useClient } from "../matrix/hooks";
import { useMxcMedia } from "../matrix/media";

/** Of a message's emoticons, the most to load pictures for; the rest stay as text. */
const MOST = 100;
/** Enough for text height on a sharp screen. */
const SIZE = { width: 96, height: 96, method: "scale" } as const;

/** A custom emoticon's picture, or nothing until it's there. */
function Picture({ mxc, label, onShown }: { mxc: string; label: string; onShown(shown: boolean): void }) {
  const media = useMxcMedia(useClient(), mxc, "image", SIZE);
  const ready = media.status === "ready";
  useLayoutEffect(() => {
    onShown(ready);
    return () => onShown(false);
  }, [ready, onShown]);
  return media.status === "ready" ? <img className="emoticon" src={media.url} alt={label} draggable={false} onError={media.broken} /> : null;
}

/**
 * A message's sanitized HTML, with pictures in the places formattedHtml left
 * for custom emoticons. Each place holds the emoticon's text, which stays
 * until its picture is there, and for good with `pictures` off.
 */
export function RichText({ html, pictures, ...rest }: { html: string; pictures: boolean } & HTMLAttributes<HTMLSpanElement>) {
  const box = useRef<HTMLSpanElement>(null);
  const [places, setPlaces] = useState<HTMLElement[]>([]);
  useLayoutEffect(() => {
    const found = [...box.current!.querySelectorAll<HTMLElement>("span[data-mxc]")].slice(0, MOST);
    setPlaces((before) => (before.length || found.length ? found : before));
  }, [html]);
  return (
    <>
      <span ref={box} className="rich" {...rest} dangerouslySetInnerHTML={{ __html: html }} />
      {pictures && places.map((place, i) => createPortal(<InPlace place={place} />, place, String(i)))}
    </>
  );
}

function InPlace({ place }: { place: HTMLElement }) {
  const [shown, setShown] = useState(false);
  useLayoutEffect(() => {
    place.classList.toggle("drawn", shown);
  }, [place, shown]);
  useEffect(() => () => place.classList.remove("drawn"), [place]);
  return <Picture mxc={place.dataset.mxc!} label={place.firstElementChild?.textContent ?? ""} onShown={setShown} />;
}

/** A reaction that's a picture: its name until that's there, or in its place. */
export function ReactionPicture({ mxc, label, pictures }: { mxc: string; label: string; pictures: boolean }) {
  const [shown, setShown] = useState(false);
  return (
    <span>
      {pictures && <Picture mxc={mxc} label={label} onShown={setShown} />}
      {!shown && label}
    </span>
  );
}
