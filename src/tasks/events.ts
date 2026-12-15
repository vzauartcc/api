import { clearCachePrefix } from '../helpers/redis.js';
import EventModel from '../models/event.js';

export async function closeEventSignups() {
	await EventModel.updateMany(
		{ eventEnd: { $lt: new Date() }, open: true },
		{ $set: { open: false } },
	).exec();
	await clearCachePrefix('event');
}
