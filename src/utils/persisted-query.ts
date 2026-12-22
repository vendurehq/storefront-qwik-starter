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
	// The response is handed on unconsumed, so that the caller treats it like any other.
	const copy = () => new Response(text, { status: response.status, headers: response.headers });
	return { response, body, copy };
}

// Queries for these belong to one visitor's session or order.
const SESSION_QUERY_FIELDS =
	/\b(orderByCode|activeOrder|activeCustomer|eligibleShippingMethods|eligiblePaymentMethods|nextOrderStates)\b/;

/**
 * A request with an auth token is never served from a shared cache, and an order code belongs in a
 * request body rather than a URL.
 */
function isCacheable(query: string, headers: HeadersInit | undefined): boolean {
	return !new Headers(headers).has('authorization') && !SESSION_QUERY_FIELDS.test(query);
}

export async function fetchQuery({ url, query, variables, headers }: PersistedQueryRequest) {
	const post = async (payload: object) => {
		const { copy } = await send(url, {
			method: 'POST',
			headers,
			body: JSON.stringify(payload),
		});
		return copy();
	};

	// Web Crypto is missing from insecure browser contexts and some older runtimes.
	if (!persistedQueriesSupported || !globalThis.crypto?.subtle || !isCacheable(query, headers)) {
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

	const { response, body, copy } = await send(getUrl.toString(), {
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
	return copy();
}
