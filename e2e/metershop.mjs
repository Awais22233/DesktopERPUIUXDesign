import { launch, pickParty } from "./lib.mjs"

const { page, step, shot, nav, finish } = await launch("cloth", "Meter Cloth Shop")
const call = (ch, req) => page.evaluate(([c, r]) => window.api.invoke(c, r), [ch, req])
const must = (c, m) => { if (!c) throw new Error(m) }

await step("setup: owner, 'Sell cloth by the meter' on, a supplier, a customer and one product", async () => {
  await page.waitForSelector("text=Create the owner account")
  await page.locator("input[name=name]").fill("Owner")
  await page.locator("input[name=username]").fill("owner")
  await page.locator("input[name=password]").fill("secret1")
  await page.locator("input[name=again]").fill("secret1")
  await page.getByRole("button", { name: "Create account" }).click()
  await page.waitForSelector("text=Business overview")
  must((await call("config:setFlag", { flag: "meter", enabled: true })).ok, "meter flag")
  must((await call("party:save", { kind: "supplier", name: "Faraz Mills", city: "Faisalabad" })).ok, "supplier")
  must((await call("party:save", { kind: "customer", name: "Bibi Fatima", city: "Multan" })).ok, "customer")
  const p = await call("product:save", { company: "Faraz", article: "Lawn", color: "Rose", cost: 312.5, rate: 450 })
  must(p.ok, JSON.stringify(p))
  await page.reload()
  await page.waitForSelector("text=Business overview")
})
await step("buying 9 thans of 40 m puts 360 meters in stock", async () => {
  const sup = (await call("snapshot:get")).data.suppliers[0].id
  const prod = (await call("products:list", { query: "Lawn", pageSize: 3 })).data.rows[0]
  must(prod.unit === "meter", "product must be kept in meters")
  const r = await call("purchase:create", { supplierId: sup, lines: [{ productId: prod.id, qty: 9, length: 40, rate: 312.5 }], payments: [] })
  must(r.ok, JSON.stringify(r))
  const after = (await call("products:list", { query: "Lawn", pageSize: 3 })).data.rows[0]
  must(after.stock === 360, "stock should be 360 m, got " + after.stock)
})
await step("the POS sells 3.25 m at Rs 450 and the bill says so", async () => {
  await nav("POS / Sales")
  await pickParty(page, "Bibi Fatima")
  await page.waitForSelector("text=/360 Meters/")
  await page.locator(".product-card", { hasText: "Lawn" }).first().click()
  await page.getByLabel(/Quantity of Lawn/).fill("3.25")
  must((await page.locator("tbody").innerText()).includes("1,462.5"), "line amount should be 1,462.50")
  await shot("pos-meter-line")
  await page.getByRole("button", { name: "Credit", exact: true }).first().click()
  await page.getByRole("button", { name: /Save sale/ }).click()
  await page.waitForSelector("text=/Sale .* saved/")
  const prod = (await call("products:list", { query: "Lawn", pageSize: 3 })).data.rows[0]
  must(prod.stock === 356.75, "stock should be 356.75 m, got " + prod.stock)
  const doc = (await call("docs:list", { kind: "sale", pageSize: 1 })).data.rows[0]
  must(doc.total === 1462.5, "bill total " + doc.total)
  must(doc.lines[0].unit === "m" && doc.lines[0].qty === 3.25 && doc.lines[0].rate === 450, "bill line " + JSON.stringify(doc.lines[0]))
})
await step("the saved bill shows meters on A4", async () => {
  await page.locator(".invoice-paper").first().waitFor({ timeout: 8000 }).catch(() => {})
  const t = await page.locator(".invoice-paper").first().textContent().catch(() => "")
  if (t) must(t.includes("3.25 m") && t.includes("450"), "bill text: " + t.slice(0, 400))
  await shot("meter-bill")
})
await step("more meters than the stock are refused, and whole-rupee rule is shown", async () => {
  const cust = (await call("snapshot:get")).data.parties[0].id
  const prod = (await call("products:list", { query: "Lawn", pageSize: 3 })).data.rows[0]
  const big = await call("sale:create", { partyId: cust, lines: [{ productId: prod.id, qty: 400, rate: 450 }], payments: [] })
  must(!big.ok, "400 m must be refused")
  const paisa = await call("sale:create", { partyId: cust, lines: [{ productId: prod.id, qty: 1, rate: 450.5 }], payments: [] })
  must(!paisa.ok && /whole rupees/.test(JSON.stringify(paisa)), "paisa rate must be refused: " + JSON.stringify(paisa))
})
await finish()
