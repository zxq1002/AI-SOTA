#!/usr/bin/env bash
# 在一次性 Ubuntu 24.04 容器内运行；不调用真实 CLI、不读取主机凭据、不启动 systemd。
# 依赖：git curl jq python3 sudo util-linux；容器中仓库挂载为 /repo（只读）。
# 需要可写的 cgroup v2（内核 5.14+），例如：
#   docker run --rm --privileged --cgroupns=private -v "$PWD:/repo:ro" ubuntu:24.04 bash /repo/test/discuss-isolation.sh
# 脚本用一个测试 cgroup 模拟 systemd 的 Delegate=yes：目录与 cgroup.procs 等归调度器账号所有。
set -euo pipefail
[ "$(id -u)" = 0 ] && [ -f /.dockerenv ] || { echo '仅允许在一次性 root Docker 容器内执行' >&2; exit 1; }
[ "$(stat -fc %T /sys/fs/cgroup)" = cgroup2fs ] || { echo '需要以 cgroup v2 挂载 /sys/fs/cgroup' >&2; exit 1; }
DELEGATED=/sys/fs/cgroup/ai-sota-isolation
mkdir -p /fixture/stage /fixture/site /fixture/discussion /usr/local/bin "$DELEGATED"
cp /repo/discuss/worker.py /repo/discuss/claude-routes.default.json /repo/deploy/agent-launch.sh /fixture/stage/
printf 'DISCUSS_WORKER_TOKEN=FAKE-TOKEN-isolation-test\n' > /fixture/site/.env
printf '# 假讨论规约\n' > /fixture/discussion/CLAUDE.md
printf 'root-owned\n' > /fixture/root-owned.txt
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
setup() {
  DISCUSS_USER=aidg DISCUSS_WORKER_USER=aidg-worker DISCUSS_DIR=/fixture/discussion \
    DEPLOY_DIR=/fixture/site STAGE=/fixture/stage AGENTS_UPDATE=false bash /repo/deploy/discuss-setup.sh
}
setup
grep -qx 'User=aidg-worker' /etc/systemd/system/ai-sota-discuss.service
grep -qx 'Delegate=yes' /etc/systemd/system/ai-sota-discuss.service
test "$(stat -c %a /etc/ai-sota-discuss.env)" = 600
test "$(stat -c '%U %a' /etc/ai-sota-discuss-agent.env)" = 'root 644'
visudo -cf /etc/sudoers.d/ai-sota-discuss
# 重复部署时，模型在讨论目录中放置的符号链接不能让 root 的权限修正波及目录外文件
sudo -u aidg ln -sfn /fixture/root-owned.txt /fixture/discussion/planted-link
setup >/dev/null
test "$(stat -c '%G %a' /fixture/root-owned.txt)" = 'root 644'
# 项目目录放在模型用户可修改的父目录下（其家目录）时，安装脚本拒绝部署
AIDG_HOME=$(getent passwd aidg | cut -d: -f6)
if DISCUSS_USER=aidg DISCUSS_WORKER_USER=aidg-worker DISCUSS_DIR="$AIDG_HOME/discussion" \
    DEPLOY_DIR=/fixture/site STAGE=/fixture/stage AGENTS_UPDATE=false bash /repo/deploy/discuss-setup.sh >/tmp/bad-root.log 2>&1; then
  echo '模型可替换的项目目录未被拒绝' >&2; exit 1
fi
grep -q 'DISCUSS_DIR 不安全' /tmp/bad-root.log
# 模型拥有的祖先目录即使只读（模型可自行 chmod），同样拒绝
install -d -o aidg -m 0555 /fixture/aidg-readonly
if DISCUSS_USER=aidg DISCUSS_WORKER_USER=aidg-worker DISCUSS_DIR=/fixture/aidg-readonly/discussion \
    DEPLOY_DIR=/fixture/site STAGE=/fixture/stage AGENTS_UPDATE=false bash /repo/deploy/discuss-setup.sh >/tmp/bad-root.log 2>&1; then
  echo '模型拥有的只读祖先目录未被拒绝' >&2; exit 1
fi
grep -q 'DISCUSS_DIR 不安全' /tmp/bad-root.log
setup >/dev/null
# 模型侧附加环境：代理变量传给模型，令牌类变量被启动器忽略
printf 'HTTPS_PROXY=http://proxy.test:1\nDISCUSS_WORKER_TOKEN=LEAK\nNO_PROXY="127.0.0.1"\n' > /etc/ai-sota-discuss-agent.env
# 模拟 Delegate=yes：调度器拥有测试 cgroup 的目录与迁移文件
chown aidg-worker "$DELEGATED" "$DELEGATED/cgroup.procs" "$DELEGATED/cgroup.threads" "$DELEGATED/cgroup.subtree_control"
python3 - "$DELEGATED" <<'PY'
import json, os, pathlib, pwd, subprocess, sys
delegated = sys.argv[1]
controller = pwd.getpwnam('aidg-worker')
agent = pwd.getpwnam('aidg')
assert controller.pw_uid != agent.pw_uid
env = {'HOME': controller.pw_dir, 'PATH': '/usr/local/bin:/usr/bin:/bin'}
for line in pathlib.Path('/etc/ai-sota-discuss.env').read_text().splitlines():
    if line and not line.startswith('#'):
        key, value = line.split('=', 1)
        env[key] = value
# 调度器进程从委派 cgroup 内启动，与 systemd 服务一致
pathlib.Path(delegated, 'cgroup.procs').write_text('0')
probe = r'''
import importlib.util, json, os, pathlib, subprocess, sys, time, threading
spec=importlib.util.spec_from_file_location('worker','/opt/ai-sota-discuss/worker.py')
w=importlib.util.module_from_spec(spec);spec.loader.exec_module(w)
assert os.environ['DISCUSS_WORKER_TOKEN'] == 'FAKE-TOKEN-isolation-test'
os.umask(0o007)
w.CGROUP_BASE=w.check_cgroup_base(w.cgroup_self_dir())
import pwd as _pwd
_agent=_pwd.getpwnam('aidg')
assert w.root_replaceable_by(w.HOME,_agent.pw_uid,set(os.getgrouplist('aidg',_agent.pw_gid))) is None
w.HOME_FD=w.open_home(strict=True)
def alive(pid):
    try:
        return pathlib.Path('/proc/'+str(pid)+'/stat').read_text().split()[2]!='Z'
    except FileNotFoundError:
        return False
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
assert os.environ.get('HTTPS_PROXY')=='http://proxy.test:1' and os.environ.get('NO_PROXY')=='127.0.0.1'
assert 'NoNewPrivs:\t1' in status
assert subprocess.run(['sudo','-n','true'],capture_output=True).returncode != 0
print(json.dumps({'differentUid':os.getuid()!=int(sys.argv[2]), 'parentEnvironBlocked':blocked, 'agentEnvFile':True, 'noNewPrivileges':True}))
"""
r=w.run_agent(['python3','-c',agent_probe,str(os.getpid()),str(os.getuid())],timeout=10)
assert r.returncode==0, r.stderr
print(r.stdout.strip())
# 启动器拒绝不在指定 cgroup 中运行
bad=subprocess.run(['sudo','-n','-H','-u','aidg','-g','aidg','--',w.AGENT_LAUNCHER,'--cgroup','not-assigned','true'],env=w.child_env(),capture_output=True,text=True,timeout=10)
assert bad.returncode==125, (bad.returncode, bad.stderr)
print(json.dumps({'launcherChecksCgroup':True}))
wd=w.ensure_workdir({'id':1,'publicId':'isolation','title':'t','body':'b'})
model_read=w.run_agent(['cat',str(wd/'input/topic.md')],timeout=10)
assert model_read.returncode==0,model_read.stderr
# 阶段正常结束：模型留下的 setsid 后台进程与终稿符号链接
fake=pathlib.Path('/fixture/discussion/fake-claude')
fake.write_text('#!/usr/bin/python3\nimport os,subprocess,sys\n'
    'd=sys.argv[sys.argv.index("-p")+1].split("sota/stages/")[0].split()[-1]\n'
    'p=subprocess.Popen(["setsid","sleep","300"],stdin=subprocess.DEVNULL,stdout=subprocess.DEVNULL,stderr=subprocess.DEVNULL,start_new_session=True)\n'
    'open("/fixture/discussion/daemon.pid","w").write(str(p.pid))\n'
    'os.makedirs(d+"final",exist_ok=True)\n'
    'os.path.lexists(d+"final/report.md") and os.unlink(d+"final/report.md")\n'
    'os.symlink("/proc/self/environ",d+"final/report.md")\n'
    'print("{}")\n')
fake.chmod(0o770)
w.CLAUDE_BIN=str(fake)
worker=w.Worker()
code,_,_=worker.run_claude(wd,'final',1)
assert code==0
daemon=int(pathlib.Path('/fixture/discussion/daemon.pid').read_text())
assert not alive(daemon), '阶段结束后模型后台进程仍在运行'
try:
    w.safe_read(wd,'final','report.md')
    raise AssertionError('跟随了模型放置的符号链接')
except OSError:
    pass
assert not any(p.is_dir() for p in pathlib.Path(w.CGROUP_BASE).iterdir())
print(json.dumps({'detachedDaemonReaped':True,'symlinkedReportRejected':True}))
# 超时：忽略 SIGTERM 的模型进程被整组强杀
fake.write_text('#!/usr/bin/python3\nimport os,signal,time\nopen("/fixture/discussion/child.pid","w").write(str(os.getpid()))\nsignal.signal(signal.SIGTERM,signal.SIG_IGN)\ntime.sleep(60)\n')
w.STAGE_TIMEOUT=0.5;w.TERMINATE_GRACE_SEC=0.3
start=time.monotonic()
code,_,_=worker.run_claude(wd,'r1',1)
assert code!=0
assert time.monotonic()-start<5
pid=int(pathlib.Path('/fixture/discussion/child.pid').read_text())
assert not alive(pid)
print(json.dumps({'timeoutTerminatesChild':True}))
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
    try:
        current_pid=int(pathlib.Path('/fixture/discussion/child.pid').read_text())
        if current_pid!=previous_pid and worker.proc:
            break
    except ValueError:
        pass
    time.sleep(0.02)
else:
    raise AssertionError('取消测试模型未启动')
worker.stop_current();thread.join(5)
assert not thread.is_alive() and cancelled
assert not alive(current_pid)
print(json.dumps({'cancelTerminatesChild':True}))
'''
result=subprocess.run([sys.executable,'-c',probe],user=controller.pw_uid,group=controller.pw_gid,
    extra_groups=[agent.pw_gid],env=env,cwd='/fixture/discussion',capture_output=True,text=True,timeout=30)
print(result.stdout,end='')
assert result.returncode==0,result.stderr
PY
