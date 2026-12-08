import type { Request } from 'express';
import { isValidObjectId } from 'mongoose';
import { throwBadRequestException } from './errors.js';

export interface PaginationDefaults {
	page: number;
	limit: number;
}

const MAX_LIMIT = 100;

function parseInteger(value: unknown, fallback: number): number {
	if (value === undefined || value === null || value === '') return fallback;

	const parsed = Math.trunc(Number(value));

	return Number.isFinite(parsed) ? parsed : fallback;
}

export function parsePagination(
	query: Request['query'],
	defaults: PaginationDefaults = { page: 1, limit: 20 },
): { page: number; limit: number } {
	const page = Math.max(1, parseInteger(query['page'], defaults.page));
	const limit = Math.min(MAX_LIMIT, Math.max(1, parseInteger(query['limit'], defaults.limit)));

	return { page, limit };
}

export function requireObjectId(value: unknown, label = 'ID'): string {
	if (typeof value !== 'string' || !isValidObjectId(value)) {
		throwBadRequestException(`${label} is invalid`);
	}

	return value;
}

export function requireCid(value: unknown, label = 'CID'): number {
	const cid = Number(value);

	if (!Number.isInteger(cid) || cid < 1) {
		throwBadRequestException(`${label} must be a positive integer`);
	}

	return cid;
}

export function boundedInt(
	value: unknown,
	min: number,
	max: number,
	fallback: number,
	label = 'Value',
): number {
	if (value === undefined || value === null || value === '') return fallback;

	const parsed = Number(value);

	if (!Number.isInteger(parsed) || parsed < min || parsed > max) {
		throwBadRequestException(`${label} must be an integer between ${min} and ${max}`);
	}

	return parsed;
}

export function parseDate(value: unknown, label: string): Date {
	if (value === undefined || value === null || value === '') {
		throwBadRequestException(`Invalid ${label}`);
	}

	const date = value instanceof Date ? value : new Date(value as string | number);

	if (Number.isNaN(date.getTime())) {
		throwBadRequestException(`Invalid ${label}`);
	}

	return date;
}
