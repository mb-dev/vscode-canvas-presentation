// Manual end-to-end check in a real browser (requires: npx playwright install chromium).
// Drives the MCP server like the host would and the page like a user would.
import assert from 'node:assert/strict';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { chromium } from 'playwright';

const packageDir = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const workspace = await fs.mkdtemp(path.join(os.tmpdir(), 'canvas-presentation-browser-'));
const client = new Client({ name: 'browser-check', version: '1.0.0' });
await client.connect(new StdioClientTransport({ command: 'node', args: ['./server.mjs'], cwd: packageDir, stderr: 'inherit' }));
const call = async (name, args) => {
	const result = await client.callTool({ name, arguments: { instanceId: 'b', ...args } });
	assert.notEqual(result.isError, true, result.content?.[0]?.text);
	return result;
};
const browser = await chromium.launch();
try {
	const opened = await client.callTool({ name: 'canvas_open', arguments: { instanceId: 'b', workspaceFolder: workspace } });
	const url = opened.structuredContent.url;
	await call('set_deck', {
		title: 'Demo',
		slides: [
			{ id: 's1', elements: [{ id: 'title', type: 'heading', level: 1, text: 'Quarterly Review' }, { id: 'sub', type: 'text', text: 'Original subtitle' }] },
			{ id: 's2', elements: [{ id: 'points', type: 'bullets', items: ['<img src=x onerror=window.pwned=1>', 'Two'] }] },
		],
	});

	const page = await browser.newPage();
	const external = [];
	page.on('request', request => { if (!request.url().startsWith(new URL(url).origin) && !request.url().startsWith('data:')) { external.push(request.url()); } });
	const errors = [];
	page.on('pageerror', error => errors.push(String(error)));
	await page.goto(url);
	await page.waitForSelector('.reveal .slides section.present .el');
	console.log('reveal rendered; slides:', await page.locator('.slides > section').count());

	await page.click('[data-element-id="sub"]');
	await page.waitForSelector('[data-element-id="sub"].marked');
	const selection = JSON.parse((await call('get_selection', {})).content[0].text);
	assert.equal(selection.element.id, 'sub');
	console.log('clicked element marked; label =', await page.$eval('[data-element-id="sub"].marked', node => getComputedStyle(node, '::after').content));

	const reloads = [];
	page.on('framenavigated', () => reloads.push(1));
	await call('update_element', { elementId: 'sub', fields: { text: 'Changed by the agent' } });
	await page.waitForFunction(() => document.querySelector('[data-element-id="sub"]')?.textContent === 'Changed by the agent');
	assert.equal(reloads.length, 0, 'page must not reload');
	assert.ok(await page.locator('[data-element-id="sub"].marked').count(), 'mark survives the update');
	console.log('update_element applied live, no reload, mark kept');

	await page.keyboard.press('Escape');
	await page.waitForSelector('[data-element-id="sub"].marked', { state: 'detached' });
	assert.equal(JSON.parse((await call('get_selection', {})).content[0].text).marked, false);
	console.log('Escape cleared the mark');

	await page.focus('[data-element-id="title"]');
	await page.keyboard.press('Space');
	await page.waitForSelector('[data-element-id="title"].marked');
	assert.equal(await page.$eval('.slides section.present', node => node.dataset.slideId), 's1', 'Space on an element must not navigate');
	console.log('keyboard Space marked a focused element without navigating');

	await call('update_element', { elementId: 'points', fields: { items: ['Three'] } });
	await page.waitForFunction(() => document.querySelector('.slides section.present')?.dataset.slideId === 's2');
	console.log('page followed the agent to the edited slide s2');
	await call('show_slide', { index: 0 });
	await page.waitForFunction(() => document.querySelector('.slides section.present')?.dataset.slideId === 's1');
	console.log('show_slide navigated back to s1');

	await call('update_element', { elementId: 'points', fields: { items: ['<img src=x onerror=window.pwned=1>'] } });
	await page.waitForTimeout(300);
	assert.equal(await page.evaluate(() => window.pwned), undefined);
	assert.equal(await page.locator('.slides img').count(), 0);
	console.log('HTML in deck content stayed inert');

	console.log('live region text:', JSON.stringify(await page.textContent('#live')));
	await page.screenshot({ path: process.env.CANVAS_SCREENSHOT ?? path.join(workspace, 'shot.png') });
	console.log('page errors:', errors, 'external requests:', external);
	assert.deepStrictEqual(errors, []);
	assert.deepStrictEqual(external, []);
	console.log('BROWSER CHECK PASSED');
} finally {
	await browser.close();
	await client.close();
	await fs.rm(workspace, { recursive: true, force: true });
}
