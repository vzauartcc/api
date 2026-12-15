import { Redis } from 'ioredis';

let redis: Redis | null = null;

export function setRedis(client: Redis) {
	redis = client;
}

export function getRedis(): Redis | null {
	return redis;
}

let cache: Redis | null = null;

export function setCache(client: Redis) {
	cache = client;
}

export function getCache(): Redis | null {
	return cache;
}

interface RedisConnectionDetails {
	username: string;
	password: string;
	host: string;
	port: number;
}

export function parseRedisConnectionString(connectionString: string): RedisConnectionDetails {
	try {
		// 1. Create a URL object. The Node.js URL class handles standard URI parsing.
		const url = new URL(connectionString);

		// 2. Extract components from the URL object
		const username = url.username || '';
		const password = url.password || '';
		const host = url.hostname || '';

		// The default Redis port is 6379, but we rely on the URL object to parse
		// the specified port, or return null if not explicitly set and not the default.
		// url.port returns a string, so convert it to a number.
		let port: number | null = 6379;
		if (url.port) {
			port = parseInt(url.port, 10);
		} else if (url.protocol === 'redis:' || url.protocol === 'rediss:') {
			// Set the default port if it's a redis/redisS protocol and no port is specified.
			// Although not strictly necessary as clients often default it, this provides clarity.
			port = url.protocol === 'rediss:' ? 6380 : 6379; // RedisS often defaults to 6380 for SSL
		}

		return {
			username,
			password,
			host,
			port,
		};
	} catch (error) {
		console.error('Error parsing Redis connection string:', error);
		return {
			username: '',
			password: '',
			host: '',
			port: 6379,
		};
	}
}

const SCAN_COUNT = 1000;
const DEL_CHUNK = 500;

export async function scanKeys(client: Redis, pattern: string): Promise<string[]> {
	const keys: string[] = [];
	let cursor = '0';

	do {
		const [next, batch] = await client.scan(cursor, 'MATCH', pattern, 'COUNT', SCAN_COUNT);
		cursor = next;
		keys.push(...batch);
	} while (cursor !== '0');

	return keys;
}

export async function deleteByPattern(client: Redis, pattern: string): Promise<number> {
	const keys = await scanKeys(client, pattern);
	let deleted = 0;

	for (let i = 0; i < keys.length; i += DEL_CHUNK) {
		deleted += await client.del(...keys.slice(i, i + DEL_CHUNK));
	}

	return deleted;
}

export async function clearCacheKeys() {
	if (!cache) return;

	try {
		const count = await deleteByPattern(cache, 'cache-mongoose:*');

		if (count > 0) {
			console.log('Deleted', count, 'old cache entries.');
		}
	} catch (err) {
		console.error('Failed to clear all cache entries', err);
	}
}

// ts-cache-mongoose's `clear(key)` ignores its argument and flushes the whole cache database.
export async function clearCacheKey(key: string) {
	if (!cache) return;

	try {
		const count = await cache.del(`cache-mongoose:${key}`);

		if (count > 0) {
			console.log(`Cleared cache entry "${key}"`);
		}
	} catch (err) {
		console.error(`Failed to clear cache entry "${key}"`, err);
	}
}

export async function clearCachePrefix(prefix: string) {
	if (!cache) return;

	try {
		const count = await deleteByPattern(cache, `cache-mongoose:${prefix}*`);

		if (count > 0) {
			console.log(`Cleared ${count} cache entires for "${prefix}"`);
		}
	} catch (err) {
		console.error(`Failed to clear cache entries for "${prefix}"`, err);
	}
}

const channelRefs = new Map<string, number>();
let sharedSubscriber: Redis | null = null;

// A subscribed client cannot run normal commands, so SSE clients share this dedicated connection.
export function getSubscriber(): Redis {
	if (!sharedSubscriber) {
		sharedSubscriber = new Redis(
			`${process.env['REDIS_URI']}?family=4&connectionName=sse-subscriber`,
		);
		sharedSubscriber.on('error', (err) => console.error('[Redis Subscriber]', err));
	}

	return sharedSubscriber;
}

export async function subscribeChannel(channel: string): Promise<void> {
	channelRefs.set(channel, (channelRefs.get(channel) ?? 0) + 1);

	await getSubscriber().subscribe(channel);
}

export async function unsubscribeChannel(channel: string): Promise<void> {
	const refs = (channelRefs.get(channel) ?? 1) - 1;

	if (refs > 0) {
		channelRefs.set(channel, refs);
		return;
	}

	channelRefs.delete(channel);
	await getSubscriber().unsubscribe(channel);
}
