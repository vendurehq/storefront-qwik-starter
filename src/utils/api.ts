import { server$ } from '@qwik.dev/router';
import { isBrowser } from '@qwik.dev/core/build';
import { Kind, OperationTypeNode, type DocumentNode } from 'graphql/index';
import { print } from 'graphql/index';
import { AUTH_TOKEN, DEV_API, HEADER_AUTH_TOKEN_KEY, PROD_API } from '~/constants';
import type { Options as RequesterOptions } from '~/graphql-wrapper';
import { getCookie, setCookie } from '.';
import { fetchQuery } from './persisted-query';

// Vendure creates a session in order to answer these, and they are empty without one.
const SESSION_FIELDS = ['activeOrder', 'activeCustomer'];

type ResponseProps<T> = { token: string | null; data: T };
type ExecuteProps<V> = { query: string; variables?: V };
type Options = {
	method: string;
	headers: Record<string, string>;
	body: string;
	isQuery: boolean;
};

const baseUrl = import.meta.env.DEV ? DEV_API : PROD_API;
const shopApi = `${baseUrl}/shop-api`;

export const requester = async <R, V>(
	doc: DocumentNode,
	vars?: V,
	options: RequesterOptions = { token: '', apiUrl: shopApi, channelToken: '' }
): Promise<R> => {
	options.apiUrl = options?.apiUrl ?? shopApi;
	const operations = doc.definitions.flatMap((definition) =>
		definition.kind === Kind.OPERATION_DEFINITION ? [definition] : []
	);
	const isQuery = operations.some(({ operation }) => operation === OperationTypeNode.QUERY);
	const rootFields = operations.flatMap(({ selectionSet }) =>
		selectionSet.selections.flatMap((selection) =>
			selection.kind === Kind.FIELD ? [selection.name.value] : []
		)
	);
	return execute<R, V>({ query: print(doc), variables: vars }, options, isQuery, rootFields);
};

const execute = async <R, V = Record<string, any>>(
	body: ExecuteProps<V>,
	options: RequesterOptions,
	isQuery: boolean,
	rootFields: string[]
): Promise<R> => {
	const requestOptions = {
		method: 'POST',
		headers: createHeaders(),
		body: JSON.stringify(body),
		isQuery,
	};
	if (options.token) {
		requestOptions.headers = {
			'Content-Type': 'application/json',
			Authorization: `Bearer ${options.token ?? ''}`,
		};
	}
	if (options.channelToken) {
		requestOptions.headers['vendure-token'] = options.channelToken;
	}

	if (
		isQuery &&
		!requestOptions.headers.Authorization &&
		rootFields.every((field) => SESSION_FIELDS.includes(field))
	) {
		// An anonymous visitor stays anonymous: asking would hand out a session token.
		return Object.fromEntries(rootFields.map((field) => [field, null])) as R;
	}

	const sentToken = isBrowser ? getCookie(AUTH_TOKEN) : '';
	const response: ResponseProps<R> =
		isBrowser && !import.meta.env.DEV
			? await executeOnTheServer(requestOptions, options.apiUrl!)
			: await executeRequest(requestOptions, options.apiUrl!);

	// DELETE THIS
	// const response: ResponseProps<R> = await executeRequest(requestOptions, options.apiUrl!);

	// Only a mutation starts a session worth keeping.
	if (isBrowser && !isQuery) {
		if (rootFields.includes('logout')) {
			setCookie(AUTH_TOKEN, '', -1);
		} else if (response.token) {
			setCookie(AUTH_TOKEN, response.token, 365);
		}
	} else if (isBrowser && sentToken && response.token !== null) {
		// The server no longer accepts the token. A newer login is left in place.
		if (getCookie(AUTH_TOKEN) === sentToken) {
			setCookie(AUTH_TOKEN, '', -1);
		}
	}

	return response.data;
};

const createHeaders = () => {
	let headers: Record<string, string> = { 'Content-Type': 'application/json' };
	if (isBrowser) {
		const token = getCookie(AUTH_TOKEN);
		// An anonymous request carries no Authorization header, so that HTTP caches can serve it.
		if (token) {
			headers = { ...headers, Authorization: `Bearer ${token}` };
		}
	}
	return headers;
};

const executeOnTheServer = server$(async (options: Options, apiUrl: string) =>
	executeRequest(options, apiUrl)
);

const executeRequest = async (options: Options, apiUrl: string) => {
	const { isQuery, ...init } = options;
	let httpResponse: Response = new Response();
	try {
		if (isQuery) {
			const { query, variables } = JSON.parse(init.body);
			httpResponse = await fetchQuery({ url: apiUrl, query, variables, headers: init.headers });
		} else {
			httpResponse = await fetch(apiUrl, init);
		}
	} catch (error) {
		console.error(`Could not fetch from ${apiUrl}. Reason: ${error}`);
	}
	return await extractTokenAndData(httpResponse, apiUrl);
};

const extractTokenAndData = async (response: Response, apiUrl: string) => {
	if (response.body === null) {
		console.error(`Emtpy request body for a call to ${apiUrl}`);
		return { token: null, data: {} };
	}
	const token = response.headers.get(HEADER_AUTH_TOKEN_KEY);
	const { data, errors } = await response.json();
	if (errors && !data) {
		// e.g. API access related errors, like auth issues.
		throw new Error(errors[0].message);
	}
	return { token, data };
};
