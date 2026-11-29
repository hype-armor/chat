"""Synthetic coordinator with real private filesystem gates, never a deployment.

Only the journal and marker filesystem operations are real. Docker, systemd,
backup, migration, and runtime effects are injected simulations. The fresh gate
bridge below asserts test authority; it cannot establish deployment authority,
continuous writer exclusion, daemon containment, or host power-loss safety.
"""
import importlib.util
import json
import os
from pathlib import Path
import signal
import tempfile
import time
import unittest
from unittest import mock
import uuid

from test_username_migration_docker_fence import Daemon, container
from username_migration_docker_fence import DockerFence, FenceError
from username_migration_fence_gate_adapter import AdapterError, SyntheticFreshIntent, TestGateAdapter
from username_migration_systemd_gate import SystemdGate
from username_migration_update_gate import UpdateGate, UpdateGateError

spec = importlib.util.spec_from_file_location(
    'real_gate_components', Path(__file__).with_name('username-migration-orchestrator-components.py'))
components = importlib.util.module_from_spec(spec)
spec.loader.exec_module(components)


class SyntheticCoordinator(components.Orchestrator):
    def _preflight(self):
        pass  # This subclass exists only in this test file.


class FreshTestBridge:
    """Supply explicit first-attempt authority, never infer it from missing files."""
    def __init__(self, adapter, fresh):
        self.adapter, self.fresh = adapter, fresh
        self.operation_id = adapter.operation_id

    def fence_directory_identity(self):
        return self.adapter.fence_directory_identity()

    def engage_initial(self):
        if self.fresh:
            self.fresh = False
            self.adapter.engage_initial(fresh_intent=SyntheticFreshIntent(self.operation_id))
        else:
            self.adapter.engage(resume=True)

    def verify(self):
        return self.adapter.verify()


class DurableFakeDaemon(Daemon):
    """Persist simulated container effects across controller process death.

    This models completed effects only, not asynchronous daemon work or crashes
    during fake state publication. Each fixture has one sequential caller.
    """
    def __init__(self, rows, path):
        super().__init__(rows)
        self.path = path
        self.persist()

    def persist(self):
        temporary = self.path.with_suffix('.tmp')
        with temporary.open('w') as stream:
            json.dump(self.rows, stream)
            stream.flush()
            os.fsync(stream.fileno())
        temporary.replace(self.path)
        fd = os.open(self.path.parent, os.O_RDONLY | os.O_DIRECTORY)
        try:
            os.fsync(fd)
        finally:
            os.close(fd)

    def refresh(self):
        self.rows = json.loads(self.path.read_text())

    def __call__(self, args, **kwargs):
        self.refresh()
        try:
            return super().__call__(args, **kwargs)
        finally:
            self.persist()  # A lost reply can follow a completed fake effect.


class Backend:
    def __init__(self, case, journal, *, fresh=False):
        self.case, self.journal = case, journal
        self.events = []
        self.before = {}
        self.adapter = case.adapter(journal)
        self.bridge = FreshTestBridge(self.adapter, fresh)
        self.docker = DockerFence(case.ffd, 'chat', case.ids, 'db', {'pg', 'blob'},
            {'chat_net'}, 'db', [self.bridge], case.daemon, operation_id=case.op,
            stop_order=['server', 'seaweed', 'db'], clean_drain_services={'server'})

    def effect(self, name):
        callback = self.before.get(name)
        if callback:
            callback()
        self.events.append(name)

    def capture(self): self.effect('capture')
    def fence(self):
        # Record the callback only after the real gates and simulated stops pass.
        self.docker.engage()
        self.effect('fence')
    def backup(self): self.effect('backup')
    def verify_recovery_set(self):
        self.adapter.verify()
        self.effect('verify')
    def migrate(self): self.effect('migrate')
    def start_new(self): self.effect('start_new')
    def open_new(self):
        self.case.assertEqual(self.journal.load()['phase'], 'committed')
        self.effect('open_new')
    def verify_and_restore(self):
        self.adapter.verify()
        self.effect('restore')
    def restore_old_runtime(self):
        self.adapter.verify()
        self.effect('stage_old')  # No simulated writer admission here.


class RealGateCoordinatorTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.root = Path(self.tmp.name)
        for name in ('journal', 'fence', 'update', 'state', 'unit', 'other'):
            (self.root / name).mkdir(mode=0o700)
        self.ffd = os.open(self.root / 'fence', os.O_RDONLY | os.O_DIRECTORY)
        self.ufd = os.open(self.root / 'update', os.O_RDONLY | os.O_DIRECTORY)
        self.addCleanup(os.close, self.ffd)
        self.addCleanup(os.close, self.ufd)
        self.op = str(uuid.uuid4())
        self.marker = self.root / 'state' / 'marker'
        self.update_marker = self.root / 'update' / UpdateGate.MARKER
        self.dropin = self.root / 'unit' / 'gate.conf'
        self.dropin.write_text('[Unit]\nConditionPathExists=!' + str(self.marker) + '\n')
        self.manager_calls = []
        self.ids = {'server': 'a' * 64, 'seaweed': 'b' * 64, 'db': 'c' * 64}
        rows = [container(self.ids['server'], 'server'),
                container(self.ids['seaweed'], 'seaweed', 'blob'),
                container(self.ids['db'], 'db', 'pg')]
        rows[1]['Mounts'][0]['Destination'] = '/data'
        self.daemon = DurableFakeDaemon(rows, self.root / 'fake-docker.json')
        blob = dict(self.daemon.volume, Name='blob', Mountpoint='/var/lib/docker/volumes/blob/_data')
        self.daemon.volumes['blob'] = blob

    def manager(self, args):
        self.manager_calls.append(args)
        if args == ['daemon-reload']:
            return ''
        self.assertEqual(args[0], 'show')
        return ('LoadState=loaded\nFragmentPath=/etc/systemd/system/pi-chat.service\n'
                f'DropInPaths={self.dropin}\nConditions={{ type=ConditionPathExists ; '
                f'trigger=no ; negate=yes ; path={self.marker} ; state=failed }}\n')

    def adapter(self, journal):
        return TestGateAdapter(journal, self.ffd, UpdateGate(self.ufd, self.op),
            SystemdGate(self.op, runner=self.manager, marker=str(self.marker),
                dropin=str(self.dropin), trusted_root=str(self.root)))

    def journal(self):
        return components._journal.Journal(self.root / 'journal')

    def markers(self):
        return [(p.read_bytes(), p.stat().st_dev, p.stat().st_ino)
                for p in (self.update_marker, self.marker, self.dropin)]

    def assert_markers(self):
        self.assertEqual(self.marker.read_text(), self.op + '\n')
        self.assertEqual(self.update_marker.read_text(), self.op + '\n')
        self.assertTrue(self.dropin.exists())

    def stage(self, journal, phase='migrate'):
        journal.begin(self.op)
        journal.advance('fence')
        backend = Backend(self, journal, fresh=True)
        backend.fence()
        for step in ('backup', 'migrate', 'start_new', 'committed'):
            if phase == 'fence':
                break
            journal.advance(step)
            if step == phase:
                break
        return backend

    def test_complete_keeps_gates_and_commits_before_ingress(self):
        with self.journal() as journal:
            backend = Backend(self, journal, fresh=True)
            SyntheticCoordinator(journal, backend).run(self.op)
            self.assertEqual(journal.load()['phase'], 'complete')
            self.assertEqual(backend.events, ['capture', 'fence', 'backup', 'verify',
                'migrate', 'start_new', 'verify', 'open_new'])
            stops = [c[-1] for c in self.daemon.calls if c[3:5] == ['container', 'stop']]
            self.assertEqual(stops, [self.ids[s] for s in ('server', 'seaweed', 'db')])
            self.assert_markers()

    def test_missing_or_foreign_gate_blocks_recovery_without_recreation(self):
        for target in ('systemd', 'update', 'dropin'):
            for damage in ('missing', 'foreign'):
                with self.subTest(target=target, damage=damage):
                    # Each mutation uses a separate private operation.
                    case = RealGateCoordinatorTests()
                    case.setUp()
                    try:
                        with case.journal() as journal:
                            case.stage(journal)
                        path = {'systemd': case.marker, 'update': case.update_marker,
                                'dropin': case.dropin}[target]
                        if damage == 'missing':
                            path.unlink()
                        else:
                            path.write_text(str(uuid.uuid4()) + '\n')
                        before = path.read_bytes() if path.exists() else None
                        calls = len(case.daemon.calls)
                        with case.journal() as journal:
                            backend = Backend(case, journal)
                            with case.assertRaises(FenceError):
                                SyntheticCoordinator(journal, backend).recover()
                            case.assertEqual(journal.load()['phase'], 'rollback')
                            case.assertEqual(backend.events, [])
                        case.assertEqual(len(case.daemon.calls), calls)
                        case.assertEqual(path.read_bytes() if path.exists() else None, before)
                    finally:
                        case.doCleanups()

    def test_gate_loss_after_backup_blocks_migration_and_ingress(self):
        with self.journal() as journal:
            backend = Backend(self, journal, fresh=True)
            backend.before['backup'] = self.marker.unlink
            with self.assertRaises(FenceError):
                SyntheticCoordinator(journal, backend).run(self.op)
            self.assertEqual(journal.load()['phase'], 'rollback')
            self.assertEqual(backend.events, ['capture', 'fence', 'backup'])
            self.assertFalse(self.marker.exists())
            self.assertTrue(self.update_marker.exists())

    def test_foreign_docker_intent_blocks_recovery_before_docker_calls(self):
        with self.journal() as journal:
            self.stage(journal)
        intent = self.root / 'fence' / 'docker-fence.json'
        state = json.loads(intent.read_text())
        state['operation_id'] = str(uuid.uuid4())
        intent.write_text(json.dumps(state))
        original = self.markers()
        calls = len(self.daemon.calls)
        with self.journal() as journal:
            backend = Backend(self, journal)
            with self.assertRaises(FenceError):
                SyntheticCoordinator(journal, backend).recover()
            self.assertEqual(journal.load()['phase'], 'rollback')
            self.assertEqual(backend.events, [])
        self.assertEqual(self.markers(), original)
        self.assertEqual(len(self.daemon.calls), calls)
        self.assertEqual(json.loads(intent.read_text()), state)

    def test_wrong_operation_or_fence_directory_has_no_docker_effects(self):
        with self.journal() as journal:
            self.stage(journal, 'fence')
            backend = Backend(self, journal)
            original = self.markers()
            calls = len(self.daemon.calls)
            with mock.patch.object(backend.adapter, 'operation_id', str(uuid.uuid4())):
                with self.assertRaises(AdapterError):
                    backend.adapter.verify()
            with mock.patch.object(backend.bridge, 'operation_id', str(uuid.uuid4())):
                with self.assertRaisesRegex(FenceError, 'Gate operation mismatch'):
                    DockerFence(self.ffd, 'chat', self.ids, 'db', {'pg', 'blob'}, {'chat_net'},
                        'db', [backend.bridge], self.daemon, operation_id=self.op,
                        stop_order=['server', 'seaweed', 'db'], clean_drain_services={'server'})
            other = os.open(self.root / 'other', os.O_RDONLY | os.O_DIRECTORY)
            try:
                with self.assertRaisesRegex(FenceError, 'directory mismatch'):
                    DockerFence(other, 'chat', self.ids, 'db', {'pg', 'blob'}, {'chat_net'},
                        'db', [backend.bridge], self.daemon, operation_id=self.op,
                        stop_order=['server', 'seaweed', 'db'], clean_drain_services={'server'})
            finally:
                os.close(other)
            self.assertEqual(self.markers(), original)
            self.assertEqual(len(self.daemon.calls), calls)

    def test_lost_stop_reply_requires_inspection_before_next_stop(self):
        self.lost_reply('stop')

    def test_lost_restart_update_reply_requires_inspection_before_next_stop(self):
        self.lost_reply('update')

    def lost_reply(self, command):
        with self.journal() as journal:
            journal.begin(self.op)
            journal.advance('fence')
            backend = Backend(self, journal, fresh=True)
            self.daemon.lose = ['container', command]
            with self.assertRaises(FenceError):
                backend.fence()
            self.assert_markers()
            if command == 'stop':
                self.assertFalse(self.daemon.rows[self.ids['server']]['State']['Running'])
            else:
                self.assertTrue(any(row['HostConfig']['RestartPolicy']['Name'] == 'no'
                                    for row in self.daemon.rows.values()))
            self.assertTrue(self.daemon.rows[self.ids['seaweed']]['State']['Running'])
            self.assertTrue(self.daemon.rows[self.ids['db']]['State']['Running'])
        before = len(self.daemon.calls)
        with self.journal() as journal:
            backend = Backend(self, journal)
            with self.assertRaises(components.Unavailable):
                SyntheticCoordinator(journal, backend).recover()
            self.assertEqual(journal.load()['phase'], 'old_ready')
            self.assertEqual(backend.events, ['fence', 'stage_old'])
        later = self.daemon.calls[before:]
        first_stop = next(i for i, c in enumerate(later) if c[3:5] == ['container', 'stop'])
        self.assertTrue(any(c[3:5] == ['container', 'inspect'] for c in later[:first_stop]))
        self.assert_markers()

    def test_failed_commit_before_publication_stops_effects_then_reopens_for_restore(self):
        with self.journal() as journal:
            backend = Backend(self, journal, fresh=True)
            real_replace = os.replace
            def replace(source, destination, **kwargs):
                state = json.loads((self.root / 'journal' / source).read_text())['state']
                if state['phase'] == 'committed':
                    raise OSError('synthetic commit publication failure')
                return real_replace(source, destination, **kwargs)
            with mock.patch.object(os, 'replace', side_effect=replace):
                with self.assertRaises(OSError):
                    SyntheticCoordinator(journal, backend).run(self.op)
            self.assertNotIn('open_new', backend.events)
            self.assertNotIn('restore', backend.events)
            self.assert_markers()
        with self.journal() as journal:
            backend = Backend(self, journal)
            with self.assertRaises(components.Unavailable):
                SyntheticCoordinator(journal, backend).recover()
            self.assertEqual(backend.events, ['fence', 'restore', 'stage_old'])
            self.assertEqual(journal.load()['phase'], 'old_ready')

    def test_visible_commit_after_failed_directory_sync_never_restores(self):
        with self.journal() as journal:
            backend = Backend(self, journal, fresh=True)
            real_fsync = os.fsync
            def fsync(fd):
                if fd == journal.dirfd:
                    state = json.loads((self.root / 'journal' / 'state.json').read_text())['state']
                    if state['phase'] == 'committed':
                        raise OSError('commit is visible but directory sync failed')
                return real_fsync(fd)
            with mock.patch.object(os, 'fsync', side_effect=fsync):
                with self.assertRaises(OSError):
                    SyntheticCoordinator(journal, backend).run(self.op)
            self.assertTrue(journal.failed)
            self.assertNotIn('open_new', backend.events)
            self.assertNotIn('restore', backend.events)
        original = self.markers()
        calls = len(self.daemon.calls)
        with self.journal() as journal:
            backend = Backend(self, journal)
            SyntheticCoordinator(journal, backend).recover()
            self.assertEqual(journal.load()['phase'], 'committed')
            self.assertEqual(backend.events, [])
        self.assertEqual(self.markers(), original)
        self.assertEqual(len(self.daemon.calls), calls)

    def test_old_ready_retry_never_restores_or_releases(self):
        with self.journal() as journal:
            self.stage(journal)
            backend = Backend(self, journal)
            with self.assertRaises(components.Unavailable):
                SyntheticCoordinator(journal, backend).recover()
            self.assertEqual(backend.events, ['fence', 'restore', 'stage_old'])
        original = self.markers()
        calls = len(self.daemon.calls)
        for _ in range(2):
            with self.journal() as journal:
                backend = Backend(self, journal)
                with self.assertRaises(components.Unavailable):
                    SyntheticCoordinator(journal, backend).recover()
                self.assertEqual(journal.load()['phase'], 'old_ready')
                self.assertEqual(backend.events, [])
                with self.assertRaisesRegex(UpdateGateError, 'automatic release disabled'):
                    backend.adapter.clear_old_ready()
            self.assertEqual(self.markers(), original)
            self.assertEqual(len(self.daemon.calls), calls)

    @unittest.skipUnless(hasattr(os, 'fork'), 'requires fork and SIGKILL')
    def test_controller_sigkill_keeps_gates_and_recovery_requires_reopen(self):
        pid = os.fork()
        if pid == 0:
            try:
                with self.journal() as journal:
                    backend = Backend(self, journal, fresh=True)
                    backend.before['backup'] = lambda: os.kill(os.getpid(), signal.SIGKILL)
                    SyntheticCoordinator(journal, backend).run(self.op)
            finally:
                os._exit(2)
        deadline = time.monotonic() + 15
        while True:
            waited, status = os.waitpid(pid, os.WNOHANG)
            if waited == pid:
                break
            if time.monotonic() >= deadline:
                try:
                    os.kill(pid, signal.SIGKILL)
                except ProcessLookupError:
                    pass
                os.waitpid(pid, 0)
                self.fail('controller did not reach the SIGKILL boundary within 15 seconds')
            time.sleep(0.01)
        self.assertTrue(os.WIFSIGNALED(status))
        self.assertEqual(os.WTERMSIG(status), signal.SIGKILL)
        self.assert_markers()
        original = self.markers()
        # Read durable simulated effects from the killed controller. This does
        # not establish containment of work accepted by a real Docker daemon.
        self.daemon.refresh()
        self.assertTrue(all(not row['State']['Running'] for row in self.daemon.rows.values()))
        self.assertTrue(all(row['HostConfig']['RestartPolicy']['Name'] == 'no'
                            for row in self.daemon.rows.values()))
        with self.journal() as journal:
            self.assertEqual(journal.load()['phase'], 'backup')
            backend = Backend(self, journal)
            with self.assertRaises(components.Unavailable):
                SyntheticCoordinator(journal, backend).recover()
            self.assertEqual(backend.events, ['fence', 'stage_old'])
            self.assertEqual(journal.load()['phase'], 'old_ready')
        self.assertEqual(self.markers(), original)

    def test_production_entry_still_refuses_before_any_effect(self):
        with self.journal() as journal:
            backend = Backend(self, journal, fresh=True)
            with self.assertRaises(components.Unavailable):
                components.Orchestrator(journal, backend).run(self.op)
            self.assertIsNone(journal.load())
            self.assertEqual(backend.events, [])
            self.assertEqual(self.daemon.calls, [])
            self.assertEqual(self.manager_calls, [])
            self.assertFalse(self.marker.exists())
            self.assertFalse(self.update_marker.exists())


if __name__ == '__main__':
    unittest.main()
