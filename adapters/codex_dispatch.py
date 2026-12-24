"""Durable one-turn Codex jobs for authenticated SharedNet assignments."""
import contextlib
import datetime
import fcntl
import hashlib
import json
import os
import plistlib
from pathlib import Path
import re
import selectors
import signal
import sqlite3
import stat
import subprocess
import sys
import tempfile
import time
import uuid

PROJECT = Path(__file__).resolve().parents[1]
MARKER = re.compile(r'\n\[SharedNet request: ([A-Za-z0-9][A-Za-z0-9_-]{7,127})\]\Z')
TASK = re.compile(r'(?<![\w-])TASK-[A-Za-z0-9-]{1,100}(?![\w-])')
TERMINAL = {'completed', 'failed', 'cancelled', 'blocked'}
PROGRESS = {'item/started', 'item/completed', 'item/agentMessage/delta',
            'item/commandExecution/outputDelta', 'item/reasoning/summaryTextDelta'}
DESKTOP_APP = Path('/Applications/ChatGPT.app')
DESKTOP_BUILD = '25679'


def desktop_state():
    home = Path(os.environ.get('CODEX_HOME', Path.home() / '.codex')).resolve()
    if home != (Path.home() / '.codex').resolve():
        raise ValueError('Desktop project routing requires the default CODEX_HOME')
    return json.loads((home / '.codex-global-state.json').read_text())


def desktop_projects():
    return [{'project_id': project_id, 'name': project['name'], 'paths': project['rootPaths']}
            for project_id, project in desktop_state().get('local-projects', {}).items()]


def has_project_membership(thread_id, project_id):
    state = desktop_state()
    assignment = state.get('thread-project-assignments', {}).get(thread_id)
    projectless = thread_id in state.get('projectless-thread-ids', [])
    if project_id is None:
        return assignment is None and projectless
    return (assignment is not None and assignment.get('projectKind') == 'local'
            and assignment.get('projectId') == project_id and not projectless)


def save(path, record):
    record['updated_at'] = time.time()
    fd, temporary = tempfile.mkstemp(dir=path.parent)
    try:
        with os.fdopen(fd, 'w') as out:
            json.dump(record, out, ensure_ascii=False)
            out.flush()
            os.fsync(out.fileno())
        os.replace(temporary, path)
        directory = os.open(path.parent, os.O_RDONLY)
        try:
            os.fsync(directory)
        finally:
            os.close(directory)
    finally:
        Path(temporary).unlink(missing_ok=True)


def checkpoint(path, record, status, source, **fields):
    record.update(status=status, evidence_source=source, last_event_at=time.time(), **fields)
    save(path, record)


def accept(data):
    """Return None for the legacy path, or a Room receipt for tracked assignments."""
    messages = [message for message in data.get('messages', [])
                if isinstance(message.get('content'), str) and MARKER.search(message['content'])
                and data['member_id'] in message.get('mentions', [])]
    if not messages:
        return None
    manifest_path = Path(os.environ.get('MY_AGENTS_STATE', PROJECT / '.state/managed')) / 'runtime.json'
    manifest = json.loads(manifest_path.read_text())
    brain = manifest['seats']['brain']
    if (manifest['instance'], manifest['rid'], manifest['seats']['codex']) != (
            os.environ.get('MY_AGENTS_INSTANCE'), data['room_id'], data['member_id']):
        raise ValueError('Tracked dispatch does not match the bound Codex seat')
    ledger = Path(os.environ.get('MCP_DELIVERY_DB', PROJECT / '.state/mcp-delivery.sqlite3'))
    info = ledger.lstat()
    if not stat.S_ISREG(info.st_mode) or info.st_uid != os.getuid() or info.st_mode & 0o077:
        raise ValueError('Tracked dispatch requires a private user-owned delivery ledger')
    root = Path(os.environ.get('NATIVE_SESSION_STATE', PROJECT / '.state/native-sessions')).resolve()
    root.mkdir(parents=True, exist_ok=True, mode=0o700)
    workspace = str(Path(os.environ.get('AGENT_WORKDIR', PROJECT)).resolve(strict=True))
    home = str(Path(os.environ.get('CODEX_HOME', Path.home() / '.codex')).resolve())
    scope = json.dumps([manifest['instance'], brain], separators=(',', ':'))
    reports = []
    with contextlib.closing(sqlite3.connect(ledger.resolve().as_uri() + '?mode=ro', uri=True)) as db:
        columns = {row[1] for row in db.execute('PRAGMA table_info(delivery)')}
        executor_column = 'executor' if 'executor' in columns else "'headless'"
        project_column = 'project_target' if 'project_target' in columns else 'NULL'
        thread_column = 'thread_target' if 'thread_target' in columns else 'NULL'
        for message in messages:
            if message.get('room_id') != data['room_id'] or message.get('sender', {}).get('member_id') != brain:
                continue
            marker = MARKER.search(message['content'])
            request_id = marker[1]
            prompt = message['content'][:marker.start()]
            # The CLI only adds this space to prevent treating leading -- as an option.
            if prompt.startswith(' --'):
                prompt = prompt[1:]
            claim = db.execute(f'SELECT body_hash, task_id, result, {executor_column}, {project_column}, {thread_column} FROM delivery WHERE scope=? AND request_id=?',
                               (scope, request_id)).fetchone()
            if not claim or claim[0] != hashlib.sha256(prompt.encode()).hexdigest():
                continue
            task_id = claim[1]
            if not task_id or set(TASK.findall(prompt)) != {task_id}:
                continue
            if claim[2] and json.loads(claim[2])['message']['id'] != message['id']:
                continue
            key = hashlib.sha256(scope.encode() + b'\0' + request_id.encode()).hexdigest()
            path = root / (key + '.json')
            record = {
                'schema': 'sharednet-codex-v1', 'agent': 'codex', 'instance': manifest['instance'],
                'room_id': data['room_id'], 'member_id': data['member_id'], 'brain': brain,
                'workspace': workspace, 'harness_home': home, 'request_id': request_id,
                'desktop_store_matches_default': home == str((Path.home() / '.codex').resolve()),
                'task_id': task_id, 'task_title': task_id, 'tasks': [task_id],
                'delivery': message['sequence'], 'message_id': message['id'],
                'native_session_id': None, 'turn_id': None, 'native_execution': 'not_started',
                'bridge_status': 'queued', 'created_at': time.time(),
                'executor': claim[3],
                'conversation_mode': 'continue' if claim[5] else 'new',
            }
            if claim[4] is not None:
                record['project_id'] = json.loads(claim[4])
            if claim[5] is not None:
                record['thread_id'] = claim[5]
            enqueue(path, record, prompt)
            reports.append(task_id)
    if not reports:
        raise ValueError('No tracked assignment matched the bound Room and delivery ledger')
    return '\n'.join(f'[{task}] 已交接给 Codex 执行桥。用 task_status 查看原生状态、结果及桌面会话入口。'
                     for task in reports)


def enqueue(path, record, prompt):
    with path.with_suffix('.lock').open('a') as lock:
        try:
            fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError:
            return
        if path.exists():
            return
        checkpoint(path, record, 'queued', 'sharednet_room_message')
        try:
            # Keep the prompt private and avoid inheriting the wake's stdio or process group.
            with tempfile.TemporaryFile() as source:
                source.write(prompt.encode())
                source.seek(0)
                subprocess.Popen([sys.executable, __file__, 'worker', str(path), str(lock.fileno())],
                                 stdin=source, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
                                 start_new_session=True, pass_fds=(lock.fileno(),))
        except OSError:
            checkpoint(path, record, 'blocked', 'worker_spawn', reason='worker_could_not_start',
                       bridge_status='stopped')


class RpcError(Exception):
    def __init__(self, method, code):
        self.method = method
        self.code = code


class AppServer:
    def __init__(self, record, lock_fd=None):
        env = {key: value for key, value in os.environ.items()
               if not key.startswith(('SHAREDNET_', 'MCP_'))}
        env['CODEX_HOME'] = record['harness_home']
        self.child = subprocess.Popen(['codex', 'app-server', '--listen', 'stdio://'],
                                      stdin=subprocess.PIPE, stdout=subprocess.PIPE,
                                      stderr=subprocess.DEVNULL, cwd=record['workspace'], env=env,
                                      start_new_session=True, pass_fds=() if lock_fd is None else (lock_fd,))
        self.selector = selectors.DefaultSelector()
        self.selector.register(self.child.stdout, selectors.EVENT_READ)
        self.buffer = b''
        self.next_id = 0

    def send(self, payload):
        self.child.stdin.write(json.dumps(payload).encode() + b'\n')
        self.child.stdin.flush()

    def request(self, method, params):
        self.next_id += 1
        self.send({'id': self.next_id, 'method': method, 'params': params})
        return self.next_id

    def read(self, timeout):
        while b'\n' not in self.buffer:
            if not self.selector.select(timeout):
                return None
            chunk = os.read(self.child.stdout.fileno(), 65536)
            if not chunk:
                raise EOFError
            self.buffer += chunk
            if len(self.buffer) > 16 * 1024 * 1024:
                raise ValueError('App-server frame too large')
        line, self.buffer = self.buffer.split(b'\n', 1)
        message = json.loads(line)
        if 'id' in message and 'method' in message:
            self.send({'id': message['id'], 'error': {'code': -32601, 'message': 'No interactive bridge handler'}})
            return None
        return message

    def call(self, method, params, timeout=15):
        request = self.request(method, params)
        deadline = time.monotonic() + timeout
        while time.monotonic() < deadline:
            event = self.read(.2)
            if event and event.get('id') == request:
                if 'error' in event:
                    raise RpcError(method, event['error'].get('code'))
                return event['result']
        raise TimeoutError

    def initialize(self, timeout=15, experimental=False):
        self.call('initialize', {'clientInfo': {'name': 'sharednet_bridge', 'version': '1.0'},
                                 'capabilities': {'experimentalApi': experimental}}, timeout)
        self.send({'method': 'initialized'})

    def close(self):
        self.selector.close()
        self.child.stdout.close()
        with contextlib.suppress(BrokenPipeError):
            self.child.stdin.close()
        try:
            self.child.wait(timeout=5)
        except subprocess.TimeoutExpired:
            with contextlib.suppress(ProcessLookupError):
                os.killpg(self.child.pid, signal.SIGTERM)
            try:
                self.child.wait(timeout=3)
            except subprocess.TimeoutExpired:
                with contextlib.suppress(ProcessLookupError):
                    os.killpg(self.child.pid, signal.SIGKILL)
                self.child.wait()


def task_input(record, prompt):
    return f'[SharedNet request: {record["request_id"]}]\n\n{prompt}'


def turn_result(turn, reply=None):
    if turn['status'] == 'completed':
        replies = [item['text'] for item in turn.get('items', [])
                   if item['type'] == 'agentMessage' and item.get('phase') != 'commentary']
        return 'completed', {'result': replies[-1] if replies else reply}
    if turn['status'] == 'failed':
        info = (turn.get('error') or {}).get('codexErrorInfo')
        # Error text may include provider secrets or user content.
        code = info if isinstance(info, str) else next(iter(info or {}), None)
        fields = {'reason': 'native_turn_failed', 'native_error_kind': code}
        if isinstance(info, dict):
            http_status = info[code].get('httpStatusCode')
            if type(http_status) is int:
                fields['native_http_status'] = http_status
        return 'failed', fields
    if turn['status'] == 'interrupted':
        return 'cancelled', {'reason': 'native_turn_interrupted'}
    raise ValueError('Unexpected native terminal status')


@contextlib.contextmanager
def desktop_rpc(record, lock_fd=None):
    server = AppServer(record, lock_fd)
    try:
        server.initialize(experimental=True)
        yield server
    finally:
        server.close()


def rollout_rows(stream):
    while True:
        offset = stream.tell()
        line = stream.readline(16 * 1024 * 1024 + 1)
        if len(line) > 16 * 1024 * 1024:
            raise ValueError('Native rollout frame too large')
        if not line.endswith(b'\n'):
            stream.seek(offset)
            return
        row = json.loads(line)
        if row.get('type') == 'event_msg':
            yield row['timestamp'], row['payload']


def safe_desktop_settings(rollout, approval_policy='never'):
    settings = None
    with rollout.open('rb') as stream:
        for _, event in rollout_rows(stream):
            if event.get('type') == 'thread_settings_applied':
                settings = event['thread_settings']
    if not settings or settings.get('approval_policy') != approval_policy:
        return False
    profile = settings.get('permission_profile', {})
    fs = profile.get('file_system', {})
    entries = fs.get('entries', [])
    return (profile.get('type') == 'managed' and profile.get('network') == 'restricted'
            and fs.get('type') == 'restricted' and bool(entries)
            and all(entry.get('access') == 'read' for entry in entries))


def read_continuation_result(server, thread_id, turn_id, event):
    cursor = None
    while True:
        page = server.call('thread/turns/list', {'threadId': thread_id, 'cursor': cursor,
                                                'limit': 25, 'itemsView': 'notLoaded'})
        turn = next((turn for turn in page['data'] if turn['id'] == turn_id), None)
        if turn is not None:
            break
        cursor = page.get('nextCursor')
        if cursor is None:
            raise ValueError('The continuation turn was not found')
    if turn['status'] != 'completed' or 'last_agent_message' in event:
        return turn_result(turn, event.get('last_agent_message'))
    # Older completion events may omit their final text. Fetch only this turn.
    cursor = None
    while True:
        page = server.call('thread/items/list', {'threadId': thread_id, 'turnId': turn_id,
                                                'cursor': cursor, 'limit': 25, 'sortDirection': 'desc'})
        replies = [entry['item']['text'] for entry in page['data']
                   if entry['turnId'] == turn_id and entry['item']['type'] == 'agentMessage'
                   and entry['item'].get('phase') != 'commentary']
        if replies:
            return turn_result(turn, replies[0])
        cursor = page.get('nextCursor')
        if cursor is None:
            return turn_result(turn)


def desktop_events(stream, path, record):
    for timestamp, event in rollout_rows(stream):
        kind, turn_id = event.get('type'), event.get('turn_id')
        if not turn_id:
            continue
        item = event.get('item', {})
        if (not record['turn_id'] and kind == 'item_completed' and item.get('type') == 'UserMessage'
                and item.get('client_id') == record['desktop_client_message_id']):
            checkpoint(path, record, 'accepted', 'desktop.userMessage', turn_id=turn_id,
                       native_execution='accepted', reason=None)
        if turn_id != record['turn_id']:
            continue
        if kind == 'turn_aborted':
            return 'cancelled', 'desktop.turn_aborted', {'reason': 'native_turn_interrupted'}
        if kind == 'task_complete':
            with desktop_rpc(record) as server:
                if record.get('thread_id'):
                    status, fields = read_continuation_result(server, record['native_session_id'], turn_id, event)
                    return status, 'desktop.task_complete', fields
                thread = server.call('thread/read', {'threadId': record['native_session_id'],
                                                     'includeTurns': True})['thread']
            turn = next(t for t in thread['turns'] if t['id'] == turn_id)
            status, fields = turn_result(turn)
            return status, 'desktop.task_complete', fields
        if kind == 'item_completed' and item.get('type') != 'UserMessage':
            native_at = datetime.datetime.fromisoformat(timestamp).timestamp()
            if native_at > record.get('desktop_progress_at', 0):
                checkpoint(path, record, 'running', 'desktop.item_completed',
                           desktop_progress_at=native_at, native_execution='running', reason=None)
    return None


def start_desktop_thread(path, record, lock_fd):
    cancel_path = path.with_suffix('.cancel')
    placement_requested = 'project_id' in record
    with desktop_rpc(record, lock_fd) as server:
        thread = server.call('thread/start', {'cwd': record['workspace'], 'sandbox': 'read-only',
                                             'approvalPolicy': 'never', 'threadSource': 'user'})['thread']
        thread_id = str(uuid.UUID(thread['id']))
        if Path(thread['cwd']).resolve() != Path(record['workspace']):
            return 'blocked', 'thread/start', {'reason': 'native_workspace_mismatch'}
        checkpoint(path, record, 'starting', 'thread/start', native_session_id=thread_id)
        server.call('thread/name/set', {'threadId': thread_id, 'name': record['task_title']})
        server.call('thread/settings/update', {'threadId': thread_id, 'approvalPolicy': 'never',
                                              'sandboxPolicy': {'type': 'readOnly', 'networkAccess': False}})
        if placement_requested:
            # The desktop move tool only accepts chats already in its sidebar.
            registration = server.call('turn/start', {'threadId': thread_id, 'input': [{
                'type': 'text', 'text': 'SharedNet 正在设置此派单的对话归属。仅回复 READY，无需调用工具。任务正文稍后发送。'}]})['turn']
            checkpoint(path, record, 'starting', 'desktop_project_registration',
                       project_registration_turn_id=registration['id'])
            deadline = time.monotonic() + 90
            while True:
                if cancel_path.exists():
                    server.call('turn/interrupt', {'threadId': thread_id, 'turnId': registration['id']})
                    return 'cancelled', 'desktop_project_registration', {}
                if time.monotonic() > deadline:
                    raise TimeoutError
                event = server.read(.2)
                if (event and event.get('method') == 'turn/completed'
                        and event['params'].get('threadId') == thread_id
                        and event['params']['turn']['id'] == registration['id']):
                    if event['params']['turn']['status'] != 'completed':
                        return 'blocked', 'desktop_project_registration', {'reason': 'desktop_project_registration_failed'}
                    break
                if time.time() - record['updated_at'] >= 5:
                    save(path, record)

    return None


def select_existing_desktop_thread(path, record, lock_fd):
    thread_id = str(uuid.UUID(record['thread_id']))
    with desktop_rpc(record, lock_fd) as server:
        thread = server.call('thread/read', {'threadId': thread_id, 'includeTurns': False})['thread']
        if thread['id'] != thread_id or not thread.get('path'):
            return 'blocked', 'desktop_thread', {'reason': 'desktop_thread_identity_mismatch'}
        rollout = Path(thread['path']).resolve(strict=True)
        home = Path(record['harness_home']).resolve()
        if (not rollout.name.endswith(f'-{thread_id}.jsonl')
                or not (rollout.is_relative_to(home / 'sessions')
                        or rollout.is_relative_to(home / 'archived_sessions'))):
            return 'blocked', 'desktop_thread', {'reason': 'desktop_thread_store_mismatch'}
        workspace = Path(thread['cwd']).resolve(strict=True)
        if not workspace.is_dir():
            return 'blocked', 'desktop_thread', {'reason': 'desktop_thread_workspace_unavailable'}
        if rollout.is_relative_to(home / 'archived_sessions'):
            server.call('thread/unarchive', {'threadId': thread_id})
    checkpoint(path, record, 'starting', 'desktop_thread_selected', native_session_id=thread_id,
               workspace=str(workspace), conversation_mode='continue')
    return None


def execute_desktop(path, record, prompt, lock_fd):
    if not record['desktop_store_matches_default'] or sys.platform != 'darwin':
        return 'blocked', 'desktop_configuration', {'reason': 'desktop_store_unavailable'}
    with (DESKTOP_APP / 'Contents/Info.plist').open('rb') as info:
        if plistlib.load(info).get('CFBundleVersion') != DESKTOP_BUILD:
            return 'blocked', 'desktop_configuration', {'reason': 'desktop_build_unverified'}
    if not record.get('thread_id') and os.environ.get('CODEX_TASK_SANDBOX', 'read-only') != 'read-only':
        return 'blocked', 'desktop_configuration', {'reason': 'desktop_requires_read_only'}
    cancel_path = path.with_suffix('.cancel')
    if cancel_path.exists():
        return 'cancelled', 'bridge_cancel_before_turn', {}
    if record.get('project_id') is not None and not any(
            project['project_id'] == record['project_id'] for project in desktop_projects()):
        return 'blocked', 'desktop_project', {'reason': 'desktop_project_unavailable'}
    placement_requested = 'project_id' in record

    continuation = bool(record.get('thread_id'))
    if continuation and placement_requested:
        return 'blocked', 'desktop_thread', {'reason': 'continuation_project_conflict'}
    prepare = select_existing_desktop_thread if continuation else start_desktop_thread
    outcome = prepare(path, record, lock_fd)
    if outcome:
        return outcome
    thread_id = record['native_session_id']

    # Queue from a new connection so the creating server cannot consume the job.
    with desktop_rpc(record, lock_fd) as server:
        thread = server.call('thread/read', {'threadId': thread_id, 'includeTurns': False})['thread']
        if (thread['id'] != thread_id or Path(thread['cwd']).resolve() != Path(record['workspace'])
                or not thread.get('path')):
            return 'blocked', 'thread/read', {'reason': 'desktop_thread_identity_mismatch'}
        rollout = Path(thread['path']).resolve(strict=True)
        if (not rollout.is_relative_to(Path(record['harness_home']) / 'sessions')
                or not rollout.name.endswith(f'-{thread_id}.jsonl')
                or (not continuation and not safe_desktop_settings(rollout))):
            return 'blocked', 'desktop_configuration', {'reason': 'desktop_permissions_unconfirmed'}
        record['rollout_path'] = str(rollout)
    if placement_requested:
        subprocess.run(['/usr/bin/open', '-g', '-a', str(DESKTOP_APP), f'codex://threads/{thread_id}'],
                       check=True, timeout=10, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
        outcome = assign_desktop_project(path, record, lock_fd)
        if outcome:
            return outcome
        if not safe_desktop_settings(rollout):
            return 'blocked', 'desktop_configuration', {'reason': 'desktop_permissions_unconfirmed'}

    with desktop_rpc(record, lock_fd) as server:
        if cancel_path.exists():
            return 'cancelled', 'bridge_cancel_before_turn', {}
        client_id = str(uuid.uuid4())
        checkpoint(path, record, 'starting', 'bridge_desktop_queue_intent', native_execution='unknown',
                   desktop_client_message_id=client_id, rollout_path=str(rollout))
        queued = server.call('thread/queue/add', {'threadId': thread_id, 'clientUserMessageId': client_id,
                             'input': [{'type': 'text', 'text': task_input(record, prompt)}]})['queuedSubmission']
        checkpoint(path, record, 'queued', 'thread/queue/add', desktop_queue_id=queued['id'],
                   native_execution='queued')
        if cancel_path.exists():
            try:
                server.call('thread/queue/delete', {'threadId': thread_id, 'queuedSubmissionId': queued['id']})
                return 'cancelled', 'thread/queue/delete', {'native_execution': 'not_started'}
            except RpcError:
                # The desktop can consume a queued turn if its chat was opened separately.
                record['cancel_requires_desktop'] = True
                save(path, record)

    subprocess.run(['/usr/bin/open', '-g', '-a', str(DESKTOP_APP), f'codex://threads/wake/{thread_id}'],
                   check=True, timeout=10, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
    deadline = time.monotonic() + 90
    with rollout.open('rb') as stream:
        while True:
            outcome = desktop_events(stream, path, record)
            if outcome:
                return outcome
            if cancel_path.exists() and not record.get('cancel_requires_desktop'):
                if not record['turn_id']:
                    try:
                        with desktop_rpc(record, lock_fd) as server:
                            server.call('thread/queue/delete', {'threadId': thread_id,
                                                               'queuedSubmissionId': queued['id']})
                        return 'cancelled', 'thread/queue/delete', {'native_execution': 'not_started'}
                    except RpcError:
                        pass
                record['cancel_requires_desktop'] = True
                save(path, record)
            if not record['turn_id'] and not continuation and time.monotonic() > deadline:
                return 'unknown', 'desktop_wake_unconfirmed', {'reason': 'no_desktop_turn_observed'}
            if time.time() - record['updated_at'] >= 5:
                save(path, record)
            time.sleep(.5)


def project_tool_receipt_matches(item, thread_id, project_id):
    arguments = item.get('arguments') or {}
    result = item.get('result') or {}
    if (item.get('type') != 'McpToolCall' or item.get('server') != 'codex_app'
            or item.get('tool') != 'move_thread_to_project' or item.get('status') != 'completed'
            or arguments.get('threadId') != thread_id or 'projectId' not in arguments
            or arguments['projectId'] != project_id or result.get('isError')):
        return False
    for content in result.get('content', []):
        if content.get('type') != 'text':
            continue
        try:
            receipt = json.loads(content['text'])
        except (ValueError, KeyError):
            continue
        if (isinstance(receipt, dict) and receipt.get('source') == 'codex'
                and receipt.get('threadId') == thread_id and receipt.get('hostId') == 'local'
                and 'projectId' in receipt and receipt['projectId'] == project_id):
            return True
    return False


def assign_desktop_project(path, record, lock_fd):
    """Let the desktop's own tool update membership before queuing user work."""
    thread_id = record['native_session_id']
    arguments = {'threadId': thread_id, 'projectId': record['project_id'], 'hostId': 'local'}
    prompt = ('SharedNet conversation placement setup, authorized by the dispatch project_id. '
              'Call the Codex desktop move_thread_to_project tool with exactly these arguments: '
              + json.dumps(arguments) + '. This is the only setup action. '
              'Then reply PLACEMENT-READY. Do not read or modify files or run commands. '
              'The actual task will arrive in a separate message after placement is verified.')
    with desktop_rpc(record, lock_fd) as server:
        setup = server.call('thread/start', {'cwd': record['workspace'], 'sandbox': 'read-only',
                                            'approvalPolicy': 'on-request', 'threadSource': 'user'})['thread']
        setup_id = str(uuid.UUID(setup['id']))
        checkpoint(path, record, 'starting', 'desktop_project_setup', project_assignment_session_id=setup_id)
        server.call('thread/name/set', {'threadId': setup_id, 'name': record['task_title'] + ' · 归属设置'})
        server.call('thread/settings/update', {'threadId': setup_id, 'approvalPolicy': 'on-request',
                                              'sandboxPolicy': {'type': 'readOnly', 'networkAccess': False}})
        setup_rollout = Path(setup['path']).resolve(strict=True)
    if (not setup_rollout.is_relative_to(Path(record['harness_home']).resolve() / 'sessions')
            or not setup_rollout.name.endswith(f'-{setup_id}.jsonl')
            or not safe_desktop_settings(setup_rollout, 'on-request')):
        return 'blocked', 'desktop_configuration', {'reason': 'desktop_setup_permissions_unconfirmed'}
    with desktop_rpc(record, lock_fd) as server:
        checkpoint(path, record, 'starting', 'desktop_project_intent',
                   project_assignment_status='setting', project_assignment_client_id=str(uuid.uuid4()))
        queued = server.call('thread/queue/add', {
            'threadId': setup_id, 'clientUserMessageId': record['project_assignment_client_id'],
            'input': [{'type': 'text', 'text': prompt}]})['queuedSubmission']
        checkpoint(path, record, 'starting', 'desktop_project_queued',
                   project_assignment_queue_id=queued['id'])
    subprocess.run(['/usr/bin/open', '-g', '-a', str(DESKTOP_APP), f'codex://threads/wake/{setup_id}'],
                   check=True, timeout=10, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
    deadline = time.monotonic() + 300
    placement_applied = False
    with setup_rollout.open('rb') as stream:
        while time.monotonic() < deadline:
            for _, event in rollout_rows(stream):
                item = event.get('item', {})
                if (event.get('type') == 'item_completed' and item.get('type') == 'UserMessage'
                        and item.get('client_id') == record['project_assignment_client_id']):
                    record['project_assignment_turn_id'] = event['turn_id']
                if (event.get('type') == 'item_completed'
                        and event.get('turn_id') == record.get('project_assignment_turn_id')
                        and project_tool_receipt_matches(item, thread_id, record['project_id'])):
                    placement_applied = True
                if (event.get('type') in ('task_complete', 'turn_aborted')
                        and event.get('turn_id') == record.get('project_assignment_turn_id')):
                    if (event['type'] != 'task_complete'
                            or not (placement_applied or has_project_membership(thread_id, record['project_id']))):
                        return 'blocked', 'desktop_project_failed', {
                            'reason': 'desktop_project_assignment_failed', 'project_assignment_status': 'failed'}
                    checkpoint(path, record, 'starting', 'desktop_project_verified', project_assignment_status='verified')
                    return None
            if path.with_suffix('.cancel').exists():
                with desktop_rpc(record, lock_fd) as server:
                    try:
                        server.call('thread/queue/delete', {'threadId': setup_id, 'queuedSubmissionId': queued['id']})
                    except RpcError:
                        # The setup may already be running in the desktop.
                        pass
                return 'cancelled', 'desktop_project_cancelled', {'project_assignment_status': 'cancelled'}
            if time.time() - record['updated_at'] >= 5:
                save(path, record)
            time.sleep(.5)
    return 'blocked', 'desktop_project_unconfirmed', {'reason': 'desktop_project_assignment_unconfirmed',
                                                     'project_assignment_status': 'unconfirmed'}


def execute(path, record, prompt, lock_fd):
    if record.get('thread_id'):
        return 'blocked', 'bridge_configuration', {'reason': 'continuation_requires_desktop'}
    sandbox = os.environ.get('CODEX_TASK_SANDBOX', 'read-only')
    if sandbox not in ('read-only', 'workspace-write'):
        return 'blocked', 'bridge_configuration', {'reason': 'invalid_sandbox'}
    if path.with_suffix('.cancel').exists():
        return 'cancelled', 'bridge_cancel_before_turn', {}
    server = AppServer(record, lock_fd)
    try:
        server.initialize()
        thread = server.call('thread/start', {'cwd': record['workspace'], 'sandbox': sandbox,
                                             'approvalPolicy': 'never'})['thread']
        if str(Path(thread['cwd']).resolve()) != record['workspace']:
            return 'blocked', 'thread/start', {'reason': 'native_workspace_mismatch'}
        thread_id = thread['id']
        checkpoint(path, record, 'starting', 'thread/start', native_session_id=thread_id)
        server.call('thread/name/set', {'threadId': thread_id, 'name': record['task_title']})
        if path.with_suffix('.cancel').exists():
            return 'cancelled', 'bridge_cancel_before_turn', {}
        # Once this checkpoint is committed, a lost RPC response is ambiguous.
        checkpoint(path, record, 'starting', 'bridge_turn_start_intent', native_execution='unknown')
        start_id = server.request('turn/start', {'threadId': thread_id, 'input': [
            {'type': 'text', 'text': task_input(record, prompt)}]})
        accept_by = time.monotonic() + 30
        turn_id = reply = interrupt_id = interrupt_by = None
        while True:
            if time.time() - record['updated_at'] >= 5:
                save(path, record)
            if not turn_id and time.monotonic() > accept_by:
                raise TimeoutError
            if interrupt_by and time.monotonic() > interrupt_by:
                raise TimeoutError
            if turn_id and not interrupt_id and path.with_suffix('.cancel').exists():
                checkpoint(path, record, 'cancelling', 'bridge_cancel_requested')
                interrupt_id = server.request('turn/interrupt', {'threadId': thread_id, 'turnId': turn_id})
                interrupt_by = time.monotonic() + 30
            event = server.read(.2)
            if event is None:
                continue
            if event.get('id') == start_id:
                if 'error' in event:
                    if turn_id:
                        raise RpcError('turn/start', event['error'].get('code'))
                    return 'blocked', 'turn/start', {'reason': 'native_turn_rejected',
                                                     'native_execution': 'not_started',
                                                     'native_error_code': event['error'].get('code')}
                accepted_id = event['result']['turn']['id']
                if turn_id and turn_id != accepted_id:
                    raise ValueError('Unexpected native turn ID')
                if not turn_id:
                    turn_id = accepted_id
                    checkpoint(path, record, 'accepted', 'turn/start', turn_id=turn_id,
                               native_execution='accepted')
                continue
            if interrupt_id and event.get('id') == interrupt_id:
                if 'error' in event:
                    checkpoint(path, record, 'cancelling', 'turn/interrupt',
                               reason='native_interrupt_rejected')
                continue
            method, params = event.get('method'), event.get('params', {})
            if params.get('threadId') != thread_id:
                continue
            event_turn = params.get('turn', {}).get('id') or params.get('turnId')
            if not turn_id and method == 'turn/started' and event_turn:
                turn_id = event_turn
                checkpoint(path, record, 'accepted', method, turn_id=turn_id,
                           native_execution='accepted')
            if not turn_id or turn_id != event_turn:
                continue
            if method == 'turn/completed':
                status, fields = turn_result(params['turn'], reply)
                return status, method, fields
            if method in PROGRESS:
                item = params.get('item', {})
                if item.get('type') == 'userMessage':
                    continue
                if (method == 'item/completed' and item.get('type') == 'agentMessage'
                        and item.get('phase') != 'commentary'):
                    reply = item['text']
                if (record['native_execution'] != 'running' or
                        time.time() - record['last_event_at'] >= 1):
                    checkpoint(path, record, 'cancelling' if interrupt_id else 'running',
                               method, native_execution='running')
    finally:
        server.close()


def work(path, lock_fd):
    record = json.loads(path.read_text())
    checkpoint(path, record, 'starting', 'bridge_worker', bridge_status='connected')
    try:
        run = execute_desktop if record.get('executor') == 'desktop' else execute
        status, source, fields = run(path, record, sys.stdin.read(), lock_fd)
    except RpcError as error:
        uncertain = record.get('executor') == 'desktop' and record['native_execution'] != 'not_started'
        status, source, fields = 'unknown' if uncertain else 'blocked', error.method, {
            'reason': 'native_rpc_rejected', 'native_error_code': error.code,
        }
    except (OSError, EOFError, ValueError, KeyError, TimeoutError, StopIteration, subprocess.SubprocessError) as error:
        uncertain = record['native_execution'] != 'not_started'
        status, source, fields = ('unknown' if uncertain else 'blocked'), 'bridge_worker', {
            'reason': 'native_rpc_timeout' if isinstance(error, TimeoutError) else 'native_connection_lost',
            'native_execution': 'unknown' if uncertain else 'not_started',
        }
    fields.setdefault('native_execution', status if source in ('turn/completed', 'desktop.task_complete',
                                                                'desktop.turn_aborted') else record['native_execution'])
    checkpoint(path, record, status, source, bridge_status='stopped', **fields)


def reconcile(path):
    with path.with_suffix('.lock').open('a') as lock:
        try:
            fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError:
            return
        record = json.loads(path.read_text())
        if record['status'] in TERMINAL:
            return
        if record.get('rollout_path'):
            try:
                with Path(record['rollout_path']).open('rb') as stream:
                    outcome = desktop_events(stream, path, record)
                if outcome:
                    status, source, fields = outcome
                    checkpoint(path, record, status, source, bridge_status='reconciled',
                               native_execution=status, **fields)
                    return
            except (RpcError, OSError, EOFError, ValueError, KeyError, TimeoutError, StopIteration):
                pass
            # A stopped watcher can still reconcile a later Desktop terminal event.
            checkpoint(path, record, 'unknown', 'bridge_reconciliation',
                       bridge_status='stopped', native_execution='unknown',
                       reason='no_authoritative_terminal_event')
            return
        thread_id = record['native_session_id']
        if thread_id and record['native_execution'] != 'not_started':
            try:
                server = AppServer(record)
                try:
                    server.initialize(timeout=4)
                    thread = server.call('thread/read', {'threadId': thread_id, 'includeTurns': True},
                                         timeout=4)['thread']
                finally:
                    server.close()
                if thread['id'] != thread_id or str(Path(thread['cwd']).resolve()) != record['workspace']:
                    raise ValueError('Native thread identity mismatch')
                prefix = task_input(record, '')
                matches = [turn for turn in thread['turns'] if
                           (turn['id'] == record['turn_id'] if record['turn_id'] else
                            any(item['type'] == 'userMessage' and any(
                                part.get('text', '').startswith(prefix) for part in item['content'])
                                for item in turn['items']))]
                # A separate app-server can synthesize an interrupted view of a
                # live/incomplete rollout. Only trust persisted success/failure here.
                if len(matches) == 1 and matches[0]['status'] in ('completed', 'failed'):
                    status, fields = turn_result(matches[0])
                    checkpoint(path, record, status, 'thread/read', turn_id=matches[0]['id'],
                               bridge_status='reconciled', native_execution=status, **fields)
                    return
            except (RpcError, OSError, EOFError, ValueError, KeyError, TimeoutError):
                pass
        if record['status'] != 'unknown' or record['bridge_status'] != 'stopped':
            checkpoint(path, record, 'unknown', 'bridge_reconciliation',
                       bridge_status='stopped', native_execution='unknown',
                       reason='no_authoritative_terminal_event')
        else:
            save(path, record)


if __name__ == '__main__':
    os.umask(0o077)
    if sys.argv[1] == 'projects':
        print(json.dumps({'projects': desktop_projects()}, ensure_ascii=False))
        sys.exit(0)
    operation, path = sys.argv[1], Path(sys.argv[2])
    if operation == 'worker':
        work(path, int(sys.argv[3]))
    elif operation == 'reconcile':
        reconcile(path)
