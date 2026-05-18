const form = document.querySelector("#searchForm");
const keywordInput = document.querySelector("#keywordInput");
const searchButton = document.querySelector("#searchButton");
const bodyCheckInput = document.querySelector("#bodyCheck");
const strictBodyInput = document.querySelector("#strictBody");
const resultsEl = document.querySelector("#results");
const messageArea = document.querySelector("#messageArea");
const statusPill = document.querySelector("#statusPill");
const summaryStrip = document.querySelector("#summaryStrip");
const totalCount = document.querySelector("#totalCount");
const bodyCount = document.querySelector("#bodyCount");
const metadataCount = document.querySelector("#metadataCount");
const unavailableCount = document.querySelector("#unavailableCount");
const template = document.querySelector("#resultTemplate");

form.addEventListener("submit", async (event) => {
  event.preventDefault();

  const keyword = keywordInput.value.trim();
  const sources = [...form.querySelectorAll('input[name="source"]:checked')].map((input) => input.value);
  const period = form.querySelector('input[name="period"]:checked')?.value || "all";

  if (!keyword) {
    showMessages([{ text: "検索ワードを入力してください。", type: "error" }]);
    return;
  }

  if (!sources.length) {
    showMessages([{ text: "検索元を1つ以上選択してください。", type: "error" }]);
    return;
  }

  await runSearch(keyword, sources, period);
});

bodyCheckInput.addEventListener("change", () => {
  if (!bodyCheckInput.checked) strictBodyInput.checked = false;
});

strictBodyInput.addEventListener("change", () => {
  if (strictBodyInput.checked) bodyCheckInput.checked = true;
});

async function runSearch(keyword, sources, period) {
  setLoading(true);
  clearResults();
  showMessages([{ text: "検索中です。本文確認には少し時間がかかります。", type: "info" }]);

  const params = new URLSearchParams({
    q: keyword,
    sources: sources.join(","),
    period,
    body: bodyCheckInput.checked ? "1" : "0",
    strictBody: strictBodyInput.checked ? "1" : "0",
  });

  try {
    const response = await fetch(`/api/search?${params.toString()}`);
    const payload = await response.json();

    if (!response.ok) {
      throw new Error(payload.message || "検索に失敗しました。");
    }

    renderSummary(payload.summary);
    renderResults(payload.results);
    renderMessagesForPayload(payload);
    statusPill.textContent = "完了";
  } catch (error) {
    showMessages([{ text: error.message || "検索に失敗しました。", type: "error" }]);
    statusPill.textContent = "エラー";
    statusPill.classList.add("is-error");
  } finally {
    setLoading(false);
  }
}

function renderSummary(summary) {
  summaryStrip.hidden = false;
  totalCount.textContent = summary.total;
  bodyCount.textContent = summary.bodyConfirmed;
  metadataCount.textContent = summary.metadataMatched;
  unavailableCount.textContent = summary.unavailableBody;
}

function renderResults(results) {
  resultsEl.replaceChildren();

  if (!results.length) {
    showMessages([{ text: "該当する記事は見つかりませんでした。", type: "info" }]);
    return;
  }

  const fragment = document.createDocumentFragment();

  for (const item of results) {
    const node = template.content.firstElementChild.cloneNode(true);
    node.querySelector(".source-badge").textContent = `${item.sourceLabel} / ${item.sourceName}`;
    node.querySelector(".date-text").textContent = formatDate(item.publishedAt);
    node.querySelector("h2").textContent = item.title;
    node.querySelector(".snippet").textContent =
      item.leadText || item.excerpt || "無料表示範囲の冒頭文を取得できませんでした。";
    node.querySelector(".provider").textContent = item.provider || item.sourceLabel;
    const link = node.querySelector("a");
    link.href = item.url;

    const matchRow = node.querySelector(".match-row");
    matchRow.append(
      createBadge(item.bodyMatch ? "本文一致" : bodyStatusLabel(item.bodyStatus), item.bodyMatch ? "is-body" : bodyStatusClass(item.bodyStatus))
    );

    if (item.metadataMatch) {
      matchRow.append(createBadge("見出し一致", "is-meta"));
    }

    fragment.append(node);
  }

  resultsEl.append(fragment);
}

function renderMessagesForPayload(payload) {
  const messages = [];

  if (payload.warnings?.length) {
    for (const warning of payload.warnings) {
      messages.push({ text: `${warning.source}: ${warning.message}`, type: "warning" });
    }
  }

  if (payload.summary.unavailableBody > 0) {
    messages.push({
      text: "本文を取得できない記事があります。ログイン、購読、サイト側の制限がある場合は見出し一致として残しています。",
      type: "warning",
    });
  }

  showMessages(messages);
}

function createBadge(text, className) {
  const badge = document.createElement("span");
  badge.className = `match-badge ${className}`;
  badge.textContent = text;
  return badge;
}

function bodyStatusLabel(status) {
  const labels = {
    confirmed: "本文一致",
    not_found: "本文不一致",
    unavailable: "本文未確認",
    skipped: "本文確認なし",
    pending: "確認中",
  };
  return labels[status] || "本文未確認";
}

function bodyStatusClass(status) {
  if (status === "not_found" || status === "skipped") return "is-miss";
  return "is-pending";
}

function showMessages(messages) {
  messageArea.replaceChildren();
  for (const message of messages) {
    const node = document.createElement("div");
    node.className = `message is-${message.type}`;
    node.textContent = message.text;
    messageArea.append(node);
  }
}

function clearResults() {
  resultsEl.replaceChildren();
  summaryStrip.hidden = true;
}

function setLoading(isLoading) {
  searchButton.disabled = isLoading;
  searchButton.textContent = isLoading ? "検索中" : "検索";
  statusPill.classList.toggle("is-loading", isLoading);

  if (isLoading) {
    statusPill.textContent = "検索中";
    statusPill.classList.remove("is-error");
  }
}

function formatDate(value) {
  if (!value) return "";
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return "";
  return new Intl.DateTimeFormat("ja-JP", {
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
  }).format(date);
}
