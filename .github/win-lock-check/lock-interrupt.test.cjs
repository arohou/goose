// Throwaway check for aaif-goose/goose#11618: does the ACP client build lock still cover a compiler
// that outlives the process the lock recorded? Real scripts, real processes, real kernel; nothing
// in the code under test is modified or mocked.
//
// The invariant every scenario checks: while a compiler started by one build is still running, no
// other build may hold the lock, run its own compiler, or leave a stamp. A compiler that survives
// its build is only acceptable if the lock keeps everyone else out until it has exited.
//
// How a build is held still: NODE_OPTIONS=--require slow.cjs makes the real typescript/bin/tsc
// sleep SLOW_MS before compiling (slow.cjs does nothing in any other node process).
//
// Expected outcomes (see the workflow): the NEW design (node runs tsc directly, so the recorded
// child IS the compiler) passes every scenario. The OLD design (shell:true on Windows, so the
// recorded child is cmd.exe or pnpm) fails 1, 2, 2b, 4a and 4b and passes only 3.
//
// Why killing the lock HOLDER is not a "the compiler survives" scenario on Windows: libuv puts every
// non-detached child it spawns in its own job object with KILL_ON_JOB_CLOSE | SILENT_BREAKAWAY_OK.
// When the holder dies, its DIRECT child is killed with it, and that child's own children silently
// break away and live on. So with the new design (the compiler is the direct child) a holder kill
// takes the compiler down too, and the stale lock must simply be reclaimed promptly. With the old
// design (cmd.exe or pnpm is the direct child) the compiler under it survives with the lock
// released, which is the hole. These scenarios therefore do not assume a survivor: they log
// whether one exists, enforce the invariant if it does, and enforce prompt reclaim if it does not.
"use strict";

const { test, after } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { spawn } = require("child_process");
const procs = require("./procs.cjs");

if (!process.env.CODE_DIR) throw new Error("CODE_DIR must point at the checked-out code under test");
const CODE = path.resolve(process.env.CODE_DIR);
const PKG = path.join(CODE, "ui", "goose-acp-client");
const DESKTOP = path.join(CODE, "ui", "desktop");
const CACHE = path.join(PKG, "node_modules", ".cache");
const LOCK = path.join(CACHE, "build.lock");
const OWNER = path.join(LOCK, "owner.json");
const STAMP = path.join(CACHE, "desktop-build-stamp.json");
const DIST_INDEX = path.join(PKG, "dist", "index.js");
const SLOW = path.join(__dirname, "slow.cjs").replace(/\\/g, "/");

const norm = (s) => s.replace(/\//g, "\\").toLowerCase();
const CODE_N = norm(CODE);
const TSC_RE = /typescript[\\/]bin[\\/]tsc/i;
// Anything the code under test can leave running.
const CODE_PROC_RE = /typescript[\\/]bin[\\/]tsc|scripts[\\/]build\.cjs|build-goose-acp-client\.js|generate-schema\.ts|pnpm/i;

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const isCompiler = (p) => TSC_RE.test(p.cmd) && /^node(\.exe)?$/i.test(p.name) && norm(p.cmd).includes(CODE_N);
const isCodeProcess = (p) => norm(p.cmd).includes(CODE_N) && CODE_PROC_RE.test(p.cmd);

const rows = [];

class Evidence {
  constructor(name) {
    this.name = name;
    this.t0 = Date.now();
    this.lines = [];
    this.marks = {};
  }
  log(message) {
    const line = `[+${((Date.now() - this.t0) / 1000).toFixed(1).padStart(5)}s] ${message}`;
    this.lines.push(line);
    console.log(line);
  }
  mark(name, message) {
    this.marks[name] = Date.now();
    this.log(message || name);
  }
}

async function waitFor(fn, { timeout, interval = 250, what }) {
  const deadline = Date.now() + timeout;
  for (;;) {
    const value = await fn();
    if (value) return value;
    if (Date.now() > deadline) throw new Error(`Timed out after ${timeout / 1000}s waiting for ${what}`);
    await sleep(interval);
  }
}

function readOwner() {
  try {
    return JSON.parse(fs.readFileSync(OWNER, "utf8"));
  } catch {
    return null;
  }
}

// The newest child the holder recorded. On Windows that is a pid in `children`; the POSIX dry run
// records process groups instead, whose leader is the child.
function recordedChild(owner) {
  const children = owner?.children ?? [];
  if (children.length) return children[children.length - 1];
  const groups = owner?.groups ?? [];
  return groups.length ? groups[groups.length - 1] : null;
}

function describe(p) {
  return p ? `pid ${p.pid} ${p.name} (parent ${p.ppid}): ${p.cmd.slice(0, 160)}` : "(not running)";
}

function chain(list, pid, stopAt) {
  const byPid = new Map(list.map((p) => [p.pid, p]));
  const out = [];
  for (let cur = byPid.get(pid); cur && out.length < 12; cur = byPid.get(cur.ppid)) {
    out.push(describe(cur));
    if (cur.pid === stopAt) break;
  }
  return out;
}

function startBuild(ev, label, entry, { slowMs = 0 } = {}) {
  const env = { ...process.env };
  delete env.GOOSE_ACP_CLIENT_BUILD_LOCK_HELD;
  delete env.GOOSE_ACP_CLIENT_FORCE_BUILD;
  // What `pnpm run` does for a package script: put the .bin directories on PATH.
  const pathKey = Object.keys(env).find((k) => k.toLowerCase() === "path") || "PATH";
  env[pathKey] = [
    path.join(PKG, "node_modules", ".bin"),
    path.join(CODE, "ui", "node_modules", ".bin"),
    env[pathKey] || "",
  ].join(path.delimiter);
  if (slowMs) {
    env.NODE_OPTIONS = `${env.NODE_OPTIONS ? `${env.NODE_OPTIONS} ` : ""}--require ${SLOW}`;
    env.SLOW_MS = String(slowMs);
  }
  const spec = {
    // Absolute script paths, so the cleanup can recognise these processes by their command line.
    pkg: { cwd: PKG, args: [path.join(PKG, "scripts", "build.cjs"), "tsc"] },
    "desktop-force": { cwd: DESKTOP, args: [path.join(DESKTOP, "scripts", "build-goose-acp-client.js"), "--force"] },
    desktop: { cwd: DESKTOP, args: [path.join(DESKTOP, "scripts", "build-goose-acp-client.js")] },
  }[entry];
  const child = spawn(process.execPath, spec.args, {
    cwd: spec.cwd,
    env,
    stdio: ["ignore", "pipe", "pipe"],
    windowsHide: true,
  });
  const build = { label, child, pid: child.pid, output: "", exit: null };
  const onData = (chunk) => {
    const text = chunk.toString();
    build.output += text;
    for (const line of text.split(/\r?\n/)) if (line.trim()) ev.log(`  <${label}> ${line.slice(0, 200)}`);
  };
  child.stdout.on("data", onData);
  child.stderr.on("data", onData);
  child.on("exit", (code, signal) => {
    build.exit = { code, signal, at: Date.now() };
    ev.log(`${label} build (pid ${build.pid}) exited: code ${code}, signal ${signal}`);
  });
  child.on("error", (error) => ev.log(`${label} build failed to start: ${error.message}`));
  ev.mark(`${label}-start`, `started ${label} build, pid ${build.pid}: node ${spec.args.join(" ")}${slowMs ? ` (tsc held ${slowMs} ms)` : ""}`);
  return build;
}

async function killStragglers(ev) {
  const list = await procs.list();
  const mine = new Set([process.pid]);
  for (let cur = list.find((p) => p.pid === process.pid); cur; cur = list.find((p) => p.pid === cur.ppid)) {
    mine.add(cur.pid);
    if (mine.size > 30) break;
  }
  for (const p of list.filter((q) => !mine.has(q.pid) && isCodeProcess(q))) {
    ev?.log(`cleanup: killing ${describe(p)} -> ${await procs.kill(p.pid, { tree: true })}`);
  }
  await waitFor(async () => !(await procs.list()).some((p) => !mine.has(p.pid) && isCodeProcess(p)), {
    timeout: 60000,
    what: "leftover build processes to disappear",
  });
  fs.rmSync(LOCK, { recursive: true, force: true });
  fs.rmSync(`${LOCK}.stale`, { recursive: true, force: true });
  fs.rmSync(STAMP, { force: true });
}

// Start a build with its compiler held still and wait until the lock record names a child and the
// compiler is running.
async function launchAndObserve(ev, entry, slowMs) {
  const first = startBuild(ev, "first", entry, { slowMs });
  const seen = await waitFor(
    async () => {
      if (first.exit) {
        throw new Error(`first build exited (code ${first.exit.code}) before its compiler ran:\n${first.output.slice(-1500)}`);
      }
      // List first, then read the record, so a compiler we can see has had time to be recorded.
      const list = await procs.list();
      const compilers = list.filter(isCompiler);
      if (!compilers.length) return null;
      const owner = readOwner();
      if (!owner || owner.pid !== first.pid) return null;
      const rec = recordedChild(owner);
      // The recorded child must be a live process: the newest record can lag a step behind.
      if (!rec || !list.some((p) => p.pid === rec)) return null;
      return { owner, rec, list, compilers };
    },
    { timeout: 240000, what: "the first build to record a child and start the compiler" },
  );
  ev.log(`lock record: ${JSON.stringify(seen.owner)}`);
  ev.log(`recorded child: ${describe(seen.list.find((p) => p.pid === seen.rec))}`);
  for (const c of seen.compilers) ev.log(`compiler: ${describe(c)}`);
  ev.log(`ancestry of the compiler up to the lock holder (pid ${first.pid}):`);
  for (const line of chain(seen.list, seen.compilers[0].pid, first.pid)) ev.log(`    ${line}`);
  return { first, ...seen };
}

/**
 * Interrupt a build and start another. kill: "holder" (the lock holder), "recorded-child" (the pid
 * the lock names, which is what a wrapper kill looks like), or "compiler".
 */
async function interrupt(ev, { entry, secondEntry, kill, slowMs }) {
  const { first, rec, compilers } = await launchAndObserve(ev, entry, slowMs);
  const desktop = entry.startsWith("desktop");
  const compilerPids = compilers.map((p) => p.pid);
  const target = { holder: first.pid, "recorded-child": rec, compiler: compilerPids[0] }[kill];
  const violations = [];
  const violate = (message) => {
    violations.push(message);
    ev.log(`VIOLATION: ${message}`);
  };

  ev.mark("kill", `killing the ${kill} (pid ${target}) with a hard kill, no tree: ${await procs.kill(target)}`);
  const after = await procs.list();
  const survivors = after.filter(isCompiler).map((p) => p.pid).filter(procs.isAlive);
  ev.log(`compilers still running right after the kill: [${survivors.join(", ")}]`);
  ev.log(`lock directory exists: ${fs.existsSync(LOCK)}; stamp exists: ${fs.existsSync(STAMP)}`);
  if (kill === "holder") {
    ev.log(
      survivors.includes(compilerPids[0])
        ? `the compiler (pid ${compilerPids[0]}) SURVIVED the holder kill, so the lock has to keep other builds out`
        : `the compiler (pid ${compilerPids[0]}) did NOT survive the holder kill (killed with its parent), so the stale lock has to be reclaimed promptly`,
    );
  }
  if (kill === "compiler") assert.ok(!survivors.includes(compilerPids[0]), "taskkill did not stop the compiler");
  if (desktop && fs.existsSync(STAMP) && survivors.length) violate("a stamp exists while the first build's compiler is still running");

  const second = startBuild(ev, "second", secondEntry || entry);
  const aliveAtStart = survivors.filter(procs.isAlive);
  const state = { acquired: null, tsc: null, goneAt: aliveAtStart.length ? null : Date.now() };
  const seenCompilers = new Set([...compilerPids, ...survivors]);
  let distAtStamp = null;
  const deadline = Date.now() + 360000;
  while (!second.exit && Date.now() < deadline) {
    // List first, then probe: listing can take seconds on a runner, and a first compiler that
    // exits meanwhile must not be counted as alive against a second build that started after it.
    const listing = await procs.list();
    const alive = survivors.filter(procs.isAlive);
    if (!alive.length && !state.goneAt) {
      state.goneAt = Date.now();
      ev.log("the first build's compiler(s) have exited");
    }
    const owner = readOwner();
    if (owner && owner.pid === second.pid && !state.acquired) {
      state.acquired = Date.now();
      ev.log("second build now holds the lock");
      if (alive.length) violate(`second build took the lock while the first build's compiler [${alive}] was still running`);
    }
    const fresh = listing.filter(isCompiler).filter((p) => !seenCompilers.has(p.pid));
    if (fresh.length && !state.tsc) {
      state.tsc = Date.now();
      ev.log(`second build's compiler started: ${describe(fresh[0])}`);
      if (alive.length) violate(`second build started its compiler while the first build's compiler [${alive}] was still running`);
    }
    if (desktop && fs.existsSync(STAMP)) {
      if (alive.length) violate(`a stamp exists while the first build's compiler [${alive}] is still running`);
      else if (distAtStamp === null && fs.existsSync(DIST_INDEX)) {
        distAtStamp = fs.statSync(DIST_INDEX).mtimeMs;
        ev.log(`stamp written; dist/index.js mtime ${distAtStamp}`);
      }
    }
    await sleep(250);
  }
  assert.ok(second.exit, "second build did not finish within 360 s");
  ev.log(`timeline: killed ${new Date(ev.marks.kill).toISOString()}; first compiler gone ${state.goneAt ? new Date(state.goneAt).toISOString() : "never seen"}; ` +
    `second lock ${state.acquired ? new Date(state.acquired).toISOString() : "not seen"}; second compiler ${state.tsc ? new Date(state.tsc).toISOString() : "not seen"}`);

  if (kill === "holder" && !survivors.length) {
    // Nothing is left to protect: the dead holder's lock and its dead recorded child must be
    // reclaimed at once, not waited out (the lock times out after 10 minutes).
    const startedAt = ev.marks["second-start"];
    if (!state.acquired) violate("second build never took over the dead holder's lock");
    else {
      const took = (state.acquired - startedAt) / 1000;
      ev.log(`second build reclaimed the dead holder's lock after ${took.toFixed(1)}s`);
      if (took > 30) violate(`second build took ${took.toFixed(0)}s to reclaim a lock whose holder and compiler were both dead`);
    }
  }
  if (aliveAtStart.length) {
    if (!/Waiting for another goose ACP client build to finish/.test(second.output)) {
      violate("the first compiler was running when the second build started, but the second never printed that it was waiting");
    }
    if (state.goneAt && state.acquired && state.acquired < state.goneAt) violate("second build took the lock before the first compiler exited");
  }

  // Anything still running from the first build may yet write into the output the second stamped.
  if (survivors.length) {
    await waitFor(async () => !survivors.some(procs.isAlive), {
      timeout: slowMs + 120000,
      what: "the first build's compiler to exit",
    }).catch(() => ev.log("first build's compiler still running at the end of the window"));
  }
  if (desktop && distAtStamp !== null && fs.existsSync(DIST_INDEX)) {
    const now = fs.statSync(DIST_INDEX).mtimeMs;
    ev.log(`dist/index.js mtime after everything settled: ${now}`);
    if (now !== distAtStamp) violate("dist/index.js was rewritten after the second build stamped it: a surviving compiler overwrote stamped output");
  }

  if (kill !== "holder") {
    await waitFor(() => first.exit, { timeout: 60000, what: "the first build process to exit" });
    if (first.exit.code === 0) violate("the first build reported success after its compiler or recorded child was killed");
  }
  assert.equal(second.exit.code, 0, `second build failed (code ${second.exit.code}):\n${second.output.slice(-1500)}`);
  await waitFor(() => !fs.existsSync(LOCK), { timeout: 30000, what: "the lock directory to be released" }).catch(() =>
    violate("the lock directory was left behind after every build had exited"),
  );
  if (desktop) assert.ok(fs.existsSync(STAMP), "second desktop build exited 0 but left no stamp");
  assert.ok(fs.existsSync(DIST_INDEX), "dist/index.js missing after a successful second build");
  assert.deepEqual(violations, [], violations.join("\n"));
}

function scenario(name, fn) {
  test(name, { timeout: 600000 }, async () => {
    const ev = new Evidence(name);
    ev.log(`${os.type()} ${os.release()}, node ${process.version}, code under test: ${process.env.CODE_LABEL || CODE}`);
    let failure = null;
    try {
      await killStragglers(ev);
      await fn(ev);
    } catch (error) {
      failure = error;
      ev.log(`FAILED: ${String(error.message).split("\n")[0]}`);
    } finally {
      await killStragglers(ev).catch((error) => ev.log(`cleanup failed: ${error.message}`));
    }
    rows.push({ name, failure, lines: ev.lines });
    record(rows[rows.length - 1]);
    if (failure) throw failure;
  });
}

// Scenario 1 is structural: it asks for the shape the new design promises, which the old design
// never did, so it fails there by construction. Scenarios 2b and 4b are the behavioural evidence.
scenario("1. process chain: the recorded child is the compiler, with no wrapper between it and the lock holder", async (ev) => {
  const { first, rec, list, compilers } = await launchAndObserve(ev, "pkg", 30000);
  const recorded = list.find((p) => p.pid === rec);
  ev.log(`observation: the lock records ${describe(recorded)}`);
  assert.ok(recorded, `recorded child pid ${rec} is not a running process`);
  assert.match(recorded.name, /^node(\.exe)?$/i, `the lock records ${recorded.name}, a wrapper, not the node process that compiles`);
  assert.match(recorded.cmd, TSC_RE, `the lock records a node process that is not running tsc: ${recorded.cmd.slice(0, 120)}`);
  assert.equal(recorded.pid, compilers[0].pid, "recorded child is not the compiler process");
  assert.equal(compilers[0].ppid, first.pid, `the compiler's parent is pid ${compilers[0].ppid}, not the lock holder (pid ${first.pid})`);
});

scenario("2. kill the lock holder mid-compile: whatever survives it keeps a second build out, a dead lock is reclaimed promptly", async (ev) => {
  await interrupt(ev, { entry: "pkg", kill: "holder", slowMs: 30000 });
});

scenario("2b. kill the process the lock recorded (the wrapper on the old design): no compiler may outlive it unguarded", async (ev) => {
  await interrupt(ev, { entry: "pkg", kill: "recorded-child", slowMs: 60000 });
});

scenario("3. kill the compiler: the build fails, the lock is released and a fresh build proceeds", async (ev) => {
  await interrupt(ev, { entry: "pkg", kill: "compiler", slowMs: 30000 });
});

scenario("4a. desktop entry point, kill the lock holder: survivors keep a second launch out, a dead lock is reclaimed, stamp only after", async (ev) => {
  await interrupt(ev, { entry: "desktop-force", secondEntry: "desktop", kill: "holder", slowMs: 30000 });
});

scenario("4b. desktop entry point, kill the recorded child: no unguarded compiler, no stamp over output it could overwrite", async (ev) => {
  await interrupt(ev, { entry: "desktop-force", secondEntry: "desktop", kill: "recorded-child", slowMs: 60000 });
});

// Written after every scenario, so a job that is killed part-way still leaves its evidence behind.
function record(row) {
  if (process.env.RESULTS_FILE) {
    fs.writeFileSync(process.env.RESULTS_FILE, JSON.stringify(rows.map((r) => ({ name: r.name, passed: !r.failure })), null, 2));
  }
  const summary = process.env.GITHUB_STEP_SUMMARY;
  if (!summary) return;
  const first = row.failure ? String(row.failure.message).split("\n")[0].replace(/\|/g, "\\|").slice(0, 300) : "";
  fs.appendFileSync(
    summary,
    `#### ${row.name}\n\n**${row.failure ? "FAIL" : "pass"}** ${first}\n\n<details><summary>evidence</summary>\n\n\`\`\`\n${row.lines.join("\n")}\n\`\`\`\n\n</details>\n\n`,
  );
}

after(() => {
  const summary = process.env.GITHUB_STEP_SUMMARY;
  if (!summary) return;
  const table = [
    `### ${process.env.CODE_LABEL || "code under test"}: results`,
    "",
    "| Scenario | Result |",
    "| --- | --- |",
    ...rows.map((r) => `| ${r.name} | ${r.failure ? "FAIL" : "pass"} |`),
    "",
  ];
  fs.appendFileSync(summary, `${table.join("\n")}\n`);
});
