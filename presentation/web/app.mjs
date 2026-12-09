import Reveal from '/vendor/reveal.mjs';

const slidesRoot = document.getElementById('slides');
const live = document.getElementById('live');
const problem = document.getElementById('problem');

let deck = null;
let currentSlideId = null;

const deckView = new Reveal(document.querySelector('.reveal'), {
	hash: false,
	history: false,
	controls: true,
	progress: true,
	slideNumber: 'c/t',
	transition: 'none',
	keyboardCondition: null,
	respondToHashChanges: false,
});

function announce(message) {
	// Toggle the text so repeated identical messages are still announced.
	live.textContent = '';
	setTimeout(() => { live.textContent = message; }, 30);
}

/** Builds an element's DOM with textContent and attributes only, so deck content is never parsed as HTML. */
function renderElement(element) {
	const wrapper = document.createElement('div');
	wrapper.className = 'el';
	// Ids are restricted to [A-Za-z0-9_-] by the deck model; they are set as attribute values, never parsed as HTML.
	wrapper.id = `el-${element.id}`;
	wrapper.dataset.elementId = element.id;
	let content;
	switch (element.type) {
		case 'heading':
			content = document.createElement(`h${Math.min(3, Math.max(1, element.level ?? 2))}`);
			content.textContent = element.text;
			break;
		case 'text':
			content = document.createElement('p');
			content.textContent = element.text;
			break;
		case 'bullets':
			content = document.createElement('ul');
			for (const item of element.items) {
				const li = document.createElement('li');
				li.textContent = item;
				content.append(li);
			}
			break;
		case 'code': {
			content = document.createElement('pre');
			const code = document.createElement('code');
			code.textContent = element.code;
			if (element.language) { code.dataset.language = element.language; }
			content.append(code);
			break;
		}
		case 'image':
			content = document.createElement('img');
			if (/^https:\/\//i.test(element.src) || /^data:image\//i.test(element.src)) {
				content.src = element.src;
			}
			content.alt = element.alt;
			break;
		default:
			return null;
	}
	wrapper.append(content);
	return wrapper;
}

function currentSlideIdFromView() {
	const slide = deckView.getCurrentSlide?.();
	return slide?.dataset.slideId ?? null;
}

function render(focusSlideId) {
	const stayOn = currentSlideIdFromView() ?? currentSlideId;
	slidesRoot.replaceChildren(...deck.slides.map(slide => {
		const section = document.createElement('section');
		section.id = `slide-${slide.id}`;
		section.dataset.slideId = slide.id;
		for (const element of slide.elements) {
			const node = renderElement(element);
			if (node) { section.append(node); }
		}
		return section;
	}));
	deckView.sync();
	const target = [focusSlideId, stayOn].find(id => id && deck.slides.some(slide => slide.id === id));
	const index = target ? deck.slides.findIndex(slide => slide.id === target) : 0;
	deckView.slide(index);
	currentSlideId = deck.slides[index]?.id ?? null;
}

function setState(state, { announceChanges }) {
	const previous = deck;
	deck = state.deck;
	const deckChanged = JSON.stringify(previous) !== JSON.stringify(deck);
	if (deckChanged || !previous) {
		render(state.focusSlideId);
	} else if (state.focusSlideId) {
		navigate(state.focusSlideId);
	}
	problem.hidden = true;
	if (announceChanges && deckChanged) {
		announce(`Presentation updated${state.focusSlideId ? ` on slide ${deck.slides.findIndex(slide => slide.id === state.focusSlideId) + 1}` : ''}.`);
	}
}

function navigate(slideId) {
	const index = deck?.slides.findIndex(slide => slide.id === slideId) ?? -1;
	if (index >= 0) {
		deckView.slide(index);
		currentSlideId = slideId;
	}
}

deckView.on('slidechanged', event => {
	currentSlideId = event.currentSlide?.dataset.slideId ?? currentSlideId;
});

async function start() {
	const response = await fetch('/api/state');
	const body = await response.json();
	if (!response.ok) {
		problem.textContent = body.error;
		problem.hidden = false;
		return;
	}
	await deckView.initialize();
	setState(body, { announceChanges: false });

	const events = new EventSource('/api/events');
	events.addEventListener('update', event => setState(JSON.parse(event.data), { announceChanges: true }));
	events.addEventListener('navigate', event => navigate(JSON.parse(event.data).slideId));
	events.addEventListener('problem', event => {
		problem.textContent = JSON.parse(event.data).message;
		problem.hidden = false;
	});
}

start().catch(error => {
	problem.textContent = String(error);
	problem.hidden = false;
});
