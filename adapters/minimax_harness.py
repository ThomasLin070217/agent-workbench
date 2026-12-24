"""Run MiniMax in DSH, including headless builds without credential loading."""
import os
from pathlib import Path
import re
import shlex
import sys


def main():
    name = 'COMP2501_MINIMAX_API_KEY'
    env = dict(os.environ)
    if not env.get(name):
        home = Path(env.get('DSH_HOME', Path.home() / '.dsh'))
        credentials = Path(env.get('DSH_CREDENTIALS_FILE', home / '.credentials.yaml'))
        if credentials.is_file():
            match = re.search(r'^\s*' + name + r':\s*(.+)$', credentials.read_text(), re.M)
            if match:
                values = shlex.split(match[1], comments=True)
                if len(values) == 1 and values[0] not in ('null', '~', '|', '>'):
                    env[name] = values[0]
    if not env.get(name):
        sys.exit('MiniMax credential missing: set COMP2501_MINIMAX_API_KEY or store it in DSH credentials.')
    patch = Path(__file__).resolve().with_name('minimax-harness.patch.yml')
    os.execvpe('dsh', ['dsh', 'headless', '--patch', str(patch), *sys.argv[1:]], env)


if __name__ == '__main__':
    main()
