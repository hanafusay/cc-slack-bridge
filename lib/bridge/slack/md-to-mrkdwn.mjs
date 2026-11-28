/**
 * md-to-mrkdwn.mjs — Convert standard Markdown to Slack mrkdwn format
 *
 * Slack mrkdwn is NOT standard Markdown. Key differences:
 *   - Bold: *text* (not **text**)
 *   - Italic: _text_ (not *text*)
 *   - Strikethrough: ~text~ (not ~~text~~)
 *   - Links: <url|text> (not [text](url))
 *   - No headings, tables, or horizontal rules
 *   - Code blocks and inline code work the same (```)
 */

/**
 * Convert standard Markdown text to Slack mrkdwn.
 * Preserves code blocks and inline code from being modified.
 *
 * @param {string} text - Standard Markdown text
 * @returns {string} Slack mrkdwn text
 */
export function mdToMrkdwn(text) {
  if (!text) return text;

  const codeBlocks = [];
  let result = text;

  // 1. Convert tables FIRST (they produce new code blocks that need protection)
  result = convertTables(result);

  // 2. Extract and protect ALL code blocks and inline code
  // Fenced code blocks (```...```)
  result = result.replace(/```[\s\S]*?```/g, (match) => {
    codeBlocks.push(match);
    return `\x00CODE${codeBlocks.length - 1}\x00`;
  });

  // Inline code (`...`)
  result = result.replace(/`[^`\n]+`/g, (match) => {
    codeBlocks.push(match);
    return `\x00CODE${codeBlocks.length - 1}\x00`;
  });

  // 3. Convert headings: # text → *text*
  result = result.replace(/^#{1,6}\s+(.+)$/gm, '*$1*');

  // 4. Convert bold: **text** → *text*
  result = result.replace(/\*\*(.+?)\*\*/g, '*$1*');

  // 5. Convert bold alt: __text__ → *text*
  result = result.replace(/__(.+?)__/g, '*$1*');

  // 6. Convert strikethrough: ~~text~~ → ~text~
  result = result.replace(/~~(.+?)~~/g, '~$1~');

  // 7. Convert links: [text](url) → <url|text>
  result = result.replace(/\[([^\]]+)\]\(([^)]+)\)/g, '<$2|$1>');

  // 8. Convert image links: ![alt](url) → <url|alt>
  result = result.replace(/!\[([^\]]*)\]\(([^)]+)\)/g, '<$2|$1>');

  // 9. Convert horizontal rules: --- or *** or ___ → ───
  result = result.replace(/^[-*_]{3,}\s*$/gm, '───');

  // 10. Convert unordered list markers: "- item" → "• item"
  //     Only at the start of a line, with optional leading spaces
  result = result.replace(/^(\s*)[-*]\s+/gm, '$1• ');

  // 11. Restore protected code blocks
  result = result.replace(/\x00CODE(\d+)\x00/g, (_, idx) => codeBlocks[parseInt(idx)]);

  return result;
}

/**
 * Convert Markdown tables to a readable plain-text format for Slack.
 * Wraps in code block for monospace alignment.
 * Separator rows (|---|---|) are detected with a regex that allows | inside.
 */
function convertTables(text) {
  const lines = text.split('\n');
  const result = [];
  let i = 0;

  while (i < lines.length) {
    // Detect table: line starts with | and contains at least 2 |
    if (/^\s*\|.*\|/.test(lines[i])) {
      const tableLines = [];
      while (i < lines.length && /^\s*\|.*\|/.test(lines[i])) {
        tableLines.push(lines[i]);
        i++;
      }

      // Parse table — filter separator rows like |---|---------|------|
      const rows = tableLines
        .filter(line => !/^\s*[-:\s|]+\s*$/.test(line)) // Remove separator rows
        .map(line =>
          line
            .replace(/^\s*\|/, '')
            .replace(/\|\s*$/, '')
            .split('|')
            .map(cell => cell.trim())
        );

      if (rows.length === 0) continue;

      // Calculate column widths
      const colWidths = [];
      for (const row of rows) {
        for (let c = 0; c < row.length; c++) {
          colWidths[c] = Math.max(colWidths[c] || 0, row[c].length);
        }
      }

      // Format as aligned text in code block for readability
      const formatted = rows.map(row =>
        row.map((cell, c) => cell.padEnd(colWidths[c] || 0)).join('  ')
      );

      // Header + separator + data rows, wrapped in code block
      if (formatted.length > 1) {
        result.push('```');
        result.push(formatted[0]);
        result.push('─'.repeat(formatted[0].length));
        for (let r = 1; r < formatted.length; r++) {
          result.push(formatted[r]);
        }
        result.push('```');
      } else {
        result.push(formatted[0]);
      }
    } else {
      result.push(lines[i]);
      i++;
    }
  }

  return result.join('\n');
}
