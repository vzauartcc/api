import { model, Schema } from 'mongoose';
import MongooseDelete, { type SoftDeleteDocument, type SoftDeleteModel } from 'mongoose-delete';
import type { ITimestamps } from './timestamps.js';

export interface IStaffingRequest extends SoftDeleteDocument, ITimestamps {
	cid?: number;
	vaName: string;
	name: string;
	email: string;
	date: Date;
	pilots: number;
	route: string;
	description?: string;
	accepted: boolean;
	acceptedAt?: Date;
}

const StaffingRequestSchema = new Schema<IStaffingRequest>(
	{
		cid: { type: Number, index: true },
		vaName: { type: String, required: true, maxlength: 100 },
		name: { type: String, required: true, maxlength: 200 },
		email: { type: String, required: true, maxlength: 320 },
		date: { type: Date, required: true },
		pilots: { type: Number, required: true, min: 1, max: 1000 },
		route: { type: String, required: true, maxlength: 200 },
		description: { type: String, maxlength: 5000 },
		accepted: { type: Boolean, default: false, required: true },
		acceptedAt: { type: Date, select: false },
	},
	{ timestamps: true, collection: 'staffingRequests' },
);

StaffingRequestSchema.plugin(MongooseDelete, {
	deletedAt: true,
	overrideMethods: 'all',
});

export const StaffingRequestModel = model<IStaffingRequest, SoftDeleteModel<IStaffingRequest>>(
	'StaffingRequest',
	StaffingRequestSchema,
);
