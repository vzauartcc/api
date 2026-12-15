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
import { DocumentModel } from '../../models/document.js';
import { ACTION_TYPE, DossierModel } from '../../models/dossier.js';
import status from '../../types/status.js';

const router = Router();
const DOCUMENT_SIZE_LIMIT = 500 * 1024 * 1024;

function requireDocumentType(value: unknown): 'doc' | 'file' {
	if (value !== 'doc' && value !== 'file') {
		throwBadRequestException('Invalid document type');
	}

	return value;
}

router.get('/', async (req: Request, res: Response, next: NextFunction) => {
	try {
		const documents = await DocumentModel.find({ deletedAt: null })
			.select('-content')
			.sort({ category: 1, name: 1 })
			.lean()
			.cache('5 minutes', 'documents')
			.exec();

		await isUserValid(req);

		// Cached rows are role-agnostic, so restricted categories are stripped after the read.
		if (req.user && req.user.isTrainingStaff) {
			return res.status(status.OK).json(documents);
		}

		return res.status(status.OK).json(documents.filter((d) => !isRestrictedCategory(d.category)));
	} catch (e) {
		return next(e);
	}
});

router.get('/:slug', async (req: Request, res: Response, next: NextFunction) => {
	try {
		if (!req.params['slug'] || req.params['slug'] === 'undefined') {
			throwBadRequestException('Invalid slug');
		}

		const document = await DocumentModel.findOne({ slug: req.params['slug'], deletedAt: null })
			.lean()
			.cache('5 minutes', `documents-${req.params['slug']}`)
			.exec();

		if (!document) {
			throwNotFoundException('Document Not Found');
		}

		await isUserValid(req);

		if (isRestrictedCategory(document.category) && (!req.user || !req.user.isTrainingStaff)) {
			throwForbiddenException('You are not authorized to access this');
		}

		return res.status(status.OK).json(document);
	} catch (e) {
		return next(e);
	}
});

router.post('/', getUser, isStaff, async (req: Request, res: Response, next: NextFunction) => {
	try {
		const user = requireUser(req);
		const { description, content, fileType } = req.body;
		const name = requireName(req.body.name);
		const category = requireCategory(req.body.category);
		const type = requireDocumentType(req.body.type);

		if (isRestrictedCategory(category) && !user.isTrainingStaff) {
			throwForbiddenException('You are not authorized to access this');
		}

		if (!content && type === 'doc') {
			throwBadRequestException('Invalid content');
		}

		const slug =
			name
				.replace(/\s+/g, '-')
				.toLowerCase()
				.replace(/^-+|-+(?=-|$)/g, '')
				.replace(/[^a-zA-Z0-9-_]/g, '') +
			'-' +
			Date.now().toString().slice(-5);

		let s3Url = '';
		if (type === 'file') {
			if (!fileType) {
				throwBadRequestException('File is required');
			}

			const allowedTypes = [
				'image/jpg',
				'image/jpeg',
				'image/png',
				'image/gif',
				'application/pdf',
				'application/zip',
				'application/x-zip-compressed',
				'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
			];

			if (!fileType || !allowedTypes.includes(fileType)) {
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
			if (fileSize < 1 || fileSize >= DOCUMENT_SIZE_LIMIT) {
				throwBadRequestException(`File must be less than ${DOCUMENT_SIZE_LIMIT / 1024 / 1024} MB`);
			}

			const fileName = `${Date.now()}-${sanitizeFileName(req.body.fileName)}`;
			s3Url = await generateS3SignedUrl(`documents/${fileName}`, fileType, fileSize, 'documents');

			await DocumentModel.create({
				name,
				category,
				description,
				slug,
				author: user.cid,
				type: 'file',
				fileName: fileName,
			});
		} else {
			await DocumentModel.create({
				name,
				category,
				description,
				content,
				slug,
				author: user.cid,
				type: 'doc',
			});
		}

		await clearCachePrefix('documents');

		await DossierModel.create({
			by: user.cid,
			affected: -1,
			action: `%b created the document *${name}*.`,
			actionType: ACTION_TYPE.CREATE_DOCUMENT,
		});

		return res.status(status.CREATED).json({ url: s3Url });
	} catch (e) {
		return next(e);
	}
});

router.put('/:slug', getUser, isStaff, async (req: Request, res: Response, next: NextFunction) => {
	try {
		const user = requireUser(req);
		if (!req.params['slug'] || req.params['slug'] === 'undefined') {
			throwBadRequestException('Invalid slug');
		}

		const document = await DocumentModel.findOne({ slug: req.params['slug'] }).exec();
		if (!document) {
			throwNotFoundException('Document Not Found');
		}

		console.log('Updating document', { slug: req.params['slug'], cid: req.user?.cid });

		const { description, content, fileType } = req.body;
		const name = requireName(req.body.name);
		const category = requireCategory(req.body.category);
		const type = requireDocumentType(req.body.type);

		if (
			(isRestrictedCategory(category) || isRestrictedCategory(document.category)) &&
			!user.isTrainingStaff
		) {
			throwForbiddenException('You are not authorized to access this');
		}

		if (document.name !== name) {
			document.name = name;
			document.slug =
				name
					.replace(/\s+/g, '-')
					.toLowerCase()
					.replace(/^-+|-+(?=-|$)/g, '')
					.replace(/[^a-zA-Z0-9-_]/g, '') +
				'-' +
				Date.now().toString().slice(-5);
		}

		let s3Url = '';

		if (type === 'doc') {
			document.type = 'doc';
			document.category = category;
			document.description = description;
			document.content = content;

			if (document.fileName && isSafeKey(`documents/${document.fileName}`, 'documents')) {
				await deleteFromS3(`documents/${document.fileName}`, 'documents');
			}

			delete document.fileName;

			await document.save();
		} else {
			const allowedTypes = [
				'image/jpg',
				'image/jpeg',
				'image/png',
				'image/gif',
				'application/pdf',
				'application/zip',
				'application/x-zip-compressed',
				'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
			];

			if (fileType && req.body.fileName) {
				if (!allowedTypes.includes(fileType)) {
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
				if (fileSize < 1 || fileSize >= DOCUMENT_SIZE_LIMIT) {
					throwBadRequestException(
						`File must be less than ${DOCUMENT_SIZE_LIMIT / 1024 / 1024} MB`,
					);
				}

				if (document.fileName && isSafeKey(`documents/${document.fileName}`, 'documents')) {
					await deleteFromS3(`documents/${document.fileName}`, 'documents');
				}

				const fileName = `${Date.now()}-${sanitizeFileName(req.body.fileName)}`;
				s3Url = await generateS3SignedUrl(`documents/${fileName}`, fileType, fileSize, 'documents');

				document.fileName = fileName;
				document.type = 'file';
				document.name = name;
				document.description = description;
				document.category = category;

				await document.save();
			} else {
				if (!document.fileName) {
					throwBadRequestException('File is required');
				}

				document.type = 'file';
				document.category = category;
				document.description = description;
				document.name = name;

				await document.save();
			}
		}

		await clearCachePrefix('document');

		await DossierModel.create({
			by: user.cid,
			affected: -1,
			action: `%b updated the document *${name}*.`,
			actionType: ACTION_TYPE.UPDATE_DOCUMENT,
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

		const doc = await DocumentModel.findById(id).lean().exec();
		if (!doc) {
			throwNotFoundException('Document Not Found');
		}

		if (doc.fileName && isSafeKey(`documents/${doc.fileName}`, 'documents')) {
			await deleteFromS3(`documents/${doc.fileName}`, 'documents');
		}

		await DocumentModel.findByIdAndDelete(id).exec();

		await clearCachePrefix('document');

		await DossierModel.create({
			by: user.cid,
			affected: -1,
			action: `%b deleted the document *${doc.name}*.`,
			actionType: ACTION_TYPE.DELETE_DOCUMENT,
		});

		return res.sendStatus(status.NO_CONTENT);
	} catch (e) {
		return next(e);
	}
});

export default router;
