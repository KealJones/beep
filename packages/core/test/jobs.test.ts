import assert from "node:assert/strict";
import { test } from "node:test";
import { clipOutput, duration, jobRecord, Jobs, jobsNote, jobStarted, NOTE_OUTPUT_CHARS, type Job } from "../src/index.ts";

/** A run that ends when `end` is called with its result. */
function deferred() {
  let end!: (r: { output: string; exitCode: number }) => void;
  let signal!: AbortSignal;
  const run = (s: AbortSignal) => ((signal = s), new Promise<{ output: string; exitCode: number }>((r) => (end = r)));
  return { run, end: (output: string, exitCode = 0) => end({ output, exitCode }), signal: () => signal };
}
const tick = () => new Promise((r) => setTimeout(r, 0));

test("a job starts at once with a short id, runs on its own, and records how it ended", async () => {
  let t = 1_000;
  const changes: string[] = [];
  const jobs = new Jobs([], (j) => changes.push(`${j.id}:${j.status}`), () => t);
  const a = deferred();
  const job = jobs.starter().start("git clone big/repo", a.run);
  assert.deepEqual(job, { id: "1", command: "git clone big/repo", started: 1_000, status: "running" });
  assert.match(jobStarted(job), /^Started background job 1: git clone big\/repo\n.*don't wait for it/);
  assert.deepEqual(jobs.running(), [job]);

  const b = deferred();
  const other = jobs.starter("t1").start("false", b.run);
  assert.equal(other.id, "2");
  assert.equal(other.thread, "t1");

  t = 46_000;
  await tick();
  a.end("Cloned.\n");
  b.end("", 1);
  await tick();
  assert.deepEqual(changes, ["1:running", "2:running", "1:done", "2:failed"]);
  assert.deepEqual({ ...job }, { id: "1", command: "git clone big/repo", started: 1_000, status: "done", ended: 46_000, output: "Cloned.\n", exitCode: 0 });
  assert.equal(jobRecord(job), "Background job 1 finished (exit 0) after 45s\n$ git clone big/repo\nCloned.");
  assert.equal(jobRecord(other), "Background job 2 failed (exit 1) after 45s\n$ false\n(no output)");
  assert.deepEqual(jobs.running(), []);
});

test("stop ends a job right away and aborts its run; a result that comes later is dropped", async () => {
  const jobs = new Jobs([]);
  const a = deferred();
  const job = jobs.start("sleep 600", a.run);
  await tick();
  assert.equal(jobs.stop("1"), true);
  assert.equal(a.signal().aborted, true);
  assert.equal(job.status, "stopped");
  a.end("late", 0);
  await tick();
  assert.equal(job.status, "stopped");
  assert.equal(job.output, "");
  assert.equal(jobs.stop("1"), false);
  assert.match(jobRecord(job), /^Background job 1 was stopped by the user after \d+s\n\$ sleep 600$/);
});

test("a run that throws is a failed job with the error as its output", async () => {
  const jobs = new Jobs([]);
  const job = jobs.start("x", async () => {
    throw new Error("shell gone");
  });
  await tick();
  await tick();
  assert.equal(job.status, "failed");
  assert.equal(job.output, "shell gone");
});

test("jobs saved as running were cut off by a reload, and ids carry on from the saved ones", () => {
  const saved: Job[] = [{ id: "4", command: "loop", started: 0, status: "running" }];
  const jobs = new Jobs(saved, undefined, () => 120_000);
  assert.equal(saved[0]!.status, "lost");
  assert.match(jobRecord(saved[0]!), /^Background job 4 was cut off when the page closed or reloaded, after at most 2m 00s\n\$ loop$/);
  assert.equal(jobs.start("next", async () => ({ output: "", exitCode: 0 })).id, "5");
});

test("the note lists running jobs and unseen results, per place, until a turn has carried them", () => {
  const ended = (id: string, extra: Partial<Job> = {}): Job => ({ id, command: `cmd ${id}`, started: 0, ended: 5_000, status: "done", exitCode: 0, output: `out ${id}`, ...extra });
  const list: Job[] = [ended("1"), ended("3", { thread: "t1", status: "failed", exitCode: 2 })];
  const jobs = new Jobs(list);
  list.splice(1, 0, { id: "2", command: "sleep 9", started: 0, status: "running" }); // running now, not saved as running
  const main = jobsNote(list, "main", 10_000);
  assert.equal(
    main.text,
    [
      "Background jobs (results the user can already see in the chat):",
      "- Background job 2 is running (10s so far): sleep 9",
      "- Background job 1 finished (exit 0) after 5s: cmd 1",
      "  Output:",
      "  out 1",
      "- Background job 3 failed (exit 2) after 5s: cmd 3",
      "  Output:",
      "  out 3",
    ].join("\n"),
  );
  assert.deepEqual(main.ids, ["1", "3"]);
  // A side thread sees only its own jobs.
  assert.deepEqual(jobsNote(list, "t1", 10_000).ids, ["3"]);
  assert.doesNotMatch(jobsNote(list, "t1", 10_000).text, /job 1|job 2/);

  // Seen in the main chat: gone from its note, still unseen in the thread.
  jobs.markSeen(main.ids);
  assert.deepEqual(jobsNote(list, "main", 10_000).ids, []);
  assert.match(jobsNote(list, "main", 10_000).text, /job 2 is running/);
  assert.deepEqual(jobsNote(list, "t1", 10_000).ids, ["3"]);
  jobs.markSeen(["3"], "t1");
  assert.equal(jobsNote(list, "t1", 10_000).text, "");
});

test("the note carries the end of long output, and only the newest three results' output", () => {
  const list: Job[] = Array.from({ length: 5 }, (_, i) => ({ id: String(i + 1), command: `c${i + 1}`, started: 0, ended: 1_000, status: "done" as const, exitCode: 0, output: `start${i + 1} ${"x".repeat(NOTE_OUTPUT_CHARS)} end${i + 1}` }));
  const { text, ids } = jobsNote(list);
  assert.deepEqual(ids, ["1", "2", "3", "4", "5"]);
  assert.doesNotMatch(text, /end1|end2/);
  assert.match(text, /end3/);
  assert.match(text, /end5/);
  assert.doesNotMatch(text, /start5/);
  assert.match(text, /Output \(the last 3000 characters\):/);
});

test("output is clipped keeping its start and end; durations read plainly", () => {
  const long = "a".repeat(50) + "b".repeat(100) + "c".repeat(50);
  const clipped = clipOutput(long, 100);
  assert.equal(clipped, `${"a".repeat(20)}\n… 100 characters cut …\n${"b".repeat(30)}${"c".repeat(50)}`);
  assert.equal(clipOutput("short", 100), "short");
  assert.deepEqual([duration(400), duration(45_000), duration(125_000), duration(3_780_000)], ["0s", "45s", "2m 05s", "1h 03m"]);
});

test("records loaded after the registry is made go first, running ones marked cut off, and ids carry on after them", () => {
  const jobs = new Jobs([], undefined, () => 60_000);
  jobs.adopt([
    { id: "1", command: "a", started: 0, ended: 1, status: "done", exitCode: 0, output: "" },
    { id: "2", command: "b", started: 0, status: "running" },
  ]);
  assert.deepEqual(jobs.list.map((j) => `${j.id}:${j.status}`), ["1:done", "2:lost"]);
  assert.equal(jobs.list[1]!.ended, 60_000);
  assert.equal(jobs.start("c", async () => ({ output: "", exitCode: 0 })).id, "3");
});
