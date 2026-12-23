/** Cache policy shared by the worker's foreground requests and background imports. */
export class OfflineCache {
	constructor(scope, archive, storage = caches, fetcher = globalThis.fetch.bind(globalThis), archiveInterval = 3600000) {
		this.scope = new URL(scope);
		this.archive = new URL(archive, scope);
		this.storage = storage;
		this.fetcher = fetcher;
		this.name = `flux-offline-v1:${this.scope.href}`;
		this.writes = Promise.resolve();
		this.archiveInterval = archiveInterval;
		this.marker = new URL("__flux-offline-bundle", this.scope).href;
	}

	url(value) {
		try {
			const url = new URL(value, this.scope);
			url.hash = "";
			if(url.origin !== this.scope.origin || !url.pathname.startsWith(this.scope.pathname)
				|| url.search || url.username || url.password || url.href === this.archive.href || url.href === this.marker
				|| /\/(api|search|login|logout|signout)(\/|$)/i.test(url.pathname)
				|| /\/(flux-sw|sw|service-worker)\.js$/i.test(url.pathname)) {
				return null;
			}
			return url.href;
		}
		catch {
			return null;
		}
	}

	cacheable(response) {
		return response.ok && response.status === 200 && response.type !== "opaque"
			&& !/no-store|private/i.test(response.headers.get("Cache-Control") || "")
			&& response.headers.get("Vary") !== "*";
	}

	write(url, response, generatedAt = null) {
		const operation = this.writes.catch(() => {}).then(async () => {
			const cache = await this.storage.open(this.name);
			const previous = await cache.match(url);
			if(generatedAt !== null && previous) {
				const cachedAt = Number(previous.headers.get("X-Flux-Cached-At"));
				if(previous.status === 302 || cachedAt >= generatedAt) {
					return;
				}
			}
			if(response.status !== 302) {
				const headers = new Headers(response.headers);
				headers.delete("Content-Encoding");
				headers.delete("Content-Length");
				headers.set("X-Flux-Cached-At", String(generatedAt ?? Date.now()));
				response = new Response(response.body, {status: response.status, headers});
			}
			await cache.put(url, response);
		});
		this.writes = operation;
		return operation;
	}

	async store(url, response) {
		const destination = response.url ? this.url(response.url) : url;
		if(!destination || !this.cacheable(response)) {
			return false;
		}
		await this.write(destination, response.clone());
		if(destination !== url) {
			await this.write(url, Response.redirect(destination, 302));
		}
		return true;
	}

	async resource(value) {
		const url = this.url(value);
		if(!url) {
			return {};
		}

		const response = await this.fetcher(url, {credentials: "same-origin", cache: "no-store", signal: AbortSignal.timeout(30000)});
		if(!await this.store(url, response)) {
			return {};
		}

		const type = response.headers.get("Content-Type") || "";
		const result = {url: response.url || url};
		if(type.includes("text/html")) {
			result.html = await response.text();
		}
		if(type.includes("text/css")) {
			result.css = await response.text();
		}
		return result;
	}

	async bundle() {
		if(this.importing) {
			return this.importing;
		}
		this.importing = this.importBundle().finally(() => {
			this.importing = null;
		});
		return this.importing;
	}

	async importBundle() {
		try {
			const cache = await this.storage.open(this.name);
			const marker = await cache.match(this.marker);
			if(marker) {
				const previous = await marker.json();
				if(previous.archive === this.archive.href && Date.now() - previous.checkedAt < this.archiveInterval) {
					return {imported: true};
				}
			}
			const response = await this.fetcher(this.archive.href, {credentials: "same-origin", cache: "no-store", signal: AbortSignal.timeout(60000)});
			if(!this.cacheable(response) || (response.url && new URL(response.url).origin !== this.scope.origin)) {
				return {imported: false};
			}
			const bundle = await response.json();
			if(typeof bundle.version !== "string" || !Number.isFinite(bundle.generatedAt) || bundle.generatedAt <= 0
				|| bundle.generatedAt > Date.now() || !Array.isArray(bundle.entries) || !bundle.entries.length
				|| bundle.entries.length > 10000) {
				return {imported: false};
			}
			const entries = [];
			const seen = new Set();
			// Validate and decode everything before the first write.
			for(const entry of bundle.entries) {
				const url = typeof entry.url === "string" && this.url(entry.url);
				if(!url || seen.has(url)) {
					return {imported: false};
				}
				seen.add(url);
				let content;
				if(entry.redirect) {
					const destination = this.url(entry.redirect);
					if(!destination || destination === url) {
						return {imported: false};
					}
					content = Response.redirect(destination, 302);
				}
				else {
					if(typeof entry.body !== "string" || typeof entry.contentType !== "string") {
						return {imported: false};
					}
					content = new Response(Uint8Array.from(atob(entry.body), character => character.charCodeAt(0)), {
						headers: {"Content-Type": entry.contentType},
					});
				}
				entries.push([url, content]);
			}
			const redirects = new Map(entries.filter(([, content]) => content.status === 302).map(([url, content]) => [url, content.headers.get("Location")]));
			for(const source of redirects.keys()) {
				const visited = new Set();
				let target = source;
				while(redirects.has(target)) {
					if(visited.has(target)) {
						return {imported: false};
					}
					visited.add(target);
					target = redirects.get(target);
				}
			}
			for(const [url, content] of entries) {
				await this.write(url, content, bundle.generatedAt);
			}
			await cache.put(this.marker, new Response(JSON.stringify({checkedAt: Date.now(), version: bundle.version, archive: this.archive.href})));
			return {imported: true};
		}
		catch {
			return {imported: false};
		}
	}
}
