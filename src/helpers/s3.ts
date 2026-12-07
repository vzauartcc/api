import {
	DeleteObjectCommand,
	HeadObjectCommand,
	ListObjectsV2Command,
	PutObjectCommand,
	S3Client,
	type CompleteMultipartUploadCommandInput,
	type CreateMultipartUploadCommandInput,
	type PutObjectCommandInput,
	type UploadPartCommandInput,
} from '@aws-sdk/client-s3';
import { getSignedUrl } from '@aws-sdk/s3-request-presigner';
import type { Readable } from 'stream';

const S3_KEY_MAX_LENGTH = 255;
const S3_KEY_PATTERN = /^[A-Za-z0-9._\-/]+$/;
const FILE_NAME_MAX_LENGTH = 200;
const FORBIDDEN_FILE_NAME_PATTERN = /[\\/\x00-\x1f\x7f]/;

let client: S3Client | null = null;

function getS3Bucket() {
	return `${process.env['S3_BUCKET_NAME']}`;
}

export function isSafeFileName(fileName: unknown): fileName is string {
	return (
		typeof fileName === 'string' &&
		fileName.trim().length > 0 &&
		fileName.length <= FILE_NAME_MAX_LENGTH &&
		!FORBIDDEN_FILE_NAME_PATTERN.test(fileName) &&
		fileName !== '.' &&
		fileName !== '..'
	);
}

export function sanitizeFileName(fileName: string): string {
	const sanitized = fileName
		.normalize('NFKD')
		.replace(/[^A-Za-z0-9._-]+/g, '-')
		.replace(/^[.-]+|[.-]+$/g, '')
		.slice(0, FILE_NAME_MAX_LENGTH);

	return sanitized || 'file';
}

export function assertSafeKey(key: string, allowedPrefix: string): string {
	const prefix = allowedPrefix.endsWith('/') ? allowedPrefix : `${allowedPrefix}/`;

	if (!key.startsWith(prefix)) {
		throw new Error(`S3 key must start with "${prefix}"`);
	}
	if (key.length > S3_KEY_MAX_LENGTH) {
		throw new Error('S3 key exceeds maximum length');
	}
	if (!S3_KEY_PATTERN.test(key)) {
		throw new Error('S3 key contains unsupported characters');
	}

	const segments = key.split('/');
	if (segments.some((segment) => !segment || segment === '.' || segment === '..')) {
		throw new Error('S3 key contains an invalid path segment');
	}

	return key;
}

export function isSafeKey(key: string, allowedPrefix: string): boolean {
	try {
		assertSafeKey(key, allowedPrefix);
		return true;
	} catch {
		return false;
	}
}

export function setupS3() {
	const AWS_ACCESS_KEY_ID = process.env['AWS_ACCESS_KEY_ID'];
	const AWS_SECRET_ACCESS_KEY = process.env['AWS_SECRET_ACCESS_KEY'];

	if (!AWS_ACCESS_KEY_ID || !AWS_SECRET_ACCESS_KEY) {
		throw new Error(
			'"AWS_ACCESS_KEY_ID" or "AWS_SECRET_ACCESS_KEY" is not set in environment variables.',
		);
	}

	client = new S3Client({
		endpoint: 'https://sfo3.digitaloceanspaces.com', // DigitalOcean Spaces or AWS S3
		region: 'us-east-1', // DigitalOcean Spaces requires a region (choose the closest one)
		credentials: {
			accessKeyId: AWS_ACCESS_KEY_ID,
			secretAccessKey: AWS_SECRET_ACCESS_KEY,
		},
	});
}

export function uploadToS3(
	filename: string,
	file: Readable,
	mimeType: string,
	options = {} as Partial<PutObjectCommandInput> &
		Partial<
			CreateMultipartUploadCommandInput &
				UploadPartCommandInput &
				CompleteMultipartUploadCommandInput
		>,
) {
	if (!client || !getS3Bucket()) {
		throw new Error('S3 not set up.');
	}

	return client.send(
		new PutObjectCommand({
			...options,
			Bucket: getS3Bucket(),
			Key: filename,
			Body: file,
			ContentType: mimeType,
			ACL: 'public-read',
		}),
	);
}

export function generateS3SignedUrl(
	fileName: string,
	contentType: string,
	fileSize: number,
	allowedPrefix: string,
): Promise<string> {
	if (!client || !getS3Bucket()) {
		throw new Error('S3 not set up.');
	}

	assertSafeKey(fileName, allowedPrefix);

	const cmd = new PutObjectCommand({
		Bucket: getS3Bucket(),
		Key: fileName,
		ContentType: contentType,
		ContentLength: fileSize,
		ACL: 'public-read',
	});

	return getSignedUrl(client, cmd, {
		expiresIn: 300,
		signableHeaders: new Set(['content-length', 'content-type', 'host', 'x-amz-acl']),
	});
}

export function deleteFromS3(filename: string, allowedPrefix: string) {
	if (!client || !getS3Bucket()) {
		throw new Error('S3 not set up.');
	}

	assertSafeKey(filename, allowedPrefix);

	return client.send(
		new DeleteObjectCommand({
			Bucket: getS3Bucket(),
			Key: filename,
		}),
	);
}

export async function findInS3(filename: string) {
	if (!client || !getS3Bucket()) {
		throw new Error('S3 not set up.');
	}

	const command = new HeadObjectCommand({
		Bucket: getS3Bucket(),
		Key: filename,
	});

	try {
		await client.send(command);

		return true;
	} catch (e) {
		if (e instanceof Error && e.name === 'NotFound') {
			return false;
		}
		throw e;
	}
}

export async function findPrefixInS3(partial: string) {
	if (!client || !getS3Bucket()) {
		throw new Error('S3 not set up.');
	}

	const allKeys = [];
	let isTruncated = true;
	let continuationToken = undefined;

	while (isTruncated) {
		const cmd: ListObjectsV2Command = new ListObjectsV2Command({
			Bucket: getS3Bucket(),
			Prefix: partial,
			ContinuationToken: continuationToken,
		});

		const response = await client.send(cmd);

		if (response.Contents) {
			const keys = response.Contents.map((obj) => obj.Key);
			allKeys.push(...keys);
		}

		isTruncated = response.IsTruncated || false;
		continuationToken = response.NextContinuationToken;
	}

	return allKeys;
}
