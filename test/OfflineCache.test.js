import {beforeEach, describe, expect, it, vi} from "vitest";
import {OfflineCache} from "../src/OfflineCache.es6";

let values;
let cache;
let storage;
let fetcher;
let sut;
beforeEach(() => {
	values = new Map();
	cache = {
		match: vi.fn(async key => values.get(typeof key === "string" ? key : key.url)?.clone()),
		put: vi.fn(async (key, response) => { values.set(key, response.clone()); }),
	};
	storage = {open: vi.fn(async () => cache)};
	fetcher = vi.fn();
	sut = new OfflineCache("https://example.com/site/", "/site/offline-bundle.json", storage, fetcher);
});
const snapshot = (entries, generatedAt = Date.now() - 10000) => new Response(JSON.stringify({version: "build-1", generatedAt, entries}));
const entry = (url, text = "snapshot") => ({url, body: btoa(text), contentType: "text/html"});

describe("OfflineCache", () => {
	it.each(["https://other.test/site/", "/elsewhere", "/site/?delete=1", "/site/api/user", "/site/logout", "/site/offline-bundle.json", "/site/flux-sw.js"])("excludes %s", url => {
		expect(sut.url(url)).toBeNull();
	});
	it("keeps distinct redirect paths and strips fragments", () => {
		expect(sut.url("/site/page/#part")).toBe("https://example.com/site/page/");
		expect(sut.url("/site/page")).toBe("https://example.com/site/page");
	});
	it("fetches discovery resources live and stores their content", async () => {
		fetcher.mockImplementation(async () => new Response("<html>live</html>", {headers: {"Content-Type": "text/html"}}));
		await sut.resource("/site/");
		expect((await sut.resource("/site/")).html).toBe("<html>live</html>");
		expect(fetcher).toHaveBeenCalledTimes(2);
	});
	it("bypasses a cached document for live checks and saves the next visit", async () => {
		await sut.write("https://example.com/site/", new Response("old", {headers: {"Content-Type": "text/html"}}));
		fetcher.mockResolvedValue(new Response("new", {headers: {"Content-Type": "text/html"}}));
		expect((await sut.resource("/site/")).html).toBe("new");
		expect(await values.get("https://example.com/site/").text()).toBe("new");
		expect(fetcher.mock.calls[0][1].cache).toBe("no-store");
	});
	it.each(["private", "no-store"])("does not store %s responses", async policy => {
		fetcher.mockResolvedValue(new Response("secret", {headers: {"Cache-Control": policy, "Content-Type": "text/html"}}));
		expect(await sut.resource("/site/")).toEqual({});
		expect(values.size).toBe(0);
	});
	it("keeps HTTP failures and cross-origin redirects out of storage", async () => {
		fetcher.mockResolvedValueOnce(new Response("failure", {status: 500}));
		await sut.resource("/site/");
		const redirected = new Response("external");
		Object.defineProperty(redirected, "url", {value: "https://other.test/"});
		fetcher.mockResolvedValueOnce(redirected);
		await sut.resource("/site/");
		expect(values.size).toBe(0);
	});
	it("imports binary bodies and redirect aliases", async () => {
		fetcher.mockResolvedValue(snapshot([entry("/site/", "\x00\xff"), {url: "/site/old", redirect: "/site/"}]));
		expect(await sut.bundle()).toEqual({imported: true});
		expect([...new Uint8Array(await values.get("https://example.com/site/").arrayBuffer())]).toEqual([0, 255]);
		expect(values.get("https://example.com/site/old").headers.get("Location")).toBe("https://example.com/site/");
	});
	it("rejects malformed bundles before writing any entry", async () => {
		fetcher.mockResolvedValue(snapshot([entry("/site/"), entry("https://other.test/site/")]));
		expect(await sut.bundle()).toEqual({imported: false});
		expect(values.size).toBe(0);
	});
	it("preserves newer live data when an older bundle arrives", async () => {
		await sut.write("https://example.com/site/", new Response("live"));
		fetcher.mockResolvedValue(snapshot([entry("/site/")]));
		await sut.bundle();
		expect(await values.get("https://example.com/site/").text()).toBe("live");
	});
	it("shares a bundle import between tabs and retries failures", async () => {
		fetcher.mockRejectedValueOnce(new Error("offline"));
		expect(await sut.bundle()).toEqual({imported: false});
		fetcher.mockResolvedValue(snapshot([entry("/site/")]));
		const results = await Promise.all([sut.bundle(), sut.bundle()]);
		expect(results).toEqual([{imported: true}, {imported: true}]);
		expect(fetcher).toHaveBeenCalledTimes(2);
	});
});

it("does not download a successful archive again until its interval expires", async () => {
	fetcher.mockImplementation(async () => snapshot([entry("/site/")]));
	await sut.bundle();
	await sut.bundle();
	expect(fetcher).toHaveBeenCalledOnce();
	sut.archiveInterval = 0;
	await sut.bundle();
	expect(fetcher).toHaveBeenCalledTimes(2);
});

it("rejects redirect cycles before they can break offline navigation", async () => {
	fetcher.mockResolvedValue(snapshot([{url: "/site/a", redirect: "/site/b"}, {url: "/site/b", redirect: "/site/a"}]));
	expect(await sut.bundle()).toEqual({imported: false});
	expect(values.size).toBe(0);
});

it("does not record completion when a cache write fails", async () => {
	fetcher.mockImplementation(async () => snapshot([entry("/site/")]));
	cache.put.mockRejectedValueOnce(new Error("quota exceeded"));
	expect(await sut.bundle()).toEqual({imported: false});
	expect(values.has(sut.marker)).toBe(false);
	expect(await sut.bundle()).toEqual({imported: true});
});

it("imports a newly configured archive without waiting for the old archive interval", async () => {
	fetcher.mockImplementation(async () => snapshot([entry("/site/")]));
	await sut.bundle();
	sut.archive = new URL("https://example.com/site/next-bundle.json");
	await sut.bundle();
	expect(fetcher).toHaveBeenCalledTimes(2);
});
