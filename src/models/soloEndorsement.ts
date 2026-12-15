import { model, Schema } from 'mongoose';
import type { SoftDeleteDocument, SoftDeleteModel } from 'mongoose-delete';
import MongooseDelete from 'mongoose-delete';
import type { ITimestamps } from './timestamps.js';
import type { IUser } from './user.js';

interface ISoloEndorsement extends SoftDeleteDocument, ITimestamps {
	studentCid: number;
	instructorCid: number;
	expires: Date;
	position: string;
	vatusaId: number;
	// Sent notification of expiring less than two days
	notified: boolean;

	// Virutals
	student?: IUser;
	instructor?: IUser;
}

const SoloEndorsementSchema = new Schema<ISoloEndorsement>(
	{
		studentCid: { type: Number, required: true, ref: 'User', index: true },
		instructorCid: { type: Number, required: true, ref: 'User' },
		expires: { type: Date, required: true },
		position: { type: String, required: true },
		vatusaId: { type: Number, required: true },
		notified: { type: Boolean },
	},
	{ collection: 'soloEndorsements', timestamps: true },
);

SoloEndorsementSchema.index(
	{ vatusaId: 1 },
	{ unique: true, partialFilterExpression: { vatusaId: { $gt: 0 } } },
);

SoloEndorsementSchema.plugin(MongooseDelete, {
	deletedAt: true,
	overrideMethods: 'all',
});

SoloEndorsementSchema.virtual('student', {
	ref: 'User',
	localField: 'studentCid',
	foreignField: 'cid',
	justOne: true,
});

SoloEndorsementSchema.virtual('instructor', {
	ref: 'User',
	localField: 'instructorCid',
	foreignField: 'cid',
	justOne: true,
});

export const SoloEndorsementModel = model<ISoloEndorsement, SoftDeleteModel<ISoloEndorsement>>(
	'SoloEndorsement',
	SoloEndorsementSchema,
);
