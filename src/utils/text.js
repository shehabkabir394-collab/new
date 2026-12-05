const NAMED_ENTITIES = {
  "&nbsp;": " ",
  "&amp;": "&",
  "&lt;": "<",
  "&gt;": ">",
  "&quot;": '"',
  "&#039;": "'",
  "&#39;": "'",
  "&#8217;": "'",
  "&#8216;": "'",
  "&#8220;": '"',
  "&#8221;": '"',
  "&#8211;": "-",
  "&#8212;": "-",
  "&ndash;": "-",
  "&mdash;": "-",
  "&hellip;": "..."
};

function decodeEntities(str) {
  let out = String(str || "");
  for (const [entity, replacement] of Object.entries(NAMED_ENTITIES)) {
    out = out.split(entity).join(replacement);
  }
  out = out.replace(/&#(\d+);/g, (_, dec) => {
    const code = Number.parseInt(dec, 10);
    return Number.isFinite(code) && code > 0 && code < 0x10ffff ? String.fromCodePoint(code) : "";
  });
  out = out.replace(/&#x([0-9a-f]+);/gi, (_, hex) => {
    const code = Number.parseInt(hex, 16);
    return Number.isFinite(code) && code > 0 && code < 0x10ffff ? String.fromCodePoint(code) : "";
  });
  return out;
}

function cleanText(value) {
  if (value === null || value === undefined) return "";
  return decodeEntities(
    String(value)
      .replace(/<script[\s\S]*?<\/script>/gi, " ")
      .replace(/<style[\s\S]*?<\/style>/gi, " ")
      .replace(/<[^>]+>/g, " ")
  )
    .replace(/\s+/g, " ")
    .trim();
}

function normalizeTitleKey(title) {
  return cleanText(title)
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, " ")
    .trim();
}

function pageNum(value, fallback, max) {
  const n = Number.parseInt(value, 10);
  return Number.isFinite(n) && n > 0 ? Math.min(n, max) : fallback;
}

function paginate(arr, page, perPage) {
  const start = (page - 1) * perPage;
  return {
    page,
    perPage,
    total: arr.length,
    totalPages: Math.ceil(arr.length / perPage),
    results: arr.slice(start, start + perPage)
  };
}

module.exports = {
  cleanText,
  decodeEntities,
  normalizeTitleKey,
  pageNum,
  paginate
};
