import assert from 'node:assert/strict';
import test from 'node:test';

// Pastikan test bisa jalan meski tanpa file .env Supabase
process.env.SUPABASE_URL ||= 'https://example.supabase.co';
process.env.SUPABASE_SERVICE_ROLE_KEY ||= 'test-service-role-key';

const {
  buildStatisticalDailySeries,
  getNext7WibDays,
  normalizeLlmDailySeries,
  splitOneOffRows,
  stripRedundantInsight,
  unitLabelFromProductUnit,
} = await import('./aiForecast.js');

test('getNext7WibDays anchors to tomorrow WIB and gives peak weights to Fri-Sun', () => {
  // 2026-12-02 (Rabu) 10:00 WIB -> besok Kamis (Kam)
  const days = getNext7WibDays(new Date('2026-12-02T03:00:00Z'));
  assert.deepEqual(
    days.map((d) => d.dayLabel),
    ['Kam', 'Jum', 'Sab', 'Min', 'Sen', 'Sel', 'Rab']
  );

  const byDay = Object.fromEntries(days.map((d) => [d.dayLabel, d.weight]));
  assert.equal(byDay.Jum, 0.17);
  assert.equal(byDay.Sab, 0.19);
  assert.equal(byDay.Min, 0.16);
  assert.ok(byDay.Sab > byDay.Sen);
  assert.ok(byDay.Jum > byDay.Sen);

  const weightSum = days.reduce((sum, d) => sum + d.weight, 0);
  assert.ok(Math.abs(weightSum - 1.0) < 1e-9);
});

test('splitOneOffRows excludes >3x bulk spikes including 2-row small samples', () => {
  const twoRows = [
    {
      id: 1,
      recorded_date: '2026-12-01',
      sold_b2c_kg: 10,
      sold_b2b_kg: 0,
      total_demand_kg: 10,
      weather_condition: 'cerah',
      is_weekend: false,
    },
    {
      id: 2,
      recorded_date: '2026-12-02',
      sold_b2c_kg: 0,
      sold_b2b_kg: 500,
      total_demand_kg: 500,
      weather_condition: 'cerah',
      is_weekend: false,
    },
  ];

  const small = splitOneOffRows(twoRows);
  assert.equal(small.baselineRows.length, 1);
  assert.equal(small.oneOffRows.length, 1);
  assert.equal(small.oneOffRows[0].id, 2);

  const multiRows = [20, 22, 25, 24, 180].map((qty, idx) => ({
    id: idx + 1,
    recorded_date: `2026-11-2${idx + 1}`,
    sold_b2c_kg: qty,
    sold_b2b_kg: 0,
    total_demand_kg: qty,
    weather_condition: 'cerah',
    is_weekend: false,
  }));
  const multi = splitOneOffRows(multiRows);
  assert.equal(multi.baselineRows.length, 4);
  assert.equal(multi.oneOffRows.length, 1);
  assert.equal(multi.oneOffRows[0].total_demand_kg, 180);
});

test('normalizeLlmDailySeries clamps out-of-band hallucinations and rejects invalid values', () => {
  const days = getNext7WibDays(new Date('2026-12-02T03:00:00Z'));
  const expectedWeekly = 140;

  // LLM hallucinates 10x total without customNote -> clamped to <= 1.1x expectedWeekly
  const huge = days.map((d) => ({ dayLabel: d.dayLabel, demandKg: 200 }));
  const clamped = normalizeLlmDailySeries(huge, days, expectedWeekly, false);
  assert.ok(clamped);
  const clampedSum = clamped.reduce((s, d) => s + d.demandKg, 0);
  assert.ok(clampedSum >= 126 && clampedSum <= 160, `unexpected clampedSum=${clampedSum}`);

  // Zero value in one day should not turn into 10
  const withZero = [0, 20, 20, 20, 25, 30, 25].map((demandKg, i) => ({
    dayLabel: days[i].dayLabel,
    demandKg,
  }));
  const normalized = normalizeLlmDailySeries(withZero, days, expectedWeekly, false);
  assert.ok(normalized);
  assert.equal(normalized[0].demandKg, 1);

  // Invalid negative or NaN -> rejected (null triggers fallback)
  const invalid = days.map((d) => ({ dayLabel: d.dayLabel, demandKg: -5 }));
  assert.equal(normalizeLlmDailySeries(invalid, days, expectedWeekly, false), null);
});

test('buildStatisticalDailySeries sums consistently and handles zero baseline', () => {
  const days = getNext7WibDays(new Date('2026-12-02T03:00:00Z'));
  const series = buildStatisticalDailySeries(100, days);
  assert.equal(series.length, 7);
  const sum = series.reduce((s, d) => s + d.demandKg, 0);
  assert.ok(sum >= 98 && sum <= 102);

  const zeroSeries = buildStatisticalDailySeries(0, days);
  assert.equal(
    zeroSeries.reduce((s, d) => s + d.demandKg, 0),
    0
  );
});

test('stripRedundantInsight keeps operational timing while dropping panel metrics and contradictions', () => {
  const raw =
    'Siapkan tambahan pasokan H-2 sebelum akhir pekan. ' +
    'Stok saat ini 145 kg kurang dari prediksi 200 kg. ' +
    'Pastikan armada pendingin siap 2 hari lebih awal.';
  const cleaned = stripRedundantInsight(raw, true);
  assert.ok(cleaned.includes('H-2'));
  assert.ok(cleaned.includes('2 hari'));
  assert.ok(!cleaned.includes('145 kg'));

  // Contradicting restock status gets stripped
  const contradicted = stripRedundantInsight(
    'Stok masih cukup sehingga belum perlu menambah pasokan.',
    true
  );
  assert.equal(contradicted, '');
});

test('unitLabelFromProductUnit extracts sell unit cleanly', () => {
  assert.equal(unitLabelFromProductUnit('/pouch 500g'), 'pouch');
  assert.equal(unitLabelFromProductUnit('/krat 25kg'), 'krat');
  assert.equal(unitLabelFromProductUnit('/kg'), 'kg');
  assert.equal(unitLabelFromProductUnit(''), 'kg');
});
