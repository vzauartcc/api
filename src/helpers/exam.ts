export const RETAKE_WINDOW_MS = 24 * 60 * 60 * 1000;
export const ATTEMPT_EXPIRY_MS = 30 * 24 * 60 * 60 * 1000;
export const MAX_TIME_SPENT_PER_UPDATE_MS = 30 * 60 * 1000;
export const sanitizeTimeSpent = (value: unknown): number => {
	const parsed =
		typeof value === 'number' ? value : typeof value === 'string' ? Number(value) : Number.NaN;
	if (!Number.isFinite(parsed) || parsed < 0) return 0;

	return Math.min(parsed, MAX_TIME_SPENT_PER_UPDATE_MS);
};

export const isAttemptExpired = (createdAt: Date, now = Date.now()): boolean =>
	now - createdAt.getTime() >= ATTEMPT_EXPIRY_MS;

type SanitizableQuestion = Record<string, unknown> & {
	options?: Array<Record<string, unknown>>;
};

type SanitizableAttempt = Record<string, unknown> & {
	responses?: Array<Record<string, unknown>>;
	questionOrder?: SanitizableQuestion[];
};

/**
 * Removes the answer key (`isCorrect`) from a serialised exam attempt so it can
 * be handed to a student without disclosing which options are correct.
 */
export const sanitizeAttemptForStudent = <T>(attempt: T): T => {
	const source = attempt as SanitizableAttempt;

	return {
		...source,
		responses: source.responses?.map(({ isCorrect: _isCorrect, ...rest }) => rest),
		questionOrder: source.questionOrder?.map((question) => {
			const options = question.options ?? [];

			return {
				...question,
				options: options.map(({ isCorrect: _isCorrect, ...rest }) => rest),
				multiCorrect: options.filter((option) => option['isCorrect'] === true).length > 1,
			};
		}),
	} as T;
};
