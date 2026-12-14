// A Notion CRM that finds its own leads.
//   node crm.mjs setup <Notion page URL>   create the Companies and People databases with their views
//   node crm.mjs leads [dataset ID]        add new people that match icp.json (or import a past run again)
//   node crm.mjs enrich                    fill the rows that have only an email
// Needs NOTION_TOKEN and APIFY_TOKEN. "setup" prints the two database IDs the other commands need.
import { readFile } from "node:fs/promises"
import { Client, iteratePaginatedAPI } from "@notionhq/client"

const { NOTION_TOKEN, APIFY_TOKEN, PEOPLE_DB, COMPANIES_DB, MAX_USD = "1" } = process.env
const notion = new Client({ auth: NOTION_TOKEN, notionVersion: "2026-12-01" })

const STAGES = ["New", "Contacted", "Replied", "Meeting", "Won", "Lost"]
const options = (names) => ({ select: { options: names.map((name) => ({ name })) } })

// ---------- Notion helpers ----------

// Empty values are left out, so nothing in Notion is ever overwritten with a blank.
const text = (v) => (v ? [{ type: "text", text: { content: String(v).slice(0, 2000) } }] : undefined)
const link = (v) => (v ? (/^https?:\/\//i.test(v) ? v : `https://${v}`) : undefined)
const props = (fields) =>
  Object.fromEntries(Object.entries(fields).filter(([, p]) => {
    const v = Object.values(p)[0]
    return v != null && v !== "" && !(Array.isArray(v) && !v.length)
  }))

const read = (p) => {
  if (!p) return ""
  const v = p[p.type]
  return (Array.isArray(v) ? v.map((x) => x.plain_text ?? x.id ?? "").join("") : v ?? "").toString()
}
const sourceId = async (db) => (await notion.databases.retrieve({ database_id: db })).data_sources[0].id
const rows = async (data_source_id, filter) => {
  const out = []
  for await (const page of iteratePaginatedAPI(notion.dataSources.query, { data_source_id, filter })) out.push(page)
  return out
}
const profileKey = (url) => (url ?? "").toLowerCase().replace(/^https?:\/\/(www\.)?/, "").replace(/[/?#]+$/, "")

// ---------- Apify helpers ----------

async function apify(path, body) {
  const res = await fetch(`https://api.apify.com/v2/${path}`, {
    method: body ? "POST" : "GET",
    headers: { Authorization: `Bearer ${APIFY_TOKEN}`, "Content-Type": "application/json" },
    body: body && JSON.stringify(body),
  })
  if (!res.ok) throw new Error(`Apify ${res.status}: ${(await res.text()).slice(0, 300)}`)
  return res.json()
}

// Starts an Actor with a spending cap, waits for it and returns the rows it found.
async function runActor(actor, input) {
  let { data: run } = await apify(`acts/${actor}/runs?waitForFinish=60&maxTotalChargeUsd=${MAX_USD}`, input)
  while (["READY", "RUNNING"].includes(run.status)) ({ data: run } = await apify(`actor-runs/${run.id}?waitForFinish=60`))
  if (run.status !== "SUCCEEDED") throw new Error(`${actor} finished as ${run.status}: https://console.apify.com/actors/runs/${run.id}`)
  return { dataset: run.defaultDatasetId, found: await readDataset(run.defaultDatasetId) }
}
const readDataset = async (id) => (await apify(`datasets/${id}/items?clean=true`)).filter((row) => row._status === "found")

// ---------- Commands ----------

async function setup(pageUrl) {
  const page_id = pageUrl?.match(/[0-9a-f]{32}(?=$|[?#])|[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}/i)?.[0]
  if (!page_id) throw new Error("Pass the URL of an empty Notion page: node crm.mjs setup <url>")
  const create = async (title, properties) => {
    const db = await notion.databases.create({
      parent: { type: "page_id", page_id },
      title: text(title),
      is_inline: true,
      initial_data_source: { properties },
    })
    return { id: db.id, source: db.data_sources[0].id }
  }
  const companies = await create("Companies", {
    Name: { title: {} },
    Domain: { rich_text: {} },
    Size: { number: { format: "number_with_commas" } },
    Industry: { rich_text: {} },
    HQ: { rich_text: {} },
    "Last round": { rich_text: {} },
    "Round date": { date: {} },
    "Raised, USD": { number: { format: "dollar" } },
    LinkedIn: { url: {} },
  })
  const people = await create("People", {
    Name: { title: {} },
    Stage: options(STAGES),
    Title: { rich_text: {} },
    Company: { relation: { data_source_id: companies.source, type: "dual_property", dual_property: { synced_property_name: "People" } } },
    Email: { email: {} },
    "Email type": options(["work", "personal"]),
    Phone: { phone_number: {} },
    Signals: { multi_select: { options: [{ name: "New in role" }, { name: "Just raised" }] } },
    "In role since": { number: { format: "number" } },
    Location: { rich_text: {} },
    LinkedIn: { url: {} },
    X: { url: {} },
    GitHub: { url: {} },
    Added: { created_time: {} },
  })

  const schema = (await notion.dataSources.retrieve({ data_source_id: people.source })).properties
  const view = (db, name, type, rest) =>
    notion.views.create({ database_id: db.id, data_source_id: db.source, name, type, ...rest })
  await view(people, "Pipeline", "board", {
    configuration: { type: "board", group_by: { type: "select", property_id: schema.Stage.id, sort: { type: "manual" } } },
  })
  await view(people, "Call today", "table", {
    filter: { and: [{ property: "Phone", phone_number: { is_not_empty: true } }, { property: "Stage", select: { equals: "New" } }] },
  })
  await view(people, "New in role", "table", { filter: { property: "Signals", multi_select: { contains: "New in role" } } })
  await view(companies, "Just raised", "table", {
    filter: { property: "Round date", date: { past_year: {} } },
    sorts: [{ property: "Round date", direction: "descending" }],
  })
  await view(companies, "No contact yet", "table", { filter: { property: "People", relation: { is_empty: true } } })
  console.log(`Done. Add these to your environment:\nCOMPANIES_DB=${companies.id}\nPEOPLE_DB=${people.id}`)
}

// Finds the company by domain, else by name, and creates it when it is new.
async function companyBook() {
  const source = await sourceId(COMPANIES_DB)
  const known = new Map()
  for (const { id, properties: p } of await rows(source))
    for (const key of [read(p.Domain), read(p.Name)]) if (key) known.set(key.toLowerCase(), id)
  return async (c) => {
    const keys = [c.companyDomain, c.companyName].filter(Boolean).map((k) => k.toLowerCase())
    if (!keys.length) return undefined
    let id = keys.map((k) => known.get(k)).find(Boolean)
    if (!id) {
      const page = await notion.pages.create({
        parent: { type: "data_source_id", data_source_id: source },
        properties: props({
          Name: { title: text(c.companyName ?? c.companyDomain) },
          Domain: { rich_text: text(c.companyDomain) },
          Size: { number: c.companySize },
          Industry: { rich_text: text(c.companyIndustry) },
          HQ: { rich_text: text([c.companyCity, c.companyCountry].filter(Boolean).join(", ")) },
          "Last round": { rich_text: text(c.fundingStage) },
          "Round date": { date: c.lastFundingDate ? { start: c.lastFundingDate.slice(0, 10) } : null },
          "Raised, USD": { number: c.lastFundingAmountUsd },
          LinkedIn: { url: link(c.companyLinkedinUrl) },
        }),
      })
      id = page.id
    }
    for (const k of keys) known.set(k, id)
    return id
  }
}

function signals(lead) {
  const year = new Date().getUTCFullYear()
  const halfYearAgo = new Date(Date.now() - 183 * 864e5).toISOString().slice(0, 10)
  return [
    lead.positionStartYear >= year && "New in role",
    lead.lastFundingDate >= halfYearAgo && "Just raised",
  ].filter(Boolean).map((name) => ({ name }))
}

async function search() {
  const input = JSON.parse(await readFile(new URL("icp.json", import.meta.url), "utf8"))
  // People from the last runs are skipped by the Actor and not charged again.
  const past = await apify("acts/b2bsearch~b2b-leads-finder/runs?status=SUCCEEDED&desc=1&limit=8")
  const excludeDatasets = past.data.items.map((r) => r.defaultDatasetId)
  return runActor("b2bsearch~b2b-leads-finder", { ...input, excludeDatasets })
}

async function leads(datasetId) {
  const { dataset, found } = datasetId ? { dataset: datasetId, found: await readDataset(datasetId) } : await search()
  const source = await sourceId(PEOPLE_DB)
  const seen = new Set((await rows(source)).flatMap(({ properties: p }) => [profileKey(read(p.LinkedIn)), read(p.Email).toLowerCase()]).filter(Boolean))
  const companyId = await companyBook()
  const add = async (lead) => {
    const company = await companyId(lead)
    await notion.pages.create({
      parent: { type: "data_source_id", data_source_id: source },
      properties: props({
        Name: { title: text(lead.fullName) },
        Stage: { select: { name: "New" } },
        Title: { rich_text: text(lead.jobTitle) },
        Company: { relation: company ? [{ id: company }] : [] },
        Email: { email: lead.email },
        "Email type": { select: lead.emailType ? { name: lead.emailType } : null },
        Phone: { phone_number: lead.phone },
        Signals: { multi_select: signals(lead) },
        "In role since": { number: lead.positionStartYear },
        Location: { rich_text: text(lead.location) },
        LinkedIn: { url: link(lead.linkedinUrl) },
        X: { url: link(lead.twitterUrl) },
        GitHub: { url: link(lead.githubUrl) },
      }),
    })
  }
  let added = 0
  let failed = 0
  for (const lead of found) {
    const keys = [profileKey(lead.linkedinUrl), (lead.email ?? "").toLowerCase()].filter(Boolean)
    if (keys.some((k) => seen.has(k))) continue
    try {
      await add(lead)
      keys.forEach((k) => seen.add(k))
      added++
    } catch (error) {
      failed++
      console.error(`Row not saved: ${error.message}`)
    }
  }
  console.log(`${found.length} leads found, ${added} new rows in People`)
  // The next search skips these people, so import the same dataset again instead of losing them.
  if (failed) throw new Error(`Rows not saved: ${failed}. Retry without paying for the leads again: node crm.mjs leads ${dataset}`)
}

async function enrich() {
  const todo = await rows(await sourceId(PEOPLE_DB), {
    and: [{ property: "Email", email: { is_not_empty: true } }, { property: "LinkedIn", url: { is_empty: true } }],
  })
  if (!todo.length) return console.log("No rows with only an email")
  const byEmail = new Map(todo.map((page) => [read(page.properties.Email).toLowerCase(), page]))
  const { found } = await runActor("b2bsearch~reverse-email-lookup", { emails: [...byEmail.keys()].slice(0, 1000), compact: true })
  const companyId = await companyBook()
  let filled = 0
  for (const person of found) {
    const page = byEmail.get(person._input?.email?.toLowerCase())
    if (!page || person._matchCandidates > 1) continue // several people share this address: check by hand
    const company = await companyId({ companyName: person.companyName })
    const links = person.contactInformation?.socialLinks ?? {}
    const fresh = props({
      Name: { title: text(person.fullName) },
      Stage: { select: { name: "New" } },
      Title: { rich_text: text(person.jobTitle) },
      Company: { relation: company ? [{ id: company }] : [] },
      Phone: { phone_number: person.phone },
      Location: { rich_text: text(person.location) },
      LinkedIn: { url: link(person.profileUrl) },
      X: { url: link(links.twitterUrl) },
      GitHub: { url: link(links.githubUrl) },
    })
    // Keep whatever you typed: only empty cells are filled.
    const empty = Object.fromEntries(Object.entries(fresh).filter(([name]) => !read(page.properties[name])))
    await notion.pages.update({ page_id: page.id, properties: empty })
    filled++
  }
  console.log(`${todo.length} rows checked, ${filled} filled`)
}

const [command, arg] = process.argv.slice(2)
const commands = { setup: () => setup(arg), leads: () => leads(arg), enrich }
if (!commands[command]) throw new Error("Use: node crm.mjs setup <page URL> | leads | enrich")
await commands[command]()
