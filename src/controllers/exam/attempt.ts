import { Router, type NextFunction, type Request, type Response } from 'express';
import { isValidObjectId, Types } from 'mongoose';
import {
	throwBadRequestException,
	throwForbiddenException,
	throwNotFoundException,
} from '../../helpers/errors.js';
import { isAttemptExpired, sanitizeTimeSpent } from '../../helpers/exam.js';
import { clearCachePrefix } from '../../helpers/redis.js';
import { parsePagination } from '../../helpers/validation.js';
import { isTrainingStaff } from '../../middleware/auth.js';
import getUser from '../../middleware/user.js';
import { ACTION_TYPE, DossierModel } from '../../models/dossier.js';
import { ExamAttemptModel, type IExamAttempt } from '../../models/examAttempt.js';
import { UserModel } from '../../models/user.js';
import status from '../../types/status.js';

const router = Router();

router.get('/by-user/:cid', getUser, async (req: Request, res: Response, next: NextFunction) => {
	try {
		const { cid } = req.params;

		if (Number(cid) !== req.user.cid) {
			if (!req.user.isTrainingStaff) {
				throwForbiddenException("You are not authorized to view this user's exam attempts");
			}
		}

		const attempts = await ExamAttemptModel.find({ student: cid, deleted: { $ne: true } })
			.sort({ createdAt: 'desc' })
			.populate({
				path: 'exam',
				select: 'title certCode',
				populate: {
					path: 'certification',
				},
			})
			.lean({ virtuals: true })
			.exec();

		if (req.user.cid === Number(cid)) {
			attempts.forEach((attempt) => {
				(attempt.questionOrder as any) = attempt.questionOrder.map((q) => ({
					...q,
					options: q.options.map(({ isCorrect: _isCorrect, ...rest }) => rest),
				}));
			});
		}

		return res.status(status.OK).json(attempts);
	} catch (e) {
		return next(e);
	}
});

router.get(
	'/review/:attemptId',
	getUser,
	isTrainingStaff,
	async (req: Request, res: Response, next: NextFunction) => {
		try {
			const { attemptId } = req.params;

			if (!isValidObjectId(attemptId)) {
				throwBadRequestException('Invalid Exam Attempt ID.');
			}

			const attempt = await ExamAttemptModel.findOne({ _id: attemptId, deleted: { $ne: true } })
				.populate('user')
				.populate({
					path: 'exam',
					select: 'title certCode',
					populate: {
						path: 'certification',
					},
				})
				.lean({ virtuals: true })
				.exec();

			if (!attempt) {
				throwNotFoundException('Exam Attempt Not Found.');
			}

			return res.status(status.OK).json(attempt);
		} catch (e) {
			return next(e);
		}
	},
);

router.get('/:attemptId', getUser, async (req: Request, res: Response, next: NextFunction) => {
	try {
		const { attemptId } = req.params;

		if (!isValidObjectId(attemptId)) {
			throwBadRequestException('Invalid Exam Attempt ID.');
		}

		const attempt = await ExamAttemptModel.findOne({ _id: attemptId, deleted: { $ne: true } })
			.populate('user')
			.populate({
				path: 'exam',
				select: 'title certCode',
				populate: {
					path: 'certification',
				},
			})
			.lean({ virtuals: true })
			.exec();

		if (!attempt) {
			throwNotFoundException('Exam Attempt Not Found.');
		}

		if (req.user.cid !== attempt.student && !req.user.isTrainingStaff) {
			throwForbiddenException('You are not authorized to view this attempt.');
		}

		if (req.user.cid === attempt.student) {
			attempt.responses = attempt.responses.map(({ isCorrect: _isCorrect, ...rest }) => rest);
			(attempt.questionOrder as any) = attempt.questionOrder.map((q) => ({
				...q,
				options: q.options.map(({ isCorrect: _isCorrect, ...rest }) => rest),
				multiCorrect: q.options.filter((o) => o.isCorrect === true).length > 1,
			}));
		}

		return res.status(status.OK).json(attempt);
	} catch (e) {
		return next(e);
	}
});

router.get(
	'/',
	getUser,
	isTrainingStaff,
	async (req: Request, res: Response, next: NextFunction) => {
		try {
			const { page, limit } = parsePagination(req.query, { page: 1, limit: 10 });
			const exam = (req.query['exam'] as string) || '';
			const examStatus = (req.query['status'] as string) || '';
			const student = +(req.query['user'] as string) || 0;

			const query = {
				deleted: { $ne: true },
			} as any;

			if (!isNaN(student) && student > 0) {
				query.student = student;
			}

			if (exam && exam !== '') {
				if (!isValidObjectId(exam)) {
					throwBadRequestException('Invalid Exam ID');
				}

				query.examId = new Types.ObjectId(exam);
			}

			if (examStatus && examStatus !== '') {
				query.status = examStatus;
			}

			const count = await ExamAttemptModel.countDocuments(query).exec();

			let attempts: any[] = [];

			if (count > 0) {
				attempts = await ExamAttemptModel.find(query)
					.skip(limit * (page - 1))
					.limit(limit)
					.populate({ path: 'user', select: 'fname lname' })
					.populate({
						path: 'exam',
						select: 'title certCode',
						populate: {
							path: 'certification',
						},
					})
					.sort({ updatedAt: 'desc' })
					.lean({ virtuals: true })
					.exec();
			}

			const studentCids = await ExamAttemptModel.distinct('student').exec();

			const students = await UserModel.find({ cid: { $in: studentCids } })
				.select('cid fname lname')
				.lean()
				.exec();

			return res.status(status.OK).json({
				amount: count,
				attempts: attempts,
				students: [...new Map(students.map((item) => [item.cid.toString(), item])).values()],
			});
		} catch (e) {
			return next(e);
		}
	},
);

router.patch('/:id', getUser, async (req: Request, res: Response, next: NextFunction) => {
	try {
		const { id } = req.params;
		const { questionId, selectedOptions, timeSpent } = req.body;
		const timeSpentMs = sanitizeTimeSpent(timeSpent);

		if (
			!questionId ||
			!isValidObjectId(questionId) ||
			!selectedOptions ||
			!Array.isArray(selectedOptions) ||
			selectedOptions.some((x) => !isValidObjectId(x))
		) {
			throwBadRequestException('Invalid Question ID or Selected Options.');
		}

		if (!isValidObjectId(id)) {
			throwBadRequestException('Invalid Exam Attempt ID.');
		}

		const attempt = await ExamAttemptModel.findOne({
			_id: id,
			student: req.user.cid,
			status: { $nin: ['completed', 'timed_out'] },
			deleted: { $ne: true },
		}).exec();
		if (!attempt) {
			throwNotFoundException('Exam Attempt Not Found.');
		}

		if (isAttemptExpired(attempt.createdAt)) {
			throwBadRequestException('Exam Attempt Has Expired.');
		}

		const question = attempt.questionOrder.find((q) => q.id === questionId);

		if (!question) {
			throwBadRequestException('Question Not Found In The Exam.');
		}

		const validResponses = question.options.map((o) => o.id);

		if (!selectedOptions.every((o) => validResponses.includes(o))) {
			throwBadRequestException('Invalid Response Selected.');
		}

		const keepResponses = attempt.responses.filter((r) => r.questionId.toString() !== questionId);

		let existingTime = 0;
		const duplicate = attempt.responses.find((r) => r.questionId.toString() === questionId);
		if (duplicate) {
			existingTime = duplicate.timeSpent;
		}

		if (selectedOptions.length === 0) {
			attempt.responses = [...keepResponses];
		} else {
			const nextQuestionTime = existingTime + timeSpentMs;

			attempt.responses = [
				...keepResponses,
				{
					questionId: questionId,
					selectedOptions: selectedOptions,
					timeSpent: nextQuestionTime,
				},
			];
		}

		if (!attempt.startTime) {
			attempt.startTime = new Date();
		}
		if (attempt.status === 'not_started') {
			attempt.status = 'in_progress';
		}

		const updated = await attempt.save();

		return res.status(status.OK).json(updated);
	} catch (e) {
		return next(e);
	}
});

// Submit Exam Attempt
router.post('/:id/submit', getUser, async (req: Request, res: Response, next: NextFunction) => {
	try {
		const { id } = req.params;

		if (!isValidObjectId(id)) {
			throwBadRequestException('Invalid Exam Attempt ID.');
		}

		const attempt = await ExamAttemptModel.findOne({
			_id: id,
			student: req.user.cid,
			status: { $nin: ['completed', 'timed_out'] },
			deleted: { $ne: true },
		}).exec();
		if (!attempt) {
			throwNotFoundException('Exam Attempt Not Found.');
		}

		await submitExam(attempt, isAttemptExpired(attempt.createdAt));

		return res.status(status.OK).json();
	} catch (e) {
		return next(e);
	}
});

router.delete(
	'/:id',
	getUser,
	isTrainingStaff,
	async (req: Request, res: Response, next: NextFunction) => {
		try {
			const { id } = req.params;

			if (!isValidObjectId(id)) {
				throwBadRequestException('Invalid Exam Attempt ID.');
			}

			const attempt = await ExamAttemptModel.findOne({
				_id: req.params['id'],
				status: { $nin: ['completed', 'timed_out'] },
				deleted: { $ne: true },
			}).exec();
			if (!attempt) {
				throwNotFoundException('Exam Attempt Not Found.');
			}

			await attempt.delete();

			await DossierModel.create({
				by: req.user.cid,
				affected: attempt.student,
				action: `%b deleted exam attempt ${attempt.attemptNumber} for %a`,
				actionType: ACTION_TYPE.DELETE_EXAM_ATTEMPT,
			});

			await clearCachePrefix('exam-attempt');

			return res.sendStatus(status.NO_CONTENT);
		} catch (e) {
			return next(e);
		}
	},
);

export async function submitExam(attempt: IExamAttempt, timedOut: boolean) {
	let correctAnswers = 0;
	const questions = attempt.questionOrder;
	let totalTime = 0;

	if (
		!timedOut &&
		(!questions.every((q) => attempt.responses.some((r) => r.questionId.toString() === q.id)) ||
			attempt.responses.some((r) => r.selectedOptions.length === 0))
	) {
		throwBadRequestException('Not All Questions Are Answered.', {
			unanswered: questions
				.filter((q) => !attempt.responses.some((r) => r.questionId.toString() === q.id))
				.map((q) => q._id),
		});
	}

	const scoredResponses = attempt.responses.map((response) => {
		totalTime += response.timeSpent;

		const question = questions.find((q) => q.id === response.questionId.toString());
		if (!question) {
			return { ...response, isCorrect: false };
		}

		const correctIds = new Set(
			question.options.filter((o) => o.isCorrect === true).map((o) => o._id.toString()),
		);
		const selectedIds = new Set(response.selectedOptions.map((id) => id.toString()));

		const isCorrect =
			correctIds.size === selectedIds.size && [...correctIds].every((id) => selectedIds.has(id));
		if (isCorrect) correctAnswers++;

		return { ...response, isCorrect };
	});

	const totalQuestions = questions.length;
	const score = totalQuestions === 0 ? 0 : Math.round((correctAnswers / totalQuestions) * 100);
	const passed = score >= 80;

	attempt.responses = scoredResponses;
	attempt.totalScore = timedOut ? 0 : correctAnswers;
	attempt.grade = timedOut ? 0 : score;
	attempt.passed = timedOut ? false : passed;
	attempt.endTime = new Date();
	attempt.totalTime = totalTime;
	attempt.status = timedOut ? 'timed_out' : 'completed';

	await attempt.save();
}

export default router;
