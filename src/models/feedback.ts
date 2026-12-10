import { model, Schema } from 'mongoose';
import type { SoftDeleteDocument, SoftDeleteModel } from 'mongoose-delete';
import MongooseDelete from 'mongoose-delete';
import type { ITimestamps } from './timestamps.js';
import type { IUser } from './user.js';

interface IFeedback extends SoftDeleteDocument, ITimestamps {
	name: string;
	email: string;
	submitter: number;
	controllerCid: number;
	rating: number;
	position: string;
	comments: string;
	anonymous: boolean;
	approved: boolean;
	reviewerCid?: number;

	// Virtuals
	controller?: IUser;
	reviewer?: IUser;
}

const FeedbackSchema = new Schema<IFeedback>(
	{
		name: { type: String, required: true },
		email: { type: String, required: true },
		// Retained for staff accountability; not exposed by GET /feedback/own.
		submitter: { type: Number, required: true },
		controllerCid: { type: Number, required: true, ref: 'User', index: true },
		rating: { type: Number, required: true },
		position: { type: String, required: true },
		comments: { type: String, required: true },
		anonymous: { type: Boolean, default: false, required: true },
		approved: { type: Boolean, default: false, required: true },
		reviewerCid: { type: Number, ref: 'User' },
	},
	{ collection: 'feedback', timestamps: true },
);

FeedbackSchema.index({ submitter: 1, createdAt: -1 });

FeedbackSchema.plugin(MongooseDelete, {
	deletedAt: true,
	overrideMethods: 'all',
});

FeedbackSchema.virtual('controller', {
	ref: 'User',
	localField: 'controllerCid',
	foreignField: 'cid',
	justOne: true,
});

FeedbackSchema.virtual('reviewer', {
	ref: 'User',
	localField: 'reviewerCid',
	foreignField: 'cid',
	justOne: true,
});

export const FeedbackModel = model<IFeedback, SoftDeleteModel<IFeedback>>(
	'feedback',
	FeedbackSchema,
);
