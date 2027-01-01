import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import "@fontsource-variable/bricolage-grotesque";
import "@fontsource/atkinson-hyperlegible/400.css";
import "@fontsource/atkinson-hyperlegible/400-italic.css";
import "@fontsource/atkinson-hyperlegible/700.css";
// The other fonts you can choose (in Appearance). A font's files download only once it's used.
import "@fontsource-variable/fraunces/wght.css";
import "@fontsource-variable/fraunces/wght-italic.css";
import "@fontsource-variable/space-grotesk/wght.css";
import "@fontsource-variable/inter/wght.css";
import "@fontsource-variable/inter/wght-italic.css";
import "@fontsource-variable/source-serif-4/wght.css";
import "@fontsource-variable/source-serif-4/wght-italic.css";
import "@fontsource-variable/lexend/wght.css";
import "./styles/base.css";
import "./styles/app.css";
import "./styles/layouts.css";
import { AppearanceProvider } from "./theme/appearance";
import { App } from "./App";
import { captureAdminCallback, finishAdminAccess } from "./matrix/adminAccess";
import { answersSignIn, captureOAuthCallback, completeOAuthSignIn } from "./matrix/oauth";
import { purgeRetiredCryptoStores } from "./matrix/crypto";
import { fitToKeyboard } from "./keyboard";
import { isNative, setUpNative } from "./native";
import { recoverTokens } from "./matrix/storage";

function start() {
  setUpNative(answersSignIn);
  // Returning from browser sign-in: take the result out of the URL and finish
  // it exactly once, outside React (Strict Mode runs effects twice, and the
  // code can only be exchanged once).
  const callback = captureOAuthCallback();
  const adminCallback = captureAdminCallback();
  // Finish deleting crypto stores of devices signed out earlier (see crypto.ts).
  void purgeRetiredCryptoStores();
  const finishingSignIn = callback ? completeOAuthSignIn(callback) : null;
  if (adminCallback) void finishAdminAccess(adminCallback);
  // The room header stays on screen while the phone keyboard is open.
  fitToKeyboard();

  createRoot(document.getElementById("root")!).render(
    <StrictMode>
      <AppearanceProvider>
        <App finishingSignIn={finishingSignIn} />
      </AppearanceProvider>
    </StrictMode>,
  );
}

// The session is read as all of this starts, so its latest tokens have to be there first.
if (isNative) void recoverTokens().catch(() => {}).then(start);
else start();
