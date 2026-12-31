import { Router, type NextFunction, type Request, type Response } from 'express';
import { body, validationResult } from 'express-validator';
import { DateTime } from 'luxon';
import {
	throwBadRequestException,
	throwConflictException,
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
import { parsePagination, requireCid, requireObjectId } from '../../helpers/validation.js';
import { vatusaApi } from '../../helpers/vatusa.js';
import zau from '../../helpers/zau.js';
import { isMember, isTrainingStaff } from '../../middleware/auth.js';
import getUser, { requireUser } from '../../middleware/user.js';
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

const updateFieldValidation = [
	body('position')
		.optional()
		.isString()
		.withMessage('Invalid Position')
		.bail()
		.trim()
		.notEmpty()
		.withMessage('Invalid Position'),
	body('movements').optional().toInt().isInt().withMessage('Invalid Movements'),
	body('progress').optional().toInt().isInt().withMessage('Invalid Progress'),
	body('location').optional().toInt().isInt().withMessage('Invalid Location'),
];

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

const updateSessionValidation = [updateOtsValidation, ...updateFieldValidation];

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

async function clearSessionCaches(session: {
	_id: unknown;
	studentCid: number;
	instructorCid: number;
}): Promise<void> {
	await clearCachePrefix('sessions-all');
	await clearCachePrefix('sessions-past-session');
	await clearCachePrefix(`sessions-student-${session.studentCid}-`);
	await clearCachePrefix(`sessions-student-sessions-${session.studentCid}`);
	await clearCachePrefix(`sessions-session-${session._id}`);
	await clearCachePrefix(`sessions-student-session-${session._id}`);
	await clearCachePrefix(`sessions-instructor-session-${session._id}`);
	await clearCachePrefix(`sessions-instructor-${session.instructorCid}`);
	await clearCachePrefix('user-sessions');
	await clearCachePrefix('stats');
}

//#region Fetching Sessions
// Get all sessions with pagination
router.get(
	'/',
	getUser,
	isTrainingStaff,
	async (req: Request, res: Response, next: NextFunction) => {
		try {
			const { page, limit } = parsePagination(req.query, { page: 1, limit: 20 });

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
				.cache('10 minutes', `sessions-all-page-${page}-limit-${limit}`)
				.exec();

			return res.status(status.OK).json({ count: amount, sessions });
		} catch (e) {
			return next(e);
		}
	},
);

router.get('/past', getUser, isMember, async (req: Request, res: Response, next: NextFunction) => {
	try {
		const user = requireUser(req);
		const { page, limit } = parsePagination(req.query, { page: 1, limit: 20 });

		const amount = await TrainingSessionModel.countDocuments({
			studentCid: user.cid,
			deleted: false,
			submitted: true,
		})
			.cache('10 minutes', `sessions-past-sessions-${user.cid}-count`)
			.exec();
		const sessions = await TrainingSessionModel.find({
			studentCid: user.cid,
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
			.cache('10 minutes', `sessions-past-session-${user.cid}-page-${page}-limit-${limit}`)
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
			const cid = requireCid(req.params['cid']);

			const controller = await UserModel.findOne({ cid })
				.select('fname lname cid')
				.lean()
				.cache('10 minutes', `user-name-${cid}`)
				.exec();

			if (!controller) {
				throwNotFoundException('Controller Not Found');
			}

			const { page, limit } = parsePagination(req.query, { page: 1, limit: 20 });

			const amount = await TrainingSessionModel.countDocuments({
				studentCid: cid,
				submitted: true,
				deleted: false,
			})
				.cache('10 minutes', `sessions-student-sessions-${cid}-count`)
				.exec();
			const sessions = await TrainingSessionModel.find({
				studentCid: cid,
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
				.cache('10 minutes', `sessions-student-${cid}-page-${page}-limit-${limit}`)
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
			const user = requireUser(req);
			const sessions = await TrainingSessionModel.find({
				instructorCid: user.cid,
				submitted: false,
				deleted: { $ne: true },
			})
				.populate('student', 'fname lname cid vis')
				.populate('milestone', 'name code')
				.lean()
				.cache('10 minutes', `sessions-instructor-${user.cid}`)
				.exec();

			return res.status(status.OK).json(sessions);
		} catch (e) {
			return next(e);
		}
	},
);

router.get('/:id', getUser, isMember, async (req: Request, res: Response, next: NextFunction) => {
	try {
		const user = requireUser(req);
		const id = requireObjectId(req.params['id']);

		const session = await TrainingSessionModel.findById(id)
			.populate('student', 'fname lname cid vis')
			.populate('instructor', 'fname lname cid')
			.populate('milestone', 'name code')
			.lean()
			.cache('10 minutes', `sessions-session-${id}`)
			.exec();

		if (!session) {
			throwNotFoundException('Training Session Not Found');
		}

		const isStaff = user.isTrainingStaff;
		const isOwner = session.studentCid === user.cid;
		const isInstructor = session.instructorCid === user.cid;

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
			const user = requireUser(req);
			const id = requireObjectId(req.params['id']);
			const errors = validationResult(req);
			if (!errors.isEmpty()) {
				throwBadRequestException([...new Set(errors.array().map((error) => error.msg))].join(', '));
			}

			const body = req.body ?? {};
			const session = await TrainingSessionModel.findById(id).exec();
			if (!session) {
				throwNotFoundException('Training Session Not Found');
			}

			if (session.instructorCid !== user.cid && !user.isSeniorStaff) {
				throwForbiddenException('Not Your Training Session');
			}

			if (session.submitted && isOtsLocked(session.ots)) {
				throwForbiddenException('OTS Pass/Fail sessions cannot be edited');
			}

			if (body.position !== undefined) session.position = body.position;
			if (body.movements !== undefined) session.movements = body.movements;
			if (body.progress !== undefined) session.progress = body.progress;
			if (body.ots !== undefined) session.ots = body.ots;
			if (body.location !== undefined) session.location = body.location;

			if (body.insNotes !== undefined) {
				if (typeof body.insNotes !== 'string' || body.insNotes.length > 10_000) {
					throwBadRequestException('Invalid Instructor Notes');
				}

				session.insNotes = body.insNotes;
			}

			if (body.studentNotes !== undefined && body.studentNotes !== null) {
				if (typeof body.studentNotes !== 'string' || body.studentNotes.length > 10_000) {
					throwBadRequestException('Invalid Student Notes');
				}

				session.studentNotes = sanitizeInput(body.studentNotes);
			}

			await session.save();

			await clearSessionCaches(session);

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
			const user = requireUser(req);
			const id = requireObjectId(req.params['id']);
			const errors = validationResult(req);
			if (!errors.isEmpty()) {
				throwBadRequestException([...new Set(errors.array().map((error) => error.msg))].join(', '));
			}

			const session = await TrainingSessionModel.findById(id).exec();

			if (!session) {
				throwNotFoundException('Training Session Not Found');
			}

			if (session.instructorCid !== user.cid && !user.isSeniorStaff) {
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

			const body = req.body ?? {};
			const { start, end, duration } = parseSessionTiming(body);

			if (!zau.isDev && session.submitted && !session.vatusaId) {
				throwConflictException(
					'This training session was already submitted to VATUSA but its record id is missing. Contact staff to reconcile the VATUSA record before editing.',
				);
			}

			if (!session.submitted) {
				let vatusaId = 0;
				// Send the training record to vatusa
				if (!zau.isDev) {
					const vatusaRes = await vatusaApi.post(`/user/${session.studentCid}/training/record`, {
						instructor_id: session.instructorCid,
						session_date: DateTime.fromJSDate(start).toFormat('y-MM-dd HH:mm'),
						position: body.position,
						duration: duration,
						movements: body.movements,
						score: body.progress,
						notes: sanitizeInput(body.studentNotes),
						ots_status: body.ots,
						location: body.location,
						is_cbt: false,
						solo_granted: false,
					});

					vatusaId = vatusaRes.data.data?.id ?? 0;
				}

				console.log('vatusa gave us an id of', vatusaId);
				// store the vatusa id for updating it later
				session.vatusaId = vatusaId;
				session.submitted = true; // submitted sessions show in a different section of the UI
				await session.save();
			} else if (session.vatusaId) {
				await vatusaApi.put(`/training/record/${session.vatusaId}`, {
					session_date: DateTime.fromJSDate(start).toFormat('y-MM-dd HH:mm'),
					position: body.position,
					duration: duration,
					movements: body.movements,
					score: body.progress,
					notes: sanitizeInput(body.studentNotes),
					ots_status: body.ots,
					location: body.location,
				});
			}

			if (!session.submittedAt) {
				session.submittedAt = new Date();
			}

			session.position = body.position;
			session.movements = body.movements;
			session.progress = body.progress;
			session.ots = body.ots;
			session.location = body.location;
			session.startTime = start;
			session.endTime = end;
			session.studentNotes = sanitizeInput(body.studentNotes);
			if (body.insNotes !== undefined) {
				session.insNotes = sanitizeInput(body.insNotes);
			}
			session.duration = duration;
			await session.save();

			await clearSessionCaches(session);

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
			const user = requireUser(req);
			const id = requireObjectId(req.params['id']);

			const session = await TrainingSessionModel.findById(id).exec();

			if (!session) {
				throwNotFoundException('Training Session Not Found');
			}

			if (session.instructorCid !== user.cid && !user.isSeniorStaff) {
				throwForbiddenException('Not Your Training Session');
			}

			if (session.submitted && isOtsLocked(session.ots)) {
				throwForbiddenException('OTS Sessions Cannot Be Deleted');
			}

			await session.delete();

			await clearSessionCaches(session);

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
			const user = requireUser(req);
			const errors = validationResult(req);
			if (!errors.isEmpty()) {
				throwBadRequestException([...new Set(errors.array().map((error) => error.msg))].join(', '));
			}

			const body = req.body ?? {};
			const { start, end, duration } = parseSessionTiming(body);

			await validateSessionReferences(body.student, body.milestone);

			const session = await TrainingSessionModel.create({
				studentCid: body.student,
				instructorCid: user.cid,
				milestoneCode: body.milestone,
				position: body.position,
				startTime: start,
				endTime: end,
				progress: body.progress,
				duration: duration,
				movements: body.movements,
				location: body.location,
				ots: body.ots,
				studentNotes: sanitizeInput(body.studentNotes),
				insNotes: body.insNotes,
				submitted: false,
			});

			await clearSessionCaches(session);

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
			const user = requireUser(req);
			const errors = validationResult(req);
			if (!errors.isEmpty()) {
				throwBadRequestException([...new Set(errors.array().map((error) => error.msg))].join(', '));
			}

			const body = req.body ?? {};
			const { start, end, duration } = parseSessionTiming(body);

			await validateSessionReferences(body.student, body.milestone);

			let vatusaId = 0;

			if (!zau.isDev) {
				const vatusaRes = await vatusaApi.post(`/user/${body.student}/training/record`, {
					instructor_id: user.cid,
					session_date: DateTime.fromJSDate(start).toFormat('y-MM-dd HH:mm'),
					position: body.position,
					duration: duration,
					movements: body.movements,
					score: body.progress,
					notes: sanitizeInput(body.studentNotes),
					ots_status: body.ots,
					location: body.location,
					is_cbt: false,
					solo_granted: false,
				});

				vatusaId = vatusaRes.data.data?.id ?? 0;

				console.log('SUBMIT vatusa session gave id', vatusaId);
			}

			const doc = await TrainingSessionModel.create({
				studentCid: body.student,
				instructorCid: user.cid,
				milestoneCode: body.milestone,
				position: body.position,
				startTime: start,
				endTime: end,
				progress: body.progress,
				duration: duration,
				movements: body.movements,
				location: body.location,
				ots: body.ots,
				studentNotes: sanitizeInput(body.studentNotes),
				insNotes: body.insNotes,
				submitted: true,
				submittedAt: new Date(),
				vatusaId,
			});

			await clearSessionCaches(doc);

			await NotificationModel.create({
				recipient: doc.studentCid,
				read: false,
				title: 'Training Notes Submitted',
				content: `The training notes from your session with <b>${user.name}</b> have been submitted.`,
				link: `/dash/training/session/${doc._id}`,
			});

			await clearCachePrefix(`notifications-${doc.studentCid}`);

			return res.status(status.CREATED).json();
		} catch (e) {
			return next(e);
		}
	},
);
//#endregion
export default router;
