// The page: a texting-style chat, a settings dialog, and a sidebar for topics and your data.

import "./startup.ts";
import * as Demo from "./demo.ts";
import * as GH from "./github.ts";
import * as Outbox from "./outbox.ts";
import { config, demoOn, ghEnv, logOpened, setScreens } from "./state.ts";
import { saveToGitHub } from "./sync.ts";
import { $, input, narrow, setStatus, status } from "./ui/dom.ts";
import { renderLog } from "./ui/transcript.ts";
import { jobChanged, placeJobs, renderJobs } from "./ui/jobs.ts";
import { giveBackUnsent, sync } from "./ui/composer.ts";
import { closeThread } from "./ui/thread.ts";
import { renderSidebar, setSidebar } from "./ui/sidebar.ts";
import { missing, openSettings, renderRules, renderSpent } from "./ui/settings.ts";
import "./ui/data.ts";
import { renderGitHub, setUpRepo } from "./ui/github.ts";
import { openSetup, SETUP_KEY } from "./ui/setup.ts";
import { renderDemo, showDemoEnd } from "./ui/demo.ts";

$("version").textContent = typeof __BEEP_VERSION__ === "string" ? `v${__BEEP_VERSION__}` : "";

setScreens({ renderLog, renderSidebar, placeJobs, renderJobs, closeThread, jobChanged });
renderRules();
renderSpent();
sync();
void logOpened.then(async () => {
  // The page a reload replaced can hold its lock a moment longer; another tab still waiting for a reply keeps it.
  const gone = AbortSignal.timeout(2000);
  await Promise.all(Outbox.tabs(localStorage).map((t) => navigator.locks?.request(`beep-tab:${t}`, { signal: gone }, () => {}).catch(() => {})));
  return giveBackUnsent();
}).then((back) => {
  if (status.textContent) return;
  if (back) setStatus("Beep hadn't answered when the page closed, so here's your message again.", true);
  else if (Outbox.threadsWaiting(localStorage)) setStatus("A side thread's message wasn't answered. Open that thread to get it back.");
});
renderLog();
renderDemo();
renderGitHub();
if (GH.signedIn(ghEnv) && !GH.savedRepo(ghEnv)) setUpRepo();
saveToGitHub(); // Anything a failed save left behind, after pulling what other browsers saved.
document.addEventListener("visibilitychange", () => document.visibilityState === "visible" && saveToGitHub());
setSidebar(!narrow.matches && config.get<boolean>("sidebar"));
// First visit: the setup steps; after that, Settings whenever something is still missing (a used-up demo only says so).
if (missing() && !localStorage.getItem(SETUP_KEY)) openSetup();
else if (demoOn() && !Demo.demoLeft()) showDemoEnd();
else if (missing()) openSettings("model");
else input.focus();
