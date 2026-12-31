import { Router, type NextFunction, type Request, type Response } from 'express';
import { DateTime } from 'luxon';
import { parseDate, requireObjectId } from '../../helpers/validation.js';
import {
	throwBadRequestException,
	throwConflictException,
	throwForbiddenException,
	throwNotFoundException,
	throwTooManyRequestsException,
} from '../../helpers/errors.js';
import { sendMail, sendMailAndWait } from '../../helpers/mailer.js';
import { clearCachePrefix } from '../../helpers/redis.js';
import { isMember, isTrainingStaff } from '../../middleware/auth.js';
import getUser, { requireUser } from '../../middleware/user.js';
import { NotificationModel } from '../../models/notification.js';
import { TrainingRequestMilestoneModel } from '../../models/trainingMilestone.js';
import { TrainingRequestModel } from '../../models/trainingRequest.js';
import { TrainingSessionModel } from '../../models/trainingSession.js';
import { UserModel } from '../../models/user.js';
import status from '../../types/status.js';

const router = Router();

router.get(
	'/upcoming',
	getUser,
	isMember,
	async (req: Request, res: Response, next: NextFunction) => {
		try {
			const user = requireUser(req);
			const upcoming = await TrainingRequestModel.find({
				studentCid: user.cid,
				deleted: false,
				startTime: {
					$gt: new Date(new Date().toUTCString()), // request is in the future
				},
			})
				.populate('instructor', 'fname lname cid')
				.populate('milestone', 'code name')
				.sort({ startTime: 'asc' })
				.lean()
				.cache('10 minutes', `training-requests-${user.cid}`)
				.exec();

			return res.status(status.OK).json(upcoming);
		} catch (e) {
			return next(e);
		}
	},
);

router.post('/new', getUser, isMember, async (req: Request, res: Response, next: NextFunction) => {
	try {
		const user = requireUser(req);
		if (!req.body?.never || req.body.never) {
			throwBadRequestException('Temporarily Disabled');
		}
		if (
			!req.body?.submitter ||
			!req.body.startTime ||
			!req.body.endTime ||
			!req.body.milestone ||
			typeof req.body.milestone !== 'string' ||
			typeof req.body.remarks !== 'string'
		) {
			throwBadRequestException('All fields are required');
		}

		if (req.body.remarks.length > 500) {
			throwBadRequestException('Remarks too long');
		}

		if (new Date(req.body.startTime) < new Date() || new Date(req.body.endTime) < new Date()) {
			throwBadRequestException('Dates must be in the future');
		}

		if (new Date(req.body.startTime) > new Date(req.body.endTime)) {
			throwBadRequestException('End time must be greater than start time');
		}

		if (
			(new Date(req.body.endTime).getTime() - new Date(req.body.startTime).getTime()) / 60000 <
			60
		) {
			throwBadRequestException('Duration must be at least 60 minutes');
		}

		if (
			(new Date(req.body.endTime).getTime() - new Date(req.body.startTime).getTime()) / 60000 >
			960
		) {
			throwBadRequestException('Duration must be less than 16 hours');
		}

		const student = await UserModel.findOne({ cid: user.cid })
			.select('fname lname')
			.lean()
			.cache('10 minutes', `user-training-${user.cid}`)
			.exec();
		if (!student) {
			throwNotFoundException('Student Not Found');
		}

		const milestoneCode = req.body.milestone as string;

		const milestone = await TrainingRequestMilestoneModel.findOne({
			code: milestoneCode,
			isActive: true,
		})
			.lean()
			.cache('1 day', `milestone-${milestoneCode}`)
			.exec();

		if (!milestone) {
			throwNotFoundException('Milestone Not Found');
		}

		const quotaKey = `TRAININGREQ:${user.cid}`;
		const requestCount = await req.app.redis.incr(quotaKey);

		if (requestCount === 1) {
			await req.app.redis.expire(quotaKey, 14400);
		}

		if (requestCount > 5) {
			await req.app.redis.decr(quotaKey);

			throwTooManyRequestsException('You have requested too many session in the past 4 hours.');
		}

		try {
			await TrainingRequestModel.create({
				studentCid: user.cid,
				startTime: new Date(req.body.startTime),
				endTime: new Date(req.body.endTime),
				milestoneCode,
				remarks: req.body.remarks,
			});
		} catch (err) {
			await req.app.redis.decr(quotaKey);

			throw err;
		}

		await clearCachePrefix(`training-requests-${user.cid}`);
		await clearCachePrefix('open-requests');
		await clearCachePrefix('stats');

		sendMail({
			to: 'training@zauartcc.org',
			subject: `New Training Request: ${student.name} | Chicago ARTCC`,
			template: 'newRequest',
			context: {
				student: student.fname + ' ' + student.lname,
				startTime: new Date(req.body.startTime).toLocaleString('en-US', {
					month: 'long',
					day: 'numeric',
					year: 'numeric',
					timeZone: 'UTC',
					hour: '2-digit',
					minute: '2-digit',
					hourCycle: 'h23',
				}),
				endTime: new Date(req.body.endTime).toLocaleString('en-US', {
					month: 'long',
					day: 'numeric',
					year: 'numeric',
					timeZone: 'UTC',
					hour: '2-digit',
					minute: '2-digit',
					hourCycle: 'h23',
				}),
				milestone: milestone.code.toUpperCase() + ' - ' + milestone.name,
			},
		});

		return res.status(status.CREATED).json();
	} catch (e) {
		return next(e);
	}
});

router.get(
	'/open',
	getUser,
	isTrainingStaff,
	async (req: Request, res: Response, next: NextFunction) => {
		try {
			const days = +(req.query['period'] as string) || 21;
			const startOfWeek = DateTime.utc().startOf('week');
			const endOfRange = startOfWeek.plus({ days });

			const requests = await TrainingRequestModel.find({
				startTime: {
					$gte: startOfWeek.toJSDate(),
					$lte: endOfRange.toJSDate(),
				},
				instructorCid: null,
				deleted: false,
			})
				.select('startTime')
				.lean()
				.cache('10 minutes', `open-requests-${days}`)
				.exec();

			return res.status(status.OK).json(requests);
		} catch (e) {
			return next(e);
		}
	},
);

router.get(
	'/open/:date',
	getUser,
	isTrainingStaff,
	async (req: Request, res: Response, next: NextFunction) => {
		try {
			if (!req.params['date'] || req.params['date'] === 'undefined') {
				throwBadRequestException('Invalid date');
			}

			const paramDate = req.params['date'] as string;
			const d = new Date(
				`${paramDate.slice(0, 4)}-${paramDate.slice(4, 6)}-${paramDate.slice(6, 8)}`,
			);
			const dayAfter = new Date(d);
			dayAfter.setUTCDate(dayAfter.getUTCDate() + 1);

			const requests = await TrainingRequestModel.find({
				startTime: {
					$gte: d.toISOString(),
					$lt: dayAfter.toISOString(),
				},
				instructorCid: null,
				deleted: false,
			})
				.populate('student', 'fname lname rating vis')
				.populate('milestone', 'name code')
				.lean()
				.cache('10 minutes', `open-requests-${paramDate}`)
				.exec();

			return res.status(status.OK).json(requests);
		} catch (e) {
			return next(e);
		}
	},
);

router.post(
	'/:id/take',
	getUser,
	isTrainingStaff,
	async (req: Request, res: Response, next: NextFunction) => {
		try {
			const user = requireUser(req);
			const id = requireObjectId(req.params['id']);
			const startTime = parseDate(req.body.startTime, 'start time');
			const endTime = parseDate(req.body.endTime, 'end time');

			if (endTime <= startTime) {
				throwBadRequestException('End time must be greater than start time');
			}

			if (startTime <= new Date()) {
				throwBadRequestException('Start time must be in the future');
			}

			const duration = endTime.getTime() - startTime.getTime();

			if (duration < 15 * 60 * 1000 || duration > 8 * 60 * 60 * 1000) {
				throwBadRequestException('Duration must be between 15 minutes and 8 hours');
			}

			const target = await TrainingRequestModel.findOne({
				_id: id,
				deleted: false,
			})
				.select('studentCid instructorCid milestoneCode')
				.lean()
				.exec();

			if (!target) {
				throwNotFoundException('Training Request Not Found');
			}

			if (target.studentCid === user.cid) {
				throwForbiddenException('You cannot take your own training request');
			}

			if (target.instructorCid) {
				throwConflictException('Training Request Already Taken');
			}

			const clash = await TrainingSessionModel.findOne({
				deleted: { $ne: true },
				$or: [{ instructorCid: user.cid }, { studentCid: target.studentCid }],
				startTime: { $lt: endTime },
				endTime: { $gt: startTime },
			})
				.select('instructorCid studentCid')
				.lean()
				.exec();

			if (clash) {
				throwConflictException(
					clash.instructorCid === user.cid
						? 'You already have a session during that time'
						: 'The student already has a session during that time',
				);
			}

			// Session is created first so a lost claim race can be rolled back.
			const session = await TrainingSessionModel.create({
				studentCid: target.studentCid,
				instructorCid: user.cid,
				startTime,
				endTime,
				milestoneCode: target.milestoneCode,
				submitted: false,
			});

			const request = await TrainingRequestModel.findOneAndUpdate(
				{
					_id: id,
					studentCid: { $ne: user.cid },
					instructorCid: null,
					deleted: false,
				},
				{
					$set: {
						instructorCid: user.cid,
						startTime,
						endTime,
					},
				},
				{ new: true },
			)
				.lean()
				.exec();

			if (!request) {
				await session.delete();
				throwConflictException('Training Request Already Taken');
			}

			await clearCachePrefix('open-requests');
			await clearCachePrefix(`training-requests-${request.studentCid}`);
			await clearCachePrefix(`sessions-instructor-${user.cid}`);
			await clearCachePrefix('user-sessions');
			await clearCachePrefix('stats');

			const student = await UserModel.findOne({ cid: request.studentCid })
				.select('fname lname email')
				.lean()
				.cache('10 minutes', `user-take-${request.studentCid}`)
				.exec();
			if (!student) {
				throwNotFoundException('Student Not Found');
			}

			const instructor = await UserModel.findOne({ cid: user.cid })
				.select('fname lname email')
				.lean()
				.cache('10 minutes', `user-take-${user.cid}`)
				.exec();
			if (!instructor) {
				throwNotFoundException('Instructor Not Found');
			}

			await sendMailAndWait({
				to: '', // Hide student and instructor emails
				bcc: `${student.email}, ${instructor.email}`,
				subject: 'Training Request Taken | Chicago ARTCC',
				template: 'requestTaken',
				context: {
					student: student.fname + ' ' + student.lname,
					instructor: instructor.fname + ' ' + instructor.lname,
					startTime: new Date(session.startTime).toLocaleString('en-US', {
						month: 'long',
						day: 'numeric',
						year: 'numeric',
						timeZone: 'UTC',
						hour: '2-digit',
						minute: '2-digit',
						hourCycle: 'h23',
					}),
					endTime: new Date(session.endTime).toLocaleString('en-US', {
						month: 'long',
						day: 'numeric',
						year: 'numeric',
						timeZone: 'UTC',
						hour: '2-digit',
						minute: '2-digit',
						hourCycle: 'h23',
					}),
				},
			}).catch(() => {});

			return res.status(status.OK).json();
		} catch (e) {
			return next(e);
		}
	},
);

router.delete(
	'/:id',
	getUser,
	isMember,
	async (req: Request, res: Response, next: NextFunction) => {
		try {
			const user = requireUser(req);
			const id = requireObjectId(req.params['id']);

			const request = await TrainingRequestModel.findOne({
				_id: id,
				deleted: { $ne: true },
			}).exec();

			if (!request) {
				throwNotFoundException('Training Request Not Found');
			}

			if (request.instructorCid) {
				throwConflictException(
					'This request has already been taken by an instructor and cannot be deleted',
				);
			}

			const isSelf = user.cid === request.studentCid;

			if (!isSelf && !user.isSeniorStaff) {
				throwForbiddenException('You are not authorized to delete this training request');
			}

			const { studentCid } = request;

			await request.delete();
			await clearCachePrefix('open-requests');
			await clearCachePrefix(`training-requests-${studentCid}`);
			await clearCachePrefix('stats');

			if (isSelf) {
				await NotificationModel.create({
					recipient: user.cid,
					read: false,
					title: 'Training Request Cancelled',
					content: 'You have deleted your training request.',
				});

				await clearCachePrefix(`notifications-${user.cid}`);
			} else {
				await NotificationModel.create({
					recipient: request.studentCid,
					read: false,
					title: 'Training Request Cancelled',
					content: `Your training request has been deleted by ${user.name}.`,
				});

				await clearCachePrefix(`notifications-${request.studentCid}`);
			}

			return res.sendStatus(status.NO_CONTENT);
		} catch (e) {
			return next(e);
		}
	},
);

export default router;
