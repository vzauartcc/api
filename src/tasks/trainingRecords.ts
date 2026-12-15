import type { HydratedDocument } from 'mongoose';
import { stringSimilarity } from 'string-similarity-js';
import { sanitizeInput, stripTags } from '../helpers/html.js';
import { clearCachePrefix } from '../helpers/redis.js';
import { vatusaApi } from '../helpers/vatusa.js';
import { TrainingSessionModel, type ITrainingSession } from '../models/trainingSession.js';

interface IVatusaResponse {
	data: IVatusaTrainingRecords[];
	testing: boolean;
}

// Only required fields from data
interface IVatusaTrainingRecords {
	id: number;
	student_id: number;
	instructor_id: number;
	session_date: string;
	facility_id: string;
	position: string;
	duration: string; // HH:MM:SS
	movements: number | null;
	score: number;
	notes: string;
	location: number;
	ots_status: number;
	created_at: Date;
}

interface IVatusaTrainingRecord extends IVatusaTrainingRecords {
	startTime: Date;
	endTime: Date;
}

type TrainingSessionDocument = HydratedDocument<ITrainingSession>;

const NOTES_SIMILARITY_THRESHOLD = 0.9;

function notesMatch(a?: string | null, b?: string | null): boolean {
	const left = stripTags(a ?? '');
	const right = stripTags(b ?? '');

	if (left === right) return true;

	return stringSimilarity(left, right) >= NOTES_SIMILARITY_THRESHOLD;
}

function tupleKey(studentCid: number, instructorCid: number, startMs: number): string {
	return `${studentCid}:${instructorCid}:${startMs}`;
}

function normalizeRecord(record: IVatusaTrainingRecords): IVatusaTrainingRecord | null {
	const startTime = new Date(record.session_date + '+00:00');
	const [hours, minutes, seconds] = record.duration.split(':').map(Number);

	if (
		!Number.isFinite(startTime.getTime()) ||
		![hours, minutes, seconds].every((part) => Number.isFinite(part))
	) {
		console.warn(
			`Skipping VATUSA training record ${record.id}: invalid session_date or duration "${record.session_date}" / "${record.duration}".`,
		);
		return null;
	}

	const endTime = new Date(
		startTime.getTime() + hours! * 3_600_000 + minutes! * 60_000 + seconds! * 1_000,
	);

	return { ...record, startTime, endTime };
}

function applyVatusaRecord(
	session: TrainingSessionDocument,
	record: IVatusaTrainingRecord,
): boolean {
	let changed = false;

	if (!notesMatch(record.notes, session.studentNotes)) {
		session.studentNotes = sanitizeInput(record.notes);
		changed = true;
	}

	if (session.progress !== record.score) {
		session.progress = record.score;
		changed = true;
	}

	if (session.movements !== (record.movements ?? 0)) {
		session.movements = record.movements ?? 0;
		changed = true;
	}

	if (session.location !== record.location) {
		session.location = record.location;
		changed = true;
	}

	if (session.position !== record.position) {
		session.position = record.position;
		changed = true;
	}

	if (session.startTime?.getTime() !== record.startTime.getTime()) {
		session.startTime = record.startTime;
		changed = true;
	}

	if (session.endTime?.getTime() !== record.endTime.getTime()) {
		session.endTime = record.endTime;
		changed = true;
	}

	if (session.ots !== record.ots_status) {
		session.ots = record.ots_status;
		changed = true;
	}

	if (session.duration !== record.duration.slice(0, -3)) {
		session.duration = record.duration.slice(0, -3);
		changed = true;
	}

	return changed;
}

export async function syncVatusaTrainingRecords() {
	if (!process.env['VATUSA_API_KEY']) {
		console.warn('Skipping VATUSA Training Records sync: VATUSA_API_KEY is not set.');
		return;
	}

	try {
		const [linkedRecords, unlinkedRecords] = await Promise.all([
			TrainingSessionModel.findWithDeleted({
				vatusaId: { $exists: true, $nin: [null, 0] },
			}).exec(),
			TrainingSessionModel.find({
				$or: [
					{ vatusaId: { $exists: false } },
					{ vatusaId: null },
					{ vatusaId: 0 },
				],
			}).exec(),
		]);
		const zauRecords = [...linkedRecords, ...unlinkedRecords];

		if (!zauRecords || zauRecords.length === 0) {
			console.log('No ZAU training sessions found, skipping sync.');
			return;
		}

		const byVatusaId = new Map<number, TrainingSessionDocument>();
		const byTuple = new Map<string, TrainingSessionDocument>();

		for (const record of zauRecords) {
			if (record.vatusaId) {
				byVatusaId.set(record.vatusaId, record);
			}

			const key = tupleKey(record.studentCid, record.instructorCid, record.startTime.getTime());
			const existing = byTuple.get(key);

			if (!existing || (existing.vatusaId && !record.vatusaId)) {
				byTuple.set(key, record);
			}
		}

		const { data: vData } = await vatusaApi.get('/facility/zau/training/records');

		if (!vData) return;

		const vatusaData = ((vData as IVatusaResponse).data ?? [])
			.filter((z) => z.facility_id === 'ZAU')
			.map(normalizeRecord)
			.filter((record): record is IVatusaTrainingRecord => record !== null);

		if (vatusaData.length === 0) {
			console.log('No VATUSA training sessions found, skipping sync.');
			return;
		}

		const vatusaByTuple = new Map<string, IVatusaTrainingRecord[]>();

		for (const record of vatusaData) {
			const key = tupleKey(record.student_id, record.instructor_id, record.startTime.getTime());
			const group = vatusaByTuple.get(key);

			if (group) group.push(record);
			else vatusaByTuple.set(key, [record]);
		}

		let syncedCount = 0;
		let addedCount = 0;
		let updatedCount = 0;
		let changed = false;

		for (const session of zauRecords) {
			if (session.vatusaId) continue;

			const key = tupleKey(session.studentCid, session.instructorCid, session.startTime.getTime());
			const candidates = (vatusaByTuple.get(key) ?? []).filter((record) =>
				notesMatch(record.notes, session.studentNotes),
			);

			if (candidates.length !== 1) continue;

			const match = candidates[0]!;
			session.vatusaId = match.id;
			session.submitted = true;
			await session.save();
			byVatusaId.set(match.id, session);
			syncedCount++;
			changed = true;
		}

		for (const record of vatusaData) {
			const matched = byVatusaId.get(record.id);

			if (!matched) {
				const key = tupleKey(record.student_id, record.instructor_id, record.startTime.getTime());
				const existing = byTuple.get(key);

				if (existing && !existing.vatusaId) {
					existing.vatusaId = record.id;
					existing.submitted = true;
					await existing.save();
					byVatusaId.set(record.id, existing);
					syncedCount++;
					changed = true;
					continue;
				}

				const created = await TrainingSessionModel.create({
					studentCid: record.student_id,
					instructorCid: record.instructor_id,
					milestoneCode: 'UNKNOWN',
					position: record.position,
					startTime: record.startTime,
					endTime: record.endTime,
					progress: record.score,
					duration: record.duration.slice(0, -3),
					movements: record.movements ?? 0,
					location: record.location,
					ots: record.ots_status,
					studentNotes: sanitizeInput(record.notes),
					submitted: true,
					submittedAt: record.created_at ? new Date(record.created_at) : new Date(),
					vatusaId: record.id,
				});

				byVatusaId.set(record.id, created);
				byTuple.set(key, created);
				addedCount++;
				changed = true;
				continue;
			}

			if (applyVatusaRecord(matched, record)) {
				await matched.save();
				updatedCount++;
				changed = true;
			}
		}

		if (changed) {
			await clearCachePrefix('session');
			await clearCachePrefix('user-sessions');
			await clearCachePrefix('stats');
		}

		console.log(`Synced ${syncedCount} training records from VATUSA.`);
		console.log(`Added ${addedCount} new training records from VATUSA.`);
		console.log(`Updated ${updatedCount} training sessions with VATUSA's data.`);
	} catch (err) {
		console.log('Error syncing VATUSA Training Records', err);
	}
}
