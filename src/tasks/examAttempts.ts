import { submitExam } from '../controllers/exam/attempt.js';
import { ATTEMPT_EXPIRY_MS } from '../helpers/exam.js';
import { ExamAttemptModel } from '../models/examAttempt.js';

export async function expireExamAttempts() {
	const cutoff = new Date(Date.now() - ATTEMPT_EXPIRY_MS);
	const attempts = await ExamAttemptModel.find({
		status: { $nin: ['completed', 'timed_out'] },
		deleted: { $ne: true },
		createdAt: { $lte: cutoff },
	})
		.populate('exam')
		.populate('user')
		.exec();

	let failed = 0;
	for (const attempt of attempts) {
		console.log(`Expiring exam attempt ${attempt.id}`);
		try {
			await submitExam(attempt, true);
		} catch (err) {
			failed++;
			console.error(`Failed to expire exam attempt ${attempt.id}`, err);
		}
	}

	console.log(`Expired ${attempts.length - failed}/${attempts.length} exam attempts`);

	if (failed > 0) {
		throw new Error(`Exam attempt expiration: ${failed}/${attempts.length} attempts failed`);
	}
}
