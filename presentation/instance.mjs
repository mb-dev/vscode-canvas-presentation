// One presentation canvas instance: deck file, mark, HTTP server and server-sent events.
import http from 'node:http';
import { createReadStream, unwatchFile, watchFile } from 'node:fs';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { CanvasError } from '../lib/canvasServer.mjs';
import { createDefaultDeck, findElement, readDeckFile, writeDeckFile } from './deck.mjs';

const webDir = path.join(path.dirname(fileURLToPath(import.meta.url)), 'web');
const revealDir = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'node_modules', 'reveal.js', 'dist');
const MAX_BODY_BYTES = 4096;
const LOCAL_HOSTNAMES = new Set(['127.0.0.1', 'localhost']);

const STATIC_FILES = new Map([
	['/', { file: path.join(webDir, 'index.html'), type: 'text/html; charset=utf-8' }],
	['/app.mjs', { file: path.join(webDir, 'app.mjs'), type: 'text/javascript; charset=utf-8' }],
	['/app.css', { file: path.join(webDir, 'app.css'), type: 'text/css; charset=utf-8' }],
	['/vendor/reveal.mjs', { file: path.join(revealDir, 'reveal.mjs'), type: 'text/javascript; charset=utf-8' }],
	['/vendor/reveal.css', { file: path.join(revealDir, 'reveal.css'), type: 'text/css; charset=utf-8' }],
	['/vendor/theme.css', { file: path.join(revealDir, 'theme', 'white.css'), type: 'text/css; charset=utf-8' }],
]);

const SECURITY_HEADERS = {
	'Cache-Control': 'no-store',
	'X-Content-Type-Options': 'nosniff',
	'Referrer-Policy': 'no-referrer',
	'Content-Security-Policy': "default-src 'none'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' https: data:; font-src 'self' data:; connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors *",
};

export class PresentationInstance {
	/**
	 * @param {{ instanceId: string, deckPath: string }} options
	 */
	static async create({ instanceId, deckPath }) {
		const instance = new PresentationInstance(instanceId, deckPath);
		try {
			let deck = await readDeckFile(deckPath);
			if (!deck) {
				deck = createDefaultDeck();
				await writeDeckFile(deckPath, deck);
			}
			instance.lastSerialized = JSON.stringify(deck);
			await instance.listen();
		} catch (error) {
			await instance.close();
			throw error;
		}
		return instance;
	}

	constructor(instanceId, deckPath) {
		this.instanceId = instanceId;
		this.deckPath = deckPath;
		this.markedElementId = undefined;
		this.sseClients = new Set();
		this.lastSerialized = '';
		this.queue = Promise.resolve();
		this.closed = false;
		this.server = http.createServer((req, res) => this.handle(req, res).catch(error => {
			console.error(error);
			if (!res.headersSent) { this.send(res, 500, { error: 'Internal error' }); } else { res.end(); }
		}));
		this.heartbeat = undefined;
		this.url = '';
		this.onFileChange = () => this.reloadFromDisk();
	}

	async listen() {
		await new Promise((resolve, reject) => {
			this.server.once('error', reject);
			this.server.listen(0, '127.0.0.1', () => {
				this.server.off('error', reject);
				resolve();
			});
		});
		this.port = this.server.address().port;
		this.url = `http://127.0.0.1:${this.port}/`;
		this.heartbeat = setInterval(() => this.writeAll(': keep-alive\n\n'), 25000);
		this.heartbeat.unref();
		watchFile(this.deckPath, { interval: 1000, persistent: false }, this.onFileChange);
	}

	// State ----------------------------------------------------------------

	/** Serializes read-modify-write operations on the deck file. */
	locked(fn) {
		const run = this.queue.then(fn, fn);
		this.queue = run.catch(() => undefined);
		return run;
	}

	async loadDeck() {
		const deck = await readDeckFile(this.deckPath);
		if (!deck) { throw new CanvasError('The deck file no longer exists.'); }
		return deck;
	}

	/** Returns the deck and the mark (dropped when the element no longer exists). */
	async getState() {
		const deck = await this.loadDeck();
		return { deck, mark: this.describeMark(deck) };
	}

	describeMark(deck) {
		if (!this.markedElementId) { return null; }
		const found = findElement(deck, this.markedElementId);
		if (!found) {
			this.markedElementId = undefined;
			return null;
		}
		return { elementId: found.element.id, slideId: found.slide.id, slideIndex: found.slideIndex };
	}

	/**
	 * Applies `fn(deck)` to the stored deck, validates and persists it, then notifies the page.
	 * `fn` returns `{ result, focusSlideId? }`.
	 */
	mutate(fn, normalize) {
		return this.locked(async () => {
			const deck = await this.loadDeck();
			const outcome = await fn(deck);
			const next = normalize(outcome.deck ?? deck);
			await writeDeckFile(this.deckPath, next);
			this.lastSerialized = JSON.stringify(next);
			this.broadcastUpdate(next, outcome.focusSlideId);
			return outcome.result(next);
		});
	}

	async setMark(elementId) {
		return this.locked(async () => {
			const deck = await this.loadDeck();
			if (elementId !== null && !findElement(deck, elementId)) {
				throw new CanvasError('Unknown element.');
			}
			this.markedElementId = elementId ?? undefined;
			this.broadcastUpdate(deck, undefined);
			return this.describeMark(deck);
		});
	}

	navigate(slideId) {
		this.broadcast('navigate', { slideId });
	}

	async reloadFromDisk() {
		if (this.closed) { return; }
		try {
			const deck = await readDeckFile(this.deckPath);
			if (!deck) { return; }
			const serialized = JSON.stringify(deck);
			if (serialized === this.lastSerialized) { return; }
			this.lastSerialized = serialized;
			this.broadcastUpdate(deck, undefined);
		} catch (error) {
			this.broadcast('problem', { message: error.message });
		}
	}

	// Events ---------------------------------------------------------------

	writeAll(chunk) {
		for (const client of this.sseClients) { client.write(chunk); }
	}

	broadcast(event, data) {
		this.writeAll(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
	}

	broadcastUpdate(deck, focusSlideId) {
		this.broadcast('update', { deck, mark: this.describeMark(deck), focusSlideId: focusSlideId ?? null });
	}

	// HTTP -----------------------------------------------------------------

	send(res, status, body) {
		res.writeHead(status, { ...SECURITY_HEADERS, 'Content-Type': 'application/json; charset=utf-8' });
		res.end(JSON.stringify(body));
	}

	/** Rejects requests whose Host or Origin is not a local name, which blocks DNS rebinding and cross-site posts. */
	isLocalRequest(req) {
		const hostname = (value) => {
			try { return new URL(`http://${value}`).hostname; } catch { return undefined; }
		};
		if (!LOCAL_HOSTNAMES.has(hostname(req.headers.host ?? ''))) { return false; }
		if (req.headers.origin !== undefined) {
			try {
				if (!LOCAL_HOSTNAMES.has(new URL(req.headers.origin).hostname)) { return false; }
			} catch { return false; }
		}
		return true;
	}

	async handle(req, res) {
		if (!this.isLocalRequest(req)) {
			return this.send(res, 403, { error: 'Forbidden' });
		}
		const pathname = new URL(req.url ?? '/', 'http://127.0.0.1').pathname;
		if (pathname === '/api/state' && req.method === 'GET') {
			try {
				const state = await this.getState();
				return this.send(res, 200, { deck: state.deck, mark: state.mark, focusSlideId: null });
			} catch (error) {
				return this.send(res, 409, { error: error.message });
			}
		}
		if (pathname === '/api/events' && req.method === 'GET') {
			res.writeHead(200, { ...SECURITY_HEADERS, 'Content-Type': 'text/event-stream; charset=utf-8', Connection: 'keep-alive' });
			res.write(': connected\n\n');
			this.sseClients.add(res);
			res.on('close', () => this.sseClients.delete(res));
			return;
		}
		if (pathname === '/api/mark' && req.method === 'POST') {
			return this.handleMark(req, res);
		}
		const asset = STATIC_FILES.get(pathname);
		if (asset && req.method === 'GET') {
			try {
				await fs.access(asset.file);
			} catch {
				return this.send(res, 404, { error: 'Not found' });
			}
			res.writeHead(200, { ...SECURITY_HEADERS, 'Content-Type': asset.type });
			createReadStream(asset.file).pipe(res);
			return;
		}
		this.send(res, 404, { error: 'Not found' });
	}

	async readJsonBody(req) {
		if (!/^application\/json\b/i.test(req.headers['content-type'] ?? '')) {
			throw Object.assign(new Error('Content-Type must be application/json.'), { status: 415 });
		}
		let size = 0;
		const chunks = [];
		for await (const chunk of req) {
			size += chunk.length;
			if (size > MAX_BODY_BYTES) { throw Object.assign(new Error('Request body too large.'), { status: 413 }); }
			chunks.push(chunk);
		}
		try {
			return JSON.parse(Buffer.concat(chunks).toString('utf8'));
		} catch {
			throw Object.assign(new Error('Body must be valid JSON.'), { status: 400 });
		}
	}

	async handleMark(req, res) {
		try {
			const body = await this.readJsonBody(req);
			const valid = typeof body === 'object' && body !== null && !Array.isArray(body)
				&& Object.keys(body).length === 1 && 'elementId' in body
				&& (body.elementId === null || (typeof body.elementId === 'string' && /^[A-Za-z0-9_-]{1,64}$/.test(body.elementId)));
			if (!valid) {
				throw Object.assign(new Error('Body must be {"elementId": string | null}.'), { status: 400 });
			}
			const mark = await this.setMark(body.elementId);
			this.send(res, 200, { mark });
		} catch (error) {
			const status = error.status ?? (error instanceof CanvasError ? 404 : 500);
			this.send(res, status, { error: error.message });
		}
	}

	async close() {
		if (this.closed) { return; }
		this.closed = true;
		clearInterval(this.heartbeat);
		unwatchFile(this.deckPath, this.onFileChange);
		for (const client of this.sseClients) { client.end(); }
		this.sseClients.clear();
		if (this.server.listening) {
			await new Promise(resolve => {
				this.server.close(() => resolve());
				this.server.closeAllConnections();
			});
		}
	}
}
