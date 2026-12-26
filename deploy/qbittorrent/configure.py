"""Upgrade only managed WebUI settings before qBittorrent opens its profile."""
import base64
import configparser
import hashlib
import os
from pathlib import Path
import secrets

os.umask(0o077)
profile = Path('/config/qBittorrent/config/qBittorrent.conf')
config = configparser.RawConfigParser(delimiters=('=',), strict=False, default_section='__unused__')
config.optionxform = str
config.read(profile, encoding='utf-8')
prefs = config['Preferences']
for key, value in {'LocalHostAuth': 'true', 'AuthSubnetWhitelistEnabled': 'false',
                   'CSRFProtection': 'true', 'ClickjackingProtection': 'true',
                   'HostHeaderValidation': 'true'}.items():
    prefs['WebUI\\' + key] = value

key = r'WebUI\Password_PBKDF2'
legacy = '"@ByteArray(l7j6fhPTUbnYnh6fGl+pNg==:PLXvxMKebLsG85nv17nuFM+bJEFu5aGhxr84eLPEXYxlsG23hodrhA8GOj9iLZO6HQAJfNkVY679L5j9uOlSFQ==)"'
credential = Path('/run/gamecube/qb-password')
if prefs.get(key, legacy) == legacy:
    credential.parent.mkdir(parents=True, exist_ok=True)
    if not credential.exists():
        temp = credential.with_suffix('.tmp')
        temp.write_text(secrets.token_urlsafe(32), encoding='ascii')
        temp.replace(credential)
    salt = secrets.token_bytes(16)
    digest = hashlib.pbkdf2_hmac('sha512', credential.read_bytes(), salt, 100000)
    prefs[key] = '"@ByteArray({}:{})"'.format(base64.b64encode(salt).decode(), base64.b64encode(digest).decode())

temporary = profile.with_suffix('.tmp')
with temporary.open('w', encoding='utf-8') as output:
    config.write(output, space_around_delimiters=False)
temporary.replace(profile)
