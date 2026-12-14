import axios from 'axios';
import { randomUUID } from 'crypto';
import { Router, type NextFunction, type Request, type Response } from 'express';
import jwt from 'jsonwebtoken';
import { RoleModel } from '../../models/role.js';
import { isValidObjectId } from 'mongoose';
import {
	throwBadRequestException,
	throwInternalServerErrorException,
	throwNotFoundException,
	throwUnauthorizedException,
} from '../../helpers/errors.js';
import { sanitizeInput } from '../../helpers/html.js';
import { clearCachePrefix } from '../../helpers/redis.js';
import { parsePagination } from '../../helpers/validation.js';
import {
	issueOAuthState,
	OAUTH_BROWSER_COOKIE,
	OAUTH_STATE_TTL_SECONDS,
} from '../../helpers/oauth.js';
import { getVatsimClientId } from '../../helpers/vatsimOauth.js';
import { vatusaApi } from '../../helpers/vatusa.js';
import zau from '../../helpers/zau.js';
import { userOrInternal } from '../../middleware/auth.js';
import internalAuth from '../../middleware/internalAuth.js';
import getUser, {
	authCookieOptions,
	deleteAuthCookie,
	isUserValid,
	requireUser,
} from '../../middleware/user.js';
import oAuth from '../../middleware/vatsim.js';
import { ControllerHoursModel } from '../../models/controllerHours.js';
import { ACTION_TYPE, DossierModel } from '../../models/dossier.js';
import { NotificationModel } from '../../models/notification.js';
import { TrainingSessionModel } from '../../models/trainingSession.js';
import { UserModel, type IUser } from '../../models/user.js';
import status from '../../types/status.js';
import { clearUserCache } from '../controller/utils.js';
import gdprRouter from './gdpr.js';

const router = Router();

router.use('/gdpr', gdprRouter);

router.get('/', userOrInternal, async (req: Request, res: Response, next: NextFunction) => {
	try {
		let allUsers = [];
		if (req.internal === true) {
			allUsers = await UserModel.find({})
				.populate([
					{
						path: 'certifications',
						options: {
							sort: { order: 'desc' },
						},
					},
				])
				.lean({ virtuals: true })
				.cache('10 minutes', 'users-users-internal')
				.exec();
		} else {
			const authUser = requireUser(req);
			let select = '-discordInfo -idsToken';
			if (!authUser.isStaff) {
				select += ' -broadcast -prefName -email -discord';
			}
			allUsers = await UserModel.find({})
				.select(select)
				.populate([
					{
						path: 'certifications',
						options: {
							sort: { order: 'desc' },
						},
					},
					{
						path: 'roles',
						options: {
							sort: { order: 'asc' },
						},
					},
					{
						path: 'absence',
						match: {
							expirationDate: {
								$gte: new Date(),
							},
							deleted: false,
						},
						select: '-reason',
					},
				])
				.lean({ virtuals: true })
				.cache('10 minutes', `users-users-user-${authUser.isStaff ? 'staff' : 'member'}`)
				.exec();
		}

		const home = allUsers
			.filter((user) => user.vis === false && user.member === true)
			.sort(
				(a, b) => a.lname.localeCompare(b.lname) || a.fname.localeCompare(b.lname) || a.cid - b.cid,
			);

		const visiting = allUsers
			.filter((user) => user.vis === true && user.member === true)
			.sort(
				(a, b) => a.lname.localeCompare(b.lname) || a.fname.localeCompare(b.lname) || a.cid - b.cid,
			);

		const removed = allUsers
			.filter((user) => user.member === false)
			.sort(
				(a, b) => a.lname.localeCompare(b.lname) || a.fname.localeCompare(b.lname) || a.cid - b.cid,
			);

		if (!home || !visiting || !removed) {
			throwInternalServerErrorException('Unable to retrieve controllers');
		}

		return res.status(status.OK).json({ home, visiting, removed });
	} catch (e) {
		return next(e);
	}
});

// Logged in check
router.get('/self', async (req: Request, res: Response, next: NextFunction) => {
	try {
		const cookie = zau.isProd ? 'token' : 'dev-token';
		if (!req.cookies[cookie]) {
			return res.status(status.UNAUTHORIZED).json({ message: 'Not Logged In' });
		}

		if (!(await isUserValid(req, { allowRemoved: true })) || !req.user) {
			deleteAuthCookie(req, res);

			return res.status(status.FORBIDDEN).json();
		}

		const user = await UserModel.findOne({ cid: req.user.cid })
			.select('-createdAt -updatedAt')
			.populate('roles absence certifications')
			.lean({ virtuals: true })
			.cache('10 minutes', `users-user-${req.user.cid}`)
			.exec();

		if (!user) {
			deleteAuthCookie(req, res);

			throwNotFoundException('User Not Found');
		}

		return res.status(status.OK).json({ ...user, discordLinked: !!user.discord });
	} catch (e) {
		deleteAuthCookie(req, res);

		return next(e);
	}
});

router.post('/idsToken', getUser, async (req: Request, res: Response, next: NextFunction) => {
	try {
		const user = requireUser(req);
		const idsToken = randomUUID();

		await UserModel.findOneAndUpdate({ cid: user.cid }, { idsToken }).exec();
		await clearUserCache(user.cid);

		await DossierModel.create({
			by: user.cid,
			affected: -1,
			action: `%b generated a new IDS Token.`,
			actionType: ACTION_TYPE.GENERATE_IDS_TOKEN,
		});

		return res.status(status.CREATED).json(idsToken);
	} catch (e) {
		return next(e);
	}
});

//#region Login/Logout
router.get('/login/state', async (req: Request, res: Response, next: NextFunction) => {
	try {
		let browserId = req.cookies[OAUTH_BROWSER_COOKIE];

		if (typeof browserId !== 'string' || browserId.length === 0) {
			browserId = randomUUID();
		}

		const issued = await issueOAuthState(req.app.redis, { flow: 'vatsim', browserId });
		const clientId = getVatsimClientId(req.headers.origin);

		if (!clientId) {
			throwInternalServerErrorException('VATSIM OAuth is not configured');
		}

		res.cookie(OAUTH_BROWSER_COOKIE, browserId, {
			httpOnly: true,
			maxAge: OAUTH_STATE_TTL_SECONDS * 1000,
			sameSite: 'lax',
			secure: zau.isProd,
			domain: process.env['DOMAIN'],
		});

		return res.status(status.OK).json({ ...issued, clientId });
	} catch (e) {
		return next(e);
	}
});

// Endpoint to preform user login, uses oAuth middleware to retrieve an access token
router.post('/login', oAuth, async (req: Request, res: Response, next: NextFunction) => {
	try {
		if (!req.oauth) {
			throwBadRequestException('Bad request');
		}

		const { access_token } = req.oauth;

		// Use access token to attempt to get user data.
		let { data: vatsimUserData } = await axios.get(
			`${process.env['VATSIM_AUTH_ENDPOINT']}/api/user`,
			{
				headers: { Authorization: `Bearer ${access_token}` },
			},
		);

		//let vatsimUserData = await vatsimApiHelper.getUserInformation(access_token);

		// VATSIM API returns 200 codes on some errors, use CID as a check to see if there was an error.
		if (vatsimUserData?.data?.cid === null) {
			const error = vatsimUserData;
			throw error;
		} else {
			vatsimUserData = vatsimUserData.data;
		}
		const userData = {
			email: vatsimUserData.personal.email,
			firstName: vatsimUserData.personal.name_first,
			lastName: vatsimUserData.personal.name_last,
			cid: vatsimUserData.cid,
			ratingId: vatsimUserData.vatsim.rating.id,
		};

		// If the user did not authorize all requested data from the AUTH login, we may have null parameters
		// If that is the case throw a BadRequest exception.
		if (Object.values(userData).some((x) => x === null || x === undefined || x === '')) {
			throwBadRequestException('All VATSIM data must be authorized');
		}

		const cid = Number(userData.cid);
		if (!Number.isInteger(cid) || cid <= 0) {
			throwBadRequestException('Invalid CID returned by VATSIM');
		}

		let user = await UserModel.findOne({ cid }).cache('10 minutes', `user-${cid}`).exec();

		if (!user) {
			user = await UserModel.create({
				cid,
				fname: userData.firstName,
				lname: userData.lastName,
				email: userData.email,
				rating: userData.ratingId,
				oi: null,
				broadcast: false,
				member: false,
				vis: false,
			});
		}

		syncController(user).catch((err) => console.error('Uncaught error in VATUSA user sync', err));

		await clearUserCache(user.cid);

		const apiToken = jwt.sign({ cid }, process.env['JWT_SECRET']!, {
			expiresIn: '30d',
		});

		const cookie = zau.isProd ? 'token' : 'dev-token';

		res.cookie(cookie, apiToken, { ...authCookieOptions(req), maxAge: 2592000000 }); // Expires in 30 days

		return res.status(status.OK).json();
	} catch (e) {
		return next(e);
	}
});

router.get('/logout', async (req: Request, res: Response, next: NextFunction) => {
	try {
		const cookie = zau.isProd ? 'token' : 'dev-token';

		if (!req.cookies[cookie]) {
			throwUnauthorizedException('Not Logged In');
		}

		if (!(await isUserValid(req, { allowRemoved: true }))) {
			deleteAuthCookie(req, res);

			return res.status(status.FORBIDDEN).json();
		}

		deleteAuthCookie(req, res);

		return res.status(status.OK).json();
	} catch (e) {
		return next(e);
	}
});
//#endregion

router.get('/sessions', getUser, async (req: Request, res: Response, next: NextFunction) => {
	try {
		const user = requireUser(req);
		const sessions = await ControllerHoursModel.find({
			cid: user.cid,
			timeStart: { $gte: zau.activity.period.startOfCurrent },
		})
			.sort({ timeStart: -1 })
			.lean()
			.cache('10 minutes', `user-sessions-hours-${user.cid}`)
			.exec();

		const trainings = await TrainingSessionModel.find({
			studentCid: user.cid,
			startTime: { $gte: zau.activity.period.startOfCurrent },
		})
			.sort({ startTime: -1 })
			.lean()
			.cache('10 minutes', `user-sessions-trainings-${user.cid}`)
			.exec();

		return res.status(status.OK).json({
			sessions,
			trainings,
			period: zau.activity.period,
			requirements: zau.activity.requirements,
		});
	} catch (e) {
		return next(e);
	}
});

//#region Notifications
router.get('/notifications', getUser, async (req: Request, res: Response, next: NextFunction) => {
	try {
		const user = requireUser(req);
		const { page, limit } = parsePagination(req.query, { page: 1, limit: 10 });

		const unread = await NotificationModel.countDocuments({
			deleted: false,
			recipient: user.cid,
			read: false,
		})
			.cache('10 minutes', `notifications-${user.cid}-unread`)
			.exec();

		const amount = await NotificationModel.countDocuments({
			deleted: false,
			recipient: user.cid,
		})
			.cache('10 minutes', `notifications-${user.cid}-count`)
			.exec();

		const notif = await NotificationModel.find({
			recipient: user.cid,
			deleted: false,
		})
			.skip(limit * (page - 1))
			.limit(limit)
			.sort({ createdAt: 'desc' })
			.lean()
			.cache('10 minutes', `notifications-${user.cid}-${page}-${limit}`)
			.exec();

		return res.status(status.OK).json({
			unread,
			amount,
			notif,
		});
	} catch (e) {
		return next(e);
	}
});

router.put(
	'/notifications/read/all',
	getUser,
	async (req: Request, res: Response, next: NextFunction) => {
		try {
			const user = requireUser(req);
			await NotificationModel.updateMany(
				{ recipient: user.cid },
				{
					read: true,
				},
			).exec();

			await clearCachePrefix(`notifications-${user.cid}`);

			return res.status(status.OK).json();
		} catch (e) {
			return next(e);
		}
	},
);

router.delete(
	'/notifications/:id',
	getUser,
	async (req: Request, res: Response, next: NextFunction) => {
		try {
			const user = requireUser(req);
			if (
				!req.params['id'] ||
				req.params['id'] === 'undefined' ||
				!isValidObjectId(req.params['id'])
			) {
				throwBadRequestException('Invalid ID');
			}

			const deleted = await NotificationModel.deleteOne({
				_id: req.params['id'],
				recipient: user.cid,
			}).exec();

			if (deleted.deletedCount === 0) {
				throwNotFoundException('Notification Not Found');
			}

			await clearCachePrefix(`notifications-${user.cid}`);

			return res.sendStatus(status.NO_CONTENT);
		} catch (e) {
			return next(e);
		}
	},
);

router.put(
	'/notifications/read/:id',
	getUser,
	async (req: Request, res: Response, next: NextFunction) => {
		try {
			const user = requireUser(req);
			if (
				!req.params['id'] ||
				req.params['id'] === 'undefined' ||
				!isValidObjectId(req.params['id'])
			) {
				throwBadRequestException('Invalid ID');
			}

			const updated = await NotificationModel.findOneAndUpdate(
				{ _id: req.params['id'], recipient: user.cid },
				{ read: true },
			).exec();

			if (!updated) {
				throwNotFoundException('Notification Not Found');
			}

			await clearCachePrefix(`notifications-${user.cid}`);

			return res.status(status.OK).json();
		} catch (e) {
			return next(e);
		}
	},
);

router.delete(
	'/notifications',
	getUser,
	async (req: Request, res: Response, next: NextFunction) => {
		try {
			const user = requireUser(req);
			await NotificationModel.deleteMany({ recipient: user.cid }).exec();

			await clearCachePrefix(`notifications-${user.cid}`);

			return res.sendStatus(status.NO_CONTENT);
		} catch (e) {
			return next(e);
		}
	},
);
//#endregion

router.patch('/profile', getUser, async (req: Request, res: Response, next: NextFunction) => {
	try {
		const user = requireUser(req);
		const { bio } = req.body ?? {};

		if (typeof bio !== 'string') {
			throwBadRequestException('Bio is required');
		}

		if (bio.length > 500) {
			throwBadRequestException('Bio too long');
		}

		await UserModel.findOneAndUpdate(
			{ cid: user.cid },
			{
				bio: sanitizeInput(bio),
			},
		).exec();
		await clearUserCache(user.cid);

		await DossierModel.create({
			by: user.cid,
			affected: -1,
			action: `%b updated their profile.`,
			actionType: ACTION_TYPE.UPDATE_SELF,
		});

		return res.status(status.OK).json();
	} catch (e) {
		return next(e);
	}
});

router.patch('/:cid', internalAuth, async (req: Request, res: Response, next: NextFunction) => {
	try {
		if (
			!req.params['cid'] ||
			req.params['cid'] === 'undefined' ||
			isNaN(Number(req.params['cid']))
		) {
			throwBadRequestException('Invalid CID');
		}

		if (!req.body) {
			throwBadRequestException('No data provided');
		}

		const user = await UserModel.findOne({ cid: Number(req.params['cid']) }).exec();
		if (!user) {
			throwNotFoundException('User not found');
		}

		user.fname = req.body.fname ?? user.fname;
		user.lname = req.body.lname ?? user.lname;
		user.email = req.body.email ?? user.email;
		user.broadcast = req.body.broadcast ?? user.broadcast;
		user.prefName = req.body.prefName ?? user.prefName;

		await user.save();

		await clearUserCache(user.cid);

		return res.status(status.OK).json();
	} catch (e) {
		return next(e);
	}
});

export default router;

interface IVATUSAUser {
	cid: number;
	fname: string;
	lname: string;
	email: string;
	facility: string;
	rating: number;
	rating_short: string;
	rating_long: string;
	created_at: string; // ISO Date
	updated_at: string; // ISO Date
	flag_needbasic: boolean;
	flag_xferOverride: boolean;
	flag_broadcastOptedIn: boolean;
	flag_preventStaffAssign: null;
	flag_nameprivacy: boolean;
	facility_join: string;
	promotion_eligible: boolean;
	transfer_eligible: null;
	last_promotion: string; // ISO Date
	flag_homeController: boolean;
	lastactivity: string; // ISO Date
	isMentor: boolean;
	isSupIns: boolean;
	roles: {
		id: number;
		cid: number;
		facility: string;
		role: string;
		created_at: string; // ISO Date
	}[];
	visiting_facilities: {
		id: number;
		cid: number;
		facility: string;
		created_at: string; // ISO Date
		updated_at: string; // ISO Date
	}[];
}

async function syncController(user: IUser) {
	if (zau.isDev) return;

	try {
		const { data } = await vatusaApi.get(`/user/${user.cid}`);

		const vatusa = data.data as IVATUSAUser;

		if (vatusa.fname !== user.fname) {
			user.fname = vatusa.fname;
		}
		if (vatusa.lname !== user.lname) {
			user.lname = vatusa.lname;
		}
		if (vatusa.email !== user.email) {
			user.email = vatusa.email;
		}
		if (vatusa.rating !== user.rating) {
			user.rating = vatusa.rating;
		}
		if (vatusa.flag_nameprivacy !== user.prefName) {
			user.prefName = vatusa.flag_nameprivacy;
		}
		if (vatusa.facility !== user.homeFacility) {
			user.homeFacility = vatusa.facility;
		}
		if (vatusa.facility === 'ZAU' && !user.member) {
			user.member = true;
		}
		if (vatusa.visiting_facilities.some((f) => f.facility === 'ZAU') && !user.vis) {
			user.vis = true;
		}

		const allRoles = await RoleModel.find({}).exec();
		const roleCodes = new Set(allRoles.map((r) => r.code));
		vatusa.roles
			.filter((f) => ['ZAU', 'ZHQ'].includes(f.facility) && roleCodes.has(f.role))
			.forEach((r) => {
				if (!user.roleCodes.includes(r.role)) {
					user.roleCodes.push(r.role);
				}
			});

		if (user.isModified()) {
			console.log('Updating', user.cid, 'with VATUSA data.');
			await user.save();
			await clearUserCache(user.cid);
		}
	} catch (_e) {
		console.warn('Failed to fetch VATUSA details for', user.cid, 'during login.');
	}
}
