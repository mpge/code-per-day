// Code Per Day - GitHub Action
// Author: MPGE (https://github.com/mpge)
// Licensed under MIT

const { formatDateLabel } = require("./chart");

function formatCount(n) {
  return Math.max(0, n).toLocaleString("en-US");
}

const GRID_STEPS = 4;

/**
 * Round up to an axis top whose four gridlines land on round numbers:
 * 177 becomes 200 (steps of 50), 9 becomes 12 (steps of 3).
 */
function niceCeiling(value) {
  const target = Math.max(value, 1) / GRID_STEPS;
  const magnitude = Math.pow(10, Math.floor(Math.log10(target)));

  for (const factor of [1, 2, 2.5, 3, 4, 5, 10]) {
    const step = factor * magnitude;
    if (Number.isInteger(step) && step >= target) return step * GRID_STEPS;
  }

  return Math.ceil(target) * GRID_STEPS;
}

/**
 * Commit counts are real work, so the tallest day sets the scale and a
 * 177-commit day stands taller than a 127-commit one. The scale is only
 * held down when one day is more than ten times a busy day (the 90th
 * percentile), such as a bulk import, which would flatten every other bar.
 */
function computeCommitScale(data) {
  const values = data
    .map((d) => d.commits || 0)
    .filter((v) => v > 0)
    .sort((a, b) => a - b);

  if (values.length === 0) return { ceiling: GRID_STEPS, capped: false };

  const max = values[values.length - 1];
  const busyDay = values[Math.floor((values.length - 1) * 0.9)];

  if (values.length <= 3 || max <= busyDay * 10) {
    return { ceiling: niceCeiling(max), capped: false };
  }

  return { ceiling: niceCeiling(busyDay * 2), capped: true };
}

function renderCommitChart(data, theme, opts) {
  const { chartX, chartY, chartW, chartH } = opts;

  if (data.length === 0) return "";

  const { ceiling: maxVal } = computeCommitScale(data);
  const slot = chartW / data.length;
  const barGap = Math.min(2, slot / 4);
  const barWidth = slot - barGap;
  const usableH = chartH - 20;
  const baselineY = chartY + usableH;
  const font = `font-family="'Segoe UI', sans-serif"`;

  let svg = "";
  let labels = "";

  for (let i = 0; i <= GRID_STEPS; i++) {
    const y = chartY + (usableH / GRID_STEPS) * i;
    const value = maxVal - (maxVal / GRID_STEPS) * i;
    if (i < GRID_STEPS) {
      svg += `<line x1="${chartX}" y1="${y}" x2="${chartX + chartW}" y2="${y}" stroke="${theme.gridLine}" stroke-width="1" stroke-dasharray="4,4"/>`;
    }
    svg += `<text x="${chartX - 8}" y="${y + 4}" fill="${theme.textSecondary}" font-size="10" ${font} text-anchor="end">${formatCount(value)}</text>`;
  }

  svg += `<line x1="${chartX}" y1="${baselineY}" x2="${chartX + chartW}" y2="${baselineY}" stroke="${theme.border}" stroke-width="1.5"/>`;

  for (let i = 0; i < data.length; i++) {
    const d = data[i];
    const x = chartX + i * slot + barGap / 2;

    if (d.commits > 0) {
      const capped = Math.min(d.commits, maxVal);
      const h = (capped / maxVal) * usableH;
      const y = baselineY - h;
      const r = Math.min(barWidth / 2, 3);
      const isOutlier = d.commits > maxVal;

      svg += `<rect x="${x}" y="${y}" width="${barWidth}" height="${h}" fill="${theme.accent}" rx="${r}" opacity="${isOutlier ? 1 : 0.9}">`;
      svg += `<title>${d.date}: ${formatCount(d.commits)} commits</title>`;
      svg += `</rect>`;

      if (isOutlier) {
        // The bar stops at the top of the scale, so say how far past it the day went.
        const cx = Math.max(chartX + 4, Math.min(chartX + chartW - 4, x + barWidth / 2));
        svg += `<polygon points="${cx - 4},${y + 1} ${cx + 4},${y + 1} ${cx},${y - 5}" fill="${theme.accent}" opacity="0.7"/>`;
        if (barWidth >= 18) {
          svg += `<text x="${cx}" y="${y - 8}" fill="${theme.textSecondary}" font-size="9" ${font} text-anchor="middle">${formatCount(d.commits)}</text>`;
        }
      }
    }

    const labelInterval = Math.max(1, Math.floor(data.length / 6));
    if (i % labelInterval === 0 || i === data.length - 1) {
      labels += `<text x="${x + barWidth / 2}" y="${chartY + chartH + 16}" fill="${theme.textSecondary}" font-size="10" ${font} text-anchor="middle">${formatDateLabel(d.date)}</text>`;
    }
  }

  return svg + labels;
}

module.exports = { renderCommitChart, computeCommitScale, niceCeiling };
