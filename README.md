# quota

Shows what is left of each AI provider budget and ranks which one to use first.

Agents often do not know which provider still has credit: some credit expires unused while other budgets run out early.
quota reads the spend of each provider in the background and answers one question: which provider should I use now?
It only reads and ranks. It does not route requests, and it never changes anything at a provider.

```
$ curl http://localhost:8080/
1.  prepaid-credit       ok         71.40 USD   71.4% left, expires in 12 days, would go unused
2.  azure                ok         112.00 USD  56% left, resets in 14 days, on pace
3.  claude-subscription  ok         60%         60% left, resets in 4 days, on pace
4.  openai-api           exhausted  1.20 USD    0.8% left, resets in 14 days, exhausted
```

## Quick start

You need Docker with Compose.

1. `cp quota.example.yaml quota.yaml` and enter your providers.
2. Put the secrets into a file `.env` next to it, under the names that `quota.yaml` gives in `credential_env`:

   ```
   OPENAI_ADMIN_KEY=...
   ANTHROPIC_ADMIN_KEY=...
   QUOTA_TOKEN=...
   ```

3. `docker compose up -d --build`
4. `docker compose logs quota` shows for each provider whether reading works, and if not, which permission is missing.

After a change in `quota.yaml`, run `docker compose restart quota`. After a change in `.env`, run `docker compose up -d`.
A mistake in `quota.yaml` stops the start, and the log lists every problem with its place in the file.

The compose file publishes the port on the host itself only.
quota is meant for an internal network: do not put it on the internet.
Set `QUOTA_TOKEN` if not everyone on that network may read it.

## Providers and permissions

| `type` | Read from | `credential_env` names | New spend shows up after | Read every |
|---|---|---|---|---|
| `openai_api` | organization costs | an organization admin key that may read usage | not stated by OpenAI, whole UTC days | 1 hour |
| `anthropic_api` | analytics cost report | an Admin API key; for Claude Enterprise a key with the `read:analytics` scope | usually 4 hours, up to 24 | 1 hour |
| `azure_subscription` | Cost Management | a service principal with the role Cost Management Reader | 8 to 24 hours, pay-as-you-go up to 72 | 4 hours |
| LiteLLM `gateway` | provider and key budgets | a key of a user with the role `proxy_admin_viewer` | at once | 5 minutes |

Because of these delays, calculated values are always marked `estimated`, and `data_until` says up to when spend is known.

**OpenAI.** Only an organization owner can create an admin key. A normal project key cannot read costs.
`project_ids` limits the budget to some projects. An ID that matches nothing, such as a mistyped one, counts as no spend and shows no error.

**Anthropic.** The report covers organizations on the Claude Platform and is a beta interface.
The report is not available to organizations with HIPAA enabled; use `source: manual` there.
It reaches back 365 days, so a credit with `repeat: none` can last at most that long.
In a Claude Console organization, the usual case for the Claude API, an organization admin creates an Admin API key in the Claude Console.
In a Claude Enterprise organization, the primary owner turns on the Analytics API in claude.ai and creates a key with the `read:analytics` scope there.
`workspace_ids` limits the budget to some workspaces and works only in Claude Console organizations. An ID that matches nothing, such as a mistyped one or any ID in a Claude Enterprise organization, counts as no spend and shows no error.

**Azure.** Create the service principal with

```
az ad sp create-for-rbac --name quota --role "Cost Management Reader" --scopes /subscriptions/<subscription id>
```

and store the JSON it prints as the secret. quota uses `appId`, `password` and `tenant`.
The budget covers the whole subscription, including everything in it that is not AI.
`currency` is the billing currency of the subscription, or `USD`: Azure then converts the cost itself.
A subscription billed in EUR therefore needs a budget in USD if a LiteLLM budget covers it.
Cost Management does not support some offers, such as Azure Sponsorship, Azure for Students and classic CSP; use `source: manual` for those.

**LiteLLM.** To read provider budgets the key needs the role `proxy_admin_viewer`, which can read but not change.
If only one key budget is of interest, that key can also read itself.

OpenAI and Anthropic subscriptions and the Gemini API cannot be read yet.
Their types `openai_subscription`, `anthropic_subscription` and `gemini_api` work with `source: manual`.

### Secrets as files

Every secret, and `QUOTA_TOKEN`, can also come from a file: set `NAME_FILE` to its path instead of `NAME`.
`compose.yaml` contains an example in comments.
This is the better way for the Azure JSON, whose quotes and `$` signs are awkward in `.env`.
The app runs as user 1000, which must be able to read the file.

## Configuration

`quota.example.yaml` shows every kind of entry. Unknown keys are refused.
All times are UTC and written like `2027-01-01T00:00:00Z`; durations like `5m`, `4h` or `7d`.

### `providers`

| Key | Meaning |
|---|---|
| `id` | your name for it |
| `type` | see above |
| `models` | the exact model IDs it offers; use the same ID for the same model everywhere |
| `priority` | 1 is highest, default 100 |
| `source` | `calculated` (default) or `manual` |
| `credential_env` | name of the variable that holds the secret |
| `budget`, `currency` | the full amount of one period, in the currency the provider reports (Azure: or in USD) |
| `reset_at`, `repeat` | any one reset, past or future, and `monthly` or `weekly` |
| `repeat: none`, `starts_at`, `expires_at` | a credit that expires once |
| `scope` | Azure: `/subscriptions/<subscription id>` |
| `project_ids`, `workspace_ids` | OpenAI, Anthropic (Claude Console only): count only these; an ID that matches nothing counts as no spend |
| `poll_interval` | how often to read |
| `data_delay` | how late spend usually shows up, at most `3d`; default `24h` for Azure, `4h` for Anthropic, `0h` for OpenAI. The surplus allows for it |
| `base_url`, `login_url` | another address of the interface, for example of a national Azure cloud; must be `https`, `http` is accepted only for `127.0.0.1`, `[::1]` and `localhost` |

A monthly reset on day 29 to 31 falls on the last day of shorter months.
Calculated periods start and end at 00:00:00Z, because providers report whole UTC days.

A `manual` entry has `as_of` and either `remaining_percent` or `remaining` with `budget` and `currency`.
The reset keys are optional; without them the entry has no surplus.
The surplus is the one at `as_of`, so it does not change until you enter a new value.

### `model_families`

Names for lists of model IDs, for `?family=`. At least one provider must offer each model.

### `recommendation`

| Key | Default | Meaning |
|---|---|---|
| `exhausted_below` | 5 | % left below which a provider is `exhausted` |
| `low_below` | 15 | % left below which it is `low` |
| `pace_tolerance` | 10 | how far behind an even pace still counts as on pace |
| `use_first_above` | 50 | surplus from which a budget would mostly go unused |
| `stale_after` | `7d` | age from which a manual value is stale |

Each can also be set for one provider.

### `gateway`

A LiteLLM budget can block a call although the provider still has credit. List the budgets that matter:

| Key | Meaning |
|---|---|
| `kind`, `name` | `provider` and the provider name in LiteLLM, or `key` and the alias or hash of the key |
| `covers` | the provider ids it applies to |
| `models` | optional: it applies only when one of these models is asked for with `?model=` |

LiteLLM counts in US dollars, so the providers it covers must have a budget in USD.

### Environment variables

| Name | Default | |
|---|---|---|
| `QUOTA_TOKEN` | none | clients must send `Authorization: Bearer <token>` |
| `QUOTA_CONFIG` | `/config/quota.yaml` | |
| `QUOTA_DB` | `/data/quota.db` | |
| `PORT` | 8080 | |
| `NODE_EXTRA_CA_CERTS` | none | certificate file for a gateway with a private certificate authority |

## API

| Request | Answer |
|---|---|
| `GET /` | all providers, best first |
| `GET /?model=<id>` | only providers that offer exactly this model |
| `GET /?family=<name>` | only providers that offer a model of this family, with `matching_models` |
| `GET /providers/<id>` | one provider, without `rank` |
| `GET /healthz` | `ok`, without a token |

The answer is JSON if `Accept` contains `application/json`, otherwise one line of text per provider.

```json
{
  "generated_at": "2027-01-16T12:00:00Z",
  "providers": [
    {
      "rank": 1,
      "group": 2,
      "id": "openai-api",
      "type": "openai_api",
      "models": ["example-gpt-model"],
      "status": "ok",
      "limited_by": null,
      "remaining": { "value": 78, "unit": "USD" },
      "remaining_percent": 78,
      "resets_at": "2027-02-01T00:00:00Z",
      "surplus": 28,
      "lasts_until_reset": true,
      "source": "calculated",
      "estimated": true,
      "reason": "78% left, resets in 16 days, on pace",
      "fetched_at": "2027-01-16T12:00:00Z",
      "data_until": "2027-01-16T00:00:00Z",
      "stale": false,
      "error": null
    }
  ]
}
```

- `status`: `ok`, `low`, `exhausted` or `unknown`.
- `limited_by`: `gateway` if a LiteLLM budget is the smaller amount; amount, reset and surplus are then those of that budget. `provider` if the provider itself is low or exhausted.
- `surplus`: % left minus the % of the period that was left when the value was true: at `as_of`, `data_delay` before the last read of a provider, or at the last read of a LiteLLM budget. Above 0 means slower than an even pace.
- `lasts_until_reset`: whether the budget is on pace; `null` if that is not known.
- `stale`: the value is older than 3 poll intervals, or a reset has passed since, or the gateway cannot be read.
- `error`: the last problem while reading, even if an earlier value is still shown.

Errors are `{"error": "...", "known": [...]}`: 400 for an unclear question, 401 for a missing or wrong token, 404 for an unknown model, family or provider, 405 for anything but `GET`.

## Ranking

| Group | Contains |
|---|---|
| 1 | `ok` and a surplus of at least `use_first_above`: would mostly go unused |
| 2 | `ok` and on pace |
| 3 | `ok`, but behind an even pace |
| 4 | `low` |
| 5 | `unknown` or stale |
| 6 | `exhausted` |

Group 1 ignores `priority` and puts the highest surplus first.
The other groups sort by `priority`, then surplus, then `id`.
Values without a reset date count as on pace and come last within their priority.

If a LiteLLM budget covers a provider, the smaller of the two amounts is what can be used, and the worse of the two statuses counts.
Of several LiteLLM budgets, the one with the least left counts.

## Restarts and failures

- The last value of every provider is in the volume `data` and is served again right after a restart, an update or a crash, even if the provider is down at that moment.
- A failing provider never breaks the answer. Its last value stays with `error` set and becomes `stale` after 3 poll intervals. Without any value it is `unknown`.
- After a failure quota tries again after 1 minute, then waits twice as long each time, up to the poll interval (when rate limited up to 1 hour, if that is longer), and at least as long as the provider asks for.
- A new `budget` in `quota.yaml` applies at once. A new period, scope, project or workspace filter, address, currency or credential name starts without a value until the first successful read.
- History is kept for 90 days in the SQLite file, in the table `readings`.

## Development

Node.js runs the TypeScript files directly, so there is no build step.

```
npm ci
npm run check   # lint and types
npm test        # unit, API and process tests against made-up providers
npm run e2e     # the compose file against made-up providers, needs Docker
```

No test needs a real key or calls a provider.

## License

[MIT](LICENSE)
