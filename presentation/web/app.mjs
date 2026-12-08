import Reveal from '/vendor/reveal.mjs';

const slidesRoot = document.getElementById('slides');
const live = document.getElementById('live');
const problem = document.getElementById('problem');

let deck = null;
let markedElementId = null;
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
	wrapper.dataset.elementId = element.id;
	wrapper.tabIndex = 0;
	wrapper.setAttribute('role', 'button');
	wrapper.setAttribute('aria-pressed', 'false');
	wrapper.setAttribute('aria-label', `${element.type} ${element.id}`);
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

function applyMark() {
	for (const node of slidesRoot.querySelectorAll('.el')) {
		const marked = node.dataset.elementId === markedElementId;
		node.classList.toggle('marked', marked);
		node.setAttribute('aria-pressed', String(marked));
	}
}

function render(focusSlideId) {
	const stayOn = currentSlideIdFromView() ?? currentSlideId;
	slidesRoot.replaceChildren(...deck.slides.map(slide => {
		const section = document.createElement('section');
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
	applyMark();
}

function setState(state, { announceChanges }) {
	const previous = deck;
	const previousMark = markedElementId;
	deck = state.deck;
	markedElementId = state.mark?.elementId ?? null;
	const deckChanged = JSON.stringify(previous) !== JSON.stringify(deck);
	if (deckChanged || !previous) {
		render(state.focusSlideId);
	} else {
		applyMark();
		if (state.focusSlideId) { navigate(state.focusSlideId); }
	}
	problem.hidden = true;
	if (!announceChanges) { return; }
	if (deckChanged) {
		announce(`Presentation updated${state.focusSlideId ? ` on slide ${deck.slides.findIndex(slide => slide.id === state.focusSlideId) + 1}` : ''}.`);
	} else if (previousMark !== markedElementId) {
		announce(markedElementId ? `Marked ${markedElementId}.` : 'Mark cleared.');
	}
}

function navigate(slideId) {
	const index = deck?.slides.findIndex(slide => slide.id === slideId) ?? -1;
	if (index >= 0) {
		deckView.slide(index);
		currentSlideId = slideId;
	}
}

async function postMark(elementId) {
	const response = await fetch('/api/mark', {
		method: 'POST',
		headers: { 'Content-Type': 'application/json' },
		body: JSON.stringify({ elementId }),
	});
	if (!response.ok) {
		const body = await response.json().catch(() => ({}));
		announce(`Could not change the mark: ${body.error ?? response.status}`);
		return;
	}
	const { mark } = await response.json();
	markedElementId = mark?.elementId ?? null;
	applyMark();
	announce(markedElementId ? `Marked ${markedElementId}.` : 'Mark cleared.');
}

function toggleMark(node) {
	const id = node.dataset.elementId;
	return postMark(id === markedElementId ? null : id);
}

slidesRoot.addEventListener('click', event => {
	const node = event.target.closest?.('.el');
	if (node) { toggleMark(node); }
});

// Capture phase so Space/Enter on an element marks it instead of navigating, and Escape clears the mark before reveal.js sees it.
document.addEventListener('keydown', event => {
	const node = event.target.closest?.('.el');
	if (node && (event.key === 'Enter' || event.key === ' ')) {
		event.preventDefault();
		event.stopPropagation();
		toggleMark(node);
	} else if (event.key === 'Escape' && markedElementId) {
		event.preventDefault();
		event.stopPropagation();
		postMark(null);
	}
}, true);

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
