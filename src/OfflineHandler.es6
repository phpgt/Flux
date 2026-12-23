import {DirectiveParser} from "./DirectiveParser.es6";

/** Registers the site worker and coordinates delayed checks and public-site discovery. */
export class OfflineHandler {
	constructor(documentUpdater, logger = console) {
		this.documentUpdater = documentUpdater;
		this.logger = logger;
		this.generation = 0;
	}

	init = element => {
		if(element !== document.documentElement) {
			throw new TypeError("The offline-ready directive belongs on html.");
		}
		if(!this.networkStatusStarted) {
			this.networkStatusStarted = true;
			this.updateNetworkStatus();
			window.addEventListener("online", this.updateNetworkStatus);
			window.addEventListener("offline", this.updateNetworkStatus);
			window.addEventListener("pageshow", this.updateNetworkStatus);
			document.addEventListener("flux:after-render", this.updateNetworkStatus);
		}

		if(this.started || !globalThis.isSecureContext || !navigator.serviceWorker) {
			return;
		}

		this.started = true;
		const data = element.dataset;
		const number = (name, fallback, minimum) => {
			const value = Number(data[name]);
			return data[name] !== undefined && Number.isInteger(value) && value >= minimum ? value : fallback;
		};
		this.config = {
			delay: number("fluxOfflineDelay", 2000, 0),
			archiveInterval: number("fluxOfflineArchiveInterval", 3600000, 0),
			refreshDelay: number("fluxOfflineRefreshDelay", 2000, 0),
			maxPages: number("fluxOfflineMaxPages", 200, 1),
			maxResources: number("fluxOfflineMaxResources", 1000, 1),
			updates: data.fluxOfflineUpdates === "refresh" ? "refresh" : "next-visit",
		};
		this.scope = new URL(data.fluxOfflineScope || "/", location.origin);
		const worker = new URL(data.fluxOfflineWorker || "/flux-sw.js", location.origin);
		const archive = new URL(data.fluxOfflineArchive || "offline-bundle.json", this.scope);
		if(this.scope.origin !== location.origin || worker.origin !== location.origin || archive.origin !== location.origin
			|| !this.scope.pathname.endsWith("/") || !location.pathname.startsWith(this.scope.pathname)) {
			this.logger.warn("Flux offline requires same-origin URLs and a scope ending in / containing this page.");
			return;
		}
		worker.searchParams.set("archive", archive.href);
		worker.searchParams.set("archiveInterval", String(this.config.archiveInterval));
		this.registration = (async () => {
			const existing = await navigator.serviceWorker.getRegistration(this.scope.href);
			if(navigator.onLine === false && existing?.active && new URL(existing.active.scriptURL).pathname === worker.pathname) {
				return existing;
			}
			return navigator.serviceWorker.register(worker.href, {scope: this.scope.href, updateViaCache: "none"});
		})();
		// Attach rejection handling immediately, even while waiting for window.load.
		this.registration.catch(error => this.logger.warn("Flux offline registration failed", error));
		document.addEventListener("flux:before-request", event => {
			// Forms and recurring live polling must always reach the server.
			if(event.detail.historyState?.action !== "clickLink") {
				event.detail.requestOptions.cache = "no-store";
			}
			if(event.detail.historyState?.purpose !== "live") {
				this.pause();
			}
		});
		document.addEventListener("flux:after-render", event => {
			const pollingOnly = event.detail?.updates?.length && event.detail.updates.every(update => update.type.startsWith("live-"));
			if(!this.refreshing && !pollingOnly) {
				this.schedule();
			}
		});
		window.addEventListener("online", this.schedule);
		window.addEventListener("pagehide", this.pause);
		if(document.readyState === "complete") {
			this.schedule();
		}
		else {
			window.addEventListener("load", this.schedule, {once: true});
		}
	}

	updateNetworkStatus = () => {
		document.documentElement.dataset.fluxNetworkStatus = navigator.onLine === false ? "offline" : "online";
	}

	pause = () => {
		this.generation++;
		clearTimeout(this.timer);
	}

	schedule = () => {
		this.pause();
		const generation = this.generation;
		const url = location.href;
		const scheduledAt = Date.now();
		this.timer = setTimeout(async () => {
			try {
				if(navigator.onLine === false) {
					return;
				}
				const registration = await this.registration;
				const worker = registration.installing || registration.waiting || !registration.active
					? await this.waitForWorker(registration)
					: registration.active;
				if(generation !== this.generation) {
					return;
				}
				const result = await this.request(worker, {type: "flux:check", url});
				if(generation !== this.generation || location.href !== url) {
					return;
				}
				if(this.config.updates === "refresh" && result.html && result.url === url.split("#")[0]) {
					this.refresh(result.html);
				}
				if(navigator.connection?.saveData || this.preloading) {
					return;
				}
				this.preloading = true;
				try {
					await new Promise(resolve => setTimeout(resolve, Math.max(0, scheduledAt + this.config.delay - Date.now())));
					const bundle = await this.request(worker, {type: "flux:bundle"});
					if(!bundle.imported) {
						await this.spider(worker);
					}
				}
				finally {
					this.preloading = false;
				}
			}
			catch(error) {
				this.logger.warn("Flux offline background update unavailable", error);
			}
		}, this.config.refreshDelay);
	}

	waitForWorker(registration) {
		return new Promise((resolve, reject) => {
			const worker = registration.installing || registration.waiting;
			if(!worker) {
				reject(new Error("No Flux service worker"));
				return;
			}
			const timeout = setTimeout(() => {
				worker.removeEventListener("statechange", check);
				reject(new Error("Flux worker activation timed out"));
			}, 30000);
			const check = () => {
				if(worker.state !== "activated" && worker.state !== "redundant") {
					return;
				}
				clearTimeout(timeout);
				worker.removeEventListener("statechange", check);
				if(worker.state === "activated") {
					resolve(worker);
				}
				else {
					reject(new Error("Flux worker installation failed"));
				}
			};
			worker.addEventListener("statechange", check);
			check();
		});
	}

	request(worker, message) {
		return new Promise((resolve, reject) => {
			const channel = new MessageChannel();
			const timeout = setTimeout(() => {
				channel.port1.close();
				reject(new Error("Flux worker request timed out"));
			}, 120000);
			channel.port1.onmessage = event => {
				clearTimeout(timeout);
				channel.port1.close();
				if(event.data.error) {
					reject(new Error(event.data.error));
				}
				else {
					resolve(event.data);
				}
			};
			try {
				worker.postMessage(message, [channel.port2]);
			}
			catch(error) {
				clearTimeout(timeout);
				channel.port1.close();
				reject(error);
			}
		});
	}

	refresh(html) {
		const incoming = new DOMParser().parseFromString(html, "text/html");
		const elements = [];
		this.refreshing = true;
		try {
			for(const element of document.querySelectorAll("[data-flux]")) {
				if(!element.isConnected || !DirectiveParser.has(element, "refresh")) {
					continue;
				}
				const replacement = this.documentUpdater.findMatchingElement(element, incoming);
				if(!replacement || !DirectiveParser.has(replacement, "refresh") || element.outerHTML === replacement.outerHTML) {
					continue;
				}
				elements.push(element);
			}
			if(elements.length) {
				this.documentUpdater.applyUpdateTargets("outer", elements, incoming);
			}
		}
		finally {
			this.refreshing = false;
		}
	}

	async spider(worker) {
		const queue = [];
		const seen = new Set();
		let pages = 0;
		const enqueue = (value, base, page = false) => {
			try {
				const url = new URL(value, base);
				url.hash = "";
				if(url.origin !== this.scope.origin || !url.pathname.startsWith(this.scope.pathname) || url.search
					|| seen.has(url.href) || seen.size >= this.config.maxResources || (page && pages >= this.config.maxPages)) {
					return;
				}
				seen.add(url.href);
				if(page) {
					pages++;
				}
				queue.push(url.href);
			}
			catch { /* Invalid and non-HTTP links are not crawl targets. */ }
		};
		enqueue(location.href, location.href, true);
		while(queue.length && navigator.onLine !== false && !navigator.connection?.saveData) {
			const url = queue.shift();
			let result;
			try {
				result = await this.request(worker, {type: "flux:resource", url});
			}
			catch {
				continue;
			}
			const base = result.url || url;
			const css = result.css || "";
			if(result.html) {
				const page = new DOMParser().parseFromString(result.html, "text/html");
				let documentBase = base;
				try {
					documentBase = new URL(page.querySelector("base[href]")?.getAttribute("href") || base, base).href;
				}
				catch { /* Use the response URL if the base is invalid. */ }
				for(const link of page.querySelectorAll("a[href]:not([download]):not([data-flux-offline-ignore])")) {
					if(!link.rel.split(/\s+/).includes("nofollow")) {
						enqueue(link.getAttribute("href"), documentBase, true);
					}
				}
				for(const asset of page.querySelectorAll('script[src], img[src], source[src], video[src], audio[src], video[poster], link[rel~="stylesheet"][href], link[rel~="icon"][href]')) {
					for(const attribute of ["src", "href", "poster"]) {
						if(asset.hasAttribute(attribute)) {
							enqueue(asset.getAttribute(attribute), documentBase);
						}
					}
				}
				for(const image of page.querySelectorAll("[srcset]")) {
					for(const candidate of image.getAttribute("srcset").split(",")) {
						enqueue(candidate.trim().split(/\s+/)[0], documentBase);
					}
				}
				for(const style of page.querySelectorAll("style, [style]")) {
					for(const match of (style.getAttribute("style") || style.textContent).matchAll(/url\(\s*["']?([^"')\s]+)["']?\s*\)/g)) {
						enqueue(match[1], documentBase);
					}
				}
			}
			if(css) {
				for(const match of css.matchAll(/url\(\s*["']?([^"')\s]+)["']?\s*\)|@import\s+["']([^"']+)["']/g)) {
					enqueue(match[1] || match[2], base);
				}
			}
		}
	}
}
