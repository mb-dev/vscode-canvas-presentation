// Deck model: validation, id assignment and storage.
import { randomBytes } from 'node:crypto';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { CanvasError } from '../lib/canvasServer.mjs';

export const ELEMENT_TYPES = ['heading', 'text', 'bullets', 'image', 'code'];
const MAX_STRING = 20000;
const MAX_ITEMS = 100;
const MAX_SLIDES = 500;
const MAX_ELEMENTS = 100;

/** Fields (besides id and type) allowed per element type. */
const FIELDS = {
	heading: ['text', 'level'],
	text: ['text'],
	bullets: ['items'],
	image: ['src', 'alt'],
	code: ['code', 'language'],
};

export function newId(prefix, taken) {
	for (; ;) {
		const id = prefix + randomBytes(3).toString('hex');
		if (!taken?.has(id)) { return id; }
	}
}

function isPlainObject(value) {
	return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function checkString(value, label) {
	if (typeof value !== 'string' || value.length > MAX_STRING) {
		throw new CanvasError(`${label} must be a string of at most ${MAX_STRING} characters.`);
	}
	return value;
}

function checkId(value, label) {
	if (typeof value !== 'string' || !/^[A-Za-z0-9_-]{1,64}$/.test(value)) {
		throw new CanvasError(`${label} must match [A-Za-z0-9_-]{1,64}.`);
	}
	return value;
}

export function isAllowedImageSrc(src) {
	return typeof src === 'string' && (/^https:\/\/[^\s]+$/i.test(src) || /^data:image\/[a-z0-9.+-]+[;,][^\s]*$/i.test(src));
}

/**
 * Validates an element and returns a clean copy. The id is kept when present (and valid),
 * otherwise assigned from `used` when `assignIds` is set. Ids are added to `used`;
 * `used` must not already contain explicit ids of the input, or pass `checkDuplicates: false`.
 */
export function normalizeElement(raw, { assignIds, used, label = 'element', checkDuplicates = true }) {
	if (!isPlainObject(raw)) { throw new CanvasError(`${label} must be an object.`); }
	if (!ELEMENT_TYPES.includes(raw.type)) {
		throw new CanvasError(`${label}.type must be one of ${ELEMENT_TYPES.join(', ')}.`);
	}
	let id = raw.id;
	if (id === undefined || id === null || id === '') {
		if (!assignIds) { throw new CanvasError(`${label}.id is required.`); }
		id = newId('e', used);
	} else {
		checkId(id, `${label}.id`);
		if (checkDuplicates && used.has(id)) { throw new CanvasError(`Duplicate id: ${id}.`); }
	}
	used.add(id);
	const element = { id, type: raw.type };
	for (const key of Object.keys(raw)) {
		if (key === 'id' || key === 'type') { continue; }
		if (!FIELDS[raw.type].includes(key)) {
			throw new CanvasError(`${label}: field "${key}" is not valid for type ${raw.type}.`);
		}
		element[key] = raw[key];
	}
	validateElementContent(element, label);
	return element;
}

/** Fills defaults and validates the content fields of an element in place. */
export function validateElementContent(element, label = 'element') {
	switch (element.type) {
		case 'heading':
			element.text = checkString(element.text ?? '', `${label}.text`);
			element.level = element.level ?? 2;
			if (![1, 2, 3].includes(element.level)) { throw new CanvasError(`${label}.level must be 1, 2 or 3.`); }
			break;
		case 'text':
			element.text = checkString(element.text ?? '', `${label}.text`);
			break;
		case 'bullets':
			element.items = element.items ?? [];
			if (!Array.isArray(element.items) || element.items.length > MAX_ITEMS) {
				throw new CanvasError(`${label}.items must be an array of at most ${MAX_ITEMS} strings.`);
			}
			element.items.forEach((item, index) => checkString(item, `${label}.items[${index}]`));
			break;
		case 'image':
			element.alt = checkString(element.alt ?? '', `${label}.alt`);
			if (!isAllowedImageSrc(element.src)) {
				throw new CanvasError(`${label}.src must be an https: URL or a data:image/ URL.`);
			}
			break;
		case 'code':
			element.code = checkString(element.code ?? '', `${label}.code`);
			element.language = checkString(element.language ?? '', `${label}.language`);
			break;
	}
}

/** Validates a whole deck, returning a clean copy. Ids are assigned only when `assignIds` is set. */
export function normalizeDeck(raw, { assignIds }) {
	if (!isPlainObject(raw)) { throw new CanvasError('Deck must be an object.'); }
	if (!assignIds && (raw.format !== 'canvas-presentation' || raw.version !== 1)) {
		throw new CanvasError('Deck must have format "canvas-presentation" and version 1.');
	}
	if (raw.format !== undefined && raw.format !== 'canvas-presentation') { throw new CanvasError('Deck format must be "canvas-presentation".'); }
	if (raw.version !== undefined && raw.version !== 1) { throw new CanvasError('Unsupported deck version.'); }
	const title = checkString(raw.title ?? '', 'title');
	if (!Array.isArray(raw.slides) || raw.slides.length < 1 || raw.slides.length > MAX_SLIDES) {
		throw new CanvasError(`slides must be an array of 1 to ${MAX_SLIDES} slides.`);
	}
	// Pass 1: collect explicit ids (all slides and elements share one id space).
	const used = new Set();
	const claim = (value, label) => {
		if (value === undefined || value === null || value === '') { return; }
		checkId(value, label);
		if (used.has(value)) { throw new CanvasError(`Duplicate id: ${value}.`); }
		used.add(value);
	};
	raw.slides.forEach((slide, slideIndex) => {
		if (!isPlainObject(slide)) { throw new CanvasError(`slides[${slideIndex}] must be an object.`); }
		claim(slide.id, `slides[${slideIndex}].id`);
		const elements = slide.elements ?? [];
		if (!Array.isArray(elements) || elements.length > MAX_ELEMENTS) {
			throw new CanvasError(`slides[${slideIndex}].elements must be an array of at most ${MAX_ELEMENTS} elements.`);
		}
		elements.forEach((element, elementIndex) => {
			if (!isPlainObject(element)) { throw new CanvasError(`slides[${slideIndex}].elements[${elementIndex}] must be an object.`); }
			claim(element.id, `slides[${slideIndex}].elements[${elementIndex}].id`);
		});
	});
	// Pass 2: build clean copies, generating missing ids.
	const slides = raw.slides.map((slide, slideIndex) => {
		let id = slide.id;
		if (id === undefined || id === null || id === '') {
			if (!assignIds) { throw new CanvasError(`slides[${slideIndex}].id is required.`); }
			id = newId('s', used);
			used.add(id);
		}
		const elements = (slide.elements ?? []).map((element, elementIndex) => normalizeElement(element, {
			assignIds, used, checkDuplicates: false, label: `slides[${slideIndex}].elements[${elementIndex}]`,
		}));
		return { id, elements };
	});
	return { format: 'canvas-presentation', version: 1, title, slides };
}

export function allIds(deck) {
	const ids = new Set();
	for (const slide of deck.slides) {
		ids.add(slide.id);
		for (const element of slide.elements) { ids.add(element.id); }
	}
	return ids;
}

export function findElement(deck, elementId) {
	for (let slideIndex = 0; slideIndex < deck.slides.length; slideIndex++) {
		const slide = deck.slides[slideIndex];
		const elementIndex = slide.elements.findIndex(element => element.id === elementId);
		if (elementIndex >= 0) { return { slide, slideIndex, element: slide.elements[elementIndex], elementIndex }; }
	}
	return undefined;
}

export function findSlide(deck, slideId) {
	const index = deck.slides.findIndex(slide => slide.id === slideId);
	return index < 0 ? undefined : { slide: deck.slides[index], index };
}

export function createDefaultDeck() {
	return {
		format: 'canvas-presentation',
		version: 1,
		title: 'Untitled presentation',
		slides: [{
			id: newId('s'),
			elements: [
				{ id: newId('e'), type: 'heading', text: 'Untitled presentation', level: 1 },
				{ id: newId('e'), type: 'text', text: 'Edit this presentation together with the agent.' },
			],
		}],
	};
}

/** Resolves the deck path, rejecting anything that escapes the workspace folder. */
export async function resolveDeckPath(deckPath, workspaceFolder) {
	if (deckPath !== undefined && (typeof deckPath !== 'string' || deckPath.length === 0)) {
		throw new CanvasError('deckPath must be a non-empty string.');
	}
	let baseDir;
	if (workspaceFolder) {
		baseDir = path.resolve(workspaceFolder);
	} else {
		baseDir = path.join(os.tmpdir(), 'canvas-presentation');
	}
	const resolved = path.resolve(baseDir, deckPath ?? 'presentation.deck.json');
	if (workspaceFolder) {
		const realBase = await fs.realpath(baseDir).catch(() => baseDir);
		const realTarget = await realpathOfNearestAncestor(resolved);
		const relative = path.relative(realBase, realTarget);
		if (relative === '' || relative.startsWith('..') || path.isAbsolute(relative)) {
			throw new CanvasError('deckPath must stay inside the workspace folder.');
		}
	}
	return resolved;
}

async function realpathOfNearestAncestor(target) {
	let current = target;
	const rest = [];
	for (; ;) {
		try {
			return path.join(await fs.realpath(current), ...rest);
		} catch {
			const parent = path.dirname(current);
			if (parent === current) { return target; }
			rest.unshift(path.basename(current));
			current = parent;
		}
	}
}

/** Reads and validates the deck file. Throws a CanvasError if it is corrupt. Returns undefined if missing. */
export async function readDeckFile(file) {
	let text;
	try {
		text = await fs.readFile(file, 'utf8');
	} catch (error) {
		if (error.code === 'ENOENT') { return undefined; }
		throw new CanvasError(`Cannot read deck file: ${error.code ?? error.message}`);
	}
	let parsed;
	try {
		parsed = JSON.parse(text);
	} catch {
		throw new CanvasError('The deck file is not valid JSON. Fix it by hand; it was not modified.');
	}
	try {
		return normalizeDeck(parsed, { assignIds: false });
	} catch (error) {
		throw new CanvasError(`The deck file is invalid (${error.message}) It was not modified.`);
	}
}

/** Writes the deck atomically: temp file in the same directory, then rename. */
export async function writeDeckFile(file, deck) {
	await fs.mkdir(path.dirname(file), { recursive: true });
	const temp = path.join(path.dirname(file), `.${path.basename(file)}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`);
	try {
		await fs.writeFile(temp, JSON.stringify(deck, null, '\t') + '\n', 'utf8');
		await fs.rename(temp, file);
	} catch (error) {
		await fs.rm(temp, { force: true });
		throw error;
	}
}
