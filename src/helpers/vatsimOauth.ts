// The UI must start the authorize flow with the same client id that the token
// exchange uses. Both halves resolve it here so a Doppler rotation only needs an
// API restart, not a UI code change and redeploy.
export function getVatsimClientId(): string | undefined {
	return process.env['VATSIM_AUTH_CLIENT_ID'];
}

export function getVatsimRedirectUri(): string | undefined {
	return process.env['VATSIM_AUTH_REDIRECT_URI'];
}
