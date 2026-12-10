import { captureMessage } from '@sentry/node';
import type { NextFunction, Request, Response } from 'express';
import type { IUser } from '../models/user.js';
import status from '../types/status.js';
import { isJwtValid, isKeyValid } from './internalAuth.js';
import { isUserValid, requireUser } from './user.js';

export async function userOrInternal(req: Request, res: Response, next: NextFunction) {
	if (await isUserValid(req)) {
		return next();
	}

	if (isKeyValid(req)) {
		return next();
	}

	if (isJwtValid(req)) {
		return next();
	}

	return res.status(status.FORBIDDEN).json();
}

export async function userOrInternalBearer(req: Request, res: Response, next: NextFunction) {
	if (await isUserValid(req)) {
		return next();
	}

	if (isKeyValid(req)) {
		return next();
	}

	return res.status(status.FORBIDDEN).json();
}

export async function userOrInternalJwt(req: Request, res: Response, next: NextFunction) {
	if (await isUserValid(req)) {
		return next();
	}

	if (isJwtValid(req)) {
		return next();
	}

	return res.status(status.FORBIDDEN).json();
}

export function hasRole(roles: string[]) {
	return function (req: Request, res: Response, next: NextFunction) {
		const user = requireUser(req);

		if (!roles.some((role) => user.roleCodes.includes(role))) {
			captureMessage(
				`${user.cid} attempted to access an auth route without having necessary role.`,
			);

			return res.status(status.FORBIDDEN).json();
		}

		return next();
	};
}

function requireRole(predicate: (user: IUser) => boolean) {
	return function (req: Request, res: Response, next: NextFunction) {
		if (predicate(requireUser(req))) {
			return next();
		}

		return res.status(status.FORBIDDEN).json();
	};
}

export function isSelf(req: Request, res: Response, next: NextFunction) {
	const user = requireUser(req);

	if (!req.params['id'] || user.cid.toString() !== req.params['id']) {
		return res.status(status.FORBIDDEN).json();
	}

	return next();
}

export function isNotSelf(managementBypass: boolean = true) {
	return function (req: Request, res: Response, next: NextFunction) {
		const user = requireUser(req);

		const check = req.params['cid'] || req.params['id'];

		if (Array.isArray(check)) {
			return res.status(status.FORBIDDEN).json();
		}

		const cid = Number(check);

		if (!Number.isInteger(cid) || cid <= 0) {
			return res.status(status.FORBIDDEN).json();
		}

		if (managementBypass && user.isManagement) {
			return next();
		}

		if (user.cid === cid) {
			return res.status(status.FORBIDDEN).json();
		}

		return next();
	};
}

export const isMember = requireRole((user) => user.isMember === true);

export const isTrainingStaff = requireRole((user) => user.isTrainingStaff);

export const isInstructor = requireRole((user) => user.isInstructor);

export const isInstructorAssistant = requireRole((user) => user.isInstructorAssistant);

export const isStaff = requireRole((user) => user.isStaff);

export const isEventsTeam = requireRole((user) => user.isEventsTeam);

export const isFacilityTeam = requireRole((user) => user.isFacilityTeam);

export const isSeniorStaff = requireRole((user) => user.isSeniorStaff);

export const isManagement = requireRole((user) => user.isManagement);
