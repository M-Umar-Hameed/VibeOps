import { expect, test, vi, afterEach } from "vitest";
import { render, screen, waitFor, fireEvent, act } from "@testing-library/react";

afterEach(() => { vi.useRealTimers(); });

vi.mock("../api/client.js", () => ({
  apiFetchBlob: vi.fn(async () => new Blob(["fake"], { type: "image/png" })),
}));

import { FilePaths, Markdown, parse, segments } from "./Markdown.js";

test("renders bold, heading, bullets, numbered list with no literal markers", () => {
  const { container } = render(
    <Markdown text={"### Heading\n**bold** text\n- item one\n- item two\n1. first\n2. second"} />
  );
  expect(container.textContent).not.toContain("**");
  expect(container.textContent).not.toContain("#");
  expect(container.querySelector("strong")?.textContent).toBe("bold");
  expect(container.querySelectorAll("ul li")).toHaveLength(2);
  expect(container.querySelectorAll("ol li")).toHaveLength(2);
});

test("inline code renders in code element, markers stripped", () => {
  const { container } = render(<Markdown text={"run `npm test` now"} />);
  expect(container.querySelector("code")?.textContent).toBe("npm test");
  expect(container.textContent).not.toContain("`");
});

test("raw HTML stays literal text, never parsed", () => {
  const { container } = render(<Markdown text={"<script>alert(1)</script> **x**"} />);
  expect(container.querySelector("script")).toBeNull();
  expect(container.textContent).toContain("<script>alert(1)</script>");
});

test("unmatched leading ** bolds without literal asterisks", () => {
  const { container } = render(<Markdown text={"**Great idea"} />);
  expect(container.querySelector("strong")?.textContent).toBe("Great idea");
  expect(container.textContent).not.toContain("*");
});

test("an attachment image link renders via AttachmentImage", async () => {
  const path = "/home/user/.vibeops/attachments/11111111-1111-1111-1111-111111111111.png";
  render(<Markdown text={`![shot](${path})`} />);
  await waitFor(() => expect(screen.getByRole("img")).toBeInTheDocument());
});

test("a non-attachment image link renders as literal text", () => {
  const { container } = render(<Markdown text={"![pic](https://example.com/x.png)"} />);
  expect(container.textContent).toContain("![pic](https://example.com/x.png)");
  expect(container.querySelector("img")).toBeNull();
});

const q = (c: HTMLElement, s: string) => c.querySelectorAll(s).length;
const cases: [string, string, (c: HTMLElement) => void][] = [
  ["fence with language", "```ts\nconst a = 1;\n```", (c) => { expect(c.querySelector("pre")?.textContent).toBe("const a = 1;"); expect(c.textContent).toContain("ts"); }],
  ["unfinished fence is already code", "text\n```js\nlet x", (c) => expect(c.querySelector("pre")?.textContent).toBe("let x")],
  ["half typed closing fence is not code", "```\na\n``", (c) => expect(c.querySelector("pre")?.textContent).toBe("a")],
  ["markdown inside a fence stays", "```\n**a** <b>\n```", (c) => { expect(q(c, "strong")).toBe(0); expect(c.querySelector("pre")?.textContent).toBe("**a** <b>"); }],
  ["longer fence keeps shorter one", "````\n```\nx\n```\n````", (c) => expect(c.querySelector("pre")?.textContent).toBe("```\nx\n```")],
  ["diff lines", "```diff\n+new\n-old\n same\n```", (c) => { expect(c.querySelector("[data-diff='add']")?.textContent).toContain("+new"); expect(c.querySelector("[data-diff='del']")?.textContent).toContain("-old"); }],
  ["long block is closed", "```\n" + "l\n".repeat(30) + "```", (c) => expect(c.textContent).toContain("Show all 30 lines")],
  ["table", "| a | b |\n|---|---|\n| 1 | **2** |", (c) => { expect(q(c, "th")).toBe(2); expect(q(c, "td")).toBe(2); expect(q(c, "td strong")).toBe(1); }],
  ["escaped pipe in a cell", "a|b\n-|-\nx\\|y|z", (c) => expect(c.querySelector("td")?.textContent).toBe("x|y")],
  ["http link opens outside", "[s](https://example.com/a_(b))", (c) => { const a = c.querySelector("a")!; expect(a.getAttribute("href")).toBe("https://example.com/a_(b)"); expect(a.getAttribute("target")).toBe("_blank"); }],
  ["in-app link", "[t](/tickets/abc)", (c) => expect(c.querySelector("a")?.getAttribute("href")).toBe("/tickets/abc")],
  ["javascript link", "[x](javascript:alert(1))", (c) => { expect(q(c, "a")).toBe(0); expect(c.textContent).toContain("javascript:"); }],
  ["mixed case javascript link", "[x](JaVaScRiPt:alert%281%29)", (c) => expect(q(c, "a")).toBe(0)],
  ["data link", "[x](data:text/html;base64,AAAA)", (c) => expect(q(c, "a")).toBe(0)],
  ["protocol relative link", "[x](//evil.com)", (c) => expect(q(c, "a")).toBe(0)],
  ["backslash link", "[x](/\\evil.com)", (c) => expect(q(c, "a")).toBe(0)],
  ["html stays text", "<img src=x onerror=alert(1)>", (c) => { expect(q(c, "img")).toBe(0); expect(c.textContent).toContain("onerror"); }],
  ["remote image", "![a](https://e.com/x.png)", (c) => expect(q(c, "img,a")).toBe(0)],
  ["italics", "an *em* and _also_ word", (c) => expect(q(c, "em")).toBe(2)],
  ["no italics inside names", "a_b_c and 2 * 3 * 4", (c) => expect(q(c, "em")).toBe(0)],
  ["code inside bold", "**a `b` c**", (c) => expect(q(c, "strong code")).toBe(1)],
  ["quote", "> one\n> two", (c) => expect(c.querySelector("blockquote")?.textContent).toBe("one two")],
  ["deep quote is bounded", ">".repeat(5000) + " x", (c) => expect(q(c, "blockquote")).toBeLessThan(10)],
  ["nested lists", "1. a\n   - b\n   - c\n2. d", (c) => { expect(q(c, "ol > li")).toBe(2); expect(q(c, "ol ul > li")).toBe(2); }],
  ["list start number", "3. c\n4. d", (c) => expect(c.querySelector("ol")?.getAttribute("start")).toBe("3")],
  ["numbers go on after a fence", "1. a\n\n```\nx\n```\n\n2. b", (c) => expect(c.querySelectorAll("ol")[1].getAttribute("start")).toBe("2")],
  ["rule", "a\n\n---\n\nb", (c) => expect(q(c, "hr")).toBe(1)],
  ["headings", "## Two", (c) => expect(c.querySelector("h3,h4")?.textContent).toBe("Two")],
];

test.each(cases)("%s", (_name, text, check) => {
  const { container } = render(<Markdown text={text} />);
  check(container);
});

test.each([
  ["brackets", "[".repeat(100_000)],
  ["links without end", "[a](".repeat(25_000)],
  ["stars", "*a ".repeat(33_000)],
  ["underscores", "_".repeat(100_000)],
  ["backticks", "`".repeat(100_000)],
  ["images", "![".repeat(50_000)],
  ["pipes", "|".repeat(100_000) + "\n" + "|-".repeat(10) ],
  ["angle brackets", "<a ".repeat(33_000)],
])("100,000 hostile characters parse fast: %s", (_n, text) => {
  const t = performance.now();
  parse(text);
  expect(performance.now() - t).toBeLessThan(100);
});

test("a link to a file of this computer opens the file here, or stays a plain name", () => {
  const open = vi.fn();
  render(
    <FilePaths.Provider value={{ files: new Set(["src/cart.js", "src/my file.js"]), open }}>
      <Markdown text={"See [cart.js](file:///C:/work/copy/src/cart.js#L12), [mine](file:///home/a/copy/src/my%20file.js) and [other](file:///C:/work/secret.txt)."} />
    </FilePaths.Provider>,
  );
  screen.getByRole("button", { name: "cart.js" }).click();
  expect(open).toHaveBeenCalledWith("src/cart.js", 12);
  screen.getByRole("button", { name: "mine" }).click();
  expect(open).toHaveBeenLastCalledWith("src/my file.js", undefined);
  expect(screen.queryByRole("button", { name: "other" })).toBeNull();
  expect(screen.queryByRole("link")).toBeNull();
  expect(document.body.textContent).toContain("cart.js, mine and other.");
});

test("code block Copy resets after two seconds and shows Copy failed on rejection", async () => {
  vi.useFakeTimers({ shouldAdvanceTime: true });
  const writeText = vi.fn().mockResolvedValue(undefined);
  Object.defineProperty(navigator, "clipboard", { value: { writeText }, configurable: true });
  render(<Markdown text={"```ts\nconst a = 1;\n```"} />);
  const btn = screen.getByRole("button", { name: "Copy" });
  await act(async () => { fireEvent.click(btn); });
  expect(btn).toHaveTextContent("Copied");
  await act(async () => { vi.advanceTimersByTime(2000); });
  expect(btn).toHaveTextContent("Copy");

  writeText.mockRejectedValueOnce(new Error("denied"));
  await act(async () => { fireEvent.click(btn); });
  expect(btn).toHaveTextContent("Copy failed");
  await act(async () => { vi.advanceTimersByTime(2000); });
  expect(btn).toHaveTextContent("Copy");
});

test.each([
  ["paragraphs", "First para.\n\nSecond para.\n\nThird para."],
  ["headings and rule", "# One\n\nBody text.\n\n---\n\n## Two\n\nMore."],
  ["fence with blank line inside", "Before.\n\n```ts\nconst a = 1;\n\nconst b = 2;\n```\n\nAfter."],
  ["nested lists", "1. first\n   - sub a\n   - sub b\n2. second\n\nAfter list."],
  ["list continued after fence", "1. a\n\n```\nx\n```\n\n2. b"],
  ["table", "| a | b |\n|---|---|\n| 1 | 2 |\n\nAfter table."],
  ["quote", "> one\n> two\n\nAfter quote."],
  ["crlf and leading/trailing blanks", "\r\n\r\nAlpha.\r\n\r\nBeta.\r\n\r\n"],
])("segments match full parse: %s", (_name, text) => {
  expect(segments(text).flatMap((s) => parse(s))).toEqual(parse(text));
});

test("finished segment does not re-render when a later segment grows", () => {
  let reads = 0;
  const files = new Set<string>();
  const ctx = { get files() { reads++; return files; }, open: () => {} };
  const { rerender } = render(
    <FilePaths.Provider value={ctx}>
      <Markdown text={"First para.\n\nSecond para."} />
    </FilePaths.Provider>,
  );
  expect(reads).toBe(2);
  rerender(
    <FilePaths.Provider value={ctx}>
      <Markdown text={"First para.\n\nSecond para grows more."} />
    </FilePaths.Provider>,
  );
  expect(reads).toBe(3);
});
