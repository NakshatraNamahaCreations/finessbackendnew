import express from 'express'
import cors from 'cors'
import crypto from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { createStore } from './store.js'

const app = express()
app.use(cors({ origin: '*' }))
app.use(express.json({ limit: '8mb' })) // product photos are uploaded as compressed data URLs

const db = await createStore()

// ══ CATALOG ═════════════════════════════
// Products live in the store (collection "products"). On first run they are seeded from
// catalog.seed.json (generated from the storefront's productsData.js).
const CATEGORIES = [
  'Floor & Home Cleaners',
  'Laundry & Fabric Care',
  'Dish & Kitchen Care',
  'Toilet & Bathroom Cleaners',
  'Hand Washes',
  'Auto Care',
]

async function seedCatalogIfEmpty() {
  const existing = await db.all('products')
  if (existing.length) return
  const seed = JSON.parse(await readFile(new URL('./catalog.seed.json', import.meta.url), 'utf8'))
  for (const p of seed) await db.set('products', p.id, p)
  console.log(`Seeded ${seed.length} products`)
}
await seedCatalogIfEmpty()

const variantLabel = v => (v.scent ? `${v.scent} · ${v.size}` : v.size)

const allProducts = async () =>
  (await db.all('products')).map(r => r.value).sort((a, b) => (a.order ?? 0) - (b.order ?? 0))
const getProduct = id => db.get('products', id)
const findVariant = (product, label) => product.variants.find(v => v.label === label) || product.variants[0]

// ══ ADMIN AUTH ══════════════════════════
// Set ADMIN_PASSWORD on the server. Locally (not on Render) it defaults to "finesse-admin".
const ADMIN_PASSWORD = process.env.ADMIN_PASSWORD || (process.env.RENDER ? '' : 'finesse-admin')
const TOKEN_SECRET = process.env.ADMIN_TOKEN_SECRET || ADMIN_PASSWORD
const TOKEN_TTL_MS = 7 * 24 * 60 * 60 * 1000

const sign = payload => crypto.createHmac('sha256', TOKEN_SECRET).update(payload).digest('base64url')
const makeToken = () => {
  const payload = Buffer.from(JSON.stringify({ exp: Date.now() + TOKEN_TTL_MS })).toString('base64url')
  return `${payload}.${sign(payload)}`
}
const validToken = token => {
  if (!ADMIN_PASSWORD || !token) return false
  const [payload, sig] = token.split('.')
  if (!payload || !sig) return false
  const expected = sign(payload)
  if (sig.length !== expected.length || !crypto.timingSafeEqual(Buffer.from(sig), Buffer.from(expected))) return false
  try { return JSON.parse(Buffer.from(payload, 'base64url').toString()).exp > Date.now() } catch { return false }
}
const requireAdmin = (req, res, next) => {
  const token = (req.get('authorization') || '').replace(/^Bearer\s+/i, '')
  if (!validToken(token)) return res.status(401).json({ error: 'Unauthorized' })
  next()
}

// ══ PRODUCT ROUTES (public) ═════════════
app.get('/api/products', async (req, res) => {
  const { category, id } = req.query
  let list = (await allProducts()).filter(p => !p.hidden)
  if (category) list = list.filter(p => p.category === category)
  if (id) list = list.filter(p => p.id === id)
  res.json(list)
})

app.get('/api/products/:id', async (req, res) => {
  const p = await getProduct(req.params.id)
  if (!p || p.hidden) return res.status(404).json({ error: 'Not found' })
  res.json(p)
})

// Uploaded product photos
app.get('/api/images/:id', async (req, res) => {
  const img = await db.get('images', req.params.id)
  if (!img) return res.status(404).end()
  res.set('Content-Type', img.type)
  res.set('Cache-Control', 'public, max-age=31536000, immutable')
  res.send(Buffer.from(img.data, 'base64'))
})

// ══ CART ROUTES ═════════════════════════
const getList = async (col, userId) => (await db.get(col, userId)) || []

app.get('/api/cart/:userId', async (req, res) => {
  res.json(await getList('carts', req.params.userId))
})

app.post('/api/cart/:userId', async (req, res) => {
  const { productId, variantLabel: label, qty = 1 } = req.body
  const cart = await getList('carts', req.params.userId)
  const product = await getProduct(productId)
  if (!product || product.hidden) return res.status(404).json({ error: 'Product not found' })
  const variant = findVariant(product, label)
  if (variant.inStock === false) return res.status(409).json({ error: 'Out of stock' })
  const key = productId + '|' + variant.label
  const existing = cart.find(i => i.key === key)
  if (existing) existing.qty += qty
  else cart.push({ key, productId, productName: product.name, subtitle: product.subtitle, variantLabel: variant.label, price: variant.price, qty })
  await db.set('carts', req.params.userId, cart)
  res.json(cart)
})

app.patch('/api/cart/:userId/:key', async (req, res) => {
  const cart = await getList('carts', req.params.userId)
  const item = cart.find(i => i.key === decodeURIComponent(req.params.key))
  if (!item) return res.status(404).json({ error: 'Item not found' })
  item.qty = Math.max(1, Number(req.body.qty) || 1)
  await db.set('carts', req.params.userId, cart)
  res.json(cart)
})

app.delete('/api/cart/:userId/:key', async (req, res) => {
  const key = decodeURIComponent(req.params.key)
  const cart = (await getList('carts', req.params.userId)).filter(i => i.key !== key)
  await db.set('carts', req.params.userId, cart)
  res.json(cart)
})

// ══ WISHLIST ROUTES ══════════════════════
// wishlist items: { key: "productId|variantLabel", productId, variantLabel }
const enrichWishlist = async list => {
  const products = await allProducts()
  return list.map(item => {
    const p = products.find(x => x.id === item.productId)
    if (!p) return null
    const v = findVariant(p, item.variantLabel)
    return { key: item.key, productId: p.id, productName: p.name, subtitle: p.subtitle, category: p.category, variantLabel: v.label, price: v.price }
  }).filter(Boolean)
}

app.get('/api/wishlist/:userId', async (req, res) => {
  const list = await getList('wishlists', req.params.userId)
  res.json(list.map(i => i.key))
})

app.get('/api/wishlist/:userId/full', async (req, res) => {
  res.json(await enrichWishlist(await getList('wishlists', req.params.userId)))
})

app.post('/api/wishlist/:userId', async (req, res) => {
  const { productId, variantLabel: label } = req.body
  const list = await getList('wishlists', req.params.userId)
  const p = await getProduct(productId)
  if (!p) return res.status(404).json({ error: 'Product not found' })
  const v = findVariant(p, label)
  const key = productId + '|' + v.label
  if (!list.find(i => i.key === key)) list.push({ key, productId, variantLabel: v.label })
  await db.set('wishlists', req.params.userId, list)
  res.json(list.map(i => i.key))
})

app.delete('/api/wishlist/:userId/:key', async (req, res) => {
  const key = decodeURIComponent(req.params.key)
  const list = (await getList('wishlists', req.params.userId)).filter(i => i.key !== key)
  await db.set('wishlists', req.params.userId, list)
  res.json(list.map(i => i.key))
})

// ══ ORDER ROUTES ════════════════════════
app.post('/api/orders/:userId', async (req, res) => {
  const { orderId, items, subtotal, delivery, grandTotal, address, payment, placedAt } = req.body
  const orders = await getList('orders', req.params.userId)
  const order = {
    orderId, items, subtotal, delivery, grandTotal, address, payment,
    placedAt: placedAt || new Date().toISOString(),
    status: 'Confirmed',
    history: [{ status: 'Confirmed', at: new Date().toISOString() }],
  }
  orders.unshift(order)
  await db.set('orders', req.params.userId, orders)
  res.status(201).json(order)
})

app.get('/api/orders/:userId', async (req, res) => {
  res.json(await getList('orders', req.params.userId))
})

// ══ ADMIN ROUTES ════════════════════════
const ORDER_STATUSES = ['Confirmed', 'Packed', 'Shipped', 'Delivered', 'Cancelled']

// Password check: a password changed from the admin panel (stored hashed) wins over the ADMIN_PASSWORD env var.
const hashPassword = (pw, salt = crypto.randomBytes(16).toString('hex')) => `${salt}:${crypto.scryptSync(pw, salt, 32).toString('hex')}`
const sameString = (a, b) => a.length === b.length && crypto.timingSafeEqual(Buffer.from(a), Buffer.from(b))
async function passwordMatches(given) {
  const saved = await db.get('settings', 'admin')
  if (saved?.passwordHash) {
    const [salt, hash] = saved.passwordHash.split(':')
    return sameString(crypto.scryptSync(given, salt, 32).toString('hex'), hash)
  }
  return !!ADMIN_PASSWORD && sameString(given, ADMIN_PASSWORD)
}

app.post('/api/admin/login', async (req, res) => {
  if (!ADMIN_PASSWORD) return res.status(503).json({ error: 'Admin is not configured. Set ADMIN_PASSWORD on the server.' })
  const given = String(req.body?.password || '')
  if (!(await passwordMatches(given))) return res.status(401).json({ error: 'Incorrect password' })
  res.json({ token: makeToken() })
})

app.post('/api/admin/password', requireAdmin, async (req, res) => {
  const current = String(req.body?.current || '')
  const next = String(req.body?.next || '')
  if (!(await passwordMatches(current))) return res.status(400).json({ error: 'Your current password is not correct' })
  if (next.length < 8) return res.status(400).json({ error: 'The new password must be at least 8 characters' })
  if (next === current) return res.status(400).json({ error: 'The new password must be different from the current one' })
  await db.set('settings', 'admin', { passwordHash: hashPassword(next), changedAt: new Date().toISOString() })
  res.json({ ok: true, persistent: db.kind === 'mongodb' })
})

app.get('/api/admin/meta', requireAdmin, (req, res) => {
  res.json({ categories: CATEGORIES, statuses: ORDER_STATUSES, store: db.kind })
})

const allOrders = async () =>
  (await db.all('orders'))
    .flatMap(({ id: userId, value }) => (value || []).map(o => ({ ...o, userId })))
    .sort((a, b) => new Date(b.placedAt) - new Date(a.placedAt))

app.get('/api/admin/orders', requireAdmin, async (req, res) => {
  res.json(await allOrders())
})

app.patch('/api/admin/orders/:userId/:orderId', requireAdmin, async (req, res) => {
  const { status } = req.body
  if (!ORDER_STATUSES.includes(status)) return res.status(400).json({ error: 'Invalid status' })
  const orders = await getList('orders', req.params.userId)
  const order = orders.find(o => o.orderId === req.params.orderId)
  if (!order) return res.status(404).json({ error: 'Order not found' })
  order.status = status
  order.history = [...(order.history || []), { status, at: new Date().toISOString() }]
  await db.set('orders', req.params.userId, orders)
  res.json({ ...order, userId: req.params.userId })
})

app.get('/api/admin/stats', requireAdmin, async (req, res) => {
  const orders = await allOrders()
  const live = orders.filter(o => o.status !== 'Cancelled')
  const revenue = live.reduce((s, o) => s + (Number(o.grandTotal) || 0), 0)

  // revenue per day, last 30 days — days are counted in India time (the store's timezone)
  const dayKey = t => new Date(t).toLocaleDateString('en-CA', { timeZone: 'Asia/Kolkata' }) // YYYY-MM-DD
  const days = []
  for (let i = 29; i >= 0; i--) days.push({ date: dayKey(Date.now() - i * 86400000), revenue: 0, orders: 0 })
  const byDate = Object.fromEntries(days.map(d => [d.date, d]))
  for (const o of live) {
    const key = dayKey(o.placedAt)
    if (byDate[key]) { byDate[key].revenue += Number(o.grandTotal) || 0; byDate[key].orders += 1 }
  }

  // top products by units
  const units = {}
  for (const o of live) for (const it of o.items || []) {
    const k = it.productId
    units[k] ??= { productId: k, name: it.productName, units: 0, revenue: 0 }
    units[k].units += it.qty
    units[k].revenue += it.qty * it.price
  }
  const products = await allProducts()
  const customers = new Set(orders.map(o => o.address?.phone || o.userId))

  res.json({
    revenue,
    orders: orders.length,
    avgOrder: live.length ? Math.round(revenue / live.length) : 0,
    customers: customers.size,
    products: products.length,
    variants: products.reduce((s, p) => s + p.variants.length, 0),
    outOfStock: products.reduce((s, p) => s + p.variants.filter(v => v.inStock === false).length, 0),
    statusCounts: Object.fromEntries(ORDER_STATUSES.map(s => [s, orders.filter(o => o.status === s).length])),
    daily: days,
    topProducts: Object.values(units).sort((a, b) => b.units - a.units).slice(0, 5),
    recentOrders: orders.slice(0, 6),
  })
})

app.get('/api/admin/customers', requireAdmin, async (req, res) => {
  const map = {}
  for (const o of await allOrders()) {
    const key = o.address?.phone || o.userId
    map[key] ??= { key, name: o.address?.name || 'Guest', phone: o.address?.phone || '', email: o.address?.email || '', city: o.address?.city || '', orders: 0, spent: 0, lastOrder: o.placedAt }
    map[key].orders += 1
    if (o.status !== 'Cancelled') map[key].spent += Number(o.grandTotal) || 0
    if (new Date(o.placedAt) > new Date(map[key].lastOrder)) map[key].lastOrder = o.placedAt
  }
  res.json(Object.values(map).sort((a, b) => b.spent - a.spent))
})

// ── Admin: products ──
app.get('/api/admin/products', requireAdmin, async (req, res) => {
  res.json(await allProducts())
})

const slugify = s => String(s).toLowerCase().trim().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '')

function cleanProduct(input, existing = {}) {
  const variants = (input.variants || []).map(v => {
    const out = {
      scent: v.scent?.trim() || undefined,
      size: String(v.size || '').trim(),
      price: Math.max(0, Math.round(Number(v.price) || 0)),
      mrp: v.mrp ? Math.max(0, Math.round(Number(v.mrp))) : undefined,
      inStock: v.inStock !== false,
      images: {
        ...(v.images?.front ? { front: v.images.front } : {}),
        ...(v.images?.angle ? { angle: v.images.angle } : {}),
        ...(v.images?.back ? { back: v.images.back } : {}),
      },
    }
    out.label = variantLabel(out)
    return out
  }).filter(v => v.size)
  return {
    ...existing,
    id: existing.id || input.id,
    category: CATEGORIES.includes(input.category) ? input.category : (existing.category || CATEGORIES[0]),
    name: String(input.name || '').trim(),
    subtitle: String(input.subtitle || '').trim(),
    desc: String(input.desc || '').trim(),
    specs: (input.specs || []).map(s => String(s).trim()).filter(Boolean).slice(0, 6),
    tag: input.tag?.trim() || undefined,
    badge: input.badge?.trim() || undefined,
    hidden: !!input.hidden,
    order: input.order ?? existing.order ?? 999,
    variants,
    updatedAt: new Date().toISOString(),
  }
}

const validateProduct = p => {
  if (!p.name) return 'Product name is required'
  if (!p.variants.length) return 'Add at least one size / variant'
  const labels = p.variants.map(v => v.label)
  if (new Set(labels).size !== labels.length) return 'Two variants have the same scent and size'
  return null
}

app.post('/api/admin/products', requireAdmin, async (req, res) => {
  let id = slugify(req.body.id || req.body.name)
  if (!id) return res.status(400).json({ error: 'Product name is required' })
  while (await getProduct(id)) id = `${id}-${crypto.randomBytes(2).toString('hex')}`
  const all = await allProducts()
  const product = cleanProduct({ ...req.body, order: all.length }, { id, createdAt: new Date().toISOString() })
  const err = validateProduct(product)
  if (err) return res.status(400).json({ error: err })
  await db.set('products', id, product)
  res.status(201).json(product)
})

app.put('/api/admin/products/:id', requireAdmin, async (req, res) => {
  const existing = await getProduct(req.params.id)
  if (!existing) return res.status(404).json({ error: 'Not found' })
  const product = cleanProduct(req.body, existing)
  const err = validateProduct(product)
  if (err) return res.status(400).json({ error: err })
  await db.set('products', existing.id, product)
  res.json(product)
})

app.delete('/api/admin/products/:id', requireAdmin, async (req, res) => {
  if (!(await getProduct(req.params.id))) return res.status(404).json({ error: 'Not found' })
  await db.del('products', req.params.id)
  res.json({ ok: true })
})

// ── Admin: photo upload ──  body: { dataUrl: "data:image/webp;base64,..." }
app.post('/api/admin/upload', requireAdmin, async (req, res) => {
  const m = /^data:(image\/(?:webp|png|jpeg));base64,(.+)$/.exec(req.body?.dataUrl || '')
  if (!m) return res.status(400).json({ error: 'Upload a PNG, JPG or WebP image' })
  const bytes = Buffer.byteLength(m[2], 'base64')
  if (bytes > 4 * 1024 * 1024) return res.status(413).json({ error: 'Image is too large (max 4 MB)' })
  const id = crypto.randomBytes(10).toString('hex')
  await db.set('images', id, { type: m[1], data: m[2], size: bytes, at: new Date().toISOString() })
  res.status(201).json({ url: `${req.protocol}://${req.get('host')}/api/images/${id}` })
})

app.set('trust proxy', true) // Render terminates TLS — keep https in generated image URLs

const PORT = process.env.PORT || 4000
app.listen(PORT, () => console.log(`Finess API running on port ${PORT}`))
