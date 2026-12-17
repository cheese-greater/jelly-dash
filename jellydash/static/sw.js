/* jellydash service worker: caches the app shell so the installed app opens instantly, and even
   when the NAS is unreachable (it then shows DISCONNECTED). API calls always go to the network. */

const CACHE_NAME = 'jellydash-__VERSION__';
/* ROOT is wherever this worker was registered from: '/' on the NAS directly, '/jellydash/' behind a path. */
const ROOT = new URL('./', self.location).pathname;
const SHELL = ['', 'static/style.css', 'static/app.js', 'manifest.webmanifest', 'static/icon-192.png', 'static/icon-512.png']
	.map((name) => ROOT + name);

self.addEventListener('install', (event) => {
	event.waitUntil(
		caches.open(CACHE_NAME).then((cache) => cache.addAll(SHELL)).then(() => self.skipWaiting())
	);
});

self.addEventListener('activate', (event) => {
	event.waitUntil(
		caches.keys()
			.then((keys) => Promise.all(keys.filter((key) => key !== CACHE_NAME).map((key) => caches.delete(key))))
			.then(() => self.clients.claim())
	);
});

/* Only the dashboard's own files are handled; anything else on this origin (another app served
   under its own path behind the same reverse proxy) goes straight to the network. */
function isShellRequest(url) {
	return SHELL.includes(url.pathname) || url.pathname.startsWith(ROOT + 'static/');
}

/* Cache first, refreshed in the background: the shell paints from the cache at once instead of
   waiting on the network (seconds over a waking WireGuard tunnel, the whole connection timeout when
   the NAS is down). A deploy therefore shows on the launch after the one that fetched it. */
self.addEventListener('fetch', (event) => {
	const url = new URL(event.request.url);
	if (event.request.method !== 'GET' || url.origin !== self.location.origin || !isShellRequest(url)) {
		return;
	}
	event.respondWith(caches.open(CACHE_NAME).then(async (cache) => {
		const cached = await cache.match(event.request)
			|| (event.request.mode === 'navigate' && url.pathname === ROOT ? await cache.match(ROOT) : undefined);
		const refresh = fetch(event.request).then((response) => {
			if (response.ok) cache.put(event.request, response.clone());
			return response;
		});
		if (cached) {
			event.waitUntil(refresh.catch(() => undefined));
			return cached;
		}
		return refresh;
	}));
});
