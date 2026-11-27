// Line-level diff between the original file and the AI's corrected version.
//
// The common prefix and suffix are trimmed first, which keeps the usual
// "small edit inside a big file" case fast. The remaining middle block is
// diffed with a longest-common-subsequence walk.

const MAX_LCS_CELLS = 4_000_000; // ~2000 x 2000 lines

function lcsDiff(a, b, offset) {
  const n = a.length;
  const m = b.length;

  // dp[i][j] = length of the LCS of a[i..] and b[j..]
  const dp = Array.from({ length: n + 1 }, () => new Uint32Array(m + 1));
  for (let i = n - 1; i >= 0; i--) {
    for (let j = m - 1; j >= 0; j--) {
      dp[i][j] =
        a[i] === b[j]
          ? dp[i + 1][j + 1] + 1
          : Math.max(dp[i + 1][j], dp[i][j + 1]);
    }
  }

  const rows = [];
  let i = 0;
  let j = 0;
  while (i < n && j < m) {
    if (a[i] === b[j]) {
      rows.push({ type: "same", oldNo: offset + i + 1, newNo: offset + j + 1, text: a[i] });
      i++;
      j++;
    } else if (dp[i + 1][j] >= dp[i][j + 1]) {
      rows.push({ type: "del", oldNo: offset + i + 1, newNo: null, text: a[i] });
      i++;
    } else {
      rows.push({ type: "add", oldNo: null, newNo: offset + j + 1, text: b[j] });
      j++;
    }
  }
  while (i < n) {
    rows.push({ type: "del", oldNo: offset + i + 1, newNo: null, text: a[i] });
    i++;
  }
  while (j < m) {
    rows.push({ type: "add", oldNo: null, newNo: offset + j + 1, text: b[j] });
    j++;
  }
  return rows;
}

/**
 * Diff two texts line by line.
 * @returns {Array<{type: "same"|"add"|"del", oldNo: number|null, newNo: number|null, text: string}>}
 */
export function diffLines(oldText, newText) {
  // A trailing newline shows up as a phantom empty line on one side only,
  // which would render as a spurious deletion. Normalise it away.
  const stripTrailingNewline = (s) => String(s ?? "").replace(/\n+$/, "");
  const a = stripTrailingNewline(oldText).split("\n");
  const b = stripTrailingNewline(newText).split("\n");

  // Trim the common prefix.
  let start = 0;
  while (start < a.length && start < b.length && a[start] === b[start]) start++;

  // Trim the common suffix.
  let endA = a.length;
  let endB = b.length;
  while (endA > start && endB > start && a[endA - 1] === b[endB - 1]) {
    endA--;
    endB--;
  }

  const rows = [];
  for (let i = 0; i < start; i++) {
    rows.push({ type: "same", oldNo: i + 1, newNo: i + 1, text: a[i] });
  }

  const midA = a.slice(start, endA);
  const midB = b.slice(start, endB);

  if (midA.length * midB.length > MAX_LCS_CELLS) {
    // Too large for an exact diff — present the changed region as a swap.
    midA.forEach((text, i) =>
      rows.push({ type: "del", oldNo: start + i + 1, newNo: null, text })
    );
    midB.forEach((text, i) =>
      rows.push({ type: "add", oldNo: null, newNo: start + i + 1, text })
    );
  } else {
    rows.push(...lcsDiff(midA, midB, start));
  }

  for (let i = 0; i < a.length - endA; i++) {
    rows.push({
      type: "same",
      oldNo: endA + i + 1,
      newNo: endB + i + 1,
      text: a[endA + i],
    });
  }

  return rows;
}

/** Count added and removed lines in a diff. */
export function diffStats(rows) {
  let added = 0;
  let removed = 0;
  for (const row of rows) {
    if (row.type === "add") added++;
    else if (row.type === "del") removed++;
  }
  return { added, removed };
}

/** Keep only the rows around each change, with `context` lines of padding. */
export function collapseUnchanged(rows, context = 3) {
  const keep = new Set();
  rows.forEach((row, i) => {
    if (row.type === "same") return;
    for (let j = Math.max(0, i - context); j <= Math.min(rows.length - 1, i + context); j++) {
      keep.add(j);
    }
  });
  const out = [];
  let skipped = 0;
  rows.forEach((row, i) => {
    if (keep.has(i)) {
      if (skipped > 0) {
        out.push({ type: "gap", oldNo: null, newNo: null, text: `… ${skipped} unchanged lines` });
        skipped = 0;
      }
      out.push(row);
    } else {
      skipped++;
    }
  });
  return out;
}
