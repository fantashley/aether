import { createContext } from "react";
import type { MatrixEvent } from "matrix-js-sdk";

/** Opens a message's image in the viewer of the conversation or thread it's in (see ImageViewing). */
export const OpenImage = createContext<(event: MatrixEvent) => void>(() => {});
