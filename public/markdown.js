// A small Markdown renderer for notes: headings, paragraphs, bold, italic, strikethrough, inline code,
// fenced code, quotes, nested lists, task lists, tables, horizontal rules and links.
//
// parseMarkdown() returns plain objects (testable without a browser); renderMarkdown() turns them into
// DOM nodes with createElement and textContent only, never innerHTML, so a note cannot inject HTML or
// scripts. Links keep only http, https and mailto addresses. A single line break stays a line break,
// as notes were written before Markdown.

const FENCE = /^ {0,3}(`{3,}|~{3,})\s*([\w+-]*)\s*$/;
const HEADING = /^ {0,3}(#{1,6})(?:\s+(.*?))?\s*#*\s*$/;
const RULE = /^ {0,3}([-*_])(?:\s*\1){2,}\s*$/;
const QUOTE = /^ {0,3}> ?(.*)$/;
const ITEM = /^( *)([-*+]|\d{1,9}[.)])(?:\s+(.*))?$/;
const TABLE_SEPARATOR = /^\s*\|?\s*:?-+:?\s*(\|\s*:?-+:?\s*)*\|?\s*$/;
const TASK = /^\[([ xX])\](?:\s+|$)/;
const SAFE_URL = /^(https?:\/\/|mailto:)/i;
// Task markers in the source, in document order, outside fenced code (see toggleTask).
const TASK_LINE = /^((?: {0,3}>)* *(?:[-*+]|\d{1,9}[.)])\s+)\[([ xX])\]/;

const indentOf = (line) => line.match(/^ */)[0].length;
const isBlank = (line) => line.trim() === "";
const expandTabs = (line) => line.replace(/\t/g, "    ");

function startsBlock(line) {
  return FENCE.test(line) || HEADING.test(line) || RULE.test(line) || QUOTE.test(line) || ITEM.test(line);
}

function splitRow(line) {
  let row = line.trim();
  if (row.startsWith("|")) row = row.slice(1);
  if (row.endsWith("|") && !row.endsWith("\\|")) row = row.slice(0, -1);
  const cells = [];
  let cell = "";
  for (let i = 0; i < row.length; i += 1) {
    if (row[i] === "\\" && row[i + 1] === "|") {
      cell += "|";
      i += 1;
    } else if (row[i] === "|") {
      cells.push(cell.trim());
      cell = "";
    } else {
      cell += row[i];
    }
  }
  cells.push(cell.trim());
  return cells;
}

function parseList(lines, start) {
  const first = lines[start].match(ITEM);
  const baseIndent = first[1].length;
  const ordered = /\d/.test(first[2]);
  const list = { type: "list", ordered, start: ordered ? Number.parseInt(first[2], 10) : 1, items: [] };
  let i = start;
  let current = null;
  while (i < lines.length) {
    const line = lines[i];
    const match = line.match(ITEM);
    if (match && match[1].length <= baseIndent + 1 && /\d/.test(match[2]) === ordered) {
      const contentIndent = match[1].length + match[2].length + 1;
      current = { lines: [match[3] ?? ""], contentIndent };
      list.items.push(current);
      i += 1;
      continue;
    }
    if (isBlank(line)) {
      let next = i + 1;
      while (next < lines.length && isBlank(lines[next])) next += 1;
      if (next >= lines.length) break;
      const nextMatch = lines[next].match(ITEM);
      const sameList = nextMatch && nextMatch[1].length <= baseIndent + 1 && /\d/.test(nextMatch[2]) === ordered;
      if (!sameList && indentOf(lines[next]) < current.contentIndent) break;
      for (; i < next; i += 1) current.lines.push("");
      continue;
    }
    if (indentOf(line) >= current.contentIndent) {
      current.lines.push(line.slice(current.contentIndent));
    } else if (indentOf(line) > baseIndent) {
      current.lines.push(line.trimStart());
    } else if (!startsBlock(line) && current.lines.at(-1) !== "") {
      current.lines.push(line.trim()); // lazy continuation of the item's paragraph
    } else {
      break;
    }
    i += 1;
  }
  list.items = list.items.map(({ lines: itemLines }) => {
    const item = { checked: null, blocks: [] };
    const task = itemLines[0].match(TASK);
    if (task) {
      item.checked = task[1] !== " ";
      itemLines[0] = itemLines[0].slice(task[0].length);
    }
    item.blocks = parseBlocks(itemLines);
    return item;
  });
  return [list, i];
}

function parseBlocks(lines) {
  const blocks = [];
  let i = 0;
  while (i < lines.length) {
    const line = lines[i];
    if (isBlank(line)) {
      i += 1;
      continue;
    }
    const fence = line.match(FENCE);
    if (fence) {
      const code = [];
      i += 1;
      while (i < lines.length && !(lines[i].trim().startsWith(fence[1][0].repeat(fence[1].length))
        && lines[i].trim().replace(/[`~]/g, "") === "")) {
        code.push(lines[i]);
        i += 1;
      }
      blocks.push({ type: "code", language: fence[2], text: code.join("\n") });
      i += 1;
      continue;
    }
    const heading = line.match(HEADING);
    if (heading) {
      blocks.push({ type: "heading", level: heading[1].length, children: parseInline(heading[2] ?? "") });
      i += 1;
      continue;
    }
    if (RULE.test(line)) {
      blocks.push({ type: "rule" });
      i += 1;
      continue;
    }
    if (QUOTE.test(line)) {
      const quoted = [];
      while (i < lines.length && QUOTE.test(lines[i])) {
        quoted.push(lines[i].match(QUOTE)[1]);
        i += 1;
      }
      blocks.push({ type: "quote", blocks: parseBlocks(quoted) });
      continue;
    }
    if (ITEM.test(line)) {
      const [list, next] = parseList(lines, i);
      blocks.push(list);
      i = next;
      continue;
    }
    if (line.includes("|") && i + 1 < lines.length && TABLE_SEPARATOR.test(lines[i + 1]) && lines[i + 1].includes("-")) {
      const header = splitRow(line);
      const align = splitRow(lines[i + 1]).map((cell) =>
        cell.startsWith(":") && cell.endsWith(":") ? "center" : cell.endsWith(":") ? "right" : cell.startsWith(":") ? "left" : null);
      const rows = [];
      i += 2;
      while (i < lines.length && !isBlank(lines[i]) && lines[i].includes("|")) {
        rows.push(splitRow(lines[i]));
        i += 1;
      }
      const width = header.length;
      const cells = (row) => Array.from({ length: width }, (_, column) => parseInline(row[column] ?? ""));
      blocks.push({ type: "table", align: align.slice(0, width), header: cells(header), rows: rows.map(cells) });
      continue;
    }
    const paragraph = [];
    while (i < lines.length && !isBlank(lines[i]) && (paragraph.length === 0 || !startsBlock(lines[i]))) {
      paragraph.push(lines[i].trim());
      i += 1;
    }
    blocks.push({ type: "paragraph", children: parseInline(paragraph.join("\n")) });
  }
  return blocks;
}

function findClosing(text, delimiter, from) {
  let index = text.indexOf(delimiter, from);
  while (index !== -1) {
    const before = text[index - 1];
    const after = text[index + delimiter.length];
    const wordAfter = delimiter[0] === "_" && after !== undefined && /\w/.test(after);
    // A single * or _ next to another one belongs to a ** or __ pair.
    const partOfPair = delimiter.length === 1 && (before === delimiter || after === delimiter);
    if (before !== undefined && !/\s/.test(before) && before !== "\\" && !wordAfter && !partOfPair) return index;
    index = text.indexOf(delimiter, index + 1);
  }
  return -1;
}

function findLinkEnd(text, open) {
  // text[open] is "[": returns the index of the matching "]" (nested brackets allowed).
  let depth = 0;
  for (let i = open; i < text.length; i += 1) {
    if (text[i] === "\\") i += 1;
    else if (text[i] === "[") depth += 1;
    else if (text[i] === "]") {
      depth -= 1;
      if (depth === 0) return i;
    }
  }
  return -1;
}

function safeHref(url) {
  const trimmed = url.trim();
  return SAFE_URL.test(trimmed) ? trimmed : null;
}

export function parseInline(text) {
  const nodes = [];
  let buffer = "";
  const flush = () => {
    if (buffer) nodes.push({ type: "text", value: buffer });
    buffer = "";
  };
  let i = 0;
  while (i < text.length) {
    const char = text[i];
    const rest = text.slice(i);
    if (char === "\\" && i + 1 < text.length && /[!-/:-@[-`{-~]/.test(text[i + 1])) {
      buffer += text[i + 1];
      i += 2;
      continue;
    }
    if (char === "\n") {
      flush();
      nodes.push({ type: "break" });
      i += 1;
      continue;
    }
    if (char === "`") {
      const ticks = rest.match(/^`+/)[0];
      const end = text.indexOf(ticks, i + ticks.length);
      if (end !== -1) {
        flush();
        let code = text.slice(i + ticks.length, end).replace(/\n/g, " ");
        if (/^ .* $/.test(code)) code = code.slice(1, -1);
        nodes.push({ type: "code", value: code });
        i = end + ticks.length;
        continue;
      }
      buffer += ticks;
      i += ticks.length;
      continue;
    }
    if (char === "[" || (char === "!" && text[i + 1] === "[")) {
      const open = char === "!" ? i + 1 : i;
      const close = findLinkEnd(text, open);
      const target = close !== -1 ? text.slice(close + 1).match(/^\(\s*<?([^\s()<>]+(?:\([^\s()]*\)[^\s()<>]*)*)>?(?:\s+"[^"]*")?\s*\)/) : null;
      if (target) {
        flush();
        const label = text.slice(open + 1, close);
        const href = safeHref(target[1]);
        const children = char === "!" ? [{ type: "text", value: label || target[1] }] : parseInline(label);
        nodes.push(href ? { type: "link", href, children } : { type: "span", children });
        i = close + 1 + target[0].length;
        continue;
      }
    }
    if (char === "<") {
      const auto = rest.match(/^<((?:https?:\/\/|mailto:)[^\s<>]+)>/i);
      if (auto) {
        flush();
        nodes.push({ type: "link", href: auto[1], children: [{ type: "text", value: auto[1].replace(/^mailto:/i, "") }] });
        i += auto[0].length;
        continue;
      }
    }
    if ((char === "h" || char === "H") && (i === 0 || /[\s(]/.test(text[i - 1]))) {
      const bare = rest.match(/^https?:\/\/[^\s<]+/i);
      if (bare) {
        let url = bare[0].replace(/[.,;:!?'"]+$/, "");
        if (url.endsWith(")") && !url.includes("(")) url = url.slice(0, -1);
        flush();
        nodes.push({ type: "link", href: url, children: [{ type: "text", value: url }] });
        i += url.length;
        continue;
      }
    }
    const delimiter = ["**", "__", "~~", "*", "_"].find((d) => rest.startsWith(d));
    if (delimiter) {
      const after = text[i + delimiter.length];
      const before = text[i - 1];
      const intraword = delimiter[0] === "_" && before !== undefined && /\w/.test(before);
      if (after !== undefined && !/\s/.test(after) && !intraword) {
        const end = findClosing(text, delimiter, i + delimiter.length + 1);
        if (end !== -1) {
          flush();
          const type = delimiter === "~~" ? "strike" : delimiter.length === 2 ? "strong" : "emphasis";
          nodes.push({ type, children: parseInline(text.slice(i + delimiter.length, end)) });
          i = end + delimiter.length;
          continue;
        }
      }
      buffer += delimiter;
      i += delimiter.length;
      continue;
    }
    buffer += char;
    i += 1;
  }
  flush();
  return nodes;
}

export function parseMarkdown(source) {
  const lines = String(source ?? "").replace(/\r\n?/g, "\n").split("\n").map(expandTabs);
  return parseBlocks(lines);
}

/** Ticks or unticks the n-th task (document order) in the source; returns the new source. */
export function toggleTask(source, index) {
  const lines = String(source).replace(/\r\n?/g, "\n").split("\n");
  let fence = null;
  let seen = 0;
  for (let i = 0; i < lines.length; i += 1) {
    const line = expandTabs(lines[i]);
    const fenceMatch = line.match(FENCE);
    if (fenceMatch) {
      if (!fence) fence = fenceMatch[1][0];
      else if (fenceMatch[1][0] === fence && fenceMatch[2] === "") fence = null;
      continue;
    }
    if (fence) continue;
    const task = line.match(TASK_LINE);
    if (!task) continue;
    if (seen === index) {
      const mark = task[2] === " " ? "x" : " ";
      lines[i] = `${task[1]}[${mark}]${line.slice(task[0].length)}`;
      return lines.join("\n");
    }
    seen += 1;
  }
  return lines.join("\n");
}

function renderInline(nodes, doc, parent) {
  for (const node of nodes) {
    if (node.type === "text") {
      parent.append(doc.createTextNode(node.value));
    } else if (node.type === "break") {
      parent.append(doc.createElement("br"));
    } else if (node.type === "code") {
      const code = doc.createElement("code");
      code.textContent = node.value;
      parent.append(code);
    } else {
      const tag = { strong: "strong", emphasis: "em", strike: "del", link: "a", span: "span" }[node.type];
      const element = doc.createElement(tag);
      if (node.type === "link") {
        element.href = node.href;
        element.target = "_blank";
        element.rel = "noopener noreferrer";
      }
      renderInline(node.children, doc, element);
      parent.append(element);
    }
  }
}

function renderBlocks(blocks, doc, parent, state) {
  for (const block of blocks) {
    let element;
    if (block.type === "paragraph") {
      element = doc.createElement("p");
      renderInline(block.children, doc, element);
    } else if (block.type === "heading") {
      element = doc.createElement(`h${Math.min(block.level + 2, 6)}`);
      element.className = `md-heading md-h${block.level}`;
      renderInline(block.children, doc, element);
    } else if (block.type === "rule") {
      element = doc.createElement("hr");
    } else if (block.type === "code") {
      element = doc.createElement("pre");
      const code = doc.createElement("code");
      code.textContent = block.text;
      element.append(code);
    } else if (block.type === "quote") {
      element = doc.createElement("blockquote");
      renderBlocks(block.blocks, doc, element, state);
    } else if (block.type === "list") {
      element = doc.createElement(block.ordered ? "ol" : "ul");
      if (block.ordered && block.start !== 1) element.start = block.start;
      for (const item of block.items) {
        const li = doc.createElement("li");
        if (item.checked !== null) {
          li.className = "md-task";
          const box = doc.createElement("input");
          box.type = "checkbox";
          box.checked = item.checked;
          box.dataset.taskIndex = String(state.tasks);
          box.disabled = !state.interactive;
          box.setAttribute("aria-label", item.checked ? "Done: untick" : "To do: tick");
          state.tasks += 1;
          li.append(box);
        }
        // The first paragraph sits on the bullet's line; what follows (a nested list, a quote) below it.
        if (item.blocks[0]?.type === "paragraph") {
          const span = doc.createElement("span");
          renderInline(item.blocks[0].children, doc, span);
          li.append(span);
          renderBlocks(item.blocks.slice(1), doc, li, state);
        } else {
          renderBlocks(item.blocks, doc, li, state);
        }
        element.append(li);
      }
    } else if (block.type === "table") {
      element = doc.createElement("div");
      element.className = "md-table";
      const table = doc.createElement("table");
      const row = (cells, tag) => {
        const tr = doc.createElement("tr");
        cells.forEach((cell, column) => {
          const td = doc.createElement(tag);
          if (block.align[column]) td.style.textAlign = block.align[column];
          renderInline(cell, doc, td);
          tr.append(td);
        });
        return tr;
      };
      const head = doc.createElement("thead");
      head.append(row(block.header, "th"));
      const body = doc.createElement("tbody");
      for (const cells of block.rows) body.append(row(cells, "td"));
      table.append(head, body);
      element.append(table);
    }
    if (element) parent.append(element);
  }
}

/** Markdown source to a DocumentFragment. interactive: task checkboxes can be clicked. */
export function renderMarkdown(source, { doc = document, interactive = false } = {}) {
  const fragment = doc.createDocumentFragment();
  renderBlocks(parseMarkdown(source), doc, fragment, { tasks: 0, interactive });
  return fragment;
}
