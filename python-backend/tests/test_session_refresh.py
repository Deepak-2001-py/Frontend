"""Sign-in sessions on the Python twin (backend/SESSION_PLAN.md): same cases as
backend/test/sessionRefresh.test.js — login claims, POST /auth/refresh and its hard limits,
change-password carrying the caller's own sign-in on."""
import json
import os
import sys
import time

import jwt
import pytest

sys.path.insert(0, os.path.dirname(__file__))
from test_security_fixes import PASSWORD, SECRET, env  # noqa: E402,F401  (env is the shared fixture)

NEW_PASSWORD = 'Another456!x'


def now():
    return int(time.time())


def sign(payload):
    return jwt.encode(payload, SECRET, algorithm='HS256')


def claims(token):
    return jwt.decode(token, SECRET, algorithms=['HS256'], options={'verify_exp': False})


def call(mod, path, body=None, token=None):
    headers = {'Content-Type': 'application/json'}
    if token:
        headers['Authorization'] = f'Bearer {token}'
    r = mod.lambda_handler({'httpMethod': 'POST', 'path': path, 'headers': headers, 'requestContext': {},
                            'body': json.dumps(body or {})}, None)
    return r['statusCode'], (json.loads(r['body']) if r.get('body') else None)


def login(m, email='a@x.edu', role='student', **extra):
    return call(m['auth'], '/auth/login', {'email': email, 'password': PASSWORD, 'userType': role, **extra})


def refresh(m, token):
    return call(m['auth'], '/auth/refresh', {}, token)


@pytest.fixture()
def sessions(monkeypatch):
    from gradeant_common import config
    settings = {'idleMinutes': {'student': 30, 'teacher': 60, 'admin': 30}, 'warnSeconds': 60,
                'maxLifetimeHours': {'remember': 168, 'default': 12}, 'refresh': True}
    monkeypatch.setattr(config, 'session_settings', lambda: settings)
    return settings


def test_login_carries_the_session_claims(env, sessions):
    _, m = env
    status, body = login(m)
    assert status == 200
    c = claims(body['token'])
    assert c['rem'] is False and c['role'] == 'student' and c['pwv'] == 0 and len(c['sid']) == 36
    assert c['auth_time'] == c['iat']
    assert body['expiresAt'] == c['exp'] == c['auth_time'] + 12 * 3600
    assert body['sessionEndsAt'] == c['auth_time'] + 12 * 3600
    _, remembered = login(m, rememberMe=True)
    assert claims(remembered['token'])['rem'] is True
    assert remembered['sessionEndsAt'] - claims(remembered['token'])['auth_time'] == 168 * 3600
    _, not_really = login(m, rememberMe='yes')
    assert claims(not_really['token'])['rem'] is False


def test_refresh_off_keeps_tokens_as_before(env, sessions):
    _, m = env
    sessions['refresh'] = False
    _, body = login(m)
    c = claims(body['token'])
    assert c['exp'] - c['iat'] == 86400 and body['sessionEndsAt'] == body['expiresAt']
    assert refresh(m, body['token'])[0] == 404


def test_refresh_gives_a_new_token_for_the_same_sign_in(env, sessions):
    _, m = env
    _, body = login(m, rememberMe=True)
    before = claims(body['token'])
    status, nxt = refresh(m, body['token'])
    assert status == 200
    after = claims(nxt['token'])
    for key in ('sid', 'auth_time', 'rem', 'role', 'pwv', 'user_id', 'email'):
        assert after[key] == before[key], key
    assert nxt['expiresAt'] == after['exp'] and nxt['sessionEndsAt'] == before['auth_time'] + 168 * 3600
    assert call(m['auth'], '/auth/me', {}, nxt['token'])[0] == 200


def test_refresh_never_passes_the_cap_and_stops_at_it(env, sessions):
    _, m = env
    auth_time = now() - 11 * 3600 - 1800
    token = sign({'user_id': 'S1', 'email': 'a@x.edu', 'iat': now(), 'exp': now() + 600, 'auth_time': auth_time,
                  'rem': False, 'sid': 'x', 'role': 'student', 'pwv': 0})
    status, body = refresh(m, token)
    assert status == 200 and claims(body['token'])['exp'] == auth_time + 12 * 3600
    ended = sign({'user_id': 'S1', 'email': 'a@x.edu', 'iat': now(), 'exp': now() + 600,
                  'auth_time': now() - 12 * 3600, 'rem': False, 'sid': 'x', 'pwv': 0})
    status, body = refresh(m, ended)
    assert status == 401 and 'reached its time limit' in body['message']


def test_refresh_refuses_bad_tokens_and_handles_older_ones(env, sessions):
    _, m = env
    assert refresh(m, sign({'user_id': 'S1', 'email': 'a@x.edu', 'exp': now() - 10, 'iat': now() - 100}))[0] == 401
    assert refresh(m, jwt.encode({'user_id': 'S1', 'email': 'a@x.edu', 'exp': now() + 600}, 'not-the-secret-0123456789abcdef-xyz', algorithm='HS256'))[0] == 401
    assert refresh(m, None)[0] == 401
    iat = now() - 60
    status, body = refresh(m, sign({'user_id': 'S1', 'email': 'a@x.edu', 'iat': iat, 'exp': now() + 600}))
    assert status == 200 and claims(body['token'])['auth_time'] == iat
    assert refresh(m, sign({'user_id': 'S1', 'email': 'a@x.edu', 'exp': now() + 600}))[0] == 401


def test_refresh_refuses_changed_accounts(env, sessions):
    ddb, m = env
    users = ddb.Table('Users')
    _, body = login(m)
    users.update_item(Key={'email': 'a@x.edu'}, UpdateExpression='set userRole = :r', ExpressionAttributeValues={':r': 'teacher'})
    assert refresh(m, body['token'])[0] == 401
    users.update_item(Key={'email': 'a@x.edu'}, UpdateExpression='set userRole = :r, #s = :s',
                      ExpressionAttributeNames={'#s': 'status'}, ExpressionAttributeValues={':r': 'student', ':s': 'suspended'})
    status, reply = refresh(m, body['token'])
    assert status == 401 and 'suspended' in reply['message']
    users.update_item(Key={'email': 'a@x.edu'}, UpdateExpression='set #s = :s, user_id = :u',
                      ExpressionAttributeNames={'#s': 'status'}, ExpressionAttributeValues={':s': 'active', ':u': 'S9'})
    assert refresh(m, body['token'])[0] == 401
    users.delete_item(Key={'email': 'a@x.edu'})
    assert refresh(m, body['token'])[0] == 401


def test_password_change_elsewhere_ends_refreshes(env, sessions):
    ddb, m = env
    _, body = login(m)
    old = sign({'user_id': 'S1', 'email': 'a@x.edu', 'iat': now() - 60, 'exp': now() + 600})
    ddb.Table('Users').update_item(Key={'email': 'a@x.edu'}, UpdateExpression='set password_changed_at = :t',
                                   ExpressionAttributeValues={':t': int(time.time() * 1000)})
    assert refresh(m, body['token'])[0] == 401
    assert refresh(m, old)[0] == 401


def test_change_password_carries_this_sign_in_on(env, sessions):
    ddb, m = env
    _, mine = login(m, rememberMe=True)
    _, other = login(m)
    status, body = call(m['auth'], '/auth/change-password', {'currentPassword': PASSWORD, 'newPassword': NEW_PASSWORD}, mine['token'])
    assert status == 200 and body['message'] == 'Password updated.'
    c = claims(body['token'])
    assert c['rem'] is True and c['pwv'] > 0
    assert refresh(m, body['token'])[0] == 200
    assert refresh(m, other['token'])[0] == 401
    assert call(m['auth'], '/auth/me', {}, other['token'])[0] == 200  # still works until it expires
    assert int(ddb.Table('Users').get_item(Key={'email': 'a@x.edu'})['Item']['password_changed_at']) == c['pwv']
