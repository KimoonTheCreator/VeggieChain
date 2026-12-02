import type { ForecastResult, Product } from '../types/veggiechain';

export function formatRupiah(amount: number): string {
  return 'IDR ' + Math.round(amount).toLocaleString('id-ID');
}

/**
 * Satuan stok mengikuti satuan jual produk.
 * '/krat 25kg' -> 'krat', '/pouch 500g' -> 'pouch', '/kg' -> 'kg'.
 * Catatan: kolom `stock_kg` menyimpan jumlah dalam satuan ini, bukan selalu kg.
 */
export function stockUnitLabel(unit: string): string {
  const cleaned = (unit ?? '').replace(/^\//, '').trim();
  return cleaned.split(/\s+/)[0] || 'kg';
}

/**
 * Hari "weekend" versi bisnis VeggieChain: Jumat, Sabtu, Minggu.
 * Diparse sebagai UTC agar tidak bergeser satu hari di zona waktu tertentu.
 */
export function isWeekendDate(isoDate: string): boolean {
  const [year, month, day] = isoDate.split('-').map(Number);
  if (!year || !month || !day) return false;
  const dayOfWeek = new Date(Date.UTC(year, month - 1, day)).getUTCDay();
  return dayOfWeek === 0 || dayOfWeek === 5 || dayOfWeek === 6;
}

// Urutan getUTCDay(): 0=Min, 1=Sen, 2=Sel, 3=Rab, 4=Kam, 5=Jum, 6=Sab
const DAY_NAMES_ID = ['Min', 'Sen', 'Sel', 'Rab', 'Kam', 'Jum', 'Sab'] as const;

// Bobot permintaan harian per hari dalam seminggu (lonjakan Jumat-Minggu).
const WEEKDAY_WEIGHTS: Readonly<Record<number, number>> = {
  1: 0.11, // Sen
  2: 0.12, // Sel
  3: 0.12, // Rab
  4: 0.13, // Kam
  5: 0.17, // Jum
  6: 0.19, // Sab
  0: 0.16, // Min
};

function getNext7WibDays(now = new Date()): Array<{ dayLabel: string; weight: number }> {
  const fmt = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Jakarta',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  });
  const parts = Object.fromEntries(fmt.formatToParts(now).map((p) => [p.type, p.value]));
  const year = Number(parts.year);
  const month = Number(parts.month);
  const day = Number(parts.day);

  const days: Array<{ dayLabel: string; weight: number }> = [];
  for (let offset = 1; offset <= 7; offset++) {
    const dow = new Date(Date.UTC(year, month - 1, day + offset)).getUTCDay();
    days.push({ dayLabel: DAY_NAMES_ID[dow], weight: WEEKDAY_WEIGHTS[dow] });
  }
  return days;
}

export function calculateLocalForecast(
  product: Product,
  weatherMultiplier: number,
  holidayMultiplier: number
): ForecastResult {
  const expectedWeekly = Math.max(
    0,
    product.baseWeeklySales * weatherMultiplier * holidayMultiplier
  );
  const next7Days = getNext7WibDays();
  const dailySeries = next7Days.map(({ dayLabel, weight }) => ({
    dayLabel,
    demandKg: expectedWeekly > 0 ? Math.max(1, Math.round(expectedWeekly * weight)) : 0,
  }));

  const predictedDemandKg = dailySeries.reduce((sum, d) => sum + d.demandKg, 0);
  const safetyBufferKg = Math.round(predictedDemandKg * 0.15);
  const totalRequiredKg = predictedDemandKg + safetyBufferKg;
  const recommendedRestockKg = Math.max(0, totalRequiredKg - product.stockKg);

  return {
    commodityId: product.id,
    commodityName: product.name,
    unitLabel: stockUnitLabel(product.unit),
    currentStockKg: product.stockKg,
    predictedDemandKg,
    safetyBufferKg,
    totalRequiredKg,
    recommendedRestockKg,
    isRestockNeeded: recommendedRestockKg > 0,
    refFarmerPrice: product.baseFarmerPrice,
    dailySeries,
    aiModel: 'local-fallback',
  };
}