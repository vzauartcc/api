import { model, Schema, type Document, type PopulatedDoc } from 'mongoose';
import type { SoftDeleteDocument, SoftDeleteModel } from 'mongoose-delete';
import MongooseDelete from 'mongoose-delete';
import type { ITimestamps } from './timestamps.js';
import type { IUser } from './user.js';

interface IVisitApplication extends SoftDeleteDocument, ITimestamps {
	cid: number;
	fname: string;
	lname: string;
	rating: string;
	email: string;
	home?: string;
	reason: string;

	// Virtuals
	user?: PopulatedDoc<IUser & ITimestamps & Document>;
}

const VisitApplicationSchema = new Schema<IVisitApplication>(
	{
		cid: { type: Number, required: true, index: true },
		fname: { type: String, required: true },
		lname: { type: String, required: true },
		rating: { type: String },
		email: { type: String, required: true },
		home: { type: String },
		reason: { type: String },
	},
	{ collection: 'visitApplications', timestamps: true },
);

VisitApplicationSchema.index(
	{ cid: 1 },
	{ unique: true, partialFilterExpression: { deleted: false } },
);

VisitApplicationSchema.plugin(MongooseDelete, {
	deletedAt: true,
	overrideMethods: 'all',
});

VisitApplicationSchema.virtual('user', {
	ref: 'User',
	localField: 'cid',
	foreignField: 'cid',
	justOne: true,
});

export const VisitApplicationModel = model<IVisitApplication, SoftDeleteModel<IVisitApplication>>(
	'VisitApplication',
	VisitApplicationSchema,
);
