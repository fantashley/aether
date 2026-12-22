import { isPlayableType } from "./media";

export interface MediaInfo {
  /** In milliseconds. */
  duration?: number;
  w?: number;
  h?: number;
  /** A .webm with no picture: systems call them all video/webm, by the name. */
  audioOnly?: boolean;
}

/** Whether a file is a video or audio, by its type; null if neither. */
export function mediaKindOf(type: unknown): "video" | "audio" | null {
  const major = typeof type === "string" ? /^(video|audio)\//i.exec(type.trim())?.[1].toLowerCase() : undefined;
  return (major as "video" | "audio" | undefined) ?? null;
}

/** How long a video or audio file is, and its size on screen, as far as this browser can tell in a few seconds. */
export function mediaInfo(file: File, ms = 5000): Promise<MediaInfo> {
  const kind = mediaKindOf(file.type);
  const type = file.type.split(";")[0].trim().toLowerCase();
  if (!kind || !isPlayableType(type)) return Promise.resolve({});
  return new Promise((resolve) => {
    const url = URL.createObjectURL(new Blob([file], { type }));
    const el = document.createElement(kind);
    const done = (info: MediaInfo) => {
      clearTimeout(timer);
      el.onloadedmetadata = el.onerror = null;
      el.removeAttribute("src");
      URL.revokeObjectURL(url);
      resolve(info);
    };
    const timer = setTimeout(() => done({}), ms);
    el.onerror = () => done({});
    el.onloadedmetadata = () => {
      const v = el as HTMLVideoElement;
      const pictured = v.videoWidth > 0 && v.videoHeight > 0;
      // Only for .webm: elsewhere, no size can also mean a picture this browser can't decode (HEVC, say).
      const tracks = (el as { videoTracks?: { length: number } }).videoTracks?.length ?? 0;
      done({
        ...(type === "video/webm" && !pictured && !tracks ? { audioOnly: true } : {}),
        // A recording may not say how long it is (Infinity).
        ...(Number.isFinite(el.duration) && el.duration > 0 ? { duration: Math.round(el.duration * 1000) } : {}),
        ...(kind === "video" && pictured ? { w: v.videoWidth, h: v.videoHeight } : {}),
      });
    };
    el.preload = "metadata";
    el.src = url;
  });
}
