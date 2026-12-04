import { Router, type NextFunction, type Request, type Response } from 'express';
import { DateTime } from 'luxon';
import { getCacheInstance } from '../../app.js';
import {
	throwBadRequestException,
	throwInternalServerErrorException,
	throwNotFoundException,
} from '../../helpers/errors.js';
import { clearCachePrefix } from '../../helpers/redis.js';
import { vatusaApi } from '../../helpers/vatusa.js';
import zau from '../../helpers/zau.js';
import { isInstructor, isTrainingStaff } from '../../middleware/auth.js';
import getUser from '../../middleware/user.js';
import { ACTION_TYPE, DossierModel } from '../../models/dossier.js';
import { NotificationModel } from '../../models/notification.js';
import { SoloEndorsementModel } from '../../models/soloEndorsement.js';
import { UserModel } from '../../models/user.js';
import status from '../../types/status.js';

const router = Router();

router.get(
	'/',
	getUser,
	isTrainingStaff,
	async (_req: Request, res: Response, next: NextFunction) => {
		try {
			const solos = await SoloEndorsementModel.find({
				deleted: false,
			})
				.populate('student', 'fname lname')
				.populate('instructor', 'fname lname')
				.sort({ expires: 'desc' })
				.limit(50)
				.lean({ virtuals: true })
				.cache('10 minutes', 'solos')
				.exec();

			return res.status(status.OK).json(solos);
		} catch (e) {
			return next(e);
		}
	},
);

router.get(
	'/:id',
	getUser,
	isTrainingStaff,
	async (req: Request, res: Response, next: NextFunction) => {
		try {
			if (!req.params['id'] || req.params['id'] === 'undefined') {
				throwBadRequestException('Invalid ID');
			}

			const solos = await SoloEndorsementModel.findById(req.params['id'])
				.populate('student', 'fname lname')
				.populate('instructor', 'fname lname')
				.sort({ expires: 'desc' })
				.limit(50)
				.lean({ virtuals: true })
				.cache('10 minutes', `solo-${req.params['id']}`)
				.exec();

			return res.status(status.OK).json(solos);
		} catch (e) {
			return next(e);
		}
	},
);

router.post(
	'/',
	getUser,
	isTrainingStaff,
	async (req: Request, res: Response, next: NextFunction) => {
		try {
			if (!req.body.student || !req.body.position || !req.body.expirationDate) {
				throwBadRequestException('All fields are required');
			}

			if (!req.body.expirationDate || isNaN(Date.parse(req.body.expirationDate))) {
				throwBadRequestException('Invalid expiration date');
			}

			const student = await UserModel.findOne({ cid: req.body.student }).exec();
			if (!student) {
				throwNotFoundException('Student Not Found');
			}

			const today = new Date();
			const maxDate = new Date(
				today.getUTCFullYear(),
				today.getUTCMonth(),
				today.getUTCDate() + 45,
			);

			const endDate = new Date(req.body.expirationDate);

			if (endDate.getTime() > maxDate.getTime()) {
				throwBadRequestException('Solo endorsements cannot be issued for more than 45 days');
			}

			if (zau.isProd) {
				try {
					await vatusaApi.post('/solo', {
						cid: student.cid,
						position: req.body.position,
						expDate: DateTime.fromJSDate(endDate).toUTC().toFormat('yyyy-MM-dd'),
					});
				} catch (err) {
					throwInternalServerErrorException(
						(err as any).response?.data?.data?.msg || 'Error posting to VATUSA',
					);
				}
			}

			const solo = await SoloEndorsementModel.create({
				studentCid: student.cid,
				instructorCid: req.user.cid,
				position: req.body.position,
				vatusaId: 0, // VATUSA does not return any data during creation.
				expires: endDate,
			});

			await getCacheInstance().clear('solos');

			await NotificationModel.create({
				recipient: solo.studentCid,
				read: false,
				title: 'Solo Endorsement Issued',
				content: `You have been issued a solo endorsement for <b>${solo.position}</b> by <b>${req.user.name}</b>. It will expire on ${DateTime.fromJSDate(solo.expires).toUTC().toFormat(zau.DATE_FORMAT)}`,
			});

			await DossierModel.create({
				by: req.user.cid,
				affected: solo.studentCid,
				action: `%b issued a solo endorsement for %a to work ${solo.position} until ${DateTime.fromJSDate(solo.expires).toUTC().toFormat(zau.DATE_FORMAT)}`,
				actionType: ACTION_TYPE.CREATE_SOLO_ENDORSEMENT,
			});

			return res.status(status.CREATED).json();
		} catch (e) {
			return next(e);
		}
	},
);

router.patch(
	'/:id',
	getUser,
	isInstructor,
	async (req: Request, res: Response, next: NextFunction) => {
		try {
			if (!req.params['id'] || req.params['id'] === 'undefined') {
				throwBadRequestException('Invalid ID');
			}

			if (
				!req.body.expirationDate ||
				isNaN(Date.parse(req.body.expirationDate)) ||
				!req.body.confirmation ||
				req.body.confirmation !== true
			) {
				throwBadRequestException('All fields are required');
			}

			const newEndDate = new Date(req.body.expirationDate);

			const solo = await SoloEndorsementModel.findOne({
				_id: req.params['id'],
				deleted: false,
			})
				.cache('10 minutes', `solo-${req.params['id']}`)
				.exec();
			if (!solo) {
				throwNotFoundException('Solo Endorsement Not Found');
			}

			const oldDate = new Date(
				solo.createdAt.getUTCFullYear(),
				solo.createdAt.getUTCMonth(),
				solo.createdAt.getUTCDate() + 90,
			);

			if (newEndDate.getTime() <= solo.expires.getTime()) {
				throwBadRequestException(
					'New expiration date cannot be less than or equal to current expiration date.',
				);
			}

			if (newEndDate.getTime() >= oldDate.getTime()) {
				throwBadRequestException(
					'New expiation date cannot be more than 90 days from the initial endorsement date.',
				);
			}

			if (zau.isProd) {
				if (solo.vatusaId !== 0) {
					try {
						await vatusaApi.delete(`/solo?id=${solo.vatusaId}`);
					} catch (err) {
						// The old endorsement is replaced by the POST below, so a failed delete is not fatal.
						console.error('error deleting vatusa solo during extension', {
							id: solo.id,
							vatusaId: solo.vatusaId,
							err,
						});
					}
				}

				try {
					await vatusaApi.post('/solo', {
						cid: solo.studentCid,
						position: solo.position,
						expDate: DateTime.fromJSDate(newEndDate).toUTC().toFormat('yyyy-MM-dd'),
					});
				} catch (err) {
					// Local record stays at its old expiry so the extension can be retried.
					console.error('error extending vatusa solo', {
						id: solo.id,
						vatusaId: solo.vatusaId,
						err,
					});

					throwInternalServerErrorException(
						'Error updating VATUSA, manually check VATUSA and verify.',
					);
				}

				solo.vatusaId = 0; // VATUSA does not return any data during creation.
			}

			solo.expires = newEndDate;

			await solo.save();

			await clearCachePrefix('solo');

			await NotificationModel.create({
				recipient: solo.studentCid,
				read: false,
				title: 'Solo Endorsement Extended',
				content: `You have been issued a solo endorsement for <b>${solo.position}</b> has been extended and will now expire on ${DateTime.fromJSDate(solo.expires).toUTC().toFormat(zau.DATE_FORMAT)}`,
			});

			await DossierModel.create({
				by: req.user.cid,
				affected: solo.studentCid,
				action: `%b extended a solo endorsement for %a to work ${solo.position} until ${DateTime.fromJSDate(solo.expires).toUTC().toFormat(zau.DATE_FORMAT)}`,
				actionType: ACTION_TYPE.EXTEND_SOLO_ENDORSEMENT,
			});

			return res.status(status.OK).json();
		} catch (e) {
			return next(e);
		}
	},
);

router.delete(
	'/:id',
	getUser,
	isTrainingStaff,
	async (req: Request, res: Response, next: NextFunction) => {
		try {
			if (!req.params['id'] || req.params['id'] === 'undefined') {
				throwBadRequestException('Invalid ID');
			}

			const solo = await SoloEndorsementModel.findOne({
				_id: req.params['id'],
				deleted: false,
			})
				.cache('10 minutes', `solo-${req.params['id']}`)
				.exec();
			if (!solo) {
				throwNotFoundException('Solo Endorsement Not Found');
			}

			// Remote first: a VATUSA failure leaves the local record intact and retryable.
			if (zau.isProd && solo.vatusaId) {
				try {
					await vatusaApi.delete(`/solo?id=${solo.vatusaId}`);
				} catch (err) {
					console.error('VATUSA solo delete failed', {
						id: solo.id,
						vatusaId: solo.vatusaId,
						err,
					});

					throwInternalServerErrorException(
						'Error deleting from VATUSA, manually check and verify on VATUSA',
					);
				}
			}

			await solo.delete();

			await clearCachePrefix('solo');

			await DossierModel.create({
				by: req.user.cid,
				affected: solo.studentCid,
				action: `%b deleted a solo endorsement for %a to work ${solo.position} until ${DateTime.fromJSDate(solo.expires).toUTC().toFormat(zau.DATE_FORMAT)}`,
				actionType: ACTION_TYPE.DELETE_SOLO_ENDORSEMENT,
			});

			return res.sendStatus(status.NO_CONTENT);
		} catch (e) {
			return next(e);
		}
	},
);

export default router;
