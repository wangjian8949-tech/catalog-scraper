const fs = require("fs");
const path = require("path");
const { chromium } = require("playwright");

function safeName(u) {
  return u.replace(/^https?:\/\//, "").replace(/[^\w.-]+/g, "_");
}

async function main() {
  const args = process.argv.slice(2);
  const sitesFile = args[args.indexOf("--sites") + 1] || "sites.txt";
  const outDir = args[args.indexOf("--out") + 1] || "out";

  const sites = fs
    .readFileSync(sitesFile, "utf-8")
    .split(/\r?\n/)
    .map(s => s.trim())
    .filter(Boolean);

  if (!sites.length) throw new Error("sites.txt is empty");

  fs.mkdirSync(outDir, { recursive: true });

  const browser = await chromium.launch({ headless: true });
  const page = await browser.newPage();

  for (const url of sites) {
    console.log("Visiting:", url);
    await page.goto(url, { waitUntil: "domcontentloaded", timeout: 60000 });

    const title = await page.title();
    const html = await page.content();

    const name = safeName(url);
    const file = path.join(outDir, `${name}.html`);
    fs.writeFileSync(file, html, "utf-8");

    console.log("  title:", title);
    console.log("  saved:", file);
  }

  await browser.close();
  console.log("Done.");
}

main().catch(err => {
  console.error(err);
  process.exit(1);
});