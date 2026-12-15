import { Router, type NextFunction, type Request, type Response } from 'express';
import { body, validationResult } from 'express-validator';
import {
	throwBadRequestException,
	throwConflictException,
	throwNotFoundException,
} from '../../helpers/errors.js';
import { sanitizeInput } from '../../helpers/html.js';
import { clearCacheKey, clearCachePrefix } from '../../helpers/redis.js';
import { requireObjectId } from '../../helpers/validation.js';
import { isManagement } from '../../middleware/auth.js';
import getUser, { requireUser } from '../../middleware/user.js';
import { AbsenceModel } from '../../models/absence.js';
import { ACTION_TYPE, DossierModel } from '../../models/dossier.js';
import { NotificationModel } from '../../models/notification.js';
import { UserModel } from '../../models/user.js';
import status from '../../types/status.js';

const router = Router();

const isParseable = (value: unknown) => !Number.isNaN(Date.parse(String(value)));

const isFutureDate = (value: unknown) => {
	const time = Date.parse(String(value));

	return !Number.isNaN(time) && time > Date.now();
};

const absenceValidation = [
	body('controller')
		.custom((value) => Number.isInteger(Number(value)) && Number(value) > 0)
		.withMessage('Controller CID must be a positive integer')
		.toInt(),
	body('expirationDate')
		.custom(isParseable)
		.withMessage('Invalid expiration date')
		.bail()
		.custom(isFutureDate)
		.withMessage('Expiration date must be in the future'),
	body('reason')
		.isString()
		.withMessage('Reason is required')
		.bail()
		.trim()
		.notEmpty()
		.withMessage('Reason is required')
		.isLength({ max: 500 })
		.withMessage('Reason must not exceed 500 characters'),
];

router.get('/', getUser, isManagement, async (_req: Request, res: Response, next: NextFunction) => {
	try {
		const absences = await AbsenceModel.find({
			expirationDate: {
				$gte: new Date(),
			},
			deleted: false,
		})
			.populate('user', 'fname lname cid')
			.sort({
				expirationDate: 'asc',
			})
			.lean()
			.cache('10 minutes', 'absences')
			.exec();

		return res.status(status.OK).json(absences);
	} catch (e) {
		return next(e);
	}
});

router.post(
	'/',
	getUser,
	isManagement,
	absenceValidation,
	async (req: Request, res: Response, next: NextFunction) => {
		try {
			const user = requireUser(req);
			const errors = validationResult(req);
			if (!errors.isEmpty()) {
				throwBadRequestException(
					errors
						.array()
						.map((e) => e.msg)
						.join(', '),
				);
			}

			const body = req.body ?? {};
			const controller = Number(body.controller);
			const expirationDate = new Date(body.expirationDate as string);
			const reason = sanitizeInput(body.reason as string).trim();

			if (!reason) {
				throwBadRequestException('Reason is required');
			}

			const controllerExists = await UserModel.exists({ cid: controller, member: true }).exec();

			if (!controllerExists) {
				throwBadRequestException('Controller is not an active member');
			}

			const activeAbsence = await AbsenceModel.exists({
				controller,
				deleted: false,
				expirationDate: { $gte: new Date() },
			}).exec();

			if (activeAbsence) {
				throwConflictException('Controller already has an active leave of absence');
			}

			await AbsenceModel.create({ controller, reason, expirationDate });
			await clearCacheKey('absences');
			await clearCachePrefix('stats');
			await clearCachePrefix('user');

			await NotificationModel.create({
				recipient: controller,
				title: 'Leave of Absence granted',
				read: false,
				content: `You have been granted a Leave of Absence until <b>${expirationDate.toLocaleString(
					'en-US',
					{
						month: 'long',
						day: 'numeric',
						year: 'numeric',
						timeZone: 'UTC',
					},
				)}</b>.`,
			});

			await clearCachePrefix(`notifications-${controller}`);

			await DossierModel.create({
				by: user.cid,
				affected: controller,
				action: `%b added a leave of absence for %a until ${expirationDate.toLocaleDateString()}: ${reason}`,
				actionType: ACTION_TYPE.CREATE_LOA,
			});

			return res.status(status.CREATED).json();
		} catch (e) {
			return next(e);
		}
	},
);

router.delete(
	'/:id',
	getUser,
	isManagement,
	async (req: Request, res: Response, next: NextFunction) => {
		try {
			const user = requireUser(req);
			const id = requireObjectId(req.params['id']);

			const absence = await AbsenceModel.findOne({ _id: id }).exec();
			if (!absence) {
				throwNotFoundException('Absence not found');
			}

			await absence.delete();
			await clearCacheKey('absences');
			await clearCachePrefix('stats');
			await clearCachePrefix('user');

			await DossierModel.create({
				by: user.cid,
				affected: absence.controller,
				action: `%b deleted the leave of absence for %a.`,
				actionType: ACTION_TYPE.DELETE_LOA,
			});

			return res.sendStatus(status.NO_CONTENT);
		} catch (e) {
			return next(e);
		}
	},
);

export default router;
