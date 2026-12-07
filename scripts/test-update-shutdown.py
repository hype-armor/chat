#!/usr/bin/env python3
"""Exercise update.sh with fake Docker and Git; never contact live services."""
import fcntl
import json
import os
from pathlib import Path
import subprocess
import tempfile

script = (Path(__file__).resolve().parents[1] / 'update.sh').read_text()
with tempfile.TemporaryDirectory(prefix='chat-update-test-') as tmp:
    root = Path(tmp)
    for directory in ('scripts', 'bin', 'state'):
        (root / directory).mkdir()
    (root / 'update.sh').write_text(script)
    (root / 'README.md').write_text('fixture')
    (root / 'LICENSE').write_text('fixture license\n')
    (root / '.env').write_text('CHAT_VAPID_PRIVATE_KEY=synthetic\nCOMPOSE_PROFILES=echo\nCHAT_UPDATE_IRC=true\n')
    build = root / 'scripts/compose-build.sh'
    build.write_text('''#!/bin/sh
case "$*" in "server web"|web) ;; *) exit 1 ;; esac
echo BUILD >> "$LOG"
printf 'BUILD_IRC %s\\nBUILD_SERVICES %s\\n' "${CHAT_UPDATE_IRC?}" "$*" >> "$LOG"
[ "${CHANGE_CONFIG:-0}" != 1 ] || touch config-drift
[ "${CHANGE_LICENSE:-0}" != 1 ] || echo 'license changed during build' >> LICENSE
[ "${FAIL_BUILD:-0}" != 1 ]
''')
    build.chmod(0o755)
    git = root / 'bin/git'
    git.write_text('''#!/usr/bin/env python3
import os, sys
args = sys.argv[1:]
if args[:2] == ['rev-parse', '--git-path']: print('state')
elif args[:2] == ['ls-files', '-z']: sys.stdout.buffer.write(b'README.md\\0LICENSE\\0')
elif args[:2] == ['pull', '--ff-only']:
 with open(os.environ['LOG'], 'a') as f: f.write('PULL\\n')
else: raise SystemExit('unexpected git ' + str(args))
''')
    git.chmod(0o755)
    docker = root / 'bin/docker'
    docker.write_text('''#!/usr/bin/env python3
import json, os, sys
from pathlib import Path
args = sys.argv[1:]
with open(os.environ['LOG'], 'a') as f: f.write('DOCKER ' + json.dumps(args) + '\\n')
assert os.environ.get('COMPOSE_PROFILES') == '', 'inherited Compose profile'
if 'config' in args:
 services = {s: {'build': {'context': '.'}, 'image': 'chat-' + s} for s in ['server', 'web']}
 if 'deploy/compose/docker-compose.irc.yml' in args:
  services['web']['build']['dockerfile'] = 'deploy/docker/web-irc.Dockerfile'
  choice = 'false' if Path('config-drift').exists() else 'true'
  services['web']['build']['args'] = {'VITE_EXPERIMENTAL_GROUP_TOPICS': choice}
 print(json.dumps({'name': 'chat', 'services': services}))
elif 'ps' in args:
 print('server\\nweb\\n' + ('https' if os.environ.get('HTTPS') == '1' else ''))
elif args[:2] == ['image', 'inspect']: print('synthetic-image')
''')
    docker.chmod(0o755)
    sudo = root / 'bin/sudo'
    sudo.write_text('#!/bin/sh\nunset CHAT_UPDATE_IRC\nexec "$@"\n')
    sudo.chmod(0o755)
    log = root / 'commands.log'
    env = {**os.environ, 'PATH': str(root / 'bin') + os.pathsep + os.environ['PATH'], 'LOG': str(log), 'COMPOSE_PROFILES': 'echo'}
    env.pop('CHAT_UPDATE_IRC', None)
    # A deployment must not prune the shared builder, even with the old
    # retention override set. Other projects can use the same builder cache.
    env['CHAT_BUILD_CACHE_MAX_AGE'] = '1h'
    irc_overlay = 'deploy/compose/docker-compose.irc.yml'
    for https, irc in (('0', None), ('1', 'false'), ('1', 'true')):
        log.write_text('')
        run_env = {**env, 'HTTPS': https}
        if irc is not None:
            run_env['CHAT_UPDATE_IRC'] = irc
        result = subprocess.run(['bash', str(root / 'update.sh'), '--force'], env=run_env, text=True, capture_output=True, timeout=15)
        assert result.returncode == 0, (result.stdout, result.stderr)
        lines = log.read_text().splitlines()
        commands = [(i, json.loads(line[7:])) for i, line in enumerate(lines) if line.startswith('DOCKER ')]
        assert f'BUILD_IRC {irc or "false"}' in lines, lines
        for _, args in commands:
            if args[0] == 'compose':
                assert (irc_overlay in args) == (irc == 'true'), args
                if irc_overlay in args:
                    assert args.index(irc_overlay) > args.index('deploy/compose/docker-compose.yml'), args
        assert not any(args[:2] == ['buildx', 'prune'] for _, args in commands), commands
        down = [(i, args) for i, args in commands if 'down' in args]
        up = [(i, args) for i, args in commands if 'up' in args]
        assert len(down) == len(up) == 1 and lines.index('BUILD') < down[0][0] < up[0][0], lines
        assert '-v' not in down[0][1] and '--volumes' not in down[0][1]
        assert '--no-deps' not in up[0][1] and '--no-build' in up[0][1]
        assert '--env-file' in down[0][1] and '--env-file' in up[0][1]
        assert ('https' in up[0][1]) == (https == '1'), up
        assert [i for i, args in commands if any('echo' in arg for arg in args)] == [down[0][0]], commands
    # The last successful update used the opt-in build. Changing the switch
    # must rebuild only web; retaining it can reuse the matching image.
    for irc, rebuild in (('false', True), ('true', True), ('true', False), ('false', True)):
        log.write_text('')
        result = subprocess.run(['bash', str(root / 'update.sh')], env={**env, 'CHAT_UPDATE_IRC': irc}, text=True, capture_output=True, timeout=15)
        assert result.returncode == 0, (result.stdout, result.stderr)
        builds = [line for line in log.read_text().splitlines() if line.startswith('BUILD_SERVICES ')]
        assert builds == (['BUILD_SERVICES web'] if rebuild else []), builds
    for irc in ('false', 'true'):
        run_env = {**env, 'CHAT_UPDATE_IRC': irc}
        deploy = ['bash', str(root / 'update.sh')]
        result = subprocess.run(deploy, env=run_env, text=True, capture_output=True, timeout=15)
        assert result.returncode == 0, (result.stdout, result.stderr)
        (root / 'LICENSE').write_text(f'updated fixture license ({irc})\n')
        log.write_text('')
        result = subprocess.run(deploy, env=run_env, text=True, capture_output=True, timeout=15)
        assert result.returncode == 0, (result.stdout, result.stderr)
        builds = [line for line in log.read_text().splitlines() if line.startswith('BUILD_SERVICES ')]
        assert builds == ['BUILD_SERVICES web'], builds
        before = (root / 'state/web').read_bytes()
        log.write_text('')
        result = subprocess.run([*deploy, '--force'], env={**run_env, 'CHANGE_LICENSE': '1'}, text=True, capture_output=True, timeout=15)
        assert result.returncode != 0 and 'Build inputs changed' in result.stderr, (result.stdout, result.stderr)
        assert not any('"down"' in line or '"up"' in line for line in log.read_text().splitlines())
        assert (root / 'state/web').read_bytes() == before
    for invalid in ('', 'TRUE', ' true'):
        log.write_text('')
        result = subprocess.run(['bash', str(root / 'update.sh')], env={**env, 'CHAT_UPDATE_IRC': invalid}, text=True, capture_output=True, timeout=15)
        assert result.returncode == 2 and 'CHAT_UPDATE_IRC must be true or false' in result.stderr
        assert log.read_text() == ''
    log.write_text('')
    result = subprocess.run(['bash', str(root / 'update.sh'), '--force'], env={**env, 'CHAT_UPDATE_IRC': 'true', 'CHANGE_CONFIG': '1'}, text=True, capture_output=True, timeout=15)
    assert result.returncode != 0 and 'Build inputs changed' in result.stderr, (result.stdout, result.stderr)
    assert not any('"down"' in line or '"up"' in line for line in log.read_text().splitlines())
    (root / 'config-drift').unlink()
    log.write_text('')
    result = subprocess.run(['bash', str(root / 'update.sh'), '--force'], env={**env, 'FAIL_BUILD': '1'}, text=True, capture_output=True, timeout=15)
    assert result.returncode != 0
    assert not any('"down"' in line or '"prune"' in line for line in log.read_text().splitlines())
    log.write_text('')
    result = subprocess.run(['bash', str(root / 'update.sh'), '--force', '--build-only'], env=env, text=True, capture_output=True, timeout=15)
    assert result.returncode == 0, (result.stdout, result.stderr)
    assert 'BUILD' in log.read_text().splitlines()
    assert not any('"down"' in line or '"up"' in line or '"prune"' in line for line in log.read_text().splitlines())
    # A supervisor keeps the same lock across the build and deployment phases.
    log.write_text('')
    with (root / 'state/lock').open('w') as lock:
        fcntl.flock(lock.fileno(), fcntl.LOCK_EX | fcntl.LOCK_NB)
        inherited = {**env, 'CHAT_UPDATE_LOCK_FD': str(lock.fileno())}
        result = subprocess.run(['bash', str(root / 'update.sh'), '--force', '--build-only'], env=inherited, pass_fds=(lock.fileno(),), text=True, capture_output=True, timeout=15)
        assert result.returncode == 0, (result.stdout, result.stderr)
        assert 'BUILD' in log.read_text().splitlines()
        # A different descriptor cannot bypass the update lock.
        with (root / 'other-lock').open('w') as other:
            invalid = {**env, 'CHAT_UPDATE_LOCK_FD': str(other.fileno())}
            result = subprocess.run(['bash', str(root / 'update.sh'), '--build-only'], env=invalid, pass_fds=(other.fileno(),), text=True, capture_output=True, timeout=15)
            assert result.returncode != 0
    # Any marker blocks each separate invocation, including build-only and an
    # inherited lock. The updater must not modify the marker or call Git/Docker.
    marker = root / 'state/maintenance-in-progress'
    marker.write_text('in progress\n')
    for args in ([], ['--force'], ['--build-only']):
        log.write_text('')
        result = subprocess.run(['bash', str(root / 'update.sh'), *args], env=env, text=True, capture_output=True, timeout=15)
        assert result.returncode != 0 and 'Maintenance marker' in result.stderr, (result.stdout, result.stderr)
        assert log.read_text() == '' and marker.read_text() == 'in progress\n'
    with (root / 'state/lock').open('w') as lock:
        fcntl.flock(lock.fileno(), fcntl.LOCK_EX | fcntl.LOCK_NB)
        inherited = {**env, 'CHAT_UPDATE_LOCK_FD': str(lock.fileno())}
        result = subprocess.run(['bash', str(root / 'update.sh'), '--build-only'], env=inherited, pass_fds=(lock.fileno(),), text=True, capture_output=True, timeout=15)
        assert result.returncode != 0 and log.read_text() == ''
    marker.unlink()
    marker.symlink_to(root / 'missing-target')
    result = subprocess.run(['bash', str(root / 'update.sh')], env=env, text=True, capture_output=True, timeout=15)
    assert result.returncode != 0 and log.read_text() == '' and marker.is_symlink()
    marker.unlink()
    marker.mkdir()
    result = subprocess.run(['bash', str(root / 'update.sh')], env=env, text=True, capture_output=True, timeout=15)
    assert result.returncode != 0 and log.read_text() == '' and marker.is_dir()
    marker.rmdir()
    log.write_text('')
    result = subprocess.run(['bash', str(root / 'update.sh'), '--dry-run'], env=env, text=True, capture_output=True, timeout=15)
    assert result.returncode == 0, (result.stdout, result.stderr)
    assert not any('"down"' in line or '"up"' in line or '"prune"' in line for line in log.read_text().splitlines())
print('PASS: build-before-down, profiles, volume safety, failed build, build-only, locks, dry run, IRC opt-in and config/license drift')
