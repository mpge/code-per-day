// Code Per Day - GitHub Action
// Author: MPGE (https://github.com/mpge)
// Licensed under MIT

/**
 * Format a number with commas and +/- prefix.
 */
function formatNum(n, prefix = true) {
  const abs = Math.abs(n).toLocaleString("en-US");
  if (!prefix) return abs;
  return n >= 0 ? `+${abs}` : `-${abs}`;
}

// Space labels across the full period, including both endpoints.
function dateTicks(length) {
  if (length < 2) return new Set([0]);
  const intervals = Math.min(6, length - 1);
  return new Set(Array.from({ length: intervals + 1 },
    (_, i) => Math.round(i * (length - 1) / intervals)));
}

/**
 * Format a short date label from YYYY-MM-DD.
 */
function formatDateLabel(dateStr) {
  const d = new Date(dateStr + "T00:00:00Z");
  const months = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
  return `${months[d.getUTCMonth()]} ${d.getUTCDate()}`;
}

/**
 * Compute a scale ceiling using IQR-based outlier detection.
 * This prevents massive dependency/generated-file commits from
 * crushing the chart and making normal coding days invisible.
 */
function computeScaleCeiling(data) {
  const allVals = data
    .flatMap((d) => [d.additions, d.deletions])
    .filter((v) => v > 0)
    .sort((a, b) => a - b);

  if (allVals.length === 0) return 1;
  if (allVals.length <= 3) return Math.max(...allVals, 1);

  // IQR method: Q3 + 1.5 * IQR is the standard outlier fence
  const q1 = allVals[Math.floor(allVals.length * 0.25)];
  const q3 = allVals[Math.floor(allVals.length * 0.75)];
  const iqr = q3 - q1;
  const fence = q3 + 1.5 * iqr;

  // Also compute the median for a safety floor
  const median = allVals[Math.floor(allVals.length * 0.5)];
  const medianCeiling = median * 5;

  // Use whichever is higher between IQR fence and 5x median,
  // but never exceed the 95th percentile * 1.5
  const p95 = allVals[Math.floor(allVals.length * 0.95)];
  const ceiling = Math.min(Math.max(fence, medianCeiling), p95 * 1.5);

  return Math.max(Math.ceil(ceiling), 1);
}

/**
 * Generate the bar chart SVG content.
 */
function renderBarChart(data, theme, opts) {
  const { chartX, chartY, chartW, chartH } = opts;

  if (data.length === 0) return "";

  const maxVal = computeScaleCeiling(data);

  const slot = chartW / data.length;
  const barGap = Math.min(2, slot / 4);
  const barWidth = slot - barGap;
  const midY = chartY + chartH / 2;
  const halfH = chartH / 2 - 10;

  let bars = "";
  let labels = "";
  const ticks = dateTicks(data.length);

  // Grid lines
  const gridLines = 4;
  for (let i = 0; i <= gridLines; i++) {
    const y = chartY + (chartH / gridLines) * i;
    bars += `<line x1="${chartX}" y1="${y}" x2="${chartX + chartW}" y2="${y}" stroke="${theme.gridLine}" stroke-width="1" stroke-dasharray="4,4"/>`;
  }

  // Baseline
  bars += `<line x1="${chartX}" y1="${midY}" x2="${chartX + chartW}" y2="${midY}" stroke="${theme.border}" stroke-width="1.5"/>`;

  // Y-axis labels
  const topLabel = formatNum(maxVal, false);
  const botLabel = formatNum(maxVal, false);
  bars += `<text x="${chartX - 8}" y="${chartY + 14}" fill="${theme.textSecondary}" font-size="10" font-family="'Segoe UI', sans-serif" text-anchor="end">+${topLabel}</text>`;
  bars += `<text x="${chartX - 8}" y="${chartY + chartH - 4}" fill="${theme.textSecondary}" font-size="10" font-family="'Segoe UI', sans-serif" text-anchor="end">-${botLabel}</text>`;
  bars += `<text x="${chartX - 8}" y="${midY + 4}" fill="${theme.textSecondary}" font-size="10" font-family="'Segoe UI', sans-serif" text-anchor="end">0</text>`;

  // Bars
  for (let i = 0; i < data.length; i++) {
    const d = data[i];
    const x = chartX + i * slot + barGap / 2;

    // Addition bar (goes up from middle)
    if (d.additions > 0) {
      const capped = Math.min(d.additions, maxVal);
      const h = (capped / maxVal) * halfH;
      const r = Math.min(barWidth / 2, 3);
      const isOutlier = d.additions > maxVal;
      bars += `<rect x="${x}" y="${midY - h}" width="${barWidth}" height="${h}" fill="${theme.additions}" rx="${r}" opacity="${isOutlier ? 1 : 0.9}">`;
      bars += `<title>${d.date}: +${d.additions.toLocaleString("en-US")} additions</title>`;
      bars += `</rect>`;
      if (isOutlier) {
        // Small triangle marker at top of capped bar
        const cx = Math.max(chartX + 4, Math.min(chartX + chartW - 4, x + barWidth / 2));
        bars += `<polygon points="${cx - 4},${midY - h + 1} ${cx + 4},${midY - h + 1} ${cx},${midY - h - 5}" fill="${theme.additions}" opacity="0.7"/>`;
      }
    }

    // Deletion bar (goes down from middle)
    if (d.deletions > 0) {
      const capped = Math.min(d.deletions, maxVal);
      const h = (capped / maxVal) * halfH;
      const r = Math.min(barWidth / 2, 3);
      const isOutlier = d.deletions > maxVal;
      bars += `<rect x="${x}" y="${midY}" width="${barWidth}" height="${h}" fill="${theme.deletions}" rx="${r}" opacity="${isOutlier ? 1 : 0.9}">`;
      bars += `<title>${d.date}: -${d.deletions.toLocaleString("en-US")} deletions</title>`;
      bars += `</rect>`;
      if (isOutlier) {
        const cx = Math.max(chartX + 4, Math.min(chartX + chartW - 4, x + barWidth / 2));
        bars += `<polygon points="${cx - 4},${midY + h - 1} ${cx + 4},${midY + h - 1} ${cx},${midY + h + 5}" fill="${theme.deletions}" opacity="0.7"/>`;
      }
    }

    // Date labels (every ~7 days or so)
    if (ticks.has(i)) {
      labels += `<text x="${x + barWidth / 2}" y="${chartY + chartH + 16}" fill="${theme.textSecondary}" font-size="10" font-family="'Segoe UI', sans-serif" text-anchor="middle">${formatDateLabel(d.date)}</text>`;
    }
  }

  return bars + labels;
}

/**
 * Generate the area chart SVG content.
 */
function renderAreaChart(data, theme, opts) {
  // A single sample has no span. Show its two values as one bar instead.
  if (data.length === 1) return renderBarChart(data, theme, opts);
  const { chartX, chartY, chartW, chartH } = opts;

  if (data.length === 0) return "";

  const maxVal = computeScaleCeiling(data);

  const midY = chartY + chartH / 2;
  const halfH = chartH / 2 - 10;
  const step = chartW / Math.max(data.length - 1, 1);

  let svg = "";

  // Grid lines
  const gridLines = 4;
  for (let i = 0; i <= gridLines; i++) {
    const y = chartY + (chartH / gridLines) * i;
    svg += `<line x1="${chartX}" y1="${y}" x2="${chartX + chartW}" y2="${y}" stroke="${theme.gridLine}" stroke-width="1" stroke-dasharray="4,4"/>`;
  }

  // Baseline
  svg += `<line x1="${chartX}" y1="${midY}" x2="${chartX + chartW}" y2="${midY}" stroke="${theme.border}" stroke-width="1.5"/>`;

  // Y-axis labels
  svg += `<text x="${chartX - 8}" y="${chartY + 14}" fill="${theme.textSecondary}" font-size="10" font-family="'Segoe UI', sans-serif" text-anchor="end">+${formatNum(maxVal, false)}</text>`;
  svg += `<text x="${chartX - 8}" y="${chartY + chartH - 4}" fill="${theme.textSecondary}" font-size="10" font-family="'Segoe UI', sans-serif" text-anchor="end">-${formatNum(maxVal, false)}</text>`;
  svg += `<text x="${chartX - 8}" y="${midY + 4}" fill="${theme.textSecondary}" font-size="10" font-family="'Segoe UI', sans-serif" text-anchor="end">0</text>`;

  // Build area paths for additions (above baseline)
  let addPath = `M ${chartX} ${midY}`;
  let addLine = `M ${chartX} ${midY}`;
  for (let i = 0; i < data.length; i++) {
    const x = chartX + i * step;
    const capped = Math.min(data[i].additions, maxVal);
    const y = midY - (capped / maxVal) * halfH;
    addPath += ` L ${x} ${y}`;
    addLine += ` L ${x} ${y}`;
  }
  addPath += ` L ${chartX + (data.length - 1) * step} ${midY} Z`;

  // Build area paths for deletions (below baseline)
  let delPath = `M ${chartX} ${midY}`;
  let delLine = `M ${chartX} ${midY}`;
  for (let i = 0; i < data.length; i++) {
    const x = chartX + i * step;
    const capped = Math.min(data[i].deletions, maxVal);
    const y = midY + (capped / maxVal) * halfH;
    delPath += ` L ${x} ${y}`;
    delLine += ` L ${x} ${y}`;
  }
  delPath += ` L ${chartX + (data.length - 1) * step} ${midY} Z`;

  svg += `<path d="${addPath}" fill="${theme.additions}" opacity="0.15"/>`;
  svg += `<path d="${addLine}" fill="none" stroke="${theme.additions}" stroke-width="2"/>`;
  svg += `<path d="${delPath}" fill="${theme.deletions}" opacity="0.15"/>`;
  svg += `<path d="${delLine}" fill="none" stroke="${theme.deletions}" stroke-width="2"/>`;

  // Date labels
  const ticks = dateTicks(data.length);
  for (let i = 0; i < data.length; i++) {
    if (ticks.has(i)) {
      const x = chartX + i * step;
      svg += `<text x="${x}" y="${chartY + chartH + 16}" fill="${theme.textSecondary}" font-size="10" font-family="'Segoe UI', sans-serif" text-anchor="middle">${formatDateLabel(data[i].date)}</text>`;
    }
  }

  return svg;
}

module.exports = { dateTicks, renderBarChart, renderAreaChart, formatNum, formatDateLabel };
