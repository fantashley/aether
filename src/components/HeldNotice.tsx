import { useSyncsHeld } from "../matrix/syncHold";
import type { MatrixClient } from "matrix-js-sdk";

/** Loads the page afresh: the crypto library, once it failed to load, doesn't try again by itself. */
export const reload = () => window.location.reload();

/** Says that new messages aren't being fetched because their keys couldn't be kept. */
export function HeldNotice({ client }: { client: MatrixClient }) {
  const reason = useSyncsHeld(client);
  if (!reason) return null;
  return (
    <div className="banner" role="status">
      {reason}
      <button className="btn btn-sm" onClick={reload}>
        Try now
      </button>
    </div>
  );
}
