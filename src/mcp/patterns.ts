/**
 * Tool patterns, as the gateway's configuration writes them: `brave__*`,
 * `*__search`, `maps__search_places`. `*` matches any run of characters;
 * everything else matches itself.
 */
export function toolPattern(pattern: string): (tool: string) => boolean {
  if (!pattern.includes("*")) return (tool) => tool === pattern;
  const source = pattern
    .split("*")
    .map((part) => part.replace(/[.+?^${}()|[\]\\]/g, "\\$&"))
    .join(".*");
  const regex = new RegExp(`^${source}$`);
  return (tool) => regex.test(tool);
}

export function matchesAny(patterns: readonly string[], tool: string): boolean {
  return patterns.some((pattern) => toolPattern(pattern)(tool));
}
