import { createHash, randomBytes, randomUUID } from 'node:crypto';
import type { Redis } from 'ioredis';

export type OAuthFlow = 'vatsim' | 'discord';

interface OAuthState {
	flow: OAuthFlow;
	verifier: string;
	cid: number | null;
	browserId: string | null;
}

export const OAUTH_STATE_TTL_SECONDS = 600;

export const OAUTH_BROWSER_COOKIE = 'oauth_browser';

// Atomic read-and-delete, so a `state` can never be redeemed twice. Uses a script rather than
// `GETDEL` so it works on any Redis version.
const CONSUME_STATE_SCRIPT = `
local value = redis.call('GET', KEYS[1])
if value then
	redis.call('DEL', KEYS[1])
end
return value
`;

function stateKey(state: string) {
	return `oauth:state:${state}`;
}

export function createCodeVerifier(): string {
	return randomBytes(32).toString('base64url');
}

export function codeChallengeFor(verifier: string): string {
	return createHash('sha256').update(verifier).digest('base64url');
}

export function isOAuthState(state: unknown): state is string {
	return typeof state === 'string' && state.length > 0 && state.length <= 128;
}

export interface IssuedOAuthState {
	state: string;
	codeChallenge: string;
	codeChallengeMethod: 'S256';
}

export async function issueOAuthState(
	redis: Redis,
	options: { flow: OAuthFlow; cid?: number; browserId?: string },
): Promise<IssuedOAuthState> {
	const state = randomUUID();
	const verifier = createCodeVerifier();

	const record: OAuthState = {
		flow: options.flow,
		verifier,
		cid: options.cid ?? null,
		browserId: options.browserId ?? null,
	};

	await redis.set(stateKey(state), JSON.stringify(record), 'EX', OAUTH_STATE_TTL_SECONDS);

	return { state, codeChallenge: codeChallengeFor(verifier), codeChallengeMethod: 'S256' };
}

function parseState(raw: string, flow: OAuthFlow): OAuthState | null {
	try {
		const record = JSON.parse(raw) as OAuthState;

		return record.flow === flow ? record : null;
	} catch {
		return null;
	}
}

// Returns null when the state is missing, unknown, expired, already used, or for another flow.
export async function consumeOAuthState(
	redis: Redis,
	state: unknown,
	flow: OAuthFlow,
): Promise<OAuthState | null> {
	if (!isOAuthState(state)) {
		return null;
	}

	const raw = await redis.eval(CONSUME_STATE_SCRIPT, 1, stateKey(state));

	if (typeof raw !== 'string') {
		return null;
	}

	return parseState(raw, flow);
}

export async function peekOAuthState(
	redis: Redis,
	state: unknown,
	flow: OAuthFlow,
): Promise<OAuthState | null> {
	if (!isOAuthState(state)) {
		return null;
	}

	const raw = await redis.get(stateKey(state));

	if (typeof raw !== 'string') {
		return null;
	}

	return parseState(raw, flow);
}
