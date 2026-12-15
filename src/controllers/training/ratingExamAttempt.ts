import { Router, type NextFunction, type Request, type Response } from 'express';
import { body, validationResult } from 'express-validator';
import { isValidObjectId, Types } from 'mongoose';
import {
	throwBadRequestException,
	throwForbiddenException,
	throwNotFoundException,
} from '../../helpers/errors.js';
import { clearCacheKey } from '../../helpers/redis.js';
import { parsePagination, requireCid } from '../../helpers/validation.js';
import { isTrainingStaff } from '../../middleware/auth.js';
import getUser, { requireUser } from '../../middleware/user.js';
import { RatingExamModel, type IRatingExam } from '../../models/ratingExam.js';
import {
	RatingExamAttemptModel,
	type IRatingExamAttempt,
	type IRatingExamAttemptIndicator,
} from '../../models/ratingExamAttempt.js';
import { UserModel } from '../../models/user.js';
import status from '../../types/status.js';

const router = Router();

const STUDENT_CIDS_CACHE_KEY = 'rating-attempt-student-cids';
const STUDENTS_CACHE_KEY = 'rating-attempt-students';

const MAX_ATTEMPT_INSERT_RETRIES = 5;

function isDuplicateKeyError(error: unknown): boolean {
	return typeof error === 'object' && error !== null && (error as { code?: number }).code === 11000;
}

async function createAttempt(values: Partial<IRatingExamAttempt>): Promise<IRatingExamAttempt> {
	for (let i = 0; i < MAX_ATTEMPT_INSERT_RETRIES; i += 1) {
		const previousAttempts = await RatingExamAttemptModel.countDocuments({
			studentCid: values.studentCid,
			ratingExamId: values.ratingExamId,
		}).exec();

		try {
			return await RatingExamAttemptModel.create({ ...values, attempt: previousAttempts + 1 });
		} catch (e) {
			if (!isDuplicateKeyError(e) || i === MAX_ATTEMPT_INSERT_RETRIES - 1) {
				throw e;
			}
		}
	}

	throw new Error('Failed to create practical exam attempt');
}

const createAttemptValidation = [
	body('studentCid')
		.isNumeric()
		.isInt({ min: 1 })
		.toInt()
		.withMessage('Student CID must be a number'),
	body('ratingExamId').isMongoId().withMessage('Practical Exam ID Invalid'),
	body('notes')
		.optional()
		.trim()
		.isLength({ max: 4000 })
		.withMessage('Notes should not exceed 4000 characters'),
	body('indicators')
		.isArray()
		.withMessage('Indicators must be an array')
		.isLength({ min: 1 })
		.withMessage('At least one indicator is required'),
	body('indicators.*.indicatorId').isMongoId().withMessage('Invalid Indicator ID'),
	body('indicators.*.name')
		.trim()
		.notEmpty()
		.withMessage('Performance Indicator name is required')
		.isLength({ max: 400 })
		.withMessage('Performance Indicator name should not exceed 400 characters'),
	body('indicators.*.occurrences')
		.isNumeric()
		.isInt({ min: 0 })
		.toInt()
		.withMessage('Occurrences must be a number'),
	body('indicators.*.performance')
		.trim()
		.notEmpty()
		.withMessage('Performance Grade is required')
		.isIn(['satisfactory', 'unsatisfactory'])
		.withMessage("Performance Grade must either 'satisfactory' or 'unsatisfactory'"),
	body('indicators.*.notes')
		.optional()
		.trim()
		.isLength({ max: 4000 })
		.withMessage('Notes should not exceed 4000 characters'),
	body('theoryNotes')
		.optional()
		.trim()
		.isLength({ max: 4000 })
		.withMessage('Theory Comments should not exceed 4000 characters'),
	body('practicalNotes')
		.optional()
		.trim()
		.isLength({ max: 4000 })
		.withMessage('Practical Comments should not exceed 4000 characters'),
];

router.get(
	'/',
	getUser,
	isTrainingStaff,
	async (req: Request, res: Response, next: NextFunction) => {
		try {
			const { page, limit } = parsePagination(req.query, { page: 1, limit: 10 });
			const ratingExamId = (req.query['exam'] as string) || '';
			const student = +(req.query['user'] as string) || 0;

			const query = {} as any;

			if (!isNaN(student) && student > 0) {
				query.studentCid = student;
			}

			if (ratingExamId && ratingExamId !== '') {
				if (!isValidObjectId(ratingExamId)) {
					throwBadRequestException('Invalid Practical Exam ID');
				}

				query.ratingExamId = new Types.ObjectId(ratingExamId);
			}

			const count = await RatingExamAttemptModel.countDocuments(query).exec();

			let attempts: any[] = [];

			if (count > 0) {
				attempts = await RatingExamAttemptModel.find(query)
					.skip(limit * (page - 1))
					.limit(limit)
					.populate({ path: 'student', select: 'fname lname' })
					.populate({ path: 'instructor', select: 'fname lname' })
					.populate({
						path: 'ratingExam',
						select: 'name certCode',
						populate: {
							path: 'certification',
						},
					})
					.sort({ updatedAt: 'desc' })
					.lean({ virtuals: true })
					.exec();
			}

			const studentCids = await RatingExamAttemptModel.distinct('studentCid')
				.cache('1 minute', STUDENT_CIDS_CACHE_KEY)
				.exec();

			const students = await UserModel.find({ cid: { $in: studentCids } })
				.select('fname lname cid')
				.lean()
				.cache('1 minute', STUDENTS_CACHE_KEY)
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

router.get('/by-user/:cid', getUser, async (req: Request, res: Response, next: NextFunction) => {
	try {
		const user = requireUser(req);
		const cid = requireCid(req.params['cid']);

		if (cid !== user.cid) {
			if (!user.isInstructor) {
				throwForbiddenException("You are not authorized to view this user's exam attempts.");
			}
		}

		const attempts = await RatingExamAttemptModel.find({ studentCid: cid })
			.sort({ createdAt: 'desc' })
			.populate({ path: 'student', select: 'fname lname' })
			.populate({ path: 'instructor', select: 'fname lname' })
			.populate({
				path: 'ratingExam',
				select: 'name certCode',
				populate: {
					path: 'certification',
				},
			})
			.lean({ virtuals: true })
			.cache('10 minutes', `rating-attempts-${cid}`)
			.exec();

		return res.status(status.OK).json(attempts);
	} catch (e) {
		return next(e);
	}
});

router.get('/:id', getUser, async (req: Request, res: Response, next: NextFunction) => {
	try {
		const user = requireUser(req);
		if (!req.params['id'] || !isValidObjectId(req.params['id'])) {
			throwBadRequestException('invalid id');
		}

		const id = req.params['id'];

		const attempt = await RatingExamAttemptModel.findById(id)
			.populate('student', 'fname lname')
			.populate('instructor', 'fname lname')
			.populate({
				path: 'ratingExam',
				select: 'name certCode',
				populate: {
					path: 'certification',
				},
			})
			.lean({ virtuals: true })
			.cache('10 minutes', `rating-attempt-${id}`)
			.exec();

		if (!attempt) {
			throwNotFoundException('Attempt not found');
		}

		if (user.cid !== attempt.studentCid && !user.isTrainingStaff) {
			throwForbiddenException('You are not authorized to view this attempt');
		}

		return res.status(status.OK).json(attempt);
	} catch (e) {
		return next(e);
	}
});

interface IRatingAttemptBody {
	studentCid: number;
	ratingExamId: string;
	notes: string;
	indicators: {
		indicatorId: string;
		performance: 'unsatisfactory' | 'satisfactory';
		notes: string;
		occurrences: number;
	}[];
	theoryNotes: string;
	practicalNotes: string;
}

router.post(
	'/',
	getUser,
	isTrainingStaff,
	createAttemptValidation,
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

			const body: IRatingAttemptBody = req.body as IRatingAttemptBody;

			if (body.studentCid === user.cid) {
				throwForbiddenException('You cannot submit a practical exam for yourself');
			}

			const ratingExam = await RatingExamModel.findOne({
				_id: body.ratingExamId,
				isActive: true,
				deleted: { $ne: true },
			}).exec();
			if (!ratingExam) {
				throwBadRequestException('Practical Exam not found');
			}

			const incomingIndicatorsIds = new Set(body.indicators.map((i) => i.indicatorId));

			const missingIndicators = ratingExam?.indicators.filter(
				(i) => i.isActive && !incomingIndicatorsIds.has(i._id.toString()),
			);

			if (missingIndicators.length > 0) {
				throwBadRequestException(
					`Missing indicators: ${missingIndicators.map((i) => i.name).join(', ')}`,
				);
			}

			const student = await UserModel.findOne({ cid: body.studentCid }).exec();
			if (!student) {
				throwBadRequestException('Student not found');
			}

			const data = processAttempt(ratingExam, body);

			const form = await createAttempt({
				...data,
				studentCid: student.cid,
				ratingExamId: new Types.ObjectId(body.ratingExamId),
				instructorCid: user.cid,
				notes: body.notes || '',
				theoryNotes: body.theoryNotes || '',
				practicalNotes: body.practicalNotes || '',
			});

			await clearCacheKey(`rating-attempts-${body.studentCid}`);
			await clearCacheKey(STUDENT_CIDS_CACHE_KEY);
			await clearCacheKey(STUDENTS_CACHE_KEY);

			return res.status(status.CREATED).json(form);
		} catch (e) {
			return next(e);
		}
	},
);

router.patch(
	'/:id',
	getUser,
	isTrainingStaff,
	createAttemptValidation,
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

			if (
				!req.params['id'] ||
				req.params['id'] === 'undefined' ||
				!isValidObjectId(req.params['id'])
			) {
				throwBadRequestException('Invalid ID');
			}

			const id = req.params['id'];

			const attempt = await RatingExamAttemptModel.findById(id.toString())
				.populate('ratingExam')
				.populate('student')
				.populate('instructor')
				.exec();
			if (!attempt) {
				throwNotFoundException('Attempt not found');
			}

			if (attempt.studentCid === user.cid) {
				throwForbiddenException('You cannot edit your own practical exam');
			}

			if (attempt.instructorCid !== user.cid && !user.isSeniorStaff) {
				throwForbiddenException('Not Your Practical Exam Attempt');
			}

			// Attempts can only be edited in the first 24 hours.
			if (Date.now() - attempt.createdAt.getTime() > 24 * 60 * 60 * 1000) {
				throwForbiddenException('Attempt no longer editable');
			}

			const body: IRatingAttemptBody = req.body as IRatingAttemptBody;

			if (
				attempt.studentCid !== body.studentCid ||
				attempt.ratingExamId.toString() !== body.ratingExamId
			) {
				throwBadRequestException('Invalid attempt');
			}

			const incomingIndicatorsIds = new Set(body.indicators.map((i) => i.indicatorId));

			const missingIndicators = attempt.indicators.filter(
				(i) => i.isActive && !incomingIndicatorsIds.has(i.indicatorId.toString()),
			);

			if (missingIndicators.length > 0) {
				throwBadRequestException(
					`Missing indicators: ${missingIndicators.map((i) => i.name).join(', ')}`,
				);
			}

			const ratingExam = {} as IRatingExam;
			ratingExam.indicators = attempt.indicators.map((i) => ({
				...i.toObject(),
				_id: i.indicatorId,
			})) as unknown as typeof ratingExam.indicators;

			const data = processAttempt(ratingExam, body);

			attempt.indicators = data.indicators;

			attempt.theoryPassed = data.theoryPassed;
			attempt.practicalPassed = data.practicalPassed;
			attempt.passed = data.passed;

			attempt.practicalScore = data.practicalScore;

			attempt.notes = body.notes || '';
			attempt.theoryNotes = body.theoryNotes || '';
			attempt.practicalNotes = body.practicalNotes || '';

			attempt.editedByCid = user.cid;

			await attempt.save();

			await clearCacheKey(`rating-attempt-${id}`);
			await clearCacheKey(`rating-attempts-${attempt.studentCid}`);

			return res.status(status.OK).json();
		} catch (e) {
			return next(e);
		}
	},
);

function processAttempt(ratingExam: IRatingExam, body: IRatingAttemptBody) {
	const examIndicators = ratingExam.indicators.filter((i) => i.isActive);

	if (examIndicators.length === 0) {
		throwBadRequestException('No active indicators');
	}

	const theorySection = {
		indicators: examIndicators.filter((i) => i.type === 'theory'),
		passed: true,
	};
	const practicalSection = {
		indicators: examIndicators.filter((i) => i.type === 'practical'),
		passed: true,
		deductions: 0,
	};

	const indicators: IRatingExamAttemptIndicator[] = [];

	for (const indicator of examIndicators) {
		const indicatorAttempt = body.indicators.find(
			(i) => indicator._id.toString() === i.indicatorId,
		);
		if (!indicatorAttempt) {
			throwBadRequestException(`Missing indicator: ${indicator.name}`);
		}

		if (indicator.type === 'theory') {
			if (indicatorAttempt.performance === 'unsatisfactory') {
				theorySection.passed = false;
			}
		} else {
			practicalSection.deductions += indicator.deduction * indicatorAttempt.occurrences;

			if (indicatorAttempt.occurrences >= indicator.failureThreshold) {
				practicalSection.passed = false;
			}
		}

		indicators.push({
			indicatorId: indicator._id,
			notes: indicatorAttempt.notes,
			performance: indicatorAttempt.performance,
			occurrences: indicatorAttempt.occurrences,
			category: indicator.category,
			type: indicator.type,
			name: indicator.name,
			deduction: indicator.deduction,
			failureThreshold: indicator.failureThreshold,
			isActive: indicator.isActive,
		} as IRatingExamAttemptIndicator);
	}

	const practicalActualScore = Math.max(0, 100 - practicalSection.deductions);
	const practicalPassed = practicalActualScore / 100 >= 0.8;

	return {
		ratingExamId: body.ratingExamId,
		indicators: indicators,

		theoryPassed: theorySection.passed,
		practicalPassed: practicalSection.passed && practicalPassed,
		passed: theorySection.passed && practicalSection.passed && practicalPassed,

		practicalScore: practicalActualScore,
	};
}

export default router;
