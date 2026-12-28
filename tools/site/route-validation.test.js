import { createHash } from "node:crypto";
import assert from "node:assert/strict";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { ToolNavigation } from "../../src/solver/ToolNavigation.js";
import fs from "node:fs";
import path from "node:path";
import zlib from "node:zlib";

import { DAILY_CHALLENGES } from "../../src/daily/challenges.js";
import { bogotaDateFromInstant, getPublishedChallenges } from "../../src/daily/challenge-model.js";
import { dailyResponse } from "../../api/daily-challenge.js";
import { scheduledChallenge } from "../../src/daily/schedule.js";

const root = path.resolve(import.meta.dirname, "..", "..");
const dist = path.join(root, "dist");
const read = (relative) => fs.readFileSync(path.join(dist, relative), "utf8");
assert.equal(fs.existsSync(path.join(dist, "index.html")), true, "Run npm run build before route validation.");

const canonicalDate = bogotaDateFromInstant();
const published = getPublishedChallenges(DAILY_CHALLENGES, canonicalDate);
const htmlFiles = [];
function walk(directory) {
  for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
    const target = path.join(directory, entry.name);
    if (entry.isDirectory()) walk(target);
    else if (entry.name.endsWith(".html")) htmlFiles.push(target);
  }
}
walk(dist);

const resolveLocal = (href) => {
  const clean = href.split("#")[0].split("?")[0];
  if (!clean || /^(?:https?:|mailto:|tel:)/.test(clean)) return null;
  if (clean === "/") return path.join(dist, "index.html");
  if (clean.endsWith("/")) return path.join(dist, clean.slice(1), "index.html");
  return path.join(dist, clean.replace(/^\//, ""));
};

for (const file of htmlFiles) {
  const html = fs.readFileSync(file, "utf8");
  for (const match of html.matchAll(/\b(?:href|src)="([^"]+)"/g)) {
    const target = resolveLocal(match[1]);
    if (target) assert.equal(fs.existsSync(target), true, `${path.relative(dist, file)} -> ${match[1]}`);
  }
}
console.log(`PASS: ${htmlFiles.length} built HTML files have resolvable local links and assets`);

const sitemap = read("sitemap.xml");
const sitemapUrls = [...sitemap.matchAll(/<loc>([^<]+)<\/loc>/g)].map((match) => match[1]);
assert.equal(new Set(sitemapUrls).size, sitemapUrls.length, "sitemap URLs must be unique");
assert.equal(sitemapUrls.filter((url) => url === "https://wordcabin.com/daily-word-challenge/").length, 1);
assert.equal(sitemapUrls.some((url) => /daily-word-challenge\/\d{4}-\d{2}-\d{2}/.test(url)), false);
const archive = read("daily-word-challenge/index.html");
assert.match(archive, /meta name="robots" content="index, follow"/);
assert.match(archive, /rel="canonical" href="https:\/\/wordcabin\.com\/daily-word-challenge\/"/);
for (const challenge of published) {
  const page = read(`daily-word-challenge/${challenge.date}/index.html`);
  const head = page.slice(0, page.indexOf("</head>"));
  assert.match(head, /meta name="robots" content="noindex, follow"/);
  assert.match(head, new RegExp(`https://wordcabin\\.com/daily-word-challenge/${challenge.date}/`));
  assert.equal(head.toLowerCase().includes(challenge.answer), false);
}
for (const challenge of DAILY_CHALLENGES.filter((entry) => entry.date > canonicalDate)) {
  assert.equal(fs.existsSync(path.join(dist, "daily-word-challenge", challenge.date)), false);
}
assert.equal(fs.existsSync(path.join(dist, "daily-word-challenge", "2099-01-01")), false);
console.log("PASS: sitemap, canonical, index/noindex, answer-spoiler, future-route, and unknown-route policy");

const manifestPath = path.join(dist, ".vite", "manifest.json");
assert.equal(fs.existsSync(manifestPath), true, "Vite manifest is required for asset-graph verification");
const manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8"));
const dailyEntry = Object.values(manifest).find((entry) => entry.src === "src/daily/DailyChallengeApp.jsx");
const solverEntry = Object.values(manifest).find((entry) => entry.src === "src/solver/SolverApp.jsx");
const sharedToolEntry = Object.values(manifest).find((entry) => entry.src === "src/solver/WordSolver.jsx");
assert.ok(dailyEntry, "daily chunk must be present in Vite manifest");
assert.ok(solverEntry, "solver chunk must be present in Vite manifest");
assert.ok(sharedToolEntry, "shared tool chunk must exist");
const dictionaryFile = sharedToolEntry.file;
assert.notEqual(dailyEntry.file, dictionaryFile);
const collectStaticImports = (entry, found = new Set()) => {
  for (const key of entry.imports ?? []) {
    if (found.has(key)) continue;
    found.add(key);
    if (manifest[key]) collectStaticImports(manifest[key], found);
  }
  return found;
};
const dailyStaticImports = collectStaticImports(dailyEntry);
assert.equal(dailyStaticImports.has("src/solver/WordSolver.jsx"), false);
assert.equal(dailyStaticImports.has(sharedToolEntry.file), false);
assert.equal(dailyStaticImports.has("src/solver/SolverApp.jsx"), false);
assert.equal(dailyStaticImports.has(solverEntry.file), false);
assert.equal(archive.includes(dictionaryFile), false, "archive HTML must not eagerly reference the solver/dictionary chunk");
const dictionaryChunk = fs.readFileSync(path.join(dist, dictionaryFile), "utf8");
assert.match(dictionaryChunk, /zymurgy/, "shared solver chunk should contain the production dictionary marker");
const dictionaryChunks = Object.values(manifest).filter(entry => entry.file.endsWith(".js") && read(entry.file).includes("zymurgy"));
assert.equal(dictionaryChunks.length, 1, "dictionary must appear in exactly one emitted chunk");
assert.ok(collectStaticImports(solverEntry).has("src/solver/WordSolver.jsx"), "homepage must reuse the shared tool chunk");
for (const route of ["anagram-solver", "scrabble-word-finder"]) {
  const html = read(`${route}/index.html`);
  assert.match(html, /id="tool-root" data-tool-mode="(?:anagram|tile-game)"/);
  assert.ok(html.includes(`src="/${manifest["index.html"].file}"`), "tool page must use current bootstrap");
  assert.ok(html.includes(`href="https://wordcabin.com/${route}/"`));
  assert.match(html, /content="index, follow"/);
  assert.ok(html.indexOf('id="tool-root"') < html.indexOf('<ol class="steps">'), "tool must precede guide");
  assert.match(html, /Related tools:/);
  assert.match(html, /href="#tool"/);
  assert.equal((html.match(/<h1>/g) || []).length, 1);
  assert.ok(read(manifest["index.html"].file).includes(sharedToolEntry.file.split("/").at(-1)), "bootstrap loads shared tool entry");
}
console.log("PASS: tool mounts, current assets, preserved SEO/guides/navigation and one shared dictionary chunk");
assert.doesNotMatch(
  fs.readFileSync(path.join(dist, dailyEntry.file), "utf8"),
  /zymurgy/,
  "daily chunk must not contain the production dictionary marker",
);
const fileForManifestKey = (key) => manifest[key]?.file;
const dailyFiles = new Set([
  manifest["index.html"].file,
  dailyEntry.file,
  ...[...collectStaticImports(dailyEntry)].map(fileForManifestKey).filter(Boolean),
]);
const gzipBytes = (relative) => zlib.gzipSync(fs.readFileSync(path.join(dist, relative))).length;
const dailyJavaScriptGzip = [...dailyFiles].reduce((total, file) => total + gzipBytes(file), 0);
assert.ok(dailyJavaScriptGzip < 100 * 1024, `daily JavaScript gzip budget exceeded: ${dailyJavaScriptGzip} bytes`);
console.log(
  `PASS: daily asset graph is isolated from ${dictionaryFile}; eager daily JavaScript is ${dailyJavaScriptGzip} gzip bytes`,
);
console.log("=== ROUTE_VALIDATION_TESTS_COMPLETE ===");

const analyticsEntry = manifest["src/analytics/bootstrap.js"];
assert.ok(analyticsEntry, "analytics must have a standalone entry for static pages");
assert.equal(collectStaticImports(analyticsEntry).size, 0, "static analytics must not load React or the dictionary");
assert.doesNotMatch(read(analyticsEntry.file), /zymurgy|plausible\.io/);
assert.ok(collectStaticImports(manifest["index.html"]).has("src/analytics/bootstrap.js"));
for (const route of ["privacy", "advertising", "word-unscrambler"]) {
  const html = read(`${route}/index.html`);
  assert.equal(html.split(`src="/${analyticsEntry.file}"`).length - 1, 1);
  assert.equal(html.includes(dictionaryFile), false);
  for (const css of analyticsEntry.css || []) assert.ok(html.includes(`href="/${css}"`));
}
console.log("PASS: one lightweight current analytics entry on static pages; all app routes share the adapter");

// Exercise the real built shell, not the unit-test fixture. Vercel routing itself
// still needs hosted acceptance; these checks prove the function's output contract.
const hosting = JSON.parse(fs.readFileSync(path.join(root, 'vercel.json'), 'utf8'));
assert.equal(hosting.buildCommand, 'npm run build');
assert.equal(hosting.framework, 'vite');
assert.equal(hosting.cleanUrls, true);
assert.equal(hosting.functions['api/daily-challenge.js'].includeFiles, 'dist/_runtime/daily-shell.txt');
assert.deepEqual(hosting.rewrites, [{source:'/daily-word-challenge/:date/', destination:'/api/daily-challenge?date=:date'}, {source:'/daily-word-challenge/:date', destination:'/api/daily-challenge?date=:date'}]);
// The Daily function needs exactly one empty mount. Only the homepage
// receives the static navigation after the generators consume this shell.
const shell = read("_runtime/daily-shell.txt");
const mount = '<div id="root"></div>';
assert.equal(shell.split(mount).length, 2);
assert.ok(shell.includes("/" + manifest["index.html"].file));
const toolLinks = renderToStaticMarkup(createElement(ToolNavigation));
const homeMount = '<div id="root"><a href="/word-ladder/">Word Ladder</a>' + toolLinks + '</div>';
assert.equal(read("index.html"), shell.replace(mount, homeMount));
assert.equal(dailyResponse("2026-11-03", {
  now: new Date("2026-11-03T17:00:00Z"), readShell: () => read("index.html")
}).status, 503, "a populated home page is not a valid runtime shell");
const ladderPage = read("word-ladder/index.html");
const ladderURL = "https://wordcabin.com/word-ladder/";
assert.equal(sitemapUrls.filter(url => url === ladderURL).length, 1);
assert.ok(ladderPage.includes('rel="canonical" href="' + ladderURL + '"'));
assert.doesNotMatch(ladderPage, /<iframe|<script[^>]+src=|googletagmanager|google-analytics/i);
assert.ok(ladderPage.includes('id="word"') && ladderPage.includes('id="mode"'));
assert.ok(!ladderPage.includes(dictionaryFile));
console.log("PASS: isolated Daily shell, exact static home navigation and native Ladder");
// Freeze the owner-reviewed vocabulary and check shortest scores independently.
const vocabulary = ladderPage.match(/const words=new Set\('([A-Z ]+)'/)[1];
assert.equal(createHash("sha256").update(vocabulary).digest("hex"), "ade77803757eb7bdf027071567af2b27bcdf7d933783163e6f1ed2a89a8570bc");
const allowed = new Set(vocabulary.split(" "));
assert.equal(allowed.size, 2282);
const pairs = JSON.parse(ladderPage.match(/const puzzles=(\[.*?\]);/)[1].replaceAll("'", '"'));
assert.deepEqual(pairs.map(pair => pair.join("-")),
  ["COLD-WARM", "HEAD-TAIL", "LEAD-GOLD", "SHIP-DOCK", "DARK-LAMP", "SAND-SURF", "MOON-STAR"]);
function shortest([start, target]) {
  const queue = [start];
  const steps = new Map([[start, 0]]);
  for (const current of queue) {
    if (current === target) return steps.get(current);
    for (let pos = 0; pos < 4; pos++) {
      for (const letter of "ABCDEFGHIJKLMNOPQRSTUVWXYZ") {
        const next = current.slice(0, pos) + letter + current.slice(pos + 1);
        if (!allowed.has(next) || steps.has(next)) continue;
        steps.set(next, steps.get(current) + 1);
        queue.push(next);
      }
    }
  }
  return Infinity;
}
assert.deepEqual(pairs.map(shortest), [4, 5, 3, 6, 4, 5, 5]);
console.log("PASS: approved vocabulary and all seven shortest scores");
const v2Dates = Array.from({length:90}, (_,i)=>new Date(Date.parse('2026-11-03T00:00:00Z')+i*86400000).toISOString().slice(0,10));
for (const date of [...new Set(['2026-09-22','2026-09-23','2026-09-24','2026-11-02','2026-11-03','2026-12-31','2027-01-01','2027-02-01','2028-02-29','2031-07-18',...v2Dates])]) {
  const result = dailyResponse(date, {now:new Date(`${date}T17:00:00Z`)});
  assert.equal(result.status, 200);
  const puzzle=scheduledChallenge(date,date);
  const head=result.body.split('</head>')[0];
  const metadata=[head.match(/<title>(.*?)<\/title>/s)?.[1]||'', ...[...head.matchAll(/<meta[^>]+content="([^"]*)"/g)].map(m=>m[1])].join(' ').toLowerCase();
  assert.equal(metadata.includes(puzzle.answer),false,'runtime metadata values must not reveal answer');
  if(puzzle.isRepeat)assert.match(result.body,/Repeat challenge from the collection/);
  assert.equal(result.headers['Cache-Control'], 'no-store');
  assert.ok(result.body.includes(`https://wordcabin.com/daily-word-challenge/${date}/`));
  assert.ok(result.body.includes(`/${manifest['index.html'].file}`));
  assert.ok(!result.body.includes(dictionaryFile));
  for (const [,href] of result.body.matchAll(/\b(?:href|src)="([^"]+)"/g)) {
    if (/^\/daily-word-challenge\/\d{4}-\d{2}-\d{2}\/$/.test(href)) {
      assert.ok(scheduledChallenge(href.split('/')[2], date), `unpublished navigation: ${href}`);
    } else {
      const target = resolveLocal(href);
      if (target) assert.ok(fs.existsSync(target), `runtime missing asset/link: ${href}`);
    }
  }
}
for (const date of ['2026-02-30','2026-9-22','2026-09-17','2026-11-04','../../secrets']) {
  assert.equal(dailyResponse(date,{now:new Date('2026-11-03T17:00:00Z')}).status,404);
}
assert.equal(dailyResponse('2026-11-03',{now:new Date('2026-11-03T17:00:00Z'),readShell:()=>''}).status,503);
console.log('PASS: runtime historical/current/future-date simulation uses actual hashed assets, valid navigation, no dictionary, no cached 404, and preserved Vercel build settings');
