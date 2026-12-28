import { type RefObject, useEffect, useRef, useState } from 'react';
import * as pdfjsLib from 'pdfjs-dist';
import pdfWorkerUrl from 'pdfjs-dist/build/pdf.worker.min.mjs?url';
import {
  AlertTriangle,
  Calculator,
  Download,
  ExternalLink,
  Eye,
  Loader2,
  RotateCw,
  X,
  ZoomIn,
  ZoomOut,
} from 'lucide-react';
import type { FinancialItem } from '../types';
import { formatFileSizeMB, formatThaiDate } from '../utils/formatters';

pdfjsLib.GlobalWorkerOptions.workerSrc = pdfWorkerUrl;

function resolveAssetUrl(subPath: string): string {
  if (typeof window !== 'undefined' && window.location?.origin) {
    return `${window.location.origin}${subPath}`;
  }
  return subPath;
}

function getPdfJsRuntimeParams() {
  return {
    cMapUrl: resolveAssetUrl('/pdfjs/cmaps/'),
    cMapPacked: true,
    standardFontDataUrl: resolveAssetUrl('/pdfjs/standard_fonts/'),
    wasmUrl: resolveAssetUrl('/pdfjs/wasm/'),
    iccUrl: resolveAssetUrl('/pdfjs/iccs/'),
    useWorkerFetch: true,
    isImageDecoderSupported: false,
  };
}

const MAX_CANVAS_PIXELS = 8_000_000;
const MAX_CANVAS_DIMENSION = 4096;

function isRenderCancelledError(err: unknown): boolean {
  if (!err) return false;
  if (err instanceof pdfjsLib.RenderingCancelledException) return true;
  if (typeof err === 'object' && 'name' in err) {
    return (err as { name?: string }).name === 'RenderingCancelledException';
  }
  return false;
}

function hasPdfHeader(bytes: Uint8Array): boolean {
  const limit = Math.min(bytes.byteLength, 1024);
  for (let i = 0; i <= limit - 5; i++) {
    if (
      bytes[i] === 0x25 && // %
      bytes[i + 1] === 0x50 && // P
      bytes[i + 2] === 0x44 && // D
      bytes[i + 3] === 0x46 && // F
      bytes[i + 4] === 0x2d // -
    ) {
      return true;
    }
  }
  return false;
}

interface DocumentViewerModalProps {
  item: FinancialItem | null;
  onClose: () => void;
  onOpenCamels: (item: FinancialItem) => void;
}

interface PdfCanvasPageProps {
  pdfDoc: pdfjsLib.PDFDocumentProxy;
  pageNumber: number;
  scale: number;
  scrollRootRef: RefObject<HTMLDivElement | null>;
}

function PdfCanvasPage({ pdfDoc, pageNumber, scale, scrollRootRef }: PdfCanvasPageProps) {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const renderStateRef = useRef<{
    task: pdfjsLib.RenderTask | null;
    settlePromise: Promise<void> | null;
  }>({ task: null, settlePromise: null });

  const [rendered, setRendered] = useState(false);
  const [renderError, setRenderError] = useState<string | null>(null);
  const [pageRetryNonce, setPageRetryNonce] = useState(0);
  const [isActiveWindow, setIsActiveWindow] = useState(pageNumber <= 4);
  const [pageBoxSize, setPageBoxSize] = useState<{ width: number; height: number } | null>(null);

  useEffect(() => {
    const el = containerRef.current;
    if (!el) return;

    const root = scrollRootRef.current;
    const enableEviction = pdfDoc.numPages > 20;

    const checkVisibility = () => {
      const rect = el.getBoundingClientRect();
      if (rect.width === 0 && rect.height === 0) return;
      const rootRect = root
        ? root.getBoundingClientRect()
        : { top: 0, bottom: window.innerHeight, height: window.innerHeight };
      if (rootRect.height <= 0) return;

      const distAbove = rootRect.top - rect.bottom;
      const distBelow = rect.top - rootRect.bottom;
      const dist = Math.max(distAbove, distBelow, 0);

      if (dist <= 1500) {
        setIsActiveWindow(true);
      } else if (enableEviction && dist > 4500) {
        setIsActiveWindow(false);
      }
    };

    let rafId = window.requestAnimationFrame(checkVisibility);
    let scrollPending = false;
    const onScrollOrResize = () => {
      if (scrollPending) return;
      scrollPending = true;
      rafId = window.requestAnimationFrame(() => {
        scrollPending = false;
        checkVisibility();
      });
    };

    root?.addEventListener('scroll', onScrollOrResize, { passive: true });
    window.addEventListener('resize', onScrollOrResize, { passive: true });

    let enterObserver: IntersectionObserver | null = null;
    let keepObserver: IntersectionObserver | null = null;

    if (typeof IntersectionObserver !== 'undefined') {
      enterObserver = new IntersectionObserver(
        (entries) => {
          if (entries.some((e) => e.isIntersecting)) {
            setIsActiveWindow(true);
          }
        },
        { root: root ?? null, rootMargin: '1500px 0px' },
      );
      enterObserver.observe(el);

      if (enableEviction) {
        keepObserver = new IntersectionObserver(
          (entries) => {
            for (const entry of entries) {
              if (!entry.isIntersecting && entry.rootBounds && entry.rootBounds.height > 0) {
                setIsActiveWindow(false);
              }
            }
          },
          { root: root ?? null, rootMargin: '4500px 0px' },
        );
        keepObserver.observe(el);
      }
    } else {
      setIsActiveWindow(true);
    }

    return () => {
      window.cancelAnimationFrame(rafId);
      root?.removeEventListener('scroll', onScrollOrResize);
      window.removeEventListener('resize', onScrollOrResize);
      enterObserver?.disconnect();
      keepObserver?.disconnect();
    };
  }, [pdfDoc, pageNumber, scrollRootRef]);

  useEffect(() => {
    let cancelled = false;

    async function waitForPriorTask() {
      const prevTask = renderStateRef.current.task;
      const prevSettle = renderStateRef.current.settlePromise;
      if (prevTask) {
        prevTask.cancel();
      }
      if (prevSettle) {
        await prevSettle.catch(() => {});
      }
      if (!cancelled) {
        renderStateRef.current = { task: null, settlePromise: null };
      }
    }

    if (!isActiveWindow) {
      void waitForPriorTask();
      setRendered(false);
      return () => {
        cancelled = true;
      };
    }

    async function renderPage() {
      setRendered(false);
      setRenderError(null);

      for (let attempt = 0; attempt < 2; attempt++) {
        if (cancelled) return;
        try {
          await waitForPriorTask();
          if (cancelled) return;

          const page = await pdfDoc.getPage(pageNumber);
          if (cancelled) return;

          const viewport = page.getViewport({ scale });
          const boxWidth = Math.max(1, Math.floor(viewport.width));
          const boxHeight = Math.max(1, Math.floor(viewport.height));
          setPageBoxSize({ width: boxWidth, height: boxHeight });

          const canvas = canvasRef.current;
          if (!canvas) return;

          const rawDpr = Math.min(window.devicePixelRatio || 1, 2);
          const viewportArea = Math.max(1, viewport.width * viewport.height);
          const areaDpr = Math.sqrt(MAX_CANVAS_PIXELS / viewportArea);
          const dimDpr = MAX_CANVAS_DIMENSION / Math.max(1, viewport.width, viewport.height);
          const effectiveDpr = Math.max(0.5, Math.min(rawDpr, areaDpr, dimDpr));

          const targetWidth = Math.max(1, Math.floor(viewport.width * effectiveDpr));
          const targetHeight = Math.max(1, Math.floor(viewport.height * effectiveDpr));
          const scaleX = targetWidth / viewport.width;
          const scaleY = targetHeight / viewport.height;

          canvas.width = targetWidth;
          canvas.height = targetHeight;

          const renderTask = page.render({
            canvas,
            viewport,
            transform: [scaleX, 0, 0, scaleY, 0, 0],
          });

          const settlePromise = renderTask.promise.then(
            () => {},
            () => {},
          );
          renderStateRef.current = { task: renderTask, settlePromise };

          await renderTask.promise;
          if (!cancelled) {
            renderStateRef.current = { task: null, settlePromise: null };
            setRendered(true);
            setRenderError(null);
          }
          return;
        } catch (err) {
          if (cancelled || isRenderCancelledError(err)) {
            return;
          }
          if (attempt === 0) {
            await new Promise((r) => setTimeout(r, 250));
            continue;
          }
          if (!cancelled) {
            setRenderError(
              err instanceof Error ? err.message : 'ไม่สามารถแสดงผลหน้านี้ได้',
            );
          }
        }
      }
    }

    void renderPage();

    return () => {
      cancelled = true;
      renderStateRef.current.task?.cancel();
    };
  }, [pdfDoc, pageNumber, scale, isActiveWindow, pageRetryNonce]);

  const wrapperWidth = pageBoxSize ? pageBoxSize.width : Math.round(595 * scale);
  const wrapperAspect = pageBoxSize ? `${pageBoxSize.width} / ${pageBoxSize.height}` : '595 / 842';

  return (
    <div ref={containerRef} className="mx-auto flex w-full flex-col items-center">
      <div className="mb-1.5 text-[11px] font-medium text-slate-500 tabular-nums">
        หน้า {pageNumber} / {pdfDoc.numPages}
      </div>
      <div
        className="relative w-full overflow-hidden rounded-lg border border-slate-300 bg-white shadow-sm"
        style={{ maxWidth: `${wrapperWidth}px`, aspectRatio: wrapperAspect }}
      >
        {isActiveWindow && (
          <canvas
            ref={canvasRef}
            className={`block h-full w-full transition-opacity duration-150 ${
              rendered ? 'opacity-100' : 'opacity-0'
            }`}
          />
        )}

        {!rendered && !renderError && (
          <div className="absolute inset-0 flex flex-col items-center justify-center gap-2 bg-white/95 px-4 text-center text-xs text-slate-500">
            <Loader2 className="h-5 w-5 animate-spin text-sky-600" />
            <span>กำลังแสดงผลหน้า {pageNumber}...</span>
          </div>
        )}

        {renderError && (
          <div className="absolute inset-0 flex flex-col items-center justify-center gap-2 bg-white px-4 text-center">
            <AlertTriangle className="h-6 w-6 text-amber-600" />
            <p className="text-xs font-medium text-slate-700">
              แสดงผลหน้า {pageNumber} ไม่สำเร็จ
            </p>
            <button
              type="button"
              onClick={() => setPageRetryNonce((n) => n + 1)}
              className="inline-flex items-center gap-1.5 rounded-lg border border-slate-300 bg-white px-3 py-1.5 text-xs font-semibold text-slate-700 hover:bg-slate-50 cursor-pointer"
            >
              <RotateCw className="h-3.5 w-3.5" />
              <span>โหลดหน้านี้ใหม่</span>
            </button>
          </div>
        )}
      </div>
    </div>
  );
}

interface ItemSourceResponse {
  cached: boolean;
  directUrl: string | null;
  proxyUrl: string;
  imageUrls?: Record<string, string>;
  sizeBytes: number;
}

const MAX_SESSION_PDF_ENTRIES = 6;
const MAX_SESSION_PDF_BYTES = 75 * 1024 * 1024;
const pdfBytesSessionCache = new Map<string, Uint8Array>();
let pdfBytesSessionTotal = 0;

function getSessionPdfBytes(cacheKey: string): Uint8Array | null {
  const existing = pdfBytesSessionCache.get(cacheKey);
  if (!existing) return null;
  // Refresh LRU order
  pdfBytesSessionCache.delete(cacheKey);
  pdfBytesSessionCache.set(cacheKey, existing);
  return existing;
}

function setSessionPdfBytes(cacheKey: string, bytes: Uint8Array): void {
  if (bytes.byteLength > 30 * 1024 * 1024) return;
  const existing = pdfBytesSessionCache.get(cacheKey);
  if (existing) {
    pdfBytesSessionTotal = Math.max(0, pdfBytesSessionTotal - existing.byteLength);
    pdfBytesSessionCache.delete(cacheKey);
  }
  while (
    (pdfBytesSessionTotal + bytes.byteLength > MAX_SESSION_PDF_BYTES ||
      pdfBytesSessionCache.size >= MAX_SESSION_PDF_ENTRIES) &&
    pdfBytesSessionCache.size > 0
  ) {
    const oldestKey = pdfBytesSessionCache.keys().next().value;
    if (!oldestKey) break;
    const oldest = pdfBytesSessionCache.get(oldestKey);
    if (oldest) {
      pdfBytesSessionTotal = Math.max(0, pdfBytesSessionTotal - oldest.byteLength);
    }
    pdfBytesSessionCache.delete(oldestKey);
  }
  pdfBytesSessionCache.set(cacheKey, bytes);
  pdfBytesSessionTotal += bytes.byteLength;
}

export function DocumentViewerModal({
  item,
  onClose,
  onOpenCamels,
}: DocumentViewerModalProps) {
  const scrollRootRef = useRef<HTMLDivElement | null>(null);
  const [pdfDoc, setPdfDoc] = useState<pdfjsLib.PDFDocumentProxy | null>(null);
  const [loadingPdf, setLoadingPdf] = useState(false);
  const [loadProgress, setLoadProgress] = useState<number | null>(null);
  const [pdfError, setPdfError] = useState<string | null>(null);
  const [scale, setScale] = useState(() =>
    typeof window !== 'undefined' && window.innerWidth < 640 ? 1.05 : 1.25,
  );
  const [retryNonce, setRetryNonce] = useState(0);
  const [imageDirectUrls, setImageDirectUrls] = useState<Record<string, string>>({});

  useEffect(() => {
    if (!item) return;
    const handleKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', handleKey);
    return () => window.removeEventListener('keydown', handleKey);
  }, [item, onClose]);

  useEffect(() => {
    if (!item) {
      setPdfDoc(null);
      setPdfError(null);
      setLoadProgress(null);
      setImageDirectUrls({});
      return;
    }

    let cancelled = false;
    let activeTask: pdfjsLib.PDFDocumentLoadingTask | null = null;
    let loadedProxy: pdfjsLib.PDFDocumentProxy | null = null;
    const fetchController = new AbortController();
    const itemId = item.id;
    const versionTag = encodeURIComponent(item.eTag || item.lastModifiedDateTime || '1');
    const sessionCacheKey = `${itemId}|${versionTag}`;
    const fallbackProxyUrl = `/api/items/${encodeURIComponent(itemId)}/content?v=${versionTag}`;

    if (item.fileType === 'images') {
      setPdfDoc(null);
      setPdfError(null);
      setLoadingPdf(false);
      void (async () => {
        try {
          const resp = await fetch(`/api/items/${encodeURIComponent(itemId)}/source`, {
            signal: fetchController.signal,
          });
          if (resp.ok && !cancelled) {
            const info = (await resp.json()) as ItemSourceResponse;
            if (info.imageUrls) setImageDirectUrls(info.imageUrls);
          }
        } catch {
          // Proxy img URLs remain active as fallback
        }
      })();
      return () => {
        cancelled = true;
        fetchController.abort();
      };
    }

    if (scrollRootRef.current) {
      scrollRootRef.current.scrollTop = 0;
    }

    async function openViaBytes(bytes: Uint8Array) {
      // Pass a fresh Uint8Array copy because pdf.js worker transfers/detaches the underlying ArrayBuffer
      const task = pdfjsLib.getDocument({
        data: new Uint8Array(bytes),
        ...getPdfJsRuntimeParams(),
      });
      activeTask = task;
      return task.promise;
    }

    async function fetchProxyBytesWithProgress(url: string, expectedSize: number): Promise<Uint8Array> {
      const resp = await fetch(url, { signal: fetchController.signal });
      if (!resp.ok) {
        throw new Error(`โหลดเอกสารไม่สำเร็จ (${resp.status})`);
      }
      const headerLen = Number(resp.headers.get('content-length') || '0');
      const total = headerLen > 0 ? headerLen : expectedSize;
      if (!resp.body) {
        const buf = new Uint8Array(await resp.arrayBuffer());
        if (!cancelled) setLoadProgress(99);
        return buf;
      }
      const reader = resp.body.getReader();
      const chunks: Uint8Array[] = [];
      let received = 0;
      try {
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          if (cancelled) throw new DOMException('Aborted', 'AbortError');
          if (value) {
            chunks.push(value);
            received += value.byteLength;
            if (total > 0) {
              const pct = Math.min(99, Math.round((received / total) * 100));
              setLoadProgress(pct);
            }
          }
        }
      } finally {
        reader.releaseLock();
      }
      const combined = new Uint8Array(received);
      let offset = 0;
      for (const chunk of chunks) {
        combined.set(chunk, offset);
        offset += chunk.byteLength;
      }
      return combined;
    }

    async function openViaProxyRange(url: string) {
      const task = pdfjsLib.getDocument({
        url,
        rangeChunkSize: 1048576,
        disableAutoFetch: false,
        disableStream: false,
        ...getPdfJsRuntimeParams(),
      });
      activeTask = task;
      task.onProgress = (progress: { loaded: number; total: number }) => {
        if (cancelled) return;
        if (progress.total > 0) {
          const pct = Math.min(99, Math.round((progress.loaded / progress.total) * 100));
          setLoadProgress(pct);
        }
      };
      return task.promise;
    }

    async function loadPdf() {
      setLoadingPdf(true);
      setLoadProgress(null);
      setPdfError(null);
      setPdfDoc(null);

      try {
        // 1. Instant hit from browser session memory if already opened earlier
        const sessionBytes = getSessionPdfBytes(sessionCacheKey);
        if (sessionBytes) {
          setLoadProgress(100);
          const doc = await openViaBytes(sessionBytes);
          if (cancelled) {
            await doc.loadingTask?.destroy().catch(() => {});
            return;
          }
          loadedProxy = doc;
          setPdfDoc(doc);
          return;
        }

        let sourceInfo: ItemSourceResponse | null = null;
        try {
          const srcResp = await fetch(`/api/items/${encodeURIComponent(itemId)}/source`, {
            signal: fetchController.signal,
          });
          if (srcResp.ok) {
            sourceInfo = (await srcResp.json()) as ItemSourceResponse;
          }
        } catch {
          sourceInfo = null;
        }
        if (cancelled) return;

        const proxyUrl = sourceInfo?.proxyUrl || fallbackProxyUrl;
        const sizeBytes = sourceInfo?.sizeBytes || item?.sizeBytes || 0;
        const shouldSingleFetch =
          sizeBytes === 0 || sizeBytes <= 45 * 1024 * 1024;

        let doc: pdfjsLib.PDFDocumentProxy | null = null;
        let lastErr: unknown = null;

        for (let attempt = 0; attempt < 2; attempt++) {
          if (cancelled) return;
          if (attempt > 0) {
            await new Promise((r) => setTimeout(r, 600));
            setLoadProgress(null);
          }
          try {
            if (shouldSingleFetch) {
              const bytes = await fetchProxyBytesWithProgress(proxyUrl, sizeBytes);
              if (cancelled) return;
              if (bytes.byteLength < 16 || !hasPdfHeader(bytes)) {
                throw new Error('ข้อมูลไฟล์ PDF ที่ได้รับไม่สมบูรณ์ กรุณาลองโหลดใหม่อีกครั้ง');
              }
              setSessionPdfBytes(sessionCacheKey, bytes);
              doc = await openViaBytes(bytes);
            } else {
              doc = await openViaProxyRange(proxyUrl);
            }
            break;
          } catch (err) {
            lastErr = err;
            await activeTask?.destroy().catch(() => {});
            activeTask = null;
            if (err instanceof DOMException && err.name === 'AbortError') {
              throw err;
            }
          }
        }

        if (!doc) {
          throw lastErr instanceof Error
            ? lastErr
            : new Error('ไม่สามารถเปิดอ่านไฟล์ PDF ในเบราว์เซอร์ได้');
        }

        if (cancelled) {
          await doc.loadingTask?.destroy().catch(() => {});
          return;
        }
        loadedProxy = doc;
        setPdfDoc(doc);
      } catch (err) {
        if (!cancelled) {
          setPdfError(
            err instanceof Error ? err.message : 'ไม่สามารถเปิดอ่านไฟล์ PDF ในเบราว์เซอร์ได้',
          );
        }
      } finally {
        if (!cancelled) {
          setLoadingPdf(false);
        }
      }
    }

    void loadPdf();

    return () => {
      cancelled = true;
      fetchController.abort();
      void activeTask?.destroy().catch(() => {});
      void loadedProxy?.loadingTask?.destroy().catch(() => {});
    };
  }, [item?.id, item?.eTag, item?.lastModifiedDateTime, item?.fileType, item?.sizeBytes, retryNonce]);

  if (!item) return null;

  const versionTag = encodeURIComponent(item.eTag || item.lastModifiedDateTime || '1');
  const downloadUrl = `/api/items/${encodeURIComponent(item.id)}/content?download=1&v=${versionTag}`;

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-slate-950/70 p-1.5 sm:p-4 backdrop-blur-xs"
      role="dialog"
      aria-modal="true"
      aria-labelledby="doc-viewer-title"
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div className="flex h-[96vh] w-full max-w-6xl flex-col overflow-hidden rounded-xl border border-slate-200 bg-white shadow-2xl sm:h-[94vh]">
        {/* Top Modal Bar */}
        <div className="flex flex-col gap-2.5 border-b border-slate-200 bg-slate-50 px-3.5 py-2.5 sm:flex-row sm:flex-wrap sm:items-center sm:justify-between sm:gap-3 sm:px-6 sm:py-3">
          <div className="min-w-0 flex-1">
            <h2
              id="doc-viewer-title"
              className="truncate text-sm font-bold text-slate-900 sm:text-lg"
            >
              {item.cleanName}
            </h2>
            <div className="mt-0.5 flex flex-wrap items-center gap-x-2 gap-y-0.5 text-[11px] text-slate-600 sm:text-xs">
              <span
                className={
                  item.category === 'coop'
                    ? 'font-semibold text-sky-700'
                    : 'font-semibold text-emerald-700'
                }
              >
                {item.categoryLabel}
              </span>
              <span aria-hidden="true">·</span>
              <span>อ.{item.district}</span>
              <span aria-hidden="true">·</span>
              <span>ปี พ.ศ. {item.yearBE}</span>
              <span aria-hidden="true" className="hidden sm:inline">·</span>
              <span className="hidden tabular-nums sm:inline">
                อัปเดต {formatThaiDate(item.lastModifiedDateTime)}
              </span>
              <span aria-hidden="true">·</span>
              <span className="tabular-nums">{formatFileSizeMB(item.sizeBytes)}</span>
              <span aria-hidden="true">·</span>
              <span className="inline-flex items-center gap-1 font-semibold text-sky-700 tabular-nums">
                <Eye className="h-3.5 w-3.5" />
                {item.views.toLocaleString('th-TH')} วิว
              </span>
            </div>
          </div>

          <div className="flex flex-wrap items-center justify-between gap-1.5 shrink-0 sm:justify-end sm:gap-2">
            {item.fileType === 'pdf' && pdfDoc && (
              <div className="flex items-center gap-1 rounded-lg border border-slate-300 bg-white px-1.5 py-1 text-xs">
                <button
                  type="button"
                  onClick={() => setScale((s) => Math.max(0.6, Number((s - 0.2).toFixed(2))))}
                  aria-label="ย่อขนาดเอกสาร"
                  className="rounded p-1 text-slate-600 hover:bg-slate-100 cursor-pointer"
                >
                  <ZoomOut className="h-3.5 w-3.5" />
                </button>
                <span className="min-w-[2.75rem] text-center font-mono text-[11px] font-semibold text-slate-700 tabular-nums">
                  {Math.round(scale * 100)}%
                </span>
                <button
                  type="button"
                  onClick={() => setScale((s) => Math.min(2.5, Number((s + 0.2).toFixed(2))))}
                  aria-label="ขยายขนาดเอกสาร"
                  className="rounded p-1 text-slate-600 hover:bg-slate-100 cursor-pointer"
                >
                  <ZoomIn className="h-3.5 w-3.5" />
                </button>
              </div>
            )}

            <div className="flex flex-wrap items-center gap-1.5 sm:gap-2">
              <button
                type="button"
                onClick={() => {
                  onClose();
                  onOpenCamels(item);
                }}
                className="inline-flex items-center gap-1.5 rounded-lg border border-indigo-200 bg-indigo-50 px-2.5 py-2 text-xs font-semibold text-indigo-700 transition-colors hover:bg-indigo-100 whitespace-nowrap shrink-0 cursor-pointer sm:px-3"
              >
                <Calculator className="h-3.5 w-3.5" />
                <span>วิเคราะห์การเงิน</span>
              </button>

              {item.fileType === 'pdf' ? (
                <a
                  href={downloadUrl}
                  className="inline-flex items-center gap-1.5 rounded-lg border border-slate-300 bg-white px-2.5 py-2 text-xs font-semibold text-slate-700 transition-colors hover:bg-slate-100 whitespace-nowrap shrink-0 sm:px-3"
                >
                  <Download className="h-3.5 w-3.5" />
                  <span className="hidden sm:inline">ดาวน์โหลด PDF</span>
                  <span className="sm:hidden">ดาวน์โหลด</span>
                </a>
              ) : (
                <a
                  href={item.webUrl}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="inline-flex items-center gap-1.5 rounded-lg border border-slate-300 bg-white px-2.5 py-2 text-xs font-semibold text-slate-700 transition-colors hover:bg-slate-100 whitespace-nowrap shrink-0 sm:px-3"
                >
                  <ExternalLink className="h-3.5 w-3.5" />
                  <span className="hidden sm:inline">เปิดใน OneDrive</span>
                  <span className="sm:hidden">OneDrive</span>
                </a>
              )}

              {/* Explicit Red Close Button */}
              <button
                type="button"
                onClick={onClose}
                className="inline-flex items-center gap-1 rounded-lg border border-red-300 bg-red-50 px-3 py-2 text-xs font-bold text-red-600 transition-colors hover:bg-red-600 hover:text-white focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-red-600 whitespace-nowrap shrink-0 cursor-pointer sm:px-3.5"
                aria-label="ปิดหน้าต่างเอกสาร"
              >
                <X className="h-4 w-4 stroke-[2.5]" />
                <span>ปิด</span>
              </button>
            </div>
          </div>
        </div>

        {/* Document Viewport */}
        <div
          ref={scrollRootRef}
          className="relative flex-1 overflow-auto bg-slate-200 p-2.5 sm:p-6"
        >
          {item.fileType === 'pdf' ? (
            <>
              {loadingPdf && (
                <div className="flex h-full flex-col items-center justify-center px-4 text-center">
                  <Loader2 className="h-9 w-9 animate-spin text-sky-600" />
                  <p className="mt-3 text-sm font-semibold text-slate-800">
                    กำลังโหลดเอกสาร PDF จากฐานข้อมูล OneDrive...
                    {loadProgress !== null ? ` (${loadProgress}%)` : ''}
                  </p>
                  <p className="mt-1 text-xs text-slate-500 tabular-nums">
                    ขนาดไฟล์ {formatFileSizeMB(item.sizeBytes)}
                  </p>
                </div>
              )}

              {!loadingPdf && pdfError && (
                <div className="mx-auto mt-10 max-w-lg rounded-xl border border-red-200 bg-white p-5 text-center shadow-sm sm:p-6">
                  <AlertTriangle className="mx-auto h-8 w-8 text-red-600" />
                  <h3 className="mt-3 text-sm font-bold text-slate-900">
                    ไม่สามารถแสดงตัวอย่าง PDF ในหน้าต่างนี้ได้
                  </h3>
                  <p className="mt-1 text-xs text-slate-600">{pdfError}</p>
                  <div className="mt-4 flex flex-wrap justify-center gap-2">
                    <button
                      type="button"
                      onClick={() => setRetryNonce((n) => n + 1)}
                      className="inline-flex items-center gap-1.5 rounded-lg border border-slate-300 bg-white px-4 py-2 text-xs font-semibold text-slate-700 hover:bg-slate-50 cursor-pointer"
                    >
                      ลองโหลดใหม่
                    </button>
                    <a
                      href={downloadUrl}
                      className="inline-flex items-center gap-1.5 rounded-lg bg-sky-600 px-4 py-2 text-xs font-semibold text-white hover:bg-sky-700"
                    >
                      <Download className="h-4 w-4" />
                      <span>ดาวน์โหลด PDF เพื่อเปิดดู</span>
                    </a>
                  </div>
                </div>
              )}

              {!loadingPdf && !pdfError && pdfDoc && (
                <div className="space-y-4 pb-8 sm:space-y-6">
                  {Array.from({ length: pdfDoc.numPages }, (_, i) => i + 1).map((pageNum) => (
                    <PdfCanvasPage
                      key={`${item.id}-${versionTag}-${pageNum}`}
                      pdfDoc={pdfDoc}
                      pageNumber={pageNum}
                      scale={scale}
                      scrollRootRef={scrollRootRef}
                    />
                  ))}
                </div>
              )}
            </>
          ) : (
            <div className="mx-auto max-w-4xl space-y-4 sm:space-y-6">
              <div className="rounded-lg border border-amber-200 bg-amber-50 px-4 py-3 text-xs text-amber-900">
                เอกสารงบการเงินรายการนี้จัดเก็บในรูปแบบไฟล์ภาพสแกน ({item.imageChildren?.length ?? 0} หน้า)
              </div>
              {(item.imageChildren ?? []).map((img, idx) => {
                const imgProxy = `/api/items/${encodeURIComponent(img.id)}/content?v=${versionTag}`;
                const imgSrc = imageDirectUrls[img.id] || imgProxy;
                return (
                  <div
                    key={img.id}
                    className="overflow-hidden rounded-lg border border-slate-300 bg-white shadow-sm"
                  >
                    <div className="flex items-center justify-between gap-2 border-b border-slate-200 bg-slate-50 px-3 py-2 text-xs text-slate-600 sm:px-4">
                      <span>
                        หน้าที่ {idx + 1} จาก {item.imageChildren?.length ?? 0}
                      </span>
                      <span className="truncate font-mono">{img.name}</span>
                    </div>
                    <img
                      src={imgSrc}
                      alt={`${item.cleanName} หน้า ${idx + 1}`}
                      referrerPolicy="no-referrer"
                      onError={(e) => {
                        const target = e.currentTarget;
                        if (target.dataset.fallbackApplied !== '1') {
                          target.dataset.fallbackApplied = '1';
                          target.src = imgProxy;
                        }
                      }}
                      className="w-full object-contain"
                      loading="lazy"
                    />
                  </div>
                );
              })}
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
