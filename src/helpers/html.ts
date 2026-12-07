import DOMPurify from 'isomorphic-dompurify';

export function sanitizeTitle(input: string): string {
	return DOMPurify.sanitize(input, { ALLOWED_TAGS: [], ALLOWED_ATTR: [] }).trim();
}

export function stripTags(input?: string | null): string {
	return DOMPurify.sanitize(input ?? '', { ALLOWED_TAGS: [], ALLOWED_ATTR: [] }).trim();
}

export function sanitizeInput(input: string): string {
	return DOMPurify.sanitize(input, {
		FORBID_TAGS: [
			'input',
			'script',
			'textarea',
			'form',
			'button',
			'select',
			'meta',
			'style',
			'link',
			'title',
			'object',
			'base',
		],
	});
}
