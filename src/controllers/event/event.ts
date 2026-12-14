import { captureMessage } from '@sentry/node';
import { Router, type NextFunction, type Request, type Response } from 'express';
import { Types, isValidObjectId } from 'mongoose';
import { randomUUID } from 'node:crypto';
import discord, { DISCORD_EVENT_NAME_MAX } from '../../helpers/discord.js';
import {
	throwBadRequestException,
	throwConflictException,
	throwForbiddenException,
	throwInternalServerErrorException,
	throwNotFoundException,
} from '../../helpers/errors.js';
import { sanitizeInput } from '../../helpers/html.js';
import { clearCacheKey, clearCachePrefix } from '../../helpers/redis.js';
import {
	assertSafeKey,
	deleteFromS3,
	generateS3SignedUrl,
	isSafeFileName,
	isSafeKey,
	sanitizeFileName,
} from '../../helpers/s3.js';
import { parsePagination, requireCid } from '../../helpers/validation.js';
import zau from '../../helpers/zau.js';
import { isEventsTeam } from '../../middleware/auth.js';
import getUser, { requireUser } from '../../middleware/user.js';
import { ACTION_TYPE, DossierModel } from '../../models/dossier.js';
import EventModel from '../../models/event.js';
import type { IEventPosition, IEventPositionData } from '../../models/eventPosition.js';
import { UserModel } from '../../models/user.js';
import status from '../../types/status.js';
import staffingRequestRouter from './staffingrequest.js';

const router = Router();
const BANNER_SIZE_LIMIT = 5 * 1024 * 1024;
const EVENT_DESCRIPTION_MAX = 2000;
const EVENT_REQUEST_MAX = 3;
const EVENT_REQUEST_MAX_LENGTH = 20;
const EVENT_REQUEST_LABELS = [
	'Any position',
	'Any Enroute position',
	'Any TRACON position',
	'Any Local positions',
];
const CALLSIGN_PATTERN = /^([A-Z]{2,3})(_([A-Z,0-9]{1,3}))?_(DEL|GND|TWR|APP|DEP|CTR)$/;

function validateEventName(name: unknown): string {
	if (typeof name !== 'string' || !name.trim()) {
		throwBadRequestException('Event name is required');
	}

	const cleanName = sanitizeInput(name).trim();

	if (!cleanName) {
		throwBadRequestException('Event name is required');
	}
	if (cleanName.length > DISCORD_EVENT_NAME_MAX) {
		throwBadRequestException(`Event name must be ${DISCORD_EVENT_NAME_MAX} characters or less`);
	}
	return cleanName;
}

function validateEventDescription(description: unknown): string {
	if (description === undefined || description === null) return '';
	if (typeof description !== 'string') {
		throwBadRequestException('Event description must be a string');
	}

	const cleanDescription = sanitizeInput(description).trim();

	if (cleanDescription.length > EVENT_DESCRIPTION_MAX) {
		throwBadRequestException(
			`Event description must be ${EVENT_DESCRIPTION_MAX} characters or less`,
		);
	}
	return cleanDescription;
}

function parseEventDates(startTime: unknown, endTime: unknown): { start: Date; end: Date } {
	const start = typeof startTime === 'string' ? new Date(startTime) : new Date(Number.NaN);
	const end = typeof endTime === 'string' ? new Date(endTime) : new Date(Number.NaN);

	if (Number.isNaN(start.getTime())) {
		throwBadRequestException('Invalid event start time');
	}
	if (Number.isNaN(end.getTime())) {
		throwBadRequestException('Invalid event end time');
	}
	if (end.getTime() <= start.getTime()) {
		throwBadRequestException('Event end time must be after start time');
	}

	return { start, end };
}

function generateEventSlug(name: string): string {
	const base = name
		.replace(/\s+/g, '-')
		.toLowerCase()
		.replace(/^-+|-+(?=-|$)/g, '')
		.replace(/[^a-zA-Z0-9-_]/g, '');
	const suffix = randomUUID().replace(/-/g, '').slice(0, 8);

	return `${base}-${suffix}`;
}

router.use('/staffingrequest', staffingRequestRouter);

router.get('/', async (req: Request, res: Response, next: NextFunction) => {
	try {
		const { page, limit } = parsePagination(req.query, { page: 1, limit: 100 });
		const events = await EventModel.find({
			eventEnd: {
				$gt: new Date(new Date().toUTCString()), // event starts in the future
			},
			deleted: false,
		})
			.skip(limit * (page - 1))
			.limit(limit)
			.sort({ eventStart: 'asc' })
			.lean()
			.cache('10 minutes', `events-${page}-${limit}`)
			.exec();

		return res.status(status.OK).json(events);
	} catch (e) {
		return next(e);
	}
});

router.get('/archive', async (req: Request, res: Response, next: NextFunction) => {
	try {
		const { page, limit } = parsePagination(req.query, { page: 1, limit: 10 });

		const count = await EventModel.countDocuments({
			eventEnd: {
				$lt: new Date(new Date().toUTCString()),
			},
			deleted: false,
		})
			.cache('10 minutes', 'event-archive-count')
			.exec();
		const events = await EventModel.find({
			eventEnd: {
				$lt: new Date(new Date().toUTCString()),
			},
			deleted: false,
		})
			.skip(limit * (page - 1))
			.limit(limit)
			.sort({ eventStart: 'desc' })
			.lean()
			.cache('10 minutes', `event-archive-${page}-${limit}`)
			.exec();

		return res.status(status.OK).json({ amount: count, events });
	} catch (e) {
		return next(e);
	}
});

router.get('/:slug', async (req: Request, res: Response, next: NextFunction) => {
	try {
		if (!req.params['slug'] || req.params['slug'] === 'undefined') {
			throwBadRequestException('Invalid event slug');
		}

		const event = await EventModel.findOne({
			url: req.params['slug'],
			deleted: false,
		})
			.lean()
			.cache('10 minute', `event-${req.params['slug']}`)
			.exec();

		return res.status(status.OK).json(event);
	} catch (e) {
		return next(e);
	}
});

//#region Position Signups
router.get('/:slug/positions', async (req: Request, res: Response, next: NextFunction) => {
	try {
		if (!req.params['slug'] || req.params['slug'] === 'undefined') {
			throwBadRequestException('Invalid event slug');
		}

		const event = await EventModel.findOne({
			url: req.params['slug'],
			deleted: false,
		})
			.sort({
				'positions.order': -1,
			})
			.select('open submitted eventStart positions signups name requiresEventEndorsement')
			.populate('positions.user', 'cid fname lname prefName roleCodes')
			.populate({
				path: 'signups.user',
				select: 'fname lname cid vis rating certCodes prefName',
				populate: { path: 'certifications' },
			})
			.lean({ virtuals: true })
			.cache('1 minute', `event-positions-${req.params['slug']}`)
			.exec();

		if (event) {
			const maskUser = (user: any) => {
				if (!user) return user;

				const { prefName, ...rest } = user;

				if (prefName !== true) return rest;

				const lname = String(rest.cid);

				return { ...rest, lname, name: `${rest.fname} ${lname}` };
			};

			const plainEvent = event as any;

			for (const position of plainEvent.positions ?? []) {
				position.user = maskUser(position.user);
			}

			for (const signup of plainEvent.signups ?? []) {
				signup.user = maskUser(signup.user);
			}
		}

		return res.status(status.OK).json(event);
	} catch (e) {
		return next(e);
	}
});

router.patch('/:slug/signup', getUser, async (req: Request, res: Response, next: NextFunction) => {
	try {
		const user = requireUser(req);
		if (!req.params['slug'] || req.params['slug'] === 'undefined') {
			throwBadRequestException('Invalid event slug');
		}

		if (!Array.isArray(req.body?.requests)) {
			throwBadRequestException('Requests must be an array');
		}

		if (!req.body.requests.every((r: unknown) => typeof r === 'string')) {
			throwBadRequestException('Each position request must be a string');
		}

		if (req.body.requests.length > EVENT_REQUEST_MAX) {
			throwBadRequestException(`You may only request up to ${EVENT_REQUEST_MAX} positions`);
		}

		if (user.member === false) {
			throwForbiddenException('You must be a ZAU member to request positions for an event.');
		}

		for (const r of req.body.requests) {
			if (r.length === 0 || r.length > EVENT_REQUEST_MAX_LENGTH) {
				throwBadRequestException('Invalid callsign');
			}

			if (!CALLSIGN_PATTERN.test(r) && !EVENT_REQUEST_LABELS.includes(r)) {
				throwBadRequestException('Invalid callsign');
			}
		}

		const event = await EventModel.findOneAndUpdate(
			{
				url: req.params['slug'],
				deleted: false,
				open: true,
				eventEnd: { $gt: new Date() },
				'signups.cid': { $ne: user.cid },
			},
			{
				$push: {
					signups: {
						cid: user.cid,
						requests: req.body.requests,
					},
				},
			},
			{ new: true },
		).exec();

		if (!event) {
			// distinguish: event missing / closed / ended / already signed up
			const exists = await EventModel.findOne({
				url: req.params['slug'],
				deleted: false,
			})
				.select('open eventEnd signups.cid')
				.lean()
				.exec();

			if (!exists) {
				throwNotFoundException('Event Not Found');
			}

			if (!exists.open) {
				throwConflictException('Event signups are closed');
			}

			if (exists.eventEnd.getTime() <= Date.now()) {
				throwConflictException('Event signups are closed');
			}

			throwConflictException('You are already signed up for this event');
		}

		await clearCacheKey(`event-${req.params['slug']}`);
		await clearCacheKey(`event-positions-${req.params['slug']}`);

		await DossierModel.create({
			by: user.cid,
			affected: -1,
			action: `%b signed up for the event *${event.name}*.`,
			actionType: ACTION_TYPE.CREATE_EVENT_SIGNUP,
		});

		return res.status(status.OK).json();
	} catch (e) {
		return next(e);
	}
});

router.delete('/:slug/signup', getUser, async (req: Request, res: Response, next: NextFunction) => {
	try {
		const user = requireUser(req);
		if (!req.params['slug'] || req.params['slug'] === 'undefined') {
			throwBadRequestException('Invalid event slug');
		}

		const cid = Number(user.cid);

		const event = await EventModel.findOneAndUpdate(
			{
				url: req.params['slug'],
				deleted: false,
				'signups.cid': cid,
				'positions.takenBy': { $ne: cid },
			},
			{ $pull: { signups: { cid } } },
		).exec();

		if (!event) {
			const existing = await EventModel.findOne({
				url: req.params['slug'],
				deleted: false,
			})
				.select('signups.cid positions.takenBy')
				.lean()
				.exec();

			if (!existing) {
				throwNotFoundException('Event Not Found');
			}

			if (!existing.signups.some((signup) => Number(signup.cid) === cid)) {
				throwNotFoundException('You are not signed up for this event');
			}

			throwConflictException(
				'You are assigned to a position for this event. Reach out to the Events Coordinator to be removed from the event.',
			);
		}

		await clearCacheKey(`event-${req.params['slug']}`);
		await clearCacheKey(`event-positions-${req.params['slug']}`);

		await DossierModel.create({
			by: user.cid,
			affected: -1,
			action: `%b deleted their signup for the event *${event.name}*.`,
			actionType: ACTION_TYPE.DELETE_EVENT_SIGNUP,
		});

		return res.sendStatus(status.NO_CONTENT);
	} catch (e) {
		return next(e);
	}
});

router.delete(
	'/:slug/mandelete/:cid',
	getUser,
	isEventsTeam,
	async (req: Request, res: Response, next: NextFunction) => {
		try {
			const user = requireUser(req);
			if (!req.params['slug'] || req.params['slug'] === 'undefined') {
				throwBadRequestException('Invalid event slug');
			}

			const cid = requireCid(req.params['cid']);

			const signup = await EventModel.findOne({
				url: req.params['slug'],
				deleted: false,
			}).exec();

			if (!signup) {
				throwNotFoundException('Event Not Found');
			}

			if (!signup.signups.some((s) => s.cid === cid)) {
				throwNotFoundException('Signup Not Found');
			}

			await EventModel.updateOne(
				{ url: req.params['slug'], deleted: false },
				{
					$pull: { signups: { cid } },
					$set: { 'positions.$[pos].takenBy': null },
				},
				{ arrayFilters: [{ 'pos.takenBy': cid }] },
			).exec();

			await clearCacheKey(`event-${req.params['slug']}`);
			await clearCacheKey(`event-positions-${req.params['slug']}`);

			await DossierModel.create({
				by: user.cid,
				affected: cid,
				action: `%b manually deleted the event signup for %a for the event *${signup.name}*.`,
				actionType: ACTION_TYPE.MANUAL_DELETE_EVENT_SIGNUP,
			});

			return res.sendStatus(status.NO_CONTENT);
		} catch (e) {
			return next(e);
		}
	},
);

router.patch(
	'/:slug/mansignup/:cid',
	getUser,
	isEventsTeam,
	async (req: Request, res: Response, next: NextFunction) => {
		try {
			const authUser = requireUser(req);
			if (!req.params['slug'] || req.params['slug'] === 'undefined') {
				throwBadRequestException('Invalid event slug');
			}

			const cid = requireCid(req.params['cid']);
			const user = await UserModel.findOne({ cid }).cache('1 minute', `user-${cid}`).exec();

			if (!user) {
				throwNotFoundException('Controller Not Found');
			}

			const event = await EventModel.findOneAndUpdate(
				{
					url: req.params['slug'],
					deleted: false,
					'signups.cid': { $ne: cid },
				},
				{
					$push: {
						signups: {
							cid,
						},
					},
				},
				{ new: true },
			).exec();

			if (!event) {
				const exists = await EventModel.findOne({
					url: req.params['slug'],
					deleted: false,
				})
					.select('_id')
					.lean()
					.exec();

				if (!exists) {
					throwNotFoundException('Event Not Found');
				}

				throwConflictException('Controller already signed up for this event');
			}

			await clearCacheKey(`event-${req.params['slug']}`);
			await clearCacheKey(`event-positions-${req.params['slug']}`);

			await DossierModel.create({
				by: authUser.cid,
				affected: cid,
				action: `%b manually signed up %a for the event *${event.name}*.`,
				actionType: ACTION_TYPE.MANUAL_EVENT_SIGNUP,
			});

			return res.status(status.OK).json();
		} catch (e) {
			return next(e);
		}
	},
);

router.patch(
	'/:slug/assign',
	getUser,
	isEventsTeam,
	async (req: Request, res: Response, next: NextFunction) => {
		try {
			const user = requireUser(req);
			if (!req.params['slug'] || req.params['slug'] === 'undefined') {
				throwBadRequestException('Invalid event slug');
			}

			if (!req.body) {
				throwBadRequestException('Body required');
			}

			const { position, cid } = req.body;

			if (typeof position !== 'string' || !isValidObjectId(position)) {
				throwBadRequestException('Invalid position');
			}

			let takenBy: number | null = null;
			if (cid !== undefined && cid !== null) {
				const parsedCid = Number(cid);
				if (!Number.isInteger(parsedCid)) {
					throwBadRequestException('Invalid CID');
				}

				const userExists = await UserModel.exists({ cid: parsedCid });
				if (!userExists) {
					throwBadRequestException(`User with CID ${parsedCid} not found`);
				}

				takenBy = parsedCid;
			}

			const positionId = new Types.ObjectId(position);

			const existing = await EventModel.findOne({
				url: req.params['slug'],
				deleted: false,
				'positions._id': positionId,
			})
				.select('positions')
				.lean()
				.exec();

			const current = existing?.positions.find((pos) => String(pos._id) === position);

			if (!current) {
				throwNotFoundException('Event Not Found');
			}

			const eventData = await EventModel.findOneAndUpdate(
				{
					url: req.params['slug'],
					deleted: false,
					positions: {
						$elemMatch: { _id: positionId, takenBy: current.takenBy ?? null },
					},
				},
				{
					$set: {
						'positions.$.takenBy': takenBy,
					},
				},
				{
					new: true,
				},
			).exec();

			if (!eventData) {
				throwConflictException('Position was reassigned by another request, retry the assignment');
			}

			await clearCacheKey(`event-${req.params['slug']}`);
			await clearCacheKey(`event-positions-${req.params['slug']}`);

			const assignedPosition = eventData.positions.find(
				(pos: IEventPosition) => String(pos._id) === position,
			);

			if (!assignedPosition) {
				throwInternalServerErrorException('Position does not exist');
			}

			if (takenBy) {
				await DossierModel.create({
					by: user.cid,
					affected: takenBy,
					action: `%b assigned %a to *${assignedPosition.pos}* for *${eventData.name}*.`,
					actionType: ACTION_TYPE.ASSIGN_EVENT_POSITION,
				});
			} else {
				await DossierModel.create({
					by: user.cid,
					affected: -1,
					action: `%b unassigned *${assignedPosition.pos}* for *${eventData.name}*.`,
					actionType: ACTION_TYPE.UNASSIGN_EVENT_POSITION,
				});
			}

			return res.status(status.OK).json(assignedPosition);
		} catch (e) {
			return next(e);
		}
	},
);
//#endregion

function matchesBannerKey(imageUrl: unknown, bannerName: string): boolean {
	if (typeof imageUrl !== 'string') {
		return false;
	}

	try {
		return new URL(imageUrl).pathname === `/events/${bannerName}`;
	} catch {
		return false;
	}
}

router.post(
	'/bannerUploaded',
	getUser,
	isEventsTeam,
	async (req: Request, res: Response, next: NextFunction) => {
		try {
			if (!req.body) {
				throwBadRequestException('Body required');
			}

			const { event, imageUrl } = req.body;

			if (typeof event !== 'string' || !event) {
				throwBadRequestException('Banner identifier is required');
			}

			let bannerName: string;
			try {
				bannerName = assertSafeKey(`events/${event}`, 'events').slice('events/'.length);
			} catch {
				throwBadRequestException('Invalid banner identifier');
			}

			const derivedImageUrl = `${process.env['S3_ORIGIN_ENDPOINT']}/events/${bannerName}`;
			if (imageUrl !== undefined && !matchesBannerKey(imageUrl, bannerName)) {
				throwBadRequestException('Invalid image URL');
			}

			const eventData = await EventModel.findOne({ bannerUrl: bannerName, deleted: false })
				.lean()
				.exec();

			if (!eventData) {
				throwNotFoundException('Event not found');
			}

			if (!eventData.discordEventId) {
				return res.status(status.OK).json();
			}

			if (zau.isProd) {
				try {
					await discord.editEvent(eventData.discordEventId, {
						image: derivedImageUrl,
					});
				} catch (e) {
					captureMessage('Failed to update Discord event banner', {
						extra: { error: String(e), event },
					});
				}
			}

			return res.status(status.OK).json();
		} catch (e) {
			return next(e);
		}
	},
);

router.post(
	'/sendEvent',
	getUser,
	isEventsTeam,
	async (req: Request, res: Response, next: NextFunction) => {
		try {
			const url = req.body?.url;
			const eventData = await EventModel.findOne({ url: url, deleted: false }).exec();
			if (!eventData) {
				throwNotFoundException('Event Not Found');
			}

			const positions = eventData.positions;

			if (positions.length >= 25 * 10) {
				throwBadRequestException(`A maximum of ${25 * 10} positions are permitted per event.`);
			}

			const userCids = [...new Set(positions.map((p) => p.takenBy).filter((cid) => !!cid))];
			const users = await UserModel.find({ cid: { $in: userCids } })
				.lean()
				.exec();
			const userMap = new Map(users.map((u) => [u.cid, u]));

			const positionFields = positions.map((position: IEventPosition) => {
				if (!position.takenBy) {
					return {
						name: position.pos,
						value: 'Open',
						inline: true,
					};
				}

				const user = userMap.get(position.takenBy);

				return {
					name: trimText(position.pos, 256),
					value: trimText(user ? `${user.fname} ${user.lname}` : 'Unknown User', 1024),
					inline: true,
				};
			});

			const embeds = [];

			for (let i = 0; i < positionFields.length; i += 25) {
				const chunk = positionFields.slice(i, i + 25);

				const isFirstChunk = i === 0;
				const isLastChunk = i + 25 >= positionFields.length;
				const bannerImage = {
					url: `${process.env['S3_ORIGIN_ENDPOINT']}/events/` + eventData.bannerUrl,
				};

				embeds.push({
					title: isFirstChunk ? trimText(eventData.name, 256) : undefined,
					description: isFirstChunk ? trimText(eventData.description, 4096) : undefined,
					color: 2003199,
					footer: !isLastChunk ? undefined : { text: 'Position information provided by WATSN' },
					fields: chunk,
					url: `https://www.zauartcc.org/event/${eventData.url}#${i}`,
					image: !isLastChunk ? undefined : bannerImage,
				});
			}

			const params = {
				username: 'WATSN',
				avatar_url:
					'https://cdn.discordapp.com/avatars/1011884072479502406/feac626c2bdf43bfa8337cd3165e5a92.png?size=1024',
				content: '',
				embeds: embeds,
			};

			if (!process.env['DISCORD_WEBHOOK']) {
				throwInternalServerErrorException('DISCORD_WEBHOOK is not configured');
			}

			const isEdit = !!eventData.discordId;

			const webhookUrl = !isEdit
				? process.env['DISCORD_WEBHOOK']
				: `${process.env['DISCORD_WEBHOOK']}/messages/${eventData.discordId}`;

			try {
				const response = await fetch(`${webhookUrl}?wait=true`, {
					method: isEdit ? 'PATCH' : 'POST',
					headers: {
						'Content-type': 'application/json',
					},
					body: JSON.stringify(params),
				});

				const data = (await response.json()) as any;
				if (data) {
					if (response.status === status.NOT_FOUND && data.code === 10008) {
						const res2 = await fetch(`${process.env['DISCORD_WEBHOOK']}?wait=true`, {
							method: 'POST',
							headers: { 'Content-Type': 'application/json' },
							body: JSON.stringify(params),
						});

						const data2 = (await res2.json().catch(() => null)) as any;

						if (!res2.ok) {
							captureMessage('Discord webhook retry failed', {
								extra: {
									status: res2.status,
									data: data2,
								},
							});
							throwInternalServerErrorException('Discord failed to recreate the event message.');
						}

						if (data2 && data2.id) {
							await EventModel.findOneAndUpdate(
								{ url: url, deleted: false },
								{ $set: { discordId: String(data2.id) } },
								{ returnOriginal: false },
							).exec();

							await clearCacheKey(`event-${url}`);
							await clearCacheKey(`event-positions-${url}`);

							return res.status(status.OK).json();
						}

						captureMessage('Discord webhook retry returned no message id', data2);
						throwInternalServerErrorException('Discord failed to recreate the event message.');
					}
					const messageId = (data as { id: string }).id;
					if (!messageId) {
						captureMessage('Discord Webhook failed', data);
						throwInternalServerErrorException('Discord failed to process our message.');
					}

					await EventModel.findOneAndUpdate(
						{ url: url, deleted: false },
						{ $set: { discordId: String(messageId) } },
						{ returnOriginal: false },
					).exec();

					await clearCacheKey(`event-${url}`);
					await clearCacheKey(`event-positions-${url}`);

					return res.status(status.OK).json();
				} else {
					throwInternalServerErrorException('Discord did not return any data');
				}
			} catch (e: any) {
				console.error('error posting message to discord', e);
				throwInternalServerErrorException(e.message);
			}
		} catch (e) {
			return next(e);
		}
	},
);

router.post('/', getUser, isEventsTeam, async (req: Request, res: Response, next: NextFunction) => {
	try {
		const user = requireUser(req);
		if (!req.body) {
			throwBadRequestException('Body required');
		}

		if (!req.body.fileType) {
			throwBadRequestException('File path missing');
		}

		const name = validateEventName(req.body.name);
		const description = validateEventDescription(req.body.description);
		const { start, end } = parseEventDates(req.body.startTime, req.body.endTime);
		const url = generateEventSlug(name);
		const allowedTypes = ['image/jpg', 'image/jpeg', 'image/png', 'image/gif'];

		if (!req.body.fileType || !allowedTypes.includes(req.body.fileType)) {
			throwBadRequestException('Banner file type is not supported');
		}

		if (!isSafeFileName(req.body.fileName)) {
			throwBadRequestException('Invalid file name');
		}

		if (!req.body.fileSize) {
			throwBadRequestException('File size is required');
		}
		if (!/^\d+$/.test(String(req.body.fileSize))) {
			throwBadRequestException('Invalid file size');
		}

		const fileSize = Number(String(req.body.fileSize));
		if (fileSize < 1 || fileSize >= BANNER_SIZE_LIMIT) {
			throwBadRequestException(`File must be less than ${BANNER_SIZE_LIMIT / 1024 / 1024} MB`);
		}

		const fileName = `${Date.now()}-${sanitizeFileName(req.body.fileName)}`;
		const s3Url = await generateS3SignedUrl(
			`events/${fileName}`,
			req.body.fileType,
			fileSize,
			'events',
		);

		let discordEventId;
		let discordSynced = true;

		if (zau.isProd) {
			try {
				const desc = req.body.requiresEventEndorsement
					? `**Event Endorsement Required**\n${description}`
					: description;

				const response = await discord.createEvent(name, desc, start, undefined, end);

				discordEventId = response.id;
			} catch (e) {
				discordSynced = false;
				captureMessage('Failed to create Discord event', { extra: { error: String(e) } });
			}
		}

		await EventModel.create({
			name,
			description,
			url,
			bannerUrl: fileName,
			eventStart: start,
			eventEnd: end,
			createdBy: user.cid,
			open: true,
			submitted: false,
			requiresEventEndorsement: req.body.requiresEventEndorsement,
			...(discordEventId && { discordEventId }),
		});

		await clearCachePrefix('event');

		await DossierModel.create({
			by: user.cid,
			affected: -1,
			action: `%b created the event *${name}*.`,
			actionType: ACTION_TYPE.CREATE_EVENT,
		});

		return res.status(status.CREATED).json({ url: s3Url, eventId: fileName, discordSynced });
	} catch (e) {
		return next(e);
	}
});

router.put(
	'/:slug',
	getUser,
	isEventsTeam,
	async (req: Request, res: Response, next: NextFunction) => {
		try {
			const user = requireUser(req);
			if (!req.params['slug'] || req.params['slug'] === 'undefined') {
				throwBadRequestException('Invalid event slug');
			}

			const eventData = await EventModel.findOne({
				url: req.params['slug'],
				deleted: false,
			}).exec();
			if (!eventData) {
				throwNotFoundException('Event Not Found');
			}

			if (!req.body) {
				throwBadRequestException('Body required');
			}

			const {
				name,
				description,
				startTime,
				endTime,
				positions,
				requiresEventEndorsement,
				fileType,
			} = req.body;
			const validatedName = validateEventName(name);
			const validatedDescription = validateEventDescription(description);
			const { start, end } = parseEventDates(startTime, endTime);
			const startChanged = eventData.eventStart.getTime() !== start.getTime();
			const endChanged = eventData.eventEnd.getTime() !== end.getTime();

			if (eventData.name !== validatedName) {
				eventData.name = validatedName;
				eventData.url = generateEventSlug(validatedName);
			}
			eventData.description = validatedDescription;
			eventData.eventStart = start;
			eventData.eventEnd = end;
			eventData.requiresEventEndorsement = requiresEventEndorsement;

			const computedPositions: IEventPositionData[] = [];

			if (!Array.isArray(positions)) {
				throwBadRequestException('Positions must be an array');
			}

			for (const pos of positions) {
				const thePos =
					typeof pos === 'string' ? pos.match(/^([A-Z]{3})_(?:[A-Z0-9]{1,3}_)?([A-Z]{3})$/) : null;
				if (!thePos) {
					throwBadRequestException(`Invalid position: ${String(pos)}`);
				}

				const facility = thePos[1]!;
				const positionType = thePos[2]!;

				if (positionType === 'CTR') {
					computedPositions.push({
						pos,
						type: positionType,
						code: 'zau',
					});
				}
				if (['APP', 'DEP'].includes(positionType)) {
					computedPositions.push({
						pos,
						type: positionType,
						code: ['CHI', 'ORD'].includes(facility) ? 'ordapp' : 'app',
					});
				}
				if (positionType === 'TWR') {
					computedPositions.push({
						pos,
						type: positionType,
						code: facility === 'ORD' ? 'ordtwr' : 'twr',
					});
				}
				if (['GND', 'DEL'].includes(positionType)) {
					computedPositions.push({
						pos,
						type: positionType,
						code: facility === 'ORD' ? 'ordgnd' : 'gnd',
					});
				}
			}

			const previousAssignments = new Map(
				eventData.positions.flatMap((p) => (p?.takenBy ? [[p.pos, p.takenBy] as const] : [])),
			);

			eventData.positions = computedPositions.map((position) => {
				const takenBy = previousAssignments.get(position.pos);
				return (takenBy ? { ...position, takenBy } : { ...position }) as IEventPosition;
			});

			let s3Url = '';
			if (fileType) {
				const allowedTypes = ['image/jpg', 'image/jpeg', 'image/png', 'image/gif'];
				if (!fileType || !allowedTypes.includes(fileType)) {
					throwBadRequestException('File type not supported');
				}

				if (!isSafeFileName(req.body.fileName)) {
					throwBadRequestException('Invalid file name');
				}

				if (!req.body.fileSize) {
					throwBadRequestException('File size is required');
				}
				if (!/^\d+$/.test(String(req.body.fileSize))) {
					throwBadRequestException('Invalid file size');
				}

				const fileSize = Number(String(req.body.fileSize));
				if (fileSize < 1 || fileSize >= BANNER_SIZE_LIMIT) {
					throwBadRequestException(`File must be less than ${BANNER_SIZE_LIMIT / 1024 / 1024} MB`);
				}

				if (eventData.bannerUrl && isSafeKey(`events/${eventData.bannerUrl}`, 'events')) {
					await deleteFromS3(`events/${eventData.bannerUrl}`, 'events');
				}

				const fileName = `${Date.now()}-${sanitizeFileName(req.body.fileName)}`;
				s3Url = await generateS3SignedUrl(`events/${fileName}`, fileType, fileSize, 'events');

				eventData.bannerUrl = fileName;
			}

			let discordSynced = true;

			if (zau.isProd) {
				if (eventData.discordEventId) {
					try {
						await discord.editEvent(eventData.discordEventId, {
							name: eventData.name,
							description: eventData.description,
							...(startChanged && { startTime: eventData.eventStart }),
							...(endChanged && { endTime: eventData.eventEnd }),
						});
					} catch (e) {
						discordSynced = false;
						captureMessage('Failed to update Discord event', { extra: { error: String(e) } });
					}
				} else {
					try {
						const response = await discord.createEvent(
							eventData.name,
							eventData.description,
							eventData.eventStart,
							undefined,
							eventData.eventEnd,
						);

						eventData.discordEventId = response.id;
					} catch (e) {
						discordSynced = false;
						captureMessage('Failed to create Discord event', { extra: { error: String(e) } });
					}
				}
			}

			await eventData.save();

			await clearCachePrefix('event');

			await DossierModel.create({
				by: user.cid,
				affected: -1,
				action: `%b updated the event *${eventData.name}*.`,
				actionType: ACTION_TYPE.UPDATE_EVENT,
			});

			return res
				.status(status.OK)
				.json({ url: s3Url, eventId: eventData.bannerUrl, discordSynced });
		} catch (e) {
			return next(e);
		}
	},
);

router.delete(
	'/:slug',
	getUser,
	isEventsTeam,
	async (req: Request, res: Response, next: NextFunction) => {
		try {
			const user = requireUser(req);
			if (!req.params['slug'] || req.params['slug'] === 'undefined') {
				throwBadRequestException('Invalid event slug');
			}

			const deleteEvent = await EventModel.findOne({
				url: req.params['slug'],
				deleted: false,
			}).exec();

			if (!deleteEvent) {
				throwNotFoundException('Event Not Found');
			}

			// 🚨 **Delete Banner from S3 If It Exists**
			if (deleteEvent.bannerUrl && isSafeKey(`events/${deleteEvent.bannerUrl}`, 'events')) {
				await deleteFromS3(`events/${deleteEvent.bannerUrl}`, 'events');
			}

			if (deleteEvent.discordEventId) {
				try {
					await discord.deleteEvent(deleteEvent.discordEventId);
				} catch (_) {
					// do nothing
				}
			}

			await deleteEvent.delete();

			await clearCachePrefix('event');

			await DossierModel.create({
				by: user.cid,
				affected: -1,
				action: `%b deleted the event *${deleteEvent.name}*.`,
				actionType: ACTION_TYPE.DELETE_EVENT,
			});

			return res.sendStatus(status.NO_CONTENT);
		} catch (e) {
			return next(e);
		}
	},
);

router.patch(
	'/:slug/notify',
	getUser,
	isEventsTeam,
	async (req: Request, res: Response, next: NextFunction) => {
		try {
			const user = requireUser(req);
			if (!req.params['slug'] || req.params['slug'] === 'undefined') {
				throwBadRequestException('Invalid event slug');
			}

			const eventData = await EventModel.findOne(
				{ url: req.params['slug'], deleted: false },
				'name url signups positions',
			).exec();
			if (!eventData) {
				throwNotFoundException('Event Not Found');
			}

			const assignment = req.body?.assignment;
			if (!Array.isArray(assignment)) {
				throwBadRequestException('Assignment must be an array of positions');
			}

			if (assignment.length === 0) {
				throwBadRequestException('Assignment must contain at least one position');
			}

			const signupCids = new Set(eventData.signups.map((signup) => Number(signup.cid)));
			const knownPositions = new Map(
				eventData.positions.map((position) => [position.pos, position]),
			);

			// Merge per `pos`: positions omitted from the payload keep their existing assignment.
			const merged = new Map<string, IEventPositionData>();
			for (const position of eventData.positions) {
				merged.set(position.pos, {
					pos: position.pos,
					type: position.type,
					code: position.code,
					...(position.takenBy !== undefined && position.takenBy !== null
						? { takenBy: position.takenBy }
						: {}),
				});
			}

			const seen = new Set<string>();

			for (const entry of assignment) {
				if (!entry || typeof entry !== 'object') {
					throwBadRequestException('Invalid position entry');
				}

				const { pos, type, code, takenBy } = entry as Record<string, unknown>;

				if (typeof pos !== 'string' || !pos) {
					throwBadRequestException('Position `pos` is required');
				}
				if (seen.has(pos)) {
					throwBadRequestException(`Duplicate position: ${pos}`);
				}

				const definition = knownPositions.get(pos);
				if (!definition) {
					throwBadRequestException(`Unknown position: ${pos}`);
				}
				if (typeof type !== 'string' || !type) {
					throwBadRequestException(`Position ${pos} is missing \`type\``);
				}
				if (typeof code !== 'string' || !code) {
					throwBadRequestException(`Position ${pos} is missing \`code\``);
				}
				if (type !== definition.type || code !== definition.code) {
					throwBadRequestException(`Position ${pos} does not match the event definition`);
				}
				seen.add(pos);

				if (takenBy === undefined || takenBy === null) {
					merged.set(pos, { pos, type, code });
					continue;
				}

				const cid = Number(takenBy);
				if (!Number.isInteger(cid) || !signupCids.has(cid)) {
					throwBadRequestException(`CID ${String(takenBy)} is not signed up for this event`);
				}

				merged.set(pos, { pos, type, code, takenBy: cid });
			}

			const positions = [...merged.values()];

			const updateResult = await EventModel.updateOne(
				{ url: eventData.url, deleted: false },
				{ $set: { positions, submitted: true } },
			).exec();
			if (updateResult.matchedCount === 0) {
				throwNotFoundException('Event Not Found');
			}

			await clearCacheKey(`event-${eventData.url}`);
			await clearCacheKey(`event-positions-${eventData.url}`);

			await DossierModel.create({
				by: user.cid,
				affected: -1,
				action: `%b notified controllers of positions for the event *${eventData.name}*.`,
				actionType: ACTION_TYPE.NOTIFY_EVENT,
			});

			return res.status(status.OK).json();
		} catch (e) {
			return next(e);
		}
	},
);

router.put(
	'/:slug/close',
	getUser,
	isEventsTeam,
	async (req: Request, res: Response, next: NextFunction) => {
		try {
			if (!req.params['slug'] || req.params['slug'] === 'undefined') {
				throwBadRequestException('Invalid event slug');
			}

			if (!req.body || req.body.open === undefined) {
				throwBadRequestException('Body required');
			}

			const event = await EventModel.findOneAndUpdate(
				{ url: req.params['slug'], deleted: false },
				{
					$set: {
						open: !!req.body.open,
					},
				},
				{ new: true },
			).exec();

			if (!event) {
				throwNotFoundException('Event Not Found');
			}

			await clearCachePrefix('event');

			return res.status(status.OK).json();
		} catch (e) {
			return next(e);
		}
	},
);

export default router;

function trimText(text: string, length: number) {
	if (text.length < length) return text;

	return `${text.slice(0, length - 4)} ...`;
}
