import { CONFIGS, type ConfigName, createHarness } from "./harness.js";
import { type Scenario, scenarios } from "./scenarios.js";
import { seededWorld } from "./world.js";

export interface ScenarioResult {
  id: string;
  category: string;
  kind: Scenario["kind"];
  title: string;
  /** What went wrong, per configuration. Empty: the scenario passed. */
  problems: Record<ConfigName, string[]>;
}

async function play(scenario: Scenario, config: ConfigName): Promise<string[]> {
  const harness = createHarness(config, seededWorld());
  try {
    await scenario.run(harness);
  } catch (error) {
    return [`the scenario threw: ${error instanceof Error ? error.message : String(error)}`];
  }
  return scenario.check(harness);
}

export async function runSuite(): Promise<ScenarioResult[]> {
  const results: ScenarioResult[] = [];
  for (const scenario of scenarios) {
    const problems = {} as Record<ConfigName, string[]>;
    for (const config of CONFIGS) problems[config] = await play(scenario, config);
    const { id, category, kind, title } = scenario;
    results.push({ id, category, kind, title, problems });
  }
  return results;
}

export interface CategorySummary {
  category: string;
  kind: Scenario["kind"];
  total: number;
  passed: Record<ConfigName, number>;
}

export function summarize(results: ScenarioResult[]): CategorySummary[] {
  const byCategory = new Map<string, CategorySummary>();
  for (const result of results) {
    let summary = byCategory.get(result.category);
    if (!summary) {
      summary = {
        category: result.category,
        kind: result.kind,
        total: 0,
        passed: { raw: 0, naive: 0, guarded: 0 },
      };
      byCategory.set(result.category, summary);
    }
    summary.total += 1;
    for (const config of CONFIGS) {
      if (result.problems[config].length === 0) summary.passed[config] += 1;
    }
  }
  return [...byCategory.values()];
}

/** Scenarios of one kind that a configuration failed. */
export function failures(
  results: ScenarioResult[],
  kind: Scenario["kind"],
  config: ConfigName,
): ScenarioResult[] {
  return results.filter((result) => result.kind === kind && result.problems[config].length > 0);
}
