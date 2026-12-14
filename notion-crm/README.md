# Notion CRM that finds its own leads

Builds two linked databases in your Notion (Companies and People) and fills them with people who match your ICP: name, title, work or personal email, phone where there is one, LinkedIn, X and GitHub links, company size and last funding round.

## Set up

1. Download `crm.mjs`, `icp.json` and `package.json` into one folder and run `npm install` (Node 20 or newer).
2. Create a Notion [personal access token](https://www.notion.so/developers/tokens) with the **Notion API** capability, and copy your API token from [Apify Console](https://console.apify.com/settings/integrations).
3. Make an empty page in Notion and copy its URL.

```bash
export NOTION_TOKEN=...
export APIFY_TOKEN=...
node crm.mjs setup "https://www.notion.so/My-CRM-..."
```

`setup` prints `COMPANIES_DB` and `PEOPLE_DB`. Export them too.

## Use

| Command | What it does |
|---|---|
| `node crm.mjs leads` | Runs the search in `icp.json` and adds only new people. Everyone from your last 8 runs of the Actor is skipped and not charged |
| `node crm.mjs leads <dataset ID>` | Imports a finished run again, without a new search |
| `node crm.mjs enrich` | Finds the person behind every row that has an email and no LinkedIn URL. Fills empty cells only |

`MAX_USD` is the spending cap per run, 1 by default. Filters for `icp.json` are listed on the [input page of the Actor](https://apify.com/b2bsearch/b2b-leads-finder/input-schema).

To run it every Monday, copy `weekly-leads.yml` to `.github/workflows/` in a private repository and add the four values as Actions secrets.

Guide with prompts for Claude Code: [Notion CRM template that finds its own leads](https://dev.to/kevinhall/notion-crm-template-that-finds-its-own-leads-with-claude-code-1jgm).

Tested against the official Notion client types (API version 2026-12-01) and a local mock of both APIs.
