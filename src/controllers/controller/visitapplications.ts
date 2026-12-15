import { Router, type NextFunction, type Request, type Response } from 'express';
import {
	throwBadRequestException,
	throwForbiddenException,
	throwInternalServerErrorException,
	throwNotFoundException,
} from '../../helpers/errors.js';
import { sanitizeInput } from '../../helpers/html.js';
import { sendMailAndWait } from '../../helpers/mailer.js';
import { clearCacheKey, clearCachePrefix } from '../../helpers/redis.js';
import { requireObjectId } from '../../helpers/validation.js';
import { vatusaApi, type IVisitingStatus } from '../../helpers/vatusa.js';
import zau from '../../helpers/zau.js';
import { isManagement } from '../../middleware/auth.js';
import getUser, { requireUser } from '../../middleware/user.js';
import { ACTION_TYPE, DossierModel } from '../../models/dossier.js';
import { UserModel } from '../../models/user.js';
import { VisitApplicationModel } from '../../models/visitApplication.js';
import status from '../../types/status.js';
import { checkOI, clearUserCache, grantCerts, saveWithUniqueOi } from './utils.js';

const router = Router();

const VISIT_APPLICATION_COOLDOWN_DAYS = 30;
const VISIT_APPLICATION_COOLDOWN_MS = VISIT_APPLICATION_COOLDOWN_DAYS * 24 * 60 * 60 * 1000;

router.get('/', getUser, isManagement, async (_req: Request, res: Response, next: NextFunction) => {
	try {
		const applications = await VisitApplicationModel.find({
			deleted: { $ne: true },
		})
			.populate('user', 'cid fname lname history')
			.lean()
			.cache('10 minutes', 'visit-applications')
			.exec();

		const retval = [];
		for (const app of applications) {
			try {
				let vatusaData = {} as IVisitingStatus;
				if (process.env['NODE_ENV'] === 'development') {
					if (Math.random() >= 0.5) {
						vatusaData = {
							visiting: false,
							recentlyRostered: true,
							hasRating: false,
							ratingConsolidation: false,
							needsBasic: true,
							promo: true,
							visitingDays: 1,
							hasHome: false,
							ratingHours: 1,
							promoDays: 1,
						};
					} else {
						vatusaData = {
							visiting: true,
							recentlyRostered: false,
							hasRating: true,
							ratingConsolidation: true,
							needsBasic: false,
							promo: false,
							visitingDays: 60,
							hasHome: true,
							ratingHours: 50,
							promoDays: 50,
						};
					}
				} else {
					const { data } = await vatusaApi.get(`/user/${app.cid}/transfer/checklist`);
					vatusaData = {
						visiting: data.data.visiting,
						recentlyRostered: data.data['60days'],
						hasRating: data.data.hasRating,
						ratingConsolidation: data.data['50hrs'],
						needsBasic: data.data.needbasic,
						promo: data.data.promo,
						visitingDays: data.data.visitingDays,
						hasHome: data.data.hasHome,
						ratingHours: data.data.ratingHours,
						promoDays: data.data.promoDays,
					};
				}

				retval.push({
					application: app,
					statusChecks: vatusaData,
				});
			} catch (_e) {
				retval.push({
					application: app,
					statusChecks: null,
				});
			}
		}

		return res.status(status.OK).json(retval);
	} catch (e) {
		return next(e);
	}
});

router.post('/', getUser, async (req: Request, res: Response, next: NextFunction) => {
	try {
		const user = requireUser(req);
		const body = req.body ?? {};

		if (user.member) {
			throwForbiddenException('Members cannot submit a visiting application');
		}

		if (user.rating < 2) {
			throwForbiddenException(
				'A rating of S1 or higher is required to submit a visiting application',
			);
		}

		if (typeof body.email !== 'string' || !body.email.trim()) {
			throwBadRequestException('Email is required');
		}

		const openApplication = await VisitApplicationModel.exists({
			cid: user.cid,
			deleted: { $ne: true },
		}).exec();
		if (openApplication) {
			throwBadRequestException('You already have an open visiting application');
		}

		const recentApplication = await VisitApplicationModel.findOneWithDeleted({
			cid: user.cid,
			createdAt: { $gte: new Date(Date.now() - VISIT_APPLICATION_COOLDOWN_MS) },
		})
			.select('_id')
			.lean()
			.exec();
		if (recentApplication) {
			throwBadRequestException(
				`You may only submit one visiting application every ${VISIT_APPLICATION_COOLDOWN_DAYS} days`,
			);
		}

		const userData = {
			cid: user.cid,
			fname: user.fname,
			lname: user.lname,
			rating: user.ratingLong,
			email: body.email.trim(),
			home: typeof body.facility === 'string' ? body.facility.trim() : undefined,
			reason: typeof body.reason === 'string' ? sanitizeInput(body.reason).trim() : undefined,
		};

		await VisitApplicationModel.create(userData);
		await clearCachePrefix('visit-applications');

		await sendMailAndWait({
			to: userData.email,
			subject: `Visiting Application Received | Chicago ARTCC`,
			template: 'visitReceived',
			context: {
				name: user.name,
			},
		}).catch((e) => console.error('Failed to send visiting application receipt', e));
		await sendMailAndWait({
			to: 'atm@zauartcc.org, datm@zauartcc.org',
			subject: `New Visiting Application: ${user.name} | Chicago ARTCC`,
			template: 'staffNewVisit',
			context: {
				user: userData,
			},
		}).catch((e) => console.error('Failed to send staff visiting application notification', e));

		return res.status(status.CREATED).json();
	} catch (e) {
		return next(e);
	}
});

router.get('/status', getUser, async (req: Request, res: Response, next: NextFunction) => {
	try {
		const user = requireUser(req);
		const count = await VisitApplicationModel.countDocuments({
			cid: user.cid,
			deleted: false,
		})
			.cache('5 minutes', `visit-applications-count-${user.cid}`)
			.exec();

		if (zau.isDev) {
			if (Math.random() >= 0.5) {
				return res.status(status.OK).json({
					count,
					status: {
						hasHome: true,
						hasRating: true,
						visiting: true,
						recentlyRostered: true,
						ratingConsolidation: true,
						needsBasic: true,
						promo: true,
						visitingDays: 60,
						promoDays: 50,
						ratingHours: 50,
					},
				});
			} else {
				return res.status(status.OK).json({
					count,
					status: {
						hasHome: false,
						hasRating: false,
						visiting: false,
						recentlyRostered: false,
						ratingConsolidation: false,
						needsBasic: false,
						promo: false,
						visitingDays: 1,
						promoDays: 1,
						ratingHours: 1,
					},
				});
			}
		}
		const { data: vatusaData } = await vatusaApi.get(`/user/${user.cid}/transfer/checklist`);

		return res.status(status.OK).json({
			count,
			status: {
				hasHome: vatusaData.data.hasHome,
				hasRating: vatusaData.data.hasRating,
				visiting: vatusaData.data.visiting,
				recentlyRostered: vatusaData.data['60days'],
				ratingConsolidation: vatusaData.data['50hrs'],
				needsBasic: vatusaData.data.needbasic,
				promo: vatusaData.data.promo,
				visitingDays: vatusaData.data.visitingDays,
				promoDays: vatusaData.data.promoDays,
				ratingHours: vatusaData.data.ratingHours,
			} as IVisitingStatus,
		});
	} catch (e) {
		return next(e);
	}
});

router.patch(
	'/:id',
	getUser,
	isManagement,
	async (req: Request, res: Response, next: NextFunction) => {
		try {
			const authUser = requireUser(req);
			const id = requireObjectId(req.params['id']);

			const application = await VisitApplicationModel.findById(id).exec();
			if (!application) {
				throwNotFoundException('Visiting Application Not Found');
			}

			const user = await UserModel.findOne({ cid: application.cid })
				.cache('10 minutes', `user-${application.cid}`)
				.exec();
			if (!user) {
				throwNotFoundException('Controller not found');
			}

			const userOi = await checkOI(user);
			if (!userOi) {
				throwInternalServerErrorException('Unable to generate operating initials');
			}

			user.member = true;
			user.vis = true;
			user.removalDate = null;
			user.oi = userOi;
			user.joinDate = user.joinDate ?? new Date();

			const certDates = grantCerts(user.rating, user.certificationDate);

			user.certCodes = certDates.map((c) => c.code);
			user.certificationDate = certDates;

			await saveWithUniqueOi(user, () => user.save());
			await clearUserCache(user.cid);
			await clearCacheKey('operating-initials-cid');

			let message = '';

			if (zau.isProd) {
				try {
					await vatusaApi.post(`/facility/ZAU/roster/manageVisitor/${application.cid}`);
				} catch (e) {
					console.error('error adding user to visiting roster', e);
					message = 'Unable to add user to VATUSA roster. Please do so manually.';
				}
			}

			await application.delete();
			await clearCachePrefix('visit-applications');
			await clearCacheKey(`visit-application-${id}`);

			try {
				await sendMailAndWait({
					to: user.email,
					subject: `Visiting Application Accepted | Chicago ARTCC`,
					template: 'visitAccepted',
					context: {
						name: `${user.name}`,
					},
				});
			} catch {
				message = [message, 'The notification email could not be sent.'].filter(Boolean).join(' ');
			}

			await DossierModel.create({
				by: authUser.cid,
				affected: user.cid,
				action: `%b approved the visiting application for %a.`,
				actionType: ACTION_TYPE.APPROVE_VISIT,
			});

			return res.status(status.OK).json({ message });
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
			const authUser = requireUser(req);
			const id = requireObjectId(req.params['id']);

			const application = await VisitApplicationModel.findById(id).exec();
			if (!application) {
				throwNotFoundException('Visiting Application Not Found');
			}

			const reason =
				typeof req.body?.reason === 'string' ? sanitizeInput(req.body.reason).trim() : '';

			if (!reason) {
				throwBadRequestException('Reason is required');
			}

			const user = await UserModel.findOne({ cid: application.cid })
				.cache('10 minutes', `user-${application.cid}`)
				.exec();
			if (!user) {
				throwNotFoundException('User Not Found');
			}

			await application.delete();
			await clearCachePrefix('visit-applications');

			await sendMailAndWait({
				to: user.email,
				subject: `Visiting Application Rejected | Chicago ARTCC`,
				template: 'visitRejected',
				context: {
					name: `${user.name}`,
					reason,
				},
			}).catch((e) => console.error('Failed to send visiting application rejection email', e));

			await DossierModel.create({
				by: authUser.cid,
				affected: user.cid,
				action: `%b rejected the visiting application for %a: ${reason}`,
				actionType: ACTION_TYPE.REJECT_VISIT,
			});

			return res.sendStatus(status.NO_CONTENT);
		} catch (e) {
			return next(e);
		}
	},
);

export default router;
