function safeUrl(value, base) {
  if (!value || typeof value !== "string") return null;
  const trimmed = value.trim();
  if (!trimmed || trimmed.startsWith("#")) return null;
  if (/^(javascript|data|vbscript|mailto|tel):/i.test(trimmed)) return null;
  try {
    const u = base ? new URL(trimmed, base) : new URL(trimmed);
    if (!["http:", "https:"].includes(u.protocol)) return null;
    return u.href;
  } catch {
    return null;
  }
}

function normalizeComparableUrl(value, base) {
  const href = safeUrl(value, base);
  if (!href) return null;
  try {
    const u = new URL(href);
    u.hash = "";
    const host = u.hostname.toLowerCase().replace(/^www\./, "");
    const pathname = u.pathname.replace(/\/+$/, "") || "/";
    return `${u.protocol}//${host}${u.port ? `:${u.port}` : ""}${pathname}${u.search}`;
  } catch {
    return href;
  }
}

function extractSlugFromUrl(value) {
  const href = safeUrl(value);
  if (!href) return "";
  try {
    const u = new URL(href);
    const segments = u.pathname.split("/").filter(Boolean);
    return segments.length ? segments[segments.length - 1] : "";
  } catch {
    return "";
  }
}

function getHostname(value) {
  const href = safeUrl(value);
  if (!href) return "";
  try {
    return new URL(href).hostname.toLowerCase().replace(/^www\./, "");
  } catch {
    return "";
  }
}

function isSameHost(urlA, urlB) {
  const hostA = getHostname(urlA);
  const hostB = getHostname(urlB);
  return Boolean(hostA && hostB && hostA === hostB);
}

module.exports = {
  safeUrl,
  normalizeComparableUrl,
  extractSlugFromUrl,
  getHostname,
  isSameHost
};
