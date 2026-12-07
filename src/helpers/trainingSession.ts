import { throwBadRequestException } from './errors.js';

export const FIFTEEN_MINUTES = 15 * 60 * 1000;

export const SUBMIT_EDIT_WINDOW_MS = 24 * 60 * 60 * 1000;

export const OTS_STATUSES = [0, 1, 2, 3] as const;

export const OTS_LOCKED_STATUSES = [1, 2] as const;

export function isOtsLocked(ots?: number | null): boolean {
	if (ots === undefined || ots === null) return false;

	return (OTS_LOCKED_STATUSES as readonly number[]).includes(ots);
}

export interface ISessionTiming {
	start: Date;
	end: Date;
	duration: string;
}

export function parseDate(value: unknown, field: string): Date {
	const date = value instanceof Date ? value : new Date(value as string | number);
	if (Number.isNaN(date.getTime())) {
		throwBadRequestException(`Invalid ${field}`);
	}

	return date;
}

export function roundToFifteenMinutes(date: Date): Date {
	const rounded = Math.round(date.getTime() / FIFTEEN_MINUTES) * FIFTEEN_MINUTES;
	const ms =
		rounded > Date.now() ? Math.floor(date.getTime() / FIFTEEN_MINUTES) * FIFTEEN_MINUTES : rounded;

	return new Date(ms);
}

export function formatDuration(start: Date, end: Date): string {
	const delta = Math.abs(end.getTime() - start.getTime()) / 1000;
	const hours = Math.floor(delta / 3600);
	const minutes = Math.floor(delta / 60) % 60;

	return `${('00' + hours).slice(-2)}:${('00' + minutes).slice(-2)}`;
}

export function parseSessionTiming(body: Record<string, unknown>): ISessionTiming {
	const start = roundToFifteenMinutes(parseDate(body['startTime'], 'start time'));
	const end = roundToFifteenMinutes(parseDate(body['endTime'], 'end time'));

	if (start.getTime() >= end.getTime()) {
		throwBadRequestException('Start time must be before End time');
	}

	const now = Date.now();

	if (start.getTime() > now) {
		throwBadRequestException('Start Time must not be in the future');
	}

	if (end.getTime() > now + 30 * 60 * 1000) {
		throwBadRequestException('End time must not be in the future');
	}

	return { start, end, duration: formatDuration(start, end) };
}
