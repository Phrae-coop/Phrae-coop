import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  Building2,
  Calculator,
  ChevronLeft,
  ChevronRight,
  Download,
  ExternalLink,
  Eye,
  FileSpreadsheet,
  FolderOpen,
  Layers,
  RefreshCw,
  Search,
  Sprout,
  X,
} from 'lucide-react';
import { CamelsModal } from './components/CamelsModal';
import { DocumentViewerModal } from './components/DocumentViewerModal';
import type { DirectoryPayload, EntityCategory, FinancialItem } from './types';
import {
  formatFileSizeMB,
  formatThaiDate,
  formatThaiDateTime,
} from './utils/formatters';

type CategoryFilter = 'all' | EntityCategory;
type SortMode = 'newest' | 'oldest' | 'name';

const PAGE_SIZE_OPTIONS = [25, 50, 100, 0] as const;

export default function App() {
  const [directory, setDirectory] = useState<DirectoryPayload | null>(null);
  const [loading, setLoading] = useState(true);
  const [syncing, setSyncing] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [sseConnected, setSseConnected] = useState(false);

  const [selectedYear, setSelectedYear] = useState<number | null>(null);
  const [categoryFilter, setCategoryFilter] = useState<CategoryFilter>('coop');
  const [districtFilter, setDistrictFilter] = useState<string>('all');
  const [searchQuery, setSearchQuery] = useState('');
  const [sortMode, setSortMode] = useState<SortMode>('newest');
  const [pageSize, setPageSize] = useState<number>(25);
  const [currentPage, setCurrentPage] = useState(1);

  const [viewingItemId, setViewingItemId] = useState<string | null>(null);
  const [camelsItemId, setCamelsItemId] = useState<string | null>(null);
  const appVersionRef = useRef<string | null>(null);
  const pendingReloadRef = useRef(false);
  const modalOpenRef = useRef(false);
  const userSelectedYearRef = useRef(false);

  useEffect(() => {
    const isModalOpen = Boolean(viewingItemId || camelsItemId);
    modalOpenRef.current = isModalOpen;
    if (!isModalOpen && pendingReloadRef.current) {
      window.location.reload();
    }
  }, [viewingItemId, camelsItemId]);

  const applyDirectoryPayload = useCallback((data: DirectoryPayload) => {
    if (data.appVersion) {
      if (appVersionRef.current && appVersionRef.current !== data.appVersion) {
        if (!modalOpenRef.current) {
          window.location.reload();
          return;
        }
        pendingReloadRef.current = true;
      } else {
        appVersionRef.current = data.appVersion;
      }
    }
    setDirectory(data);
    const year2570HasData = data.years.some((y) => y.yearBE === 2570 && y.totalCount > 0);
    setSelectedYear((prev) => {
      if (prev === null) {
        if (year2570HasData) return 2570;
        const newestWithItems = data.years.find((y) => y.totalCount > 0);
        return newestWithItems?.yearBE ?? data.years[0]?.yearBE ?? null;
      }
      if (!userSelectedYearRef.current && year2570HasData && prev !== 2570) {
        return 2570;
      }
      if (data.years.some((y) => y.yearBE === prev)) {
        return prev;
      }
      if (year2570HasData) return 2570;
      const newestWithItems = data.years.find((y) => y.totalCount > 0);
      return newestWithItems?.yearBE ?? data.years[0]?.yearBE ?? null;
    });
  }, []);

  const hasDirectoryRef = useRef(false);
  useEffect(() => {
    hasDirectoryRef.current = Boolean(directory);
  }, [directory]);

  const fetchJsonSafely = useCallback(async <T,>(url: string, init?: RequestInit): Promise<T> => {
    const resp = await fetch(url, {
      cache: 'no-store',
      ...init,
      headers: {
        Accept: 'application/json',
        ...(init?.headers ?? {}),
      },
    });
    const contentType = resp.headers.get('content-type') || '';
    const rawText = await resp.text();
    const trimmed = rawText.trimStart();

    if (!resp.ok) {
      if (contentType.includes('application/json') || trimmed.startsWith('{')) {
        try {
          const parsed = JSON.parse(rawText) as { error?: string };
          if (parsed?.error) throw new Error(parsed.error);
        } catch (inner) {
          if (inner instanceof Error && inner.message && !inner.message.includes('JSON')) {
            throw inner;
          }
        }
      }
      if (trimmed.startsWith('<')) {
        throw new Error('RETRYABLE_HTML_RESPONSE');
      }
      throw new Error(`โหลดข้อมูลไม่สำเร็จ (${resp.status})`);
    }

    if (!contentType.includes('application/json') && trimmed.startsWith('<')) {
      throw new Error('RETRYABLE_HTML_RESPONSE');
    }

    try {
      return JSON.parse(rawText) as T;
    } catch {
      if (trimmed.startsWith('<')) {
        throw new Error('RETRYABLE_HTML_RESPONSE');
      }
      throw new Error('รูปแบบข้อมูลที่ได้รับจากเซิร์ฟเวอร์ไม่ถูกต้อง');
    }
  }, []);

  const fetchDirectory = useCallback(async () => {
    try {
      let data: DirectoryPayload | null = null;
      let lastErr: unknown = null;

      for (let attempt = 0; attempt < 3; attempt++) {
        if (attempt > 0) {
          await new Promise((r) => setTimeout(r, attempt * 650));
        }
        try {
          data = await fetchJsonSafely<DirectoryPayload>('/api/directory');
          break;
        } catch (err) {
          lastErr = err;
          if (err instanceof Error && err.message === 'RETRYABLE_HTML_RESPONSE') {
            continue;
          }
          break;
        }
      }

      if (!data) {
        if (lastErr instanceof Error && lastErr.message === 'RETRYABLE_HTML_RESPONSE') {
          if (hasDirectoryRef.current) {
            return;
          }
          throw new Error('ระบบกำลังเชื่อมต่อเซิร์ฟเวอร์ กรุณารอสักครู่แล้วกด "ซิงค์ OneDrive"');
        }
        throw lastErr;
      }

      applyDirectoryPayload(data);
      setError(null);
    } catch (err) {
      if (
        hasDirectoryRef.current &&
        err instanceof TypeError
      ) {
        return;
      }
      setError(err instanceof Error ? err.message : 'ไม่สามารถเชื่อมต่อฐานข้อมูลได้');
    } finally {
      setLoading(false);
    }
  }, [applyDirectoryPayload, fetchJsonSafely]);

  const handleManualSync = async () => {
    setSyncing(true);
    try {
      let data: DirectoryPayload | null = null;
      let lastErr: unknown = null;

      for (let attempt = 0; attempt < 2; attempt++) {
        if (attempt > 0) {
          await new Promise((r) => setTimeout(r, 650));
        }
        try {
          data = await fetchJsonSafely<DirectoryPayload>('/api/sync', { method: 'POST' });
          break;
        } catch (err) {
          lastErr = err;
          if (err instanceof Error && err.message === 'RETRYABLE_HTML_RESPONSE') {
            continue;
          }
          break;
        }
      }

      if (!data) {
        if (lastErr instanceof Error && lastErr.message === 'RETRYABLE_HTML_RESPONSE') {
          throw new Error('เซิร์ฟเวอร์กำลังรีสตาร์ทหรือตอบกลับไม่สมบูรณ์ กรุณาลองกดซิงค์อีกครั้ง');
        }
        throw lastErr;
      }

      applyDirectoryPayload(data);
      setError(null);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'ซิงค์ข้อมูลไม่สำเร็จ');
    } finally {
      setSyncing(false);
    }
  };

  useEffect(() => {
    void fetchDirectory();

    let hasConnectedOnce = false;
    const eventSource = new EventSource('/api/events');
    eventSource.addEventListener('connected', (ev) => {
      setSseConnected(true);
      try {
        const info = JSON.parse((ev as MessageEvent).data) as { appVersion?: string };
        if (
          info.appVersion &&
          appVersionRef.current &&
          appVersionRef.current !== info.appVersion
        ) {
          if (!modalOpenRef.current) {
            window.location.reload();
            return;
          }
          pendingReloadRef.current = true;
        }
      } catch {
        // Ignore malformed connected payload
      }
      if (hasConnectedOnce) {
        void fetchDirectory();
      }
      hasConnectedOnce = true;
    });
    eventSource.addEventListener('directory_updated', (ev) => {
      try {
        const data = JSON.parse((ev as MessageEvent).data) as DirectoryPayload;
        applyDirectoryPayload(data);
      } catch {
        // Ignore malformed SSE payload
      }
    });
    eventSource.addEventListener('view_updated', (ev) => {
      try {
        const { id, views } = JSON.parse((ev as MessageEvent).data) as {
          id: string;
          views: number;
        };
        setDirectory((prev) => {
          if (!prev) return prev;
          return {
            ...prev,
            items: prev.items.map((item) => (item.id === id ? { ...item, views } : item)),
          };
        });
      } catch {
        // Ignore malformed SSE payload
      }
    });
    eventSource.addEventListener('camels_cached', (ev) => {
      try {
        const { id } = JSON.parse((ev as MessageEvent).data) as { id: string };
        setDirectory((prev) => {
          if (!prev) return prev;
          return {
            ...prev,
            items: prev.items.map((item) =>
              item.id === id ? { ...item, hasCachedCamels: true } : item,
            ),
          };
        });
      } catch {
        // Ignore malformed SSE payload
      }
    });
    eventSource.onerror = () => {
      setSseConnected(false);
    };

    const handleWakeSync = () => {
      if (document.visibilityState === 'visible') {
        void fetchDirectory();
      }
    };
    window.addEventListener('focus', handleWakeSync);
    document.addEventListener('visibilitychange', handleWakeSync);

    const fallbackPoll = window.setInterval(() => {
      if (document.visibilityState === 'visible') {
        void fetchDirectory();
      }
    }, 30_000);

    return () => {
      window.clearInterval(fallbackPoll);
      window.removeEventListener('focus', handleWakeSync);
      document.removeEventListener('visibilitychange', handleWakeSync);
      eventSource.close();
    };
  }, [applyDirectoryPayload, fetchDirectory]);

  // Reset pagination on filter/year changes
  useEffect(() => {
    setCurrentPage(1);
  }, [selectedYear, categoryFilter, districtFilter, searchQuery, sortMode, pageSize]);

  const yearItems = useMemo(() => {
    if (!directory || selectedYear === null) return [];
    return directory.items.filter((item) => item.yearBE === selectedYear);
  }, [directory, selectedYear]);

  const kpiCounts = useMemo(() => {
    const total = yearItems.length;
    const coop = yearItems.filter((i) => i.category === 'coop').length;
    const farmerGroup = yearItems.filter((i) => i.category === 'farmer_group').length;
    return { total, coop, farmerGroup };
  }, [yearItems]);

  const filteredItems = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    const list = yearItems.filter((item) => {
      if (categoryFilter !== 'all' && item.category !== categoryFilter) return false;
      if (districtFilter !== 'all' && item.district !== districtFilter) return false;
      if (q) {
        const hay = `${item.cleanName} ${item.district} ${item.categoryLabel} ${item.subtype ?? ''}`.toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    });

    const sorted = [...list];
    if (sortMode === 'newest') {
      sorted.sort((a, b) => {
        const diff =
          new Date(b.lastModifiedDateTime).getTime() - new Date(a.lastModifiedDateTime).getTime();
        if (diff !== 0) return diff;
        return a.cleanName.localeCompare(b.cleanName, 'th');
      });
    } else if (sortMode === 'oldest') {
      sorted.sort((a, b) => {
        const diff =
          new Date(a.lastModifiedDateTime).getTime() - new Date(b.lastModifiedDateTime).getTime();
        if (diff !== 0) return diff;
        return a.cleanName.localeCompare(b.cleanName, 'th');
      });
    } else {
      sorted.sort((a, b) => a.cleanName.localeCompare(b.cleanName, 'th'));
    }

    return sorted;
  }, [yearItems, categoryFilter, districtFilter, searchQuery, sortMode]);

  const paginatedItems = useMemo(() => {
    if (pageSize === 0) return filteredItems;
    const start = (currentPage - 1) * pageSize;
    return filteredItems.slice(start, start + pageSize);
  }, [filteredItems, currentPage, pageSize]);

  const totalPages = pageSize === 0 ? 1 : Math.max(1, Math.ceil(filteredItems.length / pageSize));

  const viewingItem = useMemo(
    () => directory?.items.find((i) => i.id === viewingItemId) ?? null,
    [directory, viewingItemId],
  );
  const camelsItem = useMemo(
    () => directory?.items.find((i) => i.id === camelsItemId) ?? null,
    [directory, camelsItemId],
  );

  const handleOpenDocument = async (item: FinancialItem) => {
    setViewingItemId(item.id);
    // Optimistically bump views locally and persist on backend without altering lastModifiedDateTime
    setDirectory((prev) => {
      if (!prev) return prev;
      return {
        ...prev,
        items: prev.items.map((x) => (x.id === item.id ? { ...x, views: x.views + 1 } : x)),
      };
    });

    try {
      const resp = await fetch(`/api/items/${encodeURIComponent(item.id)}/view`, {
        method: 'POST',
      });
      if (resp.ok) {
        const { views } = (await resp.json()) as { id: string; views: number };
        setDirectory((prev) => {
          if (!prev) return prev;
          return {
            ...prev,
            items: prev.items.map((x) => (x.id === item.id ? { ...x, views } : x)),
          };
        });
      }
    } catch {
      // Non-blocking view increment
    }
  };

  return (
    <div className="min-h-screen bg-[#F3F7FB] text-[#1F2937]">
      {/* Top Navigation Bar (Three-Zone Contract) */}
      <header className="sticky top-0 z-30 border-b border-[#0E2642] bg-gradient-to-r from-[#102D4D] via-[#153B66] to-[#1A4B80] text-white shadow-sm">
        <div className="mx-auto flex max-w-7xl items-center justify-between gap-2.5 px-3 py-2.5 sm:gap-6 sm:px-6 sm:py-3 lg:px-8">
          <a
            href="#top"
            className="flex min-w-0 items-center gap-2 text-sm font-bold tracking-tight text-white sm:gap-2.5 sm:text-lg"
          >
            <span className="inline-flex h-8 w-8 items-center justify-center rounded-lg bg-white/10 ring-1 ring-white/20 shrink-0">
              <FileSpreadsheet className="h-4.5 w-4.5 text-[#8CD0FA] shrink-0" />
            </span>
            <span className="truncate">คลังงบการเงินสหกรณ์จังหวัดแพร่</span>
          </a>

          <div className="shrink-0">
            <a
              href={directory?.oneDriveSourceUrl || 'https://onedrive.live.com'}
              target="_blank"
              rel="noopener noreferrer"
              className="inline-flex items-center gap-1.5 rounded-lg border border-[#3CA5E5]/40 bg-[#087CC1] px-2.5 py-2 text-xs font-bold text-white shadow-sm transition-all duration-200 hover:bg-[#098AD6] focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[#E2F3FF] whitespace-nowrap shrink-0 sm:gap-2 sm:px-4 sm:text-sm"
            >
              <FolderOpen className="h-4 w-4 text-[#E2F3FF] shrink-0" />
              <span className="hidden sm:inline">เปิดคลังเอกสารต้นทาง (OneDrive)</span>
              <span className="sm:hidden">คลัง OneDrive</span>
              <ExternalLink className="h-3.5 w-3.5 text-[#E2F3FF] shrink-0" />
            </a>
          </div>
        </div>
      </header>

      <main id="top" className="mx-auto max-w-7xl space-y-6 px-4 py-6 sm:px-6 lg:px-8">
        {/* Page Title & Real-time Sync Bar */}
        <section className="relative overflow-hidden flex flex-col justify-between gap-4 rounded-xl border border-[#087CC1]/35 bg-gradient-to-r from-[#153B66] via-[#0A6CB0] to-[#087CC1] px-5 py-6 text-white shadow-md sm:flex-row sm:items-center sm:px-7">
          <div
            aria-hidden="true"
            className="pointer-events-none absolute -top-12 -right-12 h-48 w-48 rounded-full bg-[#38BDF8]/20 blur-2xl"
          />
          <div
            aria-hidden="true"
            className="pointer-events-none absolute -bottom-14 left-1/3 h-40 w-40 rounded-full bg-[#16A085]/20 blur-2xl"
          />

          <div className="relative z-10">
            <h1 className="text-2xl font-bold tracking-tight text-white drop-shadow-xs sm:text-3xl [text-wrap:balance]">
              ระบบเผยแพร่งบการเงินสหกรณ์และกลุ่มเกษตรกร
            </h1>
            <p className="mt-1.5 text-sm text-[#E2F3FF]">
              เชื่อมต่อฐานข้อมูล OneDrive แบบเรียลไทม์ จัดเรียงตามวันที่อัปเดตล่าสุด พร้อมระบบคำนวณและวิเคราะห์อัตราส่วนทางการเงิน CAMELS
            </p>
          </div>

          <div className="relative z-10 flex w-full flex-col gap-2.5 sm:w-auto sm:flex-row sm:flex-wrap sm:items-center sm:gap-3 shrink-0">
            <div className="w-full rounded-lg border border-white/20 bg-white/10 px-3.5 py-2 text-left text-xs text-[#E2F3FF] backdrop-blur-xs sm:w-auto sm:text-right">
              <div className="font-semibold text-white tabular-nums">
                อัปเดตฐานข้อมูลล่าสุด: {formatThaiDateTime(directory?.lastSyncedAt)}
              </div>
              <div className="mt-0.5 text-[11px] text-[#CBE9FF]">
                {sseConnected
                  ? 'ซิงค์แบบเรียลไทม์อัตโนมัติทำงานอยู่'
                  : 'ตรวจสอบการเปลี่ยนแปลงทุก 15 วินาที'}
              </div>
            </div>

            <button
              type="button"
              onClick={() => void handleManualSync()}
              disabled={syncing}
              className="inline-flex items-center gap-1.5 rounded-lg border border-white/40 bg-white px-4 py-2.5 text-xs font-bold text-[#153B66] shadow-sm transition-all duration-200 hover:bg-[#E2F3FF] hover:text-[#102D4D] disabled:opacity-60 whitespace-nowrap shrink-0 cursor-pointer"
            >
              <RefreshCw className={`h-3.5 w-3.5 text-[#087CC1] ${syncing ? 'animate-spin' : ''}`} />
              <span>{syncing ? 'กำลังซิงค์...' : 'ซิงค์ OneDrive'}</span>
            </button>
          </div>
        </section>

        {(error || directory?.syncStatus === 'error') && (
          <div className="rounded-xl border border-red-200 bg-red-50 px-4 py-3 text-xs text-red-800">
            พบข้อผิดพลาดในการเชื่อมต่อฐานข้อมูล OneDrive: {error || directory?.syncError}
          </div>
        )}

        {/* Dynamic Year Tabs */}
        <section aria-label="เลือกปีงบประมาณ พ.ศ.">
          <div className="flex items-center gap-2 overflow-x-auto pb-1 sm:flex-wrap sm:overflow-visible sm:pb-0">
            <span className="mr-1 text-xs font-semibold text-[#64748B] whitespace-nowrap shrink-0">
              ปีงบประมาณ:
            </span>
            {loading && !directory ? (
              <div className="flex gap-2">
                {[1, 2, 3, 4].map((n) => (
                  <div
                    key={n}
                    className="h-9 w-28 animate-pulse rounded-lg bg-[#D8E4EF]"
                  />
                ))}
              </div>
            ) : (
              (directory?.years ?? []).map((yr) => {
                const isActive = yr.yearBE === selectedYear;
                return (
                  <button
                    key={yr.yearBE}
                    type="button"
                    onClick={() => {
                      userSelectedYearRef.current = true;
                      setSelectedYear(yr.yearBE);
                    }}
                    className={`inline-flex items-center gap-2 rounded-lg px-4 py-2 text-sm font-semibold transition-all duration-200 whitespace-nowrap shrink-0 cursor-pointer ${
                      isActive
                        ? 'border border-[#153B66] bg-gradient-to-r from-[#153B66] to-[#087CC1] text-white shadow-sm'
                        : 'border border-[#D8E4EF] bg-white text-[#1F2937] hover:border-[#087CC1] hover:bg-[#E2F3FF]/45 hover:text-[#153B66]'
                    }`}
                  >
                    <span className="tabular-nums">{yr.label}</span>
                    <span
                      className={`font-mono text-xs tabular-nums ${
                        isActive ? 'text-[#E2F3FF]' : 'text-[#64748B]'
                      }`}
                    >
                      ({yr.totalCount})
                    </span>
                  </button>
                );
              })
            )}
          </div>
        </section>

        {/* Interactive Color-Coded KPI Cards (Click to filter table directly) */}
        <section id="kpi-overview" aria-label="สรุปสถิติและตัวกรองประเภท">
          <div className="grid grid-cols-1 gap-4 sm:grid-cols-3">
            {/* Total Card */}
            <button
              type="button"
              onClick={() => setCategoryFilter('all')}
              aria-pressed={categoryFilter === 'all'}
              className={`group flex flex-col justify-between rounded-xl border p-5 text-left transition-all duration-200 hover:-translate-y-0.5 cursor-pointer ${
                categoryFilter === 'all'
                  ? 'border-[#153B66] bg-white ring-2 ring-[#153B66]/90 shadow-md'
                  : 'border-[#D8E4EF] bg-gradient-to-br from-white to-[#EDF3F9] shadow-xs hover:border-[#153B66]/45 hover:shadow-sm'
              }`}
            >
              <div className="flex items-center justify-between gap-2">
                <span className="text-sm font-semibold text-[#153B66]">
                  งบการเงินทั้งหมด ({selectedYear ? `พ.ศ. ${selectedYear}` : '...'})
                </span>
                <span
                  className={`inline-flex h-9 w-9 items-center justify-center rounded-lg border transition-colors ${
                    categoryFilter === 'all'
                      ? 'border-[#153B66] bg-[#153B66] text-white'
                      : 'border-[#D8E4EF] bg-[#EEF4FA] text-[#153B66]'
                  }`}
                >
                  <Layers className="h-4.5 w-4.5" />
                </span>
              </div>
              <div className="mt-3 flex items-baseline justify-between gap-2">
                <span className="font-display text-4xl font-extrabold tracking-tight text-[#153B66] tabular-nums sm:text-5xl">
                  {loading && !directory ? '—' : kpiCounts.total.toLocaleString('th-TH')}
                </span>
                <span
                  className={`text-xs font-semibold ${
                    categoryFilter === 'all' ? 'text-[#153B66]' : 'text-[#64748B]'
                  }`}
                >
                  {categoryFilter === 'all' ? 'กำลังแสดงทั้งหมด' : 'คลิกเพื่อแสดงทั้งหมด'}
                </span>
              </div>
            </button>

            {/* Cooperatives Card (Soft Sky Blue) */}
            <button
              type="button"
              onClick={() =>
                setCategoryFilter((prev) => (prev === 'coop' ? 'all' : 'coop'))
              }
              aria-pressed={categoryFilter === 'coop'}
              className={`group flex flex-col justify-between rounded-xl border p-5 text-left transition-all duration-200 hover:-translate-y-0.5 cursor-pointer ${
                categoryFilter === 'coop'
                  ? 'border-[#087CC1] bg-[#E2F3FF] ring-2 ring-[#087CC1] shadow-md'
                  : 'border-[#B8DDF6] bg-gradient-to-br from-[#E2F3FF]/85 to-[#F3FAFF] shadow-xs hover:border-[#087CC1] hover:shadow-sm'
              }`}
            >
              <div className="flex items-center justify-between gap-2">
                <span className="text-sm font-semibold text-[#153B66]">สหกรณ์</span>
                <span
                  className={`inline-flex h-9 w-9 items-center justify-center rounded-lg border transition-colors ${
                    categoryFilter === 'coop'
                      ? 'border-[#087CC1] bg-[#087CC1] text-white'
                      : 'border-[#B8DDF6] bg-white/90 text-[#087CC1]'
                  }`}
                >
                  <Building2 className="h-4.5 w-4.5" />
                </span>
              </div>
              <div className="mt-3 flex items-baseline justify-between gap-2">
                <span className="font-display text-4xl font-extrabold tracking-tight text-[#087CC1] tabular-nums sm:text-5xl">
                  {loading && !directory ? '—' : kpiCounts.coop.toLocaleString('th-TH')}
                </span>
                <span
                  className={`text-xs font-semibold ${
                    categoryFilter === 'coop' ? 'text-[#153B66]' : 'text-[#087CC1]'
                  }`}
                >
                  {categoryFilter === 'coop' ? 'กำลังกรองเฉพาะสหกรณ์' : 'คลิกเพื่อกรองสหกรณ์'}
                </span>
              </div>
            </button>

            {/* Farmer Groups Card (Soft Emerald Green) */}
            <button
              type="button"
              onClick={() =>
                setCategoryFilter((prev) => (prev === 'farmer_group' ? 'all' : 'farmer_group'))
              }
              aria-pressed={categoryFilter === 'farmer_group'}
              className={`group flex flex-col justify-between rounded-xl border p-5 text-left transition-all duration-200 hover:-translate-y-0.5 cursor-pointer ${
                categoryFilter === 'farmer_group'
                  ? 'border-[#16A085] bg-[#E5F7EF] ring-2 ring-[#16A085] shadow-md'
                  : 'border-[#B7E7D5] bg-gradient-to-br from-[#E5F7EF]/90 to-[#F4FCF8] shadow-xs hover:border-[#16A085] hover:shadow-sm'
              }`}
            >
              <div className="flex items-center justify-between gap-2">
                <span className="text-sm font-semibold text-[#0F6E5B]">กลุ่มเกษตรกร</span>
                <span
                  className={`inline-flex h-9 w-9 items-center justify-center rounded-lg border transition-colors ${
                    categoryFilter === 'farmer_group'
                      ? 'border-[#16A085] bg-[#16A085] text-white'
                      : 'border-[#B7E7D5] bg-white/90 text-[#16A085]'
                  }`}
                >
                  <Sprout className="h-4.5 w-4.5" />
                </span>
              </div>
              <div className="mt-3 flex items-baseline justify-between gap-2">
                <span className="font-display text-4xl font-extrabold tracking-tight text-[#16A085] tabular-nums sm:text-5xl">
                  {loading && !directory ? '—' : kpiCounts.farmerGroup.toLocaleString('th-TH')}
                </span>
                <span
                  className={`text-xs font-semibold ${
                    categoryFilter === 'farmer_group'
                      ? 'text-[#0F6E5B]'
                      : 'text-[#16A085]'
                  }`}
                >
                  {categoryFilter === 'farmer_group'
                    ? 'กำลังกรองเฉพาะกลุ่มเกษตรกร'
                    : 'คลิกเพื่อกรองกลุ่มเกษตรกร'}
                </span>
              </div>
            </button>
          </div>
        </section>

        {/* Search, District & Sort Toolbar */}
        <section
          id="financial-table"
          className="overflow-hidden rounded-xl border border-[#D8E4EF] bg-white shadow-sm"
        >
          <div className="flex flex-col gap-3 border-b border-[#D8E4EF] bg-white p-4 lg:flex-row lg:items-center lg:justify-between">
            {/* Search Input */}
            <div className="relative flex-1 max-w-xl">
              <Search className="pointer-events-none absolute top-1/2 left-3 h-4 w-4 -translate-y-1/2 text-[#64748B]" />
              <input
                type="text"
                value={searchQuery}
                onChange={(e) => setSearchQuery(e.target.value)}
                placeholder="ค้นหาชื่อสหกรณ์ กลุ่มเกษตรกร หรืออำเภอ..."
                className="h-10 w-full rounded-lg border border-[#D8E4EF] bg-[#F8FBFF] py-2 pr-9 pl-9 text-sm text-[#1F2937] placeholder:text-[#64748B] transition-all duration-200 focus:border-[#087CC1] focus:bg-white focus:ring-2 focus:ring-[#087CC1]/20 focus:outline-none"
              />
              {searchQuery && (
                <button
                  type="button"
                  onClick={() => setSearchQuery('')}
                  aria-label="ล้างคำค้นหา"
                  className="absolute top-1/2 right-2.5 -translate-y-1/2 rounded p-0.5 text-[#64748B] transition-colors hover:bg-[#E2F3FF] hover:text-[#153B66] cursor-pointer"
                >
                  <X className="h-3.5 w-3.5" />
                </button>
              )}
            </div>

            <div className="grid grid-cols-1 gap-2 sm:flex sm:flex-wrap sm:items-center sm:gap-2.5">
              {/* District Selector */}
              <select
                value={districtFilter}
                onChange={(e) => setDistrictFilter(e.target.value)}
                aria-label="กรองตามอำเภอ"
                className="h-10 w-full rounded-lg border border-[#D8E4EF] bg-white px-3 py-2 text-xs font-medium text-[#1F2937] transition-all duration-200 hover:border-[#087CC1]/60 focus:border-[#087CC1] focus:ring-2 focus:ring-[#087CC1]/20 focus:outline-none sm:w-auto sm:text-sm"
              >
                <option value="all">ทุกอำเภอ</option>
                {(directory?.districts ?? []).map((dist) => (
                  <option key={dist} value={dist}>
                    อ.{dist}
                  </option>
                ))}
              </select>

              {/* Sort Order */}
              <select
                value={sortMode}
                onChange={(e) => setSortMode(e.target.value as SortMode)}
                aria-label="เรียงลำดับข้อมูล"
                className="h-10 w-full rounded-lg border border-[#D8E4EF] bg-white px-3 py-2 text-xs font-medium text-[#1F2937] transition-all duration-200 hover:border-[#087CC1]/60 focus:border-[#087CC1] focus:ring-2 focus:ring-[#087CC1]/20 focus:outline-none sm:w-auto sm:text-sm"
              >
                <option value="newest">เรียงตามอัปเดตล่าสุด (ใหม่ → เก่า)</option>
                <option value="oldest">เรียงตามอัปเดตเก่าสุด (เก่า → ใหม่)</option>
                <option value="name">เรียงตามชื่อ ก → ฮ</option>
              </select>

              {/* Page size */}
              <select
                value={pageSize}
                onChange={(e) => setPageSize(Number(e.target.value))}
                aria-label="จำนวนแถวต่อหน้า"
                className="h-10 w-full rounded-lg border border-[#D8E4EF] bg-white px-3 py-2 text-xs font-medium text-[#1F2937] transition-all duration-200 hover:border-[#087CC1]/60 focus:border-[#087CC1] focus:ring-2 focus:ring-[#087CC1]/20 focus:outline-none sm:w-auto sm:text-sm"
              >
                {PAGE_SIZE_OPTIONS.map((sz) => (
                  <option key={sz} value={sz}>
                    {sz === 0 ? 'แสดงทั้งหมด' : `${sz} รายการ/หน้า`}
                  </option>
                ))}
              </select>
            </div>
          </div>

          {/* Active filter summary line (clean text, zero-pill) */}
          <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[#D8E4EF] bg-[#F8FBFF] px-4 py-2.5 text-xs text-[#64748B]">
            <div className="flex flex-wrap items-center gap-2">
              <span className="font-semibold text-[#153B66]">
                พบ {filteredItems.length.toLocaleString('th-TH')} รายการ
              </span>
              {selectedYear && (
                <>
                  <span aria-hidden="true">·</span>
                  <span>ปี พ.ศ. {selectedYear}</span>
                </>
              )}
              {categoryFilter !== 'all' && (
                <>
                  <span aria-hidden="true">·</span>
                  <span>
                    ประเภท: {categoryFilter === 'coop' ? 'สหกรณ์' : 'กลุ่มเกษตรกร'}
                  </span>
                </>
              )}
              {districtFilter !== 'all' && (
                <>
                  <span aria-hidden="true">·</span>
                  <span>อำเภอ: {districtFilter}</span>
                </>
              )}
            </div>

            {(categoryFilter !== 'all' || districtFilter !== 'all' || searchQuery) && (
              <button
                type="button"
                onClick={() => {
                  setCategoryFilter('all');
                  setDistrictFilter('all');
                  setSearchQuery('');
                }}
                className="font-semibold text-[#087CC1] hover:text-[#153B66] hover:underline cursor-pointer"
              >
                ล้างตัวกรองทั้งหมด
              </button>
            )}
          </div>

          {/* Mobile Card List (Phones < 768px) */}
          <div className="divide-y divide-[#E2ECF5] md:hidden">
            {loading && !directory ? (
              Array.from({ length: 6 }).map((_, idx) => (
                <div key={idx} className="animate-pulse space-y-2.5 bg-white p-4">
                  <div className="h-4 w-3/4 rounded bg-[#E2ECF5]" />
                  <div className="h-3 w-1/2 rounded bg-[#E2ECF5]" />
                  <div className="flex gap-2 pt-1">
                    <div className="h-9 w-28 rounded bg-[#E2ECF5]" />
                    <div className="h-9 w-20 rounded bg-[#E2ECF5]" />
                  </div>
                </div>
              ))
            ) : paginatedItems.length === 0 ? (
              <div className="px-4 py-12 text-center">
                <p className="text-sm font-semibold text-[#153B66]">
                  ยังไม่มีข้อมูลงบการเงินที่ตรงกับเงื่อนไขในปี พ.ศ. {selectedYear ?? ''}
                </p>
                <p className="mt-1 text-xs text-[#64748B]">
                  {yearItems.length === 0
                    ? 'เมื่อมีการเพิ่มไฟล์งบการเงินลงในโฟลเดอร์ปีนี้บน OneDrive ระบบจะแสดงผลให้อัตโนมัติแบบเรียลไทม์'
                    : 'ลองปรับคำค้นหา อำเภอ หรือคลิกการ์ดสรุปด้านบนเพื่อแสดงข้อมูลทั้งหมด'}
                </p>
              </div>
            ) : (
              paginatedItems.map((item, idx) => {
                const rowNumber =
                  pageSize === 0 ? idx + 1 : (currentPage - 1) * pageSize + idx + 1;
                const hasViews = item.views > 0;
                const versionTag = encodeURIComponent(
                  item.eTag || item.lastModifiedDateTime || '1',
                );

                return (
                  <div
                    key={item.id}
                    className="space-y-2.5 odd:bg-white even:bg-[#F7FAFE] p-3.5"
                  >
                    <div className="flex items-start justify-between gap-2">
                      <div className="min-w-0 flex-1">
                        <div className="text-sm font-semibold leading-snug text-[#1F2937]">
                          <span className="mr-1.5 font-mono text-xs text-[#64748B] tabular-nums">
                            {rowNumber}.
                          </span>
                          {item.cleanName}
                        </div>
                        <div className="mt-1 flex flex-wrap items-center gap-x-2 gap-y-0.5 text-xs text-[#64748B]">
                          <span
                            className={`font-semibold ${
                              item.category === 'coop' ? 'text-[#087CC1]' : 'text-[#16A085]'
                            }`}
                          >
                            {item.categoryLabel}
                          </span>
                          <span aria-hidden="true">·</span>
                          <span>อ.{item.district}</span>
                          <span aria-hidden="true">·</span>
                          <span className="font-mono tabular-nums">
                            {formatFileSizeMB(item.sizeBytes)}
                          </span>
                          <span aria-hidden="true">·</span>
                          <span className="tabular-nums">
                            {formatThaiDate(item.lastModifiedDateTime)}
                          </span>
                        </div>
                      </div>
                    </div>

                    <div className="flex flex-wrap items-center justify-between gap-2 pt-0.5">
                      <div className="flex flex-wrap items-center gap-2">
                        <button
                          type="button"
                          onClick={() => void handleOpenDocument(item)}
                          className="inline-flex min-h-[38px] items-center gap-1.5 rounded-lg bg-[#153B66] px-3 py-1.5 text-xs font-semibold text-white shadow-xs transition-colors hover:bg-[#102D4D] whitespace-nowrap cursor-pointer"
                        >
                          <Eye className="h-3.5 w-3.5" />
                          <span>ดู</span>
                        </button>

                        <button
                          type="button"
                          onClick={() => setCamelsItemId(item.id)}
                          className={`inline-flex min-h-[38px] items-center gap-1.5 rounded-lg border px-2.5 py-1.5 text-xs font-semibold transition-colors whitespace-nowrap cursor-pointer ${
                            item.hasCachedCamels
                              ? 'border-[#7657D5] bg-[#7657D5] text-white shadow-xs hover:bg-[#6445C7]'
                              : 'border-[#7657D5]/35 bg-[#F4F1FD] text-[#5F41BE] hover:border-[#7657D5] hover:bg-[#7657D5] hover:text-white'
                          }`}
                        >
                          <Calculator className="h-3.5 w-3.5 shrink-0" />
                          <span>วิเคราะห์การเงิน</span>
                        </button>

                        {item.fileType === 'pdf' ? (
                          <a
                            href={`/api/items/${encodeURIComponent(item.id)}/content?download=1&v=${versionTag}`}
                            title="ดาวน์โหลดไฟล์ PDF"
                            aria-label={`ดาวน์โหลดไฟล์ PDF ของ ${item.cleanName}`}
                            className="inline-flex h-[38px] w-[38px] items-center justify-center rounded-lg border border-[#B8DDF6] bg-[#E2F3FF]/65 text-[#087CC1] transition-colors hover:border-[#087CC1] hover:bg-[#087CC1] hover:text-white shrink-0"
                          >
                            <Download className="h-4 w-4" />
                          </a>
                        ) : (
                          <a
                            href={item.webUrl}
                            target="_blank"
                            rel="noopener noreferrer"
                            title="เปิดโฟลเดอร์ภาพใน OneDrive"
                            aria-label={`เปิดเอกสารภาพของ ${item.cleanName} ใน OneDrive`}
                            className="inline-flex h-[38px] w-[38px] items-center justify-center rounded-lg border border-[#B8DDF6] bg-[#E2F3FF]/65 text-[#087CC1] transition-colors hover:border-[#087CC1] hover:bg-[#087CC1] hover:text-white shrink-0"
                          >
                            <ExternalLink className="h-4 w-4" />
                          </a>
                        )}
                      </div>

                      <span
                        className={`font-mono text-xs tabular-nums whitespace-nowrap ${
                          hasViews ? 'font-semibold text-[#16A085]' : 'text-[#94A3B8]'
                        }`}
                      >
                        {item.views.toLocaleString('th-TH')} วิว
                      </span>
                    </div>
                  </div>
                );
              })
            )}
          </div>

          {/* Data Table (Tablets, Laptops & Desktops >= 768px) */}
          <div className="hidden overflow-x-auto md:block">
            <table className="w-full min-w-[920px] border-collapse text-left text-sm">
              <thead>
                <tr className="border-b border-[#102D4D] bg-[#153B66] text-xs font-semibold text-white">
                  <th className="w-12 px-4 py-3.5 text-center">ลำดับ</th>
                  <th className="px-4 py-3.5">ชื่อสหกรณ์ / กลุ่มเกษตรกร</th>
                  <th className="w-40 px-3 py-3.5 text-center">วิเคราะห์การเงิน</th>
                  <th className="w-28 px-3 py-3.5 text-center">ประเภท</th>
                  <th className="w-32 px-3 py-3.5">อำเภอ</th>
                  <th className="w-24 px-3 py-3.5 text-right">ขนาด</th>
                  <th className="w-32 px-3 py-3.5">วันที่อัปเดต</th>
                  <th className="w-48 px-4 py-3.5 text-right">เอกสาร &amp; ยอดดู</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-[#E2ECF5]">
                {loading && !directory ? (
                  Array.from({ length: 8 }).map((_, idx) => (
                    <tr key={idx} className="animate-pulse bg-white">
                      <td className="px-4 py-3.5">
                        <div className="mx-auto h-4 w-6 rounded bg-[#E2ECF5]" />
                      </td>
                      <td className="px-4 py-3.5">
                        <div className="h-4 w-64 rounded bg-[#E2ECF5]" />
                      </td>
                      <td className="px-3 py-3.5">
                        <div className="mx-auto h-7 w-28 rounded bg-[#E2ECF5]" />
                      </td>
                      <td className="px-3 py-3.5">
                        <div className="mx-auto h-4 w-16 rounded bg-[#E2ECF5]" />
                      </td>
                      <td className="px-3 py-3.5">
                        <div className="h-4 w-20 rounded bg-[#E2ECF5]" />
                      </td>
                      <td className="px-3 py-3.5">
                        <div className="ml-auto h-4 w-14 rounded bg-[#E2ECF5]" />
                      </td>
                      <td className="px-3 py-3.5">
                        <div className="h-4 w-20 rounded bg-[#E2ECF5]" />
                      </td>
                      <td className="px-4 py-3.5">
                        <div className="ml-auto h-7 w-32 rounded bg-[#E2ECF5]" />
                      </td>
                    </tr>
                  ))
                ) : paginatedItems.length === 0 ? (
                  <tr>
                    <td colSpan={8} className="px-6 py-14 text-center">
                      <p className="text-sm font-semibold text-[#153B66]">
                        ยังไม่มีข้อมูลงบการเงินที่ตรงกับเงื่อนไขในปี พ.ศ. {selectedYear ?? ''}
                      </p>
                      <p className="mt-1 text-xs text-[#64748B]">
                        {yearItems.length === 0
                          ? 'เมื่อมีการเพิ่มไฟล์งบการเงินลงในโฟลเดอร์ปีนี้บน OneDrive ระบบจะแสดงผลให้อัตโนมัติแบบเรียลไทม์'
                          : 'ลองปรับคำค้นหา อำเภอ หรือคลิกการ์ดสรุปด้านบนเพื่อแสดงข้อมูลทั้งหมด'}
                      </p>
                    </td>
                  </tr>
                ) : (
                  paginatedItems.map((item, idx) => {
                    const rowNumber =
                      pageSize === 0 ? idx + 1 : (currentPage - 1) * pageSize + idx + 1;
                    const hasViews = item.views > 0;

                    return (
                      <tr
                        key={item.id}
                        className="odd:bg-white even:bg-[#F7FAFE] transition-colors duration-150 hover:bg-[#E2F3FF]/55"
                      >
                        <td className="px-4 py-3 text-center font-mono text-xs text-[#64748B] tabular-nums">
                          {rowNumber}
                        </td>

                        <td className="px-4 py-3 font-medium text-[#1F2937]">
                          <div className="max-w-md truncate" title={item.cleanName}>
                            {item.cleanName}
                          </div>
                        </td>

                        {/* Financial CAMELS Analysis Button Column right after Cooperative Name */}
                        <td className="px-3 py-2.5 text-center">
                          <button
                            type="button"
                            onClick={() => setCamelsItemId(item.id)}
                            className={`group/camels inline-flex items-center gap-1.5 rounded-lg border px-2.5 py-1.5 text-xs font-semibold transition-all duration-150 whitespace-nowrap shrink-0 cursor-pointer ${
                              item.hasCachedCamels
                                ? 'border-[#7657D5] bg-[#7657D5] text-white shadow-xs hover:bg-[#6445C7]'
                                : 'border-[#7657D5]/35 bg-[#F4F1FD] text-[#5F41BE] hover:border-[#7657D5] hover:bg-[#7657D5] hover:text-white'
                            }`}
                          >
                            <Calculator
                              className={`h-3.5 w-3.5 shrink-0 transition-colors duration-150 ${
                                item.hasCachedCamels
                                  ? 'text-white'
                                  : 'text-[#7657D5] group-hover/camels:text-white'
                              }`}
                            />
                            <span>วิเคราะห์การเงิน</span>
                          </button>
                        </td>

                        {/* Category Column (Centered) */}
                        <td className="px-3 py-3 text-center">
                          <span
                            className={`text-xs font-semibold whitespace-nowrap ${
                              item.category === 'coop' ? 'text-[#087CC1]' : 'text-[#16A085]'
                            }`}
                          >
                            {item.categoryLabel}
                          </span>
                        </td>

                        {/* District Column */}
                        <td className="px-3 py-3 text-xs font-medium text-[#1F2937] whitespace-nowrap">
                          {item.district}
                        </td>

                        {/* Size Column (Right-aligned MB) */}
                        <td className="px-3 py-3 text-right font-mono text-xs text-[#64748B] tabular-nums whitespace-nowrap">
                          {formatFileSizeMB(item.sizeBytes)}
                        </td>

                        {/* Updated Date (Exact OneDrive lastModifiedDateTime) */}
                        <td className="px-3 py-3 text-xs text-[#1F2937] tabular-nums whitespace-nowrap">
                          {formatThaiDate(item.lastModifiedDateTime)}
                        </td>

                        {/* Compact Action Cluster: View Button + View Count + Download Icon */}
                        <td className="px-4 py-2.5 text-right">
                          <div className="inline-flex items-center justify-end gap-2">
                            <button
                              type="button"
                              onClick={() => void handleOpenDocument(item)}
                              className="inline-flex items-center gap-1.5 rounded-lg bg-[#153B66] px-3 py-1.5 text-xs font-semibold text-white shadow-xs transition-colors duration-150 hover:bg-[#102D4D] whitespace-nowrap shrink-0 cursor-pointer"
                            >
                              <Eye className="h-3.5 w-3.5" />
                              <span>ดู</span>
                            </button>

                            <span
                              className={`min-w-[3.75rem] text-right font-mono text-xs tabular-nums whitespace-nowrap ${
                                hasViews
                                  ? 'font-semibold text-[#16A085]'
                                  : 'text-[#94A3B8]'
                              }`}
                              title="จำนวนครั้งที่เปิดดูเอกสาร"
                            >
                              {item.views.toLocaleString('th-TH')} วิว
                            </span>

                            {item.fileType === 'pdf' ? (
                              <a
                                href={`/api/items/${encodeURIComponent(item.id)}/content?download=1&v=${encodeURIComponent(item.eTag || item.lastModifiedDateTime || '1')}`}
                                title="ดาวน์โหลดไฟล์ PDF"
                                aria-label={`ดาวน์โหลดไฟล์ PDF ของ ${item.cleanName}`}
                                className="inline-flex h-8 w-8 items-center justify-center rounded-lg border border-[#B8DDF6] bg-[#E2F3FF]/65 text-[#087CC1] transition-colors duration-150 hover:border-[#087CC1] hover:bg-[#087CC1] hover:text-white shrink-0"
                              >
                                <Download className="h-3.5 w-3.5" />
                              </a>
                            ) : (
                              <a
                                href={item.webUrl}
                                target="_blank"
                                rel="noopener noreferrer"
                                title="เปิดโฟลเดอร์ภาพใน OneDrive"
                                aria-label={`เปิดเอกสารภาพของ ${item.cleanName} ใน OneDrive`}
                                className="inline-flex h-8 w-8 items-center justify-center rounded-lg border border-[#B8DDF6] bg-[#E2F3FF]/65 text-[#087CC1] transition-colors duration-150 hover:border-[#087CC1] hover:bg-[#087CC1] hover:text-white shrink-0"
                              >
                                <ExternalLink className="h-3.5 w-3.5" />
                              </a>
                            )}
                          </div>
                        </td>
                      </tr>
                    );
                  })
                )}
              </tbody>
            </table>
          </div>

          {/* Pagination Bar */}
          {pageSize !== 0 && totalPages > 1 && (
            <div className="flex flex-wrap items-center justify-between gap-3 border-t border-[#D8E4EF] bg-[#F8FBFF] px-4 py-3 text-xs text-[#64748B]">
              <div className="tabular-nums">
                หน้า {currentPage} จาก {totalPages} (แสดง {paginatedItems.length} จาก{' '}
                {filteredItems.length.toLocaleString('th-TH')} รายการ)
              </div>
              <div className="flex items-center gap-1.5">
                <button
                  type="button"
                  disabled={currentPage <= 1}
                  onClick={() => setCurrentPage((p) => Math.max(1, p - 1))}
                  className="inline-flex items-center gap-1 rounded-lg border border-[#D8E4EF] bg-white px-2.5 py-1.5 font-medium text-[#153B66] transition-colors duration-150 hover:border-[#087CC1] hover:bg-[#E2F3FF]/45 disabled:opacity-40 cursor-pointer"
                >
                  <ChevronLeft className="h-3.5 w-3.5" />
                  <span>ก่อนหน้า</span>
                </button>
                <button
                  type="button"
                  disabled={currentPage >= totalPages}
                  onClick={() => setCurrentPage((p) => Math.min(totalPages, p + 1))}
                  className="inline-flex items-center gap-1 rounded-lg border border-[#D8E4EF] bg-white px-2.5 py-1.5 font-medium text-[#153B66] transition-colors duration-150 hover:border-[#087CC1] hover:bg-[#E2F3FF]/45 disabled:opacity-40 cursor-pointer"
                >
                  <span>ถัดไป</span>
                  <ChevronRight className="h-3.5 w-3.5" />
                </button>
              </div>
            </div>
          )}
        </section>

        {/* CAMELS Methodology Reference Strip */}
        <section
          id="camels-guide"
          className="rounded-xl border border-[#D8E4EF] bg-white p-5 shadow-sm"
        >
          <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
            <div>
              <h2 className="text-base font-bold text-[#153B66]">
                เกณฑ์การคำนวณอัตราส่วนทางการเงินสหกรณ์ (CAMELS)
              </h2>
              <p className="text-xs text-[#64748B]">
                กดปุ่ม &ldquo;วิเคราะห์การเงิน&rdquo; หลังชื่อสหกรณ์/กลุ่มเกษตรกรในตาราง เพื่อดึงข้อมูลจากไฟล์งบการเงินและคำนวณอัตราส่วนอัตโนมัติ
              </p>
            </div>
          </div>

          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-5">
            {[
              {
                name: 'D/E Ratio',
                formula: 'หนี้สินรวม ÷ ทุนของสหกรณ์',
                benchmark: 'เกณฑ์ดี ≤ 1.50 เท่า',
              },
              {
                name: 'ทุนสำรองต่อสินทรัพย์',
                formula: '(ทุนสำรอง ÷ สินทรัพย์รวม) × 100',
                benchmark: 'เกณฑ์ดี ≥ 10.00%',
              },
              {
                name: 'ROE (ผลตอบแทนต่อทุน)',
                formula: '(กำไรสุทธิ ÷ ทุนของสหกรณ์) × 100',
                benchmark: 'เกณฑ์ดี ≥ 8.00%',
              },
              {
                name: 'ROA (ผลตอบแทนต่อสินทรัพย์)',
                formula: '(กำไรสุทธิ ÷ สินทรัพย์รวม) × 100',
                benchmark: 'เกณฑ์ดี ≥ 3.00%',
              },
              {
                name: 'Current Ratio',
                formula: 'สินทรัพย์หมุนเวียน ÷ หนี้สินหมุนเวียน',
                benchmark: 'เกณฑ์ดี ≥ 1.50 เท่า',
              },
            ].map((item) => (
              <div
                key={item.name}
                className="rounded-lg border border-[#D8E4EF] bg-[#F8FBFF] px-3.5 py-3 transition-colors duration-200 hover:border-[#087CC1]/50 hover:bg-[#E2F3FF]/35"
              >
                <div className="text-xs font-bold text-[#153B66]">{item.name}</div>
                <div className="mt-1 text-[11px] text-[#64748B]">{item.formula}</div>
                <div className="mt-1 text-[11px] font-semibold text-[#16A085]">
                  {item.benchmark}
                </div>
              </div>
            ))}
          </div>
        </section>
      </main>

      <footer className="mt-8 border-t border-[#D8E4EF] bg-white py-5 text-center text-xs text-[#64748B]">
        ระบบเผยแพร่งบการเงินสหกรณ์และกลุ่มเกษตรกร · ข้อมูลเชื่อมตรงจากคลังเอกสาร OneDrive
      </footer>

      {/* Document PDF/Image Viewer Modal */}
      <DocumentViewerModal
        item={viewingItem}
        onClose={() => setViewingItemId(null)}
        onOpenCamels={(item) => setCamelsItemId(item.id)}
      />

      {/* CAMELS Financial Calculator & AI Analysis Modal */}
      <CamelsModal
        item={camelsItem}
        onClose={() => setCamelsItemId(null)}
        onViewDocument={(item) => void handleOpenDocument(item)}
      />
    </div>
  );
}
