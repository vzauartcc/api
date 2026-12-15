import DOMPurify from 'isomorphic-dompurify';

export function sanitizeTitle(input: string): string {
	return DOMPurify.sanitize(input, { ALLOWED_TAGS: [], ALLOWED_ATTR: [] }).trim();
}

export function stripTags(input?: string | null): string {
	return DOMPurify.sanitize(input ?? '', { ALLOWED_TAGS: [], ALLOWED_ATTR: [] }).trim();
}

export function sanitizeInput(input: string): string {
	return DOMPurify.sanitize(input, {
		ALLOWED_TAGS: [
			'a',
			'b',
			'blockquote',
			'br',
			'code',
			'del',
			'em',
			'h1',
			'h2',
			'h3',
			'h4',
			'h5',
			'h6',
			'hr',
			'i',
			'img',
			'li',
			'ol',
			'p',
			'pre',
			's',
			'strong',
			'u',
			'ul',
		],
		ALLOWED_ATTR: ['alt', 'href', 'rel', 'src', 'target', 'title'],
	});
}
