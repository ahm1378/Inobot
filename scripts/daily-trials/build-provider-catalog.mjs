import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'

const ROOT = process.cwd()
const SPEC_DIR = resolve(ROOT, 'docs/specs/004-iran-daily')
const OUT_PATH = resolve(ROOT, 'api/daily/data/provider-catalog.json')

function parseCsv(text) {
  const rows = []
  let row = []
  let cur = ''
  let inQuotes = false
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]
    if (ch === '"') {
      if (inQuotes && text[i + 1] === '"') {
        cur += '"'
        i++
      } else {
        inQuotes = !inQuotes
      }
    } else if (ch === ',' && !inQuotes) {
      row.push(cur)
      cur = ''
    } else if ((ch === '\n' || ch === '\r') && !inQuotes) {
      if (ch === '\r' && text[i + 1] === '\n') i++
      if (row.length > 0 || cur.length > 0) {
        row.push(cur)
        rows.push(row)
        row = []
        cur = ''
      }
    } else {
      cur += ch
    }
  }
  if (row.length > 0 || cur.length > 0) {
    row.push(cur)
    rows.push(row)
  }
  if (!rows.length) return []
  const headers = rows[0].map((h) => h.trim())
  return rows.slice(1).map((cols) => {
    const obj = {}
    headers.forEach((h, idx) => {
      obj[h] = (cols[idx] ?? '').trim()
    })
    return obj
  })
}

const services = parseCsv(readFileSync(resolve(SPEC_DIR, 'catalog/services.csv'), 'utf8'))
const releases = parseCsv(readFileSync(resolve(SPEC_DIR, 'catalog/release.csv'), 'utf8'))
const coverageLines = readFileSync(resolve(SPEC_DIR, 'catalog/coverage.jsonl'), 'utf8')
  .split(/\r?\n/)
  .filter((l) => l.trim().length > 0)
  .map((l) => JSON.parse(l))

const coverageById = new Map(coverageLines.map((c) => [c.id, c]))
const basalamLines = readFileSync(resolve(SPEC_DIR, 'evidence/basalam-discovery.jsonl'), 'utf8')
  .split(/\r?\n/)
  .filter((l) => l.trim().length > 0)
  .map((l) => JSON.parse(l))
const basalamToolsLine = basalamLines.find((l) => l.method === 'tools/list')

const mergedServices = services.map((s) => {
  const cov = coverageById.get(s.id)
  return {
    ...s,
    suggestedDomains: cov?.suggested || [],
    operationsEnabled: {
      read: false,
      quote: false,
      prepare: false,
      commit: false,
      cancel: false,
      inquire: false,
    },
  }
})

if (mergedServices.length !== 320) {
  throw new Error(`Expected 320 services, got ${mergedServices.length}`)
}

const bundle = {
  generatedAt: '2026-12-21T00:00:00.000Z',
  serviceCount: mergedServices.length,
  releaseCount: releases.length,
  services: mergedServices,
  releases,
  basalamObservedMcp: {
    host: basalamToolsLine.host,
    observedUtc: basalamToolsLine.utc,
    protocolVersion: basalamLines[0]?.version || '2025-06-18',
    tools: basalamToolsLine.tools,
  },
}

mkdirSync(dirname(OUT_PATH), { recursive: true })
writeFileSync(OUT_PATH, JSON.stringify(bundle, null, 2) + '\n', 'utf8')
console.log(`Generated ${OUT_PATH}: ${bundle.serviceCount} services, ${bundle.releaseCount} release entries, ${bundle.basalamObservedMcp.tools.length} Basalam MCP tools.`)
