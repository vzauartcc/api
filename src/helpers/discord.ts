import { DiscordAPIError, REST } from '@discordjs/rest';
import {
	ChannelType,
	GuildScheduledEventEntityType,
	GuildScheduledEventPrivacyLevel,
	Routes,
	type APIChannel,
	type APIGuild,
	type APIGuildCategoryChannel,
	type APIGuildScheduledEvent,
	type APIMessage,
	type APINewsChannel,
	type APIRole,
	type APITextChannel,
	type APIUser,
	type RESTPostAPIChannelMessageJSONBody,
} from 'discord-api-types/v10';
import type { EditDiscordEventPayload } from '../types/Discord.js';

const discord = new REST({
	version: '10',
	userAgentAppendix: 'vZAU ARTCC API Integration',
}).setToken(process.env['DISCORD_TOKEN']!);

async function sendMessage(
	channelId: string,
	message: RESTPostAPIChannelMessageJSONBody,
): Promise<APIMessage> {
	// Ensure there is some content, as Discord requires either 'content', 'embeds', or 'files'.
	// You can add more robust validation here.
	if (!message.content && (!message.embeds || message.embeds.length === 0)) {
		throw new Error("Message must contain 'content' or at least one 'embed'.");
	}

	try {
		const response = (await discord.post(Routes.channelMessages(channelId), {
			body: message,
		})) as APIMessage;

		console.log(`Message successfully sent to channel ${channelId}`);
		return response;
	} catch (err) {
		// Detailed error logging for debugging API issues
		if (err instanceof DiscordAPIError) {
			console.error(
				`Failed to send message to channel ${channelId}. Discord API Error:`,
				err.message,
			);
			throw new Error(`Discord API responded with status ${err.status}`);
		}

		console.error(`An unknown error occurred while sending message:`, err);
		throw err;
	}
}

async function getCurrentUser(accessToken: string): Promise<APIUser> {
	try {
		const oauth = new REST({ version: '10', authPrefix: 'Bearer' }).setToken(accessToken);
		return (await oauth.get(Routes.user('@me'))) as APIUser;
	} catch (err) {
		if (err instanceof DiscordAPIError) {
			console.error(`Failed to get current discord user. Discord API Error:`, err.message);
			throw new Error(`Discord API responded with status ${err.status}`);
		}

		console.error(`An unknown error occurred while getting current discord user:`, err);
		throw err;
	}
}

async function getAllTextChannels(guildId: string) {
	try {
		const channels = (await discord.get(Routes.guildChannels(guildId))) as APIChannel[];

		const categories = channels.filter(
			(c): c is APIGuildCategoryChannel => c.type === ChannelType.GuildCategory,
		);

		const textChannels = channels.filter(
			(c): c is APITextChannel | APINewsChannel =>
				c.type === ChannelType.GuildText || c.type === ChannelType.GuildAnnouncement,
		);

		const categoryMap = new Map(categories.map((cat) => [cat.id, cat.name]));

		return textChannels.map((channel) => ({
			id: channel.id,
			name: channel.name,
			topic: channel.topic ?? null,
			parent: channel.parent_id ?? null,
			parentName: categoryMap.get(channel.parent_id ?? '') ?? 'No Category',
			lastMessage: channel.last_message_id ?? null,
		}));
	} catch (err) {
		if (err instanceof DiscordAPIError) {
			console.error(`Failed to get all text channels. Discord API Error:`, err.message);
			throw new Error(`Discord API responded with status ${err.status}`);
		}

		console.error(`An unknown error occurred while getting all text channels:`, err);
		throw err;
	}
}

async function getAllRoles(guildId: string): Promise<APIRole[]> {
	try {
		return (await discord.get(Routes.guildRoles(guildId))) as APIRole[];
	} catch (err) {
		if (err instanceof DiscordAPIError) {
			console.error(`Failed to get all guild roles. Discord API Error:`, err.message);
			throw new Error(`Discord API responded with status ${err.status}`);
		}

		console.error(`An unknown error occurred while getting all text channels:`, err);
		throw err;
	}
}

async function getMessageContent(channelId: string, messageId: string): Promise<APIMessage> {
	try {
		return (await discord.get(Routes.channelMessage(channelId, messageId))) as APIMessage;
	} catch (err) {
		if (err instanceof DiscordAPIError) {
			console.error(`Failed to get all text channels. Discord API Error:`, err.message);
			throw new Error(`Discord API responded with status ${err.status}`);
		}

		console.error(`An unknown error occurred while getting all text channels:`, err);
		throw err;
	}
}

async function getAllMessages(channelId: string): Promise<APIMessage[]> {
	try {
		return (await discord.get(Routes.channelMessages(channelId), {
			query: new URLSearchParams({ limit: '100' }),
		})) as APIMessage[];
	} catch (err) {
		if (err instanceof DiscordAPIError) {
			console.error(`Failed to get all text channels. Discord API Error:`, err.message);
			throw new Error(`Discord API responded with status ${err.status}`);
		}

		console.error(`An unknown error occurred while getting all text channels:`, err);
		throw err;
	}
}

async function getAllGuilds(): Promise<APIGuild[]> {
	try {
		return (await discord.get(Routes.userGuilds())) as APIGuild[];
	} catch (err) {
		if (err instanceof DiscordAPIError) {
			console.error(`Failed to get all text channels. Discord API Error:`, err.message);
			throw new Error(`Discord API responded with status ${err.status}`);
		}
		console.error(`An unknown error occurred while getting all text channels:`, err);
		throw err;
	}
}

// Discord's own limits. The API stores longer event descriptions and truncates on the way out.
export const DISCORD_EVENT_NAME_MAX = 100;
export const DISCORD_DESCRIPTION_MAX = 1000;

async function createEvent(
	name: string,
	description: string,
	startTime: Date,
	imageUrl?: string,
	endTime?: Date,
): Promise<APIGuildScheduledEvent> {
	try {
		if (!name || name.length > DISCORD_EVENT_NAME_MAX) {
			throw new RangeError(`Event name must contain 1 to ${DISCORD_EVENT_NAME_MAX} characters`);
		}

		if (Number.isNaN(startTime.getTime())) {
			throw new TypeError('Invalid start time');
		}
		if (startTime.getTime() <= Date.now()) {
			throw new RangeError('Event start time must be in the future');
		}

		if (endTime) {
			if (Number.isNaN(endTime.getTime())) {
				throw new TypeError('Invalid end time');
			}

			if (endTime.getTime() <= startTime.getTime()) {
				throw new RangeError('Event end time must be after event start time');
			}
		}

		return (await discord.post(Routes.guildScheduledEvents('485491681903247361'), {
			body: {
				name: name.trim(),
				description: description.trim().slice(0, DISCORD_DESCRIPTION_MAX) || '',
				channel_id: '523250298681294868',
				scheduled_start_time: startTime.toISOString(),
				scheduled_end_time: endTime?.toISOString(),
				privacy_level: GuildScheduledEventPrivacyLevel.GuildOnly,
				entity_type: GuildScheduledEventEntityType.Voice,
				image: await imageUrlToDataUri(imageUrl),
			},
		})) as APIGuildScheduledEvent;
	} catch (err) {
		if (err instanceof DiscordAPIError) {
			console.error(`Failed to create discord event. Discord API Error:`, err.message);
			throw new Error(`Discord API responded with status ${err.status}`);
		}
		console.error(`An unknown error occurred while creating discord event:`, err);
		throw err;
	}
}

async function editEvent(
	eventId: string,
	options: EditDiscordEventPayload,
): Promise<APIGuildScheduledEvent> {
	try {
		if (
			options.name !== undefined &&
			(!options.name.trim() || options.name.length > DISCORD_EVENT_NAME_MAX)
		) {
			throw new RangeError(`Event name must contain 1 to ${DISCORD_EVENT_NAME_MAX} characters`);
		}

		if (options.startTime !== undefined) {
			if (!(options.startTime instanceof Date) || Number.isNaN(options.startTime.getTime())) {
				throw new TypeError('Invalid start time');
			}
			if (options.startTime.getTime() <= Date.now()) {
				throw new RangeError('Event start time must be in the future');
			}
		}

		if (options.endTime !== undefined) {
			if (!(options.endTime instanceof Date) || Number.isNaN(options.endTime.getTime())) {
				throw new TypeError('Invalid end time');
			}

			if (
				options.startTime !== undefined &&
				options.startTime instanceof Date &&
				options.endTime.getTime() <= options.startTime.getTime()
			) {
				throw new RangeError('Event end time must be after event start time');
			}
		}

		const payload = {
			...(options.name !== undefined && { name: options.name.trim() }),
			...(options.description !== undefined && {
				description: options.description.slice(0, DISCORD_DESCRIPTION_MAX),
			}),
			...(options.startTime !== undefined && {
				scheduled_start_time: options.startTime.toISOString(),
			}),
			...(options.endTime !== undefined && { scheduled_end_time: options.endTime.toISOString() }),
			...(options.image !== undefined && { image: await imageUrlToDataUri(options.image) }),
		};

		return (await discord.patch(Routes.guildScheduledEvent('485491681903247361', eventId), {
			body: payload,
		})) as APIGuildScheduledEvent;
	} catch (err) {
		if (err instanceof DiscordAPIError) {
			console.error(`Failed to edit discord event. Discord API Error:`, err.message);
			throw new Error(`Discord API responded with status ${err.status}`);
		}
		console.error(`An unknown error occurred while editing discord event:`, err);
		throw err;
	}
}

async function deleteEvent(eventId: string) {
	try {
		return await discord.delete(Routes.guildScheduledEvent('485491681903247361', eventId));
	} catch (err) {
		if (err instanceof DiscordAPIError) {
			console.error(`Failed to delete discord event. Discord API Error:`, err.message);
			throw new Error(`Discord API responded with status ${err.status}`);
		}
		console.error(`An unknown error occurred while deleting discord event:`, err);
		throw err;
	}
}

const SUPPORTED_IMAGE_TYPES = ['image/png', 'image/jpeg', 'image/gif'];
const MAX_IMAGE_BYTES = 8 * 1024 * 1024;
const IMAGE_FETCH_TIMEOUT_MS = 5000;
const PNG_MAGIC = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

function parseAllowedImageUrl(url: string): URL {
	let parsed: URL;
	try {
		parsed = new URL(url);
	} catch {
		throw new Error('Invalid image URL');
	}

	if (parsed.protocol !== 'https:') {
		throw new Error('Image URL must use HTTPS');
	}

	const origin = process.env['S3_ORIGIN_ENDPOINT'];
	if (!origin) {
		throw new Error('S3 origin is not configured');
	}

	let allowed: URL;
	try {
		allowed = new URL(origin);
	} catch {
		throw new Error('S3 origin is not a valid URL');
	}

	if (parsed.origin !== allowed.origin) {
		throw new Error('Image URL host is not allowed');
	}

	return parsed;
}

function hasExpectedMagicBytes(buffer: Buffer, contentType: string): boolean {
	switch (contentType) {
		case 'image/png':
			return (
				buffer.length >= PNG_MAGIC.length && buffer.subarray(0, PNG_MAGIC.length).equals(PNG_MAGIC)
			);
		case 'image/jpeg':
			return buffer.length >= 3 && buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff;
		case 'image/gif': {
			const header = buffer.subarray(0, 6).toString('ascii');
			return header === 'GIF87a' || header === 'GIF89a';
		}
		default:
			return false;
	}
}

async function imageUrlToDataUri(url?: string): Promise<string> {
	if (!url) {
		return '';
	}

	const response = await fetch(parseAllowedImageUrl(url), {
		signal: AbortSignal.timeout(IMAGE_FETCH_TIMEOUT_MS),
		redirect: 'error',
	});

	if (!response.ok) {
		throw new Error('Failed to fetch image');
	}

	const contentType = response.headers.get('content-type')?.split(';')[0]?.trim();

	if (!contentType || !SUPPORTED_IMAGE_TYPES.includes(contentType)) {
		throw new Error('Unsupported media type');
	}

	const declaredLength = Number(response.headers.get('content-length'));
	if (Number.isFinite(declaredLength) && declaredLength > MAX_IMAGE_BYTES) {
		throw new Error('Image exceeds maximum size');
	}

	const reader = response.body?.getReader();
	if (!reader) {
		throw new Error('Image response has no body');
	}

	const chunks: Buffer[] = [];
	let total = 0;

	for (;;) {
		const { done, value } = await reader.read();
		if (done) {
			break;
		}

		total += value.byteLength;
		if (total > MAX_IMAGE_BYTES) {
			await reader.cancel();
			throw new Error('Image exceeds maximum size');
		}

		chunks.push(Buffer.from(value));
	}

	const buffer = Buffer.concat(chunks);
	if (!hasExpectedMagicBytes(buffer, contentType)) {
		throw new Error('Invalid image content');
	}

	return `data:${contentType};base64,${buffer.toString('base64')}`;
}

export default {
	sendMessage,
	getCurrentUser,
	getAllTextChannels,
	getAllRoles,
	getMessageContent,
	getAllMessages,
	getAllGuilds,
	createEvent,
	editEvent,
	deleteEvent,
};
