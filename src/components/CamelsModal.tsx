import { useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertTriangle,
  Calculator,
  CheckCircle2,
  Eye,
  Loader2,
  RefreshCw,
  RotateCcw,
  ShieldCheck,
  X,
} from 'lucide-react';
import type {
  CamelsAnalysisResult,
  CamelsExtractedFigures,
  FinancialItem,
} from '../types';
import {
  calculateCamelsRatios,
  formatCurrencyTHB,
  formatThaiDateTime,
} from '../utils/formatters';

interface CamelsModalProps {
  item: FinancialItem | null;
  onClose: () => void;
  onViewDocument: (item: FinancialItem) => void;
}

const FIGURE_FIELDS: Array<{
  key: keyof CamelsExtractedFigures;
  label: string;
  section: string;
}> = [
  { key: 'totalAssets', label: 'สินทรัพย์รวม', section: 'งบแสดงฐานะการเงิน' },
  { key: 'currentAssets', label: 'สินทรัพย์หมุนเวียน', section: 'งบแสดงฐานะการเงิน' },
  { key: 'totalLiabilities', label: 'หนี้สินรวม', section: 'งบแสดงฐานะการเงิน' },
  { key: 'currentLiabilities', label: 'หนี้สินหมุนเวียน', section: 'งบแสดงฐานะการเงิน' },
  { key: 'equity', label: 'ทุนของสหกรณ์', section: 'งบแสดงฐานะการเงิน' },
  { key: 'reserveFund', label: 'ทุนสำรอง', section: 'ทุนของสหกรณ์' },
  { key: 'netProfit', label: 'กำไร (ขาดทุน) สุทธิ', section: 'งบกำไรขาดทุน' },
];

const MAX_CAMELS_SESSION_ENTRIES = 80;
const camelsSessionCache = new Map<string, CamelsAnalysisResult>();

function getCamelsSessionKey(item: FinancialItem): string {
  return `${item.id}|${item.eTag || item.lastModifiedDateTime || '1'}|${item.sizeBytes}`;
}

function getCamelsFromSession(item: FinancialItem): CamelsAnalysisResult | null {
  const key = getCamelsSessionKey(item);
  const hit = camelsSessionCache.get(key);
  if (!hit) return null;
  camelsSessionCache.delete(key);
  camelsSessionCache.set(key, hit);
  return hit;
}

function setCamelsInSession(item: FinancialItem, result: CamelsAnalysisResult): void {
  const key = getCamelsSessionKey(item);
  if (camelsSessionCache.has(key)) {
    camelsSessionCache.delete(key);
  }
  while (camelsSessionCache.size >= MAX_CAMELS_SESSION_ENTRIES) {
    const oldestKey = camelsSessionCache.keys().next().value;
    if (!oldestKey) break;
    camelsSessionCache.delete(oldestKey);
  }
  camelsSessionCache.set(key, result);
}

export function CamelsModal({ item, onClose, onViewDocument }: CamelsModalProps) {
  const [loading, setLoading] = useState(false);
  const [progressPercent, setProgressPercent] = useState(0);
  const [progressCap, setProgressCap] = useState(35);
  const [progressStage, setProgressStage] = useState('กำลังเชื่อมต่อฐานข้อมูล OneDrive...');
  const [error, setError] = useState<string | null>(null);
  const [analysis, setAnalysis] = useState<CamelsAnalysisResult | null>(null);
  const [editableFigures, setEditableFigures] = useState<CamelsExtractedFigures | null>(null);
  const [isEditing, setIsEditing] = useState(false);
  const abortRef = useRef<AbortController | null>(null);

  const runAnalysis = async (targetItem: FinancialItem, forceRefresh = false) => {
    if (!forceRefresh) {
      const sessionHit = getCamelsFromSession(targetItem);
      if (sessionHit) {
        abortRef.current?.abort();
        setError(null);
        setLoading(false);
        setAnalysis({ ...sessionHit, fromCache: true });
        setEditableFigures({ ...sessionHit.figures });
        setIsEditing(false);
        return;
      }
    }

    abortRef.current?.abort();
    const controller = new AbortController();
    abortRef.current = controller;
    let timedOut = false;
    const safetyTimer = window.setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, 120_000);

    setLoading(true);
    setProgressPercent(5);
    setProgressCap(36);
    setProgressStage('กำลังเชื่อมต่อฐานข้อมูล OneDrive...');
    setError(null);
    try {
      const resp = await fetch(
        `/api/items/${encodeURIComponent(targetItem.id)}/camels?stream=1`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ forceRefresh }),
          signal: controller.signal,
        },
      );

      const contentType = resp.headers.get('content-type') || '';
      if (!resp.ok && !contentType.includes('ndjson')) {
        const errData = (await resp.json().catch(() => ({}))) as { error?: string };
        throw new Error(errData.error || 'ไม่สามารถวิเคราะห์ไฟล์งบการเงินได้');
      }

      let resolvedResult: CamelsAnalysisResult | null = null;

      if (contentType.includes('ndjson') && resp.body) {
        const reader = resp.body.getReader();
        const decoder = new TextDecoder();
        let buffer = '';

        const handleLine = (line: string) => {
          const trimmed = line.trim();
          if (!trimmed) return;
          const ev = JSON.parse(trimmed) as
            | { type: 'progress'; percent: number; stage?: string }
            | { type: 'result'; data: CamelsAnalysisResult }
            | { type: 'error'; error: string };

          if (ev.type === 'progress') {
            const pct = Math.max(0, Math.min(100, Math.round(ev.percent)));
            setProgressPercent((prev) => Math.max(prev, pct));
            const nextCap =
              pct < 25 ? 48 : pct < 50 ? 78 : pct < 85 ? 95 : 98;
            setProgressCap((prev) => Math.max(prev, nextCap));
            if (ev.stage) setProgressStage(ev.stage);
          } else if (ev.type === 'result') {
            setProgressPercent(100);
            resolvedResult = ev.data;
          } else if (ev.type === 'error') {
            throw new Error(ev.error || 'ไม่สามารถวิเคราะห์ไฟล์งบการเงินได้');
          }
        };

        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          buffer += decoder.decode(value, { stream: true });
          const lines = buffer.split('\n');
          buffer = lines.pop() ?? '';
          for (const line of lines) {
            handleLine(line);
          }
        }
        buffer += decoder.decode();
        if (buffer.trim()) {
          handleLine(buffer);
        }
      } else {
        const data = (await resp.json()) as CamelsAnalysisResult & { error?: string };
        if (!resp.ok) {
          throw new Error(data.error || 'ไม่สามารถวิเคราะห์ไฟล์งบการเงินได้');
        }
        setProgressPercent(100);
        resolvedResult = data;
      }

      if (controller.signal.aborted) return;
      if (!resolvedResult) {
        throw new Error('ไม่ได้รับข้อมูลผลวิเคราะห์จากเซิร์ฟเวอร์');
      }
      setCamelsInSession(targetItem, resolvedResult);
      setAnalysis(resolvedResult);
      setEditableFigures({ ...resolvedResult.figures });
      setIsEditing(false);
    } catch (err) {
      if (timedOut) {
        setError('การวิเคราะห์ไฟล์ใช้เวลานานเกินกำหนด กรุณากด "ลองวิเคราะห์อีกครั้ง"');
      } else {
        if (err instanceof DOMException && err.name === 'AbortError') return;
        setError(err instanceof Error ? err.message : 'เกิดข้อผิดพลาดในการวิเคราะห์ข้อมูล');
      }
    } finally {
      window.clearTimeout(safetyTimer);
      if (!controller.signal.aborted || timedOut) {
        setLoading(false);
      }
    }
  };

  useEffect(() => {
    if (!loading) return;
    const timer = window.setInterval(() => {
      setProgressPercent((prev) => {
        if (prev >= progressCap || prev >= 96) return prev;
        return prev + 1;
      });
    }, 450);
    return () => window.clearInterval(timer);
  }, [loading, progressCap]);

  useEffect(() => {
    if (!item) {
      abortRef.current?.abort();
      setAnalysis(null);
      setEditableFigures(null);
      setError(null);
      setLoading(false);
      return;
    }
    void runAnalysis(item, false);
    return () => {
      abortRef.current?.abort();
    };
  }, [item?.id, item?.eTag, item?.lastModifiedDateTime, item?.sizeBytes]);

  useEffect(() => {
    if (!item) return;
    const handleKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', handleKey);
    return () => window.removeEventListener('keydown', handleKey);
  }, [item, onClose]);

  const activeFigures = editableFigures ?? analysis?.figures ?? null;
  const ratios = useMemo(
    () => (activeFigures ? calculateCamelsRatios(activeFigures) : []),
    [activeFigures],
  );

  const hasCoreMissing =
    activeFigures !== null &&
    (activeFigures.totalAssets === null ||
      activeFigures.totalLiabilities === null ||
      activeFigures.equity === null);

  const liveBalanceDiff =
    activeFigures &&
    activeFigures.totalAssets !== null &&
    activeFigures.totalLiabilities !== null &&
    activeFigures.equity !== null
      ? Math.abs(
          activeFigures.totalAssets - (activeFigures.totalLiabilities + activeFigures.equity),
        )
      : null;

  const liveBalanced =
    activeFigures !== null &&
    activeFigures.totalAssets !== null &&
    activeFigures.totalAssets > 0 &&
    liveBalanceDiff !== null &&
    liveBalanceDiff <= Math.max(10, activeFigures.totalAssets * 0.005);

  const hasAnyMissingFigure =
    activeFigures !== null && Object.values(activeFigures).some((v) => v === null);

  if (!item) return null;

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-slate-950/70 p-1.5 sm:p-5 backdrop-blur-xs"
      role="dialog"
      aria-modal="true"
      aria-labelledby="camels-modal-title"
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div className="flex max-h-[96vh] w-full max-w-5xl flex-col overflow-hidden rounded-xl border border-slate-200 bg-white shadow-2xl sm:max-h-[93vh]">
        {/* Modal Header */}
        <div className="flex flex-col gap-2.5 border-b border-slate-200 bg-slate-50 px-3.5 py-3 sm:flex-row sm:flex-wrap sm:items-center sm:justify-between sm:gap-3 sm:px-5 sm:py-4">
          <div className="min-w-0 flex-1">
            <div className="flex items-center gap-2 text-xs font-semibold text-indigo-700">
              <Calculator className="h-4 w-4 shrink-0" />
              <span>การวิเคราะห์อัตราส่วนทางการเงินสหกรณ์ (CAMELS)</span>
            </div>
            <h2
              id="camels-modal-title"
              className="mt-0.5 truncate text-base font-bold text-slate-900 sm:text-xl"
            >
              {item.cleanName}
            </h2>
            <div className="mt-0.5 flex flex-wrap items-center gap-x-2 text-[11px] text-slate-600 sm:text-xs">
              <span>{item.categoryLabel}</span>
              <span aria-hidden="true">·</span>
              <span>อ.{item.district}</span>
              <span aria-hidden="true">·</span>
              <span>ปี พ.ศ. {item.yearBE}</span>
              {analysis?.fiscalPeriodNote && (
                <>
                  <span aria-hidden="true">·</span>
                  <span>{analysis.fiscalPeriodNote}</span>
                </>
              )}
            </div>
          </div>

          <div className="flex flex-wrap items-center gap-1.5 shrink-0 sm:gap-2">
            <button
              type="button"
              onClick={() => {
                onClose();
                onViewDocument(item);
              }}
              className="inline-flex items-center gap-1.5 rounded-lg border border-slate-300 bg-white px-2.5 py-2 text-xs font-semibold text-slate-700 transition-colors hover:bg-slate-100 whitespace-nowrap shrink-0 cursor-pointer sm:px-3"
            >
              <Eye className="h-3.5 w-3.5" />
              <span>เปิดดูไฟล์งบ</span>
            </button>

            <button
              type="button"
              disabled={loading}
              onClick={() => void runAnalysis(item, true)}
              className="inline-flex items-center gap-1.5 rounded-lg border border-indigo-200 bg-indigo-50 px-2.5 py-2 text-xs font-semibold text-indigo-700 transition-colors hover:bg-indigo-100 disabled:opacity-50 whitespace-nowrap shrink-0 cursor-pointer sm:px-3"
            >
              <RefreshCw className={`h-3.5 w-3.5 ${loading ? 'animate-spin' : ''}`} />
              <span>วิเคราะห์ใหม่</span>
            </button>

            <button
              type="button"
              onClick={onClose}
              className="inline-flex items-center gap-1 rounded-lg border border-red-300 bg-red-50 px-3 py-2 text-xs font-bold text-red-600 transition-colors hover:bg-red-600 hover:text-white whitespace-nowrap shrink-0 cursor-pointer sm:px-3.5"
            >
              <X className="h-4 w-4 stroke-[2.5]" />
              <span>ปิด</span>
            </button>
          </div>
        </div>

        {/* Body */}
        <div className="flex-1 overflow-y-auto p-3.5 sm:p-6">
          {loading && (
            <div className="flex flex-col items-center justify-center rounded-xl border border-slate-200 bg-slate-50 px-5 py-14 text-center sm:px-6 sm:py-16">
              <Loader2 className="h-9 w-9 animate-spin text-indigo-600" />
              <p className="mt-4 text-base font-semibold text-slate-900">
                กำลังอ่านไฟล์งบการเงินจาก OneDrive และคำนวณอัตราส่วน CAMELS
              </p>
              <p className="mt-1 max-w-md text-xs text-slate-600">
                ระบบกำลังดึงตัวเลขสินทรัพย์ หนี้สิน ทุนของสหกรณ์ ทุนสำรอง และกำไรสุทธิ พร้อมตรวจสอบความสอดคล้องของงบดุล
              </p>
              <div className="mt-5 w-full max-w-sm">
                <div className="mb-1.5 flex items-center justify-between text-xs font-semibold">
                  <span className="text-slate-600 truncate pr-2">{progressStage}</span>
                  <span className="shrink-0 font-mono text-indigo-700 tabular-nums">
                    โหลดได้ {progressPercent}% แล้ว
                  </span>
                </div>
                <div className="h-2.5 w-full overflow-hidden rounded-full bg-slate-200">
                  <div
                    className="h-full rounded-full bg-indigo-600 transition-all duration-300 ease-out"
                    style={{ width: `${progressPercent}%` }}
                  />
                </div>
              </div>
            </div>
          )}

          {!loading && error && (
            <div className="rounded-xl border border-red-200 bg-red-50 p-5 text-red-900">
              <div className="flex items-start gap-3">
                <AlertTriangle className="mt-0.5 h-5 w-5 shrink-0 text-red-600" />
                <div className="flex-1">
                  <h3 className="text-sm font-bold">ไม่สามารถวิเคราะห์ไฟล์งบการเงินอัตโนมัติได้</h3>
                  <p className="mt-1 text-xs leading-relaxed text-red-800">{error}</p>
                  <div className="mt-4 flex flex-wrap gap-2">
                    <button
                      type="button"
                      onClick={() => void runAnalysis(item, true)}
                      className="rounded-lg bg-red-600 px-3.5 py-2 text-xs font-semibold text-white hover:bg-red-700 cursor-pointer"
                    >
                      ลองวิเคราะห์อีกครั้ง
                    </button>
                    <button
                      type="button"
                      onClick={() => {
                        const blank: CamelsExtractedFigures = {
                          totalAssets: null,
                          currentAssets: null,
                          totalLiabilities: null,
                          currentLiabilities: null,
                          equity: null,
                          reserveFund: null,
                          netProfit: null,
                        };
                        setEditableFigures(blank);
                        setIsEditing(true);
                        setError(null);
                      }}
                      className="rounded-lg border border-slate-300 bg-white px-3.5 py-2 text-xs font-semibold text-slate-700 hover:bg-slate-50 cursor-pointer"
                    >
                      กรอกตัวเลขเพื่อคำนวณเอง
                    </button>
                  </div>
                </div>
              </div>
            </div>
          )}

          {!loading && !error && activeFigures && (
            <div className="space-y-6">
              {/* Verification Banner */}
              <div
                className={`flex flex-wrap items-center justify-between gap-3 rounded-lg border px-4 py-3 text-xs ${
                  liveBalanced
                    ? 'border-emerald-200 bg-emerald-50 text-emerald-900'
                    : 'border-amber-200 bg-amber-50 text-amber-900'
                }`}
              >
                <div className="flex items-center gap-2">
                  {liveBalanced ? (
                    <CheckCircle2 className="h-4 w-4 shrink-0 text-emerald-600" />
                  ) : (
                    <AlertTriangle className="h-4 w-4 shrink-0 text-amber-600" />
                  )}
                  <span>
                    {hasCoreMissing
                      ? 'ไม่สามารถดึงข้อมูลตัวเลขหลักในงบแสดงฐานะการเงินบางรายการได้ครบถ้วน กรุณาเปิดดูไฟล์งบต้นฉบับหรือกรอกตัวเลขเพื่อคำนวณ'
                      : liveBalanced
                        ? hasAnyMissingFigure
                          ? 'สมการงบดุลหลักถูกต้อง แต่บางรายการไม่สามารถดึงข้อมูลจากเอกสารได้ โปรดตรวจสอบกับไฟล์งบต้นฉบับ'
                          : 'ตรวจสอบความสอดคล้องของงบดุลถูกต้อง (สินทรัพย์รวม = หนี้สินรวม + ทุนของสหกรณ์)'
                        : `หมายเหตุ: ผลต่างสมการงบดุล (สินทรัพย์รวม − (หนี้สินรวม + ทุน)) เท่ากับ ${formatCurrencyTHB(liveBalanceDiff)} บาท`}
                  </span>
                </div>
                {analysis?.analyzedAt && (
                  <span className="text-slate-600 tabular-nums">
                    วิเคราะห์เมื่อ {formatThaiDateTime(analysis.analyzedAt)}
                  </span>
                )}
              </div>

              {/* Section 1: 5 Calculated CAMELS Ratios */}
              <section>
                <div className="mb-3 flex items-center justify-between">
                  <h3 className="text-sm font-bold text-slate-900">
                    อัตราส่วนทางการเงินที่คำนวณได้ (5 ตัวชี้วัดหลัก)
                  </h3>
                  <span className="text-xs text-slate-500">
                    คำนวณอัตโนมัติจากข้อมูลในงบการเงิน
                  </span>
                </div>

                <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-5">
                  {ratios.map((r) => {
                    const statusStyles =
                      r.status === 'strong'
                        ? 'border-emerald-200 bg-emerald-50/70 text-emerald-900'
                        : r.status === 'moderate'
                          ? 'border-amber-200 bg-amber-50/70 text-amber-900'
                          : r.status === 'watch'
                            ? 'border-red-200 bg-red-50/70 text-red-900'
                            : 'border-slate-200 bg-slate-50 text-slate-700';

                    const valueTextColor =
                      r.status === 'strong'
                        ? 'text-emerald-700'
                        : r.status === 'moderate'
                          ? 'text-amber-700'
                          : r.status === 'watch'
                            ? 'text-red-700'
                            : 'text-slate-500';

                    return (
                      <div
                        key={r.key}
                        className={`flex flex-col justify-between rounded-xl border p-3.5 ${statusStyles}`}
                      >
                        <div>
                          <div className="text-xs font-semibold leading-snug text-slate-800">
                            {r.label}
                          </div>
                          <div className="mt-2 font-mono text-2xl font-bold tracking-tight tabular-nums">
                            {r.value !== null ? (
                              <>
                                <span className={valueTextColor}>{r.value.toFixed(2)}</span>
                                <span className="ml-1 text-xs font-medium text-slate-600">
                                  {r.unit}
                                </span>
                              </>
                            ) : (
                              <span
                                className={`font-sans text-sm font-semibold ${
                                  r.status === 'strong'
                                    ? 'text-emerald-700'
                                    : r.status === 'watch'
                                      ? 'text-red-700'
                                      : 'text-amber-700'
                                }`}
                              >
                                {r.status === 'strong'
                                  ? 'ไม่มีหนี้หมุนเวียน'
                                  : r.status === 'watch'
                                    ? 'ตัวหารเป็น 0'
                                    : 'ไม่สามารถคำนวณได้'}
                              </span>
                            )}
                          </div>
                        </div>

                        <div className="mt-3 space-y-1 border-t border-black/10 pt-2 text-[11px]">
                          <div className="font-semibold">{r.statusLabel}</div>
                          <div className="text-slate-600">{r.formula}</div>
                          <div className="text-slate-500">{r.benchmark}</div>
                        </div>
                      </div>
                    );
                  })}
                </div>
              </section>

              {/* Section 2: Extracted 7 Raw Figures (Calculator Grid) */}
              <section className="rounded-xl border border-slate-200 bg-slate-50/60 p-4">
                <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
                  <div>
                    <h3 className="text-sm font-bold text-slate-900">
                      ข้อมูลตัวเลขจากงบการเงิน (หน่วย: บาท)
                    </h3>
                    <p className="text-xs text-slate-600">
                      ดึงข้อมูลจากงบแสดงฐานะการเงินและงบกำไรขาดทุน สามารถกดแก้ไขเพื่อทดลองคำนวณอัตราส่วนได้ทันที
                    </p>
                  </div>
                  <div className="flex items-center gap-2">
                    {isEditing && analysis && (
                      <button
                        type="button"
                        onClick={() => {
                          setEditableFigures({ ...analysis.figures });
                          setIsEditing(false);
                        }}
                        className="inline-flex items-center gap-1 rounded-lg border border-slate-300 bg-white px-2.5 py-1.5 text-xs font-medium text-slate-700 hover:bg-slate-100 cursor-pointer"
                      >
                        <RotateCcw className="h-3.5 w-3.5" />
                        <span>คืนค่าจากงบ</span>
                      </button>
                    )}
                    <button
                      type="button"
                      onClick={() => setIsEditing((prev) => !prev)}
                      className="rounded-lg border border-slate-300 bg-white px-3 py-1.5 text-xs font-semibold text-slate-700 hover:bg-slate-100 cursor-pointer"
                    >
                      {isEditing ? 'เสร็จสิ้นการแก้ไข' : 'แก้ไขตัวเลขคำนวณ'}
                    </button>
                  </div>
                </div>

                <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-2 lg:grid-cols-4">
                  {FIGURE_FIELDS.map((field) => {
                    const val = activeFigures[field.key];
                    const isMissing = val === null;
                    return (
                      <div
                        key={field.key}
                        className={`rounded-lg border px-3.5 py-2.5 ${
                          isMissing && !isEditing
                            ? 'border-amber-200 bg-amber-50/60'
                            : 'border-slate-200 bg-white'
                        }`}
                      >
                        <div className="text-[11px] text-slate-500">{field.section}</div>
                        <div className="mt-0.5 text-xs font-semibold text-slate-800">
                          {field.label}
                        </div>
                        {isEditing ? (
                          <input
                            type="number"
                            step="0.01"
                            value={val ?? ''}
                            placeholder="ไม่สามารถดึงข้อมูลได้ — กรอกตัวเลข"
                            onChange={(e) => {
                              const raw = e.target.value.trim();
                              if (raw === '') {
                                setEditableFigures((prev) =>
                                  prev ? { ...prev, [field.key]: null } : prev,
                                );
                                return;
                              }
                              const next = Number(raw);
                              setEditableFigures((prev) =>
                                prev
                                  ? { ...prev, [field.key]: Number.isFinite(next) ? next : null }
                                  : prev,
                              );
                            }}
                            className="mt-1.5 w-full rounded-md border border-indigo-300 bg-indigo-50/40 px-2 py-1 text-right font-mono text-sm font-semibold text-slate-900 tabular-nums placeholder:font-sans placeholder:text-[11px] placeholder:font-normal placeholder:text-slate-400 focus:border-indigo-500 focus:outline-none"
                          />
                        ) : isMissing ? (
                          <div className="mt-1 text-right text-xs font-semibold text-amber-700">
                            ไม่สามารถดึงข้อมูลได้
                          </div>
                        ) : (
                          <div
                            className={`mt-1 text-right font-mono text-sm font-bold tabular-nums ${
                              field.key === 'netProfit' && val < 0
                                ? 'text-red-600'
                                : 'text-slate-900'
                            }`}
                          >
                            {formatCurrencyTHB(val)}
                          </div>
                        )}
                      </div>
                    );
                  })}
                </div>
              </section>

              {/* Section 3: AI CAMELS Summary */}
              {analysis && (
                <section className="rounded-xl border border-slate-200 bg-white p-4">
                  <div className="mb-3 flex items-center gap-2">
                    <ShieldCheck className="h-4 w-4 text-indigo-600" />
                    <h3 className="text-sm font-bold text-slate-900">
                      สรุปผลการวิเคราะห์ตามกรอบ CAMELS
                    </h3>
                  </div>

                  <p className="text-sm leading-relaxed text-slate-700">{analysis.aiSummary}</p>

                  {analysis.confidenceNote && (
                    <p className="mt-2 text-xs text-slate-500">
                      หมายเหตุการตรวจสอบ: {analysis.confidenceNote}
                    </p>
                  )}

                  <div className="mt-4 grid grid-cols-1 gap-2.5 md:grid-cols-5">
                    {[
                      { code: 'C', title: 'Capital (ทุน)', text: analysis.camelsHighlights.capital },
                      { code: 'A', title: 'Asset (สินทรัพย์)', text: analysis.camelsHighlights.asset },
                      {
                        code: 'M',
                        title: 'Management (บริหาร)',
                        text: analysis.camelsHighlights.management,
                      },
                      {
                        code: 'E',
                        title: 'Earning (ทำกำไร)',
                        text: analysis.camelsHighlights.earning,
                      },
                      {
                        code: 'L',
                        title: 'Liquidity (สภาพคล่อง)',
                        text: analysis.camelsHighlights.liquidity,
                      },
                    ].map((dim) => (
                      <div
                        key={dim.code}
                        className="rounded-lg border border-slate-200 bg-slate-50 p-3"
                      >
                        <div className="text-xs font-bold text-indigo-700">
                          {dim.code} · {dim.title}
                        </div>
                        <p className="mt-1.5 text-xs leading-relaxed text-slate-700">{dim.text}</p>
                      </div>
                    ))}
                  </div>
                </section>
              )}
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
