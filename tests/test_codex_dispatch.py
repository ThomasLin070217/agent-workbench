import contextlib
import importlib.util
import hashlib
import io
import json
import os
import plistlib
from pathlib import Path
import sqlite3
import tempfile
import unittest
from unittest.mock import patch
from unittest.mock import Mock

PROJECT = Path(__file__).resolve().parents[1]
spec = importlib.util.spec_from_file_location('codex_dispatch', PROJECT / 'adapters/codex_dispatch.py')
dispatch = importlib.util.module_from_spec(spec)
spec.loader.exec_module(dispatch)


class Dispatch(unittest.TestCase):
    def test_continuation_result_pages_through_metadata_and_reads_only_its_turn(self):
        server = Mock()
        server.call.side_effect = [
            {'data': [{'id': 'newer', 'status': 'completed'}], 'nextCursor': 'older-turns'},
            {'data': [{'id': 'our-turn', 'status': 'completed', 'items': []}], 'nextCursor': None},
            {'data': [{'turnId': 'our-turn', 'item': {'type': 'agentMessage', 'text': 'comment', 'phase': 'commentary'}}], 'nextCursor': 'older-items'},
            {'data': [{'turnId': 'our-turn', 'item': {'type': 'agentMessage', 'text': 'our final'}}], 'nextCursor': None},
        ]
        self.assertEqual(dispatch.read_continuation_result(server, 'thread', 'our-turn', {}),
                         ('completed', {'result': 'our final'}))
        calls = server.call.call_args_list
        self.assertEqual([c.args[0] for c in calls], ['thread/turns/list'] * 2 + ['thread/items/list'] * 2)
        self.assertEqual(calls[1].args[1]['cursor'], 'older-turns')
        self.assertEqual(calls[-1].args[1]['turnId'], 'our-turn')
        self.assertEqual(calls[-1].args[1]['cursor'], 'older-items')

    def test_existing_thread_selection_uses_target_workspace_and_reads_without_resuming(self):
        with tempfile.TemporaryDirectory() as root:
            home = Path(root).resolve()
            target = home / 'other-project'
            target.mkdir()
            thread_id = '11111111-1111-4111-8111-111111111111'
            rollout = home / 'sessions' / f'rollout-{thread_id}.jsonl'
            rollout.parent.mkdir()
            rollout.touch()
            path = home / 'job.json'
            record = {'thread_id': thread_id, 'workspace': str(home), 'harness_home': str(home)}
            thread = {'id': thread_id, 'cwd': str(target), 'path': str(rollout), 'name': 'Existing title'}
            with patch.object(dispatch, 'AppServer') as app:
                app.return_value.call.return_value = {'thread': thread}
                self.assertIsNone(dispatch.select_existing_desktop_thread(path, record, None))
                methods = [call.args[0] for call in app.return_value.call.call_args_list]
                self.assertEqual(methods, ['thread/read'])
            self.assertEqual(record['native_session_id'], thread_id)
            self.assertEqual(record['workspace'], str(target))
            self.assertEqual(record['conversation_mode'], 'continue')

    def test_archived_thread_selection_unarchives_the_requested_thread(self):
        with tempfile.TemporaryDirectory() as root:
            home = Path(root).resolve()
            thread_id = '11111111-1111-4111-8111-111111111111'
            rollout = home / 'archived_sessions' / f'rollout-{thread_id}.jsonl'
            rollout.parent.mkdir()
            rollout.touch()
            record = {'thread_id': thread_id, 'harness_home': str(home)}
            with patch.object(dispatch, 'AppServer') as app:
                server = app.return_value
                server.call.return_value = {'thread': {'id': thread_id, 'cwd': str(home), 'path': str(rollout)}}
                self.assertIsNone(dispatch.select_existing_desktop_thread(home / 'job.json', record, None))
                self.assertEqual([c.args[0] for c in server.call.call_args_list], ['thread/read', 'thread/unarchive'])
                self.assertEqual(server.call.call_args_list[-1].args[1], {'threadId': thread_id})

    def test_existing_thread_mismatch_does_not_create_a_replacement(self):
        with tempfile.TemporaryDirectory() as root:
            record = {'thread_id': '11111111-1111-4111-8111-111111111111'}
            with patch.object(dispatch, 'AppServer') as app:
                app.return_value.call.return_value = {'thread': {'id': 'other', 'path': '/other'}}
                outcome = dispatch.select_existing_desktop_thread(Path(root) / 'job.json', record, None)
                self.assertEqual(outcome[0], 'blocked')
                self.assertEqual(app.return_value.call.call_count, 1)

    def test_desktop_continuation_queues_on_target_with_existing_permissions(self):
        with tempfile.TemporaryDirectory() as root:
            home = Path(root).resolve()
            app_path = home / 'ChatGPT.app'
            (app_path / 'Contents').mkdir(parents=True)
            (app_path / 'Contents/Info.plist').write_bytes(plistlib.dumps({'CFBundleVersion': dispatch.DESKTOP_BUILD}))
            thread_id = '11111111-1111-4111-8111-111111111111'
            rollout = home / 'sessions' / f'rollout-{thread_id}.jsonl'
            rollout.parent.mkdir()
            rollout.touch()
            path = home / 'job.json'
            record = {'thread_id': thread_id, 'workspace': str(home), 'harness_home': str(home),
                      'desktop_store_matches_default': True, 'turn_id': None, 'request_id': 'test-request'}
            dispatch.save(path, record)
            def call(method, params, **kwargs):
                if method == 'thread/read':
                    return {'thread': {'id': thread_id, 'cwd': str(home), 'path': str(rollout),
                                       'turns': [{'id': 'our-turn', 'status': 'completed', 'items': [
                                           {'type': 'agentMessage', 'text': 'same context'}]}]}}
                if method == 'thread/queue/add':
                    self.assertEqual(params['threadId'], thread_id)
                    return {'queuedSubmission': {'id': 'queue'}}
                if method == 'thread/turns/list':
                    return {'data': [{'id': 'our-turn', 'status': 'completed', 'items': []}], 'nextCursor': None}
                if method == 'thread/items/list':
                    return {'data': [{'turnId': 'our-turn', 'item': {'type': 'agentMessage', 'text': 'same context'}}], 'nextCursor': None}
                return {}
            def wake(*args, **kwargs):
                rows = [{'type': 'item_completed', 'turn_id': 'old-turn', 'item': {
                            'type': 'UserMessage', 'client_id': 'old-request'}},
                        {'type': 'task_complete', 'turn_id': 'old-turn'},
                        {'type': 'item_completed', 'turn_id': 'our-turn', 'item': {
                            'type': 'UserMessage', 'client_id': record['desktop_client_message_id']}},
                        {'type': 'task_complete', 'turn_id': 'our-turn'}]
                rollout.write_text(''.join(json.dumps({'type': 'event_msg', 'timestamp': 'now', 'payload': row}) + '\n' for row in rows))
            with patch.object(dispatch, 'AppServer') as app, patch.object(dispatch, 'DESKTOP_APP', app_path), \
                    patch.object(dispatch.sys, 'platform', 'darwin'), \
                    patch.object(dispatch.subprocess, 'run', side_effect=wake), \
                    patch.object(dispatch, 'safe_desktop_settings', side_effect=AssertionError('Existing settings must be preserved')):
                app.return_value.call.side_effect = call
                self.assertEqual(dispatch.execute_desktop(path, record, 'follow-up', None),
                                 ('completed', 'desktop.task_complete', {'result': 'same context'}))
                methods = [c.args[0] for c in app.return_value.call.call_args_list]
                self.assertNotIn('thread/start', methods)
                self.assertNotIn('thread/resume', methods)
                self.assertNotIn('thread/settings/update', methods)
                self.assertNotIn('thread/name/set', methods)
                self.assertEqual(record['turn_id'], 'our-turn')

    def test_dispatch_reads_project_targets_and_legacy_delivery_rows(self):
        for target in ['legacy', 'null', '"local-one"', 'thread']:
            with self.subTest(target=target), tempfile.TemporaryDirectory() as root:
                root = Path(root)
                (root / 'runtime.json').write_text(json.dumps({
                    'instance': 'instance', 'rid': 'room', 'seats': {'brain': 'brain', 'codex': 'codex'}}))
                ledger = root / 'delivery.sqlite3'
                prompt = '@codex TASK-PROJECT harmless'
                scope = json.dumps(['instance', 'brain'], separators=(',', ':'))
                with contextlib.closing(sqlite3.connect(ledger)) as db:
                    db.execute('CREATE TABLE delivery (scope TEXT, request_id TEXT, body_hash TEXT, task_id TEXT, result TEXT, executor TEXT)')
                    db.execute('INSERT INTO delivery VALUES (?,?,?,?,?,?)',
                               (scope, 'test-request', hashlib.sha256(prompt.encode()).hexdigest(), 'TASK-PROJECT', None, 'desktop'))
                    if target == 'thread':
                        db.execute('ALTER TABLE delivery ADD COLUMN thread_target TEXT')
                        db.execute('UPDATE delivery SET thread_target=?', ('11111111-1111-4111-8111-111111111111',))
                    elif target != 'legacy':
                        db.execute('ALTER TABLE delivery ADD COLUMN project_target TEXT')
                        db.execute('UPDATE delivery SET project_target=?', (target,))
                    db.commit()
                ledger.chmod(0o600)
                data = {'room_id': 'room', 'member_id': 'codex', 'messages': [{
                    'content': prompt + '\n[SharedNet request: test-request]', 'mentions': ['codex'],
                    'room_id': 'room', 'sender': {'member_id': 'brain'}, 'id': 'message', 'sequence': 1}]}
                env = {'MY_AGENTS_STATE': str(root), 'MY_AGENTS_INSTANCE': 'instance',
                       'MCP_DELIVERY_DB': str(ledger), 'NATIVE_SESSION_STATE': str(root / 'sessions'),
                       'AGENT_WORKDIR': str(root)}
                with patch.dict(os.environ, env), patch.object(dispatch, 'enqueue') as enqueue:
                    dispatch.accept(data)
                    record = enqueue.call_args.args[1]
                    if target == 'thread':
                        self.assertEqual(record['thread_id'], '11111111-1111-4111-8111-111111111111')
                        self.assertEqual(record['conversation_mode'], 'continue')
                    elif target == 'legacy':
                        self.assertNotIn('project_id', record)
                    else:
                        self.assertEqual(record['project_id'], json.loads(target))

    def test_native_project_receipt_binds_tool_target_and_response(self):
        receipt = {'source': 'codex', 'hostId': 'local', 'threadId': 'thread', 'projectId': None}
        item = {'type': 'McpToolCall', 'server': 'codex_app', 'tool': 'move_thread_to_project',
                'status': 'completed', 'arguments': {'threadId': 'thread', 'projectId': None},
                'result': {'content': [{'type': 'text', 'text': json.dumps(receipt)}], 'isError': False}}
        self.assertTrue(dispatch.project_tool_receipt_matches(item, 'thread', None))
        self.assertFalse(dispatch.project_tool_receipt_matches(item, 'other', None))
        self.assertFalse(dispatch.project_tool_receipt_matches(item, 'thread', 'local-one'))
        item['result']['isError'] = True
        self.assertFalse(dispatch.project_tool_receipt_matches(item, 'thread', None))
        item['result']['isError'] = False
        item['result']['content'][0]['text'] = 'PLACEMENT-READY'
        self.assertFalse(dispatch.project_tool_receipt_matches(item, 'thread', None))

    def test_project_catalog_and_membership_use_explicit_desktop_state(self):
        state = {'local-projects': {'local-one': {'name': 'One', 'rootPaths': ['/work']}},
                 'thread-project-assignments': {'thread': {'projectKind': 'local', 'projectId': 'local-one'}},
                 'projectless-thread-ids': []}
        with patch.object(dispatch, 'desktop_state', return_value=state):
            self.assertEqual(dispatch.desktop_projects(), [{'project_id': 'local-one', 'name': 'One', 'paths': ['/work']}])
            self.assertTrue(dispatch.has_project_membership('thread', 'local-one'))
            self.assertFalse(dispatch.has_project_membership('thread', None))
            self.assertFalse(dispatch.has_project_membership('unknown', None))
            state['projectless-thread-ids'] = ['thread']
            self.assertFalse(dispatch.has_project_membership('thread', 'local-one'))
            state['thread-project-assignments'] = {}
            self.assertTrue(dispatch.has_project_membership('thread', None))

    def test_project_setup_waits_for_its_own_completed_turn_and_verified_membership(self):
        with tempfile.TemporaryDirectory() as root:
            path = Path(root) / 'job.json'
            setup_id = '11111111-1111-4111-8111-111111111111'
            rollout = Path(root) / 'sessions' / f'rollout-{setup_id}.jsonl'
            rollout.parent.mkdir()
            rollout.touch()
            record = {'native_session_id': 'thread', 'project_id': None, 'task_title': 'TASK-TEST',
                      'workspace': root, 'harness_home': root}
            dispatch.save(path, record)
            def wake(*args, **kwargs):
                client = record['project_assignment_client_id']
                rows = [{'type': 'item_completed', 'turn_id': 'setup',
                         'item': {'type': 'UserMessage', 'client_id': client}},
                        {'type': 'task_complete', 'turn_id': 'other'},
                        {'type': 'task_complete', 'turn_id': 'setup'}]
                rollout.write_text(''.join(json.dumps({'type': 'event_msg', 'timestamp': 'now', 'payload': row}) + '\n' for row in rows))
            with patch.object(dispatch, 'AppServer') as app, patch.object(dispatch.subprocess, 'run', side_effect=wake), \
                    patch.object(dispatch, 'has_project_membership', return_value=True), \
                    patch.object(dispatch, 'safe_desktop_settings', return_value=True):
                server = app.return_value
                server.call.return_value = {'thread': {'id': setup_id, 'path': str(rollout)},
                                            'queuedSubmission': {'id': 'queue'}}
                self.assertIsNone(dispatch.assign_desktop_project(path, record, None))
                self.assertEqual(record['project_assignment_status'], 'verified')
                self.assertEqual(record['project_assignment_turn_id'], 'setup')
                self.assertNotIn('turn_id', record)
                calls = [call for call in server.call.call_args_list if call.args[0] == 'thread/queue/add']
                self.assertEqual(len(calls), 1)
                self.assertIn('"projectId": null', calls[0].args[1]['input'][0]['text'])

    def test_failed_placement_never_reports_verified(self):
        with tempfile.TemporaryDirectory() as root:
            path = Path(root) / 'job.json'
            setup_id = '11111111-1111-4111-8111-111111111111'
            rollout = Path(root) / 'sessions' / f'rollout-{setup_id}.jsonl'
            rollout.parent.mkdir()
            rollout.touch()
            record = {'native_session_id': 'thread', 'project_id': 'local-one', 'task_title': 'TASK-TEST',
                      'workspace': root, 'harness_home': root}
            dispatch.save(path, record)
            def wake(*args, **kwargs):
                rows = [{'type': 'item_completed', 'turn_id': 'setup', 'item': {
                    'type': 'UserMessage', 'client_id': record['project_assignment_client_id']}},
                    {'type': 'task_complete', 'turn_id': 'setup'}]
                rollout.write_text(''.join(json.dumps({'type': 'event_msg', 'timestamp': 'now', 'payload': row}) + '\n' for row in rows))
            with patch.object(dispatch, 'AppServer') as app, patch.object(dispatch.subprocess, 'run', side_effect=wake), \
                    patch.object(dispatch, 'has_project_membership', return_value=False), \
                    patch.object(dispatch, 'safe_desktop_settings', return_value=True):
                app.return_value.call.return_value = {'thread': {'id': setup_id, 'path': str(rollout)},
                                                      'queuedSubmission': {'id': 'queue'}}
                outcome = dispatch.assign_desktop_project(path, record, None)
                self.assertEqual(outcome[0], 'blocked')
                self.assertEqual(outcome[2]['project_assignment_status'], 'failed')

    def test_desktop_resume_requires_persisted_read_only_permissions(self):
        with tempfile.TemporaryDirectory() as root:
            path = Path(root) / 'rollout.jsonl'
            settings = {'approval_policy': 'never', 'permission_profile': {
                'type': 'managed', 'network': 'restricted', 'file_system': {
                    'type': 'restricted', 'entries': [{'access': 'read'}]}}}
            event = {'type': 'event_msg', 'timestamp': '2026-11-10T05:20:00Z',
                     'payload': {'type': 'thread_settings_applied', 'thread_settings': settings}}
            path.write_text(json.dumps(event) + '\n')
            self.assertTrue(dispatch.safe_desktop_settings(path))
            settings['approval_policy'] = 'on-request'
            path.write_text(json.dumps(event) + '\n')
            self.assertFalse(dispatch.safe_desktop_settings(path))

    def test_desktop_attribution_ignores_other_turns(self):
        def event(kind, turn_id, item=None):
            return {'type': 'event_msg', 'timestamp': '2026-11-10T05:20:00Z',
                    'payload': {'type': kind, 'turn_id': turn_id, 'item': item or {}}}

        rows = [event('item_completed', 'other', {'type': 'UserMessage', 'client_id': 'other'}),
                event('turn_aborted', 'other'),
                event('item_completed', 'ours', {'type': 'UserMessage', 'client_id': 'request'}),
                event('item_completed', 'ours', {'type': 'AgentMessage'}),
                event('turn_aborted', 'other')]
        with tempfile.TemporaryDirectory() as root:
            path = Path(root) / 'job.json'
            record = {'turn_id': None, 'desktop_client_message_id': 'request'}
            data = ''.join(json.dumps(row) + '\n' for row in rows)
            self.assertIsNone(dispatch.desktop_events(io.BytesIO(data.encode()), path, record))
            self.assertEqual((record['status'], record['turn_id']), ('running', 'ours'))
            cancelled = json.dumps(event('turn_aborted', 'ours')) + '\n'
            self.assertEqual(dispatch.desktop_events(io.BytesIO(cancelled.encode()), path, record)[:2],
                             ('cancelled', 'desktop.turn_aborted'))

    def test_progress_and_terminal_are_attributed_to_the_accepted_turn(self):
        def notification(method, **params):
            return {'method': method, 'params': {'threadId': 'thread', **params}}

        with tempfile.TemporaryDirectory() as root:
            root = str(Path(root).resolve())
            path = Path(root) / 'job.json'
            record = {'workspace': root, 'request_id': 'test-request', 'task_title': 'TASK-FIXTURE',
                      'native_execution': 'not_started'}
            dispatch.save(path, record)
            with patch.object(dispatch, 'AppServer') as app:
                server = app.return_value
                server.call.side_effect = [{'thread': {'cwd': root, 'id': 'thread'}}, {}]
                server.request.return_value = 4

                def events():
                    yield {'id': 4, 'result': {'turn': {'id': 'expected'}}}
                    yield notification('item/started', turnId='expected', item={'type': 'userMessage'})
                    self.assertEqual(record['status'], 'accepted')
                    yield notification('turn/completed', turn={'id': 'wrong', 'status': 'completed'})
                    self.assertEqual(record['status'], 'accepted')
                    yield notification('item/completed', turnId='expected',
                                       item={'type': 'agentMessage', 'text': 'marker'})
                    self.assertEqual(record['status'], 'running')
                    yield notification('turn/completed', turn={'id': 'expected', 'status': 'completed'})

                server.read.side_effect = events()
                self.assertEqual(dispatch.execute(path, record, 'harmless', 0),
                                 ('completed', 'turn/completed', {'result': 'marker'}))
                server.close.assert_called_once()
                self.assertEqual(server.request.call_count, 1)

    def test_reconciliation_reads_same_turn_and_never_resumes(self):
        with tempfile.TemporaryDirectory() as root:
            root = str(Path(root).resolve())
            path = Path(root) / 'job.json'
            record = {'status': 'running', 'workspace': root, 'native_session_id': 'thread',
                      'turn_id': 'expected', 'native_execution': 'running', 'request_id': 'test-request'}
            dispatch.save(path, record)
            turn = {'id': 'expected', 'status': 'interrupted', 'items': []}
            with patch.object(dispatch, 'AppServer') as app:
                server = app.return_value
                server.call.return_value = {'thread': {'id': 'thread', 'cwd': root, 'turns': [turn]}}
                dispatch.reconcile(path)
                self.assertEqual(json.loads(path.read_text())['status'], 'unknown')
                turn.update(status='completed', items=[{'type': 'agentMessage', 'text': 'recovered'}])
                dispatch.reconcile(path)
                final = json.loads(path.read_text())
                self.assertEqual((final['turn_id'], final['status'], final['result']),
                                 ('expected', 'completed', 'recovered'))
                self.assertTrue(all(call.args[0] == 'thread/read' for call in server.call.call_args_list))


if __name__ == '__main__':
    unittest.main()
