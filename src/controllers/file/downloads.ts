import { Router, type NextFunction, type Request, type Response } from 'express';
import {
	throwBadRequestException,
	throwForbiddenException,
	throwNotFoundException,
} from '../../helpers/errors.js';
import { clearCachePrefix } from '../../helpers/redis.js';
import {
	deleteFromS3,
	generateS3SignedUrl,
	isSafeFileName,
	isSafeKey,
	sanitizeFileName,
} from '../../helpers/s3.js';
import {
	isRestrictedCategory,
	requireCategory,
	requireName,
	requireObjectId,
} from '../../helpers/validation.js';
import { isStaff } from '../../middleware/auth.js';
import getUser, { isUserValid, requireUser } from '../../middleware/user.js';
import { ACTION_TYPE, DossierModel } from '../../models/dossier.js';
import { DownloadModel } from '../../models/download.js';
import status from '../../types/status.js';

const router = Router();
const DOWNLOAD_SIZE_LIMIT = 500 * 1024 * 1024;

router.get('/', async (req: Request, res: Response, next: NextFunction) => {
	try {
		const downloads = await DownloadModel.find({ deletedAt: null })
			.sort({ category: 'asc', name: 'asc' })
			.lean()
			.cache('5 minutes', 'downloads')
			.exec();

		// Load user onto req, if logged in
		await isUserValid(req);

		if (req.user && req.user.isTrainingStaff) {
			return res.status(status.OK).json(downloads);
		}

		return res.status(status.OK).json(downloads.filter((d) => !isRestrictedCategory(d.category)));
	} catch (e) {
		return next(e);
	}
});

router.get('/:id', async (req: Request, res: Response, next: NextFunction) => {
	try {
		const id = requireObjectId(req.params['id']);

		const download = await DownloadModel.findById(id)
			.lean()
			.cache('5 minutes', `download-${id}`)
			.exec();

		if (!download) {
			throwNotFoundException('Download Not Found');
		}

		// Load user onto req, if logged in
		await isUserValid(req);

		if (isRestrictedCategory(download.category) && (!req.user || !req.user.isTrainingStaff)) {
			throwForbiddenException('You are not authorized to access this');
		}

		return res.status(status.OK).json(download);
	} catch (e) {
		return next(e);
	}
});

router.post('/', getUser, isStaff, async (req: Request, res: Response, next: NextFunction) => {
	try {
		const user = requireUser(req);
		const name = requireName(req.body.name);
		const category = requireCategory(req.body.category);

		if (isRestrictedCategory(category) && !user.isTrainingStaff) {
			throwForbiddenException('You are not authorized to access this');
		}

		if (!req.body.fileType) {
			throwBadRequestException('Missing file');
		}

		const allowedTypes = [
			'application/pdf',
			'application/zip',
			'application/x-zip-compressed',
			'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
		];

		if (!req.body.fileType || !allowedTypes.includes(req.body.fileType)) {
			throwBadRequestException('File type is not supported');
		}

		if (!isSafeFileName(req.body.fileName)) {
			throwBadRequestException('Invalid file name');
		}

		if (!req.body.fileSize) {
			throwBadRequestException('File size is required');
		}

		if (!/^\d+$/.test(String(req.body.fileSize))) {
			throwBadRequestException('Invalid file size');
		}

		const fileSize = Number(String(req.body.fileSize));
		if (fileSize < 1 || fileSize >= DOWNLOAD_SIZE_LIMIT) {
			throwBadRequestException(`File must be less than ${DOWNLOAD_SIZE_LIMIT / 1024 / 1024} MB`);
		}

		const fileName = `${Date.now()}-${sanitizeFileName(req.body.fileName)}`;
		const s3Url = await generateS3SignedUrl(
			`downloads/${fileName}`,
			req.body.fileType,
			fileSize,
			'downloads',
		);

		await DownloadModel.create({
			name,
			description: req.body.description,
			fileName: fileName,
			category,
			author: user.cid,
		});

		await clearCachePrefix('downloads');

		await DossierModel.create({
			by: user.cid,
			affected: -1,
			action: `%b created the file *${name}*.`,
			actionType: ACTION_TYPE.CREATE_FILE,
		});

		return res.status(status.CREATED).json({ url: s3Url });
	} catch (e) {
		return next(e);
	}
});

router.patch('/:id', getUser, isStaff, async (req: Request, res: Response, next: NextFunction) => {
	try {
		const user = requireUser(req);
		const id = requireObjectId(req.params['id']);

		const download = await DownloadModel.findById(id).exec();
		if (!download) {
			throwNotFoundException('Download Not Found');
		}

		let s3Url = '';

		const name = requireName(req.body.name);
		const category = requireCategory(req.body.category);

		if (
			(isRestrictedCategory(category) || isRestrictedCategory(download.category)) &&
			!user.isTrainingStaff
		) {
			throwForbiddenException('You are not authorized to access this');
		}

		if (!req.body.fileType) {
			await DownloadModel.findByIdAndUpdate(id, {
				name,
				description: req.body.description,
				category,
				author: user.cid,
			}).exec();
		} else {
			const allowedTypes = [
				'application/pdf',
				'application/zip',
				'application/x-zip-compressed',
				'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
			];

			if (!req.body.fileType || !allowedTypes.includes(req.body.fileType)) {
				throwBadRequestException('File type is not supported');
			}

			if (!isSafeFileName(req.body.fileName)) {
				throwBadRequestException('Invalid file name');
			}

			if (!req.body.fileSize) {
				throwBadRequestException('File size is required');
			}

			if (!/^\d+$/.test(String(req.body.fileSize))) {
				throwBadRequestException('Invalid file size');
			}

			const fileSize = Number(String(req.body.fileSize));
			if (fileSize < 1 || fileSize >= DOWNLOAD_SIZE_LIMIT) {
				throwBadRequestException(`File must be less than ${DOWNLOAD_SIZE_LIMIT / 1024 / 1024} MB`);
			}

			if (download.fileName && isSafeKey(`downloads/${download.fileName}`, 'downloads')) {
				await deleteFromS3(`downloads/${download.fileName}`, 'downloads');
			}

			const fileName = `${Date.now()}-${sanitizeFileName(req.body.fileName)}`;
			s3Url = await generateS3SignedUrl(
				`downloads/${fileName}`,
				req.body.fileType,
				fileSize,
				'downloads',
			);

			await DownloadModel.findByIdAndUpdate(id, {
				name,
				description: req.body.description,
				category,
				fileName: fileName,
				author: user.cid,
			}).exec();
		}

		await clearCachePrefix('download');

		await DossierModel.create({
			by: user.cid,
			affected: -1,
			action: `%b updated the file *${name}*.`,
			actionType: ACTION_TYPE.UPDATE_FILE,
		});

		return res.status(status.OK).json({ url: s3Url });
	} catch (e) {
		return next(e);
	}
});

router.delete('/:id', getUser, isStaff, async (req: Request, res: Response, next: NextFunction) => {
	try {
		const user = requireUser(req);
		const id = requireObjectId(req.params['id']);

		const download = await DownloadModel.findById(id).lean().exec();
		if (!download) {
			return res.status(status.NOT_FOUND).json({ error: 'File not found' });
		}

		if (download.fileName && isSafeKey(`downloads/${download.fileName}`, 'downloads')) {
			await deleteFromS3(`downloads/${download.fileName}`, 'downloads');
		}

		await DownloadModel.findByIdAndDelete(id).exec();

		await clearCachePrefix('download');

		await DossierModel.create({
			by: user.cid,
			affected: -1,
			action: `%b deleted the file *${download.name}*.`,
			actionType: ACTION_TYPE.DELETE_FILE,
		});

		return res.sendStatus(status.NO_CONTENT);
	} catch (e) {
		return next(e);
	}
});

export default router;
