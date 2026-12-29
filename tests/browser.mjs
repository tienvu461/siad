// End-to-end check using a real loopback HTTP server and unpacked Chromium
// extension. Run on a machine that permits local sockets and browser startup.
import { chromium } from "playwright-core";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import assert from "node:assert/strict";
import { fixtures, probe, verifySeeking } from "./fixtures.mjs";

const fixture = await fixtures({ serve: true });
const profile = await fs.mkdtemp(path.join(os.tmpdir(), "collector-chrome-"));
const extension = path.resolve("player-inspector");
let context;
try {
  context = await chromium.launchPersistentContext(profile, {
    channel: "chromium", executablePath: process.env.STREAM_COLLECTOR_BROWSER || chromium.executablePath(),
    headless: true, acceptDownloads: true, ignoreDefaultArgs: ["--disable-extensions"],
    args: [`--disable-extensions-except=${extension}`, `--load-extension=${extension}`]
  });
  const errors = [], downloads = [];
  context.on("page", page => {
    page.on("pageerror", error => errors.push(error.message));
    page.on("download", download => downloads.push(download));
  });
  const worker = context.serviceWorkers()[0] || await context.waitForEvent("serviceworker");
  const id = new URL(worker.url()).host;
  await worker.evaluate(() => chrome.storage.local.set({ queueSaveMode: "disk", downloadsStagingVersion: 1 }));
  const source = await context.newPage();
  await source.goto(`${fixture.base}/page`);
  const tabId = await worker.evaluate(async url => (await chrome.tabs.query({ url }))[0].id, `${fixture.base}/page`);
  await source.waitForTimeout(200);
  const popupPromise = context.waitForEvent("page");
  await worker.evaluate(async ({ id, tabId }) => {
    await chrome.tabs.update(tabId, { active: true });
    await chrome.tabs.create({ url: `chrome-extension://${id}/popup.html`, active: false });
  }, { id, tabId });
  const popup = await popupPromise;
  await popup.getByRole("button", { name: "Add to download queue" }).waitFor();
  const managerPromise = context.waitForEvent("page");
  await popup.getByRole("button", { name: "Add to download queue" }).click();
  const manager = await managerPromise;
  await manager.waitForFunction(() => document.getElementById("phase").textContent === "Choose a folder");
  const initialJobs = await manager.evaluate(async () => (await chrome.storage.local.get("jobs")).jobs);
  assert.ok(initialJobs[0].url.endsWith("/opaque?token=PLACEHOLDER;
  console.log("PASS: actual iframe request is captured without opening DevTools.");
  await popup.close();
  await manager.locator("#save-mode").selectOption("downloads");
  await manager.waitForFunction(async () => (await chrome.storage.local.get("jobs")).jobs[0].state === "completed");
  await manager.evaluate(async base => chrome.runtime.sendMessage({ type: "enqueue", streams: [
    { url: `${base}/split-master.m3u8`, title: "split-audio-video" },
    { url: `${base}/wrapped.m3u8`, title: "wrapped" },
    { url: `${base}/bad.m3u8`, title: "unsupported" }
  ] }), fixture.base);
  await manager.waitForFunction(async () => {
    const { jobs } = await chrome.storage.local.get("jobs");
    return jobs.filter(job => job.state === "completed").length === 3 && jobs.some(job => job.state === "failed");
  });
  assert.equal(context.pages().filter(page => page.url().startsWith(`chrome-extension://${id}/download.html`)).length, 1);
  assert.equal(downloads.length, 3);
  for (let i = 0; i < downloads.length; i++) {
    const output = path.join(fixture.directory, `browser-${i}.mp4`);
    await downloads[i].saveAs(output);
    const info = await probe(output);
    assert.ok(info.streams.some(stream => stream.codec_type === "video"));
    assert.ok(info.streams.some(stream => stream.codec_type === "audio"));
    await verifySeeking(output);
  }
  await manager.reload();
  await manager.waitForFunction(async () => (await chrome.storage.local.get("jobs")).jobs.some(job => job.state === "failed"));
  assert.deepEqual(errors, []);
  await fs.mkdir("test-results", { recursive: true });
  await manager.screenshot({ path: "test-results/download.png", fullPage: true });
  console.log("PASS: one manager processes the queue, muxes separate audio, saves seekable MP4 files, and retains failures after reload.");
} finally {
  await context?.close();
  await fixture.close();
  await fs.rm(profile, { recursive: true, force: true });
}
