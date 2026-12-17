// The only platform-specific code in the harness: list processes, kill one, probe one.
// Windows uses Get-CimInstance Win32_Process and taskkill, as a user interrupting a build would.
// The POSIX branch exists only so the harness logic can be dry-run on a developer machine.
"use strict";

const path = require("path");
const { execFile } = require("child_process");
const { promisify } = require("util");

const run = promisify(execFile);
const isWin = process.platform === "win32";

/** All processes as { pid, ppid, name, cmd }. */
async function list() {
  if (isWin) {
    const { stdout } = await run(
      "powershell.exe",
      [
        "-NoProfile",
        "-NonInteractive",
        "-Command",
        "Get-CimInstance Win32_Process | Select-Object ProcessId,ParentProcessId,Name,CommandLine | ConvertTo-Json -Compress",
      ],
      { maxBuffer: 64 * 1024 * 1024, windowsHide: true },
    );
    const data = JSON.parse(stdout);
    return (Array.isArray(data) ? data : [data]).map((p) => ({
      pid: p.ProcessId,
      ppid: p.ParentProcessId,
      name: p.Name || "",
      cmd: p.CommandLine || "",
    }));
  }
  const { stdout } = await run("ps", ["-axo", "pid=,ppid=,command="], {
    maxBuffer: 64 * 1024 * 1024,
  });
  const out = [];
  for (const line of stdout.split("\n")) {
    const m = /^\s*(\d+)\s+(\d+)\s+(.*)$/.exec(line);
    if (m) out.push({ pid: +m[1], ppid: +m[2], name: path.basename(m[3].split(" ")[0]), cmd: m[3] });
  }
  return out;
}

/** Kill one process the hard way. With tree, its descendants too (taskkill /T). */
async function kill(pid, { tree = false } = {}) {
  if (isWin) {
    const args = ["/F", "/PID", String(pid)];
    if (tree) args.push("/T");
    try {
      const { stdout } = await run("taskkill", args, { windowsHide: true });
      return stdout.trim();
    } catch (error) {
      return `taskkill failed: ${String(error.stdout || error.message).trim()}`;
    }
  }
  try {
    process.kill(pid, "SIGKILL");
    return `killed ${pid}`;
  } catch (error) {
    return `kill failed: ${error.code}`;
  }
}

function isAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error.code === "EPERM";
  }
}

module.exports = { list, kill, isAlive, isWin };
