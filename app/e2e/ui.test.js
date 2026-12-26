// UI regression suite: drives the real app UI (built from src/, backed by src/mock.js in place of
// Tauri) in headless Chrome and checks that the main screens and flows keep working.
// Run with `npm run test:ui`. Needs Chrome/Chromium (CHROME_PATH, or a standard location);
// skips with a notice when there is none.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { fileURLToPath } from "node:url";
import { createServer } from "vite";
import puppeteer from "puppeteer-core";

const CANDIDATES = [
  process.env.CHROME_PATH,
  "/usr/bin/google-chrome", "/usr/bin/google-chrome-stable", "/usr/bin/chromium", "/usr/bin/chromium-browser",
  "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
  "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe",
  "C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe",
].filter(Boolean);
const chrome = CANDIDATES.find((p) => fs.existsSync(p));

let server;
let browser;
let url;
let page;
const errors = [];
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const text = (sel) => page.$eval(sel, (e) => e.innerText);

before(async () => {
  if (!chrome) return;
  server = await createServer({ root: fileURLToPath(new URL("..", import.meta.url)), server: { port: 0 }, logLevel: "error" });
  await server.listen();
  url = server.resolvedUrls.local[0];
  browser = await puppeteer.launch({ executablePath: chrome, headless: true, args: ["--no-sandbox"] });
});

after(async () => {
  await browser?.close();
  await server?.close();
});

/** A fresh page on `hash`; JS errors are collected and fail the test that caused them. */
async function open(hash = "") {
  await page?.close();
  page = await browser.newPage();
  await page.setViewport({ width: 1400, height: 900 });
  errors.length = 0;
  page.on("pageerror", (e) => errors.push(e.message));
  await page.goto(url + hash);
  await page.waitForSelector("#app *");
  await wait(400);
}

/** Click the first element of `sel` whose text contains `label`. */
async function clickText(sel, label) {
  const handles = await page.$$(sel);
  for (const h of handles) {
    if ((await h.evaluate((e) => e.innerText)).includes(label)) return h.click();
  }
  throw new Error(`no ${sel} containing "${label}"`);
}

const ui = (name, fn) => test(name, { skip: chrome ? false : "no Chrome found (set CHROME_PATH)" }, async () => {
  await fn();
  assert.deepEqual(errors, [], `page errors: ${errors.join("; ")}`);
});

ui("home lists the gardens with their state and a way to start one", async () => {
  await open();
  const t = await text("#app");
  assert.match(t, /payments-platform/);
  assert.match(t, /6 repos/);
  assert.match(t, /1 failed/);
  assert.match(t, /solo-tool/);
  const links = await page.$$eval("#app a", (as) => as.map((a) => a.getAttribute("href")));
  assert.ok(links.includes("#/garden/payments-platform") && links.includes("#/new"), links.join());
});

ui("a garden page shows its statistics and the terminal toolbar", async () => {
  await open("#/garden/payments-platform");
  await page.waitForSelector(".toolbar");
  const t = await text("#app");
  for (const part of ["REPOSITORIES", "STATISTICS", "TOKENS BY ACCOUNT"]) assert.match(t.toUpperCase(), new RegExp(part));
  assert.match(await text(".toolbar"), /Orchestrate/);
  assert.ok(await page.$(".resume-bar"), "saved terminals offer a resume bar");
});

ui("a garden is renamed from its page; Esc and an empty name keep the old one (#107)", async () => {
  await open("#/garden/solo-tool");
  await page.waitForSelector(".toolbar");
  const rename = async (name, key) => {
    await page.click(".garden-head .rename");
    await page.waitForSelector(".title-input");
    await page.keyboard.type(name); // the old name is selected, so typing replaces it
    await page.keyboard.press(key);
    await page.waitForSelector(".garden-head h1");
    return page.$eval(".garden-head h1", (e) => e.textContent);
  };
  assert.equal(await rename("dropped", "Escape"), "solo-tool");
  assert.equal(await rename("   ", "Enter"), "solo-tool");
  assert.equal(await rename("My tools", "Enter"), "My tools");
  assert.match(await page.$eval("#crumbs", (e) => e.textContent), /My tools/);
  assert.equal(new URL(page.url()).hash, "#/garden/solo-tool", "the id stays");
  await page.click(".brand");
  await wait(300);
  assert.match(await page.$eval("#app", (e) => e.textContent), /My tools/);
});

ui("the logo leads to the main menu from a garden, and again when already there (#65)", async () => {
  await open("#/garden/payments-platform");
  await page.waitForSelector(".toolbar");
  await page.click(".brand");
  await wait(300);
  assert.equal(new URL(page.url()).hash, "#/");
  assert.match(await text("#app"), /YOUR GARDENS/i);
  await page.click(".brand");
  await wait(200);
  assert.match(await text("#app"), /YOUR GARDENS/i);
});

ui("leaving a page closes its popups", async () => {
  await open("#/garden/payments-platform");
  await page.waitForSelector(".toolbar");
  await page.click("#settings");
  await page.waitForSelector("dialog.modal[open]");
  await page.evaluate(() => { location.hash = "#/"; });
  await wait(300);
  assert.equal(await page.$("dialog.modal[open]"), null);
});

ui("settings open and close", async () => {
  await open();
  await page.click("#settings");
  await page.waitForSelector("dialog.modal[open]");
  await page.click("dialog.modal[open] .modal-head .icon");
  await wait(200);
  assert.equal(await page.$("dialog.modal[open]"), null);
});

ui("the Network settings tab shows the built-in agent list and adds a list (#81)", async () => {
  await open();
  await page.click("#settings");
  await page.waitForSelector("dialog.modal[open]");
  await clickText(".settings-tabs button", "Network");
  await page.waitForSelector(".network .net-list");
  const body = await text(".settings-body");
  assert.match(body, /built-in/);
  assert.match(body, /Switched on per garden/);
  assert.doesNotMatch(body, /\bnull\b/, "no stray null where a notice is absent");
  assert.match(body, /No garden is sandboxed/, "off unless turned on for a garden");
  // The mock machine has only the Landlock fallback: its hole is stated and it needs an agreement.
  assert.match(await text(".net-mode"), /Landlock fallback[\s\S]*any host on the proxy's port number[\s\S]*Until you agree/);
  await clickText(".net-mode button", "I understand, use the fallback");
  await page.waitForFunction(() => /You agreed/.test(document.querySelector(".net-mode").textContent));
  await clickText(".net-mode button", "Withdraw agreement");
  await page.waitForFunction(() => /Until you agree/.test(document.querySelector(".net-mode").textContent));
  const before = (await page.$$(".network .net-list")).length;
  await clickText(".network button", "+ Deny list");
  await page.waitForFunction((n) => document.querySelectorAll(".network .net-list").length === n + 1, {}, before);
  await page.click("dialog.modal[open] .modal-head .icon");
});

ui("resuming terminals opens agent panes with icon, title and a detected checklist", async () => {
  await open("#/garden/payments-platform");
  await page.waitForSelector(".resume-bar");
  await clickText(".resume-bar button", "Resume all");
  await page.waitForSelector(".pane");
  const panes = await page.$$(".pane");
  assert.ok(panes.length >= 2, `panes: ${panes.length}`);
  const head = await text(".pane-head");
  assert.match(head, /Claude Code/);
  assert.ok(await page.$(".pane-head svg, .pane-head [aria-label]"), "agent icon in the pane head");
  await page.waitForSelector(".checklist-chip:not([hidden])", { timeout: 8000 }); // the mock agent prints steps
});

ui("an uncovered connection asks in the terminal's window with four answers (#81)", async () => {
  await open("#/garden/payments-platform");
  await page.waitForSelector(".resume-bar");
  await clickText(".resume-bar button", "Resume all");
  await page.waitForSelector(".pane");
  // A prompt for a terminal this window does not hold is not shown here.
  await page.evaluate(() => window.cgMockEmit("net-prompt", { id: 1, key: "elsewhere", garden: "payments-platform", terminal: "X", host: "x.example", port: 443, ips: [], timeout_secs: 60 }));
  await wait(300);
  assert.equal(await page.$(".net-prompt"), null);
  await page.evaluate(() => window.cgMockEmit("net-prompt", { id: 2, key: "a", garden: "payments-platform", terminal: "Claude Code", host: "api.github.com", port: 443, ips: ["140.82.112.6"], timeout_secs: 60 }));
  await page.waitForSelector(".net-prompt");
  const body = await text(".net-prompt");
  assert.match(body, /Claude Code/);
  assert.match(body, /api\.github\.com:443/);
  assert.match(body, /Declined in \d+ s/);
  const labels = await page.$$eval(".net-prompt .net-choices button", (bs) => bs.map((b) => b.textContent));
  assert.deepEqual(labels, ["Accept once", "Accept and add to", "Decline once", "Decline and add to"]);
  assert.ok(body.includes("*.github.com"), "domain suggestion");
  await clickText(".net-prompt button", "Accept once");
  await page.waitForFunction(() => !document.querySelector(".net-prompt"));
});

ui("switching a garden's sandbox marks its running agent terminals until it is switched back (#81)", async () => {
  await open("#/garden/payments-platform");
  await page.waitForSelector(".resume-bar");
  await clickText(".resume-bar button", "Resume all");
  await page.waitForSelector(".pane-status.live");
  const marked = () => page.$$eval(".pane-status", (els) => els.filter((e) => /garden's sandbox/.test(e.title)).length);
  assert.equal(await marked(), 0);
  await page.click("#settings");
  await page.waitForSelector("dialog.modal[open] .settings-tabs");
  // The garden's own Network tab comes first; the app's is the last tab.
  await clickText(".settings-tabs button", "Network");
  await page.waitForSelector(".network .net-switch");
  await page.click(".network .net-switch input");
  await page.waitForFunction(() => /Started before this garden's sandbox was turned on/.test(document.querySelector(".pane-status.stale")?.title));
  const agents = await marked();
  const panes = (await page.$$(".pane")).length;
  assert.ok(agents >= 1 && agents < panes, `agents only, not the shell: ${agents} of ${panes}`);
  await page.click(".network .net-switch input");
  await page.waitForFunction(() => ![...document.querySelectorAll(".pane-status")].some((e) => /garden's sandbox/.test(e.title)));
});

ui("the Orchestrate view lists the open agent terminals", async () => {
  await open("#/garden/payments-platform");
  await page.waitForSelector(".resume-bar");
  await clickText(".resume-bar button", "Resume all");
  await page.waitForSelector(".pane");
  await clickText(".toolbar button", "Orchestrate");
  await page.waitForSelector("dialog.modal[open] .og-node");
  assert.match(await text("dialog.modal[open]"), /Orchestrate agents/);
  assert.ok((await page.$$("dialog.modal[open] .og-node")).length >= 1);
});

ui("outdated skills are flagged in the top bar and listed with an update (#64)", async () => {
  await open();
  const label = await page.$$eval("header.nav button", (bs) => bs.map((b) => b.innerText).find((t) => /Skills outdated/.test(t)));
  assert.match(label, /Skills outdated \(\d+\)/);
  await clickText("header.nav button", "Skills outdated");
  await page.waitForSelector("dialog.modal[open]");
  assert.match(await text("dialog.modal[open]"), /Update/);
});

ui("the plant page (new garden) opens", async () => {
  await open("#/new");
  assert.ok((await text("#app")).length > 50);
});

ui("a garden can start empty: no sources, the button plants it", async () => {
  await open("#/new");
  assert.match(await text("#app .btn.primary"), /Plant empty garden/);
  await page.type("textarea", "~/code/tool");
  assert.match(await text("#app .btn.primary"), /Find repositories/);
  await page.$eval("textarea", (e) => { e.value = ""; e.dispatchEvent(new Event("input")); });
  assert.match(await text("#app .btn.primary"), /Plant empty garden/);
});

ui("a garden with fresh defaults spawns them without history and does not offer the old ones", async () => {
  await open("#/garden/solo-tool");
  await page.waitForSelector(".pane");
  await wait(300);
  assert.equal((await page.$$(".pane")).length, 1);
  assert.match(await text(".default-chip"), /★ Default/);
  const [spawned] = await page.evaluate(() => window.cgMockSpawned);
  assert.equal(spawned.resume, false);
  assert.ok(spawned.session && !spawned.session.startsWith("1f8e2c1a") && spawned.key !== "old", "a new conversation");
  assert.deepEqual(spawned.flags, ["--model", "opus"]);
  assert.equal(await page.$eval(".resume-bar", (e) => e.hidden), true);
  assert.match(await text(".resume-pick"), /Recent \(1\)/);
  // Coming back to the garden does not spawn them again.
  await page.click(".brand");
  await wait(300);
  await page.evaluate(() => { location.hash = "#/garden/solo-tool"; });
  await page.waitForSelector(".pane");
  await wait(300);
  assert.equal((await page.$$(".pane")).length, 1);
});

ui("the header bar of a terminal makes it a default; the settings say so and list it", async () => {
  await open("#/garden/payments-platform");
  await page.waitForSelector(".resume-bar");
  assert.equal((await page.$$(".pane")).length, 0, "off by default: nothing spawns");
  await clickText(".resume-bar button", "Resume all");
  await page.waitForSelector(".default-chip");
  await wait(300);
  await page.click(".default-chip");
  await page.waitForSelector(".default-chip.on");
  await page.click("#settings");
  await clickText(".settings-tabs button", "Defaults");
  await page.waitForSelector(".settings-body .recent-row");
  const body = await text(".settings-body");
  assert.match(body, /Spawn fresh defaults/);
  assert.match(body, /☆ Default in a terminal's header bar/);
  assert.match(body, /Claude Code/);
  assert.equal(await page.$eval(".settings-body input[type=checkbox]", (b) => b.checked), false);
  await page.click("dialog.modal[open] .modal-head .icon");
  // Closed, it can be opened fresh from the toolbar.
  await page.click(".pane-head .icon[title=Close]");
  await clickText(".toolbar button", "Open defaults (1)");
  await page.waitForSelector(".default-chip.on");
  assert.equal(await page.evaluate(() => window.cgMockSpawned.at(-1).resume), false);
  // Clicking the star again removes the default.
  await page.click(".default-chip.on");
  await page.waitForFunction(() => !document.querySelector(".default-chip.on"));
  assert.equal(await page.$eval(".defaults-btn", (e) => e.hidden), true);
});

ui("network activity lists every connection, filters the blocked ones, updates live and allows from a row (#81)", async () => {
  await open();
  await page.click("#settings");
  await clickText(".settings-tabs button", "Network");
  await page.waitForSelector(".network .net-list");
  assert.match(await text(".settings-body"), /nothing is allowed by default/i);
  await clickText(".network button", "Show network activity");
  await page.waitForSelector(".net-activity tbody tr");
  assert.equal((await page.$$(".net-activity tbody tr")).length, 5);
  assert.match(await text(".net-activity-pop"), /5 connections · 2 blocked · 3 asked about/);
  assert.match(await text(".net-activity"), /GET http:\/\/example\.org\/index\.html/, "plain http shows the URL");
  assert.match(await text(".net-activity"), /denied by Blocked/);
  await page.select(".net-activity-pop select[aria-label=Show]", "blocked");
  const blocked = await page.$$eval(".net-activity tbody tr", (rs) => rs.map((r) => r.innerText));
  assert.equal(blocked.length, 2);
  assert.ok(blocked.every((r) => /declined|denied/.test(r)), blocked.join(" | "));
  // A new connection shows up without reopening.
  await page.evaluate(() => window.cgMockEmit("net-activity", {
    id: 9, at: Math.floor(Date.now() / 1000), garden: "payments-platform", key: "a", terminal: "Claude Code", host: "live.example",
    port: 443, ips: [], via: "connect", url: null, decision: "timed out", list: null, error: null, sent: 0, received: 0, ended: 1,
  }));
  await page.waitForFunction(() => /live\.example/.test(document.querySelector(".net-activity").innerText));
  // Allow a blocked host from its row: it goes to a new allow list of its garden.
  const rows = await page.$$(".net-activity tbody tr");
  for (const r of rows) {
    if ((await r.evaluate((e) => e.innerText)).includes("paste.example")) { await (await r.$("button")).click(); break; }
  }
  await page.waitForFunction(() => /paste\.example added to Allowed in this garden/.test(document.body.innerText));
  const cfg = await page.evaluate(async () => (await import("/src/api.js")).api.netConfig());
  const allowed = cfg.lists.find((l) => l.name === "Allowed in this garden");
  assert.deepEqual(allowed.entries, ["paste.example"]);
  assert.ok(cfg.gardens["payments-platform"].includes(allowed.id));
});

ui("with the garden sandboxed, its toolbar opens its network activity (#81)", async () => {
  await open("#/garden/payments-platform");
  await page.waitForSelector(".toolbar");
  assert.equal(await page.$eval(".toolbar", (t) => [...t.querySelectorAll("button")].find((b) => b.textContent.includes("Network")).hidden), true, "off: no button");
  // Same page (the mock keeps its state per page): switch it on, leave and come back.
  await page.evaluate(async () => (await import("/src/api.js")).api.netSetGardenSandbox("payments-platform", true));
  await page.click(".brand");
  await wait(300);
  await page.evaluate(() => { location.hash = "#/garden/payments-platform"; });
  await page.waitForSelector(".toolbar");
  await wait(200);
  await clickText(".toolbar button", "⛨ Network");
  await page.waitForSelector(".net-activity tbody tr");
  assert.equal(await page.$eval(".net-activity-pop select[aria-label=Garden]", (s) => s.value), "payments-platform");
});

ui("a prompt for one of the agents' own hosts offers the built-in list for the garden (#81)", async () => {
  await open("#/garden/payments-platform");
  await page.waitForSelector(".resume-bar");
  await clickText(".resume-bar button", "Resume all");
  await page.waitForSelector(".pane");
  await page.evaluate(() => window.cgMockEmit("net-prompt", { id: 7, key: "a", garden: "payments-platform", terminal: "Claude Code", host: "api.anthropic.com", port: 443, ips: [], timeout_secs: 60 }));
  await page.waitForSelector(".net-prompt .net-builtin");
  assert.match(await text(".net-builtin"), /hosts the agents need to run/);
  await clickText(".net-builtin button", "Allow all agent endpoints in this garden");
  await page.waitForFunction(() => !document.querySelector(".net-prompt"));
  const cfg = await page.evaluate(async () => (await import("/src/api.js")).api.netConfig());
  assert.ok(cfg.gardens["payments-platform"].includes("agent-endpoints"));
});

ui("the sandbox is switched on per garden in its settings, and only for that garden (#81)", async () => {
  await open("#/garden/payments-platform");
  await page.waitForSelector(".toolbar");
  await page.click("#settings");
  await clickText(".settings-tabs button", "Network");
  await page.waitForSelector(".network .net-switch");
  const box = ".network .net-switch input";
  assert.equal(await page.$eval(box, (b) => b.checked), false, "off unless turned on");
  assert.match(await text(".settings-body"), /only way out is the app's proxy/);
  await page.click(box);
  await page.waitForFunction(() => /Sandbox on/.test(document.body.innerText));
  const cfg = await page.evaluate(async () => (await import("/src/api.js")).api.netConfig());
  assert.deepEqual(cfg.sandboxed, ["payments-platform"]);
  // The app's own Network tab (the last one) names it.
  const tabs = await page.$$(".settings-tabs button");
  await tabs[tabs.length - 1].click();
  await page.waitForSelector(".network .net-on");
  assert.match(await text(".network .net-on"), /Sandboxed: payments-platform/);
});

ui("a garden's file rules are saved from its settings, and bad paths are refused (#81 files)", async () => {
  await open("#/garden/payments-platform");
  await page.waitForSelector(".toolbar");
  await page.click("#settings");
  await clickText(".settings-tabs button", "Network");
  await page.waitForSelector(".network .net-files");
  const body = await text(".settings-body");
  assert.match(body, /credentials, other logins and the app's own files are hidden/);
  assert.match(body, /Also writable/i);
  assert.equal(await page.$(".net-unenforced"), null, "the mock's Landlock mode is enforced");
  await page.click(".net-files summary");
  assert.match(await text(".net-files details"), /~\/\.ssh/);
  await page.type("textarea[name=files-writable]", "relative/path");
  await clickText(".net-files button", "Save file rules");
  await page.waitForFunction(() => /give a full path/.test(document.body.innerText));
  await page.$eval("textarea[name=files-writable]", (t) => { t.value = "~/notes"; });
  await page.type("textarea[name=files-visible]", "~/.ssh");
  await clickText(".net-files button", "Save file rules");
  await page.waitForFunction(() => /Saved: applies/.test(document.body.innerText));
  const cfg = await page.evaluate(async () => (await import("/src/api.js")).api.netConfig());
  assert.deepEqual(cfg.files["payments-platform"], { writable: ["~/notes"], hidden: [], visible: ["~/.ssh"] });
});

ui("planting a garden can turn its sandbox on (#81)", async () => {
  await open("#/new");
  assert.match(await text("#app"), /Sandbox this garden's agents/);
  await page.type("input[placeholder^='e.g.']", "Locked");
  await page.click("input[name=sandbox]");
  await clickText("#app .btn.primary", "Plant empty garden");
  await page.waitForFunction(() => /planting/i.test(document.body.innerText));
  const cfg = await page.evaluate(async () => (await import("/src/api.js")).api.netConfig());
  assert.equal(cfg.sandboxed.length, 1, JSON.stringify(cfg.sandboxed));
});
