import fs from "node:fs/promises";

export const playerHost = "player.example.test";
export const manifest = JSON.parse(await fs.readFile("player-inspector/manifest.json", "utf8"));
export const playerEntry = manifest.content_scripts.find(entry => entry.js.includes("filesunny-probe.js"));
const configuredHost = new URL(playerEntry.matches[0]).hostname;

// Run the scoped integration against a reserved test domain, retaining the
// production module's host checks, playlist ranking, and grouping behavior.
export function withFixtureHost(source) {
  return source.replaceAll(configuredHost, playerHost);
}

export function moduleURL(source) {
  return `data:text/javascript;base64,${Buffer.from(source).toString("base64")}`;
}

export const detectionURL = moduleURL(withFixtureHost(
  await fs.readFile("player-inspector/lib/detection.js", "utf8")
));
