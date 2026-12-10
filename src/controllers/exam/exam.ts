import { Router, type NextFunction, type Request, type Response } from 'express';
import { body, validationResult } from 'express-validator';
import { Types, isValidObjectId } from 'mongoose';
import {
	throwBadRequestException,
	throwForbiddenException,
	throwNotFoundException,
} from '../../helpers/errors.js';
import { sanitizeTitle, stripTags } from '../../helpers/html.js';
import { RETAKE_WINDOW_MS } from '../../helpers/exam.js';
import { clearCacheKey, clearCachePrefix } from '../../helpers/redis.js';
import { isInstructorAssistant, isTrainingStaff } from '../../middleware/auth.js';
import getUser, { requireUser } from '../../middleware/user.js';
import { ACTION_TYPE, DossierModel } from '../../models/dossier.js';
import { ExamModel } from '../../models/exam.js';
import { ExamAttemptModel } from '../../models/examAttempt.js';
import type { IQuestion } from '../../models/examQuestion.js';
import { NotificationModel } from '../../models/notification.js';
import { UserModel } from '../../models/user.js';
import status from '../../types/status.js';
import examAttemptRouter from './attempt.js';

const router = Router();

const createExamValidation = [
	body('title')
		.trim()
		.notEmpty()
		.withMessage('Title is required')
		.isLength({ max: 100 })
		.withMessage('Title should not exceed 100 characters'),
	body('description')
		.optional()
		.trim()
		.isLength({ max: 1000 })
		.withMessage('Description should not exceed 1000 characters'),
	body('certCode').trim().notEmpty().withMessage('Milestone is required'),
	body('questions.*.text')
		.notEmpty()
		.trim()
		.withMessage('Question text is required')
		.isLength({ max: 400 })
		.withMessage('Question text should not exceed 400 characters'),
	body('isActive').optional().isBoolean().toBoolean().withMessage('isActive must be a boolean'),
	body('questions.*.isActive').isBoolean().toBoolean().withMessage('isActive must be a boolean'),
	body('questions.*.options.*.text')
		.notEmpty()
		.trim()
		.withMessage('Option text is required')
		.isLength({ max: 400 })
		.withMessage('Option text should not exceed 400 characters'),
	body('questions.*.options.*.isCorrect')
		.isBoolean()
		.toBoolean()
		.withMessage('isCorrect must be a boolean'),
	// Custom validation logic here
	(req: Request, res: Response, next: NextFunction) => {
		const questions = req.body?.questions ?? [];
		const errors: string[] = [];

		if (!Array.isArray(questions)) {
			return res.status(status.BAD_REQUEST).json('Questions must be an array');
		}

		questions.forEach((question: { options?: { isCorrect?: unknown }[] }, index: number) => {
			if (!Array.isArray(question?.options) || question.options.length < 2) {
				errors.push(`Question ${index + 1}: questions must at least two options`);
				return;
			}
			const correctOptions = question.options.filter((option) => option.isCorrect);
			if (correctOptions.length < 1) {
				errors.push(`Question ${index + 1}: questions must have at least one correct option`);
			}
		});

		if (errors.length > 0) {
			return res.status(status.BAD_REQUEST).json(errors.join(', '));
		}

		return next();
	},
];

router.use('/attempt', examAttemptRouter);

router.get(
	'/',
	getUser,
	isTrainingStaff,
	async (_req: Request, res: Response, next: NextFunction) => {
		try {
			// Fetch all exams, populate user/certification; questions are excluded to keep the answer key private
			const exams = await ExamModel.find({ deleted: false })
				.select('-questions')
				.populate('user', 'fname lname')
				.populate('certification', 'name')
				.lean({ virtuals: true })
				.cache('10 minutes', 'exams-list')
				.exec();

			return res.status(status.OK).json(exams);
		} catch (e) {
			return next(e);
		}
	},
);

router.post(
	'/',
	getUser,
	isInstructorAssistant,
	createExamValidation,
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

			const exam = await ExamModel.create({
				title: sanitizeTitle(req.body.title),
				description: req.body.description,
				certCode: req.body.certCode,
				questions: req.body.questions,
				createdBy: user.cid,
				isActive: true,
			});

			await clearCacheKey('exams-list');

			return res.status(status.CREATED).json({ examId: exam.id });
		} catch (e) {
			return next(e);
		}
	},
);

router.patch(
	'/:id',
	getUser,
	isInstructorAssistant,
	createExamValidation,
	async (req: Request, res: Response, next: NextFunction) => {
		try {
			const user = requireUser(req);
			const { id } = req.params;

			if (!isValidObjectId(id)) {
				throwBadRequestException('Invalid exam ID');
			}

			const errors = validationResult(req);
			if (!errors.isEmpty()) {
				throwBadRequestException(
					errors
						.array()
						.map((e) => e.msg)
						.join(', '),
				);
			}

			const exam = await ExamModel.findById(id).populate('user').populate('certification').exec();

			if (!exam || exam.deleted === true) {
				throwNotFoundException('Exam Not Found');
			}

			exam.title = sanitizeTitle(req.body.title);
			exam.description = req.body.description;
			exam.certCode = req.body.certCode;
			exam.questions = req.body.questions;
			exam.isActive = req.body.isActive ?? exam.isActive;
			exam.createdBy = user.cid;

			const updated = await exam.save();

			await clearCachePrefix(`exam-${id}`);
			await clearCacheKey('exams-list');

			return res.status(status.OK).json({ message: 'Exam updated successfully', exam: updated });
		} catch (e) {
			return next(e);
		}
	},
);

router.post(
	'/:id/assign',
	getUser,
	isTrainingStaff,
	async (req: Request, res: Response, next: NextFunction) => {
		try {
			const user = requireUser(req);
			const { id } = req.params;

			if (!isValidObjectId(id)) {
				throwBadRequestException('Invalid exam ID');
			}

			const cid = Number(req.body.cid);
			if (!Number.isInteger(cid) || cid <= 0) {
				throwBadRequestException('Invalid Student CID.');
			}

			if (user.cid === cid && !user.isSeniorStaff) {
				throwForbiddenException('Cannot assign exam to self.');
			}

			const exam = await ExamModel.findById(id)
				.cache('10 minutes', `exam-${id}-questions`)
				.exec();
			if (!exam || exam.deleted === true || !exam.isActive) {
				throwNotFoundException('Exam Not Found');
			}

			const student = await UserModel.findOne({ cid }).exec();
			if (!student) {
				throwBadRequestException('Student Not Found');
			}

			const attempts = await ExamAttemptModel.find({ examId: id, student: cid })
				.sort({ attemptNumber: 'desc' })
				.lean({ virtuals: true })
				.exec();

			const activeAttempts = attempts.filter((attempt) => attempt.deleted !== true);
			if (
				activeAttempts.length > 0 &&
				activeAttempts.some(
					(attempt) =>
						(attempt.endTime && attempt.endTime.getTime() >= Date.now() - RETAKE_WINDOW_MS) ||
						!attempt.isComplete,
				)
			) {
				throwBadRequestException(
					'Exam attempted in the past 24 hours or there is an outstanding attempt',
				);
			}

			const availableQuestions = exam.questions.filter((q) => q.isActive);
			if (availableQuestions.length === 0) {
				throwBadRequestException('This exam has no active questions');
			}

			const questionOrder = shuffleQuestions(availableQuestions);
			let attemptId: Types.ObjectId | undefined;

			for (let retry = 0; retry < 5; retry++) {
				const latest = await ExamAttemptModel.findOne({ examId: id, student: cid })
					.sort({ attemptNumber: -1 })
					.select('attemptNumber')
					.lean()
					.exec();

				try {
					const attempt = await ExamAttemptModel.create({
						examId: exam._id,
						student: cid,
						questionOrder,
						responses: [],
						attemptNumber: (latest?.attemptNumber ?? 0) + 1,
						status: 'not_started',
						startTime: new Date(),
					});
					attemptId = attempt._id;
					break;
				} catch (e) {
					if ((e as { code?: number }).code !== 11000) throw e;

					const keyPattern = (e as { keyPattern?: Record<string, unknown> }).keyPattern;
					if (keyPattern && !('attemptNumber' in keyPattern)) {
						throwBadRequestException(
							'Student already has an outstanding attempt for this exam',
						);
					}

					if (retry === 4) throw e;
				}
			}

			if (!attemptId) {
				throw new Error('Could Not Allocate Exam Attempt Number.');
			}

			await NotificationModel.create({
				recipient: student.cid,
				title: 'New Exam Assigned',
				content: `You have been assigned the <b>${sanitizeTitle(exam.title)}</b> exam.`,
				link: `/dash/training/exams`,
			});

			clearCachePrefix(`notifications-${student.cid}`);

			await DossierModel.create({
				by: user.cid,
				affected: student.cid,
				action: `%b assigned exam ${stripTags(exam.title)} to %a`,
				actionType: ACTION_TYPE.ASSIGN_EXAM,
			});

			return res.status(status.CREATED).json(attemptId);
		} catch (e) {
			return next(e);
		}
	},
);

router.get(
	'/:id',
	getUser,
	isInstructorAssistant,
	async (req: Request, res: Response, next: NextFunction) => {
		try {
			if (!isValidObjectId(req.params['id'])) {
				throwBadRequestException('Invalid ID');
			}

			const exam = await ExamModel.findById(req.params['id'])
				.lean({ virtuals: true })
				.cache('10 minutes', `exam-${req.params['id']}`)
				.exec();
			if (!exam) {
				throwNotFoundException('Exam Not Found');
			}

			return res.status(status.OK).json(exam);
		} catch (e) {
			return next(e);
		}
	},
);

router.delete(
	'/:id',
	getUser,
	isInstructorAssistant,
	async (req: Request, res: Response, next: NextFunction) => {
		try {
			if (!isValidObjectId(req.params['id'])) {
				throwBadRequestException('Invalid ID');
			}

			const deletedExam = await ExamModel.findById(req.params['id']).exec();

			if (!deletedExam) {
				throwNotFoundException('Exam Not Found');
			}

			await deletedExam.delete();

			await clearCachePrefix('exam');

			return res.sendStatus(status.NO_CONTENT);
		} catch (e) {
			return next(e);
		}
	},
);

export default router;

const shuffle = <T>(array: T[]): T[] => {
	const result = [...array];
	for (let i = result.length - 1; i > 0; i--) {
		const j = Math.floor(Math.random() * (i + 1));
		const item = result[i]!;
		result[i] = result[j]!;
		result[j] = item;
	}
	return result;
};

const shuffleQuestions = (questions: IQuestion[]): IQuestion[] => {
	const shuffled = shuffle(questions);
	for (const question of shuffled) {
		if (question.options.length > 2) {
			question.options = shuffle(question.options);
		}
	}
	return shuffled;
};
