import { useEffect, useMemo, useRef, useState } from 'react';
import {
  Activity,
  BarChart3,
  ChevronDown,
  CloudRain,
  Download,
  GitCompare,
  Layers,
  MapPin,
  Plus,
  Radar,
} from 'lucide-react';
import CalendarDropdown from '../dashboard/CalendarDropdown';
import { boundaryTag, clockIn, useTimeZone } from '../dashboard/timeZone';
import type { Uploaded } from '../dashboard/useBackend';
import { formatDay, type ArchiveCatalog, type ArchiveDaySummary } from '../data';
import AccumulationAnalysis from './AccumulationAnalysis';
import AlgorithmComparison from './AlgorithmComparison';
import RainfallControls from './RainfallControls';
import RainfallDistribution from './RainfallDistribution';
import RainfallInsights from './RainfallInsights';
import RainfallMap from './RainfallMap';
import RainfallTimeSeries from './RainfallTimeSeries';
import RegionalRainfall from './RegionalRainfall';
import {
  exportAccumulationPng,
  exportGateLevelCsv,
  exportMetadataJson,
  exportRainRatePng,
  exportSummaryJson,
  exportTimeSeriesCsv,
} from './rainfallExport';
import {
  DEFAULT_RAINFALL_CONFIG,
  type AccumulationResponse,
  type RainfallConfig,
  type RainfallEstimateResponse,
  type RainfallMetadataResponse,
  type RainView,
  type RegionalAnalysisResponse,
  type RegionSpec,
  type TimeSeriesResponse,
} from './rainfallTypes';

type Props = {
  archiveDays: ArchiveDaySummary[];
  uploads: Uploaded[];
  service: boolean;
  onOpenLibrary: () => void;
  onOpenMethods: () => void;
};

const TABS: { id: RainView; label: string; icon: typeof Radar }[] = [
  { id: 'ppi', label: 'Rain Rate PPI', icon: Radar },
  { id: 'compare', label: 'Compare', icon: GitCompare },
  { id: 'distribution', label: 'Distribution & Phase QC', icon: BarChart3 },
  { id: 'timeseries', label: 'Time Series', icon: Activity },
  { id: 'accumulation', label: 'Accumulation', icon: CloudRain },
  { id: 'region', label: 'Regional', icon: MapPin },
];

export default function RainfallAnalysis({ archiveDays, service, onOpenLibrary, onOpenMethods }: Props) {
  const tz = useTimeZone();
  const [selectedDate, setSelectedDate] = useState<string>('');
  const [catalog, setCatalog] = useState<ArchiveCatalog | null>(null);
  const [metadata, setMetadata] = useState<RainfallMetadataResponse | null>(null);
  const [config, setConfig] = useState<RainfallConfig>(DEFAULT_RAINFALL_CONFIG);
  const [view, setView] = useState<RainView>('ppi');
  const [sweep, setSweep] = useState(0);
  const [volumeIndex, setVolumeIndex] = useState(0);
  const [startIndex, setStartIndex] = useState(0);
  const [endIndex, setEndIndex] = useState(0);
  const [windowPreset, setWindowPreset] = useState('3h');
  const [maxGapMinutes, setMaxGapMinutes] = useState(15);
  const [displayMin, setDisplayMin] = useState(0);
  const [displayMax, setDisplayMax] = useState(60);

  const [estimate, setEstimate] = useState<RainfallEstimateResponse | null>(null);
  const [estLoading, setEstLoading] = useState(false);
  const [estError, setEstError] = useState('');

  const [timeseries, setTimeseries] = useState<TimeSeriesResponse | null>(null);
  const [tsLoading, setTsLoading] = useState(false);
  const [tsError, setTsError] = useState('');

  const [accumulation, setAccumulation] = useState<AccumulationResponse | null>(null);
  const [accLoading, setAccLoading] = useState(false);
  const [accError, setAccError] = useState('');

  const [regionA, setRegionA] = useState<RegionSpec>({
    kind: 'sector',
    az_min: 110,
    az_max: 165,
    range_min_km: 30,
    range_max_km: 110,
  });
  const [regionB, setRegionB] = useState<RegionSpec>({
    kind: 'sector',
    az_min: 220,
    az_max: 275,
    range_min_km: 20,
    range_max_km: 95,
  });
  const [compareRegions, setCompareRegions] = useState(true);
  const [regional, setRegional] = useState<RegionalAnalysisResponse | null>(null);
  const [regLoading, setRegLoading] = useState(false);
  const [regError, setRegError] = useState('');

  const [exportBusy, setExportBusy] = useState(false);
  const rateCanvasRef = useRef<HTMLCanvasElement>(null);
  const accumCanvasRef = useRef<HTMLCanvasElement>(null);
  const exportMenuRef = useRef<HTMLDetailsElement>(null);

  // Pick newest archive day once loaded
  useEffect(() => {
    if (!selectedDate && archiveDays.length) {
      setSelectedDate(archiveDays[archiveDays.length - 1].date);
    }
  }, [archiveDays, selectedDate]);

  // Fetch metadata schema & presets
  useEffect(() => {
    if (!service) return;
    fetch(`/api/analysis/rainfall/metadata?tz=${tz}`)
      .then((r) => (r.ok ? r.json() : null))
      .then((res) => {
        if (res) setMetadata(res);
      })
      .catch(() => undefined);
  }, [service, tz]);

  // Load selected archive day catalog cleanly
  useEffect(() => {
    if (!selectedDate) return;
    const ctrl = new AbortController();
    fetch(`/api/archive/${selectedDate}?tz=${tz}`, { signal: ctrl.signal })
      .then((r) => (r.ok ? r.json() : Promise.reject(new Error('Could not load archive catalog'))))
      .then((cat: ArchiveCatalog) => {
        setCatalog(cat);
        setTimeseries(null);
        setAccumulation(null);
        setRegional(null);
        const busiest = cat.volumes.reduce(
          (best, v, i) =>
            (v.stats.area_35_km2 ?? 0) > (cat.volumes[best]?.stats.area_35_km2 ?? -1) ? i : best,
          0,
        );
        const idx = cat.volumes.length ? busiest : 0;
        setVolumeIndex(idx);
        setEndIndex(idx);
        setStartIndex(Math.max(0, idx - 18)); // ~3h around active volume by default
        setWindowPreset('3h');
      })
      .catch(() => undefined);
    return () => ctrl.abort();
  }, [selectedDate, tz]);

  const applyWindowPreset = (preset: string) => {
    setWindowPreset(preset);
    if (!catalog?.volumes.length) return;
    if (preset === '24h') {
      setStartIndex(0);
      setEndIndex(catalog.volumes.length - 1);
      return;
    }
    if (preset === 'custom') return;
    const hours = Number(preset.replace('h', '')) || 3;
    const endMs = new Date(catalog.volumes[volumeIndex]?.start ?? catalog.volumes.at(-1)!.start).getTime();
    const targetStartMs = endMs - hours * 3600 * 1000;
    const sIdx = catalog.volumes.findIndex((v) => new Date(v.start).getTime() >= targetStartMs);
    setStartIndex(sIdx >= 0 ? Math.min(sIdx, Math.max(0, volumeIndex - 1)) : 0);
    setEndIndex(volumeIndex);
  };

  // Single-volume estimate (drives PPI + summary cards)
  useEffect(() => {
    if (!selectedDate || !catalog) return;
    const ctrl = new AbortController();
    setEstLoading(true);
    setEstError('');
    fetch('/api/analysis/rainfall/estimate', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      signal: ctrl.signal,
      body: JSON.stringify({
        date: selectedDate,
        volume_index: volumeIndex,
        sweep,
        tz,
        config,
      }),
    })
      .then(async (r) => {
        if (!r.ok) throw new Error((await r.json().catch(() => ({}))).detail || 'Rainfall estimation failed');
        return r.json();
      })
      .then((res: RainfallEstimateResponse) => setEstimate(res))
      .catch((e) => {
        if (e.name !== 'AbortError') setEstError(e instanceof Error ? e.message : String(e));
      })
      .finally(() => setEstLoading(false));
    return () => ctrl.abort();
  }, [selectedDate, catalog, volumeIndex, sweep, tz, config]);

  // Lazy temporal time-series computation when Time Series view active
  useEffect(() => {
    if (view !== 'timeseries' || !selectedDate || !catalog) return;
    const ctrl = new AbortController();
    setTsLoading(true);
    setTsError('');
    fetch('/api/analysis/rainfall/timeseries', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      signal: ctrl.signal,
      body: JSON.stringify({
        date: selectedDate,
        sweep,
        start_index: startIndex,
        end_index: Math.max(startIndex, endIndex),
        tz,
        config,
      }),
    })
      .then(async (r) => {
        if (!r.ok) throw new Error((await r.json().catch(() => ({}))).detail || 'Time series failed');
        return r.json();
      })
      .then((res: TimeSeriesResponse) => setTimeseries(res))
      .catch((e) => {
        if (e.name !== 'AbortError') setTsError(e instanceof Error ? e.message : String(e));
      })
      .finally(() => setTsLoading(false));
    return () => ctrl.abort();
  }, [view, selectedDate, catalog, sweep, startIndex, endIndex, tz, config]);

  // Lazy spatial accumulation computation when Accumulation view active
  useEffect(() => {
    if (view !== 'accumulation' || !selectedDate || !catalog) return;
    if (endIndex <= startIndex) {
      setAccumulation(null);
      setAccError('Select a time interval spanning at least 2 volumes for trapezoidal accumulation.');
      return;
    }
    const ctrl = new AbortController();
    setAccLoading(true);
    setAccError('');
    fetch('/api/analysis/rainfall/accumulation', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      signal: ctrl.signal,
      body: JSON.stringify({
        date: selectedDate,
        sweep,
        start_index: startIndex,
        end_index: endIndex,
        max_gap_minutes: maxGapMinutes,
        tz,
        config,
      }),
    })
      .then(async (r) => {
        if (!r.ok) throw new Error((await r.json().catch(() => ({}))).detail || 'Accumulation failed');
        return r.json();
      })
      .then((res: AccumulationResponse) => setAccumulation(res))
      .catch((e) => {
        if (e.name !== 'AbortError') setAccError(e instanceof Error ? e.message : String(e));
      })
      .finally(() => setAccLoading(false));
    return () => ctrl.abort();
  }, [view, selectedDate, catalog, sweep, startIndex, endIndex, maxGapMinutes, tz, config]);

  // Lazy regional analysis computation when Regional view active
  useEffect(() => {
    if (view !== 'region' || !selectedDate || !catalog) return;
    const ctrl = new AbortController();
    setRegLoading(true);
    setRegError('');
    fetch('/api/analysis/rainfall/region', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      signal: ctrl.signal,
      body: JSON.stringify({
        date: selectedDate,
        sweep,
        volume_index: volumeIndex,
        start_index: startIndex,
        end_index: Math.max(startIndex, endIndex),
        max_gap_minutes: maxGapMinutes,
        region_a: regionA,
        region_b: compareRegions ? regionB : null,
        tz,
        config,
      }),
    })
      .then(async (r) => {
        if (!r.ok) throw new Error((await r.json().catch(() => ({}))).detail || 'Regional analysis failed');
        return r.json();
      })
      .then((res: RegionalAnalysisResponse) => setRegional(res))
      .catch((e) => {
        if (e.name !== 'AbortError') setRegError(e instanceof Error ? e.message : String(e));
      })
      .finally(() => setRegLoading(false));
    return () => ctrl.abort();
  }, [
    view,
    selectedDate,
    catalog,
    sweep,
    volumeIndex,
    startIndex,
    endIndex,
    maxGapMinutes,
    regionA,
    regionB,
    compareRegions,
    tz,
    config,
  ]);

  const activeRangeKm = useMemo(() => {
    const maxR = estimate?.ranges.at(-1) ?? 170;
    return Math.min(maxR, Math.max(10, config.qc.range_max_km));
  }, [estimate, config.qc.range_max_km]);

  async function handleGateCsvExport() {
    if (!selectedDate) return;
    setExportBusy(true);
    exportMenuRef.current?.removeAttribute('open');
    try {
      const r = await fetch('/api/analysis/rainfall/gates', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          date: selectedDate,
          volume_index: volumeIndex,
          sweep,
          tz,
          config,
          include_missing: false,
        }),
      });
      if (!r.ok) throw new Error('Gate export failed');
      const data = await r.json();
      exportGateLevelCsv(data, estimate?.id ?? `rainfall-${selectedDate}`);
    } finally {
      setExportBusy(false);
    }
  }

  async function handleTimeSeriesCsvExport() {
    if (!selectedDate) return;
    exportMenuRef.current?.removeAttribute('open');
    if (timeseries && timeseries.date === selectedDate && timeseries.sweep === sweep) {
      exportTimeSeriesCsv(timeseries, config);
      return;
    }
    setExportBusy(true);
    try {
      const r = await fetch('/api/analysis/rainfall/timeseries', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          date: selectedDate,
          sweep,
          start_index: startIndex,
          end_index: Math.max(startIndex, endIndex),
          tz,
          config,
        }),
      });
      if (r.ok) {
        const res = (await r.json()) as TimeSeriesResponse;
        setTimeseries(res);
        exportTimeSeriesCsv(res, config);
      }
    } finally {
      setExportBusy(false);
    }
  }

  if (!archiveDays.length) {
    return (
      <div className="workspace-empty">
        <Layers size={30} strokeWidth={1.4} />
        <h2>No processed radar archive loaded</h2>
        <p>
          Import a CfRadial .zip archive or folder in Data library to run polarimetric rainfall estimation.
        </p>
        <button type="button" className="btn btn-primary" onClick={onOpenLibrary}>
          <Plus size={16} />
          Open Data library
        </button>
      </div>
    );
  }

  const activeVol = catalog?.volumes[volumeIndex];

  return (
    <>
      <div className="dataset-strip">
        <div className="dataset-icon">
          <CloudRain size={19} />
        </div>
        <div>
          <strong>
            {catalog
              ? `${catalog.site.name} · Mahabaleshwar · ${formatDay(catalog.date)}`
              : `Loading ${selectedDate}…`}
          </strong>
          <span>
            {catalog
              ? `${catalog.volume_count} volumes · ${catalog.fixed_angles[sweep]?.toFixed(1) ?? '0.5'}° sweep · X-band ${catalog.site.frequency_ghz.toFixed(2)} GHz`
              : 'Loading archive catalog…'}
          </span>
        </div>
        {activeVol && catalog && (
          <span className="dataset-time">
            {clockIn(tz, activeVol.start)}
            {boundaryTag(tz, activeVol.start, catalog.date)}
          </span>
        )}
        <div className="dataset-actions">
          <CalendarDropdown
            availableDates={archiveDays.map((d) => d.date)}
            selectedDate={selectedDate}
            onSelectDate={setSelectedDate}
          />
        </div>
      </div>

      <div className="workspace-grid">
        <RainfallControls
          config={config}
          setConfig={(updater) => setConfig((prev) => updater(prev))}
          metadata={metadata}
          catalog={catalog}
          sweep={sweep}
          setSweep={setSweep}
          volumeIndex={volumeIndex}
          setVolumeIndex={setVolumeIndex}
          startIndex={startIndex}
          setStartIndex={setStartIndex}
          endIndex={endIndex}
          setEndIndex={setEndIndex}
          windowPreset={windowPreset}
          onSelectWindowPreset={applyWindowPreset}
          onCustomRange={() => setWindowPreset('custom')}
          maxGapMinutes={maxGapMinutes}
          setMaxGapMinutes={setMaxGapMinutes}
          displayMin={displayMin}
          displayMax={displayMax}
          setDisplayRange={(mn, mx) => {
            setDisplayMin(mn);
            setDisplayMax(mx);
          }}
          view={view}
        />

        <section className="plot-panel" aria-label="Rainfall analysis views">
          <div className="plot-toolbar">
            <div className="view-tabs" role="tablist" aria-label="Rainfall analysis sub-views">
              {TABS.map(({ id, label, icon: Icon }) => (
                <button
                  key={id}
                  type="button"
                  role="tab"
                  aria-selected={view === id}
                  className={view === id ? 'selected' : ''}
                  onClick={() => setView(id)}
                >
                  <Icon size={14} />
                  {label}
                </button>
              ))}
            </div>
            <div className="plot-toolbar-right">
              {estLoading && <span className="rain-loading-tag">Updating…</span>}
              <details className="export-menu" ref={exportMenuRef}>
                <summary className="btn btn-outline">
                  <Download size={15} />
                  {exportBusy ? 'Exporting…' : 'Export'} <ChevronDown size={14} />
                </summary>
                <div>
                  <button
                    type="button"
                    disabled={!estimate || view !== 'ppi'}
                    onClick={() => {
                      exportMenuRef.current?.removeAttribute('open');
                      if (estimate)
                        exportRainRatePng(rateCanvasRef.current, estimate, displayMin, displayMax);
                    }}
                  >
                    1. Rainfall rate PPI (.png)
                  </button>
                  <button
                    type="button"
                    disabled={!accumulation || view !== 'accumulation'}
                    onClick={() => {
                      exportMenuRef.current?.removeAttribute('open');
                      if (accumulation) {
                        const top = accumulation.accumulation.max_mm ?? 0;
                        const mx = [12, 24, 48, 96, 192, 384].find((s) => s >= top * 0.9) ?? 384;
                        exportAccumulationPng(accumCanvasRef.current, accumulation, mx);
                      }
                    }}
                  >
                    2. Accumulation map (.png)
                  </button>
                  <button
                    type="button"
                    disabled={!selectedDate}
                    onClick={() => void handleTimeSeriesCsvExport()}
                  >
                    3. Time-series data (.csv)
                  </button>
                  <button type="button" disabled={!estimate} onClick={() => void handleGateCsvExport()}>
                    4. Gate-level estimates (.csv)
                  </button>
                  <button
                    type="button"
                    disabled={!estimate}
                    onClick={() => {
                      exportMenuRef.current?.removeAttribute('open');
                      exportSummaryJson({ estimate, timeseries, accumulation, regional });
                    }}
                  >
                    5. Scientific summary (.json)
                  </button>
                  <button
                    type="button"
                    disabled={!estimate}
                    onClick={() => {
                      exportMenuRef.current?.removeAttribute('open');
                      if (estimate) exportMetadataJson(estimate);
                    }}
                  >
                    6. Algorithm &amp; QC metadata (.json)
                  </button>
                </div>
              </details>
            </div>
          </div>

          {estError && <div className="rain-warning-banner">{estError}</div>}

          {view === 'ppi' && estimate && (
            <RainfallMap
              data={estimate}
              displayMin={displayMin}
              displayMax={displayMax}
              rangeKm={activeRangeKm}
              rings={true}
              canvasRef={rateCanvasRef}
            />
          )}

          {view === 'compare' && selectedDate && (
            <AlgorithmComparison
              date={selectedDate}
              volumeIndex={volumeIndex}
              sweep={sweep}
              tz={tz}
              configA={config}
              rangeKm={activeRangeKm}
              rings={true}
              displayMin={displayMin}
              displayMax={displayMax}
            />
          )}

          {view === 'distribution' && selectedDate && (
            <RainfallDistribution
              date={selectedDate}
              volumeIndex={volumeIndex}
              sweep={sweep}
              tz={tz}
              config={config}
              regionA={regionA}
            />
          )}

          {view === 'timeseries' && (
            <RainfallTimeSeries
              data={timeseries}
              loading={tsLoading}
              error={tsError}
              volumeIndex={volumeIndex}
              onSelectVolume={(idx) => setVolumeIndex(idx)}
            />
          )}

          {view === 'accumulation' && (
            <AccumulationAnalysis
              data={accumulation}
              loading={accLoading}
              error={accError}
              rangeKm={activeRangeKm}
              rings={true}
              canvasRef={accumCanvasRef}
            />
          )}

          {view === 'region' && (
            <RegionalRainfall
              regionA={regionA}
              setRegionA={setRegionA}
              regionB={regionB}
              setRegionB={setRegionB}
              compareEnabled={compareRegions}
              setCompareEnabled={setCompareRegions}
              data={regional}
              loading={regLoading}
              error={regError}
            />
          )}
        </section>
      </div>

      <RainfallInsights
        estimate={estimate}
        timeseries={timeseries}
        accumulation={accumulation}
        onOpenMethods={onOpenMethods}
      />
    </>
  );
}
