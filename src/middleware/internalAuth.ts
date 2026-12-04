import * as Sentry from '@sentry/node';
import { captureMessage } from '@sentry/node';
import { timingSafeEqual } from 'crypto';
import type { NextFunction, Request, Response } from 'express';
import jwt from 'jsonwebtoken';
import type { IApplication } from '../types/CustomRequest.js';
import status from '../types/status.js';

interface InternalAuthPayload {
	sub: string;
	iat?: number;
	exp?: number;
}

const MAX_LIFESPAN_SECONDS = 60;
const CLOCK_SKEW_SECONDS = 5;

function rejectInternal(req: Request): false {
	req.internal = false;
	req.application = null as unknown as IApplication;

	return false;
}

function safeEqual(a: string, b: string): boolean {
	const bufA = Buffer.from(a);
	const bufB = Buffer.from(b);

	if (bufA.length !== bufB.length) {
		return false;
	}

	return timingSafeEqual(bufA, bufB);
}

export default function (req: Request, res: Response, next: NextFunction) {
	setupSentry(req);

	if (isKeyValid(req)) {
		return next();
	}

	if (isJwtValid(req)) {
		return next();
	}

	return res.status(status.FORBIDDEN).json();
}

export function bearerInternalAuth(req: Request, res: Response, next: NextFunction) {
	setupSentry(req);

	if (isKeyValid(req)) {
		return next();
	}

	return res.status(status.FORBIDDEN).json();
}

export function jwtInternalAuth(req: Request, res: Response, next: NextFunction) {
	if (!isJwtValid(req)) {
		setupSentry(req);

		return res.status(status.FORBIDDEN).json();
	}

	setupSentry(req);

	return next();
}

export function isJwtValid(req: Request): boolean {
	if (!process.env['MICRO_ACCESS_KEY']) {
		captureMessage('MICRO_ACCESS_KEY not set.');

		req.internal = false;
		req.application = null as unknown as IApplication;

		return false;
	}

	const key = req.headers.authorization?.replace('Bearer ', '');

	if (!key) {
		captureMessage('Attempted access to an internal protected route');
		req.internal = false;
		req.application = null as unknown as IApplication;

		return false;
	}

	// Allow local development to bypass JWT auth.
	if (process.env['MICRO_ACCESS_KEY'] === key && process.env['NODE_ENV'] === 'development') {
		console.warn('Internal authentication bypassed in development environment');

		req.internal = true;
		req.application = {
			name: 'internal-application',
		} as unknown as IApplication;

		return true;
	}

	try {
		const decoded = jwt.verify(key, process.env['MICRO_ACCESS_KEY'], {
			algorithms: ['HS256'],
			clockTolerance: CLOCK_SKEW_SECONDS,
		}) as InternalAuthPayload;

		if (typeof decoded.iat !== 'number' || typeof decoded.exp !== 'number') {
			captureMessage('Internal JWT missing iat/exp');

			return rejectInternal(req);
		}

		const now = Math.floor(Date.now() / 1000);

		if (decoded.iat > now + CLOCK_SKEW_SECONDS) {
			captureMessage('Internal JWT issued in the future');

			return rejectInternal(req);
		}

		if (decoded.exp < now - CLOCK_SKEW_SECONDS) {
			captureMessage('Internal JWT has expired');

			return rejectInternal(req);
		}

		if (decoded.exp - decoded.iat > MAX_LIFESPAN_SECONDS) {
			captureMessage('Internal JWT lifespan exceeds the maximum allowed');

			return rejectInternal(req);
		}

		if (decoded.exp - now > MAX_LIFESPAN_SECONDS + CLOCK_SKEW_SECONDS) {
			captureMessage('Internal JWT remaining lifetime exceeds the maximum allowed');

			return rejectInternal(req);
		}

		req.application = {
			name: decoded.sub,
		} as unknown as IApplication;
		req.internal = true;

		return true;
	} catch (_e) {
		return rejectInternal(req);
	}
}

export function isKeyValid(req: Request): boolean {
	if (!process.env['MICRO_ACCESS_KEY']) {
		captureMessage('MICRO_ACCESS_KEY not set.');

		req.internal = false;
		return false;
	}

	const key = req.headers.authorization;

	if (!key || !safeEqual(key, `Bearer ${process.env['MICRO_ACCESS_KEY']}`)) {
		captureMessage('Attempted access to an internal protected route');

		req.internal = false;
		return false;
	}

	req.internal = true;
	return true;
}

function setupSentry(req: Request) {
	const user: Sentry.User = {
		ip_address: req.ip ?? null,
	};

	if (req.application || req.internal) {
		user.id = -1;
		user.username = req.application ? req.application.name : `Internal Application`;
	}

	Sentry.setUser(user);
	Sentry.getCurrentScope().setUser(user);
}
