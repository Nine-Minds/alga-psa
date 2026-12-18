"""Isolated, one-shot Compose test with disposable data and no host ports."""
import json, os, secrets, subprocess, tempfile, time
from pathlib import Path
def cmd(*args,limit=240):
    return subprocess.check_output(args, text=True, timeout=limit).strip()
def compose(*args):
    return cmd('docker-compose','-p','alga-e2e-test',*args)
def docker(*args):
    return cmd('docker',*args)
def main():
    assert os.environ['GITHUB_EVENT_NAME']=='workflow_dispatch' and os.environ['GITHUB_WORKFLOW']=='CI build experiments'
    assert cmd('git','rev-parse','HEAD')==os.environ['GITHUB_SHA']
    mode=os.environ['PROFILE']
    assert mode in ['serial','overlap']
    work=Path(tempfile.mkdtemp(dir=os.environ['RUNNER_TEMP']))
    work.chmod(0o755)
    pw=work/'postgres_password'
    pw.write_text(secrets.token_hex(24))
    pw.chmod(0o600)
    pg=cmd('node','--input-type=module','-e',"import {pinnedImage} from './scripts/lib/pinned-images.mjs'; console.log(pinnedImage('pgvector'))")
    assert '@sha256:'in pg
    docker('pull','-q',pg)
    docker('run','--rm','--network=none','--user','0:0','--security-opt=no-new-privileges',
           '-v',f'{work}:/host-secrets','-v',f'{Path.cwd()}/scripts/runtime-permissions.sh:/init.sh:ro',
           '--entrypoint','bash',pg,'/init.sh')
    assert pw.stat().st_uid==1000
    common=dict(volumes=[f'{pw}:/run/secrets/postgres_password:ro'],security_opt=['no-new-privileges:true'])
    setup="""export PGHOST=postgres PGUSER=postgres
export PGPASSWORD=$$(cat /run/secrets/postgres_password)
createdb ci_setup
pgbench -i -s 1 ci_setup
pgbench -n -c 4 -T 20 -R 40 ci_setup
psql -X -v ON_ERROR_STOP=1 -d ci_setup -c "CREATE TABLE completed (id int PRIMARY KEY); INSERT INTO completed VALUES (1)"
echo 'Setup completed!'"""
    services={
      'postgres':{**common,'image':pg,'entrypoint':['/bin/bash','/entry.sh'],'command':['postgres','-c','password_encryption=md5','-c','max_connections=200'],
        'volumes':common['volumes']+[f'{Path.cwd()}/postgres/alga-postgres-entrypoint.sh:/entry.sh:ro'],
        'environment':dict(POSTGRES_PASSWORD_FILE='/run/secrets/postgres_password',POSTGRES_INITDB_ARGS='--auth-host=md5 --auth-local=md5'),
        'healthcheck':{'test':['CMD','pg_isready','-h','127.0.0.1','-U','postgres'],'interval':'2s','timeout':'5s','retries':30}},
      'setup':{**common,'image':pg,'entrypoint':['bash','-ec'],'command':[setup],'restart':'no'},
      'temporal-dev':{**common,'image':'temporalio/auto-setup:1.24.2','entrypoint':['/bin/sh'],
        'environment':dict(DB='postgres12',DB_PORT='5432',POSTGRES_SEEDS='postgres',POSTGRES_USER='postgres'),
        'command':['-c','export POSTGRES_PWD=$$(cat /run/secrets/postgres_password); exec /etc/temporal/entrypoint.sh autosetup'],
        'healthcheck':{'test':['CMD','tctl','--address','temporal-dev:7233','--namespace','default','namespace','describe'],'interval':'5s','timeout':'5s','retries':60,'start_period':'30s'}},
      'imap-test-server':{'image':'greenmail/standalone:2.1.8','profiles':['test']}}
    path=work/'trial.json'
    os.environ['COMPOSE_FILE']=str(path)
    def write():
        path.write_text(json.dumps(dict(services=services,networks=dict(default=dict(internal=True)))))
    write()
    os.environ['IMAGE_TRANSPORT']='registry'if mode=='overlap'else'artifact'
    def wait():
        cmd('node','scripts/wait-for-install-setup.mjs')
    def reject():
        try:wait()
        except subprocess.CalledProcessError as error:
            assert error.returncode==1
            return
        raise ValueError('Invalid setup accepted')
    compose('up','--no-build','--no-deps','--wait','--wait-timeout','90','-d','postgres')
    assert docker('network','inspect','--format','{{.Internal}}','alga-e2e-test_default')=='true'
    start=time.monotonic()
    compose('up','--no-build','--no-deps','-d','setup')
    cid=compose('ps','--all','-q','setup')
    if mode=='serial':
        while docker('inspect','--format','{{.State.Running}}',cid)=='true':
            time.sleep(10)
    wait()
    elapsed=time.monotonic()-start
    assert docker('wait',cid)=='0'
    if mode=='serial':
        compose('pull','--quiet','imap-test-server')
    else:
        assert docker('inspect','--format','{{.State.Health.Status}}',compose('ps','-q','temporal-dev'))=='healthy'
    compose('up','--no-build','--no-deps','--wait','--wait-timeout','180','-d','temporal-dev')
    compose('exec','-T','temporal-dev','tctl','--address','temporal-dev:7233','--namespace','default','namespace','describe')
    assert compose('exec','-T','postgres','bash','-ec','export PGPASSWORD=$(cat /run/secrets/postgres_password); psql -X -h 127.0.0.1 -U postgres -d ci_setup -Atc "select id from completed"')=='1'
    measured=round(time.monotonic()-start,3)
    images=[docker('image','inspect','-f','{{.Id}}',services[key]['image']) for key in ['postgres','temporal-dev','imap-test-server']]
    assert len(set(images))==3
    for code in [17,0]:
        services['setup']['command']=[f"echo 'Setup completed!'; exit {code}"]
        write()
        compose('up','--no-build','--no-deps','--force-recreate','-d','setup')
        cid=compose('ps','--all','-q','setup')
        assert docker('wait',cid)==str(code)
        if code:reject()
        else:wait()
    compose('rm','-f','setup')
    reject()
    print('MEASURE '+json.dumps(dict(images=images,mode=mode,head=os.environ['GITHUB_SHA'],setup=round(elapsed,3),verified=measured,rejected=['nonzero','missing'],fastExit=True)))
if __name__=='__main__':main()
