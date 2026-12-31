# Frequently Asked Questions

Short answers to common questions about SUB/SWITCH, checked against the code.

## Getting started

### What are the first steps after cloning the repo?

1) Copy `.env.example` to `.env`. 2) Put at least one provider key in `.env`. 3) Run: `node src/server.mjs`. 4) Open http://localhost:8787 in a browser. There is no npm install step.

### Do I need to run npm install?

Not needed. SUB/SWITCH uses only what is built into Node.js. Start it with: `node src/server.mjs`.

### Which Node version do I need?

SUB/SWITCH needs Node 20 or newer, and Node 22 or newer is recommended. Node 18 is too old and is not supported. Update Node first, or use Docker, which brings its own Node.

### Where do I put my API keys?

API keys go in the `.env` file in the SUB/SWITCH folder: `GOOGLE_GENERATIVE_AI_API_KEY` for Gemini, `GROQ_API_KEY` for Groq, `OPENAI_API_KEY`, `OPENROUTER_API_KEY`. Restart SUB/SWITCH after you edit `.env` by hand. You can also enter keys in the dashboard under Full Config, which needs no restart. Do not put keys in `config.json`.

### Can I start it without any provider keys?

Yes, SUB/SWITCH starts and the dashboard opens with no provider keys. It creates a default config. AI requests fail until you add a key or set up a local Ollama model.

### Which port does it use, and how do I change it?

SUB/SWITCH listens on port 8787 by default. To change it, set PORT in `.env` and restart. With Docker, change the left number of the ports line in `docker-compose.yml` instead, for example "9000:8787".

### Which example config should I pick?

chat-cloud-plus-ollama uses Gemini with a local Ollama model as backup; pick it for general chat. coding-agent-dual-cloud uses Gemini with Groq as backup; pick it for coding tools. homelab-local-only uses only a local Ollama model, no cloud keys; pick it to keep everything at home. Load one with: `node src/server.mjs --init <name>`. Add --force to replace an existing config.

### How do I check that the server is running?

Open http://localhost:8787 in a browser; if the dashboard appears, it runs. In a terminal: curl http://localhost:8787/health/liveness answers {"status":"ok"}. If nothing answers, look at the log: docker logs subswitch with Docker, or journalctl -u subswitch with systemd. The --check command only tests the config; it does not show whether the server runs.

### What Base URL, API key and model name do I give my app?

Base URL is `http://<address>:8787/v1`. Do not add /chat/completions. API key is your `PROXY_API_KEY`, or any text if you did not set one. Model is a lane ID or an alias.

## Providers, lanes and models

### What's the difference between a provider and a lane?

A provider is a company or server that runs models, with its address and key, such as Gemini, Groq or Ollama. A lane is a named route that your apps call. It holds an ordered list of models, and those models can come from several providers.

### How do I add a second lane?

In the dashboard open Full Config, click "+ Add Channel" (channel means lane), give it an id, add its models and save. The change is live at once, without a restart. Apps can then use the lane id as the model name.

### Can two lanes share the same alias?

Aliases must be unique. Two lanes cannot share the same alias: the config check reports an error "Duplicate alias". An alias also cannot be the same as the id of another lane.

### Can two lanes be the default?

Only one lane can be the default. If two lanes are marked `isDefault`, saving is refused. If the file is edited by hand, SUB/SWITCH keeps the first one as default and ignores the others.

### What's the difference between apiKeyEnv and apiKeys?

`apiKeyEnv` and `apiKeys`: `apiKeyEnv` is the name of the environment variable that holds the one main key of a provider. `apiKeys` is a list of extra keys for the same provider; if one key is out of quota, SUB/SWITCH tries the next. Use env in each entry, not key, so the real key stays in `.env`.

### How do I add a backup key to a provider?

Put the second key in `.env`, for example GROQ_API_KEY_2=your-key. Then add it to the provider in `config.json`: `"apiKeys": [{ "id": "backup", "env": "GROQ_API_KEY_2" }]`. env is the name of the variable, not the key. When one key is out of quota, SUB/SWITCH tries the next. Keys of the same organization often share one quota, so a second key may not help.

### How do I set up Cloudflare?

Set `CLOUDFLARE_ACCOUNT_ID` and `CLOUDFLARE_API_TOKEN` in `.env`, then restart. The provider "cloudflare" is built in, so you only add its models to a lane. Both values are needed.

### What is the Gemini baseUrl?

https://generativelanguage.googleapis.com/v1beta/openai. It is already set for the built-in gemini provider, so you normally only add `GOOGLE_GENERATIVE_AI_API_KEY`.

### How do I add Ollama as a local fallback?

In Full Config turn on the local fallback, enter the address, for example http://192.168.1.50:11434/v1, and the model name, for example qwen3:4b-instruct. Then set `onExhausted` of the lane to `fallback_local`. Ollama is then used only when every other model of the lane fails. Inside Docker, use http://host.docker.internal:11434/v1 for Ollama on the same machine, not localhost.

### How do I find valid model IDs and replace a dead one?

In the dashboard open Full Config and use "Discover & Add Models" for the provider. It asks the provider for its current list. The same list is at `GET /api/discover-models?provider=groq`. Add a valid model, then remove the dead one from the lane.

### How do I change the request timeout of a lane?

Set `timeoutMs` on the lane under Full Config, in milliseconds. The default is 120000, which is 2 minutes. Raise it if good answers are cut off, for example with a slow local model. Lower it if you want to move to the next model sooner.

### What is contextFloor?

`contextFloor`: the largest prompt, in tokens, that every model in the lane can take. SUB/SWITCH works it out from the smallest `contextWindow` in the lane and shows it to apps. Set it by hand only if that number is missing or wrong. It is information; it does not make a model accept longer prompts.

### Is maxChainSpend per attempt, per request or per day?

`maxChainSpend`: a limit in US dollars for one request, counting all its attempts together. It is not per attempt and not per day. The cost is an estimate. When the next model would go over the limit, it is skipped with the reason `fallback_cost_limit_exceeded`.

### How do I check my config before a restart?

Run `node src/server.mjs --check` in the SUB/SWITCH folder. It reads data/config.json, does not start the server and changes nothing. ERROR lines must be fixed; WARN lines are advice. With Docker: `docker exec subswitch node src/server.mjs --check`.

### Will an old config still load?

`schemaVersion` is the version number of the config format, now 2. An older config that has lanes still loads: SUB/SWITCH fills in missing settings and sets the number to 2.

## Routing

### What is x-switch-lane and where do I put it?

`x-switch-lane`: an HTTP request header that your app sends to pick a lane, with the id or alias of the lane as its value: `x-switch-lane: <lane id>`. Put it in the "custom headers" setting of the app. If the app has no such setting, use the lane id as the model name instead. A lane in the URL path wins over this header.

### What does x-switch-matched-by tell me?

`x-switch-matched-by`: a response header that says why this lane was chosen. path = lane in the URL. header = `x-switch-lane`. `body_model` = the model name was a lane id or alias. `task_rule` = a task rule matched. default = nothing matched, so the default lane was used.

### How do aliases work?

Extra names for a lane. If the app sends "model": "coder" and a lane has the alias coder, that lane handles the request. Capital letters do not matter. The lane then picks the real model from its own list.

### What happens if my app sends a real model name such as gpt-4o?

If the model name in the request, such as gpt-4o, is not a lane id or an alias, SUB/SWITCH ignores it. Task rules are tried next, then the default lane. The answer comes from a model of that lane, not from gpt-4o. To send such requests to a certain lane, add that name as an alias of the lane.

### Why do requests go to the wrong lane?

Open the request with Inspect and read "matched via". The order is: lane in the URL path, `x-switch-lane` header, model name that is a lane id or alias, task rules, default lane. "default" means that nothing matched; check the spelling of the lane id. "task_rule" means that the text matched a rule; make the pattern more exact or set `matchField` to system.

### How do I write a task rule for a system prompt?

`{ "id": "dj", "pattern": "you are a radio dj", "matchField": "system", "lane": "live-dj", "label": "dj" }`. The match ignores capital letters. Add it in the dashboard under Full Config with "+ Add Rule". It is used only when the request did not name a lane itself.

### What is the difference between matchField system and messages?

`matchField` says where a task rule looks for its text. system = only the system prompt. messages = all messages, the system prompt and the chat text together. tools = the tool names. any = messages and tools. If a rule matches too often, use system. The first rule that matches wins, so order matters.

### Which strategy should I use?

Not sure = auto, the default. One favorite model with backups = priority. Several equal free quotas = `round_robin`. Speed matters = `fastest_healthy`. Cost matters = `cheapest_healthy`. Quota limits are entered and you want to use the emptiest one = `quota_headroom`. Cheap model first and a better one only if the answer is bad = cascade.

### Why does my lane take turns instead of using my order?

The strategy is `auto`. It follows your order only while things are healthy. When two or more models are cooling down, or one is paused for more than 5 minutes, it takes turns through all ready models, except those marked as weaker under Full Config. Those answer only when none of the others can. The dashboard shows "Auto · Stressed". A pause because the daily quota is used up does not count, unless you turn on `countDailyQuotaAsStress` under Full Config, Defaults. After a restart such a pause does count until it ends. To keep your order always, set the strategy to priority, and remove models that are almost always paused.

### Which settings are for one lane and which for all lanes?

For one lane: models, strategy, timeout, aliases, `onExhausted`, spending limits, prices, hedging, schema and the lane features. For all lanes: the policy with all its rules, all cooldown settings, `maxEvents`, request limits, the local fallback and `imagesPassthrough`. A setting for all lanes cannot be changed for one lane or one provider only.

### Should the Assistant use the same model as my other lanes?

Better not. A model that is paused after an error is paused in every lane, and both lanes use up the same quota. Give the assistant lane a model that your important lanes do not use, and a second model from another provider as a backup.

### What if the local fallback names a model that Ollama does not have?

The fallback fails too, because Ollama answers that the model does not exist, and the request fails. There is no other model after the local fallback. Check the name with `ollama list`, and download it with `ollama pull`.

### When should I use round_robin instead of priority?

`round_robin` or priority: use priority when one model is clearly your favorite and the others are backups. Use `round_robin` when the models are about equally good and you want to spread the use, so that each free quota lasts longer.

### What's the difference between cascade and priority?

Both start with the first model. priority moves on only when a request fails. cascade also checks the answer, and moves to the next model if the answer is empty, has broken tool arguments or does not match the requested JSON schema. By default it moves up at most 2 times.

### Why does fastest_healthy behave like auto at first?

`fastest_healthy`: its score is the middle response time (p50, not p95) x (1 + error rate); the lowest score goes first. It needs 10 finished requests for every active model in the lane. Until then it works like auto. This is the cold start. The counts are lost in a restart, so it starts again after one.

### Does hedgeAfterMs work on streaming requests?

`hedgeAfterMs`: if the first model has not answered after this many milliseconds, a second model is asked too, and the first good answer wins. It does not work on streaming requests, on requests with an Idempotency-Key, or if the lane has only one model. It can cost extra, because two models may run.

### What is sessionAffinity?

`sessionAffinity`: keeps one conversation on the same model as long as it works, which helps the prompt cache of the provider. It is off by default. Turn it on for the lane, and let the app send the header `x-switch-session-id`, or `prompt_cache_key` in the request.

### Why are answers slow?

Open a slow request with Inspect and look at the attempts. If the first model waited a long time and failed, lower `timeoutMs` of the lane or move that model down. If one attempt was slow by itself, the model or the provider is slow; try `fastest_healthy`. A local model without a graphics card is always slow.

## Errors and cooldowns

### Which model answered my last request?

Open the request in Monitor with Inspect. It shows the model and the provider that answered, and each attempt before it with its error. The same is in the response headers `x-switch-model-used`, `x-switch-provider` and `x-switch-fallback`.

### Why did it use the wrong model?

Usually an earlier model failed, was cooling down or was bypassed, so the next one answered. Other reasons: the strategy of the lane is not priority, or the request went to another lane. Open the request with Inspect: it shows the lane, "matched via", and each attempt with its error.

### Why does a Gemini model need no provider prefix?

A model name without `provider:` always goes to Gemini. Models of every other provider need the prefix, for example `groq:openai/gpt-oss-120b`. So a Groq model written without `groq:` would be sent to Gemini and fail.

### Can I test failover with a model name that does not exist?

Yes. The provider answers 404, SUB/SWITCH tries the next model, and the wrong model rests for 1 hour. It counts as a setup error, so it sends an alert email if alerts are on. Test Models or an own test lane is a cleaner way. Remove the wrong model afterwards.

### Does Ollama have to run for other providers to work?

No. Each provider works on its own. Ollama is needed only if a lane contains an `ollama:` model or uses the local fallback. If it is not running, those attempts fail and the next model is tried.

### What happens if a lane has only one model and it is down?

The request fails, because there is no other model to try. If the server does not answer at all, for example because Ollama is not running, each request fails with an error and works again as soon as the server is back. After a 429, a used-up quota, a key error or a 503 the model also cools down, and the lane answers 503 until the pause is over. If `onExhausted` is `fallback_local` and the local fallback is set up, that model is used. Add a model from another provider to protect the lane.

### Does a timeout or a connection error move on to the next model?

Yes, for every provider, Ollama too. Both belong to the error class `TRANSIENT_UPSTREAM`. For a streamed answer this works only before the first part has been sent to your app.

### Why did my request not fail over to the next model?

1) The request itself was bad (other 4xx errors) or was refused for safety, so another model is not tried. 2) The streaming answer had already started. 3) The lane has only one model, or the others are cooling down or bypassed. 4) A limit stopped it: `maxAttempts`, `maxChainSpend` or a policy. 5) `continuityPolicy` is preserve. Open the request with Inspect to see each attempt and its reason.

### Why does my lane return 503?

No model in the lane could answer. The usual reason is that all of them are cooling down or bypassed (`all_cooling_down`). Look at `x-switch-degraded-reason`, or open the request with Inspect. Then wait for the Retry-After time, fix the cause and click Clear Cooldowns, or add another provider or a local fallback. If one provider has a 503 of its own, SUB/SWITCH normally moves to the next model.

### What should I check for a 401 error?

The error class is `AUTH_CONFIG`. The provider refused the key. The model rests for 1 hour and the next model is used. Check that the key in `.env` is right, has no spaces or quotes around it, and belongs to this provider. Restart after editing `.env` by hand, then click Clear Cooldowns. If the 401 says "Invalid or missing `PROXY_API_KEY`", the key of your app is wrong, not the key of the provider.

### Why is CONTENT_FILTER not retried on another model?

The provider refused the request for safety reasons. This is on purpose not sent to another model: a refusal is a decision, not a fault, and SUB/SWITCH does not help to get around it. No cooldown starts. Change the prompt or the input.

### What's the difference between RATE_LIMIT and QUOTA_EXHAUSTED?

`RATE_LIMIT` means too many requests in a short time, such as a minute. The model rests for about a minute, or as long as the provider asks. `QUOTA_EXHAUSTED` means the allowance of the day or the plan is used up, or the account has no credit. The model rests for 1 hour or longer. In both cases SUB/SWITCH moves to the next model.

### How do I stop getting 429 errors?

First see which kind it is, with Inspect. Per-minute limit (`RATE_LIMIT`): spread the use with `round_robin` or `quota_headroom`, or send fewer requests at once. Daily quota (`QUOTA_EXHAUSTED`): add a model from another provider, or a local fallback; waiting is the only other cure. SUB/SWITCH already moves to the next model by itself, so a 429 matters only if every model in the lane has one.

### What is using up my quota?

Look at Monitor in the dashboard; the client label and the lane show which app sends the most requests. Typical causes: an app that retries in a loop, a scheduled job, long prompts, or the same key used by another program, which SUB/SWITCH cannot see. Give each app its own lane to tell them apart.

### Why is a cooldown 24 hours?

24 hours is the longest wait allowed (`maxQuotaCooldownMs`), not the normal one. It happens when the provider says the daily quota is used up and asks for a long wait. Without a wait time from the provider, the cooldown is 1 hour (`quotaCooldownMs`). Set `maxQuotaCooldownMs` lower, for example 3600000 for 1 hour, if you want earlier tries. Trying early does no harm, but fails while the quota is still empty.

### When should I turn on alignDailyQuotaToUtcReset?

`alignDailyQuotaToUtcReset`: off by default. If on, a model whose daily quota is used up rests until the provider's reset time, or until midnight UTC if the provider gives none. Turn it on only if your provider resets its quota at midnight UTC. Leave it off for limits that refill bit by bit, because the model would rest too long.

### What is x-switch-degraded-reason?

`x-switch-degraded-reason`: a response header with a short code for why the request did not go as planned, for example 429, timeout or `all_cooling_down`. You see it in the response headers in your app or curl, and in the dashboard when you open the request with Inspect.

### Why is the bar at the top of the dashboard amber?

The bar at the top turns amber when at least one model is cooling down. SUB/SWITCH still works if other models are ready. Click the bar to see which lanes are affected and how many models are ready. A banner that says "Durability compromised" is more serious: SUB/SWITCH cannot write its ledger, so check that the disk is not full, then restart.

### What are 529 errors and x-switch-shed?

SUB/SWITCH itself is too busy and refuses the request, to protect the ones already running. The response has `x-switch-shed: true` and a Retry-After time. It happens only if you set limits with `MAX_IN_FLIGHT_GLOBAL`, `MAX_IN_FLIGHT_STREAM`, `MAX_IN_FLIGHT_NON_STREAM` or `MAX_IN_FLIGHT_PER_CHANNEL` in `.env`. Wait and try again, or raise the limit. `MAX_QUEUE_DEPTH` lets requests wait in line instead of being refused. You can also set them under `admission` in `config.json`; a value in `.env` wins. Restart after a change.

### What do preserve and best-effort mean in continuityPolicy?

`continuityPolicy`: it matters only for requests that depend on state kept at one provider. preserve = do not move such a request to another provider; if that would be needed, answer 409 `continuity_unportable`. best-effort (the default) = move it anyway, drop the state id and mark the answer as degraded.

## Tool calls and streaming

### What is the tool-call ledger, and what is an orphaned tool call?

A list of the tool calls that models asked for, and whether the result came back. A call is orphaned when no result was seen after 2 minutes (`toolLedgerOrphanThresholdMs`). SUB/SWITCH only watches; your app runs the tools.

### How do I resolve an orphaned tool call?

In the dashboard open System, then Ledger, tick "Orphans only" and click Resolve on the row. This only marks the entry as done. It does not run the tool. Check first whether the app did run it.

### What happens when tool_calls index numbers collide?

`tool_calls` index collisions: some providers give two parallel tool calls the same index number while streaming, which mixes them up in the app. SUB/SWITCH gives each call its own index before it passes them on.

### What is the idempotency_token event for?

`idempotency_token`: an extra event at the end of a stream with tool calls, sent when the app gave no Idempotency-Key. The app can send that token with a retry, so that the same work is not done twice. Apps that do not use it can ignore it.

## Assistant

### Why does it say 404 assistant_not_configured?

There is no lane with the id "assistant" yet. Open the Assistant in the dashboard and click Auto-configure, check the preview, then "Confirm & Save". Searching the docs works without that lane.

### Does the Assistant need a special model?

No special model is needed. Any model that works in SUB/SWITCH can be used, also a local one from Ollama. Auto-configure has the choice "Local-only (Ollama)". Small local models can be slow and make more mistakes in config suggestions.

### Does the Assistant remember my questions when I reload the page?

Yes, in the same browser tab. The conversation is kept until you close the tab. "Undo last change" is lost when you reload.

### How do I see where an Assistant answer came from?

Every answer has a tag and lists its sources: documentation entries, or the live data that was read, such as errors or cooldowns. The tool-call ledger is something else: it is about tools that your own apps use.

### The Assistant gave me a wrong answer. What can I do?

Open the source under the answer and check it there. Ask again with the exact name of the setting or the error text. Do not click Apply if a suggested change looks wrong. If the documentation itself is wrong, please report it on the Discord.

### Does the Assistant still work if its own model is down?

Partly. Live answers, such as errors, cooldowns and your lanes, and word-for-word answers from the FAQ need no model and still work. For other questions you get only search results from the documentation, and Suggest Config does not work. Add a second model to the assistant lane to avoid this.

### Which questions can the Assistant answer without an AI model?

Questions about the live state are answered from SUB/SWITCH itself, with no AI model, for example "last 5 errors", "how many 503s", "active cooldowns" or "how many routes do I have configured?". This works even without the assistant lane.

### What is Suggest Config?

A button in the Assistant. You describe a change in words, and the assistant lane proposes a config change. You see the difference first; nothing is saved. In this beta the Apply button is switched off, so you make the change yourself under Full Config. It needs the assistant lane.

### Why is Apply disabled in the Assistant?

It is switched off by default while Suggest Config is in beta: a wrong change could break a lane. Make the change yourself under Full Config. To switch the button on, set `ASSISTANT_APPLY=on` in `.env` and restart. If it is switched on but still disabled: 1) The suggested change failed the config check. 2) The model did not answer, so only search results are shown (`search_only`). 3) The answer has citations that could not be verified. The message above the suggestion says which one. Ask again with a more exact request, or make the change under Full Config.

### What does Undo do after Apply?

It matters only if you switched Apply on with `ASSISTANT_APPLY=on`. It puts back the settings from before the last change that you applied in the Assistant. It shows the difference first and asks you to confirm. It works only for the last change, and only until you reload the page. It restores the whole earlier config, so changes that you made elsewhere since then, for example under Routes, go back too.

### How do I undo a change made by the Assistant?

Open the Assistant and click "Undo last change", look at the difference, then confirm. It works only for the last change, and only while the page has not been reloaded. After that, change the setting back under Full Config.

### What do the unverifiedReason values mean?

`unverifiedReason` values: `empty_answer`, `insufficient_context`, `no_citations_present` (the model named no source), `not_in_retrieved_set` (it named a source that was not given to it), `not_in_index`, sha256_mismatch (the docs index is out of date), `quote_not_found` (the quoted words are not in the source), `header_mismatch` (it named an x-switch header that the source does not have). Unverified means: check the answer yourself.

### What do the tags on Assistant answers mean?

Provenance tags in the Assistant say where an answer came from. "Live state · 0 tokens" = read directly from the running SUB/SWITCH, such as recent errors or cooldowns, with no AI model. "Grounded docs" = written by the model from the documentation. "Hybrid (live + docs)" = both.

## Security and privacy

### Is subswitch secure?

SUB/SWITCH is made for a trusted home network. The dashboard needs a login, and every person has a role. The `/v1` addresses for apps are open on your network until you set `PROXY_API_KEY` in `.env`. Do not open port 8787 to the internet. For access from outside use a reverse proxy with HTTPS or a VPN. Keys stay in `.env`, passwords are stored only as hashes, and there is no telemetry.

### How do I log in for the first time?

Open the dashboard. When there is no admin yet, it asks for a setup code, a name and a password of at least 10 characters. The setup code is in the log of SUB/SWITCH: with systemd use `journalctl -u subswitch | grep "setup code"`, with Docker use `docker logs`. The code works once. Did you already have `ADMIN_PASSWORD` in `.env`? Then log in with the name `admin` and that password.

### How do I set an admin password?

Each person has an own account with a password. Click your name at the top of the dashboard, then "Change my password". `ADMIN_PASSWORD` in `.env` still works as a shared login with the name `admin`, and for scripts. You can remove it when you have an admin account of your own. `PROXY_API_KEY` is separate: it protects the `/v1` addresses that apps use.

### I forgot my password. How do I get back in?

Another admin can set a new one: click the name at the top, "Users and roles", then "New password". When nobody can log in, use the server itself. In the folder of SUB/SWITCH run `node src/server.mjs --reset-password "Your Name"` and type a new password. No restart is needed. If the name does not exist yet, this creates it as an admin.

### How do I add a user?

Click your name at the top of the dashboard, then "Users and roles". Type a name and a first password, choose a role and click "Add user". Only an admin can do this. The new user can change the password from the menu with their name.

### Which roles are there?

Three. Viewer: sees lanes, errors and costs and asks the Assistant, but does not see what apps asked or answered. Operator: also clears cooldowns, pauses and tests models and reads requests. Admin: everything, including settings, keys and users. The server checks the role on every request.

### Why does it say too many wrong passwords?

After 5 wrong passwords for a name you wait 30 seconds, and each further one doubles that, up to 15 minutes. Wait, then try again. The right password also has to wait. An hour without a wrong password clears the count.

### How long do I stay logged in?

7 days after you last used the dashboard, and 30 days at most. A restart or an update does not log you out. A new password, a closed account or "Log out" ends it at once.

### Do my apps need to log in?

No. Apps use the `/v1` addresses, which never ask for a user or a role. If `PROXY_API_KEY` is set, they send that key.

### Is PROXY_API_KEY required?

No, it is optional. Without it, everyone on your network can use the `/v1` addresses. If you set it, every app must send that value as its API key. It has nothing to do with the logins for the dashboard.

### Are my API keys logged or shown to the Assistant?

They stay in `.env`. They are not written to the event log and are not given to the assistant, which gets only cleaned-up status information. Logs show a short made-up id such as `k_1a2b3c4d`. Note: the text of prompts and answers can be stored in data/events.json for Inspect, so do not put secrets in prompts.

### Is there any telemetry?

No, there is none. The update checker is off by default. If you turn it on, it asks the address in `SUBSWITCH_UPDATE_URL` once every 24 hours for the newest version. It sends no usage data and no instance id.

### What does subswitch not guarantee?

SUB/SWITCH does not run your tools and cannot promise that a tool action happens exactly once; your app must take care of that. It cannot promise that two runs give the same answer text, because the models vary; only the choice of model can be repeated. It does no billing and has no separate user accounts.

## Operations and logs

### Which Docker volumes do I mount?

Mount one folder, ./data to /app/data. It holds the config, events, cooldowns and quota counts. The `.env` file is given with `env_file`, not as a volume. Without the data volume all settings are lost when the container is replaced.

### Where is data stored?

In the data folder inside the SUB/SWITCH folder (/app/data in Docker, /opt/subswitch/data with the Proxmox installer). `config.json` = settings, `events.json` = recent events, `cooldowns.json` = active cooldowns, `capacity.json` = quota counts. Keys are in `.env`, outside that folder.

### How do I change the config file path?

Set `CONFIG_FILE_PATH` in `.env`, for example `CONFIG_FILE_PATH=/etc/subswitch/config.json`, and restart. The folder must exist and SUB/SWITCH must be allowed to write to it. `EVENTS_FILE_PATH`, `ACCOUNTS_FILE_PATH`, `COOLDOWNS_FILE_PATH` and `CAPACITY_FILE_PATH` work the same way.

### How do I upgrade without losing my config?

Settings are in data/ and `.env`, and an update does not touch them. Copy both first as a backup. Docker: docker compose pull, then docker compose up -d. From git: git pull, then restart. Proxmox: run install-subswitch-lxc.sh again, then systemctl restart subswitch.

### Does it work behind a reverse proxy with HTTPS?

Yes, it works behind a reverse proxy. SUB/SWITCH itself speaks only plain HTTP on port 8787, so the reverse proxy (nginx, Caddy, Traefik) handles HTTPS and passes requests on. Turn off response buffering there, or streaming answers arrive all at once, and allow long timeouts. Set `PROXY_API_KEY` if it can be reached from outside. The proxy must pass on the `Host` header, or logging in is refused as a request from another website. It should also send `X-Forwarded-Proto`.

### What happens on shutdown?

On SIGTERM or Ctrl+C SUB/SWITCH takes no new requests, lets running ones finish for up to 10 seconds, then stops. `DRAIN_TIMEOUT_MS` in `.env` changes that time. `/health/ready` answers 503 meanwhile.

### What's the difference between /health/liveness and /health/ready?

`/health/liveness` only says that the program runs; it always answers 200. `/health/ready` says whether it should get requests: it answers 503 while shutting down or when the ledger cannot be written. Neither checks whether providers work; see `/api/health` for that.

### How do I turn on JSONL logs?

Set `LOG_FORMAT=jsonl` in `.env` and restart. SUB/SWITCH then prints one JSON line per request to its normal output, so read it with docker logs or journalctl.

### How do I export OTLP traces?

Set `OTEL_EXPORTER_OTLP_ENDPOINT` in `.env` to the address of your collector, for example http://192.168.1.20:4318, and restart. SUB/SWITCH adds `/v1/traces` itself. Without this setting nothing is sent.

### What is x-switch-ttft-ms?

`x-switch-ttft-ms`: time to first token, in milliseconds: how long it took until the first piece of a streaming answer arrived. It is sent only for streaming requests. A lower number is better.

### How do I use --replay to check a routing decision?

--replay: tests old requests against the routing rules without calling any provider. Export the events in the dashboard with "Export JSONL", then run: `node src/server.mjs --replay events.jsonl --json`. `decisionMatch` true means that SUB/SWITCH chose the same route again. It checks the choice of model, not the text of the answer.

### What is the audit log?

A record of administrator changes in SUB/SWITCH, not of AI requests. It records logins, wrong logins, changes to users, settings being saved, API keys being changed (the names only, never the values), cooldowns being cleared and tool-ledger entries being resolved. Hash chain: each entry carries a fingerprint of the entry before it, so a later change or removal is detected. Check it with: `node src/server.mjs --verify-audit`. It is kept after a restart only if `AUDIT_LOG_PATH` is set.

### What does --verify-audit do?

--verify-audit: run `node src/server.mjs --verify-audit` to test whether the audit log was changed afterwards. Result 0 = fine, 1 = changed or broken, 2 = the file cannot be read. It needs an audit log file, so `AUDIT_LOG_PATH` must be set.

### What does the Bypass button do?

SUB/SWITCH stops sending requests to that model and uses the next one in the lane. It applies to that model in every lane, not only the one shown. Nothing is deleted and the saved config does not change. The button then says Enable; click it to use the model again. Bypass is kept in memory only, so a restart of SUB/SWITCH turns the model back on. If every model in a lane is bypassed or cooling down, requests to that lane fail with 503, unless a local fallback is available.

### What survives a restart?

KEPT, in files in the data folder: settings (`config.json`), the API keys in `.env`, recent events with their inspect details (`events.json`), active cooldowns (`cooldowns.json`) and counted quota usage (`capacity.json`). LOST: Bypass switches, and the hit, error and speed counters for each model. The audit log and the ledgers are kept only if `AUDIT_LOG_PATH`, `TOOL_LEDGER_PATH` and `IDEMPOTENCY_LEDGER_PATH` are set. In Docker, the data folder must be on a volume, or everything in it is lost when the container is replaced.

### What does Clear Cooldowns do?

Every model that is cooling down, in all lanes, becomes ready again at once, so SUB/SWITCH tries it on the next request. It does not fix the cause. If the quota is still used up or the key is still wrong, the model fails again and starts a new cooldown. Use it after you fixed the problem. It also clears Judge penalties and restarts the round-robin order. It does not change settings, Bypass switches or counters.

### How many tokens or how much quota do I have left?

SUB/SWITCH does not know the real balance. The exact number is in your account on the website of each provider. SUB/SWITCH can only estimate: if you enter `quotaLimits` for a provider (requests or tokens per minute or per day), it subtracts the requests it sent itself. It does not see use of the same key by other apps. The estimate is in `GET /api/health` under capacity. To check the real number: log in to the website of the provider (for example console.groq.com, aistudio.google.com or dash.cloudflare.com) and open its usage or limits page. To estimate it by hand: take the daily limit and subtract what you used today; 100 English words are about 130 tokens.

### Can I run a request again from Inspect?

It shows the prompt, the response, the model, the status and the time of one past request. It has no re-run button. To send the request again, use "Copy as curl" and run that command in a terminal, or use "Save as Test Preset" and run the preset in the tester. The real retry normally happens in the app that sent the request.

## Suggest Config

### How do I use Suggest Config, and where is it?

Open System in the dashboard and go to the Assistant panel. Type the change you want, for example "add groq as a backup to my chat lane", and click Suggest Config. Check the difference that appears, then make the change yourself under Full Config. The Apply button is switched off by default. You need an assistant lane first.

### What can Suggest Config change?

It can change lanes, task rules, the policy, model capabilities, the local fallback, request limits, cooldown settings, `imagesPassthrough` and `maxEvents`. It cannot change providers, API keys, email alerts or the status monitor. Use Full Config for those.

### Does Suggest Config save anything by itself?

No. It only proposes a change and checks it. By default you make the change yourself under Full Config. If you switched on the Apply button with `ASSISTANT_APPLY=on`, `data/config.json` changes only when you click it, and the config is checked again before it is saved.

### What does the difference (LCS diff) in the Suggest Config preview show?

The exact lines of the config that would change. Lines with - go away, lines with + are added, and lines without a sign stay. LCS is only the name of the method that compares the two texts. Nothing is saved until you click Apply.

### What is the difference between the suggested change and the applied config?

The suggestion is a proposal that exists only on your screen. The applied config is what SUB/SWITCH uses, saved in `data/config.json`. The difference view shows what would change: lines with - go away and lines with + are added. A change to one lane leaves all other lanes as they are.

### Can Suggest Config add a provider or an API key?

No. Add a provider yourself under Full Config, and enter its key there or in `.env`. After that, Suggest Config can use the models of that provider. Never put an API key into the request that you type, because it is sent to the model of the assistant lane.

### Should an API key ever be in config.json?

No. Keys belong in `.env`. The config holds only the name of the variable, in `apiKeyEnv` or in the env field of `apiKeys`. Suggest Config never writes keys.

### What if I ask Suggest Config for a lane that does not exist?

It says that there is no such lane and lists the lanes you have. Nothing changes. To create a new lane, say so and name at least one model for it.

### Can Suggest Config change the order of the models in a lane?

Yes. The order in `models` is the order in which SUB/SWITCH tries them, so the first model gets most requests. Check the order in the difference view before you click Apply. If the suggestion would remove a model that you did not ask to remove, it is refused.

### Why did Apply fail although the suggestion was valid?

Apply checks the whole config again. It fails if the config was changed in the meantime, if you are no longer logged in, or if `data/config.json` cannot be written. The message next to the button gives the reason. Ask for the suggestion again and retry.

### What is checked before a config is saved?

The same check as `node src/server.mjs --check`: for example that lane ids and aliases are unique, that there is only one default lane, that every model belongs to a provider that exists, and that numbers are within their limits. Errors stop the save. Warnings do not.

### What is applyScopedConfigPatch?

An internal function that puts a suggested change into a copy of the current config and checks the result. It never touches the running config. Administrators do not need to call it.

### Is there a problem with the config envelope?

`GET /api/config` returns the settings inside a wrapper: `{ "config": { ... } }`. Only your own scripts need to take that into account: unwrap `config` before you change it. `POST /api/config` accepts both forms. The dashboard and Suggest Config do this for you.

### Can Suggest Config remove a lane, for example the assistant lane?

No. Suggest Config can add and change lanes, but it cannot delete any lane. Delete a lane under Full Config. For the assistant lane, use "Remove Assistant lane" in the Assistant panel under System.

### How do I remove the assistant lane?

Open System, go to the Assistant panel and click "Remove Assistant lane". Check the preview and confirm. Searching the docs and live answers still work without it.

### My suggested config looks wrong. What now?

Do not click Apply. Nothing has been saved. Ask again and name the lane, the model and the position, for example "in lane chat, put groq:openai/gpt-oss-120b last". If it is still wrong, make the change by hand under Full Config.

## Live answers from the Assistant

### What can I ask about the current state?

For example: "last 5 errors on live-dj", "how many errors today", "which lane has the most errors", "active cooldowns", "what is wrong with live-dj" or "is anything queued". These answers come directly from SUB/SWITCH, without an AI model. Then you can continue with "only 503", "count by lane" or "why did that happen".

### How far back do error counts go?

Only as far as the event list. SUB/SWITCH keeps the last 80 events by default, and a busy system can fill that in minutes. Raise `maxEvents` to at most 500 to keep more. For longer periods, write JSONL logs or collect `/metrics`.

### Is the provider down, or is it me?

Ask "what is wrong with" and the lane name, or open the failed request with Inspect. 5xx errors and timeouts point to the provider. 401, 403 and 404 point to your key, address or model ID. "Connection refused" or "not found" for a host name points to your network or your own server. The status page of the provider gives the final answer.

### How do I tell a provider that is down from one that is cooling down?

Cooling down means that SUB/SWITCH pauses a model by itself after an error, and shows the time left. Down means that the provider does not work, which shows as 5xx errors or timeouts again and again after each pause. A cooldown is often the result of a provider that is down or a used-up quota.

### Where do I click to fix a problem?

Find the red line in Monitor and click Inspect to see the cause. Wrong key or address: Full Config. Dead model: Full Config, "Discover & Add Models". Cause fixed: click Clear Cooldowns. Wrong order of models: Routes.

## Email alerts

### How do I turn on email alerts?

Open Full Config and go to "Alerts (SMTP)". Fill in the server, port, user, password and the address to send to, turn alerts on and save. Then click "Send Test Email".

### What SMTP settings do I need?

The server name, the port, the user name, the password and a To address. Port 587 uses STARTTLS and port 465 uses TLS from the start. Your mail provider lists these values. Many need an app password instead of your normal one. From is optional; without it the user name is used.

### Where does the SMTP password go?

In `.env` as `SMTP_PASS`, or in the password field under "Alerts (SMTP)", which stores it in `.env` for you. It is never stored in `config.json`.

### What is dailyHour, and which timezone does it use?

`dailyHour` is the hour, 0 to 23, after which the daily summary is sent. The default is 8. It uses the clock of the machine that runs SUB/SWITCH. Docker containers normally use UTC, so set the TZ variable, for example `TZ=America/Chicago`, if you want local time.

### What does the daily summary email contain?

The number of requests, successes, failures, rate limits and failovers, the tokens used, the models with the most errors, and the warnings of the day. It covers the time since the last summary or the last restart.

### Is the daily summary separate from critical alerts?

Yes. The summary is sent once a day. Critical alerts are separate emails, sent as soon as a problem happens. Both use the same mail settings.

### What is criticalDebounceMin?

The shortest time, in minutes, between two alerts about the same problem. The default is 30 and the lowest value is 1. A different problem still sends its own alert at once.

### Which errors send an email alert?

A refused key, missing permission or unknown model (401, 403, 404), a lane in which every model is cooling down or bypassed, a request for which every model failed, and the use of the local Ollama fallback. A single rate limit, quota error, timeout or 5xx error does not send an alert.

### Can alerts go to Slack, Discord or a webhook?

No. Alerts go only by email. Some chat services, such as Slack, can give a channel its own email address, which you can use in the To field.

### Which SMTP port is the default?

587, which uses STARTTLS. For port 465, change the port under "Alerts (SMTP)".

### Why did I get two alert emails for the same problem?

The same problem is reported again after `criticalDebounceMin`, 30 minutes by default. Different problems, for example another lane or another error, each send their own email at once. After a restart the waiting time starts again from zero.

### What happens if the mail server cannot be reached?

Requests are not affected. The email is lost and is not sent again; a warning with the reason is written to the log. Use "Send Test Email" to check the settings.

### Is the daily summary sent on a day without requests?

Yes. It is sent once a day after `dailyHour` whenever email alerts are on, also if the counts are zero.

### Can alerts go to several people or recipients?

Yes. Put several addresses in the To field, separated by commas.

### How do I test the email settings and check that the mail server is reachable?

Click "Send Test Email" under Full Config, "Alerts (SMTP)". It sends a message at once with the values in the form and shows the error of the mail server if it fails.

### Why am I not getting emails?

Click "Send Test Email" and read the message. Then check that alerts are turned on, that server, user, password and To are all filled in, and that the port is 587 or 465. Look in the spam folder. Remember that normal rate limits and timeouts do not send alerts, and that the same alert is not repeated within 30 minutes.

## Policy rules

### Can a policy rule look at the content or the tools of a request?

No. Policy rules look only at cost, provider, region and how the lane is set up, not at the text or the tool definitions. (`matchField` with the value tools belongs to task rules, which only choose a lane.) To send requests with a certain text to another lane, use a task rule.

### What is a policy rule?

A limit that SUB/SWITCH checks for each request, such as which providers may be used or how much a request may cost. Rules are in the `policy` section of the config. There are eight of them. The mode decides whether a broken rule only warns or blocks.

### How do I allow only certain providers, such as groq and gemini?

Put this in `config.json`: `"policy": { "mode": "enforce", "rules": { "allowedProviders": ["groq", "gemini"] } }`. Use the provider ids. Models from other providers are then skipped before anything is sent to them, and the next allowed model is tried. If a lane has no allowed model, the request gets 403. Start with mode warn and look at the warnings first.

### What if a provider is both allowed and denied?

Deny wins. Both rules are checked, and the deny rule fails, so in enforce mode the provider is blocked. Remove it from one of the lists to avoid confusion.

### What is the difference between warn and enforce?

warn is the default: the request goes through, and the response carries `x-switch-policy-warning`. enforce blocks. For provider rules, a forbidden model is skipped before it is called. Rules about cost or diversity are checked after the answer has arrived, so the answer is withheld but the provider still charges for it. If nothing is left, the answer is HTTP 403 with the type `policy_violation` and the header `x-switch-policy-violation`.

### What is x-switch-policy-warning?

A response header in warn mode. It lists the rules that the request broke, separated by commas. The request was still answered.

### What HTTP status does a blocked request get in enforce mode?

403. The error type is `policy_violation`, and the header `x-switch-policy-violation` lists the rules that blocked the request. In warn mode the request goes through.

### How do I find out which policy rule blocked my request?

Read the response header `x-switch-policy-violation`, or `violations` in the error message. Both list the rules by name. In warn mode the header is `x-switch-policy-warning`.

### What does the error message of a policy block look like?

It has the usual `error` object with `message` and `type`, as in the OpenAI format. The type is `policy_violation`. It also contains `violations`, `policyHash` and `request_id`.

### Does the policy apply to the assistant lane too?

Yes, to every lane. If the policy blocks the provider of the assistant lane in enforce mode, the Assistant can no longer use its model. Live answers and word-for-word answers still work.

### What is x-switch-policy-violation?

A response header in enforce mode. It lists the rules that blocked the request. The status is 403.

### What is maxCostPerRequestUsd?

A policy rule: the highest estimated cost of one request in US dollars, all attempts together. It needs prices in `modelPricing`; without prices the rule is skipped. It is checked after the answer has arrived, so it does not save the money of that request. To stop an expensive model before it is called, use `maxChainSpend` on the lane.

### What is maxFallbackCostMultiple?

How many times more than the first model a fallback may cost. With 3, a fallback that costs over three times as much is not used. It needs prices for both models. You can set it on a lane, or as a policy rule.

### What is requireDiversity?

A policy rule that fails if the models of a lane depend on the same thing: the same server, the same key or the same vendor. Such a lane looks safe but can fail all at once. Fix it by adding a model from another provider.

### What is allowedRegions?

A policy rule that lists the regions that may be used. It works only if the region of the provider is known. If the region is not known, the rule is skipped and the request passes, so do not rely on it alone for legal requirements.

### What is requireDeterministicCascadeOnly?

A policy rule for lanes with the cascade strategy. It fails if the cascade uses an AI judge or another check that can give a different result each time. Fixed checks, such as a JSON schema, are allowed.

### What is maxAbandonedCostRatio?

A policy rule, from 0 to 1: how much of the total cost may go to attempts whose answer was not used, for example with hedging or cascade. With 0.25, at most a quarter may be wasted. Without cost data the rule is skipped.

### Is the policy also checked for hedged and cascade models?

Yes. The second model of a hedged request and the next model of a cascade are checked before they are called. In enforce mode a model that breaks a rule is not used.

### How do I block expensive models without breaking my app?

First set prices in `modelPricing`. Then set `maxChainSpend` or `maxFallbackCostMultiple` on the lane, and keep at least one cheap model or a local fallback in it. Test with policy mode warn before you use enforce, because enforce answers with 403 when nothing cheaper is left.

## Costs and tokens

### How do I set prices for a model?

Add `modelPricing` to the lane in `config.json`: `"modelPricing": { "groq:openai/gpt-oss-120b": { "inputPer1M": 0.33, "outputPer1M": 0.71 } }`. Values are US dollars per one million tokens. Use the numbers from the price page of the provider; SUB/SWITCH does not look them up.

### Which fields does modelPricing accept?

`inputPer1M` and `outputPer1M`, and optionally `cacheReadPer1M` and `cacheWritePer1M`. All are US dollars per one million tokens.

### Are cached tokens priced separately?

Not in the cost figures. `cacheReadPer1M` is used only to show how much caching saved you, under System, Metrics. The estimated cost counts all input tokens at the normal price.

### How do I enter a free local Ollama model?

Set both prices to 0: `{ "inputPer1M": 0, "outputPer1M": 0 }`. Without an entry the cost counts as unknown, not as free, and rules that depend on cost are skipped for it.

### Where do I see the cost of a request before I send it?

Call `POST /api/debug/route` with the same request body. It sends nothing to a provider. `costPreview` shows the lowest and the highest estimated cost for the models of the lane.

### What does costPreview contain?

`minCostUsd` and `maxCostUsd` for the models in the lane, `cacheAwareHint`, which says whether cache prices are set, and `estimated: true`. The costs are null if no prices are set.

### Why did I get fallback_cost_limit_exceeded?

The next model would have gone over `maxChainSpend` or `maxFallbackCostMultiple`, so it was not called. Raise the limit, put a cheaper model first, or add a free local fallback.

### What is maxChainSpend?

A limit on a lane, in US dollars, for the estimated cost of one request with all its attempts. If the next model would go over it, that model is not called. It needs prices in `modelPricing`.

### Does maxChainSpend include failed attempts?

Yes. It adds up the estimated cost of all attempts of one request, also of those that failed.

### Where do I see how many tokens were used?

On the Live page, each lane shows its requests and tokens. System, Metrics, Explore shows tokens per lane, provider or model, and has Export CSV. The counters start again after a restart or Reset Stats. The provider's website has the exact totals.

### Does the dashboard show the cost per lane?

Yes: System, Metrics, "Cost per Route". Route means lane. It shows zero until you set prices in `modelPricing`. The numbers count since the last restart. They use the token counts that the provider returns and your prices. If the provider returns no counts, the cost is a rough estimate that is usually too low. Do not use them as your bill.

### Is the cost shown estimated or real?

It is calculated from your prices and the token counts that the provider returns with the answer. Without these counts, which often are missing in streamed answers, and for failed attempts, it is only an estimate that is usually too low. In the event, `costBreakdown.basis` says actual or estimated. Special prices for cached tokens are not included. Use it to compare lanes, not as a bill. The real cost is on the website of the provider.

### Why is my bill higher than expected?

The dashboard can be too low: when the provider returns no token counts, for example in many streamed answers, it uses a rough estimate that mostly leaves out the answer. It is also only as good as the prices in `modelPricing`. Other causes: failed attempts that the provider still charges, hedging or cascade calling two models for one request, an expensive fallback, long prompts, or the same key used by another program. Compare with the usage page of the provider, and set a spending limit there.

## Images, Claude-style requests and the Responses API

### Does SUB/SWITCH accept images?

Yes, in chat messages. Send them as usual to `/v1/chat/completions`, `/v1/messages` or `/v1/responses`. The model must be able to see images. Creating images is a separate feature that is off by default.

### How do I enable image generation?

Set `"features": { "imagesPassthrough": true }` at the top level of `config.json`. `/v1/images/generations` and `/v1/images/edits` are then passed on to the first ready model of the default lane. Until then they answer 501.

### What do the /v1/images addresses return when imagesPassthrough is off?

HTTP 501 with the type `not_implemented`. This is normal; turn the feature on if you need it.

### Does /v1/messages support streaming?

Yes. Set `"stream": true` as usual. The answer arrives in the event format of the Anthropic API, also when the model belongs to another provider. The same is true for `/v1/responses` with the event format of the Responses API.

### Does imagesPassthrough affect images in chat messages?

No. It only concerns creating images with `/v1/images/generations` and `/v1/images/edits`. Pictures inside chat messages (`image_url`) are always passed on to the model, whether the switch is on or off.

### What is the Claude-style endpoint?

`POST /v1/messages`. It accepts requests in the format of the Anthropic API, so tools such as Claude Code can use SUB/SWITCH. `/v1/lanes/<id>/messages` does the same for one lane. The request is translated if the model belongs to another provider.

### Does /v1/messages support images?

Yes, as base64 data or as a URL. Documents and files, such as PDFs, are not supported and give an error.

### How are images sent to /v1/responses?

As an `input_image` part with the address or the base64 data in `image_url`. SUB/SWITCH translates it to the normal chat format.

### What happens to an image inside a tool result?

Tool results are passed on as text. An image inside one is not seen as an image by the model. Send the image in a normal user message instead.

### Does failover work for image requests?

For images in chat messages: yes, like any other request. For creating images (`/v1/images`): no. Only one model is called, and its error is returned to your app.

### Can I send an image to a model that cannot see images (no vision support)?

SUB/SWITCH does not check this. The provider usually refuses the request with a 400 error, and there is no failover for that. Make a lane that contains only models with image support and send images there.

### Why does my image request fail?

Creating an image and status 501: turn on `imagesPassthrough`. Sending an image and status 400: the model probably cannot see images, or the format is wrong. Status 413 or a timeout: the image is too large. Open the request with Inspect to see the message of the provider.

### What is x-switch-inbound-dialect?

A response header that names the format your app used, for example `openai-responses` for `/v1/responses`. It is only information.

### What is x-switch-translated?

A response header. true means that the request was converted from one API format to another, for example from Claude style to OpenAI style. It is only information.

### What happens to previous_response_id without input?

The request fails with 409 `previous_response_id_unresolvable`. SUB/SWITCH stores no earlier responses, so it cannot look up what the id means. Send the full conversation in `input` instead.

### Does /v1/responses store responses?

No. SUB/SWITCH does not keep them for later requests, even if `store` is true. Recent prompts and answers can appear in the event list for Inspect, but apps cannot use them.

## Metrics and provider status

### How do I see the status of a provider?

The dashboard shows which models are ready or cooling down. For the provider's own status page, turn on `statusMonitor`; the result appears as `providerStatus` in `GET /api/health`, not in the dashboard.

### What is statusMonitor, and how often does it check?

An optional check of the status pages of your providers. It is off by default. Turn it on with `"statusMonitor": { "enabled": true, "endpoints": { "groq": "<address of the status JSON>" } }`. It checks every 5 minutes. You can change that with `intervalMs`; the shortest allowed time is 10 seconds.

### Does statusMonitor change the routing?

No. It is only information. Routing reacts to real errors and cooldowns.

### Is there a Prometheus endpoint?

Yes: `GET /metrics`. It needs no setting. Prometheus has to log in: set `ADMIN_PASSWORD` in `.env` and use basic auth with any user name and that password. There is also a link under System, Metrics.

### Can I export metrics to OTLP?

Only traces are sent by OTLP, with `OTEL_EXPORTER_OTLP_ENDPOINT`. Metrics are at `/metrics` in Prometheus format; an OpenTelemetry collector can read them from there.

### What does the bar at the top of the dashboard show?

Whether all models are ready, or how many are cooling down, plus the number of lanes and models. Green means that all are ready. Amber means that at least one is cooling down. Click it to see which lanes are affected and how many requests are running or waiting.

### What are the small latency charts?

Sparklines: the response times of the last 15 minutes. A rising line means that answers are getting slower. Point at it to see the average.

### What is catalogProvenance?

A record of where your model catalog came from, with a checksum. `--check` warns if it does not match. It does not change routing, and most users do not need it.

## Dashboard tools

### What is Test Models?

A button at the top of the dashboard. It sends a small test request to a model that you choose, so you can check the key, the address and the model ID. It is a real request and uses a little quota.

### What is a Test Preset, and how do I save one?

A saved request that you can send again in Test Models. To save one, open a request with Inspect, type a name and click "Save as Test Preset". To remove one, choose it in Test Models and click Delete Preset.

### How do I copy a request as curl?

Open the request with Inspect and click "Copy as curl". Replace the placeholder with your `PROXY_API_KEY` if you use one, then run it in a terminal.

### How do I export requests as JSONL?

Open a request with Inspect and click "Export JSONL"; that exports this request. To log every request, set `LOG_FORMAT=jsonl` in `.env` and restart.

### What does Reset Stats reset?

The Reset Stats button resets the counters: requests, successes, failures, failovers, rate limits and tokens, for all lanes and models. It does not touch cooldowns, quota counts, costs, the event list or settings. The button is on the dashboard next to the totals. There is no undo.

### Does Clear Cooldowns reset the statistics?

Clear Cooldowns does not reset the statistics. It only makes models that are cooling down available again, and it ends the judge's demotions. Use Reset Stats for the counters.

### Where do I see when a cooldown ends?

Next to the model in the dashboard, with the time left. You can also ask the Assistant "show active cooldowns". The model is used again by itself when the time is over.

### How do I undo Clear Cooldowns?

Only with the button under System, "Health & Cooldowns": after a click there, a message with Undo appears for 10 seconds, and the cooldowns are cleared after that. The Clear Cooldowns button at the top works at once and has no undo.

### How do I see in the Call Inspector that a fallback model answered?

Open the request with Inspect and look at the list of attempts. If there is more than one, the earlier ones failed, each with its error, and the last one answered. The response header `x-switch-fallback` says the same.

### What is the Patch Panel?

Another name for Full Config: the place in the dashboard where you change lanes, providers, keys, alerts and task rules. Changes are saved in `data/config.json` and `.env`.

### What does the Explain button do?

It says in plain words what went wrong in a request and what to do next. It is next to error lines in Monitor, Recent Activity. It uses fixed rules, not AI, so it is free and sends nothing anywhere. If no rule fits, it says that the evidence does not identify a cause. It never changes the config.

### Why does an answer stop in the middle, and what does OUTPUT_TRUNCATED mean?

The model reached its token limit (`finish_reason` is length). Raise `max_tokens` in your app. The request itself succeeded, so the Assistant does not count it as an error, although it has a line in Monitor.

### What is the Call Inspector?

The window that opens when you click Inspect on a line in Monitor. It shows the prompt, the answer, the model, the time, and each attempt with its error. Use it first when a request failed.

### What does Verify chain do?

It checks that nobody changed the audit log afterwards. The button is under System, Audit Log. It does the same as `node src/server.mjs --verify-audit`.

### What does the "Orphans only" filter show?

Only tool calls for which no result came back within 2 minutes. It is under System, Ledger.

## Judge, task overrides and schemas

### What is the judge model?

An optional AI model that scores recent answers of a lane when models start to fail. It is off by default. It does not check normal requests and does not delay them.

### Where do I set judgeModel?

Under Full Config, open the lane and fill in "Judge Model Override". In `config.json` it is `judgeModel` directly in the lane, not in its `features`. It has an effect only if `enableAsyncJudge` is on.

### How do I enable the judge?

Turn on `enableAsyncJudge` in the features of the lane, under Full Config. You can choose the model in "Judge Model Override" (`judgeModel`). If you leave it empty, SUB/SWITCH takes a ready model of the lane, if possible from another provider.

### What does the judge check?

Up to 6 recent answers of the lane. It gives each a score from 0 to 100 for following the instructions, making sense and clean format. It runs only when cooldowns build up in the lane, and at most once in 5 minutes.

### Does the judge change the routing?

Only while the lane spreads requests in turn (round_robin, or auto under stress). Then a model with a score below 50 moves behind the others, if at least two other models are left. With the priority strategy the order does not change; the dashboard only shows the model as "Demoted". It ends when the lane has recovered or when you click Clear Cooldowns.

### How much does the judge cost?

One extra request to the judge model for each check, at most every 5 minutes and only while a lane has problems. The prompt contains short pieces of up to 6 requests and answers. This text goes to the provider of the judge model, so choose one that you trust.

### What does the judge judge?

Recent answers of a lane, not live requests: whether they follow the instructions, make sense and are cleanly formatted. See "What does the judge check?" for the details.

### How do I make the judge better?

Choose a stronger model in `judgeModel`, from a provider that is not in the lane. The instructions and the limit of 50 points are fixed and cannot be changed in the settings.

### What is taskOverrides, and how does it work with priority?

A map on the lane from a task name to a model: `"taskOverrides": { "summary": "groq:openai/gpt-oss-120b" }`. If a request has that task name, that model is tried first. The other models stay as backups in their order. The task name comes from the label of a task rule, or from the lane name or alias that the app used.

### What is responseSchema?

A JSON schema on a lane. SUB/SWITCH checks each answer against it before your app gets it. It works only for answers that are not streamed.

### Does responseSchema work with streaming?

No. A streamed answer is passed on as it arrives, so it cannot be checked first. Turn streaming off in the app if you need the check.

### What happens if an answer does not match the schema?

Your app gets status 502 with the type `response_schema_mismatch`, or `response_invalid_json` if it was not JSON. SUB/SWITCH does not try another model for this. If you want that, use the cascade strategy.

### What is argsSchema in toolPolicy?

A JSON schema for the arguments of one tool: `"toolPolicy": [{ "name": "play_song", "argsSchema": { ... } }]`. If the model calls the tool with wrong arguments, the call is stopped with `MALFORMED_TOOL_ARGS` and does not reach your app.

## What SUB/SWITCH does not do

### Does it support users, roles or limits per user?

The dashboard has users with three roles: Viewer, Operator and Admin. There are no limits per user, and apps share one `PROXY_API_KEY`. You can separate apps with their own lanes. For keys or budgets per app or user, put a gateway in front of it.

### Can I use single sign-on (SSO) for the dashboard?

Not directly. The dashboard has its own accounts. For SSO, put a reverse proxy with login in front, such as Authelia, Authentik or oauth2-proxy.

### Can it rotate or renew my API keys?

No. It can switch to a backup key when one is out of quota, but it cannot create or renew keys. Create a new key on the website of the provider and enter it under Full Config or in `.env`.

### Can the Assistant show me an API key?

No. The Assistant has no access to keys and cannot show or change them. Look in the `.env` file on the server, or create a new key on the website of the provider.

### Can the Assistant edit the program code, turn off or bypass the policy?

No. It only explains and suggests config changes. If a policy rule blocks something you need, change the rule in the `policy` section, or set its mode to warn.

### Is SUB/SWITCH certified, for example SOC 2?

No certification is documented. It is open-source software that you run yourself, so the security of your installation is your own responsibility.

### Does it have a semantic cache, or can I set up semantic caching?

No. SUB/SWITCH does not store answers to use them again. Some providers cache repeated prompts themselves; `sessionAffinity` helps with that.
