import { readFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { resolve } from "node:path";
import { Client, type CallToolResult } from "@modelcontextprotocol/client";
import { getDefaultEnvironment, StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import { afterEach, describe, expect, it } from "vitest";
import { parseConfig } from "../src/mcp/config.js";
import { ReadCache } from "../src/mcp/index.js";

// examples/gateway: the configuration parses and follows each provider's
// terms, and the Open-Meteo server answers against a stand-in for the API.

const EXAMPLE = resolve("examples/gateway");
const closers: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  await Promise.allSettled(closers.splice(0).map((close) => close()));
});

describe("the gateway example's configuration", () => {
  const config = parseConfig(JSON.parse(readFileSync(resolve(EXAMPLE, "writegate.config.json"), "utf8")));

  it("caches only the weather: Brave and Google Maps forbid keeping their results", () => {
    const cache = new ReadCache(config.cache);
    expect(cache.ruleFor("weather__forecast")).toBeDefined();
    for (const tool of ["brave__brave_web_search", "brave__brave_news_search", "maps__search_places", "maps__compute_routes"]) {
      expect(cache.ruleFor(tool)).toBeUndefined();
    }
  });

  it("keeps each paid API under its free monthly quota, for everyone together", () => {
    expect(config.limits).toContainEqual(expect.objectContaining({ tools: "brave__*", scope: "all", perMonth: 1000 }));
    expect(config.limits).toContainEqual(expect.objectContaining({ tools: "maps__*", scope: "all", perMonth: 5000 }));
  });

  it("hides the tools billed above the free plan", () => {
    expect(config.upstreams.brave?.tools).toMatchObject({ brave_summarizer: "hide", brave_local_search: "hide" });
    expect(config.upstreams.maps?.tools).toMatchObject({ search_along_route: "hide" });
  });
});

/** A stand-in for Open-Meteo's two endpoints. */
async function fakeOpenMeteo(): Promise<{ url: string; hits: string[] }> {
  const hits: string[] = [];
  const server: Server = createServer((req, res) => {
    const url = new URL(req.url ?? "/", "http://localhost");
    hits.push(url.pathname);
    res.setHeader("content-type", "application/json");
    if (url.pathname === "/v1/search") {
      res.end(
        JSON.stringify({
          results: [
            { name: "Asunción", admin1: "Asunción", country: "Paraguay", country_code: "PY", latitude: -25.28646, longitude: -57.647, timezone: "America/Asuncion" },
            { name: "Asunción", admin1: "Cajamarca", country: "Perú", country_code: "PE", latitude: -7.32349, longitude: -78.51858, timezone: "America/Lima" },
          ],
        }),
      );
    } else if (url.pathname === "/v1/forecast" && url.searchParams.get("latitude") === "90") {
      res.statusCode = 400;
      res.end(JSON.stringify({ error: true, reason: "No forecast for the pole in this stand-in." }));
    } else if (url.pathname === "/v1/forecast") {
      res.end(
        JSON.stringify({
          timezone: "America/Asuncion",
          current: { time: "2026-11-27T18:30", temperature_2m: 31.2, weather_code: 2, wind_speed_10m: 12.5 },
          daily: {
            time: ["2026-11-27", "2026-11-28"],
            weather_code: [2, 95],
            temperature_2m_max: [34.1, 30.2],
            temperature_2m_min: [22, 21.5],
            precipitation_probability_max: [10, 80],
          },
        }),
      );
    } else {
      res.statusCode = 404;
      res.end("{}");
    }
  });
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  closers.push(() => new Promise((done) => server.close(done)));
  return { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, hits };
}

describe("the Open-Meteo server", () => {
  async function connect() {
    const api = await fakeOpenMeteo();
    const client = new Client({ name: "test", version: "1" });
    await client.connect(
      new StdioClientTransport({
        command: process.execPath,
        args: [resolve(EXAMPLE, "open-meteo-server.mjs")],
        env: {
          ...getDefaultEnvironment(),
          OPEN_METEO_URL: `${api.url}/v1/forecast`,
          OPEN_METEO_GEOCODING_URL: `${api.url}/v1/search`,
        },
      }),
    );
    closers.push(() => client.close());
    return { client, api };
  }
  const textOf = (result: unknown) => ((result as CallToolResult).content[0] as { text: string }).text;

  it("declares two reads", async () => {
    const { client } = await connect();
    const tools = (await client.listTools()).tools;
    expect(tools.map((tool) => [tool.name, tool.annotations?.readOnlyHint])).toEqual([
      ["find_place", true],
      ["forecast", true],
    ]);
  });

  it("finds a place, filtered by country, and names the source", async () => {
    const { client } = await connect();
    const result = await client.callTool({ name: "find_place", arguments: { name: "Asunción", country: "PY" } });
    expect(textOf(result)).toBe(
      "Asunción, Asunción, Paraguay: -25.28646, -57.647 (America/Asuncion)\nWeather data by Open-Meteo.com (CC BY 4.0).",
    );
  });

  it("reads the forecast out in words", async () => {
    const { client } = await connect();
    const result = await client.callTool({ name: "forecast", arguments: { latitude: -25.28, longitude: -57.65, days: 2 } });
    expect(textOf(result).split("\n")).toEqual([
      "Now (2026-11-27T18:30, America/Asuncion): partly cloudy, 31.2 °C, wind 12.5 km/h.",
      "2026-11-27: partly cloudy, 22 to 34.1 °C, 10% chance of rain",
      "2026-11-28: thunderstorm, 21.5 to 30.2 °C, 80% chance of rain",
      "Weather data by Open-Meteo.com (CC BY 4.0).",
    ]);
  });

  it("passes the API's own reason on as an error", async () => {
    const { client, api } = await connect();
    const bad = await client.callTool({ name: "forecast", arguments: { latitude: 90, longitude: 0 } });
    expect(bad.isError).toBe(true);
    expect(textOf(bad)).toBe("Open-Meteo answered 400: No forecast for the pole in this stand-in.");
    // A latitude past the pole never leaves the server.
    const before = api.hits.length;
    const invalid = await client.callTool({ name: "forecast", arguments: { latitude: 999, longitude: 0 } });
    expect(invalid.isError).toBe(true);
    expect(api.hits.length).toBe(before);
  });
});
