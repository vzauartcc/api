import { Router, type NextFunction, type Request, type Response } from 'express';
import { body, validationResult } from 'express-validator';
import {
	throwBadRequestException,
	throwConflictException,
	throwForbiddenException,
	throwNotFoundException,
	throwTooManyRequestsException,
} from '../../helpers/errors.js';
import { sanitizeInput, stripTags } from '../../helpers/html.js';
import { getUsersWithPrivacy } from '../../helpers/mongodb.js';
import { clearCacheKey, clearCachePrefix } from '../../helpers/redis.js';
import { parsePagination, requireObjectId } from '../../helpers/validation.js';
import { isSeniorStaff } from '../../middleware/auth.js';
import getUser from '../../middleware/user.js';
import { ACTION_TYPE, DossierModel } from '../../models/dossier.js';
import { FeedbackModel } from '../../models/feedback.js';
import { NotificationModel } from '../../models/notification.js';
import { UserModel } from '../../models/user.js';
import status from '../../types/status.js';

const router = Router();

const FEEDBACK_RATE_LIMIT = 5;
const FEEDBACK_RATE_WINDOW_SECONDS = 24 * 60 * 60;

function feedbackRateLimitKey(cid: number) {
	return `FEEDBACK:${cid}`;
}

// validator.js validators stringify input, so check the raw value.
function isIntInRange(value: unknown, min: number, max = Number.MAX_SAFE_INTEGER) {
	const numeric =
		typeof value === 'number' || typeof value === 'string' ? Number(value) : Number.NaN;

	return Number.isInteger(numeric) && numeric >= min && numeric <= max;
}

const submitFeedbackValidation = [
	body('controller')
		.custom((value) => isIntInRange(value, 1))
		.withMessage('Invalid controller')
		.toInt(),
	body('rating')
		.custom((value) => isIntInRange(value, 1, 5))
		.withMessage('Rating must be an integer between 1 and 5')
		.toInt(),
	body('position')
		.isString()
		.withMessage('Position is required')
		.bail()
		.trim()
		.notEmpty()
		.withMessage('Position is required')
		.isLength({ max: 100 })
		.withMessage('Position should not exceed 100 characters'),
	body('comments')
		.isString()
		.withMessage('Comments are required')
		.bail()
		.custom((value: string) => value.trim() !== '')
		.withMessage('Comments are required')
		.isLength({ max: 5000 })
		.withMessage('Comments section too long'),
	body('anon')
		.optional({ values: 'null' })
		.custom((value: unknown) => typeof value === 'boolean')
		.withMessage('Invalid anonymous flag'),
];

router.get('/', getUser, isSeniorStaff, async (req: Request, res: Response, next: NextFunction) => {
	try {
		const { page, limit } = parsePagination(req.query, { page: 1, limit: 20 });

		const amount = await FeedbackModel.countDocuments({
			approved: true,
			deleted: { $ne: true },
		})
			.cache('5 minutes', 'feedback-count')
			.exec();
		const feedback = await FeedbackModel.find({
			approved: true,
			deleted: { $ne: true },
		})
			.skip(limit * (page - 1))
			.limit(limit)
			.sort({ createdAt: 'desc' })
			.populate('controller', 'fname lname cid')
			.populate('reviewer', 'cid fname lname')
			.lean()
			.cache('10 minutes', `feedback-all-${page}-${limit}`)
			.exec();

		return res.status(status.OK).json({ amount, feedback });
	} catch (e) {
		return next(e);
	}
});

router.get('/own', getUser, async (req: Request, res: Response, next: NextFunction) => {
	try {
		const { page, limit } = parsePagination(req.query, { page: 1, limit: 10 });

		const amount = await FeedbackModel.countDocuments({
			approved: true,
			controllerCid: req.user.cid,
		})
			.cache('10 minutes', `feedback-user-${req.user.cid}-count`)
			.exec();
		const feedback = await FeedbackModel.aggregate([
			{
				$match: {
					controllerCid: req.user.cid,
					approved: true,
				},
			},
			{
				$project: {
					controller: 1,
					position: 1,
					rating: 1,
					comments: 1,
					createdAt: 1,
					anonymous: 1,
					name: { $cond: ['$anonymous', '$$REMOVE', '$name'] }, // Conditionally remove name if submitter wishes to remain anonymous
				},
			},
			{ $sort: { createdAt: -1 } },
			{ $skip: limit * (page - 1) },
			{ $limit: limit },
		])
			.cache('10 minutes', `feedback-${req.user.cid}-${page}-${limit}`)
			.exec();

		return res.status(status.OK).json({ feedback, amount });
	} catch (e) {
		return next(e);
	}
});

router.post(
	'/',
	getUser,
	submitFeedbackValidation,
	async (req: Request, res: Response, next: NextFunction) => {
		// Submit feedback
		try {
			const errors = validationResult(req);
			if (!errors.isEmpty()) {
				throwBadRequestException(
					errors
						.array()
						.map((e) => e.msg)
						.join(', '),
				);
			}

			const {
				controller: controllerCid,
				rating,
				position,
				comments,
				anon,
			} = (req.body ?? {}) as {
				controller: number;
				rating: number;
				position: string;
				comments: string;
				anon?: boolean;
			};

			if (controllerCid === req.user.cid) {
				throwForbiddenException('You cannot submit feedback about yourself');
			}

			const cleanComments = sanitizeInput(comments);

			if (!cleanComments.trim()) {
				throwBadRequestException('Comments are required');
			}

			const controllerExists = await UserModel.exists({
				cid: controllerCid,
				$or: [{ member: true }, { roleCodes: 'ace' }],
			}).exec();

			if (!controllerExists) {
				throwBadRequestException('Controller not found');
			}

			const rateLimitKey = feedbackRateLimitKey(req.user.cid);
			let submissions: number | null = null;

			try {
				submissions = await req.app.redis.incr(rateLimitKey);

				if (submissions === 1) {
					await req.app.redis.expire(rateLimitKey, FEEDBACK_RATE_WINDOW_SECONDS);
				}
			} catch (e) {
				// Fail open on Redis errors.
				console.warn(`Feedback rate limit unavailable for CID ${req.user.cid}:`, e);
			}

			if (submissions !== null && submissions > FEEDBACK_RATE_LIMIT) {
				throwTooManyRequestsException(
					`You have submitted the maximum of ${FEEDBACK_RATE_LIMIT} feedback entries in the past 24 hours.`,
				);
			}

			await FeedbackModel.create({
				name: req.user.name,
				email: req.user.email,
				submitter: req.user.cid,
				controllerCid,
				rating,
				position,
				comments: cleanComments,
				anonymous: anon === true,
				approved: false,
			});

			await clearCacheKey('feedback-count');
			await clearCacheKey('feedback-unapproved');
			await clearCachePrefix('stats');

			await DossierModel.create({
				by: req.user.cid,
				affected: controllerCid,
				action: `%b submitted feedback about %a.`,
				actionType: ACTION_TYPE.SUBMIT_FEEDBACK,
			});

			return res.status(status.CREATED).json();
		} catch (e) {
			return next(e);
		}
	},
);

router.get('/controllers', getUser, async (req: Request, res: Response, next: NextFunction) => {
	// Controller list on feedback page, and used in various other places to only return a trimmed list of controllers
	try {
		const allUsers = await getUsersWithPrivacy(req.user, {
			deleted: false,
			$or: [{ member: true }, { roleCodes: 'ace' }],
		});
		const controllers = [];

		for (const user of allUsers) {
			controllers.push({
				_id: user.id,
				fname: user.fname,
				lname: user.lname,
				cid: user.cid,
				rating: user.rating,
				vis: user.vis,
				name: `${user.fname} ${user.lname}`,
			});
		}

		controllers.sort(
			(a, b) => a.lname.localeCompare(b.lname) || a.fname.localeCompare(b.lname) || a.cid - b.cid,
		);

		return res.status(status.OK).json(controllers);
	} catch (e) {
		return next(e);
	}
});

router.get(
	'/unapproved',
	getUser,
	isSeniorStaff,
	async (_req: Request, res: Response, next: NextFunction) => {
		// Get all unapproved feedback
		try {
			const feedback = await FeedbackModel.find({ deletedAt: null, approved: false })
				.populate('controller', 'fname lname cid')
				.sort({ createdAt: 'desc' })
				.lean()
				.cache('1 minute', 'feedback-unapproved')
				.exec();

			return res.status(status.OK).json(feedback);
		} catch (e) {
			return next(e);
		}
	},
);

router.patch(
	'/:id/approve',
	getUser,
	isSeniorStaff,
	async (req: Request, res: Response, next: NextFunction) => {
		// Approve feedback
		try {
			const id = requireObjectId(req.params['id']);

			const approved = await FeedbackModel.findOneAndUpdate(
				{ _id: id, approved: false, deleted: { $ne: true } },
				{
					approved: true,
					reviewerCid: req.user.cid,
				},
				{ new: true },
			).exec();

			if (!approved) {
				const exists = await FeedbackModel.exists({ _id: id }).exec();

				if (exists) {
					throwConflictException('Feedback Already Moderated');
				}

				throwNotFoundException('Feedback Entry Not Found');
			}

			await clearCachePrefix('feedback');
			await clearCachePrefix('stats');

			try {
				await NotificationModel.create({
					recipient: approved.controllerCid,
					read: false,
					title: 'New Feedback Received',
					content: `You have received new feedback from ${approved.anonymous ? '<b>Anonymous</b>' : '<b>' + stripTags(approved.name) + '</b>'}.`,
					link: '/dash/feedback',
				});

				await clearCachePrefix(`notifications-${approved.controllerCid}`);
			} catch (e) {
				console.warn(`Failed to notify controller ${approved.controllerCid}:`, e);
			}

			await DossierModel.create({
				by: req.user.cid,
				affected: approved.controllerCid,
				action: `%b approved feedback for %a.`,
				actionType: ACTION_TYPE.APPROVE_FEEDBACK,
			});

			return res.status(status.OK).json();
		} catch (e) {
			return next(e);
		}
	},
);

router.patch(
	'/:id/reject',
	getUser,
	isSeniorStaff,
	async (req: Request, res: Response, next: NextFunction) => {
		// Reject feedback
		try {
			const id = requireObjectId(req.params['id']);

			const feedback = await FeedbackModel.findOne({
				_id: id,
				approved: { $ne: true },
				deleted: { $ne: true },
			}).exec();

			if (!feedback) {
				const exists = await FeedbackModel.exists({ _id: id }).exec();

				if (exists) {
					throwConflictException('Feedback Already Moderated');
				}

				throwNotFoundException('Feedback Entry Not Found');
			}

			feedback.reviewerCid = req.user.cid;

			await feedback.save();

			await feedback.delete();

			await clearCachePrefix('feedback');
			await clearCachePrefix('stats');

			await DossierModel.create({
				by: req.user.cid,
				affected: feedback.controllerCid,
				action: `%b rejected feedback for %a.`,
				actionType: ACTION_TYPE.REJECT_FEEDBACK,
			});

			return res.status(status.OK).json();
		} catch (e) {
			return next(e);
		}
	},
);

export default router;
