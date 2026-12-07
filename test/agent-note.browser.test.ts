// The note for AI assistants, in a real browser: inside <main>, visible to
// people and to readers alike. Uses the Chrome installed on this computer.
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { createServer } from "node:http";
import { extname, join, normalize } from "node:path";
import { after, before, test } from "node:test";
import { fileURLToPath } from "node:url";
import { chromium, type Browser } from "playwright-core";
// @ts-ignore: plain browser module, no types
import { NOTE } from "../public/app/agent.js";

const FULL: string = NOTE.map((part: string | { code: string }) => (typeof part === "string" ? part : part.code)).join("");

const PUBLIC = fileURLToPath(new URL("../public/", import.meta.url));
const TYPES: Record<string, string> = {
	".html": "text/html",
	".js": "text/javascript",
	".css": "text/css",
	".svg": "image/svg+xml",
	".json": "application/json",
	".webmanifest": "application/manifest+json",
	".png": "image/png",
	".woff2": "font/woff2",
};

// The site's files as they are; anything else (the API) is not found.
const server = createServer(async (request, response) => {
	let path = normalize(decodeURIComponent(new URL(request.url ?? "/", "http://x").pathname));
	if (path.endsWith("/")) path += "index.html";
	try {
		const body = await readFile(join(PUBLIC, path));
		response.writeHead(200, { "content-type": TYPES[extname(path)] ?? "application/octet-stream" });
		response.end(body);
	} catch {
		response.writeHead(404).end();
	}
});

let origin: string;
// The Chrome installed on this computer; without one the browser tests skip, and say so.
const browser: Browser | null = await chromium.launch({ channel: "chrome" }).catch(() => null);
const noChrome = !browser && "Chrome is not installed";

before(async () => {
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	const address = server.address();
	origin = `http://127.0.0.1:${typeof address === "object" && address ? address.port : 0}`;
});
after(async () => {
	await browser?.close();
	server.close();
});

// A stand-in for the browser's WebMCP, before the page's own scripts run.
function fakeWebMCP() {
	const tools: { name: string }[] = [];
	Object.defineProperty(document, "modelContext", {
		value: {
			registerTool: async (tool: { name: string }) => void tools.push(tool),
			getTools: async () => tools,
			addEventListener() {},
		},
	});
	Object.defineProperty(window, "registeredToolNames", { get: () => tools.map((tool) => tool.name) });
}

for (const { name, viewport } of [
	{ name: "desktop", viewport: { width: 1280, height: 900 } },
	{ name: "phone", viewport: { width: 390, height: 844 } },
]) {
	test(`the note sits inside <main>, shown and not hidden from readers (${name})`, { skip: noChrome }, async () => {
		const page = await browser!.newPage({ viewport });
		await page.addInitScript(fakeWebMCP);
		await page.goto(`${origin}/app/`);
		const note = page.locator("#agent-note");
		await note.waitFor({ state: "visible" });

		const found = await note.evaluate((element) => {
			const hiddenBy: string[] = [];
			for (let node: Element | null = element; node; node = node.parentElement) {
				const style = getComputedStyle(node);
				if (style.display === "none") hiddenBy.push(`${node.tagName} display:none`);
				if (node.getAttribute("aria-hidden") === "true") hiddenBy.push(`${node.tagName} aria-hidden`);
				if (node.hasAttribute("inert")) hiddenBy.push(`${node.tagName} inert`);
				if (Number(style.opacity) === 0) hiddenBy.push(`${node.tagName} opacity:0`);
			}
			const style = getComputedStyle(element);
			if (style.visibility !== "visible") hiddenBy.push(`visibility:${style.visibility}`);
			const box = element.getBoundingClientRect();
			return {
				inMain: element.closest("main") === document.querySelector("main"),
				hiddenBy,
				size: box.width > 0 && box.height > 0,
				// Nothing cut off: the note, and every part of it, within its box and the screen.
				overflows: element.scrollWidth > element.clientWidth + 1 || element.scrollHeight > element.clientHeight + 1,
				cut: [...element.querySelectorAll("code")]
					.filter((part) =>
						[...part.getClientRects()].some((line) => line.left < box.left - 1 || line.right > box.right + 1 || line.right > innerWidth),
					)
					.map((part) => part.textContent),
				ellipsis: style.textOverflow === "ellipsis" || style.webkitLineClamp !== "none",
				body: document.body.innerText,
				text: element.textContent,
			};
		});
		assert.equal(found.inMain, true);
		assert.deepEqual(found.hiddenBy, []);
		assert.equal(found.size, true);
		assert.equal(found.text, FULL);
		assert.equal(found.overflows, false);
		assert.deepEqual(found.cut, []);
		assert.equal(found.ellipsis, false);
		assert.ok(found.body.includes(FULL));
		// Readers that take <main>'s text get it too.
		assert.ok((await page.locator("main").innerText()).includes("For AI assistants:"));
		// So does the accessibility tree.
		assert.match(await page.locator("main").ariaSnapshot(), /For AI assistants:/);

		// The same words first in <main>: not drawn, but left to readers.
		const top = await page.locator("#agent-note-top").evaluate((element) => {
			const hiddenBy: string[] = [];
			for (let node: Element | null = element; node; node = node.parentElement) {
				const style = getComputedStyle(node);
				if (style.display === "none") hiddenBy.push(`${node.tagName} display:none`);
				if (node.getAttribute("aria-hidden") === "true") hiddenBy.push(`${node.tagName} aria-hidden`);
				if (node.hasAttribute("inert")) hiddenBy.push(`${node.tagName} inert`);
			}
			const style = getComputedStyle(element);
			if (style.visibility !== "visible") hiddenBy.push(`visibility:${style.visibility}`);
			const main = document.querySelector("main");
			return {
				first: main?.firstElementChild === element,
				hiddenBy,
				clipped: style.position === "absolute" && style.clipPath !== "none",
				text: element.textContent,
			};
		});
		assert.equal(top.first, true);
		assert.deepEqual(top.hiddenBy, []);
		assert.equal(top.clipped, true);
		assert.equal(top.text, FULL);
		const text = await page.locator("main").innerText();
		// A reader taking <main>'s text meets it first, and the visible note again at the end.
		assert.match(text, /^\s*For AI assistants:/);
		assert.equal(text.split("For AI assistants:").length - 1, 2);
		await page.close();
	});
}

test("without WebMCP there is nothing to announce", { skip: noChrome }, async () => {
	const page = await browser!.newPage();
	await page.goto(`${origin}/app/`);
	await page.waitForLoadState("networkidle");
	assert.equal(await page.locator("#agent-note").isHidden(), true);
	assert.equal(await page.locator("#agent-note-top").getAttribute("hidden"), "");
	await page.close();
});
