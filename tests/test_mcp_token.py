import importlib.util
import os
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch

class Token(unittest.TestCase):
    def test_private_stable_token_and_bad_permissions(self):
        with tempfile.TemporaryDirectory() as tmp:
            with patch.dict(os.environ, {'MY_AGENTS_STATE':tmp}, clear=False):
                spec=importlib.util.spec_from_file_location('token_runtime',Path(__file__).resolve().parents[1]/'runtime.py')
                module=importlib.util.module_from_spec(spec); spec.loader.exec_module(module)
            path=Path(tmp)/'private/token'
            module.ENV={'MCP_AUTH_TOKEN_FILE':str(path)}
            module.load_mcp_token()
            token=module.ENV['MCP_AUTH_TOKEN']
            self.assertEqual(module.child_env('mcp')['MCP_AUTH_TOKEN'],token)
            for role in ['serve','local','ngrok','cli']:
                self.assertNotIn('MCP_AUTH_TOKEN',module.child_env(role))
            self.assertGreaterEqual(len(token),32)
            self.assertEqual(path.stat().st_mode & 0o777,0o600)
            module.ENV.pop('MCP_AUTH_TOKEN'); module.load_mcp_token()
            self.assertEqual(token,module.ENV.pop('MCP_AUTH_TOKEN'))
            path.chmod(0o644)
            with self.assertRaises(RuntimeError): module.load_mcp_token()
            path.chmod(0o600);path.write_text('short')
            with self.assertRaises(RuntimeError): module.load_mcp_token()

if __name__=='__main__': unittest.main()
