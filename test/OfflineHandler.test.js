import {afterEach, beforeEach, describe, expect, it, vi} from "vitest";
import {DocumentUpdater} from "../src/DocumentUpdater.es6";
import {UpdateTargetRegistry} from "../src/UpdateTargetRegistry.es6";
import {FocusStateManager} from "../src/FocusStateManager.es6";
import {DomPath} from "../src/DomPath.es6";
import {DirectiveRegistry} from "../src/DirectiveRegistry.es6";
import {OfflineHandler} from "../src/OfflineHandler.es6";

let updater;
let sut;
beforeEach(() => {
	document.body.innerHTML = "";
	updater = {
		applyUpdateTargets: vi.fn(),
		findMatchingElement: vi.fn((element, incoming) => element.id
			? incoming.getElementById(element.id)
			: DomPath.findInDocument(incoming, DomPath.getXPathForElement(element, document))),
	};
	sut = new OfflineHandler(updater);
	sut.scope = new URL("https://example.com/site/");
	sut.config = {maxPages: 2, maxResources: 5};
});
afterEach(() => {
	window.removeEventListener("online", sut.updateNetworkStatus);
	window.removeEventListener("offline", sut.updateNetworkStatus);
	window.removeEventListener("pageshow", sut.updateNetworkStatus);
	document.removeEventListener("flux:after-render", sut.updateNetworkStatus);
	delete document.documentElement.dataset.fluxNetworkStatus;
	vi.unstubAllGlobals();
});

describe("OfflineHandler", () => {
	it("only updates explicitly marked matching ids", () => {
		document.body.innerHTML = '<h1 id="title">Old title</h1><span id="likes" data-flux="refresh">2</span><span data-flux="refresh">unkeyed</span>';
		sut.refresh('<html><head></head><body><h1 id="title">New title</h1><span id="likes" data-flux="refresh">3</span></body></html>');
		expect(updater.applyUpdateTargets).toHaveBeenCalledOnce();
		expect(updater.applyUpdateTargets.mock.calls[0][1][0].id).toBe("likes");
		expect(document.querySelector("h1").textContent).toBe("Old title");
	});
	it("ignores unchanged, removed or unmarked incoming regions", () => {
		document.body.innerHTML = '<span id="likes" data-flux="refresh">2</span><span id="removed" data-flux="refresh">1</span>';
		sut.refresh('<span id="likes" data-flux="refresh">2</span>');
		sut.refresh('<span id="likes">3</span>');
		expect(updater.applyUpdateTargets).not.toHaveBeenCalled();
	});
	it("crawls bounded same-origin pages and their CSS assets", async () => {
		vi.stubGlobal("location", {href: "https://example.com/site/"});
		sut.request = vi.fn(async (worker, message) => {
			if(message.url.endsWith("style.css")) return {url: message.url, css: 'a{background:url("image.png")}'};
			if(message.url.endsWith("image.png")) return {};
			return {url: message.url, html: '<a href="/site/second">Next</a><a href="/site/third">Limit</a><a href="https://other.test/">External</a><a href="/site/?action=delete">Query</a><a href="/site/ignore" data-flux-offline-ignore>Ignore</a><link rel="stylesheet" href="style.css">'};
		});
		await sut.spider({});
		expect(sut.request.mock.calls.map(call => call[1].url)).toEqual([
			"https://example.com/site/", "https://example.com/site/second", "https://example.com/site/style.css", "https://example.com/site/image.png",
		]);
	});
});

it("discards a live result when navigation starts while it is in flight", async () => {
	vi.useFakeTimers();
	try {
		vi.stubGlobal("location", {href: "https://example.com/site/"});
		sut.config = {refreshDelay: 10, updates: "refresh"};
		sut.registration = Promise.resolve({active: {}});
		let resolveCheck;
		sut.request = vi.fn(() => new Promise(resolve => { resolveCheck = resolve; }));
		sut.refresh = vi.fn();
		sut.schedule();
		await vi.advanceTimersByTimeAsync(10);
		sut.pause();
		resolveCheck({url: "https://example.com/site/", html: "stale response"});
		await vi.advanceTimersByTimeAsync(1);
		expect(sut.refresh).not.toHaveBeenCalled();
		expect(sut.request).toHaveBeenCalledOnce();
	}
	finally { vi.useRealTimers(); }
});


it("matches marked elements by XPath when no id is present", () => {
	document.body.innerHTML = '<main><span>Unmarked</span><span data-flux="update refresh">2</span></main>';
	sut.refresh('<main><span>New ordinary text</span><span data-flux="update refresh">3</span></main>');
	expect(updater.applyUpdateTargets).toHaveBeenCalledOnce();
	expect(updater.applyUpdateTargets.mock.calls[0][1][0]).toBe(document.querySelectorAll("span")[1]);
});

it("combines offline-ready and refresh with existing commands", () => {
	const handlers = {offline: vi.fn(), cssProperties: vi.fn(), refresh: vi.fn(), updateOuter: vi.fn()};
	const registry = new DirectiveRegistry(handlers);
	const root = document.createElement("html");
	root.dataset.flux = "offline-ready flux-scroll";
	registry.initElement(root);
	const region = document.createElement("output");
	region.dataset.flux = "update refresh";
	registry.initElement(region);
	for(const handler of Object.values(handlers)) {
		expect(handler).toHaveBeenCalledOnce();
	}
	expect(DirectiveRegistry.DEFINITIONS.offline).toBeUndefined();
});

it.each([true, false])("sets initial browser network status without requiring service workers: %s", online => {
	vi.stubGlobal("navigator", {onLine: online});
	sut.init(document.documentElement);
	expect(document.documentElement.dataset.fluxNetworkStatus).toBe(online ? "online" : "offline");
});

it("tracks network events and restores the status after rendering and page restoration", () => {
	const browser = {onLine: true};
	vi.stubGlobal("navigator", browser);
	sut.init(document.documentElement);
	browser.onLine = false;
	window.dispatchEvent(new Event("offline"));
	expect(document.documentElement.dataset.fluxNetworkStatus).toBe("offline");
	delete document.documentElement.dataset.fluxNetworkStatus;
	document.dispatchEvent(new CustomEvent("flux:after-render"));
	expect(document.documentElement.dataset.fluxNetworkStatus).toBe("offline");
	browser.onLine = true;
	window.dispatchEvent(new Event("online"));
	expect(document.documentElement.dataset.fluxNetworkStatus).toBe("online");
	delete document.documentElement.dataset.fluxNetworkStatus;
	window.dispatchEvent(new Event("pageshow"));
	expect(document.documentElement.dataset.fluxNetworkStatus).toBe("online");
});


it("resolves sibling XPath positions before moving response elements", () => {
	sut.documentUpdater = new DocumentUpdater(new UpdateTargetRegistry(), new FocusStateManager());
	document.body.innerHTML = '<main><output id="first" data-flux="refresh">1</output><output data-flux="refresh">2</output><output data-flux="refresh">3</output></main>';
	sut.refresh('<main><output id="first" data-flux="refresh">10</output><output data-flux="refresh">20</output><output data-flux="refresh">30</output></main>');
	expect([...document.querySelectorAll("output")].map(element => element.textContent)).toEqual(["10", "20", "30"]);
});
