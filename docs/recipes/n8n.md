# n8n Recipe

Connect an n8n workflow to SUB/SWITCH through its OpenAI-compatible `/v1` endpoint.

Replace `<subswitch-host>`, `<lane-id>`, and `<PROXY_API_KEY>` with your own values. If `PROXY_API_KEY` is unset on SUB/SWITCH, any placeholder key works in the credential field.

## Option 1: OpenAI Chat Model node

Use n8n's built-in **OpenAI Chat Model** node when you want the standard LangChain chat model interface.

1. Add an **OpenAI Chat Model** node to the workflow.
2. Create an **OpenAI** credential and set:
   - **API Key:** `<PROXY_API_KEY>` (or any placeholder when SUB/SWITCH auth is disabled)
   - **Base URL:** `http://<subswitch-host>:8787/v1` (keep the `/v1` suffix)
3. Set **Model** to `<lane-id>` (a lane ID or alias configured in SUB/SWITCH).
4. Turn **Use Responses API** OFF so requests use Chat Completions.
5. Optional: assign a lane alias to the model if you want to change routes without editing the node.

## Option 2: HTTP Request node (explicit lane route)

Use the **HTTP Request** node when you need an explicit lane path or the `x-switch-client` attribution header.

- **Method:** `POST`
- **URL:** `http://<subswitch-host>:8787/v1/lanes/<lane-id>/chat/completions`
- **Headers:**
  - `Content-Type: application/json`
  - `Authorization: Bearer <PROXY_API_KEY>` when SUB/SWITCH auth is enabled
  - `x-switch-client: n8n` (optional)
- **Body (JSON):**

```json
{
  "model": "<lane-id>",
  "messages": [
    { "role": "user", "content": "<prompt>" }
  ]
}
```

You can import this minimal workflow and replace the placeholders after import:

```json
{
  "nodes": [
    {
      "parameters": {
        "method": "POST",
        "url": "http://<subswitch-host>:8787/v1/lanes/<lane-id>/chat/completions",
        "sendHeaders": true,
        "headerParameters": {
          "parameters": [
            { "name": "Content-Type", "value": "application/json" },
            { "name": "x-switch-client", "value": "n8n" }
          ]
        },
        "sendBody": true,
        "specifyBody": "json",
        "jsonBody": "={\"model\":\"<lane-id>\",\"messages\":[{\"role\":\"user\",\"content\":\"<prompt>\"}]}",
        "options": {}
      },
      "id": "subswitch-chat",
      "name": "SUB/SWITCH Chat",
      "type": "n8n-nodes-base.httpRequest",
      "typeVersion": 4.2,
      "position": [0, 0]
    }
  ],
  "connections": {}
}
```

## Verify the connection

Run a single request against your lane from the machine hosting n8n:

```bash
curl -sS http://<subswitch-host>:8787/v1/lanes/<lane-id>/chat/completions \
  -H 'Content-Type: application/json' \
  -H 'x-switch-client: n8n' \
  -d '{"model":"<lane-id>","messages":[{"role":"user","content":"<prompt>"}]}'
```

A successful response returns an OpenAI-compatible `choices` array and `x-switch-*` headers identifying the lane and upstream provider. If you get `401`, check that the credential matches `PROXY_API_KEY` (or leave auth disabled on a trusted network). If you get `404`, confirm the lane ID exists and that the OpenAI node Base URL does not include `/chat/completions`.

See [`docs/kb/integrations.md`](../kb/integrations.md) for other clients and [`docs/routing-guide.md`](../routing-guide.md) for lane configuration.
