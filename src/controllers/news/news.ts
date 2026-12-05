import { Router, type NextFunction, type Request, type Response } from 'express';
import discord from '../../helpers/discord.js';
import { throwBadRequestException, throwNotFoundException } from '../../helpers/errors.js';
import { sanitizeInput } from '../../helpers/html.js';
import { clearCachePrefix } from '../../helpers/redis.js';
import zau from '../../helpers/zau.js';
import { isStaff } from '../../middleware/auth.js';
import getUser from '../../middleware/user.js';
import { ACTION_TYPE, DossierModel } from '../../models/dossier.js';
import { NewsModel } from '../../models/news.js';
import status from '../../types/status.js';

const router = Router();

router.get('/', async (req: Request, res: Response, next: NextFunction) => {
	try {
		const page = +(req.query['page'] as string) || 1;
		const limit = +(req.query['limit'] as string) || 20;

		const amount = await NewsModel.countDocuments({ deleted: false })
			.cache('5 minutes', 'news-count')
			.exec();

		const news = await NewsModel.find({ deleted: false })
			.sort({ createdAt: 'desc' })
			.skip(limit * (page - 1))
			.limit(limit)
			.populate('user', ['fname', 'lname'])
			.lean()
			.cache('10 minutes', `news-${page}-${limit}`)
			.exec();

		return res.status(status.OK).json({ amount, news });
	} catch (e) {
		return next(e);
	}
});

router.post('/', getUser, isStaff, async (req: Request, res: Response, next: NextFunction) => {
	try {
		if (!req.body || !req.body.title || !req.body.content) {
			throwBadRequestException('All field are required');
		}
		const { title, content } = req.body;
		const uriSlug =
			title
				.replace(/\s+/g, '-')
				.toLowerCase()
				.replace(/^-+|-+(?=-|$)/g, '')
				.replace(/[^a-zA-Z0-9-_]/g, '') +
			'-' +
			Date.now().toString().slice(-5);

		await NewsModel.create({
			title,
			content: sanitizeInput(content),
			uriSlug,
			createdBy: req.user.cid,
		});

		await clearCachePrefix('news');

		await DossierModel.create({
			by: req.user.cid,
			affected: -1,
			action: `%b created the news item *${req.body.title}*.`,
			actionType: ACTION_TYPE.CREATE_NEWS,
		});

		try {
			if (zau.isProd) {
				const cleanDescription = content.replace(/<\/?[^>]+(>|$)/g, '');

				await discord.sendMessage('486966861632897034', {
					embeds: [
						{
							title: title,
							description: `**News Article Published!**\n\n${cleanDescription.length > 1500 ? cleanDescription.slice(0, 1500) + '...\n\nRead the full article on the website!' : cleanDescription}`,
							color: 39423,
							footer: {
								text: 'Published by ' + req.user.name,
							},
							url: 'https://www.zauartcc.org/news/' + uriSlug,
							timestamp: new Date().toISOString(),
						},
					],
				});
			}
		} catch (err) {
			console.error('Error posting news article to discord', err);
		}

		return res.status(status.CREATED).json();
	} catch (e) {
		return next(e);
	}
});

router.get('/:slug', async (req: Request, res: Response, next: NextFunction) => {
	try {
		if (!req.params['slug'] || req.params['slug'] === 'undefined') {
			throwBadRequestException('Invalid slug');
		}

		const newsItem = await NewsModel.findOne({
			uriSlug: req.params['slug'],
			deleted: { $ne: true },
		})
			.populate('user', 'fname lname')
			.lean()
			.cache('10 minutes', `news-${req.params['slug']}`)
			.exec();

		if (!newsItem) {
			throwNotFoundException('News Article Not Found');
		}

		return res.status(status.OK).json(newsItem);
	} catch (e) {
		return next(e);
	}
});

router.patch(
	'/:slug',
	getUser,
	isStaff,
	async (req: Request, res: Response, next: NextFunction) => {
		try {
			if (!req.params['slug'] || req.params['slug'] === 'undefined') {
				throwBadRequestException('Invalid slug');
			}

			const { title, content } = req.body;
			const newsItem = await NewsModel.findOne({
				uriSlug: req.params['slug'],
				deleted: { $ne: true },
			})
				.cache('10 minutes', `news-${req.params['slug']}`)
				.exec();
			if (!newsItem) {
				throwNotFoundException('News Article Not Found');
			}

			if (newsItem.title !== title) {
				newsItem.title = title;
				newsItem.uriSlug =
					title
						.replace(/\s+/g, '-')
						.toLowerCase()
						.replace(/^-+|-+(?=-|$)/g, '')
						.replace(/[^a-zA-Z0-9-_]/g, '') +
					'-' +
					Date.now().toString().slice(-5);
			}

			newsItem.content = sanitizeInput(content);
			newsItem.createdBy = req.user.cid;
			await newsItem.save();

			await clearCachePrefix('news');

			await DossierModel.create({
				by: req.user.cid,
				affected: -1,
				action: `%b updated the news item *${newsItem.title}*.`,
				actionType: ACTION_TYPE.UPDATE_NEWS,
			});

			return res.status(status.OK).json();
		} catch (e) {
			return next(e);
		}
	},
);

router.delete(
	'/:slug',
	getUser,
	isStaff,
	async (req: Request, res: Response, next: NextFunction) => {
		try {
			if (!req.params['slug'] || req.params['slug'] === 'undefined') {
				throwBadRequestException('Invalid slug');
			}

			const newsItem = await NewsModel.findOne({
				uriSlug: req.params['slug'],
				deleted: { $ne: true },
			})
				.cache('10 minutes', `news-${req.params['slug']}`)
				.exec();
			if (!newsItem) {
				throwNotFoundException('News Article Not Found');
			}

			await newsItem.delete();

			await clearCachePrefix('news');

			await DossierModel.create({
				by: req.user.cid,
				affected: -1,
				action: `%b deleted the news item *${newsItem.title}*.`,
				actionType: ACTION_TYPE.DELETE_NEWS,
			});

			return res.sendStatus(status.NO_CONTENT);
		} catch (e) {
			return next(e);
		}
	},
);

export default router;
