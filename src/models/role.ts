import { Document, model, Schema } from 'mongoose';

export interface IRole extends Document {
	code: string;
	order: number;
	name: string;
	class: string;
	description: string;
	// Role codes whose holders may assign or remove this role. Management
	// (atm/datm) bypasses this list entirely.
	grantedBy: string[];
}

const RoleSchema = new Schema<IRole>({
	code: { type: String, required: true, unique: true },
	order: { type: Number, required: true },
	name: { type: String, required: true },
	class: { type: String, required: true, index: true },
	description: { type: String, required: true },
	grantedBy: { type: [String], required: true, default: [] },
});

export const RoleModel = model<IRole>('Role', RoleSchema);
