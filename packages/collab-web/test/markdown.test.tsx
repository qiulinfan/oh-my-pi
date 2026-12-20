import { expect, it } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import { type FrozenMarkdownPrefix, Markdown, renderStreamingMarkdown } from "../src/components/transcript/Markdown";

function render(text: string): string {
	return renderToStaticMarkup(<Markdown text={text} />);
}

it("preserves tree-shaped soft breaks in paragraphs and tight list items", () => {
	expect(render("Tree\n├── First\n└── Last")).toContain("Tree<br>├── First<br>└── Last");
	expect(render("- Decision:\n  │   └── detail")).toContain("<li>Decision:<br>│   └── detail</li>");
});

it("strips allowed text and advisory wrappers, but escapes unsafe markup and entities", () => {
	const html = render(
		'<advisory severity="info">Keep this advice.</advisory>\n<span>&lt;▃&gt;</span> <text>inline</text> <img src=x>',
	);
	for (const text of ["Keep this advice.", "&lt;▃&gt; inline", "&lt;img src=x&gt;"]) expect(html).toContain(text);
	expect(html).not.toMatch(/(?:<|&lt;)\/?(?:span|text|advisory)|<img src=x/);
});

it("rejects unsafe links even after browser normalization, but retains safe hrefs", () => {
	const html = render(
		"[ctl](\u0001javascript:alert(1)) [plain](javascript:alert(1)) [ok](https://example.com) [mail](mailto:a@b.test) [rel](#anchor)",
	);
	expect(html).not.toContain("javascript:alert(1)");
	for (const href of ["https://example.com", "mailto:a@b.test", "#anchor"]) expect(html).toContain(`href="${href}"`);
});

it("keeps local links for the page to open, and opens only web links in a new tab", () => {
	const html = render("[f](file:///tmp/a.md) [line](notes.txt:12) [rel](src/a.ts:3) [web](https://example.com)");
	expect(html).toContain('<a href="file:///tmp/a.md">f</a>');
	// Read as a scheme otherwise, a file name with a line keeps its place as a relative path.
	expect(html).toContain('<a href="./notes.txt:12">line</a>');
	expect(html).toContain('<a href="src/a.ts:3">rel</a>');
	expect(html).toContain('<a href="https://example.com" target="_blank" rel="noopener">web</a>');
});

it("draws <details> as a disclosure with Markdown inside, and keeps other raw tags escaped", () => {
	const html = render(
		"Before\n<details>\n<summary>Open **me**</summary>\n\nFirst *para*.\n\n<img src=x>\n\n</details>\n\nAfter",
	);
	expect(html).toContain('<details class="tr-details"><summary>Open <strong>me</strong></summary>');
	expect(html).toContain("<p>First <em>para</em>.</p>");
	expect(html).toContain("&lt;img src=x&gt;");
	expect(html).not.toContain("&lt;details");
	expect(html).not.toContain("&lt;summary");
	expect(html.indexOf("</details>")).toBeLessThan(html.indexOf("<p>After</p>"));
});

it("draws a one-line <details>, nests them, and leaves an unclosed one open to the end of the text", () => {
	expect(render("<details> <summary>See</summary> Body text. </details> tail")).toContain(
		'<details class="tr-details"><summary>See</summary><p>Body text.</p>\n</details>',
	);
	expect(
		render("<details>\n<summary>A</summary>\n\n<details>\n<summary>B</summary>\n\nb\n\n</details>\n\na\n\n</details>"),
	).toMatch(
		/<summary>A<\/summary><details class="tr-details"><summary>B<\/summary><p>b<\/p>\n<\/details>\n<p>a<\/p>\n<\/details>/,
	);
	expect(render("<details>\n<summary>A</summary>\n\nstill\n\nstreaming")).toContain(
		'<details class="tr-details" open><summary>A</summary><p>still</p>\n<p>streaming</p>\n</details>',
	);
});

it("draws footnote references and definitions instead of links to their text", () => {
	const html = render("Text[^1] and [^x](https://a.b).\n\n[^1]: The **note**.");
	expect(html).toContain('Text<sup class="tr-footnote-ref">1</sup>');
	expect(html).toContain('<p class="tr-footnote"><sup>1</sup> The <strong>note</strong>.</p>');
	expect(html).toContain('<a href="https://a.b" target="_blank" rel="noopener">^x</a>');
	expect(html).not.toContain('href="The');
});

it("highlights a fenced block through the page's highlight.js, and leaves it plain without one", () => {
	const fence = "```ts\nconst a = 1;\n```";
	expect(render(fence)).toContain('<code class="language-ts">const a = 1;\n</code>');
	const host = globalThis as { hljs?: unknown };
	host.hljs = {
		getLanguage: (name: string) => (name === "ts" ? {} : undefined),
		highlight: (code: string) => ({
			value: `<span class="hljs-keyword">${code.slice(0, 5)}</span>${code.slice(5)}`,
		}),
	};
	try {
		expect(render(fence)).toContain(
			'<pre><code class="hljs language-ts"><span class="hljs-keyword">const</span> a = 1;</code></pre>',
		);
		expect(render("```mermaid\nflowchart LR\n```")).toContain('<code class="language-mermaid">');
	} finally {
		delete host.hljs;
	}
});

it("typesets all delimiter forms as MathML and marks display mode", () => {
	const inline = render(`${"ordinary prose ".repeat(400)}then $E=mc^2$ and \\(x^2\\)`);
	for (const tex of ["E=mc^2", "x^2"]) expect(inline).toContain(`encoding="application/x-tex">${tex}</annotation>`);
	expect(inline).toContain("<math");
	expect(inline).not.toMatch(/display="block"|katex-html|katex-strut/);
	expect(render("$$E=mc^2$$ and \\[y^2\\]").match(/display="block"/g)).toHaveLength(2);
});

it("preserves rows in display blocks with or without preceding prose", () => {
	const matrix = "$$\n\\begin{pmatrix}a & b \\\\ c & d\\end{pmatrix}\n$$";
	for (const input of [matrix, `prose\n${matrix}\ntail`]) {
		const html = render(input);
		expect(html).toContain('display="block"');
		expect(html).toContain("\\begin{pmatrix}a &amp; b \\\\ c &amp; d\\end{pmatrix}");
	}
	expect(render("prose\n\n$$\na\n\nb\n$$")).toContain('display="block"');
	expect(render("prose\n$$\na\n\nb\n$$")).not.toContain("<math");
});

it.each([
	["it costs $5 and $10, or \\$20", "it costs $5 and $10, or $20"],
	["run `$PATH` and `$5$`", "run <code>$PATH</code> and <code>$5$</code>"],
	["$x `code` y$", "$x <code>code</code> y$"],
	["streaming $x^2", "streaming $x^2"],
	["streaming \\(x and \\[y", "streaming (x and [y"],
	["before\n   $$\nunclosed", "before<br>   $$<br>unclosed"],
	["$$x$", "$$x$"],
	["total $$x$ pending", "total $$x$ pending"],
])("leaves non-math or incomplete math literal: %s", (input, text) => {
	const html = render(input);
	expect(html).not.toContain("<math");
	expect(html).toContain(`<p>${text}</p>`);
});

it("can typeset after escaped currency, treats a TeX row break as body text, and survives invalid math", () => {
	expect(render("the price is \\$5 and growth is $x^2$")).toContain('encoding="application/x-tex">x^2</annotation>');
	const row = render(String.raw`\(a \\) b\) tail`);
	expect(row).toContain(String.raw`a \\) b`);
	expect(row).toContain("tail");
	const invalid = render("$\\frac$ and **bold**");
	expect(invalid).toContain("\\frac");
	expect(invalid).toContain("<strong>bold</strong>");
});

it("typesets a span behind a currency dollar on the same line, and keeps a pipe in a table cell's math", () => {
	// The currency `$5` opens no span; the text step resumes past it, so it no longer swallows the line.
	const html = render("it costs $5, and the growth is $x^2$ per year");
	expect(html).toContain("<p>it costs $5, and the growth is <span");
	expect(html).toContain('encoding="application/x-tex">x^2</annotation>');

	const table = render(
		"| Sample | Formula | Note |\n| --- | --- | --- |\n| Cardinality | $|D|=3$ | one cell |\n| Money | $5 | $10 |",
	);
	const rows = table.split("<tr>").slice(1);
	expect(rows.map(row => row.match(/<t[hd]>/g)?.length)).toEqual([3, 3, 3]);
	expect(rows[1]).toContain('encoding="application/x-tex">|D|=3</annotation>');
	expect(rows[1]).toContain("<td>one cell</td>");
	expect(rows[2]).toContain("<td>$5</td>");
});

const EMPTY: FrozenMarkdownPrefix = { source: "", html: "" };
const PARAGRAPHS = "one *emphasis*\n\ntwo `code`\n\nthree";
const STREAM_DOCS = {
	paragraphs: `${PARAGRAPHS}\n`,
	lists: "- a\n- b\n\nprose\n\n1. a\n\n2. b\n\n3) c",
	"loose lists": "- a\n\n- b\n\n* c\n\n+ d",
	"nested list": "- item\n\n  continued\n\n  ```\n  code\n\n  more\n  ```\n\nafter",
	fenced: "Intro.\n\n```ts\na\n\nb\n```\n\n~~~\nx\n\ny\n~~~\n\nend",
	indented: "Intro.\n\n    a\n\n    b\n\nprose\n\n\tc\n\n\td\n\nend",
	blockquotes: "> a\n>\n> b\n\n> c\n\nlazy\n> d\ncontinued\n\nend",
	"HTML blocks": "<div>\n\ninside\n\n</div>\n\ntext\n\n<!-- c\n\nc -->\n\nend",
	tables: "| a | b |\n|---|---|\n| 1 | 2 |\n\nend",
	headings: "# H1\n\ntext\n\nSetext\n===\n\n---\n\n## H2\n\nend",
	"display math": "Intro\n\n$$\na\n\nb\n$$\n\ntext\n\n\\[\nx\n\ny\n\\]\n\nend",
	"unclosed math": `Intro\n\n$$\nx = 1\n\n${PARAGRAPHS}`,
	"closed display math, then an unclosed one": `Intro.\n\n$$\na\n\nb\n$$\n\n${PARAGRAPHS}\n\n$$\nx = 1\n\n${PARAGRAPHS}`,
	"math lines in a code fence": "Intro.\n\n```\n$$\n```\n\nAfter.\n\n$$\na\n\nb\n$$\n\nend",
	"details across blank lines":
		"Intro.\n\n<details>\n<summary>More</summary>\n\nOne.\n\n- a\n\n- b\n\n</details>\n\nAfter one.\n\nAfter two.\n\n<details open>\n\nlate\n\nstill open",
	references: "See [the docs][d].\n\nMiddle.\n\n[d]: https://example.com\n\nAfter [d].",
	whitespace: "a\n\n\u00a0\n\nb\n\n \n\nc\n\n\u00a0x\n\nd",
	CRLF: "a\r\n\r\nb\r\n\r\nc",
};

it.each(Object.entries(STREAM_DOCS))("matches one-shot rendering at each streamed prefix: %s", (_name, doc) => {
	let prefix = EMPTY;
	for (let len = 1; len <= doc.length; len++) {
		const text = doc.slice(0, len);
		const streamed = renderStreamingMarkdown(text, prefix);
		expect(`<div class="tr-md">${streamed.html}</div>`).toBe(render(text));
		prefix = streamed.prefix;
	}
});

it("freezes settled blocks, but invalidates them when text is rewritten", () => {
	const { prefix } = renderStreamingMarkdown(`${PARAGRAPHS}\n\nTail`, EMPTY);
	expect(prefix.source).toBe(`${PARAGRAPHS}\n\n`);
	const rewritten = renderStreamingMarkdown("uno\n\ntwo", prefix);
	expect(`<div class="tr-md">${rewritten.html}</div>`).toBe(render("uno\n\ntwo"));
});

it("keeps freezing past a closed display-math block, and stops at an open one", () => {
	const closed = `Intro.\n\n$$\nx\n$$\n\n${PARAGRAPHS}\n\n`;
	const doc = `${closed}$$\ny\n\n${PARAGRAPHS}`;
	let prefix = EMPTY;
	for (let len = 1; len <= doc.length; len++) prefix = renderStreamingMarkdown(doc.slice(0, len), prefix).prefix;
	expect(prefix.source).toBe(closed);
});
