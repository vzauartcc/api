import * as Sentry from '@sentry/node';

Sentry.init({
	dsn: process.env['SENTRY_DSN'] || '',
	tracesSampleRate: 1.0,
	sendDefaultPii: true,
	beforeSend(event, hint) {
		const error = hint.originalException;

		if (error instanceof Error && error.name === 'JsonWebTokenError') {
			return null;
		}

		const code = typeof error === 'object' && error !== null ? (error as any).code : undefined;

		if (typeof code === 'number' && code >= 400 && code < 500) {
			return null;
		}

		return event;
	},
});
