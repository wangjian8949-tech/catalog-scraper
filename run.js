const fs = require("fs");
const path = require("path");
const { chromium } = require("playwright");

const TARGET_SECTIONS = [
  { key: "new-arrivals", label: "New Arrivals", keywords: ["new arrivals", "new in", "just in", "latest", "new"] },
  { key: "best-sellers", label: "Best Sellers", keywords: ["best sellers", "best seller", "bestsellers", "popular", "top sellers", "trending"] },
  { key: "dresses", label: "Dresses", keywords: ["dresses", "dress"] },
  { key: "sale", label: "Sale", keywords: ["sale", "clearance", "discount", "deals", "last chance"] }
];

const PRODUCT_CARD_SELECTORS = [
  ".product-card",
  ".grid-product",
  ".product-item",
  ".card-product",
  ".product",
  "[data-product-id]",
  "[class*='product-card']",
  "[class*='product-item']",
  "li[class*='product']",
  "article[class*='product']",
  ".collection-grid .grid__item",
  ".products-grid > *"
];

const PRICE_REGEX = /([$€£]\s?\d+[\d,.]*|\d+[\d,.]*\s?(usd|eur|gbp|aud|cad))/i;

function safeName(input) {
  return input.replace(/^https?:\/\//, "").replace(/[\/:?&#=%]+/g, "_").replace(/_+/g, "_").replace(/^_+|_+$/g, "");
}

function ensureDir(dir) {
  fs.mkdirSync(dir, { recursive: true });
}

function parseArgs() {
  const args = process.argv.slice(2);
  const getArg = (name, fallback) => {
    const idx = args.indexOf(name);
    return idx >= 0 && args[idx + 1] ? args[idx + 1] : fallback;
  };

  return {
    sitesFile: getArg("--sites", "sites.txt"),
    outDir: getArg("--out", "out")
  };
}

async function gotoWithRetries(page, url, options = {}) {
  const attempts = options.attempts || 3;
  const timeout = options.timeout || 90000;
  const debugDir = options.debugDir;
  const waitUntil = options.waitUntil || "domcontentloaded";

  let lastError;
  for (let i = 1; i <= attempts; i++) {
    try {
      await page.goto(url, { waitUntil, timeout });
      await page.waitForTimeout(800 + i * 400);
      return;
    } catch (error) {
      lastError = error;
      if (debugDir) {
        ensureDir(debugDir);
        const screenshotPath = path.join(debugDir, `goto-failure-attempt-${i}.png`);
        await page.screenshot({ path: screenshotPath, fullPage: true }).catch(() => {});
      }
      if (i < attempts) {
        await page.waitForTimeout(1500 * i);
      }
    }
  }
  throw new Error(`Failed to load ${url}: ${lastError?.message || "Unknown error"}`);
}

async function waitForReady(page) {
  const checks = [
    "header a",
    "nav a",
    "main",
    "a[href*='/collections/']",
    "a[href*='/products/']",
    ".product, .product-card, .collection"
  ];

  for (const selector of checks) {
    try {
      await page.waitForSelector(selector, { timeout: 9000, state: "attached" });
      return;
    } catch {
      // Try next selector.
    }
  }

  await page.waitForTimeout(1200);
}

function scoreLink(target, link) {
  const content = `${link.text} ${link.href}`.toLowerCase();
  let score = 0;
  for (const keyword of target.keywords) {
    if (content.includes(keyword)) score += 4;
  }
  if (link.text.length > 1) score += 1;
  if (/\/(collections|category|shop|products|c)\//i.test(link.href)) score += 2;
  if (/\/(blogs|pages|account|cart|policy|help)/i.test(link.href)) score -= 3;
  return score;
}

function pickSectionLinks(links) {
  const picked = {};
  const usedHrefs = new Set();

  for (const target of TARGET_SECTIONS) {
    const candidates = links
      .map(link => ({ link, score: scoreLink(target, link) }))
      .filter(item => item.score > 1)
      .sort((a, b) => b.score - a.score);

    const chosen = candidates.find(item => !usedHrefs.has(item.link.href));
    if (chosen) {
      picked[target.key] = { label: target.label, href: chosen.link.href, source: "keyword" };
      usedHrefs.add(chosen.link.href);
    }
  }

  const fallbackCandidates = links
    .filter(link => /\/(collections|category|shop|products|sale|new|catalog|women|men)/i.test(link.href))
    .sort((a, b) => a.text.length - b.text.length);

  for (const target of TARGET_SECTIONS) {
    if (!picked[target.key]) {
      const fallback = fallbackCandidates.find(link => !usedHrefs.has(link.href));
      if (fallback) {
        picked[target.key] = { label: target.label, href: fallback.href, source: "fallback" };
        usedHrefs.add(fallback.href);
      }
    }
  }

  return picked;
}

async function collectLinks(page) {
  return page.evaluate(() => {
    const toAbs = (href) => {
      try {
        return new URL(href, location.href).href;
      } catch {
        return null;
      }
    };

    const blocks = [
      ...document.querySelectorAll("header a, nav a, main a, .menu a, .site-nav a, .navigation a, a[href*='/collections/'], a[href*='/category/']")
    ];

    const links = blocks
      .map(a => ({
        href: toAbs(a.getAttribute("href") || ""),
        text: (a.textContent || "").replace(/\s+/g, " ").trim()
      }))
      .filter(item => item.href && item.text && !item.href.startsWith("javascript:"));

    const dedup = new Map();
    for (const item of links) {
      const key = `${item.href}::${item.text.toLowerCase()}`;
      if (!dedup.has(key)) dedup.set(key, item);
    }

    return [...dedup.values()];
  });
}

async function autoScroll(page, maxSteps = 8) {
  for (let i = 0; i < maxSteps; i++) {
    await page.evaluate(() => {
      window.scrollBy({ top: window.innerHeight * 0.9, behavior: "instant" });
    });
    await page.waitForTimeout(600);
  }
  await page.evaluate(() => window.scrollTo({ top: 0, behavior: "instant" }));
}

async function extractProducts(page, sectionLabel, minCount = 12) {
  await waitForReady(page);
  await autoScroll(page, 10);

  const results = await page.evaluate(
    ({ selectors, priceRegexSource, minCountLocal }) => {
      const priceRegex = new RegExp(priceRegexSource, "i");
      const toAbs = (href) => {
        try {
          return new URL(href, location.href).href;
        } catch {
          return null;
        }
      };

      const clean = (text) => (text || "").replace(/\s+/g, " ").trim();

      const getPriceText = (el) => {
        const priceNodes = el.querySelectorAll("[class*='price'], .money, [data-price], .price-item, .product-price");
        for (const node of priceNodes) {
          const txt = clean(node.textContent);
          if (priceRegex.test(txt)) return txt;
        }
        const fallback = clean(el.textContent || "");
        const match = fallback.match(priceRegex);
        return match ? match[0] : "";
      };

      const products = [];
      const seen = new Set();

      const candidateCards = [];
      for (const selector of selectors) {
        for (const el of document.querySelectorAll(selector)) {
          candidateCards.push(el);
        }
      }

      const collectFromCard = (card) => {
        const linkEl = card.querySelector("a[href]") || card.closest("a[href]");
        const href = linkEl ? toAbs(linkEl.getAttribute("href") || "") : null;
        const title = clean(
          card.querySelector("[class*='title'], h1, h2, h3, h4, .product-name, .card__heading")?.textContent ||
          linkEl?.getAttribute("aria-label") ||
          linkEl?.textContent ||
          card.querySelector("img")?.getAttribute("alt") ||
          ""
        );

        const imgEl = card.querySelector("img");
        const image = imgEl
          ? toAbs(imgEl.getAttribute("src") || imgEl.getAttribute("data-src") || imgEl.getAttribute("data-original-src") || "")
          : null;

        const price = getPriceText(card);
        const key = `${href || ""}::${title.toLowerCase()}`;
        if (!title || seen.has(key)) return;

        if (href || image) {
          seen.add(key);
          products.push({ title, price, image, link: href });
        }
      };

      for (const card of candidateCards) {
        collectFromCard(card);
      }

      if (products.length < minCountLocal) {
        const anchors = document.querySelectorAll("a[href]");
        for (const a of anchors) {
          const href = toAbs(a.getAttribute("href") || "");
          if (!href || !/(product|products|item|shop)/i.test(href)) continue;
          const title = clean(a.getAttribute("aria-label") || a.textContent || a.querySelector("img")?.getAttribute("alt") || "");
          const image = toAbs(a.querySelector("img")?.getAttribute("src") || a.querySelector("img")?.getAttribute("data-src") || "");
          const container = a.closest("li, article, div") || a;
          const price = getPriceText(container);
          const key = `${href}::${title.toLowerCase()}`;
          if (!title || seen.has(key)) continue;
          seen.add(key);
          products.push({ title, price, image, link: href });
          if (products.length >= minCountLocal * 2) break;
        }
      }

      return products;
    },
    {
      selectors: PRODUCT_CARD_SELECTORS,
      priceRegexSource: PRICE_REGEX.source,
      minCountLocal: minCount
    }
  );

  return results.slice(0, Math.max(minCount, results.length));
}

function renderSitePage(siteUrl, sections) {
  const rows = sections
    .map(section => {
      const cards = section.products
        .map(
          item => `
            <div class="card">
              <a href="${item.link || "#"}" target="_blank" rel="noopener noreferrer">
                ${item.image ? `<img src="${item.image}" alt="${item.title}">` : "<div class=\"img-placeholder\">No image</div>"}
              </a>
              <h4>${item.title}</h4>
              <p>${item.price || ""}</p>
              <a href="${item.link || "#"}" target="_blank" rel="noopener noreferrer">View product</a>
            </div>
          `
        )
        .join("\n");

      return `
        <section>
          <h2>${section.label} <small>(${section.products.length})</small></h2>
          <p>Source: ${section.url || "N/A"} (${section.source || "n/a"})</p>
          <div class="grid">${cards || "<p>No products found.</p>"}</div>
        </section>
      `;
    })
    .join("\n");

  return `<!doctype html>
<html>
  <head>
    <meta charset="utf-8" />
    <title>${siteUrl}</title>
    <style>
      body { font-family: Arial, sans-serif; margin: 16px; }
      .grid { display: grid; grid-template-columns: repeat(auto-fill, minmax(190px, 1fr)); gap: 12px; }
      .card { border: 1px solid #ddd; border-radius: 8px; padding: 8px; background:#fff; }
      .card img, .img-placeholder { width: 100%; height: 180px; object-fit: cover; background: #f4f4f4; display:block; }
      .img-placeholder { display:flex; align-items:center; justify-content:center; color:#555; font-size:12px; }
      h4 { font-size: 14px; min-height: 36px; }
      p { margin: 6px 0; color: #222; }
      section { margin-bottom: 24px; }
    </style>
  </head>
  <body>
    <h1>${siteUrl}</h1>
    ${rows}
  </body>
</html>`;
}

function renderIndex(entries) {
  const items = entries
    .map(
      item => `
      <li>
        <a href="./${item.file}">${item.url}</a>
        <ul>
          ${item.sections
            .map(sec => `<li>${sec.label}: ${sec.count} products (${sec.source || "n/a"})</li>`)
            .join("")}
        </ul>
      </li>
    `
    )
    .join("\n");

  return `<!doctype html>
<html>
  <head><meta charset="utf-8"/><title>Scrape Summary</title></head>
  <body>
    <h1>Catalog Scrape Summary</h1>
    <ul>${items}</ul>
  </body>
</html>`;
}

async function scrapeSite(browser, siteUrl, outDir) {
  const domain = safeName(new URL(siteUrl).hostname || siteUrl);
  const debugDir = path.join(outDir, "_debug", domain);
  ensureDir(debugDir);

  const context = await browser.newContext({
    userAgent:
      "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/123.0.0.0 Safari/537.36",
    viewport: { width: 1440, height: 900 },
    locale: "en-US",
    timezoneId: "America/New_York"
  });

  await context.route("**/*", route => {
    const type = route.request().resourceType();
    if (type === "font" || type === "media") {
      route.abort();
      return;
    }
    route.continue();
  });

  const page = await context.newPage();
  const errors = [];

  try {
    await gotoWithRetries(page, siteUrl, { debugDir });
    await waitForReady(page);

    const allLinks = await collectLinks(page);
    const sectionLinks = pickSectionLinks(allLinks);

    const sections = [];

    for (const target of TARGET_SECTIONS) {
      const selected = sectionLinks[target.key] || { label: target.label, href: siteUrl, source: "homepage-fallback" };
      let products = [];

      try {
        await gotoWithRetries(page, selected.href, { debugDir, attempts: 2 });
        products = await extractProducts(page, target.label, 12);
      } catch (error) {
        const screenshotPath = path.join(debugDir, `${target.key}-error.png`);
        await page.screenshot({ path: screenshotPath, fullPage: true }).catch(() => {});
        errors.push({ section: target.label, message: error.message });
      }

      sections.push({
        key: target.key,
        label: target.label,
        url: selected.href,
        source: selected.source,
        products: products.slice(0, Math.max(12, products.length))
      });
    }

    const sitePageFile = `${domain}.html`;
    fs.writeFileSync(path.join(outDir, sitePageFile), renderSitePage(siteUrl, sections), "utf-8");
    fs.writeFileSync(path.join(outDir, `${domain}.json`), JSON.stringify({ siteUrl, sections, errors }, null, 2), "utf-8");

    return {
      ok: sections.some(section => section.products.length > 0),
      siteUrl,
      file: sitePageFile,
      sections: sections.map(section => ({ label: section.label, count: section.products.length, source: section.source })),
      errors
    };
  } finally {
    await context.close();
  }
}

async function main() {
  const { sitesFile, outDir } = parseArgs();
  ensureDir(outDir);

  const sites = fs
    .readFileSync(sitesFile, "utf-8")
    .split(/\r?\n/)
    .map(line => line.trim())
    .filter(Boolean);

  if (!sites.length) throw new Error("sites.txt is empty");

  const browser = await chromium.launch({ headless: true });

  const summary = [];
  const allErrors = [];

  try {
    for (const site of sites) {
      console.log(`\\n=== Scraping: ${site}`);
      try {
        const result = await scrapeSite(browser, site, outDir);
        summary.push(result);
        if (result.errors.length) {
          allErrors.push({ site, errors: result.errors });
        }
        const totalProducts = result.sections.reduce((sum, sec) => sum + sec.count, 0);
        console.log(`Sections scraped: ${result.sections.length}, products: ${totalProducts}, status: ${result.ok ? "SUCCESS" : "FAILED"}`);
      } catch (error) {
        console.error(`Site failed: ${site}`, error.message);
        summary.push({ ok: false, siteUrl: site, file: "", sections: [], errors: [{ section: "site", message: error.message }] });
        allErrors.push({ site, errors: [{ section: "site", message: error.message }] });
      }
    }
  } finally {
    await browser.close();
  }

  fs.writeFileSync(path.join(outDir, "errors.json"), JSON.stringify(allErrors, null, 2), "utf-8");

  const indexEntries = summary.filter(item => item.file);
  fs.writeFileSync(path.join(outDir, "index.html"), renderIndex(indexEntries), "utf-8");

  const successCount = summary.filter(item => item.ok).length;
  const failCount = summary.length - successCount;

  console.log("\\n=== Final Summary ===");
  console.log(`Total sites: ${summary.length}`);
  console.log(`Success: ${successCount}`);
  console.log(`Failed: ${failCount}`);
  console.log(`Output directory: ${outDir}`);
}

main().catch(error => {
  console.error(error);
  process.exit(1);
});
