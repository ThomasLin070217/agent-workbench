"""Isolated process tests: real adapter wrappers, synthetic harnesses only."""
import fcntl
import json
import os
from pathlib import Path
import signal
import subprocess
import sys
import tempfile
import time
import unittest

PROJECT = Path(__file__).resolve().parents[1]
STUB = r'''#!/usr/bin/env python3
import json,os,sys,time
from pathlib import Path
with open(os.environ['CALLS'],'a') as out: out.write(str(os.getpid())+'\n')
Path(os.environ['CALLS']+'.args').write_text(json.dumps(sys.argv[1:]))
kind=Path(sys.argv[0]).name
print(json.dumps({'type':'thread.started','thread_id':'synthetic-session'} if kind=='codex' else {'type':'system','session_id':'synthetic-session'}),flush=True)
if os.environ.get('STUB_WAIT')=='1': time.sleep(15)
if kind=='codex':
 print(json.dumps({'type':'item.completed','item':{'type':'agent_message','text':'ok'}}),flush=True)
 print(json.dumps({'type':'turn.completed'}),flush=True)
else: print(json.dumps({'type':'result','session_id':'synthetic-session','result':'ok','is_error':False}),flush=True)
'''

class NativeCrash(unittest.TestCase):
    def exercise(self, kind, entrypoint, kill_parent):
        with tempfile.TemporaryDirectory() as raw:
            root=Path(raw)
            stub=root/kind; stub.write_text(STUB); stub.chmod(0o700)
            env={**os.environ,'PATH':raw+os.pathsep+os.environ['PATH'],
                 'AGENT_WORKDIR':raw,'NATIVE_SESSION_STATE':str(root/'state'),
                 'CODEX_HOME':str(root/'codex-home'),'CLAUDE_CONFIG_DIR':str(root/'claude-home'),
                 'CALLS':str(root/'calls'),'STUB_WAIT':'1','ADAPTER_TIMEOUT':'20'}
            data={'room_id':'fixture-room','member_id':'fixture-seat','through':1,'prompt':'synthetic check'}
            first=subprocess.Popen([str(PROJECT/'adapters'/entrypoint)],stdin=subprocess.PIPE,
                                   stdout=subprocess.PIPE,stderr=subprocess.PIPE,text=True,env=env)
            child_pid=None
            try:
                first.stdin.write(json.dumps(data));first.stdin.close()
                deadline=time.monotonic()+5
                while time.monotonic()<deadline:
                    records=list((root/'state').glob('*.json'))
                    if records and json.loads(records[0].read_text()).get('native_session_id'):
                        child_pid=int((root/'calls').read_text().splitlines()[0]);break
                    time.sleep(.02)
                self.assertIsNotNone(child_pid,'fixture harness must have started')
                if kill_parent:
                    first.kill();first.wait(timeout=3)
                second=subprocess.run([str(PROJECT/'adapters'/entrypoint)],input=json.dumps({**data,'through':2}),
                                      capture_output=True,text=True,env={**env,'STUB_WAIT':'0'},timeout=5)
                self.assertEqual(second.returncode,75,second.stderr)
                self.assertEqual(len((root/'calls').read_text().splitlines()),1,'busy must not launch a second harness')
                if kill_parent:
                    os.killpg(child_pid,signal.SIGKILL);child_pid=None
                    with next((root/'state').glob('*.lock')).open('a') as check:
                        deadline=time.monotonic()+3
                        while True:
                            try: fcntl.flock(check,fcntl.LOCK_EX|fcntl.LOCK_NB);break
                            except BlockingIOError:
                                if time.monotonic()>deadline: raise
                                time.sleep(.02)
                        fcntl.flock(check,fcntl.LOCK_UN)
                    resumed=subprocess.run([str(PROJECT/'adapters'/entrypoint)],input=json.dumps({**data,'through':2}),
                                           capture_output=True,text=True,env={**env,'STUB_WAIT':'0'},timeout=5)
                    self.assertEqual(resumed.returncode,0,resumed.stderr)
                    arguments=json.loads((root/'calls.args').read_text())
                    self.assertIn('resume',arguments)
                    self.assertIn('synthetic-session',arguments)
                    self.assertEqual(len((root/'calls').read_text().splitlines()),2)

            finally:
                if child_pid:
                    try: os.killpg(child_pid,signal.SIGKILL)
                    except ProcessLookupError: pass
                if first.poll() is None: first.kill()
                first.wait(timeout=5)
                first.stdout.close();first.stderr.close()

    def test_parent_crash_cannot_unlock_a_still_running_codex_session(self):
        self.exercise('codex','codex-native.sh',True)

    def test_plain_claude_entrypoint_preserves_retryable_busy(self):
        self.exercise('claude','claude.sh',False)
