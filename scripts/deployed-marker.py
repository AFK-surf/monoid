#!/usr/bin/env python3
"""Read and record successful releases with the workflow's GitHub token."""
import argparse
import http.client
import json
import os
import re
import subprocess
import sys
import time
import urllib.error
import urllib.parse
import urllib.request
import uuid

API = 'https://api.github.com'
PAGE_SIZE = 30
MAX_PAGES = 3
SHA = re.compile(r'[0-9a-f]{40}')


def send(req):
    """Make one attempt; return (JSON, None), or (None, reason) and whether to retry."""
    try:
        with urllib.request.urlopen(req, timeout=10) as response:
            return json.load(response), None, False
    except urllib.error.HTTPError as exc:
        exc.close()
        return None, f'HTTP {exc.code}', 500 <= exc.code < 600
    except (OSError, http.client.HTTPException) as exc:
        return None, type(exc).__name__, True
    except ValueError:
        raise RuntimeError('Invalid JSON from GitHub deployments') from None


def build(path, body=None):
    token = os.getenv('GH_TOKEN') or os.getenv('GITHUB_TOKEN')
    repo = os.getenv('GITHUB_REPOSITORY')
    if not token or not repo:
        raise RuntimeError('Set GITHUB_REPOSITORY and GH_TOKEN or GITHUB_TOKEN')
    return urllib.request.Request(
        f'{API}/repos/{repo}/deployments{path}',
        data=json.dumps(body).encode() if body is not None else None,
        headers={'Authorization': f'Bearer {token}', 'Accept': 'application/vnd.github+json',
                 'X-GitHub-Api-Version': '2022-11-28', 'Content-Type': 'application/json'})


def request(path, body=None, landed=None):
    """Retry 5xx and network failures. A write passes landed(), which reads once
    after each failure, because GitHub can store a write and still answer 500."""
    req = build(path, body)
    for attempt in range(3):
        result, reason, retry = send(req)
        if reason is None:
            return result
        if not retry:
            break
        if attempt < 2 or landed:
            time.sleep(5 * (attempt + 1))
        if landed:
            found = landed()
            if found is not None:
                return found
    raise RuntimeError(f'{req.get_method()} deployments{path} failed ({reason})')


def lookup(path):
    """Read once for recovery; a failed read counts as not found."""
    try:
        result, reason, _ = send(build(path))
    except RuntimeError:
        return None
    return None if reason else result


def statuses(item):
    if not isinstance(item, dict) or type(item.get('id')) is not int or item['id'] <= 0:
        raise RuntimeError('Invalid GitHub deployment ID')
    return f"/{item['id']}/statuses"


def record(env, sha):
    if not SHA.fullmatch(sha):
        raise RuntimeError('Expected a full lowercase commit SHA')
    nonce = uuid.uuid4().hex

    def created():
        query = urllib.parse.urlencode({'environment': env, 'sha': sha, 'per_page': 10})
        items = lookup('?' + query)
        for item in items if isinstance(items, list) else []:
            if isinstance(item, dict) and isinstance(item.get('payload'), dict) \
                    and item['payload'].get('nonce') == nonce:
                return item
        return None

    deployment = request('', {
        'ref': sha, 'environment': env, 'task': 'deploy', 'auto_merge': False,
        'required_contexts': [], 'transient_environment': False,
        'production_environment': False, 'description': f'Record {env}',
        'payload': {'nonce': nonce}}, created)
    path = statuses(deployment)

    def succeeded():
        states = lookup(path + '?per_page=1')
        if isinstance(states, list) and states and isinstance(states[0], dict) \
                and states[0].get('state') == 'success':
            return states[0]
        return None

    status = request(path, {'state': 'success', 'description': f'Published {env}'}, succeeded)
    if not isinstance(status, dict) or status.get('state') != 'success':
        raise RuntimeError('GitHub did not confirm the successful deployment')


def latest(env):
    saw_status = False
    exhausted = False
    for page in range(1, MAX_PAGES + 1):
        query = urllib.parse.urlencode({'environment': env, 'per_page': PAGE_SIZE, 'page': page})
        deployments = request('?' + query)
        if not isinstance(deployments, list):
            raise RuntimeError('Invalid GitHub deployment list')
        for item in deployments:
            states = request(statuses(item) + '?per_page=1')
            if not isinstance(states, list):
                raise RuntimeError('Invalid GitHub deployment status list')
            if not states:
                continue
            saw_status = True
            if not isinstance(states[0], dict) or not states[0].get('state'):
                raise RuntimeError('Invalid GitHub deployment status')
            sha = item.get('sha')
            if states[0]['state'] == 'success' and isinstance(sha, str) and SHA.fullmatch(sha):
                return sha
        if len(deployments) < PAGE_SIZE:
            exhausted = True
            break
    # The first record() can create a deployment but fail to post its status.
    if exhausted and not saw_status:
        return ''
    raise RuntimeError(f'No successful deployment found for {env}')


def legacy_tag(tag):
    result = subprocess.run(['git', 'rev-parse', '-q', '--verify', f'refs/tags/{tag}^{{commit}}'],
                            capture_output=True, text=True)
    if result.returncode == 1:
        return ''
    sha = result.stdout.strip()
    if result.returncode or not SHA.fullmatch(sha):
        raise RuntimeError('Could not read the legacy deployment tag')
    return sha


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__)
    commands = parser.add_subparsers(dest='command', required=True)
    write = commands.add_parser('set')
    write.add_argument('environment')
    write.add_argument('sha')
    read = commands.add_parser('get')
    read.add_argument('environment')
    # Use one list so a station tag can precede the client environment.
    read.add_argument('--fallback-env', dest='fallback', action='append', type=lambda x: (latest, x))
    read.add_argument('--fallback-tag', dest='fallback', action='append', type=lambda x: (legacy_tag, x))
    args = parser.parse_args(argv)
    try:
        if args.command == 'set':
            record(args.environment, args.sha)
        else:
            sha = latest(args.environment)
            for lookup, name in args.fallback or []:
                if sha:
                    break
                sha = lookup(name)
            print(sha)
    except RuntimeError as exc:
        print(f'deployed-marker: {exc}', file=sys.stderr)
        return 1
    return 0


if __name__ == '__main__':
    sys.exit(main())
