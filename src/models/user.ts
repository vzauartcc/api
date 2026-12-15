import { model, Schema } from 'mongoose';
import type { SoftDeleteDocument, SoftDeleteModel } from 'mongoose-delete';
import MongooseDelete from 'mongoose-delete';
import mongooseLeanVirtuals from 'mongoose-lean-virtuals';
import zau from '../helpers/zau.js';
import type { IAbsence } from './absence.js';
import * as Certification from './certification.js';
import type { IRole } from './role.js';
import type { ITimestamps } from './timestamps.js';

export interface ICertificationDate {
	code: string;
	gainedDate: Date;
}

export interface IUserHistory {
	start: Date;
	end: Date;
	reason: string;
}

export interface IUser extends SoftDeleteDocument, ITimestamps {
	cid: number;
	fname: string;
	lname: string;
	email: string;
	rating: number;
	oi?: string | null;
	broadcast: boolean;
	member: boolean;
	vis: boolean;
	homeFacility?: string;
	bio: string;
	joinDate?: Date | null;
	removalDate?: Date | null;
	prefName: boolean;
	discordInfo?: {
		clientId: string;
		accessToken: string;
		refreshToken: string;
		tokenType: string;
		expires: Date;
	};
	discord?: string;
	idsToken?: string;
	certCodes: string[];
	certificationDate: ICertificationDate[];
	roleCodes: string[];
	trainingMilestones: [];
	history: IUserHistory[];
	lastGdprRequest?: Date | null;

	// Virtual Properties
	name: string;
	isMember: boolean;
	isManagement: boolean;
	isSeniorStaff: boolean;
	isStaff: boolean;
	isInstructor: boolean;
	isTrainingStaff: boolean;
	isInstructorAssistant: boolean;
	isEventsTeam: boolean;
	isFacilityTeam: boolean;
	ratingShort: string;
	ratingLong: string;
	certCodesList: string[];

	roles: IRole;
	certifications: Certification.ICertification[];
	absence: IAbsence[];
}

const CertificationDateSchema = new Schema<ICertificationDate>(
	{
		code: { type: String, required: true },
		gainedDate: { type: Date, required: true },
	},
	{ _id: false },
);

const UserHistorySchema = new Schema<IUserHistory>(
	{
		start: { type: Date, required: true },
		end: { type: Date, required: true },
		reason: { type: String, required: true },
	},
	{
		_id: false,
	},
);

const DiscordInfoSchema = new Schema(
	{
		clientId: { type: String },
		accessToken: { type: String },
		refreshToken: { type: String },
		tokenType: { type: String },
		expires: { type: Date },
	},
	{ _id: false },
);

const UserSchema = new Schema<IUser>(
	{
		cid: { type: Number, required: true, unique: true },
		fname: { type: String, required: true },
		lname: { type: String, required: true },
		email: { type: String, required: true },
		rating: { type: Number, required: true },
		oi: { type: String },
		broadcast: { type: Boolean, required: true },
		member: { type: Boolean, required: true },
		vis: { type: Boolean, required: true },
		homeFacility: { type: String },
		joinDate: { type: Date },
		removalDate: { type: Date },
		prefName: { type: Boolean, default: false, required: true },
		discordInfo: { type: DiscordInfoSchema, select: false },
		discord: { type: String },
		idsToken: { type: String, select: false },
		certCodes: [{ type: String, required: true }],
		certificationDate: { type: [CertificationDateSchema], required: true, default: [] },
		roleCodes: [{ type: String, required: true }],
		trainingMilestones: {
			type: [
				{
					type: Schema.Types.ObjectId,
					ref: 'TrainingMilestone',
				},
			],
			required: true,
			default: [],
		},
		history: { type: [UserHistorySchema], default: [] },
		lastGdprRequest: { type: Date },
	},
	{
		timestamps: true,
	},
);

UserSchema.plugin(MongooseDelete, {
	deletedAt: true,
	overrideMethods: 'all',
});

UserSchema.index(
	{ oi: 1 },
	{
		unique: true,
		partialFilterExpression: { member: true, oi: { $gt: '' } },
	},
);

UserSchema.plugin(mongooseLeanVirtuals);

UserSchema.virtual('name').get(function (this: IUser) {
	return `${this.fname} ${this.lname}`;
});

UserSchema.virtual('isMember').get(function (this: IUser) {
	return this.member === true;
});

UserSchema.virtual('isManagement').get(function (this: IUser) {
	if (!this.roleCodes) return false;

	return this.roleCodes.some((r) => ['atm', 'datm'].includes(r));
});

UserSchema.virtual('isSeniorStaff').get(function (this: IUser) {
	if (!this.roleCodes) return false;

	return this.roleCodes.some((r) => ['atm', 'datm', 'ta'].includes(r));
});

UserSchema.virtual('isStaff').get(function (this: IUser) {
	if (!this.roleCodes) return false;

	return this.roleCodes.some((r) => ['atm', 'datm', 'ta', 'ec', 'fe', 'wm'].includes(r));
});

UserSchema.virtual('isInstructor').get(function (this: IUser) {
	if (!this.roleCodes) return false;

	return this.roleCodes.some((r) => ['atm', 'datm', 'ta', 'ins'].includes(r));
});

UserSchema.virtual('isTrainingStaff').get(function (this: IUser) {
	if (!this.roleCodes) return false;

	return this.roleCodes.some((r) => ['atm', 'datm', 'ta', 'ins', 'mtr', 'ia'].includes(r));
});

UserSchema.virtual('isInstructorAssistant').get(function (this: IUser) {
	if (!this.roleCodes) return false;

	return this.roleCodes.some((r) => ['atm', 'datm', 'ta', 'ia'].includes(r));
});

UserSchema.virtual('isEventsTeam').get(function (this: IUser) {
	if (!this.roleCodes) return false;

	return this.roleCodes.some((r) => ['atm', 'datm', 'ec'].includes(r));
});

UserSchema.virtual('isFacilityTeam').get(function (this: IUser) {
	if (!this.roleCodes) return false;

	return this.roleCodes.some((r) => ['atm', 'datm', 'ta', 'fe'].includes(r));
});

UserSchema.virtual('ratingShort').get(function (this: IUser) {
	return zau.ratingsShort[this.rating];
});

UserSchema.virtual('ratingLong').get(function (this: IUser) {
	return zau.ratingsLong[this.rating];
});

UserSchema.virtual('certCodesList').get(function (this: IUser) {
	return (this.certificationDate || []).map((cert) => cert.code);
});

UserSchema.virtual('roles', {
	ref: 'Role',
	localField: 'roleCodes',
	foreignField: 'code',
});

UserSchema.virtual('certifications', {
	ref: 'Certification',
	localField: 'certCodes',
	foreignField: 'code',
});

UserSchema.virtual('absence', {
	ref: 'Absence',
	localField: 'cid',
	foreignField: 'controller',
});

export const UserModel = model<IUser, SoftDeleteModel<IUser>>('User', UserSchema);
