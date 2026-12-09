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

	const ids = await page.$$eval('.slides [data-element-id]', nodes => nodes.map(node => [node.id, node.dataset.elementId]));
	assert.deepStrictEqual(ids, [['el-title', 'title'], ['el-sub', 'sub'], ['el-points', 'points']]);
	assert.deepStrictEqual(await page.$$eval('.slides > section', nodes => nodes.map(node => [node.id, node.dataset.slideId])), [['slide-s1', 's1'], ['slide-s2', 's2']]);
	assert.equal(await page.locator('.slides .el[tabindex], .slides .el[role]').count(), 0, 'elements are not focusable buttons');
	console.log('elements carry id="el-<id>" with data-element-id; slides carry id="slide-<id>"');

	await page.keyboard.press('ArrowRight');
	await page.waitForFunction(() => document.querySelector('.slides section.present')?.dataset.slideId === 's2');
	await page.keyboard.press('ArrowLeft');
	await page.waitForFunction(() => document.querySelector('.slides section.present')?.dataset.slideId === 's1');
	assert.equal(new URL(page.url()).hash, '', 'slide ids must not change the URL hash');
	console.log('keyboard navigation works with slide ids');

	const reloads = [];
	page.on('framenavigated', () => reloads.push(1));
	await call('update_element', { elementId: 'sub', fields: { text: 'Changed by the agent' } });
	await page.waitForFunction(() => document.querySelector('[data-element-id="sub"]')?.textContent === 'Changed by the agent');
	assert.equal(reloads.length, 0, 'page must not reload');
	assert.equal(await page.$eval('#el-sub', node => node.dataset.elementId), 'sub');
	await page.waitForFunction(() => /Presentation updated/.test(document.getElementById('live').textContent));
	console.log('update_element applied live, no reload, live region announced');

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
