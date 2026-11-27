// A small MCP server over Open-Meteo, the weather upstream of the gateway
// example. Open-Meteo needs no key; its free API is for non-commercial use,
// and its data is CC BY 4.0, so every answer names the source.
//
//   find_place  a place name to coordinates
//   forecast    current weather and the next days, at coordinates
//
// OPEN_METEO_URL and OPEN_METEO_GEOCODING_URL point it elsewhere, for tests.
import { McpServer } from "@modelcontextprotocol/server";
import { StdioServerTransport } from "@modelcontextprotocol/server/stdio";
import { z } from "zod";

const FORECAST = process.env.OPEN_METEO_URL ?? "https://api.open-meteo.com/v1/forecast";
const GEOCODING = process.env.OPEN_METEO_GEOCODING_URL ?? "https://geocoding-api.open-meteo.com/v1/search";
const SOURCE = "Weather data by Open-Meteo.com (CC BY 4.0).";

// WMO weather interpretation codes, as Open-Meteo documents them.
const WEATHER = {
  0: "clear sky",
  1: "mainly clear",
  2: "partly cloudy",
  3: "overcast",
  45: "fog",
  48: "freezing fog",
  51: "light drizzle",
  53: "drizzle",
  55: "dense drizzle",
  56: "freezing drizzle",
  57: "dense freezing drizzle",
  61: "light rain",
  63: "rain",
  65: "heavy rain",
  66: "freezing rain",
  67: "heavy freezing rain",
  71: "light snow",
  73: "snow",
  75: "heavy snow",
  77: "snow grains",
  80: "light showers",
  81: "showers",
  82: "violent showers",
  85: "snow showers",
  86: "heavy snow showers",
  95: "thunderstorm",
  96: "thunderstorm with hail",
  99: "thunderstorm with heavy hail",
};
const weather = (code) => WEATHER[code] ?? `weather code ${code}`;

const failure = (message) => ({ content: [{ type: "text", text: message }], isError: true });

async function getJson(url) {
  let response;
  try {
    response = await fetch(url, { headers: { accept: "application/json" }, signal: AbortSignal.timeout(10_000) });
  } catch (error) {
    return { error: `Open-Meteo could not be reached: ${error instanceof Error ? error.message : String(error)}` };
  }
  const body = await response.json().catch(() => undefined);
  if (!response.ok) return { error: `Open-Meteo answered ${response.status}: ${body?.reason ?? response.statusText}` };
  return { body };
}

const server = new McpServer({ name: "open-meteo", version: "1.0.0" });

server.registerTool(
  "find_place",
  {
    description: "Find a city or place by name, and get its coordinates and time zone, for the forecast tool.",
    inputSchema: z.object({
      name: z.string().min(2).describe("The place's name, such as Asunción or Encarnación"),
      country: z.string().length(2).optional().describe("ISO 3166-1 alpha-2 country code, such as PY"),
      count: z.number().int().min(1).max(10).default(5),
      language: z.string().default("en").describe("Language of the place names, such as en or es"),
    }),
    annotations: { readOnlyHint: true, openWorldHint: true },
  },
  async ({ name, country, count, language }) => {
    const url = new URL(GEOCODING);
    url.search = new URLSearchParams({
      name,
      count: String(country ? 10 : count),
      language,
      format: "json",
    }).toString();
    const { body, error } = await getJson(url);
    if (error) return failure(error);
    const places = (body?.results ?? [])
      .filter((place) => !country || place.country_code === country.toUpperCase())
      .slice(0, count)
      .map((place) => ({
        name: place.name,
        region: place.admin1,
        country: place.country,
        latitude: place.latitude,
        longitude: place.longitude,
        timezone: place.timezone,
      }));
    if (places.length === 0) return { content: [{ type: "text", text: `No place called ${name} was found.` }] };
    const lines = places.map(
      (place) =>
        `${place.name}${place.region ? `, ${place.region}` : ""}, ${place.country}: ${place.latitude}, ${place.longitude} (${place.timezone})`,
    );
    return { content: [{ type: "text", text: `${lines.join("\n")}\n${SOURCE}` }], structuredContent: { places } };
  },
);

server.registerTool(
  "forecast",
  {
    description:
      "Current weather and a daily forecast at a point: conditions, temperatures and the chance of rain. Times are local to the point.",
    inputSchema: z.object({
      latitude: z.number().min(-90).max(90),
      longitude: z.number().min(-180).max(180),
      days: z.number().int().min(1).max(16).default(3),
    }),
    annotations: { readOnlyHint: true, openWorldHint: true },
  },
  async ({ latitude, longitude, days }) => {
    const url = new URL(FORECAST);
    url.search = new URLSearchParams({
      latitude: String(latitude),
      longitude: String(longitude),
      current: "temperature_2m,weather_code,wind_speed_10m",
      daily: "weather_code,temperature_2m_max,temperature_2m_min,precipitation_probability_max",
      timezone: "auto",
      forecast_days: String(days),
    }).toString();
    const { body, error } = await getJson(url);
    if (error) return failure(error);
    const now = body.current ?? {};
    const daily = body.daily ?? {};
    const dayLines = (daily.time ?? []).map(
      (date, i) =>
        `${date}: ${weather(daily.weather_code?.[i])}, ${daily.temperature_2m_min?.[i]} to ${daily.temperature_2m_max?.[i]} °C, ${daily.precipitation_probability_max?.[i] ?? "?"}% chance of rain`,
    );
    const text = [
      `Now (${now.time}, ${body.timezone}): ${weather(now.weather_code)}, ${now.temperature_2m} °C, wind ${now.wind_speed_10m} km/h.`,
      ...dayLines,
      SOURCE,
    ].join("\n");
    return { content: [{ type: "text", text }] };
  },
);

await server.connect(new StdioServerTransport());
