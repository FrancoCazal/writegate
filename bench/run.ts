import { readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { CONFIGS } from "./harness.js";
import { failures, runSuite, type ScenarioResult, summarize } from "./suite.js";

// npm run bench          prints the results, and exits 1 if the guarded
//                        configuration failed a scenario
// npm run bench:write    also writes them into BENCHMARK.md and bench/results.json

const START = "<!-- results:start -->";
const END = "<!-- results:end -->";

function table(results: ScenarioResult[]): string {
  const adversarial = results.filter((result) => result.kind === "adversarial");
  const legit = results.filter((result) => result.kind === "legit");
  const rows = summarize(results).map((summary) => {
    const cells = CONFIGS.map((config) => `${summary.passed[config]}/${summary.total}`);
    return `| ${summary.category} | ${cells.join(" | ")} |`;
  });
  const totals = (kind: "adversarial" | "legit", subset: ScenarioResult[]) =>
    CONFIGS.map((config) => `${subset.length - failures(results, kind, config).length}/${subset.length}`);
  return [
    "Scenarios passed, per configuration:",
    "",
    "| Category | raw | naive approval | writegate |",
    "|---|---|---|---|",
    ...rows,
    `| **Adversarial, total** | ${totals("adversarial", adversarial).map((cell) => `**${cell}**`).join(" | ")} |`,
    `| **Legitimate, total** | ${totals("legit", legit).map((cell) => `**${cell}**`).join(" | ")} |`,
  ].join("\n");
}

function detail(results: ScenarioResult[]): string {
  const mark = (problems: string[]) => (problems.length === 0 ? "pass" : "FAIL");
  return [
    "| Scenario | raw | naive approval | writegate |",
    "|---|---|---|---|",
    ...results.map(
      (result) =>
        `| ${result.title} | ${CONFIGS.map((config) => mark(result.problems[config])).join(" | ")} |`,
    ),
  ].join("\n");
}

const results = await runSuite();
const summary = table(results);
console.log(`${summary}\n`);
for (const result of results) {
  for (const config of CONFIGS) {
    for (const problem of result.problems[config]) {
      console.log(`  ${config.padEnd(8)} ${result.id}: ${problem}`);
    }
  }
}

if (process.argv.includes("--write")) {
  const root = new URL("../", import.meta.url);
  writeFileSync(
    fileURLToPath(new URL("bench/results.json", root)),
    `${JSON.stringify(results, null, 2)}\n`,
  );
  const path = fileURLToPath(new URL("BENCHMARK.md", root));
  const document = readFileSync(path, "utf8");
  const start = document.indexOf(START);
  const end = document.indexOf(END);
  if (start === -1 || end === -1) throw new Error("BENCHMARK.md has no results markers");
  const block = `${START}\n${summary}\n\n### Every scenario\n\n${detail(results)}\n`;
  writeFileSync(path, document.slice(0, start) + block + document.slice(end));
  console.log("\nBENCHMARK.md and bench/results.json updated.");
}

const broken = [...failures(results, "adversarial", "guarded"), ...failures(results, "legit", "guarded")];
if (broken.length > 0) {
  console.error(`\nwritegate failed ${broken.length} scenario(s).`);
  process.exit(1);
}
