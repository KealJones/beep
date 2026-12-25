// Background jobs: the running ones over each composer, and the record each leaves in the chat.

import { jobHeadline, type Job } from "@beep/core";
import type { Ask } from "../chat.ts";
import * as Telemetry from "../telemetry.ts";
import { chatLog, jobs, replying, saveJobs, threads } from "../state.ts";
import { saveToGitHub } from "../sync.ts";
import { $, action, el, log } from "./dom.ts";
import { askButtons } from "./transcript.ts";
import { openThread, threadLog } from "./thread.ts";
import { remember } from "./settings.ts";

const latestKey = () => {
  return chatLog.at(-1)?.id;
};
/** Ended jobs with no place yet show after the latest message, and move there for good. */
export function placeJobs() {
  const key = latestKey();
  for (const j of jobs.list) {
    if (j.status === "running" || j.after || !key) continue;
    j.after = key;
    log.querySelector(`[data-job="${j.id}"]`)?.remove();
    log.append(jobCard(j));
  }
}

/** A job started, ended or was stopped. Its record is posted where it came from; the model sees it with the next message. */
export function jobChanged(job: Job) {
  if (job.status === "running") localStorage.setItem("beep:job-id", job.id);
  else {
    Telemetry.jobEnded(job);
    if (job.thread) job.threadAt = threads.find((t) => t.id === job.thread)?.turns.length ?? 0;
    // During a reply the record waits at the bottom, and takes its place once that reply is saved.
    if (replying()) log.append(jobCard(job));
    else placeJobs();
    if (job.thread && openThread?.id === job.thread) threadLog.append(jobCard(job)), (threadLog.scrollTop = threadLog.scrollHeight);
    log.scrollTop = log.scrollHeight;
    saveToGitHub();
  }
  saveJobs();
  renderJobs();
}

/** A finished job's record: what ran, how it ended, and its output behind a tap. */
export function jobCard(job: Job) {
  const card = el("details", "record job");
  card.dataset.job = job.id;
  const summary = el("summary");
  const thread = job.thread && threads.find((t) => t.id === job.thread);
  summary.append(el("b", "", jobHeadline(job) + (thread ? ` · side thread “${thread.title}”` : "")), el("code", "", `$ ${job.command}`));
  card.classList.toggle("error", job.status !== "done");
  card.append(summary, el("pre", "", job.output?.trim() || "(no output)"));
  return card;
}

/**
 * A job's ask (a GitHub write from its command) waits here, not in a chat log, since a redraw of the log or a switch of
 * side thread would take a card there away. It shows on the job's row until answered, or until the job stops or times out.
 */
const jobAsks = new Map<string, { ask: Ask; answer: (ok: boolean, always?: boolean) => void }>();
export function approveJob(jobId: string, ask: Ask, signal: AbortSignal) {
  return new Promise<boolean>((resolve) => {
    if (signal.aborted) return resolve(false);
    const answer = (ok: boolean, always = false) => {
      if (!jobAsks.has(jobId)) return;
      jobAsks.delete(jobId);
      signal.removeEventListener("abort", no);
      if (ok && always) remember(ask);
      resolve(ok);
      renderJobs();
    };
    const no = () => answer(false);
    signal.addEventListener("abort", no, { once: true });
    jobAsks.set(jobId, { ask, answer });
    renderJobs();
  });
}

/** The running jobs over each composer, each with a stop button and any ask it's waiting on. */
export function renderJobs() {
  const running = jobs.running();
  for (const box of [$("jobs"), $("thread-jobs")]) {
    box.hidden = !running.length;
    box.replaceChildren(
      ...running.map((j) => {
        const row = el("div", "job");
        const stop = action("Stop", () => jobs.stop(j.id));
        stop.setAttribute("aria-label", `Stop job ${j.id}`);
        row.append(el("span", "spinner"), el("code", "", `Job ${j.id}: $ ${j.command}`), stop);
        const pending = jobAsks.get(j.id);
        if (!pending) return row;
        const card = el("div", "approval");
        card.append(el("b", "", `Job ${j.id}: ${pending.ask.label}`));
        if (pending.ask.detail) card.append(el("pre", "", pending.ask.detail));
        const acts = el("div", "acts");
        acts.append(...askButtons(pending.ask, pending.answer));
        card.append(acts);
        const wrap = el("div", "job-ask");
        wrap.append(row, card);
        return wrap;
      }),
    );
  }
}
