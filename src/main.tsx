import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import "@fontsource-variable/bricolage-grotesque";
import "@fontsource/atkinson-hyperlegible/400.css";
import "@fontsource/atkinson-hyperlegible/400-italic.css";
import "@fontsource/atkinson-hyperlegible/700.css";
import "./styles/base.css";
import "./styles/app.css";
import "./styles/layouts.css";
import { AppearanceProvider } from "./theme/appearance";
import { App } from "./App";
import { captureOAuthCallback, completeOAuthSignIn } from "./matrix/oauth";
import { purgeRetiredCryptoStores } from "./matrix/crypto";

// Returning from browser sign-in: take the result out of the URL and finish
// it exactly once, outside React (Strict Mode runs effects twice, and the
// code can only be exchanged once).
const callback = captureOAuthCallback();
// Finish deleting crypto stores of devices signed out earlier (see crypto.ts).
void purgeRetiredCryptoStores();
const finishingSignIn = callback ? completeOAuthSignIn(callback) : null;

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <AppearanceProvider>
      <App finishingSignIn={finishingSignIn} />
    </AppearanceProvider>
  </StrictMode>,
);
