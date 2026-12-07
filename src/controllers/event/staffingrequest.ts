import { Router, type NextFunction, type Request, type Response } from 'express';
import { body, param, validationResult } from 'express-validator';
import { Types } from 'mongoose';
import {
	throwBadRequestException,
	throwNotFoundException,
	throwTooManyRequestsException,
} from '../../helpers/errors.js';
import { sendMail, sendMailAndWait } from '../../helpers/mailer.js';
import { clearCacheKey, clearCachePrefix, getRedis } from '../../helpers/redis.js';
import { parsePagination } from '../../helpers/validation.js';
import { isEventsTeam } from '../../middleware/auth.js';
import getUser from '../../middleware/user.js';
import { ACTION_TYPE, DossierModel } from '../../models/dossier.js';
import { StaffingRequestModel } from '../../models/staffingRequest.js';
import status from '../../types/status.js';

const router = Router();

const COUNT_CACHE_PREFIX = 'count-staffing-requests';
const LIST_CACHE_PREFIX = 'staffing-requests';

const COUNT_ALL_CACHE_KEY = `${COUNT_CACHE_PREFIX}-all`;
const COUNT_UPCOMING_CACHE_KEY = `${COUNT_CACHE_PREFIX}-upcoming`;
const MAX_PENDING = 3;

const pendingKey = (cid: number) => `staffing-requests:pending:${cid}`;
const ownerKey = (requestId: string) => `staffing-requests:owner:${requestId}`;

const RESERVE_SLOT_SCRIPT = `
local count = redis.call('SCARD', KEYS[1])
if count >= tonumber(ARGV[3]) then return 0 end
redis.call('SADD', KEYS[1], ARGV[1])
redis.call('SET', KEYS[2], ARGV[2])
return 1
`;

const RELEASE_SLOT_SCRIPT = `
local owner = redis.call('GET', KEYS[1])
if not owner then return 0 end
redis.call('SREM', 'staffing-requests:pending:' .. owner, ARGV[1])
redis.call('DEL', KEYS[1])
return 1
`;

const requireValid = (req: Request) => {
	const errors = validationResult(req);

	if (!errors.isEmpty()) {
		throwBadRequestException(
			errors
				.array()
				.map((e) => e.msg)
				.join(', '),
		);
	}
};

const idValidation = [param('id').isMongoId().withMessage('Invalid ID')];

const isTodayOrLater = (value: unknown) => {
	const time = Date.parse(String(value));
	return !Number.isNaN(time) && time >= Date.now();
};

const isParseable = (value: unknown) => !Number.isNaN(Date.parse(String(value)));

const createValidation = [
	body('vaName').trim().notEmpty().isLength({ max: 100 }).withMessage('Invalid VA name'),
	body('route').trim().notEmpty().isLength({ max: 200 }).withMessage('Invalid route'),
	body('pilots').isInt({ min: 1, max: 1000 }).toInt().withMessage('Invalid pilot count'),
	body('date').custom(isTodayOrLater).withMessage('Date must be today or later'),
	body('description')
		.optional()
		.isString()
		.isLength({ max: 5000 })
		.withMessage('Description must not exceed 5000 characters'),
];

const updateValidation = [
	...idValidation,
	body('vaName').optional().trim().notEmpty().isLength({ max: 100 }).withMessage('Invalid VA name'),
	body('name').optional().trim().notEmpty().isLength({ max: 200 }).withMessage('Invalid name'),
	body('route').optional().trim().notEmpty().isLength({ max: 200 }).withMessage('Invalid route'),
	body('pilots').optional().isInt({ min: 1, max: 1000 }).toInt().withMessage('Invalid pilot count'),
	body('date').optional().custom(isParseable).withMessage('Invalid date'),
	body('description').optional().isString().isLength({ max: 5000 }),
	body('accepted').optional().isBoolean().toBoolean(),
];

const reserveSlot = async (
	cid: number,
	user: { name: string; email: string },
	requestId: Types.ObjectId,
): Promise<boolean> => {
	const redis = getRedis();

	if (!redis) {
		const pending = await StaffingRequestModel.countDocuments({
			accepted: false,
			name: user.name,
			email: user.email,
			deleted: { $ne: true },
		}).exec();

		return pending < MAX_PENDING;
	}

	const reserved = await redis.eval(
		RESERVE_SLOT_SCRIPT,
		2,
		pendingKey(cid),
		ownerKey(requestId.toString()),
		requestId.toString(),
		cid.toString(),
		MAX_PENDING.toString(),
	);

	return reserved === 1;
};

const releaseSlot = async (requestId: Types.ObjectId) => {
	const redis = getRedis();
	if (!redis) return;

	await redis.eval(RELEASE_SLOT_SCRIPT, 1, ownerKey(requestId.toString()), requestId.toString());
};

const invalidateStaffingRequestCaches = async (staffingRequestId?: string) => {
	await clearCachePrefix(COUNT_CACHE_PREFIX);
	await clearCachePrefix(LIST_CACHE_PREFIX);

	if (staffingRequestId) {
		await clearCacheKey(`staffing-request-${staffingRequestId}`);
	}
};

router.get('/', getUser, isEventsTeam, async (req: Request, res: Response, next: NextFunction) => {
	try {
		const { page, limit } = parsePagination(req.query, { page: 1, limit: 10 });

		const count = await StaffingRequestModel.countDocuments({ deleted: false })
			.cache('5 minutes', COUNT_ALL_CACHE_KEY)
			.exec();
		let requests: any[] = [];

		if (count > 0) {
			requests = await StaffingRequestModel.find({ deleted: false })
				.skip(limit * (page - 1))
				.limit(limit)
				.sort({ date: 'desc' })
				.lean()
				.cache('10 minutes', `staffing-requests-events-team-${page}-${limit}`)
				.exec();
		}

		return res.status(status.OK).json({ amount: count, requests });
	} catch (e) {
		return next(e);
	}
});

router.get('/upcoming', getUser, async (req: Request, res: Response, next: NextFunction) => {
	try {
		const { page, limit } = parsePagination(req.query, { page: 1, limit: 10 });

		const count = await StaffingRequestModel.countDocuments({
			deleted: false,
			accepted: true,
			date: { $gte: Date.now() },
		})
			.cache('5 minutes', COUNT_UPCOMING_CACHE_KEY)
			.exec();
		let requests: any[] = [];

		if (count > 0) {
			requests = await StaffingRequestModel.find({
				deleted: false,
				accepted: true,
				date: { $gte: Date.now() },
			})
				.select('-name -email')
				.skip(limit * (page - 1))
				.limit(limit)
				.sort({ date: 'desc' })
				.lean()
				.cache('10 minutes', `staffing-requests-upcoming-public-${page}-${limit}`)
				.exec();
		}

		return res.status(status.OK).json({ amount: count, requests });
	} catch (e) {
		return next(e);
	}
});

router.get(
	'/:id',
	getUser,
	isEventsTeam,
	idValidation,
	async (req: Request, res: Response, next: NextFunction) => {
		try {
			requireValid(req);

			const staffingRequest = await StaffingRequestModel.findOne({
				_id: req.params['id'],
				deleted: { $ne: true },
			})
				.cache('10 minutes', `staffing-request-${req.params['id']}`)
				.exec();

			if (!staffingRequest) {
				throwNotFoundException('Staffing Request Not Found');
			}
			return res.status(status.OK).json(staffingRequest);
		} catch (e) {
			return next(e);
		}
	},
);

router.post(
	'/',
	getUser,
	createValidation,
	async (req: Request, res: Response, next: NextFunction) => {
		// Submit staffing request
		try {
			requireValid(req);

			const requestId = new Types.ObjectId();

			if (!(await reserveSlot(req.user.cid, req.user, requestId))) {
				throwTooManyRequestsException(
					'You have reached the maximum limit of staffing requests with a pending status.',
				);
			}

			let newRequest;

			try {
				newRequest = await StaffingRequestModel.create({
					_id: requestId,
					vaName: req.body.vaName,
					name: req.user.name,
					email: req.user.email,
					date: req.body.date,
					pilots: req.body.pilots,
					route: req.body.route,
					description: req.body.description,
					accepted: false,
				});
			} catch (e) {
				await releaseSlot(requestId);
				throw e;
			}

			await invalidateStaffingRequestCaches();

			// Send an email notification to the specified email address
			sendMail({
				to: 'ec@zauartcc.org, aec@zauartcc.org',
				subject: `New Staffing Request from ${req.body.vaName} | Chicago ARTCC`,
				template: `staffingRequest`,
				context: {
					vaName: req.body.vaName,
					name: req.user.name,
					email: req.user.email,
					date: req.body.date,
					pilots: req.body.pilots,
					route: req.body.route,
					description: req.body.description,
					slug: newRequest.id,
				},
			});

			return res.status(status.CREATED).json();
		} catch (e) {
			return next(e);
		}
	},
);

router.put(
	'/:id',
	getUser,
	isEventsTeam,
	updateValidation,
	async (req: Request, res: Response, next: NextFunction) => {
		try {
			requireValid(req);

			const staffingRequest = await StaffingRequestModel.findOne({
				_id: req.params['id'],
				deleted: { $ne: true },
			})
				.select('+acceptedAt')
				.exec();

			if (!staffingRequest) {
				throwNotFoundException('Staffing Request Not Found');
			}

			const { vaName, name, date, pilots, route, description } = req.body;

			if (vaName !== undefined) staffingRequest.vaName = vaName;
			if (name !== undefined) staffingRequest.name = name;
			if (date !== undefined) {
				const changesDate = new Date(date).getTime() !== staffingRequest.date.getTime();

				if (changesDate && !isTodayOrLater(date)) {
					throwBadRequestException('Date must be today or later');
				}

				staffingRequest.date = date;
			}
			if (pilots !== undefined) staffingRequest.pilots = pilots;
			if (route !== undefined) staffingRequest.route = route;
			if (description !== undefined) staffingRequest.description = description;

			const sendAcceptedMail = req.body.accepted === true && !staffingRequest.acceptedAt;
			const rejected = req.body.accepted === false && staffingRequest.accepted;

			if (req.body.accepted !== undefined) {
				staffingRequest.accepted = req.body.accepted;
			}

			if (sendAcceptedMail) {
				staffingRequest.acceptedAt = new Date();
			}

			await staffingRequest.save();
			await invalidateStaffingRequestCaches(staffingRequest.id);

			if (sendAcceptedMail) {
				await releaseSlot(staffingRequest._id);

				await sendMailAndWait({
					to: staffingRequest.email,
					subject: `Staffing Request for ${staffingRequest.vaName} accepted | Chicago ARTCC`,
					template: `staffingRequestAccepted`,
					context: {
						vaName: staffingRequest.vaName,
						name: staffingRequest.name,
						email: staffingRequest.email,
						date: staffingRequest.date,
						pilots: staffingRequest.pilots,
						route: staffingRequest.route,
						description: staffingRequest.description,
					},
				}).catch((e) => {
					console.error('staffingRequestAccepted mail failed', {
						id: staffingRequest.id,
						e,
					});
				});

				await DossierModel.create({
					by: req.user.cid,
					affected: -1,
					action: `%b approved a staffing request for ${staffingRequest.vaName}.`,
					actionType: ACTION_TYPE.APPROVE_STAFFING_REQUEST,
				});
			} else if (rejected) {
				await releaseSlot(staffingRequest._id);

				await DossierModel.create({
					by: req.user.cid,
					affected: -1,
					action: `%b rejected a staffing request for ${staffingRequest.vaName}.`,
					actionType: ACTION_TYPE.REJECT_STAFFING_REQUEST,
				});
			}

			return res.status(status.OK).json();
		} catch (e) {
			return next(e);
		}
	},
);

router.delete(
	'/:id',
	getUser,
	isEventsTeam,
	idValidation,
	async (req: Request, res: Response, next: NextFunction) => {
		try {
			requireValid(req);

			const staffingRequest = await StaffingRequestModel.findOne({
				_id: req.params['id'],
				deleted: { $ne: true },
			}).exec();

			if (!staffingRequest) {
				throwNotFoundException('Staffing Request Not Found');
			}

			await releaseSlot(staffingRequest._id);
			await staffingRequest.delete();
			await invalidateStaffingRequestCaches(staffingRequest.id);

			return res.sendStatus(status.NO_CONTENT);
		} catch (e) {
			return next(e);
		}
	},
);

export default router;
