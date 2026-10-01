/**
 * Biller Mode cover, injected at document_start.
 *
 * While "Next claim" is mid-flight (a step is pending in sessionStorage), the
 * Encounters and session pages are being driven by biller-mode.js: searches,
 * page-size changes, paging. Covering the page before it first paints hides
 * that churn. biller-mode.js updates the text and removes the cover when the
 * flow stops, errors, or hands off to Submit Claim.
 *
 * Keep the id, key and staleness window in sync with biller-mode.js.
 */
(() => {
  try {
    const p = JSON.parse(sessionStorage.getItem("dvBillerPending"));
    if (!p || Date.now() - p.at > 60000) return;
  } catch (e) {
    return;
  }

  const cover = document.createElement("div");
  cover.id = "dvBillerCover";
  cover.style.cssText = [
    "position:fixed",
    "inset:0",
    "z-index:7985",
    "background:#f4f6f9",
    "display:flex",
    "align-items:center",
    "justify-content:center",
    "font:600 18px 'Segoe UI', Tahoma, sans-serif",
    "color:#17a2b8",
  ].join(";");
  cover.textContent = "Finding the next claim…";
  document.documentElement.appendChild(cover);
})();
