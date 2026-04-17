# Doc Browser UI

Interactive document browser UI component for Sirion AgentOS agents. Displays CDRs and Contracts in an expandable tree with document version support, inline search (title + doc-name scan via Fuse.js), and file upload.

## Branches

| Branch | Behavior |
|--------|----------|
| `main` | **Dual-slot** — user picks a Base and a Deviation document for comparison. Outputs `documents_selected` with `{ slots: { base, deviation } }`. |
| `single-select` | **Single-select** — user picks one document. Outputs `document_selected` with `{ document: { ... } }`. |

## Files

| File | Purpose |
|------|---------|
| `index.html` | Entry point loaded inside an AgentOS iframe |
| `script.js` | All logic: API calls, state management, rendering, PostMessage protocol |
| `styles.css` | Component styles |
| `preview.html` | Local preview harness with test payloads (requires Sirion session for API calls) |

## PostMessage Protocol

### Inbound (`ui_component_render`)

The parent (AgentOS shell) sends a render message to configure the browser on open:

```json
{
  "type": "ui_component_render",
  "payload": {
    "initialTab": "CDR",
    "expandEntity": "CDR27577",
    "searchText": "MSA"
  }
}
```

### Outbound (`ui_component_user_message` + `ui_component_close`)

The component posts the selection back to the parent and closes itself.

## Deployment

The component is packaged as a ZIP and uploaded to AgentOS via the UI Tools API:

```
POST /agentos/api/ui-tools/tool-id/{toolId}/bundle
```

The deploy script (not included in this repo) handles cache-busting and upload.

## Local Preview

Open `preview.html` in a browser. API calls require an active Sirion session cookie — the preview is primarily useful for testing layout and PostMessage wiring.
