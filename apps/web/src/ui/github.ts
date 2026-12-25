// Settings → Save to GitHub: signing in and picking a repo, the same steps as Squiggle's setup.

import * as GH from "../github.ts";
import { config, ghEnv } from "../state.ts";
import { ghSaved, saveToGitHub } from "../sync.ts";
import { $, action, actions, away, el, errText, hint } from "./dom.ts";

const ghBox = $("gh");
let ghLogin = "";
/** A setup step is on screen, so the usual view stays out of its way. */
let ghStep = false;
const show = (...nodes: Node[]) => {
  ghStep = true;
  ghBox.replaceChildren(...nodes);
};

/** The usual view: signed out, or saving to a repo. */
export function renderGitHub(note = "") {
  if (ghStep) return;
  if (!GH.signedIn(ghEnv)) return ghBox.replaceChildren(hint(note || "Keep a copy of every message, packet and tool call in a private repo of yours. GitHub will call the app “squiggle-github”: Beep shares its GitHub app with Squiggle, the project it grew out of."), actions(action("Sign in with GitHub", signIn, true)));
  if (!ghLogin) GH.login(ghEnv).then((l) => ((ghLogin = l), renderGitHub()), () => {});
  const repo = GH.savedRepo(ghEnv);
  if (!repo) return ghBox.replaceChildren(hint(note || "Signed in, but no repo yet."), actions(action("Find my repo", setUpRepo, true), action("Sign out", signOut)));
  const when = ghSaved ? `, last at ${ghSaved.toLocaleTimeString([], { hour: "numeric", minute: "2-digit" })}` : "";
  ghBox.replaceChildren(
    hint(note || `${ghLogin ? `Signed in as ${ghLogin}. ` : ""}Each message saves to ${repo.owner}/${repo.name}${when}. Deleting here doesn't delete it there.`),
    actions(action("Save now", () => saveToGitHub(true)), action("Change repo", pickRepo), action("Sign out", signOut)),
  );
}

function fail(err: unknown) {
  ghStep = false;
  renderGitHub(errText(err));
}

async function signIn() {
  show(hint("Asking GitHub for a code…"));
  try {
    const flow = await GH.startSignIn(ghEnv);
    // One tap copies the code and opens GitHub's page, so it's just a paste there.
    const go = action("Copy code and open GitHub", () => {
      navigator.clipboard?.writeText(flow.user_code).catch(() => {});
      window.open("https://github.com/login/device", "_blank", "noopener");
      go.textContent = "Copied. Paste it on GitHub";
    }, true);
    show(hint("Enter this code on GitHub:"), el("div", "gh-code", flow.user_code), actions(go), hint("Waiting for you to approve… this continues on its own."));
    go.focus();
    await GH.finishSignIn(ghEnv, flow);
    await setUpRepo();
  } catch (err) {
    fail(err);
  }
}

/** After sign-in: make sure the app can see repos, then use the chats repo if there is one. */
export async function setUpRepo() {
  show(hint("Signed in. Looking for your chats repo…"));
  try {
    if (!(await GH.installed(ghEnv))) {
      show(hint("Give the squiggle-github app access to your repos. This continues on its own when you come back."), actions(away("Give access on GitHub", GH.INSTALL_URL, true), action("I did it", setUpRepo)));
      addEventListener("focus", setUpRepo, { once: true });
      return;
    }
    const found = await GH.findRepo(ghEnv);
    if (found) return await connect(found);
    show(hint(`No chats repo yet. Beep saves to a private repo of yours named ${GH.REPO_NAME}.`), actions(action(`Create ${GH.REPO_NAME}`, createRepo, true), action("Use another repo", pickRepo)));
  } catch (err) {
    fail(err);
  }
}

async function createRepo() {
  show(hint("Creating it…"));
  try {
    await connect(await GH.createRepo(ghEnv));
  } catch (err) {
    if ((err as { code?: string }).code !== "cannot-create") return fail(err);
    // Squiggle's fallback: a pre-filled github.com/new, then give the app access, then find it.
    show(
      hint("GitHub didn't let Beep make it, so it's two quick steps on GitHub:"),
      actions(away("1. Create the repo", GH.NEW_REPO_URL, true), away("2. Give the app access", GH.INSTALL_URL)),
      actions(action("Done, continue", setUpRepo)),
    );
  }
}

async function pickRepo() {
  show(hint("Loading your repos…"));
  try {
    const repos = (await GH.accessibleRepos(ghEnv)).filter((r) => r.private).map((r) => r.full_name);
    // Type to filter what the app can see, or type any owner/name: useRepo checks it either way,
    // so a repo missing from the list (just renamed, not shared with the app yet) can still be tried.
    // An ARIA combobox (WAI-ARIA APG "list autocomplete"): focus stays in the field, arrows move through the list.
    const label = Object.assign(hint(repos.length ? "Type a private repo (owner/name), or pick one:" : "The GitHub app can't see any private repos yet. You can still type one (owner/name)."), { id: "gh-repo-label" });
    const input = Object.assign(el("input") as HTMLInputElement, { type: "text", placeholder: "owner/repo", autocomplete: "off", autocapitalize: "off", spellcheck: false });
    const list = Object.assign(el("div", "gh-repos"), { id: "gh-repo-list" });
    // The match count is spoken once per change here, not the whole list (the box itself is a live region).
    const status = el("span", "sr-only");
    for (const [k, v] of Object.entries({ role: "combobox", "aria-autocomplete": "list", "aria-controls": list.id, "aria-labelledby": label.id, "aria-expanded": "false" })) input.setAttribute(k, v);
    for (const [k, v] of Object.entries({ role: "listbox", "aria-labelledby": label.id, "aria-live": "off" })) list.setAttribute(k, v);
    status.setAttribute("role", "status");
    let shown: string[] = [];
    let active = -1;
    const matches = () => {
      const q = input.value.trim().toLowerCase();
      return repos.filter((r) => r.toLowerCase().includes(q));
    };
    const mark = (i: number) => {
      active = i;
      [...list.children].forEach((o, j) => o.setAttribute("aria-selected", String(j === i)));
      const opt = list.children[i];
      if (opt) {
        input.setAttribute("aria-activedescendant", opt.id);
        opt.scrollIntoView({ block: "nearest" });
      } else input.removeAttribute("aria-activedescendant");
    };
    const filter = () => {
      shown = matches();
      list.replaceChildren(
        ...shown.map((r, i) => {
          const o = Object.assign(el("div", "gh-option", r), { id: `gh-repo-${i}` });
          o.setAttribute("role", "option");
          o.addEventListener("mousedown", (e) => e.preventDefault()); // Keep focus in the field.
          o.addEventListener("click", () => connect(r));
          return o;
        }),
      );
      mark(-1);
      input.setAttribute("aria-expanded", String(shown.length > 0));
      status.textContent = repos.length ? `${shown.length} ${shown.length === 1 ? "repo matches" : "repos match"}` : "";
    };
    // Enter takes the highlighted repo, else the only match, else whatever was typed.
    const go = () => {
      const typed = input.value.trim();
      const pick = shown[active] ?? (shown.length === 1 && shown[0]!.toLowerCase() !== typed.toLowerCase() ? shown[0] : undefined);
      if (pick) return connect(pick);
      if (typed) connect(typed);
    };
    input.addEventListener("input", filter);
    input.addEventListener("keydown", (e) => {
      const n = shown.length;
      if (e.key === "ArrowDown" && n) mark((active + 1) % n);
      else if (e.key === "ArrowUp" && n) mark(active <= 0 ? n - 1 : active - 1);
      else if (e.key === "Home" && n && active >= 0) mark(0);
      else if (e.key === "End" && n && active >= 0) mark(n - 1);
      else if (e.key === "Enter") go();
      else if (e.key === "Escape" && (active >= 0 || input.value)) active >= 0 ? mark(-1) : ((input.value = ""), filter());
      else return;
      e.preventDefault();
      e.stopPropagation(); // Escape shouldn't also close the settings dialog.
    });
    const row = el("div", "key-row gh-pick");
    row.append(input, action("Use", go));
    filter();
    show(
      label,
      row,
      status,
      list,
      actions(away("Give the app access to another", GH.INSTALL_URL), action("Refresh", pickRepo), action("Back", () => ((ghStep = false), renderGitHub()))),
    );
  } catch (err) {
    fail(err);
  }
}

async function connect(fullName: string) {
  show(hint(`Connecting to ${fullName}…`));
  try {
    await GH.useRepo(ghEnv, fullName);
    config.newRepo();
    for (const what of ["threads", "hooks", "jobs", "note-marks", "look-back", "offers"]) localStorage.removeItem(`beep:${what}-saved`);
    ghStep = false;
    renderGitHub();
    saveToGitHub();
  } catch (err) {
    show(hint(errText(err)), actions(action("Pick another repo", pickRepo)));
  }
}

function signOut() {
  GH.signOut(ghEnv);
  ghLogin = "";
  ghStep = false;
  renderGitHub();
}
