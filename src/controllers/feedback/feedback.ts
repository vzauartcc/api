import { Router, type NextFunction, type Request, type Response } from 'express';
import {
	throwBadRequestException,
	throwForbiddenException,
	throwNotFoundException,
} from '../../helpers/errors.js';
import { getUsersWithPrivacy } from '../../helpers/mongodb.js';
import { clearCacheKey, clearCachePrefix } from '../../helpers/redis.js';
import { isSeniorStaff } from '../../middleware/auth.js';
import getUser from '../../middleware/user.js';
import { ACTION_TYPE, DossierModel } from '../../models/dossier.js';
import { FeedbackModel } from '../../models/feedback.js';
import { NotificationModel } from '../../models/notification.js';
import status from '../../types/status.js';

const router = Router();

router.get('/', getUser, isSeniorStaff, async (req: Request, res: Response, next: NextFunction) => {
	try {
		const page = +(req.query['page'] as string) || 1;
		const limit = +(req.query['limit'] as string) || 20;

		const amount = await FeedbackModel.countDocuments({
			$or: [{ approved: true }, { deleted: true }],
		})
			.cache('5 minutes', 'feedback-count')
			.exec();
		const feedback = await FeedbackModel.find({
			$or: [{ approved: true }, { deleted: true }],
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
		const page = +(req.query['page'] as string) || 1;
		const limit = +(req.query['limit'] as string) || 10;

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

router.post('/', getUser, async (req: Request, res: Response, next: NextFunction) => {
	// Submit feedback
	console.log(req.body);
	try {
		const { controller, rating, position, comments } = req.body ?? {};

		if (
			controller === undefined ||
			controller === null ||
			rating === undefined ||
			rating === null ||
			position === undefined ||
			position === null ||
			typeof comments !== 'string' ||
			comments.trim() === ''
		) {
			// Validation
			throwBadRequestException('All fields are required');
		}

		if (req.body.comments && req.body.comments.length > 5000) {
			throwBadRequestException('Comments section too long');
		}

		if (`${req.body.controller}` === `${req.user.cid}`) {
			throwForbiddenException('You cannot submit feedback about yourself');
		}

		await FeedbackModel.create({
			name: req.user.name,
			email: req.user.email,
			submitter: req.user.cid,
			controllerCid: req.body.controller,
			rating: req.body.rating,
			position: req.body.position,
			comments: req.body.comments,
			anonymous: req.body.anon,
			approved: false,
		});

		await clearCacheKey('feedback-count');
		await clearCacheKey('feedback-unapproved');
		await clearCachePrefix('stats');

		await DossierModel.create({
			by: req.user.cid,
			affected: req.body.controller,
			action: `%b submitted feedback about %a.`,
			actionType: ACTION_TYPE.SUBMIT_FEEDBACK,
		});

		return res.status(status.CREATED).json();
	} catch (e) {
		return next(e);
	}
});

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
			if (!req.params['id'] || req.params['id'] === 'undefined') {
				throwBadRequestException('Invalid ID');
			}

			const approved = await FeedbackModel.findOneAndUpdate(
				{ _id: req.params['id'] },
				{
					approved: true,
					reviewerCid: req.user.cid,
				},
			)
				.populate('controller', 'cid')
				.exec();

			if (!approved) {
				throwNotFoundException('Feedback Entry Not Found');
			}

			await clearCachePrefix('feedback');
			await clearCachePrefix('stats');

			await NotificationModel.create({
				recipient: approved.controller!.cid,
				read: false,
				title: 'New Feedback Received',
				content: `You have received new feedback from ${approved.anonymous ? '<b>Anonymous</b>' : '<b>' + approved.name + '</b>'}.`,
				link: '/dash/feedback',
			});

			clearCachePrefix(`notifications-${approved.controller!.cid}`);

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
			if (!req.params['id'] || req.params['id'] === 'undefined') {
				throwBadRequestException('Invalid ID');
			}

			const feedback = await FeedbackModel.findOne({ _id: req.params['id'] }).exec();
			if (!feedback) {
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
