export type RainAlgo = 'zr' | 'kdp' | 'hybrid';
export type NegKdpPolicy = 'mask' | 'zero' | 'abs_experimental';
export type BelowKdpPolicy = 'zero' | 'mask';
export type RainView = 'ppi' | 'compare' | 'distribution' | 'timeseries' | 'accumulation' | 'region';
export type TimeSeriesMetric = 'mean' | 'median' | 'max';

export type IntensityClassSpec = {
  id: string;
  label: string;
  min_mm_hr: number;
  max_mm_hr: number | null;
  color: string;
};

export type RainfallConfig = {
  algorithm: RainAlgo;
  zr: {
    preset: string;
    a: number;
    b: number;
    rain_dbz_min: number;
  };
  kdp: {
    preset: string;
    a: number;
    b: number;
    kdp_rain_min: number;
    neg_kdp_policy: NegKdpPolicy;
    below_kdp_min_policy: BelowKdpPolicy;
    neg_noise_floor: number;
    use_kdp_consistency: boolean;
    kdp_consistency_kdp_min: number;
    kdp_min_dbz_for_high_kdp: number;
  };
  hybrid: {
    kdp_switch: number;
    zdr_min_db: number;
    c1: number;
    c2: number;
    c3: number;
    d1: number;
    d2: number;
    d3: number;
    fallback_to_zr: boolean;
  };
  qc: {
    min_rhohv: number;
    min_sqi: number;
    min_dbz: number;
    kdp_valid_min: number;
    kdp_valid_max: number;
    range_min_km: number;
    range_max_km: number;
    use_rhohv: boolean;
    use_sqi: boolean;
    use_dbz: boolean;
    use_kdp_bounds: boolean;
  };
  attenuation: {
    enabled: boolean;
    phase_qc_enabled: boolean;
    max_phase_jump_deg: number;
    smooth_gates: number;
    phidp_system_offset_deg: number | null;
    gamma_pia_db_per_deg: number;
    beta_pia_db_per_deg: number;
  };
  intensity_classes: IntensityClassSpec[];
};

export type AlgorithmDoc = {
  algorithm: RainAlgo;
  label: string;
  equation: string;
  units: string;
  coefficients: Record<string, number | string | boolean>;
  validity_conditions: string;
  limitations: string;
  calibration_status: string;
  calibration_warning?: string;
  gauge_validated: boolean;
  attenuation_corrected_inputs: boolean;
};

export type RainStats = {
  mean_mm_hr: number | null;
  median_mm_hr: number | null;
  max_mm_hr: number | null;
  min_mm_hr: number | null;
  p50_mm_hr: number | null;
  p75_mm_hr: number | null;
  p90_mm_hr: number | null;
  p95_mm_hr: number | null;
  p99_mm_hr: number | null;
  zero_rain_pct: number | null;
  raining_mean_mm_hr: number | null;
};

export type QcStats = {
  total_gates: number;
  valid_gates: number;
  raining_gates: number;
  zero_rain_gates: number;
  rejected_gates: number;
  missing_gates: number;
  valid_pct_of_observed: number | null;
  valid_pct_of_total: number | null;
  rejection_breakdown: {
    outside_range: number;
    low_rhohv: number;
    low_sqi: number;
    below_min_dbz: number;
    kdp_out_of_bounds: number;
    phase_jump: number;
    algorithm_policy_rejected: number;
  };
};

export type IntensityCategoryStat = IntensityClassSpec & {
  gate_count: number;
  pct_valid: number | null;
  area_km2: number | null;
};

export type AttenuationDiagnostics = {
  phidp_available: boolean;
  phase_qc_applied: boolean;
  attenuation_correction_applied: boolean;
  system_phidp_baseline_deg: number | null;
  baseline_source: string;
  phase_jump_gates: number;
  max_delta_phidp_deg: number | null;
  mean_delta_phidp_deg: number | null;
  max_pia_ah_db: number | null;
  gamma_pia_db_per_deg: number;
  beta_pia_db_per_deg: number;
  methodology: string;
  limitations: string;
};

export type RainfallEstimateResponse = {
  id: string;
  name: string;
  timestamp: string;
  timestamp_utc: string;
  timezone: 'UTC' | 'IST';
  site_name: string;
  latitude: number;
  longitude: number;
  altitude_m: number;
  frequency_ghz: number;
  elevation: number;
  sweep: number;
  synthetic: boolean;
  field: string;
  units: string;
  azimuths: number[];
  ranges: number[];
  values: (number | null)[][];
  qc_status: number[][];
  gate_layers: {
    dbz: (number | null)[][] | null;
    dbz_corr: (number | null)[][] | null;
    zdr: (number | null)[][] | null;
    kdp: (number | null)[][] | null;
    phidp: (number | null)[][] | null;
    rhohv: (number | null)[][] | null;
    sqi: (number | null)[][] | null;
  };
  processing: {
    version: string;
    native_shape: [number, number];
    display_shape: [number, number];
    ray_stride: number;
    gate_stride: number;
    stats_computed_on: string;
  };
  algorithm: AlgorithmDoc;
  config: RainfallConfig;
  statistics: RainStats;
  qc: QcStats;
  branch_counts: Record<string, number>;
  intensity_distribution: IntensityCategoryStat[];
  attenuation: AttenuationDiagnostics;
  source_vars: Record<string, string>;
};

export type CompareResponse = {
  name: string;
  timestamp: string;
  timezone: 'UTC' | 'IST';
  latitude: number;
  longitude: number;
  elevation: number;
  sweep: number;
  synthetic: boolean;
  azimuths: number[];
  ranges: number[];
  identical_geometry: boolean;
  difference_definition: string;
  units: string;
  estimate_a: {
    algorithm: AlgorithmDoc;
    statistics: RainStats;
    qc: QcStats;
    attenuation: AttenuationDiagnostics;
    values: (number | null)[][];
  };
  estimate_b: {
    algorithm: AlgorithmDoc;
    statistics: RainStats;
    qc: QcStats;
    attenuation: AttenuationDiagnostics;
    values: (number | null)[][];
  };
  difference: {
    values: (number | null)[][];
    statistics: {
      common_valid_gates: number;
      mean_diff_mm_hr: number | null;
      median_diff_mm_hr: number | null;
      rmse_mm_hr: number | null;
      mae_mm_hr: number | null;
      min_diff_mm_hr: number | null;
      max_diff_mm_hr: number | null;
    };
  };
};

export type DistributionResponse = {
  subset: {
    mode: string;
    range_min_km?: number;
    range_max_km?: number;
    region?: RegionSummary;
  };
  algorithm: AlgorithmDoc;
  statistics: RainStats;
  counts: {
    subset_total_gates: number;
    valid_gates: number;
    zero_rain_valid_gates: number;
    raining_valid_gates: number;
    rejected_gates: number;
    missing_gates: number;
  };
  histogram: {
    label: string;
    min_mm_hr: number;
    max_mm_hr: number | null;
    count: number;
    pct_valid: number;
  }[];
  intensity_distribution: IntensityCategoryStat[];
};

export type PhaseProfileResponse = {
  timestamp: string;
  timezone: 'UTC' | 'IST';
  elevation_deg: number;
  sweep: number;
  azimuth_deg: number;
  selection_reason: string;
  diagnostics: AttenuationDiagnostics;
  ranges_km: number[];
  dbz: (number | null)[] | null;
  dbz_corr: (number | null)[] | null;
  zdr: (number | null)[] | null;
  kdp: (number | null)[] | null;
  phidp_raw: (number | null)[] | null;
  phidp_smooth: (number | null)[] | null;
  delta_phidp: (number | null)[] | null;
  rhohv: (number | null)[] | null;
  sqi: (number | null)[] | null;
  phase_jump_flags: boolean[];
};

export type SeriesMethodStat = {
  mean: number | null;
  median: number | null;
  max: number | null;
  valid_gates: number;
  valid_pct: number | null;
};

export type TimeSeriesPoint = {
  volume_index: number;
  volume_name: string;
  timestamp: string;
  timestamp_utc: string;
  azimuth_coverage_pct: number;
  zr: SeriesMethodStat;
  kdp: SeriesMethodStat | null;
  hybrid: SeriesMethodStat | null;
  categories: Record<string, number | null>;
};

export type TimeSeriesResponse = {
  date: string;
  timezone: 'UTC' | 'IST';
  sweep: number;
  elevation_deg: number;
  start: string;
  end: string;
  volume_count: number;
  span_hours: number;
  region: RegionSummary | null;
  active_algorithm: AlgorithmDoc;
  gauge_validated: boolean;
  series: TimeSeriesPoint[];
};

export type AccumulationResponse = {
  id: string;
  name: string;
  timestamp: string;
  start: string;
  end: string;
  timezone: 'UTC' | 'IST';
  site_name: string;
  latitude: number;
  longitude: number;
  elevation: number;
  sweep: number;
  synthetic: boolean;
  field: string;
  units: string;
  azimuths: number[];
  ranges: number[];
  values: (number | null)[][];
  algorithm: AlgorithmDoc;
  accumulation: {
    method: string;
    units: string;
    volume_count: number;
    start_index: number;
    end_index: number;
    valid_intervals: number;
    total_intervals: number;
    period_hours: number;
    covered_interval_hours: number;
    temporal_coverage_fraction: number;
    sufficient_coverage: boolean;
    coverage_warning: string | null;
    max_gap_minutes: number;
    excluded_gaps: {
      start_index: number;
      end_index: number;
      start: string;
      end: string;
      minutes: number;
    }[];
    covered_gates: number;
    nonzero_gates: number;
    covered_area_km2: number;
    accum_ge_0_1mm_area_km2: number;
    mean_mm: number | null;
    area_weighted_mean_mm: number | null;
    median_mm: number | null;
    max_mm: number | null;
    p90_mm: number | null;
    p95_mm: number | null;
  };
  gauge_validated: boolean;
};

export type RegionSpec =
  | {
      kind: 'sector';
      az_min: number;
      az_max: number;
      range_min_km: number;
      range_max_km: number;
    }
  | {
      kind: 'bbox';
      lat_min: number;
      lat_max: number;
      lon_min: number;
      lon_max: number;
    };

export type RegionSummary = RegionSpec & {
  gate_count: number;
  beam_height_min_km: number | null;
  beam_height_median_km: number | null;
  beam_height_max_km: number | null;
  sampling_note: string;
};

export type RegionalSingleResult = {
  region: RegionSummary;
  snapshot: {
    volume_index: number;
    timestamp: string;
    statistics: RainStats;
    valid_gate_count: number;
    valid_gate_pct: number | null;
    intensity_distribution: IntensityCategoryStat[];
  };
  accumulation: {
    mean_mm: number | null;
    median_mm: number | null;
    max_mm: number | null;
    covered_gates: number;
    excluded_gaps: number;
    units: string;
  };
  timeseries: {
    volume_index: number;
    timestamp: string;
    mean_mm_hr: number | null;
    median_mm_hr: number | null;
    max_mm_hr: number | null;
    valid_pct: number | null;
  }[];
};

export type RegionalAnalysisResponse = {
  date: string;
  timezone: 'UTC' | 'IST';
  sweep: number;
  elevation_deg: number;
  start: string;
  end: string;
  volume_count: number;
  algorithm: AlgorithmDoc;
  gauge_validated: boolean;
  region_a: RegionalSingleResult;
  region_b: RegionalSingleResult | null;
};

export type RainfallMetadataResponse = {
  timezone: 'UTC' | 'IST';
  version: string;
  gauge_validated: boolean;
  zr_presets: { id: string; label: string; a: number; b: number; regime: string; notes: string }[];
  kdp_presets: { id: string; label: string; a: number; b: number; wavelength_band: string; notes: string }[];
  default_config: RainfallConfig;
  archive_days: number;
  uploaded_files: number;
};

export const DEFAULT_RAINFALL_CONFIG: RainfallConfig = {
  algorithm: 'zr',
  zr: { preset: 'mp', a: 200, b: 1.6, rain_dbz_min: 10 },
  kdp: {
    preset: 'xband_matrosov',
    a: 19.6,
    b: 0.815,
    kdp_rain_min: 0.2,
    neg_kdp_policy: 'mask',
    below_kdp_min_policy: 'mask',
    neg_noise_floor: -0.3,
    use_kdp_consistency: true,
    kdp_consistency_kdp_min: 0.5,
    kdp_min_dbz_for_high_kdp: 20,
  },
  hybrid: {
    kdp_switch: 0.3,
    zdr_min_db: 0.2,
    c1: 21.9,
    c2: 0.952,
    c3: -1.21,
    d1: 0.0067,
    d2: 0.927,
    d3: -3.43,
    fallback_to_zr: true,
  },
  qc: {
    min_rhohv: 0.8,
    min_sqi: 0.3,
    min_dbz: 5,
    kdp_valid_min: -1,
    kdp_valid_max: 20,
    range_min_km: 1.5,
    range_max_km: 170,
    use_rhohv: true,
    use_sqi: true,
    use_dbz: true,
    use_kdp_bounds: true,
  },
  attenuation: {
    enabled: false,
    phase_qc_enabled: true,
    max_phase_jump_deg: 25,
    smooth_gates: 5,
    phidp_system_offset_deg: null,
    gamma_pia_db_per_deg: 0.28,
    beta_pia_db_per_deg: 0.04,
  },
  intensity_classes: [
    { id: 'no_rain', label: 'No rain', min_mm_hr: 0, max_mm_hr: 0.1, color: '#d7eced' },
    { id: 'light', label: 'Light rain', min_mm_hr: 0.1, max_mm_hr: 2.5, color: '#6ec2da' },
    { id: 'moderate', label: 'Moderate rain', min_mm_hr: 2.5, max_mm_hr: 10, color: '#3594b7' },
    { id: 'heavy', label: 'Heavy rain', min_mm_hr: 10, max_mm_hr: 35, color: '#63b86d' },
    { id: 'very_heavy', label: 'Very heavy rain', min_mm_hr: 35, max_mm_hr: 65, color: '#efa348' },
    { id: 'extreme', label: 'Extremely heavy rain', min_mm_hr: 65, max_mm_hr: null, color: '#bd1e24' },
  ],
};
