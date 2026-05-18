const http = require("http");
const fs = require("fs/promises");
const path = require("path");
const crypto = require("crypto");

const PORT = Number(process.env.PORT || 3000);
const HOST = process.env.HOST || "0.0.0.0";
const PUBLIC_DIR = path.join(__dirname, "public");
const MAX_RESULTS_PER_SOURCE = 30;
const ARTICLE_CHECK_LIMIT = 90;
const LEAD_MAX_CHARS = 64;
const OFFICIAL_FEED_ITEMS_PER_FEED = 12;

const PUBLIC_AGENCY_DOMAINS = [
  "mlit.go.jp",
  "env.go.jp",
  "meti.go.jp",
  "mhlw.go.jp",
  "maff.go.jp",
  "soumu.go.jp",
  "mext.go.jp",
  "digital.go.jp",
  "cao.go.jp",
  "e-gov.go.jp",
  "data.go.jp",
];

const PUBLIC_AGENCY_FEEDS = [
  { name: "国土交通省 プレスリリース", url: "https://www.mlit.go.jp/pressrelease.rdf" },
  { name: "国土交通省 新着情報", url: "https://www.mlit.go.jp/index.rdf" },
  { name: "国土交通省 災害情報", url: "https://www.mlit.go.jp/saigai.rdf" },
  { name: "内閣府 報道発表", url: "https://www.cao.go.jp/rss/news.rdf" },
  { name: "総務省 新着情報", url: "https://www.soumu.go.jp/news.rdf" },
  { name: "農林水産省 新着情報", url: "https://www.maff.go.jp/rss.xml" },
  { name: "経済産業省 ニュースリリース", url: "https://www.meti.go.jp/ml_index_release_atom.xml" },
  { name: "厚生労働省 新着情報", url: "https://www.mhlw.go.jp/stf/news.rdf" },
  { name: "デジタル庁 新着・更新情報", url: "https://www.digital.go.jp/rss/news.xml" },
  { name: "e-Gov パブリックコメント", url: "https://public-comment.e-gov.go.jp/rss/pcm_list.xml" },
];

const SEARCH_SOURCES = [
  {
    id: "google",
    label: "Googleニュース",
    kind: "google-news",
    buildQuery: (keyword) => keyword,
  },
  {
    id: "nikkei",
    label: "日経新聞",
    kind: "google-news",
    buildQuery: (keyword) => `${keyword} site:nikkei.com`,
  },
  {
    id: "newspicks",
    label: "NewsPicks",
    kind: "google-news",
    buildQuery: (keyword) => `${keyword} site:newspicks.com`,
  },
  {
    id: "public-agencies",
    label: "公的機関",
    kind: "official-public",
    buildQuery: (keyword) => `${keyword} (${PUBLIC_AGENCY_DOMAINS.map((domain) => `site:${domain}`).join(" OR ")})`,
  },
  {
    id: "gdelt",
    label: "GDELTニュース索引",
    kind: "gdelt",
    buildQuery: (keyword) => keyword,
  },
];

const MIME_TYPES = new Map([
  [".html", "text/html; charset=utf-8"],
  [".css", "text/css; charset=utf-8"],
  [".js", "text/javascript; charset=utf-8"],
  [".json", "application/json; charset=utf-8"],
  [".svg", "image/svg+xml"],
]);

const server = http.createServer(async (req, res) => {
  try {
    const requestUrl = new URL(req.url, `http://${req.headers.host}`);

    if (requestUrl.pathname === "/api/health") {
      sendJson(res, 200, { ok: true, sources: SEARCH_SOURCES.map(({ id, label }) => ({ id, label })) });
      return;
    }

    if (requestUrl.pathname === "/api/search") {
      await handleSearch(requestUrl, res);
      return;
    }

    await serveStatic(requestUrl.pathname, res);
  } catch (error) {
    console.error(error);
    sendJson(res, 500, {
      error: "SERVER_ERROR",
      message: "検索処理で問題が発生しました。",
      detail: error instanceof Error ? error.message : String(error),
    });
  }
});

server.listen(PORT, HOST, () => {
  const visibleHost = HOST === "0.0.0.0" ? "localhost" : HOST;
  console.log(`Article search app is running at http://${visibleHost}:${PORT}`);
});

async function handleSearch(requestUrl, res) {
  const keyword = normalizeKeyword(requestUrl.searchParams.get("q") || "");
  const bodyCheck = requestUrl.searchParams.get("body") !== "0";
  const strictBody = requestUrl.searchParams.get("strictBody") === "1";
  const period = parsePeriod(requestUrl.searchParams.get("period"));
  const periodStart = getPeriodStart(period);
  const selectedSources = parseSelectedSources(requestUrl.searchParams.get("sources"));

  if (!keyword) {
    sendJson(res, 400, { error: "EMPTY_KEYWORD", message: "検索ワードを入力してください。" });
    return;
  }

  const sourceResults = await Promise.allSettled(
    selectedSources.map((source) => searchSource(source, keyword, { bodyCheck }))
  );

  const warnings = [];
  const collected = [];

  sourceResults.forEach((result, index) => {
    const source = selectedSources[index];
    if (result.status === "fulfilled") {
      collected.push(...result.value);
    } else {
      warnings.push({
        source: source.label,
        message: `${source.label}の検索結果を取得できませんでした。`,
        detail: result.reason instanceof Error ? result.reason.message : String(result.reason),
      });
    }
  });

  let results = dedupeResults(collected)
    .sort(compareByPublishedAtDesc)
    .slice(0, ARTICLE_CHECK_LIMIT);

  results = results.map((item) => ({
    ...item,
    metadataMatch: containsKeyword(`${item.title} ${item.snippet} ${item.sourceName}`, keyword),
    bodyMatch: false,
    bodyStatus: bodyCheck ? "pending" : "skipped",
    excerpt: "",
    leadText: buildLeadText([item.snippet], item.title),
    reason: "",
  }));

  if (bodyCheck) {
    results = await mapWithConcurrency(results, 5, async (item) => {
      const bodyResult = await checkArticleBody(item.url, keyword, item);
      return {
        ...item,
        url: bodyResult.finalUrl || item.url,
        bodyMatch: bodyResult.match,
        bodyStatus: bodyResult.status,
        excerpt: bodyResult.excerpt,
        leadText: bodyResult.leadText || item.leadText,
        reason: bodyResult.reason,
      };
    });
  }

  const matched = results.filter((item) => {
    if (strictBody) return item.bodyMatch;
    return item.metadataMatch || item.bodyMatch;
  });

  const filtered = matched.filter((item) => isWithinPeriod(item.publishedAt, periodStart));

  filtered.sort(compareByPublishedAtDesc);

  sendJson(res, 200, {
    keyword,
    generatedAt: new Date().toISOString(),
    results: filtered,
    warnings,
    summary: {
      total: filtered.length,
      bodyConfirmed: filtered.filter((item) => item.bodyMatch).length,
      metadataMatched: filtered.filter((item) => item.metadataMatch).length,
      unavailableBody: filtered.filter((item) => item.bodyStatus === "unavailable").length,
      period,
      periodLabel: getPeriodLabel(period),
      periodStart: periodStart ? periodStart.toISOString() : "",
      sources: selectedSources.map(({ id, label }) => ({ id, label })),
    },
  });
}

async function searchSource(source, keyword, options = {}) {
  if (source.kind === "official-public") {
    return searchOfficialPublic(source, keyword, options);
  }
  if (source.kind === "gdelt") {
    return searchGdelt(source, keyword);
  }
  return searchGoogleNews(source, keyword);
}

async function searchOfficialPublic(source, keyword, options = {}) {
  const siteSearchSource = {
    ...source,
    kind: "google-news",
    providerLabel: "GoogleニュースRSS / 公的機関",
  };

  const tasks = [
    searchGoogleNews(siteSearchSource, keyword),
    searchOfficialFeeds(source, keyword, options),
    searchEnvironmentPressList(source, keyword, options),
  ];
  const settled = await Promise.allSettled(tasks);
  const results = [];

  for (const result of settled) {
    if (result.status === "fulfilled") {
      results.push(...result.value);
    }
  }

  return dedupeResults(results)
    .sort(compareByPublishedAtDesc)
    .slice(0, MAX_RESULTS_PER_SOURCE * 2);
}

async function searchOfficialFeeds(source, keyword, options = {}) {
  const feedResults = await Promise.allSettled(
    PUBLIC_AGENCY_FEEDS.map(async (feed) => {
      const xml = await fetchText(feed.url, 8500, {
        Accept: "application/rss+xml,application/atom+xml,text/xml;q=0.9,*/*;q=0.8",
      });
      return parseRssItems(xml).map((item) => {
        const articleUrl = resolveUrl(feed.url, item.link);
        return {
          id: createId(`${source.id}:${feed.name}:${item.title}:${articleUrl}`),
          title: item.title || "無題の記事",
          url: articleUrl,
          originalUrl: articleUrl,
          sourceId: source.id,
          sourceLabel: source.label,
          sourceName: feed.name,
          publishedAt: toIsoDate(item.pubDate),
          snippet: item.description,
          provider: "公式RSS",
        };
      }).filter((item) => item.url.startsWith("http"));
    })
  );

  const items = feedResults
    .filter((result) => result.status === "fulfilled")
    .flatMap((result) => result.value);

  return pickOfficialCandidates(items, keyword, options.bodyCheck);
}

async function searchEnvironmentPressList(source, keyword, options = {}) {
  const url = "https://www.env.go.jp/press/index.html";
  const html = await fetchText(url, 8500, {
    Accept: "text/html,application/xhtml+xml;q=0.9,*/*;q=0.8",
  });
  const items = parseEnvironmentPressItems(html, url).map((item) => ({
    id: createId(`${source.id}:env:${item.title}:${item.url}`),
    title: item.title,
    url: item.url,
    originalUrl: item.url,
    sourceId: source.id,
    sourceLabel: source.label,
    sourceName: "環境省 報道発表",
    publishedAt: item.publishedAt,
    snippet: item.category,
    provider: "公式一覧",
  }));

  return pickOfficialCandidates(items, keyword, options.bodyCheck);
}

async function searchGoogleNews(source, keyword) {
  const query = source.buildQuery(keyword);
  const url = new URL("https://news.google.com/rss/search");
  url.searchParams.set("q", query);
  url.searchParams.set("hl", "ja");
  url.searchParams.set("gl", "JP");
  url.searchParams.set("ceid", "JP:ja");

  const xml = await fetchText(url.toString(), 8500, {
    Accept: "application/rss+xml,text/xml;q=0.9,*/*;q=0.8",
  });

  return parseRssItems(xml).slice(0, MAX_RESULTS_PER_SOURCE).map((item) => {
    const articleUrl = unwrapKnownRedirect(item.link);
    return {
      id: createId(`${source.id}:${item.title}:${articleUrl}`),
      title: item.title,
      url: articleUrl,
      originalUrl: item.link,
      sourceId: source.id,
      sourceLabel: source.label,
      sourceName: item.source || source.label,
      publishedAt: toIsoDate(item.pubDate),
      snippet: item.description,
      provider: source.providerLabel || "GoogleニュースRSS",
    };
  });
}

async function searchGdelt(source, keyword) {
  const url = new URL("https://api.gdeltproject.org/api/v2/doc/doc");
  url.searchParams.set("query", source.buildQuery(keyword));
  url.searchParams.set("mode", "ArtList");
  url.searchParams.set("format", "json");
  url.searchParams.set("sort", "HybridRel");
  url.searchParams.set("maxrecords", String(MAX_RESULTS_PER_SOURCE));

  const text = await fetchText(url.toString(), 8500, {
    Accept: "application/json",
  });
  const payload = JSON.parse(text);
  const articles = Array.isArray(payload.articles) ? payload.articles : [];

  return articles.map((article) => {
    const urlValue = String(article.url || "");
    return {
      id: createId(`${source.id}:${article.title}:${urlValue}`),
      title: String(article.title || "無題の記事"),
      url: urlValue,
      originalUrl: urlValue,
      sourceId: source.id,
      sourceLabel: source.label,
      sourceName: String(article.sourceCommonName || article.domain || source.label),
      publishedAt: article.seendate ? toIsoFromGdeltDate(article.seendate) : "",
      snippet: String(article.socialimage ? "" : article.domain || ""),
      provider: "GDELT",
    };
  }).filter((item) => item.url.startsWith("http"));
}

async function checkArticleBody(articleUrl, keyword, item = {}) {
  const fallbackLead = buildLeadText([item.snippet], item.title);

  if (!isHttpUrl(articleUrl)) {
    return {
      status: "unavailable",
      match: false,
      excerpt: "",
      leadText: fallbackLead,
      finalUrl: "",
      reason: "URLを確認できません。",
    };
  }

  try {
    const fetched = await fetchTextWithFinalUrl(articleUrl, 9000, {
      Accept: "text/html,application/xhtml+xml;q=0.9,*/*;q=0.6",
    });
    const { text: html, finalUrl } = fetched;
    const hostname = new URL(finalUrl).hostname;

    if (hostname === "news.google.com" || hostname.endsWith(".news.google.com")) {
      return {
        status: "unavailable",
        match: false,
        excerpt: "",
        leadText: fallbackLead,
        finalUrl,
        reason: "Googleニュースの中継ページのため本文を確認できません。",
      };
    }

    const text = htmlToVisibleText(html);
    const match = containsKeyword(text, keyword);
    const leadText = extractLeadFromHtml(html, item.title, fallbackLead);

    return {
      status: match ? "confirmed" : "not_found",
      match,
      excerpt: match ? buildExcerpt(text, keyword) : "",
      leadText,
      finalUrl,
      reason: match ? "" : "取得できた本文内では一致しませんでした。",
    };
  } catch (error) {
    return {
      status: "unavailable",
      match: false,
      excerpt: "",
      leadText: fallbackLead,
      finalUrl: "",
      reason: error instanceof Error ? error.message : "本文を取得できませんでした。",
    };
  }
}

async function fetchText(url, timeoutMs, headers = {}) {
  const result = await fetchTextWithFinalUrl(url, timeoutMs, headers);
  return result.text;
}

async function fetchTextWithFinalUrl(url, timeoutMs, headers = {}) {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), timeoutMs);

  try {
    const response = await fetch(url, {
      redirect: "follow",
      signal: controller.signal,
      headers: {
        "User-Agent": "Mozilla/5.0 ArticleSearchLocalApp/1.0",
        "Accept-Language": "ja,en-US;q=0.8,en;q=0.6",
        ...headers,
      },
    });

    if (!response.ok) {
      throw new Error(`HTTP ${response.status}`);
    }

    return {
      text: await response.text(),
      finalUrl: response.url || url,
    };
  } finally {
    clearTimeout(timeout);
  }
}

async function serveStatic(pathname, res) {
  const safePath = pathname === "/" ? "/index.html" : decodeURIComponent(pathname);
  const normalizedPath = path
    .normalize(safePath)
    .replace(/^[/\\]+/, "")
    .replace(/^(\.\.[/\\])+/, "");
  const filePath = path.resolve(PUBLIC_DIR, normalizedPath);

  if (filePath !== PUBLIC_DIR && !filePath.startsWith(`${PUBLIC_DIR}${path.sep}`)) {
    sendText(res, 403, "Forbidden", "text/plain; charset=utf-8");
    return;
  }

  try {
    const data = await fs.readFile(filePath);
    const contentType = MIME_TYPES.get(path.extname(filePath)) || "application/octet-stream";
    res.writeHead(200, { "Content-Type": contentType });
    res.end(data);
  } catch {
    sendText(res, 404, "Not found", "text/plain; charset=utf-8");
  }
}

function parseSelectedSources(value) {
  const ids = new Set(
    String(value || "")
      .split(",")
      .map((item) => item.trim())
      .filter(Boolean)
  );

  if (!ids.size) return SEARCH_SOURCES;
  const selected = SEARCH_SOURCES.filter((source) => ids.has(source.id));
  return selected.length ? selected : SEARCH_SOURCES;
}

function parsePeriod(value) {
  if (value === "week") return "week";
  if (value === "month") return "month";
  return "all";
}

function getPeriodStart(period) {
  if (period === "week") {
    const start = new Date();
    start.setDate(start.getDate() - 7);
    return start;
  }
  if (period !== "month") return null;
  const start = new Date();
  start.setMonth(start.getMonth() - 1);
  return start;
}

function getPeriodLabel(period) {
  if (period === "week") return "過去1週間";
  return period === "month" ? "過去1か月" : "全期間";
}

function isWithinPeriod(publishedAt, periodStart) {
  if (!periodStart) return true;
  const publishedTime = Date.parse(publishedAt || "");
  if (!Number.isFinite(publishedTime)) return false;
  return publishedTime >= periodStart.getTime();
}

function pickOfficialCandidates(items, keyword, includeRecentForBodyCheck) {
  const sorted = dedupeResults(items).sort(compareByPublishedAtDesc);
  const matched = sorted.filter((item) => containsKeyword(`${item.title} ${item.snippet}`, keyword));
  const recent = includeRecentForBodyCheck ? sorted.slice(0, OFFICIAL_FEED_ITEMS_PER_FEED) : [];
  return dedupeResults([...matched, ...recent]).sort(compareByPublishedAtDesc);
}

function parseEnvironmentPressItems(html, baseUrl) {
  const items = [];
  const blocks = String(html || "").matchAll(
    /(\d{4})年(\d{2})月(\d{2})日発表([\s\S]*?)(?=\d{4}年\d{2}月\d{2}日発表|月別一覧|$)/g
  );

  for (const block of blocks) {
    const [, year, month, day, content] = block;
    const publishedAt = new Date(`${year}-${month}-${day}T00:00:00+09:00`).toISOString();
    let latestCategory = "";
    const tokens = content.matchAll(/<li[^>]*>\s*([^<]+?)\s*<\/li>|<a\b[^>]*href=["']([^"']+)["'][^>]*>([\s\S]*?)<\/a>/gi);

    for (const token of tokens) {
      if (token[1]) {
        latestCategory = htmlToVisibleText(token[1]);
        continue;
      }

      const href = token[2];
      const title = htmlToVisibleText(token[3]);
      if (!href || !title || title === "このページの先頭へ") continue;

      items.push({
        title,
        url: resolveUrl(baseUrl, href),
        publishedAt,
        category: latestCategory,
      });
    }
  }

  return items;
}

function parseRssItems(xml) {
  const items = [];
  const matches = xml.matchAll(/<item\b[\s\S]*?<\/item>/gi);

  for (const match of matches) {
    const block = match[0];
    items.push({
      title: cleanXmlValue(extractXmlTag(block, "title")),
      link: cleanXmlValue(extractXmlTag(block, "link")),
      pubDate: cleanXmlValue(
        extractXmlTag(block, "pubDate") || extractXmlTag(block, "dc:date") || extractXmlTag(block, "date")
      ),
      source: cleanXmlValue(extractXmlTag(block, "source")),
      description: htmlToVisibleText(cleanXmlValue(extractXmlTag(block, "description"))),
    });
  }

  const entries = xml.matchAll(/<entry\b[\s\S]*?<\/entry>/gi);
  for (const match of entries) {
    const block = match[0];
    items.push({
      title: cleanXmlValue(extractXmlTag(block, "title")),
      link: cleanXmlValue(extractXmlLink(block)),
      pubDate: cleanXmlValue(extractXmlTag(block, "published") || extractXmlTag(block, "updated")),
      source: "",
      description: htmlToVisibleText(
        cleanXmlValue(extractXmlTag(block, "summary") || extractXmlTag(block, "content"))
      ),
    });
  }

  return items.filter((item) => item.title && item.link);
}

function extractXmlTag(block, tagName) {
  const match = block.match(new RegExp(`<${tagName}\\b[^>]*>([\\s\\S]*?)<\\/${tagName}>`, "i"));
  return match ? match[1] : "";
}

function extractXmlLink(block) {
  const hrefMatch = block.match(/<link\b[^>]*href=["']([^"']+)["'][^>]*>/i);
  if (hrefMatch) return hrefMatch[1];
  return extractXmlTag(block, "link");
}

function cleanXmlValue(value) {
  return decodeHtmlEntities(
    String(value || "")
      .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, "$1")
      .trim()
  );
}

function htmlToVisibleText(html) {
  return decodeHtmlEntities(
    String(html || "")
      .replace(/<script\b[\s\S]*?<\/script>/gi, " ")
      .replace(/<style\b[\s\S]*?<\/style>/gi, " ")
      .replace(/<noscript\b[\s\S]*?<\/noscript>/gi, " ")
      .replace(/<svg\b[\s\S]*?<\/svg>/gi, " ")
      .replace(/<[^>]+>/g, " ")
      .replace(/\s+/g, " ")
      .trim()
  );
}

function extractLeadFromHtml(html, title = "", fallback = "") {
  const candidates = [
    ...extractMetaDescriptions(html),
    ...extractParagraphs(html),
    fallback,
  ];
  return buildLeadText(candidates, title);
}

function extractMetaDescriptions(html) {
  const descriptions = [];
  const tags = String(html || "").matchAll(/<meta\b[^>]*>/gi);

  for (const tagMatch of tags) {
    const tag = tagMatch[0];
    const name = extractHtmlAttribute(tag, "name") || extractHtmlAttribute(tag, "property");
    if (!/^(description|og:description|twitter:description)$/i.test(name || "")) continue;

    const content = extractHtmlAttribute(tag, "content");
    if (content) descriptions.push(content);
  }

  return descriptions;
}

function extractParagraphs(html) {
  return [...String(html || "").matchAll(/<p\b[^>]*>([\s\S]*?)<\/p>/gi)]
    .map((match) => htmlToVisibleText(match[1]))
    .filter((text) => text.length >= 24 && !isBoilerplateText(text))
    .slice(0, 5);
}

function extractHtmlAttribute(tag, name) {
  const match = String(tag || "").match(new RegExp(`${name}=["']([^"']*)["']`, "i"));
  return match ? decodeHtmlEntities(match[1]).trim() : "";
}

function buildLeadText(candidates, title = "", maxChars = LEAD_MAX_CHARS) {
  for (const candidate of candidates) {
    const cleaned = cleanLeadCandidate(candidate, title);
    if (cleaned) return truncateText(cleaned, maxChars);
  }
  return "";
}

function cleanLeadCandidate(value, title = "") {
  let text = htmlToVisibleText(value)
    .replace(/\s*[|｜]\s*[^|｜]{2,24}$/g, "")
    .replace(/\s*[-–—]\s*(日本経済新聞|日経電子版|NewsPicks|Googleニュース|[^\s]+新聞|[^\s]+ニュース)$/g, "")
    .replace(/\s*[-–—]?\s*[a-z0-9.-]+\.[a-z]{2,}(\.[a-z]{2,})?$/i, "")
    .replace(/^(PR|広告)\s*[:：]?\s*/i, "")
    .replace(/\s+/g, " ")
    .trim();

  text = text
    .replace(/続きを読む.*$/g, "")
    .replace(/ログインして.*$/g, "")
    .replace(/会員登録.*$/g, "")
    .trim();

  if (!text || isBoilerplateText(text)) return "";

  const normalizedText = normalizeForSearch(text);
  const normalizedTitle = normalizeForSearch(title);
  const comparableText = normalizeLeadComparable(text);
  const comparableTitle = normalizeLeadComparable(title);

  if (normalizedTitle) {
    if (normalizedText === normalizedTitle) return "";
    if (comparableText && comparableText === comparableTitle) return "";
    if (comparableText && comparableTitle.includes(comparableText) && [...text].length >= 16) return "";
    if (normalizedTitle.includes(normalizedText) && [...text].length >= 16) return "";
    if (normalizedText.startsWith(normalizedTitle)) {
      text = text.slice([...title].length).replace(/^[\s\-–—:：|｜]+/, "").trim();
    }
  }

  return isBoilerplateText(text) ? "" : text;
}

function normalizeLeadComparable(value) {
  return normalizeForSearch(value)
    .replace(/\s*[-–—]\s*[a-z0-9.-]+\.[a-z]{2,}(\.[a-z]{2,})?$/i, "")
    .replace(/[ \-–—:：|｜]/g, "");
}

function isBoilerplateText(text) {
  return /^(ホーム|本文へ|検索|ナビゲーション|ページの先頭|English|JavaScript|Cookie|利用規約|プライバシー)/i.test(
    String(text || "").trim()
  );
}

function truncateText(text, maxChars) {
  const chars = [...String(text || "").trim()];
  if (chars.length <= maxChars) return chars.join("");
  return `${chars.slice(0, maxChars - 1).join("")}…`;
}

function decodeHtmlEntities(value) {
  const named = {
    amp: "&",
    lt: "<",
    gt: ">",
    quot: "\"",
    apos: "'",
    nbsp: " ",
  };

  return String(value || "").replace(/&(#x?[0-9a-f]+|[a-z]+);/gi, (full, entity) => {
    const lower = entity.toLowerCase();
    if (lower.startsWith("#x")) return String.fromCodePoint(Number.parseInt(lower.slice(2), 16));
    if (lower.startsWith("#")) return String.fromCodePoint(Number.parseInt(lower.slice(1), 10));
    return Object.prototype.hasOwnProperty.call(named, lower) ? named[lower] : full;
  });
}

function normalizeKeyword(value) {
  return String(value || "").replace(/\s+/g, " ").trim();
}

function containsKeyword(text, keyword) {
  const normalizedText = normalizeForSearch(text);
  const normalizedKeyword = normalizeForSearch(keyword);
  if (!normalizedKeyword) return false;
  return normalizedText.includes(normalizedKeyword);
}

function normalizeForSearch(value) {
  return String(value || "")
    .normalize("NFKC")
    .toLocaleLowerCase("ja-JP")
    .replace(/\s+/g, " ")
    .trim();
}

function buildExcerpt(text, keyword) {
  const normalizedText = normalizeForSearch(text);
  const normalizedKeyword = normalizeForSearch(keyword);
  const index = normalizedText.indexOf(normalizedKeyword);
  if (index < 0) return "";
  const start = Math.max(0, index - 80);
  const end = Math.min(text.length, index + keyword.length + 120);
  return `${start > 0 ? "..." : ""}${text.slice(start, end)}${end < text.length ? "..." : ""}`;
}

function unwrapKnownRedirect(urlValue) {
  try {
    const parsed = new URL(urlValue);
    const directUrl = parsed.searchParams.get("url") || parsed.searchParams.get("u");
    return directUrl && isHttpUrl(directUrl) ? directUrl : urlValue;
  } catch {
    return urlValue;
  }
}

function resolveUrl(baseUrl, href) {
  try {
    return new URL(href, baseUrl).toString();
  } catch {
    return String(href || "");
  }
}

function isHttpUrl(value) {
  try {
    const parsed = new URL(value);
    return parsed.protocol === "http:" || parsed.protocol === "https:";
  } catch {
    return false;
  }
}

function dedupeResults(items) {
  const seen = new Set();
  const deduped = [];

  for (const item of items) {
    const key = dedupeKey(item);
    if (seen.has(key)) continue;
    seen.add(key);
    deduped.push(item);
  }

  return deduped;
}

function dedupeKey(item) {
  try {
    const parsed = new URL(item.url);
    if (!parsed.hostname.includes("news.google.com")) {
      return `${parsed.hostname}${parsed.pathname}`.toLowerCase();
    }
  } catch {
    // Fall through to title-based key.
  }
  return normalizeForSearch(item.title).slice(0, 140);
}

function compareByPublishedAtDesc(a, b) {
  const timeA = Date.parse(a.publishedAt || "");
  const timeB = Date.parse(b.publishedAt || "");
  const safeA = Number.isFinite(timeA) ? timeA : 0;
  const safeB = Number.isFinite(timeB) ? timeB : 0;
  if (safeA !== safeB) return safeB - safeA;
  return normalizeForSearch(a.title).localeCompare(normalizeForSearch(b.title), "ja-JP");
}

function toIsoDate(value) {
  if (!value) return "";
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? "" : date.toISOString();
}

function toIsoFromGdeltDate(value) {
  const text = String(value || "");
  const match = text.match(/^(\d{4})(\d{2})(\d{2})T?(\d{2})?(\d{2})?(\d{2})?/);
  if (!match) return "";
  const [, year, month, day, hour = "00", minute = "00", second = "00"] = match;
  return new Date(`${year}-${month}-${day}T${hour}:${minute}:${second}Z`).toISOString();
}

async function mapWithConcurrency(items, limit, mapper) {
  const output = new Array(items.length);
  let nextIndex = 0;

  async function worker() {
    while (nextIndex < items.length) {
      const currentIndex = nextIndex;
      nextIndex += 1;
      output[currentIndex] = await mapper(items[currentIndex], currentIndex);
    }
  }

  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return output;
}

function createId(value) {
  return crypto.createHash("sha1").update(value).digest("hex").slice(0, 16);
}

function sendJson(res, status, payload) {
  res.writeHead(status, { "Content-Type": "application/json; charset=utf-8" });
  res.end(JSON.stringify(payload));
}

function sendText(res, status, body, contentType) {
  res.writeHead(status, { "Content-Type": contentType });
  res.end(body);
}
