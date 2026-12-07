import handlebars from 'handlebars';
import { DateTime } from 'luxon';
import nodemailer, { type SendMailOptions } from 'nodemailer';
import neh from 'nodemailer-express-handlebars';
import path from 'path';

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
	void sendMailAndWait(opts).catch(() => {});
}

export async function sendMailAndWait(opts: CustomMailOptions): Promise<void> {
	if (!process.env['EMAIL_PASSWORD']) {
		console.warn('sendMail skipped: EMAIL_PASSWORD is not set');
		return;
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
