# Presentation canvas

A canvas package for the VS Code agent host: a slide deck shown in a web panel beside an agent chat. The agent edits slides and elements through tool calls and the page updates live. To point the agent at something, the user picks an element with the host's "Add Element to Chat" on the canvas tab. Slides are rendered with reveal.js, served locally with no CDN.

This targets a host feature (generic canvases in the agent host) that is still in development. The contract below is version 1 and may change.

## Contract v1

A canvas package is a folder with a static manifest plus an MCP server over stdio. The host reads the manifest to list the canvas without starting anything, starts the MCP server on first use, calls two reserved tools to open and close instances, and hands every other tool to the model as a canvas action.

`canvas.json` at the package root:

```json
{
	"version": 1,
	"id": "presentation",
	"displayName": "Presentation",
	"description": "One sentence.",
	"icon": "./icon.png",
	"inputSchema": { "type": "object", "properties": {} },
	"server": { "command": "node", "args": ["./server.mjs"] }
}
```

`icon` and `inputSchema` are optional; omit rather than null. `server` is launched with the package directory as cwd and speaks MCP over stdio. Never write to stdout except MCP frames; log to stderr. This package currently ships no `icon`.

The MCP server exposes these tools:

- `canvas_open` (reserved, called by the host, never shown to the model). Input `{ "instanceId": string, "input"?: object, "workspaceFolder"?: string }`. Returns structured content `{ "url": string, "title"?: string, "status"?: string }`, where `url` is an `http://127.0.0.1:<ephemeral port>/...` URL serving the canvas page. Idempotent: reopening the same `instanceId` returns the same live instance and state.
- `canvas_close` (reserved). Input `{ "instanceId": string }`. Stops what that instance owns. A no-op for unknown instances.
- Every other tool is an action the model calls. Each takes `instanceId` (string, required) plus its own parameters, has a description written for a model, and a JSON Schema. Expected failures are returned as MCP tool errors (`isError: true`) with a short message.

## Layout

- `canvas.json`, `server.mjs`: manifest and entry point (presentation-specific, no MCP wiring).
- `lib/canvasServer.mjs`: reusable helper exporting `createCanvas({ id, actions, open, onClose })` and `serve(canvas)`. It adds the reserved tools, injects `instanceId` into every action schema, converts thrown errors to tool errors, and closes open instances when stdin ends.
- `presentation/deck.mjs`: deck model, validation, id assignment, atomic file storage.
- `presentation/instance.mjs`: per-instance HTTP server, server-sent events.
- `presentation/web/`: the page (reveal.js is served from `node_modules`).

## Deck file

One JSON file per deck, so it is versionable and human-editable. The path comes from `canvas_open` `input.deckPath`, resolved against `workspaceFolder` when relative; paths that escape `workspaceFolder` are rejected. The default is `presentation.deck.json` in the workspace folder, or a temp directory when there is no workspace folder. A missing file is created with a single title slide. Writes are atomic (temp file in the same directory, then rename). A corrupt or invalid file is reported as an error and never overwritten. Edits made to the file by hand while the canvas is open are picked up within about a second.

```json
{
	"format": "canvas-presentation",
	"version": 1,
	"title": "Title",
	"slides": [{ "id": "s1a2b3c", "elements": [{ "id": "e4d5e6f", "type": "heading", "text": "Hello", "level": 1 }] }]
}
```

Element types: `heading` (`text`, `level` 1-3), `text` (`text`), `bullets` (`items`), `image` (`src`, `alt`; `src` must be an `https:` or `data:image/` URL), `code` (`code`, `language`). Slide and element ids are stable across edits and share one id space.

## Actions

- `get_deck`: the whole deck.
- `set_deck`: replace the whole deck; ids are assigned to anything without one; returns the deck.
- `add_slide`: optional `position` and initial `elements`.
- `remove_slide`: the last slide cannot be removed.
- `move_slide`
- `add_element`: to a slide, optional `position`.
- `update_element`: partial update (`fields`) of one element by id; type and id cannot change.
- `remove_element`
- `show_slide`: navigate the page by `slideId` or `index`.

Mutating actions return the changed slide or element.

## Page behaviour

The page follows server-sent events and re-renders on deck changes, staying on the current slide unless the agent just edited another one. All deck content is inserted as text, and an ARIA live region announces updates.

Every rendered element is a node with `id="el-<elementId>"` and `data-element-id="<elementId>"` (ids are restricted to `[A-Za-z0-9_-]`); every slide is a `section` with `id="slide-<slideId>"` and `data-slide-id`. The page has no selection of its own: selection is provided by the host's "Add Element to Chat". The host attaches the element's HTML path (each ancestor as `tag#id.class`) and its outer HTML. The picker may select an inner node such as one `li` of a bullets element, so the agent maps it to the deck element through `data-element-id` on that node or its nearest ancestor (`#el-<id>` in the path), and then uses that id with `update_element` or `remove_element`.

## Tests

```
npm install
npm test
```

`npm test` runs the Node built-in test runner against `server.mjs` through the MCP SDK stdio client. An optional real-browser check (needs `npx playwright install chromium`) is `npm run browser-check`.
