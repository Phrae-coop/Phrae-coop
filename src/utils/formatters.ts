import type { CamelsExtractedFigures, CamelsRatioItem } from '../types';

const THAI_MONTHS_SHORT = [
  'ม.ค.',
  'ก.พ.',
  'มี.ค.',
  'เม.ย.',
  'พ.ค.',
  'มิ.ย.',
  'ก.ค.',
  'ส.ค.',
  'ก.ย.',
  'ต.ค.',
  'พ.ย.',
  'ธ.ค.',
];

export function formatThaiDate(isoString?: string): string {
  if (!isoString) return '-';
  const d = new Date(isoString);
  if (Number.isNaN(d.getTime())) return '-';

  const bangkokParts = new Intl.DateTimeFormat('en-US', {
    timeZone: 'Asia/Bangkok',
    year: 'numeric',
    month: 'numeric',
    day: 'numeric',
  }).formatToParts(d);

  const day = Number(bangkokParts.find((p) => p.type === 'day')?.value ?? d.getDate());
  const monthIdx = Number(bangkokParts.find((p) => p.type === 'month')?.value ?? d.getMonth() + 1) - 1;
  const yearAD = Number(bangkokParts.find((p) => p.type === 'year')?.value ?? d.getFullYear());
  const yearBE = yearAD + 543;

  return `${day} ${THAI_MONTHS_SHORT[monthIdx] ?? ''} ${yearBE}`;
}

export function formatThaiDateTime(isoString?: string): string {
  if (!isoString) return '-';
  const d = new Date(isoString);
  if (Number.isNaN(d.getTime())) return '-';

  const datePart = formatThaiDate(isoString);
  const timePart = new Intl.DateTimeFormat('th-TH', {
    timeZone: 'Asia/Bangkok',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  }).format(d);

  return `${datePart} · ${timePart} น.`;
}

export function formatFileSizeMB(bytes: number): string {
  if (!bytes || bytes <= 0) return '0.00 MB';
  const mb = bytes / (1024 * 1024);
  if (mb < 0.01) {
    return `${(bytes / 1024).toFixed(0)} KB`;
  }
  return `${mb.toFixed(2)} MB`;
}

export function formatCurrencyTHB(amount: number | null | undefined): string {
  if (amount === null || amount === undefined || !Number.isFinite(amount)) {
    return 'ไม่สามารถดึงข้อมูลได้';
  }
  return new Intl.NumberFormat('th-TH', {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  }).format(amount);
}

export function calculateCamelsRatios(figures: CamelsExtractedFigures): CamelsRatioItem[] {
  const {
    totalAssets,
    currentAssets,
    totalLiabilities,
    currentLiabilities,
    equity,
    reserveFund,
    netProfit,
  } = figures;

  const deRatio =
    totalLiabilities !== null && equity !== null
      ? equity !== 0
        ? totalLiabilities / equity
        : totalLiabilities === 0
          ? 0
          : null
      : null;
  const reserveToAssets =
    reserveFund !== null && totalAssets !== null && totalAssets > 0
      ? (reserveFund / totalAssets) * 100
      : null;
  const roe =
    netProfit !== null && equity !== null && equity !== 0
      ? (netProfit / equity) * 100
      : null;
  const roa =
    netProfit !== null && totalAssets !== null && totalAssets > 0
      ? (netProfit / totalAssets) * 100
      : null;
  const currentRatio =
    currentAssets !== null && currentLiabilities !== null
      ? currentLiabilities > 0
        ? currentAssets / currentLiabilities
        : currentAssets === 0
          ? 0
          : null
      : null;

  const evaluateStatus = (
    val: number | null,
    hasMissingInput: boolean,
    fn: (v: number) => 'strong' | 'moderate' | 'watch',
    options?: {
      divisorValue?: number | null;
      numeratorValue?: number | null;
      zeroDivisorStrongLabel?: string;
    },
  ): { status: 'strong' | 'moderate' | 'watch' | 'na'; statusLabel: string } => {
    if (hasMissingInput) {
      return { status: 'na', statusLabel: 'ไม่สามารถดึงข้อมูลได้' };
    }
    const divisorValue = options?.divisorValue;
    const numeratorValue = options?.numeratorValue;
    if (divisorValue !== null && divisorValue !== undefined && divisorValue < 0) {
      return {
        status: 'watch',
        statusLabel:
          numeratorValue !== null && numeratorValue !== undefined && numeratorValue < 0
            ? 'ทุนติดลบและขาดทุนสุทธิ (ควรเฝ้าระวัง)'
            : 'ทุนติดลบ (ควรเฝ้าระวัง)',
      };
    }
    if (val === null || !Number.isFinite(val)) {
      if (divisorValue === 0 && options?.zeroDivisorStrongLabel) {
        return { status: 'strong', statusLabel: options.zeroDivisorStrongLabel };
      }
      if (divisorValue === 0) {
        return { status: 'watch', statusLabel: 'ตัวหารเป็น 0 (ควรเฝ้าระวัง)' };
      }
      return { status: 'na', statusLabel: 'คำนวณไม่ได้ (ตัวหารเป็น 0)' };
    }
    const status = fn(val);
    if (status === 'strong') return { status, statusLabel: 'แข็งแกร่ง (เกณฑ์ดี)' };
    if (status === 'moderate') return { status, statusLabel: 'ปานกลาง (พอใช้)' };
    return { status, statusLabel: 'ควรเฝ้าระวัง' };
  };

  return [
    {
      key: 'deRatio',
      label: 'อัตราส่วนหนี้สินต่อทุน (D/E Ratio)',
      englishName: 'Debt-to-Equity Ratio',
      formula: 'หนี้สินรวม ÷ ทุนของสหกรณ์',
      value: deRatio,
      unit: 'เท่า',
      benchmark: 'เกณฑ์ดี ≤ 1.50 เท่า',
      ...evaluateStatus(
        deRatio,
        totalLiabilities === null || equity === null,
        (v) => (v <= 1.5 ? 'strong' : v <= 2.5 ? 'moderate' : 'watch'),
        { divisorValue: equity, numeratorValue: totalLiabilities },
      ),
    },
    {
      key: 'reserveToAssets',
      label: 'อัตราส่วนทุนสำรองต่อสินทรัพย์',
      englishName: 'Reserve-to-Assets Ratio',
      formula: '(ทุนสำรอง ÷ สินทรัพย์รวม) × 100',
      value: reserveToAssets,
      unit: '%',
      benchmark: 'เกณฑ์ดี ≥ 10.00%',
      ...evaluateStatus(
        reserveToAssets,
        reserveFund === null || totalAssets === null,
        (v) => (v >= 10 ? 'strong' : v >= 5 ? 'moderate' : 'watch'),
        { divisorValue: totalAssets, numeratorValue: reserveFund },
      ),
    },
    {
      key: 'roe',
      label: 'อัตราผลตอบแทนต่อทุน (ROE)',
      englishName: 'Return on Equity',
      formula: '(กำไรสุทธิ ÷ ทุนของสหกรณ์) × 100',
      value: roe,
      unit: '%',
      benchmark: 'เกณฑ์ดี ≥ 8.00%',
      ...evaluateStatus(
        roe,
        netProfit === null || equity === null,
        (v) => (v >= 8 ? 'strong' : v >= 2 ? 'moderate' : 'watch'),
        { divisorValue: equity, numeratorValue: netProfit },
      ),
    },
    {
      key: 'roa',
      label: 'อัตราผลตอบแทนต่อสินทรัพย์ (ROA)',
      englishName: 'Return on Assets',
      formula: '(กำไรสุทธิ ÷ สินทรัพย์รวม) × 100',
      value: roa,
      unit: '%',
      benchmark: 'เกณฑ์ดี ≥ 3.00%',
      ...evaluateStatus(
        roa,
        netProfit === null || totalAssets === null,
        (v) => (v >= 3 ? 'strong' : v >= 1 ? 'moderate' : 'watch'),
        { divisorValue: totalAssets, numeratorValue: netProfit },
      ),
    },
    {
      key: 'currentRatio',
      label: 'อัตราส่วนเงินทุนหมุนเวียน (Current Ratio)',
      englishName: 'Current Ratio',
      formula: 'สินทรัพย์หมุนเวียน ÷ หนี้สินหมุนเวียน',
      value: currentRatio,
      unit: 'เท่า',
      benchmark: 'เกณฑ์ดี ≥ 1.50 เท่า',
      ...evaluateStatus(
        currentRatio,
        currentAssets === null || currentLiabilities === null,
        (v) => (v >= 1.5 ? 'strong' : v >= 1.0 ? 'moderate' : 'watch'),
        {
          divisorValue: currentLiabilities,
          numeratorValue: currentAssets,
          zeroDivisorStrongLabel:
            currentAssets !== null && currentAssets > 0
              ? 'ไม่มีหนี้สินหมุนเวียน (สภาพคล่องสูง)'
              : undefined,
        },
      ),
    },
  ];
}
