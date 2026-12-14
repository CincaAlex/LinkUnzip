// The store's reviews page, offered once on the Done screen after RATE_AFTER extractions in
// which every file was verified. The count stays on this PC, in chrome.storage.local.
// Edge installs come from Edge Add-ons, so Edge gets that listing.
export const REVIEW_URL = "https://chromewebstore.google.com/detail/dapeiljhjlaelolngnoagobeojcpkica/reviews";
export const EDGE_REVIEW_URL = "https://microsoftedge.microsoft.com/addons/detail/linkunzip-unzip-zip-file/gachipamoepffbnjpokhmfpekiimgnkm";
export const RATE_AFTER = 3;

/** Whether this browser is Microsoft Edge (its user agent says "Edg/"). */
export function isEdge(ua = globalThis.navigator?.userAgent || "") {
  return /\bEdg\//.test(ua);
}

/** One of the browser's own pages: `edge://downloads` in Edge, `chrome://downloads` elsewhere. */
export function browserPage(path, ua) {
  return `${isEdge(ua) ? "edge" : "chrome"}://${path}`;
}

/** The reviews page of the store this browser installs from. */
export function reviewUrl(ua) {
  return isEdge(ua) ? EDGE_REVIEW_URL : REVIEW_URL;
}

// Chrome opens this page when LinkUnzip is removed, with `?v=<version>` and nothing else. It asks
// why, and only what the person sends from it reaches the project (docs/privacy.md).
export const UNINSTALL_URL = "https://linkunzip.app/uninstalled";

// "Report it" opens this page with the report after "#", which the browser keeps to itself: the
// page shows the report and sends it only when the person clicks Send (docs/privacy.md).
export const REPORT_URL = "https://linkunzip.app/report";

/**
 * Counts one finished extraction. `rate` is what chrome.storage.local holds ({ good, asked }, or
 * nothing yet); returns what to store next and whether this job's Done screen asks.
 */
export function rateCheck(rate, result) {
  const good = rate?.good || 0;
  const asked = Boolean(rate?.asked);
  // verified_files also counts files a resumed run found already in place, so it can be larger.
  const verified = result?.files > 0 && result.verified_files >= result.files;
  if (!verified) return { rate: { good, asked }, ask: false };
  const ask = !asked && good + 1 >= RATE_AFTER;
  return { rate: { good: good + 1, asked: asked || ask }, ask };
}
