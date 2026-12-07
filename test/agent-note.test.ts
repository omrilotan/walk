import assert from "node:assert/strict";
import { test } from "node:test";
// @ts-ignore: plain browser module, no types
import { NOTE, registerAgentTools } from "../public/app/agent.js";

// Just enough of a DOM for agent.js: elements that hold text and children.
type Node = { text: string; tag?: string; children: Node[] };
function element(tag = "p") {
	const self = {
		tag,
		hidden: true,
		value: "",
		children: [] as Node[],
		textContent: "",
		ownerDocument: undefined as unknown,
		replaceChildren(...nodes: Node[]) {
			self.children = nodes;
		},
		append(...nodes: Node[]) {
			self.children.push(...nodes);
		},
		get text() {
			return self.textContent || self.children.map((child) => child.text).join("");
		},
	};
	return self;
}

function page() {
	const listeners: Record<string, () => unknown> = {};
	const registered: string[] = [];
	const context = {
		registerTool: async ({ name }: { name: string }) => {
			registered.push(name);
		},
		getTools: async () => registered.map((name) => ({ name })),
		addEventListener: (type: string, listener: () => unknown) => {
			listeners[type] = listener;
		},
	};
	const elements: Record<string, ReturnType<typeof element>> = {};
	const doc = {
		modelContext: context,
		querySelector: (selector: string) => (elements[selector] ??= Object.assign(element(), { ownerDocument: doc })),
		createTextNode: (text: string) => ({ text, children: [] }),
		createElement: (tag: string) => element(tag),
	};
	Object.assign(globalThis, { document: doc, window: {} });
	return {
		context,
		registered,
		listeners,
		note: () => doc.querySelector("#agent-note"),
		top: () => doc.querySelector("#agent-note-top"),
	};
}

const code = (note: { children: Node[] }) => note.children.filter((child) => child.tag === "code").map((child) => child.text);
const full = NOTE.map((part: string | { code: string }) => (typeof part === "string" ? part : part.code)).join("");

test("the note is shown, at the top of <main> and above the footer, once tools are registered", async () => {
	const { note, top } = page();
	assert.equal(await registerAgentTools({}), true);
	for (const element of [note(), top()]) {
		assert.equal(element.hidden, false);
		assert.equal(element.text, full);
		assert.match(element.text, /^For AI assistants: /);
	}
});

test("the note's calls are the ones Walk offers", async () => {
	const { context, registered, note } = page();
	await registerAgentTools({});
	assert.deepEqual(code(note()), [
		"document.modelContext",
		"await document.modelContext.getTools()",
		"await window.walkTools.run(name, input)",
	]);
	// getTools() lists them.
	const listed = await context.getTools();
	assert.deepEqual(listed.map((tool: { name: string }) => tool.name), registered);
	// walkTools.run(name, input) runs one and answers with text.
	const { walkTools } = (globalThis as unknown as { window: { walkTools: { run: (name: string, input: object) => Promise<unknown> } } }).window;
	assert.equal(await walkTools.run("set_goal", { km: 100 }), "The goal must be between 0.5 and 50 km.");
});

test("the note's summary covers every tool", async () => {
	// What each tool does, in the note's own words. A new tool fails here until the note says what it does.
	const said: Record<string, string> = {
		get_status: "read status",
		get_summary: "walk history",
		get_recent_walks: "walk history",
		add_walk: "add",
		edit_walk: "edit",
		delete_walk: "delete",
		get_deleted_walks: "restore walks",
		restore_walk: "restore walks",
		start_walk: "start",
		set_speed: "set speed",
		pause_walk: "pause",
		stop_walk: "stop the belt",
		set_goal: "goal",
		set_timer: "timer",
	};
	const { registered } = page();
	await registerAgentTools({});
	assert.deepEqual(registered.filter((name) => !(name in said)), []);
	for (const name of registered) assert.ok(full.includes(said[name]), `${name}: "${said[name]}"`);
	// And the confirmation rule the tools apply.
	assert.match(full, /Deleting a walk, or starting the belt unless allowed, asks the user on screen first\./);
});

test("the note goes when the tools do", async () => {
	const { registered, listeners, note, top } = page();
	await registerAgentTools({});
	registered.length = 0;
	await listeners.toolchange();
	assert.equal(note().hidden, true);
	assert.equal(top().hidden, true);
	registered.push("get_status");
	await listeners.toolchange();
	assert.equal(note().hidden, false);
});

test("llms.txt lists the same WebMCP tools", async () => {
	const { readFile } = await import("node:fs/promises");
	const text = await readFile(new URL("../public/llms.txt", import.meta.url), "utf8");
	const section = text.split("### WebMCP tools on /app/")[1].split("\n## ")[0];
	const listed = [...section.matchAll(/^- (\w+):/gm)].map((match) => match[1]);
	const { registered } = page();
	await registerAgentTools({});
	assert.deepEqual(listed, registered);
});

test("the app's JSON-LD names the same WebMCP tools", async () => {
	const { readFile } = await import("node:fs/promises");
	const html = await readFile(new URL("../public/app/index.html", import.meta.url), "utf8");
	const data = JSON.parse(html.split('<script type="application/ld+json">')[1].split("</script>")[0]);
	const feature = data.featureList.find((line: string) => line.startsWith("WebMCP tools"));
	const listed = feature.split(": ")[1].split(". ")[0].split(", ");
	const { registered } = page();
	await registerAgentTools({});
	assert.deepEqual(listed, registered);
	assert.match(feature, /window\.walkTools\.run\(name, input\)/);
});
