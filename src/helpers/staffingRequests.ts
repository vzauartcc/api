import { getRedis } from './redis.js';

export const MAX_PENDING_STAFFING_REQUESTS = 3;

export const staffingPendingKey = (cid: number) => `staffing-requests:pending:${cid}`;

export const staffingOwnerKey = (requestId: string) => `staffing-requests:owner:${requestId}`;

export const RESERVE_STAFFING_SLOT_SCRIPT = `
local count = redis.call('SCARD', KEYS[1])
if count >= tonumber(ARGV[3]) then return 0 end
redis.call('SADD', KEYS[1], ARGV[1])
redis.call('SET', KEYS[2], ARGV[2])
return 1
`;

const RELEASE_STAFFING_SLOT_SCRIPT = `
local owner = redis.call('GET', KEYS[1])
if not owner then return 0 end
redis.call('SREM', 'staffing-requests:pending:' .. owner, ARGV[1])
redis.call('DEL', KEYS[1])
return 1
`;

export async function releaseStaffingRequestSlot(requestId: string) {
	const redis = getRedis();
	if (!redis) return;

	await redis.eval(RELEASE_STAFFING_SLOT_SCRIPT, 1, staffingOwnerKey(requestId), requestId);
}

export async function releaseStaffingSlotsForCid(cid: number) {
	const redis = getRedis();
	if (!redis) return;

	const key = staffingPendingKey(cid);
	const requestIds = await redis.smembers(key);

	if (requestIds.length > 0) {
		await redis.del(...requestIds.map((requestId) => staffingOwnerKey(requestId)));
	}

	await redis.del(key);
}
