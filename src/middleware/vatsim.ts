import axios from 'axios';
import type { NextFunction, Request, Response } from 'express';
import { throwBadRequestException, throwForbiddenException } from '../helpers/errors.js';
import { consumeOAuthState, OAUTH_BROWSER_COOKIE, peekOAuthState } from '../helpers/oauth.js';
import { getVatsimClientId, getVatsimRedirectUri } from '../helpers/vatsimOauth.js';
import status from '../types/status.js';

export default async function (req: Request, res: Response, next: NextFunction) {
	const code = req.body.code;
	if (!code) {
		return res.status(status.BAD_REQUEST).send('No authorization code provided.');
	}

	if (!process.env['VATSIM_AUTH_ENDPOINT']) {
		return res.status(status.INTERNAL_SERVER_ERROR).json();
	}

	const clientId = getVatsimClientId();
	const clientSecret = process.env['VATSIM_AUTH_CLIENT_SECRET'];
	const redirectUrl = getVatsimRedirectUri();

	if (!clientId || !clientSecret || !redirectUrl) {
		return res.status(status.INTERNAL_SERVER_ERROR).json();
	}

	const vatsimOauthEndpoint = process.env['VATSIM_AUTH_ENDPOINT'] + '/oauth/token';

	const params = new URLSearchParams();
	params.append('grant_type', 'authorization_code');
	params.append('code', code);
	params.append('redirect_uri', redirectUrl);
	params.append('client_id', clientId);
	params.append('client_secret', clientSecret);

	try {
		const browserId = req.cookies[OAUTH_BROWSER_COOKIE];

		const pendingState = await peekOAuthState(req.app.redis, req.body.state, 'vatsim');

		if (!pendingState) {
			throwBadRequestException('Login session expired or invalid. Please try logging in again.');
		}

		if (
			!pendingState.browserId ||
			typeof browserId !== 'string' ||
			browserId !== pendingState.browserId
		) {
			throwForbiddenException('Login session does not match this browser. Please try again.');
		}

		const oauthState = await consumeOAuthState(req.app.redis, req.body.state, 'vatsim');

		if (!oauthState) {
			throwBadRequestException('Login session expired or invalid. Please try logging in again.');
		}

		params.append('code_verifier', oauthState.verifier);

		const response = await axios.post(vatsimOauthEndpoint, params);
		req.oauth = response.data;
		return next();
	} catch (e) {
		return next(e);
	}
}
