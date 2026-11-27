// Tiny key-value store used by the API.
//  • MONGODB_URI set  → MongoDB (survives restarts / redeploys — use this on Render)
//  • otherwise        → JSON file at ./data/store.json (fine for local dev; Render's disk is wiped on redeploy)
//
// Data is grouped in "collections": carts, wishlists, orders, productOverrides.
import { readFile, writeFile, mkdir } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const FILE = join(dirname(fileURLToPath(import.meta.url)), 'data', 'store.json')

function fileBackend() {
  let cache = null
  let writing = Promise.resolve()
  const loadAll = async () => {
    if (cache) return cache
    try { cache = JSON.parse(await readFile(FILE, 'utf8')) } catch { cache = {} }
    return cache
  }
  const persist = () => {
    writing = writing.then(async () => {
      await mkdir(dirname(FILE), { recursive: true })
      await writeFile(FILE, JSON.stringify(cache, null, 2))
    })
    return writing
  }
  return {
    kind: 'file',
    async get(col, id) { const db = await loadAll(); return db[col]?.[id] ?? null },
    async set(col, id, value) { const db = await loadAll(); (db[col] ??= {})[id] = value; await persist() },
    async del(col, id) { const db = await loadAll(); if (db[col]) delete db[col][id]; await persist() },
    async all(col) { const db = await loadAll(); return Object.entries(db[col] || {}).map(([id, value]) => ({ id, value })) },
  }
}

async function mongoBackend(uri) {
  const { MongoClient } = await import('mongodb')
  const client = new MongoClient(uri)
  await client.connect()
  const kv = client.db(process.env.MONGODB_DB || 'finesse').collection('kv')
  await kv.createIndex({ col: 1 })
  const _id = (col, id) => `${col}:${id}`
  return {
    kind: 'mongodb',
    async get(col, id) { return (await kv.findOne({ _id: _id(col, id) }))?.value ?? null },
    async set(col, id, value) { await kv.updateOne({ _id: _id(col, id) }, { $set: { col, id, value } }, { upsert: true }) },
    async del(col, id) { await kv.deleteOne({ _id: _id(col, id) }) },
    async all(col) { return (await kv.find({ col }).toArray()).map(d => ({ id: d.id, value: d.value })) },
  }
}

export async function createStore() {
  if (process.env.MONGODB_URI) {
    try {
      const s = await mongoBackend(process.env.MONGODB_URI)
      console.log('Store: MongoDB')
      return s
    } catch (err) {
      console.error('MongoDB connection failed, falling back to file store:', err.message)
    }
  }
  console.log('Store: JSON file', FILE)
  return fileBackend()
}
