import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";

const postsDir = path.resolve("src/content/posts");

function normalizeUrl(url) {
	return url
		.trim()
		.replace(/\\_/g, "_")
		.replace(/^https:\/(?!\/)/, "https://")
		.replace(/^http:\/(?!\/)/, "http://")
		.replace(/(?:%5D|\])\(https?:\/\/.*$/i, "");
}

function unescapeMarkdownText(value) {
	return value.replace(/\\([\\`*_{}\[\]()#+\-.!])/g, "$1");
}

function decodeHtmlEntities(value) {
	return value
		.replace(/&amp;/g, "&")
		.replace(/&lt;/g, "<")
		.replace(/&gt;/g, ">");
}

function splitFrontmatter(content) {
	const match = content.match(/^(---\r?\n[\s\S]*?\r?\n---\r?\n?)([\s\S]*)$/);
	if (!match) {
		return { frontmatter: "", body: content };
	}
	return { frontmatter: match[1], body: match[2] };
}

function transformOutsideInlineCode(line, transform) {
	return line
		.split(/(`[^`\n]+`)/g)
		.map((segment, index) => (index % 2 === 1 ? segment : transform(segment)))
		.join("");
}

function hasPagesCmsEscapedMarkdown(body) {
	const escapedBoldCount = (body.match(/\\\*\\\*/g) || []).length;
	return (
		(/^&gt;(?: |$)/m.test(body) && escapedBoldCount > 0) ||
		/^\\`\\`\\`/m.test(body) ||
		(/^\\_\\_\\_$/m.test(body) && escapedBoldCount > 0) ||
		escapedBoldCount >= 4
	);
}

function repairMultiLineImageTableCells(body) {
	return body.replace(
		/\\?\[!\\?\[([^\]]*?)\\?\]\(\[?(https?:\/{1,2}[^\s\])"]+)(?:\]\([^\s)"]+\))?\)\s+[^\n]*?\d+[×x]\d+[^\n]*?\s+\\?\]\(\[?https?:\/{1,2}[^\s\])"]+(?:\]\([^\s)"]+\))?(?:\s+"([^"]*)")?\)/gi,
		(_, rawAlt, rawUrl, rawTitle = "") => {
			const alt = unescapeMarkdownText(rawAlt);
			const title = unescapeMarkdownText(rawTitle);
			return `![${alt}](${normalizeUrl(rawUrl)}${title ? ` "${title}"` : ""})`;
		},
	);
}

function repairPagesCmsLineLinks(line) {
	let cleaned = line;

	// Inline code containing a URL followed by TipTap autolinking trailing text:
	// `https://example.com/`[，说明](https://example.com/`，说明)
	cleaned = cleaned.replace(
		/(`[^`\n]+`)\[([^\]\n]+)\]\(https?:\/\/[^)\n]*`[^)\n]*\)/gi,
		"$1$2",
	);

	// Escaped markdown link whose label is a domain auto-linked by TipTap:
	// \[[account.apple.com](http://account.apple.com)\]([https://account.apple.com/](https://account.apple.com/))
	cleaned = cleaned.replace(
		/\\\[(?:\[([^\]\n]+)\]\(https?:\/\/[^\s)\n]+\))\\\]\(\[(https?:\/\/[^\]\s)\n]+)\]\(\2\)\)/gi,
		(_, label, url) => `[${label}](${normalizeUrl(url)})`,
	);

	// Escaped markdown link where domain + ](url) + trailing text were swallowed by TipTap autolink:
	// \[[account.apple.com/tr\](https://account.apple.com/tr/)（说明](http://account.apple.com/tr](https://account.apple.com/tr/)（说明)
	// \[[https://account.apple.com/ph/\](https://account.apple.com/ph/)|](https://account.apple.com/ph/](https://account.apple.com/ph/)|)
	cleaned = cleaned.replace(
		/\\\[\[([^\]\n]+?)\\\]\((https?:\/\/[^\s)\n]+)\)([^\]\n]*)\]\(https?:\/\/[^\s\]\n]+\]\(\2\)\3\)/gi,
		(_, label, url, tail) => `[${label}](${normalizeUrl(url)})${tail}`,
	);

	// Fallback when the outer autolink URL omits the repeated nested link:
	cleaned = cleaned.replace(
		/\\\[\[([^\]\n]+?)\\\]\((https?:\/\/[^\s)\n]+)\)([^\]\n]*)\]\(https?:\/\/[^)\n]+\)/gi,
		(_, label, url, tail) => `[${label}](${normalizeUrl(url)})${tail}`,
	);

	// Escaped markdown link where URL + ) + trailing text were swallowed by TipTap autolink:
	// \[label\]([https://example.com)，说明](https://example.com)，说明)
	cleaned = cleaned.replace(
		/\\\[([^\]\n]+)\\\]\(\[(https?:\/\/[^\s)\]\n]+)\)([^\]\n]*)\]\(\2\)[^)\n]*\)/gi,
		(_, label, url, tail) => `[${label}](${normalizeUrl(url)})${tail}`,
	);

	// Plain escaped markdown link wrapped by TipTap autolink:
	// \[label\]([https://example.com](https://example.com))
	cleaned = cleaned.replace(
		/\\\[([^\]\n]+)\\\]\(\[(https?:\/\/[^\]\s)\n]+)\]\(\2\)\)/gi,
		(_, label, url) => `[${label}](${normalizeUrl(url)})`,
	);

	return cleaned;
}

function repairPagesCmsEscapedBody(body) {
	const mergedCells = repairMultiLineImageTableCells(body);
	const rawLines = mergedCells.split(/\r?\n/);
	const repairedLines = [];
	let inFence = false;

	for (const rawLine of rawLines) {
		let line = rawLine.replace(/^(\s*)&gt;(?:\s?)/, (_, indent) => `${indent}> `);
		if (/^\s*>\s+$/.test(line)) {
			line = line.replace(/\s+$/, "");
		}

		const fenceMatch = line.match(/^(\s*(?:>\s*)?)\\`\\`\\`([a-z0-9_-]*)\s*$/i);
		if (fenceMatch) {
			inFence = !inFence;
			repairedLines.push(`${fenceMatch[1]}\`\`\`${fenceMatch[2] || ""}`);
			continue;
		}

		if (inFence) {
			const unwrappedCode = decodeHtmlEntities(
				line.replace(/\[([^\]\n]+)\]\(https?:\/\/[^\s)\n]+\)/gi, "$1"),
			);
			repairedLines.push(unwrappedCode);
			continue;
		}

		const hrMatch = line.match(/^(\s*(?:>\s*)?)(?:\\_\\_\\_|\\-\\-\\-|\\\*\\\*\\\*)\s*$/);
		if (hrMatch) {
			repairedLines.push(`${hrMatch[1]}---`);
			continue;
		}

		line = repairPagesCmsLineLinks(line);
		line = transformOutsideInlineCode(line, (segment) =>
			segment
				.replace(/\\+\*\\+\*/g, "**")
				.replace(/(\d+)\\+\./g, "$1."),
		);
		repairedLines.push(line);
	}

	// Collapse extra blank lines TipTap inserted inside blockquotes, tables, and code fences
	const collapsed = [];
	let insideFence = false;
	for (let i = 0; i < repairedLines.length; i++) {
		const line = repairedLines[i];
		const prev = collapsed[collapsed.length - 1];
		const next = repairedLines[i + 1];

		if (/^\s*(?:>\s*)?```/.test(line)) {
			if (insideFence && prev === "") {
				collapsed.pop();
			}
			insideFence = !insideFence;
			collapsed.push(line);
			continue;
		}

		if (line === "") {
			if (insideFence && prev && /^\s*(?:>\s*)?```/.test(prev)) {
				continue;
			}
			if (
				prev !== undefined &&
				next !== undefined &&
				/^\s*>/.test(prev) &&
				/^\s*>/.test(next)
			) {
				continue;
			}
			if (
				prev !== undefined &&
				next !== undefined &&
				/^\s*(?:>\s*)?\|/.test(prev) &&
				/^\s*(?:>\s*)?\|/.test(next)
			) {
				continue;
			}
		}

		collapsed.push(line);
	}

	return collapsed.join("\n");
}

function cleanNestedLinks(text) {
	let cleaned = text;
	let previous = "";

	while (previous !== cleaned) {
		previous = cleaned;
		cleaned = cleaned
			.replace(
				/\[([^\]\n]+)\]\(\[(https?:\/{1,2}[^\]\s)]+)\]\((https?:\/\/[^\s)]+)\)(\*{1,3})?\)\4?/gi,
				(_, label, _brokenUrl, url, emphasis = "") => `[${label}](${normalizeUrl(url)})${emphasis}`,
			)
			.replace(
				/\[\[(https?:\/\/[^\]\s)]+)\]\((https?:\/\/[^\s)]+)\)\]\((https?:\/\/[^\s)]+)\]\([^)]+\)\)/gi,
				(_, label, url) => `[${label}](${normalizeUrl(url)})`,
			)
			.replace(
				/\[\[(https?:\/\/[^\]\s)]+)\]\((https?:\/\/[^\s)]+)\)\]\((https?:\/\/[^\s)]+)\)/gi,
				(_, label, url) => `[${label}](${normalizeUrl(url)})`,
			)
			.replace(
				/\[([^\]\n]+)\]\(\[(https?:\/{1,2}[^\]\s)]+)\]\((https?:\/\/[^\]\s)]+)\)\)/gi,
				(_, label, _brokenUrl, url) => `[${label}](${normalizeUrl(url)})`,
			)
			.replace(
				/\[([^\]\n]+)\]\((https?:\/\/[^\s)]+)\]\((https?:\/\/[^\s)]+)\)\)/gi,
				(_, label, url) => `[${label}](${normalizeUrl(url)})`,
			);
	}

	return cleaned;
}

function cleanImageOnlyLine(line) {
	const match = line.match(/^(\s*(?:(?:>|&gt;)\s*)?)(?:\\?\[)?!\\?\[([^\\\]]*)\\?\]\(/);
	if (!match) {
		return null;
	}

	const urls = Array.from(
		line.matchAll(/https?:\/{1,2}[^\s\])"]+\.(?:png|jpe?g|gif|webp)(?:\?[^\s\])"]*)?/gi),
		(match) => normalizeUrl(match[0]),
	);
	if (urls.length === 0) {
		return null;
	}

	const usableUrls = urls.filter((url) => !/\/(?:user_avatar|letter_avatar)\//i.test(url));
	if (usableUrls.length === 0) {
		return "";
	}

	const prefix = match[1].replace(/&gt;/g, ">");
	const title = unescapeMarkdownText(line.match(/"([^"]+)"/)?.[1] || "");
	const alt = unescapeMarkdownText(match[2] || "");
	const url = usableUrls[0];

	return `${prefix}![${alt}](${url}${title ? ` "${title}"` : ""})`;
}

function cleanInlineEmojis(line) {
	return line.replace(
		/!\\?\[(:[a-z0-9_+\\-]+:)\\?\]\(\[(https?:\/{1,2}[^\s\])"]+?)\]\((https?:\/{1,2}[^\s)"]+?)\)(?:\s+"([^"]*)")?\)/gi,
		(fullMatch, rawAlt, rawUrl, _duplicateUrl, rawTitle = "") => {
			if (!/\/(?:images\/)?emoji\//i.test(rawUrl)) {
				return fullMatch;
			}

			const alt = unescapeMarkdownText(rawAlt);
			const title = unescapeMarkdownText(rawTitle);
			return `![${alt}](${normalizeUrl(rawUrl)}${title ? ` "${title}"` : ""})`;
		},
	);
}

function cleanInlineEmojiLine(line) {
	const match = line.match(
		/^(\s*(?:>\s*)?)!\[(:[a-z0-9_+-]+:)\]\(\[?(https?:\/{1,2}[^\s\])"]+)(?:\s+"([^"]*)")?\)\)?[\uFE0E\uFE0F]?\s*(.*)$/i,
	);
	if (!match) {
		return null;
	}

	const [, prefix, alt, rawUrl, title = "", text = ""] = match;
	if (!/\/(?:images\/)?emoji\//i.test(rawUrl)) {
		return null;
	}

	const image = `![${alt}](${normalizeUrl(rawUrl)}${title ? ` "${title}"` : ""})`;
	return `${prefix}${image}${text ? ` ${text}` : ""}`;
}

function cleanHeadingBody(body) {
	let cleaned = body.replace(
		/\\?\[\\?\]\(\[https?:\/\/linux\.do\/t\/topic\/[^#)\s]+#p-[^)\s]+\)([^\]\n]+?)\]\(https?:\/\/linux\.do\/t\/topic\/[^#)\s]+#p-[^)\s]+\)([^)\n]*?)\\?\)/gi,
		(_, firstText) => firstText.replace(/\\+$/g, ""),
	);

	cleaned = cleanNestedLinks(cleaned).replace(/\\?\[\\?\]\(\[?https?:\/\/linux\.do\/t\/topic\/[^\)]*\)/gi, "");

	let previous = "";
	while (previous !== cleaned) {
		previous = cleaned;
		cleaned = cleaned
			.replace(
				/^(.+?)\]\(\[?https?:\/\/linux\.do\/t\/topic\/[^\)]*\)\1\]\(https?:\/\/linux\.do\/t\/topic\/[^\)]*\)\1\)\)?(.*)$/i,
				"$1$2",
			)
			.replace(
				/^(.+?)\]\(\[?https?:\/\/linux\.do\/t\/topic\/[^\)]*\)\1\)(.*)$/i,
				"$1$2",
			);
	}

	return cleaned
		.replace(/\]\(\[(https?:\/\/[^\]\s)]+)\]\(\1\)\)/g, "]($1)")
		.replace(/\]\(\[(https?:\/\/[^\]\s)]+)\]\((https?:\/\/[^\]\s)]+)\)\)/g, "]($2)")
		.replace(/\\?\[\\?\]\(\[?https?:\/\/linux\.do\/t\/topic\/[^\)]*\)/gi, "")
		.replace(/(\d+)\\\./g, "$1.")
		.replace(/\s{2,}/g, " ")
		.trim();
}

function cleanLine(line) {
	const trimmed = line.trim();
	if (/^\[?!\[[^\]]*\]\(\[?https?:\/{1,2}cdn\.ldstatic\.com\/(?:user_avatar|letter_avatar)\//i.test(trimmed)) {
		return "";
	}

	const emojiLine = cleanInlineEmojiLine(line);
	if (emojiLine !== null) {
		return emojiLine;
	}

	const imageLine = cleanImageOnlyLine(line);
	if (imageLine !== null) {
		return imageLine;
	}

	const inlineCleaned = cleanInlineEmojis(line);
	const heading = inlineCleaned.match(/^(#{1,6}\s+)(.*)$/);
	if (heading) {
		return `${heading[1]}${cleanHeadingBody(heading[2])}`;
	}

	return cleanNestedLinks(inlineCleaned)
		.replace(/\]\(\[(https?:\/\/[^\]\s)]+)\]\(\1\)\)/g, "]($1)")
		.replace(/\]\(\[(https?:\/\/[^\]\s)]+)\]\((https?:\/\/[^\]\s)]+)\)\)/g, "]($2)")
		.replace(/(\[[^\]]+\]\(https?:\/\/[^\s)]+)\]\(https?:\/\/[^\s)]+\)\)/g, "$1)");
}

export function cleanMarkdown(content) {
	const { frontmatter, body } = splitFrontmatter(content);
	const preCleanedBody = hasPagesCmsEscapedMarkdown(body)
		? repairPagesCmsEscapedBody(body)
		: repairMultiLineImageTableCells(body);

	const cleanedBody = preCleanedBody
		.split(/\r?\n/)
		.map(cleanLine)
		.filter((line, index, lines) => !(line === "" && lines[index - 1] === ""))
		.join("\n");

	return `${frontmatter}${cleanedBody}`;
}

function listMarkdownFiles(dir) {
	const entries = fs.readdirSync(dir, { withFileTypes: true });
	const files = [];
	for (const entry of entries) {
		const fullPath = path.join(dir, entry.name);
		if (entry.isDirectory()) {
			files.push(...listMarkdownFiles(fullPath));
		} else if (entry.isFile() && entry.name.endsWith(".md")) {
			files.push(fullPath);
		}
	}
	return files;
}

const isDirectRun =
	Boolean(process.argv[1]) &&
	pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url;

if (isDirectRun) {
	let changed = 0;
	for (const file of listMarkdownFiles(postsDir)) {
		const original = fs.readFileSync(file, "utf8");
		const cleaned = cleanMarkdown(original);
		if (cleaned !== original) {
			fs.writeFileSync(file, cleaned, "utf8");
			changed++;
		}
	}

	if (changed > 0) {
		console.log(`Cleaned MarkDownload markdown in ${changed} file(s).`);
	}
}
