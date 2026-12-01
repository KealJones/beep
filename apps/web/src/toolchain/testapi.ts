/**
 * node:test for node --test in the Worker: test/it/describe/suite, hooks, subtests (t.test), skip/todo/only, mock.fn
 * and mock.method, done callbacks and timeouts. Tests run in the order Node runs them, and the results go out the
 * way Node's spec reporter prints them, plus one marker line (RESULT_MARK + JSON) the page reads for the totals.
 * The source is a string because it runs as a module in the Worker (blob URL), like nodefs.ts's shim.
 */

/** The line the shim prints last, with the file's totals as JSON after it. */
export const RESULT_MARK = "\u0000beep-test-result ";

export type FileResult = {
  tests: number;
  suites: number;
  pass: number;
  fail: number;
  cancelled: number;
  skipped: number;
  todo: number;
  /** Full names (suite > test) of failing tests. */
  failures: string[];
};

export const NODE_TEST_SRC = String.raw`
const holds = (globalThis.__beep_holds ??= new Set());
const out = (s) => console.log(s);
const now = () => performance.now();
const ms = (t) => "(" + (Math.round(t * 1000) / 1000) + "ms)";
const filter = globalThis.__beep_testFilter ?? {};
const nameRe = filter.pattern ? new RegExp(filter.pattern) : null;
const totals = { tests: 0, suites: 0, pass: 0, fail: 0, cancelled: 0, skipped: 0, todo: 0, failures: [] };
let current = null;

const showErr = (e) => {
  if (!e || typeof e !== "object") return String(e);
  const lines = [String(e.stack || e.message || e).split("\n").slice(0, 8).join("\n")];
  if (e.code === "ERR_ASSERTION" && "actual" in e && "expected" in e && !String(e.message).includes("\n")) {
    const j = (v) => { try { return JSON.stringify(v); } catch { return String(v); } };
    lines.push("actual: " + j(e.actual), "expected: " + j(e.expected));
  }
  return lines.join("\n");
};
const indent = (s, n) => s.split("\n").map((l) => " ".repeat(n) + l).join("\n");

// ── mock ──
function makeMock() {
  const restores = new Set();
  const fns = new Set();
  const m = {
    fn(original = function () {}, impl, opts) {
      if (typeof original === "object" && original) { opts = original; original = function () {}; impl = undefined; }
      if (typeof impl === "object" && impl) { opts = impl; impl = undefined; }
      let current = impl ?? original;
      const once = new Map();
      const calls = [];
      const ctx = {
        calls,
        callCount: () => calls.length,
        mockImplementation(f) { current = f; },
        mockImplementationOnce(f, n) { once.set(n ?? calls.length, f); },
        resetCalls() { calls.length = 0; },
        restore() { current = original; },
      };
      const f = function (...args) {
        const use = once.get(calls.length) ?? current;
        once.delete(calls.length);
        const call = { arguments: args, this: this, result: undefined, error: undefined, target: new.target, stack: new Error() };
        calls.push(call);
        try {
          call.result = new.target ? Reflect.construct(use, args, new.target) : use.apply(this, args);
          return call.result;
        } catch (e) { call.error = e; throw e; }
      };
      f.mock = ctx;
      fns.add(f);
      return f;
    },
    method(obj, name, impl, opts) {
      if (typeof impl === "object" && impl) { opts = impl; impl = undefined; }
      const desc = Object.getOwnPropertyDescriptor(obj, name) ?? { value: obj[name], writable: true, configurable: true };
      const orig = (opts && opts.getter) ? desc.get : (opts && opts.setter) ? desc.set : desc.value;
      const f = m.fn(orig, impl);
      const restore = () => Object.defineProperty(obj, name, desc);
      if (opts && opts.getter) Object.defineProperty(obj, name, { ...desc, get: f });
      else if (opts && opts.setter) Object.defineProperty(obj, name, { ...desc, set: f });
      else Object.defineProperty(obj, name, { ...desc, value: f });
      f.mock.restore = restore;
      restores.add(restore);
      return f;
    },
    getter(obj, name, impl) { return m.method(obj, name, impl, { getter: true }); },
    setter(obj, name, impl) { return m.method(obj, name, impl, { setter: true }); },
    reset() { for (const r of restores) r(); restores.clear(); for (const f of fns) f.mock.resetCalls(); },
    restoreAll() { for (const r of restores) r(); restores.clear(); },
    get timers() { throw new Error("mock.timers isn't available in this browser runner"); },
    module() { throw new Error("mock.module isn't available in this browser runner"); },
  };
  return m;
}
export const mock = makeMock();

// ── The tree ──
const root = { name: "", kids: [], hooks: { before: [], after: [], beforeEach: [], afterEach: [] }, depth: -1, suite: true, parent: null, path: [] };
let anyOnly = false;

function parseArgs(a) {
  let name, opts = {}, fn;
  for (const x of a) {
    if (typeof x === "string") name = x;
    else if (typeof x === "function") fn = x;
    else if (x && typeof x === "object") opts = x;
  }
  return { name: name ?? (fn && fn.name) ?? "<anonymous>", opts, fn };
}

function make(parent, suite, args, extra = {}) {
  const { name, opts, fn } = parseArgs(args);
  const node = {
    name, fn, suite, parent, kids: [], depth: parent.depth + 1, path: [...parent.path, name],
    hooks: { before: [], after: [], beforeEach: [], afterEach: [] },
    skip: opts.skip ?? extra.skip, todo: opts.todo ?? extra.todo, only: opts.only ?? extra.only, timeout: opts.timeout,
  };
  if (node.only) anyOnly = true;
  return node;
}

// describe() runs its body now to collect what's in it (async bodies are awaited before the suite runs).
function addSuite(args, extra) {
  const parent = collecting ?? root;
  const node = make(parent, true, args, extra);
  parent.kids.push(node);
  if (node.fn) {
    const prev = collecting;
    collecting = node;
    try {
      const r = node.fn({ name: node.name, signal: new AbortController().signal });
      if (r && typeof r.then === "function") node.ready = r.catch((e) => { node.loadError = e; });
    } catch (e) { node.loadError = e; }
    collecting = prev;
  }
  schedule();
  return Promise.resolve();
}
let collecting = null;

function addTest(args, extra) {
  // Inside a running test: a subtest of it (t.test); else one in the suite being collected, or a top-level test.
  if (!collecting && current && !current.suite) return current.ctx.test(...args);
  const parent = collecting ?? root;
  const node = make(parent, false, args, extra);
  parent.kids.push(node);
  schedule();
  return node.promise ??= new Promise((r) => (node.settle = r));
}

const flavors = (base) => {
  const f = (...a) => base(a, {});
  f.skip = (...a) => base(a, { skip: true });
  f.todo = (...a) => base(a, { todo: true });
  f.only = (...a) => base(a, { only: true });
  return f;
};
export const test = flavors(addTest);
export const it = test;
export const describe = flavors(addSuite);
export const suite = describe;

const hook = (kind) => (fn, opts) => { (collecting ?? (current && !current.suite ? current : null) ?? root).hooks[kind].push(fn); };
export const before = hook("before");
export const after = hook("after");
export const beforeEach = hook("beforeEach");
export const afterEach = hook("afterEach");

// ── Running ──
const withTimeout = (p, t, what) => !t || t === Infinity ? p : Promise.race([p, new Promise((_, no) => setTimeout(() => no(Object.assign(new Error(what + " timed out after " + t + "ms"), { code: "ERR_TEST_FAILURE" })), t))]);
async function call(fn, ctx, node) {
  if (fn.length >= 2 && !node.suite) {
    return new Promise((ok, no) => {
      try {
        const r = fn(ctx, (err) => (err ? no(err) : ok()));
        if (r && typeof r.then === "function") r.then(null, no);
      } catch (e) { no(e); }
    });
  }
  return fn(ctx);
}
const eachHooks = (node, kind) => {
  const chain = [];
  for (let n = node.parent; n; n = n.parent) chain.unshift(n.hooks[kind]);
  return kind === "afterEach" ? chain.reverse().flat() : chain.flat();
};
const print = (node, mark, t, extra = "") => out("  ".repeat(Math.max(0, node.depth)) + mark + " " + node.name + " " + ms(t) + extra);
const pathOf = (node) => node.path.join(" > ");
const matches = (node) => !nameRe || nameRe.test(node.name) || node.kids.some(matches);

function contextFor(node) {
  const ctx = {
    name: node.name, fullName: pathOf(node), signal: new AbortController().signal, mock: makeMock(),
    skip(msg) { node.skipNow = msg ?? true; }, todo(msg) { node.todoNow = msg ?? true; },
    diagnostic(msg) { out("  ".repeat(node.depth + 1) + "ℹ " + msg); },
    plan() {}, runOnly() {},
    before: (f) => node.hooks.before.push(f), after: (f) => node.hooks.after.push(f),
    beforeEach: (f) => node.hooks.beforeEach.push(f), afterEach: (f) => node.hooks.afterEach.push(f),
    test(...a) {
      const kid = make(node, false, a, {});
      node.kids.push(kid);
      const p = run(kid);
      node.pendingKids = (node.pendingKids ?? []).concat(p);
      return p;
    },
  };
  ctx.assert = globalThis.__beep_assert;
  return ctx;
}

async function run(node) {
  const t0 = now();
  const prev = current;
  current = node;
  let error = null;
  if (node.ready) await node.ready;
  const skip = node.skip || (anyOnly && filter.only && !node.only && !node.suite) || (!node.suite && !matches(node));
  if (node.suite) {
    totals.suites++;
    out("  ".repeat(Math.max(0, node.depth)) + "▶ " + node.name);
    if (node.loadError) error = node.loadError;
    else if (!skip) {
      try { for (const h of node.hooks.before) await h({ name: node.name }); } catch (e) { error = e; }
      for (const k of node.kids) if (!error) { if (!(await run(k))) node.failedKid = true; }
      try { for (const h of node.hooks.after) await h({ name: node.name }); } catch (e) { error ??= e; }
    }
    current = prev;
    const ok = !error && !node.failedKid;
    if (error) { totals.fail++; totals.failures.push(pathOf(node)); }
    print(node, ok ? "✔" : "✖", now() - t0, error ? "\n" + indent(showErr(error), (node.depth + 1) * 2) : "");
    return ok;
  }
  totals.tests++;
  if (skip || node.todo) {
    current = prev;
    if (skip) totals.skipped++; else totals.todo++;
    print(node, skip ? "﹣" : "✔", now() - t0, skip ? " # SKIP" : " # TODO");
    node.settle?.();
    return true;
  }
  const ctx = (node.ctx = contextFor(node));
  try {
    for (const h of eachHooks(node, "beforeEach")) await h(ctx);
    if (node.fn) await withTimeout(Promise.resolve(call(node.fn, ctx, node)), node.timeout, "test");
    if (node.pendingKids) await Promise.all(node.pendingKids);
    for (const k of node.kids) if (k.failed) throw Object.assign(new Error("1 subtest failed"), { code: "ERR_TEST_FAILURE", quiet: true });
  } catch (e) { error = e; }
  try { for (const h of eachHooks(node, "afterEach")) await h(ctx); } catch (e) { error ??= e; }
  for (const h of node.hooks.after) { try { await h(ctx); } catch (e) { error ??= e; } }
  ctx.mock.restoreAll();
  current = prev;
  if (node.skipNow) { totals.skipped++; print(node, "﹣", now() - t0, " # SKIP"); node.settle?.(); return true; }
  if (node.todoNow) { totals.todo++; print(node, "✔", now() - t0, " # TODO"); node.settle?.(); return true; }
  if (error) {
    node.failed = true;
    totals.fail++;
    if (!error.quiet) totals.failures.push(pathOf(node));
    print(node, "✖", now() - t0, error.quiet ? "" : "\n" + indent(showErr(error), (node.depth + 1) * 2));
  } else {
    totals.pass++;
    print(node, "✔", now() - t0);
  }
  node.settle?.();
  return !error;
}

// Top-level tests run one at a time in the order they were added, starting once the file has loaded what it can.
let running = null;
let done = 0;
function schedule() {
  if (running) return;
  const hold = {};
  holds.add(hold);
  running = (async () => {
    await new Promise((r) => setTimeout(r, 0));
    try { for (const h of root.hooks.before) await h({}); } catch (e) { totals.fail++; totals.failures.push("before hook"); out("✖ before hook\n" + indent(showErr(e), 2)); }
    while (done < root.kids.length) await run(root.kids[done++]);
    try { for (const h of root.hooks.after) await h({}); } catch (e) { totals.fail++; totals.failures.push("after hook"); out("✖ after hook\n" + indent(showErr(e), 2)); }
  })().finally(() => { running = null; holds.delete(hold); if (done < root.kids.length) schedule(); });
}

// An error nobody caught while a test runs fails that test, like Node; the page asks for the totals at the end.
globalThis.__beep_onCrash = (err) => {
  if (!current) return false;
  totals.fail++;
  totals.failures.push(pathOf(current) || "(file)");
  out("✖ uncaught in " + (pathOf(current) || "the file") + "\n" + indent(showErr(err), 2));
  return true;
};
globalThis.__beep_testTotals = () => totals;

const nodeTest = Object.assign(test, { test, it, describe, suite, before, after, beforeEach, afterEach, mock });
export default nodeTest;
`;

/** Node's spec-reporter footer for the totals over every file. */
export function footer(t: FileResult, msTotal: number): string {
  return [
    `ℹ tests ${t.tests}`,
    `ℹ suites ${t.suites}`,
    `ℹ pass ${t.pass}`,
    `ℹ fail ${t.fail}`,
    `ℹ cancelled ${t.cancelled}`,
    `ℹ skipped ${t.skipped}`,
    `ℹ todo ${t.todo}`,
    `ℹ duration_ms ${Math.round(msTotal * 1000) / 1000}`,
  ].join("\n");
}

export const emptyResult = (): FileResult => ({ tests: 0, suites: 0, pass: 0, fail: 0, cancelled: 0, skipped: 0, todo: 0, failures: [] });

export function addResult(a: FileResult, b: FileResult): FileResult {
  return {
    tests: a.tests + b.tests, suites: a.suites + b.suites, pass: a.pass + b.pass, fail: a.fail + b.fail,
    cancelled: a.cancelled + b.cancelled, skipped: a.skipped + b.skipped, todo: a.todo + b.todo, failures: [...a.failures, ...b.failures],
  };
}

/** Splits a run's stdout into what to show and the totals the shim printed (none if the file never got that far). */
export function takeResult(stdout: string): { text: string; result: FileResult | null } {
  const i = stdout.lastIndexOf(RESULT_MARK);
  if (i < 0) return { text: stdout, result: null };
  const end = stdout.indexOf("\n", i);
  const json = stdout.slice(i + RESULT_MARK.length, end < 0 ? undefined : end);
  return { text: stdout.slice(0, i) + (end < 0 ? "" : stdout.slice(end + 1)), result: JSON.parse(json) as FileResult };
}
