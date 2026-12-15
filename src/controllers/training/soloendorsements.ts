import { Router, type NextFunction, type Request, type Response } from 'express';
import { DateTime } from 'luxon';
import {
	throwBadRequestException,
	throwInternalServerErrorException,
	throwNotFoundException,
} from '../../helpers/errors.js';
import { clearCachePrefix } from '../../helpers/redis.js';
import { parseDate, requireCid, requireObjectId } from '../../helpers/validation.js';
import { vatusaApi } from '../../helpers/vatusa.js';
import zau, { ZAU_FACILITIES } from '../../helpers/zau.js';
import { isInstructor, isTrainingStaff } from '../../middleware/auth.js';
import getUser, { requireUser } from '../../middleware/user.js';
import { ACTION_TYPE, DossierModel } from '../../models/dossier.js';
import { NotificationModel } from '../../models/notification.js';
import { SoloEndorsementModel } from '../../models/soloEndorsement.js';
import { UserModel } from '../../models/user.js';
import status from '../../types/status.js';

const router = Router();

const SOLO_POSITION_REGEX = /^[A-Z]{2,3}(_[A-Z0-9]{1,3})?_(DEL|GND|TWR|APP|DEP|CTR)$/;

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
			const id = requireObjectId(req.params['id']);

			const solo = await SoloEndorsementModel.findOne({
				_id: id,
				deleted: false,
			})
				.populate('student', 'fname lname')
				.populate('instructor', 'fname lname')
				.lean({ virtuals: true })
				.cache('10 minutes', `solo-${id}`)
				.exec();

			if (!solo) {
				throwNotFoundException('Solo Endorsement Not Found');
			}

			return res.status(status.OK).json(solo);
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
			const user = requireUser(req);
			if (!req.body.student || !req.body.position || !req.body.expirationDate) {
				throwBadRequestException('All fields are required');
			}

			const studentCid = requireCid(req.body.student);
			const endDate = parseDate(req.body.expirationDate, 'expiration date');

			if (
				typeof req.body.position !== 'string' ||
				!SOLO_POSITION_REGEX.test(req.body.position.toUpperCase()) ||
				!ZAU_FACILITIES.includes(req.body.position.slice(0, 3).toUpperCase())
			) {
				throwBadRequestException('Invalid position');
			}

			const position = req.body.position.toUpperCase();

			if (endDate.getTime() <= Date.now()) {
				throwBadRequestException('Expiration date must be in the future');
			}

			const student = await UserModel.findOne({ cid: studentCid }).exec();
			if (!student) {
				throwNotFoundException('Student Not Found');
			}

			const today = new Date();
			const maxDate = new Date(
				Date.UTC(today.getUTCFullYear(), today.getUTCMonth(), today.getUTCDate() + 45),
			);

			if (endDate.getTime() > maxDate.getTime()) {
				throwBadRequestException('Solo endorsements cannot be issued for more than 45 days');
			}

			if (zau.isProd) {
				try {
					await vatusaApi.post('/solo', {
						cid: student.cid,
						position,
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
				instructorCid: user.cid,
				position,
				vatusaId: 0,
				expires: endDate,
			});

			await clearCachePrefix('solos');

			await NotificationModel.create({
				recipient: solo.studentCid,
				read: false,
				title: 'Solo Endorsement Issued',
				content: `You have been issued a solo endorsement for <b>${solo.position}</b> by <b>${user.name}</b>. It will expire on ${DateTime.fromJSDate(solo.expires).toUTC().toFormat(zau.DATE_FORMAT)}`,
			});

			await clearCachePrefix(`notifications-${solo.studentCid}`);

			await DossierModel.create({
				by: user.cid,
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
			const user = requireUser(req);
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
			}).exec();
			if (!solo) {
				throwNotFoundException('Solo Endorsement Not Found');
			}

			const oldDate = new Date(
				Date.UTC(
					solo.createdAt.getUTCFullYear(),
					solo.createdAt.getUTCMonth(),
					solo.createdAt.getUTCDate() + 90,
				),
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

				solo.vatusaId = 0;
			}

			solo.expires = newEndDate;
			solo.notified = false;

			await solo.save();

			await clearCachePrefix('solo');

			await NotificationModel.create({
				recipient: solo.studentCid,
				read: false,
				title: 'Solo Endorsement Extended',
				content: `You have been issued a solo endorsement for <b>${solo.position}</b> has been extended and will now expire on ${DateTime.fromJSDate(solo.expires).toUTC().toFormat(zau.DATE_FORMAT)}`,
			});

			await clearCachePrefix(`notifications-${solo.studentCid}`);

			await DossierModel.create({
				by: user.cid,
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
	isInstructor,
	async (req: Request, res: Response, next: NextFunction) => {
		try {
			const user = requireUser(req);
			const id = requireObjectId(req.params['id']);

			const solo = await SoloEndorsementModel.findOne({
				_id: id,
				deleted: false,
			}).exec();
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
				by: user.cid,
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
