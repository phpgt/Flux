(() => {
  // src/OfflineCache.es6
  var OfflineCache = class {
    constructor(scope2, archive2, storage = caches, fetcher = globalThis.fetch.bind(globalThis), archiveInterval = 36e5) {
      this.scope = new URL(scope2);
      this.archive = new URL(archive2, scope2);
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
        if (url.origin !== this.scope.origin || !url.pathname.startsWith(this.scope.pathname) || url.search || url.username || url.password || url.href === this.archive.href || url.href === this.marker || /\/(api|search|login|logout|signout)(\/|$)/i.test(url.pathname) || /\/(flux-sw|sw|service-worker)\.js$/i.test(url.pathname)) {
          return null;
        }
        return url.href;
      } catch {
        return null;
      }
    }
    cacheable(response) {
      return response.ok && response.status === 200 && response.type !== "opaque" && !/no-store|private/i.test(response.headers.get("Cache-Control") || "") && response.headers.get("Vary") !== "*";
    }
    write(url, response, generatedAt = null) {
      const operation = this.writes.catch(() => {
      }).then(async () => {
        const cache = await this.storage.open(this.name);
        const previous = await cache.match(url);
        if (generatedAt !== null && previous) {
          const cachedAt = Number(previous.headers.get("X-Flux-Cached-At"));
          if (previous.status === 302 || cachedAt >= generatedAt) {
            return;
          }
        }
        if (response.status !== 302) {
          const headers = new Headers(response.headers);
          headers.delete("Content-Encoding");
          headers.delete("Content-Length");
          headers.set("X-Flux-Cached-At", String(generatedAt ?? Date.now()));
          response = new Response(response.body, { status: response.status, headers });
        }
        await cache.put(url, response);
      });
      this.writes = operation;
      return operation;
    }
    async store(url, response) {
      const destination = response.url ? this.url(response.url) : url;
      if (!destination || !this.cacheable(response)) {
        return false;
      }
      await this.write(destination, response.clone());
      if (destination !== url) {
        await this.write(url, Response.redirect(destination, 302));
      }
      return true;
    }
    async resource(value) {
      const url = this.url(value);
      if (!url) {
        return {};
      }
      const response = await this.fetcher(url, { credentials: "same-origin", cache: "no-store", signal: AbortSignal.timeout(3e4) });
      if (!await this.store(url, response)) {
        return {};
      }
      const type = response.headers.get("Content-Type") || "";
      const result = { url: response.url || url };
      if (type.includes("text/html")) {
        result.html = await response.text();
      }
      if (type.includes("text/css")) {
        result.css = await response.text();
      }
      return result;
    }
    async bundle() {
      if (this.importing) {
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
        if (marker) {
          const previous = await marker.json();
          if (previous.archive === this.archive.href && Date.now() - previous.checkedAt < this.archiveInterval) {
            return { imported: true };
          }
        }
        const response = await this.fetcher(this.archive.href, { credentials: "same-origin", cache: "no-store", signal: AbortSignal.timeout(6e4) });
        if (!this.cacheable(response) || response.url && new URL(response.url).origin !== this.scope.origin) {
          return { imported: false };
        }
        const bundle = await response.json();
        if (typeof bundle.version !== "string" || !Number.isFinite(bundle.generatedAt) || bundle.generatedAt <= 0 || bundle.generatedAt > Date.now() || !Array.isArray(bundle.entries) || !bundle.entries.length || bundle.entries.length > 1e4) {
          return { imported: false };
        }
        const entries = [];
        const seen = /* @__PURE__ */ new Set();
        for (const entry of bundle.entries) {
          const url = typeof entry.url === "string" && this.url(entry.url);
          if (!url || seen.has(url)) {
            return { imported: false };
          }
          seen.add(url);
          let content;
          if (entry.redirect) {
            const destination = this.url(entry.redirect);
            if (!destination || destination === url) {
              return { imported: false };
            }
            content = Response.redirect(destination, 302);
          } else {
            if (typeof entry.body !== "string" || typeof entry.contentType !== "string") {
              return { imported: false };
            }
            content = new Response(Uint8Array.from(atob(entry.body), (character) => character.charCodeAt(0)), {
              headers: { "Content-Type": entry.contentType }
            });
          }
          entries.push([url, content]);
        }
        const redirects = new Map(entries.filter(([, content]) => content.status === 302).map(([url, content]) => [url, content.headers.get("Location")]));
        for (const source of redirects.keys()) {
          const visited = /* @__PURE__ */ new Set();
          let target = source;
          while (redirects.has(target)) {
            if (visited.has(target)) {
              return { imported: false };
            }
            visited.add(target);
            target = redirects.get(target);
          }
        }
        for (const [url, content] of entries) {
          await this.write(url, content, bundle.generatedAt);
        }
        await cache.put(this.marker, new Response(JSON.stringify({ checkedAt: Date.now(), version: bundle.version, archive: this.archive.href })));
        return { imported: true };
      } catch {
        return { imported: false };
      }
    }
  };

  // src/offline-worker.es6
  var scope = self.registration.scope;
  var archive = new URL(self.location.href).searchParams.get("archive") || new URL("offline-bundle.json", scope).href;
  var interval = Number(new URL(self.location.href).searchParams.get("archiveInterval") ?? 36e5);
  var offline = new OfflineCache(scope, archive, caches, globalThis.fetch.bind(globalThis), Number.isFinite(interval) && interval >= 0 ? interval : 36e5);
  self.addEventListener("install", (event) => event.waitUntil(self.skipWaiting()));
  self.addEventListener("activate", (event) => event.waitUntil(self.clients.claim()));
  self.addEventListener("fetch", (event) => {
    const request = event.request;
    if (request.method !== "GET" || request.cache === "no-store" || request.headers.has("Range") || request.headers.has("Authorization") || !offline.url(request.url)) {
      return;
    }
    let complete;
    event.waitUntil(new Promise((resolve) => {
      complete = resolve;
    }));
    event.respondWith((async () => {
      try {
        let cache;
        try {
          cache = await caches.open(offline.name);
          const cached = await cache.match(request);
          if (cached) {
            complete();
            return cached;
          }
        } catch {
        }
        const response = await fetch(request);
        offline.store(request.url, response.clone()).catch(() => {
        }).finally(complete);
        return response;
      } catch (error) {
        complete();
        throw error;
      }
    })());
  });
  self.addEventListener("message", (event) => {
    if (!["flux:check", "flux:resource", "flux:bundle"].includes(event.data?.type)) {
      return;
    }
    if (!event.source?.url || !offline.url(event.source.url)) {
      return;
    }
    const work = event.data.type === "flux:bundle" ? offline.bundle() : offline.resource(event.data.url);
    event.waitUntil(work.then((result) => event.ports[0]?.postMessage(result)).catch((error) => event.ports[0]?.postMessage({ error: error.message })));
  });
})();
