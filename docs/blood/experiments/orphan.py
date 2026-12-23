# Kill a release while its `do` is still working, resume, and count provider writes.
import os,sys,json,subprocess,time,shutil,tempfile,signal
root=os.path.dirname(os.path.abspath(__file__)); cmd=json.loads(sys.argv[1])
d=tempfile.mkdtemp(prefix='orphan-'); shutil.copytree(root+'/../../../test/fixtures/project',d,dirs_exist_ok=True,symlinks=True)
os.unlink(d+'/upload'); open(d+'/upload','w').write('''#!/usr/bin/env python3
import sys,json,os,time
i=json.loads(sys.stdin.readline()); w='writes.log'; n=len(open(w).readlines()) if os.path.exists(w) else 0
if sys.argv[1]=='do':
    time.sleep(4)            # still preparing: nothing has reached the provider yet
    open(w,'a').write(f"{time.time():.1f} write by pid {os.getpid()}\\n"); print(json.dumps({"done":True,"evidence":{"deploymentId":i["release"]}}))
else: print(json.dumps({"done":n>0,"evidence":{"deployments":{"web":i["release"]}} if n else {}}))
''')
c=json.load(open(d+'/deploy.json')); c['release']['step_wait_seconds']={'upload':8,'promoting':1}; c['release']['step_timeout_seconds']=30; c['release']['write_settle_ms']=1000; json.dump(c,open(d+'/deploy.json','w'))
env={**os.environ,'GITHUB_ACTIONS':'true','RELEASE_JOURNAL_DIR':'.release-records'}
g=lambda *a:subprocess.run(['git',*a],cwd=d,check=True,capture_output=True)
os.chmod(d+'/upload',0o755); g('init','-q','--template=');g('-c','user.name=F','-c','user.email=f@example.com','commit','-q','--allow-empty','-m','x')
p=subprocess.Popen(cmd+['ship'],cwd=d,env=env,stdout=subprocess.DEVNULL,stderr=subprocess.DEVNULL)
rec=lambda:[json.load(open(f'{d}/.release-records/{f}')) for f in os.listdir(d+'/.release-records') if f.startswith('rel_') and f.endswith('.json')] if os.path.isdir(d+'/.release-records') else []
while not any(r['context'].get('doIssued',{}).get('upload') for r in rec()): time.sleep(.02); assert p.poll() is None, 'ship ended early'
time.sleep(.3); p.send_signal(signal.SIGKILL); p.wait(); r=rec()[0]; print('killed at',r['state'],r['context']['doIssued'])
time.sleep(.9)
o=subprocess.run(cmd+['resume',r['id']],cwd=d,env=env,capture_output=True,text=True); print('resume exit',o.returncode,o.stdout[:160])
time.sleep(1); print(open(d+'/writes.log').read() if os.path.exists(d+'/writes.log') else 'no writes'); print('issued',rec()[0]['context']['doIssued']['upload'].get('count')); shutil.rmtree(d)
