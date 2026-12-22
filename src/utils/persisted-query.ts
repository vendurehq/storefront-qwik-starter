/**
 * Sends queries as GET requests carrying only the SHA-256 of the document (automatic persisted
 * queries), so that HTTP caches can store the responses. A full document is only ever sent as POST.
 */

interface PersistedQueryRequest {
	url: string;
	query: string;
	variables?: unknown;
	headers: Record<string, string>;
}

// Set once a server reports that it has persisted queries disabled.
let persistedQueriesSupported = true;

async function sha256(text: string): Promise<string> {
	const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
	return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, '0')).join('');
}

// The body is read once as text: cloning a response can stall some fetch implementations.
async function send(url: string, init: RequestInit) {
	const response = await fetch(url, init);
	const text = await response.text();
	let body: any;
	try {
		body = JSON.parse(text);
	} catch {
		body = undefined;
	}
	return { response, body };
}

export async function fetchQuery({ url, query, variables, headers }: PersistedQueryRequest) {
	// Keeps the browser from answering a session query from its HTTP cache. Set only in the browser,
	// because some server runtimes reject the option.
	const cacheInit: RequestInit =
		typeof document !== 'undefined' && headers.Authorization ? { cache: 'no-store' } : {};

	const post = async (payload: object) => {
		const { response, body } = await send(url, {
			...cacheInit,
			method: 'POST',
			headers,
			body: JSON.stringify(payload),
		});
		if (!body) {
			throw new Error(`Shop API request failed: ${response.status}`);
		}
		return { ...body, headers: response.headers };
	};

	// Web Crypto is missing from some older runtimes.
	if (!persistedQueriesSupported || !globalThis.crypto?.subtle) {
		return post({ query, variables });
	}

	const extensions = {
		persistedQuery: { version: 1, sha256Hash: await sha256(query) },
	};
	const getUrl = new URL(url);
	getUrl.searchParams.set('variables', JSON.stringify(variables ?? {}));
	getUrl.searchParams.set('extensions', JSON.stringify(extensions));
	const getHeaders = new Headers(headers);
	// Satisfies Apollo Server's CSRF prevention, which rejects a "simple" GET request.
	getHeaders.set('apollo-require-preflight', 'true');

	const { response, body } = await send(getUrl.toString(), {
		...cacheInit,
		method: 'GET',
		headers: getHeaders,
	});
	const code = body?.errors?.[0]?.extensions?.code;

	if (code === 'PERSISTED_QUERY_NOT_FOUND') {
		// The server has not seen this document yet. Posting it with its hash registers it.
		return post({ query, variables, extensions });
	}
	if (code === 'PERSISTED_QUERY_NOT_SUPPORTED') {
		persistedQueriesSupported = false;
		return post({ query, variables });
	}
	// Something between here and the server refuses the GET, for example a URL length limit.
	const refused = !response.ok && response.status < 500 && response.status !== 429;
	if (refused || (response.ok && !body)) {
		return post({ query, variables });
	}
	if (!body) {
		throw new Error(`Shop API request failed: ${response.status}`);
	}
	return { ...body, headers: response.headers };
}
