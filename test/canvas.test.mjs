import { after, before, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';

const packageDir = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');

describe('presentation canvas', () => {
	let workspace;
	let client;
	let url;

	const call = async (name, args) => client.callTool({ name, arguments: args });
	const data = result => JSON.parse(result.content[0].text);
	const post = (body) => fetch(new URL('/api/mark', url), { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });

	before(async () => {
		workspace = await fs.mkdtemp(path.join(os.tmpdir(), 'canvas-presentation-test-'));
		const manifest = JSON.parse(await fs.readFile(path.join(packageDir, 'canvas.json'), 'utf8'));
		client = new Client({ name: 'test', version: '1.0.0' });
		await client.connect(new StdioClientTransport({ command: manifest.server.command, args: manifest.server.args, cwd: packageDir, stderr: 'inherit' }));
	});

	after(async () => {
		await client?.close();
		await fs.rm(workspace, { recursive: true, force: true });
	});

	test('lists reserved tools and actions', async () => {
		const { tools } = await client.listTools();
		const names = tools.map(tool => tool.name).sort();
		assert.deepStrictEqual(names, [
			'add_element', 'add_slide', 'canvas_close', 'canvas_open', 'get_deck', 'get_selection',
			'move_slide', 'remove_element', 'remove_slide', 'set_deck', 'show_slide', 'update_element',
		]);
		for (const tool of tools.filter(candidate => !candidate.name.startsWith('canvas_'))) {
			assert.deepStrictEqual(tool.inputSchema.required.includes('instanceId'), true, tool.name);
			assert.ok(tool.description.length > 20, tool.name);
		}
	});

	test('canvas_open serves the page and is idempotent', async () => {
		const opened = await call('canvas_open', { instanceId: 'a', workspaceFolder: workspace });
		url = opened.structuredContent.url;
		assert.match(url, /^http:\/\/127\.0\.0\.1:\d+\//);
		const response = await fetch(url);
		assert.equal(response.status, 200);
		assert.match(response.headers.get('content-type'), /text\/html/);
		assert.match(await response.text(), /<html/);
		for (const asset of ['/app.mjs', '/vendor/reveal.mjs', '/vendor/reveal.css', '/vendor/theme.css']) {
			assert.equal((await fetch(new URL(asset, url))).status, 200, asset);
		}
		const again = await call('canvas_open', { instanceId: 'a', workspaceFolder: workspace });
		assert.equal(again.structuredContent.url, url);
		const defaultDeck = JSON.parse(await fs.readFile(path.join(workspace, 'presentation.deck.json'), 'utf8'));
		assert.equal(defaultDeck.slides.length, 1);
	});

	test('rejects bad hosts and non-JSON posts', async () => {
		// fetch() cannot override the Host header, so use node:http for the rebinding case.
		const rebindingStatus = await new Promise((resolve, reject) => {
			http.get(url, { headers: { Host: 'evil.example' } }, response => { response.resume(); resolve(response.statusCode); }).on('error', reject);
		});
		assert.equal(rebindingStatus, 403);
		const crossOrigin = await fetch(new URL('/api/mark', url), { method: 'POST', headers: { 'Content-Type': 'application/json', Origin: 'https://evil.example' }, body: '{"elementId":null}' });
		assert.equal(crossOrigin.status, 403);
		assert.equal((await post({ elementId: 5 })).status, 400);
		assert.equal((await post({ elementId: 'nope' })).status, 404);
		const plain = await fetch(new URL('/api/mark', url), { method: 'POST', headers: { 'Content-Type': 'text/plain' }, body: '{}' });
		assert.equal(plain.status, 415);
	});

	test('set_deck and get_deck round-trip and persist', async () => {
		const set = data(await call('set_deck', {
			instanceId: 'a',
			title: 'Demo',
			slides: [
				{ elements: [{ type: 'heading', text: 'Hello', level: 1 }, { type: 'bullets', items: ['one', 'two'] }] },
				{ id: 'keep', elements: [{ type: 'code', code: 'x < 1', language: 'js' }] },
			],
		}));
		assert.equal(set.deck.slides[1].id, 'keep');
		const got = data(await call('get_deck', { instanceId: 'a' }));
		assert.deepStrictEqual(got.deck, set.deck);
		assert.equal(got.mark, null);
		const onDisk = JSON.parse(await fs.readFile(path.join(workspace, 'presentation.deck.json'), 'utf8'));
		assert.deepStrictEqual(onDisk, set.deck);
		const leftovers = (await fs.readdir(workspace)).filter(name => name.endsWith('.tmp'));
		assert.deepStrictEqual(leftovers, []);
	});

	test('validation errors are tool errors', async () => {
		const badImage = await call('add_element', { instanceId: 'a', slideId: 'keep', element: { type: 'image', src: 'http://example.com/a.png' } });
		assert.equal(badImage.isError, true);
		const scriptImage = await call('add_element', { instanceId: 'a', slideId: 'keep', element: { type: 'image', src: 'javascript:alert(1)' } });
		assert.equal(scriptImage.isError, true);
		const unknown = await call('get_deck', { instanceId: 'nope' });
		assert.equal(unknown.isError, true);
		const noId = await call('get_deck', {});
		assert.equal(noId.isError, true);
	});

	test('a mark posted over HTTP is returned by get_selection', async () => {
		assert.deepStrictEqual(data(await call('get_selection', { instanceId: 'a' })).marked, false);
		const { deck } = data(await call('get_deck', { instanceId: 'a' }));
		const heading = deck.slides[0].elements[0];
		const response = await post({ elementId: heading.id });
		assert.equal(response.status, 200);
		const selection = data(await call('get_selection', { instanceId: 'a' }));
		assert.deepStrictEqual(selection, { marked: true, slideId: deck.slides[0].id, slideIndex: 0, element: heading });
	});

	test('update_element changes the element and notifies SSE clients', async () => {
		const { element } = data(await call('get_selection', { instanceId: 'a' }));
		const events = await fetch(new URL('/api/events', url));
		const reader = events.body.getReader();
		const decoder = new TextDecoder();
		let buffer = '';
		const nextUpdate = (async () => {
			for (; ;) {
				const { value, done } = await reader.read();
				if (done) { throw new Error('stream ended'); }
				buffer += decoder.decode(value, { stream: true });
				const match = /event: update\ndata: (.*)\n\n/.exec(buffer);
				if (match) { return JSON.parse(match[1]); }
			}
		})();
		await new Promise(resolve => setTimeout(resolve, 100));
		const updated = data(await call('update_element', { instanceId: 'a', elementId: element.id, fields: { text: 'Changed' } }));
		assert.equal(updated.element.text, 'Changed');
		const update = await nextUpdate;
		assert.equal(update.deck.slides[0].elements[0].text, 'Changed');
		assert.equal(update.mark.elementId, element.id);
		assert.equal(update.focusSlideId, update.deck.slides[0].id);
		await reader.cancel();
		const typeChange = await call('update_element', { instanceId: 'a', elementId: element.id, fields: { type: 'text' } });
		assert.equal(typeChange.isError, true);
	});

	test('slide and element editing actions', async () => {
		const added = data(await call('add_slide', { instanceId: 'a', position: 0, elements: [{ type: 'text', text: 'First' }] }));
		assert.equal(added.slide.index, 0);
		const moved = data(await call('move_slide', { instanceId: 'a', slideId: added.slide.id, position: 2 }));
		assert.equal(moved.slide.index, 2);
		const shown = data(await call('show_slide', { instanceId: 'a', index: 1 }));
		assert.equal(shown.index, 1);
		assert.equal((await call('show_slide', { instanceId: 'a', index: 9 })).isError, true);
		const el = data(await call('add_element', { instanceId: 'a', slideId: added.slide.id, element: { type: 'text', text: 'x' } }));
		const marked = await post({ elementId: el.element.id });
		assert.equal(marked.status, 200);
		await call('remove_element', { instanceId: 'a', elementId: el.element.id });
		assert.equal(data(await call('get_selection', { instanceId: 'a' })).marked, false);
		await call('remove_slide', { instanceId: 'a', slideId: added.slide.id });
		assert.equal(data(await call('get_deck', { instanceId: 'a' })).deck.slides.length, 2);
	});

	test('deck paths cannot escape the workspace folder', async () => {
		for (const deckPath of ['../outside.deck.json', path.join(os.tmpdir(), 'outside.deck.json')]) {
			const result = await call('canvas_open', { instanceId: 'escape', workspaceFolder: workspace, input: { deckPath } });
			assert.equal(result.isError, true, deckPath);
		}
		const nested = await call('canvas_open', { instanceId: 'nested', workspaceFolder: workspace, input: { deckPath: 'docs/talk.deck.json' } });
		assert.ok(nested.structuredContent.url);
		await fs.access(path.join(workspace, 'docs', 'talk.deck.json'));
		await call('canvas_close', { instanceId: 'nested' });
	});

	test('a corrupt deck file is reported and not overwritten', async () => {
		const corruptPath = path.join(workspace, 'corrupt.deck.json');
		const content = '{ "format": "canvas-presentation", "version": 1, "slides": [ oops';
		await fs.writeFile(corruptPath, content);
		const result = await call('canvas_open', { instanceId: 'bad', workspaceFolder: workspace, input: { deckPath: 'corrupt.deck.json' } });
		assert.equal(result.isError, true);
		assert.match(result.content[0].text, /not valid JSON/);
		assert.equal(await fs.readFile(corruptPath, 'utf8'), content);
		const wrongShape = '{"format":"canvas-presentation","version":1,"title":"t","slides":[]}';
		await fs.writeFile(corruptPath, wrongShape);
		assert.equal((await call('canvas_open', { instanceId: 'bad', workspaceFolder: workspace, input: { deckPath: 'corrupt.deck.json' } })).isError, true);
		assert.equal(await fs.readFile(corruptPath, 'utf8'), wrongShape);
	});

	test('canvas_close stops the HTTP server and is a no-op for unknown instances', async () => {
		assert.equal((await call('canvas_close', { instanceId: 'never-opened' })).isError, undefined);
		const closed = await call('canvas_close', { instanceId: 'a' });
		assert.equal(closed.isError, undefined);
		await assert.rejects(fetch(url));
		assert.equal((await call('get_deck', { instanceId: 'a' })).isError, true);
	});
});
