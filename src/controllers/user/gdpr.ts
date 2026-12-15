import { Router, type NextFunction, type Request, type Response } from 'express';
import path from 'path';
import tar from 'tar-stream';
import zlib from 'zlib';
import {
	throwBadRequestException,
	throwNotFoundException,
	throwTooManyRequestsException,
} from '../../helpers/errors.js';
import { sendMailAndWait } from '../../helpers/mailer.js';
import { clearCacheKeys } from '../../helpers/redis.js';
import {
	releaseStaffingRequestSlot,
	releaseStaffingSlotsForCid,
} from '../../helpers/staffingRequests.js';
import { isManagement } from '../../middleware/auth.js';
import getUser, { requireUser } from '../../middleware/user.js';
import { AbsenceModel } from '../../models/absence.js';
import { AtcOnlineModel } from '../../models/atcOnline.js';
import { AtisOnlineModel } from '../../models/atisOnline.js';
import { ControllerHoursModel } from '../../models/controllerHours.js';
import { DocumentModel } from '../../models/document.js';
import { ACTION_TYPE, DossierModel } from '../../models/dossier.js';
import { DownloadModel } from '../../models/download.js';
import EventModel from '../../models/event.js';
import { ExamModel } from '../../models/exam.js';
import { ExamAttemptModel } from '../../models/examAttempt.js';
import { FeedbackModel } from '../../models/feedback.js';
import { NewsModel } from '../../models/news.js';
import { NotificationModel } from '../../models/notification.js';
import { PilotOnlineModel } from '../../models/pilotOnline.js';
import { SoloEndorsementModel } from '../../models/soloEndorsement.js';
import { StaffingRequestModel } from '../../models/staffingRequest.js';
import { TrainingRequestModel } from '../../models/trainingRequest.js';
import { TrainingSessionModel } from '../../models/trainingSession.js';
import { TrainingWaitlistModel } from '../../models/trainingWaitlist.js';
import { UserModel } from '../../models/user.js';
import { VisitApplicationModel } from '../../models/visitApplication.js';
import status from '../../types/status.js';
import { clearUserCache } from '../controller/utils.js';

const DAYS_30 = 30 * 24 * 60 * 60 * 1000;
const MAX_ARCHIVE_BYTES = 25 * 1024 * 1024;

const router = Router();

router.post('/request', getUser, async (req: Request, res: Response, next: NextFunction) => {
	try {
		const user = requireUser(req);
		const cid = user.cid;
		const claimed = await UserModel.findOneAndUpdate(
			{
				cid,
				$or: [
					{ lastGdprRequest: null },
					{ lastGdprRequest: { $lt: new Date(Date.now() - DAYS_30) } },
				],
			},
			{ $set: { lastGdprRequest: new Date() } },
		).exec();

		if (!claimed) {
			throwTooManyRequestsException('Only one request is permitted every 30 days.');
		}

		const previousRequest = claimed.lastGdprRequest ?? null;
		await clearUserCache(cid).catch((err) => {
			console.error('GDPR request cache clear failed', { cid, err });
		});

		res.status(status.OK).json({
			message:
				'Your request has been received. We are gathering your data and will send the archive to your email address on file with VATSIM shortly.',
		});

		void getGdprData(cid).catch(async (err) => {
			console.error('GDPR export failed', { cid, err });

			try {
				await UserModel.updateOne(
					{ cid },
					previousRequest
						? { $set: { lastGdprRequest: previousRequest } }
						: { $unset: { lastGdprRequest: '' } },
				).exec();
				await clearUserCache(cid);
			} catch (rollbackErr) {
				console.error('GDPR export claim rollback failed', { cid, err: rollbackErr });
			}
		});
	} catch (e) {
		return next(e);
	}
});

router.post(
	'/request/:cid',
	getUser,
	isManagement,
	async (req: Request, res: Response, next: NextFunction) => {
		try {
			if (
				!req.params['cid'] ||
				req.params['cid'] === 'undefined' ||
				isNaN(Number(req.params['cid'])) ||
				+req.params['cid'] < 1
			) {
				throwBadRequestException('Invalid CID');
			}

			const cid = Number(req.params['cid']);
			await getGdprData(cid);
			await UserModel.updateOne({ cid }, { $set: { lastGdprRequest: new Date() } }).exec();
			await clearUserCache(cid);
			return res.status(status.OK).json({ message: 'Export generated and emailed.' });
		} catch (e) {
			return next(e);
		}
	},
);

async function getGdprData(cid: number) {
	const user = await UserModel.findOneWithDeleted({ cid: cid })
		.select('+idsToken +discordInfo')
		.lean()
		.exec();
	if (!user) {
		throwNotFoundException('User Not Found');
	}

	const absences = await AbsenceModel.findWithDeleted({ controller: cid }).lean().exec();
	const hours = await ControllerHoursModel.find({ cid: cid }).lean().exec();
	const createdDocuments = await DocumentModel.find({ author: cid }).lean().exec();
	const actionLog = await DossierModel.find({
		$or: [{ affected: cid }, { by: cid }],
	})
		.lean()
		.exec();
	const createdFiles = await DownloadModel.find({ author: user.cid }).lean().exec();
	const events = await EventModel.findWithDeleted({
		$or: [{ createdBy: cid }, { 'positions.takenBy': cid }, { 'signups.cid': cid }],
	})
		.lean()
		.exec();
	const exams = await ExamModel.findWithDeleted({ createdBy: cid }).lean().exec();
	const examAttempts = await ExamAttemptModel.findWithDeleted({ student: cid }).lean().exec();
	const feedback = await FeedbackModel.findWithDeleted({
		$or: [{ submitter: cid }, { controllerCid: cid }],
	})
		.lean()
		.exec();
	const news = await NewsModel.findWithDeleted({ createdBy: cid }).lean().exec();
	const notifications = await NotificationModel.find({ recipient: cid }).lean().exec();
	const solos = await SoloEndorsementModel.findWithDeleted({
		$or: [{ studentCid: cid }, { instructorCid: cid }],
	})
		.lean()
		.exec();
	const trainingRequests = await TrainingRequestModel.findWithDeleted({
		$or: [{ studentCid: cid }, { instructorCid: cid }],
	})
		.lean()
		.exec();
	const trainingSessions = await TrainingSessionModel.findWithDeleted({
		$or: [{ studentCid: cid }, { instructorCid: cid }],
	})
		.select('-insNotes')
		.lean()
		.exec();

	const visitApplications = await VisitApplicationModel.findWithDeleted({ cid: cid }).lean().exec();

	const filename = `${cid}-${Date.now()}.tar.gz`;

	const pack = tar.pack();

	for await (const item of absences) {
		pack.entry(
			{
				name: path.posix.join('absences', `${item._id}.json`),
			},
			Buffer.from(JSON.stringify(item, null, 2)),
		);
	}

	for await (const item of hours) {
		pack.entry(
			{
				name: path.posix.join('controlling_sessions', `${item._id}.json`),
			},
			Buffer.from(JSON.stringify(item, null, 2)),
		);
	}

	for await (const item of createdDocuments) {
		pack.entry(
			{
				name: path.posix.join('documents', `${item._id}.json`),
			},
			Buffer.from(JSON.stringify(item, null, 2)),
		);
	}

	for await (const item of actionLog) {
		pack.entry(
			{
				name: path.posix.join('actions', `${item._id}.json`),
			},
			Buffer.from(JSON.stringify(item, null, 2)),
		);
	}

	for await (const item of createdFiles) {
		pack.entry(
			{
				name: path.posix.join('downloads', `${item._id}.json`),
			},
			Buffer.from(JSON.stringify(item, null, 2)),
		);
	}

	for await (const item of events) {
		pack.entry(
			{
				name: path.posix.join('events', `${item._id}.json`),
			},
			Buffer.from(JSON.stringify(item, null, 2)),
		);
	}

	for await (const item of exams) {
		pack.entry(
			{
				name: path.posix.join('exam', 'exams', `${item._id}.json`),
			},
			Buffer.from(JSON.stringify(item, null, 2)),
		);
	}

	for await (const item of examAttempts) {
		pack.entry(
			{
				name: path.posix.join('exam', 'attempts', `${item._id}.json`),
			},
			Buffer.from(JSON.stringify(item, null, 2)),
		);
	}

	for await (const item of feedback) {
		let exported = item;

		if (item.submitter !== cid) {
			exported = {
				...item,
				submitter: -2,
				name: 'Deleted User',
				email: 'deleted@user.invalid',
				anonymous: true,
			};
		}

		pack.entry(
			{
				name: path.posix.join('feedback', `${item._id}.json`),
			},
			Buffer.from(JSON.stringify(exported, null, 2)),
		);
	}

	for await (const item of news) {
		pack.entry(
			{
				name: path.posix.join('news', `${item._id}.json`),
			},
			Buffer.from(JSON.stringify(item, null, 2)),
		);
	}

	for await (const item of notifications) {
		pack.entry(
			{
				name: path.posix.join('notifications', `${item._id}.json`),
			},
			Buffer.from(JSON.stringify(item, null, 2)),
		);
	}

	for await (const item of solos) {
		pack.entry(
			{
				name: path.posix.join('training', 'solo_endorsements', `${item._id}.json`),
			},
			Buffer.from(JSON.stringify(item, null, 2)),
		);
	}

	for await (const item of trainingRequests) {
		pack.entry(
			{
				name: path.posix.join('training', 'requests', `${item._id}.json`),
			},
			Buffer.from(JSON.stringify(item, null, 2)),
		);
	}

	for await (const item of trainingSessions) {
		pack.entry(
			{
				name: path.posix.join('training', 'sessions', `${item._id}.json`),
			},
			Buffer.from(JSON.stringify(item, null, 2)),
		);
	}

	for await (const item of visitApplications) {
		pack.entry(
			{
				name: path.posix.join('visit_applications', `${item._id}.json`),
			},
			Buffer.from(JSON.stringify(item, null, 2)),
		);
	}

	pack.entry(
		{
			name: `user_${user!._id}.json`,
		},
		Buffer.from(JSON.stringify(user, null, 2)),
	);

	pack.finalize();

	const tarChunks: Buffer[] = [];
	// tar-stream's Pack is a streamx stream, not a node stream, so it is only
	// consumable as an async iterable.
	const packChunks = pack as unknown as AsyncIterable<Uint8Array>;
	let tarSize = 0;
	for await (const chunk of packChunks) {
		tarSize += chunk.byteLength;
		if (tarSize > MAX_ARCHIVE_BYTES) {
			throw new Error(`GDPR export exceeds the ${MAX_ARCHIVE_BYTES} byte archive limit.`);
		}
		tarChunks.push(Buffer.from(chunk));
	}

	const gzBuffer = await gzip(Buffer.concat(tarChunks));

	await sendMailAndWait({
		to: user!.email,
		subject: 'GDPR Right to Access Request Serviced',
		template: 'gdprRequest',
		context: {
			name: user!.name,
			date: new Date(),
		},
		attachments: [{ filename, content: gzBuffer }],
	});

	await DossierModel.create({
		affected: -1,
		by: cid,
		action: "%b generated a copy of their data under GDPR's Right to Access.",
		actionType: ACTION_TYPE.REQUEST_GDPR_DATA,
	});
}

function gzip(buffer: Buffer): Promise<Buffer> {
	return new Promise((resolve, reject) => {
		zlib.gzip(buffer, { level: 9 }, (err, result) => {
			if (err) {
				reject(err);
			} else {
				resolve(result);
			}
		});
	});
}

router.delete(
	'/:cid',
	getUser,
	isManagement,
	async (req: Request, res: Response, next: NextFunction) => {
		try {
			const authUser = requireUser(req);
			if (
				!req.params['cid'] ||
				req.params['cid'] === undefined ||
				isNaN(Number(req.params['cid'])) ||
				+req.params['cid'] < 1
			) {
				throwBadRequestException('Invalid CID');
			}

			const user = await UserModel.findOneWithDeleted({ cid: req.params['cid'] }).exec();
			if (!user) {
				throwNotFoundException('User Not Found');
			}

			await AbsenceModel.deleteMany({ controller: user.cid }).exec();

			await AtcOnlineModel.deleteMany({ cid: user.cid }).exec();

			await AtisOnlineModel.deleteMany({ cid: user.cid }).exec();

			await ControllerHoursModel.deleteMany({ cid: user.cid }).exec();

			await DocumentModel.updateMany({ author: user.cid }, { $set: { author: -2 } }).exec();

			await DossierModel.deleteMany({ affected: user.cid }).exec();
			await DossierModel.updateMany({ by: user.cid }, { $set: { by: -2 } }).exec();

			await DownloadModel.updateMany({ author: user.cid }, { $set: { author: -2 } }).exec();

			await EventModel.updateManyWithDeleted(
				{ createdBy: user.cid },
				{ $set: { createdBy: -2 } },
			).exec();
			await EventModel.updateManyWithDeleted(
				{ 'signups.cid': user.cid },
				{
					$pull: {
						signups: {
							cid: user.cid,
						},
					},
				},
			).exec();
			await EventModel.updateManyWithDeleted(
				{ 'positions.takenBy': user.cid },
				{
					$set: {
						// Target all array elements matching the filter 'pos'
						'positions.$[pos].takenBy': -2,
					},
				},
				{
					// The filter 'pos' will match any element in 'positions'
					// where the 'takenBy' field equals the oldCid.
					arrayFilters: [{ 'pos.takenBy': user.cid }],
				},
			).exec();

			await ExamModel.updateManyWithDeleted(
				{ createdBy: user.cid },
				{ $set: { createdBy: -2 } },
			).exec();

			await ExamAttemptModel.deleteMany({ student: user.cid }).exec();

			// Feedback *about* the erased user is destroyed outright (hard delete) per the erasure request.
			await FeedbackModel.deleteMany({ controllerCid: user.cid }).exec();
			// Feedback the user *submitted* is retained but stripped of every identifying field, not just the CID.
			await FeedbackModel.updateManyWithDeleted(
				{ submitter: user.cid },
				{
					$set: {
						submitter: -2,
						name: 'Deleted User',
						email: 'deleted@user.invalid',
						anonymous: true,
					},
				},
			).exec();
			await FeedbackModel.updateManyWithDeleted(
				{ reviewerCid: user.cid },
				{ $set: { reviewerCid: -2 } },
			).exec();

			await NewsModel.updateManyWithDeleted(
				{ createdBy: user.cid },
				{ $set: { createdBy: -2 } },
			).exec();

			await NotificationModel.deleteMany({ recipient: user.cid }).exec();

			await PilotOnlineModel.deleteMany({ cid: user.cid }).exec();

			await SoloEndorsementModel.deleteMany({ studentCid: user.cid }).exec();
			await SoloEndorsementModel.updateManyWithDeleted(
				{ instructorCid: user.cid },
				{ $set: { instructorCid: -2 } },
			).exec();

			await TrainingRequestModel.deleteMany({ studentCid: user.cid }).exec();
			await TrainingRequestModel.updateManyWithDeleted(
				{ instructorCid: user.cid },
				{ $set: { instructorCid: -2 } },
			).exec();

			await TrainingSessionModel.deleteMany({ $or: [{ studentCid: user.cid }] }).exec();
			await TrainingSessionModel.updateManyWithDeleted(
				{ instructorCid: user.cid },
				{ $set: { instructorCid: -2 } },
			).exec();

			// -1 is the waitlist's "unassigned" sentinel; do not point entries at a former user.
			await TrainingWaitlistModel.deleteMany({ studentCid: user.cid }).exec();
			await TrainingWaitlistModel.updateMany(
				{ instructorCid: user.cid },
				{ $set: { instructorCid: -1, assignedDate: null } },
			).exec();

			const staffingRequests = await StaffingRequestModel.findWithDeleted({ email: user.email })
				.select('_id accepted')
				.lean()
				.exec();

			for (const request of staffingRequests) {
				await releaseStaffingRequestSlot(request._id.toString());
			}

			await releaseStaffingSlotsForCid(user.cid);

			await StaffingRequestModel.deleteMany({ email: user.email, accepted: false }).exec();
			await StaffingRequestModel.updateManyWithDeleted(
				{ email: user.email },
				{ $set: { name: 'Deleted User', email: 'deleted@user.invalid' } },
			).exec();

			await VisitApplicationModel.deleteMany({ cid: user.cid }).exec();

			await UserModel.findByIdAndDelete(user._id).exec();

			await DossierModel.create({
				affected: -1,
				by: authUser.cid,
				action: `%b completed a Right to Erasure request for ${req.params['cid']}`,
				actionType: ACTION_TYPE.ERASE_USER_DATA,
			});

			// Full cache reset due to GDPR request.
			await clearCacheKeys().catch((err) => {
				console.error('GDPR erasure cache clear failed', { cid: req.params['cid'], err });
			});

			return res.sendStatus(status.NO_CONTENT);
		} catch (e) {
			return next(e);
		}
	},
);

export default router;
