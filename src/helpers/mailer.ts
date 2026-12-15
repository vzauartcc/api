import * as Sentry from '@sentry/node';
import handlebars from 'handlebars';
import { DateTime } from 'luxon';
import nodemailer, { type SendMailOptions } from 'nodemailer';
import neh from 'nodemailer-express-handlebars';
import path from 'path';
import zau from './zau.js';

export interface CustomMailOptions extends SendMailOptions {
	template?: string;
	context?: Record<string, unknown>;
}

const emailDir = path.join(import.meta.dirname, '../email');

handlebars.registerHelper('formatDate', function (date: string) {
	return DateTime.fromJSDate(new Date(date)).setZone('America/Chicago').toFormat('MM-dd-y t');
});

const transport = nodemailer.createTransport({
	host: 'smtp.zoho.com',
	port: 587,
	secure: false,
	requireTLS: true,
	auth: {
		user: 'no-reply@zauartcc.org',
		pass: process.env['EMAIL_PASSWORD'],
	},
});

transport.use(
	'compile',
	neh({
		viewPath: emailDir,
		viewEngine: {
			extname: '.hbs',
			layoutsDir: emailDir,
			partialsDir: emailDir,
			defaultLayout: 'main',
		},
		extName: '.hbs',
	}),
);

export function sendMail(opts: CustomMailOptions): void {
	void sendMailAndWait(opts).catch((err) => {
		console.error('sendMail failed', {
			to: opts.to,
			bcc: opts.bcc,
			subject: opts.subject,
			err,
		});
		Sentry.captureException(err);
	});
}

export async function sendMailAndWait(opts: CustomMailOptions): Promise<void> {
	if (!process.env['EMAIL_PASSWORD']) {
		const err = new Error('sendMail skipped: EMAIL_PASSWORD is not set');

		if (!zau.isProd) {
			console.warn(err.message, { to: opts.to, bcc: opts.bcc, subject: opts.subject });
			return;
		}

		console.error(err.message, { to: opts.to, bcc: opts.bcc, subject: opts.subject });
		Sentry.captureException(err);
		throw err;
	}

	try {
		await transport.sendMail({ ...opts, from: 'no-reply@zauartcc.org' });
	} catch (err) {
		console.error('sendMail failed', {
			to: opts.to,
			bcc: opts.bcc,
			subject: opts.subject,
			err,
		});
		throw err;
	}
}
