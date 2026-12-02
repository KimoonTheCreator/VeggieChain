import { supabase } from '../lib/supabase.js';

export type WeatherCondition = 'cerah' | 'hujan_sedang' | 'hujan_lebat';

export interface ForecastInput {
  commodityId: string;
  weatherCondition: WeatherCondition;
  isHolidayWeek: boolean;
  customNote?: string;
}

export type SalesHistoryRow = {
  id: number;
  recorded_date: string;
  sold_b2c_kg: number | null;
  sold_b2b_kg: number | null;
  total_demand_kg: number | null;
  weather_condition: string | null;
  is_weekend: boolean | null;
};

export interface DailyForecastPoint {
  dayLabel: string;
  demandKg: number;
}

export const WEATHER_MULTIPLIERS: Readonly<Record<WeatherCondition, number>> = {
  cerah: 1.0,
  hujan_sedang: 1.08,
  hujan_lebat: 1.18,
};

export const HOLIDAY_MULTIPLIER = 1.25;

// Urutan getUTCDay(): 0=Min, 1=Sen, 2=Sel, 3=Rab, 4=Kam, 5=Jum, 6=Sab
const DAY_NAMES_ID = ['Min', 'Sen', 'Sel', 'Rab', 'Kam', 'Jum', 'Sab'] as const;

// Bobot permintaan harian per hari dalam seminggu (jumlah = 1.00).
// Lonjakan alami jatuh tepat pada akhir pekan bisnis VeggieChain: Jumat–Minggu.
const WEEKDAY_WEIGHTS: Readonly<Record<number, number>> = {
  1: 0.11, // Sen
  2: 0.12, // Sel
  3: 0.12, // Rab
  4: 0.13, // Kam
  5: 0.17, // Jum
  6: 0.19, // Sab
  0: 0.16, // Min
};

const round2 = (n: number) => Math.round(n * 100) / 100;

export function unitLabelFromProductUnit(unit: string | null | undefined): string {
  const cleaned = (unit ?? '').replace(/^\//, '').trim();
  return cleaned.split(/\s+/)[0] || 'kg';
}

/**
 * Buat daftar 7 hari ke depan (mulai besok) berdasarkan tanggal WIB saat ini,
 * beserta bobot permintaan untuk masing-masing hari.
 */
export function getNext7WibDays(now = new Date()): Array<{ dayLabel: string; weight: number }> {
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
    days.push({
      dayLabel: DAY_NAMES_ID[dow],
      weight: WEEKDAY_WEIGHTS[dow],
    });
  }
  return days;
}

/**
 * Buang kalimat pada aiInsight yang mengulang angka metrik panel lain
 * (stok, prediksi, nominal, persentase) atau memakai istilah teknis.
 * Angka non-metrik seperti "2 hari" atau "H-2" tetap diizinkan.
 */
const REDUNDANT_INSIGHT_PATTERNS = [
  /one[-\s]?off/i,
  /\bbaseline\b/i,
  /\bmultiplier\b/i,
  /\bpengali\b/i,
  /dailySeries/i,
  /transaksi[^.]*\bdiabaikan\b/i,
  /\b\d+[\d.,]*\s*(kg|kilogram|pouch|krat|%|persen|rupiah|rp|idr)\b/i,
  /\b(rp|idr)\.?\s*\d/i,
];

const CONTRADICTS_RESTOCK_NEEDED = [
  /\b(belum|tidak|tak)\s+perlu\s+(menambah|tambah|restock|pengadaan)\b/i,
  /\bstok\s+(saat\s+ini\s+)?(masih\s+)?(cukup|mencukupi|aman)\b/i,
];

const CONTRADICTS_STOCK_SUFFICIENT = [
  /\b(segera|perlu|wajib)\s+(menambah|tambah|restock|pengadaan|siapkan\s+tambahan)\b/i,
  /\bstok\s+(diperkirakan\s+)?(kurang|tidak\s+cukup|menipis)\b/i,
];

export function stripRedundantInsight(text: string, isRestockNeeded?: boolean): string {
  const sentences = text
    .split(/(?<=[.!?])\s+/)
    .map((s) => s.trim())
    .filter(Boolean);

  return sentences
    .filter((sentence) => {
      if (REDUNDANT_INSIGHT_PATTERNS.some((re) => re.test(sentence))) return false;
      if (
        isRestockNeeded === true &&
        CONTRADICTS_RESTOCK_NEEDED.some((re) => re.test(sentence))
      ) {
        return false;
      }
      if (
        isRestockNeeded === false &&
        CONTRADICTS_STOCK_SUFFICIENT.some((re) => re.test(sentence))
      ) {
        return false;
      }
      return true;
    })
    .join(' ')
    .trim();
}

export function median(values: number[]): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

/**
 * Pisahkan transaksi one-off (mis. pembelian bulk) dari baseline harian.
 *
 * Aturan: baris dianggap one-off bila total_demand_kg > 3x median histori.
 * Untuk sampel kecil (2 baris), pakai nilai terkecil positif sebagai pembanding
 * supaya satu lonjakan ekstrem tidak menarik median ikut tinggi.
 */
export function splitOneOffRows(rows: SalesHistoryRow[]) {
  const totals = rows.map((r) => Number(r.total_demand_kg) || 0);
  const positiveTotals = totals.filter((v) => v > 0);
  const med = median(totals);
  const fallbackBase =
    totals.length > 0 ? totals.reduce((s, v) => s + v, 0) / totals.length : 0;

  let base = med > 0 ? med : fallbackBase;
  if (positiveTotals.length === 2) {
    base = Math.min(positiveTotals[0], positiveTotals[1]);
  }
  const thresholdKg = base * 3;

  const baselineRows: SalesHistoryRow[] = [];
  const oneOffRows: SalesHistoryRow[] = [];
  for (const row of rows) {
    const total = Number(row.total_demand_kg) || 0;
    if (base > 0 && total > thresholdKg) oneOffRows.push(row);
    else baselineRows.push(row);
  }

  return { baselineRows, oneOffRows, thresholdKg };
}

/**
 * Validasi & batasi dailySeries dari LLM supaya tidak melenceng akibat halusinasi
 * atau catatan bebas yang ekstrem. Mengembalikan null jika bentuk data tidak valid.
 */
export function normalizeLlmDailySeries(
  rawSeries: unknown,
  days: Array<{ dayLabel: string; weight: number }>,
  expectedWeekly: number,
  hasCustomNote: boolean
): DailyForecastPoint[] | null {
  if (!Array.isArray(rawSeries) || rawSeries.length !== 7) return null;

  const numericValues: number[] = [];
  for (const entry of rawSeries) {
    const val = Number((entry as { demandKg?: unknown })?.demandKg);
    if (!Number.isFinite(val) || val < 0) return null;
    numericValues.push(val);
  }

  const rawTotal = numericValues.reduce((sum, v) => sum + v, 0);
  if (rawTotal <= 0) return null;

  let scale = 1;
  if (expectedWeekly > 0) {
    const minFactor = hasCustomNote ? 0.5 : 0.9;
    const maxFactor = hasCustomNote ? 2.5 : 1.1;
    const minTotal = expectedWeekly * minFactor;
    const maxTotal = expectedWeekly * maxFactor;
    if (rawTotal < minTotal) scale = minTotal / rawTotal;
    else if (rawTotal > maxTotal) scale = maxTotal / rawTotal;
  }

  return days.map((day, i) => ({
    dayLabel: day.dayLabel,
    demandKg: Math.max(1, Math.round(numericValues[i] * scale)),
  }));
}

export function buildStatisticalDailySeries(
  expectedWeekly: number,
  days: Array<{ dayLabel: string; weight: number }>
): DailyForecastPoint[] {
  const safeWeekly = Math.max(0, expectedWeekly);
  return days.map((day) => ({
    dayLabel: day.dayLabel,
    demandKg: safeWeekly > 0 ? Math.max(1, Math.round(safeWeekly * day.weight)) : 0,
  }));
}

export async function generateAiDemandForecast(input: ForecastInput) {
  if (input.commodityId === 'PRD-004') {
    throw new Error(
      'Paket B2B (PRD-004) adalah bundling virtual; prediksi dilakukan pada komoditas komponennya.'
    );
  }

  // 1. Ambil stok aktual & profil produk dari Supabase
  const { data: product, error: prodErr } = await supabase
    .from('products')
    .select('*')
    .eq('id', input.commodityId)
    .single();

  if (prodErr || !product) {
    throw new Error(`Komoditas ${input.commodityId} tidak ditemukan di Supabase.`);
  }

  // 2. Ambil 14 catatan penjualan terbaru dari Supabase (hasil POD selesai
  //    maupun input manual), lalu pisahkan transaksi one-off.
  const { data: historyData, error: historyErr } = await supabase
    .from('sales_history')
    .select('id, recorded_date, sold_b2c_kg, sold_b2b_kg, total_demand_kg, weather_condition, is_weekend')
    .eq('commodity_id', input.commodityId)
    .order('recorded_date', { ascending: false })
    .order('id', { ascending: false })
    .limit(14);

  if (historyErr) {
    throw new Error(`Gagal mengambil riwayat penjualan ${input.commodityId}: ${historyErr.message}`);
  }

  const historyRows = (historyData ?? []) as SalesHistoryRow[];
  const { baselineRows, oneOffRows, thresholdKg } = splitOneOffRows(historyRows);

  const baselineDailyKg =
    baselineRows.length > 0
      ? baselineRows.reduce((s, r) => s + Number(r.total_demand_kg), 0) / baselineRows.length
      : product.base_weekly_sales / 7;
  const oneOffExcludedKg = round2(
    oneOffRows.reduce((s, r) => s + Number(r.total_demand_kg || 0), 0)
  );

  const unitLabel = unitLabelFromProductUnit(product.unit);
  const next7Days = getNext7WibDays();
  const dayLabels = next7Days.map((d) => d.dayLabel);
  const wMult = WEATHER_MULTIPLIERS[input.weatherCondition] ?? WEATHER_MULTIPLIERS.hujan_sedang;
  const hMult = input.isHolidayWeek ? HOLIDAY_MULTIPLIER : 1.0;
  const expectedWeekly = baselineDailyKg * 7 * wMult * hMult;
  const cleanedNote = (input.customNote ?? '').trim().slice(0, 300);

  const apiKey = process.env.DEEPSEEK_API_KEY;
  const modelName = 'deepseek-chat';
  const apiEndpoint = 'https://api.deepseek.com/chat/completions';

  let dailySeries: DailyForecastPoint[] = [];
  let aiInsight = '';
  let aiModel = modelName;

  if (apiKey && !apiKey.includes('TEMPEL_')) {
    try {
      const exampleSeries = dayLabels.map((dayLabel) => ({ dayLabel, demandKg: 0 }));
      const contextPayload = {
        komoditas: `${product.name} (${product.id})`,
        satuan_jual: unitLabel,
        rata_rata_mingguan_dasar: product.base_weekly_sales,
        stok_cold_storage_saat_ini: product.stock_kg,
        baseline_harian: round2(baselineDailyKg),
        faktor_cuaca: wMult,
        faktor_libur: hMult,
        target_mingguan_acuan: round2(expectedWeekly),
        urutan_7_hari_ke_depan: dayLabels,
        transaksi_one_off_diabaikan: {
          jumlah_transaksi: oneOffRows.length,
          total_unit: oneOffExcludedKg,
          ambang_one_off: round2(thresholdKg),
          keterangan:
            'Pembelian bulk / transaksi sekali besar. SUDAH dikeluarkan dari baseline; jangan ditambahkan ke proyeksi.',
        },
        skenario_7_hari_ke_depan: {
          kondisi_cuaca: input.weatherCondition,
          pekan_libur_panjang: input.isHolidayWeek,
          catatan_khusus_lapangan: cleanedNote || 'Tidak ada catatan khusus',
        },
        data_historis_baseline: baselineRows,
      };

      const response = await fetch(apiEndpoint, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${apiKey}`,
        },
        body: JSON.stringify({
          model: modelName,
          temperature: 0.2,
          response_format: { type: 'json_object' },
          messages: [
            {
              role: 'system',
              content:
                'Anda adalah layanan mikro StockPrediction (AI Demand Forecasting) pada sistem rantai pasok pertanian VeggieChain. ' +
                `Tugas: proyeksikan permintaan harian (dalam satuan ${unitLabel}) selama 7 hari ke depan sesuai urutan_7_hari_ke_depan (${dayLabels.join(', ')}) dari data penjualan B2C & B2B. ` +
                'Gunakan target_mingguan_acuan (= baseline_harian x 7 x faktor_cuaca x faktor_libur) sebagai patokan, pertimbangkan lonjakan akhir pekan (Jum-Min), cuaca, dan catatan lapangan. ' +
                'Transaksi one-off pada field transaksi_one_off_diabaikan SUDAH dikeluarkan dari data_historis_baseline dan TIDAK BOLEH ditambahkan ke proyeksi. ' +
                'Jika tidak ada catatan lapangan khusus, total dailySeries harus berada dalam rentang 0.9-1.1 x target_mingguan_acuan. ' +
                'Untuk aiInsight, tulis 2-3 kalimat rekomendasi operasional dalam Bahasa Indonesia yang sederhana dan langsung bisa ditindaklanjuti. ' +
                'Jangan menyebut angka stok, angka prediksi, persentase, atau nominal rupiah karena sudah tampil di panel lain. ' +
                'Jangan memakai istilah teknis seperti baseline, multiplier, pengali, one-off, atau dailySeries. ' +
                'Fokus pada tindakan dan waktu: perlu tambah pasokan atau tidak (mempertimbangkan buffer 15% di atas total proyeksi terhadap stok saat ini), kapan mulai bersiap, dan apa yang harus dijaga. ' +
                `Balas HANYA dengan objek JSON valid tanpa penjelasan tambahan, dengan bentuk tepat seperti ini: {"dailySeries":${JSON.stringify(exampleSeries)},"aiInsight":"rekomendasi singkat dalam Bahasa Indonesia"}.`,
            },
            {
              role: 'user',
              content: `Hitung proyeksi permintaan 7 hari ke depan berdasarkan konteks data berikut:\n${JSON.stringify(contextPayload)}`,
            },
          ],
        }),
        signal: AbortSignal.timeout(45_000),
      });

      if (!response.ok) {
        const errBody = await response.text();
        throw new Error(`DeepSeek API HTTP ${response.status}: ${errBody}`);
      }

      const result = await response.json();
      const rawText = result?.choices?.[0]?.message?.content ?? '';
      const cleanedText = rawText
        .trim()
        .replace(/^```(?:json)?\s*/i, '')
        .replace(/```$/, '');
      const parsed = JSON.parse(cleanedText);

      const normalized = normalizeLlmDailySeries(
        parsed.dailySeries,
        next7Days,
        expectedWeekly,
        cleanedNote.length > 0
      );

      if (normalized) {
        dailySeries = normalized;
        aiModel = result?.model || modelName;
        aiInsight = typeof parsed.aiInsight === 'string' ? parsed.aiInsight : '';
      }
    } catch (err) {
      console.error('Error memanggil DeepSeek API:', err);
    }
  }

  // Fallback jika API Key belum diisi, gagal terhubung, atau respons tidak valid
  if (dailySeries.length === 0) {
    aiModel = 'statistical-fallback';
    dailySeries = buildStatisticalDailySeries(expectedWeekly, next7Days);
    aiInsight = '';
  }

  // Selalu hitung predictedDemandKg dari jumlah dailySeries agar grafik & total konsisten.
  const predictedDemandKg = dailySeries.reduce((sum, item) => sum + item.demandKg, 0);
  const safetyBufferKg = Math.round(predictedDemandKg * 0.15);
  const totalRequiredKg = predictedDemandKg + safetyBufferKg;
  const recommendedRestockKg = Math.max(0, totalRequiredKg - product.stock_kg);
  const isRestockNeeded = recommendedRestockKg > 0;

  // Rekomendasi harus berupa tindakan, bukan pengulangan angka di panel lain.
  const fallbackInsight = isRestockNeeded
    ? `Stok diperkirakan kurang untuk sepekan ke depan. Segera siapkan tambahan pasokan dari petani mitra${
        input.isHolidayWeek ? ', lebih awal karena ada libur panjang' : ''
      }, terutama menjelang akhir pekan.`
    : 'Stok masih cukup untuk sepekan ke depan, jadi belum perlu menambah pasokan. Pastikan panen dan pengiriman siap menjelang akhir pekan (Jumat–Minggu).';

  const cleanedInsight = stripRedundantInsight(aiInsight, isRestockNeeded);
  aiInsight = cleanedInsight.length > 0 ? cleanedInsight : fallbackInsight;

  return {
    commodityId: product.id,
    commodityName: product.name,
    unitLabel,
    currentStockKg: product.stock_kg,
    predictedDemandKg,
    safetyBufferKg,
    totalRequiredKg,
    recommendedRestockKg,
    isRestockNeeded,
    refFarmerPrice: product.base_farmer_price,
    dailySeries,
    aiInsight,
    aiModel,
    // Transparansi: berapa yang dijadikan baseline vs yang diabaikan sebagai one-off.
    baselineDailyKg: round2(baselineDailyKg),
    oneOffExcludedKg,
    oneOffExcludedCount: oneOffRows.length,
    recentHistory: historyRows.slice(0, 5),
  };
}
