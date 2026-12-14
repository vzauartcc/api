import { type AxiosResponse } from 'axios';
import {
	throwBadRequestException,
	throwInternalServerErrorException,
} from '../../helpers/errors.js';
import { clearCacheKey, clearCachePrefix } from '../../helpers/redis.js';
import { vatusaApi } from '../../helpers/vatusa.js';
import { RoleModel, type IRole } from '../../models/role.js';
import { UserModel, type ICertificationDate, type IUser } from '../../models/user.js';

const ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ';

export async function checkOI(user: IUser): Promise<string | null> {
	try {
		if (!user) return null;

		const oi = await UserModel.find({ deletedAt: null, member: true })
			.select('oi cid')
			.lean()
			.cache('5 minutes', 'operating-initials-cid')
			.exec();

		if (user.oi) {
			// OIs are only in the database once
			if (oi.filter((o) => o.oi === user.oi).length === 0) {
				return user.oi;
			} else {
				// OIs are matched to the user
				if (oi.some((u) => u.oi === user.oi && u.cid === user.cid)) {
					return user.oi;
				}
			}
		}

		const assignedOi = generateOperatingInitials(
			user.fname,
			user.lname,
			oi.map((oi) => oi.oi || '').filter((oi) => oi !== ''),
		);

		await clearCacheKey('operating-initials-cid');
		return assignedOi;
	} catch (e) {
		throwInternalServerErrorException(`${e}`);
	}
}

const MAX_OI_ATTEMPTS = 3;

export function isDuplicateOiError(e: unknown): boolean {
	if (typeof e !== 'object' || e === null) return false;

	const { code, keyPattern } = e as { code?: number; keyPattern?: Record<string, unknown> };

	return code === 11000 && !!keyPattern && Object.hasOwn(keyPattern, 'oi');
}

export async function createWithUniqueOi<T>(
	user: Pick<IUser, 'fname' | 'lname'>,
	create: (oi: string) => Promise<T>,
): Promise<T> {
	for (let attempt = 1; ; attempt++) {
		const oi = await checkOI({ ...user, oi: '' } as IUser);
		if (!oi) {
			throwInternalServerErrorException('Unable to generate operating initials');
		}

		try {
			return await create(oi);
		} catch (e) {
			if (!isDuplicateOiError(e) || attempt >= MAX_OI_ATTEMPTS) throw e;
			await clearCacheKey('operating-initials-cid');
		}
	}
}

export async function saveWithUniqueOi(
	user: IUser,
	save: () => Promise<unknown>,
): Promise<void> {
	for (let attempt = 1; ; attempt++) {
		try {
			await save();
			return;
		} catch (e) {
			if (!isDuplicateOiError(e) || attempt >= MAX_OI_ATTEMPTS) throw e;

			user.oi = '';
			await clearCacheKey('operating-initials-cid');
			const oi = await checkOI(user);
			if (!oi) {
				throwInternalServerErrorException('Unable to generate operating initials');
			}
			user.oi = oi;
		}
	}
}

export function generateOperatingInitials(
	fname: string,
	lname: string,
	usedOi: string[],
): string | null {
	const used = new Set(usedOi);
	const MAX_TRIES = 10;

	// First initial Last initial
	const firstLast = `${fname.charAt(0).toUpperCase()}${lname.charAt(0).toUpperCase()}`;

	if (!used.has(firstLast)) {
		return firstLast;
	}

	// Last initial First initial
	const lastFirst = `${lname.charAt(0).toUpperCase()}${fname.charAt(0).toUpperCase()}`;

	if (!used.has(lastFirst)) {
		return lastFirst;
	}

	// Combine first name and last name, start looking for any available OIs.
	const chars = `${lname.toUpperCase()}${fname.toUpperCase()}`;

	for (let tries = 0; tries < MAX_TRIES; tries++) {
		const operatingInitials = random(chars, 2);
		if (!used.has(operatingInitials)) {
			return operatingInitials;
		}
	}

	// Pick any available two letters in the alphabet to find available OIs.
	for (let tries = 0; tries < MAX_TRIES; tries++) {
		const operatingInitials = random(ALPHABET, 2);
		if (!used.has(operatingInitials)) {
			return operatingInitials;
		}
	}

	// Deterministic sweep of the full two-letter space, so we only give up when
	// every possible operating initials pair is genuinely taken.
	for (const first of ALPHABET) {
		for (const second of ALPHABET) {
			const operatingInitials = `${first}${second}`;
			if (!used.has(operatingInitials)) {
				return operatingInitials;
			}
		}
	}

	// No OI available. Callers must fail loudly rather than reuse an existing OI.
	return null;
}

const random = (str: string, len: number) => {
	let ret = '';
	for (let i = 0; i < len; i++) {
		ret = `${ret}${str.charAt(Math.floor(Math.random() * str.length))}`;
	}
	return ret;
};

// Additive by design: certs are granted on rating change but never revoked.
// Controllers are not demoted and GND/TWR/APP are never removed.
export function grantCerts(
	rating: number,
	certificationDate: ICertificationDate[],
): ICertificationDate[] {
	let certCodes = [...certificationDate.map((cert) => cert.code)];
	if (rating >= 2) {
		certCodes.push('gnd');
	}
	if (rating >= 3) {
		certCodes.push('twr');
	}
	if (rating >= 4) {
		certCodes.push('app');
	}

	// Remove duplicates
	certCodes = certCodes.filter((value, index, self) => {
		return self.indexOf(value) === index;
	});

	// Handle certifications (certCodes and certificationDate)
	const existingCertMap = new Map(certificationDate.map((cert) => [cert.code, cert]));
	const updatedCertificationDate = [];

	for (const code of certCodes) {
		if (existingCertMap.has(code)) {
			// Keep the existing gainedDate if certification already exists
			updatedCertificationDate.push({
				code,
				gainedDate: existingCertMap.get(code)!.gainedDate,
			});
		} else {
			// If it's a new certification, add with today's date
			updatedCertificationDate.push({
				code,
				gainedDate: new Date(), // Assign current date as gainedDate
			});
		}
	}

	return updatedCertificationDate;
}

export async function clearUserCache(id: number) {
	await clearCachePrefix('user');
	await clearCacheKey('staff-users');
	await clearCacheKey('discord-users');
	await clearCacheKey(`auth-${id}`);
	await clearCachePrefix('stats');
}

export type RoleRecord = Pick<
	IRole,
	'code' | 'order' | 'name' | 'class' | 'description' | 'grantedBy'
>;

export async function getRoles(): Promise<RoleRecord[]> {
	return RoleModel.find().sort({ order: 'asc' }).lean().cache('10 minutes', 'roles').exec();
}

export function sanitizeRoleCodes(input: unknown, roles: RoleRecord[]): string[] {
	if (!Array.isArray(input)) {
		throwBadRequestException('Roles must be an array');
	}

	const known = new Set(roles.map((role) => role.code));
	const codes: string[] = [];

	for (const code of input) {
		if (typeof code !== 'string' || !known.has(code)) {
			throwBadRequestException(`Unknown role: ${code}`);
		}

		if (!codes.includes(code)) {
			codes.push(code);
		}
	}

	return codes;
}

// Management may assign any role. Everyone else may only assign or remove roles
// that list one of their own role codes in `grantedBy`.
export async function assignableRoleCodes(
	caller: IUser,
	knownRoles?: RoleRecord[],
): Promise<Set<string>> {
	const roles = knownRoles ?? (await getRoles());

	if (caller.isManagement) {
		return new Set(roles.map((role) => role.code));
	}

	const held = new Set(caller.roleCodes ?? []);

	return new Set(
		roles
			.filter((role) => (role.grantedBy ?? []).some((grantedBy) => held.has(grantedBy)))
			.map((role) => role.code),
	);
}

interface IVatusaHistoryResponse {
	data: IVatusaHistory[];
	testing: boolean;
}

interface IVatusaHistory {
	id: number;
	cid: number;
	to: string;
	from: string;
	reason: string;
	status: number;
	actiontext: string;
	actionby: number; // CID or 0 for system
	created_at: Date;
	updated_at: Date;
}

export async function syncUserHistory(cid: number) {
	const user = await UserModel.findOne({ cid }).exec();
	if (!user) return;

	try {
		const { data }: AxiosResponse<IVatusaHistoryResponse> = await vatusaApi.get(
			`user/${cid}/transfer/history`,
		);

		const history = buildHistory(data.data);

		history.forEach((h) => {
			if (user.history.find((existing) => existing.start.getTime() === h.start.getTime())) {
				return;
			} else {
				user.history.push(h);
			}
		});

		// Ensure history is chronological
		user.history.sort((a, b) => {
			return a.end.getTime() - b.end.getTime();
		});

		await user.save();
	} catch (e) {
		if (e instanceof Error && e.name !== 'TimeoutError') {
			console.error(e);
		}
	}
}

function buildHistory(transfers: IVatusaHistory[]) {
	const history = [];
	let joinDate = null;

	for (const transfer of transfers.reverse()) {
		if (transfer.status !== 1) continue;

		if (transfer.to === 'ZAU') {
			joinDate = new Date(transfer.updated_at);
		} else {
			// Assuming transferred out
			if (joinDate !== null) {
				history.push({
					start: joinDate,
					end: new Date(transfer.updated_at),
					reason:
						typeof transfer.reason === 'string'
							? transfer.reason.includes('reason in log below only')
								? transfer.actiontext
								: transfer.reason
							: transfer.actiontext,
				});
				joinDate = null;
			}
		}
	}

	return history;
}
