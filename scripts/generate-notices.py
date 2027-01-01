"""Refresh the checked-in notices after dependency changes, on the Windows packaging host."""
import hashlib
import html
import json
import os
from pathlib import Path
import re
import subprocess
import zipfile

ROOT = Path(__file__).resolve().parents[1]
TAURI = ROOT / 'src-tauri'
TARGET = TAURI / 'target'
CACHE = TARGET / 'preflight'
CACHE.mkdir(parents=True, exist_ok=True)
texts = {}


def add(label, data):
    body = '\n'.join(line.rstrip() for line in data.decode('utf-8-sig').splitlines()).strip()
    if not body or '\0' in body:
        raise ValueError(label)
    texts.setdefault(body, []).append(label)


def fetch(name, url, sha):
    path = CACHE / name
    if not path.is_file() or hashlib.sha256(path.read_bytes()).hexdigest() != sha:
        subprocess.run(['curl.exe', '--proto', '=https', '-fsSL', '--retry', '3', '-o', path, url], check=True)
    if hashlib.sha256(path.read_bytes()).hexdigest() != sha:
        raise ValueError(f'Unexpected digest for {name}')
    return path


# These crates omit the workspace license from the published archive.
WEBVIEW_MIT = '0dcf41516e608bbcb6cdc5229feb7b86fe4a643b85e7df251133c93408fdac73'
fallback = {
    'alloc-stdlib': 'c0c56f26d9c051cac4d200c34c84e7ae9aaa853e01a982a1df08b09931e518ae',
    'clipboard-win': 'c9bff75738922193e67fa726fa225535870d2aa1059f91452c411736284ad566',
    'webview2-com': WEBVIEW_MIT, 'webview2-com-sys': WEBVIEW_MIT, 'webview2-com-macros': WEBVIEW_MIT,
    'selectors': '3f3d9e0024b1921b067d6f7f88deb4a60cbe7a78e76c64e3f1d7fc3b779b9d04',
    'tauri-plugin': '9dd42ea92cff2ede5cd477cbfcce051b2d0115c0ac7f368ee88cb545055dff1d',
}

metadata = json.loads((TARGET / 'pe-meta.json').read_text(encoding='utf-8-sig'))
for package in metadata['packages']:
    if package['id'] == metadata['resolve']['root']:
        continue
    name, version = package['name'], package['version']
    label = f"crate {name}@{version}"
    if package['license'] == 'MPL-2.0':
        label += f' (unmodified source: https://crates.io/api/v1/crates/{name}/{version}/download)'
    folder = Path(package['manifest_path']).parent
    files = sorted(p for p in folder.iterdir() if p.is_file() and
                   re.match(r'^(licen[cs]e|notice|copyright)', p.name, re.I) and p.suffix != '.spdx')
    if not files:
        commit = json.loads((folder / '.cargo_vcs_info.json').read_bytes())['git']['sha1']
        repo = package['repository'].removeprefix('https://github.com/')
        url = f'https://raw.githubusercontent.com/{repo}/{commit}/LICENSE'
        if name == 'tauri-plugin':
            url += '-MIT'
        if name == 'selectors':
            url = 'https://www.mozilla.org/MPL/2.0/index.txt'
        add(label + ' | ' + url, fetch(name, url, fallback[name]).read_bytes())
        continue
    # Select MIT when it is an alternative. Preserve cumulative conditions and copyright files.
    mit = [p for p in files if re.match(r'license[-_.]mit\b', p.name, re.I)]
    if mit:
        files = mit + [p for p in files if re.search(r'third-party|copyright|notice|unicode|libm', p.name, re.I)
                       or (name == 'brotli' and 'BSD' in p.name)]
    for path in files:
        add(label + ' | ' + path.name, path.read_bytes())

lock = json.loads((ROOT / 'package-lock.json').read_bytes())
for key, package in lock['packages'].items():
    if not key or package.get('dev'):
        continue
    label = 'npm ' + key.removeprefix('node_modules/') + '@' + package['version']
    file = 'LICENSE-MIT' if key.endswith('/@tauri-apps/api') else 'LICENSE'
    add(label + ' | ' + file, (ROOT / key / file).read_bytes())

# Vite emits a small preload helper in the client bundle.
vite = (ROOT / 'node_modules/vite/LICENSE.md').read_bytes().split(b'# Licenses of bundled dependencies')[0]
add('Vite preload helper ' + lock['packages']['node_modules/vite']['version'], vite)
tools = Path(os.environ['LOCALAPPDATA']) / 'tauri'
add('NSIS 3.13 (installer only)', (tools / 'NSIS-3.13/COPYING').read_bytes())
add('nsis_tauri_utils 0.6.1 (installer only)', (tools / 'NSIS-plugins/nsis_tauri_utils-0.6.1/LICENSE_MIT').read_bytes())
webview = fetch('WebView.zip',
                'https://api.nuget.org/v3-flatcontainer/microsoft.web.webview2/1.0.3800.47/microsoft.web.webview2.1.0.3800.47.nupkg',
                '56c9f26bdd07916a2d1949fb58a5c7e434dfa1173577dca879206050c4e718db')
with zipfile.ZipFile(webview) as archive:
    for name in ['LICENSE.txt', 'NOTICE.txt']:
        add('Microsoft WebView2Loader 1.0.3800.47 | ' + name, archive.read(name))
ort = TARGET / 'ort-x64/onnxruntime-win-x64-1.24.2.zip'
if hashlib.sha256(ort.read_bytes()).hexdigest() != '8e3e9c826375352e29cb2614fe44f3d7a4b0ff7b8028ad7a456af9d949a7e8b0':
    raise ValueError('Unexpected ORT archive')
with zipfile.ZipFile(ort) as archive:
    for name in ['LICENSE', 'ThirdPartyNotices.txt']:
        add('Microsoft ONNX Runtime CPU 1.24.2 | ' + name, archive.read('onnxruntime-win-x64-1.24.2/' + name))

sysroot = Path(subprocess.check_output(['rustc', '--print', 'sysroot'], text=True).strip())
copyrights = (sysroot / 'share/doc/rust/COPYRIGHT-library.html').read_text(encoding='utf-8')
plain = html.unescape(re.sub(r'<[^>]*>', '', copyrights))
# The standard library notice repeats identical license bodies for different paths.
add('Rust standard library | COPYRIGHT-library.html', re.sub(r'\n\s*\n', '\n\n', plain).encode())

result = ['SnapInk | Third-party copyright and license notices',
          'Each section names all components to which its full text applies.',
          'Build dependencies are included for completeness. See THIRD_PARTY_LICENSES.md for source links.']
for body, labels in texts.items():
    result.extend(['', '=== SnapInk notice ' + '=' * 59, *labels, '-' * 78, body])
(TAURI / 'THIRD_PARTY_NOTICES.txt').write_text('\n'.join(result) + '\n', encoding='utf-8', newline='\n')
print(f'{len(texts)} distinct notices, {sum(map(len, texts.values()))} references')
