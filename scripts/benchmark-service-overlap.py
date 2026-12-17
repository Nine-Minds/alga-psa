"""Manual disposable runner only. Never starts the application or its workers."""
import concurrent.futures
from datetime import datetime
import json
import os
from pathlib import Path
import re
import secrets
import subprocess
import tempfile
import time


def docker(*args, limit=150):
    return subprocess.check_output(['docker', *args], timeout=limit, text=True).strip()


def require(condition, message):
    if not condition:
        raise ValueError(message)


def identity(container):
    return json.loads(docker('inspect', '--type', 'container', container))[0]


def successful_exit(cid, seconds=120):
    require(re.fullmatch('[0-9a-f]{64}', cid), 'Expected one exact setup ID')
    code = docker('wait', cid, limit=seconds)
    state = identity(cid)
    status = state['State']
    require(state['Id'] == cid and code == '0' and status['ExitCode'] == 0
            and status['Status'] == 'exited' and not status['OOMKilled']
            and not status['Error'] and state['RestartCount'] == 0,
            'Setup failed or returned inconsistent state')
    return status['FinishedAt']


def challenge(cid, error):
    try:
        successful_exit(cid, 1)
    except error:
        return
    raise ValueError('Expected setup rejection')


def main():
    require(os.environ.get('GITHUB_ACTIONS') == 'true' and
            os.environ.get('GITHUB_EVENT_NAME') == 'workflow_dispatch' and
            os.environ.get('GITHUB_WORKFLOW') == 'CI build experiments' and
            subprocess.check_output(['git', 'rev-parse', 'HEAD'], text=True).strip() == os.environ['GITHUB_SHA'],
            'Expected a manual benchmark checkout')
    mode = os.environ['PROFILE']
    duration = int(os.environ['DURATION'])
    require(duration in (15, 20, 25), 'Unexpected workload duration')
    require(mode in ('serial', 'overlap'), 'Unknown profile')
    work = Path(tempfile.mkdtemp(dir=os.environ['RUNNER_TEMP']))
    work.chmod(0o755)
    (work/'postgres_password').write_text(secrets.token_hex(24))
    (work/'postgres_password').chmod(0o600)
    pg = subprocess.check_output(['node', '--input-type=module', '-e',
        "import {pinnedImage} from './scripts/lib/pinned-images.mjs'; console.log(pinnedImage('pgvector'))"],text=True).strip()
    require('@sha256:' in pg, 'Expected the pinned Postgres image')
    temporal = 'temporalio/auto-setup:1.24.2'
    mail = 'greenmail/standalone:2.1.8'
    network = 'trial-' + secrets.token_hex(6)
    docker('network', 'create', '--internal', network)
    require(docker('network', 'inspect', '-f', '{{.Internal}}', network) == 'true', 'Isolation failed')
    common = ('--network', network, '--security-opt=no-new-privileges', '-v', f'{work}:/run/secrets:ro')
    trace = dict(profile=mode, duration=duration, head=os.environ['GITHUB_SHA'])
    start = time.monotonic()
    def mark(key):
        trace[key] = round(time.monotonic()-start, 3)
    def pull(image, key):
        docker('pull', '-q', image)
        iid = docker('image', 'inspect', '-f', '{{.Id}}', image)
        require(re.fullmatch('sha256:[0-9a-f]{64}',iid), 'Bad image digest')
        trace[key+'Image'] = iid
        mark(key+'Pulled')
        return iid
    def launch(image, name, args, *cmd):
        cid = docker('run', '-d', '--name', name, *common, *args, image, *cmd)
        require(identity(cid)['Image'] == image, 'Wrong image started')
        return cid
    pgid = pull(pg, 'postgres')
    # Exercise the real permissions script before either service sees the mount.
    docker('run','--rm','--network=none','--user','0:0','--security-opt=no-new-privileges',
           '-v', f'{work}:/host-secrets', '-v', f'{Path.cwd()}/scripts/runtime-permissions.sh:/init.sh:ro',
           '--entrypoint','bash',pgid,'/init.sh')
    require((work/'postgres_password').stat().st_uid == 1000, 'Permissions init failed')
    mark('permissions')
    db = launch(pgid,'postgres',('-v',f'{Path.cwd()}/postgres/alga-postgres-entrypoint.sh:/entry.sh:ro',
        '--entrypoint','/bin/bash','-e','POSTGRES_PASSWORD_FILE=/run/secrets/postgres_password',
        '-e','POSTGRES_INITDB_ARGS=--auth-host=md5 --auth-local=md5'),
        '/entry.sh','postgres','-c','password_encryption=md5','-c','max_connections=200')
    for _ in range(100):
        if subprocess.run(['docker','exec',db,'pg_isready','-h','127.0.0.1','-U','postgres'],
                          stdout=subprocess.DEVNULL,timeout=4).returncode == 0:
            break
        time.sleep(.5)
    else:
        raise ValueError('Postgres did not become ready')
    mark('postgresReady')
    def start_temporal():
        image = pull(temporal,'temporal')
        cid = launch(image,'temporal-dev',('--entrypoint','/bin/sh','-e','DB=postgres12',
            '-e','DB_PORT=5432','-e','POSTGRES_SEEDS=postgres','-e','POSTGRES_USER=postgres',
            '--health-cmd','tctl --address temporal-dev:7233 --namespace default namespace describe',
            '--health-interval=5s','--health-timeout=5s','--health-retries=60','--health-start-period=30s'),
            '-c','export POSTGRES_PWD=$(cat /run/secrets/postgres_password); exec /etc/temporal/entrypoint.sh autosetup')
        for _ in range(240):
            state = identity(cid)['State']
            require(state['Running'], 'Temporal exited')
            if state['Health']['Status'] == 'healthy':
                mark('temporalReady')
                return cid
            time.sleep(.5)
        raise ValueError('Temporal timed out')
    # A bounded write load approximates the measured setup window. It is not
    # a migration test. No tenant, application server or production data exists.
    setup = launch(pgid,'setup',('--entrypoint','bash','-e',f'DURATION={duration}'),'-ec','''
        export PGHOST=postgres PGUSER=postgres
        export PGPASSWORD=$(cat /run/secrets/postgres_password)
        createdb ci_setup
        pgbench -i -s 1 ci_setup
        pgbench -n -c 4 -T "$DURATION" -R 40 ci_setup
        psql -X -v ON_ERROR_STOP=1 -d ci_setup -c "CREATE TABLE completed (id int PRIMARY KEY); INSERT INTO completed VALUES (1)"
        echo 'Setup completed!'
    ''')
    mark('setupStarted')
    with concurrent.futures.ThreadPoolExecutor(2) as pool:
        if mode == 'overlap':
            background = pool.submit(start_temporal)
            mail_pull = pool.submit(pull,mail,'mail')
        else:
            for _ in range(10):
                if not identity(setup)['State']['Running']:
                    break
                time.sleep(10)
        finished = successful_exit(setup)
        mark('exitObserved')
        trace['exitLag'] = round(time.time() - datetime.fromisoformat(finished).timestamp(),3)
        if mode == 'serial':
            pull(mail,'mail')
            frontend = start_temporal()
        else:
            mail_pull.result()
            frontend = background.result()
    mark('joined')
    docker('exec', frontend,'tctl','--address','temporal-dev:7233','--namespace','default','namespace','describe')
    require(docker('exec',db,'bash','-ec',
        'export PGPASSWORD=$(cat /run/secrets/postgres_password); psql -X -h 127.0.0.1 -U postgres -d ci_setup -Atc "select id from completed"')=='1',
        'Missing independent setup marker')
    mark('verified')
    # Log text never authorizes continuation. Check fast failure, timeout and a missing ID.
    failed = docker('run','-d','--network=none','--entrypoint','sh',pgid,'-c','echo "Setup completed!"; exit 17')
    require(docker('wait',failed)=='17','Missing negative exit control')
    challenge(failed, ValueError)
    slow = docker('run','-d','--network=none','--entrypoint','sh',pgid,'-c','echo "Setup completed!"; sleep 4')
    challenge(slow,subprocess.TimeoutExpired)
    successful_exit(slow)
    challenge('0'*64,subprocess.CalledProcessError)
    trace['rejections'] = ['nonzero', 'timeout', 'missing']
    print('MEASURE '+json.dumps(trace,sort_keys=True),flush=True)


if __name__ == '__main__':
    main()
