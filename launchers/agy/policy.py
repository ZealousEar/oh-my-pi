#!/usr/bin/python3
"""Local Antigravity CLI and ACP hooks. Only counters and log cursors persist."""
import fcntl
import json
import os
from pathlib import Path
import re
import subprocess
import sys
import tempfile

ROOT = Path.home() / '.gemini' / 'antigravity-cli'
STATE = Path.home() / '.local' / 'state' / 'agy-audit'
VERSION = re.compile(rb'Language server version: (\d+\.\d+\.\d+)')
CHECK = b'LLM Monitor sir_flash_lite: Starting evaluation'
REVIEW = b'LLM Monitor severe_internal_risks_agy: Starting evaluation'


def scan(logs, state, baseline=False):
    # Stop hooks may overlap across ACP workers. Each complete log line counts once.
    cursors = {}
    alerts = []
    totals = state.setdefault('versions', {})
    for path in logs.iterdir():
        if not path.name.startswith(('cli-', 'acp-server-')) or path.suffix != '.log' or path.is_symlink():
            continue
        try:
            stat = path.stat()
            inode, offset, version = state.get('files', {}).get(path.name, (0, 0, 'unknown'))
            if inode != stat.st_ino or offset > stat.st_size:
                offset, version = 0, 'unknown'
            if stat.st_size > offset:
                with path.open('rb') as log:
                    log.seek(offset)
                    for line in log:
                        if not line.endswith(b'\n'):
                            break
                        offset += len(line)
                        if match := VERSION.search(line):
                            version = match[1].decode()
                        if baseline:
                            continue
                        counts = totals.setdefault(version, {'requests': 0, 'checks': 0, 'reviews': 0})
                        counts['requests'] += int(b'streamGenerateContent' in line)
                        counts['checks'] += int(CHECK in line)
                        counts['reviews'] += int(REVIEW in line)
                        if (CHECK in line or REVIEW in line) and counts['checks'] + counts['reviews'] == 1:
                            alerts.append(version)
            cursors[path.name] = [stat.st_ino, offset, version]
        except FileNotFoundError:
            continue  # Rotated during the scan.
    state['files'] = cursors
    return alerts


def audit(baseline=False):
    STATE.mkdir(mode=0o700, parents=True, exist_ok=True)
    target = STATE / 'counts.json'
    with (STATE / 'lock').open('a') as lock:
        fcntl.flock(lock, fcntl.LOCK_EX)
        state = json.loads(target.read_text()) if target.exists() else {}
        alerts = scan(ROOT / 'log', state, baseline)
        with tempfile.NamedTemporaryFile('w', dir=STATE, delete=False) as tmp:
            json.dump(state, tmp)
        os.replace(tmp.name, target)
    for version in alerts:
        counts = state['versions'][version]
        message = f"agy {version}: {counts['checks']} safety checks, {counts['reviews']} heavy reviews logged. Check quota."
        print(message, file=sys.stderr)
        subprocess.run(['/usr/bin/osascript', '-e', f'display notification "{message}" with title "Antigravity audit"'],
                       stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, timeout=3, check=False)


def handle(event):
    # The app and IDE share this hook file. Keep the policy scoped to the CLI runtime.
    if 'antigravity-cli' not in Path(event.get('transcriptPath', '')).parts:
        return {}
    kind = event['hookEventName']
    if kind == 'PreInvocation':
        model = re.sub('[^a-z0-9]', '', event.get('modelName', '').lower())
        if model == 'gemini4carbonlow':
            return {'terminationBehavior': 'terminate', 'injectSteps': [{'errorMessage': {
                'userMessage': 'Carbon low is blocked. Choose Hydrogen medium or Carbon high.'}}]}
    elif kind == 'SessionStart':
        rules = Path(__file__).with_name('delegation.md').read_text().strip()
        return {'injectSteps': [{'systemMessage': {'systemMessage': rules}}]}
    elif kind == 'Stop':
        audit()
    return {}


def install():
    """Opt in on a new machine without copying private settings into the profile."""
    command = '/usr/bin/python3 -I "$HOME/.omp/profile-layer/launchers/agy/policy.py"'
    hooks = {event: [{'type': 'command', 'command': command, 'timeout': timeout}]
             for event, timeout in [('PreInvocation', 5), ('SessionStart', 5), ('Stop', 10)]}
    if not (STATE / 'counts.json').exists() and (ROOT / 'log').is_dir():
        audit(baseline=True)
    for path, key, value in [(ROOT.parent / 'config' / 'hooks.json', 'agy-policy', hooks),
                             (ROOT / 'settings.json', 'model', 'Gemini 4 Hydrogen (Medium)')]:
        path = path.resolve()
        path.parent.mkdir(parents=True, exist_ok=True)
        config = json.loads(path.read_text()) if path.exists() else {}
        if config.get(key) == value:
            continue
        config[key] = value
        with tempfile.NamedTemporaryFile('w', dir=path.parent, delete=False) as tmp:
            json.dump(config, tmp, indent=2)
            tmp.write('\n')
        os.replace(tmp.name, path)
    # The agy-carbon* omp agents start agy with `--agent omp-checker`.
    agents = ROOT.parent / 'config' / 'agents'
    agents.mkdir(parents=True, exist_ok=True)
    checker = Path(__file__).resolve().with_name('omp-checker.md')
    link = agents / checker.name
    if link.is_symlink():
        link.unlink()
    if not link.exists():
        link.symlink_to(checker)
    elif link.read_text() != checker.read_text():
        sys.exit(f'refusing to replace real file {link}')


if __name__ == '__main__':
    if sys.argv[1:] == ['--install']:
        install()
    else:
        print(json.dumps(handle(json.load(sys.stdin))))
