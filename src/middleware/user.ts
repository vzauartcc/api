import * as Sentry from '@sentry/node';
import type { CookieOptions, NextFunction, Request, Response } from 'express';
import jwt from 'jsonwebtoken';
import { throwUnauthorizedException } from '../helpers/errors.js';
import zau from '../helpers/zau.js';
import type { IUser } from '../models/user.js';
import { UserModel } from '../models/user.js';
import status from '../types/status.js';

export interface UserPayload {
	cid: number;
	iat: number;
	exp: number;
}

// Set and clear must use identical attributes, or the browser keeps the cookie.
export function authCookieOptions(req: Request): CookieOptions {
	return {
		httpOnly: true,
		secure: req.secure,
		sameSite: 'lax',
		domain: process.env['DOMAIN'],
		path: '/',
	};
}

export default async function (req: Request, res: Response, next: NextFunction) {
	if (!(await isUserValid(req))) {
		deleteAuthCookie(req, res);
		setupSentry(req);

		return res.status(status.FORBIDDEN).json();
	}

	setupSentry(req);
	requireUser(req);

	return next();
}

export function requireUser(req: Request): IUser {
	if (!req.user) {
		throwUnauthorizedException();
	}

	return req.user;
}

function setupSentry(req: Request) {
	const user: Sentry.User = {
		ip_address: req.ip ?? null,
	};

	if (req.user) {
		user.id = req.user.cid;
		user.username = `${req.user.fname} ${req.user.lname}`;
	}

	Sentry.setUser(user);
	Sentry.getCurrentScope().setUser(user);
}

export async function isUserValid(req: Request, options: { allowRemoved?: boolean } = {}) {
	const cookie = zau.isProd ? 'token' : 'dev-token';
	const token = req.cookies[cookie];
	if (!token || token.trim() === '') {
		return false;
	}

	if (!process.env['JWT_SECRET']) {
		return false;
	}

	try {
		const decoded = jwt.verify(token, process.env['JWT_SECRET'], {
			algorithms: ['HS256'],
		}) as UserPayload;

		// VATSIM returns the cid as a string; tokens minted from it carry a string.
		const cid = Number(decoded.cid);

		if (!Number.isInteger(cid) || cid <= 0) {
			return false;
		}

		const user = await UserModel.findOne({ cid })
			.populate([
				{
					path: 'roles',
					options: {
						sort: { order: 'asc' },
					},
				},
			])
			.lean({ virtuals: true })
			.cache('2 minutes', `auth-${cid}`)
			.exec();

		if (!user) {
			return false;
		}

		if (!options.allowRemoved && user.removalDate) {
			return false;
		}

		req.user = user as unknown as IUser;

		return true;
	} catch (_err) {
		return false;
	}
}

export function deleteAuthCookie(req: Request, res: Response) {
	const cookie = zau.isProd ? 'token' : 'dev-token';
	res.cookie(cookie, '', { ...authCookieOptions(req), maxAge: 0 });
}
