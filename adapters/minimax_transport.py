#!/usr/bin/env python3
"""Loopback-only JSON transport for the COMP2501 HTTP gateway.

Some plaintext request bodies time out in transit. Unicode-escaping JSON strings
preserves the decoded request exactly, including tool history and signatures.
No credentials or request/response bodies are logged or stored.
"""
import http.client
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import json
import re
from urllib.parse import urlsplit

HOST = 'www.bio8.cs.hku.hk'
PORT = 18761
MAX_BODY = 16 * 1024 * 1024
STRINGS = re.compile(r'"(?:[^"\\]|\\.)*"')


def encode_request(body):
    value = json.loads(body)

    def escape(match):
        text = json.loads(match.group())
        return '"' + ''.join(
            f'\\u{ord(char):04x}' if ord(char) <= 0xffff
            else json.dumps(char, ensure_ascii=True)[1:-1]
            for char in text
        ) + '"'

    return STRINGS.sub(escape, json.dumps(value, ensure_ascii=True)).encode('ascii')


class Handler(BaseHTTPRequestHandler):
    # EOF delimits streaming bodies; the client cannot mistake a truncated body
    # for a completed SSE message (message_stop remains provider-owned).
    protocol_version = 'HTTP/1.0'

    def log_message(self, *args):
        pass

    def do_GET(self):
        if self.path == '/health':
            self.send_response(200)
            self.end_headers()
            self.wfile.write(b'{"ok":true}')
        elif urlsplit(self.path).path == '/v1/models':
            self.forward()
        else:
            self.send_error(404)

    def do_POST(self):
        if urlsplit(self.path).path not in ('/v1/messages', '/v1/messages/count_tokens'):
            self.send_error(404)
            return
        self.forward()

    def forward(self):
        upstream = http.client.HTTPConnection(HOST, 8080, timeout=180)
        started = False
        try:
            self.connection.settimeout(180)
            body = None
            if self.command == 'POST':
                if self.headers.get('Transfer-Encoding'):
                    self.send_error(400)
                    return
                length = int(self.headers.get('Content-Length', '0'))
                if length <= 0 or length > MAX_BODY:
                    self.send_error(413)
                    return
                raw = self.rfile.read(length)
                if len(raw) != length:
                    self.send_error(400)
                    return
                body = encode_request(raw)
            headers = {'Content-Type': 'application/json', 'Accept-Encoding': 'identity'}
            for name in ('x-api-key', 'authorization', 'anthropic-version', 'anthropic-beta', 'accept'):
                if self.headers.get(name):
                    headers[name] = self.headers[name]
            upstream.request(self.command, self.path, body=body, headers=headers)
            response = upstream.getresponse()
            self.send_response(response.status)
            for name in ('content-type', 'retry-after', 'request-id'):
                if response.getheader(name):
                    self.send_header(name, response.getheader(name))
            self.end_headers()
            started = True
            while chunk := response.read1(65536):
                self.wfile.write(chunk)
                self.wfile.flush()
        except (ValueError, UnicodeError):
            if not started:
                self.send_error(400, 'Invalid JSON request')
        except (OSError, http.client.HTTPException):
            if not started:
                self.send_error(502, 'Course gateway transport failed')
        finally:
            upstream.close()
            self.close_connection = True


if __name__ == '__main__':
    ThreadingHTTPServer(('127.0.0.1', PORT), Handler).serve_forever()
