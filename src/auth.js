// HTTP Basic Auth for CalDAV
// Checks D1 users table first, falls back to env vars

import { DAV_HEADERS } from './xml';
import { verifyPassword } from './users';

// PBKDF2 verification (100k iterations) costs several ms of CPU per call and
// CalDAV clients send Basic credentials on *every* request, which is critical
// on the Workers Free plan's 10 ms CPU budget. Workers isolates are reused
// across requests, so verified credentials are cached in module scope.
//
// Cache entries are keyed by sha256(username + '\n' + password) AND bound to
// the stored password hash: after a password change the stored hash differs,
// the entry no longer matches, and verification is redone — so old
// credentials are rejected immediately, with no stale window.
const AUTH_CACHE_TTL_MS = 5 * 60_000; // memory hygiene only, not a security window
const AUTH_CACHE_MAX_ENTRIES = 1000;
const authCache = new Map(); // key -> { expires, hash, username }

async function sha256Hex(text) {
	const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
	return Array.from(new Uint8Array(digest)).map((b) => b.toString(16).padStart(2, '0')).join('');
}

// Returns { username } on success, null on failure
export async function authenticate(request, env) {
	const authHeader = request.headers.get('Authorization');
	if (!authHeader || !authHeader.startsWith('Basic ')) {
		// If env vars are not set either, allow open access
		if (!env.AUTH_USERNAME && !env.AUTH_PASSWORD) return { username: 'anonymous' };
		return null;
	}

	const encoded = authHeader.substring(6);
	let username, password;
	try {
		const decoded = atob(encoded);
		const colonIdx = decoded.indexOf(':');
		if (colonIdx === -1) return null;
		username = decoded.substring(0, colonIdx);
		password = decoded.substring(colonIdx + 1);
	} catch {
		return null;
	}

	// 1) Try D1 users table
	const key = await sha256Hex(username + '\n' + password);
	let user = null;
	try {
		user = await env.CALDAV_DB.prepare('SELECT username, password_hash FROM users WHERE username = ?')
			.bind(username).first();
	} catch (e) {
		// D1 query failed, fall through to env vars
	}
	if (user) {
		const cached = authCache.get(key);
		if (cached && cached.expires > Date.now() && cached.hash === user.password_hash) {
			return { username: user.username };
		}
		if (await verifyPassword(password, user.password_hash)) {
			if (authCache.size >= AUTH_CACHE_MAX_ENTRIES) authCache.clear();
			authCache.set(key, {
				expires: Date.now() + AUTH_CACHE_TTL_MS,
				hash: user.password_hash,
				username: user.username,
			});
			return { username: user.username };
		}
	}

	// 2) Fall back to env vars (backwards compatibility; cheap string compare, not cached)
	if (env.AUTH_USERNAME && env.AUTH_PASSWORD) {
		if (username === env.AUTH_USERNAME && password === env.AUTH_PASSWORD) {
			return { username };
		}
	}

	return null;
}

export function authChallengeResponse() {
	return new Response('Unauthorized', {
		status: 401,
		headers: {
			'WWW-Authenticate': 'Basic realm="CalDAV"',
			...DAV_HEADERS,
		},
	});
}
