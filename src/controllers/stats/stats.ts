import axios from 'axios';
import { Router, type NextFunction, type Request, type Response } from 'express';
import { DateTime } from 'luxon';
import type { FlattenMaps } from 'mongoose';
import { throwInternalServerErrorException } from '../../helpers/errors.js';
import { boundedInt, requireCid } from '../../helpers/validation.js';
import zau from '../../helpers/zau.js';
import { hasRole, isStaff, isTrainingStaff } from '../../middleware/auth.js';
import internalAuth from '../../middleware/internalAuth.js';
import getUser from '../../middleware/user.js';
import { ControllerHoursModel } from '../../models/controllerHours.js';
import { FeedbackModel } from '../../models/feedback.js';
import { TrainingRequestModel } from '../../models/trainingRequest.js';
import { TrainingSessionModel } from '../../models/trainingSession.js';
import { UserModel, type IUser } from '../../models/user.js';
import status from '../../types/status.js';

const router = Router();

const months = [
	'',
	'January',
	'February',
	'March',
	'April',
	'May',
	'June',
	'July',
	'August',
	'September',
	'October',
	'November',
	'December',
];

interface MonthBucket {
	_id: { year: number; month: number };
	month: string;
	year: number;
	total: number;
}

/**
 * Builds the 12 month buckets for a dashboard series in UTC, newest first, so the
 * buckets always agree with the `$month`/`$year` aggregation stage regardless of
 * the host timezone.
 */
function monthBuckets<T extends object>(extra: T): (MonthBucket & T)[] {
	return Array.from({ length: 12 }, (_, i) => {
		const date = DateTime.utc().startOf('month').minus({ months: i });

		return {
			_id: { year: date.year, month: date.month },
			month: months[date.month] ?? '',
			year: date.year,
			total: 0,
			...extra,
		};
	});
}

/**
 * Joins an aggregation result onto the UTC month buckets by year/month key instead
 * of splicing placeholders into the source array, which keeps the series at exactly
 * 12 entries with no missing or duplicated months.
 */
function fillMonthBuckets<T extends object>(
	rows: readonly { _id: { year: number; month: number } }[],
	extra: T,
): (MonthBucket & T)[] {
	const byKey = new Map(rows.map((row) => [`${row._id.year}-${row._id.month}`, row]));

	return monthBuckets(extra).map((bucket) => {
		const match = byKey.get(`${bucket._id.year}-${bucket._id.month}`);

		return match ? { ...bucket, ...match } : bucket;
	});
}

//#region Dashboards
router.get('/admin', getUser, isStaff, async (_req: Request, res: Response, next: NextFunction) => {
	try {
		const d = new Date();
		const thisMonth = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), 1));
		const nextMonth = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 1));
		const monthKey = thisMonth.toISOString().slice(0, 7);

		const totalTime = await ControllerHoursModel.aggregate([
			{ $match: { timeStart: { $gt: thisMonth, $lt: nextMonth } } },
			{ $project: { length: { $subtract: ['$timeEnd', '$timeStart'] } } },
			{ $group: { _id: null, total: { $sum: '$length' } } },
		])
			.cache('10 minutes', `stats-admin-total-time-${monthKey}`)
			.exec();

		const sessionCount = await ControllerHoursModel.aggregate([
			{ $match: { timeStart: { $gt: thisMonth, $lt: nextMonth } } },
			{ $group: { _id: null, total: { $sum: 1 } } },
		])
			.cache('10 minutes', `stats-admin-session-count-${monthKey}`)
			.exec();

		const feedback = await FeedbackModel.aggregate([
			{ $match: { approved: true } },
			{ $project: { month: { $month: '$createdAt' }, year: { $year: '$createdAt' } } },
			{
				$group: {
					_id: {
						month: '$month',
						year: '$year',
					},
					total: { $sum: 1 },
					month: { $first: '$month' },
					year: { $first: '$year' },
				},
			},
			{ $sort: { year: -1, month: -1 } },
			{ $limit: 12 },
		])
			.cache('10 minutes', 'stats-admin-feedback')
			.exec();

		const hours = await ControllerHoursModel.aggregate([
			{
				$project: {
					length: {
						$subtract: ['$timeEnd', '$timeStart'],
					},
					month: {
						$month: '$timeStart',
					},
					year: {
						$year: '$timeStart',
					},
				},
			},
			{
				$group: {
					_id: {
						month: '$month',
						year: '$year',
					},
					total: { $sum: '$length' },
					month: { $first: '$month' },
					year: { $first: '$year' },
				},
			},
			{ $sort: { year: -1, month: -1 } },
			{ $limit: 12 },
		])
			.cache('10 minutes', 'stats-admin-hours')
			.exec();

		for (const item of feedback) {
			item.month = months[item.month];
		}
		for (const item of hours) {
			item.month = months[item.month];
			item.total = Math.round(item.total / 1000);
		}

		const homeCount = await UserModel.countDocuments({ member: true, vis: false })
			.cache('10 minutes', 'stats-admin-home-count')
			.exec();
		const visitorCount = await UserModel.countDocuments({ member: true, vis: true })
			.cache('10 minutes', 'stats-admin-visitor-count')
			.exec();
		const ratingCounts = await UserModel.aggregate([
			{ $match: { member: true } },
			{ $group: { _id: '$rating', count: { $sum: 1 } } },
			{ $sort: { _id: -1 } },
		])
			.cache('10 minutes', 'stats-admin-rating-counts')
			.exec();

		for (const item of ratingCounts) {
			item.rating = zau.ratingsShort[item._id];
		}

		const hoursSeries = fillMonthBuckets(hours, {});
		const feedbackSeries = fillMonthBuckets(feedback, {});

		return res.status(status.OK).json({
			totalTime: totalTime[0] ? Math.round(totalTime[0].total / 1000) : 0,
			totalSessions: sessionCount[0] ? Math.round(sessionCount[0].total) : 0,
			feedback: feedbackSeries.reverse(),
			hours: hoursSeries.reverse(),
			counts: {
				home: homeCount,
				vis: visitorCount,
				byRating: ratingCounts.reverse(),
			},
		});
	} catch (e) {
		return next(e);
	}
});

router.get(
	'/ins',
	getUser,
	isTrainingStaff,
	async (_req: Request, res: Response, next: NextFunction) => {
		try {
			const sessions = await TrainingSessionModel.aggregate([
				{
					$project: {
						month: { $month: '$startTime' },
						year: { $year: '$startTime' },
						durationMs: { $subtract: ['$endTime', '$startTime'] },
					},
				},
				{
					$group: {
						_id: {
							month: '$month',
							year: '$year',
						},
						total: { $sum: 1 },
						totalTimeMs: { $sum: '$durationMs' },
						month: { $first: '$month' },
						year: { $first: '$year' },
					},
				},
				{
					$project: {
						_id: 1,
						total: 1,
						month: 1,
						year: 1,
						totalTime: { $divide: ['$totalTimeMs', 1000] },
					},
				},
				{ $sort: { year: -1, month: -1 } },
				{ $limit: 12 },
			])
				.cache('10 minutes', 'stats-ins-sessions')
				.exec();

			for (const item of sessions) {
				item.month = months[item.month];
			}

			return res.status(status.OK).json({
				sessions: fillMonthBuckets(sessions, { totalTime: 0 }).reverse(),
			});
		} catch (e) {
			return next(e);
		}
	},
);
//#endregion

//#region Controller Activity Page
// Dev-only tracing target for /activity; never active in production.
function resolveDebugCid(req: Request): number {
	if (!zau.isDev) return 0;

	const raw = req.query['debugCid'] ?? req.query['cid'] ?? process.env['STATS_DEBUG_CID'];
	const cid = Number(raw);

	return Number.isInteger(cid) && cid > 0 ? cid : 0;
}

function isDebugUser(cid: number, debugCid: number): boolean {
	return debugCid !== 0 && cid === debugCid;
}

function isExempt(user: IUser, startOfPeriod: Date, debugCid = 0) {
	const debug = isDebugUser(user.cid, debugCid);

	if (debug) {
		console.log(`Checking exemption for test user ${user.cid}`);
		console.log(
			`User joinDate: ${user.joinDate}, Start of ${zau.activity.period.unit}: ${startOfPeriod}`,
		);
	}

	if (user.joinDate && user.joinDate >= startOfPeriod) {
		if (debug) {
			console.log(
				`Test user ${user.cid} is exempt: joined during the ${zau.activity.period.unit}.`,
			);
		}
		return true;
	}

	if (user.certificationDate && Array.isArray(user.certificationDate)) {
		if (debug) {
			console.log(`CertificationDates for test user ${user.cid}:`, user.certificationDate);
		}

		const promotedToS1 = user.certificationDate.some((cert) => {
			const gainedDate = cert.gainedDate;

			if (debug) {
				console.log(`Cert code: ${cert.code}, Gained Date: ${gainedDate}`);
			}

			return cert.code === 'gnd' && gainedDate && gainedDate >= startOfPeriod;
		});

		if (promotedToS1) {
			if (debug) {
				console.log(
					`Test user ${user.cid} is exempt: promoted from OBS to S1 during the ${zau.activity.period.unit}.`,
				);
			}
			return true;
		}
	} else if (debug) {
		console.log(`Test user ${user.cid} has no valid certificationDate array.`);
	}

	if (debug) console.log(`Test user ${user.cid} is not exempt.`);
	return false;
}

interface UserDataEntry extends FlattenMaps<IUser> {
	totalTime: number;
	totalSessions: number;
	totalRequests: number;
	exempt: boolean;
	protected: boolean;
	tooLow: boolean;
	obsTime: number;
}

interface UserDataMap {
	[key: number]: UserDataEntry;
}

router.get(
	'/activity',
	getUser,
	hasRole(['atm', 'datm', 'ta', 'wm']),
	async (req: Request, res: Response, next: NextFunction) => {
		try {
			const debugCid = resolveDebugCid(req);

			const period = boundedInt(
				req.query['period'],
				1,
				4,
				zau.activity.period.periodFromDate(),
				'period',
			);
			const year = boundedInt(
				req.query['year'],
				2010,
				DateTime.utc().year + 1,
				DateTime.utc().year,
				'year',
			);
			const startofPeriod = zau.activity.period.periodStartFromPeriod(period, year);
			const endOfPeriod = zau.activity.period.periodEndFromPeriod(period, year);
			console.log(
				`${zau.activity.period.unit}: ${period}, Year: ${year}, Start: ${startofPeriod}, End: ${endOfPeriod}`,
			);

			const users = await UserModel.find({ member: true })
				.select(
					'fname lname cid oi vis rating isStaff certCodes createdAt roleCodes certCodes joinDate certificationDate absence',
				)
				.populate('certifications')
				.populate({ path: 'certificationDate', select: 'code gainedDate' })
				.populate({
					path: 'absence',
					match: {
						createdAt: { $lt: endOfPeriod },
						expirationDate: { $gte: startofPeriod },
						deleted: false,
					},
					select: 'expirationDate createdAt',
				})
				.lean({ virtuals: true })
				.cache('10 minutes', `stats-activity-users-${period}-${year}`)
				.exec();

			const [activityReduced, trainingRequests, trainingSessions, obsReduced] = await Promise.all([
				ControllerHoursModel.aggregate([
					{
						$match: {
							timeStart: { $gte: startofPeriod, $lt: endOfPeriod },
							isStudent: { $ne: true },
							isInstructor: { $ne: true },
						},
					},
					{
						$project: {
							cid: 1,
							position: { $toUpper: '$position' },
							totalTime: { $divide: [{ $subtract: ['$timeEnd', '$timeStart'] }, 1000] },
						},
					},
					{ $match: { position: { $exists: true, $not: /_OBS$/ } } },
					{ $group: { _id: '$cid', totalTime: { $sum: '$totalTime' } } },
				])
					.cache('10 minutes', `stats-activity-hours-${period}-${year}`)
					.exec(),
				TrainingRequestModel.aggregate([
					{
						$match: {
							startTime: { $gte: startofPeriod, $lt: endOfPeriod },
						},
					},
					{ $group: { _id: '$studentCid', totalRequests: { $sum: 1 } } },
				])
					.cache('10 minutes', `stats-activity-requests-${period}-${year}`)
					.exec(),
				TrainingSessionModel.aggregate([
					{
						$match: {
							startTime: { $gte: startofPeriod, $lt: endOfPeriod },
						},
					},
					{ $group: { _id: '$studentCid', totalSessions: { $sum: 1 } } },
				])
					.cache('10 minutes', `stats-activity-sessions-${period}-${year}`)
					.exec(),
				ControllerHoursModel.aggregate([
					{
						$match: {
							timeStart: { $gte: startofPeriod, $lt: endOfPeriod },
							isStudent: { $ne: true },
							isInstructor: { $ne: true },
						},
					},
					{
						$project: {
							cid: 1,
							position: { $toUpper: '$position' },
							totalTime: { $divide: [{ $subtract: ['$timeEnd', '$timeStart'] }, 1000] },
						},
					},
					{ $match: { position: { $exists: true, $regex: /_OBS$/ } } },
					{ $group: { _id: '$cid', totalTime: { $sum: '$totalTime' } } },
				])
					.cache('10 minutes', `stats-activity-obs-${period}-${year}`)
					.exec(),
			]);

			const activityMap = Object.fromEntries(
				activityReduced.map(({ _id, totalTime }) => [_id, totalTime]),
			);
			const trainingRequestsMap = Object.fromEntries(
				trainingRequests.map(({ _id, totalRequests }) => [_id, totalRequests]),
			);
			const trainingSessionsMap = Object.fromEntries(
				trainingSessions.map(({ _id, totalSessions }) => [_id, totalSessions]),
			);
			const obsMap = Object.fromEntries(obsReduced.map(({ _id, totalTime }) => [_id, totalTime]));

			const userData: UserDataMap = {};

			for (const user of users) {
				if (isDebugUser(user.cid, debugCid)) console.log(`Processing test user: ${user.cid}`);

				const totalTime = activityMap[user.cid] || 0;
				const totalRequests = trainingRequestsMap[user.cid] || 0;
				const totalSessions = trainingSessionsMap[user.cid] || 0;
				const obsTime = user.rating === 1 ? obsMap[user.cid] || 0 : 0;

				const exempt = isExempt(user as unknown as IUser, startofPeriod, debugCid);
				const protectedStatus =
					user.isStaff ||
					[1202744].includes(user.cid) ||
					user.absence.some((a) => new Date(a.expirationDate) > endOfPeriod);

				userData[user.cid] = {
					...user,
					totalTime,
					totalRequests,
					totalSessions,
					exempt,
					protected: protectedStatus,
					tooLow: false,
					obsTime,
				};
			}

			Object.keys(userData).forEach((cid) => {
				const user = userData[parseInt(cid, 10)]!;

				let tooLow = false; // Default: user has enough activity
				const debug = isDebugUser(user.cid, debugCid);

				if (debug) {
					console.log(`\n🔍 Checking "tooLow" for Test User ${cid}`);
					console.log(`Total Time: ${user.totalTime}s`);
					console.log(`Total Sessions: ${user.totalSessions}`);
					console.log(`Rating: ${user.rating}`);
					console.log(`Exempt: ${user.exempt}`);
					if (user.rating === 1) {
						console.log(`OBS Time: ${user.obsTime}`);
					}
				}

				if (!user.exempt) {
					if (user.rating === 1) {
						// Policy: an OBS is inactive only when both the OBS time and the
						// training session minimums are unmet.
						if (
							user.obsTime < zau.activity.requirements.observer.seconds &&
							user.totalSessions < zau.activity.requirements.observer.trainingSessions
						) {
							if (debug) {
								console.log(
									`❌ Test User ${cid} flagged tooLow: OBS time (${user.obsTime}s) and training sessions (${user.totalSessions}) both below ${zau.activity.requirements.observer.hours} ${zau.activity.requirements.unit} / ${zau.activity.requirements.observer.trainingSessions} sessions`,
								);
							}
							tooLow = true;
						}
					} else if (user.totalTime < zau.activity.requirements.controller.seconds) {
						if (debug) {
							console.log(
								`❌ Test User ${cid} flagged tooLow: totalTime (${user.totalTime}s) is less than ${zau.activity.requirements.controller.hours} ${zau.activity.requirements.unit}`,
							);
						}
						tooLow = true;
					}
				} else if (debug) {
					console.log(`✅ Test User ${cid} is exempt, skipping tooLow checks.`);
				}

				userData[parseInt(cid, 10)]!.tooLow = tooLow;

				if (debug) {
					console.log(`✅ Final "tooLow" status for Test User ${cid}: ${tooLow}`);
				}
			});

			res.status(status.OK).json({
				activity: Object.values(userData),
				activityPeriod: period,
				activityStart: startofPeriod,
				activityEnd: endOfPeriod,
				activityYear: year,
				periodData: zau.activity.period,
			});
		} catch (e) {
			return next(e);
		}
	},
);
//#endregion

router.post(
	'/fifty/:cid',
	internalAuth,
	async (req: Request, res: Response, next: NextFunction) => {
		try {
			const { redis } = req.app;
			const cid = requireCid(req.params['cid']);
			const fiftyData = await getFiftyData(cid);

			await redis
				.multi()
				.set(`FIFTY:${cid}`, String(fiftyData))
				.expire(`FIFTY:${cid}`, 86400)
				.exec();

			return res.status(status.CREATED).json();
		} catch (e) {
			return next(e);
		}
	},
);

const getFiftyData = async (cid: number) => {
	const today = DateTime.utc();
	const chkDate = today.minus({ days: 60 });

	const { data: fiftyData } = await axios.get(
		`https://api.vatsim.net/api/ratings/${cid}/atcsessions/?start=${chkDate.toISODate()}&group_by_callsign`,
	);

	if (!Array.isArray(fiftyData?.results)) {
		throwInternalServerErrorException('VATSIM returned an unexpected payload');
	}

	let total = 0;

	for (const session of fiftyData.results) {
		const callsignParts = session.callsign.split('_');

		if (!zau.atcPos.includes(callsignParts[0])) {
			total += session.total_minutes_on_callsign;
		}
	}

	return total;
};

export default router;
