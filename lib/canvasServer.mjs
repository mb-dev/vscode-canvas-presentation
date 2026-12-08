// Generic canvas package helper: wires actions and open/close into an MCP stdio server.
// Never write to stdout from here except through the MCP transport; log to stderr.
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { CallToolRequestSchema, ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js';

/** An expected failure. Reported to the caller as an MCP tool error with this message. */
export class CanvasError extends Error { }

const instanceIdSchema = { type: 'string', minLength: 1, description: 'The canvas instance to operate on.' };

function toolError(message) {
	return { isError: true, content: [{ type: 'text', text: message }] };
}

function jsonResult(value) {
	return { content: [{ type: 'text', text: JSON.stringify(value) }] };
}

function requireInstanceId(args) {
	if (!args || typeof args.instanceId !== 'string' || args.instanceId.length === 0) {
		throw new CanvasError('instanceId is required and must be a non-empty string.');
	}
	return args.instanceId;
}

/**
 * Describes a canvas.
 * @param {{ id: string, actions: Array<{ name: string, description: string, inputSchema?: object, handler: (ctx: { instanceId: string, input: object }) => unknown }>, open: (ctx: { instanceId: string, input: object, workspaceFolder?: string }) => Promise<{ url: string, title?: string, status?: string }>, onClose?: (ctx: { instanceId: string }) => unknown }} options
 */
export function createCanvas({ id, actions, open, onClose }) {
	const names = new Set(['canvas_open', 'canvas_close']);
	for (const action of actions) {
		if (names.has(action.name)) {
			throw new Error(`Duplicate or reserved action name: ${action.name}`);
		}
		names.add(action.name);
	}
	return { id, actions, open, onClose, openInstances: new Set() };
}

function listTools(canvas) {
	const tools = [
		{
			name: 'canvas_open',
			description: 'Reserved: called by the host to open a canvas instance. Idempotent per instanceId.',
			inputSchema: {
				type: 'object',
				properties: {
					instanceId: instanceIdSchema,
					input: { type: 'object', description: 'Canvas-specific open input.' },
					workspaceFolder: { type: 'string', description: 'Absolute path of the workspace folder, if any.' },
				},
				required: ['instanceId'],
			},
			outputSchema: {
				type: 'object',
				properties: { url: { type: 'string' }, title: { type: 'string' }, status: { type: 'string' } },
				required: ['url'],
			},
		},
		{
			name: 'canvas_close',
			description: 'Reserved: called by the host to close a canvas instance. No-op for unknown instances.',
			inputSchema: { type: 'object', properties: { instanceId: instanceIdSchema }, required: ['instanceId'] },
		},
	];
	for (const action of canvas.actions) {
		const schema = action.inputSchema ?? { type: 'object', properties: {} };
		tools.push({
			name: action.name,
			description: action.description,
			inputSchema: {
				...schema,
				type: 'object',
				properties: { instanceId: instanceIdSchema, ...(schema.properties ?? {}) },
				required: ['instanceId', ...(schema.required ?? []).filter(name => name !== 'instanceId')],
			},
		});
	}
	return tools;
}

async function callTool(canvas, name, args) {
	try {
		if (name === 'canvas_open') {
			const instanceId = requireInstanceId(args);
			const input = args.input ?? {};
			if (typeof input !== 'object' || Array.isArray(input)) {
				throw new CanvasError('input must be an object.');
			}
			if (args.workspaceFolder !== undefined && typeof args.workspaceFolder !== 'string') {
				throw new CanvasError('workspaceFolder must be a string.');
			}
			const result = await canvas.open({ instanceId, input, workspaceFolder: args.workspaceFolder });
			canvas.openInstances.add(instanceId);
			const structured = { url: result.url };
			if (result.title !== undefined) { structured.title = result.title; }
			if (result.status !== undefined) { structured.status = result.status; }
			return { structuredContent: structured, content: [{ type: 'text', text: JSON.stringify(structured) }] };
		}
		if (name === 'canvas_close') {
			const instanceId = requireInstanceId(args);
			if (canvas.openInstances.delete(instanceId)) {
				await canvas.onClose?.({ instanceId });
			}
			return jsonResult({ closed: true });
		}
		const action = canvas.actions.find(candidate => candidate.name === name);
		if (!action) {
			throw new CanvasError(`Unknown tool: ${name}`);
		}
		const instanceId = requireInstanceId(args);
		const { instanceId: _ignored, ...input } = args;
		const result = await action.handler({ instanceId, input });
		return jsonResult(result ?? { ok: true });
	} catch (error) {
		if (!(error instanceof CanvasError)) {
			console.error(error);
		}
		return toolError(error instanceof Error ? error.message : String(error));
	}
}

/** Runs the canvas as an MCP server over stdio. Resolves once the transport is connected. */
export async function serve(canvas) {
	const server = new Server({ name: `canvas-${canvas.id}`, version: '1.0.0' }, { capabilities: { tools: {} } });
	server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: listTools(canvas) }));
	server.setRequestHandler(CallToolRequestSchema, async request => callTool(canvas, request.params.name, request.params.arguments ?? {}));

	let shuttingDown = false;
	const shutdown = async () => {
		if (shuttingDown) { return; }
		shuttingDown = true;
		for (const instanceId of [...canvas.openInstances]) {
			canvas.openInstances.delete(instanceId);
			try { await canvas.onClose?.({ instanceId }); } catch (error) { console.error(error); }
		}
		process.exit(0);
	};
	process.stdin.on('end', shutdown);
	process.stdin.on('close', shutdown);
	process.on('SIGTERM', shutdown);
	process.on('SIGINT', shutdown);

	await server.connect(new StdioServerTransport());
}
