import {OfflineCache} from "./OfflineCache.es6";

const scope = self.registration.scope;
const archive = new URL(self.location.href).searchParams.get("archive") || new URL("offline-bundle.json", scope).href;
const interval = Number(new URL(self.location.href).searchParams.get("archiveInterval") ?? 3600000);
const offline = new OfflineCache(scope, archive, caches, globalThis.fetch.bind(globalThis), Number.isFinite(interval) && interval >= 0 ? interval : 3600000);

self.addEventListener("install", event => event.waitUntil(self.skipWaiting()));
self.addEventListener("activate", event => event.waitUntil(self.clients.claim()));

self.addEventListener("fetch", event => {
	const request = event.request;
	if(request.method !== "GET" || request.cache === "no-store" || request.headers.has("Range")
		|| request.headers.has("Authorization") || !offline.url(request.url)) {
		return;
	}

	// Register the lifetime promise synchronously, before responding to the request.
	let complete;
	event.waitUntil(new Promise(resolve => { complete = resolve; }));
	event.respondWith((async () => {
		try {
			let cache;
			try {
				cache = await caches.open(offline.name);
				const cached = await cache.match(request);
				if(cached) {
					complete();
					return cached;
				}
			}
			catch { /* A storage restriction must not break normal navigation. */ }
			const response = await fetch(request);
			offline.store(request.url, response.clone()).catch(() => {}).finally(complete);
			return response;
		}
		catch(error) {
			complete();
			throw error;
		}
	})());
});

self.addEventListener("message", event => {
	if(!["flux:check", "flux:resource", "flux:bundle"].includes(event.data?.type)) {
		return;
	}
	if(!event.source?.url || !offline.url(event.source.url)) {
		return;
	}
	const work = event.data.type === "flux:bundle"
		? offline.bundle()
		: offline.resource(event.data.url);
	event.waitUntil(work.then(result => event.ports[0]?.postMessage(result))
		.catch(error => event.ports[0]?.postMessage({error: error.message})));
});
