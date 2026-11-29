#!/usr/bin/env python3
"""Test actual consent-stamp migrations in a disposable PostgreSQL cluster.

This checks schema behavior, not the Rust authorization or replacement path.
"""
import importlib.util
from pathlib import Path
import unittest

HERE = Path(__file__).resolve().parent
spec = importlib.util.spec_from_file_location(
    'pg_prototype', HERE / 'test-presence-account-registry-postgres.py')
pg = importlib.util.module_from_spec(spec)
spec.loader.exec_module(pg)
MIGRATIONS = HERE.parent / 'crates/chat-server/migrations'
STAMP = '0024_presence_replacement_consent_stamp.sql'


class ConsentStamp(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        pg.PostgreSQLRegistry.setUpClass()
        cls.db = pg.PostgreSQLRegistry

    @classmethod
    def tearDownClass(cls):
        pg.PostgreSQLRegistry.tearDownClass()

    def setUp(self):
        self.db.run_sql('DROP SCHEMA public CASCADE; CREATE SCHEMA public;')
        for migration in ['0022_experimental_presence_replacement.sql',
                          '0023_presence_legacy_cutover_guard.sql']:
            self.db.run_sql((MIGRATIONS / migration).read_text())

    scope = """INSERT INTO presence_replacement_scopes
        (sender_device,recipient,direct_id,generation,active_group)
        VALUES ('00000000-0000-0000-0000-000000000001',
                '00000000-0000-0000-0000-000000000002',
                decode('01','hex'),7,decode('aa','hex'));"""
    history = """INSERT INTO presence_replacement_history
        (sender_device,recipient,direct_id,operation,expected,generation,group_id)
        VALUES ('00000000-0000-0000-0000-000000000001',
                '00000000-0000-0000-0000-000000000002',decode('01','hex'),
                '00000000-0000-0000-0000-000000000003',6,7,decode('aa','hex'));"""

    def migrate(self):
        self.db.run_sql((MIGRATIONS / STAMP).read_text())

    def test_populated_migration_never_backfills_or_deletes(self):
        self.db.run_sql(self.scope + self.history)
        self.migrate()
        for table in ['presence_replacement_scopes', 'presence_replacement_history']:
            self.assertEqual(self.db.run_sql(
                f'SELECT generation,consent_generation IS NULL FROM {table};'), '7|t')
        self.assertEqual(self.db.run_sql(
            'SELECT frozen FROM presence_legacy_cutover_guard;'), 'f')
        self.db.run_sql('SELECT presence_freeze_empty_legacy();', False)

    def test_empty_frozen_migration_keeps_write_guard(self):
        self.db.run_sql('SELECT presence_freeze_empty_legacy();')
        self.migrate()
        self.assertEqual(self.db.run_sql(
            'SELECT frozen FROM presence_legacy_cutover_guard;'), 't')
        self.db.run_sql(self.scope, False)
        for table in ['presence_replacement_scopes', 'presence_replacement_history']:
            self.db.run_sql(f'UPDATE {table} SET consent_generation=1;', False)
            self.assertEqual(self.db.run_sql(f'SELECT count(*) FROM {table};'), '0')

    def test_stamp_bounds_and_transaction_abort(self):
        self.db.run_sql(self.scope + self.history)
        self.migrate()
        for table in ['presence_replacement_scopes', 'presence_replacement_history']:
            for invalid in [0, -1, 9007199254740992]:
                self.db.run_sql(f'UPDATE {table} SET consent_generation={invalid};', False)
            self.assertEqual(self.db.run_sql(
                f'SELECT consent_generation IS NULL FROM {table};'), 't')
        self.db.run_sql('BEGIN; UPDATE presence_replacement_scopes SET consent_generation=1; '
                         'UPDATE presence_replacement_history SET consent_generation=1; ROLLBACK;')
        for table in ['presence_replacement_scopes', 'presence_replacement_history']:
            self.assertEqual(self.db.run_sql(
                f'SELECT consent_generation IS NULL FROM {table};'), 't')
            self.db.run_sql(f'UPDATE {table} SET consent_generation=9007199254740991;')


if __name__ == '__main__':
    unittest.main(verbosity=2)
