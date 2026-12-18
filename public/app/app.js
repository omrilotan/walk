import {
	addSession,
	deleteSession,
	exportAll,
	getSessions,
	getSetting,
	getTrash,
	importAll,
	planImport,
	putSession,
	restoreSession,
	setSetting,
	trashSession,
} from "./db.js";
import { Pad } from "./pad.js";
import { areaChart, barChart, detailData, heatmap } from "./charts.js";
import { clock, fmt, int, km, minutes } from "./format.js";
import { summarize } from "./stats.js";
import { Tracker } from "./tracker.js";
import {
	DEFAULT_TIMER,
	KINDS,
	amount,
	chime,
	crossed,
	describe,
	describeEta,
	describeTarget,
	done,
	eta,
	left,
	normalize,
	primeChime,
	progress,
	stepped,
	target,
} from "./timer.js";
import { registerAgentTools } from "./agent.js";
import { changedWalk, manualWalk, numbersOf, problemWith, rates, trashDaysLeft, trashExpired } from "./walks.js";
import { checkAccount, currentAccount as account, recordDeletion, resetAll, signedIn, sync } from "./sync.js";
import { api, enterCode, requestCode, signOut } from "./auth.js";

const $ = (selector) => document.querySelector(selector);

const MIN_SPEED = 1;
const STEP = 0.5;
const DEFAULT_PRESETS = [2, 3, 4, 5];
const STATE_LABELS = {
	offline: "Not connected",
	stopped: "Ready",
	starting: "Starting",
	running: "Walking",
	paused: "Paused",
};
const SPARK_POINTS = 600; // ten minutes at one point per second

const pad = new Pad();
const tracker = new Tracker();

const ui = {
	state: "offline",
	maxSpeed: 6,
	target: 3,
	presets: DEFAULT_PRESETS,
	goal: 5,
	sessions: [],
	trash: [], // deleted walks that can still be restored
	shown: 8, // how many recent walks the list shows
	spark: [],
	sparkAt: 0,
	dashAt: 0,
	status: null, // last status from the pad
	startMode: "ask", // agent starts: "ask" or "auto"
	timer: DEFAULT_TIMER,
	timerLast: null, // { key, value }: the walk's last count, to see the timer's target crossed
	timerBase: null, // { uid, seconds, distance }: the walk and its totals when a "from now" timer was set
};

const round1 = (n) => Math.round(n * 10) / 10;
const clampSpeed = (kmh) => round1(Math.min(ui.maxSpeed, Math.max(MIN_SPEED, kmh)));
function message(text) {
	$("#message").textContent = text;
}

// ---------------------------------------------------------------- theme

function applyTheme(theme) {
	if (theme === "auto") delete document.documentElement.dataset.theme;
	else document.documentElement.dataset.theme = theme;
	for (const choice of document.querySelectorAll("[data-theme-choice]")) {
		choice.setAttribute("aria-checked", String(choice.dataset.themeChoice === theme));
	}
	try {
		localStorage.setItem("walk:theme", theme);
	} catch {}
}

function currentTheme() {
	try {
		return localStorage.getItem("walk:theme") || "auto";
	} catch {
		return "auto";
	}
}

// ---------------------------------------------------------------- speed

function setTarget(kmh, { send = false } = {}) {
	ui.target = clampSpeed(kmh);
	$("#speed").value = ui.target.toFixed(1);
	renderPresets();
	setSetting("target", ui.target);
	if (send) applySpeed();
}

const isMoving = () => ui.state === "running" || ui.state === "starting";

function applySpeed() {
	if (!pad.connected) return message("Connect the pad first.");
	if (isMoving()) pad.setSpeed(ui.target);
	else pad.start(ui.target);
}

function renderPresets() {
	const container = $("#presets");
	container.innerHTML = "";
	for (const kmh of ui.presets) {
		const chip = document.createElement("span");
		chip.className = "chip";
		chip.dataset.active = String(kmh === ui.target);

		const go = document.createElement("button");
		go.type = "button";
		go.innerHTML = `${kmh.toFixed(1)}<small>km/h</small>`;
		go.title = isMoving() ? `Change to ${kmh.toFixed(1)} km/h` : `Start at ${kmh.toFixed(1)} km/h`;
		go.addEventListener("click", () => setTarget(kmh, { send: pad.connected }));

		const remove = document.createElement("button");
		remove.type = "button";
		remove.className = "remove";
		remove.setAttribute("aria-label", `Remove ${kmh.toFixed(1)} preset`);
		remove.innerHTML = `<i class="ph-bold ph-x"></i>`;
		remove.addEventListener("click", () => savePresets(ui.presets.filter((p) => p !== kmh)));

		chip.append(go, remove);
		container.append(chip);
	}
}

async function savePresets(presets) {
	ui.presets = [...new Set(presets)].sort((a, b) => a - b);
	renderPresets();
	await setSetting("presets", ui.presets);
}

// ---------------------------------------------------------------- live panel

function renderConnection(connected) {
	const button = $("#connect");
	delete button.dataset.confirm;
	button.dataset.connected = String(connected);
	button.querySelector("i").className = connected ? "ph-bold ph-bluetooth-connected" : "ph-bold ph-bluetooth";
	button.querySelector("span").textContent = connected ? pad.device?.name ?? "Connected" : "Connect";
	button.title = connected ? "Connected. Click twice to disconnect" : "Connect your walking pad";
	if (!connected) {
		ui.state = "offline";
		renderState();
		$("#speed-now").textContent = "0.0";
	}
	renderControls();
}

function renderState() {
	const pill = $("#state-pill");
	pill.dataset.state = ui.state;
	pill.textContent = STATE_LABELS[ui.state] ?? ui.state;
	document.body.dataset.state = ui.state;
	renderHeadline();
}

function renderControls() {
	const connected = pad.connected;
	const moving = isMoving();
	const start = $("#start");
	start.disabled = !connected || moving;
	start.querySelector("span").textContent = ui.state === "paused" && tracker.session ? "Resume" : "Start";
	$("#pause").disabled = !connected || !moving;
	$("#stop").disabled = !connected || !(moving || (ui.state === "paused" && tracker.session));
	renderPresets();
}

function renderLive({ status, session }) {
	ui.status = status;
	if (status.state !== ui.state) {
		ui.state = status.state;
		renderState();
		renderControls();
		if (status.state === "running" && status.target) setTarget(status.target);
		if (status.state === "stopped") ui.spark = [];
	}
	if (status.maxSpeed && status.maxSpeed !== ui.maxSpeed) {
		ui.maxSpeed = status.maxSpeed;
		$("#speed").max = String(ui.maxSpeed);
	}

	$("#speed-now").textContent = status.speed.toFixed(1);
	$("#target-line").textContent =
		isMoving() && status.target ? `Target ${status.target.toFixed(1)} km/h` : "";

	// Walk totals while a walk is recorded, else the pad's own counters.
	const totals = session?.totals ?? status;
	$("#m-time").textContent = clock(totals.seconds ?? 0);
	$("#m-distance").textContent = (totals.distance ?? 0).toFixed(2);
	$("#m-calories").textContent = int.format(totals.calories ?? 0);
	$("#m-steps").textContent = int.format(totals.steps ?? 0);

	const now = Date.now();
	if (isMoving() && now - ui.sparkAt >= 1000) {
		ui.sparkAt = now;
		ui.spark.push(status.speed);
		if (ui.spark.length > SPARK_POINTS) ui.spark.shift();
		renderSpark();
	}

	checkTimer(session);
	renderTimerProgress(session?.totals ?? null);

	// Keep today's numbers moving during a walk without hammering the DB.
	if (session && now - ui.dashAt > 5000) {
		ui.dashAt = now;
		const others = ui.sessions.filter((s) => s.id !== session.id);
		renderDashboard([session, ...others]);
	}
}

function renderSpark() {
	const points = ui.spark;
	const svg = $("#spark");
	if (points.length < 2) {
		svg.querySelector(".spark-line").setAttribute("d", "");
		svg.querySelector(".spark-fill").setAttribute("d", "");
		return;
	}
	const max = Math.max(ui.maxSpeed, ...points);
	const x = (i) => (i / (points.length - 1)) * 100;
	const y = (v) => 30 - (v / max) * 28;
	const line = points.map((v, i) => `${i ? "L" : "M"}${x(i).toFixed(2)},${y(v).toFixed(2)}`).join(" ");
	svg.querySelector(".spark-line").setAttribute("d", line);
	svg.querySelector(".spark-fill").setAttribute("d", `${line} L100,32 L0,32 Z`);
}

function renderHeadline() {
	const hour = new Date().getHours();
	$("#greeting").textContent =
		hour < 5 ? "Good night" : hour < 12 ? "Good morning" : hour < 18 ? "Good afternoon" : "Good evening";
	const headlines = {
		offline: "Ready when you are.",
		stopped: "Ready when you are.",
		starting: "Here we go.",
		running: "You're on the move.",
		paused: "Catch your breath.",
	};
	$("#headline").textContent = headlines[ui.state] ?? headlines.offline;
}

// ---------------------------------------------------------------- timer

/** A change to any of these sets the count going again; a change to what happens at the end doesn't. */
const TIMER_COUNT = ["kind", "minutes", "km", "from"];

function setTimer(changes) {
	ui.timer = normalize({ ...ui.timer, ...changes });
	if (TIMER_COUNT.some((key) => key in changes)) {
		// "From now" counts from this moment: remember the walk's totals now.
		// Nothing to remember when not walking; the next walk counts from zero.
		const session = tracker.session;
		ui.timerBase = session ? { uid: session.uid, seconds: session.totals.seconds, distance: session.totals.distance } : null;
		ui.timerLast = null; // re-arm the crossing check
		setSetting("timerBase", ui.timerBase);
	}
	askNotify();
	renderTimer();
	setSetting("timer", ui.timer);
}

/** The totals a "from now" timer counts from: only for the walk it was set in. */
const timerBase = (session = tracker.session) => (session && ui.timerBase?.uid === session.uid ? ui.timerBase : null);

function renderTimer() {
	const timer = ui.timer;
	const box = $("#timer");
	box.dataset.kind = timer.kind;
	for (const name of ["kind", "from", "end"]) {
		for (const button of box.querySelectorAll(`button[data-${name}]`)) {
			button.setAttribute("aria-checked", String(button.dataset[name] === timer[name]));
		}
	}
	if (timer.kind !== "off") {
		const { unit, step, min, max } = KINDS[timer.kind];
		const input = $("#timer-value");
		// Don't rewrite the number while it's being typed.
		if (document.activeElement !== input) input.value = String(amount(timer));
		input.min = String(min);
		input.max = String(max);
		input.setAttribute("aria-label", timer.kind === "time" ? "Minutes" : "Kilometres");
		$("#timer-unit").textContent = unit;
		$("#timer-less").setAttribute("aria-label", `${step} ${unit} less`);
		$("#timer-more").setAttribute("aria-label", `${step} ${unit} more`);
	}
	renderTimerProgress(tracker.session?.totals ?? null);
}

/** The timer's tile (Time or Distance) fills up; the timer row counts down. */
function renderTimerProgress(totals) {
	const timer = ui.timer;
	const base = timerBase();
	const share = totals ? progress(timer, totals, base) : 0;
	for (const tile of document.querySelectorAll("[data-timer-kind]")) {
		const on = tile.dataset.timerKind === timer.kind;
		tile.toggleAttribute("data-timer", on);
		tile.dataset.done = String(on && share === 1);
		tile.style.setProperty("--progress", on ? String(share) : "0");
		// The tile shows the walk's total, so say the total the timer ends at.
		tile.querySelector(".metric-of").textContent = on ? (share === 1 ? "Done" : `of ${describeTarget(timer, base)}`) : "";
	}

	const box = $("#timer");
	const leftEl = $("#timer-left");
	if (timer.kind === "off" || !totals) {
		box.dataset.state = "idle";
		leftEl.textContent = "";
		return;
	}
	const remaining = left(timer, totals, base);
	if (remaining <= 0) {
		box.dataset.state = "done";
		leftEl.innerHTML = `<i class="ph-bold ph-check"></i>Done`;
		return;
	}
	box.dataset.state = "running";
	if (timer.kind === "time") {
		leftEl.textContent = `${clock(Math.ceil(remaining))} left`;
		return;
	}
	// The belt's target, not its reading: the reading climbs for a few seconds after a start.
	const speed = isMoving() ? ui.status?.target || ui.status?.speed : 0;
	const seconds = eta(timer, totals, base, speed);
	leftEl.textContent = `${remaining.toFixed(2)} km left${seconds === null ? "" : ` · ${describeEta(seconds)}`}`;
}

/** On every status: did this update take the walk past the timer's target? */
function checkTimer(session) {
	if (!session) {
		ui.timerLast = null;
		return;
	}
	const key = `${session.uid}:${ui.timer.kind}`;
	const before = ui.timerLast?.key === key ? ui.timerLast.value : null;
	const after = done(ui.timer, session.totals);
	ui.timerLast = { key, value: after };
	if (crossed(ui.timer, before, after, timerBase(session))) timerDone();
}

function timerDone() {
	// "10 min done." for a count from now; "3.5 km reached." for the walk's total.
	const what = `${describe(ui.timer)} ${ui.timer.from === "start" ? "reached" : "done"}.`;
	chime();
	const paused = ui.timer.end === "pause" && pad.connected && isMoving();
	if (paused) pad.pause();
	const text = paused ? `${what} Belt paused.` : what;
	message(text);
	// On the page: an in-page banner. Not on the page: a system notification.
	if (document.visibilityState === "visible") toast(text);
	else desktopNotify(text);
}

// ---------------------------------------------------------------- notify

let toastHide = null;

/** A centred in-page banner for timer chimes, so the sound has a visible source. */
function toast(text) {
	const el = $("#toast");
	el.innerHTML = `<i class="ph-bold ph-bell" aria-hidden="true"></i><span></span>`;
	el.querySelector("span").textContent = text;
	el.dataset.show = "true";
	clearTimeout(toastHide);
	toastHide = setTimeout(() => (el.dataset.show = "false"), 6000);
}

/** A system notification, for when Walk isn't the tab in front. */
function desktopNotify(text) {
	if (!("Notification" in window) || Notification.permission !== "granted") return;
	try {
		new Notification("Walk", { body: text, icon: "/icon-512.png", tag: "walk-timer", renotify: true });
	} catch {}
}

/** Ask once, from a tap, when a timer is armed: permission needs a gesture. */
function askNotify() {
	if (ui.timer.kind === "off") return;
	if (!("Notification" in window) || Notification.permission !== "default") return;
	Notification.requestPermission().catch(() => {});
}

function wireTimer() {
	const box = $("#timer");
	box.addEventListener("click", (event) => {
		primeChime(); // a tap now lets the chime play later
		const kind = event.target.closest("button[data-kind]")?.dataset.kind;
		if (kind) setTimer({ kind });
		const from = event.target.closest("button[data-from]")?.dataset.from;
		if (from) setTimer({ from });
		const end = event.target.closest("button[data-end]")?.dataset.end;
		if (end) setTimer({ end });
	});
	const field = () => (ui.timer.kind === "time" ? "minutes" : "km");
	const step = (direction) => setTimer({ [field()]: stepped(ui.timer, direction, tracker.session?.totals) });
	$("#timer-less").addEventListener("click", () => step(-1));
	$("#timer-more").addEventListener("click", () => step(1));
	const input = $("#timer-value");
	input.addEventListener("input", () => {
		const value = Number(input.value);
		if (value > 0) setTimer({ [field()]: value });
	});
	input.addEventListener("change", () => renderTimer()); // show the stored value
	input.addEventListener("keydown", (event) => {
		if (event.key === "Enter") input.blur();
	});
}

// ---------------------------------------------------------------- dashboard

async function loadSessions() {
	ui.sessions = await getSessions();
	ui.trash = await getTrash();
	renderDashboard(ui.sessions);
	renderHistory(ui.sessions);
	renderTrash(ui.trash);
}

function renderDashboard(sessions) {
	const s = summarize(sessions);

	$("#lifetime").textContent = sessions.length
		? `${int.format(sessions.length)} ${sessions.length === 1 ? "walk" : "walks"}, ${km(s.lifetime.distance)} km lifetime`
		: "Your walks will show up here.";

	// Today ring
	$("#today-title").textContent = `Today, ${fmt.full.format(new Date())}`;
	$("#today-distance").textContent = s.today.distance.toFixed(2);
	const progress = Math.min(1, s.today.distance / ui.goal);
	const circumference = 2 * Math.PI * 52;
	const ring = $("#ring-fill");
	ring.style.strokeDasharray = `${circumference}`;
	ring.style.strokeDashoffset = `${circumference * (1 - progress)}`;
	ring.dataset.done = String(progress >= 1);
	$("#goal-readout").textContent = km(ui.goal);
	$("#yesterday").textContent = `Yesterday: ${s.yesterday.distance.toFixed(2)} km`;

	$("#today-walks").textContent = s.today.walks;
	$("#today-time").textContent = minutes(s.today.seconds);
	$("#today-calories").textContent = int.format(s.today.calories);
	$("#today-steps").textContent = int.format(s.today.steps);

	// This week
	$("#week-summary").textContent = `${km(s.thisWeek.distance)} km, ${minutes(s.thisWeek.seconds)}`;
	const delta = $("#week-delta");
	if (s.weekDelta === null) {
		delta.textContent = "";
	} else {
		const pct = Math.round(s.weekDelta * 100);
		delta.dataset.trend = pct >= 0 ? "up" : "down";
		delta.innerHTML = `<i class="ph-bold ${pct >= 0 ? "ph-trend-up" : "ph-trend-down"}"></i>${pct >= 0 ? "+" : ""}${pct}% vs last week`;
	}
	const weekMax = Math.max(ui.goal, ...s.weekDays.map((d) => d.distance));
	$("#week-days").innerHTML = s.weekDays
		.map(
			(d) => `
			<div class="day" data-today="${d.today}" data-future="${d.future}"${d.walks ? ` role="button" tabindex="0" ${detailData(d, "day")}` : ""}>
				<span class="day-name">${fmt.weekday.format(d.t)}</span>
				<span class="day-bar"><span style="--h:${(d.distance / weekMax) * 100}%"></span></span>
				<span class="day-value">${d.future || !d.distance ? "-" : km(d.distance)}</span>
			</div>`,
		)
		.join("");

	$("#area").innerHTML = areaChart(s.last7);
	$("#bars").innerHTML = barChart(s.weeks);
	$("#heat").innerHTML = heatmap(s.heat);
	$("#active-days").textContent = s.activeDays30;
	renderRecords(s);
}

function renderRecords(s) {
	const { longest, longestTime, fastest } = s.records;
	const rows = [
		["Lifetime distance", `${km(s.lifetime.distance)} km`, `${int.format(s.lifetime.walks)} ${s.lifetime.walks === 1 ? "walk" : "walks"}`],
		["Lifetime time", minutes(s.lifetime.seconds), `${int.format(s.lifetime.calories)} kcal`],
		["Current streak", `${s.streak} ${s.streak === 1 ? "day" : "days"}`, "consecutive days walked"],
		["Longest walk", longest ? `${km(longest.totals.distance)} km` : "-", longest ? fmt.date.format(longest.start) : ""],
		["Longest time", longestTime ? minutes(longestTime.totals.seconds) : "-", longestTime ? fmt.date.format(longestTime.start) : ""],
		[
			"Best average",
			fastest ? `${((fastest.totals.distance / fastest.totals.seconds) * 3600).toFixed(1)} km/h` : "-",
			fastest ? fmt.date.format(fastest.start) : "",
		],
	];
	$("#records").innerHTML = rows
		.map(
			([label, value, note]) => `
			<div>
				<dt>${label}</dt>
				<dd><b>${value}</b><span class="muted small">${note}</span></dd>
			</div>`,
		)
		.join("");
}

const DAY_MS = 24 * 60 * 60 * 1000;

/** Open the day/week detail dialog from a clicked grid square, bar or day. */
function openDetail(el) {
	const d = el.dataset;
	if (!d.detail) return;
	const t = Number(d.t);
	const walks = Number(d.walks);
	const week = d.detail === "week";
	$("#detail-title").textContent = week ? `Week of ${fmt.date.format(t)}` : fmt.full.format(new Date(t));
	$("#detail-sub").textContent = week
		? `${fmt.date.format(t)} – ${fmt.date.format(t + 6 * DAY_MS)}`
		: `${int.format(walks)} ${walks === 1 ? "walk" : "walks"}`;
	$("#detail-steps").textContent = int.format(Number(d.steps));
	$("#detail-walks").textContent = int.format(walks);
	$("#detail-time").textContent = minutes(Number(d.seconds));
	$("#detail-distance").textContent = km(Number(d.distance));
	$("#detail-calories").textContent = int.format(Number(d.calories));
	$("#day-dialog").showModal();
}

function wireDetails() {
	for (const surface of [$("#week-days"), $("#bars"), $("#heat")]) {
		surface.addEventListener("click", (event) => {
			const el = event.target.closest("[data-detail]");
			if (el) openDetail(el);
		});
		surface.addEventListener("keydown", (event) => {
			if (event.key !== "Enter" && event.key !== " ") return;
			const el = event.target.closest("[data-detail]");
			if (el) {
				event.preventDefault();
				openDetail(el);
			}
		});
	}
}

const HISTORY_FIRST = 8;
const HISTORY_MORE = 20;

/** A button that asks twice: the first tap shows `ask` for a moment, the second runs `onConfirm`. */
function twoTap(button, idle, ask, onConfirm) {
	button.addEventListener("click", async () => {
		if (!button.dataset.confirm) {
			button.dataset.confirm = "1";
			button.innerHTML = ask;
			setTimeout(() => {
				delete button.dataset.confirm;
				button.innerHTML = idle;
			}, 3000);
			return;
		}
		await onConfirm();
	});
}

/**
 * How a walk came to be, when it was not just recorded. `agent` marks the last
 * change only: a walk typed in by hand and then corrected by an assistant
 * carries it too, so that case is worded to cover both.
 */
function madeBy(session) {
	if (session.origin === "manual") return session.agent ? "added or changed by an assistant" : "added by hand";
	if (session.origin === "edited") return session.agent ? "edited by an assistant" : "edited";
	return "";
}

function renderHistory(sessions) {
	const recent = sessions.slice(0, ui.shown);
	const list = $("#history");
	list.innerHTML = "";
	$("#history-empty").hidden = sessions.length > 0;
	$("#history-more").hidden = sessions.length <= recent.length;
	$("#walk-count").textContent = sessions.length ? `${int.format(sessions.length)} total` : "";

	for (const session of recent) {
		const t = session.totals;
		const avg = t.seconds ? (t.distance / t.seconds) * 3600 : 0;
		const by = madeBy(session);
		const item = document.createElement("li");
		item.innerHTML = `
			<span class="walk-icon"><i class="ph ph-sneaker-move"></i></span>
			<span class="walk-main">
				<b>${fmt.when.format(session.start)}</b>
				<span class="muted small">${session.end ? `${int.format(t.steps)} steps, avg ${avg.toFixed(1)} km/h${by ? `, ${by}` : ""}` : "In progress"}</span>
			</span>
			<span class="walk-nums">
				<span><b>${km(t.distance)}</b><small>km</small></span>
				<span><b>${minutes(t.seconds)}</b><small>time</small></span>
				<span><b>${int.format(t.calories)}</b><small>kcal</small></span>
			</span>`;
		const actions = document.createElement("span");
		actions.className = "walk-actions";
		if (!isLive(session)) {
			const edit = document.createElement("button");
			edit.type = "button";
			edit.className = "icon-btn subtle";
			edit.setAttribute("aria-label", "Edit walk");
			edit.innerHTML = `<i class="ph ph-pencil-simple"></i>`;
			edit.addEventListener("click", () => openWalk(session));
			actions.append(edit);
		}
		// A walk left open by another tab can still be deleted; the one being
		// recorded here cannot.
		if (session.id !== tracker.session?.id) {
			const remove = document.createElement("button");
			remove.type = "button";
			remove.className = "icon-btn subtle";
			remove.setAttribute("aria-label", "Delete walk");
			remove.innerHTML = `<i class="ph ph-trash"></i>`;
			twoTap(remove, `<i class="ph ph-trash"></i>`, `<span class="confirm">Delete?</span>`, async () => {
				try {
					await walkOps.remove(session.id);
					message("Walk deleted. You can restore it from Menu, Deleted walks.");
				} catch (error) {
					message(error.message);
				}
			});
			actions.append(remove);
		}
		item.append(actions);
		list.append(item);
	}
}

function download(name, text, type) {
	const a = document.createElement("a");
	a.href = URL.createObjectURL(new Blob([text], { type }));
	a.download = name;
	a.click();
	setTimeout(() => URL.revokeObjectURL(a.href), 1000);
}

const today = () => new Date().toISOString().slice(0, 10);

async function exportHistory() {
	const data = await exportAll();
	download(`walks-${today()}.json`, JSON.stringify(data), "application/json");
	message(`Exported ${data.sessions.length} walks.`);
}

async function exportCsv() {
	const iso = (t) => (t ? new Date(t).toISOString() : "");
	const rows = [
		["start", "end", "minutes", "distance_km", "avg_kmh", "max_kmh", "steps", "calories"],
		...ui.sessions.map((s) => {
			const t = s.totals;
			return [
				iso(s.start),
				iso(s.end),
				(t.seconds / 60).toFixed(1),
				t.distance.toFixed(3),
				t.seconds ? ((t.distance / t.seconds) * 3600).toFixed(2) : "",
				(s.maxSpeed ?? 0).toFixed(1),
				t.steps,
				t.calories,
			];
		}),
	];
	download(`walks-${today()}.csv`, rows.map((r) => r.join(",")).join("\n"), "text/csv");
}

// ---------------------------------------------------------------- import

// The file being imported, between picking it and choosing how.
const importing = { data: null, plan: null, mode: "merge" };

const walkCount = (n) => `${int.format(n)} ${n === 1 ? "walk" : "walks"}`;

/** Reads the file, then asks how to import it: merge (the default) or replace. */
async function importHistory(file) {
	let data, plan;
	try {
		data = JSON.parse(await file.text());
		plan = planImport(data, await getSessions());
	} catch (error) {
		return message(`Import failed: ${error instanceof SyntaxError ? "not a Walk export file" : error.message}.`);
	}
	if (!plan.add.length && !plan.update.length && !plan.keep.length) {
		return message("Import failed: there are no walks in this file.");
	}
	const exported = new Date(data.exported);
	$("#import-source span").textContent = [
		file.name,
		Number.isNaN(exported.getTime()) ? null : `exported ${shortDate.format(exported)}`,
	]
		.filter(Boolean)
		.join(", ");
	// Always starts on merge: replacing is a choice, never a default.
	Object.assign(importing, { data, plan, mode: "merge" });
	$("#import-error").textContent = "";
	renderImport();
	$("#import-dialog").showModal();
}

const canReplace = () => !tracker.session && ui.sessions.length > 0;

/** "This file has 8 walks: 2 new, 1 newer than here and 5 already here." */
function importSummary({ add, update, keep, invalid }) {
	const total = add.length + update.length + keep.length;
	const bold = (text) => Object.assign(document.createElement("b"), { textContent: text });
	const parts = [];
	if (add.length || update.length) {
		parts.push(`This file has ${walkCount(total)}: `);
		const counts = [
			add.length && bold(`${int.format(add.length)} new`),
			update.length && bold(`${int.format(update.length)} newer than here`),
			keep.length && `${int.format(keep.length)} already here`,
		].filter(Boolean);
		counts.forEach((count, i) => parts.push(i === 0 ? "" : i === counts.length - 1 ? " and " : ", ", count));
		parts.push(".");
	} else {
		parts.push(total === 1 ? "The walk in this file is already here." : `All ${walkCount(total)} in this file are already here.`);
	}
	if (invalid) parts.push(` ${int.format(invalid)} ${invalid === 1 ? "entry isn't a walk" : "entries aren't walks"}, and will be skipped.`);
	return parts;
}

function renderImport() {
	const { plan, mode } = importing;
	const changes = plan.add.length + plan.update.length;
	const total = changes + plan.keep.length;
	const here = ui.sessions.length;

	$("#import-summary").replaceChildren(...importSummary(plan));

	const adds = [plan.add.length && `adds ${walkCount(plan.add.length)}`, plan.update.length && `updates ${int.format(plan.update.length)}`]
		.filter(Boolean)
		.join(" and ");
	$("#import-merge-note").textContent = changes
		? `${adds[0].toUpperCase()}${adds.slice(1)}. Deletes nothing.`
		: "Nothing new to add.";
	$("#import-replace-note").textContent = tracker.session
		? "Stop the walk first."
		: here
			? `Deletes the ${walkCount(here)} here, then imports the file's ${int.format(total)}.`
			: "Nothing here to replace.";
	$("#import-replace").disabled = !canReplace();

	for (const button of document.querySelectorAll(".import-modes [data-mode]")) {
		button.setAttribute("aria-checked", String(button.dataset.mode === mode));
	}

	const replacing = mode === "replace";
	$("#import-warning").hidden = !replacing;
	$("#import-warning-text").textContent = signedIn()
		? "Can't be undone. Also deletes your walks in your Walk account and other signed-in browsers."
		: "Can't be undone.";

	const confirm = $("#import-confirm");
	confirm.classList.toggle("danger", replacing);
	confirm.disabled = replacing ? !canReplace() : !changes;
	confirm.textContent = replacing ? "Replace all" : changes ? `Import ${walkCount(changes)}` : "Nothing to import";
}

async function confirmImport() {
	const button = $("#import-confirm");
	button.disabled = true;
	$("#import-error").textContent = "";
	try {
		let result;
		if (importing.mode === "replace") {
			if (tracker.session) throw new Error("Stop the walk before replacing your walks.");
			await resetAll();
			// Signed in, the account now keeps the old walks' uids as deletions:
			// the imported walks get new ones, or the next sync would delete them.
			result = await importAll(importing.data, { fresh: signedIn() });
			message(`Replaced: ${walkCount(result.added)} imported.`);
		} else {
			result = await importAll(importing.data);
			message(`Imported: ${result.added} new, ${result.updated} updated, ${result.skipped} already here.`);
		}
		$("#import-dialog").close();
		await loadSessions();
		syncNow();
	} catch (error) {
		$("#import-error").textContent = `Import failed: ${error.message}`;
		button.disabled = false;
		await loadSessions();
	}
}

function wireImport() {
	const dialog = $("#import-dialog");
	dialog.addEventListener("close", () => Object.assign(importing, { data: null, plan: null }));
	$(".import-modes").addEventListener("click", (event) => {
		const button = event.target.closest("[data-mode]");
		if (!button || button.disabled || !importing.plan) return;
		importing.mode = button.dataset.mode;
		renderImport();
	});
	$("#import-cancel").addEventListener("click", () => dialog.close());
	$("#import-export").addEventListener("click", exportHistory);
	$("#import-confirm").addEventListener("click", confirmImport);
}

// ---------------------------------------------------------------- account dialog

const shortDate = new Intl.DateTimeFormat(undefined, { dateStyle: "medium" });

function accountError(error) {
	$("#acct-error").textContent = error?.message ?? "";
}

async function openAccount() {
	accountError();
	if (signedIn()) await checkAccount(); // fresh counts
	await renderAccountDialog();
	$("#account-dialog").showModal();
	if (!signedIn()) ($("#acct-code-form").hidden ? $("#acct-email") : $("#acct-code")).focus();
}

async function renderAccountDialog() {
	const me = account();
	$("#acct-out").hidden = Boolean(me);
	$("#acct-in").hidden = !me;
	if (!me) return;
	$("#acct-who").textContent = me.email;
	$("#acct-status").textContent = `${int.format(me.walks)} ${me.walks === 1 ? "walk" : "walks"} synced.`;
	await renderAssistants().catch(accountError);
}

async function renderAssistants() {
	const { assistants } = await api("/api/me/assistants");
	const list = $("#acct-assistants");
	list.innerHTML = "";
	$("#acct-none").hidden = assistants.length > 0;
	for (const assistant of assistants) {
		const row = document.createElement("div");
		row.className = "acct-row";
		const label = document.createElement("span");
		const name = document.createElement("b");
		name.textContent = assistant.name;
		const note = document.createElement("small");
		note.textContent = `Connected ${shortDate.format(assistant.connected * 1000)}, ${assistant.scopes.includes("goal") ? "can change your goal" : "read only"}`;
		label.append(name, note);
		const button = document.createElement("button");
		button.className = "btn";
		button.type = "button";
		button.textContent = "Disconnect";
		button.addEventListener("click", async () => {
			button.disabled = true;
			await api(`/api/me/assistants/${encodeURIComponent(assistant.id)}`, { method: "DELETE" }).catch(accountError);
			renderAssistants().catch(accountError);
		});
		row.append(label, button);
		list.append(row);
	}
}

/** Signed in or out: refresh the account, the menu row and the dialog. */
async function afterAccountChange() {
	if (await checkAccount()) {
		await syncNow();
		await checkAccount(); // fresh counts after the first sync
	} else renderAccount("off");
	await renderAccountDialog();
}

/**
 * Closes a dialog on a click on its backdrop: one that began and ended outside
 * the window's box. A click on its padding, or a selection dragged out of a
 * field, must not throw away what was typed.
 */
function closeOnBackdrop(dialog) {
	let pressed = null;
	dialog.addEventListener("pointerdown", (event) => (pressed = event.target));
	dialog.addEventListener("click", (event) => {
		const box = dialog.getBoundingClientRect();
		const outside = event.clientX < box.left || event.clientX > box.right || event.clientY < box.top || event.clientY > box.bottom;
		if (event.target === dialog && pressed === dialog && outside) dialog.close();
	});
}

function wireAccount() {
	const dialog = $("#account-dialog");
	closeOnBackdrop(dialog);

	$("#acct-email-form").addEventListener("submit", async (event) => {
		event.preventDefault();
		const button = event.submitter;
		button.disabled = true;
		accountError();
		try {
			const email = $("#acct-email").value.trim();
			const result = await requestCode(email, $("#acct-consent").checked);
			$("#acct-sent-to").textContent = email;
			$("#acct-email-form").hidden = true;
			$("#acct-code-form").hidden = false;
			if (result.debugCode) $("#acct-code").value = result.debugCode; // local development only
			$("#acct-code").focus();
		} catch (error) {
			accountError(error);
		} finally {
			button.disabled = false;
		}
	});

	$("#acct-code-form").addEventListener("submit", async (event) => {
		event.preventDefault();
		const button = event.submitter;
		button.disabled = true;
		accountError();
		try {
			await enterCode($("#acct-code").value);
			$("#acct-code").value = "";
			$("#acct-code-form").hidden = true;
			$("#acct-email-form").hidden = false;
			await afterAccountChange();
		} catch (error) {
			accountError(error);
		} finally {
			button.disabled = false;
		}
	});

	$("#acct-again").addEventListener("click", () => {
		$("#acct-code-form").hidden = true;
		$("#acct-email-form").hidden = false;
		$("#acct-email").focus();
	});

	$("#acct-sync").addEventListener("click", async () => {
		await syncNow();
		await checkAccount();
		renderAccountDialog();
	});

	$("#acct-agent").addEventListener("click", () => {
		dialog.close();
		openAgent();
	});

	$("#acct-signout").addEventListener("click", async () => {
		await signOut().catch(accountError);
		await afterAccountChange();
	});

	const remove = $("#acct-delete");
	remove.addEventListener("click", async () => {
		if (!remove.dataset.confirm) {
			remove.dataset.confirm = "1";
			remove.textContent = "Tap again to delete";
			setTimeout(() => {
				delete remove.dataset.confirm;
				remove.textContent = "Delete account";
			}, 5000);
			return;
		}
		remove.disabled = true;
		try {
			await api("/api/me", { method: "DELETE" });
			await afterAccountChange();
		} catch (error) {
			accountError(error);
		} finally {
			delete remove.dataset.confirm;
			remove.textContent = "Delete account";
			remove.disabled = false;
		}
	});
}

// ---------------------------------------------------------------- agent dialog

const mcpAddress = () => account()?.mcp ?? `${location.origin}/mcp`;

/** How to connect an AI assistant: remote MCP (needs sync) or WebMCP (this browser). */
function openAgent() {
	const address = mcpAddress();
	$("#agent-mcp").textContent = address.replace(/^https?:\/\//, "");
	$("#agent-cli").textContent = `claude mcp add --transport http walk ${address}`;
	const step = $("#agent-step-sync");
	if (signedIn()) {
		step.textContent = `Cloud sync is on, as ${account().email}. Your assistant reads walks from there.`;
	} else {
		step.innerHTML = "";
		const button = document.createElement("button");
		button.className = "linkish";
		button.type = "button";
		button.textContent = "sign in";
		button.addEventListener("click", () => {
			$("#agent-dialog").close();
			openAccount();
		});
		step.append("Turn on cloud sync: ", button, ". Your assistant reads walks from there.");
	}
	$("#agent-start").value = ui.startMode;
	$("#agent-dialog").showModal();
}

function wireAgent() {
	const dialog = $("#agent-dialog");
	closeOnBackdrop(dialog);
	$("#agent-start").addEventListener("change", (event) => agentSurface.setStartMode(event.target.value));
	const chip = $("#agent-copy");
	chip.addEventListener("click", async () => {
		const icon = chip.querySelector("i");
		try {
			await navigator.clipboard.writeText(mcpAddress());
			icon.className = "ph-bold ph-check";
			chip.title = "Copied";
			setTimeout(() => {
				icon.className = "ph-bold ph-copy";
				chip.title = "Copy to clipboard";
			}, 1600);
		} catch {
			getSelection().selectAllChildren($("#agent-mcp"));
		}
	});
}

// ---------------------------------------------------------------- reset

function openReset() {
	if (tracker.session) return message("Stop the walk before resetting.");
	const count = ui.sessions.length;
	const walks = `${int.format(count)} ${count === 1 ? "walk" : "walks"}`;
	$("#reset-text").textContent = signedIn()
		? `This deletes all your walks: the ${walks} in this browser, every walk in your Walk account, and the copies in your other signed-in browsers when they next sync.`
		: `This deletes the ${walks} saved in this browser, with their per-second readings.`;
	$("#reset-error").textContent = "";
	$("#reset-confirm").disabled = false;
	$("#reset-dialog").showModal();
}

async function confirmReset() {
	const button = $("#reset-confirm");
	button.disabled = true;
	try {
		await resetAll();
		$("#reset-dialog").close();
		await loadSessions();
		message("All walks deleted.");
	} catch (error) {
		$("#reset-error").textContent = error.message;
		button.disabled = false;
	}
}

// ---------------------------------------------------------------- actions

function guarded(fn) {
	return () => {
		try {
			fn();
		} catch (error) {
			message(error.message);
		}
	};
}

const actions = {
	async connect() {
		const button = $("#connect");
		if (pad.connected) {
			// Disconnecting ends control of a moving belt: ask once more.
			if (!button.dataset.confirm) {
				button.dataset.confirm = "1";
				button.querySelector("span").textContent = "Disconnect?";
				setTimeout(() => {
					if (!button.dataset.confirm) return;
					delete button.dataset.confirm;
					renderConnection(pad.connected);
				}, 3000);
				return;
			}
			return pad.disconnect();
		}
		try {
			await pad.pick();
		} catch (error) {
			if (error.name !== "NotFoundError") message(error.message);
		}
	},
	start: guarded(() => {
		primeChime(); // a tap now lets the timer chime later
		applySpeed();
	}),
	pause: guarded(() => pad.pause()),
	stop: guarded(() => pad.stop()),
	slower: () => setTarget(ui.target - STEP, { send: isMoving() }),
	faster: () => setTarget(ui.target + STEP, { send: isMoving() }),
};

function onKey(event) {
	if (event.target.closest("input, textarea, select")) return;
	// A key pressed in an open window is that window's: Esc closes it, and
	// must not also stop the belt.
	if (document.querySelector("dialog[open]")) return;
	if (!pad.connected) return;
	const handlers = {
		" ": () => (isMoving() ? actions.pause() : actions.start()),
		ArrowUp: actions.faster,
		ArrowDown: actions.slower,
		Escape: actions.stop,
	};
	const handler = handlers[event.key];
	if (!handler) return;
	event.preventDefault();
	handler();
}

// ---------------------------------------------------------------- walks by hand

// Adding, correcting, deleting and restoring a walk. The page's own buttons
// and the agent tools both go through here, so both follow the same rules
// (walks.js). Each throws an Error whose message says, for the user, what is
// wrong. A walk is named by its uid, or by its key in this browser (id).

const findWalk = (key, list = ui.sessions) => list.find((s) => s.uid === key || s.id === key) ?? null;

/** The walk being recorded is the tracker's: it can't be changed or deleted. */
const isLive = (session) => !session.end || session.id === tracker.session?.id;

async function walksChanged() {
	await loadSessions();
	syncNow();
}

const walkOps = {
	/** input: { start (ms), seconds, distance (km), steps?, calories?, maxSpeed? }. */
	async add(input, { agent = false } = {}) {
		const problem = problemWith(input);
		if (problem) throw new Error(problem);
		if (ui.sessions.some((s) => s.start === input.start)) throw new Error("There is already a walk that started at that time.");
		const walk = manualWalk(input, { per: rates(ui.sessions), agent });
		await addSession(walk);
		await walksChanged();
		return findWalk(walk.uid);
	},

	/** changes: any of start, seconds, distance, steps, calories, maxSpeed. */
	async edit(key, changes, { agent = false } = {}) {
		const session = findWalk(key);
		if (!session) throw new Error("That walk is not here.");
		if (isLive(session)) throw new Error("This walk is still being recorded. Stop it first.");
		const walk = changedWalk(session, changes, { agent });
		const problem = problemWith(numbersOf(walk));
		if (problem) throw new Error(problem);
		await putSession(walk);
		await walksChanged();
		return findWalk(walk.uid);
	},

	/** To Deleted walks, where it can be restored for a while (walks.js TRASH_DAYS). */
	async remove(key) {
		const session = findWalk(key);
		if (!session) throw new Error("That walk is not here.");
		if (session.id === tracker.session?.id) throw new Error("This walk is still being recorded. Stop it first.");
		await recordDeletion(session);
		await trashSession(session);
		await walksChanged();
		return session;
	},

	async restore(key) {
		const session = findWalk(key, ui.trash);
		if (!session) throw new Error("That walk is not in Deleted walks.");
		if (ui.sessions.some((s) => s.start === session.start)) throw new Error("This walk is already back in your walks.");
		const walk = await restoreSession(session);
		await walksChanged();
		return findWalk(walk.uid);
	},

	/** Gone for good, with its per-second readings. */
	async purge(key) {
		const session = findWalk(key, ui.trash);
		if (!session) throw new Error("That walk is not in Deleted walks.");
		await deleteSession(session.id);
		await loadSessions();
	},
};

/** Deleted walks whose time is up go for good. */
async function emptyOldTrash() {
	for (const session of await getTrash()) if (trashExpired(session)) await deleteSession(session.id);
}

// ---------------------------------------------------------------- walk form and deleted walks

const pad2 = (n) => String(n).padStart(2, "0");
const dayOf = (ms) => {
	const d = new Date(ms);
	return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`;
};
const timeOf = (ms) => {
	const d = new Date(ms);
	return `${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
};

/** Minutes with one decimal, or a few more when the seconds need them. */
function minutesText(seconds) {
	const tenth = Math.round(seconds / 6) / 10;
	return String(Math.round(tenth * 60) === seconds ? tenth : Number((seconds / 60).toFixed(3)));
}

const walkForm = {
	session: null, // the walk being edited; null when adding
	initial: {}, // the values the fields were filled with
};

const walkFields = () => ({
	date: $("#walk-date"),
	time: $("#walk-time"),
	minutes: $("#walk-minutes"),
	distance: $("#walk-distance"),
	steps: $("#walk-steps"),
	calories: $("#walk-calories"),
});

/** Opens the form to add a walk, or to edit `session`. */
function openWalk(session = null) {
	const fields = walkFields();
	const now = Date.now();
	const t = session?.totals;
	walkForm.session = session;
	walkForm.initial = session
		? {
				date: dayOf(session.start),
				time: timeOf(session.start),
				minutes: minutesText(t.seconds),
				distance: String(Number(t.distance.toFixed(3))),
				steps: String(t.steps),
				calories: String(t.calories),
			}
		: { date: dayOf(now), time: timeOf(now), minutes: "", distance: "", steps: "", calories: "" };
	for (const [name, field] of Object.entries(fields)) field.value = walkForm.initial[name];
	fields.date.max = dayOf(now);
	$("#walk-title").textContent = session ? "Edit walk" : "Add a walk";
	$("#walk-save").textContent = session ? "Save" : "Add walk";
	$("#walk-save").disabled = false;
	$("#walk-hint").hidden = Boolean(session);
	$("#walk-error").textContent = "";
	$("#walk-dialog").showModal();
	fields.date.focus();
}

async function saveWalk(event) {
	event.preventDefault();
	const fields = walkFields();
	const value = Object.fromEntries(Object.entries(fields).map(([name, field]) => [name, field.value.trim()]));
	const changed = (name) => value[name] !== walkForm.initial[name];
	const button = $("#walk-save");
	const start = new Date(`${value.date}T${value.time}`).getTime();
	const count = (text) => Math.round(Number(text));
	$("#walk-error").textContent = "";
	button.disabled = true;
	try {
		const session = walkForm.session;
		if (session) {
			const changes = {};
			if (changed("date") || changed("time")) changes.start = start;
			if (changed("minutes")) changes.seconds = Math.round(Number(value.minutes) * 60);
			if (changed("distance")) changes.distance = Number(value.distance);
			for (const name of ["steps", "calories"]) {
				if (!changed(name)) continue;
				if (value[name] === "") throw new Error(`Give the ${name}, or 0.`);
				changes[name] = count(value[name]);
			}
			if (Object.keys(changes).length) await walkOps.edit(session.id, changes);
			$("#walk-dialog").close();
			if (Object.keys(changes).length) message("Walk saved.");
		} else {
			await walkOps.add({
				start,
				seconds: Math.round(Number(value.minutes) * 60),
				distance: Number(value.distance),
				steps: value.steps === "" ? undefined : count(value.steps),
				calories: value.calories === "" ? undefined : count(value.calories),
			});
			$("#walk-dialog").close();
			message("Walk added.");
		}
	} catch (error) {
		$("#walk-error").textContent = error.message;
	} finally {
		button.disabled = false;
	}
}

function wireWalkForm() {
	$("#walk-add").addEventListener("click", () => openWalk());
	$("#walk-form").addEventListener("submit", saveWalk);
	$("#walk-cancel").addEventListener("click", () => $("#walk-dialog").close());
	$("#history-more").addEventListener("click", () => {
		ui.shown += HISTORY_MORE;
		renderHistory(ui.sessions);
	});
}

/** Deleted walks: the menu item's note and the dialog's list. */
function renderTrash(trash) {
	const count = trash.length;
	$("#menu-trash-note").textContent = count ? `${int.format(count)} ${count === 1 ? "walk" : "walks"} you can still restore` : "Restore a walk for 30 days after deleting it";
	$("#trash-empty").hidden = count > 0;
	const list = $("#trash-list");
	list.innerHTML = "";
	for (const session of [...trash].sort((a, b) => b.deleted - a.deleted)) {
		const t = session.totals;
		const left = trashDaysLeft(session);
		const item = document.createElement("li");
		item.innerHTML = `
			<span class="walk-main">
				<b>${fmt.when.format(session.start)}</b>
				<span class="muted small">${km(t.distance)} km, ${minutes(t.seconds)}, ${left} ${left === 1 ? "day" : "days"} left</span>
			</span>`;
		const run = async (operation) => {
			$("#trash-error").textContent = "";
			try {
				await operation(session.id);
			} catch (error) {
				$("#trash-error").textContent = error.message;
			}
		};
		const restore = document.createElement("button");
		restore.type = "button";
		restore.className = "btn small";
		restore.innerHTML = `<i class="ph ph-arrow-counter-clockwise"></i>Restore`;
		restore.addEventListener("click", () => run(walkOps.restore));
		const purge = document.createElement("button");
		purge.type = "button";
		purge.className = "btn small danger";
		const idle = `<i class="ph ph-trash"></i>Delete forever`;
		purge.innerHTML = idle;
		twoTap(purge, idle, `<span class="confirm">Delete forever?</span>`, () => run(walkOps.purge));
		const actions = document.createElement("span");
		actions.className = "walk-actions";
		actions.append(restore, purge);
		item.append(actions);
		list.append(item);
	}
}

function openTrash() {
	$("#trash-error").textContent = "";
	$("#trash-dialog").showModal();
}

// ---------------------------------------------------------------- agents (WebMCP)

const r2 = (n) => Math.round(n * 100) / 100;
const walkTotals = (t) => ({
	distanceKm: r2(t.distance),
	seconds: Math.round(t.seconds),
	steps: t.steps,
	calories: t.calories,
});
const walkInfo = (s) =>
	s && {
		id: s.uid,
		start: new Date(s.start).toISOString(),
		end: s.end ? new Date(s.end).toISOString() : null,
		...walkTotals(s.totals),
		topSpeed: s.maxSpeed,
		// Added or corrected by hand; an assistant's change says so.
		...(s.origin && { origin: s.origin }),
		...(s.agent && { byAssistant: true }),
	};
const whenText = (s) => `${fmt.when.format(s.start)}, ${km(s.totals.distance)} km`;
const dayInfo = (d) => ({ ...walkTotals(d), walks: d.walks });
function timerInfo() {
	const timer = ui.timer;
	if (timer.kind === "off") return { kind: "off" };
	const totals = tracker.session?.totals;
	const per = timer.kind === "time" ? 60 : 1;
	return {
		kind: timer.kind,
		amount: amount(timer),
		unit: KINDS[timer.kind].unit,
		from: timer.from,
		atEnd: timer.end,
		// Both in the timer's unit. endsAt is the walk's own total when the timer ends.
		endsAt: r2(target(timer, timerBase()) / per),
		remaining: totals ? r2(left(timer, totals, timerBase()) / per) : null,
	};
}

const agentSurface = {
	status: () => ({
		connected: pad.connected,
		pad: pad.connected ? pad.device?.name ?? null : null,
		state: pad.connected ? ui.state : "offline",
		speed: ui.status?.speed ?? 0,
		target: ui.target,
		minSpeed: MIN_SPEED,
		maxSpeed: ui.maxSpeed,
		currentWalk: tracker.session ? walkInfo(tracker.session) : null,
		timer: timerInfo(),
		startNeedsApproval: ui.startMode === "ask",
	}),
	setTimer: (timer) => {
		setTimer(timer);
		return timerInfo();
	},
	summary: () => {
		const others = ui.sessions.filter((s) => s.id !== tracker.session?.id);
		const s = summarize(tracker.session ? [tracker.session, ...others] : others);
		return {
			today: dayInfo(s.today),
			goalKm: ui.goal,
			goalProgress: r2(s.today.distance / ui.goal),
			yesterday: dayInfo(s.yesterday),
			thisWeek: dayInfo(s.thisWeek),
			changeVersusLastWeek: s.weekDelta === null ? null : r2(s.weekDelta),
			streakDays: s.streak,
			activeDaysLast30: s.activeDays30,
			lifetime: dayInfo(s.lifetime),
			records: {
				longestDistance: walkInfo(s.records.longest),
				longestTime: walkInfo(s.records.longestTime),
				fastest: walkInfo(s.records.fastest),
			},
		};
	},
	recentWalks: (limit) => ui.sessions.slice(0, limit).map(walkInfo),
	// Walks by hand. Each says on the page what the assistant did.
	findWalk: (id) => walkInfo(findWalk(id)),
	describeWalk: (id) => {
		const session = findWalk(id) ?? findWalk(id, ui.trash);
		return session ? whenText(session) : null;
	},
	addWalk: async (input) => {
		const walk = await walkOps.add(input, { agent: true });
		toast(`An assistant added a walk: ${whenText(walk)}.`);
		return walkInfo(walk);
	},
	editWalk: async (id, changes) => {
		const walk = await walkOps.edit(id, changes, { agent: true });
		toast(`An assistant changed a walk: ${whenText(walk)}.`);
		return walkInfo(walk);
	},
	deleteWalk: async (id) => {
		const walk = await walkOps.remove(id);
		toast(`An assistant deleted a walk: ${whenText(walk)}. It is in Deleted walks.`);
		return walkInfo(walk);
	},
	restoreWalk: async (id) => {
		const walk = await walkOps.restore(id);
		toast(`An assistant restored a walk: ${whenText(walk)}.`);
		return walkInfo(walk);
	},
	deletedWalks: () => ui.trash.map((s) => ({ ...walkInfo(s), deleted: new Date(s.deleted).toISOString(), daysLeft: trashDaysLeft(s) })),
	start: (kmh) => {
		setTarget(kmh);
		pad.start(ui.target);
	},
	setSpeed: (kmh) => setTarget(kmh, { send: true }),
	setTarget: (kmh) => setTarget(kmh),
	pause: () => pad.pause(),
	stop: () => pad.stop(),
	setGoal: async (km) => {
		ui.goal = km;
		$("#goal").value = km;
		await saveGoal(km);
		renderDashboard(ui.sessions);
	},
	getStartMode: () => ui.startMode,
	setStartMode: (mode) => {
		ui.startMode = mode === "auto" ? "auto" : "ask";
		setSetting("agentStart", ui.startMode);
	},
};

// ---------------------------------------------------------------- sync

async function saveGoal(km) {
	await setSetting("goal", km);
	await setSetting("goalUpdated", Date.now());
	syncNow();
}

const timeOfDay = new Intl.DateTimeFormat(undefined, { timeStyle: "short" });

/** The sync row in the menu, and a dot on the menu button when sync failed. */
function renderAccount(state) {
	const icons = { off: "ph-cloud-slash", synced: "ph-cloud-check", syncing: "ph-cloud-arrow-up", failed: "ph-cloud-warning", offline: "ph-cloud-x" };
	const email = account()?.email ?? "";
	const titles = { off: "Sync and assistants", synced: "Synced", syncing: "Syncing…", failed: "Sync failed", offline: "Offline" };
	const notes = {
		off: "Sign in to sync your walks and connect an AI assistant",
		synced: `${email}, ${timeOfDay.format(new Date())}. Account and assistants`,
		syncing: email,
		failed: `${email}. Try again, or open your account`,
		offline: `${email}. Syncs when you're back online`,
	};
	$("#menu-sync-icon").className = `ph ${icons[state]}`;
	$("#menu-sync-title").textContent = titles[state];
	$("#menu-sync-note").textContent = notes[state];
	$("#menu-sync-now").hidden = state === "off";
	$("#menu-account").dataset.state = state;
	$("#menu-btn").dataset.sync = state;
}

/** Sync if signed in and online. Never during a walk: the walk syncs when it ends. */
async function syncNow() {
	if (!signedIn() || tracker.session) return;
	if (!navigator.onLine) return renderAccount("offline");
	renderAccount("syncing");
	try {
		const result = await sync();
		if (!signedIn()) return renderAccount("off");
		if (result.goal !== null) {
			ui.goal = result.goal;
			$("#goal").value = ui.goal;
		}
		if (result.walks || result.goal !== null) await loadSessions();
		renderAccount("synced");
	} catch (error) {
		// No connection is not a failure: sync catches up when it's back.
		if (error instanceof TypeError || !navigator.onLine) return renderAccount("offline");
		console.warn("Walk: sync failed", error);
		renderAccount("failed");
	}
}

// ---------------------------------------------------------------- init

async function init() {
	applyTheme(currentTheme());
	renderHeadline();
	renderState();

	if (!navigator.bluetooth) {
		$("#unsupported").hidden = false;
		$("#connect").disabled = true;
	}

	ui.presets = await getSetting("presets", DEFAULT_PRESETS);
	ui.goal = await getSetting("goal", 5);
	ui.startMode = await getSetting("agentStart", "ask");
	$("#goal").value = ui.goal;
	ui.timer = normalize(await getSetting("timer", DEFAULT_TIMER));
	ui.timerBase = await getSetting("timerBase", null);
	renderTimer();
	setTarget(await getSetting("target", 3));
	await tracker.finishStale();
	await emptyOldTrash();
	await loadSessions();

	pad.addEventListener("connection", (e) => renderConnection(e.detail.connected));
	pad.addEventListener("status", (e) => tracker.update(e.detail));
	pad.addEventListener("log", (e) => message(e.detail));
	tracker.addEventListener("progress", (e) => renderLive(e.detail));
	tracker.addEventListener("ended", () => {
		ui.spark = [];
		renderSpark();
		loadSessions();
		syncNow();
	});

	const menu = $("#menu");
	$("#menu-btn").addEventListener("click", () => menu.showModal());
	for (const dialog of [menu, $("#about"), $("#reset-dialog"), $("#import-dialog"), $("#day-dialog"), $("#walk-dialog"), $("#trash-dialog")]) {
		closeOnBackdrop(dialog);
	}
	// Every menu action closes the menu; the theme stays open to compare.
	menu.addEventListener("click", (event) => {
		// Import waits for its file: closing now could drop the file picker.
		const item = event.target.closest(".menu-item");
		if (item && item.tagName !== "LABEL") menu.close();
	});
	for (const choice of document.querySelectorAll("[data-theme-choice]")) {
		choice.addEventListener("click", () => applyTheme(choice.dataset.themeChoice));
	}
	$("#info").addEventListener("click", () => $("#about").showModal());
	$("#menu-sync-now").addEventListener("click", syncNow);
	$("#menu-account").addEventListener("click", openAccount);
	$("#menu-agent").addEventListener("click", openAgent);
	wireAccount();
	wireAgent();
	wireTimer();
	wireImport();
	wireWalkForm();
	$("#menu-trash").addEventListener("click", openTrash);
	wireDetails();
	$("#connect").addEventListener("click", actions.connect);
	$("#start").addEventListener("click", actions.start);
	$("#pause").addEventListener("click", actions.pause);
	$("#stop").addEventListener("click", actions.stop);
	$("#slower").addEventListener("click", actions.slower);
	$("#faster").addEventListener("click", actions.faster);
	$("#speed-form").addEventListener("submit", (event) => {
		event.preventDefault();
		setTarget(Number($("#speed").value) || ui.target, { send: pad.connected });
	});
	$("#save-preset").addEventListener("click", () => savePresets([...ui.presets, ui.target]));
	const setGoal = async (km) => {
		ui.goal = Math.min(50, Math.max(0.5, round1(km) || 5));
		$("#goal").value = ui.goal;
		await saveGoal(ui.goal);
		renderDashboard(ui.sessions);
	};
	$("#goal").addEventListener("change", () => setGoal(Number($("#goal").value)));
	$("#goal-less").addEventListener("click", () => setGoal(ui.goal - 0.5));
	$("#goal-more").addEventListener("click", () => setGoal(ui.goal + 0.5));
	$("#export").addEventListener("click", exportHistory);
	$("#reset").addEventListener("click", openReset);
	$("#reset-cancel").addEventListener("click", () => $("#reset-dialog").close());
	$("#reset-export").addEventListener("click", exportHistory);
	$("#reset-confirm").addEventListener("click", confirmReset);
	$("#export-csv").addEventListener("click", exportCsv);
	$("#import").addEventListener("change", (event) => {
		const [file] = event.target.files;
		menu.close();
		if (file) importHistory(file);
		event.target.value = "";
	});
	document.addEventListener("keydown", onKey);

	// Day rollover and greeting refresh.
	setInterval(() => {
		renderHeadline();
		if (!tracker.session) renderDashboard(ui.sessions);
	}, 60000);

	pad.reconnect().catch(() => {});

	// Signing in and managing the account happen in a dialog on this page:
	// Walk never navigates away, so the pad stays connected.
	renderAccount("off");
	const accountChanged = async () => {
		if (await checkAccount()) syncNow();
		else renderAccount("off");
	};
	await accountChanged();
	document.addEventListener("visibilitychange", () => {
		if (document.visibilityState !== "visible") return;
		if (signedIn()) syncNow();
		else accountChanged();
	});

	// Back online: catch up.
	window.addEventListener("online", () => syncNow());

	// Installed, Walk opens and runs the pad without internet (sw.js).
	navigator.serviceWorker?.register("/app/sw.js", { scope: "/app/" }).catch((error) => console.warn("Walk: offline support unavailable", error));

	// Leaving or reloading this page drops the Bluetooth connection.
	window.addEventListener("beforeunload", (event) => {
		if (pad.connected) event.preventDefault();
	});
	setInterval(syncNow, 10 * 60 * 1000);
	registerAgentTools(agentSurface).catch((error) => console.warn("Walk: agent tools unavailable", error));
}

init();
