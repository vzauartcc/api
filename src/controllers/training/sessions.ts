import { Router, type NextFunction, type Request, type Response } from 'express';
import { body, validationResult } from 'express-validator';
import { DateTime } from 'luxon';
import {
	throwBadRequestException,
	throwForbiddenException,
	throwNotFoundException,
} from '../../helpers/errors.js';
import { sanitizeInput } from '../../helpers/html.js';
import { clearCachePrefix } from '../../helpers/redis.js';
import {
	isOtsLocked,
	OTS_STATUSES,
	parseSessionTiming,
	SUBMIT_EDIT_WINDOW_MS,
} from '../../helpers/trainingSession.js';
import { vatusaApi } from '../../helpers/vatusa.js';
import zau from '../../helpers/zau.js';
import { isTrainingStaff } from '../../middleware/auth.js';
import getUser from '../../middleware/user.js';
import { NotificationModel } from '../../models/notification.js';
import { TrainingRequestMilestoneModel } from '../../models/trainingMilestone.js';
import { TrainingSessionModel } from '../../models/trainingSession.js';
import { UserModel } from '../../models/user.js';
import status from '../../types/status.js';

const router = Router();

const MAX_NOTES_LENGTH = 10_000;

const requiredField = (field: string) =>
	body(field).exists({ values: 'null' }).withMessage('All fields are required');

const sessionFieldValidation = [
	body('position')
		.exists({ values: 'null' })
		.withMessage('All fields are required')
		.bail()
		.isString()
		.withMessage('Invalid Position')
		.bail()
		.trim()
		.notEmpty()
		.withMessage('All fields are required'),
	requiredField('startTime'),
	requiredField('endTime'),
	requiredField('progress'),
	requiredField('movements'),
	requiredField('location'),
	body('studentNotes')
		.exists({ values: 'null' })
		.withMessage('All fields are required')
		.bail()
		.isLength({ max: MAX_NOTES_LENGTH })
		.withMessage(`Student notes must not exceed ${MAX_NOTES_LENGTH} characters`),
	body('insNotes')
		.optional({ values: 'null' })
		.isLength({ max: MAX_NOTES_LENGTH })
		.withMessage(`Instructor notes must not exceed ${MAX_NOTES_LENGTH} characters`),
];

const otsValidation = body('ots')
	.exists({ values: 'null' })
	.withMessage('All fields are required')
	.bail()
	.toInt()
	.isIn([...OTS_STATUSES])
	.withMessage('Invalid OTS status');

const updateOtsValidation = body('ots')
	.optional()
	.toInt()
	.isIn([...OTS_STATUSES])
	.withMessage('Invalid OTS status');

const sessionReferenceValidation = [
	body('student')
		.exists({ values: 'null' })
		.withMessage('All fields are required')
		.bail()
		.isInt({ min: 1 })
		.withMessage('Invalid Student')
		.toInt(),
	body('milestone')
		.exists({ values: 'null' })
		.withMessage('All fields are required')
		.bail()
		.trim()
		.notEmpty()
		.withMessage('Invalid Milestone'),
];

const createSessionValidation = [
	...sessionFieldValidation,
	...sessionReferenceValidation,
	otsValidation,
];

const updateSubmitValidation = [...sessionFieldValidation, otsValidation];

const updateSessionValidation = [updateOtsValidation];

async function validateSessionReferences(
	studentCid: unknown,
	milestoneCode: unknown,
): Promise<void> {
	const cid = Number(studentCid);

	if (!Number.isInteger(cid)) {
		throwBadRequestException('Invalid Student');
	}

	const student = await UserModel.exists({ cid, member: true });

	if (!student) {
		throwBadRequestException('Student not found');
	}

	if (typeof milestoneCode !== 'string' || milestoneCode === '') {
		throwBadRequestException('Invalid Milestone');
	}

	const milestone = await TrainingRequestMilestoneModel.exists({ code: milestoneCode });

	if (!milestone) {
		throwBadRequestException('Invalid Milestone');
	}
}

//#region Fetching Sessions
// Get all sessions with pagination
router.get(
	'/',
	getUser,
	isTrainingStaff,
	async (req: Request, res: Response, next: NextFunction) => {
		try {
			const page = +(req.query['page'] as string) || 1;
			const limit = +(req.query['limit'] as string) || 20;

			const amount = await TrainingSessionModel.countDocuments({
				submitted: true,
				deleted: false,
			})
				.cache('10 minutes', 'sessions-all-count')
				.exec();
			const sessions = await TrainingSessionModel.find({
				deleted: false,
				submitted: true,
			})
				.skip(limit * (page - 1))
				.limit(limit)
				.sort({
					startTime: 'desc',
				})
				.populate('student', 'fname lname cid vis')
				.populate('instructor', 'fname lname')
				.populate('milestone', 'name code')
				.lean()
				.cache('10 minutes', `sessions-all-page-${page}`)
				.exec();

			return res.status(status.OK).json({ count: amount, sessions });
		} catch (e) {
			return next(e);
		}
	},
);

router.get('/past', getUser, async (req: Request, res: Response, next: NextFunction) => {
	try {
		const page = +(req.query['page'] as string) || 1;
		const limit = +(req.query['limit'] as string) || 20;

		const amount = await TrainingSessionModel.countDocuments({
			studentCid: req.user.cid,
			deleted: false,
			submitted: true,
		})
			.cache('10 minutes', `sessions-past-sessions-${req.user.cid}-count`)
			.exec();
		const sessions = await TrainingSessionModel.find({
			studentCid: req.user.cid,
			deleted: false,
			submitted: true,
		})
			.skip(limit * (page - 1))
			.limit(limit)
			.sort({
				startTime: 'desc',
			})
			.populate('instructor', 'fname lname cid')
			.populate('student', 'fname lname')
			.populate('milestone', 'name code')
			.lean()
			.cache('10 minutes', `sessions-past-session-${req.user.cid}-page-${page}`)
			.exec();

		return res.status(status.OK).json({ count: amount, sessions });
	} catch (e) {
		return next(e);
	}
});

router.get(
	'/by-user/:cid',
	getUser,
	isTrainingStaff,
	async (req: Request, res: Response, next: NextFunction) => {
		try {
			if (
				!req.params['cid'] ||
				req.params['cid'] === 'undefined' ||
				isNaN(Number(req.params['cid']))
			) {
				throwBadRequestException('Invalid CID');
			}

			const controller = await UserModel.findOne({ cid: req.params['cid'] })
				.select('fname lname cid')
				.lean()
				.cache('10 minutes', `user-name-${req.params['cid']}`)
				.exec();
			if (!controller) {
				throwNotFoundException('Controller Not Found');
			}

			const page = +(req.query['page'] as string) || 1;
			const limit = +(req.query['limit'] as string) || 20;

			const amount = await TrainingSessionModel.countDocuments({
				studentCid: req.params['cid'],
				submitted: true,
				deleted: false,
			})
				.cache('10 minutes', `sessions-student-sessions-${req.params['cid']}-count`)
				.exec();
			const sessions = await TrainingSessionModel.find({
				studentCid: req.params['cid'],
				deleted: false,
				submitted: true,
			})
				.skip(limit * (page - 1))
				.limit(limit)
				.sort({
					createdAt: 'desc',
				})
				.populate('instructor', 'fname lname')
				.populate('milestone', 'name code')
				.lean()
				.cache('10 minutes', `sessions-student-${req.params['cid']}-page-${page}-limit-${limit}`)
				.exec();

			console.log('returning', sessions.length, 'docs');

			return res.status(status.OK).json({
				count: amount,
				sessions,
				controller,
			});
		} catch (e) {
			return next(e);
		}
	},
);

router.get(
	'/open',
	getUser,
	isTrainingStaff,
	async (req: Request, res: Response, next: NextFunction) => {
		try {
			const sessions = await TrainingSessionModel.find({
				instructorCid: req.user.cid,
				submitted: false,
				deleted: { $ne: true },
			})
				.populate('student', 'fname lname cid vis')
				.populate('milestone', 'name code')
				.lean()
				.cache('10 minutes', `sessions-instructor-${req.user.cid}`)
				.exec();

			return res.status(status.OK).json(sessions);
		} catch (e) {
			return next(e);
		}
	},
);

router.get('/:id', getUser, async (req: Request, res: Response, next: NextFunction) => {
	try {
		if (!req.params['id'] || req.params['id'] === 'undefined') {
			throwBadRequestException('Invalid ID');
		}

		const session = await TrainingSessionModel.findById(req.params['id'])
			.populate('student', 'fname lname cid vis')
			.populate('instructor', 'fname lname cid')
			.populate('milestone', 'name code')
			.lean()
			.cache('10 minutes', `sessions-session-${req.params['id']}`)
			.exec();

		if (!session) {
			throwNotFoundException('Training Session Not Found');
		}

		const isStaff = req.user.isTrainingStaff;
		const isOwner = session.studentCid === req.user.cid;
		const isInstructor = session.instructorCid === req.user.cid;

		if (!isStaff && !isOwner && !isInstructor) {
			throwNotFoundException('Training Session Not Found');
		}

		if (isStaff && !isOwner) {
			return res.status(status.OK).json(session);
		}

		const { insNotes: _insNotes, ...studentView } = session;
		return res.status(status.OK).json(studentView);
	} catch (e) {
		return next(e);
	}
});
//#endregion

//#region Editing Sessions
router.patch(
	'/:id/save',
	getUser,
	isTrainingStaff,
	updateSessionValidation,
	async (req: Request, res: Response, next: NextFunction) => {
		try {
			if (!req.params['id'] || req.params['id'] === 'undefined') {
				throwBadRequestException('Invalid ID');
			}

			const errors = validationResult(req);
			if (!errors.isEmpty()) {
				throwBadRequestException([...new Set(errors.array().map((error) => error.msg))].join(', '));
			}

			const session = await TrainingSessionModel.findById(req.params['id']).exec();
			if (!session) {
				throwNotFoundException('Training Session Not Found');
			}

			if (session.instructorCid !== req.user.cid && !req.user.isSeniorStaff) {
				throwForbiddenException('Not Your Training Session');
			}

			if (session.submitted && isOtsLocked(session.ots)) {
				throwForbiddenException('OTS Pass/Fail sessions cannot be edited');
			}

			if (req.body.position !== undefined) session.position = req.body.position;
			if (req.body.movements !== undefined) session.movements = req.body.movements;
			if (req.body.progress !== undefined) session.progress = req.body.progress;
			if (req.body.ots !== undefined) session.ots = req.body.ots;
			if (req.body.location !== undefined) session.location = req.body.location;

			if (req.body.insNotes !== undefined) {
				if (typeof req.body.insNotes !== 'string' || req.body.insNotes.length > 10_000) {
					throwBadRequestException('Invalid Instructor Notes');
				}

				session.insNotes = req.body.insNotes;
			}

			if (req.body.studentNotes !== undefined && req.body.studentNotes !== null) {
				if (typeof req.body.studentNotes !== 'string' || req.body.studentNotes.length > 10_000) {
					throwBadRequestException('Invalid Student Notes');
				}

				session.studentNotes = sanitizeInput(req.body.studentNotes);
			}

			await session.save();

			await clearCachePrefix(`sessions-session-${session._id}`);
			await clearCachePrefix(`sessions-instructor-${session.instructorCid}`);
			await clearCachePrefix('user-sessions');
			await clearCachePrefix('stats');

			return res.status(status.OK).json();
		} catch (e) {
			return next(e);
		}
	},
);

router.patch(
	'/:id/submit',
	getUser,
	isTrainingStaff,
	updateSubmitValidation,
	async (req: Request, res: Response, next: NextFunction) => {
		try {
			if (!req.params['id'] || req.params['id'] === 'undefined') {
				throwBadRequestException('Invalid ID');
			}

			const errors = validationResult(req);
			if (!errors.isEmpty()) {
				throwBadRequestException([...new Set(errors.array().map((error) => error.msg))].join(', '));
			}

			const session = await TrainingSessionModel.findById(req.params['id']).exec();

			if (!session) {
				throwNotFoundException('Training Session Not Found');
			}

			if (session.instructorCid !== req.user.cid && !req.user.isSeniorStaff) {
				throwForbiddenException('Not Your Training Session');
			}

			const isFirstSubmit = !session.submitted;
			const submittedAt = session.submittedAt ?? session.updatedAt;

			if (session.submitted && isOtsLocked(session.ots)) {
				throwForbiddenException('OTS Pass/Fail sessions cannot be resubmitted');
			}

			if (
				!isFirstSubmit &&
				submittedAt &&
				Date.now() - new Date(submittedAt).getTime() > SUBMIT_EDIT_WINDOW_MS
			) {
				throwForbiddenException(
					`Submitted training records can only be edited within ${SUBMIT_EDIT_WINDOW_MS / 3_600_000} hours of submission`,
				);
			}

			const { start, end, duration } = parseSessionTiming(req.body);

			if (!session.vatusaId || session.vatusaId === 0) {
				let vatusaId = 0;
				// Send the training record to vatusa
				if (!zau.isDev) {
					const vatusaRes = await vatusaApi.post(`/user/${session.studentCid}/training/record`, {
						instructor_id: session.instructorCid,
						session_date: DateTime.fromJSDate(start).toFormat('y-MM-dd HH:mm'),
						position: req.body.position,
						duration: duration,
						movements: req.body.movements,
						score: req.body.progress,
						notes: sanitizeInput(req.body.studentNotes),
						ots_status: req.body.ots,
						location: req.body.location,
						is_cbt: false,
						solo_granted: false,
					});

					vatusaId = vatusaRes.data.data.id ?? 0;
				}

				console.log('vatusa gave us an id of', vatusaId);
				// store the vatusa id for updating it later
				session.vatusaId = vatusaId;
				session.submitted = true; // submitted sessions show in a different section of the UI
			} else {
				await vatusaApi.put(`/training/record/${session.vatusaId}`, {
					session_date: DateTime.fromJSDate(start).toFormat('y-MM-dd HH:mm'),
					position: req.body.position,
					duration: duration,
					movements: req.body.movements,
					score: req.body.progress,
					notes: sanitizeInput(req.body.studentNotes),
					ots_status: req.body.ots,
					location: req.body.location,
				});
			}

			if (!session.submittedAt) {
				session.submittedAt = new Date();
			}

			session.position = req.body.position;
			session.movements = req.body.movements;
			session.progress = req.body.progress;
			session.ots = req.body.ots;
			session.location = req.body.location;
			session.startTime = start;
			session.endTime = end;
			session.studentNotes = sanitizeInput(req.body.studentNotes);
			session.insNotes = req.body.insNotes;
			session.duration = duration;
			await session.save();

			await clearCachePrefix('sessions-all');
			await clearCachePrefix(`sessions-past-sessions-${session.studentCid}`);
			await clearCachePrefix(`sessions-student-sessions-${session.studentCid}`);
			await clearCachePrefix(`sessions-session-${session._id}`);
			await clearCachePrefix(`sessions-student-session-${session._id}`);
			await clearCachePrefix(`sessions-instructor-session-${session._id}`);
			await clearCachePrefix(`sessions-instructor-${session.instructorCid}`);
			await clearCachePrefix('user-sessions');
			await clearCachePrefix('stats');

			const instructor = isFirstSubmit
				? await UserModel.findOne({ cid: session.instructorCid })
					.select('fname lname')
					.lean()
					.cache('10 minutes', `user-training-${session.instructorCid}`)
					.exec()
				: null;

			if (isFirstSubmit) {
				await NotificationModel.create({
					recipient: session.studentCid,
					read: false,
					title: 'Training Notes Submitted',
					content: `The training notes from your session with <b>${instructor!.fname + ' ' + instructor!.lname}</b> have been submitted.`,
					link: `/dash/training/session/${req.params['id']}`,
				});

				await clearCachePrefix(`notifications-${session.studentCid}`);
			}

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

			const session = await TrainingSessionModel.findById(req.params['id']).exec();

			if (!session) {
				throwNotFoundException('Training Session Not Found');
			}

			if (session.instructorCid !== req.user.cid && !req.user.isSeniorStaff) {
				throwForbiddenException('Not Your Training Session');
			}

			if (isOtsLocked(session.ots)) {
				throwForbiddenException('OTS Sessions Cannot Be Deleted');
			}

			await session.delete();

			await clearCachePrefix('session');
			await clearCachePrefix('user-sessions');
			await clearCachePrefix('stats');

			return res.sendStatus(status.NO_CONTENT);
		} catch (e) {
			return next(e);
		}
	},
);
//#endregion

//#region Instructor New Sessions
router.post(
	'/save',
	getUser,
	isTrainingStaff,
	createSessionValidation,
	async (req: Request, res: Response, next: NextFunction) => {
		try {
			const errors = validationResult(req);
			if (!errors.isEmpty()) {
				throwBadRequestException([...new Set(errors.array().map((error) => error.msg))].join(', '));
			}

			const { start, end, duration } = parseSessionTiming(req.body);

			await validateSessionReferences(req.body.student, req.body.milestone);

			await TrainingSessionModel.create({
				studentCid: req.body.student,
				instructorCid: req.user.cid,
				milestoneCode: req.body.milestone,
				position: req.body.position,
				startTime: start,
				endTime: end,
				progress: req.body.progress,
				duration: duration,
				movements: req.body.movements,
				location: req.body.location,
				ots: req.body.ots,
				studentNotes: sanitizeInput(req.body.studentNotes),
				insNotes: req.body.insNotes,
				submitted: false,
			});

			await clearCachePrefix(`sessions-instructor-${req.user.cid}`);
			await clearCachePrefix('user-sessions');
			await clearCachePrefix('stats');

			return res.status(status.CREATED).json();
		} catch (e) {
			return next(e);
		}
	},
);

router.post(
	'/submit',
	getUser,
	isTrainingStaff,
	createSessionValidation,
	async (req: Request, res: Response, next: NextFunction) => {
		try {
			const errors = validationResult(req);
			if (!errors.isEmpty()) {
				throwBadRequestException([...new Set(errors.array().map((error) => error.msg))].join(', '));
			}

			const { start, end, duration } = parseSessionTiming(req.body);

			await validateSessionReferences(req.body.student, req.body.milestone);

			let vatusaId = 0;

			if (!zau.isDev) {
				const vatusaRes = await vatusaApi.post(`/user/${req.body.student}/training/record`, {
					instructor_id: req.user.cid,
					session_date: DateTime.fromJSDate(start).toFormat('y-MM-dd HH:mm'),
					position: req.body.position,
					duration: duration,
					movements: req.body.movements,
					score: req.body.progress,
					notes: sanitizeInput(req.body.studentNotes),
					ots_status: req.body.ots,
					location: req.body.location,
					is_cbt: false,
					solo_granted: false,
				});

				vatusaId = vatusaRes.data.data.id ?? 0;

				console.log('SUBMIT vatusa session gave id', vatusaId);
			}

			const doc = await TrainingSessionModel.create({
				studentCid: req.body.student,
				instructorCid: req.user.cid,
				milestoneCode: req.body.milestone,
				position: req.body.position,
				startTime: start,
				endTime: end,
				progress: req.body.progress,
				duration: duration,
				movements: req.body.movements,
				location: req.body.location,
				ots: req.body.ots,
				studentNotes: sanitizeInput(req.body.studentNotes),
				insNotes: req.body.insNotes,
				submitted: true,
				submittedAt: new Date(),
				vatusaId,
			});

			await clearCachePrefix('session');
			await clearCachePrefix('user-sessions');
			await clearCachePrefix('stats');

			await NotificationModel.create({
				recipient: doc.studentCid,
				read: false,
				title: 'Training Notes Submitted',
				content: `The training notes from your session with <b>${req.user.name}</b> have been submitted.`,
				link: `/dash/training/session/${doc._id}`,
			});

			clearCachePrefix(`notifications-${doc.studentCid}`);

			return res.status(status.CREATED).json();
		} catch (e) {
			return next(e);
		}
	},
);
//#endregion
export default router;
