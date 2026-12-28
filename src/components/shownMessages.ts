import { createContext } from "react";
import type { MatrixEvent } from "matrix-js-sdk";

/** The messages a conversation or thread shows, in order: what the image viewer goes through. */
export const ShownMessages = createContext<MatrixEvent[]>([]);
