import type { Request } from 'express';
import { throwBadRequestException } from './errors.js';

export interface PaginationDefaults {
	page: number;
	limit: number;
}

const MAX_LIMIT = 100;

export function parsePagination(
	query: Request['query'],
	defaults: PaginationDefaults = { page: 1, limit: 20 },
): { page: number; limit: number } {
	const page = Math.max(1, Math.trunc(Number(query['page'])) || defaults.page);
	const rawLimit = Math.trunc(Number(query['limit'])) || defaults.limit;
	const limit = Math.min(MAX_LIMIT, Math.max(1, rawLimit));

	return { page, limit };
}

export function requireCid(value: unknown, label = 'CID'): number {
	const cid = Number(value);

	if (!Number.isInteger(cid) || cid < 1) {
		throwBadRequestException(`${label} must be a positive integer`);
	}

	return cid;
}
