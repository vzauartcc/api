import { Router, type NextFunction, type Request, type Response } from 'express';
import discord from '../../helpers/discord.js';
import { throwBadRequestException, throwForbiddenException } from '../../helpers/errors.js';
import { clearCacheKey } from '../../helpers/redis.js';
import zau from '../../helpers/zau.js';
import { isManagement, isSeniorStaff, userOrInternalJwt } from '../../middleware/auth.js';
import { jwtInternalAuth } from '../../middleware/internalAuth.js';
import getUser, { requireUser } from '../../middleware/user.js';
import { ControllerHoursModel } from '../../models/controllerHours.js';
import { DiscordConfigModel } from '../../models/discordConfig.js';
import { ACTION_TYPE, DossierModel } from '../../models/dossier.js';
import { UserModel } from '../../models/user.js';
import status from '../../types/status.js';

const router = Router();

const UPDATABLE_CONFIG_FIELDS = [
	'repostChannels',
	'managedRoles',
	'ironMic',
	'onlineControllers',
	'cleanupChannels',
	'reminderChannels',
] as const;

type UpdatableConfigField = (typeof UPDATABLE_CONFIG_FIELDS)[number];

const isObject = (value: unknown): value is Record<string, unknown> =>
	typeof value === 'object' && value !== null && !Array.isArray(value);

const isUpdatableMessage = (value: unknown): boolean =>
	isObject(value) &&
	typeof value['channelId'] === 'string' &&
	typeof value['messageId'] === 'string';

const isManagedRoleList = (value: unknown): boolean =>
	Array.isArray(value) &&
	value.every(
		(role) =>
			isObject(role) && typeof role['key'] === 'string' && typeof role['roleId'] === 'string',
	);

const CONFIG_FIELD_VALIDATORS: Record<UpdatableConfigField, (value: unknown) => boolean> = {
	repostChannels: isObject,
	managedRoles: isManagedRoleList,
	ironMic: isUpdatableMessage,
	onlineControllers: isUpdatableMessage,
	cleanupChannels: isObject,
	reminderChannels: isObject,
};

router.get('/users', jwtInternalAuth, async (_req: Request, res: Response, next: NextFunction) => {
	try {
		const users = await UserModel.find({ discordInfo: { $ne: null } })
			.select('fname lname cid discord roleCodes certCodes oi rating member vis homeFacility')
			.exec();

		return res.status(status.OK).json(users);
	} catch (e) {
		return next(e);
	}
});

router.get(
	'/user/:id',
	jwtInternalAuth,
	async (req: Request, res: Response, next: NextFunction) => {
		try {
			const { id } = req.params;
			if (!id || Array.isArray(id) || id.trim() === '') {
				throwBadRequestException('Invalid request');
			}

			const user = await UserModel.findOne({ discord: id })
				.select('fname lname cid discord roleCodes certCodes oi rating member vis homeFacility')
				.exec();

			if (!user) {
				throwBadRequestException('User not found');
			}

			return res.status(status.OK).json(user);
		} catch (e) {
			return next(e);
		}
	},
);

router.get(
	'/ironmic',
	jwtInternalAuth,
	async (_req: Request, res: Response, next: NextFunction) => {
		try {
			const results = await ControllerHoursModel.aggregate([
				{
					$match: {
						$and: [
							{
								timeStart: { $gte: zau.activity.period.startOfCurrent },
							},
							{ timeStart: { $lt: zau.activity.period.endOfCurrent } },
						],
						position: { $not: /OBS/ },
						isStudent: { $ne: true },
						isInstructor: { $ne: true },
					},
				},
				{
					$lookup: {
						from: 'users',
						localField: 'cid',
						foreignField: 'cid',
						as: 'userDetails',
					},
				},
				{
					$unwind: {
						path: '$userDetails',
						preserveNullAndEmptyArrays: false,
					},
				},
				{
					$match: {
						'userDetails.member': true,
						'userDetails.vis': false,
					},
				},
				{
					$group: {
						_id: '$cid',
						fname: { $first: '$userDetails.fname' },
						lname: { $first: '$userDetails.lname' },
						rating: { $first: '$userDetails.rating' },
						totalSeconds: {
							$sum: {
								$dateDiff: {
									startDate: '$timeStart',
									endDate: '$timeEnd',
									unit: 'second',
								},
							},
						},
					},
				},
				{
					$project: {
						_id: 0,
						controller: '$_id',
						totalSeconds: 1,
						fname: 1,
						lname: 1,
						rating: 1,
					},
				},
			])
				.cache('5 minutes', 'discord-leaderboard')
				.exec();

			const center = [];
			const approach = [];
			const tower = [];
			const ground = [];

			for (const result of results) {
				if (result.rating >= 5) {
					center.push(result);
				} else if (result.rating === 4) {
					approach.push(result);
				} else if (result.rating === 3) {
					tower.push(result);
				} else if (result.rating === 2) {
					ground.push(result);
				}
			}

			center.sort((a, b) => b.totalSeconds - a.totalSeconds);
			approach.sort((a, b) => b.totalSeconds - a.totalSeconds);
			tower.sort((a, b) => b.totalSeconds - a.totalSeconds);
			ground.sort((a, b) => b.totalSeconds - a.totalSeconds);
			return res.status(status.OK).json({
				results: {
					center: center.slice(0, 3),
					approach: approach.slice(0, 3),
					tower: tower.slice(0, 3),
					ground: ground.slice(0, 3),
				},
				period: zau.activity.period,
			});
		} catch (e) {
			return next(e);
		}
	},
);

router.get(
	'/configs',
	userOrInternalJwt,
	async (req: Request, res: Response, next: NextFunction) => {
		try {
			if ((req.user && !req.user.isSeniorStaff) || req.internal === false) {
				throwForbiddenException('Forbidden');
			}

			const configs = await DiscordConfigModel.find({ type: 'discord' })
				.lean()
				.cache('6 hours', 'discord-configs')
				.exec();
			return res.status(status.OK).json(configs);
		} catch (e) {
			return next(e);
		}
	},
);

router.get(
	'/config/:id',
	userOrInternalJwt,
	async (req: Request, res: Response, next: NextFunction) => {
		try {
			if ((req.user && !req.user.isSeniorStaff) || req.internal === false) {
				throwForbiddenException('Forbidden');
			}

			const { id } = req.params;
			if (!id || id === 'undefined') {
				throwBadRequestException('Invalid request');
			}

			const config = await DiscordConfigModel.findOne({ type: 'discord', id: id })
				.lean()
				.cache('6 hours', `discord-config-${id}`)
				.exec();
			if (!config) {
				return res.status(status.OK).json({
					id,
					type: 'discord',
					repostChannels: {},
					managedRoles: [],
					ironMic: { channelId: '', messageId: '' },
					onlineControllers: { channelId: '', messageId: '' },
					cleanupChannels: {},
					reminderChannels: {},
				});
			}

			return res.status(status.OK).json(config);
		} catch (e) {
			return next(e);
		}
	},
);

router.put(
	'/config/:id',
	getUser,
	isSeniorStaff,
	async (req: Request, res: Response, next: NextFunction) => {
		try {
			const user = requireUser(req);
			const { id } = req.params;
			if (!id || Array.isArray(id) || id === 'undefined') {
				throwBadRequestException('Invalid request');
			}

			const body = req.body;
			if (!isObject(body)) {
				throwBadRequestException('Invalid request');
			}

			const invalidFields = Object.keys(body).filter(
				(field) => !(UPDATABLE_CONFIG_FIELDS as readonly string[]).includes(field),
			);
			if (invalidFields.length > 0) {
				throwBadRequestException(`Invalid fields: ${invalidFields.join(', ')}`);
			}

			const config: Record<string, unknown> = {};
			for (const field of UPDATABLE_CONFIG_FIELDS) {
				if (!Object.hasOwn(body, field)) continue;

				const value = body[field];
				if (!CONFIG_FIELD_VALIDATORS[field](value)) {
					throwBadRequestException(`Invalid ${field}`);
				}

				config[field] = value;
			}

			if (Object.keys(config).length === 0) {
				throwBadRequestException('Invalid request');
			}

			await DiscordConfigModel.findOneAndUpdate(
				{ type: 'discord', id: id },
				{ $set: config },
				{ upsert: true, runValidators: true, setDefaultsOnInsert: true },
			).exec();

			await clearCacheKey(`discord-config-${id}`);
			await clearCacheKey('discord-configs');

			await DossierModel.create({
				by: user.cid,
				affected: -1,
				action: `%b updated Discord Configuration for server ${id}`,
				actionType: ACTION_TYPE.UPDATE_DISCORD_CONFIG,
			});

			await req.app.redis
				.lpush('dbot:config_update', id)
				.then(() => console.log('Task sent to queue', id))
				.catch((err) => console.error('Error sending config_update task', err));

			return res.status(status.OK).json();
		} catch (e) {
			return next(e);
		}
	},
);

router.patch(
	'/config/:id',
	jwtInternalAuth,
	async (req: Request, res: Response, next: NextFunction) => {
		try {
			const { id } = req.params;
			if (!id || id === 'undefined') {
				throwBadRequestException('Invalid request');
			}

			const { ironMic, onlineControllers } = req.body ?? {};
			if (
				typeof ironMic !== 'string' ||
				ironMic.trim() === '' ||
				typeof onlineControllers !== 'string' ||
				onlineControllers.trim() === ''
			) {
				throwBadRequestException('Invalid request');
			}

			const config = await DiscordConfigModel.findOne({ type: 'discord', id: id }).exec();
			if (!config) {
				throwBadRequestException('Invalid request');
			}

			config.ironMic.messageId = ironMic;
			config.onlineControllers.messageId = onlineControllers;
			const updated = await config.save();

			await clearCacheKey(`discord-config-${id}`);
			await clearCacheKey('discord-configs');

			return res.status(status.OK).json(updated);
		} catch (e) {
			return next(e);
		}
	},
);

router.get(
	'/all-channels',
	getUser,
	isSeniorStaff,
	async (req: Request, res: Response, next: NextFunction) => {
		try {
			const { guildId } = req.query;
			if (!guildId || guildId === 'undefined') {
				throwBadRequestException('Invalid request');
			}

			const channels = await discord.getAllTextChannels(guildId as string);
			return res.status(status.OK).json(channels);
		} catch (e) {
			return next(e);
		}
	},
);

router.get(
	'/all-roles',
	getUser,
	isSeniorStaff,
	async (req: Request, res: Response, next: NextFunction) => {
		try {
			const { guildId } = req.query;
			if (!guildId || guildId === 'undefined') {
				throwBadRequestException('Invalid request');
			}

			const roles = await discord.getAllRoles(guildId as string);
			return res.status(status.OK).json(roles);
		} catch (e) {
			return next(e);
		}
	},
);

router.get(
	'/message-content',
	getUser,
	isSeniorStaff,
	async (req: Request, res: Response, next: NextFunction) => {
		try {
			const { channelId, messageId } = req.query;
			if (!channelId || !messageId) {
				throwBadRequestException('Invalid request');
			}

			const content = await discord.getMessageContent(channelId as string, messageId as string);
			return res.status(status.OK).json(content);
		} catch (e) {
			return next(e);
		}
	},
);

router.get(
	'/all-messages',
	getUser,
	isSeniorStaff,
	async (req: Request, res: Response, next: NextFunction) => {
		try {
			const { channelId } = req.query;
			if (!channelId) {
				throwBadRequestException('Invalid request');
			}

			const messages = await discord.getAllMessages(channelId as string);
			return res.status(status.OK).json(messages);
		} catch (e) {
			return next(e);
		}
	},
);

router.get(
	'/all-guilds',
	getUser,
	isSeniorStaff,
	async (_req: Request, res: Response, next: NextFunction) => {
		try {
			const guilds = await discord.getAllGuilds();
			return res.status(status.OK).json(guilds);
		} catch (e) {
			return next(e);
		}
	},
);

router.post(
	'/send-message',
	getUser,
	isManagement,
	async (req: Request, res: Response, next: NextFunction) => {
		try {
			const user = requireUser(req);
			const { channelId, content } = req.body;
			if (!channelId || !content) {
				throwBadRequestException('Invalid request');
			}

			await discord.sendMessage(channelId, { content });

			await DossierModel.create({
				by: user.cid,
				affected: -1,
				action: `%b sent a Discord Message to ${channelId}`,
				actionType: ACTION_TYPE.SEND_DISCORD_MESSAGE,
			});

			try {
				// Post to the logs channel
				await discord.sendMessage('1234367676240105493', {
					content: `**${user.name}** sent a message in <#${channelId}> with the following content:\n\n${content.length > 1500 ? content.slice(0, 1500) + '...' : content}`,
				});
			} catch (_e) {
				// Do nothing
			}

			return res.status(status.OK).json();
		} catch (e) {
			return next(e);
		}
	},
);

export default router;
