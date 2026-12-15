import { Router, type NextFunction, type Request, type Response } from 'express';
import { isValidObjectId } from 'mongoose';
import {
	throwBadRequestException,
	throwForbiddenException,
	throwNotFoundException,
} from '../../helpers/errors.js';
import { clearCachePrefix } from '../../helpers/redis.js';
import { isSeniorStaff } from '../../middleware/auth.js';
import getUser, { requireUser } from '../../middleware/user.js';
import { milestoneTypes, TrainingRequestMilestoneModel } from '../../models/trainingMilestone.js';
import { UserModel } from '../../models/user.js';
import status from '../../types/status.js';

const router = Router();

const parseBoolean = (value: unknown) =>
	value === true || value === 'true' || value === 1 || value === '1';

const isBooleanLike = (value: unknown) =>
	value === undefined || [true, false, 1, 0, '1', '0', 'true', 'false'].includes(value as boolean);

function isValidMilestone(body: any): boolean {
	const code = typeof body?.code === 'string' ? body.code.trim() : '';
	const name = typeof body?.name === 'string' ? body.name.trim() : '';
	const certCode = typeof body?.certCode === 'string' ? body.certCode.trim() : '';
	const rating = Number(body?.rating);

	return (
		code.length > 0 &&
		code.length <= 4 &&
		name.length > 0 &&
		name.length <= 200 &&
		certCode.length > 0 &&
		certCode.length <= 20 &&
		Number.isInteger(rating) &&
		rating >= 0 &&
		rating <= 5 &&
		isBooleanLike(body?.isActive) &&
		milestoneTypes.includes(body?.type?.toLowerCase())
	);
}

async function createMilestone(body: any) {
	try {
		return await TrainingRequestMilestoneModel.create({
			code: body.code.trim().toUpperCase(),
			name: body.name.trim(),
			rating: Number(body.rating),
			certCode: body.certCode.trim().toLowerCase(),
			isActive: true,
			type: body.type.toLowerCase(),
			order: 99,
		});
	} catch (e: any) {
		if (e?.code === 11000) {
			throwBadRequestException('Milestone already exists');
		}

		throw e;
	}
}

router.get('/', getUser, async (req: Request, res: Response, next: NextFunction) => {
	try {
		const authUser = requireUser(req);
		const user = await UserModel.findOne({ cid: authUser.cid })
			.select('trainingMilestones rating')
			.populate('trainingMilestones', 'code name rating')
			.lean()
			.cache('10 minutes', `milestone-users-${authUser.cid}`)
			.exec();

		const milestones = await TrainingRequestMilestoneModel.find()
			.sort({ rating: 'asc', code: 'asc' })
			.lean()
			.cache('1 day', `milestones`)
			.exec();

		return res.status(status.OK).json({ user, milestones, milestoneTypes });
	} catch (e) {
		return next(e);
	}
});

router.post(
	'/',
	getUser,
	isSeniorStaff,
	async (req: Request, res: Response, next: NextFunction) => {
		try {
			if (!isValidMilestone(req.body) || req.body.name.trim().toUpperCase() === 'UNKNOWN') {
				throwBadRequestException('Invalid request');
			}

			const existing = await TrainingRequestMilestoneModel.findOne({
				code: req.body.code.trim().toUpperCase(),
			})
				.lean()
				.exec();

			if (existing) {
				throwBadRequestException('Milestone already exists');
			}

			const milestone = await createMilestone(req.body);

			await clearCachePrefix('milestone');

			return res.status(status.CREATED).json(milestone);
		} catch (e) {
			return next(e);
		}
	},
);

router.patch(
	'/order',
	getUser,
	isSeniorStaff,
	async (req: Request, res: Response, next: NextFunction) => {
		try {
			if (!Array.isArray(req.body) || !req.body.every((id) => typeof id === 'string')) {
				throwBadRequestException('Invalid request');
			}

			const data = [...new Set<string>(req.body)];

			if (data.length === 0 || data.length > 200 || !data.every((id) => isValidObjectId(id))) {
				throwBadRequestException('Invalid request');
			}

			const ops = data.map((id, index) => ({
				updateOne: {
					filter: { _id: id },
					update: { $set: { order: index } },
				},
			}));

			await TrainingRequestMilestoneModel.bulkWrite(ops);

			await clearCachePrefix('milestone');
			return res.status(status.OK).json();
		} catch (e) {
			return next(e);
		}
	},
);

router.patch(
	'/:id',
	getUser,
	isSeniorStaff,
	async (req: Request, res: Response, next: NextFunction) => {
		try {
			if (!isValidObjectId(req.params['id'])) {
				throwBadRequestException('Invalid ID');
			}

			if (!isValidMilestone(req.body)) {
				throwBadRequestException('Invalid request');
			}

			const milestone = await TrainingRequestMilestoneModel.findById(req.params['id']).exec();
			if (!milestone) {
				throwNotFoundException('Milestone Not Found');
			}

			const code = req.body.code.trim().toUpperCase();

			if (milestone.code === 'UNKNOWN' || code === 'UNKNOWN') {
				throwForbiddenException('Milestone Cannot Be Modified');
			}

			if (code !== milestone.code) {
				const existing = await TrainingRequestMilestoneModel.findOne({ code }).lean().exec();

				if (existing) {
					throwBadRequestException('Milestone already exists');
				}
			}

			milestone.code = code;
			milestone.name = req.body.name.trim();
			milestone.rating = Number(req.body.rating);
			milestone.certCode = req.body.certCode.trim().toLowerCase();
			milestone.type = req.body.type.toLowerCase();

			if (req.body.isActive !== undefined) {
				milestone.isActive = parseBoolean(req.body.isActive);
			}

			const updated = await milestone.save();

			await clearCachePrefix('milestone');

			return res.status(status.OK).json(updated);
		} catch (e) {
			return next(e);
		}
	},
);

export default router;
