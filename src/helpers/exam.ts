export const RETAKE_WINDOW_MS = 24 * 60 * 60 * 1000;
export const ATTEMPT_EXPIRY_MS = 30 * 24 * 60 * 60 * 1000;
export const sanitizeTimeSpent = (value: unknown): number => {
	const parsed =
		typeof value === 'number' ? value : typeof value === 'string' ? Number(value) : Number.NaN;
	if (!Number.isFinite(parsed) || parsed < 0) return 0;

	return parsed;
};

export const isAttemptExpired = (createdAt: Date, now = Date.now()): boolean =>
	now - createdAt.getTime() >= ATTEMPT_EXPIRY_MS;
