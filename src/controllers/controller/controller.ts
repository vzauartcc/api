import { Router, type NextFunction, type Request, type Response } from 'express';
import { body, validationResult } from 'express-validator';
import { DateTime } from 'luxon';
import {
	throwBadRequestException,
	throwConflictException,
	throwForbiddenException,
	throwInternalServerErrorException,
	throwNotFoundException,
	throwServiceUnavailableException,
} from '../../helpers/errors.js';
import { stripTags } from '../../helpers/html.js';
import { sendMail } from '../../helpers/mailer.js';
import { getUsersWithPrivacy } from '../../helpers/mongodb.js';
import { clearCachePrefix } from '../../helpers/redis.js';
import { parsePagination } from '../../helpers/validation.js';
import { vatusaApi } from '../../helpers/vatusa.js';
import zau from '../../helpers/zau.js';
import {
	hasRole,
	isManagement,
	isNotSelf,
	isStaff,
	userOrInternal,
} from '../../middleware/auth.js';
import internalAuth from '../../middleware/internalAuth.js';
import getUser, { requireUser } from '../../middleware/user.js';
import { CertificationModel } from '../../models/certification.js';
import { ControllerHoursModel } from '../../models/controllerHours.js';
import { ACTION_TYPE, DossierModel } from '../../models/dossier.js';
import { RoleModel } from '../../models/role.js';
import { TrainingWaitlistModel } from '../../models/trainingWaitlist.js';
import { UserModel, type ICertificationDate, type IUser } from '../../models/user.js';
import status from '../../types/status.js';
import absenceRouter from './absence.js';
import {
	assignableRoleCodes,
	checkOI,
	clearUserCache,
	createWithUniqueOi,
	getRoles,
	grantCerts,
	isDuplicateOiError,
	sanitizeRoleCodes,
	saveWithUniqueOi,
	syncUserHistory,
} from './utils.js';
import visitRouter from './visitapplications.js';

const router = Router();

router.use('/absence', absenceRouter);
router.use('/visit', visitRouter);

router.get('/', getUser, async (req: Request, res: Response, next: NextFunction) => {
	try {
		const authUser = requireUser(req);
		const allUsers = await getUsersWithPrivacy(authUser, { member: true });

		const home = allUsers
			.filter((user) => user.vis === false)
			.sort(
				(a, b) => a.lname.localeCompare(b.lname) || a.fname.localeCompare(b.fname) || a.cid - b.cid,
			);
		const visiting = allUsers
			.filter((user) => user.vis === true)
			.sort(
				(a, b) => a.lname.localeCompare(b.lname) || a.fname.localeCompare(b.fname) || a.cid - b.cid,
			);

		if (!home || !visiting) {
			throwInternalServerErrorException('Unable to retrieve controllers');
		}

		return res.status(status.OK).json({ home, visiting });
	} catch (e) {
		return next(e);
	}
});

interface IUserLean {
	fname: string;
	lname: string;
	cid: number;
	roleCodes: string[];
}

interface IRoleGroup {
	name: string;
	code: string;
	description: string;
	users: IUserLean[];
}

interface IStaffDirectory {
	[key: string]: IRoleGroup;
}

router.get('/staff', async (_req: Request, res: Response, next: NextFunction) => {
	try {
		const users = await UserModel.find()
			.select('fname lname cid roleCodes')
			.sort({ lname: 'asc', fname: 'asc' })
			.lean<IUserLean[]>()
			.cache('10 minutes', 'staff-users')
			.exec();

		if (!users) {
			throwServiceUnavailableException('Unable to retrieve staff members');
		}

		const roles = await RoleModel.find()
			.sort({ order: 'asc' })
			.lean()
			.cache('10 minutes', 'roles')
			.exec();

		const usersByRole = new Map<string, IUserLean[]>();

		(users as IUserLean[]).forEach((user) => {
			user.roleCodes.forEach((role) => {
				if (!usersByRole.has(role)) {
					usersByRole.set(role, []);
				}

				usersByRole.get(role)!.push(user);
			});
		});

		return res.status(status.OK).json(
			roles.reduce<IStaffDirectory>((acc, role) => {
				acc[role.code] = {
					...role,
					users: usersByRole.get(role.code) || [],
				};
				return acc;
			}, {}),
		);
	} catch (e) {
		return next(e);
	}
});

router.get('/role', async (_req: Request, res: Response, next: NextFunction) => {
	try {
		const roles = await RoleModel.find().lean().cache('5 minutes', 'roles-list').exec();

		return res.status(status.OK).json(roles);
	} catch (e) {
		return next(e);
	}
});

router.get('/certifications', async (_req: Request, res: Response, next: NextFunction) => {
	try {
		const certifications = await CertificationModel.find()
			.lean()
			.cache('10 minutes', 'certifications-list')
			.exec();

		return res.status(status.OK).json(certifications.sort((a, b) => a.order - b.order));
	} catch (e) {
		return next(e);
	}
});

router.get('/oi', async (_req: Request, res: Response, next: NextFunction) => {
	try {
		const oi = await UserModel.find({ deletedAt: null, member: true })
			.select('oi')
			.lean()
			.cache('5 minutes', 'operating-initials')
			.exec();

		if (!oi) {
			throwInternalServerErrorException('Unable to retrieve operating initials');
		}

		return res.status(status.OK).json(oi.map((o) => o.oi));
	} catch (e) {
		return next(e);
	}
});

router.get('/log', getUser, isStaff, async (req: Request, res: Response, next: NextFunction) => {
	const { page, limit } = parsePagination(req.query, { page: 1, limit: 20 });
	const action = +(req.query['action'] as string);

	const actionQuery: Record<string, unknown> = {};
	if (!isNaN(action) && action > 0) {
		actionQuery['actionType'] = action;
	}

	const amount = await DossierModel.countDocuments(actionQuery)
		.cache('5 minutes', `dossiers-count-${action || 0}`)
		.exec();

	try {
		const dossier = await DossierModel.find(actionQuery)
			.sort({
				createdAt: 'desc',
			})
			.skip(limit * (page - 1))
			.limit(limit)
			.populate('userBy', 'fname lname cid')
			.populate('userAffected', 'fname lname cid')
			.lean()
			.cache('5 minutes', `dossiers-${action || 0}-${page}-${limit}`)
			.exec();

		return res.status(status.OK).json({ amount, dossier });
	} catch (e) {
		return next(e);
	}
});

router.get(
	'/log/types',
	getUser,
	isStaff,
	async (_req: Request, res: Response, next: NextFunction) => {
		try {
			return res
				.status(status.OK)
				.json([
					'All Actions',
					'Created User',
					'Updated User',
					'Removed User',
					'Updated Bio',
					'Set Membership',
					'Set Visit Status',
					'Created LOA',
					'Removed LOA',
					'Set Rating',
					'Approved Visit Application',
					'Rejected Visit Application',
					'Created Event Signup',
					'Deleted Event Signup',
					'Created Manual Event Signup',
					'Deleted Manual Event Signup',
					'Assigned Event Position',
					'Unassigned Event Position',
					'Created Event',
					'Updated Event',
					'Deleted Event',
					'Sent Notification for Event',
					'Approved Staffing Request',
					'Rejected Staffing Request',
					'Submitted Feedback',
					'Approved Feedback',
					'Rejected Feedback',
					'Created Document',
					'Updated Document',
					'Deleted Document',
					'Created File',
					'Updated File',
					'Deleted File',
					'Created News',
					'Updated News',
					'Deleted News',
					'Issued Solo Endorsement',
					'Extended Solo Endorsement',
					'Deleted Solo Endorsement',
					'Generated IDS Token',
					'Connected Discord',
					'Disconnect Discord',
					'Requested GDPR Data',
					'Erase User Data',
					'Training Waitlist Signup',
					'Manual Training Waitlist Signup',
					'Edited Training Waitlist Signup',
					'Deleted Training Waitlist Signup',
					'Created Exam',
					'Edited Exam',
					'Deleted Exam',
					'Assigned Exam',
					'Deleted Exam Attempt',
					'Updated Discord Configuration',
					'Sent Discord Message',
				]);
		} catch (e) {
			return next(e);
		}
	},
);

router.get('/:cid', userOrInternal, async (req: Request, res: Response, next: NextFunction) => {
	try {
		if (
			!req.params['cid'] ||
			req.params['cid'] === 'undefined' ||
			isNaN(Number(req.params['cid']))
		) {
			throwBadRequestException('Invalid CID');
		}

		let user: IUser[] = [];
		if (req.internal === true) {
			user = await getUsersWithPrivacy(
				{ isStaff: true, isTrainingStaff: true, rating: 12 } as IUser,
				{
					cid: Number(req.params['cid']),
				},
			);
		} else {
			user = await getUsersWithPrivacy(requireUser(req), {
				cid: Number(req.params['cid']),
			});
		}

		if (!user || user.length === 0) {
			throwNotFoundException('Controller not found');
		}

		return res.status(status.OK).json(user[0]);
	} catch (e) {
		return next(e);
	}
});

router.patch(
	'/:cid/rating',
	internalAuth,
	async (req: Request, res: Response, next: NextFunction) => {
		const rating = req.body.rating;

		if (typeof rating !== 'number' || !Number.isInteger(rating) || rating < 0 || rating > 12) {
			throwBadRequestException('Invalid Rating');
		}

		if (
			!req.params['cid'] ||
			req.params['cid'] === 'undefined' ||
			isNaN(Number(req.params['cid']))
		) {
			throwBadRequestException('Invalid CID');
		}

		try {
			const user = await UserModel.findOne({ cid: req.params['cid'] })
				.cache('10 minutes', `user-${req.params['cid']}`)
				.exec();

			if (!user) {
				throwNotFoundException('Controller not found');
			}

			if (user.rating !== rating) {
				user.rating = rating;

				const certDates = grantCerts(user.rating, user.certificationDate);

				user.certCodes = certDates.map((c) => c.code);
				user.certificationDate = certDates;

				await user.save();
				await clearUserCache(user.cid);

				await DossierModel.create({
					by: -1,
					affected: req.params['cid'],
					action: `%a was set as Rating ${rating} by an external service.`,
					actionType: ACTION_TYPE.SET_RATING,
				});

				req.app.redis.lpush(
					'dbot:update_user',
					JSON.stringify(user.toJSON({ virtuals: false, version: false })),
				);
			}

			return res.status(status.OK).json();
		} catch (e) {
			return next(e);
		}
	},
);

interface ActivityHistory {
	name: string;
	month: number;
	year: number;
	del: number;
	gnd: number;
	twr: number;
	app: number;
	ctr: number;
}

type PosType = 'del' | 'gnd' | 'twr' | 'app' | 'ctr';

interface HoursResponse {
	total: Record<PosType, number>;
	sessionCount: number;
	sessionAvg: number;
	activity: ActivityHistory[];
}

router.get(
	'/stats/:cid',
	userOrInternal,
	async (req: Request, res: Response, next: NextFunction) => {
		try {
			if (
				!req.params['cid'] ||
				req.params['cid'] === 'undefined' ||
				isNaN(Number(req.params['cid']))
			) {
				throwBadRequestException('Invalid CID');
			}

			const cid = Number(req.params['cid']);

			const [groupedHours, sessionCount] = await Promise.all([
				ControllerHoursModel.aggregate<{
					_id: { year: number; month: number; position: string };
					seconds: number;
				}>([
					{ $match: { cid, timeEnd: { $ne: null } } },
					{
						$group: {
							_id: {
								year: { $year: '$timeStart' },
								month: { $month: '$timeStart' },
								position: '$position',
							},
							seconds: {
								$sum: {
									$divide: [{ $subtract: ['$timeEnd', '$timeStart'] }, 1000],
								},
							},
						},
					},
				])
					.cache('5 minutes', `controller-hours-${cid}`)
					.exec(),
				ControllerHoursModel.countDocuments({
					cid,
					timeEnd: { $ne: null },
					position: { $regex: /(del|gnd|twr|dep|app|ctr)$/i },
				})
					.cache('5 minutes', `controller-hours-count-${cid}-v2`)
					.exec(),
			]);

			const hours: HoursResponse = {
				total: {
					del: 0,
					gnd: 0,
					twr: 0,
					app: 0,
					ctr: 0,
				},
				sessionCount,
				sessionAvg: 0,
				activity: [],
			};
			const pos: Record<string, PosType> = {
				del: 'del',
				gnd: 'gnd',
				twr: 'twr',
				dep: 'app',
				app: 'app',
				ctr: 'ctr',
			};
			const today = DateTime.utc();

			const getMonthYearString = (date: DateTime<true> | DateTime<false>) =>
				date.toFormat('LLL yyyy');

			for (let i = 0; i < 12; i++) {
				const theMonth = today.minus({ months: i });
				const ms = getMonthYearString(theMonth);

				hours.activity.push({
					name: ms,
					month: theMonth.month,
					year: theMonth.year,
					del: 0,
					gnd: 0,
					twr: 0,
					app: 0,
					ctr: 0,
				});
			}

			hours.activity.push({
				name: '> 1 year',
				month: 0,
				year: 0,
				del: 0,
				gnd: 0,
				twr: 0,
				app: 0,
				ctr: 0,
			});

			for (const group of groupedHours) {
				const thePos = group._id.position.toLowerCase().match(/([a-z]{3})$/);

				if (!thePos || !thePos[1]) continue;

				const type = pos[thePos[1]];
				if (!type) continue;

				let found = hours.activity.find(
					(a) => a.month === group._id.month && a.year === group._id.year,
				);
				if (!found) {
					found = hours.activity.find((a) => a.name === '> 1 year')!;
				}

				found[type] += group.seconds;

				hours.total[type] += group.seconds;
			}

			const totalSeconds = Object.values(hours.total).reduce((acc, cv) => acc + cv, 0);
			hours.sessionAvg = hours.sessionCount > 0 ? Math.round(totalSeconds / hours.sessionCount) : 0;

			return res.status(status.OK).json(hours);
		} catch (e) {
			return next(e);
		}
	},
);

const createControllerValidation = [
	body('broadcast').isBoolean().toBoolean().withMessage('broadcast must be a boolean'),
	body('member').isBoolean().toBoolean().withMessage('member must be a boolean'),
	body('vis').isBoolean().toBoolean().withMessage('vis must be a boolean'),
	body('prefName')
		.optional({ values: 'null' })
		.isBoolean()
		.toBoolean()
		.withMessage('prefName must be a boolean'),
	body('homeFacility')
		.optional({ values: 'null' })
		.isString()
		.withMessage('homeFacility must be a string'),
	body('home').optional({ values: 'null' }).isString().withMessage('homeFacility must be a string'),
];

const requireValid = (req: Request) => {
	const errors = validationResult(req);

	if (!errors.isEmpty()) {
		throwBadRequestException([...new Set(errors.array().map((error) => error.msg))].join(', '));
	}
};

router.post(
	'/:cid',
	internalAuth,
	createControllerValidation,
	async (req: Request, res: Response, next: NextFunction) => {
		try {
			requireValid(req);

			if (
				!req.params['cid'] ||
				req.params['cid'] === 'undefined' ||
				isNaN(Number(req.params['cid']))
			) {
				throwBadRequestException('Invalid CID');
			}

			const cid = Number(req.params['cid']);

			if (req.body?.cid !== undefined && Number(req.body.cid) !== cid) {
				throwBadRequestException('CID mismatch');
			}

			const user = await UserModel.findOne({ cid })
				.cache('10 minutes', `user-${req.params['cid']}`)
				.exec();
			if (user) {
				throwConflictException('CID Exists');
			}

			if (!req.body) {
				throwBadRequestException('No data provided');
			}

			const rating = Number(req.body.rating);

			const certDates = grantCerts(rating, []);

			const { fname, lname, email, broadcast, member, vis, homeFacility, joinDate, prefName } =
				req.body;

			const visitorHome = vis === true ? (homeFacility ?? req.body.home) : homeFacility;

			const roleCodes = sanitizeRoleCodes(req.body.roleCodes ?? [], await getRoles());

			await createWithUniqueOi({ fname, lname }, (oi) =>
				UserModel.create({
					cid,
					fname,
					lname,
					email,
					rating,
					broadcast,
					member,
					vis,
					homeFacility: visitorHome,
					joinDate,
					prefName,
					roleCodes,
					oi,
					certCodes: certDates.map((c) => c.code),
					certificationDate: certDates,
				}),
			);
			await clearUserCache(cid);
			await clearCachePrefix('operating-initials');

			sendMail({
				to: 'atm@zauartcc.org, datm@zauartcc.org, ta@zauartcc.org',
				subject: `New ${vis ? 'Visitor' : 'Member'}: ${fname} ${lname} | Chicago ARTCC`,
				template: 'newController',
				context: {
					name: `${fname} ${lname}`,
					email,
					cid,
					rating: zau.ratingsShort[rating],
					vis,
					type: vis ? 'visitor' : 'member',
					home: vis ? (visitorHome ?? '') : 'ZAU',
				},
			});

			await DossierModel.create({
				by: -1,
				affected: cid,
				action: `%a was created by an external service.`,
				actionType: ACTION_TYPE.CREATE_USER,
			});

			return res.status(status.CREATED).json();
		} catch (e) {
			return next(e);
		}
	},
);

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

		const user = await UserModel.findOne({ cid: req.params['cid'] })
			.cache('10 minutes', `user-${req.params['cid']}`)
			.exec();
		if (!user) {
			throwNotFoundException('user not found');
		}

		user.fname = req.body.fname ?? user.fname;
		user.lname = req.body.lname ?? user.lname;
		user.email = req.body.email ?? user.email;
		user.broadcast = req.body.broadcast ?? user.broadcast;
		user.prefName = req.body.prefName ?? user.prefName;

		await user.save();

		await clearUserCache(user.cid);

		await DossierModel.create({
			by: -1,
			affected: user.cid,
			action: `%a was updated by an external service.`,
			actionType: ACTION_TYPE.UPDATE_USER,
		});

		return res.status(status.CREATED).json();
	} catch (e) {
		return next(e);
	}
});

router.patch(
	'/:cid/member',
	internalAuth,
	async (req: Request, res: Response, next: NextFunction) => {
		try {
			if (
				!req.params['cid'] ||
				req.params['cid'] === 'undefined' ||
				isNaN(Number(req.params['cid']))
			) {
				throwBadRequestException('Invalid CID');
			}

			if (typeof req.body.member !== 'boolean') {
				throwBadRequestException('member must be a boolean');
			}

			const user = await UserModel.findOne({ cid: req.params['cid'] })
				.cache('10 minutes', `user-${req.params['cid']}`)
				.exec();

			if (!user) {
				throwNotFoundException('User not found');
			}

			const isMember = req.body.member;
			const wasMember = user.member === true;

			if (isMember) {
				if (!Object.hasOwn(req.body, 'joinDate')) {
					throwBadRequestException('Invalid joinDate');
				}

				const userOi = await checkOI(user);

				if (!userOi) {
					throwInternalServerErrorException('Unable to generate operating initials');
				}

				user.oi = userOi;
				user.joinDate = req.body.joinDate || new Date();
				user.removalDate = null;

				const certDates = grantCerts(user.rating, user.certificationDate);

				user.certCodes = certDates.map((c) => c.code);
				user.certificationDate = certDates;

				if (!wasMember) {
					sendMail({
						to: 'atm@zauartcc.org, datm@zauartcc.org, ta@zauartcc.org',
						subject: `New ${user.vis ? 'Visitor' : 'Member'}: ${user.name} | Chicago ARTCC`,
						template: 'newController',
						context: {
							name: `${user.name}`,
							email: user.email,
							cid: user.cid,
							rating: zau.ratingsShort[user.rating],
							vis: user.vis,
							type: user.vis ? 'visitor' : 'member',
							home: user.homeFacility ?? '',
						},
					});
				}
			} else {
				if (user.joinDate) {
					user.history.push({
						start: user.joinDate,
						end: new Date(),
						reason: `Removed from roster by an external service.`,
					});
				} else {
					syncUserHistory(user.cid);
				}

				user.joinDate = null;
				user.removalDate = new Date();
				user.oi = '';
				user.roleCodes = [];
				user.vis = false;
				user.set('homeFacility', undefined);
			}

			user.member = isMember;

			await saveWithUniqueOi(user, () => user.save());

			await clearUserCache(user.cid);
			await clearCachePrefix('operating-initials');

			await DossierModel.create({
				by: -1,
				affected: req.params['cid'],
				action: `%a was ${isMember ? 'added to' : 'removed from'} the roster by an external service.`,
				actionType: ACTION_TYPE.SET_MEMBERSHIP,
			});

			req.app.redis.lpush(
				'dbot:update_user',
				JSON.stringify(user.toJSON({ virtuals: false, version: false })),
			);

			return res.status(status.OK).json();
		} catch (e) {
			return next(e);
		}
	},
);

router.patch(
	'/:cid/visit',
	internalAuth,
	async (req: Request, res: Response, next: NextFunction) => {
		try {
			if (
				!req.params['cid'] ||
				req.params['cid'] === 'undefined' ||
				isNaN(Number(req.params['cid']))
			) {
				throwBadRequestException('Invalid CID');
			}

			if (typeof req.body.vis !== 'boolean') {
				throwBadRequestException('vis must be a boolean');
			}

			const user = await UserModel.findOne({ cid: req.params['cid'] })
				.cache('10 minutes', `user-${req.params['cid']}`)
				.exec();

			if (!user) {
				throwNotFoundException('User not found');
			}

			const wasMember = user.member === true;

			user.vis = req.body.vis;

			if (req.body.vis === true) {
				user.member = true;
				user.homeFacility = req.body.homeFacility;
				user.joinDate = user.joinDate ?? new Date();
				user.removalDate = null;

				const userOi = await checkOI(user);
				if (!userOi) {
					throwInternalServerErrorException('Unable to generate operating initials');
				}

				user.oi = userOi;

				if (!wasMember) {
					sendMail({
						to: 'atm@zauartcc.org, datm@zauartcc.org, ta@zauartcc.org',
						subject: `New Visitor: ${user.name} | Chicago ARTCC`,
						template: 'newController',
						context: {
							name: `${user.name}`,
							email: user.email,
							cid: user.cid,
							rating: zau.ratingsShort[user.rating],
							vis: true,
							type: 'visitor',
							home: user.homeFacility ?? '',
						},
					});
				}
			} else {
				user.set('homeFacility', undefined);

				if (user.member !== true) {
					user.oi = '';
				}
			}

			await saveWithUniqueOi(user, () => user.save());
			await clearUserCache(user.cid);
			await clearCachePrefix('operating-initials');

			await DossierModel.create({
				by: -1,
				affected: req.params['cid'],
				action: `%a was set as a ${req.body.vis ? 'visiting controller' : 'home controller'} by an external service.`,
				actionType: ACTION_TYPE.SET_VISIT_STATUS,
			});

			req.app.redis.lpush(
				'dbot:update_user',
				JSON.stringify(user.toJSON({ virtuals: false, version: false })),
			);

			return res.status(status.OK).json();
		} catch (e) {
			return next(e);
		}
	},
);

router.put('/:cid/roles', internalAuth, async (req: Request, res: Response, next: NextFunction) => {
	try {
		if (
			!req.params['cid'] ||
			req.params['cid'] === 'undefined' ||
			isNaN(Number(req.params['cid']))
		) {
			throwBadRequestException('Invalid CID');
		}

		const roles = req.body.roles;
		if (!roles || !Array.isArray(roles)) {
			throwBadRequestException('Roles must be an array');
		}

		const user = await UserModel.findOne({ cid: req.params['cid'] })
			.cache('10 minutes', `user-${req.params['cid']}`)
			.exec();

		if (!user) {
			throwNotFoundException('User not found');
		}

		const oldRoles = user.roleCodes;

		const allowedRoles = await RoleModel.find({}).exec();

		const seen = new Set<string>();
		const finalRoleCodes: string[] = [];

		roles.forEach((role) => {
			if (seen.has(role)) {
				return;
			}

			if (allowedRoles.find((x) => x.code === role)) {
				seen.add(role);
				finalRoleCodes.push(role);
			} else {
				console.warn('Invalid role sent for', user.cid, ':', role);
			}
		});

		const oldRoleSet = new Set(oldRoles);
		const newRoleSet = new Set(finalRoleCodes);

		const unchanged =
			oldRoleSet.size === newRoleSet.size && [...newRoleSet].every((r) => oldRoleSet.has(r));

		if (unchanged) {
			return res.status(status.OK).json();
		}

		user.roleCodes = finalRoleCodes;

		await user.save();
		await clearUserCache(user.cid);
		await clearCachePrefix('operating-initials');

		await DossierModel.create({
			by: -1,
			affected: req.params['cid'],
			action: `%a was updated by an external service.`,
			actionType: ACTION_TYPE.UPDATE_USER,
		});

		req.app.redis.lpush(
			'dbot:update_user',
			JSON.stringify(user.toJSON({ virtuals: false, version: false })),
		);

		return res.status(status.OK).json();
	} catch (e) {
		return next(e);
	}
});

router.put(
	'/:cid',
	getUser,
	hasRole(['atm', 'datm', 'ta', 'fe', 'ec', 'wm', 'ins', 'mtr']),
	isNotSelf(),
	async (req: Request, res: Response, next: NextFunction) => {
		try {
			const authUser = requireUser(req);
			if (!req.body) {
				throwBadRequestException('Invalid form data');
			}

			if (
				!req.params['cid'] ||
				req.params['cid'] === 'undefined' ||
				isNaN(Number(req.params['cid']))
			) {
				throwBadRequestException('Invalid CID');
			}

			// Find the existing user
			const user = await UserModel.findOne({ cid: req.params['cid'] }).exec();

			if (!user) {
				throwNotFoundException('User not found');
			}

			const { oi, roles, certs } = req.body;

			const oldRoles = [...(user.roleCodes ?? [])];
			const oldCertCodes = [...(user.certCodes ?? [])];
			const oldOi = user.oi ?? '';

			const formatCodes = (codes: string[]) =>
				codes.length ? [...codes].sort().join(', ') : 'none';
			const sameCodes = (a: string[], b: string[]) =>
				a.length === b.length && formatCodes(a) === formatCodes(b);

			// Handle certifications (certCodes and certificationDate)
			if (certs === undefined || certs === null) {
				throwBadRequestException('Certifications are required');
			}

			if (!Array.isArray(certs)) {
				throwBadRequestException('Certifications must be an array');
			}

			const knownCerts = await CertificationModel.find({})
				.lean()
				.cache('10 minutes', 'certifications')
				.exec();
			const knownCertCodes = new Set(knownCerts.map((cert) => cert.code));

			const requestedCerts = [...new Set<string>(certs)];

			for (const code of requestedCerts) {
				if (typeof code !== 'string' || !knownCertCodes.has(code)) {
					throwBadRequestException(`Unknown certification: ${code}`);
				}
			}

			const certsChanged = !sameCodes(oldCertCodes, requestedCerts);

			if (certsChanged && !authUser.isTrainingStaff) {
				throwForbiddenException('You are not authorized to modify certifications');
			}

			const existingCertMap = new Map(
				(user.certificationDate ?? []).map((cert) => [cert.code, cert]),
			);

			const updatedCertificationDate: ICertificationDate[] = requestedCerts.map((code) => ({
				code,
				// Keep the existing gainedDate if the certification already exists
				gainedDate: existingCertMap.get(code)?.gainedDate ?? new Date(),
			}));

			if (oi !== undefined && oi !== null && `${oi}`.length > 0) {
				const nextOi = `${oi}`.trim().toUpperCase();

				if (!/^[A-Z]{2}$/.test(nextOi)) {
					throwBadRequestException('Operating initials must be exactly two letters');
				}

				const oiOwner = await UserModel.findOne({
					oi: nextOi,
					cid: { $ne: user.cid },
					deletedAt: null,
					member: true,
				})
					.select('cid')
					.lean()
					.exec();

				if (oiOwner) {
					throwConflictException(
						`Operating initials ${nextOi} are already assigned to CID ${oiOwner.cid}`,
					);
				}

				user.oi = nextOi;
			}

			if (roles !== undefined) {
				const allRoles = await getRoles();
				const nextRoles = sanitizeRoleCodes(roles, allRoles);
				const assignable = await assignableRoleCodes(authUser, allRoles);

				const added = nextRoles.filter((code) => !oldRoles.includes(code));
				const removed = oldRoles.filter((code) => !nextRoles.includes(code));
				const denied = [...new Set([...added, ...removed])].filter((code) => !assignable.has(code));

				if (denied.length) {
					throwForbiddenException(`You cannot assign or remove: ${denied.join(', ')}`);
				}

				user.roleCodes = nextRoles;
			}

			user.certCodes = updatedCertificationDate.map((c) => c.code);
			user.certificationDate = updatedCertificationDate;

			try {
				await user.save();
			} catch (e) {
				if (isDuplicateOiError(e)) {
					throwConflictException(`Operating initials ${user.oi} are already in use`);
				}
				throw e;
			}
			await clearUserCache(user.cid);
			await clearCachePrefix('operating-initials');

			const changes: string[] = [];

			if (!sameCodes(oldRoles, user.roleCodes)) {
				changes.push(`roles ${formatCodes(oldRoles)} → ${formatCodes(user.roleCodes)}`);
			}

			if (!sameCodes(oldCertCodes, user.certCodes ?? [])) {
				changes.push(`certs ${formatCodes(oldCertCodes)} → ${formatCodes(user.certCodes ?? [])}`);
			}
			if (oldOi !== (user.oi ?? '')) {
				changes.push(`operating initials ${oldOi || 'none'} → ${user.oi || 'none'}`);
			}

			await DossierModel.create({
				by: authUser.cid,
				affected: req.params['cid'],
				action: `%a was updated by %b.${changes.length ? ` ${changes.join('; ')}.` : ''}`,
				actionType: ACTION_TYPE.UPDATE_USER,
			});

			req.app.redis.lpush(
				'dbot:update_user',
				JSON.stringify(user.toJSON({ virtuals: false, version: false })),
			);

			if (certsChanged) {
				await TrainingWaitlistModel.deleteMany({
					studentCid: user.cid,
					certCode: { $in: user.certCodes ?? [] },
				}).exec();

				await clearCachePrefix('waitlist');
			}

			return res.status(status.OK).json();
		} catch (e) {
			return next(e);
		}
	},
);

router.patch(
	'/:cid/remove-cert',
	internalAuth,
	async (req: Request, res: Response, next: NextFunction) => {
		try {
			if (
				!req.params['cid'] ||
				req.params['cid'] === 'undefined' ||
				isNaN(Number(req.params['cid']))
			) {
				throwBadRequestException('Invalid CID');
			}

			const user = await UserModel.findOne({ cid: req.params['cid'] })
				.cache('10 minutes', `user-${req.params['cid']}`)
				.exec();

			if (!user) {
				throwNotFoundException('User not found');
			}

			user.certCodes = [];
			user.certificationDate = [];

			await user.save();
			await clearUserCache(user.cid);

			req.app.redis.lpush(
				'dbot:update_user',
				JSON.stringify(user.toJSON({ virtuals: false, version: false })),
			);

			return res.status(status.OK).json({ message: 'Certs removed successfully' });
		} catch (e) {
			return next(e);
		}
	},
);

router.delete(
	'/:cid',
	getUser,
	isManagement,
	isNotSelf(false),
	async (req: Request, res: Response, next: NextFunction) => {
		try {
			const authUser = requireUser(req);
			if (typeof req.body.reason !== 'string' || req.body.reason.length > 4000) {
				throwBadRequestException('Invalid reason');
			}

			const reason = stripTags(req.body.reason);

			if (!reason) {
				throwBadRequestException('Invalid reason');
			}

			if (
				!req.params['cid'] ||
				req.params['cid'] === 'undefined' ||
				isNaN(Number(req.params['cid']))
			) {
				throwBadRequestException('Invalid CID');
			}

			const user = await UserModel.findOne({ cid: req.params['cid'] })
				.cache('10 minutes', `user-${req.params['cid']}`)
				.exec();

			if (!user) {
				throwNotFoundException('User not found');
			}

			if (zau.isProd) {
				if (user.vis) {
					await vatusaApi.delete(`/facility/ZAU/roster/manageVisitor/${req.params['cid']}`, {
						data: {
							reason,
							by: authUser.cid,
						},
					});
				} else {
					await vatusaApi.delete(`/facility/ZAU/roster/${req.params['cid']}`, {
						data: {
							reason,
							by: authUser.cid,
						},
					});
				}
			}

			user.member = false;
			user.removalDate = new Date();
			if (user.joinDate) {
				user.history.push({
					start: user.joinDate,
					end: new Date(),
					reason,
				});
			} else {
				// Give VATUSA time to process to the roster removal
				setTimeout(() => {
					syncUserHistory(user.cid);
				}, 30 * 1000);
			}
			user.joinDate = null;
			user.oi = '';
			user.roleCodes = [];

			await user.save();
			await clearUserCache(user.cid);
			await clearCachePrefix('operating-initials');

			await DossierModel.create({
				by: authUser.cid,
				affected: req.params['cid'],
				action: `%a was removed from the roster by %b, reason: ${reason}`,
				actionType: ACTION_TYPE.DELETE_USER,
			});

			req.app.redis.lpush(
				'dbot:update_user',
				JSON.stringify(user.toJSON({ virtuals: false, version: false })),
			);

			return res.sendStatus(status.NO_CONTENT);
		} catch (e) {
			return next(e);
		}
	},
);

export default router;
