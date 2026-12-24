#!/usr/bin/env python3
"""Synchronize release versions from the latest changelog entry."""
import json
import re
from pathlib import Path
match = re.search(r'^## \[(\d+\.\d+\.\d+)\](?: - [^\n]+)?$', Path('CHANGELOG.md').read_text(), re.M)
if not match:
    raise SystemExit('CHANGELOG.md must start with a semantic-version release heading')
version = match.group(1)
for filename in ('package.json', 'manifest.json'):
    path = Path(filename)
    contents = path.read_text()
    if json.loads(contents).get('version') != version:
        path.write_text(re.sub(r'("version"\s*:\s*)"[^"]+"', rf'\g<1>"{version}"', contents, count=1))
lock_path = Path('package-lock.json')
lock_contents = lock_path.read_text()
lock = json.loads(lock_contents)
if lock.get('version') != version or lock.get('packages', {}).get('', {}).get('version') != version:
    lock_path.write_text(
        re.sub(r'("version"\s*:\s*)"[^"]+"', rf'\g<1>"{version}"', lock_contents, count=2)
    )
print(f'Synchronized release metadata to {version}')
