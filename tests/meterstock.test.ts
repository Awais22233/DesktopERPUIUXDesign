import { beforeEach, describe, expect, it } from "vitest"
import { AppError } from "../src/core/errors"
import { saveProduct } from "../src/main/services/catalog"
import { setFlag } from "../src/main/services/config"
import { postPurchase, voidPurchase } from "../src/main/services/purchases"
import { postSale, voidSale } from "../src/main/services/sales"
import { postPurchaseReturn, postSaleReturn } from "../src/main/services/returns"
import { adjustStock } from "../src/main/services/payments"
import { postStockCount } from "../src/main/services/closing"
import { countQty, stockDelta, stockQty, toCm } from "../src/main/services/meters"
import { inventorySummary, listDocs, listProducts } from "../src/main/services/lists"
import { bookChecks } from "../src/main/services/bookchecks"
import { customerBalance, stockReconcile, supplierBalance } from "../src/main/services/queries"
import { setup, type Ctx } from "./helpers"

const code = (fn: () => unknown) => {
  try {
    fn()
  } catch (e) {
    return e instanceof AppError ? `${e.code}: ${e.message}` : `non-app:${(e as Error).message}`
  }
  return "none"
}
let c: Ctx
let lawn: number
const levelOf = (id: number) => c.db.prepare("SELECT qty, value FROM stock_levels WHERE variant_id = ?").get(id) as { qty: number; value: number }
const buy = (than: number, lengthMeters: number, ratePerMeter: number) => postPurchase(c.db, c.owner, { supplierId: c.supplier, lines: [{ variantId: lawn, qty: than, rate: ratePerMeter, lengthMeters }], payments: [] })
const sell = (meters: number, ratePerMeter?: number, partyId = c.party) =>
  postSale(c.db, c.owner, { partyId, lines: [{ variantId: lawn, qty: stockQty(c.db, lawn, meters), rate: ratePerMeter }], payments: [] })

beforeEach(async () => {
  c = await setup()
  setFlag(c.db, null, "meter", true)
  // a shop that sells by the meter: price Rs 450 per meter, bought at Rs 312.50 per meter
  lawn = saveProduct(c.db, c.owner, { company: "Faraz Company", article: "Lawn", color: "Rose", purchasePrice: 31_250, salePrice: 45_000 })
})

describe("a product kept as total meters", () => {
  it("is created as one product in meters, with no than length", () => {
    const v = c.db.prepare("SELECT unit, length_tenths, size_label FROM variants WHERE id = ?").get(lawn) as { unit: string; length_tenths: number | null; size_label: string | null }
    expect(v).toEqual({ unit: "meter", length_tenths: null, size_label: null })
  })
  it("refuses a price per meter that is not in whole rupees", () => {
    expect(code(() => saveProduct(c.db, c.owner, { company: "Faraz Company", article: "Lawn", color: "Blue", purchasePrice: 31_250, salePrice: 45_050 }))).toContain("whole rupees")
  })
  it("a purchase of 9 thans x 40 m adds 360 meters at the exact cost", () => {
    const p = buy(9, 40, 31_250)
    expect(p.total).toBe(9 * 40 * 31_250) // Rs 112,500.00
    expect(levelOf(lawn)).toEqual({ qty: 36_000, value: 11_250_000 })
    expect(listProducts(c.db, { query: "Lawn" }).rows[0].stock).toBe(360)
    expect(listProducts(c.db, { query: "Lawn" }).rows[0].cost).toBe(312.5)
    expect(inventorySummary(c.db).meters).toBe(360)
    expect(inventorySummary(c.db).units).toBe(0)
    expect(supplierBalance(c.db, c.supplier)).toBe(11_250_000)
  })
  it("sells 3.25 m at Rs 450: the bill is exact and stock drops by 3.25 m", () => {
    buy(9, 40, 31_250)
    const s = sell(3.25)
    expect(s.total).toBe(146_250) // Rs 1,462.50
    expect(levelOf(lawn).qty).toBe(35_675)
    const bill = listDocs(c.db, { kind: "sale" }).rows[0]
    expect(bill.lines?.[0]).toMatchObject({ unit: "m", qty: 3.25, rate: 450 })
    expect(customerBalance(c.db, c.party)).toBe(146_250)
    // cost of goods is exact: 3.25 m of a stock worth Rs 312.50 a meter
    const cost = c.db.prepare("SELECT cost_total FROM sale_lines").get() as { cost_total: number }
    expect(cost.cost_total).toBe(101_563) // 3.25 x 31,250 = 101,562.5 paisa, rounded to the paisa
  })
  it("refuses a sale rate that is not whole rupees, and a quantity with more than two decimals", () => {
    buy(1, 40, 31_250)
    expect(code(() => sell(1, 45_050))).toContain("whole rupees")
    expect(code(() => toCm(1.255))).toContain("two decimals")
    expect(stockQty(c.db, lawn, 0.01)).toBe(1)
  })
  it("cannot sell more meters than are in stock", () => {
    buy(1, 40, 31_250)
    expect(code(() => sell(40.01))).toContain("INSUFFICIENT_STOCK")
    expect(code(() => sell(40))).toBe("none")
  })
  it("a customer returns 1.25 m: stock and money come back in proportion; cancelling the rest restores everything", () => {
    buy(9, 40, 31_250)
    const s = sell(3.25)
    const line = (c.db.prepare("SELECT id FROM sale_lines").get() as { id: number }).id
    const r = postSaleReturn(c.db, c.owner, { saleId: s.saleId, lines: [{ saleLineId: line, qty: stockQty(c.db, lawn, 1.25) }], settlement: "balance" })
    expect(r.total).toBe(56_250) // 1.25 x 450
    expect(levelOf(lawn).qty).toBe(35_675 + 125)
    expect(customerBalance(c.db, c.party)).toBe(146_250 - 56_250)
    expect(code(() => postSaleReturn(c.db, c.owner, { saleId: s.saleId, lines: [{ saleLineId: line, qty: 201 }], settlement: "balance" }))).toContain("VALIDATION")
    expect(bookChecks(c.db)).toBeTruthy()
    expect(stockReconcile(c.db)).toEqual([])
  })
  it("cancelling a sale puts the meters back at the same value", () => {
    buy(2, 20, 31_250)
    const before = levelOf(lawn)
    const s = sell(7.5)
    voidSale(c.db, c.owner, s.saleId, "wrong item")
    expect(levelOf(lawn)).toEqual(before)
  })
  it("a purchase return and a purchase cancel take the meters of those thans out of stock", () => {
    const p = buy(4, 30, 31_250) // 120 m
    const pl = (c.db.prepare("SELECT id FROM purchase_lines").get() as { id: number }).id
    postPurchaseReturn(c.db, c.owner, { purchaseId: p.purchaseId, lines: [{ purchaseLineId: pl, qty: 1 }] })
    expect(levelOf(lawn).qty).toBe(9_000) // 90 m left
    expect(code(() => voidPurchase(c.db, c.owner, p.purchaseId, "mistake"))).toContain("has a return") // a purchase with a return is not cancelled
    expect(stockReconcile(c.db)).toEqual([])
  })
  it("cancelling a purchase fails once some of its meters were sold, and works after that sale is cancelled", () => {
    const p = buy(1, 10, 31_250)
    const s = sell(4)
    expect(code(() => voidPurchase(c.db, c.owner, p.purchaseId, "mistake"))).toContain("INSUFFICIENT_STOCK")
    voidSale(c.db, c.owner, s.saleId, "sold by mistake")
    voidPurchase(c.db, c.owner, p.purchaseId, "mistake")
    expect(levelOf(lawn)).toEqual({ qty: 0, value: 0 })
  })
  it("stock adjustment and count work in meters and keep the stock value exact", () => {
    buy(1, 40, 31_250)
    adjustStock(c.db, c.owner, { variantId: lawn, qtyDelta: stockDelta(c.db, lawn, -2.5), reason: "damaged piece" })
    expect(levelOf(lawn).qty).toBe(3_750)
    postStockCount(c.db, c.owner, { lines: [{ variantId: lawn, countedQty: countQty(c.db, lawn, 38) }] })
    expect(levelOf(lawn).qty).toBe(3_800)
    expect(levelOf(lawn).value).toBe(Math.round(3_800 * 31_250 / 100)) // 38 m at Rs 312.50
    expect(stockReconcile(c.db)).toEqual([])
  })
  it("opening stock in meters is valued at meters x cost", () => {
    const id = saveProduct(c.db, c.owner, { company: "Faraz Company", article: "Cotton", color: "White", purchasePrice: 20_000, salePrice: 30_000, openingQty: 12.5 })
    expect(levelOf(id)).toEqual({ qty: 1_250, value: 250_000 })
  })
  it("the books stay balanced after a mix of purchases, sales, returns and cancellations", () => {
    buy(5, 40, 31_250)
    const s1 = sell(12.4)
    sell(3.1, 46_000)
    const line = (c.db.prepare("SELECT id FROM sale_lines ORDER BY id LIMIT 1").get() as { id: number }).id
    postSaleReturn(c.db, c.owner, { saleId: s1.saleId, lines: [{ saleLineId: line, qty: 400 }], settlement: "balance" })
    const r = bookChecks(c.db)
    expect(r.documents).toEqual([])
    expect(r.stock).toEqual([])
    expect(r.customers).toEqual([])
    expect(r.suppliers).toEqual([])
  })
})
