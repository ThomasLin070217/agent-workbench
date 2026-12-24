import importlib.util
import json
from pathlib import Path
import unittest

spec = importlib.util.spec_from_file_location(
    'minimax_transport', Path(__file__).resolve().parents[1] / 'adapters/minimax_transport.py')
transport = importlib.util.module_from_spec(spec)
spec.loader.exec_module(transport)


class EncodingTest(unittest.TestCase):
    def test_preserves_tool_history_and_unicode(self):
        payload = {
            'model': 'MiniMax-M3.1-Flash', 'max_tokens': 8192, 'stream': True,
            'messages': [
                {'role': 'assistant', 'content': [
                    {'type': 'tool_use', 'id': 'call_123', 'name': 'read',
                     'input': {'path': '/中文/😀.txt', 'quoted': '"\\\n\t'}}]},
                {'role': 'user', 'content': [
                    {'type': 'tool_result', 'tool_use_id': 'call_123',
                     'content': '<script> SELECT * FROM table; 中文 😀', 'is_error': False}]},
            ],
            'metadata': None,
        }
        encoded = transport.encode_request(json.dumps(payload, ensure_ascii=False).encode())
        self.assertEqual(json.loads(encoded), payload)
        self.assertTrue(encoded.isascii())
        self.assertNotIn(b'SELECT', encoded)
        self.assertNotIn(b'<script>', encoded)

    def test_rejects_malformed_json(self):
        with self.assertRaises(ValueError):
            transport.encode_request(b'{"broken":')


if __name__ == '__main__':
    unittest.main()
