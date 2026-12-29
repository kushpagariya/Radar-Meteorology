"""Scientific unit tests and real NetCDF validation for backend.rainfall_analysis."""
from __future__ import annotations

import math
from pathlib import Path
import tempfile
import unittest

from fastapi.testclient import TestClient
from netCDF4 import Dataset
import numpy as np

from .app import app
from .archive import Archive
from .pipeline import VolumeRef
from .rainfall_analysis import (
    _evaluate_gates,
    _phase_qc_and_attenuation,
    accumulation_analysis,
    compare_algorithms,
    distribution_analysis,
    estimate_single,
    export_gate_csv_rows,
    get_sweep_moments,
    invalidate_rainfall_caches,
    phase_ray_profile,
    regional_analysis,
    timeseries_analysis,
    validate_config,
    _compute_stats_and_classes,
)
from .science import _decode_slice, _is_wrapped_u16, open_dataset
from .time_utils import parse_utc


def _write_synthetic_polar_nc(path: Path, n_rays: int = 8, n_gates: int = 6):
    with Dataset(path, 'w') as ds:
        ds.instrument_name = 'TEST-RADAR'
        ds.time_coverage_start = '2026-08-10T10:00:00Z'
        ds.createDimension('time', n_rays)
        ds.createDimension('range', n_gates)
        ds.createDimension('sweep', 1)

        az = ds.createVariable('azimuth', 'f4', ('time',))
        az.units = 'degrees'
        az[:] = np.linspace(0.0, 315.0, n_rays)

        rg = ds.createVariable('range', 'f4', ('range',))
        rg.units = 'meters'
        rg[:] = np.arange(1, n_gates + 1) * 1000.0  # 1..6 km

        el = ds.createVariable('elevation', 'f4', ('time',))
        el[:] = 0.5

        ds.createVariable('sweep_start_ray_index', 'i4', ('sweep',))[:] = [0]
        ds.createVariable('sweep_end_ray_index', 'i4', ('sweep',))[:] = [n_rays - 1]
        t = ds.createVariable('time', 'f8', ('time',))
        t.units = 'seconds since 2026-08-10T10:00:00Z'
        t[:] = np.arange(n_rays) * 10.0

        ds.createVariable('latitude', 'f4')[:] = 17.92
        ds.createVariable('longitude', 'f4')[:] = 73.60

        dbz_vals = np.full((n_rays, n_gates), 35.0, dtype=np.float32)
        dbz_vals[0, 0] = 10.0 * math.log10(200.0)  # exact 1.0 mm/h for MP (200, 1.6)
        dbz_vals[0, 1] = 2.0                       # valid zero rain (< 10 dBZ)
        dbz_mask = np.zeros((n_rays, n_gates), dtype=bool)
        dbz_mask[1, 0] = True                      # explicitly missing in NetCDF

        dbz_v = ds.createVariable('DBZ', 'f4', ('time', 'range'), fill_value=-9999.0)
        dbz_v.units = 'dBZ'
        dbz_v[:] = np.ma.masked_array(dbz_vals, mask=dbz_mask)

        kdp_vals = np.full((n_rays, n_gates), 1.0, dtype=np.float32)
        kdp_vals[2, 0] = -0.8                      # negative KDP -> must be masked by default
        kdp_vals[2, 1] = 0.05                      # positive but below kdp_rain_min=0.2 -> 0.0 mm/h
        kdp_v = ds.createVariable('KDP', 'f4', ('time', 'range'), fill_value=-9999.0)
        kdp_v.units = 'deg/km'
        kdp_v[:] = kdp_vals

        zdr_v = ds.createVariable('ZDR', 'f4', ('time', 'range'), fill_value=-9999.0)
        zdr_v.units = 'dB'
        zdr_v[:] = 1.5

        phi_vals = np.linspace(45.0, 75.0, n_gates, dtype=np.float32)
        phi_2d = np.tile(phi_vals, (n_rays, 1))
        phi_2d[3, 3] = 150.0  # sharp phase discontinuity > 25 deg
        phi_v = ds.createVariable('PHIDP', 'f4', ('time', 'range'), fill_value=-9999.0)
        phi_v.units = 'deg'
        phi_v[:] = phi_2d

        rho_vals = np.full((n_rays, n_gates), 0.99, dtype=np.float32)
        rho_vals[4, 2] = 0.45  # clutter/non-met low RHOHV
        rho_v = ds.createVariable('RHOHV', 'f4', ('time', 'range'), fill_value=-9999.0)
        rho_v.units = ''
        rho_v[:] = rho_vals

        sqi_vals = np.full((n_rays, n_gates), 0.85, dtype=np.float32)
        sqi_vals[5, 2] = 0.10  # low SQI
        sqi_v = ds.createVariable('SQI', 'f4', ('time', 'range'), fill_value=-9999.0)
        sqi_v.units = ''
        sqi_v[:] = sqi_vals


class RainfallUnitTests(unittest.TestCase):
    def setUp(self):
        invalidate_rainfall_caches()

    def test_horizontal_reflectivity_matches_dbz(self):
        with tempfile.TemporaryDirectory() as tmp, TestClient(app) as client:
            path = Path(tmp) / 'polar.nc'
            _write_synthetic_polar_nc(path)

            def estimate():
                upload = client.post('/api/files', files={'file': (path.name, path.read_bytes())})
                self.assertEqual(upload.status_code, 200, upload.text)
                response = client.post('/api/analysis/rainfall/estimate', json={
                    'file_id': upload.json()['id'], 'config': {'algorithm': 'zr', 'qc': {'range_min_km': 0}},
                })
                self.assertEqual(response.status_code, 200, response.text)
                return response.json()['values']

            expected = estimate()
            self.assertIsNotNone(expected[0][0])
            with Dataset(path, 'r+') as ds:
                ds.renameVariable('DBZ', 'reflectivity_horizontal')
            self.assertEqual(estimate(), expected)

    def test_synthetic_math_qc_masks_and_zero_vs_missing(self):
        with tempfile.TemporaryDirectory() as tmp:
            nc_path = Path(tmp) / 'unit_polar.nc'
            _write_synthetic_polar_nc(nc_path)

            with TestClient(app) as client:
                up = client.post('/api/files', files={'file': ('unit_polar.nc', nc_path.read_bytes(), 'application/octet-stream')})
                self.assertEqual(up.status_code, 200, up.text)
                fid = up.json()['id']

                # Z-R test with range_min_km=0 so gate (0,0) at 1 km is kept
                cfg_zr = {
                    'algorithm': 'zr',
                    'zr': {'preset': 'mp', 'a': 200.0, 'b': 1.6, 'rain_dbz_min': 10.0},
                    'qc': {'min_rhohv': 0.8, 'min_sqi': 0.3, 'min_dbz': 0.0, 'range_min_km': 0.0, 'range_max_km': 20.0},
                    'attenuation': {'enabled': False, 'phase_qc_enabled': True, 'max_phase_jump_deg': 25.0},
                }
                r_zr = client.post('/api/analysis/rainfall/estimate', json={'file_id': fid, 'sweep': 0, 'config': cfg_zr})
                self.assertEqual(r_zr.status_code, 200, r_zr.text)
                d = r_zr.json()
                # Exact MP relation at 10*log10(200) -> 1.000 mm/h
                self.assertAlmostEqual(d['values'][0][0], 1.0, places=3)
                # Gate (0,1) has 2 dBZ (< 10 dBZ rain_dbz_min, >= 0 dBZ qc) -> valid 0.0 mm/h
                self.assertEqual(d['values'][0][1], 0.0)
                self.assertEqual(d['qc_status'][0][1], 1)
                # Gate (1,0) was NetCDF masked -> missing (None, qc_status=0)
                self.assertIsNone(d['values'][1][0])
                self.assertEqual(d['qc_status'][1][0], 0)
                # Gate (4,2) low RHOHV (0.45), (5,2) low SQI (0.10), (3,3) phase jump -> rejected (qc_status=2)
                self.assertEqual(d['qc_status'][4][2], 2)
                self.assertEqual(d['qc_status'][5][2], 2)
                self.assertEqual(d['qc_status'][3][3], 2)
                # Partition invariant
                qc = d['qc']
                self.assertEqual(qc['total_gates'], qc['valid_gates'] + qc['rejected_gates'] + qc['missing_gates'])
                self.assertFalse(d['algorithm']['gauge_validated'])

                # KDP test: negative KDP masked by default, below floor -> 0.0, KDP=1.0 -> 19.6 mm/h
                cfg_kdp = {
                    'algorithm': 'kdp',
                    'kdp': {'a': 19.6, 'b': 0.815, 'kdp_rain_min': 0.2, 'neg_kdp_policy': 'mask', 'below_kdp_min_policy': 'zero'},
                    'qc': {'min_rhohv': 0.8, 'min_sqi': 0.3, 'min_dbz': 0.0, 'range_min_km': 0.0, 'range_max_km': 20.0},
                    'attenuation': {'enabled': False, 'phase_qc_enabled': False},
                }
                r_kdp = client.post('/api/analysis/rainfall/estimate', json={'file_id': fid, 'sweep': 0, 'config': cfg_kdp}).json()
                self.assertAlmostEqual(r_kdp['values'][0][2], 19.6, places=2)
                self.assertIsNone(r_kdp['values'][2][0])        # negative KDP rejected
                self.assertEqual(r_kdp['qc_status'][2][0], 2)
                self.assertEqual(r_kdp['values'][2][1], 0.0)    # 0 <= KDP < 0.2 -> 0.0 mm/h

                # Hybrid formula check & explicit requires_calibration warning
                cfg_hyb = {
                    'algorithm': 'hybrid',
                    'qc': {'min_rhohv': 0.8, 'min_sqi': 0.3, 'min_dbz': 0.0, 'range_min_km': 0.0, 'range_max_km': 20.0},
                    'attenuation': {'enabled': False, 'phase_qc_enabled': False},
                }
                r_hyb = client.post('/api/analysis/rainfall/estimate', json={'file_id': fid, 'sweep': 0, 'config': cfg_hyb}).json()
                self.assertEqual(r_hyb['algorithm']['calibration_status'], 'requires_calibration')
                expected_hyb = 21.9 * (1.0 ** 0.952) * (10.0 ** (0.1 * (-1.21) * 1.5))
                self.assertAlmostEqual(r_hyb['values'][0][2], expected_hyb, places=2)

                # Experimental attenuation correction does NOT overwrite original raw DBZ
                cfg_att = {
                    'algorithm': 'zr',
                    'qc': {'min_rhohv': 0.8, 'min_sqi': 0.3, 'min_dbz': 0.0, 'range_min_km': 0.0, 'range_max_km': 20.0},
                    'attenuation': {'enabled': True, 'phase_qc_enabled': True, 'gamma_pia_db_per_deg': 0.28, 'phidp_system_offset_deg': 45.0},
                }
                r_att = client.post('/api/analysis/rainfall/estimate', json={'file_id': fid, 'sweep': 0, 'config': cfg_att}).json()
                self.assertAlmostEqual(r_att['gate_layers']['dbz'][0][5], 35.0, places=2)
                self.assertGreater(r_att['gate_layers']['dbz_corr'][0][5], 35.0)
                self.assertGreater(r_att['values'][0][5], r_zr.json()['values'][0][5])

                # Invalid parameters cleanly raise 422
                bad = client.post('/api/analysis/rainfall/estimate', json={'file_id': fid, 'config': {'zr': {'a': -5}}})
                self.assertEqual(bad.status_code, 422)


class RealArchiveValidationTests(unittest.TestCase):
    """Validate against actual Mahabaleshwar MBL-RADAR CfRadial archives (15, 18, 23 Sep 2025)."""

    def setUp(self):
        invalidate_rainfall_caches()
        self.archive = Archive()

    def require_days(self, *dates):
        available = {day['date'] for day in self.archive.days()}
        missing = sorted(set(dates) - available)
        if missing:
            self.skipTest('Missing Mahabaleshwar archive days: ' + ', '.join(missing))

    def test_independent_calculation_matches_backend_on_2025_09_18_vol62(self):
        self.require_days('2025-09-18')
        date = '2025-09-18'
        vol_idx = 62
        sweep = 0
        c = self.archive.catalog(date, public=False)
        v = c['volumes'][vol_idx]
        raw = VolumeRef(v['source']['path'], v['source']['member'], parse_utc(v['start'])).read_bytes()

        # Independent direct NetCDF decoding
        with open_dataset(raw) as ds:
            s0 = int(ds.variables['sweep_start_ray_index'][sweep])
            s1 = int(ds.variables['sweep_end_ray_index'][sweep])
            starts = np.asarray(ds.variables['ray_start_index'][s0 : s1 + 1], dtype=np.int64)
            counts = np.asarray(ds.variables['ray_n_gates'][s0 : s1 + 1], dtype=np.int64)
            az = np.asarray(ds.variables['azimuth'][s0 : s1 + 1], dtype=float) % 360.0
            order = np.argsort(az)
            lo, hi = int(starts[0]), int(starts[-1] + counts[-1])
            n_rays, n_gates = len(starts), int(counts[0])

            def dec(name):
                var = ds.variables[name]
                w = _is_wrapped_u16(var)
                sc = float(getattr(var, 'scale_factor', 1.0)) if w else 1.0
                off = float(getattr(var, 'add_offset', 0.0)) if w else 0.0
                if w:
                    var.set_auto_maskandscale(False)
                return np.ma.filled(
                    np.ma.asarray(_decode_slice(var, slice(lo, hi), w, sc, off), dtype=float), np.nan
                ).reshape(n_rays, n_gates)[order]

            dbz_ind = dec('DBZ')
            kdp_ind = dec('KDP')
            rho_ind = dec('RHOHV')
            sqi_ind = dec('SQI')
            ranges_km = np.asarray(ds.variables['range'][:n_gates], dtype=float) / 1000.0

        cfg = validate_config({
            'algorithm': 'zr',
            'zr': {'a': 200.0, 'b': 1.6, 'rain_dbz_min': 10.0},
            'qc': {'min_rhohv': 0.85, 'min_sqi': 0.35, 'min_dbz': 5.0, 'range_min_km': 2.0, 'range_max_km': 150.0},
            'attenuation': {'enabled': False, 'phase_qc_enabled': False},
        })
        est = estimate_single(self.archive, {}, date=date, volume_index=vol_idx, sweep=sweep, config=cfg, tz='IST')
        self.assertTrue(est['timestamp'].endswith('+05:30'))
        self.assertTrue(est['timestamp_utc'].endswith('Z'))

        # Verify sampled displayed gate matches independent DBZ & formula calculation
        qc = est['qc']
        self.assertEqual(qc['total_gates'], n_rays * n_gates)
        self.assertEqual(qc['total_gates'], qc['valid_gates'] + qc['rejected_gates'] + qc['missing_gates'])

        # Independently check a valid raining gate in the displayed grid (find first valid >= 5 mm/h)
        r_step = est['processing']['ray_stride']
        g_step = est['processing']['gate_stride']
        found_check = False
        for ai_sub, row in enumerate(est['values']):
            for ri_sub, r_val in enumerate(row):
                if r_val is not None and r_val >= 5.0:
                    ai_full = ai_sub * r_step
                    ri_full = ri_sub * g_step
                    d_raw = dbz_ind[ai_full, ri_full]
                    rho_raw = rho_ind[ai_full, ri_full]
                    sqi_raw = sqi_ind[ai_full, ri_full]
                    rg_km = ranges_km[ri_full]
                    self.assertGreaterEqual(rho_raw, 0.85)
                    self.assertGreaterEqual(sqi_raw, 0.35)
                    self.assertTrue(2.0 <= rg_km <= 150.0)
                    expected_r = (10.0 ** (d_raw / 10.0) / 200.0) ** (1.0 / 1.6)
                    self.assertAlmostEqual(r_val, expected_r, places=2)
                    found_check = True
                    break
            if found_check:
                break
        self.assertTrue(found_check)

        # Also validate KDP gate independently
        kdp_est = estimate_single(
            self.archive,
            {},
            date=date,
            volume_index=vol_idx,
            sweep=sweep,
            config={'algorithm': 'kdp', 'attenuation': {'phase_qc_enabled': False}},
            tz='UTC',
        )
        self.assertGreater(kdp_est['qc']['valid_gates'], 1000)
        self.assertGreater(kdp_est['statistics']['max_mm_hr'], 10.0)
        for ai_sub, row in enumerate(kdp_est['values']):
            for ri_sub, r_val in enumerate(row):
                if r_val is not None and r_val >= 10.0:
                    k_raw = kdp_ind[ai_sub * r_step, ri_sub * g_step]
                    expected_k_r = 19.6 * (k_raw ** 0.815)
                    self.assertAlmostEqual(r_val, expected_k_r, places=1)
                    break

    def test_all_three_archive_days_and_multiple_sweeps(self):
        self.require_days('2025-09-15', '2025-09-18', '2025-09-23')
        for date in ('2025-09-15', '2025-09-18', '2025-09-23'):
            c = self.archive.catalog(date, public=False)
            busiest = max(range(len(c['volumes'])), key=lambda i: c['volumes'][i]['stats'].get('area_35_km2') or 0)
            for sw in (0, 3, 6):
                est = estimate_single(self.archive, {}, date=date, volume_index=busiest, sweep=sw, config={'algorithm': 'zr'}, tz='IST')
                self.assertEqual(est['sweep'], sw)
                self.assertTrue(est['timestamp'].endswith('+05:30'))
                qc = est['qc']
                self.assertEqual(qc['total_gates'], qc['valid_gates'] + qc['rejected_gates'] + qc['missing_gates'])
                self.assertGreater(qc['valid_gates'] + qc['rejected_gates'], 0)

    def test_comparison_distribution_phase_timeseries_accumulation_region_and_export(self):
        self.require_days('2025-09-18')
        date = '2025-09-18'
        cmp_res = compare_algorithms(
            self.archive,
            {},
            date=date,
            volume_index=62,
            sweep=0,
            config_a={'algorithm': 'zr'},
            config_b={'algorithm': 'kdp'},
            tz='UTC',
        )
        self.assertTrue(cmp_res['identical_geometry'])
        self.assertGreater(cmp_res['difference']['statistics']['common_valid_gates'], 500)

        dist = distribution_analysis(self.archive, {}, date=date, volume_index=62, sweep=0, subset_mode='qc')
        self.assertEqual(
            dist['counts']['valid_gates'],
            dist['counts']['raining_valid_gates'] + dist['counts']['zero_rain_valid_gates'],
        )
        self.assertEqual(sum(b['count'] for b in dist['histogram']), dist['counts']['valid_gates'])

        ph = phase_ray_profile(self.archive, {}, date=date, volume_index=62, sweep=0)
        self.assertIsNotNone(ph['diagnostics']['max_delta_phidp_deg'])

        ts = timeseries_analysis(self.archive, date=date, sweep=0, start_index=60, end_index=64, tz='IST')
        self.assertEqual(ts['volume_count'], 5)
        self.assertEqual(len(ts['series']), 5)
        self.assertTrue(all(pt['timestamp'].endswith('+05:30') for pt in ts['series']))

        acc = accumulation_analysis(
            self.archive, date=date, sweep=0, start_index=60, end_index=64, max_gap_minutes=15.0, tz='UTC'
        )
        self.assertFalse(acc['gauge_validated'])
        self.assertGreater(acc['accumulation']['max_mm'], 0.0)
        self.assertGreater(acc['accumulation']['covered_gates'], 1000)

        # Strict gap threshold excludes all ~6-minute intervals so nothing is falsely integrated as 0
        acc_gap = accumulation_analysis(
            self.archive, date=date, sweep=0, start_index=60, end_index=62, max_gap_minutes=2.0, tz='UTC'
        )
        self.assertEqual(len(acc_gap['accumulation']['excluded_gaps']), 2)
        self.assertFalse(acc_gap['accumulation']['sufficient_coverage'])
        self.assertEqual(acc_gap['accumulation']['covered_gates'], 0)

        reg = regional_analysis(
            self.archive,
            date=date,
            sweep=0,
            volume_index=62,
            start_index=60,
            end_index=63,
            region_a={'kind': 'sector', 'az_min': 120, 'az_max': 155, 'range_min_km': 40, 'range_max_km': 100},
            region_b={'kind': 'bbox', 'lat_min': 17.5, 'lat_max': 18.1, 'lon_min': 73.5, 'lon_max': 74.0},
            tz='IST',
        )
        self.assertIsNotNone(reg['region_a']['region']['beam_height_max_km'])
        self.assertIsNotNone(reg['region_b']['accumulation']['max_mm'])

        exp = export_gate_csv_rows(self.archive, {}, date=date, volume_index=62, sweep=0, max_rows=500, tz='IST')
        self.assertTrue(len(exp['rows']) <= 500)
        self.assertEqual(exp['metadata']['timezone'], 'IST')
        self.assertFalse(exp['metadata']['algorithm']['gauge_validated'])

    def test_scientific_audit_corrections_on_real_and_geometric_cases(self):
        self.require_days('2025-09-15')
        # 1. Verify clutter-gap phase jump guard suppresses bogus +32 dB / 356 mm/h artifact on 2025-09-15 vol=14
        est_pia = estimate_single(
            self.archive, {}, date='2025-09-15', volume_index=14, sweep=0,
            config={'algorithm': 'zr', 'attenuation': {'enabled': True}}, tz='UTC',
        )
        self.assertLess(est_pia['attenuation']['max_pia_ah_db'] or 0.0, 22.0)
        self.assertLess(est_pia['statistics']['max_mm_hr'] or 0.0, 45.0)

        # 2. Verify KDP-DBZ consistency screens impossible KDP=8.42 @ DBZ=10.5 dBZ clutter spike
        est_kdp = estimate_single(
            self.archive, {}, date='2025-09-15', volume_index=14, sweep=0,
            config={'algorithm': 'kdp'}, tz='UTC',
        )
        self.assertGreater(est_kdp['branch_counts'].get('kdp_dbz_inconsistent_rejected', 0), 0)
        self.assertLess(est_kdp['statistics']['max_mm_hr'] or 0.0, 60.0)

        # 3. Verify cos^2(elevation) projection in polar area calculation (cos^2(30 deg) = 0.75)
        cfg = validate_config({'algorithm': 'zr'})
        az = np.arange(360, dtype=np.float32) + 0.5
        ranges = np.array([10.0, 11.0, 12.0], dtype=np.float32)
        rates = np.full((360, 3), 5.0, dtype=np.float32)
        valid = np.ones_like(rates, dtype=bool)
        _, cats0 = _compute_stats_and_classes(rates, valid, cfg['intensity_classes'], az, ranges, elevation_deg=0.0)
        _, cats30 = _compute_stats_and_classes(rates, valid, cfg['intensity_classes'], az, ranges, elevation_deg=30.0)
        area0 = sum(c['area_km2'] or 0.0 for c in cats0)
        area30 = sum(c['area_km2'] or 0.0 for c in cats30)
        self.assertAlmostEqual(area30 / area0, 0.75, places=3)

        # 4. Verify KDP-DBZ heuristic parameters are configurable and validated
        with self.assertRaises(ValueError):
            validate_config({'algorithm': 'kdp', 'kdp': {'kdp_consistency_kdp_min': 0.01}})
        with self.assertRaises(ValueError):
            validate_config({'algorithm': 'kdp', 'kdp': {'kdp_min_dbz_for_high_kdp': 60.0}})
        est_kdp_loose = estimate_single(
            self.archive, {}, date='2025-09-15', volume_index=14, sweep=0,
            config={'algorithm': 'kdp', 'kdp': {'use_kdp_consistency': False}}, tz='UTC',
        )
        self.assertEqual(est_kdp_loose['branch_counts'].get('kdp_dbz_inconsistent_rejected', 0), 0)
