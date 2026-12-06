import math
from pathlib import Path
import tempfile
import unittest
from fastapi.testclient import TestClient
from netCDF4 import Dataset
import numpy as np
from .app import app
from .science import compute_max_z, compute_qvp_single, inspect_netcdf, integrate, rainfall, read_scan
from .time_utils import format_timestamp, normalize_tz


def write_fixture(path, packed=False):
    with Dataset(path, 'w') as ds:
        ds.createDimension('time', 8); ds.createDimension('range', 4); ds.createDimension('sweep', 2)
        az=ds.createVariable('azimuth','f4',('time',)); az.units='degrees'; az[:]=[0,90,180,270]*2
        ranges=ds.createVariable('range','f4',('range',)); ranges.units='meters'; ranges[:]=[100,200,300,400]
        ds.createVariable('elevation','f4',('time',))[:]=[.5]*4+[1.5]*4
        ds.createVariable('sweep_start_ray_index','i4',('sweep',))[:]=[0,4]
        ds.createVariable('sweep_end_ray_index','i4',('sweep',))[:]=[3,7]
        t=ds.createVariable('time','f8',('time',));t.units='seconds since 2026-07-15T00:00:00Z';t[:]=np.arange(8)*60
        ds.createVariable('latitude','f4')[:]=17.92;ds.createVariable('longitude','f4')[:]=73.6
        values=np.arange(32,dtype=float).reshape(8,4)
        if packed:
            ds.createDimension('n_points',32)
            ds.createVariable('ray_start_index','i4',('time',))[:]=np.arange(8)*4
            ds.createVariable('ray_n_gates','i4',('time',))[:]=4
            dims=('n_points',);values=values.ravel()
        else: dims=('time','range')
        dbz=ds.createVariable('DBZH','i2',dims,fill_value=-9999)
        dbz.units='dBZ';dbz.scale_factor=.5;dbz.add_offset=-10;dbz[:]=values
        zdr=ds.createVariable('ZDR','f4',dims,fill_value=-9999.0)
        zdr.units='dB';zdr[:]=np.linspace(-2.5,5.0,32).reshape(values.shape)
        kdp=ds.createVariable('KDP','f4',dims,fill_value=-9999.0)
        kdp.units='deg/km';kdp[:]=np.linspace(-0.5,3.5,32).reshape(values.shape)
        vel=ds.createVariable('VEL','f4',dims,fill_value=-9999.0)
        vel.units='m/s';vel[:]=np.linspace(-18.0,18.0,32).reshape(values.shape)
        nyq=ds.createVariable('nyquist_velocity','f4',('time',));nyq.units='m/s';nyq[:]=19.97
        width=ds.createVariable('WIDTH','f4',dims,fill_value=-9999.0)
        width.units='m/s';width[:]=1.5
        phidp=ds.createVariable('PHIDP','f4',dims,fill_value=-9999.0)
        phidp.units='deg';phidp[:]=90.0
        snr=ds.createVariable('SNR','f4',dims,fill_value=-9999.0)
        snr.units='dB';snr[:]=15.0
        rho=ds.createVariable('RHOHV','i2',dims,fill_value=-32768)
        rho.units='';rho.scale_factor=0.001;rho.add_offset=0.0
        rho_vals=np.linspace(0.65,0.995,32).reshape(values.shape)
        rho_masked=np.ma.masked_array(rho_vals,mask=np.zeros(rho_vals.shape,dtype=bool))
        rho_masked.mask.flat[0]=True
        rho[:]=rho_masked
        sqi=ds.createVariable('SQI','i2',dims,fill_value=-32768)
        sqi.units='';sqi.scale_factor=0.001;sqi[:]=0.8
        hclass=ds.createVariable('HCLASS','i1',dims,fill_value=-128)
        hclass.units='';hclass[:]=10


class ScienceTests(unittest.TestCase):
    def test_known_reflectivity(self):
        self.assertAlmostEqual(rainfall([10*math.log10(200)])[0],1.0)
    def test_null_is_masked(self): self.assertEqual(rainfall([None]),[None])
    def test_invalid_coefficients(self):
        with self.assertRaises(ValueError): rainfall([20],0,1.6)
    def test_timestamp_intervals(self):
        result=integrate([{'timestamp':'2026-07-15T00:00:00Z','rates':[2,None]},{'timestamp':'2026-07-15T00:30:00Z','rates':[4,2]}],60)
        self.assertEqual(result['accumulated_mm'],[1.5,None]);self.assertEqual(result['covered_hours'],[.5,0])
    def test_gaps_are_excluded(self):
        result=integrate([{'timestamp':'2026-07-15T00:00:00Z','rates':[2]},{'timestamp':'2026-07-15T01:00:00Z','rates':[4]}],15)
        self.assertEqual(result['accumulated_mm'],[None]);self.assertEqual(len(result['excluded_gaps']),1)
    def test_duplicates_rejected(self):
        with self.assertRaises(ValueError): integrate([{'timestamp':'2026-07-15T00:00:00Z','rates':[2]}]*2)
    def test_timezone_required(self):
        with self.assertRaises(ValueError): integrate([{'timestamp':'2026-07-15T00:00:00','rates':[2]}]*2)
    def test_coordinate_scaling_and_sweep(self):
        with tempfile.TemporaryDirectory() as directory:
            path=Path(directory)/'fixture.nc';write_fixture(path)
            fields={f['name']:f for f in inspect_netcdf(path)['fields']}
            self.assertEqual(set(fields.keys()),{'DBZH','ZDR','KDP','PHIDP','VEL','RHOHV'})
            self.assertEqual(fields['ZDR']['units'],'dB')
            self.assertEqual(fields['KDP']['units'],'deg/km')
            self.assertEqual(fields['PHIDP']['units'],'deg')
            self.assertEqual(fields['VEL']['units'],'m/s')
            self.assertEqual(fields['RHOHV']['units'],'dimensionless')
            scan=read_scan(path,'DBZH',1)
            self.assertAlmostEqual(scan['ranges'][0],.1);self.assertAlmostEqual(scan['elevation'],1.5)
            self.assertEqual(scan['values'][0],[16,17,18,19]);self.assertTrue(scan['timestamp'].startswith('2026-07-15T00:04:00'))
            zdr_scan=read_scan(path,'ZDR',0)
            self.assertEqual(zdr_scan['units'],'dB')
            self.assertAlmostEqual(zdr_scan['values'][0][0],-2.5,places=4)
            kdp_scan=read_scan(path,'KDP',0)
            self.assertEqual(kdp_scan['units'],'°/km')
            self.assertAlmostEqual(kdp_scan['values'][0][0],-0.5,places=4)
            vel_scan=read_scan(path,'VEL',0)
            self.assertEqual(vel_scan['units'],'m/s')
            self.assertAlmostEqual(vel_scan['nyquist_velocity'],19.97,places=2)
            self.assertAlmostEqual(vel_scan['values'][0][0],-18.0,places=4)
            rho_scan=read_scan(path,'RHOHV',0)
            self.assertEqual(rho_scan['units'],'dimensionless')
            self.assertEqual(rho_scan['field_label'],'Correlation Coefficient (ρHV)')
            self.assertEqual(rho_scan['display_range'],[0.0,1.0])
            self.assertIsNone(rho_scan['values'][0][0])
            self.assertAlmostEqual(rho_scan['values'][0][1],0.661,places=3)
            self.assertEqual(rho_scan['stats']['valid_gates'],15)
            phidp_scan=read_scan(path,'PHIDP',0)
            self.assertEqual(phidp_scan['units'],'°')
            self.assertEqual(phidp_scan['field_label'],'Differential Phase (ΦDP)')
            self.assertEqual(phidp_scan['display_range'],[0.0,180.0])
            self.assertAlmostEqual(phidp_scan['values'][0][0],90.0,places=2)
            with self.assertRaisesRegex(ValueError,'correlation coefficient'):
                read_scan(path,'SQI',0)
            with self.assertRaisesRegex(ValueError,'correlation coefficient'):
                read_scan(path,'HCLASS',0)
            with self.assertRaisesRegex(ValueError,'Doppler velocity'):
                read_scan(path,'SNR',0)
            with self.assertRaisesRegex(ValueError,'Doppler velocity'):
                read_scan(path,'WIDTH',0)
    def test_packed_ray_layout(self):
        with tempfile.TemporaryDirectory() as directory:
            path=Path(directory)/'packed.nc';write_fixture(path,True)
            self.assertEqual(len(inspect_netcdf(path)['fields']),6)
            self.assertEqual(read_scan(path,'DBZH',1)['values'][0],[16,17,18,19])
            self.assertEqual(read_scan(path,'ZDR',1)['units'],'dB')
            self.assertEqual(read_scan(path,'KDP',1)['units'],'°/km')
            self.assertEqual(read_scan(path,'PHIDP',1)['units'],'°')
            self.assertEqual(read_scan(path,'VEL',1)['units'],'m/s')
            self.assertEqual(read_scan(path,'RHOHV',1)['units'],'dimensionless')
    def test_wrapped_sigmet_kdp_and_zdr_decoding(self):
        with tempfile.TemporaryDirectory() as directory:
            path=Path(directory)/'sigmet_kdp.nc';write_fixture(path,True)
            with Dataset(path,'a') as ds:
                k=ds.createVariable('KDP_SIGMET','i2',('n_points',),fill_value=-32768)
                k.units='deg km^-1';k.scale_factor=0.01;k.add_offset=-327.68
                k.set_auto_maskandscale(False)
                # 0 = missing, -32768 = 0.00, -32568 (uint16 32968) = +2.00, 32718 = -0.50
                raw=np.zeros(32,dtype=np.int16)
                raw[0:4]=[0,-32768,-32568,32718]
                k[:]=raw
            scan=read_scan(path,'KDP_SIGMET',0)
            self.assertEqual(scan['units'],'°/km')
            self.assertIsNone(scan['values'][0][0])
            self.assertAlmostEqual(scan['values'][0][1],0.0,places=4)
            self.assertAlmostEqual(scan['values'][0][2],2.0,places=4)
            self.assertAlmostEqual(scan['values'][0][3],-0.5,places=4)
            qvp=compute_qvp_single(path,'KDP',0)
            self.assertEqual(qvp['kind'],'kdp')
            self.assertEqual(qvp['units'],'°/km')
    def test_rhi_is_not_misrepresented_as_ppi(self):
        with tempfile.TemporaryDirectory() as directory:
            path=Path(directory)/'rhi.nc';write_fixture(path)
            with Dataset(path,'a') as ds:
                ds.createDimension('mode_chars',3)
                ds.createVariable('sweep_mode','S1',('sweep','mode_chars'))[:]=np.array([list('rhi'),list('rhi')],dtype='S1')
            with self.assertRaisesRegex(ValueError,'RHI'):
                read_scan(path,'DBZH',0)
    def test_unknown_range_units_rejected(self):
        with tempfile.TemporaryDirectory() as directory:
            path=Path(directory)/'bad_units.nc';write_fixture(path)
            with Dataset(path,'a') as ds: ds['range'].units='unknown'
            with self.assertRaisesRegex(ValueError,'Range coordinates'):
                read_scan(path,'DBZH',0)
    def test_api_masks_and_coefficients(self):
        with TestClient(app) as client:
            r=client.post('/api/rainfall',json={'dbz':[None,30],'a':200,'b':1.6})
            self.assertEqual(r.status_code,200);self.assertIsNone(r.json()['rates'][0]);self.assertAlmostEqual(r.json()['rates'][1],2.7343635285)
            self.assertEqual(client.post('/api/rainfall',json={'dbz':[30],'a':0}).status_code,422)
    def test_upload_scan_delete_lifecycle(self):
        with tempfile.TemporaryDirectory() as directory:
            path=Path(directory)/'fixture.nc';write_fixture(path)
            with TestClient(app) as client:
                r=client.post('/api/files',files={'file':('fixture.nc',path.read_bytes(),'application/octet-stream')})
                self.assertEqual(r.status_code,200,r.text);file_id=r.json()['id']
                result=client.get(f'/api/files/{file_id}/scan',params={'field':'DBZH','sweep':1})
                self.assertEqual(result.status_code,200,result.text);self.assertFalse(result.json()['synthetic'])
                zdr=client.get(f'/api/files/{file_id}/scan',params={'field':'ZDR','sweep':0})
                self.assertEqual(zdr.status_code,200,zdr.text);self.assertEqual(zdr.json()['units'],'dB')
                kdp=client.get(f'/api/files/{file_id}/scan',params={'field':'KDP','sweep':0,'tz':'IST'})
                self.assertEqual(kdp.status_code,200,kdp.text);self.assertEqual(kdp.json()['units'],'°/km')
                self.assertTrue(kdp.json()['timestamp'].endswith('+05:30'))
                kdp_qvp=client.get(f'/api/files/{file_id}/qvp',params={'field':'KDP','sweep':0,'tz':'IST'})
                self.assertEqual(kdp_qvp.status_code,200,kdp_qvp.text)
                self.assertEqual(kdp_qvp.json()['units'],'°/km')
                self.assertTrue(kdp_qvp.json()['times'][0].endswith('+05:30'))
                vel=client.get(f'/api/files/{file_id}/scan',params={'field':'VEL','sweep':0})
                self.assertEqual(vel.status_code,200,vel.text);self.assertEqual(vel.json()['units'],'m/s')
                rho=client.get(f'/api/files/{file_id}/scan',params={'field':'RHOHV','sweep':0})
                self.assertEqual(rho.status_code,200,rho.text)
                self.assertEqual(rho.json()['units'],'dimensionless')
                self.assertEqual(rho.json()['field_label'],'Correlation Coefficient (ρHV)')
                self.assertEqual(rho.json()['display_range'],[0.0,1.0])
                rho_qvp=client.get(f'/api/files/{file_id}/qvp',params={'field':'RHOHV','sweep':0})
                self.assertEqual(rho_qvp.status_code,200,rho_qvp.text)
                self.assertEqual(rho_qvp.json()['kind'],'rhohv')
                self.assertEqual(rho_qvp.json()['units'],'dimensionless')
                self.assertEqual(client.get(f'/api/files/{file_id}/maxz',params={'field':'RHOHV'}).status_code,422)
                maxz=client.get(f'/api/files/{file_id}/maxz',params={'field':'DBZH'})
                self.assertEqual(maxz.status_code,200,maxz.text)
                self.assertEqual(maxz.json()['field'],'max_z')
                self.assertEqual(maxz.json()['maxz']['sweeps_used'],2)
                self.assertEqual(client.get(f'/api/files/{file_id}/maxz',params={'field':'ZDR'}).status_code,422)
                qvp=client.get(f'/api/files/{file_id}/qvp',params={'field':'DBZH','sweep':1})
                self.assertEqual(qvp.status_code,200,qvp.text)
                self.assertEqual(qvp.json()['units'],'dBZ')
                self.assertEqual(len(qvp.json()['times']),1)
                listed=client.get('/api/files').json()
                self.assertEqual([f['id'] for f in listed],[file_id]);self.assertNotIn('_path',listed[0])
                self.assertEqual(client.delete(f'/api/files/{file_id}').status_code,200)
                self.assertEqual(client.get(f'/api/files/{file_id}/scan',params={'field':'DBZH'}).status_code,404)
                self.assertEqual(client.get('/api/files').json(),[])
    def test_max_z_column_projection_and_heights(self):
        with tempfile.TemporaryDirectory() as directory:
            path=Path(directory)/'maxz.nc'
            with Dataset(path,'w') as ds:
                ds.createDimension('time',8);ds.createDimension('range',4);ds.createDimension('sweep',2);ds.createDimension('n_points',32)
                az=ds.createVariable('azimuth','f4',('time',));az.units='degrees';az[:]=[0,90,180,270]*2
                rng=ds.createVariable('range','f4',('range',));rng.units='kilometers';rng[:]=[10,20,30,40]
                ds.createVariable('elevation','f4',('time',))[:]=[0.5]*4+[30.0]*4
                ds.createVariable('sweep_start_ray_index','i4',('sweep',))[:]=[0,4]
                ds.createVariable('sweep_end_ray_index','i4',('sweep',))[:]=[3,7]
                ds.createVariable('ray_start_index','i4',('time',))[:]=np.arange(8)*4
                ds.createVariable('ray_n_gates','i4',('time',))[:]=4
                dbz=ds.createVariable('DBZ','f4',('n_points',),fill_value=-9999.0);dbz.units='dBZ'
                vals=np.full((8,4),15.0,dtype='f4')
                # Sweep 1 at 30 deg, slant 20 km -> ground range 17.32 km, height ~10 km, reflectivity 48 dBZ
                vals[4,1]=48.0
                dbz[:]=vals.ravel()
            res=compute_max_z(path,'DBZ',max_rays=36,max_gates=40)
            self.assertEqual(res['maxz']['sweeps_used'],2)
            self.assertAlmostEqual(res['maxz']['storm_max_dbz'],48.0,places=1)
            self.assertGreater(res['maxz']['storm_peak_height_km'],9.0)
            self.assertGreater(res['maxz']['echo_top_35_km'],9.0)
            # Check the 48 dBZ peak landed near ground range 17.3 km (NOT slant 20 km) along az=0
            ri_17=min(range(len(res['ranges'])),key=lambda i:abs(res['ranges'][i]-17.32))
            self.assertAlmostEqual(res['values'][0][ri_17],48.0,places=1)
            self.assertAlmostEqual(res['peak_elevations'][0][ri_17],30.0,places=1)
    def test_qvp_linear_z_averaging(self):
        with tempfile.TemporaryDirectory() as directory:
            path=Path(directory)/'qvp.nc'
            with Dataset(path,'w') as ds:
                ds.createDimension('time',4);ds.createDimension('range',2);ds.createDimension('sweep',1);ds.createDimension('n_points',8)
                az=ds.createVariable('azimuth','f4',('time',));az.units='degrees';az[:]=[0,90,180,270]
                rng=ds.createVariable('range','f4',('range',));rng.units='kilometers';rng[:]=[10,20]
                ds.createVariable('elevation','f4',('time',))[:]=[30.0]*4
                ds.createVariable('sweep_start_ray_index','i4',('sweep',))[:]=[0]
                ds.createVariable('sweep_end_ray_index','i4',('sweep',))[:]=[3]
                ds.createVariable('ray_start_index','i4',('time',))[:]=np.arange(4)*2
                ds.createVariable('ray_n_gates','i4',('time',))[:]=2
                dbz=ds.createVariable('DBZ','f4',('n_points',),fill_value=-9999.0);dbz.units='dBZ'
                # Range 10 km @ 30 deg -> ~5.006 km (bin 5.0-5.2 -> idx 25). Two rays 20 dBZ, two rays 30 dBZ -> linear mean 27.4 dBZ
                vals=np.array([[20.0,10.0],[20.0,10.0],[30.0,10.0],[30.0,10.0]],dtype='f4')
                dbz[:]=vals.ravel()
            res=compute_qvp_single(path,'DBZ',0)
            hi=min(range(len(res['heights_km'])),key=lambda i:abs(res['heights_km'][i]-5.1))
            expected=10*math.log10((10**2+10**3)/2)
            self.assertAlmostEqual(res['values'][0][hi],expected,places=1)
            self.assertEqual(res['counts'][0][hi],4)
    def test_fake_netcdf_rejected(self):
        with TestClient(app) as client:
            self.assertEqual(client.post('/api/files',files={'file':('fake.nc',b'not netcdf')}).status_code,415)
    def test_timezone_date_boundary_conversion(self):
        self.assertEqual(normalize_tz('ist'),'IST')
        self.assertEqual(format_timestamp('2025-09-15T20:15:08Z','UTC'),'2025-09-15T20:15:08Z')
        self.assertEqual(format_timestamp('2025-09-15T20:15:08Z','IST'),'2025-09-16T01:45:08+05:30')
        with self.assertRaises(ValueError):
            normalize_tz('PST')
    def test_rhohv_aliases_and_metadata_safety(self):
        with tempfile.TemporaryDirectory() as directory:
            path=Path(directory)/'rhohv_aliases.nc';write_fixture(path,True)
            with Dataset(path,'a') as ds:
                cc=ds.createVariable('CC_HV','f4',('n_points',),fill_value=-9999.0)
                cc.units='1';cc.long_name='Cross correlation ratio';cc[:]=0.975
                clutter=ds.createVariable('CCOR','f4',('n_points',),fill_value=-9999.0)
                clutter.units='1';clutter.long_name='Clutter correction flag';clutter[:]=1.0
                out_rng=ds.createVariable('RHO_HV','f4',('n_points',),fill_value=-9999.0)
                out_rng.units='dimensionless';out_rng.valid_min=0.0;out_rng.valid_max=1.0
                vals=np.full(32,0.95,dtype='f4');vals[0]=-0.2;vals[1]=1.5;out_rng[:]=vals
            fields={f['name']:f for f in inspect_netcdf(path)['fields']}
            self.assertIn('CC_HV',fields)
            self.assertIn('RHO_HV',fields)
            self.assertNotIn('CCOR',fields)
            scan=read_scan(path,'RHO_HV',0)
            self.assertIsNone(scan['values'][0][0])
            self.assertIsNone(scan['values'][0][1])
            self.assertAlmostEqual(scan['values'][0][2],0.95,places=3)
    def test_rhohv_colocated_dbz_stats_and_no_dbz_fallback(self):
        with tempfile.TemporaryDirectory() as directory:
            path=Path(directory)/'rho_coloc.nc'
            with Dataset(path,'w') as ds:
                ds.createDimension('time',4);ds.createDimension('range',4);ds.createDimension('sweep',1);ds.createDimension('n_points',16)
                az=ds.createVariable('azimuth','f4',('time',));az.units='degrees';az[:]=[0,90,180,270]
                rng=ds.createVariable('range','f4',('range',));rng.units='kilometers';rng[:]=[1,2,3,4]
                ds.createVariable('elevation','f4',('time',))[:]=[0.5]*4
                ds.createVariable('sweep_start_ray_index','i4',('sweep',))[:]=[0]
                ds.createVariable('sweep_end_ray_index','i4',('sweep',))[:]=[3]
                ds.createVariable('ray_start_index','i4',('time',))[:]=np.arange(4)*4
                ds.createVariable('ray_n_gates','i4',('time',))[:]=4
                dbz=ds.createVariable('DBZ','f4',('n_points',),fill_value=-9999.0);dbz.units='dBZ'
                rho=ds.createVariable('RHOHV','f4',('n_points',),fill_value=-9999.0);rho.units=''
                # 8 background zeros (DBZ masked), 2 non-zero clutter (DBZ masked), 2 weak DBZ=5 dBZ (one 0.0, one 0.8), 4 convective DBZ=30 dBZ (0.99)
                dbz_vals=np.ma.masked_array(np.zeros((4,4),dtype='f4'),mask=np.zeros((4,4),dtype=bool))
                dbz_vals.mask[0:2,:]=True;dbz_vals.mask[2,0:2]=True
                dbz_vals[2,2:4]=5.0;dbz_vals[3,:]=30.0
                dbz[:]=dbz_vals.ravel()
                rho_vals=np.zeros((4,4),dtype='f4')
                rho_vals[2,0:2]=0.65;rho_vals[2,2]=0.0;rho_vals[2,3]=0.80;rho_vals[3,:]=0.99
                rho[:]=rho_vals.ravel()
            res=read_scan(path,'RHOHV',0)
            rm=res['rhohv']
            self.assertEqual(rm['source_dbz_field'],'DBZ')
            self.assertEqual(rm['all']['count'],16)
            self.assertEqual(rm['all']['zero_count'],9)
            self.assertEqual(rm['all']['nonzero_count'],7)
            self.assertEqual(rm['dbz_echo']['count'],6)
            self.assertEqual(rm['dbz_20']['count'],4)
            self.assertAlmostEqual(rm['dbz_20']['mean'],0.99,places=3)
            # Zero values preserved in values array
            self.assertEqual(res['values'][0][0],0.0)
            # Without DBZ variable, graceful fallback
            no_dbz=Path(directory)/'rho_only.nc'
            with Dataset(no_dbz,'w') as ds:
                ds.createDimension('time',4);ds.createDimension('range',4);ds.createDimension('sweep',1);ds.createDimension('n_points',16)
                az=ds.createVariable('azimuth','f4',('time',));az.units='degrees';az[:]=[0,90,180,270]
                rng=ds.createVariable('range','f4',('range',));rng.units='kilometers';rng[:]=[1,2,3,4]
                ds.createVariable('elevation','f4',('time',))[:]=[0.5]*4
                ds.createVariable('sweep_start_ray_index','i4',('sweep',))[:]=[0]
                ds.createVariable('sweep_end_ray_index','i4',('sweep',))[:]=[3]
                ds.createVariable('ray_start_index','i4',('time',))[:]=np.arange(4)*4
                ds.createVariable('ray_n_gates','i4',('time',))[:]=4
                rho=ds.createVariable('RHOHV','f4',('n_points',),fill_value=-9999.0);rho.units='';rho[:]=0.5
            res2=read_scan(no_dbz,'RHOHV',0)
            self.assertIsNone(res2['rhohv']['source_dbz_field'])
            self.assertIsNone(res2['rhohv']['dbz_echo'])
            self.assertNotIn('dbz_valid',res2['rhohv'])
    def test_phidp_radians_qvp_and_api(self):
        with tempfile.TemporaryDirectory() as directory:
            path=Path(directory)/'phidp_rad.nc';write_fixture(path,True)
            with Dataset(path,'a') as ds:
                phi=ds.createVariable('PHI_DP','f4',('n_points',),fill_value=-9999.0)
                phi.units='radians';phi.long_name='Differential phase';phi[:]=np.float32(math.pi/2.0)
            fields={f['name']:f for f in inspect_netcdf(path)['fields']}
            self.assertIn('PHI_DP',fields)
            self.assertEqual(fields['PHI_DP']['units'],'radians')
            scan=read_scan(path,'PHI_DP',0)
            self.assertEqual(scan['field_label'],'Differential Phase (ΦDP)')
            self.assertEqual(scan['units'],'°')
            self.assertAlmostEqual(scan['values'][0][0],90.0,places=2)
            self.assertIn('radians',scan['source'])
            qvp=compute_qvp_single(path,'PHIDP',0)
            self.assertEqual(qvp['units'],'°')
            with TestClient(app) as client:
                with path.open('rb') as handle:
                    up=client.post('/api/files',files={'file':('phidp_rad.nc',handle,'application/x-netcdf')})
                self.assertEqual(up.status_code,200)
                fid=up.json()['id']
                sc=client.get(f'/api/files/{fid}/scan',params={'field':'PHIDP','sweep':0,'tz':'IST'})
                self.assertEqual(sc.status_code,200)
                self.assertEqual(sc.json()['units'],'°')
                self.assertEqual(sc.json()['display_range'],[0.0,180.0])
                qv=client.get(f'/api/files/{fid}/qvp',params={'field':'PHIDP','sweep':0,'tz':'IST'})
                self.assertEqual(qv.status_code,200)
                self.assertEqual(qv.json()['units'],'°')
                self.assertEqual(qv.json()['kind'],'phidp')
                mz=client.get(f'/api/files/{fid}/maxz',params={'field':'PHIDP'})
                self.assertEqual(mz.status_code,422)
                self.assertEqual(client.delete(f'/api/files/{fid}').status_code,200)
    def test_phidp_real_archive_fidelity_and_kdp_relation(self):
        from backend.archive import Archive
        from backend.pipeline import VolumeRef
        from backend.science import _circular_mean_phidp, open_dataset
        from backend.time_utils import parse_utc
        arc=Archive()
        day_dates={d['date'] for d in arc.days()}
        if '2025-09-18' not in day_dates:
            self.skipTest('Mahabaleshwar NetCDF archive not available in test environment')
        _,vol=arc._volume('2025-09-18',62)
        src=vol['source']
        raw_bytes=VolumeRef(src['path'],src['member'],parse_utc(vol['start'])).read_bytes()
        with open_dataset(raw_bytes) as ds:
            start=int(ds.variables['sweep_start_ray_index'][0])
            end=int(ds.variables['sweep_end_ray_index'][0])
            raw_parts=[np.ma.array(ds.variables['PHIDP'][int(ds.variables['ray_start_index'][r]):int(ds.variables['ray_start_index'][r])+int(ds.variables['ray_n_gates'][r])],copy=False) for r in range(start,end+1)]
            raw=np.ma.concatenate(raw_parts).compressed().astype(float)
        full=read_scan(raw_bytes,'PHIDP',0,max_rays=10000,max_gates=10000)
        self.assertEqual(full['stats']['valid_gates'],int(raw.size))
        self.assertAlmostEqual(full['stats']['min'],float(raw.min()),places=1)
        self.assertAlmostEqual(full['stats']['max'],float(raw.max()),places=1)
        self.assertAlmostEqual(full['stats']['mean'],float(_circular_mean_phidp(raw)),places=1)
        res=arc.sweep('2025-09-18',62,'PHIDP',0,tz='IST')
        self.assertEqual(res['units'],'°')
        self.assertEqual(res['field_label'],'Differential Phase (ΦDP)')
        self.assertEqual(res['display_range'],[0.0,180.0])
        kdp=arc.sweep('2025-09-18',62,'KDP',0,tz='IST')
        self.assertEqual(kdp['units'],'°/km')
        with TestClient(app) as client:
            r=client.get('/api/archive/2025-09-18/volumes/62/sweep',params={'field':'PHIDP','sweep':0,'tz':'IST'})
            self.assertEqual(r.status_code,200)
            self.assertEqual(r.json()['units'],'°')
            q=client.get('/api/archive/2025-09-18/qvp',params={'field':'PHIDP','sweep':5,'tz':'IST'})
            self.assertEqual(q.status_code,200)
            self.assertEqual(q.json()['units'],'°')
            self.assertEqual(q.json()['kind'],'phidp')
            self.assertEqual(client.get('/api/archive/2025-09-18/volumes/62/maxz',params={'field':'PHIDP'}).status_code,422)
    def test_phidp_circular_mean_avoids_wrap_bias(self):
        with tempfile.TemporaryDirectory() as directory:
            path=Path(directory)/'phidp_wrap.nc'
            with Dataset(path,'w') as ds:
                ds.createDimension('time',4);ds.createDimension('range',2);ds.createDimension('sweep',1);ds.createDimension('n_points',8)
                az=ds.createVariable('azimuth','f4',('time',));az.units='degrees';az[:]=[0,90,180,270]
                rng=ds.createVariable('range','f4',('range',));rng.units='kilometers';rng[:]=[10,20]
                ds.createVariable('elevation','f4',('time',))[:]=[30.0]*4
                ds.createVariable('sweep_start_ray_index','i4',('sweep',))[:]=[0]
                ds.createVariable('sweep_end_ray_index','i4',('sweep',))[:]=[3]
                ds.createVariable('ray_start_index','i4',('time',))[:]=np.arange(4)*2
                ds.createVariable('ray_n_gates','i4',('time',))[:]=2
                phi=ds.createVariable('PHIDP','f4',('n_points',),fill_value=-9999.0);phi.units='deg'
                # Wrapped mod-180 boundary values 178 deg and 2 deg -> circular mean is 0 deg (not 90 deg!)
                vals=np.array([[178.0,178.0],[178.0,178.0],[2.0,2.0],[2.0,2.0]],dtype='f4')
                phi[:]=vals.ravel()
            scan=read_scan(path,'PHIDP',0)
            self.assertEqual(scan['stats']['mean'],0.0)
            qvp=compute_qvp_single(path,'PHIDP',0)
            hi=min(range(len(qvp['heights_km'])),key=lambda i:abs(qvp['heights_km'][i]-5.1))
            self.assertAlmostEqual(qvp['values'][0][hi],0.0,places=2)

if __name__=='__main__': unittest.main()
