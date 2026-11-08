#!/usr/bin/env python3
"""Approve exactly the request displayed in the user's ChatGPT OAuth browser flow."""
import argparse
import json
import os
from pathlib import Path
import re
import urllib.request

parser = argparse.ArgumentParser(description='Confirm one visible ChatGPT connection request on this Mac.')
parser.add_argument('request_id')
args = parser.parse_args()
if not re.fullmatch(r'[A-Za-z0-9_-]{43}', args.request_id):
    parser.error('Expected the exact request ID displayed on the approval page')
path = Path(os.environ.get('MCP_AUTH_TOKEN_FILE', Path.home() / '.config/agent-workbench/mcp.token'))
token = os.environ.get('MCP_AUTH_TOKEN') or path.read_text().strip()
port = int(os.environ.get('MCP_PORT', '3002'))
request = urllib.request.Request(f'http://127.0.0.1:{port}/oauth/local-approve/{args.request_id}', data=b'', headers={'Authorization': 'Bearer ' + token})
with urllib.request.build_opener(urllib.request.ProxyHandler({})).open(request, timeout=5) as response:
    result = json.load(response)
print('已确认本次连接。浏览器将自动返回 ChatGPT。' if result.get('approved') else '未确认，请检查请求状态。')
