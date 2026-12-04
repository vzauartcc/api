export const IDS_ORIGIN = 'https://ids.zauartcc.org';

// The UI must start the authorize flow with the same client id that the token
// exchange uses. Both halves resolve it here so a Doppler rotation only needs an
// API restart, not a UI code change and redeploy.
export function getVatsimClientId(origin: string | undefined): string | undefined {
	if (origin === IDS_ORIGIN) {
		return process.env['VATSIM_AUTH_CLIENT_ID_IDS'];
	}

	return process.env['VATSIM_AUTH_CLIENT_ID'];
}
