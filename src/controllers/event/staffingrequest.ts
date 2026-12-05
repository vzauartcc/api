import { Router, type NextFunction, type Request, type Response } from 'express';
import {
	throwBadRequestException,
	throwNotFoundException,
	throwTooManyRequestsException,
} from '../../helpers/errors.js';
import { sendMail } from '../../helpers/mailer.js';
import { clearCacheKey, clearCachePrefix } from '../../helpers/redis.js';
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
const pendingCountCacheKey = (cid: number | string) => `${COUNT_CACHE_PREFIX}-pending-${cid}`;

const invalidateStaffingRequestCaches = async (staffingRequestId?: string) => {
	await clearCachePrefix(COUNT_CACHE_PREFIX);
	await clearCachePrefix(LIST_CACHE_PREFIX);

	if (staffingRequestId) {
		await clearCacheKey(`staffing-request-${staffingRequestId}`);
	}
};

router.get('/', async (req: Request, res: Response, next: NextFunction) => {
	try {
		const page = +(req.query['page'] as string) || 1;
		const limit = +(req.query['limit'] as string) || 10;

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
				.cache('10 minutes', `staffing-requests-${page}-${limit}`)
				.exec();
		}

		return res.status(status.OK).json({ amount: count, requests });
	} catch (e) {
		return next(e);
	}
});

router.get('/upcoming', async (req: Request, res: Response, next: NextFunction) => {
	try {
		const page = +(req.query['page'] as string) || 1;
		const limit = +(req.query['limit'] as string) || 10;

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
				.skip(limit * (page - 1))
				.limit(limit)
				.sort({ date: 'desc' })
				.lean()
				.cache('10 minutes', `staffing-requests-upcoming-${page}-${limit}`)
				.exec();
		}

		return res.status(status.OK).json({ amount: count, requests });
	} catch (e) {
		return next(e);
	}
});

router.get('/:id', async (req: Request, res: Response, next: NextFunction) => {
	try {
		if (!req.params['id'] || req.params['id'] === 'undefined') {
			throwBadRequestException('Invalid ID');
		}

		const staffingRequest = await StaffingRequestModel.findById(req.params['id'])
			.cache('10 minutes', `staffing-request-${req.params['id']}`)
			.exec();

		if (!staffingRequest) {
			throwNotFoundException('Staffing Request Not Found');
		}
		return res.status(status.OK).json(staffingRequest);
	} catch (e) {
		return next(e);
	}
});

router.post('/', getUser, async (req: Request, res: Response, next: NextFunction) => {
	// Submit staffing request
	try {
		if (!req.body.vaName || !req.body.date || !req.body.pilots || !req.body.route) {
			// Validation
			throwBadRequestException('Missing field');
		}

		if (isNaN(req.body.pilots)) {
			throwBadRequestException('Invalid pilot count');
		}

		const count = await StaffingRequestModel.countDocuments({
			accepted: false,
			name: req.user.name,
			email: req.user.email,
		})
			.cache('5 minutes', pendingCountCacheKey(req.user.cid))
			.exec();

		if (count >= 3) {
			throwTooManyRequestsException(
				'You have reached the maximum limit of staffing requests with a pending status.',
			);
		}

		const newRequest = await StaffingRequestModel.create({
			vaName: req.body.vaName,
			name: req.user.name,
			email: req.user.email,
			date: req.body.date,
			pilots: req.body.pilots,
			route: req.body.route,
			description: req.body.description,
			accepted: false,
		});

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
});

router.put(
	'/:id',
	getUser,
	isEventsTeam,
	async (req: Request, res: Response, next: NextFunction) => {
		try {
			if (!req.params['id'] || req.params['id'] === 'undefined') {
				throwBadRequestException('Invalid ID');
			}

			const staffingRequest = await StaffingRequestModel.findById(req.params['id'])
				.cache('1 minute', `staffing-request-${req.params['id']}`)
				.exec();

			if (!staffingRequest) {
				throwNotFoundException('Staffing Request Not Found');
			}

			staffingRequest.vaName = req.body.vaName;
			staffingRequest.name = req.body.name;
			staffingRequest.email = req.body.email;
			staffingRequest.date = req.body.date;
			staffingRequest.pilots = req.body.pilots;
			staffingRequest.route = req.body.route;
			staffingRequest.description = req.body.description;
			staffingRequest.accepted = req.body.accepted;

			await staffingRequest.save();
			await invalidateStaffingRequestCaches(staffingRequest.id);

			if (req.body.accepted) {
				sendMail({
					to: req.body.email,
					subject: `Staffing Request for ${req.body.vaName} accepted | Chicago ARTCC`,
					template: `staffingRequestAccepted`,
					context: {
						vaName: req.body.vaName,
						name: req.body.name,
						email: req.body.email,
						date: req.body.date,
						pilots: req.body.pilots,
						route: req.body.route,
						description: req.body.description,
					},
				});

				await DossierModel.create({
					by: req.user.cid,
					affected: -1,
					action: `%b approved a staffing request for ${req.body.vaName}.`,
					actionType: ACTION_TYPE.APPROVE_STAFFING_REQUEST,
				});
			} else {
				await DossierModel.create({
					by: req.user.cid,
					affected: -1,
					action: `%b rejected a staffing request for ${req.body.vaName}.`,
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
	async (req: Request, res: Response, next: NextFunction) => {
		try {
			if (!req.params['id'] || req.params['id'] === 'undefined') {
				throwBadRequestException('Invalid ID');
			}

			const staffingRequest = await StaffingRequestModel.findById(req.params['id'])
				.cache('1 minute', `staffing-request-${req.params['id']}`)
				.exec();

			if (!staffingRequest) {
				throwNotFoundException('Staffing Request Not Found');
			}

			await staffingRequest.delete();
			await invalidateStaffingRequestCaches(staffingRequest.id);

			return res.sendStatus(status.NO_CONTENT);
		} catch (e) {
			return next(e);
		}
	},
);

export default router;
