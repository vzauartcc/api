import { Router, type NextFunction, type Request, type Response } from 'express';
import discord from '../../helpers/discord.js';
import {
	throwBadRequestException,
	throwForbiddenException,
	throwInternalServerErrorException,
	throwUnauthorizedException,
} from '../../helpers/errors.js';
import { consumeOAuthState, issueOAuthState } from '../../helpers/oauth.js';
import zau from '../../helpers/zau.js';
import getUser, { requireUser } from '../../middleware/user.js';
import { ACTION_TYPE, DossierModel } from '../../models/dossier.js';
import { UserModel } from '../../models/user.js';
import status from '../../types/status.js';
import { clearUserCache } from '../controller/utils.js';
import discordBotRouter from './bot.js';

const router = Router();

router.use('/bot', discordBotRouter);

router.get('/user', getUser, async (req: Request, res: Response, next: NextFunction) => {
	try {
		const user = requireUser(req);
		const linked = await UserModel.exists({
			cid: user.cid,
			'discordInfo.clientId': { $ne: null },
		}).exec();

		return res.status(status.OK).json(!!linked);
	} catch (e) {
		return next(e);
	}
});

router.get('/state', getUser, async (req: Request, res: Response, next: NextFunction) => {
	try {
		const user = requireUser(req);
		const issued = await issueOAuthState(req.app.redis, { flow: 'discord', cid: user.cid });

		return res.status(status.OK).json(issued);
	} catch (e) {
		return next(e);
	}
});

router.post('/info', getUser, async (req: Request, res: Response, next: NextFunction) => {
	try {
		const authUser = requireUser(req);
		if (
			!process.env['DISCORD_CLIENT_ID'] ||
			!process.env['DISCORD_CLIENT_SECRET'] ||
			!process.env['DISCORD_REDIRECT_URI']
		) {
			throwInternalServerErrorException('Internal Server Error');
		}

		const { code, state } = req.body;
		if (!code) {
			throwBadRequestException('Invalid request');
		}

		const oauthState = await consumeOAuthState(req.app.redis, state, 'discord');

		if (!oauthState) {
			throwBadRequestException('Discord link expired or invalid. Please try again.');
		}

		if (oauthState.cid !== authUser.cid) {
			throwForbiddenException('Discord link does not match this user.');
		}

		const user = await UserModel.findOne({ cid: authUser.cid }).exec();

		if (!user) {
			throwUnauthorizedException('User Not Found');
		}

		const token = await requestToken({
			clientId: process.env['DISCORD_CLIENT_ID'],
			clientSecret: process.env['DISCORD_CLIENT_SECRET'],
			redirectUri: process.env['DISCORD_REDIRECT_URI'],
			grantType: 'authorization_code',
			code,
			codeVerifier: oauthState.verifier,
			scope: 'identify',
		});

		if (!token) {
			throwForbiddenException('Unable to Authenticate with Discord');
		}

		const response = await discord.getCurrentUser(token.access_token);

		if (!response) {
			throwForbiddenException('Unable to Retrieve Discord Information');
		}

		user.discordInfo = {
			clientId: response.id,
			accessToken: token.access_token,
			refreshToken: token.refresh_token,
			tokenType: token.token_type,
			expires: new Date(Date.now() + token.expires_in * 1000),
		};

		user.discord = response.id;

		if (zau.isProd) {
			await req.app.redis.lpush(
				'dbot:new_discord_user',
				JSON.stringify({ discord: response.id, token: token.access_token }),
			);
		}

		await user.save();
		await clearUserCache(user.cid);

		await DossierModel.create({
			by: user.cid,
			affected: -1,
			action: `%b connected their Discord.`,
			actionType: ACTION_TYPE.CONNECT_DISCORD,
		});

		return res.status(status.CREATED).json();
	} catch (e) {
		return next(e);
	}
});

router.delete('/user', getUser, async (req: Request, res: Response, next: NextFunction) => {
	try {
		const user = requireUser(req);
		if (zau.isProd && user.discord) {
			await req.app.redis.lpush(
				'dbot:remove_discord_user',
				JSON.stringify({ discord: user.discord, token: '' }),
			);
		}

		await UserModel.updateOne({ cid: user.cid }, { $unset: { discord: '', discordInfo: '' } });
		await clearUserCache(user.cid);

		await DossierModel.create({
			by: user.cid,
			affected: -1,
			action: `%b disconnected their Discord.`,
			actionType: ACTION_TYPE.DISCONNECT_DISCORD,
		});

		res.status(status.OK).json();
	} catch (e) {
		return next(e);
	}
});

interface DiscordOptions {
	clientId: string;
	clientSecret: string;
	grantType: string;
	refreshToken?: string;
	scope: string | string[];
	redirectUri: string;
	code: string;
	codeVerifier?: string;
}

interface DiscordToken {
	access_token: string;
	refresh_token: string;
	expires_in: number;
	token_type: string;
	scope: string;
}

async function requestToken(options = {} as DiscordOptions): Promise<DiscordToken> {
	interface DiscordApiOptions {
		client_id: string;
		client_secret: string;
		grant_type: string | undefined;
		code: string | undefined;
		code_verifier: string | undefined;
		refresh_token: string | undefined;
		redirect_uri: string;
		scope: string | string[];
	}
	function encode(obj: object) {
		let string = '';

		for (const [key, value] of Object.entries(obj)) {
			if (!value) continue;
			string += `&${encodeURIComponent(key)}=${encodeURIComponent(value)}`;
		}

		return string.substring(1);
	}

	const obj: DiscordApiOptions = {
		client_id: options.clientId,
		client_secret: options.clientSecret,
		grant_type: undefined,
		code: undefined,
		code_verifier: undefined,
		refresh_token: undefined,
		redirect_uri: options.redirectUri,
		scope: options.scope instanceof Array ? options.scope.join(' ') : options.scope,
	};

	if (options.grantType === 'authorization_code') {
		obj.code = options.code;
		obj.code_verifier = options.codeVerifier;
		obj.grant_type = options.grantType;
	} else if (options.grantType === 'refresh_token') {
		obj.refresh_token = options.refreshToken;
		obj.grant_type = options.grantType;
	} else {
		throw new Error(
			'Invalid grant_type provided, it must be either authorization_code or refresh_token',
		);
	}

	const encoded_string = encode(obj);

	const response = await fetch('https://discord.com/api/oauth2/token', {
		method: 'POST',
		headers: {
			'Content-Type': 'application/x-www-form-urlencoded',
			'User-Agent': 'vZAU ARTCC Discord OAuth Integration',
		},
		body: encoded_string,
	});

	if (!response.ok) {
		const errorData = await response.json();
		throw {
			code: response.status,
			message: errorData,
		};
	}

	const tokenData = await response.json();

	return tokenData as DiscordToken;
}

export default router;
