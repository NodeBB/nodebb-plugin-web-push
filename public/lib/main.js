'use strict';

/**
 * Keeps the push notifications shown on this device in sync with the forum: while a forum
 * page is open, ask the service worker to close notifications that were already read
 * (here or on another device). See `webPushCloseReadNotifications` in static/web-push.js.
 */
(async () => {
	if (!('serviceWorker' in navigator) || !('Notification' in window)) {
		return;
	}

	const [hooks] = await app.require(['hooks']);
	let timer;

	function sync() {
		if (!app.user || !app.user.uid || Notification.permission !== 'granted') {
			return;
		}

		// Debounce: several triggers usually fire together (e.g. ajaxify.end + updateCount)
		clearTimeout(timer);
		timer = setTimeout(async () => {
			try {
				const registration = await navigator.serviceWorker.getRegistration(`${config.relative_path}/`);
				if (registration && registration.active) {
					registration.active.postMessage({ action: 'web-push:sync' });
				}
			} catch (e) {
				// no service worker – nothing to do
			}
		}, 1000);
	}

	// The unread count changes when notifications are read here or on another device
	let listening = false;
	function listen() {
		if (!listening && window.socket) {
			socket.on('event:notifications.updateCount', sync);
			listening = true;
		}
	}

	hooks.on('action:ajaxify.end', () => {
		listen();
		sync();
	});
	document.addEventListener('visibilitychange', () => {
		if (document.visibilityState === 'visible') {
			sync();
			openPending();
		}
	});
	window.addEventListener('focus', openPending);
	window.addEventListener('pageshow', openPending);

	const isIOS = /iPad|iPhone|iPod/.test(navigator.userAgent || '') ||
		(navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
	let lastHandledId = null;

	// A tapped notification opens its page. The service worker sends 'web-push:open' when it focuses
	// this window, and also keeps the url in Cache Storage for a minute: on iOS/iPadOS the message is
	// lost while the app is suspended in the background, so the page looks there as soon as it is
	// visible again. Whichever comes first opens the page and removes the stored url.
	function openUrl(url, id) {
		if (typeof url !== 'string' || !url.startsWith('/')) {
			return;
		}
		if (id && id === lastHandledId) {
			return;
		}
		if (id) {
			lastHandledId = id;
		}
		const here = window.location.pathname + window.location.search + window.location.hash;
		if (url === here) {
			return;
		}
		// On iOS/iPadOS waking from background, ajaxify.go() frequently aborts on a still-waking
		// XHR/socket connection and loses the navigation. A native location.assign() follows
		// /post/:pid and /message/:mid redirects reliably without depending on ajaxify/socket.
		if (!isIOS && typeof ajaxify !== 'undefined' && ajaxify.check && ajaxify.check(url)) {
			ajaxify.go(url);
		} else {
			window.location.assign(url);
		}
	}
	async function takePending() {
		try {
			const cache = await caches.open('web-push-pending');
			const res = await cache.match('/__web-push-pending');
			if (!res) {
				return null;
			}
			await cache.delete('/__web-push-pending');
			const data = await res.json();
			return data && Date.now() - data.at < 60000 ? data : null;
		} catch (e) {
			return null;
		}
	}
	// Each return to foreground starts a fresh polling pass (cancelling any stale slow wait)
	// so the pending URL is picked up immediately even if notificationclick finishes a moment later.
	let pollGen = 0;
	async function openPending() {
		if (document.visibilityState !== 'visible') {
			return;
		}
		const gen = ++pollGen;
		for (const wait of [0, 150, 400, 900, 1800, 3200]) {
			if (wait) {
				// eslint-disable-next-line no-await-in-loop
				await new Promise(resolve => setTimeout(resolve, wait));
			}
			if (gen !== pollGen || document.visibilityState !== 'visible') {
				return;
			}
			// eslint-disable-next-line no-await-in-loop
			const item = await takePending();
			if (item && item.url) {
				openUrl(item.url, item.id);
				return;
			}
		}
	}
	navigator.serviceWorker.addEventListener('message', async (event) => {
		const { action, url, id } = event.data || {};
		if (action === 'web-push:open') {
			await takePending();
			openUrl(url, id);
		}
	});
	openPending();

	// The first page load may have finished before this script was ready
	listen();
	sync();
})();
