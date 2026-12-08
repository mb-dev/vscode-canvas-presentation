// Presentation canvas: MCP server over stdio. All MCP wiring lives in lib/canvasServer.mjs.
import { CanvasError, createCanvas, serve } from './lib/canvasServer.mjs';
import { ELEMENT_TYPES, findElement, findSlide, newId, normalizeDeck, normalizeElement, resolveDeckPath, allIds } from './presentation/deck.mjs';
import { PresentationInstance } from './presentation/instance.mjs';

/** @type {Map<string, PresentationInstance>} */
const instances = new Map();
/** Opens in flight, so concurrent opens of one instanceId share one instance. */
const opening = new Map();

function getInstance(instanceId) {
	const instance = instances.get(instanceId);
	if (!instance) { throw new CanvasError(`Unknown canvas instance "${instanceId}". It must be opened first.`); }
	return instance;
}

function normalizeStored(deck) {
	return normalizeDeck(deck, { assignIds: false });
}

/** Runs an edit against the stored deck. `fn(deck)` mutates it and returns `{ focusSlideId?, result(deck) }`. */
function edit(instanceId, fn) {
	return getInstance(instanceId).mutate(fn, normalizeStored);
}

function requireString(value, name) {
	if (typeof value !== 'string' || value.length === 0) { throw new CanvasError(`${name} is required and must be a non-empty string.`); }
	return value;
}

function requireSlide(deck, slideId) {
	const found = findSlide(deck, requireString(slideId, 'slideId'));
	if (!found) { throw new CanvasError(`No slide with id "${slideId}".`); }
	return found;
}

function requireElement(deck, elementId) {
	const found = findElement(deck, requireString(elementId, 'elementId'));
	if (!found) { throw new CanvasError(`No element with id "${elementId}".`); }
	return found;
}

function checkPosition(position, max, name = 'position') {
	if (position === undefined) { return max; }
	if (!Number.isInteger(position) || position < 0 || position > max) {
		throw new CanvasError(`${name} must be an integer from 0 to ${max}.`);
	}
	return position;
}

const contentProperties = {
	text: { type: 'string', description: 'Text content, for heading and text elements.' },
	level: { type: 'integer', enum: [1, 2, 3], description: 'Heading level, 1 is the largest. Default 2.' },
	items: { type: 'array', items: { type: 'string' }, description: 'Bullet items, for bullets elements.' },
	src: { type: 'string', description: 'Image source, for image elements. Must be an https: URL or a data:image/ URL.' },
	alt: { type: 'string', description: 'Alternative text describing the image.' },
	code: { type: 'string', description: 'Source code, for code elements.' },
	language: { type: 'string', description: 'Language name of the code, for code elements. Informational.' },
};

const elementProperties = { type: { type: 'string', enum: ELEMENT_TYPES, description: 'Kind of element.' }, ...contentProperties };

const elementSchema = {
	type: 'object',
	description: 'An element. "id" is optional and assigned by the server when omitted.',
	properties: { id: { type: 'string', description: 'Stable element id. Omit for new elements.' }, ...elementProperties },
	required: ['type'],
	additionalProperties: false,
};

const slideSchema = {
	type: 'object',
	properties: { id: { type: 'string', description: 'Stable slide id. Omit for new slides.' }, elements: { type: 'array', items: elementSchema } },
	additionalProperties: false,
};

const describeSlide = (slide, index) => ({ index, ...slide });

const actions = [
	{
		name: 'get_deck',
		description: 'Returns the whole presentation (title, slides and their elements, each with a stable id) and the element the user currently has marked, if any. Call this before editing an existing deck.',
		inputSchema: { type: 'object', properties: {} },
		handler: async ({ instanceId }) => {
			const { deck, mark } = await getInstance(instanceId).getState();
			return { deck, mark };
		},
	},
	{
		name: 'get_selection',
		description: 'Returns the element the user has marked by clicking it on the page (with its slide id, slide index and full content). Use this when the user refers to "the marked element", "this", or "the selected element". If nothing is marked this returns marked:false, which is not an error; ask the user to click an element in that case.',
		inputSchema: { type: 'object', properties: {} },
		handler: async ({ instanceId }) => {
			const { deck, mark } = await getInstance(instanceId).getState();
			if (!mark) { return { marked: false, message: 'Nothing is marked. Ask the user to click an element on the slide.' }; }
			const found = findElement(deck, mark.elementId);
			return { marked: true, slideId: found.slide.id, slideIndex: found.slideIndex, element: found.element };
		},
	},
	{
		name: 'set_deck',
		description: 'Replaces the whole presentation in one call. Use it to create a presentation from scratch. Slides and elements without an id get one assigned; ids you provide are kept, so pass existing ids to preserve them. At least one slide is required. Returns the stored deck with all ids.',
		inputSchema: {
			type: 'object',
			properties: {
				title: { type: 'string', description: 'Presentation title.' },
				slides: { type: 'array', minItems: 1, items: slideSchema, description: 'Slides in order.' },
			},
			required: ['title', 'slides'],
		},
		handler: ({ instanceId, input }) => edit(instanceId, deck => {
			const next = normalizeDeck({ title: input.title, slides: input.slides }, { assignIds: true });
			return { deck: next, focusSlideId: next.slides[0].id, result: stored => ({ deck: stored }) };
		}),
	},
	{
		name: 'add_slide',
		description: 'Adds a slide, optionally with initial elements, at a position (0-based index; default is the end). Returns the new slide including generated ids.',
		inputSchema: {
			type: 'object',
			properties: {
				position: { type: 'integer', minimum: 0, description: 'Index to insert at. Default: append.' },
				elements: { type: 'array', items: elementSchema, description: 'Initial elements.' },
			},
		},
		handler: ({ instanceId, input }) => edit(instanceId, deck => {
			const position = checkPosition(input.position, deck.slides.length);
			const used = allIds(deck);
			const slide = { id: newId('s', used), elements: [] };
			used.add(slide.id);
			for (const raw of input.elements ?? []) {
				slide.elements.push(normalizeElement(raw, { assignIds: true, used }));
			}
			deck.slides.splice(position, 0, slide);
			return { focusSlideId: slide.id, result: stored => ({ slide: describeSlide(slide, stored.slides.findIndex(candidate => candidate.id === slide.id)) }) };
		}),
	},
	{
		name: 'remove_slide',
		description: 'Removes a slide and its elements. The last remaining slide cannot be removed.',
		inputSchema: { type: 'object', properties: { slideId: { type: 'string' } }, required: ['slideId'] },
		handler: ({ instanceId, input }) => edit(instanceId, deck => {
			const { index } = requireSlide(deck, input.slideId);
			if (deck.slides.length === 1) { throw new CanvasError('Cannot remove the last slide.'); }
			deck.slides.splice(index, 1);
			return { focusSlideId: deck.slides[Math.min(index, deck.slides.length - 1)].id, result: stored => ({ removed: input.slideId, slideCount: stored.slides.length }) };
		}),
	},
	{
		name: 'move_slide',
		description: 'Moves a slide to a new 0-based position. Returns the slide with its new index.',
		inputSchema: {
			type: 'object',
			properties: { slideId: { type: 'string' }, position: { type: 'integer', minimum: 0, description: 'New index of the slide.' } },
			required: ['slideId', 'position'],
		},
		handler: ({ instanceId, input }) => edit(instanceId, deck => {
			const { slide, index } = requireSlide(deck, input.slideId);
			const position = checkPosition(input.position, deck.slides.length - 1);
			deck.slides.splice(index, 1);
			deck.slides.splice(position, 0, slide);
			return { focusSlideId: slide.id, result: () => ({ slide: describeSlide(slide, position) }) };
		}),
	},
	{
		name: 'add_element',
		description: 'Adds an element to a slide at a position (0-based; default is the end). Types: heading (text, level), text (text), bullets (items), image (src, alt), code (code, language). Returns the new element with its generated id.',
		inputSchema: {
			type: 'object',
			properties: {
				slideId: { type: 'string' },
				element: elementSchema,
				position: { type: 'integer', minimum: 0, description: 'Index within the slide. Default: append.' },
			},
			required: ['slideId', 'element'],
		},
		handler: ({ instanceId, input }) => edit(instanceId, deck => {
			const { slide } = requireSlide(deck, input.slideId);
			const position = checkPosition(input.position, slide.elements.length);
			const element = normalizeElement(input.element, { assignIds: true, used: allIds(deck) });
			slide.elements.splice(position, 0, element);
			return { focusSlideId: slide.id, result: () => ({ slideId: slide.id, element }) };
		}),
	},
	{
		name: 'update_element',
		description: 'Changes fields of one element, addressed by its id (for example the id returned by get_selection). Only the fields you pass in "fields" change; the element type and id cannot be changed. For a bullets element pass the complete new "items" list.',
		inputSchema: {
			type: 'object',
			properties: {
				elementId: { type: 'string' },
				fields: { type: 'object', properties: contentProperties, additionalProperties: false, description: 'Fields to change, for example {"text": "New title"}.' },
			},
			required: ['elementId', 'fields'],
		},
		handler: ({ instanceId, input }) => edit(instanceId, deck => {
			const { slide, element, elementIndex } = requireElement(deck, input.elementId);
			const fields = input.fields;
			if (typeof fields !== 'object' || fields === null || Array.isArray(fields)) { throw new CanvasError('fields must be an object.'); }
			if (fields.type !== undefined && fields.type !== element.type) { throw new CanvasError('The element type cannot be changed. Remove the element and add a new one.'); }
			if (fields.id !== undefined && fields.id !== element.id) { throw new CanvasError('The element id cannot be changed.'); }
			const updated = normalizeElement({ ...element, ...fields }, { assignIds: false, used: new Set() });
			slide.elements[elementIndex] = updated;
			return { focusSlideId: slide.id, result: () => ({ slideId: slide.id, element: updated }) };
		}),
	},
	{
		name: 'remove_element',
		description: 'Removes one element by id. Clears the mark if that element was marked.',
		inputSchema: { type: 'object', properties: { elementId: { type: 'string' } }, required: ['elementId'] },
		handler: ({ instanceId, input }) => edit(instanceId, deck => {
			const { slide, element, elementIndex } = requireElement(deck, input.elementId);
			slide.elements.splice(elementIndex, 1);
			return { focusSlideId: slide.id, result: () => ({ slideId: slide.id, removed: element }) };
		}),
	},
	{
		name: 'show_slide',
		description: 'Navigates the page to a slide, by slideId or by 0-based index. Provide one of them.',
		inputSchema: { type: 'object', properties: { slideId: { type: 'string' }, index: { type: 'integer', minimum: 0 } } },
		handler: async ({ instanceId, input }) => {
			const instance = getInstance(instanceId);
			const { deck } = await instance.getState();
			let found;
			if (input.slideId !== undefined) {
				found = requireSlide(deck, input.slideId);
			} else if (Number.isInteger(input.index) && input.index >= 0 && input.index < deck.slides.length) {
				found = { slide: deck.slides[input.index], index: input.index };
			} else {
				throw new CanvasError(`Provide slideId, or an index from 0 to ${deck.slides.length - 1}.`);
			}
			instance.navigate(found.slide.id);
			return { slideId: found.slide.id, index: found.index };
		},
	},
];

const canvas = createCanvas({
	id: 'presentation',
	actions,
	open: async ({ instanceId, input, workspaceFolder }) => {
		let instance = instances.get(instanceId);
		if (!instance) {
			let pending = opening.get(instanceId);
			if (!pending) {
				pending = (async () => {
					const deckPath = await resolveDeckPath(input.deckPath, workspaceFolder);
					const created = await PresentationInstance.create({ instanceId, deckPath });
					instances.set(instanceId, created);
					return created;
				})().finally(() => opening.delete(instanceId));
				opening.set(instanceId, pending);
			}
			instance = await pending;
		}
		const { deck } = await instance.getState();
		return { url: instance.url, title: deck.title, status: `${deck.slides.length} ${deck.slides.length === 1 ? 'slide' : 'slides'}` };
	},
	onClose: async ({ instanceId }) => {
		const instance = instances.get(instanceId);
		instances.delete(instanceId);
		await instance?.close();
	},
});

await serve(canvas);
