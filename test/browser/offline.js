// Real Cache Storage, service worker, and network-disconnected navigation checks.
// Run: node test/browser/offline.js (requires PHP and Chromium).
import assert from "node:assert/strict";
import {spawn} from "node:child_process";
import {mkdtemp, rm} from "node:fs/promises";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {createServer} from "node:net";

const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
async function freePort() {
	const server = createServer();
	await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
	const port = server.address().port;
	await new Promise(resolve => server.close(resolve));
	return port;
}
async function until(check, description) {
	const deadline = Date.now() + 15000;
	while(Date.now() < deadline) {
		try { if(await check()) return; }
		catch { /* Chrome or the page is still starting. */ }
		await delay(100);
	}
	throw new Error(`Timed out: ${description}`);
}
const appPort = await freePort();
const chromePort = await freePort();
const profile = await mkdtemp(join(tmpdir(), "flux-offline-"));
const app = spawn("php", ["-S", `127.0.0.1:${appPort}`, "-t", process.cwd()], {stdio: "ignore"});
const chrome = spawn(process.env.CHROME_BIN || "chromium", ["--headless", "--no-sandbox", "--disable-gpu", `--user-data-dir=${profile}`, `--remote-debugging-port=${chromePort}`, "about:blank"], {stdio: "ignore"});
let socket;
const diagnostics = [];
try {
	await until(async () => (await fetch(`http://127.0.0.1:${chromePort}/json/list`)).ok, "Chrome startup");
	const targets = await (await fetch(`http://127.0.0.1:${chromePort}/json/list`)).json();
	socket = new WebSocket(targets.find(target => target.type === "page").webSocketDebuggerUrl);
	await new Promise(resolve => socket.addEventListener("open", resolve, {once: true}));
	let sequence = 0;
	const pending = new Map();
	socket.addEventListener("message", event => {
		const message = JSON.parse(event.data);
		if(message.method === "Log.entryAdded" && message.params.entry.level === "error") diagnostics.push(message.params.entry.text);
		if(message.method === "Runtime.consoleAPICalled" && message.params.type === "warning") diagnostics.push(message.params.args.map(arg => arg.value || arg.description));
		if(message.id) {
			const request = pending.get(message.id);
			pending.delete(message.id);
			if(message.error) request.reject(new Error(JSON.stringify(message.error)));
			else request.resolve(message.result);
		}
	});
	const send = (method, params = {}) => new Promise((resolve, reject) => {
		const id = ++sequence;
		pending.set(id, {resolve, reject});
		socket.send(JSON.stringify({id, method, params}));
	});
	const evaluate = async expression => {
		const response = await send("Runtime.evaluate", {expression, awaitPromise: true, returnByValue: true});
		if(response.exceptionDetails) throw new Error(JSON.stringify(response.exceptionDetails));
		return response.result.value;
	};
	const origin = `http://127.0.0.1:${appPort}`;
	const root = `${origin}/test/fixtures/offline/`;
	const cacheName = `flux-offline-v1:${root}`;
	const cached = path => evaluate(`caches.open(${JSON.stringify(cacheName)}).then(c => c.match(${JSON.stringify(root + path)})).then(Boolean)`);
	await send("Network.enable");
	await send("Runtime.enable");
	await send("Log.enable");
	await send("Page.navigate", {url: root + "index.php"});
	await until(() => evaluate('Boolean(document.querySelector("#likes"))'), "first page");
	await until(() => evaluate('document.documentElement.dataset.fluxNetworkStatus === "online"'), "initial network-status attribute");
	const original = await evaluate('document.querySelector("#likes").textContent');
	await until(() => cached("second.php"), "crawler fallback");
	await until(() => cached("pixel.svg"), "CSS asset discovery");
	assert.equal(await cached("private.php"), false, "private responses must not be stored");
	assert.equal(await evaluate('document.querySelector("#likes").textContent'), original, "default mode leaves current page unchanged");
	assert.notEqual(await evaluate(`caches.open(${JSON.stringify(cacheName)}).then(c => c.match(${JSON.stringify(root + "index.php")})).then(r => r.text()).then(t => new DOMParser().parseFromString(t, "text/html").querySelector("#likes").textContent)`), original, "live check updates next visit");

	// Start a new visit with crucial-region updates enabled.
	await evaluate(`document.cookie = "flux-refresh=1; path=/"; Promise.all([navigator.serviceWorker.getRegistrations().then(rs => Promise.all(rs.map(r => r.unregister()))), caches.delete(${JSON.stringify(cacheName)})])`);
	await send("Page.reload");
	await until(() => evaluate('document.documentElement.dataset.fluxOfflineUpdates === "refresh" && Boolean(document.querySelector("#likes"))'), "refresh mode page");
	const positionalOriginal = await evaluate('document.querySelector(".positional").textContent');
	const refreshedOriginal = await evaluate('document.querySelector("#likes").textContent');
	const ordinary = await evaluate('document.querySelector("#ordinary").textContent');
	await evaluate('document.querySelector("#draft").value = "unsaved draft"; document.querySelector("#draft").focus()');
	await until(() => evaluate(`document.querySelector("#likes")?.textContent !== ${JSON.stringify(refreshedOriginal)}`), "live crucial region update");
	await until(() => evaluate(`document.querySelector(".positional")?.textContent !== ${JSON.stringify(positionalOriginal)}`), "XPath refresh with combined commands");
	assert.equal(await evaluate('document.querySelector("#ordinary").textContent'), ordinary, "unmarked content stays unchanged");
	assert.equal(await evaluate('document.querySelector("#draft").value'), "unsaved draft");
	assert.equal(await evaluate('document.activeElement.id'), "draft");
	await until(() => cached("pixel.svg"), "refresh mode crawl completion");

	// This bundle-only document has no incoming links, proving archive import.
	await evaluate(`document.cookie = "flux-archive=1; path=/"; Promise.all([navigator.serviceWorker.getRegistrations().then(rs => Promise.all(rs.map(r => r.unregister()))), caches.delete(${JSON.stringify(cacheName)})])`);
	await send("Page.reload");
	await until(() => cached("bundle-only.php"), "archive import");
	assert.equal(await cached("private.php"), false, "archive only contains its declared public entries");
	// The bundle also contains the pages and assets needed by offline navigation.

	// Disable the actual server as well as the page network: worker fetches cannot succeed.
	app.kill("SIGTERM");
	await new Promise(resolve => app.once("exit", resolve));
	await send("Network.emulateNetworkConditions", {offline: true, latency: 0, downloadThroughput: 0, uploadThroughput: 0});
	await until(() => evaluate('document.documentElement.dataset.fluxNetworkStatus === "offline"'), "offline network-status attribute");
	await evaluate('document.querySelector("a").click()');
	await until(() => evaluate('document.querySelector("h1")?.textContent === "Second offline page"'), "offline Flux navigation");
	await send("Page.reload");
	await until(() => evaluate('document.querySelector("#flux-style") !== null && document.querySelector("h1")?.textContent === "Second offline page"'), "offline full reload with script and stylesheet");
	assert.equal(await evaluate("document.documentElement.dataset.fluxNetworkStatus"), "offline");
	await send("Network.emulateNetworkConditions", {offline: false, latency: 0, downloadThroughput: -1, uploadThroughput: -1});
	await until(() => evaluate('document.documentElement.dataset.fluxNetworkStatus === "online"'), "online network-status attribute");
	console.log("Passed: crawler, CSS assets, private exclusion, both refresh modes, XPath matching, combined commands, archive import, offline navigation, full reload and network status.");
}
catch(error) {
	console.error("Browser diagnostics:", diagnostics);
	throw error;
}
finally {
	socket?.close();
	app.kill("SIGTERM");
	chrome.kill("SIGTERM");
	await delay(250);
	await rm(profile, {recursive: true, force: true, maxRetries: 3});
}
