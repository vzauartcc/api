import * as Sentry from '@sentry/node';
import axios from 'axios';
import cookie from 'cookie-parser';
import cors from 'cors';
import { Cron } from 'croner';
import type { NextFunction, Request, Response } from 'express';
import express from 'express';
import helmet from 'helmet';
import { Redis } from 'ioredis';
import mongoose from 'mongoose';
import { randomUUID } from 'node:crypto';
import cache from 'ts-cache-mongoose';
import controllerRouter from './controllers/controller/controller.js';
import discordRouter from './controllers/discord/discord.js';
import eventRouter from './controllers/event/event.js';
import examRouter from './controllers/exam/exam.js';
import feedbackRouter from './controllers/feedback/feedback.js';
import fileRouter from './controllers/file/file.js';
import idsRouter from './controllers/ids/ids.js';
import newsRouter from './controllers/news/news.js';
import onlineRouter from './controllers/online/online.js';
import splitRouter, { resetSplit } from './controllers/split/split.js';
import statsRouter from './controllers/stats/stats.js';
import trainingRouter from './controllers/training/training.js';
import userRouter from './controllers/user/user.js';
import vatusaRouter from './controllers/vatusa/vatusa.js';
import { throwBadRequestException } from './helpers/errors.js';
import { clearCacheKeys, parseRedisConnectionString, setCache, setRedis } from './helpers/redis.js';
import { setupS3 } from './helpers/s3.js';
import zau from './helpers/zau.js';
import { closeEventSignups } from './tasks/events.js';
import { expireExamAttempts } from './tasks/examAttempts.js';
import { getNeighborSplits } from './tasks/neighborSplits.js';
import { soloExpiringNotifications, syncVatusaSoloEndorsements } from './tasks/solo.js';
import { syncVatusaTrainingRecords } from './tasks/trainingRecords.js';

console.log(`Starting application. . . .`);
const app = express();

app.set('trust proxy', true);

app.use((req: Request, res: Response, next: NextFunction) => {
	const requestId = req.get('x-request-id') ?? randomUUID();

	res.locals['requestId'] = requestId;
	res.setHeader('x-request-id', requestId);

	next();
});

app.use(cookie());

app.use(express.json({ limit: '1mb' }));

app.use(
	express.urlencoded({
		limit: '1mb',
		extended: true,
		parameterLimit: 1000,
	}),
);

const REDIS_URI = process.env['REDIS_URI'];
const MONGO_CACHE_URI = process.env['MONGODB_CACHE_URI'];

if (!REDIS_URI) {
	throw new Error('REDIS_URI is not set in environment variables.');
}

if (!MONGO_CACHE_URI) {
	throw new Error('MONGO_CACHE_URI is not set in environment variables.');
}

if (!process.env['VATUSA_API_KEY']) {
	throw new Error('VATUSA_API_KEY is not set in environment variables.');
}

console.log('Connecting to redis. . . .');
app.redis = new Redis(`${REDIS_URI}?family=4&connectionName=api`);
app.redis.on('error', (err) => {
	console.error('[Redis]', err);
});
app.redis.on('connect', () => {
	console.log('Successfully connected to Redis');
	setRedis(app.redis);
});

console.log('Connecting to cache instance. . . .');
const redisCache = new Redis(`${MONGO_CACHE_URI}?family=4&connectionName=cache`);
redisCache.on('error', (err) => {
	console.error('[Redis Cache]', err);
});
redisCache.on('connect', () => {
	console.log('Successfully connected to Redis Cache');

	setCache(redisCache);
	clearCacheKeys();
});

const CORS_ORIGIN = process.env['CORS_ORIGIN'];

if (!CORS_ORIGIN) {
	throw new Error('CORS_ORIGIN is not set in environment variables.');
}

if (zau.isProd && !process.env['EMAIL_PASSWORD']) {
	throw new Error('EMAIL_PASSWORD is not set in environment variables.');
}
const origins = CORS_ORIGIN.split('|');

app.use(
	cors({
		origin: origins,
		credentials: true,
		maxAge: 86400,
		allowedHeaders: ['Content-Type', 'Accept', 'X-Requested-With', 'Authorization'],
		methods: 'GET, POST, PUT, PATCH, DELETE, OPTIONS',
	}),
);

app.use(helmet());

console.log('Connecting to S3 bucket. . . .');
setupS3();

const MONGO_URI = process.env['MONGO_URI'];

if (!MONGO_URI) {
	throw new Error('MONGO_URI is not est in environment variables.');
}

console.log('Connecting to MongoDB. . . .');
// Connect to MongoDB
mongoose.set('toJSON', { virtuals: true });
mongoose.set('toObject', { virtuals: true });
mongoose.set('strictQuery', true);
mongoose.set('autoIndex', true);
mongoose.connect(MONGO_URI, { family: 4 });
const db = mongoose.connection;
db.once('open', () => console.log('Successfully connected to MongoDB'));
db.on('error', (err) => {
	console.error('Mongoose error:', err);
});

// Set up MongoDB cache in Redis
cache.init(mongoose, {
	defaultTTL: '60 seconds',
	engine: 'redis',
	engineOptions: {
		...parseRedisConnectionString(MONGO_CACHE_URI),
		connectionName: 'mongodb-cache',
		family: 4,
	},
	debug: zau.isDev,
});

console.log('Setting up routes. . . .');
app.use('/online', onlineRouter);
app.use('/user', userRouter);
app.use('/controller', controllerRouter);
app.use('/news', newsRouter);
app.use('/event', eventRouter);
app.use('/file', fileRouter);
app.use('/feedback', feedbackRouter);
app.use('/ids', idsRouter);
app.use('/training', trainingRouter);
app.use('/discord', discordRouter);
app.use('/stats', statsRouter);
app.use('/exam', examRouter);
app.use('/vatusa', vatusaRouter);
app.use('/split', splitRouter);

app.get('/charts', async (req: Request, res: Response, next: NextFunction) => {
	try {
		if (!req.query['apt'] || req.query['apt'] === 'undefined') {
			throwBadRequestException();
		}

		const aptString = req.query['apt'] as string;

		const airports = aptString.split(',').map((raw) => {
			const element = raw.trim().toUpperCase();
			const airport = zau.airports.includes(element) ? element : `K${element}`;

			if (!zau.airports.includes(airport)) {
				throwBadRequestException(`Invalid airport identifier: ${raw}`);
			}

			return airport;
		});

		const params = new URLSearchParams({ airac: '0' });
		for (const airport of airports) params.append('airport', airport);

		const { data } = await axios.get(
			`https://api-v2.aviationapi.com/v2/charts/many?${params.toString()}`,
		);

		return res.status(200).json(data);
	} catch (e) {
		return next(e);
	}
});

app.get(['/health', '/healthz'], (_req: Request, res: Response) => {
	return res.status(200).json({ status: 'ok' });
});

app.get(['/ready', '/readyz'], (_req: Request, res: Response) => {
	const ready =
		mongoose.connection.readyState === 1 &&
		app.redis.status === 'ready' &&
		redisCache.status === 'ready';

	return res.status(ready ? 200 : 503).json({ status: ready ? 'ready' : 'not ready' });
});

// Sentry error capturing should be after all routes are registered.
if (process.env['NODE_ENV'] === 'production') {
	console.log('Setting up Sentry Express error handler. . . .');
	Sentry.setupExpressErrorHandler(app);
}
console.log('Is Sentry initialized and enabled', Sentry.isInitialized(), Sentry.isEnabled());

app.use((err: any, req: Request, res: Response, next: NextFunction) => {
	if (err.status && typeof err.status !== 'number') {
		err.status = 500;
	}

	if (err.code && typeof err.code !== 'number') {
		err.code = 500;
	}

	const errorStatus = Number(err.status || err.code) || 500;

	// Deliberate throws are plain { code, name, message } objects from helpers/errors.ts.
	const isDeliberate =
		!(err instanceof Error) &&
		typeof err.code === 'number' &&
		typeof err.name === 'string' &&
		typeof err.message === 'string';

	if (errorStatus >= 500) {
		console.error({
			requestId: res.locals['requestId'],
			path: req.path,
			name: err.name,
			message: err.message,
			stack: err.stack,
		});
	}

	if (errorStatus === 413) {
		console.warn({
			requestId: res.locals['requestId'],
			path: req.path,
			length: req.get('content-length'),
			agent: req.get('user-agent'),
		});
	}

	if (!zau.isProd || !Sentry.isEnabled()) {
		if (err.name !== 'JsonWebTokenError') {
			console.trace({ path: req.path, name: err.name, message: err.message });
		}
	}

	if (res.headersSent) {
		return next(err);
	}

	res.status(errorStatus).json({
		message:
			errorStatus < 500 || isDeliberate
				? err.message || 'An internal server error occurred.'
				: 'An internal server error occurred.',
	});
});

console.log('Starting Express listener. . . .');
app.listen(process.env['PORT'], () => {
	console.log('Listening on port ' + process.env['PORT']);
});

/** Reporter for cron task failures: log with task tag + report to Sentry. */
const cronCatch = (task: string) => (err: unknown) => {
	console.error(`[${task}]`, err);
	Sentry.captureException(err);
};

console.log(`Starting Reset Split task. . . .`);
// eslint-disable-next-line no-new
new Cron(
	'0 9 * * *',
	{
		name: 'Reset Split Map',
		timezone: 'Etc/UTC',
		catch: cronCatch('Reset Split Map'),
		protect: true,
	},
	() => resetSplit(app.redis),
);

console.log(`Starting Solo Expiration Notification task. . . .`);
// eslint-disable-next-line no-new
new Cron(
	'0 0 * * *',
	{
		name: 'Solo Expiration Notifications',
		timezone: 'Etc/UTC',
		catch: cronCatch('Solo Expiration Notifications'),
		protect: true,
	},
	() => soloExpiringNotifications(),
);

console.log(`Starting VATUSA Solo Endorsement Sync task. . . .`);
// eslint-disable-next-line no-new
new Cron(
	'0 * * * *',
	{ name: 'Solo Endorsement Sync', catch: cronCatch('Solo Endorsement Sync'), protect: true },
	() => syncVatusaSoloEndorsements(),
);

console.log(`Starting Close Old Event Signups task. . . .`);
// eslint-disable-next-line no-new
new Cron(
	'30 * * * *',
	{ name: 'Close Old Event Signups', catch: cronCatch('Close Old Event Signups'), protect: true },
	() => closeEventSignups(),
);

console.log(`Starting Exam Attempt Expiration task. . . .`);
// eslint-disable-next-line no-new
new Cron(
	'0 6 * * *',
	{
		name: 'Exam Attempt Expiration',
		timezone: 'Etc/UTC',
		catch: cronCatch('Exam Attempt Expiration'),
		protect: true,
	},
	() => expireExamAttempts(),
);

console.log(`Starting Neighbor Split fetch task. . . .`);
// eslint-disable-next-line no-new
new Cron(
	'*/5 * * * *',
	{
		name: 'Sync Neighbor Splits',
		timezone: 'Etc/UTC',
		catch: cronCatch('Sync Neighbor Splits'),
		protect: true,
	},
	() => getNeighborSplits(app.redis),
);
getNeighborSplits(app.redis);

if (process.env['NODE_ENV'] === 'production') {
	console.log(`Starting VATUSA Training Records Sync task. . . .`);
	// eslint-disable-next-line no-new
	new Cron(
		'0 6 * * *',
		{
			name: 'Training Record Sync',
			timezone: 'America/Chicago',
			catch: cronCatch('Training Record Sync'),
			protect: true,
		},
		() => syncVatusaTrainingRecords(),
	);
}

process.on('uncaughtException', (err: Error, _origin) => {
	console.log('!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!');
	console.log('                 Uncaught Exception               ');
	console.log('!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!');
	console.error(err);
});

process.on('unhandledRejection', (reason) => {
	console.log('!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!');
	console.log('                Unhandled Rejection               ');
	console.log('!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!');
	console.error(reason);
});
