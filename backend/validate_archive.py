"""Run the data-backed verification suite and fail on missing inputs or skips."""
import unittest

from .archive import Archive


def main():
    available = {day['date'] for day in Archive().days()}
    missing = {'2025-09-15', '2025-09-18', '2025-09-23'} - available
    if missing:
        raise SystemExit('Ingest the original Mahabaleshwar archives first. Missing days: '
                         + ', '.join(sorted(missing)))
    suite = unittest.defaultTestLoader.loadTestsFromNames([
        'backend.test_rainfall.RealArchiveValidationTests',
        'backend.test_science.ScienceTests.test_phidp_real_archive_fidelity_and_kdp_relation',
    ])
    result = unittest.TextTestRunner(verbosity=2).run(suite)
    if result.skipped or not result.wasSuccessful():
        raise SystemExit('Archive validation incomplete.')


if __name__ == '__main__':
    main()
