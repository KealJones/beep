// Background jobs: long work the model starts without waiting on it. The call that starts one returns the job's id at
// once, so the turn can finish. When the job ends its record is posted in the chat, and the next turn hands the result
// to the model as a job_status call after the message (messagePrompt's `jobs`), like the packet's lookups. Talking,
// interrupting or a failed turn never stops a job; only stop() does. No shell and no DOM here: the front end hands in
// what to run.

export type JobStatus = "running" | "done" | "failed" | "stopped" | "lost";

export interface Job {
  /** "1", "2"…: short, so the user and the model can name it. */
  id: string;
  command: string;
  /** The side thread it was started from; none for the main chat. */
  thread?: string;
  started: number;
  ended?: number;
  status: JobStatus;
  exitCode?: number;
  /** What it printed, cut to JOB_OUTPUT_CHARS with its start and end kept. */
  output?: string;
  /** Where its result already reached the model: "main", or a side thread's id. */
  seen?: string[];
  /** Key of the main-chat message its record shows after. Unset while the turn that started it is still running. */
  after?: string;
  /** For a side thread's job: how many of the thread's turns its record shows after. */
  threadAt?: number;
}

/** Runs the job's work. Abort the signal to stop it. */
export type JobRun = (signal: AbortSignal, job: Job) => Promise<{ output: string; exitCode: number }>;

/** The registry as one turn's place sees it: the main chat ("main") or a side thread (its id). */
export interface JobDesk {
  start(command: string, run: JobRun): Job;
  /** The job_status result for this place now: what's running and the results it hasn't seen. Remembers what it carried. */
  report(): { text: string; ids: string[] };
  /** One job's whole record, or a line saying there's no such job. */
  record(id: string): string;
  /** Marks everything report() carried as seen here. Call it once the turn is saved, so a failed turn carries it again. */
  done(): void;
}

/** The tool that reports on background jobs; each turn with news gets it as a call after the message. */
export const JOBS_TOOL = {
  name: "job_status",
  description:
    "Background jobs (bash with background: true): the ones running, and results not reported to you yet. With an id, that job's whole record: command, how it ended, output.",
  input_schema: { type: "object" as const, properties: { id: { type: "string", description: 'A job id, like "3"' } } },
};
export const JOBS_PREFETCH_ID = "toolu_beep_prefetch_jobs";
const NO_NEWS = "No background jobs running, and no new results.";

/** What a job_status call returns. */
export const jobStatus = (desk: JobDesk, input: { id?: unknown }) =>
  input.id === undefined || input.id === "" ? desk.report().text || NO_NEWS : desk.record(String(input.id));

export const JOB_OUTPUT_CHARS = 10_000;
/** How much of a finished job's output a report carries: the end, where results and errors are. */
export const NOTE_OUTPUT_CHARS = 3_000;
/** Unseen results a report carries with their output; older ones get their headline only. */
const NOTE_OUTPUTS = 3;

/** The job registry: the list (saved by the caller) plus the running jobs' stop switches, which live only in this page. */
export class Jobs {
  readonly list: Job[];
  /** The highest id ever given out here, so ids carry on even if the saved list couldn't be read. */
  lastId = 0;
  private stops = new Map<string, AbortController>();
  private onChange: (job: Job) => void;
  private now: () => number;

  /** `list` is the saved list, changed in place. A job still marked running was cut off by a reload: it becomes "lost". */
  constructor(list: Job[], onChange: (job: Job) => void = () => {}, now = () => Date.now()) {
    this.list = list;
    this.onChange = onChange;
    this.now = now;
    for (const j of list) if (j.status === "running") Object.assign(j, { status: "lost", ended: now() });
  }

  /** Takes in records loaded after the registry was made, ahead of any it already has, the same way the constructor does. */
  adopt(saved: Job[]) {
    for (const j of saved) if (j.status === "running") Object.assign(j, { status: "lost", ended: this.now() });
    this.list.unshift(...saved);
  }

  /** The desk for one place: the main chat ("main") or a side thread's id. */
  at(where = "main"): JobDesk {
    const carried = new Set<string>();
    return {
      start: (command, run) => this.start(command, run, where === "main" ? undefined : where),
      report: () => {
        const r = jobsReport(this.list, where, this.now());
        for (const id of r.ids) carried.add(id);
        return r;
      },
      record: (id) => {
        const job = this.list.find((j) => j.id === id);
        return job ? jobRecord(job, this.now()) : `No background job ${id}.`;
      },
      done: () => this.markSeen([...carried], where),
    };
  }

  start(command: string, run: JobRun, thread?: string): Job {
    this.lastId = this.list.reduce((n, j) => Math.max(n, Number(j.id) || 0), this.lastId) + 1;
    const id = String(this.lastId);
    const job: Job = { id, command, ...(thread ? { thread } : {}), started: this.now(), status: "running" };
    const stop = new AbortController();
    this.list.push(job);
    this.stops.set(id, stop);
    this.onChange(job);
    // Settled on its own, never awaited by the turn.
    void Promise.resolve()
      .then(() => run(stop.signal, job))
      .then(
        (r) => this.finish(job, r.exitCode ? "failed" : "done", r.output, r.exitCode),
        (e) => this.finish(job, "failed", String(e?.message ?? e)),
      );
    return job;
  }

  /** Stops a running job. Its record says so right away; whatever the work returns after that is dropped. */
  stop(id: string): boolean {
    const job = this.list.find((j) => j.id === id && j.status === "running");
    if (!job) return false;
    this.stops.get(id)?.abort();
    this.finish(job, "stopped", "");
    return true;
  }

  running(): Job[] {
    return this.list.filter((j) => j.status === "running");
  }

  /** Notes that a turn in `where` carried these jobs' results, so later reports leave them out. */
  markSeen(ids: string[], where = "main") {
    for (const j of this.list) if (ids.includes(j.id) && !j.seen?.includes(where)) j.seen = [...(j.seen ?? []), where];
  }

  /** Stops everything and empties the list (Delete everything). */
  clear() {
    for (const c of this.stops.values()) c.abort();
    this.stops.clear();
    this.list.length = 0;
  }

  private finish(job: Job, status: JobStatus, output: string, exitCode?: number) {
    if (job.status !== "running") return;
    this.stops.delete(job.id);
    Object.assign(job, { status, ended: this.now(), output: clipOutput(output) }, exitCode === undefined ? {} : { exitCode });
    this.onChange(job);
  }
}

/** Output over `max` characters keeps its first fifth and its end, with a line saying how much was cut between. */
export function clipOutput(text: string, max = JOB_OUTPUT_CHARS): string {
  if (text.length <= max) return text;
  const head = Math.floor(max / 5);
  const tail = max - head;
  return `${text.slice(0, head)}\n… ${text.length - max} characters cut …\n${text.slice(-tail)}`;
}

/** "45s", "2m 05s", "1h 03m". */
export function duration(ms: number): string {
  const s = Math.max(0, Math.round(ms / 1000));
  if (s < 60) return `${s}s`;
  const pad = (n: number) => String(n).padStart(2, "0");
  if (s < 3600) return `${Math.floor(s / 60)}m ${pad(s % 60)}s`;
  return `${Math.floor(s / 3600)}h ${pad(Math.floor(s / 60) % 60)}m`;
}

/** One line on where a job stands, like "Background job 3 failed (exit 1) after 45s". */
export function jobHeadline(job: Job, now = Date.now()): string {
  const name = `Background job ${job.id}`;
  const took = duration((job.ended ?? now) - job.started);
  switch (job.status) {
    case "running":
      return `${name} is running (${took} so far)`;
    case "done":
      return `${name} finished (exit 0) after ${took}`;
    case "failed":
      return `${name} failed${job.exitCode === undefined ? "" : ` (exit ${job.exitCode})`} after ${took}`;
    case "stopped":
      return `${name} was stopped by the user after ${took}`;
    case "lost":
      return `${name} was cut off when the page closed or reloaded, after at most ${took}`;
  }
}

/** The record posted in the chat when a job ends: headline, command, output. */
export function jobRecord(job: Job, now = Date.now()): string {
  const out = job.output?.trim();
  return [jobHeadline(job, now), `$ ${job.command}`, out ? out : job.status === "done" || job.status === "failed" ? "(no output)" : ""].filter(Boolean).join("\n");
}

/** What the model gets back from the call that started a job. */
export const jobStarted = (job: Job) =>
  `Started background job ${job.id}: ${job.command}\n` +
  "It runs on its own, so don't wait for it: reply now and say it's running. When it ends, its result is posted in the chat and comes to you as a job_status result with the user's next message.";

/**
 * The job_status report for one place ("main", or a side thread's id): the jobs still running, and the results that
 * place's turns haven't seen yet, newest output last. The main chat's report includes side threads' jobs, since their
 * records are posted there too. `ids` are the results it carries.
 */
export function jobsReport(jobs: readonly Job[], where = "main", now = Date.now()): { text: string; ids: string[] } {
  const mine = where === "main" ? jobs : jobs.filter((j) => j.thread === where);
  const running = mine.filter((j) => j.status === "running");
  const unseen = mine.filter((j) => j.status !== "running" && !j.seen?.includes(where));
  if (!running.length && !unseen.length) return { text: "", ids: [] };
  const out = ["Background jobs (results the user can already see in the chat):"];
  for (const j of running) out.push(`- ${jobHeadline(j, now)}: ${j.command}`);
  unseen.forEach((j, i) => {
    out.push(`- ${jobHeadline(j, now)}: ${j.command}`);
    const text = j.output?.trim();
    if (i < unseen.length - NOTE_OUTPUTS || !text) return;
    const cut = text.length > NOTE_OUTPUT_CHARS;
    out.push(`  Output${cut ? ` (the last ${NOTE_OUTPUT_CHARS} characters)` : ""}:`, ...(cut ? text.slice(-NOTE_OUTPUT_CHARS) : text).split("\n").map((l) => `  ${l}`));
  });
  return { text: out.join("\n"), ids: unseen.map((j) => j.id) };
}
