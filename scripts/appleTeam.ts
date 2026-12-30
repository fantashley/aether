// Tell Xcode whose team signs the iOS app's notification extension: Tauri sets
// it on the app itself only. Runs before every `npm run tauri` (package.json).
import { writeFileSync } from "node:fs";
import { join } from "node:path";

const team = process.env.APPLE_DEVELOPMENT_TEAM;
// Without one, what was last written stays: Xcode runs this too, without it, as it builds.
if (team) {
  if (!/^[A-Z0-9]+$/i.test(team)) throw new Error("APPLE_DEVELOPMENT_TEAM isn't a team's ID.");
  writeFileSync(join(import.meta.dirname, "../src-tauri/gen/apple/NotificationText/Team.xcconfig"), `DEVELOPMENT_TEAM = ${team}\n`);
}
