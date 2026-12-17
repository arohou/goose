// Last step of the workflow: compare the scenario results with what this leg is expected to show.
// NEW must fail nothing. OLD must fail exactly the scenarios the old design predicts, so a harness
// fault or an unreproduced hole cannot hide behind a green control.
"use strict";

const fs = require("fs");

const expect = process.env.EXPECT;
let results = [];
try {
  results = JSON.parse(fs.readFileSync(process.env.RESULTS_FILE, "utf8"));
} catch {
  // Reported below: no results means the harness did not complete.
}
const failed = results.filter((r) => !r.passed).map((r) => r.name.split(" ")[0]);
const lines = [`Test step outcome: **${process.env.TESTS_OUTCOME}**; scenarios run: ${results.length}; failed: [${failed.join(", ")}].`];
let ok;
if (results.length !== 6) {
  ok = false;
  lines.push("Expected 6 scenario results: the harness did not complete.");
} else if (expect === "pass") {
  ok = failed.length === 0;
  lines.push(ok ? "NEW design: all scenarios pass, as predicted." : "NEW design: unexpected failures.");
} else {
  const predicted = ["1.", "2.", "2b.", "4a.", "4b."];
  ok = failed.length === predicted.length && predicted.every((n) => failed.includes(n));
  lines.push(
    ok
      ? "OLD design: failed exactly 1, 2, 2b, 4a and 4b, as predicted."
      : "OLD design deviates from the prediction (1, 2, 2b, 4a, 4b): read the evidence before drawing conclusions.",
  );
}
if (process.env.GITHUB_STEP_SUMMARY) fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, `\n${lines.join("\n")}\n`);
console.log(lines.join("\n"));
process.exit(ok ? 0 : 1);
