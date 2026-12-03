import type { DB } from "../db/connection"
import { AppError } from "@core/errors"

/** Meters typed by a person (one decimal at most) to the whole number of tenths kept in the database. */
export function toTenths(meters: number): number {
  const t = Math.round(meters * 10)
  if (!Number.isFinite(meters) || Math.abs(meters * 10 - t) > 1e-6) throw new AppError("VALIDATION", "Length can have only one decimal, e.g. 44.5")
  if (t <= 0 || t > 100_000) throw new AppError("VALIDATION", "Length must be between 0.1 and 10,000 meters")
  return t
}

/** 400 -> "40", 445 -> "44.5" */
export function fmtMeters(tenths: number): string {
  return tenths % 10 === 0 ? String(tenths / 10) : (tenths / 10).toFixed(1)
}

export const lengthLabel = (tenths: number) => `${fmtMeters(tenths)} meter`

/** Price of one than from the price of one meter (both in paisa; the result is rounded to the paisa). */
export const perThan = (ratePerMeter: number, tenths: number) => Math.round((ratePerMeter * tenths) / 10)

interface VariantRow {
  id: number
  item_id: number
  color: string | null
  design: string | null
  length_tenths: number | null
}

/**
 * The variant of this product (article + colour + design) that has the given length.
 * Finds the existing one, uses the product's own empty variant when it has no length yet, or creates the length.
 * Called inside the caller's transaction.
 */
export function variantForLength(db: DB, variantId: number, tenths: number): number {
  const base = db.prepare("SELECT id, item_id, color, design, length_tenths FROM variants WHERE id = ?").get(variantId) as VariantRow | undefined
  if (!base) throw new AppError("NOT_FOUND", `Variant ${variantId} not found`)
  if (base.length_tenths === tenths) return base.id
  const sibling = db
    .prepare("SELECT id FROM variants WHERE item_id = ? AND COALESCE(color,'') = COALESCE(?, '') AND COALESCE(design,'') = COALESCE(?, '') AND length_tenths = ? ORDER BY active DESC, id LIMIT 1")
    .get(base.item_id, base.color, base.design, tenths) as { id: number } | undefined
  if (sibling) return sibling.id
  const used =
    db.prepare("SELECT 1 FROM stock_movements WHERE variant_id = ? LIMIT 1").get(base.id) ||
    db.prepare("SELECT 1 FROM sale_lines WHERE variant_id = ? LIMIT 1").get(base.id) ||
    db.prepare("SELECT 1 FROM purchase_lines WHERE variant_id = ? LIMIT 1").get(base.id)
  if (base.length_tenths === null && !used) {
    db.prepare("UPDATE variants SET length_tenths = ?, size_label = ? WHERE id = ?").run(tenths, lengthLabel(tenths), base.id)
    return base.id
  }
  return Number(
    db
      .prepare(
        `INSERT INTO variants(item_id, color, design, size_label, length_tenths, unit, purchase_price, sale_price, wholesale_price, min_stock, image)
         SELECT item_id, color, design, ?, ?, unit, purchase_price, sale_price, wholesale_price, 0, image FROM variants WHERE id = ?`,
      )
      .run(lengthLabel(tenths), tenths, base.id).lastInsertRowid,
  )
}

// ----- retail cloth: a product kept as total meters --------------------------------------------------
// A variant whose unit is "meter" keeps its stock in whole centimeters (3.25 m = 325), so every stock figure stays an integer.
// Its sale price is per meter and must be a whole number of rupees: then the price of one centimeter is a whole number of paisa
// and "quantity x rate" is exact. The people typing see and enter meters; centimeters never leave the database layer.
export const CM_PER_M = 100

/** Meters typed by a person (two decimals at most) to whole centimeters. */
export function toCm(meters: number): number {
  const c = Math.round(meters * CM_PER_M)
  if (!Number.isFinite(meters) || Math.abs(meters * CM_PER_M - c) > 1e-6) throw new AppError("VALIDATION", "Meters can have only two decimals, e.g. 3.25")
  if (c <= 0 || c > 100_000_000) throw new AppError("VALIDATION", "Meters must be between 0.01 and 1,000,000")
  return c
}

/** 325 -> "3.25", 300 -> "3", 350 -> "3.5" */
export const fmtCm = (cm: number) => String(Math.round(cm) / CM_PER_M)

export function isMeterVariant(db: DB, variantId: number): boolean {
  const v = db.prepare("SELECT unit FROM variants WHERE id = ?").get(variantId) as { unit: string } | undefined
  return v?.unit === "meter"
}

/** What a person typed as a quantity -> the whole number kept in stock: meters become centimeters, everything else must be whole. */
export function stockQty(db: DB, variantId: number, typed: number): number {
  if (isMeterVariant(db, variantId)) return toCm(typed)
  if (!Number.isInteger(typed) || typed <= 0) throw new AppError("VALIDATION", "Quantity must be a whole number greater than zero")
  return typed
}

/** Same, for a movement that may be negative (stock adjustment / count difference). Zero stays zero. */
export function stockDelta(db: DB, variantId: number, typed: number): number {
  if (!isMeterVariant(db, variantId)) return typed
  return typed < 0 ? -toCm(-typed) : typed === 0 ? 0 : toCm(typed)
}

/** Paisa per centimeter from paisa per meter; refused unless it is whole rupees per meter. */
export function ratePerCm(paisaPerMeter: number): number {
  if (!Number.isSafeInteger(paisaPerMeter) || paisaPerMeter % 100 !== 0) throw new AppError("VALIDATION", "A meter price must be in whole rupees, e.g. 450")
  return paisaPerMeter / 100
}

/** A counted quantity: zero is allowed (nothing left); meters become centimeters. */
export function countQty(db: DB, variantId: number, typed: number): number {
  if (typed === 0) return 0
  return isMeterVariant(db, variantId) ? toCm(typed) : typed
}
