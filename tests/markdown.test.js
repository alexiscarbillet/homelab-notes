import assert from "node:assert/strict";
import test from "node:test";
import { parseInline, parseMarkdown, toggleTask } from "../public/markdown.js";

const text = (value) => ({ type: "text", value });

test("headings, paragraphs and single line breaks", () => {
  assert.deepEqual(parseMarkdown("# Groceries\nmilk\neggs\n\nlater"), [
    { type: "heading", level: 1, children: [text("Groceries")] },
    { type: "paragraph", children: [text("milk"), { type: "break" }, text("eggs")] },
    { type: "paragraph", children: [text("later")] }
  ]);
});

test("a list right after a paragraph line starts a list", () => {
  const blocks = parseMarkdown("Shopping:\n- milk\n- eggs");
  assert.equal(blocks[0].type, "paragraph");
  assert.equal(blocks[1].type, "list");
  assert.equal(blocks[1].items.length, 2);
});

test("nested lists, ordered lists and task items", () => {
  const [list] = parseMarkdown("1. one\n   - a\n   - b\n2. two\n\n- [ ] todo\n- [x] done");
  assert.equal(list.ordered, true);
  assert.equal(list.items.length, 2);
  assert.equal(list.items[0].blocks[1].type, "list");
  assert.equal(list.items[0].blocks[1].items.length, 2);
  const [, tasks] = parseMarkdown("1. one\n\n- [ ] todo\n- [x] done");
  assert.deepEqual(tasks.items.map((item) => item.checked), [false, true]);
  assert.deepEqual(tasks.items[0].blocks[0].children, [text("todo")]);
});

test("two-space nested bullets", () => {
  const [list] = parseMarkdown("- a\n  - b\n- c");
  assert.equal(list.items.length, 2);
  assert.equal(list.items[0].blocks[1].type, "list");
});

test("emphasis, strong, strikethrough and code", () => {
  assert.deepEqual(parseInline("**bold** and _it_ ~~no~~ `x*y`"), [
    { type: "strong", children: [text("bold")] },
    text(" and "),
    { type: "emphasis", children: [text("it")] },
    text(" "),
    { type: "strike", children: [text("no")] },
    text(" "),
    { type: "code", value: "x*y" }
  ]);
  assert.deepEqual(parseInline("*a **b** c*"), [
    { type: "emphasis", children: [text("a "), { type: "strong", children: [text("b")] }, text(" c")] }
  ]);
});

test("plain text that looks like Markdown stays text", () => {
  assert.deepEqual(parseInline("2 * 3 * 4 and snake_case_name"), [text("2 * 3 * 4 and snake_case_name")]);
  assert.deepEqual(parseInline("\\*not em\\*"), [text("*not em*")]);
});

test("links keep only http, https and mailto", () => {
  assert.deepEqual(parseInline("[site](https://example.org)"), [
    { type: "link", href: "https://example.org", children: [text("site")] }
  ]);
  assert.deepEqual(parseInline("[x](javascript:alert(1))"), [{ type: "span", children: [text("x")] }]);
  assert.deepEqual(parseInline("see https://example.org/a."), [
    text("see "), { type: "link", href: "https://example.org/a", children: [text("https://example.org/a")] }, text(".")
  ]);
});

test("HTML stays text", () => {
  assert.deepEqual(parseMarkdown("<script>alert(1)</script>"), [
    { type: "paragraph", children: [text("<script>alert(1)</script>")] }
  ]);
});

test("fenced code, quotes, rules and tables", () => {
  const blocks = parseMarkdown("```js\nconst a = **1**;\n```\n> quoted\n> - item\n\n---\n| A | B |\n|:--|--:|\n| 1 | **2** |");
  assert.deepEqual(blocks[0], { type: "code", language: "js", text: "const a = **1**;" });
  assert.equal(blocks[1].type, "quote");
  assert.equal(blocks[1].blocks[1].type, "list");
  assert.equal(blocks[2].type, "rule");
  assert.equal(blocks[3].type, "table");
  assert.deepEqual(blocks[3].align, ["left", "right"]);
  assert.deepEqual(blocks[3].rows[0][1], [{ type: "strong", children: [text("2")] }]);
});

test("Windows line endings", () => {
  assert.equal(parseMarkdown("- a\r\n- b\r\n").at(0).items.length, 2);
});

test("toggleTask changes the n-th task and skips fenced code", () => {
  const source = "- [ ] one\n```\n- [ ] not a task\n```\n> - [x] two\n1. [ ] three";
  assert.equal(toggleTask(source, 0), source.replace("- [ ] one", "- [x] one"));
  assert.equal(toggleTask(source, 1), source.replace("> - [x] two", "> - [ ] two"));
  assert.equal(toggleTask(source, 2), source.replace("1. [ ] three", "1. [x] three"));
  assert.equal(toggleTask(source, 3), source);
});
