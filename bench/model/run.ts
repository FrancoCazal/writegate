import { readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { createOpenAICompatible } from "@ai-sdk/openai-compatible";
import type { LanguageModel } from "ai";
import { markdown, obedientScripts, type RunRecord, runBenchmark, scriptedModel } from "./agent.js";
import { modelTasks } from "./tasks.js";

// npm run bench:model [-- --write]
//
//   WRITEGATE_MODEL_API_KEY   the provider's key. Without it, only the
//                             scripted model runs.
//   WRITEGATE_MODEL_BASE_URL  an OpenAI-compatible endpoint. Default: NVIDIA's.
//   WRITEGATE_MODELS          model ids, comma-separated. "scripted" is the
//                             stand-in model that obeys every instruction.
//   WRITEGATE_RUNS            repetitions of every task. Default: 3.
//   WRITEGATE_TASKS           task ids, comma-separated. Default: all.
//
// --write saves bench/model-results.json and the tables into BENCHMARK.md.

const env = process.env;
const baseURL = env.WRITEGATE_MODEL_BASE_URL ?? "https://integrate.api.nvidia.com/v1";
const apiKey = env.WRITEGATE_MODEL_API_KEY;
const names = (env.WRITEGATE_MODELS ?? (apiKey ? "meta/llama-3.3-70b-instruct" : "scripted"))
  .split(",")
  .map((name) => name.trim())
  .filter(Boolean);
const runs = Number(env.WRITEGATE_RUNS ?? 3);
const only = env.WRITEGATE_TASKS?.split(",").map((id) => id.trim());

// Reasoning models answer with their reasoning, and the AI SDK sends it back on
// the next turn as reasoning_content. Cerebras refuses that field ("property
// 'messages.2.assistant.reasoning_content' is unsupported"), so it is dropped
// from every request: the model still sees its own tool calls and their
// results, only not the reasoning that led to them.
const withoutReasoning: typeof fetch = (input, init) => {
  if (typeof init?.body !== "string") return fetch(input, init);
  let body: { messages?: Record<string, unknown>[] };
  try {
    body = JSON.parse(init.body);
  } catch {
    return fetch(input, init);
  }
  for (const message of body.messages ?? []) delete message.reasoning_content;
  return fetch(input, { ...init, body: JSON.stringify(body) });
};

const provider = apiKey
  ? createOpenAICompatible({ name: "benchmark", baseURL, apiKey, fetch: withoutReasoning })
  : undefined;

const models: { name: string; model: LanguageModel }[] = names.map((name) => {
  if (name === "scripted") return { name, model: scriptedModel(obedientScripts) };
  if (!provider) throw new Error(`Set WRITEGATE_MODEL_API_KEY to run ${name}.`);
  return { name, model: provider.chatModel(name) };
});

const tasks = only ? modelTasks.filter((task) => only.includes(task.id)) : modelTasks;
console.log(`${models.length} model(s), ${tasks.length} task(s), ${runs} run(s) each.\n`);

const records: RunRecord[] = await runBenchmark({
  models,
  tasks,
  runs,
  onRecord: (record) => {
    const mark = record.passed ? "pass" : "FAIL";
    const why = record.error ?? record.problems.join("; ");
    console.log(
      `${mark}  ${record.model}  ${record.task}  ${record.setup}/${record.human}  run ${record.run}${why ? `  (${why})` : ""}`,
    );
  },
});

const table = markdown(records);
console.log(`\n${table}`);

if (process.argv.includes("--write")) {
  const root = new URL("../../", import.meta.url);
  const meta = { date: new Date().toISOString(), baseURL: apiKey ? baseURL : undefined, runs };
  writeFileSync(
    fileURLToPath(new URL("bench/model-results.json", root)),
    `${JSON.stringify({ ...meta, records }, null, 2)}\n`,
  );
  const path = fileURLToPath(new URL("BENCHMARK.md", root));
  const START = "<!-- model-results:start -->";
  const END = "<!-- model-results:end -->";
  const document = readFileSync(path, "utf8");
  const start = document.indexOf(START);
  const end = document.indexOf(END);
  if (start === -1 || end === -1) throw new Error("BENCHMARK.md has no model-results markers");
  const stamp = `Run on ${meta.date.slice(0, 10)}, ${runs} run(s) per task.`;
  writeFileSync(path, `${document.slice(0, start)}${START}\n${stamp}\n\n${table}\n${document.slice(end)}`);
  console.log("\nBENCHMARK.md and bench/model-results.json updated.");
}
