import type { MonitorStatus } from "../shared/types.ts";

function escapeXml(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

function estimateTextWidth(text: string): number {
  let width = 0;
  for (const ch of text) {
    if ("ilI1.,:;|! ".includes(ch)) {
      width += 4.2;
    } else if ("mwMW@#%".includes(ch)) {
      width += 8.6;
    } else if (ch >= "A" && ch <= "Z") {
      width += 7.2;
    } else {
      width += 6.4;
    }
  }
  return Math.ceil(width);
}

const STATUS_THEMES: Record<
  MonitorStatus,
  { color: string; prefix: string }
> = {
  pass: { color: "#059669", prefix: "verified" },
  warn: { color: "#d97706", prefix: "warn" },
  fail: { color: "#dc2626", prefix: "broken" },
  pending: { color: "#64748b", prefix: "pending" },
};

export function renderStatusBadgeSvg(
  label: string,
  status: string,
  score: number | null,
): string {
  const normalizedStatus: MonitorStatus =
    status === "pass" || status === "warn" || status === "fail" || status === "pending"
      ? status
      : "pending";
  const theme = STATUS_THEMES[normalizedStatus];

  const cleanLabel = label.trim() || "CheckoutGuard";
  const clampedScore =
    typeof score === "number" && Number.isFinite(score)
      ? Math.max(0, Math.min(100, Math.round(score)))
      : null;

  const statusText =
    normalizedStatus === "pending" || clampedScore === null
      ? theme.prefix
      : `${theme.prefix} ${clampedScore}/100`;

  const leftPad = 10;
  const rightPad = 10;
  const leftWidth = Math.max(64, estimateTextWidth(cleanLabel) + leftPad * 2);
  const rightWidth = Math.max(60, estimateTextWidth(statusText) + rightPad * 2);
  const totalWidth = leftWidth + rightWidth;
  const height = 22;

  const escapedLabel = escapeXml(cleanLabel);
  const escapedStatus = escapeXml(statusText);
  const ariaLabel = escapeXml(`${cleanLabel}: ${statusText}`);
  const leftCenter = (leftWidth / 2).toFixed(1);
  const rightCenter = (leftWidth + rightWidth / 2).toFixed(1);

  return `<svg xmlns="http://www.w3.org/2000/svg" width="${totalWidth}" height="${height}" viewBox="0 0 ${totalWidth} ${height}" role="img" aria-label="${ariaLabel}">
  <title>${ariaLabel}</title>
  <linearGradient id="cg-sheen" x2="0" y2="100%">
    <stop offset="0" stop-color="#ffffff" stop-opacity="0.14"/>
    <stop offset="1" stop-color="#000000" stop-opacity="0.1"/>
  </linearGradient>
  <clipPath id="cg-clip">
    <rect width="${totalWidth}" height="${height}" rx="4" fill="#ffffff"/>
  </clipPath>
  <g clip-path="url(#cg-clip)">
    <rect width="${leftWidth}" height="${height}" fill="#1e293b"/>
    <rect x="${leftWidth}" width="${rightWidth}" height="${height}" fill="${theme.color}"/>
    <rect width="${totalWidth}" height="${height}" fill="url(#cg-sheen)"/>
  </g>
  <g fill="#ffffff" text-anchor="middle" font-family="ui-sans-serif, -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif" font-size="11" font-weight="600">
    <text x="${leftCenter}" y="15" fill="#0f172a" fill-opacity="0.35">${escapedLabel}</text>
    <text x="${leftCenter}" y="14.5">${escapedLabel}</text>
    <text x="${rightCenter}" y="15" fill="#000000" fill-opacity="0.28">${escapedStatus}</text>
    <text x="${rightCenter}" y="14.5">${escapedStatus}</text>
  </g>
</svg>`;
}
