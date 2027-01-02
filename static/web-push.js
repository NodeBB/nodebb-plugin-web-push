
'use strict';

/**
 * Sets the number on the app icon (Badging API: installed web apps, including iOS/iPadOS home-screen
 * apps, where it is the only way to show that notifications were read, see library.js).
 */
async function webPushSetBadge(count) {
	if (typeof count !== 'number' || !self.navigator || !self.navigator.setAppBadge) {
		return;
	}
	try {
		await (count > 0 ? self.navigator.setAppBadge(count) : self.navigator.clearAppBadge());
	} catch (e) {
		// not allowed or not supported here – nothing to do
	}
}

/**
 * Closes the notifications currently shown on this device that are no longer unread
 * on the forum (e.g. they were read on another device), keeping `exceptTag` open.
 *
 * Runs when a new push arrives and when an open forum page asks for it (see public/lib/main.js).
 * It never sends a push by itself. On iOS/iPadOS closing has no effect (see library.js), but the
 * same request also brings the unread count for the app icon badge.
 */
async function webPushCloseReadNotifications(exceptTag) {
	if (!self.registration.getNotifications) {
		return;
	}

	// Only notifications created by this plugin carry a tag and a target url. Even with none shown
	// the count is fetched: core sets the app icon badge only when the count changes while a page is
	// open, so a badge left from an earlier push (e.g. "1" after the notification was read on another
	// device, or its banner was swiped away on iOS) would otherwise stay until the next push.
	const shown = (await self.registration.getNotifications())
		.filter(n => n.tag && n.tag !== exceptTag && n.data && n.data.url);

	let tags;
	let count;
	try {
		const res = await fetch(new URL('api/v3/plugins/web-push/unread-tags', self.registration.scope), {
			credentials: 'same-origin',
			cache: 'no-store',
			headers: { accept: 'application/json' },
		});
		if (!res.ok) {
			return; // e.g. logged out or offline – leave everything as is
		}
		({ tags, count } = (await res.json()).response || {});
	} catch (e) {
		return;
	}
	await webPushSetBadge(count);
	if (!Array.isArray(tags)) {
		return;
	}

	const unread = new Set(tags.map(String));
	shown.forEach((notification) => {
		if (!unread.has(String(notification.tag))) {
			notification.close();
		}
	});
}

// Register event listener for the 'push' event.
self.addEventListener('push', (event) => {
	// Keep the service worker alive until the notification is created.
	const { title, body, tag, data, unread } = event.data.json();

	if (title && body) {
		const { icon } = data;
		delete data.icon;
		const { badge } = data;
		delete data.badge;

		event.waitUntil(Promise.all([
			self.registration.showNotification(title, { body, tag, data, icon, badge })
				.then(() => webPushCloseReadNotifications(tag).catch(() => {})),
			webPushSetBadge(unread),
		]));
	} else if (tag) {
		event.waitUntil(
			self.registration.getNotifications({ tag }).then((notifications) => {
				notifications.forEach((notification) => {
					notification.close();
				});
			})
		);
	}
});

// An open forum page asks us to sync (after navigation, when it becomes visible,
// or when the unread notification count changes)
self.addEventListener('message', (event) => {
	if (event.data && event.data.action === 'web-push:sync') {
		event.waitUntil(webPushCloseReadNotifications().catch(() => {}));
	}
});

// The page a tapped notification should open, when an existing window is focused. iOS/iPadOS
// suspends a home-screen app in the background: the message sent to it is dropped, and the
// service worker itself is stopped right after the click, so the url is kept in Cache Storage,
// which the page reads when it becomes visible again (public/lib/main.js).
const WEB_PUSH_PENDING_CACHE = 'web-push-pending';
const WEB_PUSH_PENDING_KEY = '/__web-push-pending';

async function webPushSetPending(url, id) {
	try {
		const cache = await caches.open(WEB_PUSH_PENDING_CACHE);
		await cache.put(WEB_PUSH_PENDING_KEY, new Response(JSON.stringify({ url, id, at: Date.now() }), {
			headers: { 'content-type': 'application/json' },
		}));
	} catch (e) {
		// no Cache Storage – postMessage / openWindow still run
	}
}

async function webPushClearPending() {
	try {
		const cache = await caches.open(WEB_PUSH_PENDING_CACHE);
		await cache.delete(WEB_PUSH_PENDING_KEY);
	} catch (e) {
		// ignore
	}
}

self.addEventListener('notificationclick', (event) => {
	event.notification.close();
	let target = null;
	if (event.notification.data && event.notification.data.url) {
		try {
			target = new URL(event.notification.data.url, self.registration.scope);
		} catch (e) {
			target = null;
		}
	}
	if (!target) {
		return;
	}

	const targetHref = target.href;
	const targetUrl = target.pathname + target.search + target.hash;
	const clickId = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;

	// Write to Cache Storage in parallel (never block openWindow/focus on Cache Storage,
	// because iOS WebKit requires fresh user activation from notificationclick).
	const savePending = webPushSetPending(targetUrl, clickId);

	const openTarget = (async () => {
		const clientList = await self.clients.matchAll({
			type: 'window',
			includeUncontrolled: true,
		});
		const ua = (self.navigator && self.navigator.userAgent) || '';
		const isIOS = /iPhone|iPad|iPod/.test(ua);
		const own = clientList.find((c) => {
			try {
				return new URL(c.url).hostname === target.hostname;
			} catch (e) {
				return false;
			}
		});

		if (isIOS) {
			if (own) {
				// 1. Message immediately (handles foreground / still-awake window right away).
				try {
					own.postMessage({ action: 'web-push:open', url: targetUrl, id: clickId });
				} catch (e) { /* ignore */ }

				// 2. Focus first (catching WebKit's "WindowClient focus failed" when waking/killed).
				let focused = false;
				if ('focus' in own) {
					try {
						await own.focus();
						focused = true;
					} catch (e) { /* fall through to openWindow */ }
				}

				// 3. If focus failed, fall back to openWindow(full URL); otherwise try navigate(full URL).
				if (!focused && self.clients.openWindow) {
					try {
						const opened = await self.clients.openWindow(targetHref);
						if (opened && new URL(opened.url).pathname !== '/' && target.pathname !== '/') {
							await savePending;
							await webPushClearPending();
						}
					} catch (e) { /* pending cache in main.js still navigates */ }
					return;
				}
				if ('navigate' in own) {
					try {
						const prevUrl = own.url;
						const navigated = await own.navigate(targetHref);
						if (navigated && navigated.url && navigated.url !== prevUrl && new URL(navigated.url).pathname !== '/') {
							await savePending;
							await webPushClearPending();
						}
					} catch (e) { /* pending cache / postMessage in main.js navigates */ }
				}
				return;
			}

			// App was closed: openWindow immediately with full absolute URL.
			if (self.clients.openWindow) {
				try {
					const opened = await self.clients.openWindow(targetHref);
					if (opened && new URL(opened.url).pathname !== '/' && target.pathname !== '/') {
						await savePending;
						await webPushClearPending();
					}
				} catch (e) { /* pending cache is picked up on launch */ }
			}
			return;
		}

		// Desktop / Android
		if (own && 'focus' in own) {
			own.postMessage({ action: 'web-push:open', url: targetUrl, id: clickId });
			return own.focus();
		}
		if (self.clients.openWindow) {
			return self.clients.openWindow(targetHref);
		}
	})();

	event.waitUntil(Promise.all([savePending, openTarget]));
});
