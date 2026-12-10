import { model, Schema, type Document, type PopulatedDoc } from 'mongoose';
import type { SoftDeleteDocument, SoftDeleteModel } from 'mongoose-delete';
import MongooseDelete from 'mongoose-delete';
import type { ITimestamps } from './timestamps.js';
import type { ITrainingRequestMilestone } from './trainingMilestone.js';
import type { IUser } from './user.js';

interface ITrainingRequest extends SoftDeleteDocument, ITimestamps {
	studentCid: number;
	instructorCid?: number;
	startTime: Date;
	endTime: Date;
	milestoneCode: string;
	remarks?: string;

	// Virutals
	milestone?: PopulatedDoc<ITrainingRequestMilestone & Document>;
	student?: PopulatedDoc<IUser & ITimestamps & Document>;
	instructor?: PopulatedDoc<IUser & ITimestamps & Document>;
}

const TrainingRequestSchema = new Schema<ITrainingRequest>(
	{
		studentCid: { type: Number, required: true, ref: 'User', index: true },
		instructorCid: { type: Number, ref: 'User', index: true },
		startTime: { type: Date, required: true },
		endTime: { type: Date, required: true },
		milestoneCode: { type: String, required: true, ref: 'TrainingMilestone', index: true },
		remarks: { type: String, default: '' },
	},
	{ collection: 'trainingRequests', timestamps: true },
);

TrainingRequestSchema.index({ instructorCid: 1, startTime: 1 });
TrainingRequestSchema.index(
	{ studentCid: 1 },
	{ unique: true, partialFilterExpression: { instructorCid: null, deleted: false } },
);

TrainingRequestSchema.pre('validate', function (next) {
	if (this.startTime && this.endTime && this.endTime <= this.startTime) {
		return next(new Error('End time must be greater than start time'));
	}

	next();
});

TrainingRequestSchema.plugin(MongooseDelete, {
	deletedAt: true,
	overrideMethods: 'all',
});

TrainingRequestSchema.virtual('milestone', {
	ref: 'TrainingMilestone',
	localField: 'milestoneCode',
	foreignField: 'code',
	justOne: true,
});

TrainingRequestSchema.virtual('student', {
	ref: 'User',
	localField: 'studentCid',
	foreignField: 'cid',
	justOne: true,
});

TrainingRequestSchema.virtual('instructor', {
	ref: 'User',
	localField: 'instructorCid',
	foreignField: 'cid',
	justOne: true,
});

export const TrainingRequestModel = model<ITrainingRequest, SoftDeleteModel<ITrainingRequest>>(
	'TrainingRequest',
	TrainingRequestSchema,
);
