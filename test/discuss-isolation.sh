#!/usr/bin/env bash
# 在一次性 Ubuntu 24.04 容器内运行；不调用真实 CLI、不读取主机凭据、不启动 systemd。
# 依赖：git curl jq python3 sudo util-linux；容器中仓库挂载为 /repo（只读）。
set -euo pipefail
[ "$(id -u)" = 0 ] && [ -f /.dockerenv ] || { echo '仅允许在一次性 root Docker 容器内执行' >&2; exit 1; }
mkdir -p /fixture/stage /fixture/site /fixture/discussion /usr/local/bin
cp /repo/discuss/worker.py /repo/deploy/agent-launch.sh /fixture/stage/
printf 'DISCUSS_WORKER_TOKEN=FAKE-TOKEN-isolation-test\n' > /fixture/site/.env
printf '# 假讨论规约\n' > /fixture/discussion/CLAUDE.md
# 只模拟服务管理，用真实安装脚本生成账号、sudoers、启动器和服务单元。
cat > /usr/local/bin/systemctl <<'SH'
#!/bin/sh
case "$1" in
  is-active) test -f /tmp/test-service-active ;;
  restart) touch /tmp/test-service-active ;;
  *) exit 0 ;;
esac
SH
chmod 755 /usr/local/bin/systemctl
DISCUSS_USER=aidg DISCUSS_WORKER_USER=aidg-worker DISCUSS_DIR=/fixture/discussion \
  DEPLOY_DIR=/fixture/site STAGE=/fixture/stage AGENTS_UPDATE=false bash /repo/deploy/discuss-setup.sh
grep -qx 'User=aidg-worker' /etc/systemd/system/ai-sota-discuss.service
test "$(stat -c %a /etc/ai-sota-discuss.env)" = 600
visudo -cf /etc/sudoers.d/ai-sota-discuss
python3 - <<'PY'
import json, os, pathlib, pwd, subprocess, sys
controller = pwd.getpwnam('aidg-worker')
agent = pwd.getpwnam('aidg')
assert controller.pw_uid != agent.pw_uid
env = {'HOME': controller.pw_dir, 'PATH': '/usr/local/bin:/usr/bin:/bin'}
for line in pathlib.Path('/etc/ai-sota-discuss.env').read_text().splitlines():
    if line and not line.startswith('#'):
        key, value = line.split('=', 1)
        env[key] = value
probe = r'''
import importlib.util, json, os, pathlib, subprocess, sys, time, threading
spec=importlib.util.spec_from_file_location('worker','/opt/ai-sota-discuss/worker.py')
w=importlib.util.module_from_spec(spec);spec.loader.exec_module(w)
assert os.environ['DISCUSS_WORKER_TOKEN'] == 'FAKE-TOKEN-isolation-test'
os.umask(0o007)
agent_probe = r"""
import json,os,pathlib,subprocess,sys
try:
    pathlib.Path('/proc/'+sys.argv[1]+'/environ').read_bytes()
    blocked=False
except PermissionError:
    blocked=True
status=pathlib.Path('/proc/self/status').read_text()
assert blocked
assert 'DISCUSS_WORKER_TOKEN' not in os.environ
assert 'NoNewPrivs:\t1' in status
assert subprocess.run(['sudo','-n','true'],capture_output=True).returncode != 0
print(json.dumps({'differentUid':os.getuid()!=int(sys.argv[2]), 'parentEnvironBlocked':blocked, 'noNewPrivileges':True}))
"""
r=subprocess.run(w.agent_command(['python3','-c',agent_probe,str(os.getpid()),str(os.getuid())]),env=w.child_env(),capture_output=True,text=True,timeout=10)
assert r.returncode==0, r.stderr
print(r.stdout.strip())
# 用真实 sudo → 启动器 → 模型 UID 验证产物权限与超时清理，不仅检查命令拼接。
fake=pathlib.Path('/fixture/discussion/fake-claude')
fake.write_text('#!/usr/bin/python3\nimport os,signal,time\nopen("/fixture/discussion/child.pid","w").write(str(os.getpid()))\nsignal.signal(signal.SIGTERM,signal.SIG_IGN)\ntime.sleep(60)\n')
fake.chmod(0o770)
w.CLAUDE_BIN=str(fake);w.STAGE_TIMEOUT=0.5;w.TERMINATE_GRACE_SEC=0.3
wd=w.ensure_workdir({'id':1,'publicId':'isolation','title':'t','body':'b'})
model_read=subprocess.run(w.agent_command(['cat',str(wd/'input/topic.md')]),env=w.child_env(),capture_output=True,text=True,timeout=10)
assert model_read.returncode==0,model_read.stderr
worker=w.Worker();start=time.monotonic()
code,_,_=worker.run_claude(wd,'r1',1)
assert code!=0
assert time.monotonic()-start<5
pid=int(pathlib.Path('/fixture/discussion/child.pid').read_text())
try:
    state=pathlib.Path('/proc/'+str(pid)+'/stat').read_text().split()[2]
    assert state=='Z', state
except FileNotFoundError:
    pass
print(json.dumps({'modelCanReadTopic':True,'sudoTimeoutTerminatesChild':True}))
previous_pid=pid
w.STAGE_TIMEOUT=60
cancelled=[]
def run_cancelled():
    try:
        worker.run_claude(wd,'draft',1)
    except w.Cancelled:
        cancelled.append(True)
thread=threading.Thread(target=run_cancelled);thread.start()
deadline=time.monotonic()+5
while time.monotonic()<deadline:
    if worker.proc and worker.proc.agent_pid_file.is_file():
        current_pid=int(pathlib.Path('/fixture/discussion/child.pid').read_text())
        if current_pid!=previous_pid:
            break
    time.sleep(0.02)
else:
    raise AssertionError('取消测试模型未启动')
worker.stop_current();thread.join(5)
assert not thread.is_alive() and cancelled
try:
    state=pathlib.Path('/proc/'+str(current_pid)+'/stat').read_text().split()[2]
    assert state=='Z',state
except FileNotFoundError:
    pass
print(json.dumps({'sudoCancelTerminatesChild':True}))
'''
result=subprocess.run([sys.executable,'-c',probe],user=controller.pw_uid,group=controller.pw_gid,
    extra_groups=[agent.pw_gid],env=env,cwd='/fixture/discussion',capture_output=True,text=True,timeout=15)
print(result.stdout,end='')
assert result.returncode==0,result.stderr
PY
